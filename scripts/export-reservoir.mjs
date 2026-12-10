import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';

if (!process.argv[2]) throw new Error('Provide the path to the pdfjs-dist installation.');
// The PDF renderer is unused. These types only need to exist while loading its text reader.
globalThis.DOMMatrix ??= class {};
globalThis.ImageData ??= class {};
globalThis.Path2D ??= class {};
const { getDocument } = await import(pathToFileURL(join(process.argv[2], 'legacy/build/pdf.mjs')));
const raw = new URL('../data/raw/', import.meta.url);
const inputs = JSON.parse(await readFile(new URL('reservoir-sources.json', raw), 'utf8'));
const readings = new Map();
const rejected = [];
let next = 0;
async function worker() {
  while (next < inputs.length) {
    const { date: reportDate, url } = inputs[next++];
    for (let attempt = 0; attempt < 2; attempt++) {
      let task;
      try {
        const source = url.replace(/^http:/, 'https:');
        const response = await fetch(source, { signal: AbortSignal.timeout(18000) });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        task = getDocument({ data: new Uint8Array(await response.arrayBuffer()), verbosity: 0,
          isEvalSupported: false, useSystemFonts: true });
        const pdf = await task.promise;
        let parsed = false;
        for (let pageNo = 1; pageNo <= Math.min(pdf.numPages, 8); pageNo++) {
          const page = await pdf.getPage(pageNo);
          const { items } = await page.getTextContent();
          const text = items.map(item => item.str).join(' ').replace(/\s+/g, ' ');
          const amount = text.match(/Total Reservoir Level\s+([\d,. ]+)\s*GWh/i);
          const time = text.match(/Reservoir Levels?\s*[-–:]?\s*as at\s+(\d{1,2})\s*[.:]\s*(\d{2})\s*Hr\.?\s+on\s+([A-Za-z]+)\s+(\d{1,2})(?:st|nd|rd|th)?\s*,?\s*(20\d{2})/i);
          if (!amount || !time) continue;
          const day = Date.parse(`${time[3]} ${time[4]}, ${time[5]} UTC`);
          const storageGwh = Number(amount[1].replace(/[, ]/g, ''));
          const offset = (day - Date.parse(reportDate)) / 86400000;
          if (!Number.isFinite(day) || offset < 0 || offset > 2 || !(storageGwh > 0 && storageGwh < 2000)) continue;
          const date = new Date(day).toISOString().slice(0, 10);
          const reading = { date, time: `${time[1].padStart(2, '0')}:${time[2]}`, reportDate, storageGwh, source, page: pageNo };
          const existing = readings.get(date);
          if (!existing || existing.reportDate > reportDate ||
              (existing.reportDate === reportDate && existing.source > source)) readings.set(date, reading);
          parsed = true;
          break;
        }
        if (!parsed) rejected.push({ reportDate, reason: 'No valid dated storage table' });
        break;
      } catch (error) {
        if (attempt === 1) rejected.push({ reportDate, reason: error.message });
      } finally {
        await task?.destroy().catch(() => {});
      }
    }
  }
}
await Promise.all(Array.from({ length: 6 }, worker));
const output = [...readings.values()].sort((a, b) => a.date.localeCompare(b.date));
await writeFile(new URL('reservoir-levels.json', raw), JSON.stringify(output, null, 2) + '\n');
await writeFile(new URL('reservoir-rejected.json', raw), JSON.stringify(rejected, null, 2) + '\n');
console.log(`Extracted ${output.length} distinct dated readings. Skipped ${rejected.length} source entries.`);
