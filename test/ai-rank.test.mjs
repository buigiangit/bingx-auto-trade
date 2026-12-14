import assert from 'node:assert/strict';
import test from 'node:test';

import { AIRankObserver } from '../src/ai-rank.mjs';
import MODEL from '../src/ai-rank-model.json' with { type: 'json' };
import { M5_MS } from '../src/strategy.mjs';

function setup(t, side = 'LONG', time = MODEL.trainedUntil + 20_000) {
  let onQuote;
  const logs = [];
  const feed = {
    disconnects: 0,
    onQuote(listener) {
      onQuote = listener;
      return () => { onQuote = undefined; };
    },
  };
  const observer = new AIRankObserver({ feed, now: () => time,
    log(message) {
      const split = message.indexOf(' ');
      logs.push({ tag: message.slice(0, split), ...JSON.parse(message.slice(split + 1)) });
    },
  });
  t.after(() => observer.close());
  const candleTime = time - time % M5_MS;
  const m5 = Array.from({ length: 36 }, (_, index) => ({
    openTime: candleTime - (36 - index) * M5_MS, high: 50_025, low: 49_975,
    close: 49_980 + (index % 6) * 6, volume: 100,
  }));
  const candidate = { candleTime, side, entryCase: 'scalp', m5, decision: 'AI_SKIP', reason: 'Đà còn yếu.',
    ...(side === 'LONG' ? { stop: 49_850, target: 50_500 } : { stop: 50_150, target: 49_500 }) };
  const tick = (bid, ask, elapsed = 0) => {
    time += elapsed;
    feed.latest = { bid, ask, timestamp: time };
    onQuote(feed.latest);
  };
  return { logs, feed, observer, candidate, tick };
}

test('AI rank scores one executable candidate and measures net long TP from bid', t => {
  const { logs, observer, candidate, tick } = setup(t);
  tick(50_000, 50_001);
  observer.observe(candidate, observer.quote);
  observer.observe(candidate, observer.quote);
  assert.equal(logs.length, 2);
  const [, open] = logs;
  assert.equal(open.tag, '[AI_RANK_OPEN]');
  assert.ok(open.rank >= 0 && open.rank <= 100);
  assert.equal(open.trainingSamples, 286);
  assert.equal(open.reason, candidate.reason);
  assert.ok(Number.isFinite(open.expectedBps));
  tick(50_499, 50_501, 1_000);
  assert.equal(logs.length, 2);
  tick(50_501, 50_503, 1_000);
  const result = logs.at(-1);
  assert.equal(result.id, open.id);
  assert.equal(result.status, 'TP');
  assert.ok(result.netBps > 75 && result.netBps < 85);
});

test('AI rank handles short SL, expiry, and censored observations after lost quotes', t => {
  const { logs, observer, feed, candidate, tick } = setup(t, 'SHORT', MODEL.trainedUntil + 32 * 86_400_000);
  tick(49_999, 50_000);
  observer.observe(candidate, observer.quote);
  assert.equal(logs.at(-1).rank, null);
  tick(50_149, 50_151, 2_000);
  assert.equal(logs.at(-1).status, 'SL');
  assert.ok(logs.at(-1).netBps < -45);

  tick(49_999, 50_000, M5_MS);
  observer.observe({ ...candidate, candleTime: candidate.candleTime + M5_MS }, observer.quote);
  for (let index = 0; index < 90; index++) tick(49_999, 50_000, 10_000);
  assert.equal(logs.at(-1).status, 'TIME');
  assert.ok(logs.at(-1).netBps < -19);

  observer.observe({ ...candidate, candleTime: candidate.candleTime + 4 * M5_MS }, observer.quote);
  feed.disconnects++;
  tick(49_400, 49_401, 1_000);
  assert.equal(logs.at(-1).status, 'DATA_GAP');
  assert.equal(logs.at(-1).netBps, undefined);
});
