import assert from 'node:assert/strict';
import test from 'node:test';
import { assessProbability, SCALP_PROBABILITY_MODEL, validProbabilityModel } from '../src/scalp-probability.mjs';

const model = SCALP_PROBABILITY_MODEL;
const candidate = {
  symbol: 'BTC-USDT', side: 'LONG', now: model.trainedUntil + 1_000,
  bid: 47500, ask: 47502, stop: 47420, target: 47680, atr: 45,
};

test('probability weights produce a normalized forecast and reject this negative net edge', () => {
  assert.equal(validProbabilityModel(model), true);
  const result = assessProbability(model, candidate);
  assert.ok(Math.abs(result.tp + result.sl + result.timeout - 1) < 1e-12);
  assert.ok(result.expectedBps < 0);
  assert.equal(result.eligible, false);
  assert.equal(result.reason, 'EDGE');
});

test('probability declines stale, future, non-BTC and invalid inputs', () => {
  const score = override => assessProbability(model, { ...candidate, ...override });
  assert.equal(score({ now: model.trainedUntil - 1 }).reason, 'MODEL_STALE');
  assert.equal(score({ now: model.trainedUntil + 15 * 86_400_000 }).reason, 'MODEL_STALE');
  assert.equal(score({ symbol: 'ETH-USDT' }).reason, 'MODEL_STALE');
  assert.equal(score({ stop: 47502 }).reason, 'LEVELS');
  assert.equal(score({ atr: 0 }).reason, 'LEVELS');
});
