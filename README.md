[![Npm Version](https://img.shields.io/npm/v/squiss-ts.svg?style=popout)](https://www.npmjs.com/package/squiss-ts)
[![node](https://img.shields.io/node/v-lts/squiss-ts)](https://travis-ci.com/PruvoNet/squiss-ts)
[![Build Status](https://github.com/PruvoNet/squiss-ts/actions/workflows/ci.yml/badge.svg?branch=master)](https://travis-ci.com/PruvoNet/squiss-ts)
[![Code Coverage](https://qlty.sh/gh/PruvoNet/projects/squiss-ts/coverage.svg)](https://qlty.sh/gh/PruvoNet/projects/squiss-ts)
[![Maintainability](https://qlty.sh/gh/PruvoNet/projects/squiss-ts/maintainability.svg)](https://qlty.sh/gh/PruvoNet/projects/squiss-ts)
[![Known Vulnerabilities](https://snyk.io/test/github/PruvoNet/squiss-ts/badge.svg?targetFile=package.json)](https://snyk.io/test/github/PruvoNet/squiss-ts?targetFile=package.json)

<p align="center">
  <a href="https://squiss-ts.pruvo.com"><img src="https://github.com/PruvoNet/squiss-ts/blob/docs/source/images/logo.png?raw=true" /></a>
</p>

# Squiss-TS 
High-volume Amazon SQS Poller and single-queue client for Node.js 16 and up with full typescript support  
The library is production ready and is being stress used in a full blown production environment

## Main features
- Control how many messages can be handled at any given point
- Efficiently auto pull new messages when concurrency is not fully utilized
- Easy message lifecycle management
- Options to auto renew messages visibility timeout for long message processing
- Option to automatically gzip incoming and outgoing messages (based on message size) to decrease message sizes and save SQS costs
- Option to auto upload large messages to s3 and retrieve the message from s3 upon receive, in order to decrease message sizes, save SQS costs and be able to send messages bigger than SQS size limit
- Full typescript support

## Documentation

Please see full documentation <a href="https://squiss-ts.pruvo.com">here</a>

## Quick example
```typescript
import {Squiss, Message} from 'squiss-ts';

const awsConfig = {
  credentials: {
    accessKeyId: 'accessKeyId',
    secretAccessKey: 'secretAccessKey',
  },
  region: '<region>',
};

const squiss = new Squiss({
  awsConfig,
  queueName: 'my-sqs-queue',
  bodyFormat: 'json',
  maxInFlight: 15
});

squiss.on('message', (message: Message) => {
  console.log(`${message.body.name} says: ${JSON.stringify(message.body.message)} and has attripute p1 with value ${message.attributes.p1}`);
  message.del();
});

squiss.start();

const messageToSend = {
    name: 'messageName',
    message: {
        a: 1,
        b: 2,
    },
};

const propsToSend = {
    p1: 1,
    p2: 2,
};

squiss.sendMessage(messageToSend, 0, propsToSend);
```

## Install
```bash
npm install squiss-ts
```

## How it works
Squiss processes as many messages simultaneously as possible.  
Set the [maxInFlight](https://squiss-ts.pruvo.com/#squiss-class-constructor-options-polling-options-maxinflight) option to the number of messages your app can handle at one time without choking, and Squiss will keep
that many messages flowing through your app, grabbing more as you mark each message as handled or ready for deletion.  
If the queue is empty, Squiss will maintain an open connection to SQS, waiting for any messages that appear in real time.  
Squiss can also handle renewing the visibility timeout for your messages until you handle the message, or message handling time 
(set up by you) has passed (see [autoExtendTimeout](https://squiss-ts.pruvo.com/#squiss-class-constructor-options-auto-extend-options-autoextendtimeout)).  
Bonus: Squiss will also automatically handle the message attributes formatting and parsing when receiving and sending messages. 

## Stopping
`stop(soft?: boolean, timeout?: number): Promise<boolean>` stops polling, then waits for the messages in progress and their deletes and releases.

| Call | Open receive request |
|---|---|
| `squiss.stop()` | Is aborted. SQS can still deliver messages into it: no process gets them, and they stay hidden until their visibility timeout ends. |
| `squiss.stop(true)` | Is left to end. Squiss then waits for the messages it brought. Use it for a graceful shutdown. |

- A soft stop can take up to `receiveWaitTimeSecs` (20 seconds by default) longer, or more if the AWS SDK retries the request. To limit it, pass a `timeout` or lower `receiveWaitTimeSecs`.
- `timeout` is the longest time in milliseconds to wait for the open request, the messages in progress, and the deletes and releases that are sent. `stop` returns `false` when it passes first. It does not limit the queued deletes that `stop` sends last.
- `false` can mean that only the receive request was still open, with no message in progress. A soft stop does not abort that request, so it can still bring messages after `stop` returns `false`.
- `false` can also mean that a delete or release had no answer yet. If the process exits then, SQS can deliver that message again.
- `true` means that the wait ended in time, not that every request succeeded. After a hard stop, the aborted receive request can still be closing. A failed delete emits `error` or `delError`. After a failed `message.release()`, `message.isHandled()` is `false`.
- Without a `timeout`, `stop` waits until every message is handled and the deletes and releases that are sent, also during the wait, have ended.
- Wait for `stop` to resolve before you call `start`, if its result matters. After a `start`, `stop` can also wait for new messages, and it can resolve before the deletes and releases that are sent have ended.
- `stop` also waits for a failed delete or release that a handler tries again, if the handler does so at once. It does not wait for a later try, for example after a delay.
- Pass a `timeout` when a handler tries failed requests again: if the request always fails, `stop` does not end without one.

```typescript
process.once('SIGTERM', async () => {
  const drained = await squiss.stop(true, 60000);
  process.exit(drained ? 0 : 1);
});
```

## Upgrading to version 6
- **Breaking:** `stop(true)` now waits for the open receive request and its messages. Before, it did not wait for the request. Make sure that your shutdown time limit allows for it, or pass a `timeout`.
- `stop(true, timeout)`: the `timeout` now also covers the open receive request.
- `stop(false, timeout)` and `stop(true, timeout)`: the `timeout` now also covers the deletes and releases that are already sent. Both can now return `false` where version 5 returned `true`.
- `stop()` and `stop(true)` now also wait for delete and release requests that are already sent.
- `start()` right after `stop()` now polls again. Before, Squiss could stay idle.
- `inFlight` now counts a message only once when you try a failed delete or release again. Before, `stop()` could return too early or never.

## Versions
Squiss supports Node 6 LTS and higher.

## Credits
This project is a typescript port (with better performance, bug fixes and new features) of the wonderful and unmaintnaed project [TomFrost/Squiss](https://www.github.com/TomFrost/Squiss)  
Squiss was originally created at [TechnologyAdvice](http://www.technologyadvice.com) in Nashville, TN.

## Contributing

All contributions are happily welcomed!  
Please make all pull requests to the `master` branch from your fork and ensure tests pass locally.
