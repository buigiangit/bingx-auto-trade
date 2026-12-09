import assert from 'node:assert/strict';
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
    [[], 'invalid', /strict hoặc early/],
    [[], 'early', /early cần --ai/],
    [[], 'scalp', /scalp cần --ai/],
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
