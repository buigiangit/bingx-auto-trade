import { StateFile } from './state.mjs';
import { evaluate, H1_MS, H4_MS, M15_MS } from './strategy.mjs';

export const DEFAULT_PAPER_CONFIG = Object.freeze({
  initialEquity: 1000,
  riskFraction: 0.005,
  maxNotionalMultiple: 1,
  feeBps: 5,
  slippageBps: 2,
});

const CONFIG_KEYS = Object.keys(DEFAULT_PAPER_CONFIG);
const EVENT_LIMIT = 1000;
const EVENT_TYPES = new Set(['signal', 'open', 'close', 'skipped', 'ai']);

const positive = (value) => Number.isFinite(value) && value > 0;
const validSide = (side) => side === 'LONG' || side === 'SHORT';
const validTime = (time) => Number.isSafeInteger(time) && time >= 0 && time % M15_MS === 0;

function validateConfig(config) {
  if (!config || !CONFIG_KEYS.every((key) => Number.isFinite(config[key]))) {
    throw new Error('Cấu hình mô phỏng phải chứa các số hữu hạn.');
  }
  if (!positive(config.initialEquity) || !positive(config.maxNotionalMultiple)
      || !positive(config.riskFraction) || config.riskFraction > 1) {
    throw new Error('Vốn và hệ số danh nghĩa phải dương. Tỷ lệ rủi ro phải từ trên 0 đến 100%.');
  }
  for (const rate of [config.feeBps, config.slippageBps]) {
    if (rate < 0 || rate >= 10_000) throw new Error('Phí và trượt giá phải từ 0 đến dưới 10000 bps.');
  }
}

function validSignal(signal) {
  return signal && validSide(signal.side) && validTime(signal.candleTime)
    && positive(signal.stopDistance) && positive(signal.takeDistance);
}

function validPosition(position, cursor) {
  if (!position || !validSide(position.side) || !validTime(position.candleTime)
      || position.candleTime > cursor || !positive(position.quantity)
      || !Number.isFinite(position.entryFee) || position.entryFee < 0) return false;
  if (![position.price, position.stop, position.take].every(positive)) return false;
  return position.side === 'LONG'
    ? position.stop < position.price && position.price < position.take
    : position.take < position.price && position.price < position.stop;
}

function validateState(state, symbol) {
  if (!state || state.version !== 1 || state.symbol !== symbol) {
    throw new Error('Tệp trạng thái mô phỏng sai định dạng hoặc được tạo cho cặp khác.');
  }
  validateConfig(state.config);
  if (!validTime(state.cursor) || !positive(state.rewardRisk) || !Number.isFinite(state.equity)
      || !Array.isArray(state.events) || state.events.length > EVENT_LIMIT
      || !state.events.every((event) => event && EVENT_TYPES.has(event.type) && validSide(event.side)
        && validTime(event.candleTime) && event.candleTime <= state.cursor
        && (event.type !== 'ai' || validReview(event)))
      || (state.pending !== null && (!validSignal(state.pending) || state.pending.candleTime !== state.cursor))
      || (state.position !== null && !validPosition(state.position, state.cursor))
      || (state.pending && state.position)) {
    throw new Error('Dữ liệu giao dịch trong tệp trạng thái mô phỏng không hợp lệ.');
  }
}

function publicStatus(state) {
  const { version, events, ...status } = state;
  return structuredClone({ ...status, events: events.slice(-10) });
}

function validateBars(bars) {
  if (!Array.isArray(bars) || bars.length === 0) throw new Error('BingX chưa trả về nến M15 đã đóng.');
  let previous = -1;
  for (const bar of bars) {
    if (!validTime(bar.openTime) || bar.openTime <= previous
        || ![bar.open, bar.high, bar.low, bar.close].every(positive)
        || bar.low > Math.min(bar.open, bar.close) || bar.high < Math.max(bar.open, bar.close)) {
      throw new Error('Dữ liệu nến M15 không hợp lệ.');
    }
    previous = bar.openTime;
  }
}

function openPosition(state, candle, signal) {
  const direction = signal.side === 'LONG' ? 1 : -1;
  const feeRate = state.config.feeBps / 10_000;
  const slipRate = state.config.slippageBps / 10_000;
  const price = candle.open * (1 + direction * slipRate);
  const stop = price - direction * signal.stopDistance;
  const take = price + direction * signal.takeDistance;
  const event = { candleTime: candle.openTime, side: signal.side };
  if (state.equity <= 0 || ![price, stop, take].every(positive) || price === stop || price === take) {
    return { type: 'skipped', ...event, reason: 'invalid_levels_or_equity' };
  }

  const expectedStop = stop * (1 - direction * slipRate);
  const costPerUnit = Math.abs(price - expectedStop) + feeRate * price + feeRate * expectedStop;
  const byRisk = state.equity * state.config.riskFraction / costPerUnit;
  const byNotional = state.equity * state.config.maxNotionalMultiple / price;
  // Leave a small margin for rounding entry/exit fees and PnL separately.
  const quantity = Math.min(byRisk, byNotional) * (1 - 8 * Number.EPSILON);
  if (!positive(quantity)) return { type: 'skipped', ...event, reason: 'invalid_quantity' };

  const entryFee = price * quantity * feeRate;
  if (!Number.isFinite(entryFee)) throw new Error('Phí mở vị thế mô phỏng vượt phạm vi tính toán.');
  state.equity -= entryFee;
  state.position = { ...event, price, quantity, stop, take, entryFee };
  return { type: 'open', ...state.position, equity: state.equity };
}

function closeIfTriggered(state, candle, position) {
  const long = position.side === 'LONG';
  const direction = long ? 1 : -1;
  const stopAtOpen = long ? candle.open <= position.stop : candle.open >= position.stop;
  const takeAtOpen = long ? candle.open >= position.take : candle.open <= position.take;
  const stopInBar = long ? candle.low <= position.stop : candle.high >= position.stop;
  const takeInBar = long ? candle.high >= position.take : candle.low <= position.take;

  let reason;
  let price;
  if (stopAtOpen) {
    reason = 'stop';
    price = candle.open;
  } else if (takeAtOpen) {
    reason = 'take';
    price = position.take;
  } else if (stopInBar) {
    reason = 'stop';
    price = position.stop;
  } else if (takeInBar) {
    reason = 'take';
    price = position.take;
  } else {
    return null;
  }
  if (reason === 'stop') price *= 1 - direction * state.config.slippageBps / 10_000;
  const pnl = direction * (price - position.price) * position.quantity;
  const exitFee = price * position.quantity * state.config.feeBps / 10_000;
  const netPnl = pnl - position.entryFee - exitFee;
  const equity = state.equity + (pnl - exitFee);
  if (!positive(price) || ![exitFee, netPnl, equity].every(Number.isFinite)) {
    throw new Error('Kết quả đóng vị thế mô phỏng vượt phạm vi tính toán.');
  }
  state.equity = equity;
  state.position = null;
  return {
    type: 'close', candleTime: candle.openTime, side: position.side, price, quantity: position.quantity,
    reason, exitFee, netPnl, equity,
  };
}

function processBar(state, candle, events) {
  if (state.pending) {
    events.push(openPosition(state, candle, state.pending));
    state.pending = null;
  }
  if (state.position) {
    const close = closeIfTriggered(state, candle, state.position);
    if (close) events.push(close);
  }
  state.cursor = candle.openTime;
}

function stageSignal(state, signal, events) {
  state.pending = signal;
  events.push({ type: 'signal', ...signal });
}

function aiEvent(signal, decision, reason) {
  return { type: 'ai', candleTime: signal.candleTime, side: signal.side, decision, reason };
}

function validReview(review) {
  return review && ['approve', 'skip'].includes(review.decision)
    && typeof review.reason === 'string' && review.reason.trim().length > 0;
}

function reviewInput(symbol, snapshot, signal) {
  const cutoff = signal.candleTime + M15_MS;
  const closed = (bars, width) => bars.filter(({ openTime }) => Number.isSafeInteger(openTime)
    && openTime >= 0 && openTime % width === 0 && openTime + width <= cutoff)
    .map(({ openTime, open, high, low, close }) => ({ openTime, open, high, low, close }));
  return {
    symbol,
    signal: { ...signal },
    snapshot: { h4: closed(snapshot.h4, H4_MS), h1: closed(snapshot.h1, H1_MS), m15: closed(snapshot.m15, M15_MS) },
  };
}

async function reviewSignal(entryFilter, input, signal) {
  try {
    const result = await entryFilter(input);
    if (validReview(result)) {
      return aiEvent(signal, result.decision, result.reason.replace(/\s+/gu, ' ').trim().slice(0, 240));
    }
    return aiEvent(signal, 'skip', 'Phản hồi của AI không hợp lệ.');
  } catch {
    return aiEvent(signal, 'skip', 'Không nhận được đánh giá từ AI.');
  }
}

export class PaperTrader {
  #file;
  #reviewing = false;
  #state;

  constructor({ statePath, symbol, rewardRisk = 1.5, config = DEFAULT_PAPER_CONFIG }) {
    if (!positive(rewardRisk)) throw new Error('Tỷ lệ lợi nhuận/rủi ro phải là số hữu hạn dương.');
    const fullConfig = Object.fromEntries(CONFIG_KEYS.map((key) => [key, config[key] ?? DEFAULT_PAPER_CONFIG[key]]));
    validateConfig(fullConfig);
    this.#file = new StateFile(statePath);
    try {
      const existing = this.#file.read();
      if (existing !== null) {
        validateState(existing, symbol);
        if (existing.rewardRisk !== rewardRisk || CONFIG_KEYS.some((key) => existing.config[key] !== fullConfig[key])) {
          throw new Error('Tệp trạng thái mô phỏng dùng cấu hình khác. Hãy chọn tệp trạng thái mới.');
        }
      }
      this.#state = existing ?? {
        version: 1, symbol, cursor: null, equity: fullConfig.initialEquity,
        pending: null, position: null, config: fullConfig, rewardRisk, events: [],
      };
    } catch (error) {
      this.#file.close();
      throw error;
    }
  }

  #ensureAvailable() {
    if (!this.#file) throw new Error('Tệp trạng thái mô phỏng đã đóng.');
    if (this.#reviewing) throw new Error('Đang chờ AI đánh giá tín hiệu mô phỏng.');
  }

  #prepare({ h4, h1, m15 }, useAI) {
    validateBars(m15);
    const { cursor, rewardRisk } = this.#state;
    const start = cursor === null ? m15.length - 1 : m15.findIndex((bar) => bar.openTime > cursor);
    if (start < 0) return null;

    const state = { ...this.#state };
    const events = [];
    let candidate = null;
    for (let index = start; index < m15.length; index++) {
      const bar = m15[index];
      if (state.cursor !== null && bar.openTime !== state.cursor + M15_MS) {
        throw new Error(`Thiếu nến M15 tại ${state.cursor + M15_MS}. Cần bổ sung dữ liệu để tiếp tục mô phỏng.`);
      }
      processBar(state, bar, events);
      if (state.position) continue;
      const signal = evaluate(h4, h1, m15.slice(0, index + 1), rewardRisk);
      if (!signal) continue;
      if (!validSignal(signal) || signal.candleTime !== bar.openTime) {
        throw new Error('Tín hiệu mô phỏng không khớp với nến M15.');
      }
      if (!useAI) {
        stageSignal(state, signal, events);
      } else if (index === m15.length - 1) {
        candidate = signal;
      } else {
        events.push(aiEvent(signal, 'skip', 'Nến thuộc phần dữ liệu chạy bù.'));
      }
    }
    return { state, events, candidate };
  }

  #save(state, events) {
    state.events = [...state.events, ...events].slice(-EVENT_LIMIT);
    try {
      this.#file.write(state);
    } catch (error) {
      // The rename may have succeeded before a directory-sync failure.
      try {
        const persisted = this.#file.read();
        if (persisted !== null) {
          validateState(persisted, state.symbol);
          this.#state = persisted;
        }
      } catch {
        this.#releaseFile();
      }
      throw error;
    }
    this.#state = state;
  }

  advance(snapshot) {
    this.#ensureAvailable();
    const batch = this.#prepare(snapshot, false);
    if (!batch) return [];
    const { state, events } = batch;
    this.#save(state, events);
    return structuredClone(events);
  }

  async advanceWithAI(snapshot, entryFilter) {
    this.#ensureAvailable();
    if (typeof entryFilter !== 'function') throw new Error('Cần cung cấp bộ lọc AI cho giao dịch mô phỏng.');
    const batch = this.#prepare(snapshot, true);
    if (!batch) return [];
    const { state, events, candidate } = batch;
    if (!candidate) {
      this.#save(state, events);
      return structuredClone(events);
    }

    const input = reviewInput(state.symbol, snapshot, candidate);
    this.#reviewing = true;
    try {
      // Persist a skip first so a restart during review cannot call AI twice.
      const reservation = aiEvent(candidate, 'skip', 'Chưa lưu kết quả đánh giá của AI.');
      this.#save(state, [...events, reservation]);
      const decision = await reviewSignal(entryFilter, input, candidate);
      const reviewed = { ...state, events: state.events.slice(0, -1) };
      const outcome = [decision];
      if (decision.decision === 'approve') stageSignal(reviewed, candidate, outcome);
      this.#save(reviewed, outcome);
      return structuredClone([...events, ...outcome]);
    } finally {
      this.#reviewing = false;
    }
  }

  status() {
    return publicStatus(this.#state);
  }

  static readStatus(statePath, symbol) {
    const state = StateFile.read(statePath);
    if (state === null) throw new Error(`Chưa có trạng thái mô phỏng tại ${statePath}.`);
    validateState(state, symbol);
    return publicStatus(state);
  }

  #releaseFile() {
    if (this.#file) {
      this.#file.close();
      this.#file = null;
    }
  }

  close() {
    if (this.#reviewing) throw new Error('Đang chờ AI đánh giá tín hiệu mô phỏng.');
    this.#releaseFile();
  }
}
