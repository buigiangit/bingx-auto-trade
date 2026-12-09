import { atr, closedSegment, ema, trend, H1_MS, H4_MS, M1_MS, M5_MS, M15_MS,
  MIN_H1_CANDLES, MIN_H4_CANDLES, MIN_M15_CANDLES } from './strategy.mjs';

export const SCALP_APPROVAL_MS = 120_000;
const RSI_PERIOD = 14;
const ZONE_LOOKBACK = 24;
const REVIEW_DISTANCE_ATR = 1;
const MAX_CHASE_ATR = 0.25;

function waiting(code, reason) {
  return { code, reason };
}

function display(price) {
  return Number(price.toPrecision(8));
}

export function rsi(candles) {
  let gain = 0;
  let loss = 0;
  let previous = 50;
  let current = previous;
  for (let index = 1; index < candles.length; index++) {
    const change = candles[index].close - candles[index - 1].close;
    const weight = Math.min(index, RSI_PERIOD);
    gain += (Math.max(change, 0) - gain) / weight;
    loss += (Math.max(-change, 0) - loss) / weight;
    previous = current;
    current = gain + loss === 0 ? 50 : 100 * gain / (gain + loss);
  }
  return { rsi14: display(current), previousRsi14: display(previous) };
}

export function swingLevels(candles, field, direction) {
  return candles.slice(2, -2).flatMap((candle, index) => {
    const price = candle[field];
    const window = candles.slice(index, index + 5);
    const isSwing = window.every(other => direction * (price - other[field]) >= 0)
      && window.slice(0, 2).some(other => direction * (price - other[field]) > 0)
      && window.slice(3).some(other => direction * (price - other[field]) > 0);
    return isSwing ? [price] : [];
  });
}

export function relativeVolume(candles) {
  const volumes = candles.slice(-21).map(candle => candle.volume);
  if (volumes.length < 21 || volumes.some(value => !Number.isFinite(value) || value < 0)) {
    return { reason: 'Chưa đủ khối lượng nến M5 để AI đánh giá.' };
  }
  const history = volumes.slice(0, -1).sort((a, b) => a - b);
  const median = (history[9] + history[10]) / 2;
  return median > 0 ? { ratio: volumes.at(-1) / median } : { reason: 'Khối lượng tham chiếu M5 bằng 0.' };
}

/** Find a pullback from closed candles. Only the bid/ask can activate it. */
export function inspectScalp({ h4, h1, m15, m5, m1 }, { bid, ask, timestamp }) {
  if (!Number.isSafeInteger(timestamp) || timestamp <= 0 || !Number.isFinite(bid)
      || !Number.isFinite(ask) || bid <= 0 || ask < bid) {
    return waiting('SCALP_QUOTE', 'Báo giá bid/ask không hợp lệ.');
  }
  const candleTime = timestamp - timestamp % M5_MS;
  const frames = [
    ['H4', h4, H4_MS, MIN_H4_CANDLES], ['H1', h1, H1_MS, MIN_H1_CANDLES],
    ['M15', m15, M15_MS, MIN_M15_CANDLES], ['M5', m5, M5_MS, 35], ['M1', m1, M1_MS, 2],
  ];
  const histories = frames.map(([, candles, interval]) => closedSegment(candles ?? [], interval, candleTime));
  const missing = frames.findIndex(([, , , minimum], index) => histories[index].length < minimum);
  if (missing >= 0) return waiting('SCALP_HISTORY', `Đang chờ nến ${frames[missing][0]} đã đóng và liên tục.`);

  const [h4Bars, h1Bars, m15Bars, m5Bars, m1Bars] = histories;
  const side = trend(h1Bars, 20, 50);
  if (!side) return waiting('SCALP_H1', 'H1 chưa có hướng rõ theo EMA20 và EMA50.');
  const h4Side = trend(h4Bars, 50, 200) ?? 'NEUTRAL';
  const long = side === 'LONG';
  const direction = long ? 1 : -1;
  const entry = long ? ask : bid;
  const triggerQuote = long ? bid : ask;
  const m5Atr = atr(m5Bars);
  const m15Atr = atr(m15Bars);
  if (!(m5Atr > 0 && m15Atr > 0)) return waiting('SCALP_ATR', 'Chưa tính được ATR M5 và M15.');
  const spread = ask - bid;
  if (spread > Math.min(0.1 * m5Atr, 0.0005 * ((ask + bid) / 2))) {
    return waiting('SCALP_SPREAD', `Bid/ask đang giãn ${display(spread)} USDT.`);
  }

  const pullback = m5Bars.at(-1);
  const near = long ? 'low' : 'high';
  const far = long ? 'high' : 'low';
  const recent = m15Bars.slice(-ZONE_LOOKBACK);
  const zones = swingLevels(recent, near, -direction)
    .filter(level => direction * (pullback.close - level) > 0 && Math.abs(pullback[near] - level) <= 0.35 * m15Atr)
    .sort((a, b) => Math.abs(pullback[near] - a) - Math.abs(pullback[near] - b));
  const [level] = zones;
  if (level === undefined) return waiting('SCALP_ZONE', `Chờ nhịp hồi ${side} về vùng M15.`);

  const triggerPrice = (long ? Math.max : Math.min)(...m1Bars.slice(-2).map(candle => candle[far]));
  const zoneDistance = direction * (triggerPrice - level);
  if (zoneDistance <= 0 || zoneDistance > 1.5 * m5Atr) {
    return waiting('SCALP_TRIGGER_DISTANCE', `Mức kích hoạt M1 ${display(triggerPrice)} quá xa vùng M15 ${display(level)}.`);
  }
  const barriers = swingLevels(recent, far, direction)
    .filter(price => direction * (price - triggerPrice) > 0)
    .sort((a, b) => direction * (a - b));
  const barrier = barriers[0];
  if (barrier === undefined) return waiting('SCALP_TARGET', 'Chưa có vùng cản M15 để tính TP.');
  const targetPrice = display(barrier - direction * 0.05 * m5Atr);
  if (direction * (targetPrice - triggerPrice) <= 0) return waiting('SCALP_TARGET', 'Vùng cản M15 quá sát giá kích hoạt.');

  const invalidation = (long ? Math.min : Math.max)(pullback[near], level);
  const stopPrices = [...new Set([0.05, 0.15].map(buffer => display(invalidation - direction * buffer * m5Atr)))];
  if (stopPrices.some(price => price <= 0) || direction * (triggerQuote - invalidation) <= 0) {
    return waiting('SCALP_INVALIDATED', 'Giá đã xuyên đáy hoặc đỉnh của nhịp hồi.');
  }
  const entryDistance = direction * (entry - triggerPrice);
  const maxChase = MAX_CHASE_ATR * m5Atr;
  if (entryDistance > maxChase) {
    return waiting('SCALP_LATE', `Chờ giá hồi về gần điểm kích hoạt M1 ${display(triggerPrice)}. Giá vào ${display(entry)} đã lệch ${display(entryDistance)} USDT, giới hạn ${display(maxChase)} USDT.`);
  }
  if (direction * (triggerPrice - triggerQuote) > REVIEW_DISTANCE_ATR * m5Atr) {
    return waiting('SCALP_NEAR_TRIGGER', `Chờ giá tiến gần điểm kích hoạt M1 ${display(triggerPrice)}.`);
  }

  const volume = relativeVolume(m5Bars);
  if (volume.reason) return waiting('SCALP_VOLUME', volume.reason);

  return {
    triggered: direction * (triggerQuote - triggerPrice) >= 0,
    signal: {
      side, candleTime, observedAt: timestamp, referencePrice: entry,
      scalp: { h4: h4Side, h1: side, level, triggerPrice, barrier, targetPrice, stopPrices },
      indicators: { ...rsi(m5Bars), atr14M5: display(m5Atr), atr14M15: display(m15Atr),
        ema20M5: display(ema(m5Bars, 20)), ema20H1: display(ema(h1Bars, 20)), ema50H1: display(ema(h1Bars, 50)),
        relativeVolumeM5: display(volume.ratio) },
      book: { bid, ask },
    },
  };
}
