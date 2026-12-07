import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { DEFAULT_PAPER_CONFIG, PaperTrader } from '../src/paper.mjs';
import { H1_MS, H4_MS, M15_MS } from '../src/strategy.mjs';

const CLOSE_TIME = H4_MS * 400;
const SYMBOL = 'BTC-USDT';

function candle(openTime, open, high = open + 1, low = open - 1, close = open) {
  return { openTime, open, high, low, close };
}

function fixture(direction) {
  const higher = (width, count) => Array.from({ length: count }, (_, index) =>
    candle(CLOSE_TIME - (count - index) * width, 500 + direction * index));
  const prices = [...Array(30).fill(100), 100 - direction * 2, 100 + direction * 2];
  return {
    h4: higher(H4_MS, 220),
    h1: higher(H1_MS, 100),
    m15: prices.map((price, index) => candle(CLOSE_TIME - (prices.length - index) * M15_MS, price)),
  };
}

function options(t, config = DEFAULT_PAPER_CONFIG) {
  const directory = mkdtempSync(join(tmpdir(), 'bingx-paper-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return { statePath: join(directory, 'book.json'), symbol: SYMBOL, rewardRisk: 1.5, config };
}

test('stages LONG, resumes at next open, and assumes the stop for ambiguous wicks', (t) => {
  const params = options(t);
  const data = fixture(1);
  let trader = new PaperTrader(params);
  try {
    assert.deepEqual(trader.advance(data).map((event) => [event.type, event.side]), [['signal', 'LONG']]);
    const status = PaperTrader.readStatus(params.statePath, SYMBOL);
    assert.equal(status.position, null);
    assert.equal(status.pending.side, 'LONG');
    assert.throws(() => new PaperTrader(params), /khóa/);
    trader.close();

    trader = new PaperTrader(params);
    data.m15.push(candle(CLOSE_TIME, 100, 120, 80, 103));
    const [open, close] = trader.advance(data);
    assert.equal(open.type, 'open');
    assert.ok(Math.abs(open.price - 100.02) < 1e-10);
    assert.equal(close.reason, 'stop');
    assert.ok(close.netPnl < 0 && -close.netPnl <= 5);
    assert.deepEqual(trader.advance(data), []);
    assert.equal(trader.status().events.length, 3);
  } finally {
    trader.close();
  }
});

test('persists SHORT and fills a gap through its target at the target price', (t) => {
  const params = options(t);
  const data = fixture(-1);
  let trader = new PaperTrader(params);
  try {
    assert.equal(trader.advance(data)[0].side, 'SHORT');
    data.m15.push(candle(CLOSE_TIME, 100));
    const [open] = trader.advance(data);
    assert.equal(open.type, 'open');
    assert.ok(Math.abs(open.price - 99.98) < 1e-10);
    trader.close();

    trader = new PaperTrader(params);
    assert.equal(trader.status().position.side, 'SHORT');
    data.m15.push(candle(CLOSE_TIME + M15_MS, 90, 110, 89, 100));
    const [close] = trader.advance(data);
    assert.equal(close.reason, 'take');
    assert.equal(close.price, open.take);
    assert.ok(close.netPnl > 0);
  } finally {
    trader.close();
  }
});

test('fills a gap through a stop at the adverse slipped opening price', (t) => {
  const trader = new PaperTrader(options(t));
  const data = fixture(1);
  try {
    trader.advance(data);
    data.m15.push(candle(CLOSE_TIME, 100));
    const [open] = trader.advance(data);
    data.m15.push(candle(CLOSE_TIME + M15_MS, 90, 112, 89, 100));
    const [close] = trader.advance(data);
    assert.equal(close.reason, 'stop');
    assert.ok(Math.abs(close.price - 89.982) < 1e-10);
    assert.ok(close.price < open.stop && close.netPnl < -5);
  } finally {
    trader.close();
  }
});

test('leaves state intact when an M15 gap appears during replay', (t) => {
  const params = options(t);
  const trader = new PaperTrader(params);
  try {
    const first = candle(CLOSE_TIME, 100);
    assert.deepEqual(trader.advance({ h4: [], h1: [], m15: [first] }), []);
    const next = candle(CLOSE_TIME + M15_MS, 100);
    const afterGap = candle(CLOSE_TIME + 3 * M15_MS, 100);
    assert.throws(() => trader.advance({ h4: [], h1: [], m15: [first, next, afterGap] }), /Thiếu nến/);
    assert.equal(trader.status().cursor, first.openTime);
    assert.equal(PaperTrader.readStatus(params.statePath, SYMBOL).cursor, first.openTime);
  } finally {
    trader.close();
  }
});

test('reads saved settings without writes and frees the lock after config mismatch', (t) => {
  const params = options(t, { ...DEFAULT_PAPER_CONFIG, initialEquity: 1500 });
  assert.throws(() => PaperTrader.readStatus(params.statePath, SYMBOL), /Chưa có trạng thái/);
  assert.equal(existsSync(params.statePath), false);
  const trader = new PaperTrader(params);
  try {
    trader.advance({ h4: [], h1: [], m15: [candle(CLOSE_TIME, 100)] });
  } finally {
    trader.close();
  }
  assert.throws(() => new PaperTrader({ ...params, rewardRisk: 2 }), /cấu hình khác/);
  assert.equal(existsSync(`${params.statePath}.lock`), false);
  assert.equal(PaperTrader.readStatus(params.statePath, SYMBOL).config.initialEquity, 1500);
});

test('AI reviews one latest candidate using only aligned closed candles', async (t) => {
  const params = options(t);
  const data = fixture(1);
  data.h4.push(candle(CLOSE_TIME, 300));
  data.h1.push(candle(CLOSE_TIME, 300));
  let trader = new PaperTrader(params);
  let calls = 0;
  const filter = async ({ symbol, snapshot, signal }) => {
    calls++;
    assert.equal(symbol, SYMBOL);
    assert.equal(signal.side, 'LONG');
    assert.equal(signal.candleTime, CLOSE_TIME - M15_MS);
    assert.equal(snapshot.h4.at(-1).openTime, CLOSE_TIME - H4_MS);
    assert.equal(snapshot.h1.at(-1).openTime, CLOSE_TIME - H1_MS);
    assert.equal(snapshot.m15.at(-1).openTime, signal.candleTime);
    const reserved = PaperTrader.readStatus(params.statePath, SYMBOL);
    assert.equal(reserved.cursor, signal.candleTime);
    assert.equal(reserved.pending, null);
    assert.deepEqual(reserved.events.map(({ type, decision }) => [type, decision]), [['ai', 'skip']]);
    assert.throws(() => trader.advance(data), /Đang chờ AI/);
    signal.side = 'SHORT';
    return { decision: 'approve', reason: 'Đồng thuận.' };
  };
  try {
    assert.deepEqual((await trader.advanceWithAI(data, filter)).map(({ type, side, decision }) =>
      [type, side, decision]), [['ai', 'LONG', 'approve'], ['signal', 'LONG', undefined]]);
    assert.deepEqual(await trader.advanceWithAI(data, filter), []);
    trader.close();

    trader = new PaperTrader(params);
    assert.deepEqual(await trader.advanceWithAI(data, filter), []);
    data.m15.push(candle(CLOSE_TIME, 100, 120, 80, 103));
    assert.deepEqual((await trader.advanceWithAI(data, filter)).map(({ type }) => type), ['open', 'close']);
    assert.equal(calls, 1);
  } finally {
    trader.close();
  }
});

test('AI skips catch-up candidates without creating retrospective paper orders', async (t) => {
  const params = options(t);
  const data = fixture(1);
  const trader = new PaperTrader(params);
  let calls = 0;
  const filter = async () => {
    calls++;
    return { decision: 'approve', reason: 'Đồng thuận.' };
  };
  try {
    trader.advance({ ...data, m15: data.m15.slice(0, -1) });
    data.m15.push(candle(CLOSE_TIME, 100, 120, 80, 103));
    const events = await trader.advanceWithAI(data, filter);
    assert.deepEqual(events.map(({ type, decision }) => [type, decision]), [['ai', 'skip']]);
    assert.equal(events[0].candleTime, CLOSE_TIME - M15_MS);
    assert.equal(trader.status().pending, null);
    assert.equal(trader.status().position, null);
    assert.equal(calls, 0);
  } finally {
    trader.close();
  }
});

for (const [scenario, reply] of [
  ['declines', async () => ({ decision: 'skip', reason: 'Thiếu xác nhận.' })],
  ['gets malformed output', async () => ({ decision: 'approve' })],
  ['gets an exception', async () => { throw new Error('private provider details'); }],
]) {
  test(`AI ${scenario} without opening a position or retrying the candidate`, async (t) => {
    const params = options(t);
    const data = fixture(1);
    let trader = new PaperTrader(params);
    let calls = 0;
    const filter = async () => {
      calls++;
      return reply();
    };
    try {
      const decisions = await trader.advanceWithAI(data, filter);
      assert.equal(decisions.length, 1);
      assert.equal(decisions[0].decision, 'skip');
      assert.doesNotMatch(decisions[0].reason, /private provider details/);
      assert.equal(trader.status().pending, null);
      trader.close();

      trader = new PaperTrader(params);
      assert.deepEqual(await trader.advanceWithAI(data, filter), []);
      assert.equal(calls, 1);
    } finally {
      trader.close();
    }
  });
}
