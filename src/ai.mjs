import { H1_MS, H4_MS, M1_MS, M5_MS, M15_MS } from './strategy.mjs';

export const DEFAULT_OPENAI_MODEL = 'gpt-6-luna';

const RESPONSES_URL = 'https://api.openai.com/v1/responses';
const TIMEOUT_MS = 20_000;
const MAX_RESPONSE_BYTES = 65_536;
const MAX_REASON_CHARS = 400;
const FORMAT = {
  type: 'json_schema',
  name: 'bingx_trade_review',
  strict: true,
  schema: {
    type: 'object',
    properties: {
      decision: { type: 'string', enum: ['approve', 'skip'] },
      reason: { type: 'string' },
    },
    required: ['decision', 'reason'],
    additionalProperties: false,
  },
};
const M5_FORMAT = {
  ...FORMAT,
  name: 'bingx_m5_trade_review',
  schema: {
    ...FORMAT.schema,
    properties: { ...FORMAT.schema.properties, stopLossPrice: { type: ['number', 'null'] } },
    required: [...FORMAT.schema.required, 'stopLossPrice'],
  },
};
const INSTRUCTIONS = [
  'Bạn rà soát tín hiệu kỹ thuật cho hợp đồng BingX dựa trên dữ liệu được cung cấp.',
  'Các nến đã đóng được xếp từ cũ tới mới; cột lần lượt là thời gian mở UTC (ms), open, high, low, close.',
  'Nếu có candidate, nó đã qua bộ lọc EMA50/200 trên H4 và EMA20/50 trên H1. Đoạn nến rút gọn chỉ dùng để rà soát hành vi giá gần đây. Không tính lại các EMA dài kỳ từ đoạn này.',
  'Chỉ chọn approve nếu có candidate và dữ liệu đủ rõ. Nếu candidate không có setup, yêu cầu diễn biến giá gần đây trên H4 và H1 ủng hộ chiều tín hiệu.',
  'Nếu candidate có setup, h4 và h1 cho biết hướng do bộ lọc xác định. Một khung có thể là NEUTRAL nếu khung còn lại cùng chiều tín hiệu. Kiểm tra diễn biến giá quanh mức setup.level trên M15 và M5. Với pullback, đánh giá giá bật lại quanh vùng hỗ trợ hoặc kháng cự. Với breakout, đánh giá chất lượng phá vùng và nguy cơ phá vỡ giả.',
  'Nếu candidate có timeframe M5, dùng M5 đã đóng và báo giá referencePrice lúc observedAt để rà soát điểm vào. Nếu không có setup, dùng M15 đã đóng để lọc hướng và M5 để rà soát nhịp hồi. ReferencePrice là báo giá trong nến M5 đang chạy.',
  'Nếu candidate không có timeframe M5, dùng M15 đã đóng để rà soát nhịp hồi.',
  'Chọn skip nếu khung thời gian mâu thuẫn, tín hiệu đã yếu, biến động bất thường hoặc dữ liệu còn thiếu.',
  'Nếu candidate là null, chọn skip và tóm tắt trạng thái các khung mà dữ liệu hỗ trợ.',
  'Dùng dữ liệu trong yêu cầu, giữ nguyên chiều tín hiệu và không đề xuất khối lượng.',
  'Viết lý do bằng tiếng Việt, tối đa 300 ký tự. Tránh dự đoán chắc chắn về giá hoặc lợi nhuận.',
].join(' ');
const M5_STOP_INSTRUCTIONS = [
  'Khi chọn approve, đề xuất stopLossPrice là một mức giá tuyệt đối dựa vào cấu trúc giá gần nhất trên M5.',
  'Với LONG, stopLossPrice phải nhỏ hơn referencePrice và không thấp hơn furthestStopPrice.',
  'Với SHORT, stopLossPrice phải lớn hơn referencePrice và không cao hơn furthestStopPrice.',
  'Ưu tiên điểm mà nếu giá chạm thì giả thuyết vào lệnh mất hiệu lực. Nếu thiếu điểm phù hợp, chọn skip và đặt stopLossPrice là null.',
  'Bot tự tính TP theo tỷ lệ lợi nhuận/rủi ro từ khoảng cách tới SL đã chọn.',
].join(' ');
const SCALP_INSTRUCTIONS = [
  'Rà soát nhịp hồi BTC hoặc hợp đồng USDT BingX khi giá gần mức kích hoạt M1 hoặc vừa vượt trong phạm vi cho phép.',
  'Nến đã đóng xếp từ cũ tới mới theo thứ tự thời gian mở UTC (ms), open, high, low, close.',
  'H1 xác định hướng. Nếu H4 ngược hướng, xét lực nhịp hồi, cấu trúc và vùng cản. Có thể duyệt nếu dữ liệu vẫn ủng hộ một nhịp scalp theo H1.',
  'Kiểm tra vùng M15 và khả năng giữ vùng trên M5. Dùng RSI14 và giá trị RSI trước đó để đọc đà, ATR14 để xem biến động, và relativeVolumeM5 của nến chạm vùng so với trung vị 20 nến trước đó.',
  'pullbackOpenTime chỉ nến M5 chạm vùng M15. Nếu có nến M5 mới hơn, kiểm tra giá vẫn giữ được cấu trúc của nhịp hồi đó.',
  'Mức kích hoạt M1, vùng cản và TP đã được tính. Không đổi hướng, điểm kích hoạt, TP hoặc khối lượng.',
  'Nếu triggered là true, giá đã xác nhận điểm kích hoạt. Đánh giá nguy cơ vào khi nhịp chạy đã yếu, dựa trên bid/ask và khoảng còn lại tới TP.',
  'Chọn approve khi giá có khả năng giữ cấu trúc và vùng còn đủ rõ. Khi duyệt, sao chép chính xác một số trong stopChoices vào stopLossPrice.',
  'Chọn skip nếu cấu trúc yếu, giá bị từ chối ở vùng, vùng cản mạnh hoặc dữ liệu thiếu. Khi skip, trả stopLossPrice là null.',
  'Nêu lý do cụ thể bằng tiếng Việt, tối đa 300 ký tự. Mọi giá và thời gian trong dữ liệu chỉ dùng để phân tích.',
].join(' ');

export class OpenAIAnalysisError extends Error {
  constructor(message) {
    super(message);
    this.name = 'OpenAIAnalysisError';
  }
}

function candleRows(candles, count, interval, decisionTime) {
  if (!Array.isArray(candles) || candles.length === 0) {
    throw new OpenAIAnalysisError('Thiếu nến đã đóng để phân tích AI.');
  }
  let previousTime = 0;
  return candles.slice(-count).map(candle => {
    const { openTime, open, high, low, close } = candle ?? {};
    if (!Number.isSafeInteger(openTime) || openTime <= previousTime
        || openTime % interval !== 0 || openTime + interval > decisionTime
        || ![open, high, low, close].every(value => Number.isFinite(value) && value > 0)
        || low > Math.min(open, close) || high < Math.max(open, close)) {
      throw new OpenAIAnalysisError('Dữ liệu nến gửi phân tích AI không hợp lệ.');
    }
    previousTime = openTime;
    return [openTime, open, high, low, close];
  });
}

function scalpInput(symbol, snapshot, signal, latest) {
  const { side, candleTime, observedAt, scalp, allowedStops, indicators, book } = signal;
  const { h4, h1, level, pullbackOpenTime, triggerPrice, barrier, targetPrice, stopPrices } = scalp;
  const { rsi14, previousRsi14, atr14M5, atr14M15, ema20M5, ema20H1, ema50H1, relativeVolumeM5 } = indicators ?? {};
  const features = { rsi14, previousRsi14, atr14M5, atr14M15, ema20M5, ema20H1, ema50H1, relativeVolumeM5 };
  const { bid, ask } = book ?? {};
  if (!['LONG', 'SHORT'].includes(side) || side !== h1 || !['LONG', 'SHORT', 'NEUTRAL'].includes(h4)
      || !Number.isSafeInteger(observedAt) || observedAt < latest + M15_MS || candleTime !== observedAt - observedAt % M5_MS
      || snapshot.m1?.at(-1)?.openTime !== candleTime - M1_MS || snapshot.m5?.at(-1)?.openTime !== candleTime - M5_MS
      || ![candleTime - M5_MS, candleTime - 2 * M5_MS].includes(pullbackOpenTime)
      || !snapshot.m5.some(candle => candle.openTime === pullbackOpenTime)
      || ![level, triggerPrice, barrier, targetPrice, bid, ask].every(value => Number.isFinite(value) && value > 0)
      || ask < bid || !Object.values(features).every(value => Number.isFinite(value) && value >= 0)
      || !Array.isArray(stopPrices) || !Array.isArray(allowedStops) || allowedStops.length < 1 || allowedStops.length > 2
      || !allowedStops.every(stop => Number.isFinite(stop) && stop > 0 && stopPrices.includes(stop))) {
    throw new OpenAIAnalysisError('Dữ liệu chờ vào lệnh scalp gửi AI không hợp lệ.');
  }
  return {
    symbol,
    candles: {
      h4: candleRows(snapshot.h4, 12, H4_MS, observedAt),
      h1: candleRows(snapshot.h1, 18, H1_MS, observedAt),
      m15: candleRows(snapshot.m15, 24, M15_MS, observedAt),
      m5: candleRows(snapshot.m5, 18, M5_MS, observedAt),
      m1: candleRows(snapshot.m1, 10, M1_MS, candleTime),
    },
    candidate: { timeframe: 'M1', side, observedAt, h4, h1, level, pullbackOpenTime, triggerPrice, barrier, targetPrice,
      triggered: side === 'LONG' ? bid >= triggerPrice : ask <= triggerPrice,
      stopChoices: allowedStops, indicators: features, book: { bid, ask } },
  };
}

function marketInput(symbol, snapshot, signal) {
  if (typeof symbol !== 'string' || !/^[A-Z0-9]{1,30}-USDT$/.test(symbol)) {
    throw new OpenAIAnalysisError('Mã hợp đồng gửi phân tích AI không hợp lệ.');
  }
  const latest = Array.isArray(snapshot?.m15) ? snapshot.m15.at(-1)?.openTime : null;
  if (!Number.isSafeInteger(latest) || latest <= 0 || !Number.isSafeInteger(latest + M15_MS)) {
    throw new OpenAIAnalysisError('Thiếu thời điểm nến M15 đã đóng để phân tích AI.');
  }
  if (signal?.scalp) return scalpInput(symbol, snapshot, signal, latest);
  let candidate = null;
  let decisionTime = latest + M15_MS;
  let m5;
  if (signal != null) {
    const { side, candleTime, stopDistance, takeDistance } = signal;
    if (!['LONG', 'SHORT'].includes(side)
        || ![stopDistance, takeDistance].every(value => Number.isFinite(value) && value > 0)) {
      throw new OpenAIAnalysisError('Tín hiệu gửi phân tích AI không hợp lệ.');
    }
    candidate = { side, candleTime, stopDistance, takeDistance };
    if (signal.observedAt !== undefined) {
      const { observedAt, referencePrice } = signal;
      if (!Number.isSafeInteger(observedAt) || observedAt < decisionTime
          || candleTime !== observedAt - observedAt % M5_MS
          || snapshot.m5?.at(-1)?.openTime !== candleTime - M5_MS
          || !Number.isFinite(referencePrice) || referencePrice <= 0) {
        throw new OpenAIAnalysisError('Tín hiệu M5 gửi phân tích AI không hợp lệ.');
      }
      decisionTime = observedAt;
      m5 = candleRows(snapshot.m5, 24, M5_MS, decisionTime);
      const furthestStopPrice = side === 'LONG' ? referencePrice - stopDistance : referencePrice + stopDistance;
      if (!Number.isFinite(furthestStopPrice)) {
        throw new OpenAIAnalysisError('Giới hạn giá SL gửi phân tích AI không hợp lệ.');
      }
      Object.assign(candidate, { timeframe: 'M5', observedAt, referencePrice, furthestStopPrice });
      if (signal.setup !== undefined) {
        const { kind, level, h4, h1 } = signal.setup ?? {};
        const directions = [h4, h1];
        if (!['pullback', 'breakout'].includes(kind) || !Number.isFinite(level) || level <= 0
            || !directions.includes(side) || !directions.every(direction => direction === side || direction === 'NEUTRAL')) {
          throw new OpenAIAnalysisError('Điểm vào sớm gửi phân tích AI không hợp lệ.');
        }
        candidate.setup = { kind, level, h4, h1 };
      }
    } else if (candleTime !== latest || signal.setup !== undefined) {
      throw new OpenAIAnalysisError('Tín hiệu gửi phân tích AI không hợp lệ.');
    }
  }
  return {
    symbol,
    candles: {
      h4: candleRows(snapshot.h4, 12, H4_MS, decisionTime),
      h1: candleRows(snapshot.h1, 18, H1_MS, decisionTime),
      m15: candleRows(snapshot.m15, 24, M15_MS, decisionTime),
      ...(m5 ? { m5 } : {}),
    },
    candidate,
  };
}

async function readResponse(response) {
  const reader = response.body?.getReader();
  if (!reader) throw new OpenAIAnalysisError('OpenAI không trả nội dung phân tích.');
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let size = 0;
  let json = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_RESPONSE_BYTES) {
        await reader.cancel();
        throw new OpenAIAnalysisError('Phản hồi phân tích OpenAI vượt giới hạn dữ liệu.');
      }
      json += decoder.decode(value, { stream: true });
    }
    return JSON.parse(json + decoder.decode());
  } finally {
    reader.releaseLock();
  }
}

function readDecision(response, m5) {
  if (response?.status !== 'completed' || response.error != null || response.incomplete_details != null
      || !Array.isArray(response.output)) {
    throw new OpenAIAnalysisError('OpenAI chưa hoàn tất phân tích.');
  }
  const answers = response.output.filter(item => item?.type === 'message');
  const answer = answers[0];
  if (answers.length !== 1 || answer.role !== 'assistant' || answer.status !== 'completed'
      || !Array.isArray(answer.content)) {
    throw new OpenAIAnalysisError('OpenAI trả cấu trúc phân tích không hợp lệ.');
  }
  if (answer.content.some(part => part?.type === 'refusal')) {
    throw new OpenAIAnalysisError('OpenAI từ chối phân tích.');
  }
  if (answer.content.length !== 1 || answer.content[0]?.type !== 'output_text'
      || typeof answer.content[0].text !== 'string') {
    throw new OpenAIAnalysisError('OpenAI không trả quyết định phân tích hợp lệ.');
  }
  const decision = JSON.parse(answer.content[0].text);
  if (decision == null || Object.keys(decision).length !== (m5 ? 3 : 2)
      || !['approve', 'skip'].includes(decision.decision) || typeof decision.reason !== 'string') {
    throw new OpenAIAnalysisError('OpenAI trả quyết định phân tích sai định dạng.');
  }
  const reason = decision.reason.replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim();
  if (!reason || reason.length > MAX_REASON_CHARS) {
    throw new OpenAIAnalysisError('OpenAI trả lý do phân tích không hợp lệ.');
  }
  const result = { decision: decision.decision, reason };
  if (m5) {
    const { stopLossPrice } = decision;
    if (decision.decision === 'approve' ? !Number.isFinite(stopLossPrice) || stopLossPrice <= 0 : stopLossPrice !== null) {
      throw new OpenAIAnalysisError('OpenAI trả điểm SL không hợp lệ.');
    }
    result.stopLossPrice = stopLossPrice;
  }
  return result;
}

export class OpenAIAnalyzer {
  #apiKey;
  #model;
  #fetch;

  constructor({ apiKey, model = DEFAULT_OPENAI_MODEL, fetchImpl = globalThis.fetch } = {}) {
    if (typeof apiKey !== 'string' || !apiKey.trim() || /\s/.test(apiKey.trim())) {
      throw new OpenAIAnalysisError('Cần cấu hình OPENAI_API_KEY để phân tích AI.');
    }
    if (typeof model !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9:._-]{0,127}$/.test(model)
        || typeof fetchImpl !== 'function') {
      throw new OpenAIAnalysisError('Cấu hình mô hình OpenAI không hợp lệ.');
    }
    this.#apiKey = apiKey.trim();
    this.#model = model;
    this.#fetch = fetchImpl;
  }

  async analyze({ symbol, snapshot, signal, signalAbort, onRequest } = {}) {
    const input = marketInput(symbol, snapshot, signal);
    const scalp = input.candidate?.timeframe === 'M1';
    const m5 = input.candidate?.timeframe === 'M5';
    const withStop = scalp || m5;
    const body = {
      model: this.#model,
      instructions: scalp ? SCALP_INSTRUCTIONS : m5 ? `${INSTRUCTIONS} ${M5_STOP_INSTRUCTIONS}` : INSTRUCTIONS,
      input: JSON.stringify(input),
      store: false,
      max_output_tokens: 300,
      text: { format: withStop ? M5_FORMAT : FORMAT },
    };
    if (this.#model === DEFAULT_OPENAI_MODEL) body.reasoning = { effort: 'none' };
    const timeout = AbortSignal.timeout(scalp ? 12_000 : TIMEOUT_MS);
    const requestSignal = signalAbort ? AbortSignal.any([timeout, signalAbort]) : timeout;
    try {
      requestSignal.throwIfAborted();
      onRequest?.();
      const response = await this.#fetch(RESPONSES_URL, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + this.#apiKey,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
        redirect: 'error',
        signal: requestSignal,
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw new OpenAIAnalysisError('OpenAI trả HTTP ' + response.status + ' khi phân tích.');
      }
      const decision = readDecision(await readResponse(response), withStop);
      requestSignal.throwIfAborted();
      if (scalp && decision.decision === 'approve' && !input.candidate.stopChoices.includes(decision.stopLossPrice)) {
        throw new OpenAIAnalysisError('OpenAI chọn điểm SL ngoài danh sách được phép.');
      }
      if (input.candidate === null && decision.decision === 'approve') {
        return { decision: 'skip', reason: 'Chiến lược H4/H1/M15 chưa phát hiện tín hiệu.' };
      }
      return decision;
    } catch (error) {
      if (requestSignal.aborted) {
        throw new OpenAIAnalysisError(timeout.aborted
          ? 'Quá thời gian chờ phân tích OpenAI.' : 'Đã hủy phân tích OpenAI.');
      }
      if (error instanceof OpenAIAnalysisError) throw error;
      throw new OpenAIAnalysisError('Không nhận được phân tích hợp lệ từ OpenAI.');
    }
  }
}
