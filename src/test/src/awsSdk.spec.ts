import {createHash} from 'crypto';
import {createServer, IncomingMessage, Server, ServerResponse} from 'http';
import * as chai from 'chai';
import {SQS} from '@aws-sdk/client-sqs';
import {Message, Squiss} from '../../';

const should = chai.should();

const BODY = '{}';
const BODY_MD5 = createHash('md5').update(BODY).digest('hex');

const readJson = async (req: IncomingMessage) => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString());
};

// Receives the SQS calls of the real AWS SDK. The test decides when each call gets its answer.
class SqsServer {
  public polls: ServerResponse[] = [];
  public closedPolls = 0;
  public deleted = 0;
  public released = 0;
  private _server: Server;
  private _onRequest: (() => void)[] = [];
  // One function per delete or release request that has no answer yet.
  private _unanswered: (() => void)[] = [];

  constructor() {
    this._server = createServer((req, res) => {
      this._handle(req, res).catch((err) => res.destroy(err));
    });
  }

  public async listen(): Promise<string> {
    await new Promise<void>((resolve) => this._server.listen(0, '127.0.0.1', resolve));
    const address = this._server.address();
    if (!address || typeof address === 'string') {
      throw new Error('The server has no port');
    }
    return `http://127.0.0.1:${address.port}`;
  }

  public async close(): Promise<void> {
    this._server.closeAllConnections();
    await new Promise((resolve) => this._server.close(resolve));
  }

  public async waitForPolls(count: number): Promise<void> {
    await this._waitFor(() => this.polls.length >= count);
  }

  public async waitForRequests(count: number): Promise<void> {
    await this._waitFor(() => this._unanswered.length >= count);
  }

  public answerRequests() {
    this._unanswered.splice(0).forEach((answer) => answer());
  }

  public answerPoll(index: number, count: number) {
    const Messages = Array.from({length: count}, (_, i) => {
      return {MessageId: `id_${i}`, ReceiptHandle: `${i}`, Body: BODY, MD5OfBody: BODY_MD5};
    });
    this._send(this.polls[index], count ? {Messages} : {});
  }

  private async _waitFor(isDone: () => boolean): Promise<void> {
    while (!isDone()) {
      await new Promise<void>((resolve) => this._onRequest.push(resolve));
    }
  }

  private async _handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const operation = String(req.headers['x-amz-target']).split('.')[1];
    const params = await readJson(req);
    if (operation === 'ReceiveMessage') {
      res.on('close', () => {
        if (!res.writableEnded) {
          this.closedPolls++;
        }
      });
      this.polls.push(res);
    } else if (operation === 'DeleteMessageBatch') {
      this._unanswered.push(() => {
        this.deleted += params.Entries.length;
        this._send(res, {Successful: params.Entries.map(({Id}: {Id: string}) => ({Id})), Failed: []});
      });
    } else {
      this._unanswered.push(() => {
        this.released++;
        this._send(res, {});
      });
    }
    this._onRequest.splice(0).forEach((resolve) => resolve());
  }

  private _send(res: ServerResponse, data: object) {
    res.writeHead(200, {'Content-Type': 'application/x-amz-json-1.0'});
    res.end(JSON.stringify(data));
  }
}

describe('stop with the real AWS SDK', () => {
  let server: SqsServer;
  let sqs: SQS;
  let inst: Squiss;
  let messages: Message[];

  beforeEach(async () => {
    server = new SqsServer();
    const endpoint = await server.listen();
    sqs = new SQS({
      endpoint, region: 'us-east-1', maxAttempts: 1, credentials: {accessKeyId: 'test', secretAccessKey: 'test'},
    });
    inst = new Squiss({queueUrl: `${endpoint}/1/queue`, SQS: sqs, visibilityTimeoutSecs: 30, maxInFlight: 10});
    messages = [];
    inst.on('message', (msg: Message) => messages.push(msg));
    await inst.start();
    await server.waitForPolls(1);
  });
  afterEach(async () => {
    await inst.stop(false, 1);
    sqs.destroy();
    await server.close();
  });

  const softStop = async (poll: number, messageCount: number, requestCount: number) => {
    let result: boolean | undefined;
    const stop = async () => {
      result = await inst.stop(true);
    };
    const stopping = stop();
    server.answerPoll(poll, messageCount);
    await server.waitForRequests(requestCount);
    should.equal(result, undefined);

    server.answerRequests();
    await stopping;
    should.equal(result, true);
  };

  [1, 9, 10].forEach((count) => {
    it(`soft: ${count} deletes and ${count} releases end before stop() resolves`, async () => {
      inst.on('message', (msg: Message) => msg.del());
      await softStop(0, count, 1);
      server.deleted.should.eq(count);

      inst.removeAllListeners('message');
      inst.on('message', (msg: Message) => msg.release());
      await inst.start();
      await server.waitForPolls(2);
      await softStop(1, count, count);
      server.released.should.eq(count);
      server.closedPolls.should.eq(0);
    });
  });

  it('hard: closes the open request, and start() right after it polls again', async () => {
    const aborted = new Promise((resolve) => inst.on('aborted', resolve));
    (await inst.stop()).should.eq(true);
    await inst.start();
    await server.waitForPolls(2);
    await aborted;

    const received = new Promise((resolve) => inst.on('message', resolve));
    server.answerPoll(1, 1);
    await received;
    messages.length.should.eq(1);
    server.closedPolls.should.eq(1);
    messages[0].keep();
  });

  it('resolves with false when a release gets no answer before the timeout', async () => {
    const received = new Promise((resolve) => inst.on('message', resolve));
    server.answerPoll(0, 1);
    await received;
    messages[0].release();
    (await inst.stop(false, 100)).should.eq(false);
  });
});
