import { setTimeout as pause } from 'node:timers/promises';
import { ImpulseDetector } from './impulse.mjs';
import { BingXImpulseFeed } from './impulse-feed.mjs';
import { ImpulseResults } from './impulse-results.mjs';
import { M1_MS } from './strategy.mjs';

const BOOK_GAP_MS = 5_000;
const RETRY_MS = 5_000;
const REFRESH_GRACE_MS = 4_000;
const LOG_INTERVAL_MS = 60_000;

function contractTick(contracts, symbol) {
  const contract = Array.isArray(contracts) ? contracts.find(item => item?.symbol === symbol) : undefined;
  const raw = contract?.pricePrecision;
  if (contract?.currency !== 'USDT' || !/^\d{1,2}$/.test(String(raw)) || Number(raw) > 18) {
    throw new Error('Chưa xác nhận được bước giá của hợp đồng USDT-M.');
  }
  return 10 ** -Number(raw);
}

export function startImpulseObserver({
  symbol, statePath, notional, readSnapshot, readContracts, now = Date.now, log,
  createFeed = (pair, handlers) => new BingXImpulseFeed(pair, handlers),
}) {
  const results = new ImpulseResults({ statePath, symbol, log, now });
  const stop = new AbortController();
  const { signal } = stop;
  const lastLog = new Map();
  let detector;
  let lastBookAt;
  let feed;
  let watchdog;

  function report(code, details = {}) {
    const at = now();
    if (at - (lastLog.get(code) ?? -Infinity) < LOG_INTERVAL_MS) return;
    lastLog.set(code, at);
    try { log(`[${code}] ${JSON.stringify({ symbol, ...details })}`); } catch { /* Diagnostics are optional. */ }
  }

  function observe(callback) {
    if (signal.aborted) return;
    try { callback(); } catch (error) {
      report('FAST_ERROR', { reason: error.message });
    }
  }

  function gap(reason) {
    lastBookAt = undefined;
    detector?.reset();
    results.invalidate(reason, now());
    report('FAST_DATA_GAP', { reason });
  }

  async function refresh() {
    while (!signal.aborted) {
      let delay = RETRY_MS;
      try {
        if (!detector) {
          const tickSize = contractTick(await readContracts(), symbol);
          if (signal.aborted) return;
          detector = new ImpulseDetector({ symbol, tickSize, notional });
        }
        const context = await readSnapshot();
        if (signal.aborted) return;
        detector.setSnapshot(context);
        report('FAST_CONTEXT', { lastM1: context.m1.at(-1).openTime, lastM5: context.m5.at(-1).openTime });
        const nextClose = context.m1.at(-1).openTime + 2 * M1_MS;
        delay = Math.max(RETRY_MS, nextClose + REFRESH_GRACE_MS - now());
      } catch (error) {
        if (signal.aborted) return;
        report('FAST_CONTEXT_WAIT', { reason: error.message });
      }
      try { await pause(delay, undefined, { signal }); } catch (error) {
        if (!signal.aborted) throw error;
      }
    }
  }

  function close() {
    if (signal.aborted) return;
    stop.abort();
    clearInterval(watchdog);
    try { feed?.close(); } finally { results.close(); }
  }

  try {
    feed = createFeed(symbol, {
      onBook: quote => observe(() => {
        const receivedAt = now();
        if (quote.timestamp >= receivedAt - 1_000 && quote.timestamp <= receivedAt + 250) {
          if (lastBookAt !== undefined && quote.timestamp - lastBookAt > BOOK_GAP_MS) gap('book_timeout');
          if (lastBookAt === undefined) report('FAST_BOOK', { time: quote.timestamp });
          lastBookAt = Math.max(lastBookAt ?? 0, quote.timestamp);
        }
        results.onQuote(quote);
        const verdict = detector?.onQuote(quote, receivedAt);
        if (verdict?.code === 'FAST_READY') {
          results.open({ ...verdict.signal, observedAt: receivedAt });
        } else if (verdict?.code) {
          const { code, ...details } = verdict;
          report(code === 'FAST_CONTEXT' ? 'FAST_CONTEXT_WAIT' : code, details);
        }
      }),
      onTrade: trade => observe(() => {
        if (detector?.onTrade(trade, now())) report('FAST_TRADE', { time: trade.timestamp });
      }),
      onGap: reason => observe(() => gap(reason)),
    });
    report('FAST_SHADOW', { minScore: 8, notional, session: 'paper_tracking' });
    feed.start();
    watchdog = setInterval(() => observe(() => {
      const at = now();
      if (lastBookAt !== undefined && at - lastBookAt > BOOK_GAP_MS) gap('book_timeout');
      results.tick(at);
    }), 1_000);
    watchdog.unref();
    void refresh().catch(error => report('FAST_ERROR', { reason: error.message }));
  } catch (error) {
    close();
    throw error;
  }
  return { close };
}
