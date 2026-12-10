import { readFile, writeFile } from 'node:fs/promises';
import { conservativeDecision } from '../decision-policy.mjs';
import { schedule } from '../schedule.mjs';

const day = 86_400_000;
const input = new URL('../data/research/', import.meta.url);
const marchSource = 'https://www.pucsl.gov.lk/wp-content/uploads/2025/03/15-Minutes-Report-Mar-2025-_web-upload-2.xlsx';
const iso = stamp => new Date(stamp).toISOString().slice(0, 10);
const average = values => values.reduce((sum, value) => sum + value, 0) / values.length;
const read = async name => JSON.parse((await readFile(new URL(name, input), 'utf8')).replace(/^\uFEFF/, ''));

function cost(shares, start, job) {
  return job.powerKw * shares.slice(start, start + job.duration).reduce((sum, value) => sum + value, 0);
}

function evaluate(rows, predict, select, job, detail = false) {
  if (!rows.length) throw new Error('No aligned evaluation days');
  const decisions = rows.map(row => {
    const forecast = predict(row);
    const start = select(row, forecast, job);
    const estimate = cost(forecast, start, job) - cost(forecast, job.baseline, job);
    const change = cost(row.actual, start, job) - cost(row.actual, job.baseline, job);
    const oracle = schedule(job, row.actual, 1);
    return {
      date: iso(row.stamp), start, estimate, change,
      regret: cost(row.actual, start, job) - oracle.recommendedScore,
      maePp: average(row.actual.map((value, hour) => Math.abs(value - forecast[hour]))) * 100,
      usualError: cost(forecast, job.baseline, job) - cost(row.actual, job.baseline, job),
      candidateError: cost(forecast, start, job) - cost(row.actual, start, job),
    };
  });
  return {
    days: rows.length, first: iso(rows[0].stamp), last: iso(rows.at(-1).stamp),
    maePp: average(decisions.map(row => row.maePp)),
    observedChangeKwh: average(decisions.map(row => row.change)),
    regretKwh: average(decisions.map(row => row.regret)),
    shifted: decisions.filter(row => row.start !== job.baseline).length,
    improved: decisions.filter(row => row.change < -1e-7).length,
    worsened: decisions.filter(row => row.change > 1e-7).length,
    ...(detail ? { decisions } : {}),
  };
}

function ranges(rows) {
  return {
    train: rows.filter(row => row.stamp < Date.parse('2024-12-01')),
    validation: rows.filter(row => row.stamp >= Date.parse('2024-12-01') && row.stamp <= Date.parse('2024-12-30')),
    januaryFebruary: rows.filter(row => row.stamp >= Date.parse('2025-01-01') && row.stamp < Date.parse('2025-03-01')),
    march: rows.filter(row => row.stamp >= Date.parse('2025-03-01')),
  };
}

function calendar(stamp, hour) {
  const angle = hour * Math.PI / 12;
  const weekend = [0, 6].includes(new Date(stamp).getUTCDay()) ? 1 : 0;
  return [1, ...[1, 2, 3].flatMap(n => [Math.sin(n * angle), Math.cos(n * angle)]), weekend, weekend * Math.cos(angle)];
}

function lagFeatures(dispatch, stamp, hour, lag) {
  const past = Array.from({ length: 7 }, (_, i) => dispatch.get(stamp - (lag + i) * day)).filter(Boolean);
  if (past.length < 5 || !dispatch.has(stamp - lag * day)) return null;
  return [dispatch.get(stamp - lag * day)[hour], average(past.map(profile => profile[hour]))];
}

function chooseModel(fit, splits, feature, job) {
  const select = (_, profile, inputJob) => schedule(inputJob, profile, 1).start;
  const candidates = [.0001, .001, .01, .05].map(penalty => {
    const predict = fit(splits.train, feature, penalty);
    return { penalty, validationPredict: predict, validation: evaluate(splits.validation, predict, select, job) };
  });
  candidates.sort((a, b) => a.validation.maePp - b.validation.maePp);
  return { ...candidates[0], predict: fit([...splits.train, ...splits.validation], feature, candidates[0].penalty) };
}

function tuneWindowPolicy(splits, fitModel, evaluateModel) {
  const candidates = [.0001, .001, .01, .05].flatMap(penalty => {
    const predict = fitModel(splits.train, penalty);
    return [0, 1, 2, 4, Infinity].map(floor => ({
      penalty, floor, validation: evaluateModel(splits.validation, predict, floor),
    }));
  });
  const best = candidates.filter(({ validation }) => validation.worsened / validation.days <= .10)
    .sort((a, b) => a.validation.regretKwh - b.validation.regretKwh ||
      a.validation.worsened - b.validation.worsened)[0];
  const predict = fitModel([...splits.train, ...splits.validation], best.penalty);
  const score = rows => rows.length ? evaluateModel(rows, predict, best.floor, true) : null;
  return { ...best, floor: Number.isFinite(best.floor) ? best.floor : null,
    januaryFebruary: score(splits.januaryFebruary), march: score(splits.march), fresh: score(splits.fresh ?? []) };
}

function compareWindowModels(fit, splits, job, hourlyFeature) {
  const energy = job.powerKw * job.duration;
  const starts = Array.from({ length: job.deadline - job.earliest - job.duration + 1 }, (_, i) => job.earliest + i);
  const usualIndex = starts.indexOf(job.baseline);
  const deltas = profile => starts.map(start => cost(profile, start, job) - cost(profile, job.baseline, job));
  const directFit = (rows, penalty) => fit(rows.map(row => ({
    ...row, actual: deltas(row.actual).map(value => (1 + value / energy) / 2),
  })), (row, index) => {
    const start = starts[index];
    const lag = row.lag2.slice(start, start + job.duration);
    const usual = row.lag2.slice(job.baseline, job.baseline + job.duration);
    return [...row.calendar[start], ...[0, 1].map(i => average(lag.map(hour => hour[i])) - average(usual.map(hour => hour[i])))];
  }, penalty);
  const score = getDeltas => (rows, predict, floor, detail = false) => {
    const decisions = rows.map(row => {
      const estimates = getDeltas(predict, row);
      estimates[usualIndex] = 0;
      const best = estimates.indexOf(Math.min(...estimates));
      const index = estimates[best] < -floor ? best : usualIndex;
      if (!row.actual) {
        return { date: iso(row.stamp), start: starts[index], forecastChangeKwh: estimates[index] };
      }
      const actual = deltas(row.actual);
      return { date: iso(row.stamp), start: starts[index], forecastChangeKwh: estimates[index],
        observedChangeKwh: actual[index], regretKwh: actual[index] - Math.min(...actual),
        bestPossibleReductionKwh: -Math.min(...actual),
        windowMaeKwh: average(actual.map((value, i) => Math.abs(value - estimates[i]))) };
    });
    if (rows.some(row => !row.actual)) return { days: rows.length, decisions };
    return { days: rows.length, first: iso(rows[0].stamp), last: iso(rows.at(-1).stamp),
      observedChangeKwh: average(decisions.map(row => row.observedChangeKwh)),
      regretKwh: average(decisions.map(row => row.regretKwh)),
      windowMaeKwh: average(decisions.map(row => row.windowMaeKwh)),
      shifted: decisions.filter(row => row.start !== job.baseline).length,
      worsened: decisions.filter(row => row.observedChangeKwh > 1e-7).length,
      missedOpportunityDays: decisions.filter(row => row.start === job.baseline && row.bestPossibleReductionKwh > 1e-7).length,
      missedAtLeast4KwhDays: decisions.filter(row => row.start === job.baseline && row.bestPossibleReductionKwh >= 4).length,
      ...(detail ? { decisions } : {}) };
  };
  return {
    job, starts,
    hourlyDecisionTuned: tuneWindowPolicy(splits, (rows, penalty) => fit(rows, hourlyFeature, penalty),
      score((predict, row) => deltas(predict({ ...row, actual: row.actual ?? row.lag2 })))),
    directWindow: tuneWindowPolicy(splits, directFit,
      score((predict, row) => predict({ ...row, actual: starts }).map(value => (2 * value - 1) * energy))),
  };
}

function rainFeatures(history, sites, stamp, lag) {
  const window = length => Array.from({ length }, (_, i) => history[iso(stamp - (lag + i) * day)]);
  const month = window(30);
  if (month.some(row => !row || sites.some(site => !Number.isFinite(row[site]) || row[site] < 0))) return null;
  return sites.flatMap(site => [average(month.slice(0, 7).map(row => row[site])) / 10,
    average(month.map(row => row[site])) / 10]);
}

function finalRainReleaseLag(stamp) {
  // Model the release of the previous month's final product at 00:00 UTC on the 22nd.
  const cutoff = new Date(stamp - 11.5 * 3_600_000);
  const month = cutoff.getUTCMonth() - (cutoff.getUTCDate() >= 22 ? 0 : 1);
  const lastReleasedDay = Date.UTC(cutoff.getUTCFullYear(), month, 0);
  return (stamp - lastReleasedDay) / day;
}

export async function runFollowup(dispatch, fit, pump, external) {
  let march;
  try {
    march = await read('march-2025-dispatch.json');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    march = [];
  }
  dispatch = new Map(dispatch);
  for (const { date, shares } of march) {
    const stamp = Date.parse(date);
    if (!date.startsWith('2025-03-') || !Number.isFinite(stamp) || dispatch.has(stamp) ||
        shares.length !== 24 || shares.some(value => !Number.isFinite(value) || value < 0 || value > 1)) {
      throw new Error('Invalid or duplicate independent dispatch date ' + date);
    }
    dispatch.set(stamp, shares);
  }
  const aligned = [...dispatch].sort(([a], [b]) => a - b).flatMap(([stamp, actual]) => {
    if (![1, 2].every(lag => dispatch.has(stamp - lag * day)) ||
        !lagFeatures(dispatch, stamp, 0, 2)) return [];
    return [{ stamp, actual, d1: dispatch.get(stamp - day), d2: dispatch.get(stamp - 2 * day),
      calendar: actual.map((_, hour) => calendar(stamp, hour)),
      lag2: actual.map((_, hour) => lagFeatures(dispatch, stamp, hour, 2)),
      lag7: actual.map((_, hour) => lagFeatures(dispatch, stamp, hour, 7)),
    }];
  });
  const splits = ranges(aligned);
  const matchedLags = ranges(aligned.filter(row => row.lag7[0]));
  const choose = (_, shares, job) => schedule(job, shares, 1).start;
  const calendarOnly = (row, hour) => row.calendar[hour];
  const normal = (row, hour) => [...calendarOnly(row, hour), ...row.lag2[hour]];
  if (external) {
    const profiles = new Map(Object.entries(external.profiles).map(([date, values]) => [Date.parse(date), values]));
    const fresh = external.dates.map(date => {
      const stamp = Date.parse(date);
      const lag2 = Array.from({ length: 21 }, (_, hour) => lagFeatures(profiles, stamp, hour, 2));
      if (lag2.some(row => !row || row.some(value => !Number.isFinite(value)))) {
        return null;
      }
      return { stamp, actual: external.actualProfiles?.[date] ?? null,
        lag2, calendar: lag2.map((_, hour) => calendar(stamp, hour)) };
    }).filter(row => row && (!external.actualProfiles || row.actual));
    if (!fresh.length) {
      console.log(JSON.stringify({ eligibleDays: 0, reason: 'Missing two-day dispatch or five of seven trailing profiles' }));
      return;
    }
    const comparison = compareWindowModels(fit, { ...splits, fresh }, pump, normal);
    const extract = model => ({ penalty: model.penalty, floorKwh: model.floor, ...model.fresh });
    console.log(JSON.stringify({ eligibleDays: fresh.length, job: pump,
      hourly: extract(comparison.hourlyDecisionTuned), direct: extract(comparison.directWindow) }));
    return;
  }
  const delayed = (row, hour) => [...calendarOnly(row, hour), ...row.lag7[hour]];
  const calendarModel = chooseModel(fit, splits, calendarOnly, pump);
  const lag2Model = chooseModel(fit, splits, normal, pump);
  const lag7Model = chooseModel(fit, matchedLags, delayed, pump);
  const day1 = row => row.d1;
  const day2 = row => row.d2;
  const robust = (floor, second = lag2Model.predict) => (row, shares, job) =>
    conservativeDecision(job, [shares, second(row)], floor).start;
  const policyOptions = [0, 1, 2, 4, Infinity].map(floor => {
    const validation = evaluate(splits.validation, day2, robust(floor, lag2Model.validationPredict), pump);
    return { floor, validation };
  });
  const selected = policyOptions.filter(({ validation }) => validation.worsened / validation.days <= .10)
    .sort((a, b) => a.validation.regretKwh - b.validation.regretKwh)[0];
  const strategies = [
    ['Previous day comparator', day1, choose],
    ['Two-day persistence', day2, choose],
    ['Calendar + two-day dispatch', lag2Model.predict, choose],
    ['Calendar only', calendarModel.predict, choose],
    ['Conservative agreement', day2, robust(selected.floor)],
  ];
  const outcome = (rows, configs, job) => rows.length ? configs.map(([name, predict, select]) =>
    ({ name, ...evaluate(rows, predict, select, job) })) : [];
  const test = splits.march.length ? splits.march : splits.januaryFebruary;
  const decisions = evaluate(test, day1, choose, pump, true).decisions;
  const failed = decisions.filter(row => row.change > 1e-7);
  const diagnostics = {
    shifted: decisions.filter(row => row.start !== pump.baseline).length,
    harmful: failed.length,
    harmfulShiftMAE: failed.length ? average(failed.map(row => row.maePp)) : null,
    overallMAE: average(decisions.map(row => row.maePp)),
    meanCandidateUnderestimateKwh: failed.length ? -average(failed.map(row => row.candidateError)) : null,
    meanUsualOverestimateKwh: failed.length ? average(failed.map(row => row.usualError)) : null,
    worst: [...failed].sort((a, b) => b.change - a.change).slice(0, 3),
  };
  const jobs = [
    ['Campus water pumping', pump],
    ['Depot EV charging during dwell', { powerKw: 25, duration: 4, earliest: 9, deadline: 21, baseline: 17 }],
    ['Storage water heating', { powerKw: 50, duration: 2, earliest: 8, deadline: 21, baseline: 18 }],
    ['Chilled-water storage charging', { powerKw: 100 / 3, duration: 3, earliest: 7, deadline: 18, baseline: 15 }],
  ];
  const report = {
    marchSource, independentDispatchDays: march.length,
    decisionCutoff: '18:00 Sri Lanka time on the day before operation; release timestamps unverified.',
    thresholdPp: Number.isFinite(selected.floor) ? selected.floor : null, validation: selected.validation,
    januaryFebruary: outcome(splits.januaryFebruary, strategies, pump),
    march: outcome(splits.march, strategies, pump),
    availabilityStress: outcome(matchedLags.march, [
      ['Calendar + two-day dispatch', lag2Model.predict, choose],
      ['Calendar + seven-day dispatch', lag7Model.predict, choose],
      ['Calendar only', calendarModel.predict, choose],
    ], pump),
    failureDiagnostics: diagnostics,
    scenarioPeriod: splits.march.length ? 'March independent replay' : 'January–February retrospective',
    useCases: jobs.map(([name, job]) => ({ name, job,
      metrics: outcome(test, strategies.filter(([name]) =>
        ['Previous day comparator', 'Conservative agreement'].includes(name)), job) })),
    rainfall: null,
    decisionOriented: compareWindowModels(fit, splits, pump, normal),
  };
  if (splits.march.length) {
    const example = splits.march.at(-1);
    report.example = {
      date: iso(example.stamp), shares: example.d2, agreementShares: lag2Model.predict(example),
      observedShares: example.actual, thresholdPp: report.thresholdPp,
      holdoutMaePp: report.march.find(row => row.name === 'Conservative agreement').maePp,
    };
  }
  const rainfallSources = [];
  for (const filename of ['catchment-rainfall.json', 'chirps-climateserv.json']) {
    try {
      rainfallSources.push(await read(filename));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  if (rainfallSources.length) {
    const sites = Object.keys(rainfallSources[0].catchments).sort();
    if (!sites.length || rainfallSources.some(source =>
      Object.keys(source.catchments).length !== sites.length || sites.some(site =>
        source.catchments[site]?.subbasinIds.join() !== rainfallSources[0].catchments[site].subbasinIds.join()))) {
      throw new Error('Rainfall comparisons require matching HydroBASINS IDs');
    }
    const withRain = aligned.flatMap(row => {
      const features = rainfallSources.map(source => ({
        recent: rainFeatures(source.days, sites, row.stamp, 7),
        delayed: rainFeatures(source.days, sites, row.stamp, finalRainReleaseLag(row.stamp)),
      }));
      return features.every(({ recent, delayed }) => recent && delayed) ? [{ ...row, rainfall: features }] : [];
    });
    const matched = ranges(withRain);
    const baseline = ['Matched dispatch baseline', chooseModel(fit, matched, normal, pump).predict, choose];
    const results = rainfallSources.map((source, index) => {
      const predictors = [
        ['Dispatch + rainfall, seven-day lag', (row, hour) => [...normal(row, hour), ...row.rainfall[index].recent]],
        ['Dispatch + rainfall, assumed monthly release', (row, hour) => [...normal(row, hour), ...row.rainfall[index].delayed]],
      ].map(([label, feature]) => [label, chooseModel(fit, matched, feature, pump).predict, choose]);
      return { source: source.source ?? 'Google Earth Engine', catchments: source.catchments,
        januaryFebruary: outcome(matched.januaryFebruary, [baseline, ...predictors], pump),
        march: matched.march.length ? [baseline, ...predictors].map(([name, predict, select]) =>
          ({ name, ...evaluate(matched.march, predict, select, pump, true) })) : [] };
    });
    [report.rainfall] = results;
    if (results.length === 2 && matched.march.length) {
      const dates = matched.march.map(row => iso(row.stamp));
      const [earthEngine, climateServ] = rainfallSources;
      report.rainfallComparison = {
        dates, sources: results,
        inputDifferences: sites.map(site => {
          const differences = dates.map(date => earthEngine.days[date][site] - climateServ.days[date][site]);
          return { site, meanDeltaMm: average(differences),
            meanAbsoluteDeltaMm: average(differences.map(Math.abs)), maxAbsoluteDeltaMm: Math.max(...differences.map(Math.abs)) };
        }),
      };
    }
  }
  await writeFile(new URL('forecast-followup.json', input), JSON.stringify(report, null, 2) + '\n');
  console.table(report.march.length ? report.march : report.januaryFebruary);
  if (report.rainfall) console.table(report.rainfall.march.length ? report.rainfall.march : report.rainfall.januaryFebruary);
}
