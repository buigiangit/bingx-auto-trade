import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluate, evaluateM5, inspectM5, H1_MS, H4_MS, M5_MS, M15_MS } from '../src/strategy.mjs';

const CLOSE_TIME = H4_MS * 400;

function candle(openTime, price) {
  return { openTime, open: price, high: price + 1, low: price - 1, close: price };
}

function trend(interval, count, direction) {
  return Array.from({ length: count }, (_, index) => (
    candle(CLOSE_TIME - (count - index) * interval, 500 + direction * index)
  ));
}

function pullback(direction, closeTime = CLOSE_TIME) {
  const prices = [...Array(30).fill(100), 100 - direction * 2, 100 + direction * 2];
  return prices.map((price, index) => (
    candle(closeTime - (prices.length - index) * M15_MS, price)
  ));
}

for (const [direction, side] of [[1, 'LONG'], [-1, 'SHORT']]) {
  test(`${side} uses the closed M15 crossing and skips unclosed H1 and H4`, () => {
    const h4 = trend(H4_MS, 220, direction);
    const h1 = trend(H1_MS, 100, direction);
    const m15 = pullback(direction);
    const signal = evaluate(h4, h1, m15);
    assert.equal(signal.side, side);
    assert.equal(signal.candleTime, CLOSE_TIME - M15_MS);
    assert.ok(Math.abs(signal.stopDistance - 5.228061224489796) < 1e-12);
    assert.equal(signal.takeDistance, signal.stopDistance * 1.5);

    const oppositePrice = direction === 1 ? 300 : 800;
    h4.push(candle(CLOSE_TIME, oppositePrice));
    h1.push(candle(CLOSE_TIME, oppositePrice));
    assert.deepEqual(evaluate(h4, h1, m15), signal);
    assert.equal(evaluate(h4, h1, pullback(direction, CLOSE_TIME + M15_MS)).side, side);
    const differentReward = evaluate(h4, h1, m15, 2);
    assert.equal(differentReward.takeDistance, signal.stopDistance * 2);
  });
}

test('disagreeing trends, stale H4, and missing M15 history suppress signals', () => {
  const h4 = trend(H4_MS, 220, 1);
  const h1 = trend(H1_MS, 100, 1);
  const m15 = pullback(1);
  assert.equal(evaluate(h4, trend(H1_MS, 100, -1), m15), null);
  assert.equal(evaluate(h4.slice(0, -1), h1, m15), null);
  assert.equal(evaluate(h4, h1, [...m15.slice(0, -2), m15.at(-1)]), null);
});

test('an M15 candle must cross the EMA and end at a timeframe boundary', () => {
  const h4 = trend(H4_MS, 220, 1);
  const h1 = trend(H1_MS, 100, 1);
  const m15 = pullback(1);
  m15[m15.length - 2] = candle(CLOSE_TIME - 2 * M15_MS, 102);
  assert.equal(evaluate(h4, h1, m15), null);

  const misaligned = pullback(1);
  misaligned.at(-1).openTime += 1;
  assert.equal(evaluate(h4, h1, misaligned), null);
  assert.throws(() => evaluate(h4, h1, pullback(1), Infinity), RangeError);
});

for (const [direction, side] of [[1, 'LONG'], [-1, 'SHORT']]) {
  test(`${side} can enter from a ticker crossing during a still-open M5 candle`, () => {
    const data = {
      h4: trend(H4_MS, 220, direction),
      h1: trend(H1_MS, 100, direction),
      m15: pullback(direction),
      m5: trend(M5_MS, 60, direction).map((bar, i) =>
        candle(bar.openTime, 100 + direction * (i === 59 ? 4 : i / 10))),
    };
    const quote = { timestamp: CLOSE_TIME + 20_000, price: 100 + direction * 6 };
    const signal = evaluateM5(data, quote);
    assert.equal(signal.side, side);
    assert.equal(signal.candleTime, CLOSE_TIME);
    assert.equal(signal.observedAt, quote.timestamp);
    assert.equal(signal.takeDistance, signal.stopDistance * 1.5);
    const waiting = inspectM5(data, { ...quote, price: 100 + direction * 4 });
    assert.equal(waiting.signal, null);
    assert.equal(waiting.code, `M5_CROSS_${side}`);
    assert.match(waiting.reason, /Giá M5 .* EMA20/);
    assert.equal(inspectM5({ ...data, m15: pullback(-direction) }, quote).code, `M15_${side}`);
    assert.equal(inspectM5({ ...data, h1: trend(H1_MS, 100, -direction) }, quote).code, 'H1_DIRECTION');
    assert.equal(inspectM5(data, { ...quote, timestamp: CLOSE_TIME + M5_MS }).code, 'M5_HISTORY');
    const extended = data.m5.slice();
    extended[extended.length - 1] = candle(CLOSE_TIME - M5_MS, 100 + direction * 6);
    assert.equal(inspectM5({ ...data, m5: extended }, quote).code, `M5_PULLBACK_${side}`);
  });
}
