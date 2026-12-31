import {createHash} from 'crypto';
import {createServer, IncomingMessage, Server, ServerResponse} from 'http';
import {AddressInfo} from 'net';
import * as chai from 'chai';
import {SQS} from '@aws-sdk/client-sqs';
import {Message, Squiss} from '../../';

chai.should();

const BODY = '{}';
const BODY_MD5 = createHash('md5').update(BODY).digest('hex');

const readJson = async (req: IncomingMessage) => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString());
};

// Answers the SQS calls of the real AWS SDK. The test answers the polls.
class SqsServer {
  public polls: ServerResponse[] = [];
  public closedPolls = 0;
  public deleted = 0;
  public released = 0;
  public answerReleases = true;
  private _server: Server;
  private _onPoll: (() => void)[] = [];

  constructor() {
    this._server = createServer((req, res) => {
      this._handle(req, res).catch((err) => res.destroy(err));
    });
  }

  public async listen(): Promise<string> {
    await new Promise<void>((resolve) => this._server.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${(this._server.address() as AddressInfo).port}`;
  }

  public async close(): Promise<void> {
    this._server.closeAllConnections();
    await new Promise((resolve) => this._server.close(resolve));
  }

  public async waitForPolls(count: number): Promise<void> {
    while (this.polls.length < count) {
      await new Promise<void>((resolve) => this._onPoll.push(resolve));
    }
  }

  public answerPoll(index: number, count: number) {
    const Messages = Array.from({length: count}, (_, i) => {
      return {MessageId: `id_${i}`, ReceiptHandle: `${i}`, Body: BODY, MD5OfBody: BODY_MD5};
    });
    this._send(this.polls[index], count ? {Messages} : {});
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
      this._onPoll.splice(0).forEach((resolve) => resolve());
      return;
    }
    // Slow enough that a stop() that does not wait resolves first.
    await new Promise((resolve) => setTimeout(resolve, 30));
    if (operation === 'DeleteMessageBatch') {
      this.deleted += params.Entries.length;
      this._send(res, {Successful: params.Entries.map(({Id}: {Id: string}) => ({Id})), Failed: []});
    } else if (this.answerReleases) {
      this.released++;
      this._send(res, {});
    }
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

  [1, 9, 10].forEach((count) => {
    it(`soft: ${count} deletes and ${count} releases arrive before stop() resolves`, async () => {
      inst.on('message', (msg: Message) => msg.del());
      const deleting = inst.stop(true);
      server.answerPoll(0, count);
      (await deleting).should.eq(true);
      server.deleted.should.eq(count);

      inst.removeAllListeners('message');
      inst.on('message', (msg: Message) => msg.release());
      await inst.start();
      await server.waitForPolls(2);
      const releasing = inst.stop(true);
      server.answerPoll(1, count);
      (await releasing).should.eq(true);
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
    server.answerReleases = false;
    const received = new Promise((resolve) => inst.on('message', resolve));
    server.answerPoll(0, 1);
    await received;
    messages[0].release();
    (await inst.stop(false, 100)).should.eq(false);
  });
});
