import assert from 'node:assert/strict';
import test from 'node:test';
import { DEFAULT_OPENAI_MODEL, OpenAIAnalysisError, OpenAIAnalyzer } from '../src/ai.mjs';
import { H1_MS, H4_MS, M1_MS, M5_MS, M15_MS } from '../src/strategy.mjs';

const DECISION_TIME = H4_MS * 125_000;
const SECRET = 'fixture-api-key';
const OMIT = 'fixture-account-secret';
const candles = width => Array.from({ length: 40 }, (_, index) => ({
  openTime: DECISION_TIME - (40 - index) * width,
  open: 100, high: 105, low: 98, close: 103, hidden: OMIT,
}));

function market(signal = {
  side: 'LONG', candleTime: DECISION_TIME - M15_MS, stopDistance: 4, takeDistance: 6, private: OMIT,
}) {
  return {
    symbol: 'BTC-USDT',
    snapshot: { h4: candles(H4_MS), h1: candles(H1_MS), m15: candles(M15_MS), account: OMIT },
    signal,
    private: OMIT,
  };
}

function message(content, status = 'completed') {
  return {
    status: 'completed',
    output: [{ type: 'message', role: 'assistant', status, content }],
  };
}

function outcome(decision, reason) {
  return Response.json(message([{ type: 'output_text', text: JSON.stringify({ decision, reason }) }]));
}

test('sends a bounded closed-candle candidate in a strict, tool-free Responses request', async () => {
  let requestLogs = 0;
  const analyzer = new OpenAIAnalyzer({
    apiKey: SECRET,
    fetchImpl: async (url, request) => {
      assert.equal(requestLogs, 1);
      assert.equal(url, 'https://api.openai.com/v1/responses');
      assert.equal(request.method, 'POST');
      assert.equal(request.headers.Authorization, 'Bearer ' + SECRET);
      assert.equal(request.redirect, 'error');
      assert.ok(request.signal instanceof AbortSignal);
      assert.doesNotMatch(request.body, new RegExp(SECRET + '|' + OMIT));
      const body = JSON.parse(request.body);
      assert.equal(body.model, DEFAULT_OPENAI_MODEL);
      assert.equal(body.store, false);
      assert.equal(body.tools, undefined);
      assert.equal(body.max_output_tokens, 300);
      assert.deepEqual(body.reasoning, { effort: 'none' });
      assert.equal(body.text.format.type, 'json_schema');
      assert.equal(body.text.format.strict, true);
      assert.equal(body.text.format.schema.additionalProperties, false);
      const input = JSON.parse(body.input);
      assert.deepEqual(input.candidate, {
        side: 'LONG', candleTime: DECISION_TIME - M15_MS, stopDistance: 4, takeDistance: 6,
      });
      assert.equal(input.candles.h4.length, 12);
      assert.equal(input.candles.h1.length, 18);
      assert.equal(input.candles.m15.length, 24);
      assert.deepEqual(input.candles.m15.at(-1), [DECISION_TIME - M15_MS, 100, 105, 98, 103]);
      return outcome('approve', 'H4 và H1 đồng thuận.\n M15 đã hồi.');
    },
  });
  assert.deepEqual(await analyzer.analyze({ ...market(), onRequest: () => requestLogs++ }),
    { decision: 'approve', reason: 'H4 và H1 đồng thuận. M15 đã hồi.' });
});

test('keeps read-only reviews at skip when the model tries to approve without a candidate', async () => {
  const analyzer = new OpenAIAnalyzer({
    apiKey: SECRET,
    model: 'custom-structured-model',
    fetchImpl: async (_url, request) => {
      const body = JSON.parse(request.body);
      assert.equal(body.model, 'custom-structured-model');
      assert.equal(body.reasoning, undefined);
      assert.equal(JSON.parse(body.input).candidate, null);
      return outcome('approve', 'Mở LONG.');
    },
  });
  const result = await analyzer.analyze(market(null));
  assert.equal(result.decision, 'skip');
  assert.doesNotMatch(result.reason, /Mở LONG/);
});

test('sends the running M5 quote separately and reads the proposed absolute stop', async () => {
  const input = market({
    side: 'LONG', candleTime: DECISION_TIME, observedAt: DECISION_TIME + 20_000,
    referencePrice: 104, stopDistance: 4, takeDistance: 6, private: OMIT,
    setup: { kind: 'pullback', level: 98, h4: 'LONG', h1: 'NEUTRAL', private: OMIT },
  });
  input.snapshot.m5 = candles(M5_MS);
  let requests = 0;
  let result = { decision: 'approve', reason: 'M5 hồi đúng hướng.', stopLossPrice: 102.5 };
  const analyzer = new OpenAIAnalyzer({ apiKey: SECRET, fetchImpl: async (_url, request) => {
    requests++;
    const body = JSON.parse(request.body);
    const sent = JSON.parse(body.input);
    assert.equal(sent.candidate.timeframe, 'M5');
    assert.equal(sent.candidate.referencePrice, 104);
    assert.equal(sent.candidate.furthestStopPrice, 100);
    if (input.snapshot.skipH4) {
      assert.deepEqual(sent.candidate.setup, { kind: 'pullback', level: 98, h1: 'LONG' });
      assert.equal(Object.hasOwn(sent.candles, 'h4'), false);
      assert.doesNotMatch(body.instructions, /H4/i);
    } else {
      assert.deepEqual(sent.candidate.setup, { kind: 'pullback', level: 98, h4: 'LONG', h1: 'NEUTRAL' });
      assert.match(body.instructions, /Một khung có thể là NEUTRAL/);
    }
    assert.equal(sent.candles.m5.at(-1)[0], DECISION_TIME - M5_MS);
    assert.ok(body.text.format.schema.required.includes('stopLossPrice'));
    assert.doesNotMatch(request.body, new RegExp(OMIT));
    return Response.json(message([{ type: 'output_text', text: JSON.stringify(result) }]));
  } });
  assert.deepEqual(await analyzer.analyze(input), result);
  result = { ...result, stopLossPrice: null };
  await assert.rejects(analyzer.analyze(input), /điểm SL không hợp lệ/);
  input.signal.setup.h1 = 'SHORT';
  await assert.rejects(analyzer.analyze(input), /Điểm vào sớm/);
  input.snapshot.m5.push({ ...input.snapshot.m5.at(-1), openTime: DECISION_TIME });
  await assert.rejects(analyzer.analyze(input), /Tín hiệu M5/);
  assert.equal(requests, 2);
  input.snapshot.m5.pop();
  input.snapshot.skipH4 = true;
  delete input.snapshot.h4;
  delete input.signal.setup.h4;
  input.signal.setup.h1 = 'LONG';
  result = { ...result, stopLossPrice: 102.5 };
  assert.deepEqual(await analyzer.analyze(input), result);
});

test('scored M5 review requests three integer components and rejects out-of-range grades', async () => {
  const context = market({
    side: 'LONG', candleTime: DECISION_TIME, observedAt: DECISION_TIME + 20_000,
    referencePrice: 104, stopDistance: 4, takeDistance: 6,
  });
  context.snapshot.m5 = candles(M5_MS).map(bar => ({ ...bar, volume: 200 }));
  let answer = { decision: 'approve', reason: 'Đà vừa phải.', stopLossPrice: 102,
    scores: { structure: 3, momentum: 1, room: 3 } };
  const analyzer = new OpenAIAnalyzer({ apiKey: SECRET, fetchImpl: async (_url, request) => {
    const { input, text } = JSON.parse(request.body);
    assert.equal(text.format.name, 'bingx_scored_trade_review');
    assert.deepEqual(text.format.schema.properties.scores.required, ['structure', 'momentum', 'room']);
    assert.equal(JSON.parse(input).candidate.indicators.relativeVolumeM5, 1);
    return Response.json(message([{ type: 'output_text', text: JSON.stringify(answer) }]));
  } });
  assert.deepEqual(await analyzer.analyze({ ...context, scoreRisk: true }), answer);
  for (const scores of [{ ...answer.scores, structure: 5 }, { ...answer.scores, room: 1.5 }, null]) {
    answer = { ...answer, scores };
    await assert.rejects(analyzer.analyze({ ...context, scoreRisk: true }), /điểm rủi ro/);
  }
});

test('scalp sends only the approved stop choices, bid/ask and computed indicators for M1 preapproval', async () => {
  const context = market({
    side: 'LONG', candleTime: DECISION_TIME, observedAt: DECISION_TIME + 20_000,
    scalp: { h4: 'SHORT', h1: 'LONG', level: 100, pullbackOpenTime: DECISION_TIME - 2 * M5_MS, triggerPrice: 104, barrier: 112, targetPrice: 111,
      stopPrices: [98.5, 99], private: OMIT },
    allowedStops: [99], book: { bid: 104, ask: 104.1, private: OMIT },
    indicators: { rsi14: 51, previousRsi14: 45, atr14M5: 2, atr14M15: 5, ema20M5: 102,
      ema20H1: 101, ema50H1: 100, relativeVolumeM5: 1.2, private: OMIT },
  });
  context.snapshot.m1 = candles(M1_MS);
  context.snapshot.m5 = candles(M5_MS);
  let chosenStop = 99;
  const analyzer = new OpenAIAnalyzer({ apiKey: SECRET, fetchImpl: async (_url, request) => {
    const body = JSON.parse(request.body);
    const input = JSON.parse(body.input);
    assert.match(body.instructions, /H1 xác định hướng/);
    assert.doesNotMatch(body.input, new RegExp(OMIT));
    assert.equal(input.candidate.timeframe, 'M1');
    if (context.snapshot.skipH4) {
      assert.equal(Object.hasOwn(input.candidate, 'h4'), false);
      assert.equal(Object.hasOwn(input.candles, 'h4'), false);
      assert.doesNotMatch(body.instructions, /H4/i);
    } else {
      assert.equal(input.candidate.h4, 'SHORT');
    }
    assert.equal(input.candidate.pullbackOpenTime, DECISION_TIME - 2 * M5_MS);
    assert.deepEqual(input.candidate.stopChoices, [99]);
    assert.equal(input.candidate.indicators.rsi14, 51);
    assert.deepEqual(input.candidate.book, { bid: 104, ask: 104.1 });
    assert.equal(input.candidate.triggered, true);
    assert.equal(input.candles.m1.at(-1)[0], DECISION_TIME - M1_MS);
    return Response.json(message([{ type: 'output_text', text: JSON.stringify({
      decision: 'approve', reason: 'H1 giữ được vùng hồi.', stopLossPrice: chosenStop,
    }) }]));
  } });
  assert.equal((await analyzer.analyze(context)).stopLossPrice, 99);
  context.snapshot.skipH4 = true;
  delete context.snapshot.h4;
  delete context.signal.scalp.h4;
  assert.equal((await analyzer.analyze(context)).stopLossPrice, 99);
  context.signal.scalp.h1 = 'SHORT';
  await assert.rejects(analyzer.analyze(context), /Dữ liệu chờ vào lệnh scalp/);
  context.signal.scalp.directionSource = 'AI';
  assert.equal((await analyzer.analyze(context)).stopLossPrice, 99);
  chosenStop = 98.5;
  await assert.rejects(analyzer.analyze(context), /SL ngoài danh sách/);
  context.signal.scalp.pullbackOpenTime -= M5_MS;
  await assert.rejects(analyzer.analyze(context), /Dữ liệu chờ vào lệnh scalp/);
});

test('AI direction reviews closed candles with a separate LONG/SHORT/WAIT schema', async () => {
  const series = (width, count) => Array.from({ length: count + 1 }, (_, index) => ({
    openTime: DECISION_TIME - (count - index) * width,
    open: 100 + index, low: 99 + index, high: 102 + index, close: 101 + index, volume: 100, private: OMIT,
  }));
  const snapshot = { h4: series(H4_MS, 220), h1: series(H1_MS, 60), m15: series(M15_MS, 35), m5: series(M5_MS, 60) };
  let requests = 0;
  let starts = 0;
  let direction = 'SHORT';
  const analyzer = new OpenAIAnalyzer({ apiKey: SECRET, fetchImpl: async (_url, request) => {
    requests++;
    assert.equal(requests, starts);
    const body = JSON.parse(request.body);
    const input = JSON.parse(body.input);
    assert.equal(body.text.format.name, 'bingx_scalp_direction');
    assert.deepEqual(body.text.format.schema.properties.direction.enum, ['LONG', 'SHORT', 'WAIT']);
    assert.equal(input.candles.m5.at(-1)[0], DECISION_TIME - M5_MS);
    assert.equal(input.candles.m15.at(-1)[0], DECISION_TIME - M15_MS);
    assert.equal(input.indicators.h1Trend, 'LONG');
    if (snapshot.skipH4) {
      assert.equal(Object.hasOwn(input.candles, 'h4'), false);
      assert.equal(Object.hasOwn(input.indicators, 'h4Trend'), false);
      assert.doesNotMatch(body.instructions, /H4/i);
    }
    assert.equal(input.indicators.relativeVolumeM5, 1);
    assert.doesNotMatch(body.input, new RegExp(OMIT));
    return Response.json(message([{ type: 'output_text', text: JSON.stringify({ direction, reason: 'Cấu trúc M15 đổi hướng.' }) }]));
  } });
  const context = { symbol: 'BTC-USDT', snapshot, candleTime: DECISION_TIME, onRequest: () => starts++ };
  assert.deepEqual(await analyzer.analyzeDirection(context), { direction: 'SHORT', reason: 'Cấu trúc M15 đổi hướng.' });
  direction = 'WAIT';
  assert.equal((await analyzer.analyzeDirection(context)).direction, 'WAIT');
  direction = 'BUY';
  await assert.rejects(analyzer.analyzeDirection(context), /hướng scalp sai định dạng/);
  await assert.rejects(analyzer.analyzeDirection({ ...context, snapshot: { ...snapshot, m15: [] } }), /Thiếu lịch sử M15/);
  assert.equal(starts, 3);
  snapshot.skipH4 = true;
  delete snapshot.h4;
  direction = 'LONG';
  assert.equal((await analyzer.analyzeDirection(context)).direction, 'LONG');
});

test('rejects incomplete, refused, malformed and out-of-schema answers', async () => {
  const responses = [
    Response.json({ status: 'incomplete', output: [] }),
    Response.json(message([{ type: 'refusal', refusal: OMIT }])),
    Response.json(message([{ type: 'output_text', text: '{' }])),
    Response.json(message([{ type: 'output_text', text: '{"decision":"approve","reason":"x","order":"buy"}' }])),
  ];
  for (const response of responses) {
    const analyzer = new OpenAIAnalyzer({ apiKey: SECRET, fetchImpl: async () => response });
    await assert.rejects(analyzer.analyze(market()), error => {
      assert.ok(error instanceof OpenAIAnalysisError);
      assert.doesNotMatch(error.message, new RegExp(OMIT));
      return true;
    });
  }
});

test('sanitizes HTTP errors and transport failures', async () => {
  const analyzer = new OpenAIAnalyzer({
    apiKey: SECRET,
    fetchImpl: async () => new Response(JSON.stringify({ error: { message: SECRET } }), { status: 401 }),
  });
  await assert.rejects(analyzer.analyze(market()), error => {
    assert.equal(error.message, 'OpenAI trả HTTP 401 khi phân tích.');
    return true;
  });
  const broken = new OpenAIAnalyzer({ apiKey: SECRET, fetchImpl: async () => { throw new Error(SECRET); } });
  await assert.rejects(broken.analyze(market()), error => {
    assert.ok(error instanceof OpenAIAnalysisError);
    assert.doesNotMatch(error.message, new RegExp(SECRET));
    return true;
  });
});

test('rejects a canceled review and stale candidate before any HTTP request', async () => {
  let requests = 0;
  let requestLogs = 0;
  const onRequest = () => requestLogs++;
  const analyzer = new OpenAIAnalyzer({
    apiKey: SECRET,
    fetchImpl: async () => { requests += 1; return outcome('skip', 'Dữ liệu thiếu.'); },
  });
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(analyzer.analyze({ ...market(), signalAbort: controller.signal, onRequest }), /Đã hủy/);
  const stale = market();
  stale.signal.candleTime -= M15_MS;
  await assert.rejects(analyzer.analyze({ ...stale, onRequest }), /Tín hiệu.*không hợp lệ/);
  assert.equal(requests, 0);
  assert.equal(requestLogs, 0);
});
