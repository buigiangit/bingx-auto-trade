import assert from 'node:assert/strict';
import test from 'node:test';
import { BingXClient, BingXError } from '../src/bingx.mjs';

const ORDER_PATH = '/openApi/swap/v2/trade/order';
const SERVER_MS = 1_796_470_200_000;
const CLOCK = () => Response.json({ code: 0, data: { serverTime: SERVER_MS } });

function fixtureClient(fetchImpl) {
  const client = new BingXClient({
    mode: 'vst', apiKey: 'fixture-key', secret: 'fixture-secret', fetchImpl,
  });
  client.now = () => SERVER_MS;
  return client;
}

test('signed order sends the exact encoded form that the HMAC covers', async () => {
  let writes = 0;
  const client = fixtureClient(async (url, options) => {
    if (url.endsWith('/server/time')) return CLOCK();
    writes++;
    assert.equal(url, 'https://open-api-vst.bingx.com' + ORDER_PATH);
    assert.equal(options.method, 'POST');
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers['X-BX-APIKEY'], 'fixture-key');
    assert.equal(options.headers['Content-Type'], 'application/x-www-form-urlencoded');
    assert.equal(options.body,
      'clientOrderId=fixture001&positionSide=BOTH&quantity=0.01&recvWindow=5000&side=BUY'
      + '&stopLoss=%7B%22type%22%3A%22STOP_MARKET%22%2C%22stopPrice%22%3A44500.5%2C'
      + '%22workingType%22%3A%22CONTRACT_PRICE%22%7D&symbol=BTC-USDT'
      + '&takeProfit=%7B%22type%22%3A%22TAKE_PROFIT_MARKET%22%2C%22stopPrice%22%3A47000.5%2C'
      + '%22workingType%22%3A%22CONTRACT_PRICE%22%7D&timestamp=1796470200000&type=MARKET'
      + '&signature=1f91d87800ccd10af3bd34a837c34ba85c070d69e7a291f32513f22ef58dc8de');
    return new Response('{"code":0,"data":{"order":{"orderId":9223372036854775807}}}');
  });
  const data = await client.signedPost(ORDER_PATH, {
    clientOrderId: 'fixture001', positionSide: 'BOTH', quantity: '0.01',
    side: 'BUY', symbol: 'BTC-USDT', type: 'MARKET',
    stopLoss: '{"type":"STOP_MARKET","stopPrice":44500.5,"workingType":"CONTRACT_PRICE"}',
    takeProfit: '{"type":"TAKE_PROFIT_MARKET","stopPrice":47000.5,"workingType":"CONTRACT_PRICE"}',
  });
  assert.equal(data.order.orderId, '9223372036854775807');
  assert.equal(writes, 1);
});

test('signed GET transmits timestamp and query signature on the VST host', async () => {
  const client = fixtureClient(async (url, options) => {
    if (url.endsWith('/server/time')) return CLOCK();
    assert.equal(options.method, 'GET');
    assert.equal(url, 'https://open-api-vst.bingx.com' + ORDER_PATH
      + '?clientOrderId=fixture001&recvWindow=5000&symbol=BTC-USDT&timestamp=1796470200000'
      + '&signature=20e439fb1fa7da7403c48db477b50bfe9cf0e216bd3b8deeda9eda768fc9bb58');
    return Response.json({ code: 0, data: { order: { status: 'FILLED' } } });
  });
  const data = await client.signedGet(ORDER_PATH, { symbol: 'BTC-USDT', clientOrderId: 'fixture001' });
  assert.equal(data.order.status, 'FILLED');
});

test('a disconnected write surfaces one failure without repeating the order', async () => {
  let writes = 0;
  const client = fixtureClient(async (url) => {
    if (url.endsWith('/server/time')) return CLOCK();
    writes++;
    throw new Error('Internal transport details including fixture-key.');
  });
  await assert.rejects(client.signedPost(ORDER_PATH, { symbol: 'BTC-USDT' }),
    error => error instanceof BingXError && !error.message.includes('fixture-key'));
  assert.equal(writes, 1);
});

test('market snapshot shares the exchange cutoff and omits forming candles', async () => {
  const serverTime = 1_796_472_000_000 + 2_000;
  const widths = { '4h': 14_400_000, '1h': 3_600_000, '15m': 900_000, '5m': 300_000, '1m': 60_000 };
  const candle = time => ({ time, open: '10.2', high: '12', low: '9', close: '11', volume: '13.5' });
  const client = new BingXClient({
    fetchImpl: async (url, options) => {
      assert.equal(options.headers['X-BX-APIKEY'], undefined);
      if (url.endsWith('/server/time')) {
        return Response.json({ code: 0, data: { serverTime } });
      }
      const interval = new URL(url).searchParams.get('interval');
      const width = widths[interval];
      const forming = Math.floor(serverTime / width) * width;
      return Response.json({
        code: 0,
        data: [candle(forming), candle(forming - width), candle(forming - 2 * width), candle(forming - 3 * width)],
      });
    },
  });
  const data = await client.snapshot('BTC-USDT', { includeM5: true });
  assert.ok(data.m5.length > 0);
  for (const [interval, rows] of Object.entries(data)) {
    const width = widths[{ h4: '4h', h1: '1h', m15: '15m', m5: '5m' }[interval]];
    const cutoff = serverTime - 3_000;
    assert.equal(rows.at(-1).openTime, Math.floor(cutoff / width) * width - width);
    assert.equal(rows[0].open, 10.2);
    assert.ok(rows.every((row, index) => index === 0 || rows[index - 1].openTime < row.openTime));
  }
});

test('scalp snapshots anchor M1 to the M5 boundary and preserve candle volume', async () => {
  const boundary = 1_796_472_000_000;
  const serverTime = boundary + 125_000;
  const widths = { '4h': 14_400_000, '1h': 3_600_000, '15m': 900_000, '5m': 300_000, '1m': 60_000 };
  const intervals = [];
  const client = new BingXClient({ fetchImpl: async url => {
    if (url.endsWith('/server/time')) return Response.json({ code: 0, data: { serverTime } });
    const interval = new URL(url).searchParams.get('interval');
    intervals.push(interval);
    const width = widths[interval];
    const forming = Math.floor(serverTime / width) * width;
    const data = Array.from({ length: 5 }, (_, index) => ({
      time: forming - index * width, open: '10', high: '12', low: '9', close: '11', volume: '13.5',
    }));
    return Response.json({ code: 0, data });
  } });
  const snapshot = await client.snapshot('BTC-USDT', { includeH4: false, includeM5: true, includeM1: true });
  assert.deepEqual(intervals, ['1h', '15m', '5m', '1m']);
  assert.equal(snapshot.skipH4, true);
  assert.equal(Object.hasOwn(snapshot, 'h4'), false);
  assert.equal(snapshot.m1.at(-1).openTime, boundary - widths['1m']);
  assert.equal(snapshot.m5.at(-1).openTime, boundary - widths['5m']);
  assert.equal(snapshot.m5.at(-1).volume, 13.5);
  const rolling = await client.snapshot('BTC-USDT',
    { includeH4: false, includeM5: true, includeM1: true, rollingM1: true });
  assert.equal(rolling.m1.at(-1).openTime, boundary + widths['1m']);
  const anchored = await client.snapshot('BTC-USDT', { includeH4: false, includeM5: true, includeM1: true });
  assert.equal(anchored.m1, snapshot.m1);
  assert.deepEqual(intervals, ['1h', '15m', '5m', '1m', '1m']);
});

test('shared snapshots keep each market candle cache independent', async () => {
  const serverTime = 1_796_472_000_000 + 125_000;
  const calls = [];
  const client = new BingXClient({ fetchImpl: async url => {
    if (url.endsWith('/server/time')) return Response.json({ code: 0, data: { serverTime } });
    const query = new URL(url).searchParams;
    const interval = query.get('interval');
    const symbol = query.get('symbol');
    const width = interval === '1h' ? 3_600_000 : 900_000;
    const time = Math.floor(serverTime / width) * width - width;
    const close = symbol === 'BTC-USDT' ? 50_000 : 110;
    calls.push(`${symbol}:${interval}`);
    return Response.json({ code: 0, data: [{ time, open: close, high: close, low: close, close, volume: 13 }] });
  } });
  await client.syncClock();
  const options = { includeH4: false, reuseClock: true };
  const [btc, aave] = await Promise.all([client.snapshot('BTC-USDT', options), client.snapshot('AAVE-USDT', options)]);
  assert.equal(btc.m15.at(-1).close, 50_000);
  assert.equal(aave.m15.at(-1).close, 110);
  assert.equal((await client.snapshot('BTC-USDT', options)).h1, btc.h1);
  assert.equal((await client.snapshot('AAVE-USDT', options)).h1, aave.h1);
  assert.deepEqual(calls, ['BTC-USDT:1h', 'AAVE-USDT:1h', 'BTC-USDT:15m', 'AAVE-USDT:15m']);
});
