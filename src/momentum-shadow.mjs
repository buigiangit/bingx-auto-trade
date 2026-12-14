import { atr, closedSegment, spreadLimit, trend, H1_MS, M5_MS, M15_MS, MIN_H1_CANDLES } from './strategy.mjs';
import { relativeVolume, rsi, swingLevels } from './scalp.mjs';

const MIN_SCORE = 80;
const OBSERVATION_WINDOW_MS = 3 * M5_MS;
const INVALIDATE_ATR = 0.25;
const RETEST_ATR = 0.10;
const RECLAIM_ATR = 0.12;
const MAX_CHASE_ATR = 0.25;

function display(value) {
  return Number(value.toPrecision(8));
}

function scan(snapshot, timestamp) {
  const m5 = closedSegment(snapshot.m5, M5_MS, timestamp);
  if (m5.length < 35) return null;
  const current = m5.at(-1);
  const m15 = closedSegment(snapshot.m15, M15_MS, current.openTime);
  const confirmedAt = current.openTime + M5_MS;
  const h1 = closedSegment(snapshot.h1, H1_MS, confirmedAt);
  if (m15.length < 4 || h1.length < MIN_H1_CANDLES) return null;
  const previousClose = m5.at(-2).close;
  const recent = m15.slice(-4);
  const ceiling = Math.max(...recent.map(candle => candle.high));
  const floor = Math.min(...recent.map(candle => candle.low));
  const long = current.close > current.open;
  const side = long ? 'LONG' : 'SHORT';
  const direction = long ? 1 : -1;
  const boundary = long ? ceiling : floor;
  const volume = relativeVolume(m5);
  if (volume.reason) return { line: 'Thiếu dữ liệu khối lượng M5 hoặc trung vị bằng 0.' };
  const ratio = volume.ratio;
  const volumeScore = ratio >= 2.5 ? 35 : ratio >= 1.8 ? 25 : 0;
  const breakout = direction * (previousClose - boundary) <= 0 && direction * (current.close - boundary) > 0
    && current.close !== current.open;
  const span = current.high - current.low;
  const closeDistance = long ? current.close - current.low : current.high - current.close;
  const candleScore = span > 0 && closeDistance / span >= 0.75 && Math.abs(current.close - current.open) / span >= 0.5 ? 15 : 0;
  const { rsi14 } = rsi(m5);
  const rsiScore = (long ? rsi14 >= 55 && rsi14 <= 72 : rsi14 >= 28 && rsi14 <= 45) ? 10 : 0;
  const trendScore = trend(h1, 20, 50) === side ? 10 : 0;
  const score = volumeScore + (breakout ? 30 : 0) + candleScore + rsiScore + trendScore;
  const info = `${side} ${score}/100 · RVOL ${display(ratio)}x · RSI ${rsi14} · vùng M15 ${display(boundary)}.`;
  if (!volumeScore) return { line: `${info} Khối lượng dưới 1,8x.` };
  if (!breakout) return { line: `${info} Chưa xác nhận phá vùng bằng nến M5 đã đóng.` };
  if (score < MIN_SCORE) return { line: `${info} Điểm dưới ${MIN_SCORE}/100.` };

  const volatility = atr(m5.slice(0, -1));
  if (!Number.isFinite(volatility) || volatility <= 0) return { line: `${info} ATR M5 chưa hợp lệ.` };
  const field = long ? 'high' : 'low';
  const obstacles = [...swingLevels(m15.slice(-24), field, direction), ...swingLevels(h1.slice(-24), field, direction)];
  const barrier = obstacles.filter(level => direction * (level - current.close) > 0)
    .sort((a, b) => direction * (a - b))[0];
  if (barrier === undefined) return { line: `${info} Chưa có vùng cản M15/H1 phía trước để tính TP.` };
  const stop = boundary - direction * INVALIDATE_ATR * volatility;
  const target = barrier - direction * 0.05 * volatility;
  if (stop <= 0 || target <= 0 || direction * (target - boundary) <= 0) return { line: `${info} Mức SL/TP chưa hợp lệ.` };
  return { line: `${info} Chờ giá quay lại kiểm tra vùng.`,
    setup: { side, direction, boundary, stop, target, volatility, score, confirmedAt,
      expiresAt: confirmedAt + OBSERVATION_WINDOW_MS, retested: false } };
}

export class MomentumShadow {
  #log;
  #netRatio;
  #lastCandle;
  #lastQuote = 0;
  #setup;
  #notice;
  #trade;
  #spreadMultiplier;

  constructor({ log, netRatio, trade = false, spreadMultiplier = 1 }) {
    this.#log = log;
    this.#netRatio = netRatio;
    this.#trade = trade;
    this.#spreadMultiplier = spreadMultiplier;
  }

  observe(snapshot, quote) {
    const { bid, ask, timestamp } = quote;
    if (!Number.isSafeInteger(timestamp) || timestamp <= this.#lastQuote || !Number.isFinite(bid)
        || !Number.isFinite(ask) || bid <= 0 || ask < bid) return;
    this.#lastQuote = timestamp;
    const candleTime = timestamp - timestamp % M5_MS;
    if (candleTime !== this.#lastCandle) {
      const result = scan(snapshot, timestamp);
      if (result) {
        this.#lastCandle = candleTime;
        this.#log(`[MOMENTUM_SCAN] ${result.line}`);
        if (result.setup) {
          this.#setup = result.setup;
          this.#notice = undefined;
        }
      }
    }

    const setup = this.#setup;
    if (!setup || timestamp <= setup.confirmedAt) return;
    const { side, direction, boundary, volatility, score } = setup;
    const long = side === 'LONG';
    const market = long ? bid : ask;
    const offset = direction * (market - boundary);
    const label = `${side} ${score}/100 · vùng ${display(boundary)}`;
    if (timestamp >= setup.expiresAt || offset <= -INVALIDATE_ATR * volatility) {
      this.#setup = undefined;
      const reason = timestamp >= setup.expiresAt ? 'Hết hạn theo dõi.' : 'Giá xuyên qua vùng và mốc vô hiệu.';
      this.#announce('EXPIRED', `${label} · ${reason}`);
      return;
    }

    if (!setup.retested) {
      if (offset > RETEST_ATR * volatility) return;
      setup.retested = true;
      this.#announce('RETEST', `${label} · Đã hồi về vùng. Chờ giá lấy lại mốc.`);
      return;
    }
    if (offset < RECLAIM_ATR * volatility) return;
    const result = this.#assessment(setup, quote);
    if (result.reason) return this.#announce(result.code, `${label} · ${result.reason}`);
    if (!this.#trade) this.#setup = undefined;
    const { entry, stop, target, net } = result;
    const purpose = this.#trade ? 'Có thể xét duyệt.' : 'Chỉ quan sát.';
    this.#announce('READY', `${label} · Giá tham chiếu ${display(entry)} · SL ${display(stop)} · TP ${display(target)} · R ròng ${display(net)}. ${purpose}`);
    return result;
  }

  confirm(candidate, quote) {
    const setup = this.#setup;
    if (!setup?.retested || setup.confirmedAt !== candidate.confirmedAt || setup.side !== candidate.side) return false;
    return !this.#assessment(setup, quote).reason;
  }

  #assessment(setup, { bid, ask, timestamp }) {
    const { direction, boundary, volatility, stop, target, confirmedAt, expiresAt } = setup;
    const long = direction === 1;
    const entry = long ? ask : bid;
    const market = long ? bid : ask;
    if (timestamp <= confirmedAt || timestamp >= expiresAt || direction * (market - boundary) < RECLAIM_ATR * volatility) {
      return { code: 'RECHECK', reason: 'Giá chưa giữ lại mốc breakout hoặc tín hiệu đã hết hạn.' };
    }
    if (ask - bid > spreadLimit(volatility, bid, ask, this.#spreadMultiplier)) {
      return { code: 'SPREAD', reason: 'Spread đang rộng.' };
    }
    if (direction * (entry - boundary) > MAX_CHASE_ATR * volatility) {
      return { code: 'LATE', reason: 'Giá đã đi quá 0,25 ATR M5.' };
    }

    const net = this.#netRatio({ entry, stop, target, long });
    if (!(net >= 1)) return { code: 'COST', reason: 'Tỷ lệ TP/SL ròng ước tính dưới 1:1.' };
    return { ...setup, entry, net };
  }

  #announce(code, message) {
    if (code === this.#notice) return;
    this.#notice = code;
    this.#log(`[MOMENTUM_${code}] ${message}`);
  }
}
