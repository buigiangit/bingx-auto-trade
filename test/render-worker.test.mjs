import assert from 'node:assert/strict';
import { test } from 'node:test';
import { requirePersistentDisk, workerArgs } from '../src/render-worker.mjs';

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
