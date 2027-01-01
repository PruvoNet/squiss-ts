import * as chai from 'chai';
// @ts-ignore
import * as sinon from 'sinon';
import {
  BatchResultErrorEntry, DeleteMessageBatchRequest, DeleteMessageBatchResult, DeleteMessageBatchResultEntry,
  Message as SQSMessage, ReceiveMessageRequest, SQS
} from '@aws-sdk/client-sqs';
import {HttpHandlerOptions} from '@aws-sdk/types';
import {ISquissOptions, Message, Squiss} from '../../';
import {SQSStub} from '../stubs/SQSStub';

const should = chai.should();
const MAX_IN_FLIGHT = 7;
const RUNS = 60;

// A small generator with a seed, so a failing run always fails in the same way.
const createRandom = (seed: number) => {
  let state = seed;
  return (max: number) => {
    state = (state * 48271) % 2147483647;
    return state % max;
  };
};

// Answers like SQS: requests take time, and a part of the deletes and releases fails.
class FakeQueue extends SQSStub {
  public polls = 0;
  public openRequests = 0;
  public received = 0;
  public deleted = new Set<string>();

  constructor(private _available: number, private readonly _random: (max: number) => number,
              private readonly _failOneIn: number) {
    super();
  }

  public receiveMessage(params: ReceiveMessageRequest, {abortSignal}: HttpHandlerOptions)
    : Promise<{Messages?: SQSMessage[]}> {
    this.polls++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const count = Math.min(this._available, params.MaxNumberOfMessages ?? 1);
        this._available -= count;
        const Messages = Array.from({length: count}, () => {
          const id = `id_${this.received++}`;
          return {MessageId: id, ReceiptHandle: id, Body: '{}'};
        });
        resolve(count ? {Messages} : {});
      }, this._available ? 1 + this._random(10) : 100);
      if (abortSignal instanceof AbortSignal) {
        abortSignal.addEventListener('abort', () => {
          clearTimeout(timer);
          reject(Object.assign(new Error('aborted'), {name: 'AbortError'}));
        });
      }
    });
  }

  public async deleteMessageBatch(params: DeleteMessageBatchRequest): Promise<DeleteMessageBatchResult> {
    await this._request();
    const Failed: BatchResultErrorEntry[] = [];
    const Successful: DeleteMessageBatchResultEntry[] = [];
    params.Entries?.forEach(({Id}) => {
      if (this._fails()) {
        Failed.push({Id, SenderFault: false, Code: 'InternalError'});
      } else {
        this.deleted.add(`${Id}`);
        Successful.push({Id});
      }
    });
    return {Failed, Successful};
  }

  public async changeMessageVisibility(): Promise<void> {
    await this._request();
    if (this._fails()) {
      throw new Error('release failed');
    }
  }

  private _fails() {
    return this._failOneIn > 0 && this._random(this._failOneIn) === 0;
  }

  private _request(): Promise<void> {
    this.openRequests++;
    return new Promise((resolve) => {
      setTimeout(() => {
        this.openRequests--;
        resolve();
      }, 1 + this._random(15));
    });
  }
}

const createSquiss = (queue: FakeQueue, opts: Partial<ISquissOptions> = {}) => new Squiss({
  queueUrl: 'foo',
  // These tests only receive, delete and release messages, and the fake has these operations.
  SQS: queue as any as SQS,
  visibilityTimeoutSecs: 30,
  maxInFlight: MAX_IN_FLIGHT,
  ...opts,
});

const callThrough = async (layers: number, request: () => Promise<void>): Promise<void> => {
  await (layers ? callThrough(layers - 1, request) : request());
};

describe('lifecycle', () => {
  let clock: sinon.SinonFakeTimers;
  beforeEach(() => {
    clock = sinon.useFakeTimers();
  });
  afterEach(() => {
    clock.restore();
  });

  it('emits the same events in the same order for a delete, a release and a keep', async () => {
    const queue = new FakeQueue(3, createRandom(1), 0);
    const inst = createSquiss(queue, {deleteWaitMs: 5});
    const events: Record<string, string[]> = {};
    const log = (msg: Message, name: string) => {
      const id = `${msg.raw.MessageId}`;
      events[id] = [...(events[id] ?? []), name];
    };
    const drained = sinon.spy();
    inst.on('drained', drained);
    inst.on('delQueued', (msg: Message) => log(msg, 'delQueued'));
    inst.on('handled', (msg: Message) => log(msg, 'handled'));
    inst.on('released', (msg: Message) => log(msg, 'released'));
    inst.on('deleted', ({msg}: {msg: Message}) => log(msg, 'deleted'));
    inst.on('message', (msg: Message) => {
      log(msg, 'message');
      if (msg.raw.MessageId === 'id_0') {
        msg.del();
      } else if (msg.raw.MessageId === 'id_1') {
        msg.release();
      } else {
        msg.keep();
      }
    });
    await inst.start();
    await clock.tickAsync(50);

    events.should.deep.eq({
      id_0: ['message', 'delQueued', 'handled', 'deleted'],
      id_1: ['message', 'handled', 'released'],
      id_2: ['message', 'handled'],
    });
    drained.should.be.calledOnce();
    (await inst.stop()).should.eq(true);
  });

  // Each run is a different mix of batch size, handler speed, failures, retries and moment of the stop.
  Array.from({length: RUNS}, (_, i) => i + 1).forEach((seed) => {
    it(`loses no message and leaves nothing open after a stop, run ${seed}`, async () => {
      const random = createRandom(seed * 7919);
      const soft = seed % 2 === 0;
      const queue = new FakeQueue(20 + random(30), random, seed % 3 === 0 ? 0 : 4);
      const inst = createSquiss(queue, {deleteBatchSize: 1 + random(10), deleteWaitMs: 1 + random(40)});
      const seen: Message[] = [];
      const finished = new Set<Message>();
      const wrongCounts: number[] = [];
      const checkCount = () => {
        if (inst.inFlight < 0 || inst.inFlight > MAX_IN_FLIGHT) {
          wrongCounts.push(inst.inFlight);
        }
      };
      inst.on('error', () => undefined);
      inst.on('handled', checkCount);
      inst.on('message', async (msg: Message) => {
        seen.push(msg);
        checkCount();
        await new Promise((resolve) => setTimeout(resolve, random(30)));
        const action = random(3);
        while (!msg.isHandled()) {
          if (action === 0) {
            msg.keep();
          } else {
            await callThrough(random(4), () => action === 1 ? msg.release() : msg.del());
          }
        }
        finished.add(msg);
      });
      await inst.start();
      await clock.tickAsync(random(120));

      const stopped = sinon.spy();
      const stop = async () => {
        const result = await inst.stop(soft);
        stopped({result, inFlight: inst.inFlight, openRequests: queue.openRequests, seen: seen.length});
      };
      const stopping = stop();
      const pollsAtStop = queue.polls;
      await clock.tickAsync(5000);

      stopped.should.be.calledOnceWithExactly({result: true, inFlight: 0, openRequests: 0, seen: queue.received});
      await stopping;
      wrongCounts.should.deep.eq([]);
      finished.size.should.eq(queue.received);
      queue.polls.should.eq(pollsAtStop);
      should.equal(clock.countTimers(), 0);
    });
  });
});
