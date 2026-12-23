import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { runShadow, ScalpShadow } from '../research/scalp-shadow.mjs';
import { OpenAIAnalysisError, OpenAIAnalyzer } from '../src/ai.mjs';
import { inspectScalp } from '../src/scalp.mjs';
import { BingXError } from '../src/bingx.mjs';
import { ExchangeTrader } from '../src/exchange.mjs';
import { StateFile } from '../src/state.mjs';
import { H1_MS, H4_MS, M1_MS, M5_MS, M15_MS } from '../src/strategy.mjs';

const CLOSE_TIME = 400 * H4_MS;
const SYMBOL = 'BTC-USDT';

function candle(openTime, price) {
  return { openTime, open: price, low: price - 1, high: price + 1, close: price };
}

function candles(interval, prices, closeTime = CLOSE_TIME) {
  const boundary = Math.floor(closeTime / interval) * interval;
  return prices.map((price, index) => candle(boundary - (prices.length - index) * interval, price));
}

function snapshot(direction, closeTime = CLOSE_TIME) {
  return {
    h4: candles(H4_MS, Array.from({ length: 220 }, (_, index) => 500 + direction * index), closeTime),
    h1: candles(H1_MS, Array.from({ length: 100 }, (_, index) => 500 + direction * index), closeTime),
    m15: candles(M15_MS, [...Array(30).fill(100), 100 - direction * 2, 100 + direction * 2], closeTime),
  };
}

function makeExchange(t, { mode = 'vst', side = 'LONG', ...options } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'bingx-exchange-'));
  t.after(() => rmSync(directory, { recursive: true }));
  const statePath = join(directory, 'state.json');
  const direction = side === 'LONG' ? 1 : -1;
  const client = {
    mode,
    time: CLOSE_TIME + 2_000,
    quotePrice: 100 + direction * 2,
    quoteAge: 1_000,
    quoteCalls: 0,
    orders: [],
    positions: [],
    submissions: [],
    order: null,
    timeout: false,
    now() { return this.time; },
    async syncClock() {},
    async snapshot() { return snapshot(direction); },
    async publicGet(path) {
      if (path.endsWith('/ticker/price')) {
        this.quoteCalls += 1;
        return { symbol: SYMBOL, price: String(this.quotePrice), time: this.time - this.quoteAge };
      }
      assert.match(path, /\/quote\/contracts$/);
      return [{
        symbol: SYMBOL, currency: 'USDT', status: 1, apiStateOpen: 'true', apiStateClose: 'true',
        quantityPrecision: 4, pricePrecision: 1, tradeMinQuantity: 0.0001, tradeMinUSDT: 2,
      }];
    },
    async signedGet(path) {
      if (path.endsWith('/positionSide/dual')) return { dualSidePosition: 'false' };
      if (path.endsWith('/openOrders')) return { orders: this.orders };
      if (path.endsWith('/positions')) return this.positions;
      assert.match(path, /\/trade\/order$/);
      if (!this.order) throw new Error('order unknown');
      return { order: this.order };
    },
    async signedPost(path, params) {
      assert.match(path, /\/trade\/order$/);
      assert.equal(StateFile.read(statePath).intent.state, 'awaiting');
      assert.equal(StateFile.read(statePath).intent.clientId, params.clientOrderId);
      this.submissions.push(params);
      if (this.timeout) throw new Error('write timeout');
      this.fill();
    },
    fill() {
      const params = this.submissions.at(-1);
      const fillPrice = String(this.quotePrice);
      this.order = {
        ...params, status: 'FILLED', origQty: params.quantity, executedQty: params.quantity, avgPrice: fillPrice,
      };
      const exitSide = side === 'LONG' ? 'SELL' : 'BUY';
      const common = {
        symbol: SYMBOL, side: exitSide, positionSide: 'BOTH', workingType: 'CONTRACT_PRICE',
        status: 'NEW', executedQty: '0',
      };
      this.orders = [
        { ...common, orderId: '846609596284801024', type: 'STOP_MARKET', reduceOnly: true,
          stopPrice: JSON.parse(params.stopLoss).stopPrice, origQty: params.quantity },
        { ...common, orderId: '846609596284801025', type: 'TAKE_PROFIT_MARKET', closePosition: 'true',
          stopPrice: JSON.parse(params.takeProfit).stopPrice, origQty: '0' },
      ];
      this.positions = [{ symbol: SYMBOL, positionSide: side, positionAmt: params.quantity, avgPrice: fillPrice, leverage: 10 }];
    },
  };
  const create = (overrides = {}) => new ExchangeTrader({
    statePath, symbol: SYMBOL, notional: '25', rewardRisk: 1.5,
    client, accountIdentity: 'mock-key', ...options, ...overrides,
  });
  return { create, client, state: () => StateFile.read(statePath) };
}

test('VST persists a unique LONG intent before POST and verifies exact native protection', async (t) => {
  const fills = [];
  const { create, client, state } = makeExchange(t, { onFill: fill => fills.push(fill) });
  const trader = create();
  try {
    assert.throws(create, /đang khóa/);
    assert.match(await trader.cycle(), /đã xác nhận SL\/TP/);
    const [params] = client.submissions;
    assert.equal(params.quantity, '0.2450');
    assert.deepEqual(JSON.parse(params.stopLoss), {
      type: 'STOP_MARKET', stopPrice: 96.8, workingType: 'CONTRACT_PRICE',
    });
    assert.equal(JSON.parse(params.takeProfit).stopPrice, 109.9);
    assert.equal(state().intent.state, 'protected');
    assert.equal(fills.length, 1);
    assert.deepEqual({ ...fills[0], id: undefined }, {
      id: undefined, clientId: params.clientOrderId, mode: 'VST', symbol: SYMBOL, side: 'LONG',
      entry: '102', quantity: '0.2450', stop: '96.8', target: '109.9', protectionConfirmed: true,
    });
    assert.match(await trader.cycle(), /đã xác nhận SL\/TP/);

    client.orders = [];
    client.positions = [];
    assert.match(await trader.cycle(), /đã đóng/);
    assert.match(await trader.cycle(), /đã xử lý tín hiệu/);
    assert.equal(client.submissions.length, 1);
    assert.equal(fills.length, 1);
  } finally {
    trader.close();
  }
});

test('LIVE mock retains uncertain SHORT writes across restarts and never resubmits', async (t) => {
  const fills = [];
  const { create, client, state } = makeExchange(t, { mode: 'live', side: 'SHORT', onFill: fill => fills.push(fill) });
  client.timeout = true;
  const first = create();
  try {
    await assert.rejects(first.cycle(), /order unknown.*write timeout/);
    assert.equal(state().intent.state, 'awaiting');
  } finally {
    first.close();
  }

  const trader = create();
  try {
    await assert.rejects(trader.cycle(), /order unknown/);
    assert.equal(client.submissions.length, 1);
    client.fill();
    client.order.status = 'PARTIALLY_FILLED';
    assert.equal(fills.length, 0);
    await assert.rejects(trader.cycle(), /Chưa xác nhận lệnh khớp đủ/);
    assert.equal(fills.length, 0);
    client.order.status = 'FILLED';
    delete client.orders[0].reduceOnly;
    await assert.rejects(trader.cycle(), /Chưa xác nhận đủ SL và TP/);
    assert.equal(state().intent.state, 'awaiting');
    assert.equal(fills[0].protectionConfirmed, false);
    assert.equal(fills[0].entry, '98');
    client.orders[0].reduceOnly = 'true';
    client.orders[0].origQty = '0';
    await assert.rejects(trader.cycle(), /Chưa xác nhận đủ SL và TP/);
    client.orders[0].origQty = client.submissions[0].quantity;
    assert.match(await trader.cycle(), /đã xác nhận SL\/TP/);
    assert.equal(state().intent.stop, '103.2');
    assert.equal(state().intent.target, '90.1');
    assert.equal(client.submissions.length, 1);
    assert.equal(new Set(fills.map(fill => fill.id)).size, 1);
  } finally {
    trader.close();
  }
});

test('preserves the AI entry reason for a confirmed fill after a restart', async t => {
  const fills = [];
  let reviews = 0;
  const reason = 'H1 cùng hướng và giá bật lại từ vùng M15.';
  const { create, client, state } = makeExchange(t, { mode: 'live', onFill: fill => fills.push(fill),
    async entryFilter() {
      reviews++;
      return { decision: 'approve', reason: 'H1 cùng hướng\nvà giá bật lại từ vùng M15.' };
    },
  });
  client.timeout = true;
  const first = create();
  try {
    await assert.rejects(first.cycle(), /order unknown.*write timeout/);
    assert.equal(state().intent.state, 'awaiting');
    assert.equal(state().intent.aiReason, reason);
    assert.equal(fills.length, 0);
  } finally {
    first.close();
  }
  client.fill();
  const restarted = create();
  try {
    assert.match(await restarted.cycle(), /đã xác nhận SL\/TP/);
    assert.equal(reviews, 1);
    assert.equal(client.submissions.length, 1);
    assert.equal(fills.length, 1);
    assert.equal(fills[0].aiReason, reason);
  } finally {
    restarted.close();
  }
});

test('recovers a filled LIVE order that closed before protection was verified', async t => {
  const { create, client, state } = makeExchange(t, { mode: 'live', side: 'SHORT' });
  client.timeout = true;
  const first = create();
  try {
    await assert.rejects(first.cycle(), /order unknown.*write timeout/);
    assert.equal(state().intent.state, 'awaiting');
  } finally {
    first.close();
  }

  client.fill();
  const opened = client.positions;
  client.positions = [];
  client.orders = client.orders.slice(0, 1);

  const restarted = create();
  try {
    await assert.rejects(restarted.cycle(), /không còn vị thế nhưng vẫn có lệnh đang mở/);
    assert.equal(state().intent.state, 'awaiting');
    assert.equal(restarted.canScanFast, false);

    client.orders = [];
    client.order.status = 'PARTIALLY_FILLED';
    client.order.executedQty = '0.0001';
    await assert.rejects(restarted.cycle(), /Chưa xác nhận lệnh khớp đủ/);
    assert.equal(state().intent.state, 'awaiting');
    client.order.status = 'FILLED';
    client.order.executedQty = client.order.origQty;

    const signedGet = client.signedGet;
    let positionReads = 0;
    client.signedGet = function (path) {
      if (path.endsWith('/positions') && ++positionReads === 2) this.positions = opened;
      return signedGet.call(this, path);
    };
    await assert.rejects(restarted.cycle(), /đang có vị thế/);
    assert.equal(state().intent.state, 'awaiting');
    assert.equal(client.submissions.length, 1);

    client.signedGet = signedGet;
    client.positions = [];
    assert.match(await restarted.cycle(), /đã đóng/);
    assert.equal(state().intent.state, 'complete');
    assert.equal(restarted.canScanFast, true);
    assert.match(await restarted.cycle(), /đã xử lý tín hiệu/);
    assert.equal(client.submissions.length, 1);
  } finally {
    restarted.close();
  }
});

test('stale quotes and a shutdown after reservation produce no POST', async (t) => {
  let checks = 0;
  const { create, client, state } = makeExchange(t, { maySubmit: () => ++checks === 1 });
  const trader = create();
  try {
    client.quoteAge = 5_001;
    await assert.rejects(trader.cycle(), /Báo giá BingX đã cũ/);
    assert.equal(state().intent, null);
    client.quoteAge = 1_000;
    assert.match(await trader.cycle(), /Đã dừng trước khi gửi lệnh/);
    assert.equal(state().intent.state, 'complete');
    assert.equal(client.submissions.length, 0);
  } finally {
    trader.close();
  }
});

test('AI preflight approval is tied to the candidate and reused after a transient quote error', async (t) => {
  let calls = 0;
  const { create, client, state } = makeExchange(t, {
    async entryFilter(candidate) {
      calls += 1;
      assert.equal(candidate.symbol, SYMBOL);
      assert.equal(candidate.signal.side, 'LONG');
      assert.equal(candidate.signal.candleTime, CLOSE_TIME - M15_MS);
      assert.equal(client.quoteCalls, 0);
      assert.equal(state().intent, null);
      candidate.signal.side = 'SHORT';
      candidate.snapshot.m15.at(-1).close = 0;
      return { decision: 'approve', reason: 'Xu hướng đồng thuận.\n\u001b[0m' };
    },
  });
  const trader = create();
  try {
    client.positions = [{ symbol: SYMBOL, positionAmt: '0.1' }];
    await assert.rejects(trader.cycle(), /đang có vị thế/);
    assert.equal(calls, 0);
    client.positions = [];
    client.quoteAge = 5_001;
    await assert.rejects(trader.cycle(), /AI chấp thuận tín hiệu.*Báo giá BingX đã cũ/);
    client.snapshot = async () => {
      const revised = snapshot(1);
      revised.m15.at(-1).high += 0.1;
      return revised;
    };
    assert.match(await trader.cycle(), /Tín hiệu đã thay đổi sau khi AI kiểm tra/);
    assert.equal(client.quoteCalls, 1);
    assert.equal(calls, 1);
    client.snapshot = async () => snapshot(1);
    client.quoteAge = 1_000;
    const result = await trader.cycle();
    assert.match(result, /AI chấp thuận tín hiệu.*đã xác nhận SL\/TP/);
    assert.doesNotMatch(result, /[\n\u001b]/);
    assert.equal(client.submissions[0].side, 'BUY');
    assert.equal(client.submissions[0].quantity, '0.2450');
    assert.match(await trader.cycle(), /đã xác nhận SL\/TP/);
    assert.equal(calls, 1);
  } finally {
    trader.close();
  }
});

test('AI rejections, invalid verdicts, and provider errors block entries for the candle', async (t) => {
  const outcomes = [
    [{ decision: 'skip', reason: 'Tín hiệu yếu.\u2028Kiểm tra lại.' }, /AI bỏ qua tín hiệu.*Kiểm tra lại/, 'AI_SKIP'],
    [{ decision: 'approve', reason: '  ' }, /quyết định không hợp lệ/, 'AI_INVALID'],
    [new Error('raw provider secret\ninjected line'), /Bộ lọc AI gặp lỗi/, 'AI_ERROR'],
    [new OpenAIAnalysisError('OpenAI trả HTTP 429 khi phân tích.'), /Bộ lọc AI gặp lỗi.*HTTP 429/, 'AI_ERROR'],
  ];
  let calls = 0;
  const reviewLogs = [];
  const { create, client, state } = makeExchange(t, {
    reviewLog: line => reviewLogs.push(line),
    async entryFilter(_candidate, { onRequest }) {
      onRequest();
      const [outcome] = outcomes[calls++];
      if (outcome instanceof Error) throw outcome;
      return outcome;
    },
  });
  const trader = create();
  try {
    for (const [index, [, expected, code]] of outcomes.entries()) {
      const closeTime = CLOSE_TIME + index * M15_MS;
      client.time = closeTime + 2_000;
      client.snapshot = async () => snapshot(1, closeTime);
      const result = await trader.cycle();
      assert.match(result, expected);
      assert.doesNotMatch(result, /secret|\n|\u2028/);
      assert.equal(await trader.cycle(), result);
      assert.equal(reviewLogs.length, (index + 1) * 2);
      assert.match(reviewLogs.at(-2), /^\[AI_REQUEST\] VST BTC-USDT LONG/);
      assert.ok(reviewLogs.at(-1).startsWith(`[${code}] VST BTC-USDT LONG`));
      assert.match(reviewLogs.at(-1), expected);
      assert.doesNotMatch(reviewLogs.at(-1), /secret|\n|\u2028/);
      assert.equal(calls, index + 1);
      assert.equal(state().intent, null);
    }
    assert.equal(client.quoteCalls, 0);
    assert.equal(client.submissions.length, 0);
  } finally {
    trader.close();
  }
});

test('AI approval cannot bypass signal expiry or a position opened during review', async (t) => {
  let calls = 0;
  const { create, client, state } = makeExchange(t, {
    async entryFilter() {
      if (++calls === 1) client.time = CLOSE_TIME + 90_001;
      else client.positions = [{ symbol: SYMBOL, positionAmt: '0.1' }];
      return { decision: 'approve', reason: 'Đủ điều kiện.' };
    },
  });
  const trader = create();
  try {
    assert.match(await trader.cycle(), /tín hiệu đã hết hạn sau khi kiểm tra bằng AI/i);
    client.time = CLOSE_TIME + M15_MS + 2_000;
    client.snapshot = async () => snapshot(1, CLOSE_TIME + M15_MS);
    await assert.rejects(trader.cycle(), /đang có vị thế/);
    assert.equal(calls, 2);
    assert.equal(state().intent, null);
    assert.equal(client.quoteCalls, 0);
    assert.equal(client.submissions.length, 0);
  } finally {
    trader.close();
  }
});

test('reports missing entry conditions and BingX rate limiting without submitting an order', async t => {
  const { create, client } = makeExchange(t, { intrabar: true });
  client.time = CLOSE_TIME + 20_000;
  client.quotePrice = 104;
  client.snapshot = async () => ({
    ...snapshot(1), m5: candles(M5_MS, Array.from({ length: 60 }, (_, i) => 100 + (i === 59 ? 4 : i / 10))),
  });
  client.signedGet = async () => assert.fail('Should not query account when there is no entry');
  const trader = create();
  try {
    assert.match(await trader.cycle(), /\[M5_CROSS_LONG\] BTC-USDT Chờ LONG\. Giá M5 104 cần vượt lên trên EMA20/);
    client.snapshot = async () => { throw new BingXError('Internal API details', { apiCode: 100410 }); };
    await assert.rejects(trader.cycle(), /\[MARKET_RATE_LIMIT\].*BingX giới hạn lượt truy vấn/);
    assert.equal(client.submissions.length, 0);
  } finally {
    trader.close();
  }
});

function scalpSnapshot(direction, barrier = 1016) {
  const mirror = price => 1000 + direction * (price - 1000);
  const m15Prices = Array(30).fill(barrier);
  m15Prices[20] = barrier + 2;
  m15Prices[24] = 1001;
  const m5 = candles(M5_MS, Array.from({ length: 60 }, (_, index) => mirror(1004 + 0.1 * (index % 2))));
  const pullback = m5.at(-1);
  Object.assign(pullback, { open: mirror(1003), close: mirror(1001),
    low: Math.min(mirror(1000), mirror(1007)), high: Math.max(mirror(1000), mirror(1007)) });
  return {
    h4: snapshot(-direction).h4, h1: snapshot(direction).h1,
    m15: candles(M15_MS, m15Prices.map(mirror)),
    m5: m5.map((bar, index) => ({ ...bar, volume: index === 59 ? 150 : 100 })),
    m1: candles(M1_MS, [1002, 1003, 1002, 1002.5, 1001.9].map(mirror)),
  };
}

function scalpMarket(client, direction, scenario) {
  client.time = CLOSE_TIME + 15_000;
  client.snapshot = async (_symbol, options) => {
    assert.equal(options.includeM1, true);
    return scalpSnapshot(direction, scenario === 'cost' ? 1005 : undefined);
  };
  const publicGet = client.publicGet;
  client.book = [];
  client.publicGet = async function (path) {
    if (!path.endsWith('/bookTicker')) return publicGet.call(this, path);
    const [offset, spread = 0.1, age = 1000] = this.book.shift() ?? assert.fail('Unexpected book fetch');
    const price = 1000 + direction * offset;
    const bid = direction === 1 ? price : price - spread;
    const ask = direction === 1 ? price + spread : price;
    this.quotePrice = direction === 1 ? ask : bid;
    return { book_ticker: { symbol: SYMBOL, bid_price: String(bid), ask_price: String(ask), time: this.time - age } };
  };
}

function probabilityFixture(tpWeight, trainedUntil = CLOSE_TIME - 60_000) {
  return { version: 1, symbol: SYMBOL, horizonMinutes: 15, trainedUntil, samples: 120, counts: [40, 40, 40],
    centers: [0, 0], scales: [1, 1], weights: [[tpWeight, 0, 0], [0, 0, 0], [0, 0, 0]],
    stopGapBps: -2, timeoutBps: -20 };
}

test('probability can win the case once and reserves a single reduce-only timeout across restart', async t => {
  const review = [];
  const orders = [];
  const logs = [];
  const { create, client, state } = makeExchange(t, {
    mode: 'live', intrabar: true, entryMode: 'combined', probabilityModel: probabilityFixture(10), skipH4: true,
    reviewLog: message => logs.push(message),
    entryFilter: async ({ signal }) => {
      review.push(signal.entryCase);
      assert.deepEqual(signal.allowedStops, signal.scalp.stopPrices.slice(-1));
      assert.equal(Object.hasOwn(signal.scalp, 'h4'), false);
      return { decision: 'approve', reason: 'Giá xác nhận nhịp hồi.', stopLossPrice: signal.allowedStops[0] };
    },
  });
  scalpMarket(client, 1);
  client.snapshot = async (_symbol, { includeH4 }) => {
    assert.equal(includeH4, false);
    const { h4, ...market } = scalpSnapshot(1);
    return { ...market, skipH4: true };
  };
  const originalPost = client.signedPost;
  client.signedPost = async function (path, params) {
    if (params.reduceOnly !== 'true') {
      await originalPost.call(this, path, params);
      this.positions[0].positionId = '846609596284801021';
      return;
    }
    assert.equal(state().intent.probabilityExitReserved, true);
    assert.equal(params.positionSide, 'BOTH');
    assert.equal(params.side, 'SELL');
    assert.equal(params.type, 'MARKET');
    assert.equal(params.quantity, state().intent.quantity);
    assert.match(params.clientOrderId, /^exit-[a-f0-9]{32}$/);
    orders.push(params);
    throw new Error('timeout sau khi gửi');
  };
  client.book.push([3.6], [3.6]);
  const first = create();
  try {
    assert.match(await first.cycle(), /COMBINED_PROBABILITY.*đã xác nhận SL\/TP/);
    assert.deepEqual(review, ['probability']);
    assert.equal(client.submissions.length, 1);
    assert.ok(logs.some(log => log.includes('PROBABILITY_READY') && log.includes('P(TP)')));
    assert.equal(state().intent.probabilityPositionId, '846609596284801021');
    assert.equal(state().intent.probabilityExitAt, client.time - 1_000 + 15 * 60_000);
    client.time = state().intent.probabilityExitAt - 1;
    assert.match(await first.cycle(), /đang mở/);
    assert.equal(orders.length, 0);
    client.time++;
    client.positions[0].positionId = '846609596284801022';
    await assert.rejects(first.cycle(), /Mã vị thế hiện tại khác/);
    assert.equal(orders.length, 0);
    client.positions[0].positionId = '846609596284801021';
    assert.match(await first.cycle(), /PROBABILITY_TIME_WAIT.*timeout sau khi gửi/);
    assert.equal(orders.length, 1);
  } finally {
    first.close();
  }
  const restarted = create();
  try {
    assert.match(await restarted.cycle(), /PROBABILITY_TIME_WAIT/);
    assert.equal(orders.length, 1);
    client.positions = [];
    await assert.rejects(restarted.cycle(), /vẫn có lệnh đang mở/);
    client.orders = [];
    assert.match(await restarted.cycle(), /đã đóng/);
    assert.equal(state().intent.state, 'complete');
    assert.equal(client.submissions.length, 1);
  } finally {
    restarted.close();
  }
});

test('combined remains able to use scalp when the probability model is stale or net EV is low', async t => {
  for (const [model, reason] of [[probabilityFixture(-10), 'EDGE'],
    [probabilityFixture(10, CLOSE_TIME - 15 * 86_400_000), 'MODEL_STALE']]) {
    const logs = [];
    const { create, client, state } = makeExchange(t, {
      mode: 'live', intrabar: true, entryMode: 'combined', probabilityModel: model,
      reviewLog: message => logs.push(message),
      entryFilter: async ({ signal }) => {
        assert.equal(signal.entryCase, 'scalp');
        return { decision: 'approve', reason: 'Nhịp hồi đủ điều kiện.', stopLossPrice: signal.allowedStops[0] };
      },
    });
    scalpMarket(client, 1);
    client.book.push([3.6], [3.6]);
    const trader = create();
    try {
      assert.match(await trader.cycle(), /COMBINED_SCALP/);
      assert.ok(logs.some(log => log.includes('PROBABILITY_SCORE') && log.endsWith(reason)));
      assert.equal(state().intent.probabilityExitAt, undefined);
      assert.equal(client.submissions.length, 1);
    } finally {
      trader.close();
    }
  }
});

test('combined LIVE can use the 15-minute empirical TP and preserves one order per M5', async t => {
  const { create, client, state } = makeExchange(t, { mode: 'live', intrabar: true, entryMode: 'combined',
    async entryFilter({ signal }) {
      assert.equal(signal.entryCase, 'scalp');
      return { decision: 'approve', reason: 'Nhịp hồi giữ vùng.', stopLossPrice: signal.allowedStops[0] };
    },
  });
  scalpMarket(client, 1);
  const market = scalpSnapshot(1);
  const old = candles(M5_MS, Array(210).fill(1004), market.m5[0].openTime)
    .map(bar => ({ ...bar, high: 1014.2, low: 995, volume: 100 }));
  client.snapshot = async () => ({ ...market, m5: [...old, ...market.m5] });
  client.book.push([3.6], [3.6], [3.6]);
  const trader = create();
  try {
    assert.match(await trader.cycle(), /COMBINED_SCALP.*đã xác nhận SL\/TP/);
    assert.equal(state().intent.entryCase, 'scalp');
    assert.equal(state().intent.targetMethod, 'range15m');
    assert.ok(Number(state().intent.target) < 1016);

    client.positions = [];
    client.orders = [];
    assert.match(await trader.cycle(), /đã đóng/);
    await trader.cycle();
    assert.equal(client.submissions.length, 1);
  } finally {
    trader.close();
  }
});

test('combined LIVE reviews strict first and can fall back to a valid early setup', async t => {
  const checked = [];
  const { create, client, state } = makeExchange(t, { mode: 'live', intrabar: true, entryMode: 'combined',
    async entryFilter({ signal }) {
      checked.push(signal.entryCase);
      return signal.entryCase === 'strict' ? { decision: 'skip', reason: 'Chờ cấu trúc.' }
        : { decision: 'approve', reason: 'Phá vùng rõ.', stopLossPrice: 103.1 };
    },
  });
  scalpMarket(client, 1);
  client.snapshot = async () => ({
    ...snapshot(1),
    m15: candles(M15_MS, [...Array(24).fill(104), 104.2]),
    m5: candles(M5_MS, Array.from({ length: 60 }, (_, i) => 100 + (i === 59 ? 4 : i / 10))),
  });
  client.book.push([-894.5, 0.02], [-894.5, 0.02]);
  const trader = create();
  try {
    assert.match(await trader.cycle(), /COMBINED_EARLY.*đã xác nhận SL\/TP/);
    assert.deepEqual(checked, ['strict', 'early']);
    assert.equal(client.submissions.length, 1);
    assert.equal(state().intent.entryCase, 'early');
    assert.equal(state().intent.targetMethod, 'structure');
  } finally {
    trader.close();
  }
});

test('combined LIVE can submit a strict signal from H1 without any H4 candles', async t => {
  const { create, client, state } = makeExchange(t, { mode: 'live', intrabar: true, entryMode: 'combined', skipH4: true,
    async entryFilter({ signal, snapshot }) {
      assert.equal(signal.entryCase, 'strict');
      assert.equal(signal.side, 'LONG');
      assert.equal(snapshot.skipH4, true);
      assert.equal(Object.hasOwn(snapshot, 'h4'), false);
      return { decision: 'approve', reason: 'H1 giữ xu hướng tăng.', stopLossPrice: 103.1 };
    },
  });
  scalpMarket(client, 1);
  client.snapshot = async (_symbol, options) => {
    assert.equal(options.includeH4, false);
    return {
      skipH4: true,
      h1: snapshot(1).h1,
      m15: candles(M15_MS, [...Array(24).fill(104), 104.2]),
      m5: candles(M5_MS, Array.from({ length: 60 }, (_, i) => 100 + (i === 59 ? 4 : i / 10))),
    };
  };
  client.book.push([-894.5, 0.02], [-894.5, 0.02]);
  const trader = create();
  try {
    assert.match(await trader.cycle(), /COMBINED_STRICT.*đã xác nhận SL\/TP/);
    assert.equal(state().intent.entryCase, 'strict');
    assert.equal(client.submissions.length, 1);
  } finally {
    trader.close();
  }
});

test('combined can send one M15 fallback order with H1 neutral and a confirmed M1 entry', async t => {
  const reviewed = [];
  const orders = [];
  let selectedStop;
  const ai = new OpenAIAnalyzer({ apiKey: 'fixture-api-key', fetchImpl: async (_url, init) => {
    const { candidate } = JSON.parse(JSON.parse(init.body).input);
    assert.equal(candidate.directionSource, 'M15');
    assert.equal(candidate.h1, 'NEUTRAL');
    assert.equal(candidate.side, 'LONG');
    assert.deepEqual(candidate.stopChoices, [selectedStop]);
    return Response.json({ status: 'completed', output: [{ type: 'message', role: 'assistant', status: 'completed',
      content: [{ type: 'output_text', text: JSON.stringify({
        decision: 'approve', reason: 'M15 giữ được vùng hồi.', stopLossPrice: selectedStop,
      }) }] }] });
  } });
  const { create, client, state } = makeExchange(t, {
    mode: 'live', intrabar: true, entryMode: 'combined', skipH4: true, useM15Neutral: true,
    async entryFilter(context) {
      reviewed.push(context.signal.entryCase);
      selectedStop = context.signal.scalp.stopPrices.at(-1);
      return ai.analyze(context);
    },
    reviewLog: message => { if (message.includes('COMBINED_ORDER')) orders.push(message); },
  });
  scalpMarket(client, 1);
  const { h4, ...fixture } = scalpSnapshot(1);
  const earlier = candles(M15_MS, Array.from({ length: 30 }, (_, index) => 960 + index),
    fixture.m15[0].openTime);
  client.snapshot = async () => ({
    ...fixture, skipH4: true, h1: snapshot(0).h1, m15: [...earlier, ...fixture.m15],
  });
  const trader = create();
  try {
    client.book.push([3.6], [3.15]);
    assert.match(await trader.cycle(), /COMBINED_WAIT.*m15_neutral.*SCALP_RECHECK/);
    assert.equal(client.submissions.length, 0);
    client.book.push([3.6], [3.6]);
    assert.match(await trader.cycle(), /COMBINED_M15_NEUTRAL.*đã xác nhận SL\/TP/);
    assert.equal(state().intent.entryCase, 'm15_neutral');
    assert.deepEqual(reviewed, ['m15_neutral']);
    assert.equal(orders.length, 1);
    assert.match(orders[0], /m15_neutral/);

    client.positions = [];
    client.orders = [];
    assert.match(await trader.cycle(), /đã đóng/);
    client.book.push([3.6]);
    assert.match(await trader.cycle(), /DUPLICATE_OR_EXPIRED/);
    assert.equal(client.submissions.length, 1);
  } finally {
    trader.close();
  }
  const restarted = create();
  restarted.close();
});

test('combined still reports missing M5 history before entry evaluation', async t => {
  const { create, client } = makeExchange(t, { mode: 'live', intrabar: true, entryMode: 'combined',
    async entryFilter() { assert.fail('An invalid market should not be sent to OpenAI.'); } });
  scalpMarket(client, 1);
  const market = scalpSnapshot(1);
  client.snapshot = async () => ({ ...market, m5: [] });
  client.book.push([3.6]);
  const trader = create();
  try {
    assert.match(await trader.cycle(), /^\[COMBINED_M5_HISTORY\].*15 nến M5/);
    assert.equal(client.submissions.length, 0);
  } finally {
    trader.close();
  }
});

test('combined scalp accepts a wider book and still rechecks the executable price before placing an order', async t => {
  let reviews = 0;
  const { create, client } = makeExchange(t, { mode: 'live', intrabar: true, entryMode: 'combined',
    async entryFilter({ signal }) {
      reviews++;
      return { decision: 'approve', reason: 'Giá giữ được vùng.', stopLossPrice: signal.allowedStops[0] };
    },
  });
  scalpMarket(client, 1);
  client.book.push([3.6, 0.35], [3.6, 1.5], [3.6, 0.35], [3.6, 0.35]);
  const trader = create();
  try {
    assert.match(await trader.cycle(), /SCALP_RECHECK.*giới hạn/);
    assert.equal(reviews, 1);
    assert.equal(client.submissions.length, 0);
    assert.match(await trader.cycle(), /COMBINED_SCALP.*đã xác nhận SL\/TP/);
    assert.equal(reviews, 1);
    assert.equal(client.submissions.length, 1);
  } finally {
    trader.close();
  }
});

test('combined observes an AI entry skip without sending a LIVE order', async t => {
  const samples = [];
  let book;
  const { create, client, state } = makeExchange(t, {
    mode: 'live', intrabar: true, entryMode: 'combined',
    rankObserver: { get quote() { return book; }, observe(candidate) { samples.push(candidate); } },
    async entryFilter() { return { decision: 'skip', reason: 'Đà chưa rõ.' }; },
  });
  scalpMarket(client, 1);
  client.book.push([3.6, 0.10]);
  book = { timestamp: client.time - client.quoteAge, bid: 1003.55, ask: 1003.65 };
  const trader = create();
  try {
    assert.match(await trader.cycle(), /SCALP_AI/);
    assert.deepEqual(samples.map(({ decision, entryCase }) => [decision, entryCase]), [['AI_SKIP', 'scalp']]);
    assert.match(samples[0].reason, /Đà chưa rõ/);
    assert.equal(state().intent, null);
    assert.equal(client.submissions.length, 0);
  } finally {
    trader.close();
  }
});

test('combined waits for publication at rollover and resumes once M5 aligns with the new book', async t => {
  let reviews = 0;
  const { create, client } = makeExchange(t, { mode: 'live', intrabar: true, entryMode: 'combined',
    async entryFilter() {
      reviews++;
      return { decision: 'skip', reason: 'Đà chưa rõ.' };
    },
  });
  scalpMarket(client, 1);
  const market = scalpSnapshot(1);
  client.time = CLOSE_TIME + 1_100;
  client.snapshot = async () => ({ ...market, m5: market.m5.slice(0, -1) });
  client.book.push([3.6], [3.6]);
  const trader = create();
  try {
    assert.match(await trader.cycle(), /^\[MARKET_SYNC\].*M5 mới/);
    assert.equal(reviews, 0);
    client.time += 5_000;
    client.snapshot = async () => market;
    assert.match(await trader.cycle(), /SCALP_AI/);
    assert.equal(reviews, 1);
    assert.equal(client.submissions.length, 0);
  } finally {
    trader.close();
  }
});

test('the LIVE combined order path reads the background candle feed and checks a fresh execution quote', async t => {
  let reviews = 0;
  let book;
  let context;
  let expectedTime;
  const { create, client, state } = makeExchange(t, { mode: 'live', intrabar: true, entryMode: 'combined',
    priceFeed: { get latest() { return book; } },
    candleFeed: {
      get latest() { return context ?? {}; },
      forTime(time) {
        assert.equal(time, expectedTime);
        return context ? { snapshot: context } : { message: '[MARKET_SYNC] Chờ dữ liệu M5.' };
      },
    },
    async entryFilter({ signal }) {
      reviews++;
      return { decision: 'approve', reason: 'Giá xác nhận nhịp hồi.', stopLossPrice: signal.allowedStops[0] };
    },
  });
  scalpMarket(client, 1);
  client.snapshot = async () => assert.fail('The order scan should use the background candles.');
  expectedTime = client.time - client.quoteAge;
  book = { timestamp: expectedTime, bid: 1003.6, ask: 1003.7 };
  const trader = create();
  try {
    assert.match(await trader.cycle(), /^\[MARKET_SYNC\]/);
    assert.equal(reviews, 0);
    assert.equal(client.submissions.length, 0);
    context = scalpSnapshot(1);
    client.book.push([3.65]);
    assert.match(await trader.cycle(), /COMBINED_SCALP.*đã xác nhận SL\/TP/);
    assert.equal(reviews, 1);
    assert.equal(client.submissions.length, 1);
    assert.equal(state().intent.state, 'protected');
    assert.deepEqual(client.book, []);
  } finally {
    trader.close();
  }
});

test('LIVE score threshold accepts the same seven-point candidate at 7 and blocks it at 8', async t => {
  const scores = { structure: 3, momentum: 2, room: 2 };
  for (const minimum of [8, 7]) {
    const logs = [];
    const { create, client, state } = makeExchange(t, { mode: 'live', intrabar: true, entryMode: 'combined',
      minEntryScore: minimum, reviewLog: message => logs.push(message),
      entryFilter: async ({ scoreRisk, signal }) => {
        assert.equal(scoreRisk, true);
        return { decision: 'approve', reason: 'Vùng giữ, đà vừa phải.', scores, stopLossPrice: signal.allowedStops[0] };
      },
    });
    scalpMarket(client, 1);
    client.book.push([3.6], [3.6]);
    const trader = create();
    try {
      await trader.cycle();
      assert.equal(client.submissions.length, minimum === 7 ? 1 : 0);
      const code = minimum === 7 ? 'AI_APPROVE' : 'AI_SCORE_LOW';
      assert.ok(logs.some(line => line.startsWith(`[${code}]`) && line.includes(`Điểm 7/10 · Ngưỡng ${minimum}/10`)));
    } finally {
      trader.close();
    }
    if (minimum === 7) {
      assert.equal(state().intent.state, 'protected');
      const blocked = create({ minEntryScore: Infinity });
      try {
        assert.match(await blocked.cycle(), /đã xác nhận SL\/TP/);
        assert.equal(client.submissions.length, 1);
      } finally {
        blocked.close();
      }
    }
  }
});

test('lowering the LIVE score cannot override an AI veto, missing score, broken structure, or invalid stop', async t => {
  const scores = { structure: 4, momentum: 3, room: 3 };
  const base = { decision: 'approve', scores, reason: 'Nến vừa kiểm tra.' };
  for (const [result, expected] of [
    [{ ...base, decision: 'skip' }, 'AI_SKIP'],
    [{ ...base, scores: undefined }, 'AI_INVALID'],
    [{ ...base, scores: { ...scores, structure: 0 } }, 'AI_SKIP'],
    [{ ...base, stopLossPrice: 1 }, 'AI_INVALID'],
  ]) {
    const logs = [];
    const { create, client, state } = makeExchange(t, { mode: 'live', intrabar: true, entryMode: 'combined',
      minEntryScore: 0, reviewLog: message => logs.push(message),
      entryFilter: async ({ signal }) => ({ stopLossPrice: signal.allowedStops[0], ...result }),
    });
    scalpMarket(client, 1);
    client.book.push([3.6]);
    const trader = create();
    try {
      await trader.cycle();
      assert.ok(logs.some(line => line.startsWith(`[${expected}]`)));
      assert.equal(state().intent, null);
      assert.equal(client.submissions.length, 0);
    } finally {
      trader.close();
    }
  }
});

test('combined LIVE waits when a ready scalp signal opposes a ready strict signal', async t => {
  const { create, client, state } = makeExchange(t, { mode: 'live', intrabar: true, entryMode: 'combined',
    directionFilter: async () => ({ direction: 'SHORT', reason: 'Vùng M15 nghiêng xuống.' }),
    entryFilter: () => assert.fail('One of the opposing candidates must not be sent for entry review.'),
  });
  scalpMarket(client, -1);
  const prices = Array(30).fill(984);
  prices[20] = 982;
  prices[24] = 999;
  prices.fill(995, 25);
  const m5 = candles(M5_MS, Array.from({ length: 60 }, (_, i) => 997 - (58 - i) * 0.1))
    .map(bar => ({ ...bar, volume: 100 }));
  Object.assign(m5.at(-1), { open: 997, close: 995.9, high: 1000, low: 993, volume: 150 });
  client.snapshot = async () => ({
    ...scalpSnapshot(-1), ...snapshot(1), m5, m15: candles(M15_MS, prices),
  });
  client.book.push([3.6], [3.6]);
  const trader = create();
  try {
    assert.match(await trader.cycle(), /COMBINED_CONFLICT.*scalp SHORT.*strict LONG/);
    assert.equal(state().intent, null);
    assert.equal(client.submissions.length, 0);
  } finally {
    trader.close();
  }
});

test('combined LIVE requires momentum retest and fresh confirmation before reserving one order', async t => {
  const checked = [];
  let reviewedStop;
  const analyzer = new OpenAIAnalyzer({ apiKey: 'fixture-api-key', fetchImpl: async (_url, init) => {
    const input = JSON.parse(JSON.parse(init.body).input);
    assert.equal(input.candidate.momentum.score >= 80, true);
    assert.ok(input.candidate.takeDistance > 0);
    return Response.json({ status: 'completed', output: [{ type: 'message', role: 'assistant', status: 'completed',
      content: [{ type: 'output_text', text: JSON.stringify({
        decision: 'approve', reason: 'Giá lấy lại mốc sau retest.', stopLossPrice: reviewedStop,
      }) }] }] });
  } });
  const { create, client, state } = makeExchange(t, { mode: 'live', intrabar: true, entryMode: 'combined',
    async entryFilter(context) {
      checked.push(context.signal.entryCase);
      assert.equal(context.signal.momentum.retested, true);
      reviewedStop = context.signal.momentum.stop;
      return analyzer.analyze(context);
    },
  });
  scalpMarket(client, 1);
  const m5 = candles(M5_MS, Array.from({ length: 60 }, (_, i) => 998.5 + i % 2 * 0.1))
    .map(bar => ({ ...bar, volume: 100 }));
  Object.assign(m5.at(-1), { open: 998.6, high: 1002.05, low: 998.45, close: 1001.85, volume: 300 });
  const m15 = Array(30).fill(999);
  m15[20] = 1030;
  client.snapshot = async () => ({ ...snapshot(1), h4: snapshot(-1).h4, m5, m15: candles(M15_MS, m15) });
  client.book.push([1.2, 0.02], [0.04, 0.02], [0.25, 0.24], [0.25, 0.24]);
  const trader = create();
  try {
    await trader.cycle();
    client.time += 4_000;
    await trader.cycle();
    assert.equal(client.submissions.length, 0);
    client.time += 4_000;
    assert.match(await trader.cycle(), /COMBINED_MOMENTUM.*đã xác nhận SL\/TP/);
    assert.deepEqual(checked, ['momentum']);
    assert.equal(client.submissions.length, 1);
    assert.equal(state().lastMomentumTime, CLOSE_TIME);
    assert.equal(state().intent.entryCase, 'momentum');
  } finally {
    trader.close();
  }
});

test('shadow labels LONG TP at the bid and SHORT SL at the ask', t => {
  const directory = mkdtempSync(join(tmpdir(), 'bingx-shadow-prices-'));
  t.after(() => rmSync(directory, { recursive: true }));
  for (const [direction, label] of [[1, 'TP'], [-1, 'SL']]) {
    const path = join(directory, `shadow-${label}.json`);
    const shadow = new ScalpShadow({ path, symbol: SYMBOL });
    try {
      const timestamp = CLOSE_TIME + 15_000;
      const entryQuote = direction === 1 ? { bid: 1003.6, ask: 1003.7 } : { bid: 996.3, ask: 996.4 };
      const market = scalpSnapshot(direction);
      shadow.observe({ ...entryQuote, timestamp }, market);
      const [entry] = StateFile.read(path).records;
      assert.equal(entry.bid, entryQuote.bid);
      assert.equal(entry.ask, entryQuote.ask);
      assert.equal(entry.result, undefined);

      const level = direction === 1 ? entry.target : entry.stop;
      const outside = { bid: level - 0.05, ask: level + 0.05, timestamp: timestamp + 1_000 };
      shadow.observe(direction === 1 ? outside : { ...outside, ask: level - 0.01 });
      assert.equal(StateFile.read(path).records[0].result, undefined);
      shadow.observe({ bid: level, ask: level + 0.1, timestamp: timestamp + 2_000 });
      const [closed] = StateFile.read(path).records;
      assert.equal(closed.result.status, label);
      assert.equal(closed.result.bid, level);
      assert.equal(closed.result.ask, level + 0.1);
      assert.ok(direction * closed.result.netBps > 0);

      shadow.observe({ ...entryQuote, timestamp: timestamp + 3_000 }, market);
      assert.equal(StateFile.read(path).records.length, 1);
    } finally {
      shadow.close();
    }
  }
});

test('shadow keeps timeout labels separate from missing quotes and restart gaps', t => {
  const directory = mkdtempSync(join(tmpdir(), 'bingx-shadow-gaps-'));
  t.after(() => rmSync(directory, { recursive: true }));
  const timestamp = CLOSE_TIME + 15_000;
  const book = { bid: 1003.6, ask: 1003.7 };
  for (const label of ['timeout', 'gap', 'restart']) {
    const path = join(directory, `shadow-${label}.json`);
    const shadow = new ScalpShadow({ path, symbol: SYMBOL, now: () => timestamp + 1_000 });
    try {
      shadow.observe({ ...book, timestamp }, scalpSnapshot(1));
      if (label === 'timeout') {
        for (let seconds = 5; seconds <= 15 * 60; seconds += 5) {
          shadow.observe({ ...book, timestamp: timestamp + seconds * 1_000 });
        }
        const [row] = StateFile.read(path).records;
        assert.equal(row.result.status, 'TIME');
        assert.equal(row.result.time, row.deadline);
        assert.ok(row.result.netBps < 0);
      } else if (label === 'gap') {
        shadow.observe({ bid: 1200, ask: 1200.1, timestamp: timestamp + 11_000 });
        assert.equal(StateFile.read(path).records[0].result.status, 'DATA_GAP');
        assert.equal(StateFile.read(path).records[0].result.reason, 'quote_gap');
      }
    } finally {
      shadow.close();
    }
    if (label === 'restart') {
      const restarted = new ScalpShadow({ path, symbol: SYMBOL, now: () => timestamp + 100_000 });
      try {
        restarted.observe({ ...book, timestamp: timestamp + 110_000 }, scalpSnapshot(1));
        const [row] = StateFile.read(path).records;
        assert.equal(row.result.status, 'DATA_GAP');
        assert.equal(row.result.reason, 'restart');
        assert.equal(StateFile.read(path).records.length, 1);
      } finally {
        restarted.close();
      }
    }
  }
});

test('stopping the research worker cancels its candle refresh and closes its feed', async () => {
  const control = new AbortController();
  const events = [];
  const feed = {
    disconnects: 0,
    start() { events.push('start'); },
    async waitForPrice(_after, _timeout, signal) {
      await new Promise(resolve => setImmediate(resolve));
      control.abort();
      signal.throwIfAborted();
    },
    close() { events.push('close'); },
  };
  await runShadow({
    client: { async snapshot() { return scalpSnapshot(1); } }, feed, symbol: SYMBOL,
    shadow: { invalidate(reason) { events.push(reason); } }, signal: control.signal,
    log(tag) { events.push(tag); },
  });
  assert.deepEqual(events, ['start', '[SCALP_SHADOW_CANDLES]', 'close', 'worker_stop']);
});

test('AI chooses SHORT before scalp entry review even when the local H1 points LONG', async t => {
  const stages = [];
  const { create, client } = makeExchange(t, { side: 'SHORT', intrabar: true, entryMode: 'scalp',
    async directionFilter({ symbol, candleTime }) {
      assert.equal(symbol, SYMBOL);
      assert.equal(candleTime, CLOSE_TIME);
      stages.push('direction');
      return { direction: 'SHORT', reason: 'M15 quay đầu.' };
    },
    async entryFilter({ signal }) {
      stages.push('entry');
      assert.equal(signal.side, 'SHORT');
      assert.equal(signal.scalp.h1, 'LONG');
      assert.equal(signal.scalp.directionSource, 'AI');
      return { decision: 'approve', reason: 'Giữ vùng.', stopLossPrice: signal.allowedStops[0] };
    },
  });
  scalpMarket(client, -1);
  client.snapshot = async () => ({ ...scalpSnapshot(-1), h1: snapshot(1).h1 });
  client.book.push([3.15], [3.15]);
  const trader = create();
  try {
    assert.match(await trader.cycle(), /\[SCALP_ARMED\]/);
    assert.deepEqual(stages, ['direction', 'entry']);
    client.book.push([3.55], [3.6]);
    assert.match(await trader.cycle(), /đã xác nhận SL\/TP/);
    assert.deepEqual(stages, ['direction', 'entry']);
    assert.equal(client.submissions.length, 1);
    assert.equal(client.submissions[0].side, 'SELL');
  } finally {
    trader.close();
  }
});

test('AI WAIT and errors block entry checks, cache the M15 window, and refresh on new data', async t => {
  let reviews = 0;
  const { create, client } = makeExchange(t, { intrabar: true, entryMode: 'scalp',
    async directionFilter() {
      reviews++;
      if (reviews === 1) throw new OpenAIAnalysisError('OpenAI trả HTTP 429 khi phân tích.');
      return { direction: 'WAIT', reason: 'Thị trường đi ngang.' };
    },
    entryFilter() { assert.fail('Should not review an entry while direction is WAIT'); },
  });
  scalpMarket(client, 1);
  client.signedGet = async () => assert.fail('Should not query the account while waiting for direction');
  client.book.push([3.6], [3.6], [3.6], [3.6], [3.6], [3.6]);
  const trader = create();
  try {
    assert.match(await trader.cycle(), /AI_DIRECTION_ERROR.*HTTP 429/);
    assert.match(await trader.cycle(), /AI_DIRECTION_ERROR/);
    assert.equal(reviews, 1);
    client.time += 61_000;
    assert.match(await trader.cycle(), /AI_DIRECTION_WAIT.*Thị trường đi ngang/);
    assert.match(await trader.cycle(), /AI_DIRECTION_WAIT/);
    assert.equal(reviews, 2);
    client.time = CLOSE_TIME + M15_MS + 15_000;
    assert.match(await trader.cycle(), /AI_DIRECTION_HISTORY/);
    assert.equal(reviews, 2);
    client.snapshot = async () => {
      const data = scalpSnapshot(1);
      for (const key of ['m15', 'm5']) data[key] = data[key].map(bar => ({ ...bar, openTime: bar.openTime + M15_MS }));
      return data;
    };
    assert.match(await trader.cycle(), /AI_DIRECTION_WAIT/);
    assert.equal(reviews, 3);
    assert.equal(client.submissions.length, 0);
  } finally {
    trader.close();
  }
});

test('AI direction that arrives in the next M15 window cannot enter a position', async t => {
  const { create, client } = makeExchange(t, { intrabar: true, entryMode: 'scalp',
    async directionFilter() {
      client.time = CLOSE_TIME + M15_MS;
      return { direction: 'LONG', reason: 'Nhịp hồi giữ vùng.' };
    },
    entryFilter() { assert.fail('An expired direction must not reach entry review'); },
  });
  scalpMarket(client, 1);
  client.time = CLOSE_TIME + M15_MS - 2_000;
  client.book.push([3.6]);
  const trader = create();
  try {
    assert.match(await trader.cycle(), /AI_DIRECTION_EXPIRED/);
    assert.equal(client.submissions.length, 0);
  } finally {
    trader.close();
  }
});

function advanceScalpSnapshot(market, direction) {
  const mirror = price => 1000 + direction * (price - 1000);
  return { ...market, m5: [...market.m5, {
    openTime: CLOSE_TIME, open: mirror(1002.5), close: mirror(1004),
    low: Math.min(mirror(1002), mirror(1006)), high: Math.max(mirror(1002), mirror(1006)), volume: 110,
  }], m1: market.m1.map(bar => ({ ...bar, openTime: bar.openTime + M5_MS })) };
}

for (const [direction, side] of [[1, 'LONG'], [-1, 'SHORT']]) {
  test(`scalp ${side} can use a directional M1 close as the earlier trigger`, async t => {
    let reviews = 0;
    const { create, client } = makeExchange(t, { side, intrabar: true, entryMode: 'scalp',
      async entryFilter({ signal }) {
        assert.equal(signal.scalp.triggerPrice, 1000 + direction * 2.5);
        reviews++;
        return { decision: 'approve', reason: 'Giá M1 bật đúng hướng.', stopLossPrice: signal.allowedStops[0] };
      },
    });
    scalpMarket(client, direction);
    const data = scalpSnapshot(direction);
    const [previous, latest] = data.m1.slice(-2);
    data.m1.splice(-2, 2, { ...latest, openTime: previous.openTime }, { ...previous, openTime: latest.openTime });
    client.snapshot = async () => data;
    client.book.push([2.6], [2.65]);
    const trader = create();
    try {
      assert.match(await trader.cycle(), /đã xác nhận SL\/TP/);
      assert.equal(reviews, 1);
      assert.equal(client.submissions.length, 1);
    } finally {
      trader.close();
    }
  });

  test(`scalp ${side} reuses a pullback one candle later while its structure holds`, async t => {
    let reviews = 0;
    const { create, client, state } = makeExchange(t, {
      side, intrabar: true, entryMode: 'scalp',
      async entryFilter({ signal }) {
        assert.equal(signal.scalp.pullbackOpenTime, CLOSE_TIME - M5_MS);
        assert.equal(signal.candleTime, CLOSE_TIME + M5_MS);
        reviews++;
        return { decision: 'approve', reason: 'Nhịp hồi giữ vùng.', stopLossPrice: signal.allowedStops[0] };
      },
    });
    scalpMarket(client, direction);
    client.time += M5_MS;
    const data = advanceScalpSnapshot(scalpSnapshot(direction), direction);
    const timestamp = client.time - 1_000;
    const quote = { timestamp, bid: direction === 1 ? 1003.55 : 996.35, ask: direction === 1 ? 1003.65 : 996.45 };
    const latest = data.m5.at(-1);
    const damaged = [...data.m5.slice(0, -1), { ...latest, [direction === 1 ? 'low' : 'high']: 1000 - direction * 10 }];
    assert.equal(inspectScalp({ ...data, m5: damaged }, quote).code, 'SCALP_ZONE');
    client.snapshot = async () => data;
    client.book.push([3.55], [3.6]);
    const trader = create();
    try {
      assert.match(await trader.cycle(), /đã xác nhận SL\/TP/);
      assert.equal(reviews, 1);
      assert.equal(client.submissions.length, 1);
      assert.equal(state().intent.pullbackOpenTime, CLOSE_TIME - M5_MS);
    } finally {
      trader.close();
    }
  });
}

test('does not reuse a completed scalp entry from the same pullback in the next M5 candle', async t => {
  let reviews = 0;
  const { create, client } = makeExchange(t, { intrabar: true, entryMode: 'scalp',
    async entryFilter({ signal }) {
      reviews++;
      return { decision: 'approve', reason: 'Nhịp hồi giữ vùng.', stopLossPrice: signal.allowedStops[0] };
    },
  });
  scalpMarket(client, 1);
  client.book.push([3.55], [3.6]);
  const first = create();
  try {
    assert.match(await first.cycle(), /đã xác nhận SL\/TP/);
    client.orders = [];
    client.positions = [];
    assert.match(await first.cycle(), /đã đóng/);
  } finally {
    first.close();
  }
  client.time += M5_MS;
  client.snapshot = async () => advanceScalpSnapshot(scalpSnapshot(1), 1);
  client.book.push([3.6]);
  const restarted = create();
  try {
    assert.match(await restarted.cycle(), /SCALP_DUPLICATE.*nhịp hồi này/);
    assert.equal(reviews, 1);
    assert.equal(client.submissions.length, 1);
  } finally {
    restarted.close();
  }
});

for (const { side, scenario } of [
  { side: 'LONG', scenario: 'fill' }, { side: 'SHORT', scenario: 'fill' },
  { side: 'LONG', scenario: 'recheck' }, { side: 'LONG', scenario: 'cost' },
  { side: 'LONG', scenario: 'invalid-stop' }, { side: 'LONG', scenario: 'expired' },
  { side: 'LONG', scenario: 'wide-book' },
]) {
  test(`scalp ${side} ${scenario} uses preapproval and the executable bid or ask`, async t => {
    const direction = side === 'LONG' ? 1 : -1;
    let reviews = 0;
    const { create, client, state } = makeExchange(t, {
      side, intrabar: true, entryMode: 'scalp',
      async entryFilter({ signal }) {
        reviews++;
        assert.equal(signal.side, side);
        assert.equal(signal.scalp.h4, side === 'LONG' ? 'SHORT' : 'LONG');
        assert.equal(signal.scalp.triggerPrice, 1000 + direction * 3.5);
        assert.equal(signal.indicators.relativeVolumeM5, 1.5);
        assert.ok(signal.indicators.rsi14 > 0 && signal.indicators.rsi14 < 100);
        assert.equal(state().intent, null);
        return { decision: 'approve', reason: 'Vùng M15 giữ được.',
          stopLossPrice: scenario === 'invalid-stop' ? 10 : signal.allowedStops[0] };
      },
    });
    scalpMarket(client, direction, scenario);
    client.book.push([3.15, scenario === 'wide-book' ? 0.35 : 0.1]);
    const trader = create();
    try {
      const first = await trader.cycle();
      assert.equal(client.submissions.length, 0);
      assert.equal(reviews, scenario === 'cost' ? 0 : 1);
      if (scenario === 'cost') return assert.match(first, /\[SCALP_COST\]/);
      if (scenario === 'invalid-stop') return assert.match(first, /SL ngoài các mức/);
      assert.match(first, /\[SCALP_ARMED\]/);
      if (scenario === 'expired') client.time += 121_000;
      const spread = scenario === 'wide-book' ? 0.35 : 0.1;
      client.book.push([3.6, spread], [scenario === 'recheck' ? 3.2 : 3.65, spread]);
      const second = await trader.cycle();
      assert.equal(reviews, scenario === 'expired' ? 2 : 1);
      if (['fill', 'expired', 'wide-book'].includes(scenario)) {
        assert.match(second, /đã xác nhận SL\/TP/);
        assert.equal(client.submissions.length, 1);
        assert.equal(state().intent.state, 'protected');
        const take = JSON.parse(client.submissions[0].takeProfit).stopPrice;
        assert.ok(direction * (take - 1000) > 15);
      } else {
        assert.match(second, /\[SCALP_RECHECK\]/);
        assert.equal(client.submissions.length, 0);
        assert.equal(state().intent, null);
      }
    } finally {
      trader.close();
    }
  });
}

for (const { side, scenario } of [
  { side: 'LONG', scenario: 'first-quote-crossed' }, { side: 'SHORT', scenario: 'first-quote-crossed' },
  { side: 'LONG', scenario: 'price-ran-during-review' }, { side: 'LONG', scenario: 'returns-after-late-quote' },
  { side: 'LONG', scenario: 'reviews-earlier' },
]) {
  test(`scalp ${side} ${scenario} respects the entry window`, async t => {
    const direction = side === 'LONG' ? 1 : -1;
    let reviews = 0;
    const reviewLogs = [];
    const { create, client, state } = makeExchange(t, {
      side, intrabar: true, entryMode: 'scalp',
      reviewLog: line => { if (line.startsWith('[AI_')) reviewLogs.push(line); },
      async entryFilter({ signal }, { onRequest }) {
        reviews++;
        onRequest();
        assert.equal(state().intent, null);
        return { decision: 'approve', reason: 'Vùng hồi hợp lệ.', stopLossPrice: signal.allowedStops[0] };
      },
    });
    scalpMarket(client, direction);
    const trader = create();
    try {
      if (scenario === 'reviews-earlier') {
        client.book.push([2]);
        assert.match(await trader.cycle(), /\[SCALP_ARMED\]/);
        assert.equal(reviews, 1);
        assert.equal(client.submissions.length, 0);
        return;
      }
      if (scenario === 'returns-after-late-quote') {
        client.book.push([5]);
        assert.match(await trader.cycle(), /\[SCALP_LATE\].*giới hạn/);
        assert.equal(reviews, 0);
        assert.equal(reviewLogs.length, 0);
        assert.equal(client.submissions.length, 0);
      }
      client.book.push([3.55], [scenario === 'price-ran-during-review' ? 5 : 3.6]);
      const message = await trader.cycle();
      assert.equal(reviews, 1);
      assert.equal(reviewLogs.length, 2);
      assert.match(reviewLogs[0], /^\[AI_REQUEST\].*scalp/);
      assert.match(reviewLogs[1], /^\[AI_APPROVE\].*Vùng hồi hợp lệ\..*SL .*ms$/);
      if (scenario === 'price-ran-during-review') {
        assert.match(message, /\[SCALP_RECHECK\].*giới hạn/);
        assert.equal(client.submissions.length, 0);
        assert.equal(state().intent, null);
        client.book.push([3.6], [3.65]);
        assert.match(await trader.cycle(), /đã xác nhận SL\/TP/);
        assert.equal(reviews, 1);
        assert.equal(reviewLogs.length, 2);
      } else {
        assert.match(message, /đã xác nhận SL\/TP/);
      }
      assert.equal(client.submissions.length, 1);
      assert.equal(client.submissions[0].side, side === 'LONG' ? 'BUY' : 'SELL');
      assert.equal(state().intent.state, 'protected');
    } finally {
      trader.close();
    }
  });
}

test('VST early mode sends an AI-approved breakout only if the fresh quote confirms the same setup', async t => {
  for (const [finalPrice, expectedOrders, expectedLog] of [
    [105.3, 1, /đã xác nhận SL\/TP.*SL theo AI: 103.1/],
    [105, 0, /điểm vào đã thay đổi/],
  ]) {
    const { create, client, state } = makeExchange(t, {
      intrabar: true,
      entryMode: 'early',
      async entryFilter({ signal }) {
        assert.equal(signal.candleTime, CLOSE_TIME);
        assert.deepEqual(signal.setup, { kind: 'breakout', level: 105, h4: 'LONG', h1: 'NEUTRAL' });
        assert.equal(state().intent, null);
        client.quotePrice = finalPrice;
        return { decision: 'approve', reason: 'M5 đã vượt kháng cự M15.', stopLossPrice: 103.1 };
      },
    });
    client.time = CLOSE_TIME + 20_000;
    client.quotePrice = 105.4;
    client.snapshot = async () => ({
      ...snapshot(1),
      h1: snapshot(0).h1,
      m15: candles(M15_MS, Array(25).fill(104)),
      m5: candles(M5_MS, Array.from({ length: 60 }, (_, i) => 100 + (i === 59 ? 4 : i / 10))),
    });
    const trader = create();
    try {
      assert.match(await trader.cycle(), expectedLog);
      assert.equal(client.submissions.length, expectedOrders);
      assert.equal(client.quoteCalls, 2);
      assert.equal(state().intent?.state, expectedOrders ? 'protected' : undefined);
    } finally {
      trader.close();
    }
  }
});

for (const { name, side, stop, quote, expected } of [
  { name: 'M5 LONG uses the AI stop and sizes from notional', side: 'LONG', stop: 103.91, quote: 106.2 },
  { name: 'M5 SHORT uses the AI stop and sizes from notional', side: 'SHORT', stop: 96.09, quote: 93.8 },
  { name: 'a quote that loses the M5 crossing blocks the order', side: 'LONG', stop: 103.91, quote: 104,
    expected: /giá mới không còn xác nhận tín hiệu M5/ },
  { name: 'a quote past the AI stop blocks the order', side: 'LONG', stop: 105.8, quote: 105.7,
    expected: /đã chạm hoặc vượt điểm SL/ },
  { name: 'a missing AI stop blocks the order', side: 'LONG', quote: 106, expected: /AI trả điểm SL/ },
  { name: 'an AI stop on the wrong side blocks the order', side: 'SHORT', stop: 93, quote: 94,
    expected: /AI trả điểm SL/ },
  { name: 'an AI stop beyond the technical limit blocks the order', side: 'LONG', stop: 95, quote: 106,
    expected: /AI trả điểm SL/ },
]) {
  test(name, async t => {
    const direction = side === 'LONG' ? 1 : -1;
    const initialQuote = 100 + 6 * direction;
    const { create, client, state } = makeExchange(t, {
      mode: 'live',
      side,
      intrabar: true,
      priceFeed: { latest: { price: initialQuote, timestamp: CLOSE_TIME + 19_000 } },
      async entryFilter({ signal }) {
        assert.equal(signal.candleTime, CLOSE_TIME);
        assert.equal(signal.observedAt, client.time - client.quoteAge);
        assert.equal(client.quoteCalls, 0);
        assert.equal(state().intent, null);
        client.quotePrice = quote;
        return { decision: 'approve', reason: 'M5 hồi đúng hướng.', stopLossPrice: stop };
      },
    });
    client.time = CLOSE_TIME + 20_000;
    client.quotePrice = initialQuote;
    client.snapshot = async (_symbol, { includeM5 }) => {
      assert.equal(includeM5, true);
      return {
        ...snapshot(direction),
        m5: candles(M5_MS, Array.from({ length: 60 }, (_, i) => 100 + direction * (i === 59 ? 4 : i / 10))),
      };
    };
    const trader = create();
    try {
      const message = await trader.cycle().catch(error => error.message);
      if (expected) {
        assert.match(message, expected);
        assert.equal(client.submissions.length, 0);
        assert.equal(state().intent, null);
      } else {
        assert.match(message, /đã xác nhận SL\/TP/);
        assert.equal(client.quoteCalls, 1);
        assert.equal(client.submissions.length, 1);
        assert.equal(state().intent.candleTime, CLOSE_TIME);
        assert.equal(state().intent.stop, side === 'LONG' ? '104.0' : '96.0');
        assert.equal(state().intent.target, side === 'LONG' ? '109.5' : '90.5');
        const plannedNotional = Number(client.submissions[0].quantity) * quote;
        assert.ok(plannedNotional <= 25 && plannedNotional > 24.98);
        assert.ok(client.time < CLOSE_TIME + M5_MS);
      }
    } finally {
      trader.close();
    }
  });
}

test('skips unaffordable minimum quantities and targets that fail the after-cost test', async t => {
  for (const [options, expected] of [
    [{ notional: '1' }, /thấp hơn mức tối thiểu/],
    [{ rewardRisk: 1 }, /Tỷ lệ TP\/SL.*thấp hơn/],
  ]) {
    const { create, client, state } = makeExchange(t, options);
    const trader = create();
    try {
      await assert.rejects(trader.cycle(), expected);
      assert.equal(client.submissions.length, 0);
      assert.equal(state().intent, null);
    } finally {
      trader.close();
    }
  }
});
