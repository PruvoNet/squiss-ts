import * as chai from 'chai';
// @ts-ignore
import * as sinon from 'sinon';
import delay from 'delay';
import {DeleteMessageBatchRequest, DeleteMessageBatchResult, Message as SQSMessage, SQS} from '@aws-sdk/client-sqs';
import {ISquissOptions, Message, Squiss} from '../../';
import {SQSStub} from '../stubs/SQSStub';

const should = chai.should();

interface IOpenPoll {
  answer: (count: number) => void;
  fail: () => void;
}

// The test decides when each receive and delete request ends.
class ManualSQSStub extends SQSStub {
  public polls: IOpenPoll[] = [];
  public deletedIds: string[] = [];
  public deleteRequests = 0;
  public allowDeletes: () => void = () => undefined;
  private _deletesAllowed = new Promise<void>((resolve) => {
    this.allowDeletes = resolve;
  });

  public receiveMessage(): Promise<{Messages?: SQSMessage[]}> {
    return new Promise((resolve, reject) => {
      this.polls.push({
        answer: (count) => {
          const Messages = Array.from({length: count}, (_, i) => {
            return {MessageId: `id_${i}`, ReceiptHandle: `${i}`, Body: '{}'};
          });
          resolve(count ? {Messages} : {});
        },
        fail: () => reject(new Error('poll failed')),
      });
    });
  }

  public async deleteMessageBatch(params: DeleteMessageBatchRequest): Promise<DeleteMessageBatchResult> {
    this.deleteRequests++;
    await this._deletesAllowed;
    const ids = (params.Entries ?? []).map((entry) => entry.Id!);
    this.deletedIds.push(...ids);
    return {Successful: ids.map((Id) => ({Id})), Failed: []};
  }
}

describe('stop', () => {
  let sqs: ManualSQSStub;
  let inst: Squiss;
  let messages: Message[];

  const start = async (opts: Partial<ISquissOptions> = {}) => {
    sqs = new ManualSQSStub();
    messages = [];
    inst = new Squiss({
      queueUrl: 'foo', SQS: sqs as any as SQS, visibilityTimeoutSecs: 30, pollRetryMs: 50, ...opts,
    } as ISquissOptions);
    inst.on('error', () => undefined);
    inst.on('message', (msg: Message) => messages.push(msg));
    await inst.start();
    sqs.polls.length.should.eq(1);
  };
  const track = (stopping: Promise<boolean>) => {
    const settled = sinon.spy();
    stopping.then(settled);
    return settled;
  };
  const deleteAll = () => messages.forEach((msg) => {
    msg.del();
  });

  it('soft: waits for the open poll and its messages, and starts no new poll', async () => {
    await start();
    const stopping = inst.stop(true);
    const settled = track(stopping);
    await delay(20);
    settled.should.not.be.called();

    sqs.polls[0].answer(3);
    await delay(20);
    messages.length.should.eq(3);
    settled.should.not.be.called();

    deleteAll();
    sqs.allowDeletes();
    (await stopping).should.eq(true);
    sqs.deletedIds.should.deep.eq(['id_0', 'id_1', 'id_2']);
    sqs.polls.length.should.eq(1);
  });

  it('soft: waits for the open poll when other messages are in progress', async () => {
    await start();
    sqs.allowDeletes();
    sqs.polls[0].answer(3);
    await delay(20);
    sqs.polls.length.should.eq(2);

    const stopping = inst.stop(true);
    const settled = track(stopping);
    deleteAll();
    await delay(20);
    settled.should.not.be.called();

    sqs.polls[1].answer(0);
    (await stopping).should.eq(true);
    sqs.polls.length.should.eq(2);
  });

  it('soft: waits only for the messages when no poll is open', async () => {
    await start({maxInFlight: 3});
    sqs.allowDeletes();
    sqs.polls[0].answer(3);
    await delay(20);
    const stopping = inst.stop(true);
    const settled = track(stopping);
    await delay(20);
    settled.should.not.be.called();

    deleteAll();
    (await stopping).should.eq(true);
    sqs.deletedIds.length.should.eq(3);
    sqs.polls.length.should.eq(1);
  });

  it('soft: resolves when the open poll fails, and does not retry it', async () => {
    await start();
    const stopping = inst.stop(true);
    sqs.polls[0].fail();

    (await stopping).should.eq(true);
    await delay(100);
    sqs.polls.length.should.eq(1);
  });

  it('soft: still sends the deletes when the open poll fails and nobody listens to errors', async () => {
    await start();
    sqs.allowDeletes();
    sqs.polls[0].answer(3);
    await delay(20);
    inst.removeAllListeners('error');
    deleteAll();
    await delay(0);
    const stopping = inst.stop(true);
    sqs.polls[1].fail();

    (await stopping).should.eq(true);
    sqs.deletedIds.length.should.eq(3);
  });

  it('soft: resolves while a failed poll waits for its retry', async () => {
    await start();
    sqs.polls[0].fail();
    await delay(10);

    (await inst.stop(true)).should.eq(true);
    await delay(100);
    sqs.polls.length.should.eq(1);
  });

  it('soft: resolves with false when the open poll outlasts the timeout', async () => {
    await start();
    (await inst.stop(true, 50)).should.eq(false);
  });

  it('hard: does not wait for the open poll', async () => {
    await start();
    (await inst.stop()).should.eq(true);
  });

  [true, false].forEach((soft) => {
    it(`${soft ? 'soft' : 'hard'}: waits for a full delete batch that is already sent`, async () => {
      await start({maxInFlight: 10});
      sqs.polls[0].answer(10);
      await delay(20);
      const stopping = inst.stop(soft);
      const settled = track(stopping);
      deleteAll();
      await delay(20);
      sqs.deleteRequests.should.eq(1);
      settled.should.not.be.called();

      sqs.allowDeletes();
      should.equal(await stopping, true);
      sqs.deletedIds.length.should.eq(10);
    });
  });
});
