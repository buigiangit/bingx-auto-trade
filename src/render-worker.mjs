import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BingXClient } from './bingx.mjs';
import { run } from './cli.mjs';
import { StateFile } from './state.mjs';

const DISK_MOUNT = '/var/data';
const CONTRACT_SYMBOL = /^[A-Z0-9]{1,30}-USDT$/;

function legacySymbol(env) {
  const symbol = (env.BINGX_SYMBOL?.trim() || 'BTC-USDT').toUpperCase();
  if (!CONTRACT_SYMBOL.test(symbol)) throw new Error('BINGX_SYMBOL cần có dạng BTC-USDT.');
  return symbol;
}

export function configuredSymbols(env) {
  const coins = env.BINGX_COINS?.trim();
  if (!coins) return [legacySymbol(env)];
  const symbols = coins.split(',').map(coin => {
    const value = coin.trim().toUpperCase();
    const symbol = value.endsWith('-USDT') ? value : `${value}-USDT`;
    if (!CONTRACT_SYMBOL.test(symbol)) throw new Error('BINGX_COINS cần là danh sách coin cách nhau bằng dấu phẩy, ví dụ BTC,AAVE,ETH.');
    return symbol;
  });
  return [...new Set(symbols)];
}

export function workerArgs(env, symbol = legacySymbol(env), stateDir = DISK_MOUNT) {
  const mode = env.BINGX_TRADE_MODE?.trim() || 'paper';
  if (!['paper', 'vst', 'live'].includes(mode)) {
    throw new Error('BINGX_TRADE_MODE phải là paper, vst hoặc live.');
  }
  if (mode === 'live' && env.BINGX_CONFIRM_LIVE_ORDERS?.trim() !== 'true') {
    throw new Error('Chế độ live cần BINGX_CONFIRM_LIVE_ORDERS=true.');
  }
  const state = join(stateDir, `bingx-${mode}-${symbol}.json`);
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

function symbolsToReconcile(mode, stateDir, configured) {
  if (mode === 'paper') return [];
  const stateName = new RegExp(`^bingx-${mode}-([A-Z0-9]{1,30}-USDT)\\.json$`);
  const pending = [];
  for (const name of readdirSync(stateDir)) {
    const symbol = stateName.exec(name)?.[1];
    if (!symbol || configured.includes(symbol)) continue;
    try {
      const state = StateFile.read(join(stateDir, name));
      if (!state?.intent || state.intent.state === 'complete') continue;
    } catch {
      // Let the individual runner report an unreadable state without blocking other markets.
    }
    pending.push(symbol);
  }
  return pending;
}

export async function runWorker(env, { signal, stateDir = DISK_MOUNT, runMarket = run, err = console.error } = {}) {
  let configured = [];
  try {
    configured = configuredSymbols(env);
  } catch (error) {
    err(`[BINGX_MARKETS_CONFIG] ${error.message} Bot tạm dừng lệnh mới.`);
  }
  const [mode] = workerArgs(env, configured[0] ?? 'BTC-USDT', stateDir);
  const pending = symbolsToReconcile(mode, stateDir, configured);
  const symbols = [...configured, ...pending];
  err(`[BINGX_MARKETS] ${mode.toUpperCase()} · quét ${configured.join(', ') || 'đã tạm dừng'}${pending.length ? ` · chỉ đối soát ${pending.join(', ')}` : ''}`);
  let client;
  const getClient = config => (client ??= new BingXClient(config));
  const results = await Promise.all(symbols.map(async symbol => {
    const marketLog = symbols.length > 1 ? line => err(`[${symbol}] ${line}`) : err;
    try {
      return await runMarket(workerArgs(env, symbol, stateDir), {
        env, signal, getClient, reconcileOnly: pending.includes(symbol), err: marketLog,
      });
    } catch (error) {
      marketLog(error.message);
      return 1;
    }
  }));
  return !configured.length || results.some(code => code !== 0) ? 1 : 0;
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
    requirePersistentDisk(readFileSync('/proc/self/mountinfo', 'utf8'));
    process.exitCode = await runWorker(process.env, { signal: shutdown.signal });
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
}
