import { loadCandles, replayPullbacks } from './pullback-replay.mjs';

const DAY_MS = 86_400_000;
const WINDOW_DAYS = 120;
const L2 = 0.06;
const OUTCOMES = ['TP', 'SL', 'TIME'];
const COSTS = { fee: 5, slippage: 5, spread: 2 };
const mean = values => values.reduce((sum, value) => sum + value, 0) / values.length;

function fitOutcomeModel(rows, features) {
  const matrix = rows.map(features);
  if (!matrix.length) throw new Error('No training samples.');
  const dimension = matrix[0].length;
  const centers = Array.from({ length: dimension }, (_, column) => mean(matrix.map(row => row[column])));
  const scales = centers.map((center, column) =>
    Math.sqrt(mean(matrix.map(row => (row[column] - center) ** 2))) || 1);
  const vector = values => [1, ...values.map((value, column) =>
    Math.max(-5, Math.min(5, (value - centers[column]) / scales[column])))];
  const design = matrix.map(vector);
  const labels = rows.map(row => OUTCOMES.indexOf(row.label));
  const weights = OUTCOMES.map(() => Array(dimension + 1).fill(0));
  const probabilities = input => {
    const logits = weights.map(weight => weight.reduce((sum, value, index) => sum + value * input[index], 0));
    const max = Math.max(...logits);
    const mass = logits.map(logit => Math.exp(logit - max));
    const total = mass.reduce((a, b) => a + b, 0);
    return mass.map(value => value / total);
  };

  for (let epoch = 0; epoch < 320; epoch++) {
    const gradients = OUTCOMES.map(() => Array(dimension + 1).fill(0));
    for (let index = 0; index < design.length; index++) {
      const input = design[index];
      const predicted = probabilities(input);
      for (let outcome = 0; outcome < OUTCOMES.length; outcome++) {
        const error = predicted[outcome] - Number(outcome === labels[index]);
        for (let column = 0; column < input.length; column++) {
          gradients[outcome][column] += error * input[column];
        }
      }
    }
    for (let outcome = 0; outcome < OUTCOMES.length; outcome++) {
      for (let column = 0; column <= dimension; column++) {
        const shrinkage = column === 0 ? 0 : L2 * weights[outcome][column];
        weights[outcome][column] -= 0.25 * (gradients[outcome][column] / design.length + shrinkage);
      }
    }
  }
  return { centers, scales, weights };
}

const csv = process.argv[2];
if (!csv) throw new Error('Usage: node research/fit-live-probability.mjs BTC-USDT-M1.csv');
const minutes = loadCandles(csv);
if (minutes.length < (WINDOW_DAYS + 35) * 24 * 60) throw new Error('Need 155 days of contiguous BTC-USDT M1 candles.');
const trainedUntil = minutes.at(-1).openTime + 60_000;
const { rows } = replayPullbacks(minutes, COSTS);
const training = rows.filter(row => row.entryTime >= trainedUntil - WINDOW_DAYS * DAY_MS && row.labelEnd <= trainedUntil);
const counts = OUTCOMES.map(label => training.filter(row => row.label === label).length);
if (training.length < 80 || counts.some(count => count === 0)) throw new Error('Insufficient training outcomes.');
const { centers, scales, weights } = fitOutcomeModel(training, row => row.distance);
const stopGapBps = mean(training.filter(row => row.label === 'SL').map(row => row.netBps - row.loss));
const timeoutBps = mean(training.filter(row => row.label === 'TIME').map(row => row.netBps));
console.log(JSON.stringify({
  version: 1, symbol: 'BTC-USDT', horizonMinutes: 15, trainedUntil, samples: training.length, counts,
  centers, scales, weights, stopGapBps, timeoutBps,
}, null, 2));
