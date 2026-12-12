import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { setTimeout as pause } from 'node:timers/promises';

import { BingXClient } from '../src/bingx.mjs';
import { BingXPriceFeed } from '../src/price-feed.mjs';
import { inspectScalp } from '../src/scalp.mjs';
import { StateFile } from '../src/state.mjs';

const HORIZON_MS = 15 * 60_000;
const MAX_GAP_MS = 10_000;
const QUOTE_AGE_MS = 3_000;
const MAX_RECORDS = 10_000;
const BPS = 10_000;
const CONFIG = { feeBpsPerSide: 5, slippageBpsPerSide: 5, horizonMinutes: 15 };
const rounded = number => Number(number.toFixed(6));

export class ScalpShadow {
  #store;
  #state;
  #log;
  #lastQuote;
  #open = new Map();

  constructor({ path, symbol, log = () => {}, now = Date.now }) {
    this.#log = log;
    this.#store = new StateFile(path);
    try {
      const stored = this.#store.read();
      this.#state = stored ?? { version: 1, symbol, records: [] };
      const { version, records } = this.#state;
      if (version !== 1 || this.#state.symbol !== symbol || !Array.isArray(records)) {
        throw new Error('Tệp nghiên cứu không đúng định dạng hoặc mã hợp đồng.');
      }
      if (!stored) this.#store.write(this.#state);
      for (const record of records.filter(record => !record.result)) this.#open.set(record.id, { record });
      this.invalidate('restart', now());
    } catch (error) {
      this.#store.close();
      throw error;
    }
  }

  close() { this.#store.close(); }

  observe(quote, snapshot) {
    const previous = this.#lastQuote;
    if (previous && quote.timestamp < previous.timestamp) return;
    if (previous && quote.timestamp - previous.timestamp > MAX_GAP_MS) this.invalidate('quote_gap', quote.timestamp);
    this.#lastQuote = quote;
    const finished = [];
    for (const position of this.#open.values()) {
      const { record } = position;
      const rawExit = record.side === 'LONG' ? quote.bid : quote.ask;
      const direction = record.side === 'LONG' ? 1 : -1;
      const fill = rawExit * (1 - direction * CONFIG.slippageBpsPerSide / BPS);
      const gross = direction * (fill / record.entry - 1) * BPS;
      position.worst = Math.min(position.worst, gross);
      position.best = Math.max(position.best, gross);
      let hit;
      if (quote.timestamp >= record.deadline) hit = 'TIME';
      else if (direction * (rawExit - record.stop) <= 0) hit = 'SL';
      else if (direction * (rawExit - record.target) >= 0) hit = 'TP';
      if (hit) {
        const fee = CONFIG.feeBpsPerSide * (1 + fill / record.entry);
        finished.push({ ...record, result: { status: hit, time: quote.timestamp, bid: quote.bid, ask: quote.ask,
          exit: fill, netBps: rounded(gross - fee), worstGrossBps: rounded(position.worst),
          bestGrossBps: rounded(position.best) } });
      }
    }
    this.#finish(finished);
    if (!snapshot) return;
    const assessment = inspectScalp(snapshot, quote);
    if (assessment.triggered) this.#enter(assessment.signal, quote);
  }

  expireIfStale(time) {
    if (this.#lastQuote && time - this.#lastQuote.timestamp > MAX_GAP_MS) this.invalidate('quote_gap', time);
  }

  invalidate(reason, time) {
    const cutOff = [...this.#open.values()].map(({ record }) => ({
      ...record, result: { status: 'DATA_GAP', reason, time: Math.max(record.entryTime, time),
        ...(this.#lastQuote ? { lastQuote: this.#lastQuote } : {}) },
    }));
    this.#finish(cutOff);
    this.#lastQuote = undefined;
  }

  #enter(signal, quote) {
    const { side, candleTime, scalp, indicators } = signal;
    const { records, symbol } = this.#state;
    const last = records.at(-1);
    if (last && (candleTime <= last.candleTime || (side === last.side && scalp.pullbackOpenTime === last.setupTime))) return;
    const direction = side === 'LONG' ? 1 : -1;
    const entry = (side === 'LONG' ? quote.ask : quote.bid) * (1 + direction * CONFIG.slippageBpsPerSide / BPS);
    const rawExit = side === 'LONG' ? quote.bid : quote.ask;
    const stop = scalp.stopPrices.at(-1);
    const target = scalp.targetPrice;
    if (direction * (entry - stop) <= 0 || direction * (target - entry) <= 0
        || direction * (rawExit - stop) <= 0 || direction * (target - rawExit) <= 0) return;

    const record = {
      id: `${symbol}:${candleTime}`, symbol, side, candleTime, setupTime: scalp.pullbackOpenTime,
      entryTime: quote.timestamp, deadline: quote.timestamp + HORIZON_MS, bid: quote.bid, ask: quote.ask,
      entry, stop, target, trigger: scalp.triggerPrice, level: scalp.level, config: CONFIG, indicators,
    };
    this.#save([...records, record].slice(-MAX_RECORDS));
    const initialExit = rawExit * (1 - direction * CONFIG.slippageBpsPerSide / BPS);
    const initial = direction * (initialExit / entry - 1) * BPS;
    this.#open.set(record.id, { record, worst: initial, best: initial });
    this.#log('[SCALP_SHADOW_ENTRY]', record);
  }

  #finish(finished) {
    if (!finished.length) return;
    const updates = new Map(finished.map(row => [row.id, row]));
    this.#save(this.#state.records.map(record => updates.get(record.id) ?? record));
    for (const record of finished) {
      this.#open.delete(record.id);
      this.#log('[SCALP_SHADOW_RESULT]', record);
    }
  }

  #save(records) {
    const next = { ...this.#state, records };
    this.#store.write(next);
    this.#state = next;
  }
}

export async function runShadow({ client, feed, shadow, symbol, signal, log, now = Date.now }) {
  const refreshControl = new AbortController();
  const refreshSignal = AbortSignal.any([signal, refreshControl.signal]);
  let snapshot;
  let seenBook = false;
  let seenCandles = false;
  let lastCandleError;
  const refresh = async () => {
    while (!refreshSignal.aborted) {
      try {
        snapshot = await client.snapshot(symbol, { includeM5: true, includeM1: true, reuseClock: true });
        if (refreshSignal.aborted) break;
        if (!seenCandles) log('[SCALP_SHADOW_CANDLES]', { symbol, m5: snapshot.m5.length, m1: snapshot.m1.length });
        seenCandles = true;
        lastCandleError = undefined;
      } catch (error) {
        if (refreshSignal.aborted) break;
        snapshot = undefined;
        if (lastCandleError !== error.message) log('[SCALP_SHADOW_CANDLES_ERROR]', { reason: error.message });
        lastCandleError = error.message;
      }
      await pause(5_000, undefined, { signal: refreshSignal })
        .catch(error => { if (!refreshSignal.aborted || error.name !== 'AbortError') throw error; });
    }
  };
  feed.start();
  const candles = refresh();
  let version = 0;
  let disconnects = feed.disconnects;
  try {
    while (!signal.aborted) {
      await feed.waitForPrice(version, 2_000, signal);
      const time = now();
      if (disconnects !== feed.disconnects) {
        shadow.invalidate('websocket_disconnect', time);
        disconnects = feed.disconnects;
        seenBook = false;
      }
      if (feed.version === version) {
        shadow.expireIfStale(time);
        continue;
      }
      version = feed.version;
      const quote = feed.latest;
      if (!quote || time - quote.timestamp > QUOTE_AGE_MS || quote.timestamp - time > QUOTE_AGE_MS) {
        shadow.expireIfStale(time);
        continue;
      }
      if (!seenBook) log('[SCALP_SHADOW_BOOK]', { symbol, ...quote });
      seenBook = true;
      shadow.observe(quote, snapshot);
    }
  } catch (error) {
    if (!signal.aborted || error !== signal.reason) throw error;
  } finally {
    refreshControl.abort();
    feed.close();
    try {
      shadow.invalidate('worker_stop', now());
    } finally {
      await candles;
    }
  }
}

async function main() {
  const { values } = parseArgs({ options: { symbol: { type: 'string', default: 'BTC-USDT' }, state: { type: 'string' } } });
  const symbol = values.symbol.toUpperCase();
  const feed = new BingXPriceFeed(symbol, { stream: 'bookTicker' });
  const client = new BingXClient({ mode: 'paper' });
  const log = (tag, payload) => console.log(`${tag} ${JSON.stringify(payload)}`);
  const path = values.state ?? `.state/scalp-shadow-${symbol}.json`;
  const shadow = new ScalpShadow({ path, symbol, log });
  const shutdown = new AbortController();
  const stop = () => shutdown.abort();
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  log('[SCALP_SHADOW_START]', { symbol, state: path, ...CONFIG });
  try {
    await runShadow({ client, feed, shadow, symbol, signal: shutdown.signal, log });
  } finally {
    shutdown.abort();
    process.off('SIGTERM', stop);
    process.off('SIGINT', stop);
    shadow.close();
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    await main();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
