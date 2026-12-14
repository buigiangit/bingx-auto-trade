import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ImpulseDetector } from '../src/impulse.mjs';
import { H1_MS, M1_MS, M5_MS, M15_MS } from '../src/strategy.mjs';

const BOUNDARY = Date.UTC(2026, 11, 14, 12);
const TRIGGER = BOUNDARY + 20_000;

function candles(interval, time, { high, low, missing = 0 }) {
  const boundary = Math.floor(time / interval) * interval;
  return Array.from({ length: 60 }, (_, index) => ({
    openTime: boundary - (60 + missing - index) * interval, open: 100, close: 100, high, low,
  }));
}

function snapshot(time = TRIGGER, options = {}) {
  const { m5Missing = 0, m5Hole, obstacle = 113 } = options;
  const m15 = candles(M15_MS, time, { high: 101, low: 99 });
  m15.at(-7).high = obstacle;
  m15.at(-7).low = 200 - obstacle;
  const m5 = candles(M5_MS, time, { high: 104, low: 96, missing: m5Missing });
  if (m5Hole) m5.splice(-3, 1);
  return {
    m1: candles(M1_MS, time, { high: 101, low: 99 }),
    m5,
    m15,
    h1: candles(H1_MS, time, { high: 102, low: 98 }),
  };
}

function book(timestamp, mid, quantity = 20, spread = 0.02) {
  return { timestamp, bid: mid - spread / 2, ask: mid + spread / 2, bidQty: quantity, askQty: quantity };
}

function quote(detector, time, mid, quantity, spread) {
  return detector.onQuote(book(time, mid, quantity, spread), time);
}

function warm(detector, trigger) {
  const baselineEnd = Math.floor((trigger - 5_000) / 5_000) * 5_000;
  const start = baselineEnd - 1_225_000;
  quote(detector, start, 100);
  for (let time = start; time < baselineEnd; time += 5_000) {
    assert.equal(detector.onTrade({ timestamp: time, id: String(time), price: 100, quantity: 1, side: 'BUY' }, time), true);
  }
}

function setup({ trigger = TRIGGER, side = 'LONG', warmUp = true, flowQuantity = 3, options = {}, ...settings } = {}) {
  const detector = new ImpulseDetector({ symbol: 'ETH-USDT', tickSize: 0.01, ...settings });
  if (warmUp) warm(detector, trigger);
  detector.setSnapshot(snapshot(trigger, options));
  const direction = side === 'LONG' ? 1 : -1;
  const reflecting = value => 100 + direction * (value - 100);
  for (const offset of [-5800, -4900, -4000, -3100, -2200, -1300, -500]) {
    quote(detector, trigger + offset, reflecting(99.6));
  }
  const trade = { timestamp: trigger - 1_100, id: 'impulse', price: 100, quantity: flowQuantity,
    side: side === 'LONG' ? 'BUY' : 'SELL' };
  assert.equal(detector.onTrade(trade, trigger - 1_100), true);
  return { detector, trade, cross: () => quote(detector, trigger, reflecting(101.1)),
    confirm: (delay = 800, mid = 101.3, quantity) => quote(detector, trigger + delay, reflecting(mid), quantity) };
}

test('a sustained breakout can qualify both directions without retest or a new candle', () => {
  for (const side of ['LONG', 'SHORT']) {
    const { detector, trade, cross, confirm } = setup({ side, notional: 100 });
    assert.equal(detector.onTrade(trade, trade.timestamp + 50), false, 'duplicate trade ID');
    assert.equal(cross().code, 'FAST_HOLD');
    assert.equal(confirm(600).code, 'FAST_HOLD');
    const result = confirm();
    assert.equal(result.code, 'FAST_READY');
    assert.equal(result.signal.side, side);
    assert.equal(result.signal.score, 9);
    assert.equal(result.signal.volumeRatio, 3);
    assert.equal(result.signal.directionalFlow, 1);
    assert.equal(result.signal.triggerTime, TRIGGER);
    assert.equal(result.signal.timestamp, TRIGGER + 800);
    assert.equal(result.signal.entry, side === 'LONG' ? result.signal.quote.ask : result.signal.quote.bid);
    const direction = side === 'LONG' ? 1 : -1;
    assert.ok(direction * (result.signal.entry - result.signal.stop) > 0);
    assert.ok(direction * (result.signal.target - result.signal.entry) > 0);
    assert.equal(confirm(900).code, 'FAST_DUPLICATE');
  }
});

test('the detector rejects a wick, chasing the move, and an insufficient executable quote size', () => {
  const wick = setup();
  assert.equal(wick.cross().code, 'FAST_HOLD');
  assert.equal(wick.confirm(800, 100.8).code, 'FAST_REENTERED');
  assert.equal(wick.confirm(900, 100.8).code, 'FAST_RANGE');

  const chasing = setup();
  assert.equal(chasing.cross().code, 'FAST_HOLD');
  assert.equal(chasing.confirm(800, 103.1).code, 'FAST_LATE');
  assert.equal(chasing.confirm(900, 102.2).code, 'FAST_RANGE');

  const thin = setup({ notional: 100 });
  assert.equal(thin.cross().code, 'FAST_HOLD');
  assert.equal(thin.confirm(800, 101.3, 0.9).code, 'FAST_DEPTH');
});

test('cost, sparse or missing flow history, and the independently configured score all gate readiness', () => {
  const closeObstacle = setup({ options: { obstacle: 101.5 } });
  assert.equal(closeObstacle.cross().code, 'FAST_HOLD');
  assert.equal(closeObstacle.confirm().code, 'FAST_COST');

  const coldTradeHistory = setup({ warmUp: false });
  assert.equal(coldTradeHistory.cross().code, 'FAST_HOLD');
  assert.equal(coldTradeHistory.confirm().code, 'FAST_FLOW_DATA');

  const higherScore = setup({ minScore: 10 });
  assert.equal(higherScore.cross().code, 'FAST_HOLD');
  const score = higherScore.confirm();
  assert.equal(score.code, 'FAST_SCORE');
  assert.equal(score.score, 9);
});

test('a trade that arrived before a quote is excluded until its exchange time is reached', () => {
  const { detector, cross, confirm } = setup({ flowQuantity: 0.5 });
  assert.equal(cross().code, 'FAST_HOLD');
  assert.equal(detector.onTrade({ timestamp: TRIGGER + 900, id: 'future-trade',
    price: 100, quantity: 3, side: 'BUY' }, TRIGGER + 800), true);
  const first = confirm(800);
  assert.equal(first.code, 'FAST_FLOW');
  assert.equal(first.volumeRatio, 0.5);
  const result = confirm(900);
  assert.equal(result.code, 'FAST_READY');
  assert.equal(result.signal.volumeRatio, 3.5);
});

test('one delayed M5 candle allows a narrow rollover window, but gaps and long delays do not', () => {
  const rollover = setup({ trigger: BOUNDARY + 500, options: { m5Missing: 1 } });
  assert.equal(rollover.cross().code, 'FAST_HOLD');
  const ready = rollover.confirm();
  assert.equal(ready.code, 'FAST_READY');
  assert.equal(ready.signal.m5Close, BOUNDARY - M5_MS);

  const stale = setup({ options: { m5Missing: 1 } });
  assert.equal(stale.cross().code, 'FAST_CONTEXT');

  const gap = setup({ options: { m5Hole: true } });
  assert.equal(gap.cross().code, 'FAST_CONTEXT');
});

test('a stream reset discards the warm baseline and stale or disconnected quotes cannot confirm a cross', () => {
  const model = setup();
  assert.equal(model.cross().code, 'FAST_HOLD');
  assert.equal(model.detector.onQuote(book(TRIGGER + 800, 101.3), TRIGGER + 2_000).code, 'FAST_DATA_GAP');
  assert.equal(model.confirm(900).code, 'FAST_RANGE');
  model.detector.reset();
  assert.equal(quote(model.detector, TRIGGER + 1_000, 99.6).code, 'FAST_DATA_GAP');
  assert.equal(quote(model.detector, TRIGGER + 1_500, 101.3).code, 'FAST_HOLD');
  assert.equal(quote(model.detector, TRIGGER + 2_300, 101.3).code, 'FAST_DATA_GAP');

  const disconnected = setup();
  assert.equal(disconnected.cross().code, 'FAST_HOLD');
  assert.equal(disconnected.confirm(1_200).code, 'FAST_DATA_GAP');
});
