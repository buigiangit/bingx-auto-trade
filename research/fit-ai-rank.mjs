import { readFileSync } from 'node:fs';

const DAY = 86_400_000;
const LOOKBACK = 120 * DAY;
const BRANCHES = ['strict', 'scalp', 'm15_neutral', 'early', 'momentum'];
const COLS = 10;
const L2 = 0.10;
const mean = values => values.reduce((sum, value) => sum + value, 0) / values.length;
const dot = (features, weights) => features.reduce((sum, value, index) => sum + value * weights[index], 0);

const [file, cutoff] = process.argv.slice(2);
const trainedUntil = Date.parse(cutoff);
if (!file || !Number.isFinite(trainedUntil)) {
  throw new Error('Usage: node research/fit-ai-rank.mjs replay-with-rank-universe.json YYYY-MM-DD');
}
const { rankUniverse, assumptionsBps } = JSON.parse(readFileSync(file, 'utf8'));
if (assumptionsBps?.fee !== 5 || assumptionsBps?.slippage !== 5 || assumptionsBps?.spread !== 2
    || !Array.isArray(rankUniverse)) throw new Error('Expected a replay with 5 bp fee, 5 bp slippage and 2 bp spread.');
const rows = rankUniverse.filter(row => row.entryTime >= trainedUntil - LOOKBACK && row.labelEnd <= trainedUntil);
if (rows.length < 60 || rows.some(row => row.features?.length !== COLS || !row.features.every(Number.isFinite)
    || !Number.isFinite(row.netBps))) throw new Error('Missing or invalid training data.');

const center = Array.from({ length: COLS }, (_, index) => mean(rows.map(row => row.features[index])));
const scale = center.map((average, index) => Math.sqrt(mean(rows.map(row => (row.features[index] - average) ** 2))) || 1);
const matrix = rows.map(row => [1, ...row.features.map((value, index) =>
  Math.max(-5, Math.min(5, (value - center[index]) / scale[index])))]);
const weights = [mean(rows.map(row => row.netBps)), ...Array(COLS).fill(0)];
for (let step = 0; step < 450; step++) {
  const gradient = Array(COLS + 1).fill(0);
  for (let i = 0; i < rows.length; i++) {
    const error = dot(matrix[i], weights) - rows[i].netBps;
    for (let j = 0; j <= COLS; j++) gradient[j] += error * matrix[i][j];
  }
  for (let j = 0; j <= COLS; j++) weights[j] -= 0.05 * (gradient[j] / rows.length + (j ? L2 * weights[j] : 0));
}
const trainedBranches = new Set(rows.map(row => row.key === 'm15Neutral' ? 'm15_neutral' : row.key));
console.log(JSON.stringify({ trainedUntil, center, scale, weights,
  supportedBranches: BRANCHES.filter(branch => trainedBranches.has(branch)),
  reference: matrix.map(vector => dot(vector, weights)).sort((a, b) => a - b) }));
