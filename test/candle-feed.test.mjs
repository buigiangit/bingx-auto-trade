import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { test } from 'node:test';
import { BingXError } from '../src/bingx.mjs';
import { LiveCandleFeed } from '../src/candle-feed.mjs';
import { H1_MS, M1_MS, M5_MS, M15_MS } from '../src/strategy.mjs';

const ROLLOVER = Date.UTC(2026, 11, 16, 2, 45);

function sample(time) {
  const last = (at, width) => [{ openTime: Math.floor(at / width) * width - width }];
  return {
    skipH4: true,
    h1: last(time, H1_MS),
    m15: last(time, M15_MS),
    m5: last(time, M5_MS),
    m1: last(Math.floor(time / M5_MS) * M5_MS, M1_MS),
  };
}

function stepper() {
  const waits = [];
  return {
    waits,
    wait(ms, _value, { signal }) {
      signal.throwIfAborted();
      return new Promise((resolve, reject) => {
        const abort = () => reject(signal.reason);
        signal.addEventListener('abort', abort, { once: true });
        waits.push({ ms, advance() {
          signal.removeEventListener('abort', abort);
          resolve();
        } });
      });
    },
  };
}

test('background candles publish a new snapshot at the rollover and report elapsed wait', async t => {
  let time = ROLLOVER - 1_000;
  const logs = [];
  const { wait, waits } = stepper();
  const feed = new LiveCandleFeed({ symbol: 'BTC-USDT', read: async () => sample(time - 3_000),
    now: () => time, log: line => logs.push(line), wait });
  t.after(() => feed.close());
  let updates = 0;
  const off = feed.onUpdate(() => updates++);
  t.after(off);
  feed.start();
  await setImmediate();
  assert.equal(updates, 1);
  assert.equal(feed.forTime().snapshot?.m5.at(-1).openTime, ROLLOVER - 2 * M5_MS);
  assert.equal(waits[0].ms, 4_000);

  time = ROLLOVER + 1_400;
  assert.match(feed.forTime().message, /^\[MARKET_SYNC\].*BTC-USDT.*M5.*1400 ms/);
  assert.equal(feed.forTime().snapshot, undefined);
  time = ROLLOVER + 3_600;
  waits[0].advance();
  await setImmediate();
  assert.equal(updates, 2);
  assert.equal(feed.forTime().snapshot?.m5.at(-1).openTime, ROLLOVER - M5_MS);
  assert.match(logs.at(-1), /^\[MARKET_SYNC_READY\].*3600 ms/);
});

test('missing candles retry quickly while a rate limit observes the provider delay', async t => {
  const { wait, waits } = stepper();
  const errors = [
    new BingXError('BingX chưa xuất bản nến M5.', { missingClosedInterval: '5m' }),
    new BingXError('BingX trả HTTP 429.', { httpStatus: 429, retryAfterMs: 26_000 }),
  ];
  const feed = new LiveCandleFeed({ symbol: 'ETH-USDT',
    async read() { throw errors.shift(); },
    now: () => ROLLOVER + 4_000, log() {}, wait });
  t.after(() => feed.close());
  feed.start();
  await setImmediate();
  assert.equal(waits[0].ms, 2_000);
  assert.match(feed.forTime().message, /chưa xuất bản nến M5/);
  waits[0].advance();
  await setImmediate();
  assert.equal(waits[1].ms, 26_000);
  assert.match(feed.forTime().message, /HTTP 429/);
});
