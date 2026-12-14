import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ImpulseResults } from '../src/impulse-results.mjs';
import { StateFile } from '../src/state.mjs';
import { M5_MS } from '../src/strategy.mjs';

const START = 1_800_000_000_000;
const SYMBOL = 'BTC-USDT';

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'bingx-impulse-results-'));
  const statePath = join(directory, 'impulse.json');
  const logs = [];
  let now = START;
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const tracker = () => new ImpulseResults({ statePath, symbol: SYMBOL, now: () => now, log: line => logs.push(line) });
  const book = (timestamp = now, bid = 100, ask = 100.1) => ({ timestamp, bid, ask, bidQty: 20, askQty: 20 });
  const signal = (side = 'LONG', timestamp = now) => {
    const quote = book(timestamp);
    return { symbol: SYMBOL, side, timestamp, triggerTime: timestamp - 800, quote,
      level: 99.9, stop: side === 'LONG' ? 99 : 101, target: side === 'LONG' ? 102 : 98,
      entry: side === 'LONG' ? quote.ask : quote.bid, score: 8, components: { speed: 3, flow: 3, room: 1, context: 1 },
      netRewardRisk: 1.5, atrM5: 1, displacement: 0.46, volumeRatio: 3, directionalFlow: 0.76,
      m5Close: START - M5_MS, h1Direction: 'SHORT', m15Direction: 'LONG' };
  };
  return { statePath, logs, tracker, book, signal, setNow: value => { now = value; } };
}

test('impulse LONG resolves at executable bid and includes modeled fees and slippage', t => {
  const { tracker, book, signal, setNow, logs, statePath } = fixture(t);
  const results = tracker();
  try {
    assert.equal(results.open(signal('LONG', START - 1_001)), undefined);
    const record = results.open(signal());
    assert.equal(record.id, `${SYMBOL}:${START}`);
    assert.equal(record.confirmationMs, 800);
    assert.equal(record.entry, 100.1);
    assert.ok(record.modeledEntry > record.entry);
    assert.deepEqual(record.components, { speed: 3, flow: 3, room: 1, context: 1 });
    assert.equal(record.m5Close, START - M5_MS);
    assert.equal(record.h1Direction, 'SHORT');
    assert.equal(results.open(signal('SHORT')), undefined);
    setNow(START + 1_000);
    assert.deepEqual(results.onQuote(book(undefined, 101.9, 102.1)), []);
    setNow(START + 2_000);
    const [closed] = results.onQuote(book(undefined, 102.05, 102.13));
    assert.deepEqual(closed.result, { status: 'TP', timestamp: START + 2_000, exit: 102.05, modeledExit: 101.998975,
      netBps: 174.5232 });
    assert.equal(results.open(signal()), undefined);
    assert.deepEqual(StateFile.read(statePath).records, [closed]);
    assert.match(logs[0], /^\[FAST_READY\]/);
    assert.match(logs[1], /^\[FAST_RESULT\].*"netBps":174\.5232/);
  } finally {
    results.close();
  }
});

test('impulse SHORT uses ask for the stop and ignores an out-of-order quote', t => {
  const { tracker, book, signal, setNow } = fixture(t);
  const results = tracker();
  try {
    results.open(signal('SHORT'));
    setNow(START + 2_000);
    assert.deepEqual(results.onQuote(book(undefined, 100.8, 100.95)), []);
    assert.deepEqual(results.onQuote(book(START + 1_000, 100.9, 101.1)), []);
    setNow(START + 3_000);
    const [closed] = results.onQuote(book(undefined, 100.96, 101.01));
    assert.equal(closed.result.status, 'SL');
    assert.equal(closed.result.exit, 101.01);
    assert.ok(closed.result.modeledExit > closed.result.exit);
    assert.ok(closed.result.netBps < -101);
  } finally {
    results.close();
  }
});

test('impulse paper outcomes expire after 15 minutes and censor a long book gap', t => {
  const { tracker, book, signal, setNow } = fixture(t);
  const results = tracker();
  try {
    results.open(signal());
    for (let elapsed = 10_000; elapsed < 900_000; elapsed += 10_000) {
      setNow(START + elapsed);
      assert.deepEqual(results.onQuote(book()), []);
    }
    setNow(START + 900_000);
    const [time] = results.onQuote(book(undefined, 102.1, 102.2));
    assert.equal(time.result.status, 'TIME');
    results.open(signal());
    setNow(START + 920_000);
    const [gap] = results.onQuote(book(undefined, 102.1, 102.2));
    assert.deepEqual(gap.result, { status: 'DATA_GAP', timestamp: START + 920_000, reason: 'quote_gap' });

    setNow(START + 4 * M5_MS);
    assert.ok(results.open(signal()));
    setNow(START + 4 * M5_MS + 10_001);
    const [stale] = results.tick();
    assert.equal(stale.result.status, 'DATA_GAP');
    assert.deepEqual(results.tick(), []);
  } finally {
    results.close();
  }
});

test('impulse restart labels saved open observations as unknown and keeps the candle deduplication', t => {
  const { tracker, signal, statePath, setNow, logs } = fixture(t);
  const first = tracker();
  first.open(signal());
  const interrupted = StateFile.read(statePath);
  first.close();
  const writer = new StateFile(statePath);
  try {
    writer.write(interrupted);
  } finally {
    writer.close();
  }
  setNow(START + 2_000);
  const resumed = tracker();
  try {
    const [record] = StateFile.read(statePath).records;
    assert.deepEqual(record.result, { status: 'DATA_GAP', timestamp: START + 2_000, reason: 'restart' });
    assert.match(logs.at(-1), /"reason":"restart"/);
    assert.equal(resumed.open(signal()), undefined);
    setNow(START + M5_MS);
    assert.ok(resumed.open(signal()));
    resumed.close();
    assert.equal(StateFile.read(statePath).records.at(-1).result.reason, 'worker_stop');
  } finally {
    resumed.close();
  }
});
