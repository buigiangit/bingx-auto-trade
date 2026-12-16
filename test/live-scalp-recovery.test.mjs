import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { ExchangeTrader } from '../src/exchange.mjs';
import { StateFile } from '../src/state.mjs';
import { H1_MS, H4_MS, M1_MS, M5_MS, M15_MS } from '../src/strategy.mjs';

const SYMBOL = 'BTC-USDT';
const BOUNDARY = 400 * H4_MS;

function bars(interval, prices) {
  return prices.map((price, i) => ({
    openTime: BOUNDARY - (prices.length - i) * interval,
    open: price, close: price, low: price - 1, high: price + 1, volume: 100,
  }));
}

function market() {
  const m15 = Array(30).fill(1016);
  m15[20] = 1018;
  m15[24] = 1001;
  const m5 = bars(M5_MS, Array.from({ length: 60 }, (_, i) => 1004 + (i % 2) / 10));
  Object.assign(m5.at(-1), { open: 1003, close: 1001, low: 1000, high: 1007, volume: 150 });
  return {
    skipH4: true,
    h1: bars(H1_MS, Array.from({ length: 100 }, (_, i) => 500 + i)),
    m15: bars(M15_MS, m15),
    m5,
    m1: bars(M1_MS, [1002, 1003, 1002, 1002.5, 1001.9]),
  };
}

function setup(t, options) {
  const directory = mkdtempSync(join(tmpdir(), 'bingx-live-scalp-recovery-'));
  const statePath = join(directory, 'state.json');
  const book = [];
  const submissions = [];
  const protection = [];
  const positions = [];
  let now = BOUNDARY + 15_000;
  let order;
  let lastBook;
  let reads = 0;
  const client = {
    mode: 'live',
    now: () => now,
    async syncClock() {},
    async snapshot(symbol) {
      assert.equal(symbol, SYMBOL);
      return market();
    },
    async publicGet(path) {
      if (path.endsWith('/quote/contracts')) {
        return [{ symbol: SYMBOL, currency: 'USDT', status: 1, apiStateOpen: true, apiStateClose: true,
          pricePrecision: 1, quantityPrecision: 4, tradeMinQuantity: '0.0001', tradeMinUSDT: '2' }];
      }
      assert.match(path, /\/quote\/bookTicker$/);
      reads++;
      lastBook = book.shift() ?? assert.fail('Unexpected REST book read');
      return { symbol: SYMBOL, bid_price: (lastBook - 0.1).toFixed(2), ask_price: lastBook.toFixed(2), time: now - 1_000 };
    },
    async signedGet(path) {
      if (path.endsWith('/positionSide/dual')) return { dualSidePosition: false };
      if (path.endsWith('/openOrders')) return { orders: protection };
      if (path.endsWith('/positions')) return positions;
      assert.match(path, /\/trade\/order$/);
      return { order };
    },
    async signedPost(path, params) {
      assert.match(path, /\/trade\/order$/);
      assert.equal(StateFile.read(statePath).intent.state, 'awaiting');
      assert.equal(params.symbol, SYMBOL);
      assert.equal(params.side, 'BUY');
      const avgPrice = lastBook.toFixed(2);
      order = { ...params, status: 'FILLED', origQty: params.quantity, executedQty: params.quantity, avgPrice };
      const native = { symbol: SYMBOL, side: 'SELL', positionSide: 'BOTH', workingType: 'CONTRACT_PRICE',
        status: 'NEW', origQty: params.quantity, executedQty: '0', reduceOnly: true };
      protection.push(
        { ...native, orderId: '10001', ...JSON.parse(params.stopLoss) },
        { ...native, orderId: '10002', ...JSON.parse(params.takeProfit) },
      );
      positions.push({ symbol: SYMBOL, positionSide: 'LONG', positionAmt: params.quantity, avgPrice });
      submissions.push(params);
      return { order };
    },
  };
  const trader = new ExchangeTrader({ statePath, symbol: SYMBOL, notional: '25', rewardRisk: 1.5,
    client, accountIdentity: 'test', intrabar: true, skipH4: true, entryMode: 'combined', ...options });
  t.after(() => {
    trader.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return { trader, book, submissions, clock: () => now, advance: ms => { now += ms; },
    bookReads: () => reads, state: () => StateFile.read(statePath) };
}

function approve(signal) {
  return { decision: 'approve', reason: 'Nhịp hồi và SL hợp lệ.', stopLossPrice: signal.allowedStops[0] };
}

test('a triggered scalp can renew a timed-out preapproval in the same M5', async t => {
  const reviews = [];
  const { trader, book, submissions, advance, state } = setup(t, {
    async entryFilter({ signal }) {
      reviews.push(signal);
      return approve(signal);
    },
  });
  book.push(1003.25);
  assert.match(await trader.cycle(), /SCALP_ARMED/);
  assert.equal(submissions.length, 0);

  advance(121_000);
  book.push(1003.7, 1003.75);
  assert.match(await trader.cycle(), /đã xác nhận SL\/TP/);
  assert.equal(reviews.length, 2);
  assert.equal(reviews[0].candleTime, reviews[1].candleTime);
  assert.ok(reviews[0].book.bid < reviews[0].scalp.triggerPrice);
  assert.ok(reviews[1].book.bid >= reviews[1].scalp.triggerPrice);
  assert.equal(submissions.length, 1);
  assert.equal(state().intent.state, 'protected');
});

test('a pretrigger AI skip permits one triggered review and an actual-trigger skip stays binding', async t => {
  const reviews = [];
  const { trader, book, submissions, advance, state } = setup(t, {
    async entryFilter({ signal }) {
      reviews.push(signal);
      return { decision: 'skip', reason: 'Cần xác nhận thêm.' };
    },
  });
  book.push(1003.25);
  await trader.cycle();
  assert.equal(reviews.length, 1);

  advance(10_000);
  book.push(1003.7);
  await trader.cycle();
  assert.equal(reviews.length, 2);
  assert.ok(reviews[0].book.bid < reviews[0].scalp.triggerPrice);
  assert.ok(reviews[1].book.bid >= reviews[1].scalp.triggerPrice);

  advance(10_000);
  book.push(1003.75);
  await trader.cycle();
  assert.equal(reviews.length, 2);
  assert.equal(submissions.length, 0);
  assert.equal(state().intent, null);
});

for (const decision of ['approve', 'skip']) {
  test(`a scalp pullback with pretrigger ${decision} stays invalidated after price recovers`, async t => {
    let reviews = 0;
    const { trader, book, submissions, advance } = setup(t, {
      async entryFilter({ signal }) {
        reviews++;
        return decision === 'approve' ? approve(signal) : { decision, reason: 'Cần xác nhận thêm.' };
      },
    });
    book.push(1003.25);
    await trader.cycle();
    assert.equal(reviews, 1);
    advance(10_000);
    book.push(1000);
    assert.match(await trader.cycle(), /SCALP_INVALIDATED/);
    advance(10_000);
    book.push(1003.7);
    assert.match(await trader.cycle(), /SCALP_INVALIDATED/);
    assert.equal(reviews, 1);
    assert.equal(submissions.length, 0);
  });
}

test('combined scalp uses H1 direction after AI WAIT and still sends the entry to the separate AI review', async t => {
  const reviews = [];
  let directionCalls = 0;
  const { trader, book, submissions } = setup(t, {
    async directionFilter() {
      directionCalls++;
      return { direction: 'WAIT', reason: 'Cần thêm dữ liệu.' };
    },
    async entryFilter({ signal }) {
      reviews.push(signal);
      return approve(signal);
    },
  });
  book.push(1003.7, 1003.75, 1003.75);
  assert.match(await trader.cycle(), /đã xác nhận SL\/TP/);
  assert.equal(directionCalls, 1);
  assert.equal(reviews.length, 1);
  assert.equal(reviews[0].side, 'LONG');
  assert.equal(reviews[0].scalp.h1, 'LONG');
  assert.notEqual(reviews[0].scalp.directionSource, 'AI');
  assert.equal(submissions.length, 1);
});

test('live bookTicker feeds the first scalp scan while the final executable quote comes from REST', async t => {
  const { trader, book, submissions, bookReads, clock } = setup(t, {
    priceFeed: {
      get latest() { return { timestamp: clock() - 1_000, bid: 1003.6, ask: 1003.7 }; },
    },
    async entryFilter({ signal }) { return approve(signal); },
  });
  book.push(1003.75);
  assert.match(await trader.cycle(), /đã xác nhận SL\/TP/);
  assert.equal(bookReads(), 1);
  assert.equal(submissions.length, 1);
});

test('a stale streamed breakout falls back to the actual REST book before any order', async t => {
  const { trader, book, submissions, bookReads, clock } = setup(t, {
    priceFeed: {
      get latest() { return { timestamp: clock() - 6_000, bid: 1003.6, ask: 1003.7 }; },
    },
    async entryFilter({ signal }) { return approve(signal); },
  });
  book.push(1003.25);
  assert.match(await trader.cycle(), /SCALP_ARMED/);
  assert.equal(bookReads(), 1);
  assert.equal(submissions.length, 0);
});
