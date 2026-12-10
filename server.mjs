import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { scenario, schedule } from './schedule.mjs';
import { loadForecast } from './forecast.mjs';
import { conservativeDecision } from './decision-policy.mjs';
import { getLiveSnapshot, getObservedDispatch, planPump } from './live-data.mjs';
import { openOperations, reportCsv } from './operations.mjs';

try {
  process.loadEnvFile(fileURLToPath(new URL('./.env', import.meta.url)));
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}

const model = process.env.GEMINI_MODEL ?? 'gemini-3.5-flash-lite';
const apiKey = process.env.GEMINI_API_KEY;
const fields = {
  powerKw: { type: 'number', description: 'Equipment power in kW' },
  duration: { type: 'integer', description: 'Continuous required operating hours' },
  earliest: { type: 'integer', description: 'Earliest local start, 0–23' },
  deadline: { type: 'integer', description: 'Latest local finish, 1–24' },
  baseline: { type: 'integer', description: 'Usual local start, 0–23' },
};

async function gemini(request, instructions, schema) {
  const response = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
      signal: AbortSignal.timeout(15000),
      body: JSON.stringify({
        system_instruction: { parts: [{ text: instructions }] },
        contents: [{ parts: [{ text: request }] }],
        generationConfig: {
          responseMimeType: 'application/json',
          responseJsonSchema: schema,
        },
      }),
    },
  );
  if (!response.ok) throw new Error(`Gemini returned HTTP ${response.status}. The manual form is available.`);
  const data = await response.json();
  return JSON.parse(data.candidates?.[0]?.content?.parts?.find(part => !part.thought && part.text)?.text ?? '{}');
}

const nullableSchema = definitions => ({ type: 'object',
  properties: Object.fromEntries(Object.entries(definitions).map(([key, value]) => [key, { ...value, type: [value.type, 'null'] }])),
  required: Object.keys(definitions),
});
async function interpret(request) {
  const input = await gemini(request, 'Extract only explicitly provided constraints for one continuous same-day job. Convert exact whole-hour times to the 24-hour clock. Leave missing, ambiguous or unsupported fields null. Never invent values.', nullableSchema(fields));
  schedule(input);
  return input;
}
const activityFields = {
  ...fields, name: { type: 'string' }, category: { type: 'string' }, recurrence: { type: 'string' },
  firstDate: { type: 'string' }, lastDate: { type: 'string' }, flexible: { type: 'boolean' },
  continuous: { type: 'boolean' }, measuredKwh: { type: 'number' }, missing: { type: 'string' },
};

const html = await readFile(new URL('./index.html', import.meta.url));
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
  })) };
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
const operations = await openOperations({
  file: process.env.GRIDWISE_OPERATIONS_FILE,
  replay: guardedReplay ? { ...guardedReplay,
    id: 'paired-replay-v1-' + createHash('sha256')
      .update(JSON.stringify([guardedReplay.date, guardedReplay.shares, guardedReplay.agreementShares, guardedReplay.thresholdPp]))
      .digest('hex').slice(0, 16),
    holdoutMaePp: guardedReplay.benchmarks[0].test.mae } : null,
  observedFor: date => archived.get(date) ?? getObservedDispatch(date),
});

createServer(async (request, response) => {
  const url = new URL(request.url, 'http://localhost');
  if (request.method === 'GET' && request.url === '/') {
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return response.end(html);
  }
  if (request.method === 'GET' && request.url === '/config') {
    return send(response, 200, { scenario, forecast, weatherReplay, weatherSummary, guardedReplay, followupSummary,
      geminiConfigured: Boolean(apiKey) });
  }
  if (request.method === 'GET' && url.pathname === '/api/operations') {
    return send(response, 200, { ...operations.view(), geminiConfigured: Boolean(apiKey) });
  }
  if (request.method === 'GET' && ['/api/operations/report', '/api/operations/csv'].includes(url.pathname)) {
    try {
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
  if (request.headers.origin && request.headers.origin !== `http://${request.headers.host}`) {
    return send(response, 403, { error: 'Open the local GridWise application to use this endpoint.' });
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
      return send(response, 200, { ...await operations.change(input), geminiConfigured: Boolean(apiKey) });
    }
    if (request.url === '/api/operations/interpret') {
      if (!apiKey) return send(response, 503, { error: 'Gemini requires a server API key.' });
      if (typeof input.text !== 'string' || !input.text.trim() || input.text.length > 1200) throw new Error('Describe one activity in up to 1,200 characters.');
      const result = await gemini(input.text, 'Extract explicitly supplied details for one activity. Leave missing or ambiguous fields null and list them in missing. Recurrence must be once, weekdays or daily when supported by the text. Times must be exact whole hours, dates ISO yyyy-mm-dd. Measured kWh must be explicitly metered. Supply flexible and continuous only when stated. Never invent values.', nullableSchema(activityFields));
      return send(response, 200, result);
    }
    if (request.url === '/api/operations/insight') {
      if (!apiKey) return send(response, 503, { error: 'Gemini requires a server API key.' });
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
      schedule(input);
      const snapshot = await getLiveSnapshot();
      const { plan, fallbackForecast, ...sources } = snapshot;
      return send(response, 200, { ...sources, decision: planPump(input, snapshot) });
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
    if (!apiKey) return send(response, 503, { error: 'Gemini requires a server API key.' });
    if (typeof input.text !== 'string' || !input.text.trim() || input.text.length > 1200) {
      return send(response, 400, { error: 'Enter an operating request up to 1,200 characters.' });
    }
    try {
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
}).listen(Number(process.env.PORT ?? 4173), '127.0.0.1', () => {
  console.log(`GridWise AI · http://127.0.0.1:${process.env.PORT ?? 4173}`);
});
