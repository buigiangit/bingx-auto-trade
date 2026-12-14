import { atr, closedSegment, ema, trend, H1_MS, H4_MS, M1_MS, M5_MS, M15_MS,
  MIN_H1_CANDLES, MIN_H4_CANDLES, MIN_M15_CANDLES } from './strategy.mjs';
import { relativeVolume, rsi } from './scalp.mjs';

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
const RISK_LIMITS = { structure: 4, momentum: 3, room: 3 };
const RISK_FORMAT = {
  ...M5_FORMAT,
  name: 'bingx_scored_trade_review',
  schema: {
    ...M5_FORMAT.schema,
    properties: {
      ...M5_FORMAT.schema.properties,
      scores: {
        type: 'object',
        properties: Object.fromEntries(Object.keys(RISK_LIMITS).map(key => [key, { type: 'integer' }])),
        required: Object.keys(RISK_LIMITS),
        additionalProperties: false,
      },
    },
    required: [...M5_FORMAT.schema.required, 'scores'],
  },
};
export function riskScore(scores) {
  if (!scores || typeof scores !== 'object' || Object.keys(scores).length !== Object.keys(RISK_LIMITS).length) return null;
  let total = 0;
  for (const [key, max] of Object.entries(RISK_LIMITS)) {
    const value = scores[key];
    if (!Number.isInteger(value) || value < 0 || value > max) return null;
    total += value;
  }
  return total;
}
const DIRECTION_FORMAT = {
  ...FORMAT,
  name: 'bingx_scalp_direction',
  schema: {
    ...FORMAT.schema,
    properties: { direction: { type: 'string', enum: ['LONG', 'SHORT', 'WAIT'] }, reason: { type: 'string' } },
    required: ['direction', 'reason'],
  },
};
const directionInstructions = skipH4 => [
  'Chọn thiên hướng LONG, SHORT hoặc WAIT cho scalp hợp đồng BingX trong 15 phút tiếp theo.',
  'Nến đã đóng xếp từ cũ tới mới theo thứ tự thời gian mở UTC (ms), open, high, low, close.',
  skipH4
    ? 'Dùng H1 làm khung xu hướng cao nhất, cấu trúc M15 để chọn hướng và RSI, ATR, khối lượng tương đối M5 để đánh giá đà.'
    : 'Dùng H4 và H1 làm bối cảnh, cấu trúc giá M15 để nhận biết hướng có lợi và RSI, ATR, khối lượng tương đối M5 để đánh giá đà.',
  'Chọn WAIT khi các khung mâu thuẫn rõ, thị trường đi ngang hoặc vùng cản khiến thiên hướng thiếu cơ sở. Khối lượng lớn riêng lẻ không đủ để chọn hướng.',
  'Nếu chọn hướng khác H1, nêu rõ cấu trúc M15 nào xác nhận. Dùng chỉ báo đã tính trong dữ liệu, tránh suy diễn từ dữ liệu ngoài yêu cầu.',
  'Chỉ trả hướng và lý do cụ thể bằng tiếng Việt, tối đa 300 ký tự. Bước khác sẽ kiểm tra điểm vào và SL/TP.',
].join(' ');
const entryInstructions = (skipH4, scored) => [
  'Bạn rà soát tín hiệu kỹ thuật cho hợp đồng BingX dựa trên dữ liệu được cung cấp.',
  'Các nến đã đóng được xếp từ cũ tới mới; cột lần lượt là thời gian mở UTC (ms), open, high, low, close.',
  skipH4
    ? 'H1 là khung xu hướng cao nhất. Dùng nến H1, M15 và M5 được cung cấp để rà soát tín hiệu. Không tính lại EMA dài kỳ từ đoạn nến rút gọn.'
    : 'Nếu có candidate, nó đã qua bộ lọc EMA50/200 trên H4 và EMA20/50 trên H1. Đoạn nến rút gọn chỉ dùng để rà soát hành vi giá gần đây. Không tính lại các EMA dài kỳ từ đoạn này.',
  !scored && (skipH4
    ? 'Chỉ chọn approve nếu có candidate và dữ liệu đủ rõ. Với tín hiệu không có setup hoặc momentum, kiểm tra H1 ủng hộ chiều tín hiệu.'
    : 'Chỉ chọn approve nếu có candidate và dữ liệu đủ rõ. Nếu candidate không có setup, yêu cầu diễn biến giá gần đây trên H4 và H1 ủng hộ chiều tín hiệu.'),
  skipH4
    ? 'Nếu candidate có setup, h1 cho biết hướng đã xác nhận.'
    : 'Nếu candidate có setup, h4 và h1 cho biết hướng do bộ lọc xác định. Một khung có thể là NEUTRAL nếu khung còn lại cùng chiều tín hiệu.',
  'Khi có setup, kiểm tra diễn biến giá quanh mức setup.level trên M15 và M5. Với pullback, đánh giá giá bật lại quanh vùng hỗ trợ hoặc kháng cự. Với breakout, đánh giá chất lượng phá vùng và nguy cơ phá vỡ giả.',
  'Nếu candidate có timeframe M5, dùng M5 đã đóng và báo giá referencePrice lúc observedAt để rà soát điểm vào. Nếu không có setup, dùng M15 đã đóng để lọc hướng và M5 để rà soát nhịp hồi. ReferencePrice là báo giá trong nến M5 đang chạy.',
  'Nếu candidate không có timeframe M5, dùng M15 đã đóng để rà soát nhịp hồi.',
  !scored && 'Chọn skip nếu khung thời gian mâu thuẫn, tín hiệu đã yếu, biến động bất thường hoặc dữ liệu còn thiếu.',
  'Nếu candidate là null, chọn skip và tóm tắt trạng thái các khung mà dữ liệu hỗ trợ.',
  'Dùng dữ liệu trong yêu cầu, giữ nguyên chiều tín hiệu và không đề xuất khối lượng.',
  'Viết lý do bằng tiếng Việt, tối đa 300 ký tự. Tránh dự đoán chắc chắn về giá hoặc lợi nhuận.',
].filter(Boolean).join(' ');
const M5_STOP_INSTRUCTIONS = [
  'Khi chọn approve, đề xuất stopLossPrice là một mức giá tuyệt đối dựa vào cấu trúc giá gần nhất trên M5.',
  'Với LONG, stopLossPrice phải nhỏ hơn referencePrice và không thấp hơn furthestStopPrice.',
  'Với SHORT, stopLossPrice phải lớn hơn referencePrice và không cao hơn furthestStopPrice.',
  'Ưu tiên điểm mà nếu giá chạm thì giả thuyết vào lệnh mất hiệu lực. Nếu thiếu điểm phù hợp, chọn skip và đặt stopLossPrice là null.',
  'Bot tự tính TP. Nếu candidate có momentum, hãy đánh giá lần retest, mốc breakout và mức TP kỹ thuật dự kiến.',
].join(' ');
const scalpInstructions = (skipH4, scored) => [
  'Rà soát nhịp hồi BTC hoặc hợp đồng USDT BingX khi giá gần mức kích hoạt M1 hoặc vừa vượt trong phạm vi cho phép.',
  'Nến đã đóng xếp từ cũ tới mới theo thứ tự thời gian mở UTC (ms), open, high, low, close.',
  skipH4
    ? 'Dùng H1 làm khung xu hướng cao nhất và kiểm tra cấu trúc M15 trước khi duyệt. Nếu directionSource là AI, một lượt AI trước đã chọn hướng. Nếu thiếu directionSource, H1 xác định hướng.'
    : 'Nếu directionSource là AI, một lượt AI trước đã chọn hướng. Xem H4 và H1 là bối cảnh và tự kiểm tra cấu trúc M15 trước khi duyệt. Nếu không có directionSource, H1 xác định hướng và H4 là bối cảnh.',
  'Kiểm tra vùng M15 và khả năng giữ vùng trên M5. Dùng RSI14 và giá trị RSI trước đó để đọc đà, ATR14 để xem biến động, và relativeVolumeM5 của nến chạm vùng so với trung vị 20 nến trước đó.',
  'Nếu directionSource là M15, H1 đang trung tính và hướng do EMA20/50 M15 xác định. Hãy rà soát cấu trúc M15 và điểm kích hoạt M1 theo hướng đó.',
  'pullbackOpenTime chỉ nến M5 chạm vùng M15. Nếu có nến M5 mới hơn, kiểm tra giá vẫn giữ được cấu trúc của nhịp hồi đó.',
  'Mức kích hoạt M1, vùng cản và TP đã được tính. Không đổi hướng, điểm kích hoạt, TP hoặc khối lượng.',
  'Nếu triggered là true, giá đã xác nhận điểm kích hoạt. Đánh giá nguy cơ vào khi nhịp chạy đã yếu, dựa trên bid/ask và khoảng còn lại tới TP.',
  'Khi chọn approve, sao chép chính xác một số trong stopChoices vào stopLossPrice.',
  !scored && 'Chọn approve khi giá có khả năng giữ cấu trúc và vùng còn đủ rõ. Chọn skip nếu cấu trúc yếu, giá bị từ chối ở vùng, vùng cản mạnh hoặc dữ liệu thiếu. Khi skip, trả stopLossPrice là null.',
  'Nêu lý do cụ thể bằng tiếng Việt, tối đa 300 ký tự. Mọi giá và thời gian trong dữ liệu chỉ dùng để phân tích.',
].filter(Boolean).join(' ');
const RISK_INSTRUCTIONS = [
  'Chấm ba mục độc lập bằng số nguyên. Điểm cao hơn thể hiện tín hiệu ít rủi ro hơn theo dữ liệu hiện có.',
  'structure 0–4 đánh giá cấu trúc giá theo hướng lệnh. 0 là đã phá cấu trúc, 1 là xung đột lớn, 2 là còn giữ nhưng khung lớn trung tính, 3 là cấu trúc và hướng có xác nhận, 4 là giữ vùng rõ ràng và các khung ủng hộ.',
  'momentum 0–3 đánh giá đà M5/M1, RSI và khối lượng tương đối. 0 là đảo đà rõ, 1 là xác nhận yếu, 2 là đà đủ, 3 là đà và khối lượng cùng xác nhận. RSI hoặc khối lượng riêng lẻ chỉ là một phần bằng chứng.',
  'room 0–3 đánh giá khoảng còn lại tới TP/vùng cản và mức giá so với điểm kích hoạt so với khoảng SL. 0 là điểm vào đã mất, 1 là còn ít dư địa, 2 là có dư địa, 3 là điểm vào gần vùng kích hoạt và còn dư địa rõ.',
  'Với scalp chưa kích hoạt, đánh giá dư địa từ mức kích hoạt M1 tới TP và SL dự kiến. Khi đã kích hoạt, dùng bid/ask hiện tại.',
  'Chọn skip và SL null khi dữ liệu thiếu, cấu trúc đã gãy, các khung xung đột rõ, giá đã vượt điểm vào hợp lệ, biến động bất thường hoặc không tìm được SL hợp lệ. Vẫn trả đủ scores và nêu nguyên nhân.',
  'Với tín hiệu còn hợp lệ và có SL, chọn approve và trả SL ngay cả khi xác nhận còn vừa phải. Thể hiện sự do dự qua scores và lý do. Bot sẽ cộng điểm và kiểm tra ngưỡng riêng.',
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
  const { h4, h1, directionSource, level, pullbackOpenTime, triggerPrice, barrier, targetPrice, stopPrices } = scalp;
  const { rsi14, previousRsi14, atr14M5, atr14M15, ema20M5, ema20H1, ema50H1, relativeVolumeM5 } = indicators ?? {};
  const features = { rsi14, previousRsi14, atr14M5, atr14M15, ema20M5, ema20H1, ema50H1, relativeVolumeM5 };
  const { bid, ask } = book ?? {};
  const trends = ['LONG', 'SHORT', 'NEUTRAL'];
  const validDirection = directionSource === 'AI' || (directionSource === 'M15' && h1 === 'NEUTRAL')
    || (directionSource === undefined && side === h1);
  if (!['LONG', 'SHORT'].includes(side) || !trends.includes(h1) || (!snapshot.skipH4 && !trends.includes(h4))
      || !validDirection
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
      ...(snapshot.skipH4 ? {} : { h4: candleRows(snapshot.h4, 12, H4_MS, observedAt) }),
      h1: candleRows(snapshot.h1, 18, H1_MS, observedAt),
      m15: candleRows(snapshot.m15, 24, M15_MS, observedAt),
      m5: candleRows(snapshot.m5, 18, M5_MS, observedAt),
      m1: candleRows(snapshot.m1, 10, M1_MS, candleTime),
    },
    candidate: { timeframe: 'M1', side, observedAt, ...(snapshot.skipH4 ? {} : { h4 }), h1,
      directionSource, level, pullbackOpenTime, triggerPrice, barrier, targetPrice,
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
        const directions = snapshot.skipH4 ? [h1] : [h4, h1];
        if (!['pullback', 'breakout'].includes(kind) || !Number.isFinite(level) || level <= 0
            || !directions.includes(side) || !directions.every(direction => direction === side || direction === 'NEUTRAL')) {
          throw new OpenAIAnalysisError('Điểm vào sớm gửi phân tích AI không hợp lệ.');
        }
        candidate.setup = { kind, level, ...(snapshot.skipH4 ? {} : { h4 }), h1 };
      }
      if (signal.momentum !== undefined) {
        const { boundary, target, score, confirmedAt } = signal.momentum;
        if (![boundary, target].every(value => Number.isFinite(value) && value > 0)
            || !Number.isInteger(score) || score < 80 || score > 100
            || !Number.isSafeInteger(confirmedAt) || confirmedAt <= 0 || confirmedAt > observedAt
            || signal.momentum.retested !== true) {
          throw new OpenAIAnalysisError('Tín hiệu breakout retest gửi phân tích AI không hợp lệ.');
        }
        candidate.momentum = { boundary, target, score, confirmedAt };
      }
    } else if (candleTime !== latest || signal.setup !== undefined) {
      throw new OpenAIAnalysisError('Tín hiệu gửi phân tích AI không hợp lệ.');
    }
  }
  return {
    symbol,
    candles: {
      ...(snapshot.skipH4 ? {} : { h4: candleRows(snapshot.h4, 12, H4_MS, decisionTime) }),
      h1: candleRows(snapshot.h1, 18, H1_MS, decisionTime),
      m15: candleRows(snapshot.m15, 24, M15_MS, decisionTime),
      ...(m5 ? { m5 } : {}),
    },
    candidate,
  };
}

function directionInput(symbol, snapshot, candleTime) {
  if (typeof symbol !== 'string' || !/^[A-Z0-9]{1,30}-USDT$/.test(symbol)
      || !Number.isSafeInteger(candleTime) || candleTime <= 0 || candleTime % M15_MS !== 0) {
    throw new OpenAIAnalysisError('Mã hợp đồng hoặc mốc M15 gửi chọn hướng không hợp lệ.');
  }
  const frames = [
    ...(snapshot?.skipH4 ? [] : [['h4', H4_MS, MIN_H4_CANDLES, 12]]), ['h1', H1_MS, MIN_H1_CANDLES, 18],
    ['m15', M15_MS, MIN_M15_CANDLES, 24], ['m5', M5_MS, 35, 24],
  ];
  const histories = {};
  const candles = {};
  for (const [key, width, minimum, limit] of frames) {
    const history = closedSegment(snapshot?.[key] ?? [], width, candleTime);
    if (history.length < minimum) throw new OpenAIAnalysisError(`Thiếu lịch sử ${key.toUpperCase()} liên tục để chọn hướng.`);
    histories[key] = history;
    candles[key] = candleRows(history, limit, width, candleTime);
  }
  const { h4, h1, m5 } = histories;
  const volume = relativeVolume(m5);
  if (volume.reason) throw new OpenAIAnalysisError(volume.reason);
  return { symbol, candleTime, candles, indicators: {
    ...(h4 ? { h4Trend: trend(h4, 50, 200) ?? 'NEUTRAL', ema50H4: ema(h4, 50), ema200H4: ema(h4, 200) } : {}),
    h1Trend: trend(h1, 20, 50) ?? 'NEUTRAL', ema20H1: ema(h1, 20), ema50H1: ema(h1, 50),
    ...rsi(m5), atr14M5: atr(m5), relativeVolumeM5: volume.ratio,
  } };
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

function responseDecision(response) {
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
  return JSON.parse(answer.content[0].text);
}

function reviewReason(value) {
  if (typeof value !== 'string') throw new OpenAIAnalysisError('OpenAI trả lý do phân tích không hợp lệ.');
  const reason = value.replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim();
  if (!reason || reason.length > MAX_REASON_CHARS) {
    throw new OpenAIAnalysisError('OpenAI trả lý do phân tích không hợp lệ.');
  }
  return reason;
}

function readDirection(response) {
  const result = responseDecision(response);
  if (result == null || Object.keys(result).length !== 2 || !['LONG', 'SHORT', 'WAIT'].includes(result.direction)) {
    throw new OpenAIAnalysisError('OpenAI trả hướng scalp sai định dạng.');
  }
  return { direction: result.direction, reason: reviewReason(result.reason) };
}

function readDecision(response, m5, scored) {
  const decision = responseDecision(response);
  if (decision == null || Object.keys(decision).length !== (m5 ? 3 : 2) + Number(scored)
      || !['approve', 'skip'].includes(decision.decision) || typeof decision.reason !== 'string') {
    throw new OpenAIAnalysisError('OpenAI trả quyết định phân tích sai định dạng.');
  }
  const result = { decision: decision.decision, reason: reviewReason(decision.reason) };
  if (scored) {
    if (riskScore(decision.scores) === null) throw new OpenAIAnalysisError('OpenAI trả điểm rủi ro ngoài thang cho phép.');
    result.scores = decision.scores;
  }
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

  async analyze({ symbol, snapshot, signal, signalAbort, onRequest, scoreRisk = false } = {}) {
    const input = marketInput(symbol, snapshot, signal);
    const scalp = input.candidate?.timeframe === 'M1';
    const m5 = input.candidate?.timeframe === 'M5';
    const withStop = scalp || m5;
    const scored = scoreRisk && withStop;
    const instructions = scalp ? scalpInstructions(snapshot.skipH4, scored) : entryInstructions(snapshot.skipH4, scored);
    if (scored && m5) {
      const bars = closedSegment(snapshot.m5, M5_MS, signal.observedAt);
      input.candidate.indicators = { ...rsi(bars), atr14M5: bars.length >= 15 ? atr(bars) : null,
        relativeVolumeM5: relativeVolume(bars).ratio ?? null };
    }
    const decision = await this.#request({
      input, instructions: [instructions, m5 && M5_STOP_INSTRUCTIONS, scored && RISK_INSTRUCTIONS].filter(Boolean).join(' '),
      format: scored ? RISK_FORMAT : withStop ? M5_FORMAT : FORMAT,
      timeoutMs: scalp ? 12_000 : TIMEOUT_MS, signalAbort, onRequest,
      read: response => readDecision(response, withStop, scored),
    });
    if (scalp && decision.decision === 'approve' && !input.candidate.stopChoices.includes(decision.stopLossPrice)) {
      throw new OpenAIAnalysisError('OpenAI chọn điểm SL ngoài danh sách được phép.');
    }
    if (input.candidate === null && decision.decision === 'approve') {
      return { decision: 'skip', reason: `Chiến lược ${snapshot.skipH4 ? 'H1/M15' : 'H4/H1/M15'} chưa phát hiện tín hiệu.` };
    }
    return decision;
  }

  async analyzeDirection({ symbol, snapshot, candleTime, signalAbort, onRequest } = {}) {
    return this.#request({ input: directionInput(symbol, snapshot, candleTime), instructions: directionInstructions(snapshot.skipH4),
      format: DIRECTION_FORMAT, timeoutMs: 12_000, signalAbort, onRequest, read: readDirection });
  }

  async #request({ input, instructions, format, timeoutMs, signalAbort, onRequest, read }) {
    const body = {
      model: this.#model,
      instructions,
      input: JSON.stringify(input),
      store: false,
      max_output_tokens: 300,
      text: { format },
    };
    if (this.#model === DEFAULT_OPENAI_MODEL) body.reasoning = { effort: 'none' };
    const timeout = AbortSignal.timeout(timeoutMs);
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
      const decision = read(await readResponse(response));
      requestSignal.throwIfAborted();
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
