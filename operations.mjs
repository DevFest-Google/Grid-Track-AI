import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { conservativeDecision } from './decision-policy.mjs';
import { planPump } from './live-data.mjs';
import { schedule } from './schedule.mjs';

export const inventoryFactor = {
  id: 'SLSEA-AEF-2023-v1', year: 2023, kgCo2PerKwh: 0.4242,
  source: 'Sri Lanka Sustainable Energy Authority, Sri Lanka Energy Balance 2023, Table 9.1',
  url: 'https://www.energy.gov.lk/images/energy-balance/energy-balance-2023.pdf#page=116',
};
const dateKey = value => {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
      !Number.isFinite(Date.parse(value)) || new Date(value).toISOString().slice(0, 10) !== value) {
    throw new Error('Enter a valid calendar date.');
  }
  return value;
};
const text = (value, max = 80) => typeof value === 'string' ? value.trim().slice(0, max) : '';
const now = () => new Date().toISOString();
const localToday = () => new Date(Date.now() + 19_800_000).toISOString().slice(0, 10);
const whole = (n, lo, hi) => Number.isInteger(n) && n >= lo && n <= hi;
const positive = (n, max) => Number.isFinite(n) && n > 0 && n <= max;
const active = row => row.status !== 'cancelled';
const startOf = row => row.status === 'completed' ? row.actual.start : row.approvedStart ?? row.proposedStart;
const endOf = row => row.status === 'completed' ? row.actual.finish : startOf(row) + row.activity.duration;
const overlaps = (a, b, c, d) => a < d && c < b;
const csvCell = value => {
  const valueText = String(value ?? '');
  const safe = typeof value === 'string' && /^[\s]*[=+\-@\t\r]/.test(valueText) ? "'" + valueText : valueText;
  return '"' + safe.replaceAll('"', '""') + '"';
};

export function validateActivity(input, id = randomUUID()) {
  const name = text(input.name);
  const category = text(input.category);
  if (!name || !category) throw new Error('Enter an activity name and category.');
  const firstDate = dateKey(input.firstDate);
  const lastDate = input.lastDate ? dateKey(input.lastDate) : null;
  if (lastDate && lastDate < firstDate) throw new Error('The last operating date must follow the first date.');
  if (!['once', 'weekdays', 'daily'].includes(input.recurrence)) throw new Error('Choose a recurrence.');
  const { duration, earliest, deadline, baseline } = input;
  if (!whole(duration, 1, 24) || !whole(earliest, 0, 23) || !whole(deadline, 1, 24) ||
      !whole(baseline, 0, 23) || baseline < earliest || baseline + duration > deadline) {
    throw new Error('The usual run and its full duration must fit the same-day operating window.');
  }
  const measuredKwh = input.measuredKwh ?? null;
  const ratedKw = input.powerKw ?? null;
  if (ratedKw !== null && !positive(ratedKw, 1e6)) throw new Error('Enter a valid positive equipment power.');
  if (measuredKwh !== null && !positive(measuredKwh, 24e6)) throw new Error('Enter valid positive measured electricity.');
  if (measuredKwh === null && ratedKw === null) throw new Error('Enter measured kWh per run or equipment power.');
  const powerKw = measuredKwh === null ? ratedKw : measuredKwh / duration;
  if (!positive(powerKw, 1e6)) throw new Error('The implied mean power exceeds the supported range.');
  const availableStart = input.availableStart ?? earliest;
  const availableEnd = input.availableEnd ?? deadline;
  if (!whole(availableStart, 0, 23) || !whole(availableEnd, 1, 24) ||
      baseline < availableStart || baseline + duration > availableEnd) {
    throw new Error('The usual run must also fit equipment availability.');
  }
  if (!['low', 'normal', 'high'].includes(input.priority)) throw new Error('Choose an activity priority.');
  if (typeof input.flexible !== 'boolean' || typeof input.continuous !== 'boolean') {
    throw new Error('Specify continuity and scheduling flexibility.');
  }
  return { id, name, category, description: text(input.description, 300), equipment: text(input.equipment).toLowerCase(),
    dependency: text(input.dependency) || null, firstDate, lastDate, recurrence: input.recurrence,
    duration, earliest, deadline, baseline, availableStart, availableEnd, powerKw, ratedKw, measuredKwh,
    energyKwh: measuredKwh ?? powerKw * duration, energyBasis: measuredKwh === null ? 'Rated-power estimate' : 'Measured reference',
    priority: input.priority, flexible: input.flexible, continuous: input.continuous, archived: false };
}

function applies(activity, date) {
  return !activity.archived && date >= activity.firstDate && (!activity.lastDate || date <= activity.lastDate) &&
    (activity.recurrence !== 'once' || date === activity.firstDate) &&
    (activity.recurrence !== 'weekdays' || ![0, 6].includes(new Date(date).getUTCDay()));
}

function constraints(rows, row, start, powerLimit) {
  const job = row.activity;
  if (start === null) return 'No operating window selected.';
  const finish = start + job.duration;
  if (!whole(start, Math.max(job.earliest, job.availableStart), Math.min(job.deadline, job.availableEnd) - job.duration)) {
    return 'Run falls outside the operating or equipment window.';
  }
  if ((!job.flexible || !job.continuous) && start !== row.baseline) return 'The usual run is fixed for this activity.';
  const others = rows.filter(other => other.id !== row.id && active(other));
  if (job.dependency) {
    const previous = others.find(other => other.activity.id === job.dependency);
    if (!previous || startOf(previous) === null || endOf(previous) > start) return 'Predecessor must finish first.';
  }
  if (others.some(other => other.activity.dependency === job.id && startOf(other) !== null && startOf(other) < finish)) {
    return 'This window overlaps a dependent activity.';
  }
  if (job.equipment && others.some(other => startOf(other) !== null && other.activity.equipment === job.equipment &&
      overlaps(start, finish, startOf(other), endOf(other)))) return 'Shared equipment is already in use.';
  if (powerLimit !== null) {
    for (let hour = start; hour < finish; hour++) {
      const total = others.filter(other => startOf(other) !== null && startOf(other) <= hour && endOf(other) > hour)
        .reduce((sum, other) => sum + (other.actual?.powerKw ?? other.activity.ratedKw ?? other.activity.powerKw), job.ratedKw ?? job.powerKw);
      if (total > powerLimit + 1e-8) return 'Combined equipment power exceeds the organisation limit.';
    }
  }
  return null;
}

const exposure = (shares, start, finish, energyKwh) => {
  const values = shares?.slice(start, finish);
  return values?.length === finish - start && values.every(value => Number.isFinite(value) && value >= 0 && value <= 1)
    ? values.reduce((sum, value) => sum + value, 0) * energyKwh / (finish - start) : null;
};

function evaluate(row, observed) {
  if (!row.actual) return null;
  const { start, finish, energyKwh } = row.actual;
  const baseline = exposure(observed?.shares, row.baseline, row.baseline + row.activity.duration, energyKwh);
  const completed = exposure(observed?.shares, start, finish, energyKwh);
  if (baseline === null || completed === null) return { status: 'pending' };
  const difference = completed - baseline;
  return { status: Math.abs(difference) < 1e-8 ? 'unchanged' : difference < 0 ? 'improved' : 'worsened',
    baseline, completed, difference, source: observed.source, method: 'same-energy-observed-fossil-share-v1',
    profileHash: createHash('sha256').update(JSON.stringify(observed.shares)).digest('hex'),
    evaluatedAt: now() };
}

function recommend(rows, row, replay, live, ceiling) {
  const job = row.activity;
  const earliest = Math.max(job.earliest, job.availableStart);
  const deadline = Math.min(job.deadline, job.availableEnd);
  const plan = live?.plan?.slice(earliest, deadline).every(Number.isFinite) ? live.plan : null;
  const paired = !plan && live?.fallbackForecast?.primary ? live.fallbackForecast : null;
  const liveModel = plan ? 'PUCSL day-ahead dispatch' : paired ? 'Weather-aware and dispatch agreement' : null;
  const liveShares = plan ?? paired?.primary;
  row.proposedStart = row.baseline;
  row.forecast = replay ? { id: replay.id, date: replay.date, model: replay.model,
    thresholdPp: replay.thresholdPp, holdoutMaePp: replay.holdoutMaePp ?? null } : liveModel ? {
    id: 'live-' + createHash('sha256').update(JSON.stringify([live.date, liveShares, paired?.check])).digest('hex').slice(0, 16),
    date: live.date, model: liveModel, checkedAt: live.checkedAt,
  } : null;
  row.predictedDifference = row.forecast ? 0 : null;
  row.reason = 'No eligible forecast available. Review the usual run.';
  if (!job.flexible || !job.continuous) {
    row.reason = job.flexible ? 'Flexible intermittent runs require manual planning.' : 'This activity has a fixed schedule.';
    return;
  }
  if (!replay && !liveModel) return;
  const starts = [];
  for (let start = earliest; start + job.duration <= deadline; start++) {
    if (constraints(rows, row, start, ceiling)) continue;
    const candidate = { ...job, earliest: start, deadline: start + job.duration };
    if (replay) {
      const choice = conservativeDecision(candidate, [replay.shares, replay.agreementShares], replay.thresholdPp ?? Infinity);
      if (!choice.held) starts.push(choice);
    } else {
      const choice = planPump(candidate, { plan, fallbackForecast: paired });
      if (choice.status === 'planned' && choice.change < -1e-8) {
        starts.push({ start, minBenefit: choice.minimumPredictedBenefit ?? -choice.change });
      }
    }
  }
  starts.sort((a, b) => b.minBenefit - a.minBenefit || a.start - b.start);
  if (!starts.length) {
    row.reason = plan ? 'No conflict-free window improved the published-plan estimate.' :
      'No conflict-free alternative cleared the benefit floor in both forecasts.';
    return;
  }
  row.proposedStart = starts[0].start;
  row.status = 'recommended';
  const shares = replay?.shares ?? liveShares;
  row.predictedDifference = exposure(shares, row.proposedStart, row.proposedStart + job.duration, job.energyKwh) -
    exposure(shares, row.baseline, row.baseline + job.duration, job.energyKwh);
  row.reason = plan ? 'This conflict-free window improves the estimate on the published PUCSL plan.' :
    'Both forecasts cleared the benefit floor for this feasible window.';
}

function reporting(state, from, to, mode) {
  dateKey(from); dateKey(to);
  if (from > to) throw new Error('Start date must precede end date.');
  if (!['operational', 'replay'].includes(mode)) throw new Error('Choose the reporting record type.');
  const rows = state.instances.filter(row => row.mode === mode && row.date >= from && row.date <= to);
  const completed = rows.filter(row => row.status === 'completed');
  const overview = list => {
    const sum = values => values.reduce((total, value) => total + value, 0);
    const evaluated = list.filter(row => Number.isFinite(row.evaluation?.difference));
    const predicted = list.filter(row => Number.isFinite(row.predictedDifference));
    const recordedKwh = sum(list.map(row => row.actual.energyKwh));
    return { completed: list.length, recordedKwh, inventoryKgCo2: recordedKwh * inventoryFactor.kgCo2PerKwh,
      measuredKwh: sum(list.filter(row => row.actual.energyBasis === 'Measured').map(row => row.actual.energyKwh)),
      predictedDifference: predicted.length ? sum(predicted.map(row => row.predictedDifference)) : null,
      predictedCount: predicted.length, evaluated: evaluated.length, pending: list.length - evaluated.length,
      retrospectiveDifference: evaluated.length ? sum(evaluated.map(row => row.evaluation.difference)) : null,
      worsened: evaluated.filter(row => row.evaluation.status === 'worsened').length };
  };
  const group = key => [...Map.groupBy(completed, key)].map(([label, list]) => ({ label, ...overview(list) }))
    .sort((a, b) => a.label.localeCompare(b.label));
  const week = row => {
    const date = new Date(row.date);
    date.setUTCDate(date.getUTCDate() - (date.getUTCDay() + 6) % 7);
    return date.toISOString().slice(0, 10);
  };
  const eligible = state.activities.filter(activity => !activity.archived);
  return { organisation: state.organisation, from, to, mode, factor: inventoryFactor, rows,
    registered: eligible.length, flexible: eligible.filter(activity => activity.flexible && activity.continuous).length,
    planned: rows.length, moved: completed.filter(row => row.baseline !== row.actual.start).length,
    ...overview(completed), byDay: group(row => row.date), byWeek: group(week), byMonth: group(row => row.date.slice(0, 7)),
    byYear: group(row => row.date.slice(0, 4)), byCategory: group(row => row.activity.category),
    byActivity: [...Map.groupBy(completed, row => row.activity.id)].map(([id, list]) =>
      ({ id, label: list[0].activity.name, ...overview(list) })) };
}

export function reportCsv(report) {
  const rows = [
    ['Organisation', 'Mode', 'Date', 'Activity', 'Category', 'Status', 'Usual start SLST', 'Recommended start SLST',
      'Actual start SLST', 'Actual finish SLST', 'Expected kWh', 'Recorded kWh', 'Electricity basis', 'Estimated inventory kg CO2',
      'Factor ID', 'Factor kg CO2/kWh', 'Factor source', 'Predicted fossil-weighted change kWh',
      'Observed fossil-weighted change kWh', 'Evaluation', 'Forecast ID', 'Observed source', 'Observed profile SHA-256', 'Observed method', 'Reason'],
    ...report.rows.map(row => [report.organisation.name, report.mode, row.date, row.activity.name, row.activity.category,
      row.status, row.baseline, row.proposedStart, row.actual?.start, row.actual?.finish, row.activity.energyKwh,
      row.actual?.energyKwh, row.actual?.energyBasis, row.inventory?.kgCo2,
      row.inventory?.factor.id, row.inventory?.factor.kgCo2PerKwh, row.inventory?.factor.url,
      row.predictedDifference, row.evaluation?.difference, row.evaluation?.status, row.forecast?.id, row.evaluation?.source, row.evaluation?.profileHash,
      row.evaluation?.method, row.reason]),
  ];
  return rows.map(row => row.map(csvCell).join(',')).join('\r\n') + '\r\n';
}

export async function openOperations({ file, store, replay, liveFor, observedFor }) {
  const fallback = fileURLToPath(new URL('./data/operations-local.json', import.meta.url));
  const path = file || fallback;
  const empty = () => ({ organisation: { name: 'Sri Lanka Campus Demonstration', capacityKw: null },
    activities: [], instances: [], revision: 0 });
  let state = empty();
  if (!store) {
    try { state = JSON.parse(await readFile(path, 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  let queue = Promise.resolve();
  const transact = (revision, apply) => {
    const pending = queue.then(async () => {
      const current = store ? await store.load() : { state };
      const saved = current.state ?? empty();
      if (revision !== saved.revision) throw new Error('Records changed in another session. Reload and retry.');
      const next = structuredClone(saved);
      await apply(next);
      next.revision++;
      if (store) {
        await store.save(next, current.generation);
      } else {
        await mkdir(dirname(path), { recursive: true });
        const temp = path + '.pending';
        await writeFile(temp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
        await rename(temp, path);
      }
      state = next;
      return state;
    });
    queue = pending.catch(() => {});
    return pending;
  };
  const lookup = (rows, id) => {
    const row = rows.find(item => item.id === id);
    if (!row) throw new Error('Record does not exist.');
    return row;
  };
  const actions = {
    settings(next, input) {
      const name = text(input.name);
      if (!name || (input.capacityKw !== null && !positive(input.capacityKw, 1e7))) {
        throw new Error('Enter an organisation name and a positive optional capacity limit.');
      }
      next.organisation = { name, capacityKw: input.capacityKw };
    },
    save(next, input) {
      const previous = input.id ? lookup(next.activities, input.id) : null;
      if (previous?.archived) throw new Error('Archived activities cannot be edited.');
      const row = validateActivity(input, previous?.id);
      for (let dependency = row.dependency; dependency;) {
        if (dependency === row.id) throw new Error('Activity dependencies cannot form a cycle.');
        const parent = lookup(next.activities, dependency);
        if (parent.archived) throw new Error('Choose a predecessor that is active.');
        dependency = parent.dependency;
      }
      if (previous) next.activities[next.activities.indexOf(previous)] = row;
      else next.activities.push(row);
    },
    archive(next, input) {
      if (next.activities.some(row => !row.archived && row.dependency === input.id)) {
        throw new Error('Remove the activity as a predecessor before archiving it.');
      }
      lookup(next.activities, input.id).archived = true;
    },
    async plan(next, input) {
      const date = dateKey(input.date);
      if (!['operational', 'replay'].includes(input.mode)) throw new Error('Choose a record type.');
      // Each activity runs at most once for a given date and record type.
      const rows = next.instances.filter(row => row.date === date && row.mode === input.mode);
      const added = [];
      for (const activity of next.activities) {
        if (!applies(activity, date)) continue;
        const id = [input.mode, date, activity.id].join(':');
        if (rows.some(row => row.id === id)) continue;
        const row = { id, mode: input.mode, date, activity: structuredClone(activity), baseline: activity.baseline,
          status: 'planned', proposedStart: activity.baseline, createdAt: now() };
        added.push(row);
        rows.push(row);
        next.instances.push(row);
      }
      const rank = { high: 0, normal: 1, low: 2 };
      const live = added.length && input.mode === 'operational' ? await liveFor?.(date) : null;
      for (const row of added.sort((a, b) => rank[a.activity.priority] - rank[b.activity.priority])) {
        recommend(rows, row, input.mode === 'replay' && replay?.date === date ? replay : null,
          live, next.organisation.capacityKw);
      }
    },
    approve(next, input) {
      const row = lookup(next.instances, input.id);
      if (!['planned', 'recommended', 'approved'].includes(row.status)) throw new Error('This record is closed.');
      const rows = next.instances.filter(other => other.date === row.date && other.mode === row.mode);
      const conflict = constraints(rows, row, input.start, next.organisation.capacityKw);
      if (conflict) throw new Error(conflict);
      const parent = rows.find(other => other.activity.id === row.activity.dependency);
      if (parent && !['approved', 'completed'].includes(parent.status)) throw new Error('Approve the predecessor first.');
      row.approvedStart = input.start;
      row.status = 'approved';
      row.approvedAt = now();
      row.review = input.start === row.proposedStart ? 'Accepted' : input.start === row.baseline ? 'Retained usual run' : 'Edited';
      (row.approvals ??= []).push({ start: input.start, at: row.approvedAt, decision: row.review });
    },
    cancel(next, input) {
      const row = lookup(next.instances, input.id);
      if (row.status === 'completed') throw new Error('Completed runs cannot be cancelled.');
      if (next.instances.some(other => other.date === row.date && other.mode === row.mode &&
          other.activity.dependency === row.activity.id && ['approved', 'completed'].includes(other.status))) {
        throw new Error('Review the approved dependent run before cancelling its predecessor.');
      }
      row.status = 'cancelled';
      row.cancelledAt ??= now();
    },
    async complete(next, input) {
      const row = lookup(next.instances, input.id);
      if (row.status !== 'approved') throw new Error('Approve the run before recording completion.');
      if (row.mode === 'operational' && row.date > localToday()) throw new Error('Future operations cannot be marked completed.');
      if (!whole(input.start, 0, 23) || !whole(input.finish, input.start + 1, 24)) throw new Error('Enter same-day actual hours.');
      const completed = next.instances.filter(other => other.date === row.date && other.mode === row.mode &&
        other.status === 'completed');
      if (row.activity.equipment && completed.some(other => other.activity.equipment === row.activity.equipment &&
          overlaps(input.start, input.finish, other.actual.start, other.actual.finish))) {
        throw new Error('Actual runs overlap on the same equipment. Check the recorded times before saving.');
      }
      if (row.activity.dependency) {
        const parent = completed.find(other => other.activity.id === row.activity.dependency);
        if (!parent || parent.actual.finish > input.start) throw new Error('Record the predecessor finishing before this run.');
      }
      const measured = input.measuredKwh ?? null;
      if (measured !== null && !positive(measured, 24e6)) throw new Error('Enter positive metered kWh.');
      if (measured === null && input.confirmEstimated !== true) throw new Error('Confirm estimated energy or enter measured kWh.');
      const energyKwh = measured ?? row.activity.powerKw * (input.finish - input.start);
      row.actual = { start: input.start, finish: input.finish, energyKwh, powerKw: energyKwh / (input.finish - input.start),
        energyBasis: measured === null ? 'Estimated from reference power and elapsed hours' : 'Measured' };
      row.inventory = { factor: inventoryFactor, kgCo2: energyKwh * inventoryFactor.kgCo2PerKwh };
      row.status = 'completed';
      row.completedAt = now();
      row.evaluation = evaluate(row, await observedFor(row.date));
    },
    async evaluate(next, input) {
      const row = lookup(next.instances, input.id);
      if (row.status !== 'completed') throw new Error('Complete the run before evaluation.');
      if (row.evaluation?.status !== 'pending') return;
      row.evaluation = evaluate(row, await observedFor(row.date));
    },
  };

  return {
    async refresh() {
      if (!store) return;
      const { state: latest } = await store.load();
      if (latest && latest.revision >= state.revision) state = latest;
    },
    view() {
      return { ...state, factor: inventoryFactor, replayDate: replay?.date ?? null, today: localToday(),
        instances: state.instances.map(row => ({
          ...row,
          conflict: active(row) && row.status !== 'completed' &&
            constraints(state.instances.filter(other => other.date === row.date && other.mode === row.mode),
              row, startOf(row), state.organisation.capacityKw) || null,
        })) };
    },
    async change(input) {
      const action = Object.hasOwn(actions, input.action) && actions[input.action];
      if (!action) throw new Error('Unknown operation.');
      await transact(input.revision, next => action(next, input));
      return this.view();
    },
    report(params) { return reporting(state, params.from, params.to, params.mode); },
  };
}
