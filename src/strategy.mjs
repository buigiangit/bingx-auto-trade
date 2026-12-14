export const M1_MS = 60 * 1_000;
export const M5_MS = 5 * M1_MS;
export const M15_MS = 3 * M5_MS;
export const H1_MS = 4 * M15_MS;
export const H4_MS = 4 * H1_MS;

export const MIN_H4_CANDLES = 200;
export const MIN_H1_CANDLES = 50;
export const MIN_M15_CANDLES = 21;
export const ENTRY_MODES = Object.freeze(['strict', 'early', 'scalp', 'combined']);
const MIN_M5_CANDLES = 50;

const ATR_PERIOD = 14;
const SWING_PERIOD = 5;
const SWING_BUFFER_ATR = 0.1;
const EARLY_ZONE_ATR = 0.35;

export function closedSegment(candles, interval, decisionTime) {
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

export function ema(candles, period, end = candles.length) {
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

export function trend(candles, fastPeriod, slowPeriod) {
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

export function atr(candles) {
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

export function spreadLimit(volatility, bid, ask, multiplier = 1) {
  const midpoint = bid + (ask - bid) / 2;
  return multiplier * Math.min(0.1 * volatility, 0.0005 * midpoint);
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
export function evaluateM5(snapshot, quote, rewardRisk = 1.5, entryMode = 'strict') {
  return inspectM5(snapshot, quote, rewardRisk, entryMode).signal;
}

function noEntry(code, reason) {
  return { signal: null, code, reason };
}

function displayPrice(value) {
  return Number(value.toPrecision(8)).toString();
}

function earlySetup(side, m15History, previous, price, fast) {
  const recent = m15History.slice(-SWING_PERIOD);
  const support = Math.min(...recent.map(candle => candle.low));
  const resistance = Math.max(...recent.map(candle => candle.high));
  const tolerance = atr(m15History) * EARLY_ZONE_ATR;
  if (!Number.isFinite(tolerance) || tolerance <= 0 || support >= resistance) {
    return noEntry('M15_ZONE', 'Chưa xác định được vùng hỗ trợ và kháng cự M15.');
  }

  const long = side === 'LONG';
  const direction = long ? 1 : -1;
  const breakoutLevel = long ? resistance : support;
  const pullbackLevel = long ? support : resistance;
  const breakoutDistance = direction * (price - breakoutLevel);
  const priceConfirms = direction * (price - fast) > 0;
  if (priceConfirms && direction * (previous.close - breakoutLevel) <= 0 && breakoutDistance > 0) {
    if (breakoutDistance > tolerance) {
      return noEntry(`M5_BREAKOUT_LATE_${side}`,
        `Bỏ qua ${side}. Giá đã đi quá xa vùng phá vỡ M15 (${displayPrice(breakoutLevel)}).`);
    }
    return { setup: { kind: 'breakout', level: breakoutLevel } };
  }

  const touch = long ? previous.low : previous.high;
  if (priceConfirms && direction * (previous.close - fast) <= 0
      && Math.abs(touch - pullbackLevel) <= tolerance && direction * (price - pullbackLevel) > 0) {
    return { setup: { kind: 'pullback', level: pullbackLevel } };
  }

  return noEntry(`M15_SETUP_${side}`, `Chờ ${side}. M5 cần hồi tại vùng ${displayPrice(pullbackLevel)} hoặc phá vùng ${displayPrice(breakoutLevel)} trên M15.`);
}

export function inspectM5({ h4, h1, m15, m5, skipH4 = false }, { price, timestamp }, rewardRisk = 1.5, entryMode = 'strict') {
  if (!Number.isFinite(rewardRisk) || rewardRisk <= 0) {
    throw new RangeError('rewardRisk must be positive and finite');
  }
  if (entryMode !== 'strict' && entryMode !== 'early') throw new RangeError('entryMode must be strict or early');
  if (!Number.isSafeInteger(timestamp) || timestamp <= 0 || !Number.isFinite(price) || price <= 0) {
    return noEntry('QUOTE_INVALID', 'Báo giá hoặc thời gian báo giá M5 không hợp lệ.');
  }
  const h4History = skipH4 ? [] : closedSegment(h4 ?? [], H4_MS, timestamp);
  const h1History = closedSegment(h1, H1_MS, timestamp);
  const m15History = closedSegment(m15, M15_MS, timestamp);
  const m5History = closedSegment(m5, M5_MS, timestamp);
  const frames = [
    ...(skipH4 ? [] : [['H4', h4History, MIN_H4_CANDLES]]), ['H1', h1History, MIN_H1_CANDLES],
    ['M15', m15History, MIN_M15_CANDLES], ['M5', m5History, MIN_M5_CANDLES],
  ];
  const missing = frames.find(([, history, minimum]) => history.length < minimum);
  if (missing) {
    const [frame, history, minimum] = missing;
    const reason = history.length === 0
      ? `Đang chờ nến ${frame} đã đóng mới nhất từ BingX.`
      : `${frame} mới có ${history.length} nến đã đóng liên tục, cần ${minimum} nến.`;
    return noEntry(`${frame}_HISTORY`, reason);
  }

  const early = entryMode === 'early';
  const h4Side = skipH4 ? null : trend(h4History, 50, 200);
  if (!skipH4 && !early && !h4Side) return noEntry('H4_TREND', 'H4 chưa xác định được hướng LONG hoặc SHORT theo EMA50 và EMA200.');
  const h1Side = trend(h1History, 20, 50);
  if (skipH4 && !h1Side) return noEntry('H1_TREND', 'H1 chưa xác định được hướng LONG hoặc SHORT theo EMA20 và EMA50.');
  if (!early && !h1Side) return noEntry('H1_TREND', `H4 hướng ${h4Side}, nhưng H1 chưa xác nhận theo EMA20 và EMA50.`);
  if (h4Side && h1Side && h4Side !== h1Side) {
    return noEntry('H1_DIRECTION', `H4 hướng ${h4Side}, H1 hướng ${h1Side}. Bot chờ hết xung đột.`);
  }
  const side = h4Side ?? h1Side;
  if (!side) return noEntry('NO_HIGHER_TREND', 'H4 và H1 đều trung tính. Bot chờ ít nhất một khung có hướng rõ.');

  const long = side === 'LONG';
  const targetSide = long ? 'trên' : 'dưới';
  if (!early) {
    const m15Close = m15History.at(-1).close;
    const m15Ema = ema(m15History, 20);
    if (!(long ? m15Close > m15Ema : m15Close < m15Ema)) {
      return noEntry(`M15_${side}`, `Chờ ${side}. M15 đóng ở ${displayPrice(m15Close)}, cần đóng ${targetSide} EMA20 (${displayPrice(m15Ema)}).`);
    }
  }

  const previous = m5History.at(-1);
  const fast = ema(m5History, 20);
  const slow = ema(m5History, 50);
  if (!(long ? fast > slow : fast < slow)) {
    return noEntry(`M5_TREND_${side}`, `Chờ ${side}. EMA20 M5 (${displayPrice(fast)}) cần nằm ${targetSide} EMA50 (${displayPrice(slow)}).`);
  }
  let setup;
  if (early) {
    const result = earlySetup(side, m15History, previous, price, fast);
    if (!result.setup) return result;
    setup = { ...result.setup, ...(skipH4 ? {} : { h4: h4Side ?? 'NEUTRAL' }), h1: h1Side ?? 'NEUTRAL' };
  } else {
    if (!(long ? previous.close <= fast : previous.close >= fast)) {
      const pullbackSide = long ? 'tại hoặc dưới' : 'tại hoặc trên';
      return noEntry(`M5_PULLBACK_${side}`, `Chờ nhịp hồi ${side}. Nến M5 trước cần đóng ${pullbackSide} EMA20 (${displayPrice(fast)}).`);
    }
    if (!(long ? price > fast : price < fast)) {
      const crossing = long ? 'vượt lên trên' : 'đi xuống dưới';
      return noEntry(`M5_CROSS_${side}`, `Chờ ${side}. Giá M5 ${displayPrice(price)} cần ${crossing} EMA20 (${displayPrice(fast)}).`);
    }
  }

  const levels = protection(side, price, m5History, rewardRisk);
  if (!levels) return noEntry('M5_PROTECTION', 'Chưa tính được khoảng SL/TP hợp lệ từ dữ liệu M5.');
  return { signal: {
    side, candleTime: timestamp - timestamp % M5_MS, observedAt: timestamp, referencePrice: price, ...levels,
    ...(setup ? { setup } : {}),
  } };
}
