import { StateFile } from './state.mjs';
import { M5_MS } from './strategy.mjs';

const BPS = 10_000;
const HORIZON_MS = 15 * 60_000;
const MAX_BOOK_GAP_MS = 10_000;
const MAX_BOOK_AGE_MS = 3_000;
const MAX_ENTRY_BOOK_AGE_MS = 1_000;
const CLOCK_SKEW_MS = 250;
const MAX_RECORDS = 512;

function validBook(quote) {
  return quote && Number.isSafeInteger(quote.timestamp) && quote.timestamp > 0
    && Number.isFinite(quote.bid) && quote.bid > 0 && Number.isFinite(quote.ask) && quote.ask >= quote.bid;
}

function timelyBook(quote, now, maxAge = MAX_BOOK_AGE_MS) {
  return validBook(quote) && now - quote.timestamp >= -CLOCK_SKEW_MS && now - quote.timestamp <= maxAge;
}

function round(value) {
  return Number(value.toFixed(4));
}

function directionOf(side) {
  return side === 'LONG' ? 1 : -1;
}

function netBps(entry, exit, direction, feeBps) {
  const exitRatio = exit / entry;
  return direction * (exitRatio - 1) * BPS - feeBps * (1 + exitRatio);
}

function validStoredRecords(records, symbol) {
  if (!Array.isArray(records) || records.length > MAX_RECORDS) return false;
  let previousTime = -1;
  for (const record of records) {
    if (!record || !Number.isSafeInteger(record.candleTime) || record.candleTime <= previousTime
        || record.id !== `${symbol}:${record.candleTime}` || !validBook(record.quote)
        || record.timestamp !== record.quote.timestamp || record.deadline !== record.timestamp + HORIZON_MS
        || !['LONG', 'SHORT'].includes(record.side)
        || ![record.stop, record.target, record.modeledEntry].every(value => Number.isFinite(value) && value > 0)) {
      return false;
    }
    previousTime = record.candleTime;
  }
  return true;
}

export class ImpulseResults {
  #store;
  #state;
  #symbol;
  #log;
  #now;
  #feeBps;
  #slippageBps;
  #lastQuote;
  #pending = new Map();
  #closed = false;

  constructor({ statePath, symbol, log = () => {}, now = Date.now, feeBps = 5, slippageBps = 5 }) {
    if (!/^[A-Z0-9]{1,30}-USDT$/.test(symbol)
        || ![feeBps, slippageBps].every(value => Number.isFinite(value) && value >= 0 && value < BPS)) {
      throw new TypeError('Thông số mô phỏng xung lực không hợp lệ.');
    }
    this.#symbol = symbol;
    this.#log = log;
    this.#now = now;
    this.#feeBps = feeBps;
    this.#slippageBps = slippageBps;
    this.#store = new StateFile(statePath);
    try {
      const stored = this.#store.read();
      this.#state = stored ?? { version: 1, symbol, records: [] };
      if (this.#state.version !== 1 || this.#state.symbol !== symbol
          || !validStoredRecords(this.#state.records, symbol)) {
        throw new Error('Tệp kết quả mô phỏng xung lực không đúng định dạng.');
      }
      for (const record of this.#state.records) {
        if (!record.result) this.#pending.set(record.id, record);
      }
      this.invalidate('restart');
    } catch (error) {
      this.#store.close();
      throw error;
    }
  }

  open(signal) {
    if (this.#closed || signal?.symbol !== this.#symbol || !['LONG', 'SHORT'].includes(signal.side)) return;
    const { side, quote, timestamp, triggerTime, stop, target } = signal;
    if (!timelyBook(quote, this.#now(), MAX_ENTRY_BOOK_AGE_MS) || timestamp !== quote.timestamp
        || !Number.isSafeInteger(timestamp + HORIZON_MS) || !Number.isSafeInteger(triggerTime)
        || triggerTime <= 0 || triggerTime > timestamp || timestamp < (this.#lastQuote?.timestamp ?? 0)
        || ![stop, target].every(value => Number.isFinite(value) && value > 0)) return;
    const candleTime = Math.floor(timestamp / M5_MS) * M5_MS;
    if (candleTime <= (this.#state.records.at(-1)?.candleTime ?? -1)) return;

    const direction = directionOf(side);
    const entry = direction === 1 ? quote.ask : quote.bid;
    const opposingQuote = direction === 1 ? quote.bid : quote.ask;
    const modeledEntry = entry * (1 + direction * this.#slippageBps / BPS);
    if (direction * (modeledEntry - stop) <= 0 || direction * (target - modeledEntry) <= 0
        || direction * (opposingQuote - stop) <= 0 || direction * (target - opposingQuote) <= 0) return;
    this.onQuote(quote);
    const record = {
      id: `${this.#symbol}:${candleTime}`, symbol: this.#symbol, side, candleTime,
      timestamp, triggerTime, confirmationMs: timestamp - triggerTime, deadline: timestamp + HORIZON_MS,
      ...(Number.isSafeInteger(signal.observedAt) ? { observedAt: signal.observedAt,
        quoteAgeMs: signal.observedAt - timestamp } : {}),
      quote, entry, modeledEntry, stop, target, level: signal.level, score: signal.score, components: signal.components,
      spread: quote.ask - quote.bid, spreadBps: round((quote.ask - quote.bid) / ((quote.ask + quote.bid) / 2) * BPS),
      netRewardRisk: signal.netRewardRisk, atrM5: signal.atrM5, displacement: signal.displacement,
      volumeRatio: signal.volumeRatio, directionalFlow: signal.directionalFlow, m5Close: signal.m5Close,
      h1Direction: signal.h1Direction, m15Direction: signal.m15Direction,
      feeBps: this.#feeBps, slippageBps: this.#slippageBps,
    };
    this.#save([...this.#state.records, record].slice(-MAX_RECORDS));
    this.#pending.set(record.id, record);
    this.#write('FAST_READY', record);
    return record;
  }

  onQuote(quote) {
    if (this.#closed) return [];
    const now = this.#now();
    if (!timelyBook(quote, now)) return this.tick(now);
    const previous = this.#lastQuote;
    if (previous && quote.timestamp <= previous.timestamp) return this.tick(now);
    const censored = previous && quote.timestamp - previous.timestamp > MAX_BOOK_GAP_MS
      ? this.invalidate('quote_gap', quote.timestamp) : [];
    this.#lastQuote = quote;
    const finished = [];
    for (const record of this.#pending.values()) {
      if (quote.timestamp <= record.timestamp) continue;
      const direction = directionOf(record.side);
      const exit = direction === 1 ? quote.bid : quote.ask;
      let status;
      if (quote.timestamp >= record.deadline) status = 'TIME';
      else if (direction * (exit - record.stop) <= 0) status = 'SL';
      else if (direction * (exit - record.target) >= 0) status = 'TP';
      if (!status) continue;
      const modeledExit = exit * (1 - direction * record.slippageBps / BPS);
      finished.push({ ...record, result: { status, timestamp: quote.timestamp, exit, modeledExit,
        netBps: round(netBps(record.modeledEntry, modeledExit, direction, record.feeBps)) } });
    }
    return [...censored, ...this.#finish(finished)];
  }

  tick(now = this.#now()) {
    return this.#lastQuote && now - this.#lastQuote.timestamp > MAX_BOOK_GAP_MS
      ? this.invalidate('quote_gap', now) : [];
  }

  invalidate(reason, now = this.#now()) {
    const censored = [...this.#pending.values()].map(record => ({ ...record,
      result: { status: 'DATA_GAP', timestamp: Math.max(record.timestamp, now), reason } }));
    this.#finish(censored);
    this.#lastQuote = undefined;
    return censored;
  }

  close() {
    if (this.#closed) return;
    try {
      this.invalidate('worker_stop');
    } finally {
      this.#closed = true;
      this.#store.close();
    }
  }

  #finish(records) {
    if (!records.length) return records;
    const byId = new Map(records.map(record => [record.id, record]));
    this.#save(this.#state.records.map(record => byId.get(record.id) ?? record));
    for (const record of records) {
      this.#pending.delete(record.id);
      this.#write('FAST_RESULT', record);
    }
    return records;
  }

  #save(records) {
    const next = { ...this.#state, records };
    this.#store.write(next);
    this.#state = next;
  }

  #write(tag, record) {
    try {
      this.#log(`[${tag}] ${JSON.stringify(record)}`);
    } catch { /* Results storage does not depend on logging. */ }
  }
}
