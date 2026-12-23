import { createHash } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';

import { OpenAIAnalysisError, riskScore } from './ai.mjs';
import { BingXError } from './bingx.mjs';
import { MomentumShadow } from './momentum-shadow.mjs';
import { inspectM15Neutral, inspectScalp, SCALP_APPROVAL_MS } from './scalp.mjs';
import { assessProbability, formatProbability, PROBABILITY_HORIZON_MS, validProbabilityModel } from './scalp-probability.mjs';
import { StateFile } from './state.mjs';
import { atr, closedSegment, ENTRY_MODES, evaluate, inspectM5, M5_MS, M15_MS } from './strategy.mjs';

const SWAP = '/openApi/swap/v2';
const ORDER = `${SWAP}/trade/order`;
const ORDER_HISTORY = `${SWAP}/trade/allOrders`;
const TICKER = '/openApi/swap/v1/ticker/price';
const BOOK_TICKER = `${SWAP}/quote/bookTicker`;
const POSITION_MODE = '/openApi/swap/v1/positionSide/dual';
const WORKING_TYPE = 'CONTRACT_PRICE';
const SIGNAL_AGE_MS = 90_000;
const M5_SIGNAL_AGE_MS = 45_000;
const QUOTE_AGE_MS = 5_000;
const STREAM_BOOK_AGE_MS = 1_500;
const QUOTE_SPACING_MS = 1_200;
const DIRECTION_RETRY_MS = 60_000;
const FLAT_RECHECK_MS = 2_000;
const SCALE = 18;
const UNIT = 10n ** BigInt(SCALE);
const BPS = 10_000n;
const ESTIMATED_TAKER_FEE_BPS = 5n;
const ESTIMATED_SLIPPAGE_BPS = 5n;
const MAX_ENTRY_REASON_CHARS = 400;
const MAX_UNITS = 10n ** 20n * UNIT;
const SYMBOL_PATTERN = /^[A-Z0-9]{1,30}-USDT$/;
const COMBINED_CASES = ['probability', 'scalp', 'momentum', 'strict', 'early', 'm15_neutral'];
const HISTORY_RETRY_MS = 60_000;
const ORDER_REQUEST_GRACE_MS = 10_000;
const rankReviewCodes = new Set(['AI_SKIP', 'AI_SCORE_LOW']);
const DEFINITE_MARGIN_REJECTIONS = new Set([101204, 101206, 101212, 101253]);

function midpoint({ bid, ask, timestamp }) {
  return { price: bid + (ask - bid) / 2, timestamp };
}

function combinedMarketIssue(snapshot, quote) {
  const boundary = quote.timestamp - quote.timestamp % M5_MS;
  if (snapshot.m5?.at(-1)?.openTime === boundary - 2 * M5_MS) {
    return '[MARKET_SYNC] Báo giá đã sang M5 mới. Đang chờ nến vừa đóng để tính ATR.';
  }
  const candles = closedSegment(snapshot.m5 ?? [], M5_MS, quote.timestamp);
  if (candles.length < 15) {
    return `[COMBINED_M5_HISTORY] Cần 15 nến M5 đã đóng liên tục để tính ATR. Hiện có ${candles.length}.`;
  }
  if (!(atr(candles) > 0)) return '[COMBINED_ATR] ATR M5 chưa hợp lệ.';
  return null;
}

function favorableMove(snapshot, side, time) {
  const history = closedSegment(snapshot.m5, M5_MS, time).slice(-288);
  const ranges = [];
  for (let end = history.length; end >= 3; end -= 3) {
    const group = history.slice(end - 3, end);
    const open = group[0].open;
    const move = side === 'LONG' ? Math.max(...group.map(bar => bar.high)) / open - 1
      : 1 - Math.min(...group.map(bar => bar.low)) / open;
    if (Number.isFinite(move) && move >= 0) ranges.push(move);
  }
  if (ranges.length < 60) return undefined;
  ranges.sort((a, b) => a - b);
  return ranges[Math.ceil(0.75 * ranges.length) - 1];
}

function hash(value) {
  return createHash('sha256').update(value).digest('hex');
}

function clientId(symbol, candleTime) {
  return `bingx-${hash(`${symbol}:${candleTime}`).slice(0, 32)}`;
}

function decimalUnits(value, rounding = 'exact') {
  if ((typeof value !== 'number' && typeof value !== 'string') || String(value).length > 100) {
    throw new Error('Giá hoặc khối lượng không hợp lệ.');
  }
  const match = /^([+-]?)(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:e([+-]?\d+))?$/i.exec(String(value));
  if (!match) throw new Error('Giá hoặc khối lượng không hợp lệ.');
  const [, sign, whole = '0', trailing, leading, exponent = '0'] = match;
  const fraction = trailing ?? leading ?? '';
  const shift = SCALE - fraction.length + Number(exponent);
  if (!Number.isSafeInteger(shift) || Math.abs(shift) > 120) {
    throw new Error('Giá hoặc khối lượng ngoài phạm vi.');
  }
  const digits = BigInt(whole + fraction);
  const factor = 10n ** BigInt(Math.abs(shift));
  const remainder = shift < 0 ? digits % factor : 0n;
  if (remainder > 0n && rounding === 'exact') {
    throw new Error('Giá hoặc khối lượng vượt 18 chữ số thập phân.');
  }
  let units = shift < 0 ? digits / factor : digits * factor;
  if ((rounding === 'up' && remainder > 0n) || (rounding === 'nearest' && remainder * 2n >= factor)) units += 1n;
  if (units > MAX_UNITS) throw new Error('Giá hoặc khối lượng ngoài phạm vi.');
  return sign === '-' ? -units : units;
}

function precision(value) {
  if (typeof value === 'string' && /^\d{1,2}$/.test(value)) value = Number(value);
  if (!Number.isInteger(value) || value < 0 || value > SCALE) {
    throw new Error('Quy cách làm tròn của hợp đồng BingX không hợp lệ.');
  }
  return value;
}

function positiveUnits(value, rounding) {
  const units = decimalUnits(value, rounding);
  if (units <= 0n) throw new Error('Giá và khối lượng phải dương.');
  return units;
}

function fixedString(value, scale) {
  if (scale === 0) return value.toString();
  const digits = value.toString().padStart(scale + 1, '0');
  return `${digits.slice(0, -scale)}.${digits.slice(-scale)}`;
}

function abs(value) {
  return value < 0n ? -value : value;
}

function ceilRatio(numerator, denominator) {
  return (numerator + denominator - 1n) / denominator;
}

function estimatedPayoffAt(quote, stop, target, long) {
  const direction = long ? 1n : -1n;
  const slip = price => ceilRatio(price * ESTIMATED_SLIPPAGE_BPS, BPS);
  const entry = quote + direction * slip(quote);
  const exitAtStop = stop - direction * slip(stop);
  const exitAtTarget = target - direction * slip(target);
  const fees = exit => ceilRatio((entry + exit) * ESTIMATED_TAKER_FEE_BPS, BPS);
  return {
    risk: direction * (entry - exitAtStop) + fees(exitAtStop),
    reward: direction * (exitAtTarget - entry) - fees(exitAtTarget),
  };
}

function payloadObject(value, wrapper) {
  if (wrapper && value && Object.hasOwn(value, wrapper)) value = value[wrapper];
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('BingX trả về đối tượng không hợp lệ.');
  }
  return value;
}

function rows(value, wrapper) {
  if (wrapper && !Array.isArray(value)) value = payloadObject(value)[wrapper];
  if (!Array.isArray(value)) throw new Error('BingX trả về danh sách không hợp lệ.');
  return value.map((item) => payloadObject(item));
}

function trueFlag(value) {
  return value === true || value === 'true';
}

function millis(value) {
  if (typeof value === 'string' && /^\d{1,16}$/.test(value)) value = Number(value);
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error('Mốc thời gian BingX không hợp lệ.');
  return value;
}

function currentQuote(now, timestamp) {
  return now - timestamp >= -1000 && now - timestamp <= QUOTE_AGE_MS;
}

function currentSignal(now, signal) {
  if (signal.observedAt !== undefined) {
    const age = now - signal.observedAt;
    return age >= -1_000 && age <= (signal.scalp ? SCALP_APPROVAL_MS : M5_SIGNAL_AGE_MS)
      && now >= signal.candleTime && now < signal.candleTime + M5_MS;
  }
  const age = now - signal.candleTime - M15_MS;
  return age >= 0 && age <= SIGNAL_AGE_MS;
}

function orderRequestDeadline(intent) {
  // Older strict intents may use the opening timestamp of a closed M15.
  const signalWindow = intent.entryCase || intent.pullbackOpenTime !== undefined
    ? M5_MS : M15_MS + SIGNAL_AGE_MS;
  return intent.candleTime + signalWindow + ORDER_REQUEST_GRACE_MS;
}

function reviewFingerprint(snapshot, signal) {
  // A reused review keeps its original quote and expiry. Only the identical
  // closed history, side, setup, and M5 candle can use it on a later price update.
  const key = signal.observedAt === undefined
    ? { snapshot, signal }
    : { snapshot, side: signal.side, candleTime: signal.candleTime, setup: signal.setup,
      momentumTime: signal.momentum?.confirmedAt };
  return hash(JSON.stringify(key));
}

function scalpFingerprint({ candleTime, side, scalp }) {
  return hash(JSON.stringify({ candleTime, side, scalp }));
}

function aiStopProblem(signal, price) {
  if (!Number.isFinite(price) || price <= 0) return 'thiếu hoặc không hợp lệ';
  const { referencePrice, stopDistance, side } = signal;
  const long = side === 'LONG';
  if (long ? price >= referencePrice : price <= referencePrice) return `sai hướng ${side}`;
  if (long ? price < referencePrice - stopDistance : price > referencePrice + stopDistance) {
    return 'vượt khoảng SL tối đa theo ATR và đỉnh/đáy M5';
  }
  return null;
}

function displayReason(reason, maxLength = 240) {
  if (typeof reason !== 'string') return '';
  return reason.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, ' ').replace(/\s+/gu, ' ')
    .slice(0, maxLength).toWellFormed().trim();
}

function orderIdentity(value) {
  const id = value.orderID ?? value.orderId;
  if (typeof id === 'number' && !Number.isSafeInteger(id)) return null;
  return typeof id === 'number' || typeof id === 'string' ? String(id).match(/^[1-9]\d*$/)?.[0] : null;
}

function bracket(type, price) {
  return `{"type":"${type}","stopPrice":${price},"workingType":"${WORKING_TYPE}"}`;
}

function orderParams(intent, symbol) {
  return {
    symbol,
    clientOrderId: intent.clientId,
    side: intent.side === 'LONG' ? 'BUY' : 'SELL',
    positionSide: 'BOTH',
    type: 'MARKET',
    quantity: intent.quantity,
    stopLoss: bracket('STOP_MARKET', intent.stop),
    takeProfit: bracket('TAKE_PROFIT_MARKET', intent.target),
  };
}

function plan(symbol, referencePrice, signal, quote, notional, rewardRisk, contract) {
  const long = signal.side === 'LONG';
  const scalp = signal.scalp !== undefined;
  const technicalDistance = scalp ? 0n : positiveUnits(signal.stopDistance, 'down');
  const aiStop = signal.aiStopPrice === undefined ? null : positiveUnits(signal.aiStopPrice, (scalp !== long) ? 'up' : 'down');
  if (aiStop !== null && (long ? quote <= aiStop : quote >= aiStop)) {
    throw new Error('Bỏ qua lệnh. Báo giá hiện tại đã chạm hoặc vượt điểm SL do AI chọn.');
  }
  if (!scalp) {
    const ref = positiveUnits(referencePrice, 'nearest');
    const driftBasis = aiStop === null ? technicalDistance : abs(ref - aiStop);
    if (abs(quote - ref) * 4n > driftBasis) {
      throw new Error('Giá đã lệch quá 25% khoảng dừng lỗ kể từ tín hiệu.');
    }
  }

  const priceScale = precision(contract.pricePrecision);
  const tick = 10n ** BigInt(SCALE - priceScale);
  const stop = aiStop ?? (long ? quote - technicalDistance : quote + technicalDistance);
  if (stop <= 0n) throw new Error('Giá SL ngoài phạm vi.');
  const rounding = (scalp !== long) ? tick - 1n : 0n;
  const stopTicks = (stop + rounding) / tick;
  const roundedStop = stopTicks * tick;
  if (aiStop !== null && (long ? roundedStop >= quote : roundedStop <= quote)) {
    throw new Error('Bỏ qua lệnh. Điểm SL do AI chọn quá gần giá hiện tại sau khi làm tròn.');
  }
  let target;
  if (scalp) {
    target = positiveUnits(signal.scalp.targetPrice, long ? 'down' : 'up');
  } else if (signal.momentum) {
    target = positiveUnits(signal.momentum.target, long ? 'down' : 'up');
  } else {
    const takeDistance = aiStop === null
      ? positiveUnits(signal.takeDistance, 'up')
      : ceilRatio(abs(quote - roundedStop) * positiveUnits(rewardRisk, 'down'), UNIT);
    target = long ? quote + takeDistance : quote - takeDistance;
  }
  if (target <= 0n) throw new Error('Giá TP ngoài phạm vi.');
  const targetRounding = signal.momentum ? (long ? 0n : tick - 1n) : rounding;
  let targetTicks = (target + targetRounding) / tick;
  let targetMethod = 'structure';
  if (signal.takeMove > 0) {
    const move = quote * decimalUnits(signal.takeMove, 'down') / UNIT;
    const limit = long ? quote + move : quote - move;
    if (limit > 0n) {
      const nearerTicks = (limit + (long ? 0n : tick - 1n)) / tick;
      const nearer = nearerTicks * tick;
      const closer = long ? quote < nearer && nearerTicks < targetTicks : quote > nearer && nearerTicks > targetTicks;
      if (closer) {
        const estimate = estimatedPayoffAt(quote, roundedStop, nearer, long);
        if (estimate.risk > 0n && estimate.reward >= estimate.risk) {
          targetTicks = nearerTicks;
          targetMethod = 'range15m';
        }
      }
    }
  }
  const low = (long ? stopTicks : targetTicks) * tick;
  const high = (long ? targetTicks : stopTicks) * tick;
  if (!(low > 0n && low < quote && quote < high)) {
    throw new Error('Không thể làm tròn SL và TP theo quy cách hợp đồng BingX.');
  }

  const { risk, reward } = estimatedPayoffAt(quote, roundedStop, targetTicks * tick, long);
  if (risk <= 0n || reward < risk) {
    throw new Error('Bỏ qua lệnh. Tỷ lệ TP/SL sau phí và trượt giá thấp hơn 1:1.');
  }
  const quantityScale = precision(contract.quantityPrecision);
  const quantityFactor = 10n ** BigInt(quantityScale);
  const quantity = notional * quantityFactor / quote;
  if (quantity * UNIT < positiveUnits(contract.tradeMinQuantity) * quantityFactor
      || quantity * quote < positiveUnits(contract.tradeMinUSDT) * quantityFactor) {
    throw new Error('Bỏ qua lệnh. Giá trị lệnh thấp hơn mức tối thiểu của hợp đồng BingX.');
  }
  return {
    state: 'awaiting',
    candleTime: signal.candleTime,
    clientId: clientId(symbol, signal.candleTime),
    side: signal.side,
    ...(scalp ? { pullbackOpenTime: signal.scalp.pullbackOpenTime } : {}),
    ...(signal.momentum ? { momentumTime: signal.momentum.confirmedAt } : {}),
    ...(signal.entryCase ? { entryCase: signal.entryCase, targetMethod } : {}),
    ...(signal.aiReason !== undefined ? { aiReason: signal.aiReason } : {}),
    quantity: fixedString(quantity, quantityScale),
    stop: fixedString(stopTicks, priceScale),
    target: fixedString(targetTicks, priceScale),
  };
}

function isProtective(order, intent, type, trigger) {
  const closeSide = intent.side === 'LONG' ? 'SELL' : 'BUY';
  const fullClose = trueFlag(order.closePosition);
  if (order.type !== type || order.side !== closeSide || order.positionSide !== 'BOTH'
      || order.workingType !== WORKING_TYPE || !['NEW', 'PENDING'].includes(order.status)
      || !(trueFlag(order.reduceOnly) || fullClose) || decimalUnits(order.stopPrice) !== decimalUnits(trigger)
      || decimalUnits(order.executedQty) !== 0n) return false;
  const quantity = decimalUnits(order.origQty);
  return quantity === decimalUnits(intent.quantity) || (fullClose && quantity === 0n);
}

function validateIntent(intent, symbol) {
  if (intent === null) return;
  if (!intent || !['awaiting', 'protected', 'complete'].includes(intent.state)
      || !['LONG', 'SHORT'].includes(intent.side) || millis(intent.candleTime) !== intent.candleTime
      || intent.clientId !== clientId(symbol, intent.candleTime)
      || (intent.pullbackOpenTime !== undefined
        && ![intent.candleTime - M5_MS, intent.candleTime - 2 * M5_MS].includes(intent.pullbackOpenTime))
      || (intent.momentumTime !== undefined && (!Number.isSafeInteger(intent.momentumTime)
        || intent.momentumTime <= 0 || intent.momentumTime % M5_MS || intent.momentumTime > intent.candleTime))
      || (intent.entryCase !== undefined && !COMBINED_CASES.includes(intent.entryCase))
      || (intent.targetMethod !== undefined && !['structure', 'range15m'].includes(intent.targetMethod))
      || (intent.entryCase === 'probability' ? (!Number.isSafeInteger(intent.probabilityExitAt)
        || intent.probabilityExitAt < intent.candleTime + PROBABILITY_HORIZON_MS
        || intent.probabilityExitAt >= intent.candleTime + M5_MS + PROBABILITY_HORIZON_MS)
        : intent.probabilityExitAt !== undefined)
      || (intent.probabilityExitReserved !== undefined
        && (intent.probabilityExitReserved !== true || !intent.probabilityPositionId))
      || (intent.probabilityPositionId !== undefined && (intent.entryCase !== 'probability'
        || typeof intent.probabilityPositionId !== 'string' || !/^[1-9]\d*$/.test(intent.probabilityPositionId)))
      || (intent.aiReason !== undefined && (!intent.aiReason || intent.aiReason !== displayReason(intent.aiReason, MAX_ENTRY_REASON_CHARS)))
      || ![intent.quantity, intent.stop, intent.target].every((value) => /^\d+(?:\.\d+)?$/.test(value))) {
    throw new Error('Tệp trạng thái lệnh BingX không hợp lệ.');
  }
  const stop = positiveUnits(intent.stop);
  const target = positiveUnits(intent.target);
  positiveUnits(intent.quantity);
  if (intent.side === 'LONG' ? stop >= target : target >= stop) {
    throw new Error('Tệp trạng thái SL và TP không hợp lệ.');
  }
}

export class ExchangeTrader {
  #store;
  #state;
  #busy = false;
  #failed = false;
  #closed = false;
  #client;
  #symbol;
  #mode;
  #notional;
  #rewardRisk;
  #maySubmit;
  #entryFilter;
  #directionFilter;
  #directionReview;
  #reviewLog;
  #reviews = new Map();
  #intrabar;
  #entryMode;
  #nextQuoteAt = 0;
  #priceFeed;
  #candleFeed;
  #onFill;
  #momentum;
  #momentumLog;
  #probabilityModel;
  #probabilityLogKey;
  #skipH4;
  #useM15Neutral;
  #rankObserver;
  #minEntryScore;
  #lastFilledLogId;
  #unmatchedHistory;

  constructor({ statePath, symbol, notional, rewardRisk, client, accountIdentity, maySubmit = () => true,
    entryFilter, directionFilter, intrabar = false, priceFeed, candleFeed, entryMode = 'strict', onFill, momentumLog, reviewLog,
    probabilityModel, skipH4 = false, useM15Neutral = false, rankObserver, minEntryScore }) {
    const hasScalp = entryMode === 'scalp' || entryMode === 'combined';
    if (!['vst', 'live'].includes(client.mode) || !SYMBOL_PATTERN.test(symbol)
        || !Number.isFinite(rewardRisk) || rewardRisk <= 0
        || typeof accountIdentity !== 'string' || !accountIdentity || typeof maySubmit !== 'function'
        || (entryFilter !== undefined && typeof entryFilter !== 'function')
        || (directionFilter !== undefined && (typeof directionFilter !== 'function' || !hasScalp))
        || (reviewLog !== undefined && typeof reviewLog !== 'function')
        || (onFill !== undefined && typeof onFill !== 'function')
        || (momentumLog !== undefined && (typeof momentumLog !== 'function' || !hasScalp))
        || (probabilityModel !== undefined && (entryMode !== 'combined' || !validProbabilityModel(probabilityModel)))
        || typeof skipH4 !== 'boolean' || (skipH4 && !intrabar)
        || typeof useM15Neutral !== 'boolean' || (useM15Neutral && entryMode !== 'combined')
        || (minEntryScore !== undefined && (entryMode !== 'combined'
          || (minEntryScore !== Infinity && (!Number.isInteger(minEntryScore) || minEntryScore < 0 || minEntryScore > 10))))
        || !ENTRY_MODES.includes(entryMode) || (entryMode !== 'strict' && (!intrabar || !entryFilter))
        || (priceFeed && (client.mode !== 'live' || !intrabar))
        || (candleFeed && (!priceFeed || entryMode !== 'combined' || typeof candleFeed.forTime !== 'function'))) {
      throw new Error('Cấu hình đặt lệnh BingX không hợp lệ.');
    }
    this.#client = client;
    this.#symbol = symbol;
    this.#mode = client.mode.toUpperCase();
    this.#notional = positiveUnits(notional);
    this.#rewardRisk = rewardRisk;
    this.#maySubmit = maySubmit;
    this.#entryFilter = entryFilter;
    this.#directionFilter = directionFilter;
    this.#reviewLog = reviewLog;
    this.#intrabar = intrabar;
    this.#entryMode = entryMode;
    this.#priceFeed = priceFeed;
    this.#candleFeed = candleFeed;
    this.#onFill = onFill;
    this.#probabilityModel = probabilityModel;
    this.#skipH4 = skipH4;
    this.#useM15Neutral = useM15Neutral;
    this.#rankObserver = client.mode === 'live' && entryMode === 'combined' && symbol === 'BTC-USDT'
      ? rankObserver : undefined;
    this.#minEntryScore = minEntryScore;
    if (momentumLog || entryMode === 'combined') {
      this.#momentumLog = momentumLog ?? (() => {});
      this.#momentum = new MomentumShadow({ log: this.#momentumLog, trade: entryMode === 'combined',
        netRatio: ({ entry, stop, target, long }) => {
        const { risk, reward } = estimatedPayoffAt(positiveUnits(entry, 'nearest'),
          positiveUnits(stop, 'nearest'), positiveUnits(target, 'nearest'), long);
        return risk > 0n ? Number(reward) / Number(risk) : null;
      } });
    }
    this.#store = new StateFile(statePath);

    const metadata = { version: 1, mode: client.mode, symbol, accountHash: hash(accountIdentity) };
    try {
      const stored = this.#store.read();
      if (stored === null) {
        this.#state = { ...metadata, intent: null };
        this.#store.write(this.#state);
      } else {
        if (Object.entries(metadata).some(([key, value]) => stored[key] !== value)) {
          throw new Error('Tệp trạng thái thuộc chế độ, hợp đồng hoặc API key khác.');
        }
        validateIntent(stored.intent, symbol);
        if (stored.lastMomentumTime !== undefined && (!Number.isSafeInteger(stored.lastMomentumTime)
            || stored.lastMomentumTime <= 0 || stored.lastMomentumTime % M5_MS
            || !stored.intent || stored.lastMomentumTime > stored.intent.candleTime)) {
          throw new Error('Tệp trạng thái breakout BingX không hợp lệ.');
        }
        this.#state = stored;
      }
    } catch (error) {
      this.#store.close();
      throw error;
    }
  }

  close() {
    if (this.#busy) throw new Error('Chờ hoàn tất vòng xử lý trước khi đóng trạng thái lệnh.');
    if (!this.#closed) this.#store.close();
    this.#closed = true;
  }

  get canScanFast() {
    return !this.#state.intent || this.#state.intent.state === 'complete';
  }

  cycle() {
    return this.#runCycle(() => this.#cycle());
  }

  testVstFill(side) {
    if (this.#mode !== 'VST' || !['LONG', 'SHORT'].includes(side)) {
      throw new Error('Lệnh thử chỉ hỗ trợ BingX VST với hướng LONG hoặc SHORT.');
    }
    return this.#runCycle(async () => {
      const message = await this.#testVstFill(side);
      return { message, confirmed: this.#state.intent?.state === 'protected' };
    });
  }

  async #runCycle(run) {
    if (this.#busy || this.#failed || this.#closed) throw new Error('Trạng thái lệnh hiện không khả dụng.');
    this.#busy = true;
    try {
      return await run();
    } finally {
      this.#busy = false;
    }
  }

  async #testVstFill(side) {
    const previous = this.#state.intent;
    if (previous && previous.state !== 'complete') return this.#reconcile(previous);
    if (!this.#maySubmit()) return 'Đã dừng trước khi thử lệnh VST.';
    await this.#client.syncClock();
    await this.#checkFlatAccount();
    const contract = await this.#contract();
    const quote = await this.#quote();
    const candleTime = quote.timestamp - quote.timestamp % M5_MS;
    if (previous && candleTime <= previous.candleTime) return 'Nến M5 này đã được xử lý trong VST.';
    const stopDistance = quote.price * 0.012;
    const signal = { side, candleTime, observedAt: quote.timestamp, stopDistance, takeDistance: 1.5 * stopDistance };
    const intent = plan(this.#symbol, quote.price, signal, quote.units, this.#notional, 1.5, contract);
    return this.#submit(intent, signal, quote.timestamp);
  }

  #save(intent) {
    const updated = { ...this.#state, intent,
      ...(intent.momentumTime !== undefined ? { lastMomentumTime: intent.momentumTime } : {}) };
    try {
      this.#store.write(updated);
      this.#state = updated;
    } catch (error) {
      this.#failed = true;
      throw error;
    }
  }

  async #orders() {
    const raw = await this.#client.signedGet(`${SWAP}/trade/openOrders`, { symbol: this.#symbol });
    const orders = rows(raw, 'orders');
    if (orders.some((order) => order.symbol !== this.#symbol)) {
      throw new Error('Danh sách lệnh chứa mã hợp đồng không khớp.');
    }
    return orders;
  }

  async #positions() {
    const raw = await this.#client.signedGet(`${SWAP}/user/positions`, { symbol: this.#symbol });
    const positions = rows(raw, 'positions');
    if (positions.some((position) => position.symbol !== this.#symbol)) {
      throw new Error('Danh sách vị thế chứa mã hợp đồng không khớp.');
    }
    return positions.filter((position) => decimalUnits(position.positionAmt) !== 0n);
  }

  async #checkOneWay() {
    const { dualSidePosition } = payloadObject(await this.#client.signedGet(POSITION_MODE));
    if (dualSidePosition !== false && dualSidePosition !== 'false') {
      throw new Error('Chế độ One-way chưa được xác nhận.');
    }
  }

  async #checkFlatAccount() {
    await this.#checkOneWay();
    if ((await this.#orders()).length) throw new Error(`${this.#symbol} đang có lệnh mở. Bot chưa gửi thêm lệnh.`);
    if ((await this.#positions()).length) throw new Error(`${this.#symbol} đang có vị thế. Bot chờ vị thế đóng.`);
  }

  async #contract() {
    const raw = await this.#client.publicGet(`${SWAP}/quote/contracts`, { symbol: this.#symbol });
    const matches = rows(raw).filter((item) => item.symbol === this.#symbol);
    if (matches.length !== 1) throw new Error('Không xác nhận được quy cách hợp đồng BingX.');
    const [contract] = matches;
    if (contract.currency !== 'USDT' || ![1, '1'].includes(contract.status)
        || !trueFlag(contract.apiStateOpen) || !trueFlag(contract.apiStateClose)) {
      throw new Error('Chưa xác nhận hợp đồng đang mở và cho phép đóng vị thế qua API.');
    }
    return contract;
  }

  async #quote(book = false) {
    const wait = this.#nextQuoteAt - performance.now();
    if (wait > 0) await pause(Math.ceil(wait));
    let raw;
    try {
      raw = await this.#client.publicGet(book ? BOOK_TICKER : TICKER, { symbol: this.#symbol });
    } finally {
      this.#nextQuoteAt = performance.now() + QUOTE_SPACING_MS;
    }
    const matches = (Array.isArray(raw) ? rows(raw) : [payloadObject(raw, book ? 'book_ticker' : undefined)])
      .filter((ticker) => ticker.symbol === this.#symbol);
    if (matches.length !== 1) throw new Error('Không xác nhận được báo giá BingX.');
    const [quote] = matches;
    const timestamp = millis(quote.time);
    if (!currentQuote(this.#client.now(), timestamp)) throw new Error('Báo giá BingX đã cũ.');
    if (book) {
      const bidUnits = positiveUnits(quote.bid_price);
      const askUnits = positiveUnits(quote.ask_price);
      if (bidUnits > askUnits) throw new Error('Bid/ask BingX bị đảo chiều.');
      return { timestamp, bid: Number(quote.bid_price), ask: Number(quote.ask_price), bidUnits, askUnits };
    }
    const units = positiveUnits(quote.price);
    return { timestamp, price: Number(quote.price), units };
  }

  #entryQuote() {
    const streamed = this.#priceFeed?.latest;
    if (streamed && currentQuote(this.#client.now(), streamed.timestamp)) return streamed;
    return this.#quote();
  }

  #scanBook() {
    const quote = this.#priceFeed?.latest;
    if (quote?.bid > 0 && quote.ask >= quote.bid) {
      const age = this.#client.now() - quote.timestamp;
      if (age >= -1_000 && age <= STREAM_BOOK_AGE_MS) {
        const bidUnits = positiveUnits(quote.bid, 'nearest');
        const askUnits = positiveUnits(quote.ask, 'nearest');
        return { timestamp: quote.timestamp, bid: quote.bid, ask: quote.ask, bidUnits, askUnits };
      }
    }
    return this.#quote(true);
  }

  async #reconcile(intent) {
    try {
      return await this.#verifyOrder(intent);
    } catch (error) {
      throw new Error(`Chưa đối soát được lệnh ${this.#mode} ${intent.clientId}. ${error.message}`);
    }
  }

  async #findOrder(intent) {
    const params = { symbol: this.#symbol, clientOrderId: intent.clientId };
    try {
      return payloadObject(await this.#client.signedGet(ORDER, params), 'order');
    } catch (error) {
      if (!(error instanceof BingXError) || error.apiCode !== 109421) throw error;
      const now = this.#client.now();
      const recent = this.#unmatchedHistory;
      if (recent?.clientId === intent.clientId && now - recent.at < HISTORY_RETRY_MS) {
        throw new Error(recent.message, { cause: error });
      }

      const startTime = intent.candleTime;
      const endTime = Math.min(now, orderRequestDeadline(intent));
      let orders;
      try {
        orders = rows(await this.#client.signedGet(ORDER_HISTORY, { symbol: this.#symbol, startTime, endTime, limit: 500 }), 'orders');
      } catch (historyError) {
        const message = `BingX 109421. Không đọc được lịch sử lệnh. ${historyError.message}`;
        this.#unmatchedHistory = { clientId: intent.clientId, at: now, message };
        throw new Error(message, { cause: historyError });
      }
      const matches = orders.filter(order => order.clientOrderId === intent.clientId);
      if (matches.length === 1) {
        this.#unmatchedHistory = undefined;
        this.#writeReview('ORDER_HISTORY_FOUND', `${this.#mode} ${this.#symbol} ${intent.clientId}`,
          `Tìm thấy mã lệnh trong lịch sử · ${displayReason(matches[0].status)}.`);
        return matches[0];
      }
      const message = matches.length === 0
        ? 'BingX 109421. Chưa tìm thấy đúng mã lệnh trong lịch sử.'
        : 'BingX 109421. Lịch sử trả nhiều bản ghi cùng mã lệnh. Bot tiếp tục đối soát.';
      this.#unmatchedHistory = { clientId: intent.clientId, at: now, message };
      if (matches.length === 0) return null;
      throw new Error(message, { cause: error });
    }
  }

  async #releaseUnlistedOrder(intent) {
    const missing = this.#unmatchedHistory.message;
    if (this.#client.now() < orderRequestDeadline(intent) || intent.probabilityExitReserved) {
      throw new Error(`${missing} Bot tiếp tục đối soát yêu cầu đang chờ.`);
    }
    try {
      await this.#checkFlatAccount();
      await pause(FLAT_RECHECK_MS);
      await this.#checkFlatAccount();
    } catch (error) {
      throw new Error(`${missing} ${error.message}`, { cause: error });
    }
    this.#save({ ...intent, state: 'complete' });
    this.#unmatchedHistory = undefined;
    const label = `${this.#mode} ${this.#symbol} ${intent.clientId}`;
    const detail = 'Lịch sử chưa có mã lệnh. BingX xác nhận hai lần không có vị thế hoặc lệnh mở. Bot tiếp tục quét tín hiệu mới.';
    this.#writeReview('ORDER_RESUMED_FLAT', label, detail);
    return `[ORDER_RESUMED_FLAT] ${label} · ${detail}`;
  }

  async #verifyOrder(intent) {
    const order = await this.#findOrder(intent);
    if (order === null) return this.#releaseUnlistedOrder(intent);
    const expected = orderParams(intent, this.#symbol);
    const quantity = positiveUnits(intent.quantity);
    if (['symbol', 'clientOrderId', 'side', 'positionSide', 'type'].some((field) => order[field] !== expected[field])
        || decimalUnits(order.origQty) !== quantity) {
      throw new Error('Chi tiết lệnh mở không khớp.');
    }
    const executed = decimalUnits(order.executedQty);
    if (order.status === 'FILLED' && executed === quantity && this.#lastFilledLogId !== intent.clientId) {
      this.#lastFilledLogId = intent.clientId;
      this.#writeReview('ORDER_FILLED', `${this.#mode} ${this.#symbol} ${intent.clientId}`,
        `Hướng ${intent.side} · Đã khớp ${intent.quantity} · Giá ${displayReason(String(order.avgPrice))}.`);
    }
    let reconciled;
    try {
      reconciled = await this.#verifyProtection(intent, order, executed, quantity);
    } finally {
      if (this.#onFill && intent.state === 'awaiting' && order.status === 'FILLED' && executed === quantity) {
        this.#onFill({
          id: `${this.#state.accountHash}:${intent.clientId}`, clientId: intent.clientId,
          symbol: this.#symbol, mode: this.#mode, side: intent.side,
          entry: order.avgPrice, quantity: intent.quantity, stop: intent.stop, target: intent.target,
          ...(intent.aiReason !== undefined ? { aiReason: intent.aiReason } : {}),
          protectionConfirmed: reconciled?.protectionConfirmed === true,
        });
      }
    }
    if (reconciled.protectionConfirmed && (intent.state === 'awaiting'
        || (reconciled.probabilityPositionId && !intent.probabilityPositionId))) {
      this.#save({ ...intent, state: 'protected',
        ...(reconciled.probabilityPositionId ? { probabilityPositionId: reconciled.probabilityPositionId } : {}) });
    }
    return reconciled.message;
  }

  async #verifyProtection(intent, order, executed, quantity) {
    const orders = await this.#orders();
    const positions = await this.#positions();
    const filled = order.status === 'FILLED' && executed === quantity;
    if (!orders.length && !positions.length) {
      if (['CANCELLED', 'FAILED'].includes(order.status) && executed === 0n) {
        this.#save({ ...intent, state: 'complete' });
        return { message: `Lệnh ${this.#mode} ${intent.clientId} kết thúc mà không khớp.` };
      }
      if (filled) {
        if (intent.state === 'awaiting') {
          // The position can close before we ever observe both protective orders.
          // Recheck in case the position or its orders have not appeared yet.
          await pause(FLAT_RECHECK_MS);
          await this.#checkFlatAccount();
        }
        this.#save({ ...intent, state: 'complete' });
        return { message: `Vị thế ${this.#mode} ${intent.clientId} đã đóng.` };
      }
    }

    if (filled && !positions.length && orders.length) {
      throw new Error(`${this.#symbol} không còn vị thế nhưng vẫn có lệnh đang mở. Bot chờ đối soát trước khi vào lệnh mới.`);
    }
    if (!filled || positions.length !== 1) {
      throw new Error('Chưa xác nhận lệnh khớp đủ và đúng một vị thế.');
    }
    const [position] = positions;
    const fill = positiveUnits(order.avgPrice);
    const stop = positiveUnits(intent.stop);
    const target = positiveUnits(intent.target);
    const protectedFill = intent.side === 'LONG' ? stop < fill && fill < target : target < fill && fill < stop;
    const remaining = abs(decimalUnits(position.positionAmt));
    if (position.positionSide !== intent.side || remaining > executed
        || (!intent.probabilityExitReserved && remaining !== executed)
        || positiveUnits(position.avgPrice) !== fill || !protectedFill) {
      throw new Error('Vị thế hoặc giá khớp không khớp với lệnh đã lưu.');
    }

    const probabilityPositionId = intent.probabilityExitAt === undefined ? undefined
      : orderIdentity({ orderId: position.positionId });
    if (intent.probabilityPositionId && intent.probabilityPositionId !== probabilityPositionId) {
      throw new Error('Mã vị thế hiện tại khác mã đã xác nhận của nhánh probability.');
    }
    if (intent.probabilityPositionId && this.#client.now() >= intent.probabilityExitAt) {
      return { message: await this.#finishProbabilityPosition(intent, position) };
    }

    const ids = orders.map(orderIdentity);
    if (orders.length !== 2 || !ids.every(Boolean) || new Set(ids).size !== 2
        || !orders.some((protective) => isProtective(protective, intent, 'STOP_MARKET', intent.stop))
        || !orders.some((protective) => isProtective(protective, intent, 'TAKE_PROFIT_MARKET', intent.target))) {
      throw new Error('Chưa xác nhận đủ SL và TP giảm vị thế.');
    }
    const message = intent.probabilityExitAt !== undefined && !probabilityPositionId
      && this.#client.now() >= intent.probabilityExitAt
      ? '[PROBABILITY_TIME_WAIT] BingX chưa trả mã vị thế để xác nhận lệnh đóng.'
      : `Vị thế ${this.#mode} ${intent.clientId} đang mở và đã xác nhận SL/TP.`;
    return { message,
      protectionConfirmed: true, probabilityPositionId };
  }

  async #finishProbabilityPosition(intent, position) {
    const clientOrderId = `exit-${hash(intent.clientId).slice(0, 32)}`;
    const params = {
      symbol: this.#symbol, clientOrderId, side: intent.side === 'LONG' ? 'SELL' : 'BUY',
      positionSide: 'BOTH', type: 'MARKET', reduceOnly: 'true', quantity: intent.quantity,
    };
    if (intent.probabilityExitReserved) {
      try {
        const result = payloadObject(await this.#client.signedGet(ORDER, { symbol: this.#symbol, clientOrderId }), 'order');
        if (result.clientOrderId !== clientOrderId || result.symbol !== this.#symbol || result.side !== params.side
            || result.positionSide !== 'BOTH') throw new Error('Chi tiết lệnh đóng không khớp.');
        return `[PROBABILITY_TIME_WAIT] Lệnh đóng ${clientOrderId} · ${displayReason(result.status)}. Đang đối soát vị thế.`;
      } catch (error) {
        return `[PROBABILITY_TIME_WAIT] Chưa xác nhận lệnh đóng ${clientOrderId}. ${error.message}`;
      }
    }
    await this.#checkOneWay();
    const latest = await this.#positions();
    if (latest.length !== 1 || orderIdentity({ orderId: latest[0].positionId }) !== intent.probabilityPositionId
        || latest[0].positionSide !== position.positionSide
        || decimalUnits(latest[0].positionAmt) !== decimalUnits(position.positionAmt)
        || positiveUnits(latest[0].avgPrice) !== positiveUnits(position.avgPrice)) {
      return '[PROBABILITY_TIME_WAIT] Vị thế thay đổi trong lúc đối soát.';
    }
    if (!this.#maySubmit()) return '[PROBABILITY_TIME_WAIT] Worker đang dừng.';
    this.#save({ ...intent, probabilityExitReserved: true });
    this.#writeReview('PROBABILITY_TIME_EXIT', `${this.#mode} ${this.#symbol}`, `${intent.clientId} · ${clientOrderId}`);
    try {
      await this.#client.signedPost(ORDER, params);
    } catch (error) {
      return `[PROBABILITY_TIME_WAIT] Đang đối soát lệnh đóng ${clientOrderId}. ${error.message}`;
    }
    return `[PROBABILITY_TIME_EXIT] Đã gửi lệnh giảm vị thế ${clientOrderId}.`;
  }

  async #cycle() {
    const previous = this.#state.intent;
    if (previous && previous.state !== 'complete') return this.#reconcile(previous);
    if (this.#minEntryScore === Infinity) return '[AI_SCORE_CONFIG] BINGX_AI_MIN_SCORE cần là số nguyên từ 0 đến 10. Bot tạm dừng vào lệnh mới.';

    const scalp = this.#entryMode === 'scalp';
    const combined = this.#entryMode === 'combined';
    const withBook = scalp || combined;
    let snapshot, quote;
    try {
      if (this.#candleFeed) {
        if (!this.#candleFeed.latest) return this.#candleFeed.forTime().message;
      } else {
        snapshot = await this.#client.snapshot(this.#symbol, {
          includeM5: this.#intrabar, reuseClock: Boolean(this.#priceFeed),
          ...(withBook ? { includeM1: true } : {}), ...(this.#skipH4 ? { includeH4: false } : {}),
        });
      }
      if (withBook) quote = await this.#scanBook();
      else if (this.#intrabar) quote = await this.#entryQuote();
      if (this.#candleFeed) {
        const context = this.#candleFeed.forTime(quote.timestamp);
        if (!context.snapshot) return context.message;
        snapshot = context.snapshot;
      }
    } catch (error) {
      if (!(error instanceof BingXError)) throw error;
      if (error.missingClosedInterval) return `[MARKET_SYNC] ${this.#symbol} ${error.message}`;
      const throttled = error.apiCode === 100410 || error.httpStatus === 429;
      const reason = throttled
        ? 'BingX giới hạn lượt truy vấn dữ liệu. Bot sẽ chờ rồi thử lại.'
        : error.message;
      const code = throttled ? 'MARKET_RATE_LIMIT' : 'MARKET_DATA';
      throw new Error(`[${code}] ${this.#symbol} chưa xét điểm vào. ${reason}`, { cause: error });
    }
    if (combined) return this.#combinedCycle(snapshot, quote);
    if (scalp) {
      try { this.#momentum?.observe(snapshot, quote); } catch {
        this.#momentumLog('[MOMENTUM_ERROR] Không tính được tín hiệu quan sát từ dữ liệu hiện tại.');
      }
      let sideOverride;
      if (this.#directionFilter) {
        const bias = await this.#selectDirection(snapshot, quote);
        if (bias.message) return bias.message;
        if (bias.fresh) quote = await this.#scanBook();
        if (quote.timestamp < bias.candleTime || this.#client.now() >= bias.candleTime + M15_MS
            || quote.timestamp >= bias.candleTime + M15_MS) {
          return '[AI_DIRECTION_EXPIRED] Đã sang nến M15 mới trước khi xét điểm vào.';
        }
        sideOverride = bias.direction;
      }
      return this.#scalpCycle(snapshot, quote, sideOverride);
    }
    const assessment = this.#intrabar ? inspectM5(snapshot, quote, this.#rewardRisk, this.#entryMode) : null;
    return this.#indicatorCycle(snapshot, assessment, this.#entryMode);
  }

  async #combinedCycle(snapshot, quote) {
    const initialQuote = quote;
    const firstIssue = combinedMarketIssue(snapshot, quote);
    if (firstIssue?.startsWith('[MARKET_SYNC]')) return firstIssue;
    let sideOverride;
    let directionMessage;
    if (this.#directionFilter) {
      const bias = await this.#selectDirection(snapshot, quote);
      directionMessage = bias.direction === 'WAIT' ? undefined : bias.message;
      if (!directionMessage && bias.fresh && bias.direction !== 'WAIT') quote = await this.#scanBook();
      if (!directionMessage && (quote.timestamp < bias.candleTime || this.#client.now() >= bias.candleTime + M15_MS
          || quote.timestamp >= bias.candleTime + M15_MS)) {
        directionMessage = '[AI_DIRECTION_EXPIRED] Đã sang nến M15 mới trước khi xét scalp.';
      }
      if (!directionMessage && bias.direction !== 'WAIT') sideOverride = bias.direction;
    }
    if (!currentQuote(this.#client.now(), quote.timestamp)) quote = await this.#scanBook();
    const momentum = this.#momentum.observe(snapshot, quote);
    const marketIssue = quote === initialQuote ? firstIssue : combinedMarketIssue(snapshot, quote);
    if (marketIssue) return marketIssue;

    const scalp = directionMessage ? null : inspectScalp(snapshot, quote, sideOverride, false);
    const useProbability = this.#probabilityModel?.symbol === this.#symbol;
    const h1Scalp = this.#directionFilter && (useProbability || this.#useM15Neutral)
      ? inspectScalp(snapshot, quote, undefined, false) : scalp;
    const current = midpoint(quote);
    const strict = inspectM5(snapshot, current, this.#rewardRisk, 'strict');
    const early = inspectM5(snapshot, current, this.#rewardRisk, 'early');
    const previous = this.#state.intent;
    const ready = [];
    if (useProbability) {
      if (h1Scalp?.triggered) {
        const { signal } = h1Scalp;
        const result = this.#scoreProbability(signal, quote);
        const logKey = `${signal.candleTime}:${signal.side}:${result.reason}`;
        if (logKey !== this.#probabilityLogKey) {
          this.#probabilityLogKey = logKey;
          this.#writeReview('PROBABILITY_SCORE', `${this.#mode} ${this.#symbol} ${signal.side}`, formatProbability(result));
        }
        if (result.eligible) {
          ready.push({ name: 'probability', signal, run: () => this.#scalpCycle(snapshot, quote, undefined, 'probability') });
        }
      }
    }
    if (scalp?.triggered) {
      ready.push({ name: 'scalp', signal: scalp.signal, run: () => this.#scalpCycle(snapshot, quote, sideOverride) });
    }
    if (momentum && momentum.confirmedAt > (this.#state.lastMomentumTime ?? 0)) {
      const signal = {
        side: momentum.side, candleTime: quote.timestamp - quote.timestamp % M5_MS,
        observedAt: quote.timestamp, referencePrice: momentum.entry,
        stopDistance: Math.abs(momentum.entry - momentum.stop),
        takeDistance: Math.abs(momentum.target - momentum.entry), momentum,
      };
      ready.push({ name: 'momentum', signal, run: () => this.#indicatorCycle(snapshot, { signal }, 'momentum') });
    }
    for (const [name, assessment] of [['strict', strict], ['early', early]]) {
      if (assessment.signal) {
        ready.push({ name, signal: assessment.signal, run: () => this.#indicatorCycle(snapshot, assessment, name) });
      }
    }
    const readyNow = signal => (!previous || signal.candleTime > previous.candleTime)
      && currentSignal(this.#client.now(), signal);
    const candidates = ready.filter(({ signal }) => readyNow(signal));
    if (new Set(candidates.map(({ signal }) => signal.side)).size > 1) {
      return `[COMBINED_CONFLICT] Tín hiệu ngược hướng. ${candidates.map(({ name, signal }) => `${name} ${signal.side}`).join(' · ')}`;
    }
    let neutralStatus;
    if (this.#useM15Neutral) {
      const neutral = inspectM15Neutral(snapshot, quote, h1Scalp, false);
      neutralStatus = neutral.code ?? 'WAIT_M1';
      if (neutral.triggered) {
        const { signal } = neutral;
        if (!readyNow(signal)) neutralStatus = 'DUPLICATE_OR_EXPIRED';
        else if (candidates.length && candidates[0].signal.side !== signal.side) neutralStatus = 'OPPOSITE';
        else {
          neutralStatus = 'READY';
          candidates.push({ name: 'm15_neutral', signal,
            run: () => this.#scalpCycle(snapshot, quote, undefined, 'm15_neutral') });
        }
      }
    }
    const decisions = [];
    for (const { name, run } of candidates) {
      const result = await run();
      if (this.#state.intent !== previous) return `[COMBINED_${name.toUpperCase()}] ${result}`;
      decisions.push(`${name} ${result}`);
    }
    const scalpWait = scalp && !scalp.triggered ? await this.#scalpCycle(snapshot, quote, sideOverride) : null;
    if (scalp?.signal && scalpWait) decisions.push(`scalp ${scalpWait}`);
    const base = decisions.length ? `[COMBINED_WAIT] ${decisions.join(' · ')}`
      : `[COMBINED_SCAN] scalp ${directionMessage ?? scalp?.code ?? 'WAIT'} · momentum ${momentum ? 'READY' : 'WAIT'} · strict ${strict.code ?? 'READY'} · early ${early.code ?? 'READY'}`;
    return neutralStatus && neutralStatus !== 'READY' ? `${base} · m15_neutral ${neutralStatus}` : base;
  }

  async #indicatorCycle(snapshot, assessment, entryMode) {
    const previous = this.#state.intent;
    const { h4, h1, m15 } = snapshot;
    if (assessment?.reason) return `[${assessment.code}] ${this.#symbol} ${assessment.reason}`;
    let signal = assessment ? assessment.signal : evaluate(h4, h1, m15, this.#rewardRisk);
    if (!signal) return `${this.#symbol} chưa có tín hiệu ${this.#mode}.`;
    if (this.#entryMode === 'combined') {
      signal = { ...signal, entryCase: entryMode, takeMove: favorableMove(snapshot, signal.side, signal.observedAt) };
    }
    if (previous && signal.candleTime <= previous.candleTime) {
      return `${this.#symbol} đã xử lý tín hiệu của nến này.`;
    }
    if (!currentSignal(this.#client.now(), signal)) return `${this.#symbol} tín hiệu đã hết hạn.`;

    const fingerprint = this.#entryFilter ? reviewFingerprint(snapshot, signal) : null;
    let review;
    const cached = this.#reviews.get(entryMode);
    if (fingerprint && cached && signal.candleTime <= cached.candleTime) {
      if (cached.fingerprint !== fingerprint) {
        return 'Tín hiệu đã thay đổi sau khi AI kiểm tra nến. Bỏ qua tín hiệu.';
      }
      review = cached;
      if (!review.approved) return review.message;
      if (!currentSignal(this.#client.now(), review.signal)) return `${this.#symbol} tín hiệu AI đã hết hạn.`;
    }
    await this.#checkFlatAccount();
    const contract = await this.#contract();
    const referencePrice = signal.referencePrice ?? m15.at(-1).close;
    if (!this.#entryFilter) return this.#enter(signal, referencePrice, contract, snapshot, entryMode);
    if (!this.#maySubmit()) return 'Đã dừng trước khi kiểm tra tín hiệu bằng AI.';
    if (!currentSignal(this.#client.now(), signal)) return `${this.#symbol} tín hiệu đã hết hạn.`;

    const reviewedThisCycle = !review;
    review ??= await this.#reviewEntry(snapshot, signal, fingerprint, entryMode);
    if (rankReviewCodes.has(review.code)) this.#observeRank(snapshot, signal, entryMode, review.code, review.message, contract);
    if (!review.approved) return review.message;
    try {
      if (!this.#maySubmit()) return `${review.message} Đã dừng trước khi ghi nhận lệnh BingX.`;
      if (!currentSignal(this.#client.now(), review.signal)) {
        return `${review.message} Tín hiệu đã hết hạn sau khi kiểm tra bằng AI.`;
      }
      if (reviewedThisCycle) await this.#checkFlatAccount();
      return `${review.message} ${await this.#enter(
        review.signal, review.signal.referencePrice ?? referencePrice, contract, snapshot, entryMode,
      )}`;
    } catch (error) {
      throw new Error(`${review.message} ${error.message}`, { cause: error });
    }
  }

  async #selectDirection(snapshot, quote) {
    const now = this.#client.now();
    const candleTime = quote.timestamp - quote.timestamp % M15_MS;
    if (now < candleTime || now >= candleTime + M15_MS) return { message: '[AI_DIRECTION_EXPIRED] Chờ báo giá của nến M15 hiện tại.' };
    const cached = this.#directionReview;
    if (cached?.candleTime === candleTime && (cached.direction || now < cached.retryAt)) return cached;
    if (!this.#maySubmit()) return { message: '[AI_DIRECTION_WAIT] Bot đã dừng trước khi chọn hướng.' };
    if (snapshot.m15?.at(-1)?.openTime !== candleTime - M15_MS || (snapshot.m5?.at(-1)?.openTime ?? 0) < candleTime - M5_MS) {
      return { message: '[AI_DIRECTION_HISTORY] Đang chờ nến M15 và M5 đã đóng để AI chọn hướng.' };
    }
    const label = `${this.#mode} ${this.#symbol} · nến ${new Date(candleTime).toISOString()}`;
    try {
      const result = await this.#directionFilter({ symbol: this.#symbol, snapshot, candleTime }, {
        onRequest: () => this.#writeReview('AI_DIRECTION_REQUEST', label, 'Bắt đầu gửi dữ liệu để OpenAI chọn hướng.'),
      });
      const reason = displayReason(result?.reason);
      if (!['LONG', 'SHORT', 'WAIT'].includes(result?.direction) || !reason) {
        throw new OpenAIAnalysisError('OpenAI trả hướng hoặc lý do không hợp lệ.');
      }
      if (this.#client.now() >= candleTime + M15_MS) {
        return { message: '[AI_DIRECTION_EXPIRED] Phản hồi về sau khi đã sang nến M15 mới.' };
      }
      const { direction } = result;
      const code = `AI_DIRECTION_${direction}`;
      this.#directionReview = { candleTime, direction, reason,
        ...(direction === 'WAIT' ? { message: `[${code}] ${label} · ${reason}` } : {}) };
      this.#writeReview(code, label, direction === 'WAIT' && this.#entryMode === 'combined'
        ? `${reason} · Scalp tiếp tục xét hướng H1 khi có tín hiệu hợp lệ.` : reason);
      return { ...this.#directionReview, fresh: true };
    } catch (error) {
      const detail = error instanceof OpenAIAnalysisError ? displayReason(error.message) : 'Không nhận được kết quả chọn hướng.';
      this.#directionReview = { candleTime, retryAt: this.#client.now() + DIRECTION_RETRY_MS,
        message: `[AI_DIRECTION_ERROR] ${label} · ${detail} Bot chờ thử lại.` };
      return this.#directionReview;
    }
  }

  #scoreProbability(signal, quote, stop = signal.scalp.stopPrices.at(-1), target = signal.scalp.targetPrice) {
    return assessProbability(this.#probabilityModel, { symbol: this.#symbol, side: signal.side,
      now: this.#client.now(), bid: quote.bid, ask: quote.ask, stop, target, atr: signal.indicators.atr14M5 });
  }

  async #scalpCycle(snapshot, quote, sideOverride, entryCase = 'scalp') {
    const inspect = book => entryCase === 'm15_neutral' ? inspectM15Neutral(snapshot, book, undefined, false)
      : inspectScalp(snapshot, book, sideOverride, false);
    const assessment = inspect(quote);
    if (assessment.reason) {
      const review = this.#reviews.get(entryCase);
      if (review && review.candleTime === quote.timestamp - quote.timestamp % M5_MS
          && assessment.code === 'SCALP_INVALIDATED') {
        this.#reviews.set(entryCase, { ...review, approved: false, code: 'SCALP_INVALIDATED',
          message: `[${assessment.code}] ${assessment.reason}` });
      }
      return `[${assessment.code}] ${this.#symbol} ${assessment.reason}`;
    }

    let { triggered, signal } = assessment;
    if (this.#entryMode === 'combined') {
      signal = { ...signal, entryCase,
        ...(entryCase !== 'probability' ? { takeMove: favorableMove(snapshot, signal.side, signal.observedAt) } : {}) };
    }
    const fingerprint = scalpFingerprint(signal);
    const previous = this.#state.intent;
    if (previous && signal.candleTime <= previous.candleTime) {
      return '[SCALP_DUPLICATE] Bot đã xử lý tín hiệu của nến M5 này.';
    }
    if (previous?.side === signal.side && previous.pullbackOpenTime === signal.scalp.pullbackOpenTime) {
      return '[SCALP_DUPLICATE] Bot đã xử lý nhịp hồi này ở nến M5 trước.';
    }
    if (!this.#maySubmit() || !currentSignal(this.#client.now(), signal)) return '[SCALP_EXPIRED] Tín hiệu đã hết hạn hoặc bot đã dừng.';

    const cached = this.#reviews.get(entryCase);
    let review = cached?.candleTime === signal.candleTime ? cached : null;
    if (review && review.fingerprint !== fingerprint) return '[SCALP_CHANGED] Cấu trúc đã thay đổi sau khi AI xem xét.';
    const renewAtTrigger = triggered && review?.beforeTrigger && review.code !== 'SCALP_INVALIDATED'
      && (!review.approved || !currentSignal(this.#client.now(), review.signal));
    if (renewAtTrigger) review = null;
    let contract;
    if (!review) {
      await this.#checkFlatAccount();
      contract = await this.#contract();
      if (!currentQuote(this.#client.now(), quote.timestamp)) {
        const fresh = await this.#scanBook();
        const refreshed = inspect(fresh);
        if (!refreshed.signal || scalpFingerprint(refreshed.signal) !== fingerprint || (renewAtTrigger && !refreshed.triggered)) {
          return `[SCALP_RECHECK] ${refreshed.reason ?? 'Điểm kích hoạt hoặc cấu trúc đã thay đổi trước khi gọi AI.'}`;
        }
        quote = fresh;
        triggered = refreshed.triggered;
        signal = { ...signal, ...refreshed.signal };
      }
      const spread = quote.askUnits - quote.bidUnits;
      const long = signal.side === 'LONG';
      const trigger = positiveUnits(signal.scalp.triggerPrice, long ? 'up' : 'down');
      const estimatedEntry = long
        ? (triggered ? quote.askUnits : trigger + spread)
        : (triggered ? quote.bidUnits : trigger - spread);
      const stopChoices = entryCase === 'scalp' ? signal.scalp.stopPrices : [signal.scalp.stopPrices.at(-1)];
      const allowedStops = stopChoices.filter(aiStopPrice => {
        try {
          plan(this.#symbol, signal.referencePrice, { ...signal, aiStopPrice }, estimatedEntry,
            this.#notional, this.#rewardRisk, contract);
          return true;
        } catch (error) {
          if (!/Tỷ lệ TP\/SL|Không thể làm tròn SL và TP/.test(error.message)) throw error;
          return false;
        }
      });
      if (!allowedStops.length) return '[SCALP_COST] Khoảng tới vùng cản không đủ tỷ lệ TP/SL 1:1 sau phí và trượt giá.';
      const now = this.#client.now();
      if (!this.#maySubmit() || !currentSignal(now, signal) || !currentQuote(now, quote.timestamp)) {
        return '[SCALP_EXPIRED] Tín hiệu hoặc báo giá đã hết hạn trước khi gọi AI.';
      }
      if (renewAtTrigger) this.#writeReview('SCALP_REVIEW_TRIGGER', `${this.#mode} ${this.#symbol} ${signal.side}`,
        'Đã chạm mốc. Xét lại quyết định AI lấy trước kích hoạt.');
      review = await this.#reviewEntry(snapshot, { ...signal, allowedStops }, fingerprint, entryCase, !triggered);
      if (this.#rankObserver && rankReviewCodes.has(review.code)) review.shadowContract = contract;
    }

    if (review.fingerprint !== fingerprint) return '[SCALP_CHANGED] Cấu trúc đã thay đổi sau khi AI xem xét.';
    if (triggered && rankReviewCodes.has(review.code)) {
      this.#observeRank(snapshot, review.signal, entryCase, review.code, review.message, review.shadowContract, sideOverride);
    }
    if (!review.approved) return `[SCALP_AI] ${review.message}`;
    if (!currentSignal(this.#client.now(), review.signal)) return '[SCALP_EXPIRED] Phê duyệt AI đã hết hạn.';
    if (!triggered) return `[SCALP_ARMED] ${review.message} Chờ giá kích hoạt M1 ở ${signal.scalp.triggerPrice}.`;

    await this.#checkFlatAccount();
    contract ??= await this.#contract();
    await this.#client.syncClock();
    const fresh = await this.#quote(true);
    const confirmed = inspect(fresh);
    if (!confirmed.triggered || confirmed.signal.candleTime !== signal.candleTime) {
      if (confirmed.code === 'SCALP_INVALIDATED') {
        this.#reviews.set(entryCase, { ...review, approved: false, code: 'SCALP_INVALIDATED',
          message: `[${confirmed.code}] ${confirmed.reason}` });
      }
      return `[SCALP_RECHECK] ${confirmed.reason ?? 'Báo giá mới chưa xác nhận điểm kích hoạt đã duyệt.'}`;
    }
    if (entryCase === 'probability' && confirmed.signal.scalp.pullbackOpenTime !== signal.scalp.pullbackOpenTime) {
      return '[PROBABILITY_RECHECK] Nhịp hồi đã thay đổi.';
    }
    if (entryCase === 'm15_neutral' && (confirmed.signal.side !== signal.side
        || confirmed.signal.scalp.pullbackOpenTime !== signal.scalp.pullbackOpenTime)) {
      return '[M15_NEUTRAL_RECHECK] Hướng hoặc nhịp hồi M15 đã thay đổi.';
    }
    return this.#executePlan(review.signal, signal.referencePrice, contract, fresh);
  }

  #observeRank(snapshot, signal, entryCase, decision, reason, contract, sideOverride) {
    if (!this.#rankObserver) return;
    try {
      const quote = this.#rankObserver.quote;
      const now = this.#client.now();
      const previous = this.#state.intent;
      if (!quote || !this.#maySubmit() || !currentSignal(now, signal) || !currentQuote(now, quote.timestamp)
          || quote.timestamp < signal.candleTime || quote.timestamp >= signal.candleTime + M5_MS
          || (previous && signal.candleTime <= previous.candleTime)
          || combinedMarketIssue(snapshot, quote)) return;
      if (signal.scalp) {
        if (previous?.side === signal.side && previous.pullbackOpenTime === signal.scalp.pullbackOpenTime) return;
        const current = entryCase === 'm15_neutral'
          ? inspectM15Neutral(snapshot, quote, undefined, false)
          : inspectScalp(snapshot, quote, sideOverride, false);
        if (!current.triggered || current.signal.side !== signal.side
            || current.signal.scalp.pullbackOpenTime !== signal.scalp.pullbackOpenTime
            || current.signal.scalp.triggerPrice !== signal.scalp.triggerPrice) return;
      } else if (signal.momentum) {
        if (!this.#momentum.confirm(signal.momentum, quote)) return;
      } else {
        const { signal: current } = inspectM5(snapshot, midpoint(quote), this.#rewardRisk, entryCase);
        if (!current || current.side !== signal.side || current.setup?.kind !== signal.setup?.kind
            || current.setup?.level !== signal.setup?.level) return;
      }

      const candidateStop = signal.allowedStops?.at(-1) ?? signal.scalp?.stopPrices.at(-1) ?? signal.momentum?.stop;
      let stop = candidateStop;
      let target = signal.scalp?.targetPrice;
      if (contract) {
        const price = signal.side === 'LONG' ? quote.ask : quote.bid;
        const shadowPlan = plan(this.#symbol, signal.referencePrice, { ...signal, aiStopPrice: candidateStop },
          positiveUnits(price), this.#notional, this.#rewardRisk, contract);
        stop = Number(shadowPlan.stop);
        target = Number(shadowPlan.target);
      }
      if (entryCase === 'probability' && !this.#scoreProbability(signal, quote, stop, target).eligible) return;
      this.#rankObserver.observe({ side: signal.side, candleTime: signal.candleTime, entryCase,
        decision, reason, m5: snapshot.m5, stop, target }, quote);
    } catch { /* Simulation must not interrupt a LIVE cycle. */ }
  }

  #writeReview(code, label, detail) {
    try { this.#reviewLog?.(`[${code}] ${label} · ${detail}`); } catch { /* Logging cannot change a review. */ }
  }

  async #reviewEntry(snapshot, signal, fingerprint, entryMode, beforeTrigger = false) {
    const scored = this.#minEntryScore !== undefined;
    const candidate = { symbol: this.#symbol, snapshot, signal, ...(scored ? { scoreRisk: true } : {}) };
    const label = `${this.#mode} ${this.#symbol} ${signal.side} · ${entryMode} · nến ${new Date(signal.candleTime).toISOString()}`;
    const started = performance.now();
    let code = 'AI_INVALID';
    let approved = false;
    let approvedSignal = signal;
    let grade = '';
    let message = 'Bộ lọc AI trả quyết định không hợp lệ. Bỏ qua tín hiệu.';
    try {
      const result = await this.#entryFilter(structuredClone(candidate), {
        onRequest: () => this.#writeReview('AI_REQUEST', label, 'Bắt đầu gửi tín hiệu tới OpenAI.'),
      });
      if (result && typeof result === 'object' && !Array.isArray(result)) {
        const reason = displayReason(result.reason, MAX_ENTRY_REASON_CHARS);
        const score = scored ? riskScore(result.scores) : null;
        if (score !== null) {
          const { structure, momentum, room } = result.scores;
          grade = ` · Điểm ${score}/10 · Ngưỡng ${this.#minEntryScore}/10 · Cấu trúc ${structure}/4 · Đà ${momentum}/3 · Dư địa ${room}/3`;
        }
        if (scored && score === null) {
          message = 'AI trả điểm rủi ro sai định dạng. Bỏ qua tín hiệu.';
        } else if (reason && result.decision === 'approve') {
          const problem = signal.scalp
            ? (signal.allowedStops.includes(result.stopLossPrice) ? null : 'ngoài các mức đã kiểm tra')
            : (signal.observedAt === undefined ? null : aiStopProblem(signal, result.stopLossPrice));
          if (problem) {
            message = `AI trả điểm SL ${problem}. Bỏ qua tín hiệu.`;
          } else if (scored && (result.scores.structure === 0 || result.scores.room === 0)) {
            code = 'AI_SKIP';
            message = `Điểm cấu trúc hoặc dư địa bằng 0. ${reason}`;
          } else if (scored && score < this.#minEntryScore) {
            code = 'AI_SCORE_LOW';
            message = `Điểm ${score}/10 dưới ngưỡng ${this.#minEntryScore}/10. ${reason}`;
          } else {
            approved = true;
            code = 'AI_APPROVE';
            message = `AI chấp thuận tín hiệu. ${reason}`;
            approvedSignal = { ...signal, aiReason: reason,
              ...(signal.observedAt !== undefined ? { aiStopPrice: result.stopLossPrice } : {}) };
          }
        } else if (reason && result.decision === 'skip') {
          code = 'AI_SKIP';
          message = `AI bỏ qua tín hiệu. ${reason}`;
        }
      }
    } catch (error) {
      code = 'AI_ERROR';
      const detail = error instanceof OpenAIAnalysisError ? `${displayReason(error.message)} ` : '';
      message = `Bộ lọc AI gặp lỗi. ${detail}Bỏ qua tín hiệu nến này.`;
    }
    const review = { candleTime: signal.candleTime, fingerprint, approved, code, message, signal: approvedSignal, beforeTrigger };
    this.#reviews.set(entryMode, review);
    const stop = approvedSignal.aiStopPrice === undefined ? '' : ` · SL ${approvedSignal.aiStopPrice}`;
    this.#writeReview(code, label, `${message}${grade}${stop} · ${Math.round(performance.now() - started)} ms`);
    return review;
  }

  async #enter(signal, referencePrice, contract, snapshot, entryMode) {
    // Keep the signing clock current before the final quote and submission checks.
    await this.#client.syncClock();
    const useBook = this.#entryMode === 'combined';
    const quote = await this.#quote(useBook);
    const marketIssue = useBook && combinedMarketIssue(snapshot, quote);
    if (marketIssue) return marketIssue;
    if (signal.momentum) {
      if (!this.#momentum.confirm(signal.momentum, quote)) {
        return '[MOMENTUM_RECHECK] Báo giá mới chưa giữ được mốc breakout.';
      }
    } else if (signal.observedAt !== undefined) {
      const confirmed = inspectM5(snapshot, useBook ? midpoint(quote) : quote, this.#rewardRisk, entryMode);
      const current = confirmed.signal;
      if (!current || current.side !== signal.side || current.candleTime !== signal.candleTime
          || current.setup?.kind !== signal.setup?.kind || current.setup?.level !== signal.setup?.level) {
        const detail = confirmed.reason ?? 'Hướng, nến M5 hoặc điểm vào đã thay đổi trong lúc chờ đặt lệnh.';
        return `${this.#symbol} giá mới không còn xác nhận tín hiệu M5. ${detail}`;
      }
    }
    return this.#executePlan(signal, referencePrice, contract, quote);
  }

  #executePlan(signal, referencePrice, contract, quote) {
    const executable = quote.units ?? (signal.side === 'LONG' ? quote.askUnits : quote.bidUnits);
    let intent;
    try {
      intent = plan(this.#symbol, referencePrice, signal, executable, this.#notional, this.#rewardRisk, contract);
    } catch (error) {
      if (this.#entryMode !== 'combined') throw error;
      return `[COMBINED_PLAN_SKIP] ${error.message}`;
    }
    if (signal.entryCase === 'probability') {
      const result = this.#scoreProbability(signal, quote, Number(intent.stop), Number(intent.target));
      const detail = formatProbability(result);
      if (!result.eligible) return `[PROBABILITY_RECHECK] ${detail}`;
      intent.probabilityExitAt = quote.timestamp + PROBABILITY_HORIZON_MS;
      this.#writeReview('PROBABILITY_READY', `${this.#mode} ${this.#symbol} ${intent.clientId}`, detail);
    }
    return this.#submit(intent, signal, quote.timestamp);
  }

  async #submit(intent, signal, quoteTimestamp) {
    if (!this.#maySubmit()) return 'Đã dừng trước khi ghi nhận lệnh BingX.';
    const beforeWrite = this.#client.now();
    if (!currentSignal(beforeWrite, signal) || !currentQuote(beforeWrite, quoteTimestamp)) {
      return `${this.#symbol} tín hiệu hoặc báo giá đã hết hạn trước khi ghi nhận lệnh.`;
    }
    this.#save(intent);

    const now = this.#client.now();
    if (!this.#maySubmit()) {
      this.#save({ ...intent, state: 'complete' });
      return 'Đã dừng trước khi gửi lệnh BingX.';
    }
    if (!currentSignal(now, signal) || !currentQuote(now, quoteTimestamp)) {
      this.#save({ ...intent, state: 'complete' });
      return `${this.#symbol} tín hiệu hoặc báo giá đã hết hạn trước khi gửi.`;
    }

    const label = `${this.#mode} ${this.#symbol} ${intent.clientId}`;
    let submissionError;
    try {
      if (intent.entryCase) {
        this.#writeReview('COMBINED_ORDER', `${this.#mode} ${this.#symbol} ${intent.side}`,
          `${intent.entryCase} · TP ${intent.targetMethod} · SL ${intent.stop} · TP ${intent.target} · ${intent.clientId}`);
      }
      this.#writeReview('ORDER_POST', label, `Gửi lệnh ${intent.side} · Khối lượng ${intent.quantity}.`);
      await this.#client.signedPost(ORDER, orderParams(intent, this.#symbol));
      this.#writeReview('ORDER_ACK', label, 'BingX đã nhận yêu cầu đặt lệnh.');
    } catch (error) {
      submissionError = error;
      if (error instanceof BingXError && DEFINITE_MARGIN_REJECTIONS.has(error.apiCode)) {
        let flat = false;
        try {
          await this.#checkFlatAccount();
          flat = true;
        } catch { /* Keep the order reserved if the account cannot be confirmed flat. */ }
        if (flat) {
          this.#save({ ...intent, state: 'complete' });
          const detail = `BingX từ chối vì số dư hoặc ký quỹ · Mã ${error.apiCode}. Bot sẽ xét tín hiệu ở nến kế tiếp.`;
          this.#writeReview('ORDER_REJECTED', label, detail);
          return `[ORDER_REJECTED] ${label} · ${detail}`;
        }
      }
      this.#writeReview('ORDER_POST_UNKNOWN', label, `${displayReason(error.message)} Đang giữ lệnh để đối soát.`);
    }
    try {
      const status = await this.#reconcile(intent);
      return signal.aiStopPrice === undefined ? status : `${status} SL theo AI: ${intent.stop}.`;
    } catch (error) {
      if (!submissionError) throw error;
      throw new Error(`${error.message} Phản hồi gửi lệnh ${this.#mode}: ${submissionError.message}`);
    }
  }
}
