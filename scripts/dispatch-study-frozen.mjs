import { readdir, readFile, writeFile } from 'node:fs/promises';
import { schedule } from '../schedule.mjs';
import { runFollowup } from './forecast-followup.mjs';

const dayMs = 86400000;
const hourMs = 3600000;
const localOffset = 5.5 * hourMs;
const pump = { powerKw: 25, duration: 4, earliest: 7, deadline: 21, baseline: 17 };
const raw = new URL('../data/raw/', import.meta.url);
const load = async url => JSON.parse((await readFile(url, 'utf8')).replace(/^\uFEFF/, ''));
const files = (await readdir(raw)).filter(name => /^15-Minutes-Report.*\.json$/.test(name)).sort();
files.push('../fossil-share-dec-2024.json');
const dispatch = new Map();
for (const file of files) {
  for (const { date, shares } of await load(new URL(file, raw))) {
    const stamp = Date.parse(date);
    if (!Number.isFinite(stamp) || dispatch.has(stamp) || shares.length !== 24 ||
        shares.some(value => !Number.isFinite(value) || value < 0 || value > 1)) {
      throw new Error(`Invalid or duplicate dispatched day ${date}`);
    }
    dispatch.set(stamp, shares);
  }
}

const weatherRuns = new Map();
const weatherFolder = new URL('weather-runs/', raw);
for (const file of (await readdir(weatherFolder)).filter(name => /^\d{4}-\d{2}-\d{2}\.json$/.test(name))) {
  const date = Date.parse(file.slice(0, -5));
  const run = await load(new URL(file, weatherFolder));
  if (run.length !== 2) throw new Error(`Expected two sites in ${file}`);
  const sites = run.map(({ hourly, hourly_units }) => {
    const solar = hourly.shortwave_radiation;
    const wind = hourly.wind_speed_100m;
    if (hourly_units.shortwave_radiation !== 'W/m²' || hourly_units.wind_speed_100m !== 'm/s' ||
        hourly.time.length !== 48 || hourly.time.length !== solar.length || solar.length !== wind.length ||
        !hourly.time.every((time, i) => Date.parse(time + 'Z') === date - dayMs + i * hourMs)) {
      throw new Error(`Unexpected weather units, timestamps or column lengths in ${file}`);
    }
    return new Map(hourly.time.map((time, i) => [Date.parse(time + 'Z'), [solar[i], wind[i]]]));
  });
  weatherRuns.set(date, sites);
}

let reservoir = new Map();
try {
  const archive = await load(new URL('reservoir-levels.json', raw));
  reservoir = new Map(archive.map(record => [Date.parse(record.date), record.storageGwh]));
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}
function storageFromPriorReport(stamp) {
  for (let age = 2; age <= 7; age++) {
    const value = reservoir.get(stamp - age * dayMs);
    if (Number.isFinite(value)) return value;
  }
  return null;
}

function weatherAt(sites, localHour) {
  // Radiation is an average over the preceding UTC hour. The two overlapping
  // intervals cover half the local hour each. Interpolate wind at its midpoint.
  const utc = localHour - localOffset;
  const boundary = Math.ceil(utc / hourMs) * hourMs;
  return sites.flatMap(site => {
    const left = site.get(boundary);
    const right = site.get(boundary + hourMs);
    if (!left || !right || [...left, ...right].some(value => !Number.isFinite(value))) return [null, null];
    return [(left[0] + right[0]) / 2 / 800, (Math.min(left[1], 18) / 12) ** 3];
  });
}

const candidates = [];
for (const [stamp, actual] of [...dispatch].sort(([a], [b]) => a - b)) {
  const day1 = dispatch.get(stamp - dayMs);
  const day2 = dispatch.get(stamp - 2 * dayMs);
  const week = Array.from({length: 7}, (_, index) => dispatch.get(stamp - (index + 2) * dayMs)).filter(Boolean);
  if (!day1 || !day2 || week.length < 5) continue;
  const weekend = [0, 6].includes(new Date(stamp).getUTCDay()) ? 1 : 0;
  const sites = weatherRuns.get(stamp);
  const weather = sites && actual.map((_, hour) => weatherAt(sites, stamp + hour * hourMs));
  const weatherComplete = Boolean(weather?.every(row => row.every(Number.isFinite)));
  const storage = storageFromPriorReport(stamp);
  const features = actual.map((_, hour) => {
    const angle = hour * Math.PI / 12;
    const hourPattern = [Math.sin(angle), Math.cos(angle), Math.sin(angle * 2), Math.cos(angle * 2),
      Math.sin(angle * 3), Math.cos(angle * 3)];
    return [1, ...hourPattern, weekend, weekend * Math.cos(angle), day2[hour],
      week.reduce((sum, day) => sum + day[hour], 0) / week.length];
  });
  candidates.push({ stamp, actual, day1, day2, features, weather, weatherComplete, storage });
}

function fit(days, feature, penalty) {
  const width = feature(days[0], 0).length;
  const matrix = Array.from({ length: width }, () => Array(width + 1).fill(0));
  let count = 0;
  for (const day of days) for (let hour = 0; hour < day.actual.length; hour++) {
    const x = feature(day, hour);
    const y = day.actual[hour];
    for (let i = 0; i < width; i++) {
      for (let j = 0; j < width; j++) matrix[i][j] += x[i] * x[j];
      matrix[i][width] += x[i] * y;
    }
    count++;
  }
  for (let i = 1; i < width; i++) matrix[i][i] += penalty * count;
  for (let i = 0; i < width; i++) {
    const pivot = matrix[i][i];
    if (pivot <= 0) throw new Error('Ridge regression matrix is singular');
    matrix[i] = matrix[i].map(value => value / pivot);
    for (let j = 0; j < width; j++) {
      if (i === j) continue;
      const factor = matrix[j][i];
      matrix[j] = matrix[j].map((value, k) => value - factor * matrix[i][k]);
    }
  }
  const weights = matrix.map(row => row[width]);
  return day => day.actual.map((_, hour) => Math.max(0, Math.min(1,
    feature(day, hour).reduce((sum, value, i) => sum + value * weights[i], 0))));
}

const plain = (day, hour) => day.features[hour];
const weather = (day, hour) => [...plain(day, hour), ...day.weather[hour]];
const storage = (day, hour) => [...weather(day, hour), (day.storage ?? 900) / 1000, Number(day.storage === null),
  ((day.storage ?? 900) / 1000) * Math.cos(hour * Math.PI / 12)];
const from = Date.parse('2024-12-01');
const split = Date.parse('2025-01-01');
const training = candidates.filter(day => day.stamp < from && day.weatherComplete);
const validation = candidates.filter(day => day.stamp >= from && day.stamp < split - dayMs && day.weatherComplete);
const test = candidates.filter(day => day.stamp >= split && day.weatherComplete);
if (training.length < 30 || validation.length < 14 || test.length < 20) throw new Error('Insufficient aligned data');

function observedCost(shares, start, job) {
  return shares.slice(start, start + job.duration).reduce((sum, share) => sum + job.powerKw * share, 0);
}
const iso = stamp => new Date(stamp).toISOString().slice(0, 10);
function score(days, predict, minimumBenefit = 0, job = pump) {
  const results = days.map(day => {
    const forecast = predict(day);
    const option = schedule(job, forecast, 1);
    const start = option.change < -minimumBenefit ? option.start : job.baseline;
    const observed = observedCost(day.actual, start, job);
    const regret = observed - schedule(job, day.actual, 1).recommendedScore;
    return { date: iso(day.stamp), start, regret,
      change: observed - observedCost(day.actual, job.baseline, job),
      absError: forecast.reduce((sum, value, hour) => sum + Math.abs(value - day.actual[hour]), 0) / 24,
      squaredError: forecast.reduce((sum, value, hour) => sum + (value - day.actual[hour]) ** 2, 0) / 24 };
  });
  const avg = key => results.reduce((sum, row) => sum + row[key], 0) / results.length;
  const tolerance = 1e-7;
  return { days: results.length, maePp: avg('absError') * 100, rmsePp: Math.sqrt(avg('squaredError')) * 100,
    meanChangeKwh: avg('change'), meanRegretKwh: avg('regret'),
    improved: results.filter(row => row.change < -tolerance).length,
    worsened: results.filter(row => row.change > tolerance).length,
    shifted: results.filter(row => row.start !== job.baseline).length, results };
}
const learned = [['Calendar + dispatch', plain], ['Calendar + dispatch + weather', weather]];
if (training.filter(day => day.storage !== null).length >= 30 &&
    validation.filter(day => day.storage !== null).length >= 14 &&
    test.filter(day => day.storage !== null).length >= 20) {
  learned.push(['Calendar + dispatch + weather + storage', storage]);
}
const models = [
  { name: 'Current previous-day baseline', predict: day => day.day1, minimumBenefit: 0 },
  { name: 'Two-day persistence', predict: day => day.day2, minimumBenefit: 0 },
];
const filteredBaseline = [0, 1, 2, 4].map(minimumBenefit => ({
  minimumBenefit,
  validate: score(validation, day => day.day1, minimumBenefit),
})).sort((a, b) => a.validate.meanRegretKwh - b.validate.meanRegretKwh)[0];
models.push({ name: 'Previous day + validation threshold', predict: day => day.day1,
  minimumBenefit: filteredBaseline.minimumBenefit });
for (const [name, feature] of learned) {
  const options = [];
  for (const penalty of [0.0001, 0.001, 0.01, 0.05]) {
    const predict = fit(training, feature, penalty);
    for (const minimumBenefit of [0, 1, 2, 4]) {
      options.push({ predict, penalty, minimumBenefit, validation: score(validation, predict, minimumBenefit) });
    }
  }
  options.sort((a, b) => a.validation.meanRegretKwh - b.validation.meanRegretKwh ||
    a.validation.maePp - b.validation.maePp);
  const best = options[0];
  // Refit only on dates whose full dispatch can precede the first test recommendation.
  models.push({ name, ...best, predict: fit([...training, ...validation.filter(day => day.stamp < split - dayMs)], feature, best.penalty) });
}
const report = {
  input: { dispatchDays: dispatch.size, weatherAlignedDays: candidates.filter(day => day.weatherComplete).length,
    reservoirRecords: reservoir.size, weatherSource: 'Open-Meteo ECMWF IFS, preceding day 00:00 UTC runs', pump },
  splits: Object.fromEntries(Object.entries({ training, validation, test }).map(([key, days]) =>
    [key, { days: days.length, first: iso(days[0].stamp), last: iso(days.at(-1).stamp),
      storageAvailable: days.filter(day => day.storage !== null).length }])),
  models: models.map(({ name, predict, penalty, minimumBenefit, validation: selected }) => ({
    name, penalty, minimumBenefit, validation: selected ?? score(validation, predict, minimumBenefit),
    test: score(test, predict, minimumBenefit),
  })),
  example: { date: iso(test.at(-1).stamp), observed: test.at(-1).actual,
    predictions: models.map(model => ({ name: model.name, shares: model.predict(test.at(-1)), minimumBenefit: model.minimumBenefit })) },
};
const baseline = report.models[0].test.results;
report.comparisons = report.models.slice(1).map(model => {
  const deltas = model.test.results.map((row, i) => row.change - baseline[i].change);
  // Resample in calendar weeks to keep nearby decisions together.
  const weeks = new Map();
  for (const [i, row] of baseline.entries()) {
    const week = Math.floor((Date.parse(row.date) - split) / (7 * dayMs));
    if (!weeks.has(week)) weeks.set(week, []);
    weeks.get(week).push(deltas[i]);
  }
  const blocks = [...weeks.values()];
  let seed = 51300;
  const samples = Array.from({length: 2000}, () => {
    const values = Array.from({length: blocks.length}, () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return blocks[Math.floor(seed / 2 ** 32 * blocks.length)];
    }).flat();
    return values.reduce((a, b) => a + b, 0) / values.length;
  }).sort((a, b) => a - b);
  return { name: model.name, meanDifferenceKwh: deltas.reduce((a, b) => a + b, 0) / deltas.length,
    betterDays: deltas.filter(value => value < -1e-7).length,
    worseDays: deltas.filter(value => value > 1e-7).length,
    intervalKwh: [samples[50], samples[1949]] };
});
if (process.argv.includes('--decision-input')) {
  const path = process.argv[process.argv.indexOf('--decision-input') + 1];
  await runFollowup(dispatch, fit, pump, JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, '')));
} else if (process.argv.includes('--followup')) {
  await runFollowup(dispatch, fit, pump);
} else if (process.argv.includes('--sensitivity')) {
  const jobs = [
    ['Short run', { ...pump, duration: 2 }],
    ['Standard run', pump],
    ['Narrow window', { ...pump, earliest: 14 }],
    ['Long run', { ...pump, duration: 6, baseline: 15 }],
  ];
  console.table(jobs.flatMap(([scenario, job]) => models.map(({ name, predict, minimumBenefit }) => {
    const scaledThreshold = minimumBenefit * job.powerKw * job.duration / (pump.powerKw * pump.duration);
    const result = score(test, predict, scaledThreshold, job);
    return { scenario, model: name, meanChangeKwh: result.meanChangeKwh.toFixed(2),
      improved: result.improved, worsened: result.worsened, shifted: result.shifted };
  })));
} else {
  await writeFile(new URL('../data/weather-backtest.json', import.meta.url), JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify({ ...report.input, splits: report.splits,
    models: report.models.map(({ name, test: { results, ...metrics } }) => ({ name, ...metrics })) }, null, 2));
}
