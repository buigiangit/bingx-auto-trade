export const M5_MS = 5 * 60 * 1_000;
export const M15_MS = 3 * M5_MS;
export const H1_MS = 4 * M15_MS;
export const H4_MS = 4 * H1_MS;

export const MIN_H4_CANDLES = 200;
export const MIN_H1_CANDLES = 50;
export const MIN_M15_CANDLES = 21;

const ATR_PERIOD = 14;
const SWING_PERIOD = 5;
const SWING_BUFFER_ATR = 0.1;

function closedSegment(candles, interval, decisionTime) {
  const expectedOpen = Math.floor(decisionTime / interval) * interval - interval;
  let left = 0;
  let right = candles.length;
  while (left < right) {
    const mid = left + Math.floor((right - left) / 2);
    if (candles[mid].openTime < expectedOpen) {
      left = mid + 1;
    } else {
      right = mid;
    }
  }
  const end = left;
  if (candles[end]?.openTime !== expectedOpen) {
    return [];
  }

  let start = end;
  while (start > 0 && candles[start - 1].openTime === candles[start].openTime - interval) {
    start -= 1;
  }
  return candles.slice(start, end + 1);
}

function emaStep(value, close, period) {
  return value + ((close - value) * 2) / (period + 1);
}

function ema(candles, period, end = candles.length) {
  const firstClose = candles[0].close;
  let changeSum = 0;
  for (let index = 1; index < period; index += 1) {
    changeSum += candles[index].close - firstClose;
  }
  let value = firstClose + changeSum / period;
  for (let index = period; index < end; index += 1) {
    value = emaStep(value, candles[index].close, period);
  }
  return value;
}

function trend(candles, fastPeriod, slowPeriod) {
  const close = candles.at(-1).close;
  const fast = ema(candles, fastPeriod);
  const slow = ema(candles, slowPeriod);
  if (close > fast && fast > slow) {
    return 'LONG';
  }
  if (close < fast && fast < slow) {
    return 'SHORT';
  }
  return null;
}

function trueRange(previous, current) {
  return Math.max(
    current.high - current.low,
    Math.abs(current.high - previous.close),
    Math.abs(current.low - previous.close),
  );
}

function atr(candles) {
  let value = 0;
  for (let index = 1; index <= ATR_PERIOD; index += 1) {
    value += trueRange(candles[index - 1], candles[index]);
  }
  value /= ATR_PERIOD;
  for (let index = ATR_PERIOD + 1; index < candles.length; index += 1) {
    value += (trueRange(candles[index - 1], candles[index]) - value) / ATR_PERIOD;
  }
  return value;
}

function protection(side, price, candles, rewardRisk) {
  const volatility = atr(candles);
  if (!Number.isFinite(volatility) || volatility <= 0) return null;
  const swing = candles.slice(-SWING_PERIOD);
  const swingDistance = side === 'LONG'
    ? price - Math.min(...swing.map(candle => candle.low))
    : Math.max(...swing.map(candle => candle.high)) - price;
  const stopDistance = Math.max(volatility, swingDistance + volatility * SWING_BUFFER_ATR);
  const takeDistance = stopDistance * rewardRisk;
  return Number.isFinite(takeDistance) && takeDistance > 0 ? { stopDistance, takeDistance } : null;
}

/**
 * Evaluate the latest closed M15 candle, using only H4 and H1 candles closed
 * by that time. Each input is sorted by ascending UTC epoch milliseconds.
 * The caller supplies closed M15 candles. Indicators use contiguous history.
 */
export function evaluate(h4, h1, m15, rewardRisk = 1.5) {
  if (!Number.isFinite(rewardRisk) || rewardRisk <= 0) {
    throw new RangeError('rewardRisk must be positive and finite');
  }
  const current = m15.at(-1);
  if (!current || !Number.isSafeInteger(current.openTime) || current.openTime % M15_MS !== 0) {
    return null;
  }

  const decisionTime = current.openTime + M15_MS;
  const h4History = closedSegment(h4, H4_MS, decisionTime);
  const h1History = closedSegment(h1, H1_MS, decisionTime);
  const m15History = closedSegment(m15, M15_MS, decisionTime);
  if (h4History.length < MIN_H4_CANDLES || h1History.length < MIN_H1_CANDLES
      || m15History.length < MIN_M15_CANDLES) {
    return null;
  }

  const side = trend(h4History, 50, 200);
  if (!side || side !== trend(h1History, 20, 50)) {
    return null;
  }

  const previous = m15History.at(-2);
  const previousEma = ema(m15History, 20, m15History.length - 1);
  const currentEma = emaStep(previousEma, current.close, 20);
  const crossed = side === 'LONG'
    ? previous.close <= previousEma && current.close > currentEma
    : previous.close >= previousEma && current.close < currentEma;
  if (!crossed) {
    return null;
  }

  const levels = protection(side, current.close, m15History, rewardRisk);
  return levels ? { side, candleTime: current.openTime, ...levels } : null;
}

/** Use the exchange ticker as the running price inside the current M5 candle. */
export function evaluateM5({ h4, h1, m15, m5 }, { price, timestamp }, rewardRisk = 1.5) {
  if (!Number.isFinite(rewardRisk) || rewardRisk <= 0) {
    throw new RangeError('rewardRisk must be positive and finite');
  }
  if (!Number.isSafeInteger(timestamp) || timestamp <= 0 || !Number.isFinite(price) || price <= 0) {
    return null;
  }
  const h4History = closedSegment(h4, H4_MS, timestamp);
  const h1History = closedSegment(h1, H1_MS, timestamp);
  const m15History = closedSegment(m15, M15_MS, timestamp);
  const m5History = closedSegment(m5, M5_MS, timestamp);
  if (h4History.length < MIN_H4_CANDLES || h1History.length < MIN_H1_CANDLES
      || m15History.length < MIN_M15_CANDLES || m5History.length < 50) return null;

  const side = trend(h4History, 50, 200);
  if (!side || side !== trend(h1History, 20, 50)) return null;
  const m15Close = m15History.at(-1).close;
  const m15Ema = ema(m15History, 20);
  const previousClose = m5History.at(-1).close;
  const fast = ema(m5History, 20);
  const slow = ema(m5History, 50);
  const crossed = side === 'LONG'
    ? m15Close > m15Ema && fast > slow && previousClose <= fast && price > fast
    : m15Close < m15Ema && fast < slow && previousClose >= fast && price < fast;
  if (!crossed) return null;

  const levels = protection(side, price, m5History, rewardRisk);
  return levels ? {
    side, candleTime: timestamp - timestamp % M5_MS, observedAt: timestamp, referencePrice: price, ...levels,
  } : null;
}
