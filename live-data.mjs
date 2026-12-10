import { schedule } from './schedule.mjs';
import { readFile } from 'node:fs/promises';
import { fallbackWindow, gridFeature, gridFeatures, predictShare, storageFeature, weatherAt } from './weather-model.mjs';

const day = 86400000;
const quarter = 900000;
const hour = 3600000;
const offset = 19800000;
const pucsl = 'https://gendata.pucsl.gov.lk/api/';
const weather = 'https://api.open-meteo.com/v1/forecast';
const localDate = epoch => new Date(epoch + offset).toISOString().slice(0, 10);
const iso = epoch => new Date(epoch).toISOString();
const fossil = new Set(['coal', 'oil', 'oil-ipp']);
const knownGeneration = new Set([...fossil, 'major-hydro', 'solar-estimated', 'solar-2', 'biomass',
  'minihydro-telemetered', 'minihydro-estimated', 'wind-telemetered', 'rooftop-solar',
  'mini-hydro', 'ground-mounted-solar', 'ncre-wind', 'biomass-and-waste-heat', 'rooftop-solar-2', 'ncre']);

async function json(url, signal = AbortSignal.timeout(14000)) {
  const response = await fetch(url, { signal });
  if (!response.ok) throw new Error('Upstream returned HTTP ' + response.status);
  return response.json();
}

async function dispatch(path, from, to, dateAggregation = '15min', signal) {
  const query = new URLSearchParams({ from: iso(from), to: iso(to), dateAggregation });
  const { data } = await json(pucsl + path + '?' + query, signal);
  if (!Array.isArray(data)) throw new Error('PUCSL response has no data array');
  return data;
}

async function recentDispatch(start) {
  const budget = AbortSignal.timeout(14500);
  const rows = [];
  let received = false;
  for (const age of [2, 4, 6, 8]) {
    if (budget.aborted) break;
    try {
      const batch = await dispatch('actual-system-dispatch', start - age * day + quarter,
        start - (age - 2) * day, '15min', AbortSignal.any([budget, AbortSignal.timeout(4500)]));
      rows.push(...batch);
      received = true;
    } catch {
      // Later ranges can still provide the minimum history if one range fails.
    }
  }
  if (!received) throw new Error('PUCSL actual dispatch requests failed');
  return rows;
}

function plantCodes(plants) {
  const codes = new Map();
  for (const plant of plants) {
    const code = plant.powerPlantComplex?.energyType?.slug;
    if (codes.has(plant.id) && codes.get(plant.id) !== code) throw new Error('Conflicting plant metadata');
    codes.set(plant.id, code);
  }
  return codes;
}

const fuelGroup = code => fossil.has(code) ? code === 'coal' ? 'Coal' : 'Oil' :
  code.includes('hydro') ? 'Hydro' : code.includes('solar') ? 'Solar' : code.includes('wind') ? 'Wind' : 'Other';
const generationSources = ['Coal', 'Oil', 'Hydro', 'Wind', 'Solar', 'Other'];
function observedMix(rows, codes) {
  const readings = new Map();
  for (const row of rows) {
    const mw = row.dispatchValueInMW;
    if (!Number.isFinite(mw)) continue;
    const code = codes.get(row.powerPlantId);
    if (code === 'bess') continue;
    if (!knownGeneration.has(code) || (readings.has(row.powerPlantId) && readings.get(row.powerPlantId).mw !== mw)) return null;
    readings.set(row.powerPlantId, { code, mw });
  }
  const contributions = [...readings.values()];
  if (!contributions.some(row => row.code === 'coal') || !contributions.some(row => row.code === 'major-hydro')) return null;
  const totalMw = contributions.reduce((sum, row) => sum + row.mw, 0);
  const fossilMw = contributions.reduce((sum, row) => sum + (fossil.has(row.code) ? row.mw : 0), 0);
  if (!(totalMw > 0 && fossilMw >= 0 && fossilMw <= totalMw)) return null;
  const sources = Object.fromEntries(generationSources.map(label => [label, 0]));
  for (const { code, mw } of contributions) sources[fuelGroup(code)] += mw;
  return { totalMw, fossilShare: fossilMw / totalMw, sources };
}

function generationEvidence(rows, plants, recent) {
  if (!recent || !Array.isArray(plants)) return { mix: null, generation: null };
  const codes = plantCodes(plants);
  const last = Date.parse(recent);
  const date = localDate(last - 1);
  const start = Date.parse(date) - offset;
  const grouped = Map.groupBy(rows.filter(row => {
    const stamp = Date.parse(row.reportTimestamp);
    return stamp > start && stamp <= last;
  }), row => Date.parse(row.reportTimestamp));
  const hourly = Array.from({ length: 24 }, (_, i) => {
    const slots = [1, 2, 3, 4].map(step => observedMix(grouped.get(start + i * hour + step * quarter) ?? [], codes));
    if (slots.some(value => value === null)) return null;
    return Object.fromEntries(generationSources.map(label =>
      [label, slots.reduce((sum, slot) => sum + slot.sources[label], 0) / slots.length]));
  });
  return { mix: observedMix(grouped.get(last) ?? [], codes), generation: { date, hourly } };
}

export function dispatchProfile(rows, plants, start, actual = false) {
  const codes = plantCodes(plants);
  const slots = Array.from({ length: 96 }, () => ({ total: 0, fossil: 0, plants: new Map(), types: new Set() }));
  for (const row of rows) {
    const stamp = Date.parse(actual ? row.reportTimestamp : row.reportTimeStamp);
    const mw = actual ? row.dispatchValueInMW : row.powerInMw;
    const index = (stamp - start) / quarter - 1;
    if (!Number.isInteger(index) || index < 0 || index >= 96 || mw === null) continue;
    const code = codes.get(row.powerPlantId);
    if (code === 'bess') continue;
    if (!knownGeneration.has(code) || !Number.isFinite(mw)) {
      throw new Error('Unrecognised plant type or invalid dispatch power');
    }
    const slot = slots[index];
    if (slot.plants.has(row.powerPlantId)) {
      if (slot.plants.get(row.powerPlantId) !== mw) throw new Error('Conflicting dispatch rows');
      continue;
    }
    slot.plants.set(row.powerPlantId, mw);
    slot.types.add(code);
    slot.total += mw;
    if (fossil.has(code)) slot.fossil += mw;
  }
  const active = new Set(slots.flatMap(slot => [...slot.plants].filter(([, mw]) => mw !== 0).map(([id]) => id)));
  const profile = Array.from({ length: 24 }, (_, hour) => {
    const readings = slots.slice(hour * 4, hour * 4 + 4);
    // The actual feed sometimes omits the terminal midnight interval.
    if (actual && hour === 23 && readings[3].plants.size === 0) readings.pop();
    if (!readings.every(slot => slot.total > 0 && slot.fossil >= 0 && slot.fossil <= slot.total &&
      slot.types.has('coal') && slot.types.has('major-hydro') && [...active].every(id => slot.plants.has(id)))) return null;
    if (actual) return readings.reduce((sum, row) => sum + row.fossil, 0) /
      readings.reduce((sum, row) => sum + row.total, 0);
    return readings.reduce((sum, row) => sum + row.fossil / row.total, 0) / readings.length;
  });
  if (profile.every(value => value === null)) throw new Error(rows.length ?
    'Tomorrow’s dispatch profile has incomplete generation coverage.' : 'PUCSL has not published tomorrow’s dispatch plan.');
  return profile;
}

async function weatherFor(date) {
  const query = new URLSearchParams({ latitude: '8.98,6.12', longitude: '79.91,81.12', models: 'ecmwf_ifs',
    hourly: 'shortwave_radiation,wind_speed_100m', wind_speed_unit: 'ms', forecast_days: '3',
    timezone: 'GMT' });
  const runs = await json(weather + '?' + query);
  if (!Array.isArray(runs) || runs.length !== 2) throw new Error('Expected forecasts for both regions');
  const sites = runs.map(({ hourly, hourly_units }) => {
    if (hourly_units.shortwave_radiation !== 'W/m²' || hourly_units.wind_speed_100m !== 'm/s') {
      throw new Error('Tomorrow’s weather forecast is incomplete');
    }
    return new Map(hourly.time.map((time, index) => [Date.parse(time + 'Z'),
      [hourly.shortwave_radiation[index], hourly.wind_speed_100m[index]]]));
  });
  const stamp = Date.parse(date);
  const features = Array.from({ length: 24 }, (_, i) => weatherAt(sites, stamp + i * hour));
  if (features.some(values => values.some(value => !Number.isFinite(value) || value < 0))) {
    throw new Error('Tomorrow’s weather forecast is incomplete');
  }
  const summary = sites.map((site, index) => {
    const point = index * 2;
    const meanWindMs = features.reduce((sum, _, i) => sum + site.get(stamp - offset + i * hour + hour / 2)[1], 0) / 24;
    return { region: index === 0 ? 'Mannar' : 'Hambantota',
      peakSolarWm2: Math.max(...features.map(values => values[point] * 800)), meanWindMs };
  });
  return { features, summary };
}

let cached;
let pending;
const majorReservoirs = ['Castlereigh', 'Maussakele', 'Kotmale', 'Victoria', 'Randenigala', 'Samanala Wewa'];
function reservoirHistory(rows, today) {
  const dated = Map.groupBy(rows.filter(row => typeof row.reportDate === 'string' &&
    Number.isFinite(Date.parse(row.reportDate)) && Number.isFinite(row.storageInGwh) && row.storageInGwh > 0 &&
    row.reportDate.slice(0, 10) <= today), row => row.reportDate.slice(0, 10));
  return [...dated].sort(([a], [b]) => a.localeCompare(b)).flatMap(([date, entries]) => {
    const named = Map.groupBy(entries, row => row.reservoirName);
    const aggregate = named.get('Major Reservoirs');
    if (aggregate?.length === 1) return [{ date, storageGwh: aggregate[0].storageInGwh, coverage: 'Reported aggregate' }];
    if (majorReservoirs.every(name => named.get(name)?.length === 1)) {
      return [{ date, storageGwh: majorReservoirs.reduce((sum, name) => sum + named.get(name)[0].storageInGwh, 0),
        coverage: 'Six major reservoirs' }];
    }
    return [];
  });
}

let coefficients;
try {
  const candidate = JSON.parse(await readFile(new URL('./data/weather-model.json', import.meta.url), 'utf8'));
  if (candidate.schema === 1 && candidate.primary?.length === 18 && candidate.check?.length === 11 &&
      [...candidate.primary, ...candidate.check].every(Number.isFinite)) coefficients = candidate;
} catch (error) {
  if (error.code !== 'ENOENT') console.error('Weather fallback model unavailable:', error.message);
}

function fallbackForecast(date, forecast, actual, storage, plants, now) {
  if (!coefficients) return { reason: 'Trained weather-aware model coefficients are unavailable.' };
  if (!forecast) return { reason: 'Tomorrow’s weather forecast is incomplete or unavailable.' };
  if (!actual || !plants) return { reason: 'PUCSL actual dispatch or plant metadata could not be retrieved.' };
  if (!storage) return { reason: 'PUCSL reservoir data could not be retrieved.' };
  const stamp = Date.parse(date);
  const start = stamp - offset;
  const observations = actual.filter(row => Date.parse(row.reportTimestamp) <= now);
  const byDate = Map.groupBy(observations, row => localDate(Date.parse(row.reportTimestamp) - 1));
  const week = [];
  let day2;
  const dispatchDates = [];
  for (let age = 2; age <= 8; age++) {
    const lagDate = iso(stamp - age * day).slice(0, 10);
    try {
      const profile = dispatchProfile(byDate.get(lagDate) ?? [], plants, start - age * day, true);
      if (!profile.every(Number.isFinite)) continue;
      if (age === 2) day2 = profile;
      week.push(profile);
      dispatchDates.push(lagDate);
    } catch {
      // Missing or inconsistent telemetry for this date cannot enter the model.
    }
  }
  if (!day2 || week.length < 5) return { reason: 'The fallback requires the two-day dispatch profile and five usable profiles from the last seven eligible days.' };
  const reservoir = reservoirHistory(storage, iso(stamp - 2 * day).slice(0, 10)).at(-1);
  if (!reservoir || stamp - Date.parse(reservoir.date) > 7 * day) {
    return { reason: 'The fallback requires a complete reservoir reading dated two to seven days before the target.' };
  }
  const row = { features: gridFeatures(stamp, day2, week), weather: forecast.features, storage: reservoir.storageGwh };
  return { primary: row.features.map((_, index) => predictShare(coefficients.primary, storageFeature(row, index))),
    check: row.features.map((_, index) => predictShare(coefficients.check, gridFeature(row, index))),
    dispatchDates, reservoirDate: reservoir.date };
}

export async function getLiveSnapshot() {
  const now = Date.now();
  const date = localDate(now + day);
  if (cached?.date === date && now - Date.parse(cached.checkedAt) < 120000) return cached;
  if (pending?.date === date) return pending.request;
  const start = Date.parse(date + 'T00:00:00+05:30');
  const request = (async () => {
    const timings = {};
    async function track(name, load) {
      const started = performance.now();
      try {
        return await load();
      } finally {
        timings[name] = Math.round(performance.now() - started);
      }
    }
    const metadata = json(pucsl + 'metadata/power-plants').then(result => result.data);
    const [forecast, actual, storage, plan, plants] = await Promise.allSettled([
      track('weather', () => weatherFor(date)),
      track('actual', () => recentDispatch(start)),
      track('storage', () => dispatch('reservoir/storage-rainfall', start - 14 * day, start, 'day')),
      track('plan', async () => {
        const [rows, plants] = await Promise.all([dispatch('day-ahead-dispatch', start + quarter, start + day), metadata]);
        return dispatchProfile(rows, plants, start);
      }),
      metadata,
    ]);
    const actualTimes = actual.status === 'fulfilled' ? actual.value
      .filter(row => Number.isFinite(row.dispatchValueInMW)).map(row => Date.parse(row.reportTimestamp))
      .filter(time => Number.isFinite(time) && time <= now) : [];
    const recent = actualTimes.length ? iso(Math.max(...actualTimes)) : null;
    const { mix, generation } = generationEvidence(actual.value ?? [], plants.value, recent);
    const reservoirs = reservoirHistory(storage.value ?? [], localDate(now));
    const snapshot = { date, checkedAt: iso(Date.now()), timings,
      weather: forecast.status === 'fulfilled' ? forecast.value.summary : null,
      actualLatestAt: recent,
      actualMix: mix, generation,
      actualAvailable: actual.status === 'fulfilled',
      reservoir: reservoirs.at(-1) ?? null, reservoirs,
      reservoirAvailable: storage.status === 'fulfilled',
      plan: plan.status === 'fulfilled' ? plan.value : null,
      fallbackForecast: fallbackForecast(date, forecast.value, actual.value, storage.value, plants.value, now),
      planStatus: plan.status === 'fulfilled' ? 'Published day-ahead dispatch · ' +
        plan.value.filter(Number.isFinite).length + ' complete hours' :
        plan.reason.message.startsWith('Tomorrow') || plan.reason.message.startsWith('PUCSL has not')
          ? plan.reason.message : 'PUCSL’s day-ahead dispatch could not be verified.' };
    cached = snapshot;
    return snapshot;
  })();
  pending = { date, request };
  try {
    return await request;
  } finally {
    if (pending?.request === request) pending = undefined;
  }
}

export function planPump(input, snapshot) {
  schedule(input);
  const usualFeasible = input.baseline >= input.earliest && input.baseline + input.duration <= input.deadline;
  const hold = { status: usualFeasible ? 'hold' : 'review', start: usualFeasible ? input.baseline : null };
  const hasPlan = snapshot.plan && [...snapshot.plan.slice(input.earliest, input.deadline),
    ...snapshot.plan.slice(input.baseline, input.baseline + input.duration)].every(Number.isFinite);
  if (!hasPlan) {
    const forecast = snapshot.fallbackForecast;
    if (!forecast?.primary) return { ...hold, source: 'usual', reason: forecast?.reason ??
      (snapshot.plan ? 'The published plan is missing hours required for this comparison.' : snapshot.planStatus) };
    const policy = fallbackWindow(input, forecast.primary, forecast.check);
    const provenance = { source: 'weather-fallback', minimumBenefit: policy.floor,
      dispatchDates: forecast.dispatchDates, reservoirDate: forecast.reservoirDate };
    if (policy.held) return { ...hold, ...provenance, reason: 'No feasible window cleared the minimum benefit in both models.' };
    const option = schedule(input, forecast.primary, 1, true);
    const score = option.candidates.find(window => window.start === policy.start).score;
    const { candidates, ...summary } = option;
    return { ...summary, ...provenance, status: 'planned', start: policy.start, finish: policy.start + input.duration,
      recommendedScore: score, change: score - option.baselineScore, minimumPredictedBenefit: policy.minBenefit };
  }
  // All hours the scheduler can evaluate were checked above.
  const option = schedule(input, snapshot.plan.map(value => value ?? 0), 1);
  if (usualFeasible && option.change >= -1e-8) return { status: 'hold', source: 'pucsl-plan', start: input.baseline };
  return { status: 'planned', source: 'pucsl-plan', ...option };
}

export function validateBatch(tasks) {
  if (!Array.isArray(tasks) || tasks.length < 1 || tasks.length > 6) throw new Error('Add between one and six tasks.');
  return tasks.map(({ name, powerKw, duration, earliest, deadline, baseline }) => {
    const label = typeof name === 'string' ? name.trim() : '';
    if (!label || label.length > 60) throw new Error('Enter a task name up to 60 characters.');
    const job = { name: label, powerKw, duration, earliest, deadline, baseline };
    schedule(job);
    if (baseline < earliest || baseline + duration > deadline) throw new Error(label + ': the usual run must fit the allowed window.');
    return job;
  });
}

export function planBatch(tasks, snapshot) {
  const candidates = tasks.map(task => {
    const fullPlan = snapshot.plan?.slice(task.earliest, task.deadline).every(Number.isFinite);
    const profile = fullPlan ? { plan: snapshot.plan } : { fallbackForecast: snapshot.fallbackForecast };
    const usual = { name: task.name, start: task.baseline, finish: task.baseline + task.duration,
      change: 0, source: 'usual', energyKwh: task.powerKw * task.duration };
    const options = [usual];
    for (let start = task.earliest; start + task.duration <= task.deadline; start++) {
      if (start === task.baseline) continue;
      const choice = planPump({ ...task, earliest: start, deadline: start + task.duration }, profile);
      if (choice.status === 'planned' && choice.change < -1e-8) options.push({ ...choice, name: task.name });
    }
    return new Map(options.map(choice => [choice.start, choice]));
  });
  const all = (1 << tasks.length) - 1;
  const states = Array.from({ length: 25 }, () => new Map());
  states[0].set(0, { change: 0, runs: [] });
  for (let hour = 0; hour <= 24; hour++) {
    for (const [mask, state] of states[hour]) {
      if (hour < 24 && state.change < (states[hour + 1].get(mask)?.change ?? Infinity)) states[hour + 1].set(mask, state);
      for (const [i, windows] of candidates.entries()) {
        const choice = windows.get(hour);
        if (!choice || (mask & (1 << i))) continue;
        const next = mask | (1 << i);
        const change = state.change + choice.change;
        const destination = states[choice.finish];
        if (change < (destination.get(next)?.change ?? Infinity)) destination.set(next, { change, runs: [...state.runs, choice] });
      }
    }
  }
  const result = states[24].get(all);
  if (!result) return { status: 'review', reason: 'The tasks cannot all fit on one shared resource using supported windows. Adjust the usual starts or widen the allowed windows.' };
  return { status: 'planned', ...result };
}

export async function getObservedDispatch(date) {
  const start = Date.parse(date + 'T00:00:00+05:30');
  try {
    const [rows, plants] = await Promise.all([
      dispatch('actual-system-dispatch', start + quarter, start + day),
      json(pucsl + 'metadata/power-plants'),
    ]);
    const shares = dispatchProfile(rows.map(row => ({ powerPlantId: row.powerPlantId,
      reportTimeStamp: row.reportTimestamp, powerInMw: row.dispatchValueInMW })), plants.data, start);
    return { shares, source: 'PUCSL actual system dispatch, reported generation, excluding battery output' };
  } catch {
    return null;
  }
}
