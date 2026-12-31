import * as chai from 'chai';
// @ts-ignore
import * as sinon from 'sinon';
import {
  DeleteMessageBatchRequest, DeleteMessageBatchResult, Message as SQSMessage, ReceiveMessageRequest, SQS
} from '@aws-sdk/client-sqs';
import {Message, Squiss} from '../../';
import {SQSStub} from '../stubs/SQSStub';

chai.should();

// The first poll brings `count` messages, the later polls stay open. Deletes and releases fail until `healthy` is set.
class FailingSQSStub extends SQSStub {
  public healthy = false;
  public requestedCounts: (number | undefined)[] = [];
  public endOpenPoll: () => void = () => undefined;

  constructor(private readonly _count: number) {
    super();
  }

  public receiveMessage(params: ReceiveMessageRequest): Promise<{Messages?: SQSMessage[]}> {
    this.requestedCounts.push(params.MaxNumberOfMessages);
    if (this.requestedCounts.length > 1) {
      return new Promise((resolve) => {
        this.endOpenPoll = () => resolve({});
      });
    }
    const Messages = Array.from({length: this._count}, (_, i) => {
      return {MessageId: `id_${i}`, ReceiptHandle: `${i}`, Body: '{}'};
    });
    return Promise.resolve({Messages});
  }

  public deleteMessageBatch(params: DeleteMessageBatchRequest): Promise<DeleteMessageBatchResult> {
    const entries = params.Entries ?? [];
    if (this.healthy) {
      return Promise.resolve({Successful: entries.map(({Id}) => ({Id})), Failed: []});
    }
    return Promise.resolve({
      Successful: [], Failed: entries.map(({Id}) => ({Id, SenderFault: false, Code: 'InternalError'})),
    });
  }

  public changeMessageVisibility(): Promise<void> {
    return this.healthy ? Promise.resolve() : Promise.reject(new Error('release failed'));
  }
}

describe('inFlight', () => {
  let sqs: FailingSQSStub;
  let inst: Squiss;
  let messages: Message[];
  let clock: sinon.SinonFakeTimers;

  beforeEach(async () => {
    clock = sinon.useFakeTimers();
    sqs = new FailingSQSStub(3);
    messages = [];
    inst = new Squiss({
      queueUrl: 'foo',
      // These tests only receive, delete and release messages, and the stub has these operations.
      SQS: sqs as any as SQS,
      visibilityTimeoutSecs: 30,
      maxInFlight: 3,
      deleteBatchSize: 1,
    });
    inst.on('message', (msg: Message) => messages.push(msg));
    await inst.start();
    await clock.tickAsync(0);
    messages.length.should.eq(3);
  });
  afterEach(() => {
    clock.restore();
  });

  const del = (msg: Message) => msg.del();
  const release = (msg: Message) => msg.release();
  const keep = async (msg: Message) => msg.keep();
  [
    {name: 'a delete after a failed delete', first: del, retry: del},
    {name: 'a release after a failed delete', first: del, retry: release},
    {name: 'a delete after a failed release', first: release, retry: del},
    {name: 'a release after a failed release', first: release, retry: release},
    {name: 'a keep after a failed delete', first: del, retry: keep},
    {name: 'a keep after a failed release', first: release, retry: keep},
  ].forEach(({name, first, retry}) => {
    it(`counts a message once: ${name}`, async () => {
      const handled = sinon.spy();
      const drained = sinon.spy();
      inst.on('handled', handled);
      inst.on('drained', drained);
      await first(messages[0]);
      messages[0].isHandled().should.eq(false);
      inst.inFlight.should.eq(2);

      sqs.healthy = true;
      await retry(messages[0]);
      messages[0].isHandled().should.eq(true);
      inst.inFlight.should.eq(2);
      handled.should.be.calledTwice();

      const settled = sinon.spy();
      const stopping = inst.stop();
      stopping.then(settled);
      messages[1].keep();
      await clock.tickAsync(0);
      settled.should.not.be.called();

      messages[2].keep();
      (await stopping).should.eq(true);
      inst.inFlight.should.eq(0);
      drained.should.be.calledOnce();
      (await inst.stop()).should.eq(true);
    });
  });

  it('counts a message once when it is kept and then deleted through squiss', async () => {
    sqs.healthy = true;
    messages[0].keep();
    await inst.deleteMessage(messages[0]);
    inst.inFlight.should.eq(2);
  });

  it('never asks for more messages than the free slots after a retry', async () => {
    await messages[0].del();
    sqs.healthy = true;
    await messages[0].del();
    sqs.endOpenPoll();
    await clock.tickAsync(0);
    // Two messages are still open, so one of the three slots is free.
    sqs.requestedCounts.should.deep.eq([3, 1, 1]);
  });

  it('does not emit drained again when the last message is retried', async () => {
    const drained = sinon.spy();
    inst.on('drained', drained);
    messages[1].keep();
    messages[2].keep();
    await messages[0].del();
    drained.should.be.calledOnce();

    sqs.healthy = true;
    await messages[0].del();
    inst.inFlight.should.eq(0);
    drained.should.be.calledOnce();
  });
});
