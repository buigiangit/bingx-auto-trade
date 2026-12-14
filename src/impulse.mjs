import { swingLevels } from './scalp.mjs';
import { atr, closedSegment, H1_MS, M1_MS, M5_MS, M15_MS, trend } from './strategy.mjs';

const WINDOW_MS = 5_000;
const BASELINE_WINDOWS = 240;
const ROLLOVER_GRACE_MS = 15_000;
const QUOTE_MAX_AGE_MS = 1_000;
const CLOCK_SKEW_MS = 250;
const HOLD_MS = 750;
const SIGNAL_TTL_MS = 3_000;
const MAX_CHASE_ATR = 0.25;
const BPS = 10_000;

const floorTime = (time, interval) => Math.floor(time / interval) * interval;
const positive = value => Number.isFinite(value) && value > 0;
const midpoint = ({ bid, ask }) => bid + (ask - bid) / 2;
const waiting = (code, detail = {}) => ({ code, ...detail });

function fresh(timestamp, now) {
  if (!Number.isSafeInteger(timestamp) || timestamp <= 0 || !Number.isFinite(now)) return false;
  const age = now - timestamp;
  return age >= -CLOCK_SKEW_MS && age <= QUOTE_MAX_AGE_MS;
}

function recentHistory(series, interval, timestamp, count) {
  const boundary = floorTime(timestamp, interval);
  let bars = closedSegment(series ?? [], interval, timestamp);
  let until = boundary + interval;
  if (!bars.length && timestamp - boundary <= ROLLOVER_GRACE_MS) {
    bars = closedSegment(series ?? [], interval, boundary - 1);
    until = boundary + ROLLOVER_GRACE_MS;
  }
  return bars.length >= count ? { bars, until } : undefined;
}

function contextFrom(snapshot, timestamp) {
  const m1 = recentHistory(snapshot?.m1, M1_MS, timestamp, 5);
  const m5 = recentHistory(snapshot?.m5, M5_MS, timestamp, 15);
  const m15 = recentHistory(snapshot?.m15, M15_MS, timestamp, 50);
  if (!m1 || !m5 || !m15) return undefined;

  const volatility = atr(m5.bars);
  const recent = m1.bars.slice(-5);
  const upper = Math.max(...recent.map(bar => bar.high));
  const lower = Math.min(...recent.map(bar => bar.low));
  if (!positive(volatility) || !positive(lower) || !(upper > lower)) return undefined;

  const h1 = recentHistory(snapshot?.h1, H1_MS, timestamp, 50);
  const rangeM15 = m15.bars.slice(-40);
  return {
    until: Math.min(m1.until, m5.until, m15.until),
    m5Close: m5.bars.at(-1).openTime + M5_MS,
    upper,
    lower,
    volatility,
    m15Direction: trend(m15.bars, 20, 50),
    h1Direction: h1 ? trend(h1.bars, 20, 50) : null,
    resistance: swingLevels(rangeM15, 'high', 1).sort((a, b) => a - b),
    support: swingLevels(rangeM15, 'low', -1).sort((a, b) => b - a),
  };
}

function atTick(price, tick, direction) {
  const rounded = direction === 1 ? Math.floor(price / tick) : Math.ceil(price / tick);
  return Number((rounded * tick).toPrecision(15));
}

function protection({ context, level, direction }, entry, spread, tick, fee, slip) {
  const obstacles = direction === 1 ? context.resistance : context.support;
  const barrier = obstacles.find(price => direction * (price - entry) > 0);
  if (!barrier) return undefined;

  const stopBuffer = Math.max(tick, spread, 0.05 * context.volatility);
  const targetBuffer = Math.max(tick, spread);
  const stop = atTick(level - direction * stopBuffer, tick, direction);
  const target = atTick(barrier - direction * targetBuffer, tick, direction);
  if (!positive(stop) || !positive(target) || !(direction * (target - entry) > 0)) return undefined;

  const entryFill = entry * (1 + direction * slip);
  const stopFill = stop * (1 - direction * slip);
  const targetFill = target * (1 - direction * slip);
  const risk = direction * (entryFill - stopFill) + (entryFill + stopFill) * fee;
  const reward = direction * (targetFill - entryFill) - (entryFill + targetFill) * fee;
  if (!(risk > 0)) return undefined;
  return { stop, target, netRewardRisk: reward / risk };
}

function crossed(quote, side, level) {
  return side === 'LONG' ? quote.bid > level : quote.ask < level;
}

/**
 * Evaluate confirmed candle levels against live quotes and trades. Signal entry
 * is the executable top-of-book price before slippage. No order is submitted.
 */
export class ImpulseDetector {
  #symbol;
  #tickSize;
  #fee;
  #slippage;
  #minScore;
  #notional;
  #snapshot;
  #context;
  #contextMinute;
  #quotes = [];
  #tradeBuckets = new Map();
  #prunedBucket;
  #firstQuoteAt;
  #firstTradeAt;
  #candidate;
  #lastSignalBucket;

  constructor({ symbol, tickSize, feeBps = 5, slippageBps = 5, minScore = 8, notional }) {
    if (typeof symbol !== 'string' || !/^[A-Z0-9]+-USDT$/.test(symbol) || !positive(tickSize)
        || !Number.isFinite(feeBps) || feeBps < 0 || feeBps >= BPS
        || !Number.isFinite(slippageBps) || slippageBps < 0 || slippageBps >= BPS
        || !Number.isInteger(minScore) || minScore < 0 || minScore > 10
        || (notional !== undefined && !positive(notional))) {
      throw new RangeError('Invalid impulse market or score settings.');
    }
    this.#symbol = symbol;
    this.#tickSize = tickSize;
    this.#fee = feeBps / BPS;
    this.#slippage = slippageBps / BPS;
    this.#minScore = minScore;
    this.#notional = notional;
  }

  setSnapshot(snapshot) {
    this.#snapshot = snapshot;
    this.#contextMinute = undefined;
  }

  reset() {
    this.#quotes = [];
    this.#tradeBuckets.clear();
    this.#prunedBucket = undefined;
    this.#firstQuoteAt = undefined;
    this.#firstTradeAt = undefined;
    this.#candidate = undefined;
  }

  onTrade(trade, now = Date.now()) {
    const { timestamp, id, price, quantity, side } = trade;
    if (!fresh(timestamp, now) || typeof id !== 'string' || !id
        || !positive(price) || !positive(quantity) || !['BUY', 'SELL'].includes(side)) return false;
    const value = price * quantity;
    if (!positive(value)) return false;

    this.#pruneTrades(timestamp);
    const time = floorTime(timestamp, WINDOW_MS);
    let bucket = this.#tradeBuckets.get(time);
    if (!bucket) {
      bucket = { value: 0, trades: new Map() };
      this.#tradeBuckets.set(time, bucket);
    }
    if (!bucket.trades || bucket.trades.has(id)) return false;
    bucket.trades.set(id, { value, side, timestamp });
    bucket.value += value;
    this.#firstTradeAt ??= timestamp;
    return true;
  }

  onQuote(quote, now = Date.now()) {
    const { timestamp, bid, ask, bidQty, askQty } = quote;
    if (!fresh(timestamp, now) || !positive(bid) || !positive(ask) || ask < bid
        || !positive(bidQty) || !positive(askQty)) {
      this.#candidate = undefined;
      return waiting('FAST_DATA_GAP', { reason: 'Báo giá đã cũ hoặc sai định dạng.' });
    }
    const previous = this.#quotes.at(-1);
    if (previous && timestamp <= previous.timestamp) return waiting('FAST_DATA_GAP', { reason: 'Báo giá trùng hoặc đến sai thứ tự.' });
    this.#rememberQuote(quote);
    this.#pruneTrades(timestamp);
    const context = this.#marketContext(timestamp);
    if (!context) {
      this.#candidate = undefined;
      return waiting('FAST_CONTEXT', { reason: 'Đang chờ chuỗi nến M1, M5 và M15 đã đóng, đủ mới và liên tục.' });
    }
    const signalBucket = floorTime(timestamp, M5_MS);
    if (this.#lastSignalBucket === signalBucket) return waiting('FAST_DUPLICATE');

    if (this.#candidate && !crossed(quote, this.#candidate.side, this.#candidate.level)) {
      this.#candidate = undefined;
      return waiting('FAST_REENTERED');
    }
    if (this.#candidate && now - this.#candidate.time > SIGNAL_TTL_MS) {
      this.#candidate = undefined;
      return waiting('FAST_LATE');
    }
    if (!previous || timestamp - previous.timestamp > QUOTE_MAX_AGE_MS) {
      this.#candidate = undefined;
      return waiting('FAST_DATA_GAP', { reason: 'Chưa có hai báo giá mới liên tục.' });
    }
    this.#candidate ??= this.#beginCross(previous, quote, context);
    const candidate = this.#candidate;
    if (!candidate) return waiting('FAST_RANGE');
    if (timestamp - candidate.time < HOLD_MS) return waiting('FAST_HOLD', { side: candidate.side, triggerTime: candidate.time });

    const decision = this.#evaluate(quote, candidate);
    if (decision.code === 'FAST_READY') {
      this.#lastSignalBucket = signalBucket;
      this.#candidate = undefined;
    } else if (decision.code === 'FAST_LATE') {
      this.#candidate = undefined;
    }
    return decision;
  }

  #beginCross(previous, quote, context) {
    for (const [side, direction, level] of [['LONG', 1, context.upper], ['SHORT', -1, context.lower]]) {
      if (!crossed(previous, side, level) && crossed(quote, side, level)) {
        return { side, direction, level, time: quote.timestamp, context };
      }
    }
    return undefined;
  }

  #marketContext(timestamp) {
    const minute = floorTime(timestamp, M1_MS);
    if (this.#contextMinute !== minute) {
      this.#context = contextFrom(this.#snapshot, timestamp);
      this.#contextMinute = minute;
    }
    return this.#context && timestamp <= this.#context.until ? this.#context : undefined;
  }

  #rememberQuote(quote) {
    this.#firstQuoteAt ??= quote.timestamp;
    this.#quotes.push(quote);
    const oldest = quote.timestamp - WINDOW_MS - QUOTE_MAX_AGE_MS;
    while (this.#quotes.length && this.#quotes[0].timestamp < oldest) this.#quotes.shift();
  }

  #pruneTrades(timestamp) {
    const newest = floorTime(timestamp, WINDOW_MS);
    if (this.#prunedBucket !== undefined && newest <= this.#prunedBucket) return;
    const oldest = newest - WINDOW_MS * (BASELINE_WINDOWS + 2);
    for (const [time, bucket] of this.#tradeBuckets) {
      if (time < oldest) this.#tradeBuckets.delete(time);
      else if (time < newest - 2 * WINDOW_MS) bucket.trades = undefined;
    }
    this.#prunedBucket = newest;
  }

  #tradeFlow(timestamp, side) {
    const windowStart = timestamp - WINDOW_MS;
    const baselineEnd = floorTime(windowStart, WINDOW_MS);
    const baselineStart = baselineEnd - BASELINE_WINDOWS * WINDOW_MS;
    if (this.#firstQuoteAt > baselineStart || this.#firstTradeAt === undefined || this.#firstTradeAt > baselineStart) {
      return { reason: 'Đang thu đủ 20 phút giao dịch để tính khối lượng tham chiếu.' };
    }
    const baseline = Array.from({ length: BASELINE_WINDOWS }, (_, index) =>
      this.#tradeBuckets.get(baselineStart + index * WINDOW_MS)?.value ?? 0).sort((a, b) => a - b);
    const median = (baseline[BASELINE_WINDOWS / 2 - 1] + baseline[BASELINE_WINDOWS / 2]) / 2;
    if (!positive(median)) return { reason: 'Trung vị khối lượng của các cửa sổ 5 giây bằng 0.' };

    const activeSide = side === 'LONG' ? 'BUY' : 'SELL';
    let total = 0;
    let aligned = 0;
    for (let time = baselineEnd; time <= timestamp; time += WINDOW_MS) {
      for (const trade of this.#tradeBuckets.get(time)?.trades?.values() ?? []) {
        if (trade.timestamp <= windowStart || trade.timestamp > timestamp) continue;
        total += trade.value;
        if (trade.side === activeSide) aligned += trade.value;
      }
    }
    if (!positive(total)) return { volumeRatio: 0, directionalFlow: 0 };
    return { volumeRatio: total / median, directionalFlow: aligned / total };
  }

  #evaluate(quote, candidate) {
    const { side, direction, level, context, time } = candidate;
    const { timestamp, bid, ask } = quote;
    const entry = direction === 1 ? ask : bid;
    const spread = ask - bid;
    const details = { side, level, triggerTime: time, spread, atrM5: context.volatility };

    if (direction * (entry - level) > MAX_CHASE_ATR * context.volatility) return waiting('FAST_LATE', details);
    const available = entry * (direction === 1 ? quote.askQty : quote.bidQty);
    if (this.#notional !== undefined && available < this.#notional) {
      return waiting('FAST_DEPTH', { ...details, available, notional: this.#notional });
    }
    const oldest = timestamp - WINDOW_MS;
    const baseline = this.#quotes.findLast(old => old.timestamp <= oldest);
    if (!baseline) return waiting('FAST_DATA_GAP', { ...details, reason: 'Chưa đủ báo giá trong cửa sổ đo tốc độ 5 giây.' });
    const displacement = direction * (midpoint(quote) - midpoint(baseline));
    const threshold = Math.max(3 * this.#tickSize, 2 * spread, 0.12 * context.volatility);
    if (displacement < threshold) return waiting('FAST_SPEED', { ...details, displacement, threshold });

    const flow = this.#tradeFlow(timestamp, side);
    if (flow.reason) return waiting('FAST_FLOW_DATA', { ...details, displacement, ...flow });
    const { volumeRatio, directionalFlow } = flow;
    if (volumeRatio < 1.5 || directionalFlow < 0.6) return waiting('FAST_FLOW', { ...details, ...flow });

    const bracket = protection(candidate, entry, spread, this.#tickSize, this.#fee, this.#slippage);
    if (!bracket || bracket.netRewardRisk < 1) return waiting('FAST_COST', { ...details, ...bracket });
    const components = {
      speed: displacement >= 1.5 * threshold ? 4 : 3,
      flow: volumeRatio >= 2 && directionalFlow >= 0.65 ? 3 : 2,
      room: bracket.netRewardRisk >= 1.4 ? 2 : 1,
      context: context.m15Direction === side ? 1 : 0,
    };
    const score = Object.values(components).reduce((total, points) => total + points, 0);
    const scoreDetail = { ...details, ...flow, displacement, score, components, ...bracket };
    if (score < this.#minScore) return waiting('FAST_SCORE', scoreDetail);
    return {
      code: 'FAST_READY',
      signal: { ...scoreDetail, symbol: this.#symbol, timestamp, quote, entry,
        feeBps: this.#fee * BPS, slippageBps: this.#slippage * BPS,
        m5Close: context.m5Close, h1Direction: context.h1Direction, m15Direction: context.m15Direction },
    };
  }
}
