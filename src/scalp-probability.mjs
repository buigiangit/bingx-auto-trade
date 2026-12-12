import model from './scalp-probability-model.json' with { type: 'json' };

export const SCALP_PROBABILITY_MODEL = model;
export const PROBABILITY_HORIZON_MS = 15 * 60_000;
const MAX_AGE_MS = 14 * 86_400_000;
const MIN_EDGE_BPS = 3;
const BPS = 10_000;
const FEE = 5 / BPS;
const SLIPPAGE = 5 / BPS;

export function validProbabilityModel(value) {
  const finite = (row, count) => Array.isArray(row) && row.length === count && row.every(Number.isFinite);
  return value?.version === 1 && value.symbol === 'BTC-USDT' && value.horizonMinutes === 15
    && Number.isSafeInteger(value.trainedUntil) && value.trainedUntil > 0
    && Number.isSafeInteger(value.samples) && value.samples >= 80
    && finite(value.counts, 3) && value.counts.every(count => Number.isSafeInteger(count) && count > 0)
    && value.counts.reduce((sum, count) => sum + count, 0) === value.samples
    && finite(value.centers, 2) && finite(value.scales, 2) && value.scales.every(scale => scale > 0)
    && Array.isArray(value.weights) && value.weights.length === 3 && value.weights.every(row => finite(row, 3))
    && Number.isFinite(value.stopGapBps) && value.stopGapBps <= 0 && Number.isFinite(value.timeoutBps);
}

export function assessProbability(value, { symbol, side, now, bid, ask, stop, target, atr }) {
  if (symbol !== value.symbol || !Number.isSafeInteger(now)
      || now < value.trainedUntil || now - value.trainedUntil > MAX_AGE_MS) {
    return { eligible: false, reason: 'MODEL_STALE' };
  }
  if (!['LONG', 'SHORT'].includes(side) || ![bid, ask, stop, target, atr].every(value => Number.isFinite(value) && value > 0)
      || ask < bid) {
    return { eligible: false, reason: 'LEVELS' };
  }
  const direction = side === 'LONG' ? 1 : -1;
  const entry = (direction === 1 ? ask : bid) * (1 + direction * SLIPPAGE);
  const trigger = direction === 1 ? bid : ask;
  if (direction * (entry - stop) <= 0 || direction * (target - entry) <= 0
      || direction * (trigger - stop) <= 0 || direction * (target - trigger) <= 0) {
    return { eligible: false, reason: 'LEVELS' };
  }
  const levels = [stop, target].map(price => Math.log1p(Math.abs(entry - price) / atr));
  const vector = [1, ...levels.map((valueAtLevel, index) =>
    Math.max(-5, Math.min(5, (valueAtLevel - value.centers[index]) / value.scales[index])))];
  const logits = value.weights.map(weights => weights.reduce((sum, weight, index) => sum + weight * vector[index], 0));
  const max = Math.max(...logits);
  const masses = logits.map(logit => Math.exp(logit - max));
  const total = masses.reduce((sum, mass) => sum + mass, 0);
  const [tp, sl, timeout] = masses.map(mass => mass / total);

  const halfSpread = Math.max(1 / BPS, (ask - bid) / (ask + bid));
  const netAt = price => {
    const exit = price * (1 - direction * halfSpread) * (1 - direction * SLIPPAGE);
    return BPS * (direction * (exit / entry - 1) - FEE * (1 + exit / entry));
  };
  const gain = netAt(target);
  const loss = netAt(stop) + value.stopGapBps;
  const expectedBps = tp * gain + sl * loss + timeout * value.timeoutBps;
  const eligible = gain > 0 && expectedBps > MIN_EDGE_BPS;
  return { eligible, reason: eligible ? 'READY' : 'EDGE', tp, sl, timeout, expectedBps };
}

export function formatProbability(result) {
  if (result.tp === undefined) return result.reason;
  return `P(TP) ${(100 * result.tp).toFixed(1)}% · P(SL) ${(100 * result.sl).toFixed(1)}% · `
    + `P(hết giờ) ${(100 * result.timeout).toFixed(1)}% · EV ${result.expectedBps.toFixed(2)} bp · ${result.reason}`;
}
