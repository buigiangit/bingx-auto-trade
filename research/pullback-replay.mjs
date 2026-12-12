import { readFileSync } from 'node:fs';
import { inspectScalp } from '../src/scalp.mjs';
import { H1_MS, H4_MS, M1_MS, M5_MS, M15_MS, MIN_H4_CANDLES } from '../src/strategy.mjs';

const HISTORY = 320;
const M1_HISTORY = 2 + M5_MS / M1_MS - 1;
const HORIZON = 15;
const BPS = 10_000;

export function loadCandles(path) {
  const [header, ...lines] = readFileSync(path, 'utf8').trim().split(/\r?\n/);
  if (header !== 'time,open,high,low,close,volume') {
    throw new Error('Expected CSV columns time,open,high,low,close,volume.');
  }
  return lines.map((line, index) => {
    const fields = line.split(',');
    const [openTime, open, high, low, close, volume] = fields.map(Number);
    if (fields.length !== 6 || fields.some(field => !field.trim())
        || !Number.isSafeInteger(openTime) || openTime <= 0 || openTime % M1_MS
        || [open, high, low, close].some(value => !Number.isFinite(value) || value <= 0)
        || high < Math.max(open, close) || low > Math.min(open, close)
        || !Number.isFinite(volume) || volume < 0
        || (index && openTime - Number(lines[index - 1].split(',', 1)[0]) !== M1_MS)) {
      throw new Error(`Invalid or noncontiguous M1 candle on line ${index + 2}.`);
    }
    return { openTime, open, high, low, close, volume };
  });
}

function aggregate(minutes, interval) {
  const bars = [];
  const count = interval / M1_MS;
  const offset = (interval - minutes[0].openTime % interval) % interval / M1_MS;
  for (let index = offset; index + count <= minutes.length; index += count) {
    const group = minutes.slice(index, index + count);
    bars.push({
      openTime: group[0].openTime, open: group[0].open, close: group.at(-1).close,
      high: Math.max(...group.map(candle => candle.high)), low: Math.min(...group.map(candle => candle.low)),
      volume: group.reduce((sum, candle) => sum + candle.volume, 0),
    });
  }
  return bars;
}

function historyBefore(bars, interval, time, count = HISTORY) {
  const end = Math.floor((time - bars[0].openTime) / interval);
  if (end <= 0) return [];
  return bars.slice(Math.max(0, end - count), end);
}

export function executableTrade({ side, entry, stop, target }, reference, costs) {
  const direction = side === 'LONG' ? 1 : -1;
  const marketEntry = entry * (1 + direction * costs.slippage / BPS);
  if (!(direction * (reference - stop) > 0 && direction * (target - reference) > 0
      && direction * (marketEntry - stop) > 0 && direction * (target - marketEntry) > 0)) {
    return null;
  }
  const netAt = price => netReturnAt(price, marketEntry, direction, costs);
  return { direction, marketEntry, stop, target, netAt };
}

export function outcome(trade, bars) {
  const { direction, stop, target, netAt } = trade;
  const long = direction === 1;
  for (const bar of bars) {
    // At an opening gap, the first observed print precedes that bar's high and low.
    if (direction * (bar.open - stop) <= 0) return result('SL', bar.open, bar);
    if (direction * (bar.open - target) >= 0) return result('TP', target, bar);
    const hitsStop = direction * ((long ? bar.low : bar.high) - stop) <= 0;
    const hitsTarget = direction * ((long ? bar.high : bar.low) - target) >= 0;
    if (hitsStop) return result('SL', stop, bar, hitsTarget);
    if (hitsTarget) return result('TP', target, bar);
  }
  const last = bars.at(-1);
  return result('TIME', last.close, last);

  function result(label, price, bar, ambiguous = false) {
    // With M1 data the exact exit time is unknown. Keep the position until the bar closes.
    return { label, exitReference: price, netBps: netAt(price), exitTime: bar.openTime + M1_MS, ambiguous };
  }
}

export function replayPullbacks(minutes, costs) {
  const frames = { h4: H4_MS, h1: H1_MS, m15: M15_MS, m5: M5_MS, m1: M1_MS };
  const histories = Object.fromEntries(Object.entries(frames).map(([frame, period]) =>
    [frame, frame === 'm1' ? minutes : aggregate(minutes, period)]));
  const warmup = histories.h4[MIN_H4_CANDLES - 1]?.openTime + H4_MS;
  if (!Number.isSafeInteger(warmup)) throw new Error('At least 200 complete H4 candles are required.');
  let last;
  const rows = [];
  for (let index = (warmup - minutes[0].openTime) / M1_MS; index + HORIZON <= minutes.length; index++) {
    const bar = minutes[index];
    const snapshot = Object.fromEntries(Object.entries(frames).map(([frame, period]) =>
      [frame, historyBefore(histories[frame], period, bar.openTime, frame === 'm1' ? M1_HISTORY : HISTORY)]));
    const halfSpread = bar.open * costs.spread / (2 * BPS);
    const quote = { timestamp: bar.openTime, bid: bar.open - halfSpread, ask: bar.open + halfSpread };
    const assessment = inspectScalp(snapshot, quote);
    if (!assessment.triggered) continue;
    const { side, scalp, candleTime, indicators, referencePrice: entry } = assessment.signal;
    if (last && (last.candleTime === candleTime || (last.side === side && last.setupTime === scalp.pullbackOpenTime))) continue;

    const candidate = { side, entry, stop: scalp.stopPrices.at(-1), target: scalp.targetPrice };
    const trade = executableTrade(candidate, bar.open, costs);
    if (!trade) continue;
    const evaluated = outcome(trade, minutes.slice(index, index + HORIZON));
    const loss = trade.netAt(trade.stop);
    const stopDistance = Math.abs(trade.marketEntry - trade.stop) / indicators.atr14M5;
    const targetDistance = Math.abs(trade.target - trade.marketEntry) / indicators.atr14M5;
    const distance = [Math.log1p(stopDistance), Math.log1p(targetDistance)];
    if (!distance.every(Number.isFinite)) continue;

    rows.push({ label: evaluated.label, netBps: evaluated.netBps, loss, distance,
      entryTime: bar.openTime, labelEnd: bar.openTime + HORIZON * M1_MS });
    last = { candleTime, side, setupTime: scalp.pullbackOpenTime };
  }
  return { rows, warmup };
}

function netReturnAt(price, entry, direction, costs) {
  const exit = price * (1 - direction * costs.spread / (2 * BPS)) * (1 - direction * costs.slippage / BPS);
  return direction * (exit / entry - 1) * BPS - costs.fee * (1 + exit / entry);
}
