import * as chai from 'chai';
// @ts-ignore
import * as sinon from 'sinon';
import {
  DeleteMessageBatchRequest, DeleteMessageBatchResult, Message as SQSMessage, ReceiveMessageRequest, SQS
} from '@aws-sdk/client-sqs';
import {HttpHandlerOptions} from '@aws-sdk/types';
import {ISquissOptions, Message, Squiss} from '../../';
import {SQSStub} from '../stubs/SQSStub';

const should = chai.should();
const POLL_RETRY_MS = 50;

interface IOpenPoll {
  answer: (count: number, body?: string) => void;
  fail: (name?: string) => void;
  signal: HttpHandlerOptions['abortSignal'];
}

interface IRelease {
  succeed: () => void;
  fail: () => void;
}

// The test decides when each receive, delete and release request ends.
class ManualSQSStub extends SQSStub {
  public polls: IOpenPoll[] = [];
  public deletedIds: string[] = [];
  public deleteRequests = 0;
  public releases: IRelease[] = [];
  public deleteResult: 'succeed' | 'fail' | 'reject' = 'succeed';
  public allowDeletes: () => void = () => undefined;
  private _deletesAllowed = new Promise<void>((resolve) => {
    this.allowDeletes = resolve;
  });

  public receiveMessage(
    _params: ReceiveMessageRequest, {abortSignal}: HttpHandlerOptions,
  ): Promise<{Messages?: SQSMessage[]}> {
    return new Promise((resolve, reject) => {
      this.polls.push({
        signal: abortSignal,
        answer: (count, body = '{}') => {
          const Messages = Array.from({length: count}, (_, i) => {
            return {MessageId: `id_${i}`, ReceiptHandle: `${i}`, Body: body};
          });
          resolve(count ? {Messages} : {});
        },
        fail: (name = 'Error') => reject(Object.assign(new Error('poll failed'), {name})),
      });
    });
  }

  public changeMessageVisibility(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.releases.push({succeed: resolve, fail: () => reject(new Error('release failed'))});
    });
  }

  public async deleteMessageBatch(params: DeleteMessageBatchRequest): Promise<DeleteMessageBatchResult> {
    this.deleteRequests++;
    await this._deletesAllowed;
    const ids = (params.Entries ?? []).map((entry) => entry.Id).filter((id): id is string => id !== undefined);
    if (this.deleteResult === 'reject') {
      throw new Error('delete failed');
    }
    if (this.deleteResult === 'fail') {
      return {Successful: [], Failed: ids.map((Id) => ({Id, SenderFault: true, Code: '500'}))};
    }
    this.deletedIds.push(...ids);
    return {Successful: ids.map((Id) => ({Id})), Failed: []};
  }
}

describe('stop', () => {
  let sqs: ManualSQSStub;
  let inst: Squiss;
  let messages: Message[];
  let clock: sinon.SinonFakeTimers;

  beforeEach(() => {
    clock = sinon.useFakeTimers();
  });
  afterEach(() => {
    clock.restore();
  });

  const start = async (opts: Partial<ISquissOptions> = {}) => {
    sqs = new ManualSQSStub();
    messages = [];
    inst = new Squiss({
      queueUrl: 'foo',
      // These tests only receive, delete and release messages, and the stub has these operations.
      SQS: sqs as any as SQS,
      visibilityTimeoutSecs: 30,
      pollRetryMs: POLL_RETRY_MS,
      ...opts,
    });
    inst.on('error', () => undefined);
    inst.on('message', (msg: Message) => messages.push(msg));
    await inst.start();
    sqs.polls.length.should.eq(1);
  };
  const slowDeletes = (ms: number) => {
    const deleteBatch = sqs.deleteMessageBatch.bind(sqs);
    sinon.stub(sqs, 'deleteMessageBatch').callsFake(async (params: DeleteMessageBatchRequest) => {
      await new Promise((resolve) => setTimeout(resolve, ms));
      return deleteBatch(params);
    });
  };
  const track = (stopping: Promise<boolean>) => {
    const settled = sinon.spy();
    stopping.then(settled);
    return settled;
  };
  // stop() uses setImmediate() between its checks. During a tick, the fake clock runs it 1 ms later.
  const runImmediates = () => clock.tickAsync(5);
  const finish = async <T>(stopping: Promise<T>): Promise<T> => {
    await runImmediates();
    return stopping;
  };
  const deleteAll = () => messages.forEach((msg) => {
    msg.del();
  });

  it('soft: waits for the open poll and its messages, and starts no new poll', async () => {
    await start();
    const stopping = inst.stop(true);
    const settled = track(stopping);
    await clock.tickAsync(0);
    settled.should.not.be.called();

    sqs.polls[0].answer(3);
    await clock.tickAsync(0);
    messages.length.should.eq(3);
    settled.should.not.be.called();

    deleteAll();
    sqs.allowDeletes();
    (await finish(stopping)).should.eq(true);
    sqs.deletedIds.should.deep.eq(['id_0', 'id_1', 'id_2']);
    sqs.polls.length.should.eq(1);
  });

  it('soft: waits for the open poll when other messages are in progress', async () => {
    await start();
    sqs.allowDeletes();
    sqs.polls[0].answer(3);
    await clock.tickAsync(0);
    sqs.polls.length.should.eq(2);

    const stopping = inst.stop(true);
    const settled = track(stopping);
    deleteAll();
    await clock.tickAsync(0);
    settled.should.not.be.called();

    sqs.polls[1].answer(0);
    (await finish(stopping)).should.eq(true);
    sqs.polls.length.should.eq(2);
  });

  it('soft: waits only for the messages when no poll is open', async () => {
    await start({maxInFlight: 3});
    sqs.allowDeletes();
    sqs.polls[0].answer(3);
    await clock.tickAsync(0);
    const stopping = inst.stop(true);
    const settled = track(stopping);
    await clock.tickAsync(0);
    settled.should.not.be.called();

    deleteAll();
    (await finish(stopping)).should.eq(true);
    sqs.deletedIds.length.should.eq(3);
    sqs.polls.length.should.eq(1);
  });

  it('soft: resolves when the open poll fails, and does not retry it', async () => {
    await start();
    const stopping = inst.stop(true);
    sqs.polls[0].fail();

    (await finish(stopping)).should.eq(true);
    await clock.tickAsync(POLL_RETRY_MS);
    sqs.polls.length.should.eq(1);
  });

  it('soft: still sends the deletes when the open poll fails and nobody listens to errors', async () => {
    await start();
    sqs.allowDeletes();
    sqs.polls[0].answer(3);
    await clock.tickAsync(0);
    inst.removeAllListeners('error');
    deleteAll();
    await clock.tickAsync(0);
    const stopping = inst.stop(true);
    sqs.polls[1].fail();

    (await finish(stopping)).should.eq(true);
    sqs.deletedIds.length.should.eq(3);
  });

  it('soft: resolves while a failed poll waits for its retry', async () => {
    await start();
    sqs.polls[0].fail();
    await clock.tickAsync(0);

    (await finish(inst.stop(true))).should.eq(true);
    await clock.tickAsync(POLL_RETRY_MS);
    sqs.polls.length.should.eq(1);
  });

  it('soft: resolves with false when the open poll outlasts the timeout', async () => {
    await start();
    const stopping = inst.stop(true, 50);
    const settled = track(stopping);
    await clock.tickAsync(49);
    settled.should.not.be.called();

    await clock.tickAsync(1);
    await runImmediates();
    settled.should.be.calledOnceWith(false);
  });

  it('soft: leaves no timer and no tracked request behind', async () => {
    await start({maxInFlight: 2});
    sqs.allowDeletes();
    sqs.polls[0].answer(2);
    await clock.tickAsync(0);
    const stopping = inst.stop(true, 60000);
    deleteAll();

    (await finish(stopping)).should.eq(true);
    clock.countTimers().should.eq(0);
    inst.should.have.nested.property('_activeRequests.size', 0);
  });

  [
    {request: 'delete batch', send: deleteAll},
    {request: 'release', send: () => messages.forEach((msg) => {
      msg.release();
    })},
  ].forEach(({request, send}) => {
    it(`resolves with false when a sent ${request} has no answer before the timeout`, async () => {
      await start({maxInFlight: 10});
      sqs.polls[0].answer(10);
      await clock.tickAsync(0);
      const stopping = inst.stop(false, 50);
      const settled = track(stopping);
      await clock.tickAsync(30);
      send();
      // One timeout covers the messages and the requests, so 20 ms are left.
      await clock.tickAsync(19);
      settled.should.not.be.called();

      await clock.tickAsync(1);
    await runImmediates();
    settled.should.be.calledOnceWith(false);
    });
  });

  it('waits for the last deletes without a limit, and resolves with true', async () => {
    await start({maxInFlight: 2});
    sqs.polls[0].answer(2);
    await clock.tickAsync(0);
    const stopping = inst.stop(false, 50);
    const settled = track(stopping);
    deleteAll();
    await clock.tickAsync(100);
    settled.should.not.be.called();

    sqs.allowDeletes();
    (await finish(stopping)).should.eq(true);
    sqs.deletedIds.should.deep.eq(['id_0', 'id_1']);
  });

  [undefined, 60000].forEach((timeout) => {
    it(`waits for a release that follows a failed last delete, timeout ${timeout}`, async () => {
      await start({maxInFlight: 1});
      sqs.deleteResult = 'fail';
      sqs.allowDeletes();
      sqs.polls[0].answer(1);
      await clock.tickAsync(0);
      const stopping = inst.stop(false, timeout);
      const settled = track(stopping);
      await messages[0].del();
      messages[0].isHandled().should.eq(false);
      messages[0].release();
      await clock.tickAsync(0);
      sqs.releases.length.should.eq(1);
      settled.should.not.be.called();

      sqs.releases[0].succeed();
      (await finish(stopping)).should.eq(true);
    });
  });

  it('waits for a request that is sent while it waits for another one', async () => {
    await start({maxInFlight: 2});
    sqs.polls[0].answer(2);
    await clock.tickAsync(0);
    const stopping = inst.stop();
    const settled = track(stopping);
    const firstTry = messages[0].release();
    messages[1].release();
    await clock.tickAsync(0);
    sqs.releases[0].fail();
    await firstTry;
    messages[0].release();
    await clock.tickAsync(0);
    sqs.releases.length.should.eq(3);

    sqs.releases[1].succeed();
    await clock.tickAsync(0);
    settled.should.not.be.called();

    sqs.releases[2].succeed();
    (await finish(stopping)).should.eq(true);
  });

  [undefined, 60000].forEach((timeout) => {
    it(`sends a failed delete that is tried again during the wait, timeout ${timeout}`, async () => {
      await start({maxInFlight: 2});
      sqs.deleteResult = 'fail';
      sqs.allowDeletes();
      sqs.polls[0].answer(2);
      await clock.tickAsync(0);
      const stopping = inst.stop(false, timeout);
      const settled = track(stopping);
      messages[1].release();
      await messages[0].del();
      sqs.deleteResult = 'succeed';
      messages[0].del();
      await clock.tickAsync(0);
      settled.should.not.be.called();

      sqs.releases[0].succeed();
      (await finish(stopping)).should.eq(true);
      sqs.deletedIds.should.deep.eq(['id_0']);
    });
  });

  [undefined, 60000].forEach((timeout) => {
    it(`sends a failed last delete that is tried again, timeout ${timeout}`, async () => {
      await start({maxInFlight: 1});
      sqs.deleteResult = 'fail';
      sqs.allowDeletes();
      sqs.polls[0].answer(1);
      await clock.tickAsync(0);
      const stopping = inst.stop(false, timeout);
      await messages[0].del();
      sqs.deleteResult = 'succeed';
      messages[0].del();

      (await finish(stopping)).should.eq(true);
      sqs.deletedIds.should.deep.eq(['id_0']);
      clock.countTimers().should.eq(0);
    });
  });

  it('resolves with false at the timeout when a handler tries a failing release again and again', async () => {
    await start({maxInFlight: 1});
    sqs.polls[0].answer(1);
    await clock.tickAsync(0);
    const stopping = inst.stop(false, 50);
    const settled = track(stopping);
    for (let i = 0; i < 5; i++) {
      const attempt = messages[0].release();
      await clock.tickAsync(9);
      sqs.releases[i].fail();
      await attempt;
    }
    messages[0].release();
    await clock.tickAsync(4);
    settled.should.not.be.called();

    await clock.tickAsync(1);
    await runImmediates();
    settled.should.be.calledOnceWith(false);
  });

  it('resolves with false at the timeout when a handler tries a failing last delete again and again', async () => {
    await start({maxInFlight: 1});
    sqs.deleteResult = 'fail';
    sqs.allowDeletes();
    slowDeletes(10);
    inst.on('delError', ({message}) => {
      inst.deleteMessage(message).catch(() => undefined);
    });
    sqs.polls[0].answer(1);
    await clock.tickAsync(0);
    const settled = track(inst.stop(false, 45));
    inst.deleteMessage(messages[0]).catch(() => undefined);
    await clock.tickAsync(44);
    settled.should.not.be.called();

    // The delete that is open at the timeout still ends, and the queued one is sent last.
    const endedInTime = sqs.deleteRequests;
    await clock.tickAsync(30);
    settled.should.be.calledOnceWith(false);
    sqs.deleteRequests.should.eq(endedInTime + 2);
  });

  // A handler often calls the message through its own async functions, so its retry starts some promise steps later.
  const callThrough = async (layers: number, request: () => Promise<void>): Promise<void> => {
    await (layers ? callThrough(layers - 1, request) : request());
  };
  [1, 10].forEach((layers) => {
    it(`waits for a failed delete that is tried again through ${layers} async functions`, async () => {
      await start({maxInFlight: 1});
      sqs.deleteResult = 'fail';
      sqs.allowDeletes();
      sqs.polls[0].answer(1);
      await clock.tickAsync(0);
      const stopping = inst.stop();
      const handler = async () => {
        await callThrough(layers, () => messages[0].del());
        sqs.deleteResult = 'succeed';
        await callThrough(layers, () => messages[0].del());
      };
      const handling = handler();

      (await finish(stopping)).should.eq(true);
      await handling;
      sqs.deletedIds.should.deep.eq(['id_0']);
    });

    it(`waits for a failed release that is tried again through ${layers} async functions`, async () => {
      await start({maxInFlight: 1});
      sqs.polls[0].answer(1);
      await clock.tickAsync(0);
      const settled = track(inst.stop());
      const handler = async () => {
        await callThrough(layers, () => messages[0].release());
        await callThrough(layers, () => messages[0].release());
      };
      const handling = handler();
      await runImmediates();
      sqs.releases[0].fail();
      await runImmediates();
      sqs.releases.length.should.eq(2);
      settled.should.not.be.called();

      sqs.releases[1].succeed();
      await runImmediates();
      settled.should.be.calledOnceWith(true);
      await handling;
    });
  });

  it('sends a delete that is tried again, also when the timeout passes on another request', async () => {
    await start({maxInFlight: 2});
    sqs.deleteResult = 'fail';
    sqs.allowDeletes();
    sqs.polls[0].answer(2);
    await clock.tickAsync(0);
    const settled = track(inst.stop(false, 50));
    messages[1].release();
    await messages[0].del();
    await runImmediates();
    sqs.deleteResult = 'succeed';
    messages[0].del();
    await clock.tickAsync(50);

    settled.should.be.calledOnceWith(false);
    sqs.deletedIds.should.deep.eq(['id_0']);
  });

  it('settles when start() follows at once and new messages keep coming', async () => {
    await start({maxInFlight: 0, deleteBatchSize: 5});
    sqs.allowDeletes();
    slowDeletes(25);
    let count = 0;
    sinon.stub(sqs, 'receiveMessage').callsFake(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      const MessageId = `new_${count++}`;
      return {Messages: [{MessageId, ReceiptHandle: MessageId, Body: '{}'}]};
    });
    inst.on('message', (msg: Message) => {
      msg.del();
    });
    sqs.polls[0].answer(1);
    await clock.tickAsync(0);
    const settled = track(inst.stop());
    await inst.start();
    await clock.tickAsync(1000);
    settled.should.be.calledOnceWith(true);
    count.should.be.greaterThan(50);
    // One small batch from the stop. The new run still sends full batches.
    sqs.deletedIds[0].should.eq('id_0');
    sqs.deleteRequests.should.eq(1 + (sqs.deletedIds.length - 1) / 5);

    const stopping = inst.stop();
    await clock.tickAsync(100);
    await stopping;
  });

  it('leaves no drained listener behind', async () => {
    await start({maxInFlight: 1});
    sqs.allowDeletes();
    const before = inst.listenerCount('drained');
    sqs.polls[0].answer(1);
    await clock.tickAsync(0);
    const stopping = inst.stop();
    await runImmediates();
    inst.listenerCount('drained').should.eq(before + 1);
    deleteAll();
    await finish(stopping);
    inst.listenerCount('drained').should.eq(before);
  });

  it('a timeout of 0 means no limit', async () => {
    await start();
    const stopping = inst.stop(true, 0);
    const settled = track(stopping);
    await clock.tickAsync(3600000);
    settled.should.not.be.called();

    sqs.polls[0].answer(0);
    (await finish(stopping)).should.eq(true);
  });

  it('a hard stop ends a soft stop that waits for the open poll', async () => {
    await start();
    const aborted = sinon.spy();
    inst.on('aborted', aborted);
    const soft = inst.stop(true);
    const settled = track(soft);
    (await finish(inst.stop())).should.eq(true);
    settled.should.not.be.called();

    sqs.polls[0].signal?.aborted.should.eq(true);
    sqs.polls[0].fail('AbortError');
    (await soft).should.eq(true);
    aborted.should.be.calledOnce();
  });

  it('soft: two calls wait for the same poll and messages', async () => {
    await start();
    const stopping = [inst.stop(true), inst.stop(true)];
    const settled = stopping.map(track);
    sqs.polls[0].answer(1);
    await clock.tickAsync(0);
    settled.forEach((spy) => {
      spy.should.not.be.called();
    });

    messages[0].keep();
    (await finish(Promise.all(stopping))).should.deep.eq([true, true]);
  });

  it('soft: waits for the release of a message that cannot be parsed', async () => {
    await start({bodyFormat: 'json'});
    const stopping = inst.stop(true);
    const settled = track(stopping);
    sqs.polls[0].answer(1, 'not json');
    await clock.tickAsync(0);
    messages.length.should.eq(0);
    sqs.releases.length.should.eq(1);
    settled.should.not.be.called();

    sqs.releases[0].succeed();
    (await finish(stopping)).should.eq(true);
  });

  [true, false].forEach((soft) => {
    it(`${soft ? 'soft' : 'hard'}: starts no poll when start() is not finished yet`, async () => {
      sqs = new ManualSQSStub();
      inst = new Squiss({queueUrl: 'foo', SQS: sqs as any as SQS});
      const starting = inst.start();
      (await finish(inst.stop(soft))).should.eq(true);
      await starting;
      await clock.tickAsync(POLL_RETRY_MS);
      sqs.polls.length.should.eq(0);
    });

    it(`${soft ? 'soft' : 'hard'}: works normally after a restart`, async () => {
      await start();
      sqs.allowDeletes();
      const firstStop = inst.stop(soft);
      if (soft) {
        sqs.polls[0].answer(0);
      } else {
        sqs.polls[0].fail('AbortError');
      }
      (await finish(firstStop)).should.eq(true);
      await inst.start();
      sqs.polls.length.should.eq(2);

      sqs.polls[1].answer(2);
      await clock.tickAsync(0);
      messages.length.should.eq(2);
      sqs.polls.length.should.eq(3);
      deleteAll();
      const secondStop = inst.stop(true);
      sqs.polls[2].answer(0);
      (await finish(secondStop)).should.eq(true);
      sqs.deletedIds.should.deep.eq(['id_0', 'id_1']);
    });
  });

  it('soft: starts no poll when the poll interval passes after the stop', async () => {
    await start({idlePollIntervalMs: 100});
    sqs.polls[0].answer(0);
    await clock.tickAsync(50);
    (await finish(inst.stop(true))).should.eq(true);
    await clock.tickAsync(100);
    sqs.polls.length.should.eq(1);
  });

  it('leaves no timer behind when the last delete rejects', async () => {
    await start({maxInFlight: 1});
    sqs.deleteResult = 'reject';
    sqs.allowDeletes();
    sqs.polls[0].answer(1);
    await clock.tickAsync(0);
    // Without an 'error' listener, a failed delete request makes stop() reject.
    inst.removeAllListeners('error');
    const failed = sinon.spy();
    const stopping = inst.stop(true, 60000).catch(failed);
    deleteAll();
    await finish(stopping);

    failed.should.be.calledOnce();
    clock.countTimers().should.eq(0);
  });

  it('soft: still sends the queued deletes when the timeout passes', async () => {
    await start({maxInFlight: 2});
    sqs.allowDeletes();
    sqs.polls[0].answer(2);
    await clock.tickAsync(0);
    const stopping = inst.stop(true, 50);
    messages[0].del();
    await clock.tickAsync(50);

    (await finish(stopping)).should.eq(false);
    sqs.deletedIds.should.deep.eq(['id_0']);
  });

  [
    {ending: 'fails', end: (poll: IOpenPoll) => poll.fail('AbortError')},
    {ending: 'fails with another error', end: (poll: IOpenPoll) => poll.fail()},
    {ending: 'still gets an answer', end: (poll: IOpenPoll) => poll.answer(0)},
  ].forEach(({ending, end}) => {
    it(`hard: start() polls again, also when the aborted poll ${ending} later`, async () => {
      await start();
      await inst.stop();
      await inst.start();
      sqs.polls.length.should.eq(2);

      end(sqs.polls[0]);
      await clock.tickAsync(POLL_RETRY_MS);
      // The second poll is still open, so a restart must not add a third one.
      const stopping = inst.stop(true);
      await inst.start();
      sqs.polls.length.should.eq(2);

      await inst.stop();
      sqs.polls[1].fail('AbortError');
      (await finish(stopping)).should.eq(true);
    });
  });

  it('does not hide a failed release that the caller does not handle', async () => {
    await start({maxInFlight: 1});
    sqs.polls[0].answer(1);
    await clock.tickAsync(0);
    clock.restore();
    // Mocha fails a test on an unhandled rejection, so replace its listeners here.
    const listeners = process.listeners('unhandledRejection');
    process.removeAllListeners('unhandledRejection');
    const unhandled = sinon.spy();
    process.on('unhandledRejection', unhandled);
    try {
      inst.releaseMessage(messages[0]);
      await new Promise((resolve) => setImmediate(resolve));
      sqs.releases[0].fail();
      await new Promise((resolve) => setImmediate(resolve));
    } finally {
      process.removeAllListeners('unhandledRejection');
      listeners.forEach((listener) => process.on('unhandledRejection', listener));
    }
    unhandled.should.be.calledOnce();
  });

  it('hard: does not wait for the open poll', async () => {
    await start();
    (await finish(inst.stop())).should.eq(true);
  });

  [true, false].forEach((soft) => {
    it(`${soft ? 'soft' : 'hard'}: waits for a full delete batch that is already sent`, async () => {
      await start({maxInFlight: 10});
      sqs.polls[0].answer(10);
      await clock.tickAsync(0);
      const stopping = inst.stop(soft);
      const settled = track(stopping);
      deleteAll();
      await clock.tickAsync(0);
      sqs.deleteRequests.should.eq(1);
      settled.should.not.be.called();

      sqs.allowDeletes();
      should.equal(await finish(stopping), true);
      sqs.deletedIds.length.should.eq(10);
    });

    it(`${soft ? 'soft' : 'hard'}: waits for the releases that are already sent`, async () => {
      await start({maxInFlight: 2});
      sqs.polls[0].answer(2);
      await clock.tickAsync(0);
      const released = sinon.spy();
      inst.on('released', released);
      const msgReleased = messages.map((msg) => {
        const spy = sinon.spy();
        msg.on('released', spy);
        return spy;
      });
      const stopping = inst.stop(soft);
      const settled = track(stopping);
      messages.forEach((msg) => {
        msg.release();
      });
      await clock.tickAsync(0);
      sqs.releases.length.should.eq(2);
      sqs.releases[0].fail();
      await clock.tickAsync(0);
      settled.should.not.be.called();

      sqs.releases[1].succeed();
      (await finish(stopping)).should.eq(true);
      released.should.be.calledOnceWithExactly(messages[1]);
      msgReleased[0].should.not.be.called();
      msgReleased[1].should.be.calledOnce();
    });
  });
});
