import { readFile } from 'node:fs/promises';

const file = new URL('./data/fossil-share-dec-2024.json', import.meta.url);
const methods = {
  'Previous day': history => history.at(-1).shares,
  'Previous week': history => history.at(-7).shares,
  'Trailing week hourly mean': history => history.at(-1).shares.map((_, hour) =>
    history.slice(-7).reduce((sum, day) => sum + day.shares[hour], 0) / 7),
};

function evaluate(days, from, to, predict) {
  const errors = days.slice(from, to).flatMap((day, offset) =>
    predict(days.slice(0, from + offset)).map((value, hour) => 100 * (value - day.shares[hour])));
  return {
    mae: errors.reduce((sum, error) => sum + Math.abs(error), 0) / errors.length,
    rmse: Math.sqrt(errors.reduce((sum, error) => sum + error ** 2, 0) / errors.length),
  };
}

export async function loadForecast() {
  const days = JSON.parse(await readFile(file, 'utf8'));
  if (!Array.isArray(days) || days.length < 21) throw new Error('Expected at least three weeks of hourly data.');
  let previous;
  for (const { date, shares } of days) {
    const epoch = Date.parse(date);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(epoch) ||
        (previous !== undefined && epoch - previous !== 86400000) ||
        !Array.isArray(shares) || shares.length !== 24 ||
        shares.some(value => !Number.isFinite(value) || value < 0 || value > 1)) {
      throw new Error('Expected consecutive dates with 24 fossil-share fractions each.');
    }
    previous = epoch;
  }
  const holdoutEnd = days.length - 1;
  const testStart = holdoutEnd - 7;
  const validationStart = testStart - 7;
  const candidates = Object.entries(methods).map(([name, predict]) =>
    ({ name, predict, validation: evaluate(days, validationStart, testStart, predict) }));
  candidates.sort((a, b) => a.validation.mae - b.validation.mae);
  const winner = candidates[0];
  return {
    date: days.at(-1).date,
    shares: winner.predict(days.slice(0, holdoutEnd)),
    observedShares: days.at(-1).shares,
    model: winner.name,
    benchmarks: candidates.map(({ name, predict, validation }) =>
      ({ name, validation, test: evaluate(days, testStart, holdoutEnd, predict) })),
    validationFrom: days[validationStart].date, validationTo: days[testStart - 1].date,
    testFrom: days[testStart].date, testTo: days[holdoutEnd - 1].date,
  };
}
