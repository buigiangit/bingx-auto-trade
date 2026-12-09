import assert from 'node:assert/strict';
import test from 'node:test';
import { MomentumShadow } from '../src/momentum-shadow.mjs';
import { H1_MS, H4_MS, M5_MS, M15_MS } from '../src/strategy.mjs';

const BOUNDARY = 500 * H4_MS;

function market(direction, { volume = 300, broken = true } = {}) {
  const mirror = price => 1000 + direction * (price - 1000);
  const make = (width, prices) => prices.map((price, index) => ({
    openTime: BOUNDARY - width * (prices.length - index), open: mirror(price), close: mirror(price),
    high: mirror(price) + 1, low: mirror(price) - 1, volume: 100,
  }));
  const m5 = make(M5_MS, Array.from({ length: 60 }, (_, i) => 998.5 + i % 2 * 0.1));
  const prices = [998.6, 1002.05, 998.45, broken ? 1001.85 : 999.85].map(mirror);
  Object.assign(m5.at(-1), { open: prices[0], high: Math.max(prices[1], prices[2]),
    low: Math.min(prices[1], prices[2]), close: prices[3], volume });
  const m15 = Array(30).fill(999);
  m15[20] = 1030;
  const h1 = Array.from({ length: 100 }, (_, index) => 900 + index);
  return { h1: make(H1_MS, h1), m15: make(M15_MS, m15), m5 };
}

function newShadow(direction, settings, ratio = 2.2) {
  const snapshot = market(direction, settings);
  const messages = [], estimates = [];
  const shadow = new MomentumShadow({ log: line => messages.push(line), netRatio: levels => { estimates.push(levels); return ratio; } });
  const sample = (offset, seconds, spread = 0.02) => {
    const price = 1000 + direction * offset;
    shadow.observe(snapshot, { bid: direction === 1 ? price : price - spread,
      ask: direction === 1 ? price + spread : price, timestamp: BOUNDARY + seconds * 1_000 });
  };
  return { sample, messages, estimates };
}

for (const [direction, side] of [[1, 'LONG'], [-1, 'SHORT']]) {
  test(`observes ${side} only after a retest and subsequent executable quote`, () => {
    const { sample, messages, estimates } = newShadow(direction);
    sample(1.2, 6);
    assert.match(messages[0], new RegExp(`MOMENTUM_SCAN.*${side}.*Chờ giá quay lại`));
    assert.equal(estimates.length, 0);
    sample(0.04, 10);
    assert.match(messages[1], /MOMENTUM_RETEST/);
    sample(1.2, 15);
    assert.match(messages[2], /MOMENTUM_LATE/);
    assert.equal(estimates.length, 0);
    sample(0.34, 20);
    assert.match(messages[3], /MOMENTUM_READY.*R ròng 2\.2.*Chỉ quan sát/);
    assert.equal(estimates[0].entry, 1000 + direction * 0.34 + direction * 0.02);
    sample(0.36, 23);
    assert.equal(messages.length, 4);
  });
}

test('only scores volume-qualified breakouts, and protects retests with spread, cost and expiry checks', () => {
  for (const [settings, reason] of [[{ broken: false }, /Chưa xác nhận phá vùng/], [{ volume: 170 }, /Khối lượng dưới 1,8x/]]) {
    const { sample, messages, estimates } = newShadow(1, settings);
    sample(1, 5);
    sample(0.03, 10);
    sample(0.34, 15);
    assert.equal(messages.length, 1);
    assert.match(messages[0], reason);
    assert.equal(estimates.length, 0);
  }
  const { sample, messages, estimates } = newShadow(1, {}, 0.9);
  sample(1, 5);
  sample(0.03, 10);
  sample(0.34, 15, 0.35);
  sample(0.34, 18);
  sample(0.34, 15 * 60);
  assert.deepEqual(messages.map(message => /\[MOMENTUM_(\w+)\]/.exec(message)[1]),
    ['SCAN', 'RETEST', 'SPREAD', 'COST', 'EXPIRED']);
  assert.equal(estimates.length, 1);
});
