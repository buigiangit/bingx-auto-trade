import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { run } from './cli.mjs';

const DISK_MOUNT = '/var/data';

export function workerArgs(env) {
  const mode = env.BINGX_TRADE_MODE?.trim() || 'paper';
  if (!['paper', 'vst', 'live'].includes(mode)) {
    throw new Error('BINGX_TRADE_MODE phải là paper, vst hoặc live.');
  }
  if (mode === 'live' && env.BINGX_CONFIRM_LIVE_ORDERS?.trim() !== 'true') {
    throw new Error('Chế độ live cần BINGX_CONFIRM_LIVE_ORDERS=true.');
  }
  const symbol = (env.BINGX_SYMBOL?.trim() || 'BTC-USDT').toUpperCase();
  if (!/^[A-Z0-9]{1,30}-USDT$/.test(symbol)) {
    throw new Error('BINGX_SYMBOL cần có dạng BTC-USDT.');
  }
  const state = join(DISK_MOUNT, `bingx-${mode}-${symbol}.json`);
  const args = [mode, '--ai', '--symbol', symbol, '--state', state];
  if (mode !== 'paper') {
    const notional = env.BINGX_NOTIONAL?.trim();
    if (!notional) throw new Error('Điền BINGX_NOTIONAL bằng giá trị vị thế theo USDT.');
    args.push('--notional', notional);
  }
  if (mode === 'live') {
    args.push('--confirm-live-orders');
    if (env.BINGX_LIVE_COMBINED?.trim() === 'true') args.push('--entry-mode', 'combined');
  }
  return args;
}

export function requirePersistentDisk(mountInfo) {
  const mounted = mountInfo.split('\n').some(line => line.split(' ')[4] === DISK_MOUNT);
  if (!mounted) throw new Error('Chưa gắn Persistent Disk tại /var/data. Worker dừng để bảo toàn trạng thái lệnh.');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const shutdown = new AbortController();
  const stop = () => shutdown.abort();
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  try {
    const args = workerArgs(process.env);
    requirePersistentDisk(readFileSync('/proc/self/mountinfo', 'utf8'));
    process.exitCode = await run(args, { signal: shutdown.signal });
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
}
