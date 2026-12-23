import { resolve } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { DEFAULT_OPENAI_MODEL, OpenAIAnalyzer } from './ai.mjs';
import { AIRankObserver } from './ai-rank.mjs';
import { BingXClient } from './bingx.mjs';
import { LiveCandleFeed } from './candle-feed.mjs';
import { ExchangeTrader } from './exchange.mjs';
import { startImpulseObserver } from './impulse-observer.mjs';
import { DEFAULT_PAPER_CONFIG, PaperTrader } from './paper.mjs';
import { BingXPriceFeed } from './price-feed.mjs';
import { SCALP_PROBABILITY_MODEL } from './scalp-probability.mjs';
import { ENTRY_MODES, evaluate } from './strategy.mjs';
import { makeTelegramNotifier } from './telegram.mjs';

const STREAM_CHECK_INTERVAL_MS = 2_000;
const VST_TEST_RECONCILE_MS = 12_000;

async function waitForLiveUpdate(priceFeed, priceVersion, candleFeed, candleVersion, timeoutMs, signal) {
  const waitForPrice = async waitSignal => {
    await pause(STREAM_CHECK_INTERVAL_MS, undefined, { signal: waitSignal });
    return priceFeed.waitForPrice(priceVersion, timeoutMs - STREAM_CHECK_INTERVAL_MS, waitSignal);
  };
  if (!candleFeed) return waitForPrice(signal);
  if (candleFeed.version !== candleVersion) return;
  const candleReady = new AbortController();
  const unsubscribe = candleFeed.onUpdate(() => candleReady.abort());
  try {
    await waitForPrice(AbortSignal.any([signal, candleReady.signal]));
  } catch (error) {
    if (signal.aborted || !candleReady.signal.aborted) throw error;
  } finally {
    unsubscribe();
  }
}

const HELP = `Bot BingX USDT-M H4/H1/M15/M5
  paper  [--ai] [--symbol BTC-USDT] [--state PATH] [--once]
         [--equity 1000] [--risk-percent 0.5] [--max-notional-multiple 1]
         [--fee-bps 5] [--slippage-bps 2] [--reward-risk 1.5] [--poll-seconds 30]
  status [--symbol BTC-USDT] [--state PATH]
  check  --mode vst|live [--symbol BTC-USDT]
  analyze [--symbol BTC-USDT] [--mode vst|live] [--reward-risk 1.5]
  vst    --notional USDT [--ai] [--symbol BTC-USDT] [--state PATH] [--once]
         [--reward-risk 1.5] [--poll-seconds 10] [--entry-mode strict|early|scalp|combined]
  vst-test --confirm-vst-test-order --notional USDT [--side long|short] [--symbol BTC-USDT] [--state PATH]
  live   --confirm-live-orders --notional USDT [--ai] [--symbol BTC-USDT] [--state PATH]
         [--once] [--reward-risk 1.5] [--poll-seconds 10] [--entry-mode strict|early|scalp|combined]

Các lệnh check, vst, vst-test và live dùng BINGX_API_KEY và BINGX_API_SECRET.
Lệnh analyze và tùy chọn --ai dùng OPENAI_API_KEY, có thể đặt OPENAI_MODEL.
Chế độ early, scalp và combined cần --ai. Có thể đặt qua BINGX_ENTRY_MODE. Mặc định là strict.
`;

const STATE_OPTIONS = { symbol: { type: 'string' }, state: { type: 'string' } };
const RUN_OPTIONS = {
  ...STATE_OPTIONS,
  once: { type: 'boolean' },
  ai: { type: 'boolean' },
  'reward-risk': { type: 'string' },
  'poll-seconds': { type: 'string' },
};
const EXCHANGE_OPTIONS = { ...RUN_OPTIONS, notional: { type: 'string' }, 'entry-mode': { type: 'string' } };
const OPTIONS = {
  paper: {
    ...RUN_OPTIONS,
    equity: { type: 'string' },
    'risk-percent': { type: 'string' },
    'max-notional-multiple': { type: 'string' },
    'fee-bps': { type: 'string' },
    'slippage-bps': { type: 'string' },
  },
  status: STATE_OPTIONS,
  check: { symbol: { type: 'string' }, mode: { type: 'string' } },
  analyze: {
    symbol: { type: 'string' }, mode: { type: 'string' }, 'reward-risk': { type: 'string' },
  },
  vst: EXCHANGE_OPTIONS,
  'vst-test': { ...STATE_OPTIONS, notional: { type: 'string' }, side: { type: 'string' },
    'confirm-vst-test-order': { type: 'boolean' } },
  live: { ...EXCHANGE_OPTIONS, 'confirm-live-orders': { type: 'boolean' } },
};

function decimal(raw, name, { min = 0, max = 1e12, exclusiveMin = false } = {}) {
  if (!/^\d{1,13}(?:\.\d{1,16})?$/.test(raw ?? '')) {
    throw new Error(`--${name} cần là số thập phân, ví dụ 25 hoặc 1.5.`);
  }
  const value = Number(raw);
  if (value < min || (exclusiveMin && value === min) || value > max) {
    throw new Error(`--${name} nằm ngoài phạm vi hỗ trợ.`);
  }
  return value;
}

function credentials(env) {
  const { BINGX_API_KEY: apiKey, BINGX_API_SECRET: secret } = env;
  if (!/^[!-~]+$/.test(apiKey ?? '') || !/^[!-~]+$/.test(secret ?? '')) {
    throw new Error('Thiết lập BINGX_API_KEY và BINGX_API_SECRET trên máy chạy bot.');
  }
  return { apiKey, secret };
}

function openAI(env) {
  const apiKey = env.OPENAI_API_KEY;
  if (typeof apiKey !== 'string' || !/^[!-~]+$/.test(apiKey)) {
    throw new Error('Thiết lập OPENAI_API_KEY trong .env hoặc biến môi trường.');
  }
  const model = env.OPENAI_MODEL?.trim() || DEFAULT_OPENAI_MODEL;
  return { model, analyzer: new OpenAIAnalyzer({ apiKey, model }) };
}

function rows(payload, wrapper) {
  const value = Array.isArray(payload) ? payload : payload?.[wrapper];
  if (!Array.isArray(value)) throw new Error(`BingX trả danh sách ${wrapper} không hợp lệ.`);
  return value;
}

async function checkAccount(symbol, mode, env, out) {
  if (!['vst', 'live'].includes(mode)) throw new Error('Dùng --mode vst hoặc --mode live.');
  const client = new BingXClient({ mode, ...credentials(env) });
  const positionMode = await client.signedGet('/openApi/swap/v1/positionSide/dual');
  const dual = positionMode?.dualSidePosition;
  if (![true, false, 'true', 'false'].includes(dual)) {
    throw new Error('BingX trả chế độ vị thế không hợp lệ.');
  }
  const orders = rows(await client.signedGet('/openApi/swap/v2/trade/openOrders', { symbol }), 'orders');
  const positions = rows(await client.signedGet('/openApi/swap/v2/user/positions', { symbol }), 'positions');
  if (orders.some(order => order?.symbol !== symbol)) {
    throw new Error('BingX trả lệnh không khớp hợp đồng.');
  }
  let openPositions = 0;
  for (const position of positions) {
    if (position?.symbol !== symbol || !/^-?\d+(?:\.\d+)?$/.test(String(position.positionAmt))) {
      throw new Error('BingX trả vị thế không hợp lệ.');
    }
    if (Number(position.positionAmt) !== 0) openPositions++;
  }
  out(JSON.stringify({ mode, symbol, oneWay: dual === false || dual === 'false', openOrders: orders.length, openPositions }));
}

function paperConfig(values) {
  const config = { ...DEFAULT_PAPER_CONFIG };
  if (values.equity !== undefined) config.initialEquity = decimal(values.equity, 'equity', { exclusiveMin: true });
  if (values['risk-percent'] !== undefined) {
    config.riskFraction = decimal(values['risk-percent'], 'risk-percent', { exclusiveMin: true, max: 100 }) / 100;
  }
  if (values['max-notional-multiple'] !== undefined) {
    config.maxNotionalMultiple = decimal(values['max-notional-multiple'], 'max-notional-multiple', { exclusiveMin: true });
  }
  if (values['fee-bps'] !== undefined) config.feeBps = decimal(values['fee-bps'], 'fee-bps', { max: 9999 });
  if (values['slippage-bps'] !== undefined) {
    config.slippageBps = decimal(values['slippage-bps'], 'slippage-bps', { max: 9999 });
  }
  return config;
}

export async function run(args, {
  env = process.env, out = console.log, err = console.error, signal = new AbortController().signal,
  getClient = config => new BingXClient(config), reconcileOnly = false,
} = {}) {
  const [command, ...rest] = args;
  if (!command || ['help', '--help', '-h'].includes(command) || (rest.length === 1 && rest[0] === '--help')) {
    out(HELP);
    return 0;
  }

  let trader, priceFeed, candleFeed, telegram, rankObserver, impulseObserver;
  try {
    if (!Object.hasOwn(OPTIONS, command)) throw new Error('Lệnh không hợp lệ. Dùng --help.');
    const { values, tokens } = parseArgs({ args: rest, options: OPTIONS[command], tokens: true });
    if (new Set(tokens.map(t => t.name)).size !== tokens.length) throw new Error('Tham số bị lặp.');
    const symbol = (values.symbol ?? 'BTC-USDT').trim().toUpperCase();
    if (!/^[A-Z0-9]{1,30}-USDT$/.test(symbol)) throw new Error('--symbol cần có dạng BTC-USDT.');
    const vstTest = command === 'vst-test';
    const mode = command === 'status' ? 'paper' : vstTest ? 'vst' : command;
    const statePath = values.state ?? `.state/bingx-${mode}-${symbol}.json`;
    if (command === 'status') {
      out(JSON.stringify(PaperTrader.readStatus(statePath, symbol)));
      return 0;
    }
    if (command === 'check') {
      await checkAccount(symbol, values.mode, env, out);
      return 0;
    }
    if (command === 'live' && values['confirm-live-orders'] !== true) {
      throw new Error('Chế độ live cần --confirm-live-orders.');
    }
    let testSide;
    if (vstTest) {
      if (values['confirm-vst-test-order'] !== true) throw new Error('Lệnh vst-test cần --confirm-vst-test-order.');
      testSide = (values.side ?? 'long').toUpperCase();
      if (!['LONG', 'SHORT'].includes(testSide)) throw new Error('Dùng --side long hoặc --side short.');
    }
    const rewardRisk = decimal(values['reward-risk'] ?? '1.5', 'reward-risk', { exclusiveMin: true });
    if (command === 'analyze') {
      const mode = values.mode ?? 'live';
      if (!['vst', 'live'].includes(mode)) throw new Error('Dùng --mode vst hoặc --mode live.');
      const { model, analyzer } = openAI(env);
      const client = new BingXClient({ mode });
      const snapshot = await client.snapshot(symbol);
      const candidate = evaluate(snapshot.h4, snapshot.h1, snapshot.m15, rewardRisk);
      const result = await analyzer.analyze({ symbol, snapshot, signal: candidate, signalAbort: signal });
      out(JSON.stringify({ symbol, mode, model, candidate, ...result }));
      return 0;
    }
    const pollSeconds = decimal(values['poll-seconds'] ?? (command === 'paper' ? '30' : '10'),
      'poll-seconds', { min: 10, max: 60 });
    if (!Number.isInteger(pollSeconds)) throw new Error('--poll-seconds cần từ 10 đến 60 giây và là số nguyên.');
    const entryMode = command === 'paper' || vstTest ? 'strict' : values['entry-mode'] ?? (env.BINGX_ENTRY_MODE?.trim() || 'strict');
    if (!ENTRY_MODES.includes(entryMode)) throw new Error('Dùng --entry-mode hoặc BINGX_ENTRY_MODE với giá trị strict, early, scalp hoặc combined.');
    if (entryMode !== 'strict' && !values.ai) throw new Error(`Chế độ ${entryMode} cần --ai để duyệt tín hiệu và đặt SL.`);

    const log = message => err(`${new Date().toISOString()} ${message}`);
    let lastCycleKey;
    let lastCycleLogAt = 0;
    const logCycle = message => {
      const now = Date.now();
      const key = /^\[([A-Z0-9_]+)\]/.exec(message)?.[1] ?? message;
      if (key === lastCycleKey && now - lastCycleLogAt < 60_000) return;
      lastCycleKey = key;
      lastCycleLogAt = now;
      log(message);
    };
    const ai = values.ai ? openAI(env) : null;
    const entryFilter = ai ? (context, { onRequest } = {}) => ai.analyzer.analyze({ ...context, signalAbort: signal, onRequest }) : undefined;
    const hasScalp = entryMode === 'scalp' || entryMode === 'combined';
    const useAiDirection = hasScalp && env.BINGX_SCALP_AI_DIRECTION?.trim() === 'true';
    const directionFilter = useAiDirection
      ? (context, { onRequest }) => ai.analyzer.analyzeDirection({ ...context, signalAbort: signal, onRequest })
      : undefined;
    const probabilityModel = entryMode === 'combined' && symbol === SCALP_PROBABILITY_MODEL.symbol
      && env.BINGX_PROBABILITY_ENTRY?.trim() === 'true' ? SCALP_PROBABILITY_MODEL : undefined;
    const skipH4 = ['vst', 'live'].includes(command) && env.BINGX_SKIP_H4?.trim() === 'true';
    const useM15Neutral = entryMode === 'combined' && env.BINGX_M15_NEUTRAL_ENTRY?.trim() === 'true';
    const rawEntryScore = env.BINGX_AI_MIN_SCORE?.trim();
    const scoreEntries = entryMode === 'combined' && (command === 'live' || (command === 'vst' && rawEntryScore !== undefined));
    let minEntryScore;
    if (scoreEntries) {
      const threshold = rawEntryScore ?? '8';
      minEntryScore = /^(?:[0-9]|10)$/.test(threshold) ? Number(threshold) : Infinity;
    }
    let cycle;
    if (command === 'paper') {
      const client = getClient({ mode: 'paper' });
      trader = new PaperTrader({ statePath, symbol, rewardRisk, config: paperConfig(values) });
      cycle = async () => {
        const snapshot = await client.snapshot(symbol);
        const events = entryFilter ? await trader.advanceWithAI(snapshot, entryFilter) : trader.advance(snapshot);
        for (const event of events) out(JSON.stringify(event));
        if (values.once) out(JSON.stringify(trader.status()));
      };
    } else {
      decimal(values.notional, 'notional', { exclusiveMin: true });
      const creds = credentials(env);
      const client = getClient({ mode, ...creds });
      if (command === 'live' && !values.once && !reconcileOnly) {
        priceFeed = new BingXPriceFeed(symbol, { stream: hasScalp ? 'bookTicker' : 'lastPrice' });
      }
      const marketNow = () => {
        try { return client.now(); } catch { return Date.now(); }
      };
      if (priceFeed && entryMode === 'combined') {
        candleFeed = new LiveCandleFeed({ symbol, now: marketNow, log,
          read: signal => client.snapshot(symbol,
            { includeH4: !skipH4, includeM5: true, includeM1: true, reuseClock: true, signal }),
        });
      }
      if (priceFeed && entryMode === 'combined' && symbol === 'BTC-USDT' && ai
          && env.BINGX_AI_RANK_OBSERVE?.trim() === 'true') {
        rankObserver = new AIRankObserver({ feed: priceFeed, log });
      }
      telegram = makeTelegramNotifier({ env, statePath, log });
      trader = new ExchangeTrader({
        statePath, symbol, rewardRisk, client, accountIdentity: creds.apiKey,
        notional: values.notional, entryFilter, directionFilter, intrabar: true, maySubmit: () => !signal.aborted,
        priceFeed, candleFeed, entryMode, onFill: telegram?.record, reviewLog: ai ? log : undefined,
        probabilityModel, skipH4, useM15Neutral, rankObserver, minEntryScore,
        momentumLog: entryMode === 'combined' || (entryMode === 'scalp' && env.BINGX_MOMENTUM_SHADOW?.trim() === 'true')
          ? log : undefined,
      });
      telegram?.start();
      if (vstTest) {
        const deadline = Date.now() + VST_TEST_RECONCILE_MS;
        for (;;) {
          try {
            const result = await trader.testVstFill(testSide);
            log(`[VST_TEST] ${result.message}`);
            return result.confirmed ? 0 : 1;
          } catch (error) {
            if (trader.canScanFast || Date.now() >= deadline || signal.aborted) throw error;
            // A saved pending intent makes subsequent calls reconcile without submitting another order.
            await pause(1_000, undefined, { signal });
          }
        }
      }
      priceFeed?.start();
      candleFeed?.start();
      if (priceFeed && entryMode === 'combined' && env.BINGX_IMPULSE_SHADOW?.trim() === 'true') {
        try {
          impulseObserver = startImpulseObserver({
            symbol, statePath: `${statePath}.impulse-shadow.json`, notional: Number(values.notional), log,
            readContracts: () => client.publicGet('/openApi/swap/v2/quote/contracts', { symbol }),
            readSnapshot: () => client.snapshot(symbol, {
              includeH4: false, includeM5: true, includeM1: true, reuseClock: true, rollingM1: true,
            }),
            now: marketNow,
          });
        } catch (error) {
          log(`[FAST_ERROR] ${symbol} ${error.message}`);
        }
      }
      cycle = async () => logCycle(await trader.cycle());
    }

    const entryDetails = [entryMode !== 'strict' && `entry ${entryMode}`, useAiDirection && 'AI chọn hướng',
      probabilityModel && 'probability', skipH4 && 'bỏ H4', useM15Neutral && 'm15_neutral',
      reconcileOnly && 'chỉ đối soát vị thế',
      rankObserver && 'AI Rank giả lập',
      impulseObserver && 'xung lực giả lập',
      minEntryScore === Infinity ? 'BINGX_AI_MIN_SCORE sai định dạng'
        : minEntryScore !== undefined && `điểm vào lệnh ≥ ${minEntryScore}/10`].filter(Boolean);
    log([`${command.toUpperCase()} ${symbol}`, ...(ai ? [`AI ${ai.model}`] : []), ...entryDetails, statePath].join(' · '));
    while (!signal.aborted) {
      if (reconcileOnly && trader.canScanFast) {
        log(`[BINGX_MARKET_DRAINED] ${symbol} đã đối soát xong. Dừng theo dõi mã này.`);
        return 0;
      }
      const priceVersion = priceFeed?.version;
      const candleVersion = candleFeed?.version;
      let waitForPrice = false;
      try {
        await cycle();
        if (values.once) return 0;
        if (reconcileOnly && trader.canScanFast) continue;
        waitForPrice = Boolean(priceFeed && trader.canScanFast);
      } catch (error) {
        logCycle(error.message);
        if (values.once) return 1;
      }
      const pollMs = pollSeconds * 1_000;
      if (waitForPrice) {
        await waitForLiveUpdate(priceFeed, priceVersion, candleFeed, candleVersion, pollMs, signal);
      } else {
        await pause(pollMs, undefined, { signal });
      }
    }
    return 0;
  } catch (error) {
    if (signal.aborted) return 0;
    err(error.message);
    return 1;
  } finally {
    const candleClose = candleFeed?.close();
    try { impulseObserver?.close(); } catch (error) { err(`[FAST_ERROR] ${error.message}`); }
    rankObserver?.close();
    priceFeed?.close();
    try { await trader?.close(); } finally {
      await telegram?.close();
      await candleClose;
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const shutdown = new AbortController();
  const stop = () => shutdown.abort();
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  try {
    process.exitCode = await run(process.argv.slice(2), { signal: shutdown.signal });
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
}
