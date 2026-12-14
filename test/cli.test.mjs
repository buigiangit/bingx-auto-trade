import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DEFAULT_OPENAI_MODEL } from '../src/ai.mjs';
import { run } from '../src/cli.mjs';
import { H1_MS, H4_MS, M15_MS } from '../src/strategy.mjs';

test('live is gated before reading credentials or attempting a connection', async () => {
  const errors = [];
  const env = new Proxy({}, { get() { throw new Error('unexpected credential read'); } });
  const exitCode = await run(['live', '--notional', '25'], { env, err: line => errors.push(line) });
  assert.equal(exitCode, 1);
  assert.deepEqual(errors, ['Chế độ live cần --confirm-live-orders.']);
});

test('vst-test requires its own confirmation before reading keys', async () => {
  const errors = [];
  const env = new Proxy({}, { get() { throw new Error('Unexpected credential read'); } });
  assert.equal(await run(['vst-test', '--notional', '10'], { env, err: line => errors.push(line) }), 1);
  assert.deepEqual(errors, ['Lệnh vst-test cần --confirm-vst-test-order.']);
});

test('LIVE combined pauses new signals for a malformed BINGX_AI_MIN_SCORE', async t => {
  const tmp = mkdtempSync(join(tmpdir(), 'bingx-ai-score-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  t.mock.method(globalThis, 'fetch', () => assert.fail('A flat account should make no request with invalid configuration'));
  const logs = [];
  const env = { OPENAI_API_KEY: 'mock-openai', BINGX_API_KEY: 'mock-bingx', BINGX_API_SECRET: 'mock-secret',
    BINGX_AI_MIN_SCORE: '8.5' };
  const args = ['live', '--ai', '--entry-mode', 'combined', '--notional', '10', '--confirm-live-orders',
    '--once', '--state', join(tmp, 'live.json')];
  assert.equal(await run(args, { env, err: line => logs.push(line) }), 0);
  assert.ok(logs.some(line => line.includes('[AI_SCORE_CONFIG]') && line.includes('tạm dừng vào lệnh mới')));
});

test('a LIVE market removed from scanning exits after reconciliation without starting a new entry cycle', async t => {
  const tmp = mkdtempSync(join(tmpdir(), 'bingx-removed-market-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const logs = [];
  let marketQueries = 0;
  const env = { OPENAI_API_KEY: 'mock-openai', BINGX_API_KEY: 'mock-bingx', BINGX_API_SECRET: 'mock-secret' };
  const args = ['live', '--ai', '--entry-mode', 'combined', '--notional', '10', '--confirm-live-orders',
    '--symbol', 'AAVE-USDT', '--state', join(tmp, 'live.json')];
  const code = await run(args, {
    env, reconcileOnly: true, signal: AbortSignal.timeout(500), err: line => logs.push(line),
    getClient: () => ({ mode: 'live', snapshot() { marketQueries++; throw new Error('Market scan started'); } }),
  });
  assert.equal(code, 0);
  assert.equal(marketQueries, 0);
  assert.ok(logs.some(line => line.includes('[BINGX_MARKET_DRAINED] AAVE-USDT')));
});

test('vst-test confirms a fully protected test order and forwards its Telegram notification', async t => {
  const tmp = mkdtempSync(join(tmpdir(), 'vst-test-order-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const token = '123456:abcdefghijklmnopqrstuvwxyzABC123';
  const now = H4_MS * 130_000 + 10_000;
  const symbol = 'BTC-USDT';
  let order, posts = 0, orderQueries = 0;
  const notifications = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const target = new URL(url);
    if (target.hostname === 'api.telegram.org') {
      assert.equal(target.pathname, `/bot${token}/sendMessage`);
      notifications.push(JSON.parse(init.body));
      return Response.json({ ok: true, result: { message_id: 8 } });
    }
    assert.equal(target.hostname, 'open-api-vst.bingx.com');
    const path = target.pathname;
    const reply = data => Response.json({ code: 0, data });
    if (path.endsWith('/server/time')) return reply({ serverTime: now });
    if (path.endsWith('/positionSide/dual')) return reply({ dualSidePosition: false });
    if (path.endsWith('/quote/contracts')) return reply([{ symbol, currency: 'USDT', status: 1,
      apiStateOpen: 'true', apiStateClose: 'true', pricePrecision: 1, quantityPrecision: 4,
      tradeMinQuantity: 0.0001, tradeMinUSDT: 2 }]);
    if (path.endsWith('/ticker/price')) return reply({ symbol, price: '1000', time: now - 1000 });
    if (path.endsWith('/positions')) return reply(order ? [{ symbol, positionSide: 'LONG', positionAmt: order.quantity, avgPrice: '1000' }] : []);
    if (path.endsWith('/openOrders')) {
      if (!order) return reply({ orders: [] });
      const shared = { symbol, status: 'NEW', side: 'SELL', positionSide: 'BOTH', workingType: 'CONTRACT_PRICE', executedQty: '0' };
      return reply({ orders: [
        { ...shared, orderId: '1', type: 'STOP_MARKET', reduceOnly: true, origQty: order.quantity,
          stopPrice: JSON.parse(order.stopLoss).stopPrice },
        { ...shared, orderId: '2', type: 'TAKE_PROFIT_MARKET', reduceOnly: true, origQty: order.quantity,
          stopPrice: JSON.parse(order.takeProfit).stopPrice },
      ] });
    }
    assert.match(path, /\/trade\/order$/);
    if (init.method === 'POST') {
      order = Object.fromEntries(new URLSearchParams(init.body));
      posts++;
      assert.equal(order.type, 'MARKET');
      return reply({});
    }
    if (++orderQueries === 1) return reply({ order: { ...order, status: 'NEW', origQty: order.quantity, executedQty: '0' } });
    return reply({ order: { ...order, status: 'FILLED', origQty: order.quantity, executedQty: order.quantity, avgPrice: '1000' } });
  });
  const errors = [];
  const options = { env: { BINGX_TRADE_MODE: 'live', BINGX_ENTRY_MODE: 'scalp',
    BINGX_API_KEY: 'fake-key', BINGX_API_SECRET: 'fake-secret', TELEGRAM_BOT_TOKEN: token, TELEGRAM_CHAT_ID: '-1001234567890' },
    err: line => errors.push(line) };
  const args = ['vst-test', '--confirm-vst-test-order', '--notional', '10', '--state', join(tmp, 'test.json')];
  assert.equal(await run(args, options), 0);
  assert.equal(await run(args, options), 0);
  assert.equal(posts, 1);
  assert.equal(orderQueries, 3);
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].chat_id, '-1001234567890');
  assert.match(notifications[0].text, /LONG Market.*#BTC[\s\S]*Entry: 1000 USDT[\s\S]*BingX VST/);
  assert.ok(errors.every(line => /\[VST_TEST\].*đã xác nhận SL\/TP/.test(line)));
});

test('notional is required before credentials in vst and confirmed live', async () => {
  for (const args of [['vst'], ['live', '--confirm-live-orders']]) {
    const errors = [];
    const exitCode = await run(args, { env: {}, err: line => errors.push(line) });
    assert.equal(exitCode, 1);
    assert.match(errors.join(), /--notional/);
  }
});

test('account check reads one-way mode and counts positions without sending an order', async t => {
  const hits = [];
  const replies = {
    '/openApi/swap/v2/server/time': { serverTime: 1_800_000_000_000 },
    '/openApi/swap/v1/positionSide/dual': { dualSidePosition: 'false' },
    '/openApi/swap/v2/trade/openOrders': { orders: [{ symbol: 'BTC-USDT' }] },
    '/openApi/swap/v2/user/positions': [{ symbol: 'BTC-USDT', positionAmt: '0.12' }],
  };
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const parsed = new URL(url);
    assert.equal(parsed.hostname, 'open-api.bingx.com');
    assert.equal(init.method, 'GET');
    assert.ok(Object.hasOwn(replies, parsed.pathname));
    hits.push(parsed.pathname);
    return Response.json({ code: 0, data: replies[parsed.pathname] });
  });
  const lines = [];
  const errors = [];
  const result = await run(['check', '--mode', 'live'], {
    env: { BINGX_API_KEY: 'fake-key', BINGX_API_SECRET: 'fake-secret' },
    out: line => lines.push(line),
    err: line => errors.push(line),
  });
  assert.deepEqual(errors, []);
  assert.equal(result, 0);
  assert.deepEqual(hits, Object.keys(replies));
  assert.deepEqual(JSON.parse(lines[0]), {
    mode: 'live', symbol: 'BTC-USDT', oneWay: true, openOrders: 1, openPositions: 1,
  });
});

test('AI mode requires an OpenAI key before using the exchange', async () => {
  for (const args of [['analyze'], ['paper', '--ai'], ['live', '--ai', '--confirm-live-orders', '--notional', '10']]) {
    const errors = [];
    assert.equal(await run(args, { env: {}, err: line => errors.push(line) }), 1);
    assert.match(errors.join(), /OPENAI_API_KEY/);
  }
});

test('early entry accepts its environment flag, requires AI, and allows a strict override', async () => {
  const args = ['vst', '--notional', '10'];
  for (const [options, BINGX_ENTRY_MODE, expected] of [
    [[], 'invalid', /strict, early, scalp hoặc combined/],
    [[], 'early', /early cần --ai/],
    [[], 'scalp', /scalp cần --ai/],
    [[], 'combined', /combined cần --ai/],
    [['--entry-mode', 'early', '--ai'], 'strict', /OPENAI_API_KEY/],
    [['--entry-mode', 'strict'], 'early', /BINGX_API_KEY/],
  ]) {
    const errors = [];
    const env = { BINGX_ENTRY_MODE };
    assert.equal(await run([...args, ...options], { env, err: line => errors.push(line) }), 1);
    assert.match(errors.join(), expected);
  }
});

test('analyze combines public VST candles and OpenAI without BingX credentials', async t => {
  const nextOpen = H4_MS * 130_000;
  const frameWidths = { '4h': H4_MS, '1h': H1_MS, '15m': M15_MS };
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const target = new URL(url);
    calls.push({ host: target.hostname, method: init.method });
    if (target.hostname === 'api.openai.com') {
      assert.equal(target.pathname, '/v1/responses');
      assert.equal(new Headers(init.headers).get('authorization'), 'Bearer fixture-openai-key');
      assert.equal(JSON.parse(init.body).model, DEFAULT_OPENAI_MODEL);
      return Response.json({
        status: 'completed',
        output: [{
          type: 'message', role: 'assistant', status: 'completed', content: [{
            type: 'output_text', text: JSON.stringify({ decision: 'skip', reason: 'Xu hướng đi ngang.' }),
          }],
        }],
      });
    }
    assert.equal(target.hostname, 'open-api-vst.bingx.com');
    assert.equal(init.method, 'GET');
    assert.equal(new Headers(init.headers).get('x-bx-apikey'), null);
    const step = frameWidths[target.searchParams.get('interval')];
    const data = step ? Array.from({ length: 205 }, (_, i) => ({
      time: nextOpen - (i + 1) * step, open: '100', high: '101', low: '99', close: '100',
    })) : { serverTime: nextOpen + 4000 };
    return Response.json({ code: 0, data });
  });
  const output = [];
  const errors = [];
  const code = await run(['analyze', '--mode', 'vst'], {
    env: { OPENAI_API_KEY: 'fixture-openai-key' }, out: line => output.push(line), err: line => errors.push(line),
  });
  assert.deepEqual(errors, []);
  assert.equal(code, 0);
  assert.deepEqual(calls.map(call => call.method), ['GET', 'GET', 'GET', 'GET', 'POST']);
  assert.deepEqual(JSON.parse(output[0]), {
    symbol: 'BTC-USDT', mode: 'vst', model: DEFAULT_OPENAI_MODEL, candidate: null,
    decision: 'skip', reason: 'Xu hướng đi ngang.',
  });
});
