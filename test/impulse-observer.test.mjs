import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { startImpulseObserver } from '../src/impulse-observer.mjs';
import { H1_MS, M1_MS, M5_MS, M15_MS } from '../src/strategy.mjs';

function bars(width, time, high, low) {
  const boundary = time - time % width;
  return Array.from({ length: 60 }, (_, index) => ({
    openTime: boundary - (60 - index) * width, open: 100, close: 100, high, low,
  }));
}

test('the public-only observer records a fast signal and TP from the same quote stream', { timeout: 3_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'bingx-impulse-session-'));
  const statePath = join(dir, 'shadow.json');
  const trigger = Date.UTC(2026, 11, 14, 12, 0, 20);
  let time = trigger - 1_230_000;
  const m15 = bars(M15_MS, trigger, 101, 99);
  m15.at(-7).high = 113;
  const { promise: contextReady, resolve: ready } = Promise.withResolvers();
  const logs = [];
  let feed;
  let stopped = false;
  const observer = startImpulseObserver({ symbol: 'ETH-USDT', statePath, notional: 50,
    readContracts: async () => [{ symbol: 'ETH-USDT', currency: 'USDT', pricePrecision: '2' }],
    readSnapshot: async () => ({ h1: bars(H1_MS, trigger, 102, 98), m15,
      m5: bars(M5_MS, trigger, 104, 96), m1: bars(M1_MS, trigger, 101, 99) }),
    now: () => time,
    log(line) {
      logs.push(line);
      if (line.startsWith('[FAST_CONTEXT]')) ready();
    },
    createFeed(symbol, handlers) {
      assert.equal(symbol, 'ETH-USDT');
      feed = handlers;
      return { start() {}, close() { stopped = true; } };
    },
  });
  t.after(() => { observer.close(); rmSync(dir, { recursive: true, force: true }); });
  await contextReady;

  function quote(timestamp, mid) {
    time = timestamp;
    feed.onBook({ timestamp, bid: mid - 0.01, ask: mid + 0.01, bidQty: 20, askQty: 20 });
  }
  for (let at = time; at <= trigger - 6_000; at += 1_000) {
    quote(at, 99.6);
    if (at % 5_000 === 0) feed.onTrade({ timestamp: at, id: String(at), price: 100, quantity: 1, side: 'BUY' });
  }
  for (const offset of [-5_800, -4_900, -4_000, -3_100, -2_200, -1_300, -500]) quote(trigger + offset, 99.6);
  feed.onTrade({ timestamp: trigger - 1_100, id: 'burst', price: 100, quantity: 3, side: 'BUY' });
  quote(trigger, 101.1);
  assert.ok(logs.every(line => !line.startsWith('[FAST_READY]')));
  quote(trigger + 800, 101.3);
  quote(trigger + 1_500, 113.2);

  const [record] = JSON.parse(readFileSync(statePath, 'utf8')).records;
  assert.equal(record.side, 'LONG');
  assert.equal(record.confirmationMs, 800);
  assert.equal(record.quoteAgeMs, 0);
  assert.equal(record.result.status, 'TP');
  assert.ok(record.result.netBps > 0);
  assert.equal(logs.filter(line => line.startsWith('[FAST_READY]')).length, 1);
  assert.equal(logs.filter(line => line.startsWith('[FAST_RESULT]')).length, 1);
  observer.close();
  assert.equal(stopped, true);
});
