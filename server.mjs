import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { scenario, schedule } from './schedule.mjs';
import { loadForecast } from './forecast.mjs';
import { conservativeDecision } from './decision-policy.mjs';
import { getLiveSnapshot, getObservedDispatch, planBatch, planPump, validateBatch } from './live-data.mjs';
import { inventoryFactor, openOperations, reportCsv } from './operations.mjs';
import { cloudOperationsStore, googleRequest } from './google-cloud.mjs';

try {
  process.loadEnvFile(fileURLToPath(new URL('./.env', import.meta.url)));
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}

const model = process.env.GEMINI_MODEL ?? 'gemini-3.5-flash-lite';
const apiKey = process.env.GEMINI_API_KEY;
const vertexProject = process.env.GRIDWISE_VERTEX_PROJECT;
const cloudRun = Boolean(process.env.K_SERVICE);
const publicDemo = process.env.GRIDWISE_PUBLIC_DEMO === '1';
const operationsBucket = process.env.GRIDWISE_OPERATIONS_BUCKET;
const geminiConfigured = Boolean(apiKey || vertexProject);
if (cloudRun && !publicDemo && !operationsBucket) throw new Error('Set GRIDWISE_OPERATIONS_BUCKET for Cloud Run operations storage.');
const publicRequests = [];
const publicLimits = [[60_000, 6], [3_600_000, 60]];

function publicRetryAfter(now = Date.now()) {
  while (publicRequests.length && publicRequests[0] <= now - 3_600_000) publicRequests.shift();
  let retryMs = 0;
  for (const [windowMs, limit] of publicLimits) {
    const oldestAllowed = publicRequests.at(-limit);
    if (oldestAllowed !== undefined) retryMs = Math.max(retryMs, oldestAllowed + windowMs - now);
  }
  if (retryMs > 0) return Math.ceil(retryMs / 1000);
  publicRequests.push(now);
  return 0;
}
const fields = {
  powerKw: { type: 'number', description: 'Equipment power in kW' },
  duration: { type: 'integer', description: 'Continuous required operating hours' },
  earliest: { type: 'integer', description: 'Earliest local start, 0–23' },
  deadline: { type: 'integer', description: 'Latest local finish, 1–24' },
  baseline: { type: 'integer', description: 'Usual local start, 0–23' },
};

async function gemini(request, instructions, schema) {
  const modelPath = encodeURIComponent(model);
  const signal = AbortSignal.timeout(15000);
  const payload = {
    method: 'POST',
    signal,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: instructions }] },
      contents: [{ role: 'user', parts: [{ text: request }] }],
      generationConfig: { responseMimeType: 'application/json', responseJsonSchema: schema,
        ...(publicDemo ? { maxOutputTokens: 2048 } : {}) },
    }),
  };
  const requestWithKey = () => fetch(`https://generativelanguage.googleapis.com/v1beta/models/${modelPath}:generateContent`, {
    ...payload, headers: { ...payload.headers, 'x-goog-api-key': apiKey },
  });
  let response = vertexProject ? await googleRequest(
    `https://aiplatform.googleapis.com/v1/projects/${encodeURIComponent(vertexProject)}/locations/global/publishers/google/models/${modelPath}:generateContent`,
    payload,
  ) : await requestWithKey();
  if (!response.ok && vertexProject) {
    const { error } = await response.json().catch(() => ({}));
    const reason = error?.details?.find(detail => detail['@type'] === 'type.googleapis.com/google.rpc.ErrorInfo')?.reason;
    const billingEligibility = typeof error?.message === 'string' && /eligible paid billing|billing.*enabled/i.test(error.message);
    console.warn(JSON.stringify({ event: 'vertex_request_failed', status: response.status, reason, billingEligibility }));
    if (publicDemo && apiKey && response.status === 403 && billingEligibility) {
      response = await requestWithKey();
      console.info(JSON.stringify({ event: 'gemini_api_fallback', status: response.status }));
    }
  }
  if (!response.ok) throw new Error(response.status === 403 ?
    'Gemini returned HTTP 403. Model access is unavailable for this request. Enter the requirements manually.' :
    `Gemini returned HTTP ${response.status}. The manual form is available.`);
  const data = await response.json();
  return JSON.parse(data.candidates?.[0]?.content?.parts?.find(part => !part.thought && part.text)?.text ?? '{}');
}

const nullableSchema = definitions => ({ type: 'object',
  properties: Object.fromEntries(Object.entries(definitions).map(([key, value]) => [key, { ...value, type: [value.type, 'null'] }])),
  required: Object.keys(definitions),
});
async function interpret(request) {
  const constraints = Object.fromEntries(Object.entries(fields).map(([key, { type }]) => [key, { type }]));
  const input = await gemini(request,
    'Extract the explicitly supplied power in kW, duration in hours, earliest start, latest finish and usual start for one continuous same-day equipment run. Return exact clock times as integer hours, e.g. 18:00 = 18. Use null for missing or ambiguous values.',
    nullableSchema(constraints));
  schedule(input);
  return input;
}
const activityFields = {
  ...fields, name: { type: 'string' }, category: { type: 'string' }, recurrence: { type: 'string' },
  firstDate: { type: 'string' }, lastDate: { type: 'string' }, flexible: { type: 'boolean' },
  continuous: { type: 'boolean' }, measuredKwh: { type: 'number' }, missing: { type: 'string' },
};

const page = await readFile(new URL('./index.html', import.meta.url), 'utf8');
const html = publicDemo ? page.replace(/^.*<a href="\/operations">.*<\/a>\r?\n/m, '') : page;
const assets = new Map(await Promise.all([
  ['/dashboard.css', 'text/css'],
  ['/dashboard.mjs', 'text/javascript'],
  ['/operations', 'text/html'],
  ['/operations-ui.mjs', 'text/javascript'],
].map(async ([path, type]) => [path, {
  type, content: await readFile(new URL('.' + path + (path === '/operations' ? '.html' : ''), import.meta.url)),
}])));
let forecast = null;
try {
  forecast = await loadForecast();
} catch (error) {
  if (error.code !== 'ENOENT') console.error('Historical forecast unavailable:', error.message);
}
let weatherReplay = null;
let weatherSummary = null;
try {
  const report = JSON.parse(await readFile(new URL('./data/weather-backtest.json', import.meta.url), 'utf8'));
  const candidate = report.models.filter(row => row.name.includes('+ weather'))
    .sort((a, b) => a.validation.meanRegretKwh - b.validation.meanRegretKwh)[0];
  const prediction = report.example.predictions.find(row => row.name === candidate.name);
  weatherReplay = { date: report.example.date, model: candidate.name, shares: prediction.shares,
    observedShares: report.example.observed, minimumBenefit: candidate.minimumBenefit,
    benchmarks: [{ test: { mae: candidate.test.maePp } }] };
  weatherSummary = { splits: report.splits, models: report.models.map(({ name, test }) => ({
    name, mae: test.maePp, meanChange: test.meanChangeKwh, improved: test.improved, worsened: test.worsened,
  })), fallback: report.liveFallback ? {
    days: report.liveFallback.days, shifted: report.liveFallback.shifted, improved: report.liveFallback.improved,
    worsened: report.liveFallback.worsened, meanChange: report.liveFallback.meanChangeKwh,
  } : null };
} catch (error) {
  if (error.code !== 'ENOENT') console.error('Weather backtest unavailable:', error.message);
}
let guardedReplay = null;
let followupSummary = null;
try {
  const followup = JSON.parse(await readFile(new URL('./data/research/forecast-followup.json', import.meta.url), 'utf8'));
  if (followup.example) {
    guardedReplay = { ...followup.example, model: 'Two-day persistence and calendar-dispatch agreement',
      benchmarks: [{ test: { mae: followup.example.holdoutMaePp } }] };
    followupSummary = { march: followup.march, rainfall: followup.rainfall?.march ?? [],
      rainfallSource: followup.rainfall?.source };
  }
} catch (error) {
  if (error.code !== 'ENOENT') console.error('March policy replay unavailable:', error.message);
}
const send = (response, status, payload) => {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(payload));
};
let sourceEvidence = null;
try {
  sourceEvidence = JSON.parse(await readFile(new URL('./data/source-evidence.json', import.meta.url), 'utf8'));
} catch (error) {
  if (error.code !== 'ENOENT') console.error('Stored source evidence could not be loaded.');
}
const archived = new Map();
for (const [file, source] of [
  ['data/fossil-share-dec-2024.json', 'PUCSL December 2024 dispatch archive'],
  ['data/research/march-2025-dispatch.json', 'PUCSL March 2025 dispatch archive'],
]) {
  try {
    const data = JSON.parse((await readFile(new URL(file, import.meta.url), 'utf8')).replace(/^\uFEFF/, ''));
    for (const row of data) archived.set(row.date, { shares: row.shares, source });
  } catch (error) {
    if (error.code !== 'ENOENT') console.error('Operations dispatch archive unavailable:', error.message);
  }
}
const operations = publicDemo ? null : await openOperations({
  file: process.env.GRIDWISE_OPERATIONS_FILE,
  store: operationsBucket ? cloudOperationsStore(operationsBucket) : undefined,
  replay: guardedReplay ? { ...guardedReplay,
    id: 'paired-replay-v1-' + createHash('sha256')
      .update(JSON.stringify([guardedReplay.date, guardedReplay.shares, guardedReplay.agreementShares, guardedReplay.thresholdPp]))
      .digest('hex').slice(0, 16),
    holdoutMaePp: guardedReplay.benchmarks[0].test.mae } : null,
  observedFor: date => archived.get(date) ?? getObservedDispatch(date),
  liveFor: async date => {
    const tomorrow = new Date(Date.now() + 19_800_000 + 86_400_000).toISOString().slice(0, 10);
    if (date !== tomorrow) return null;
    try {
      const snapshot = await getLiveSnapshot();
      return snapshot.date === date ? snapshot : null;
    } catch {
      return null;
    }
  },
});

createServer(async (request, response) => {
  const url = new URL(request.url, 'http://localhost');
  if (publicDemo && (url.pathname === '/operations' || url.pathname === '/operations-ui.mjs' ||
      url.pathname === '/api/operations' || url.pathname.startsWith('/api/operations/'))) {
    return send(response, 404, { error: 'Operations records require the private team deployment.' });
  }
  if (request.method === 'GET' && request.url === '/') {
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return response.end(html);
  }
  if (request.method === 'GET' && request.url === '/config') {
    return send(response, 200, { scenario, forecast, weatherReplay, weatherSummary, guardedReplay, followupSummary,
      geminiConfigured, publicDemo, inventoryFactor, sourceEvidence });
  }
  if (request.method === 'GET' && url.pathname === '/live-status') {
    try {
      const requestedAt = Date.now();
      const { plan, fallbackForecast, ...sources } = await getLiveSnapshot();
      const prediction = plan ? { source: 'pucsl-plan', shares: plan } :
        fallbackForecast?.primary ? { source: 'weather-fallback', shares: fallbackForecast.primary,
          dispatchDates: fallbackForecast.dispatchDates, reservoirDate: fallbackForecast.reservoirDate } : null;
      return send(response, 200, { ...sources, prediction, cached: Date.parse(sources.checkedAt) < requestedAt,
        fallbackReason: fallbackForecast?.reason });
    } catch {
      return send(response, 503, { error: 'The live data check did not complete. Try refreshing.' });
    }
  }
  if (request.method === 'GET' && url.pathname === '/api/operations') {
    try {
      await operations.refresh();
      return send(response, 200, { ...operations.view(), geminiConfigured });
    } catch (error) { return send(response, 503, { error: error.message }); }
  }
  if (request.method === 'GET' && ['/api/operations/report', '/api/operations/csv'].includes(url.pathname)) {
    try {
      await operations.refresh();
      const report = operations.report(Object.fromEntries(url.searchParams));
      if (url.pathname.endsWith('/csv')) {
        response.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': 'attachment; filename="gridwise-operations.csv"', 'Cache-Control': 'no-store' });
        return response.end(reportCsv(report));
      }
      return send(response, 200, report);
    } catch (error) { return send(response, 400, { error: error.message }); }
  }
  const asset = request.method === 'GET' && assets.get(request.url);
  if (asset) {
    response.writeHead(200, { 'Content-Type': asset.type + '; charset=utf-8' });
    return response.end(asset.content);
  }
  if (request.method !== 'POST' || !['/schedule', '/interpret', '/tomorrow', '/api/operations',
    '/api/operations/interpret', '/api/operations/insight'].includes(request.url)) {
    return send(response, 404, { error: 'Route unavailable.' });
  }
  if (request.headers.origin && request.headers.origin !== `${cloudRun ? 'https' : 'http'}://${request.headers.host}`) {
    return send(response, 403, { error: 'Open GridWise to use this endpoint.' });
  }
  try {
    let body = '';
    for await (const chunk of request) {
      body += chunk;
      if (body.length > 4096) {
        send(response, 413, { error: 'Request is too long.' });
        return;
      }
    }
    const input = JSON.parse(body);
    if (request.url === '/api/operations') {
      return send(response, 200, { ...await operations.change(input), geminiConfigured });
    }
    if (request.url === '/api/operations/interpret') {
      if (!geminiConfigured) return send(response, 503, { error: 'Gemini is not configured on the server.' });
      if (typeof input.text !== 'string' || !input.text.trim() || input.text.length > 1200) throw new Error('Describe one activity in up to 1,200 characters.');
      const result = await gemini(input.text, 'Extract explicitly supplied details for one activity. Leave missing or ambiguous fields null and list them in missing. Recurrence must be once, weekdays or daily when supported by the text. Times must be exact whole hours, dates ISO yyyy-mm-dd. Measured kWh must be explicitly metered. Supply flexible and continuous only when stated. Never invent values.', nullableSchema(activityFields));
      return send(response, 200, result);
    }
    if (request.url === '/api/operations/insight') {
      if (!geminiConfigured) return send(response, 503, { error: 'Gemini is not configured on the server.' });
      await operations.refresh();
      const report = operations.report(input);
      if (!report.completed) throw new Error('Complete a run before requesting a report interpretation.');
      const largest = [...report.byActivity].sort((a, b) => b.recordedKwh - a.recordedKwh)[0];
      const flags = { outcomesPending: report.pending > 0, worsened: report.worsened > 0,
        recordedEnergyIsPartlyEstimated: report.measuredKwh < report.recordedKwh,
        historicalReplay: report.mode === 'replay', hasPredictions: report.predictedCount > 0 };
      const note = await gemini(JSON.stringify(flags), 'Return one short qualitative next review step based only on these booleans. Do not use numbers or assert savings, eligibility or compliance. If historicalReplay is true, frame this as a demonstration.', { type: 'object', properties: { note: { type: 'string' } }, required: ['note'] });
      if (typeof note.note !== 'string' || /\d/.test(note.note)) throw new Error('Gemini returned an unsupported interpretation.');
      return send(response, 200, { largest, completed: report.completed, pending: report.pending,
        worsened: report.worsened, note: note.note.slice(0, 480) });
    }
    if (request.url === '/tomorrow') {
      const tasks = Object.hasOwn(input, 'tasks') ? validateBatch(input.tasks) : null;
      if (!tasks) schedule(input);
      const snapshot = await getLiveSnapshot();
      const { plan, fallbackForecast, generation, reservoirs, ...sources } = snapshot;
      return send(response, 200, { ...sources, ...(tasks ? { batch: planBatch(tasks, snapshot) } : { decision: planPump(input, snapshot) }) });
    }
    if (request.url === '/schedule') {
      if (['forecast', 'weather', 'guarded'].includes(input.mode)) {
        const replay = { forecast, weather: weatherReplay, guarded: guardedReplay }[input.mode];
        if (!replay) return send(response, 503, { error: 'Historical forecast data is unavailable.' });
        const option = schedule(input, replay.shares, 1, input.mode === 'guarded' || input.showAlternatives === true);
        const observedAt = start => replay.observedShares.slice(start, start + input.duration)
          .reduce((total, share) => total + share * input.powerKw, 0);
        if (input.mode === 'guarded') {
          const decision = conservativeDecision(input, [replay.shares, replay.agreementShares], replay.thresholdPp ?? Infinity);
          if (decision.start === null) {
            return send(response, 422, { error: 'The usual run falls outside the eligible window, and no alternative clears the cautious policy. Review the constraints with the operator.' });
          }
          const score = decision.held ? option.baselineScore : option.candidates.find(window => window.start === decision.start).score;
          return send(response, 200, { ...option, start: decision.start, finish: decision.start + input.duration,
            recommendedScore: score, change: score - option.baselineScore,
            observedChange: observedAt(decision.start) - observedAt(input.baseline), keptUsual: decision.held,
            candidates: undefined, cautious: true, minimumBenefit: Number.isFinite(decision.floor) ? decision.floor : null });
        }
        const minimumBenefit = replay.minimumBenefit * option.energyKwh / 100;
        const keepUsual = input.mode === 'weather' && option.change >= -minimumBenefit &&
          input.baseline >= input.earliest && input.baseline + input.duration <= input.deadline;
        if (keepUsual) {
          return send(response, 200, { ...option, start: input.baseline, finish: input.baseline + input.duration,
            recommendedScore: option.baselineScore, change: 0, observedChange: 0, keptUsual: true,
            minimumBenefit });
        }
        return send(response, 200, {
          ...option,
          observedChange: observedAt(option.start) - observedAt(input.baseline),
        });
      }
      return send(response, 200, schedule(input, scenario, 0.001, input.showAlternatives === true));
    }
    if (!geminiConfigured) return send(response, 503, { error: 'Gemini is not configured on the server.' });
    if (typeof input.text !== 'string' || !input.text.trim() || input.text.length > 1200) {
      return send(response, 400, { error: 'Enter an operating request up to 1,200 characters.' });
    }
    try {
      if (publicDemo) {
        const retry = publicRetryAfter();
        if (retry) {
          response.setHeader('Retry-After', String(retry));
          return send(response, 429, { error: 'The demo has reached its Gemini request limit. Try again in ' +
            retry + ' seconds or enter the requirements manually.' });
        }
      }
      return send(response, 200, await interpret(input.text));
    } catch (error) {
      if (error.message.startsWith('Gemini returned HTTP')) {
        return send(response, 503, { error: error.message });
      }
      if (error.name === 'TimeoutError' || (error instanceof TypeError && error.cause)) {
        return send(response, 503, { error: 'Gemini could not be reached. Try again or enter the requirements manually.' });
      }
      return send(response, 422, { error: 'Gemini could not provide a complete feasible request. Check the details or use the form.' });
    }
  } catch (error) {
    return send(response, 400, { error: error instanceof SyntaxError ? 'Invalid JSON.' : error.message });
  }
}).listen(Number(process.env.PORT ?? 4173), cloudRun ? '0.0.0.0' : '127.0.0.1', () => {
  const port = process.env.PORT ?? 4173;
  console.log(cloudRun ? `GridWise AI listening on port ${port}` : `GridWise AI · http://127.0.0.1:${port}`);
});
