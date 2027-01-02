// The in-server replacement for the n8n workflow M_IN_INVOICE.
//   Drive folder poll (or dashboard upload) -> download PDF -> OCR -> rules (template / generic)
//   -> ERP checks -> Gemini only if the rules fail -> n8n sheet rows -> write + notify.
// PIPELINE_MODE=shadow (default): everything runs and is logged to pipeline_runs, nothing is
// written to the Google Sheet and no notification is sent (n8n stays the live system).
// PIPELINE_MODE=live: rows are appended to the Sheet exactly like n8n; switch n8n off first.
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { google } from 'googleapis';
import { ocrPdf, cleanupOcr } from './ocr.js';
import { processOcr } from './index.js';
import { runErp } from './erp.js';
import { geminiExtract, geminiConfigured } from './gemini.js';
import { buildSheetRows } from './sheetRows.js';
import { appendRow, canWriteSheets } from './sheetsWriter.js';
import { saveRun, getRun, listRuns, latestCreatedTime, runStats, listUnfinished } from './store.js';

const copy = o => JSON.parse(JSON.stringify(o));
const state = { enabled: false, mode: 'shadow', queue: [], busy: null, lastPoll: null, lastPollError: null, sheetsWritable: null, processed: 0 };
let cfg = null;

export const pipelineMode = () => (process.env.PIPELINE_MODE === 'live' ? 'live' : 'shadow');

export function initPipeline({ auth, folderId, notify = () => {}, onDataChanged = () => {} }) {
  cfg = { auth, folderId, notify, onDataChanged, drive: google.drive({ version: 'v3', auth }) };
  state.mode = pipelineMode();
  state.enabled = process.env.PIPELINE_ENABLED === 'true';
  canWriteSheets(auth).then(v => { state.sheetsWritable = v; });
  if (!state.enabled) { console.log('[pipeline] disabled (set PIPELINE_ENABLED=true to start)'); return; }
  if (!process.env.ERP_MYSQL_HOST) console.warn('[pipeline] ERP_MYSQL_HOST is not set: every ERP check will fail');
  console.log(`[pipeline] started in ${state.mode.toUpperCase()} mode, Gemini fallback ${geminiConfigured() ? 'on' : 'OFF (no GEMINI_API_KEY)'}`);
  const every = Math.max(30, Number(process.env.PIPELINE_POLL_SECONDS || 60)) * 1000;
  setTimeout(poll, 5000);
  setInterval(poll, every);
}

export async function pipelineStatus() {
  return { enabled: state.enabled, mode: state.mode, geminiConfigured: geminiConfigured(), erpConfigured: !!process.env.ERP_MYSQL_HOST,
    sheetsWritable: state.sheetsWritable, queue: state.queue.length, processing: state.busy, lastPoll: state.lastPoll,
    lastPollError: state.lastPollError, processedSinceStart: state.processed, totals: await runStats().catch(e => ({ error: e.message })) };
}
export { listRuns, getRun };

// ---- Drive polling: files created after the newest one already handled
async function poll() {
  try {
    let since = await latestCreatedTime();
    if (!since) {
      // first start: only files from now on (or PIPELINE_START_FROM, an ISO time) - never the whole history
      since = process.env.PIPELINE_START_FROM ? new Date(process.env.PIPELINE_START_FROM) : new Date();
      await saveRun({ file_id: '__checkpoint__', file_name: 'poll checkpoint', created_time: since.toISOString(), status: 'CHECKPOINT', mode: state.mode });
    }
    const q = `'${cfg.folderId}' in parents and trashed=false and createdTime > '${since.toISOString()}'`;
    const r = await cfg.drive.files.list({ q, orderBy: 'createdTime', pageSize: 100, fields: 'files(id,name,mimeType,createdTime)' });
    for (const f of r.data.files || []) if (/pdf/i.test(f.mimeType) || /\.pdf$/i.test(f.name)) enqueue(f.id, 'drive');
    state.lastPoll = new Date().toISOString(); state.lastPollError = null;
  } catch (e) {
    state.lastPollError = e.message;
    console.warn('[pipeline] poll failed:', e.message);
  }
  await retryUnfinished().catch(e => console.warn('[pipeline] retry scan failed:', e.message));
}

// Bills that stopped half-way are tried again on their own, the rest keep flowing meanwhile:
//  NEEDS_AI  (rules failed, no Gemini key)   -> as soon as GEMINI_API_KEY is set (server restart)
//  AI_ERROR  (Gemini quota / timeout / down) -> after 10, 20, 30... minutes, up to MAX_ATTEMPTS
//  ERROR     (ERP / Drive / Sheet error)     -> same back-off
const MAX_ATTEMPTS = Number(process.env.PIPELINE_MAX_ATTEMPTS || 6);
async function retryUnfinished() {
  const statuses = ['AI_ERROR', 'ERROR', ...(geminiConfigured() ? ['NEEDS_AI'] : [])];
  for (const r of await listUnfinished(statuses, MAX_ATTEMPTS)) {
    const waitMin = r.status === 'NEEDS_AI' ? 0 : 10 * (r.attempts || 1);
    if (Date.now() - new Date(r.processed_at).getTime() >= waitMin * 60000) enqueue(r.file_id, 'retry', { force: true });
  }
}

// ---- queue (one PDF at a time: OCR is CPU heavy)
export function enqueue(fileId, origin = 'manual', { force = false } = {}) {
  if (!cfg) throw new Error('pipeline not initialised');
  if (state.busy === fileId || state.queue.some(x => x.fileId === fileId)) return false;
  state.queue.push({ fileId, origin, force });
  drain();
  return true;
}
async function drain() {
  if (state.busy) return;
  const job = state.queue.shift();
  if (!job) return;
  state.busy = job.fileId;
  try {
    const prev = await getRun(job.fileId).catch(() => null);
    if (!prev || job.force || prev.status === 'PROCESSING') await processFile(job.fileId);
  } catch (e) {
    console.error('[pipeline]', job.fileId, e.message);
  } finally {
    state.busy = null; state.processed++;
    setImmediate(drain);
  }
}

// ---- one file, end to end
export async function processFile(fileId) {
  const t0 = Date.now();
  const meta = (await cfg.drive.files.get({ fileId, fields: 'id,name,mimeType,webViewLink,createdTime' })).data;
  const base = { file_id: fileId, file_name: meta.name, pdf_url: meta.webViewLink, created_time: meta.createdTime, mode: state.mode };
  const prev = await getRun(fileId).catch(() => null);
  const firstTry = !prev || !['NEEDS_AI', 'AI_ERROR', 'ERROR'].includes(prev.status);
  await saveRun({ ...base, status: 'PROCESSING', error: null, attempts: firstTry ? 1 : (prev.attempts || 0) + 1 });
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'inv-pdf-'));
  const pdfPath = path.join(dir, 'invoice.pdf');
  try {
    const dl = await cfg.drive.files.get({ fileId, alt: 'media' }, { responseType: 'arraybuffer' });
    const pdf = Buffer.from(dl.data);
    await fs.writeFile(pdfPath, pdf);

    // 1) no-AI path
    const ocr = await ocrPdf(pdfPath);
    let rules;
    try { rules = await processOcr(ocr); } finally { await cleanupOcr(ocr); }

    let invoice, erp, method, reason = null;
    if (!rules.needsAi) {
      invoice = rules.data;
      erp = await runErp(copy(invoice));               // final data (after ERP-confirmed fixes) through the n8n nodes
      method = rules.method;
      reason = rules.decision || null;                 // why Gemini was not needed although the bill did not PASS
    } else {
      reason = rules.reason;
      // 2) Gemini fallback, exactly like n8n
      if (!geminiConfigured()) {
        await saveRun({ ...base, status: 'NEEDS_AI', method: null, fallback_reason: reason, error: 'GEMINI_API_KEY not set', tries_json: rules.tries, invoice_json: rules.data, duration_ms: Date.now() - t0 });
        if (state.mode === 'live' && firstTry) cfg.notify('agentError');
        console.warn(`[pipeline] ${meta.name}: needs AI but GEMINI_API_KEY is not set, kept for retry`);
        return;
      }
      try {
        invoice = await geminiExtract(pdf);
      } catch (e) {
        await saveRun({ ...base, status: 'AI_ERROR', fallback_reason: reason, error: e.message, tries_json: rules.tries, duration_ms: Date.now() - t0 });
        if (state.mode === 'live' && firstTry) cfg.notify('agentError');
        console.warn(`[pipeline] ${meta.name}: Gemini failed (${e.message}), will retry`);
        return;
      }
      erp = await runErp(copy(invoice));
      method = 'AI:gemini-2.5-flash';
    }

    // 3) n8n sheet rows
    const rows = buildSheetRows(invoice, erp, meta);
    let written = 0;
    if (state.mode === 'live') {
      // a retry after a half-done write must not append the purchase row twice
      const done = firstTry ? 0 : Number(prev.sheet_written || 0);
      if (rows.notFound) { if (done < 2) await appendRow(cfg.auth, rows.notFound.sheet, rows.notFound.row); }
      else {
        if (done < 1) { await appendRow(cfg.auth, rows.purchase.sheet, rows.purchase.row); await saveRun({ ...base, sheet_written: 1 }); }
        if (done < 2) await appendRow(cfg.auth, rows.items.sheet, rows.items.row);
      }
      written = 2;
      // Tell the dashboard only once the new rows are in its database, so the bill is
      // already there when the browser refreshes on the notification. Runs in the
      // background: the next PDF does not wait for the sync.
      const kind = rows.notFound ? 'notfound' : 'excutedSucess';
      const billNo = invoice.invoice_number || meta.name;
      Promise.resolve()
        .then(() => cfg.onDataChanged())
        .catch(e => console.warn(`[pipeline] dashboard sync failed: ${e.message}`))
        .finally(() => cfg.notify(kind, billNo));
    }
    await saveRun({ ...base, status: rows.notFound ? 'NOT_FOUND' : 'DONE', method, source: erp.source, validation_status: erp.validation?.status || null,
      invoice_number: invoice.invoice_number || null, fallback_reason: reason, sheet_written: written, error: rows.errors.length ? rows.errors.join('; ') : null,
      duration_ms: Date.now() - t0, invoice_json: invoice, rows_json: rows, validation_json: erp.validation, tries_json: rules.tries });
    console.log(`[pipeline] ${meta.name}: ${rows.notFound ? 'NOT FOUND' : erp.validation?.status} via ${method} in ${((Date.now() - t0) / 1000).toFixed(0)}s${state.mode === 'shadow' ? ' (shadow)' : ''}`);
  } catch (e) {
    await saveRun({ ...base, status: 'ERROR', error: e.stack?.slice(0, 2000) || e.message, duration_ms: Date.now() - t0 });
    throw e;
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}
