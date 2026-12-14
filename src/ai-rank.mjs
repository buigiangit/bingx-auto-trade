import MODEL from './ai-rank-model.json' with { type: 'json' };
import { relativeVolume, rsi } from './scalp.mjs';
import { atr, closedSegment, M5_MS } from './strategy.mjs';

const BPS = 10_000;
const FEE_BPS = 5;
const SLIPPAGE_BPS = 5;
const HORIZON_MS = 15 * 60_000;
const MAX_GAP_MS = 10_000;
const MAX_QUOTE_AGE_MS = 3_000;
const MODEL_MAX_AGE_MS = 30 * 86_400_000;
const RANK_BRANCHES = ['scalp', 'm15_neutral', 'early', 'momentum'];

const round = value => Number(value.toFixed(4));

function expectedBps(features, { center, scale, weights }) {
  return features.reduce((prediction, value, index) => prediction
    + weights[index + 1] * Math.max(-5, Math.min(5, (value - center[index]) / scale[index])), weights[0]);
}

function executableExit(price, direction) {
  return price * (1 - direction * SLIPPAGE_BPS / BPS);
}

function netBps(fill, exit, direction) {
  const ratio = exit / fill;
  return direction * (ratio - 1) * BPS - FEE_BPS * (1 + ratio);
}

function score({ side, entryCase, stop, target, m5 }, quote, entry) {
  if (quote.timestamp < MODEL.trainedUntil || quote.timestamp - MODEL.trainedUntil > MODEL_MAX_AGE_MS
      || !MODEL.supportedBranches.includes(entryCase)) return { rank: null, expectedBps: null };
  const candles = closedSegment(m5, M5_MS, quote.timestamp);
  const volatility = atr(candles);
  const mid = (quote.ask + quote.bid) / 2;
  const direction = side === 'LONG' ? 1 : -1;
  const features = [
    Math.log1p(Math.abs(entry - stop) / volatility),
    Math.log1p(Math.abs(target - entry) / volatility),
    Math.log(volatility / mid),
    direction * (rsi(candles).rsi14 - 50) / 50,
    Math.log1p(relativeVolume(candles).ratio ?? 1),
    direction,
    ...RANK_BRANCHES.map(branch => Number(entryCase === branch)),
  ];
  if (!(volatility > 0) || !features.every(Number.isFinite)) return { rank: null, expectedBps: null };
  const expected = expectedBps(features, MODEL);
  const rank = 100 * MODEL.reference.filter(past => past <= expected).length / MODEL.reference.length;
  return { rank: round(rank), expectedBps: round(expected), trainingSamples: MODEL.reference.length,
    modelTrainedUntil: MODEL.trainedUntil };
}

export class AIRankObserver {
  #feed;
  #log;
  #now;
  #pending = new Map();
  #seen = new Map();
  #unsubscribe;
  #timer;
  #bookReady = false;

  constructor({ feed, log, now = Date.now }) {
    this.#feed = feed;
    this.#log = log;
    this.#now = now;
    this.#unsubscribe = feed.onQuote(quote => this.#mark(quote));
    this.#timer = setInterval(() => this.#mark(), MAX_QUOTE_AGE_MS);
    this.#timer.unref();
  }

  get quote() {
    const quote = this.#feed.latest;
    const age = this.#now() - quote?.timestamp;
    return age >= -1000 && age <= MAX_QUOTE_AGE_MS ? quote : undefined;
  }

  observe(candidate, quote) {
    if (quote !== this.quote) return;
    const { side, candleTime, entryCase, stop, target, reason, decision } = candidate;
    const id = `BTC-USDT:${candleTime}:${entryCase}:${side}:${decision}`;
    for (const [key, time] of this.#seen) {
      if (time < quote.timestamp - HORIZON_MS) this.#seen.delete(key);
    }
    if (this.#seen.has(id)) return;
    const direction = side === 'LONG' ? 1 : -1;
    const entry = direction === 1 ? quote.ask : quote.bid;
    const fill = entry * (1 + direction * SLIPPAGE_BPS / BPS);
    const exit = direction === 1 ? quote.bid : quote.ask;
    const risk = -netBps(fill, executableExit(stop, direction), direction);
    const reward = netBps(fill, executableExit(target, direction), direction);
    if (!(stop > 0 && target > 0 && direction * (exit - stop) > 0 && direction * (target - exit) > 0
        && direction * (fill - stop) > 0 && direction * (target - fill) > 0 && risk > 0 && reward >= risk)) return;
    const record = { id, entryCase, side, decision, reason, ...score(candidate, quote, entry),
      time: quote.timestamp, entry: fill, stop, target };
    this.#pending.set(id, { record, direction, lastAt: quote.timestamp, disconnects: this.#feed.disconnects });
    this.#seen.set(id, candleTime);
    this.#write('AI_RANK_OPEN', record);
  }

  close() {
    this.#unsubscribe();
    clearInterval(this.#timer);
    for (const { record } of this.#pending.values()) {
      this.#finish(record, 'DATA_GAP', this.#now(), { cause: 'worker_stop' });
    }
  }

  #mark(quote) {
    const now = this.#now();
    const timely = quote && now - quote.timestamp >= -1000 && now - quote.timestamp <= MAX_QUOTE_AGE_MS;
    if (timely && !this.#bookReady) {
      this.#bookReady = true;
      this.#write('AI_RANK_BOOK_READY', { symbol: 'BTC-USDT', time: quote.timestamp });
    }
    for (const position of this.#pending.values()) {
      const { record, direction, lastAt, disconnects } = position;
      if (this.#feed.disconnects !== disconnects || (timely ? quote.timestamp : now) - lastAt > MAX_GAP_MS) {
        this.#finish(record, 'DATA_GAP', now, { cause: 'book_gap' });
      } else if (timely && quote.timestamp >= lastAt) {
        position.lastAt = quote.timestamp;
        const price = direction === 1 ? quote.bid : quote.ask;
        const status = quote.timestamp >= record.time + HORIZON_MS ? 'TIME'
          : direction * (price - record.stop) <= 0 ? 'SL'
          : direction * (price - record.target) >= 0 ? 'TP' : null;
        if (status) {
          const exit = executableExit(price, direction);
          this.#finish(record, status, quote.timestamp, { exit, netBps: round(netBps(record.entry, exit, direction)) });
        }
      }
    }
  }

  #finish(record, status, endTime, detail) {
    this.#pending.delete(record.id);
    this.#write('AI_RANK_RESULT', { ...record, status, endTime, ...detail });
  }

  #write(tag, record) {
    try { this.#log(`[${tag}] ${JSON.stringify(record)}`); } catch { /* Tracking cannot block trading. */ }
  }
}
