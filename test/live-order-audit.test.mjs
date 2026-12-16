import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { BingXError } from '../src/bingx.mjs';
import { ExchangeTrader } from '../src/exchange.mjs';
import { StateFile } from '../src/state.mjs';
import { H1_MS, H4_MS, M15_MS } from '../src/strategy.mjs';

const SYMBOL = 'BTC-USDT';
const BOUNDARY = 400 * H4_MS;
const ORDER_ID = '846609596284801023';

function candles(interval, prices, time) {
  const boundary = time - time % interval;
  return prices.map((price, index) => ({
    openTime: boundary - (prices.length - index) * interval,
    open: price, close: price, low: price - 1, high: price + 1,
  }));
}

function scenario(t, { error, becomeNonFlat = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'bingx-live-order-audit-'));
  const statePath = join(dir, 'state.json');
  const log = [];
  const posts = [];
  const historyRequests = [];
  let positions = [];
  let openOrders = [];
  let historicalOrders = [];
  let queuedOrders;
  let historyError;
  let order;
  let snapshots = 0;
  let time = BOUNDARY + 2_000;
  const client = {
    mode: 'live',
    now: () => time,
    async syncClock() {},
    async snapshot() {
      snapshots++;
      return {
        h4: candles(H4_MS, Array.from({ length: 220 }, (_, index) => 500 + index), time),
        h1: candles(H1_MS, Array.from({ length: 100 }, (_, index) => 500 + index), time),
        m15: candles(M15_MS, [...Array(30).fill(100), 98, 102], time),
      };
    },
    async publicGet(path) {
      if (path.endsWith('/ticker/price')) return { symbol: SYMBOL, price: '102', time: time - 1_000 };
      assert.match(path, /\/quote\/contracts$/);
      return [{ symbol: SYMBOL, currency: 'USDT', status: 1, apiStateOpen: true, apiStateClose: true,
        pricePrecision: 1, quantityPrecision: 4, tradeMinQuantity: '0.0001', tradeMinUSDT: '2' }];
    },
    async signedGet(path, params) {
      if (path.endsWith('/positionSide/dual')) return { dualSidePosition: false };
      if (path.endsWith('/openOrders')) return { orders: openOrders };
      if (path.endsWith('/positions')) {
        if (queuedOrders) {
          openOrders = queuedOrders;
          queuedOrders = undefined;
        }
        return positions;
      }
      if (path.endsWith('/trade/allOrders')) {
        historyRequests.push(params);
        if (historyError) throw historyError;
        return historicalOrders;
      }
      assert.match(path, /\/trade\/order$/);
      if (!order || order.clientOrderId !== params.clientOrderId) {
        throw new BingXError('Không tra được lệnh.', { apiCode: 109421 });
      }
      return { order };
    },
    async signedPost(path, params) {
      assert.match(path, /\/trade\/order$/);
      assert.equal(StateFile.read(statePath).intent.state, 'awaiting');
      posts.push(params);
      if (becomeNonFlat) positions = [{ symbol: SYMBOL, positionAmt: '0.01' }];
      if (error) throw error;
      order = { ...params, orderId: ORDER_ID, status: 'NEW', executedQty: '0', origQty: params.quantity };
      return { order };
    },
  };
  const openTrader = () => new ExchangeTrader({ statePath, client, accountIdentity: 'mock-live-key',
    symbol: SYMBOL, notional: '25', rewardRisk: 1.5, reviewLog: message => log.push(message) });
  let trader = openTrader();
  t.after(() => { trader.close(); rmSync(dir, { recursive: true, force: true }); });

  function fill() {
    const [params] = posts;
    order = { ...order, status: 'FILLED', avgPrice: '102', executedQty: params.quantity };
    positions = [{ symbol: SYMBOL, positionSide: 'LONG', positionAmt: params.quantity, avgPrice: '102' }];
    const common = { symbol: SYMBOL, side: 'SELL', status: 'NEW', positionSide: 'BOTH',
      workingType: 'CONTRACT_PRICE', reduceOnly: true, executedQty: '0', origQty: params.quantity };
    openOrders = [params.stopLoss, params.takeProfit].map((wire, index) => {
      const { type, stopPrice } = JSON.parse(wire);
      return { ...common, type, stopPrice, orderId: String(index + 1) };
    });
  }

  return {
    trader, log, posts, fill, historyRequests,
    intent: () => StateFile.read(statePath).intent, snapshots: () => snapshots,
    advanceBar() { time += M15_MS; },
    clearPositions() { positions = []; },
    queueOpenOrder() { queuedOrders = [{ symbol: SYMBOL, status: 'NEW' }]; },
    failHistory(error) { historyError = error; },
    restart() {
      trader.close();
      trader = openTrader();
      return trader;
    },
    setHistory(...overrides) {
      historicalOrders = overrides.map(fields => ({
        ...posts[0], origQty: posts[0].quantity, orderId: ORDER_ID, status: 'CANCELLED', executedQty: '0',
        time: BOUNDARY + 2_000, updateTime: BOUNDARY + 2_000, ...fields,
      }));
    },
  };
}

function stage(log, code) {
  return log.filter(message => message.startsWith(`[${code}]`));
}

test('LIVE order ACK is separate from a verified fill, even without Telegram', async t => {
  const { trader, log, posts, fill, intent } = scenario(t);
  await assert.rejects(trader.cycle(), /Chưa xác nhận lệnh khớp đủ/);
  assert.equal(intent().state, 'awaiting');
  const [{ clientOrderId }] = posts;
  for (const code of ['ORDER_POST', 'ORDER_ACK']) {
    const messages = stage(log, code);
    assert.equal(messages.length, 1);
    assert.ok(messages[0].includes(SYMBOL) && messages[0].includes(clientOrderId));
  }
  assert.equal(stage(log, 'ORDER_FILLED').length, 0);
  fill();
  assert.match(await trader.cycle(), /đã xác nhận SL\/TP/);
  assert.match(await trader.cycle(), /đã xác nhận SL\/TP/);
  assert.equal(intent().state, 'protected');
  const fills = stage(log, 'ORDER_FILLED');
  assert.equal(fills.length, 1);
  assert.ok(fills[0].includes(SYMBOL) && fills[0].includes(clientOrderId));
  assert.equal(posts.length, 1);
});

test('definitive margin rejection leaves a completed intent after a flat-account check', async t => {
  const error = new BingXError('BingX từ chối vì thiếu ký quỹ.', { apiCode: 101204 });
  const { trader, log, posts, intent, advanceBar } = scenario(t, { error });
  await trader.cycle();
  assert.equal(posts.length, 1);
  assert.equal(intent().state, 'complete');
  assert.equal(trader.canScanFast, true);
  assert.equal(stage(log, 'ORDER_ACK').length, 0);
  assert.equal(stage(log, 'ORDER_FILLED').length, 0);
  const [rejection] = stage(log, 'ORDER_REJECTED');
  assert.ok(rejection?.includes('101204') && rejection.includes(SYMBOL) && rejection.includes(intent().clientId));
  await trader.cycle();
  assert.equal(posts.length, 1, 'the same candle is still deduplicated');
  advanceBar();
  await trader.cycle();
  assert.equal(posts.length, 2, 'a fresh candle can reach the exchange again');
  assert.notEqual(posts[0].clientOrderId, posts[1].clientOrderId);
});

test('a definitive response does not clear the intent if a position appeared before the account check', async t => {
  const error = new BingXError('BingX báo thiếu ký quỹ.', { apiCode: 101204 });
  const { trader, log, posts, intent, snapshots } = scenario(t, { error, becomeNonFlat: true });
  await assert.rejects(trader.cycle());
  await assert.rejects(trader.cycle());
  assert.equal(intent().state, 'awaiting');
  assert.equal(trader.canScanFast, false);
  assert.equal(snapshots(), 1, 'next cycle reconciles first');
  assert.equal(posts.length, 1);
  assert.equal(stage(log, 'ORDER_ACK').length, 0);
});

test('transport failures and duplicate-ID errors remain unresolved and never POST again', async t => {
  for (const error of [
    new BingXError('Lỗi kết nối khi gửi lệnh.'),
    new BingXError('Mã lệnh đã được dùng.', { apiCode: 101481 }),
    new BingXError('BingX không xác nhận được tham số hoặc mã lệnh.', { apiCode: 101400 }),
  ]) {
    const { trader, log, posts, intent, snapshots } = scenario(t, { error });
    await assert.rejects(trader.cycle(), /BingX 109421.*lịch sử/);
    await assert.rejects(trader.cycle(), /BingX 109421.*lịch sử/);
    assert.equal(intent().state, 'awaiting');
    assert.equal(snapshots(), 1);
    assert.equal(posts.length, 1);
    assert.equal(stage(log, 'ORDER_REJECTED').length, 0);
    const [unknown] = stage(log, 'ORDER_POST_UNKNOWN');
    assert.ok(unknown?.includes(SYMBOL) && unknown.includes(intent().clientId));
  }
});

test('conflicting or potentially active history retains the original intent', async t => {
  const error = new BingXError('Phản hồi gửi lệnh bị gián đoạn.');
  const { trader, posts, intent, snapshots, historyRequests, setHistory, advanceBar } = scenario(t, { error });
  await assert.rejects(trader.cycle(), /BingX 109421.*lịch sử/);
  assert.equal(historyRequests.at(-1)?.symbol, SYMBOL);
  for (const records of [
    [{ status: 'NEW' }],
    [{ status: 'CANCELLED', executedQty: '0.01' }],
    [{}, {}],
  ]) {
    setHistory(...records);
    advanceBar();
    const priorLookups = historyRequests.length;
    await assert.rejects(trader.cycle());
    assert.equal(historyRequests.length, priorLookups + 1);
    assert.equal(intent().state, 'awaiting');
    assert.equal(trader.canScanFast, false);
  }
  assert.equal(posts.length, 1);
  assert.equal(snapshots(), 1);
});

test('missing historical order releases an old persisted intent after two flat checks and uses a new ID', async t => {
  const error = new BingXError('Phản hồi gửi lệnh bị gián đoạn.');
  const { trader, posts, intent, snapshots, setHistory, advanceBar, restart, log } = scenario(t, { error });
  await assert.rejects(trader.cycle(), /Bot tiếp tục đối soát yêu cầu đang chờ/);
  const oldId = intent().clientId;
  setHistory({ clientOrderId: 'an-unrelated-order' });
  advanceBar();
  const restored = restart();
  assert.match(await restored.cycle(), /^\[ORDER_RESUMED_FLAT\].*BTC-USDT/);
  assert.equal(intent().clientId, oldId);
  assert.equal(intent().state, 'complete');
  assert.equal(snapshots(), 1, 'recovery itself does not scan or post a signal');
  assert.equal(posts.length, 1);
  assert.equal(stage(log, 'ORDER_FILLED').length, 0);
  await assert.rejects(restored.cycle(), /Bot tiếp tục đối soát yêu cầu đang chờ/);
  assert.equal(posts.length, 2);
  assert.notEqual(posts[1].clientOrderId, oldId);
});

test('missing history keeps a position or an order that appears during the flat recheck blocked', async t => {
  const error = new BingXError('Phản hồi gửi lệnh bị gián đoạn.');
  const { trader, posts, intent, clearPositions, queueOpenOrder, advanceBar, log } =
    scenario(t, { error, becomeNonFlat: true });
  await assert.rejects(trader.cycle(), /Bot tiếp tục đối soát yêu cầu đang chờ/);
  advanceBar();
  await assert.rejects(trader.cycle(), /đang có vị thế/);
  clearPositions();
  advanceBar();
  queueOpenOrder();
  await assert.rejects(trader.cycle(), /đang có lệnh mở/);
  assert.equal(intent().state, 'awaiting');
  assert.equal(posts.length, 1);
  assert.equal(stage(log, 'ORDER_RESUMED_FLAT').length, 0);
});

test('a history API failure keeps an old intent blocked even when the account is flat', async t => {
  const error = new BingXError('Phản hồi gửi lệnh bị gián đoạn.');
  const { trader, posts, intent, failHistory, advanceBar } = scenario(t, { error });
  await assert.rejects(trader.cycle());
  advanceBar();
  failHistory(new BingXError('BingX trả HTTP 429.', { httpStatus: 429 }));
  await assert.rejects(trader.cycle(), /Không đọc được lịch sử lệnh.*429/);
  assert.equal(intent().state, 'awaiting');
  assert.equal(posts.length, 1);
});

test('matching terminal history releases a persisted intent only after the account is flat', async t => {
  const error = new BingXError('Phản hồi gửi lệnh bị gián đoạn.');
  const { trader, posts, intent, historyRequests, setHistory, advanceBar, restart, clearPositions, log }
    = scenario(t, { error, becomeNonFlat: true });
  await assert.rejects(trader.cycle(), /BingX 109421.*lịch sử/);
  const intentBeforeRestart = intent();
  assert.equal(intentBeforeRestart.state, 'awaiting');
  setHistory({ clientOrderId: 'an-unrelated-order' }, {});
  advanceBar();
  const restored = restart();
  await assert.rejects(restored.cycle(), /Chưa xác nhận lệnh khớp đủ/);
  assert.equal(intent().state, 'awaiting');
  assert.equal(restored.canScanFast, false);
  clearPositions();
  await restored.cycle();
  assert.equal(posts.length, 1);
  const { symbol, startTime, endTime } = historyRequests.at(-1);
  assert.equal(symbol, SYMBOL);
  assert.ok(startTime <= BOUNDARY + 2_000 && endTime >= BOUNDARY + 2_000);
  assert.equal(intent().clientId, intentBeforeRestart.clientId);
  assert.equal(intent().state, 'complete');
  assert.equal(restored.canScanFast, true);
  assert.equal(stage(log, 'ORDER_FILLED').length, 0);
  await assert.rejects(restored.cycle(), /BingX 109421.*lịch sử/);
  assert.equal(posts.length, 2);
  assert.notEqual(posts[0].clientOrderId, posts[1].clientOrderId);
});
