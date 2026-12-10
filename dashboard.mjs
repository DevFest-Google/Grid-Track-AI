const $ = selector => document.querySelector(selector);
const form = $('#job');
const mode = $('#mode');
const hour = $('#hour');
const interpret = $('#interpret');
const result = $('#result');
const opportunity = $('#opportunity');
const time = value => String(value).padStart(2, '0') + ':00';
const dateLabel = value => new Intl.DateTimeFormat('en-GB', {
  day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC',
}).format(new Date(value + 'T00:00:00Z'));
const signed = value => (value > 0 ? '+' : value < 0 ? '−' : '') + Math.abs(value).toFixed(2);
const element = (tag, text, className) => {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
};
const views = {
  overview: ['Grid workspace', 'Plan tomorrow’s pumping', 'Choose a lower-fossil operating window for a Sri Lankan facility while keeping the same pumping energy.'],
  optimiser: ['Pump planner', 'Plan a pumping run', 'Enter the operating limits, then compare tomorrow’s windows with your usual schedule.'],
  models: ['Methods & evidence', 'How GridWise makes a decision', 'Review the inputs, calculations, and observed outcomes behind each recommendation.'],
};
let config;
let selected;
let scheduleVersion = 0;
let formVersion = 0;
let pending = false;
let awaitingReview = false;
let scheduledWindow;

for (const select of form.querySelectorAll('select[data-first]')) {
  for (let value = Number(select.dataset.first); value <= Number(select.dataset.last); value++) {
    select.add(new Option(time(value), value, value === Number(select.dataset.default)));
  }
  select.value = select.dataset.default;
}

function route(focus = false) {
  const id = location.hash.slice(1);
  if (id === 'main') return;
  const view = Object.hasOwn(views, id) ? id : 'overview';
  const [name, title, description] = views[view];
  $('#location').textContent = name;
  $('#page-title').textContent = title;
  $('#page-description').textContent = description;
  $('.profile-control').hidden = view === 'models';
  document.querySelectorAll('.view').forEach(section => { section.hidden = section.id !== view; });
  document.querySelectorAll('nav a').forEach(link => {
    if (link.hash === '#' + view) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  });
  if (focus && config) {
    $('#page-title').focus({ preventScroll: true });
    window.scrollTo(0, 0);
  }
  if (view === 'overview') {
    drawChart();
    if (config) refreshFeeds();
  }
}
window.addEventListener('hashchange', () => route(true));

async function requestJson(path, body) {
  const options = body === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  };
  const response = await fetch(path, { ...options, signal: AbortSignal.timeout(22000) });
  const payload = await response.json();
  if (!response.ok) throw new Error(payload.error ?? 'The request failed. Try again.');
  return payload;
}

function table(headers, rows) {
  const view = element('table');
  const head = view.createTHead().insertRow();
  for (const label of headers) {
    const cell = element('th', label);
    cell.scope = 'col';
    head.append(cell);
  }
  const body = view.createTBody();
  for (const values of rows) {
    const row = body.insertRow();
    for (const value of values) row.insertCell().textContent = value;
  }
  return view;
}

function populateEvidence() {
  if (config.inventoryFactor) {
    const { kgCo2PerKwh, year, url } = config.inventoryFactor;
    const source = element('a', 'SLSEA ' + year);
    source.href = url;
    $('#inventory-example').replaceChildren(document.createTextNode('Inventory example: 100 kWh × ' +
      kgCo2PerKwh.toFixed(4) + ' kg CO₂/kWh = ' + (100 * kgCo2PerKwh).toFixed(2) + ' kg CO₂ using '), source, '.');
  }
  const followup = config.followupSummary;
  if (followup?.march.length) {
    $('#followup').hidden = false;
    const { days, first, last } = followup.march[0];
    $('#followup-context').textContent = days + ' aligned days, ' + dateLabel(first) + ' to ' + dateLabel(last) +
      '. The complete previous day is a retrospective comparator because it extends past the 18:00 SLST decision cutoff. ' +
      'Release times for older profiles remain unverified.';
    const headers = ['Model or policy', 'MAE (pp)', 'Mean observed change (kWh/job)', 'Shifted / worsened'];
    const rows = results => results.map(row => [row.name, row.maePp.toFixed(2),
      signed(row.observedChangeKwh), row.shifted + ' / ' + row.worsened]);
    $('#followup-table').replaceChildren(table(headers, rows(followup.march)));
    if (followup.rainfall.length) {
      $('#rainfall-context').hidden = false;
      $('#rainfall-table').hidden = false;
      $('#rainfall-context').textContent = 'Matched catchment rainfall experiment · ' + followup.rainfallSource +
        '. The lag assumptions use a finalized archive and operational release timestamps remain unverified.';
      $('#rainfall-table').replaceChildren(table(headers, rows(followup.rainfall)));
    }
  }
  const replay = config.forecast;
  $('#dec-context').textContent = replay
    ? 'Validation ' + replay.validationFrom + ' to ' + replay.validationTo + ' · Holdout ' + replay.testFrom + ' to ' + replay.testTo
    : 'December forecast evaluation is unavailable.';
  if (replay) {
    $('#dec-table').replaceChildren(table(['Model', 'Validation MAE (pp)', 'Holdout MAE (pp)', 'Holdout RMSE (pp)'],
      replay.benchmarks.map(row => [row.name, row.validation.mae.toFixed(2), row.test.mae.toFixed(2), row.test.rmse.toFixed(2)])));
  }
  const summary = config.weatherSummary;
  const test = summary?.splits.test;
  $('#evaluation-context').textContent = test
    ? test.days + ' aligned holdout days, ' + test.first + ' to ' + test.last +
      '. Mean change uses observed fossil-weighted electricity for the same 100 kWh pump job. Lower is better.'
    : 'The weather and storage evaluation is unavailable.';
  if (summary) {
    $('#evaluation-table').replaceChildren(table(['Model', 'MAE (pp)', 'Mean change (kWh)', 'Improved / worsened days'],
      summary.models.map(row => [row.name, row.mae.toFixed(2), signed(row.meanChange), row.improved + ' / ' + row.worsened])));
    const baseline = summary.models.find(row => row.name === 'Current previous-day baseline');
    const threshold = summary.models.find(row => row.name === 'Previous day + validation threshold');
    if (baseline && threshold) {
      $('#decision-note').textContent =
        'The previous-day forecast scored ' + baseline.mae.toFixed(2) + ' pp MAE with either decision policy. ' +
        'The threshold changed the mean observed outcome from ' + signed(baseline.meanChange) + ' to ' +
        signed(threshold.meanChange) + ' kWh per job, and worsened days fell from ' + baseline.worsened +
        ' to ' + threshold.worsened + ' on this holdout.';
      $('#decision-note').hidden = false;
    }
    const policy = summary.fallback;
    if (policy) {
      $('#fallback-note').textContent = 'The live fallback policy moved ' + policy.shifted + ' of ' + policy.days +
        ' held-out runs. Observed fossil-weighted use improved on ' + policy.improved + ' and worsened on ' +
        policy.worsened + '. Average change across all runs was ' + signed(policy.meanChange) + ' kWh per 100 kWh job.';
      $('#fallback-note').hidden = false;
    }
  }
}

function showProfile() {
  const replay = { forecast: config.forecast, weather: config.weatherReplay, guarded: config.guardedReplay }[mode.value];
  const cautious = mode.value === 'guarded';
  const series = replay ? [
    { label: 'Observed', values: replay.observedShares.map(value => value * 100), style: '' },
    { label: 'Replay forecast', values: replay.shares.map(value => value * 100), style: 'estimated' },
  ] : [{ label: 'Simulated', values: config.scenario, style: 'estimated' }];
  if (cautious) series.push({ label: 'Calendar + dispatch check',
    values: replay.agreementShares.map(value => value * 100), style: 'agreement' });
  selected = { replay, series, unit: replay ? '%' : 'g CO₂/kWh', max: replay ? 100 : Math.ceil(Math.max(...config.scenario) / 200) * 200 };
  $('#signal-title').textContent = replay ? 'Hourly fossil generation share' : 'Hourly carbon intensity';
  $('#profile-kind').textContent = replay ? 'Historical replay' : 'Simulation';
  $('#profile').textContent = replay
    ? dateLabel(replay.date) + ' · PUCSL reported generation · ' + replay.model
    : 'Illustrative 24-hour profile · Energy-related intensity';
  $('#schedule-context').textContent = replay ? dateLabel(replay.date) + ' · Historical replay · SLST' : 'Simulated intensity · SLST';
  const values = series[0].values;
  const at = values.indexOf(replay ? Math.max(...values) : Math.min(...values));
  const average = values.reduce((sum, value) => sum + value, 0) / values.length;
  const metrics = replay ? [
    ['Mean observed share', formatValue(average), '24-hour mean of reported shares'],
    ['Peak observed share', formatValue(values[at]), time(at) + ' SLST'],
    ['Holdout MAE', replay.benchmarks[0].test.mae.toFixed(2) + ' pp', cautious ? 'Two-day persistence · March holdout' : 'Mean absolute forecast error'],
  ] : [
    ['Mean intensity', formatValue(average), 'Illustrative hourly mean'],
    ['Lowest intensity', formatValue(values[at]), time(at) + ' SLST'],
    ['Peak intensity', formatValue(Math.max(...values)), 'Illustrative daily peak'],
  ];
  $('#metrics').replaceChildren(...metrics.map(([label, value, detail]) => {
    const card = element('div', undefined, 'metric');
    card.append(element('p', label), element('strong', value), element('small', detail));
    return card;
  }));
  $('#legend').replaceChildren(...series.map(line => {
    const item = element('span');
    item.append(element('i', undefined, line.style), document.createTextNode(line.label));
    return item;
  }));
  $('#hour-table').replaceChildren(table(['Hour (SLST)', ...series.map(line => line.label + ' (' + selected.unit + ')')],
    values.map((_, index) => [time(index), ...series.map(line => line.values[index].toFixed(replay ? 1 : 0))])));
  drawChart();
  showHour();
}

function formatValue(value) {
  return selected.replay ? value.toFixed(1) + '%' : value.toFixed(0) + ' ' + selected.unit;
}

function svgElement(tag, attributes, text) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value);
  if (text !== undefined) node.textContent = text;
  return node;
}

function drawChart() {
  const container = $('#chart');
  const width = container.clientWidth;
  const height = container.clientHeight;
  if (!selected || width < 100 || !height) {
    container.updateMarkers = undefined;
    return;
  }
  const left = 39;
  const right = width - 20;
  const top = 20;
  const bottom = height - 24;
  const x = value => left + value / 24 * (right - left);
  const y = value => bottom - value / selected.max * (bottom - top);
  const svg = svgElement('svg', { viewBox: [0, 0, width, height].join(' '), role: 'img', 'aria-labelledby': 'signal-title', 'aria-describedby': 'profile' });
  const definitions = svgElement('defs', {});
  const gradient = svgElement('linearGradient', { id: 'chart-fill', x2: 0, y2: 1, gradientUnits: 'objectBoundingBox' });
  gradient.append(svgElement('stop', { offset: 0, 'stop-color': '#a794ee', 'stop-opacity': .24 }),
    svgElement('stop', { offset: 1, 'stop-color': '#a794ee', 'stop-opacity': .01 }));
  definitions.append(gradient);
  svg.append(definitions);
  svg.append(svgElement('text', { x: 0, y: 12 }, selected.unit));
  for (const ratio of [0, .25, .5, .75, 1]) {
    const value = selected.max * ratio;
    svg.append(svgElement('line', { x1: left, x2: right, y1: y(value), y2: y(value), class: 'chart-grid' }),
      svgElement('text', { x: left - 7, y: y(value) + 4, 'text-anchor': 'end' }, value));
  }
  for (const value of [0, 6, 12, 18, 24]) {
    svg.append(svgElement('text', { x: x(value), y: height - 4, 'text-anchor': 'middle' }, time(value)));
  }
  if (scheduledWindow) {
    const start = x(scheduledWindow.start);
    const finish = x(scheduledWindow.finish);
    const range = time(scheduledWindow.start) + '–' + time(scheduledWindow.finish);
    const band = svgElement('rect', { x: start, y: top, width: Math.max(3, finish - start), height: bottom - top, class: 'window-band' });
    band.append(svgElement('title', {}, 'Compared operating window ' + range + ' SLST'));
    svg.append(band);
  }
  svg.append(svgElement('line', { id: 'crosshair', y1: top, y2: bottom, class: 'chart-axis' }));
  for (const series of selected.series) {
    const points = series.values.map((value, index) => x(index) + ',' + y(value)).join(' ');
    if (series.style === 'estimated') svg.append(svgElement('polygon', {
      points: x(0) + ',' + bottom + ' ' + points + ' ' + x(23) + ',' + bottom, fill: 'url(#chart-fill)',
    }));
    svg.append(svgElement('polyline', { points, class: 'series ' + series.style }));
  }
  const markers = selected.series.map(series => {
    const colour = { agreement: 'var(--lavender)', estimated: 'var(--mint)' }[series.style] ?? 'var(--blue)';
    const marker = svgElement('circle', { r: 4, fill: colour });
    svg.append(marker);
    return marker;
  });
  const move = () => {
    const index = Number(hour.value);
    const crosshair = svg.querySelector('#crosshair');
    crosshair.setAttribute('x1', x(index));
    crosshair.setAttribute('x2', x(index));
    markers.forEach((marker, series) => {
      marker.setAttribute('cx', x(index));
      marker.setAttribute('cy', y(selected.series[series].values[index]));
    });
  };
  svg.addEventListener('pointerdown', event => {
    const localX = event.clientX - svg.getBoundingClientRect().left;
    hour.value = Math.max(0, Math.min(23, Math.round((localX - left) / (right - left) * 24)));
    showHour();
  });
  container.replaceChildren(svg);
  container.updateMarkers = move;
  move();
}

function showHour() {
  const value = Number(hour.value);
  const label = time(value);
  $('#hour-label').textContent = label;
  const values = selected.series.map(line => line.label + ' ' + formatValue(line.values[value])).join(' · ');
  hour.setAttribute('aria-valuetext', label + ' Sri Lanka time, ' + values);
  $('#hour-values').textContent = values;
  $('#chart').updateMarkers?.();
}
hour.addEventListener('input', showHour);
new ResizeObserver(drawChart).observe($('#chart'));

function clearSchedule() {
  scheduleVersion++;
  scheduledWindow = undefined;
  drawChart();
  result.textContent = 'Compare schedules to evaluate the current requirements.';
  opportunity.textContent = 'Compare your pumping requirements to find a feasible window.';
}
form.addEventListener('input', () => {
  formVersion++;
  clearSchedule();
});

function timeline(label, start, finish, usual) {
  const line = element('div');
  const heading = element('div', undefined, 'lane-label');
  heading.append(element('span', label), element('strong', time(start) + '–' + time(finish)));
  const track = element('div', undefined, 'track' + (usual ? ' usual' : ''));
  track.setAttribute('aria-hidden', 'true');
  const bar = element('span');
  bar.style.left = start / 24 * 100 + '%';
  bar.style.width = (finish - start) / 24 * 100 + '%';
  track.append(bar);
  line.append(heading, track);
  return line;
}

function renderSchedule(input, option) {
  const replay = selected.replay;
  const unit = replay ? ' kWh' : ' kg CO₂';
  const window = time(option.start) + '–' + time(option.finish);
  const unchanged = option.start === input.baseline;
  const measure = replay ? 'fossil-weighted electricity' : 'CO₂';
  const estimated = signed(option.change) + unit;
  const observed = replay ? signed(option.observedChange) + unit : null;
  scheduledWindow = option;
  drawChart();
  opportunity.replaceChildren(
    element('strong', unchanged ? 'Keep ' + window : window + ' SLST', 'window'),
    element('p', 'For the ' + option.energyKwh.toFixed(1) + ' kWh pumping run.'),
    element('p', estimated + (replay ? ' forecast fossil-weighted use.' : ' simulated CO₂ change.')),
  );
  if (replay) opportunity.append(element('p', observed + ' using observed fossil share.', option.observedChange > 0 ? 'warning' : ''));

  const tracks = element('div', undefined, 'comparison');
  const labels = element('div', undefined, 'axis-labels');
  labels.append(...[0, 6, 12, 18, 24].map(value => element('span', time(value))));
  tracks.append(timeline('Usual run', input.baseline, input.baseline + input.duration, true),
    timeline(unchanged ? 'Keep usual run' : 'Recommended run', option.start, option.finish), labels);
  const rows = [
    ['Energy per run', option.energyKwh.toFixed(1) + ' kWh'],
    ['Usual ' + measure, option.baselineScore.toFixed(2) + unit],
    ['Recommended ' + measure, option.recommendedScore.toFixed(2) + unit],
    [replay ? 'Forecast change' : 'Simulated change', estimated],
  ];
  if (replay) rows.push(['Change using observed share', observed]);
  const list = element('dl');
  for (const [label, value] of rows) list.append(element('dt', label), element('dd', value));
  const explanation = option.cautious
    ? option.keptUsual
      ? 'The policy kept the usual run. No alternative cleared the predicted benefit floor in both models.'
      : 'Both retrospective forecasts cleared the benefit floor for this window.'
    : option.keptUsual
    ? 'The forecast benefit did not clear the weather model’s backtested decision threshold.'
    : 'The scheduler selected the lowest-scoring continuous run within your available hours.';
  result.replaceChildren(tracks, list, element('p', explanation));
  if (option.cautious && option.minimumBenefit !== null) {
    result.append(element('p', 'Required forecast benefit for this job: more than ' + option.minimumBenefit.toFixed(2) + ' kWh in each model.'));
  }
  if (replay && option.change < 0 && option.observedChange > 0) {
    result.append(element('p', 'The observed replay reverses the forecast benefit.', 'warning'));
  }
  if (!replay) result.append(element('p', 'The simulated change uses average intensity as a proxy. Actual avoided emissions depend on marginal generation.'));
  const calculation = element('details', undefined, 'values');
  calculation.append(element('summary', 'Show the calculation'),
    element('p', input.powerKw + ' kW × ' + input.duration + ' hours = ' + option.energyKwh.toFixed(1) + ' kWh in either window.'),
    element('p', replay ? 'For each window, multiply its hourly energy use by hourly fossil share and add the results.' :
      'For each window, multiply hourly kWh by the simulated g CO₂/kWh and add the results, then divide by 1,000.'));
  result.append(calculation);
  const alternatives = option.candidates?.filter(candidate => candidate.start !== option.start && candidate.start !== input.baseline).slice(0, 3);
  if (alternatives?.length) {
    const details = element('details', undefined, 'values');
    details.append(element('summary', 'Other feasible windows'),
      table(['Window (SLST)', (replay ? 'Forecast exposure' : 'Simulated emissions') + ' (' + unit.trim() + ')'],
        alternatives.map(candidate => [time(candidate.start) + '–' + time(candidate.finish), candidate.score.toFixed(2)])));
    result.append(details);
  }
}

async function compare() {
  const version = ++scheduleVersion;
  scheduledWindow = undefined;
  drawChart();
  const input = Object.fromEntries([...new FormData(form)].map(([key, value]) => [key, Number(value)]));
  result.textContent = 'Comparing feasible schedules…';
  opportunity.textContent = 'Comparing feasible schedules…';
  try {
    const option = await requestJson('/schedule', { ...input, mode: mode.value, showAlternatives: true });
    if (version === scheduleVersion) renderSchedule(input, option);
  } catch (error) {
    if (version !== scheduleVersion) return;
    result.replaceChildren(element('p', error.message, 'warning'));
    opportunity.textContent = 'Open the optimiser to review the requirements and compare again.';
  }
}

const liveButton = $('#check-tomorrow');
const livePlanner = $('#live-planner');
const liveResult = $('#live-result');
const liveClock = new Intl.DateTimeFormat('en-GB', {
  dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Colombo',
});
const feedButton = $('#refresh-feeds');
let feedRequest;
let lastFeedCheck = 0;
function feedRow(name, url, detail, status) {
  const row = element('li', undefined, 'feed-row');
  const description = element('div');
  const provider = element('a', name);
  provider.href = url;
  provider.target = '_blank';
  provider.rel = 'noopener';
  description.append(provider, element('small', detail));
  row.append(description, element('span', status, 'feed-state ' + status.toLowerCase()));
  return row;
}
function renderFeeds(data) {
  const weatherUrl = 'https://open-meteo.com/en/docs/ecmwf-api';
  const pucslUrl = 'https://gendata.pucsl.gov.lk/home';
  const checked = new Date(data.checkedAt);
  const actualDelay = checked - new Date(data.actualLatestAt);
  const reservoirDelay = Date.parse(data.date) - Date.parse(data.reservoir?.date);
  $('#feeds-checked').textContent = 'Checked ' + liveClock.format(checked) + ' SLST · checks every 2 min';
  $('#live-feeds').replaceChildren(
    feedRow('ECMWF weather', weatherUrl, data.weather ?
      data.weather.map(site => site.region + ' ' + site.meanWindMs.toFixed(1) + ' m/s').join(' · ') + ' mean 100 m wind' : 'No complete forecast returned',
    data.weather ? 'Available' : 'Unavailable'),
    feedRow('PUCSL actual dispatch', pucslUrl, data.actualLatestAt ?
      liveClock.format(new Date(data.actualLatestAt)) + ' SLST' + (data.actualMix ?
        ' · ' + (data.actualMix.fossilShare * 100).toFixed(1) + '% fossil share of ' + Math.round(data.actualMix.totalMw) + ' MW' : '') :
      'No recent observation returned',
    data.actualLatestAt ? actualDelay <= 6 * 3600000 ? 'Available' : 'Delayed' : 'Unavailable'),
    feedRow('PUCSL reservoir storage', pucslUrl, data.reservoir ?
      data.reservoir.storageGwh.toFixed(1) + ' GWh · ' + dateLabel(data.reservoir.date) : 'No complete reading returned',
    data.reservoir ? reservoirDelay <= 3 * 86400000 ? 'Available' : 'Delayed' : 'Unavailable'),
    feedRow('PUCSL day-ahead plan', pucslUrl, data.planStatus,
      data.prediction?.source === 'pucsl-plan' ? 'Available' : 'Pending'),
  );
  $('#live-title').textContent = 'Tomorrow’s grid forecast · ' + dateLabel(data.date);
  const prediction = data.prediction;
  const chart = $('#live-chart');
  chart.hidden = $('#live-axis').hidden = !prediction;
  if (!prediction) {
    $('#forecast-kind').textContent = 'Awaiting inputs';
    $('#forecast-summary').textContent = data.fallbackReason ??
      'The next-day grid forecast is waiting for the published plan or complete weather-aware model inputs.';
    return;
  }
  const fallback = prediction.source === 'weather-fallback';
  $('#forecast-kind').textContent = fallback ? 'Model forecast' : 'Published plan';
  $('#forecast-summary').textContent = fallback ?
    'Predicted fossil share using live weather, dispatch through ' + dateLabel(prediction.dispatchDates[0]) +
      ' and reservoir storage from ' + dateLabel(prediction.reservoirDate) + '.' :
    'Hourly fossil share derived from PUCSL’s published dispatch plan.';
  chart.setAttribute('aria-label', 'Tomorrow’s hourly fossil generation share in percent, Sri Lanka time');
  chart.replaceChildren(...prediction.shares.map((share, index) => {
    const known = Number.isFinite(share);
    const bar = element('span', undefined, known ? '' : 'missing');
    bar.style.setProperty('--fraction', known ? share * 100 + '%' : '0%');
    bar.title = time(index) + ' · ' + (known ? (share * 100).toFixed(1) + '% fossil share' : 'No coverage');
    bar.setAttribute('aria-label', bar.title);
    bar.setAttribute('role', 'img');
    return bar;
  }));
}

function refreshFeeds(force = false) {
  if (feedRequest || (!force && Date.now() - lastFeedCheck < 120000)) return;
  feedButton.disabled = true;
  $('#feeds-checked').textContent = 'Checking source APIs…';
  const preview = $('#live-preview');
  const version = formVersion;
  preview.hidden = true;
  feedRequest = requestJson('/live-status').then(async data => {
    renderFeeds(data);
    if (version !== formVersion || awaitingReview || !form.checkValidity()) return;
    const job = Object.fromEntries([...new FormData(form)].map(([key, value]) => [key, Number(value)]));
    const result = await requestJson('/tomorrow', job).catch(() => null);
    if (!result) return;
    const { date, decision } = result;
    if (date !== data.date || version !== formVersion || decision.start === null) return;
    const hours = time(decision.start) + '–' + time(decision.start + job.duration) + ' SLST';
    const note = decision.status === 'planned' ? signed(decision.change) + ' kWh estimated fossil-weighted use' :
      'Usual window retained';
    preview.replaceChildren(element('strong', hours), document.createTextNode(' · ' + (job.powerKw * job.duration).toFixed(0) + ' kWh run · ' + note));
    preview.hidden = false;
  }).catch(error => {
    $('#feeds-checked').textContent = error.message;
    $('#forecast-kind').textContent = 'Check failed';
    $('#live-chart').hidden = $('#live-axis').hidden = true;
    $('#forecast-summary').textContent = 'The latest API check did not complete.';
  }).finally(() => {
    lastFeedCheck = Date.now();
    feedButton.disabled = false;
    feedRequest = undefined;
  });
}
feedButton.addEventListener('click', () => refreshFeeds(true));
window.setInterval(() => {
  if (!document.hidden && !$('#overview').hidden && config) refreshFeeds();
}, 30000);
$('#run-co2').addEventListener('click', () => {
  mode.value = 'scenario';
  mode.dispatchEvent(new Event('change'));
  location.hash = 'optimiser';
});
liveButton.addEventListener('click', async () => {
  if (!form.reportValidity()) return;
  const requestedForm = formVersion;
  const input = Object.fromEntries([...new FormData(form)].map(([key, value]) => [key, Number(value)]));
  liveButton.disabled = true;
  livePlanner.hidden = false;
  liveResult.textContent = 'Checking Open-Meteo and PUCSL…';
  livePlanner.scrollIntoView({ block: 'nearest' });
  try {
    const data = await requestJson('/tomorrow', input);
    if (requestedForm !== formVersion) return;
    const { decision } = data;
    const window = decision.start === null ? '' : time(decision.start) + '–' + time(decision.start + input.duration);
    const advice = decision.status === 'planned'
      ? window + ' SLST · ' + signed(decision.change) + ' kWh estimated fossil-weighted use versus the usual run.'
      : decision.status === 'hold' ? 'Keep the usual ' + window + ' SLST window if it remains operationally safe.'
        : 'Review the schedule with the operator. The usual window falls outside the available hours.';
    liveResult.replaceChildren(
      element('p', dateLabel(data.date) + ' · checked ' + liveClock.format(new Date(data.checkedAt)) + ' SLST'),
      element('strong', advice),
      ...(decision.source === 'weather-fallback' ? [element('p', 'Experimental weather-aware fallback · dispatch through ' +
        dateLabel(decision.dispatchDates[0]) + ' · reservoir observation ' + dateLabel(decision.reservoirDate) +
        ' · both models must predict more than ' + decision.minimumBenefit.toFixed(2) + ' kWh of improvement.')] : []),
      table(['Source', 'Latest available information'], [
        ['PUCSL day-ahead dispatch', data.planStatus],
        ['Scheduling decision', decision.reason ?? (decision.source === 'weather-fallback' ?
          'Weather and reservoir model with a calendar and dispatch cross-check' : 'Published PUCSL plan')],
        ['PUCSL actual dispatch', data.actualLatestAt ? liveClock.format(new Date(data.actualLatestAt)) + ' SLST observation' :
          data.actualAvailable ? 'No observation returned for the last two local days' : 'Feed unavailable'],
        ['PUCSL reservoir storage', data.reservoir ? data.reservoir.storageGwh.toFixed(1) + ' GWh · ' +
          dateLabel(data.reservoir.date) + ' · ' + data.reservoir.coverage :
          data.reservoirAvailable ? 'No complete reading returned in the last 14 days' : 'Feed unavailable'],
        ['Open-Meteo weather', data.weather ? data.weather.map(site =>
          site.region + ' · peak solar ' + Math.round(site.peakSolarWm2) + ' W/m² · mean wind ' + site.meanWindMs.toFixed(1) + ' m/s').join(' | ')
          : 'Tomorrow’s forecast was unavailable'],
      ]),
    );
  } catch (error) {
    if (requestedForm === formVersion) liveResult.textContent = error.message;
  } finally {
    liveButton.disabled = false;
  }
});
form.addEventListener('input', () => { livePlanner.hidden = $('#live-preview').hidden = true; });

form.addEventListener('submit', event => {
  event.preventDefault();
  awaitingReview = false;
  compare();
});
mode.addEventListener('change', () => {
  clearSchedule();
  showProfile();
  if (!awaitingReview) form.requestSubmit();
});

interpret.addEventListener('click', async () => {
  if (pending) return;
  const text = $('#request').value.trim();
  const version = formVersion;
  if (!text) {
    $('#gemini-status').textContent = 'Enter a description of the pumping job.';
    return;
  }
  pending = true;
  interpret.disabled = true;
  $('#gemini-status').textContent = 'Gemini is extracting the operating constraints…';
  try {
    const input = await requestJson('/interpret', { text });
    if (version !== formVersion || $('#request').value.trim() !== text) {
      $('#gemini-status').textContent = 'Your request or requirements changed. Extract constraints again to use the new inputs.';
      return;
    }
    for (const [key, value] of Object.entries(input)) {
      const field = form.elements.namedItem(key);
      if (field) field.value = value;
    }
    clearSchedule();
    awaitingReview = true;
    livePlanner.hidden = $('#live-preview').hidden = true;
    $('#gemini-status').textContent = 'Review the five extracted values, then select Compare schedules to confirm them.';
  } catch (error) {
    $('#gemini-status').textContent = error.message;
  } finally {
    pending = false;
    interpret.disabled = false;
  }
});

async function initialise() {
  $('#retry').hidden = true;
  $('#load-message').textContent = 'Loading grid profiles…';
  try {
    config = await requestJson('/config');
    mode.replaceChildren(new Option('Simulated carbon intensity', 'scenario'));
    if (config.forecast) mode.add(new Option('PUCSL historical replay', 'forecast'));
    if (config.weatherReplay) mode.add(new Option('Weather-aware backtest replay', 'weather'));
    if (config.guardedReplay) mode.add(new Option('March 2025 · cautious scheduling replay', 'guarded'));
    mode.value = config.weatherReplay ? 'weather' : config.forecast ? 'forecast' : 'scenario';
    populateEvidence();
    interpret.disabled = !config.geminiConfigured;
    $('#request').readOnly = config.publicDemo;
    $('#gemini-status').textContent = config.geminiConfigured
      ? config.publicDemo ? 'Extract editable operating requirements from the supplied demo request.' :
        'Gemini converts your description into editable operating requirements.'
      : 'Gemini is unavailable. Enter requirements manually below.';
    $('#app').hidden = false;
    route();
    showProfile();
    $('#load-state').hidden = true;
    form.requestSubmit();
  } catch {
    $('#app').hidden = true;
    $('#load-message').textContent = 'Grid profiles could not be loaded. Check the local server and retry.';
    $('#retry').hidden = false;
  }
}
$('#retry').addEventListener('click', initialise);
initialise();
