const $ = selector => document.querySelector(selector);
const form = $('#activity');
const plan = $('#plan');
const reportForm = $('#report');
let state;
let editing;
let reportQuery;
const nullable = value => value === '' || value == null ? null : Number(value);
const time = hour => hour == null ? '—' : String(hour).padStart(2, '0') + ':00';
const number = value => Number.isFinite(value) ? value.toFixed(2) : '—';
const difference = value => Number.isFinite(value) ? (value > 0 ? '+' : '') + value.toFixed(2) : '—';
const node = (tag, label, className) => {
  const element = document.createElement(tag);
  if (label != null) element.textContent = label;
  if (className) element.className = className;
  return element;
};
const data = element => Object.fromEntries(new FormData(element));
function announce(message, isError = false) {
  $('#status').textContent = message;
  $('#status').className = isError ? 'warning' : '';
}
function button(label, callback) {
  const element = node('button', label, 'secondary');
  element.type = 'button';
  element.addEventListener('click', callback);
  return element;
}
async function fetchJson(path, body) {
  const response = await fetch(path, body === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error ?? 'The request failed.');
  return result;
}
const api = '/api/operations';

async function mutate(action, values, message, control) {
  if (control) control.disabled = true;
  try {
    state = await fetchJson(api, { ...values, action, revision: state.revision });
    redraw();
    if (reportQuery) {
      try { await loadReport(reportQuery); } catch { reportQuery = undefined; $('#report-body').hidden = true; }
    }
    announce(message);
    return true;
  } catch (error) {
    if (error.message.startsWith('Records changed')) {
      state = await fetchJson(api);
      redraw();
    }
    announce(error.message, true);
    return false;
  } finally {
    if (control) control.disabled = false;
  }
}

document.querySelectorAll('[data-section]').forEach(tab => {
  tab.addEventListener('click', () => {
    for (const other of document.querySelectorAll('[data-section]')) {
      const selected = other === tab;
      other.setAttribute('aria-pressed', selected);
      $('#' + other.dataset.section).hidden = !selected;
    }
  });
});

function updateDependencies() {
  const select = form.elements.dependency;
  const selected = select.value;
  select.replaceChildren(new Option('None', ''), ...state.activities
    .filter(activity => !activity.archived && activity.id !== editing)
    .map(activity => new Option(activity.name, activity.id)));
  select.value = [...select.options].some(option => option.value === selected) ? selected : '';
}
function getDraft() {
  const values = data(form);
  for (const key of ['powerKw', 'measuredKwh', 'duration', 'earliest', 'deadline', 'baseline', 'availableStart', 'availableEnd']) {
    values[key] = nullable(values[key]);
  }
  for (const key of ['flexible', 'continuous']) {
    values[key] = values[key] === '' ? null : values[key] === 'true';
  }
  return values;
}
function fillDraft(values) {
  for (const [key, value] of Object.entries(values)) {
    if (form.elements.namedItem(key) && key !== 'id') form.elements.namedItem(key).value = value ?? '';
  }
}
function clearDraft() {
  editing = undefined;
  form.reset();
  form.elements.firstDate.value = state.today;
  $('#template').value = '';
  $('#editor-title').textContent = 'Register an activity';
  updateDependencies();
}
$('#new-activity').addEventListener('click', clearDraft);
$('#activity').addEventListener('submit', async event => {
  event.preventDefault();
  if (await mutate('save', { ...getDraft(), id: editing }, 'Activity saved.', event.submitter)) clearDraft();
});
$('#org').addEventListener('submit', async event => {
  event.preventDefault();
  const values = data(event.currentTarget);
  await mutate('settings', { ...values, capacityKw: nullable(values.capacityKw) }, 'Organisation settings saved.', event.submitter);
});
$('#template').addEventListener('change', event => {
  const choice = event.target.value;
  if (!choice) return;
  const date = state.replayDate ?? state.today;
  editing = undefined;
  form.reset();
  updateDependencies();
  const templates = {
    pump: { name: 'Transfer pump', category: 'Pumping', powerKw: 25, duration: 4, baseline: 8, equipment: 'pump-a' },
    cooling: { name: 'Chilled water storage', category: 'Cooling', powerKw: 30, duration: 3, baseline: 12, equipment: 'chiller-a' },
    ventilation: { name: 'Fixed ventilation', category: 'Ventilation', powerKw: 10, duration: 3, baseline: 9, flexible: false, equipment: 'fan-a' },
  };
  $('#editor-title').textContent = 'Review demonstration activity';
  fillDraft({ firstDate: date, recurrence: 'weekdays', earliest: 7, deadline: 21, flexible: true,
    continuous: true, ...templates[choice] });
  if (state.replayDate) {
    plan.elements.mode.value = 'replay';
    plan.elements.date.value = date;
    reportForm.elements.mode.value = 'replay';
    reportForm.elements.from.value = date;
    reportForm.elements.to.value = date;
    renderPlan();
  }
});
$('#extract').addEventListener('click', async event => {
  const control = event.currentTarget;
  const prompt = $('#activity-prompt').value.trim();
  if (!prompt) return announce('Describe one activity first.', true);
  control.disabled = true;
  const revision = state.revision;
  const draft = JSON.stringify(getDraft());
  const activity = editing;
  try {
    const result = await fetchJson(api + '/interpret', { text: prompt });
    if (revision !== state.revision || draft !== JSON.stringify(getDraft()) || activity !== editing) {
      return announce('The draft changed while Gemini was working. Extract again to update it.', true);
    }
    fillDraft(result);
    announce('Draft loaded for review. ' + (result.missing || 'Confirm dates, flexibility and all constraints before saving.'));
  } catch (error) { announce(error.message, true); }
  finally { control.disabled = !state.geminiConfigured; }
});

function renderActivities() {
  const rows = state.activities.filter(activity => !activity.archived);
  $('#activities').replaceChildren();
  if (!rows.length) $('#activities').append(node('p', 'No active activities. Register an activity or start from a demonstration template.'));
  for (const activity of rows) {
    const section = node('div', null, 'operation-record');
    section.append(node('strong', activity.name), node('p', [
      activity.category, activity.recurrence, activity.flexible && activity.continuous ? 'Flexible' : 'Fixed or manual',
      time(activity.baseline) + '–' + time(activity.baseline + activity.duration),
    ].join(' · ')), node('p', number(activity.energyKwh) + ' kWh per run · ' + activity.energyBasis));
    const actions = node('div', null, 'operation-actions');
    actions.append(button('Edit', () => {
      editing = activity.id;
      updateDependencies();
      fillDraft({ ...activity, powerKw: activity.ratedKw });
      $('#editor-title').textContent = 'Edit ' + activity.name;
      form.elements.name.focus();
    }), button('Archive', async event => {
      if (await mutate('archive', { id: activity.id }, 'Activity archived. Its daily records remain available.', event.currentTarget) && editing === activity.id) clearDraft();
    }));
    section.append(actions);
    $('#activities').append(section);
  }
}
function lane(label, start, finish, style = '') {
  const line = node('div');
  const caption = node('div', null, 'lane-label');
  caption.append(node('span', label), node('strong', time(start) + '–' + time(finish)));
  const track = node('div', null, 'track ' + style);
  track.setAttribute('aria-hidden', 'true');
  const bar = node('span');
  bar.style.left = start / 24 * 100 + '%';
  bar.style.width = (finish - start) / 24 * 100 + '%';
  track.append(bar);
  line.append(caption, track);
  return line;
}
function field(name, label, value, min, max, required = true) {
  const wrapper = node('label', label);
  const input = node('input');
  Object.assign(input, { type: 'number', name, value, min, max, required });
  wrapper.append(input);
  return wrapper;
}
function recordForm(row) {
  const block = node('div', null, 'operation-actions');
  if (['planned', 'recommended', 'approved'].includes(row.status)) {
    const approve = node('form');
    const start = field('start', 'Approved start (hour)', row.approvedStart ?? row.proposedStart, 0, 23);
    const submit = node('button', row.status === 'approved' ? 'Update approved start' : 'Approve');
    approve.append(start, submit);
    approve.addEventListener('submit', async event => {
      event.preventDefault();
      await mutate('approve', { id: row.id, start: Number(data(approve).start) }, 'Schedule approved.', event.submitter);
    });
    block.append(approve);
    if (row.proposedStart !== row.baseline && row.status !== 'approved') {
      block.append(button('Reject shift · keep usual run', event =>
        mutate('approve', { id: row.id, start: row.baseline }, 'Usual run approved.', event.currentTarget)));
    }
    block.append(button('Cancel run', event => mutate('cancel', { id: row.id }, 'Run cancelled.', event.currentTarget)));
  }
  if (row.status === 'approved') {
    const completion = node('details', null, 'assistant');
    completion.append(node('summary', row.mode === 'replay' ? 'Record demonstration completion' : 'Record completion'));
    const actual = node('form');
    const fields = node('div', null, 'fields');
    const measured = field('measuredKwh', 'Actual measured kWh', '', 0.001, 24000000, false);
    measured.querySelector('input').step = 'any';
    const confirmation = node('label', 'Confirm estimate if no reading');
    const checkbox = node('input');
    Object.assign(checkbox, { type: 'checkbox', name: 'confirmEstimated' });
    confirmation.append(checkbox);
    fields.append(field('start', 'Actual start (hour)', row.approvedStart, 0, 23),
      field('finish', 'Actual finish (hour)', row.approvedStart + row.activity.duration, 1, 24), measured, confirmation);
    actual.append(fields, node('button', 'Save completion'));
    actual.addEventListener('submit', async event => {
      event.preventDefault();
      const values = data(actual);
      announce('Saving completion and checking observed dispatch…');
      await mutate('complete', { id: row.id, start: Number(values.start), finish: Number(values.finish),
        measuredKwh: nullable(values.measuredKwh), confirmEstimated: values.confirmEstimated === 'on' },
      'Completion saved.', event.submitter);
    });
    completion.append(actual);
    block.append(completion);
  }
  if (row.evaluation?.status === 'pending') {
    block.append(button('Check observed dispatch', event =>
      mutate('evaluate', { id: row.id }, 'Retrospective evaluation refreshed.', event.currentTarget)));
  }
  return block;
}
function renderPlan() {
  const filters = data(plan);
  const rows = state.instances.filter(row => row.date === filters.date && row.mode === filters.mode);
  const target = $('#runs');
  target.replaceChildren();
  if (filters.mode === 'replay') target.append(node('p', 'Historical replay · all recorded executions are demonstration records.'));
  if (!rows.length) target.append(node('p', 'No daily records for this selection.'));
  for (const row of rows) {
    const article = node('article', null, 'panel');
    const head = node('div', null, 'panel-head');
    head.append(node('h2', row.activity.name), node('span', row.status, 'badge'));
    article.append(head, node('p', row.reason), lane('Original usual run', row.baseline, row.baseline + row.activity.duration, 'usual'),
      lane('Proposed run', row.proposedStart, row.proposedStart + row.activity.duration));
    if (row.approvedStart != null && row.approvedStart !== row.proposedStart) {
      article.append(lane('Approved run', row.approvedStart, row.approvedStart + row.activity.duration));
    }
    if (row.actual) article.append(lane('Completed run', row.actual.start, row.actual.finish));
    article.append(node('p', 'Expected electricity ' + number(row.activity.energyKwh) + ' kWh · predicted change ' +
      difference(row.predictedDifference) + ' fossil-weighted kWh'));
    if (row.forecast) article.append(node('p', row.forecast.model + ' · ' + row.forecast.date +
      ' · holdout MAE ' + number(row.forecast.holdoutMaePp) + ' percentage points'));
    if (row.conflict) article.append(node('p', row.conflict, 'warning'));
    if (row.evaluation) article.append(node('p', 'Observed evaluation ' + row.evaluation.status +
      (row.evaluation.status === 'pending' ? '' : ' · ' + difference(row.evaluation.difference) + ' fossil-weighted kWh'),
    row.evaluation.status === 'worsened' ? 'warning' : ''));
    article.append(recordForm(row));
    target.append(article);
  }
}
plan.addEventListener('change', () => {
  if (plan.elements.mode.value === 'replay' && state.replayDate && plan.elements.date.value === state.today) {
    plan.elements.date.value = state.replayDate;
  }
  renderPlan();
});
plan.addEventListener('submit', event => {
  event.preventDefault();
  mutate('plan', data(plan), 'Daily plan updated. Existing records are preserved.', event.submitter);
});

function table(headers, rows) {
  const wrapper = node('div', null, 'table-wrap');
  const grid = node('table');
  const heading = grid.createTHead().insertRow();
  for (const item of headers) {
    const header = node('th', item);
    header.scope = 'col';
    heading.append(header);
  }
  const body = grid.createTBody();
  for (const row of rows) {
    const line = body.insertRow();
    for (const value of row) line.insertCell().textContent = value ?? '—';
  }
  wrapper.append(grid);
  return wrapper;
}
function renderReport(report) {
  const target = $('#report-body');
  target.hidden = false;
  const source = node('a', report.factor.source + ' ↗');
  source.href = report.factor.url;
  target.replaceChildren(node('h2', report.organisation.name),
    node('p', report.from + ' to ' + report.to + ' · ' + (report.mode === 'replay' ? 'Historical replay demonstration' : 'Operational records')),
    node('p', 'Coverage is limited to tracked activities. Electricity inventory uses the ' + report.factor.year + ' annual average (' +
      report.factor.kgCo2PerKwh + ' kg CO₂/kWh).'), source);
  const meters = node('div', null, 'report-meters');
  for (const [label, value] of [
    ['Completed runs', report.completed], ['Recorded electricity', number(report.recordedKwh) + ' kWh'],
    ['Annual-factor estimate', number(report.inventoryKgCo2) + ' kg CO₂'], ['Worsened outcomes', report.worsened],
  ]) {
    const item = node('div');
    item.append(node('strong', value), node('span', label));
    meters.append(item);
  }
  target.append(meters, node('p', report.flexible + ' of ' + report.registered + ' active activities are continuously shiftable. ' +
    report.planned + ' daily records · ' + report.moved + ' completed at a different start · ' +
    report.evaluated + ' evaluated · ' + report.pending + ' pending.'),
  node('p', 'Metered electricity ' + number(report.measuredKwh) + ' kWh. Totals include estimates where a meter reading was unavailable.'),
  node('p', 'Predicted fossil-weighted change ' + difference(report.predictedDifference) + ' kWh across ' +
    report.predictedCount + ' completed runs with forecasts. Observed change ' + difference(report.retrospectiveDifference) +
    ' kWh across ' + report.evaluated + ' evaluated runs.'),
  node('p', 'Observed comparisons use the same recorded kWh at the original counterfactual start and actual run. Energy within each run is assumed constant. Fossil exposure is distinct from the annual inventory estimate. This is a supporting record for tracked activities.'));
  if (report.byDay.length > 1) {
    const trend = node('details', null, 'report-group');
    const days = report.byDay.slice(-14);
    const scale = Math.max(...days.map(day => day.recordedKwh));
    trend.append(node('summary', 'Recorded electricity by day · up to 14 recorded days'));
    for (const day of days) {
      const plot = node('div', null, 'operation-record');
      const caption = node('div', null, 'lane-label');
      caption.append(node('span', day.label), node('strong', number(day.recordedKwh) + ' kWh'));
      const track = node('div', null, 'track');
      track.setAttribute('aria-hidden', 'true');
      const bar = node('span');
      bar.style.width = day.recordedKwh / scale * 100 + '%';
      track.append(bar);
      plot.append(caption, track);
      trend.append(plot);
    }
    target.append(trend);
  }
  target.append(table(['Date', 'Activity', 'Status', 'Usual', 'Proposed', 'Actual', 'kWh', 'Inventory kg CO₂', 'Predicted kWh', 'Observed kWh', 'Evaluation'],
    report.rows.map(row => [row.date, row.activity.name, row.status, time(row.baseline), time(row.proposedStart),
      time(row.actual?.start), number(row.actual?.energyKwh), number(row.inventory?.kgCo2),
      difference(row.predictedDifference), difference(row.evaluation?.difference), row.evaluation?.status])));
  for (const [label, list] of [['Activity', report.byActivity], ['Category', report.byCategory], ['Day', report.byDay],
    ['Week starting Monday', report.byWeek], ['Month', report.byMonth], ['Year', report.byYear]]) {
    if (!list.length) continue;
    const group = node('details', null, 'report-group');
    group.append(node('summary', 'By ' + label.toLowerCase()), table([label, 'Runs', 'Recorded kWh', 'Inventory kg CO₂',
      'Observed change kWh', 'Pending'], list.map(item => [item.label, item.completed, number(item.recordedKwh),
      number(item.inventoryKgCo2), difference(item.retrospectiveDifference), item.pending])));
    target.append(group);
  }
}
async function loadReport(query) {
  const report = await fetchJson(api + '/report?' + new URLSearchParams(query));
  renderReport(report);
  reportQuery = query;
  $('#csv').href = api + '/csv?' + new URLSearchParams(query);
  $('#report-actions').hidden = false;
  $('#insight').disabled = !state.geminiConfigured || !report.completed;
}
reportForm.addEventListener('submit', async event => {
  event.preventDefault();
  try { await loadReport(data(reportForm)); announce('Report loaded.'); }
  catch (error) { announce(error.message, true); }
});
$('#print').addEventListener('click', () => window.print());
$('#insight').addEventListener('click', async event => {
  const control = event.currentTarget;
  const query = reportQuery;
  control.disabled = true;
  try {
    const insight = await fetchJson(api + '/insight', query);
    if (query !== reportQuery) return;
    $('#report-body').querySelector('.ai-interpretation')?.remove();
    const note = node('p', 'Gemini review suggestion: ' + insight.note + ' Highest recorded activity: ' +
      insight.largest.label + ' (' + number(insight.largest.recordedKwh) + ' kWh).', 'ai-interpretation');
    $('#report-body').append(note);
    announce('Report interpretation ready.');
  } catch (error) { announce(error.message, true); }
  finally { control.disabled = !state.geminiConfigured; }
});
function redraw() {
  $('#org-title').textContent = state.organisation.name;
  $('#org').elements.name.value = state.organisation.name;
  $('#org').elements.capacityKw.value = state.organisation.capacityKw ?? '';
  $('#extract').disabled = !state.geminiConfigured;
  updateDependencies();
  renderActivities();
  renderPlan();
}
try {
  state = await fetchJson(api);
  plan.elements.date.value = state.today;
  reportForm.elements.from.value = state.today.slice(0, 8) + '01';
  reportForm.elements.to.value = state.today;
  clearDraft();
  redraw();
} catch (error) {
  announce('Operations could not load. ' + error.message, true);
  document.querySelectorAll('button, input, select, textarea').forEach(control => { control.disabled = true; });
}
