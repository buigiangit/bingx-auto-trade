import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { configuredSymbols, requirePersistentDisk, runWorker, workerArgs } from '../src/render-worker.mjs';

test('Render worker defaults to paper with AI and persistent state', () => {
  assert.deepEqual(workerArgs({}), [
    'paper', '--ai', '--symbol', 'BTC-USDT', '--state', '/var/data/bingx-paper-BTC-USDT.json',
  ]);
});

test('Render worker maps both exchange modes without passing credentials as arguments', () => {
  const env = { BINGX_NOTIONAL: '10', BINGX_API_KEY: 'fixture', OPENAI_API_KEY: 'fixture-ai' };
  assert.deepEqual(workerArgs({ ...env, BINGX_TRADE_MODE: 'vst' }), [
    'vst', '--ai', '--symbol', 'BTC-USDT', '--state', '/var/data/bingx-vst-BTC-USDT.json', '--notional', '10',
  ]);
  assert.deepEqual(workerArgs({
    ...env, BINGX_TRADE_MODE: 'live', BINGX_CONFIRM_LIVE_ORDERS: 'true', BINGX_SYMBOL: 'eth-usdt',
  }), [
    'live', '--ai', '--symbol', 'ETH-USDT', '--state', '/var/data/bingx-live-ETH-USDT.json', '--notional', '10',
    '--confirm-live-orders',
  ]);
});

test('Render worker rejects accidental live activation, missing amounts, and missing disks', () => {
  assert.throws(() => workerArgs({ BINGX_TRADE_MODE: 'live', BINGX_NOTIONAL: '10' }), /BINGX_CONFIRM_LIVE_ORDERS/);
  assert.throws(() => workerArgs({ BINGX_TRADE_MODE: 'vst' }), /BINGX_NOTIONAL/);
  assert.throws(() => requirePersistentDisk('12 1 0:12 / / rw - overlay overlay rw\n'), /Persistent Disk/);
  assert.doesNotThrow(() => requirePersistentDisk('13 12 8:1 / /var/data rw - ext4 /dev/sda rw\n'));
});

test('the LIVE combined flag selects the shared strategy without changing position size or state path', () => {
  const env = { BINGX_TRADE_MODE: 'live', BINGX_CONFIRM_LIVE_ORDERS: 'true', BINGX_NOTIONAL: '25',
    BINGX_LIVE_COMBINED: 'true', BINGX_ENTRY_MODE: 'scalp' };
  assert.deepEqual(workerArgs(env), [
    'live', '--ai', '--symbol', 'BTC-USDT', '--state', '/var/data/bingx-live-BTC-USDT.json',
    '--notional', '25', '--confirm-live-orders', '--entry-mode', 'combined',
  ]);
  assert.ok(!workerArgs({ ...env, BINGX_TRADE_MODE: 'vst' }).includes('combined'));
});

test('Render normalizes the comma-separated coin list and preserves the legacy single-market fallback', () => {
  assert.deepEqual(configuredSymbols({ BINGX_COINS: ' btc, aave-usdt, ETH, BTC-USDT ', BINGX_SYMBOL: 'ignored' }),
    ['BTC-USDT', 'AAVE-USDT', 'ETH-USDT']);
  assert.deepEqual(configuredSymbols({ BINGX_COINS: '', BINGX_SYMBOL: 'eth-usdt' }), ['ETH-USDT']);
  assert.throws(() => configuredSymbols({ BINGX_COINS: 'BTC,,ETH' }), /BINGX_COINS/);
  assert.throws(() => configuredSymbols({ BINGX_COINS: 'BTC,../ETH' }), /BINGX_COINS/);
});

test('Render starts isolated markets with shared BingX pacing and reconciles an unlisted pending market', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'bingx-markets-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [mode, symbol, state] of [
    ['live', 'SOL-USDT', 'awaiting'], ['live', 'DOGE-USDT', 'complete'], ['vst', 'XRP-USDT', 'protected'],
  ]) {
    writeFileSync(join(dir, `bingx-${mode}-${symbol}.json`), JSON.stringify({ intent: { state } }));
  }
  const env = { BINGX_TRADE_MODE: 'live', BINGX_CONFIRM_LIVE_ORDERS: 'true', BINGX_NOTIONAL: '10',
    BINGX_LIVE_COMBINED: 'true', BINGX_COINS: 'BTC,AAVE,ETH' };
  const calls = [];
  const logs = [];
  const status = await runWorker(env, { stateDir: dir, err: line => logs.push(line),
    async runMarket(args, { getClient, reconcileOnly, err }) {
      const symbol = args[args.indexOf('--symbol') + 1];
      assert.equal(args[args.indexOf('--state') + 1], join(dir, `bingx-live-${symbol}.json`));
      assert.equal(args[args.indexOf('--notional') + 1], '10');
      assert.equal(args[args.indexOf('--entry-mode') + 1], 'combined');
      calls.push({ symbol, reconcileOnly, client: getClient({ mode: 'live' }) });
      err('Đã chuẩn bị vòng quét.');
      return 0;
    },
  });
  assert.equal(status, 0);
  assert.deepEqual(calls.map(({ symbol, reconcileOnly }) => [symbol, reconcileOnly]), [
    ['BTC-USDT', false], ['AAVE-USDT', false], ['ETH-USDT', false], ['SOL-USDT', true],
  ]);
  assert.equal(new Set(calls.map(({ client }) => client)).size, 1);
  assert.match(logs[0], /BTC-USDT, AAVE-USDT, ETH-USDT · chỉ đối soát SOL-USDT/);
  assert.ok(logs.some(line => line.startsWith('[AAVE-USDT]')));
});

test('a malformed coin list preserves reconciliation and blocks new LIVE entries', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'bingx-markets-invalid-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'bingx-live-BTC-USDT.json'), JSON.stringify({ intent: { state: 'protected' } }));
  const env = { BINGX_TRADE_MODE: 'live', BINGX_CONFIRM_LIVE_ORDERS: 'true', BINGX_NOTIONAL: '10',
    BINGX_COINS: 'BTC,,ETH' };
  const statuses = [];
  const logs = [];
  assert.equal(await runWorker(env, { stateDir: dir, err: line => logs.push(line),
    async runMarket(args, { reconcileOnly }) {
      statuses.push([args[args.indexOf('--symbol') + 1], reconcileOnly]);
      return 0;
    },
  }), 1);
  assert.deepEqual(statuses, [['BTC-USDT', true]]);
  assert.match(logs[0], /BINGX_MARKETS_CONFIG/);
});
