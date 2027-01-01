// Run log for every Drive file the pipeline touches (also the shadow-mode comparison table).
// MySQL table `pipeline_runs` in the dashboard database (MYSQL_*), or a JSON file when
// PIPELINE_STORE=file (local testing, or when MYSQL_* is not the dashboard DB).
import mysql from 'mysql2/promise';
import fs from 'fs';
import path from 'path';
import os from 'os';

const FILE = process.env.PIPELINE_STORE_FILE || path.join(os.tmpdir(), 'pipeline_runs.json');
const useFile = () => process.env.PIPELINE_STORE === 'file';
let pool, ready;

const COLS = ['file_id', 'file_name', 'pdf_url', 'created_time', 'status', 'method', 'source', 'validation_status', 'invoice_number',
  'fallback_reason', 'mode', 'sheet_written', 'attempts', 'error', 'duration_ms', 'invoice_json', 'rows_json', 'validation_json', 'tries_json', 'processed_at'];

async function db() {
  if (!pool) {
    pool = mysql.createPool({ host: process.env.MYSQL_HOST, port: Number(process.env.MYSQL_PORT || 3306), user: process.env.MYSQL_USER,
      password: process.env.MYSQL_PASSWORD, database: process.env.MYSQL_DATABASE, connectionLimit: 3, waitForConnections: true, timezone: 'Z',
      ...(process.env.MYSQL_SSL === 'true' ? { ssl: { rejectUnauthorized: false } } : {}) });
  }
  if (!ready) {
    ready = pool.query(`CREATE TABLE IF NOT EXISTS pipeline_runs (
      file_id VARCHAR(128) PRIMARY KEY, file_name VARCHAR(512), pdf_url VARCHAR(512), created_time DATETIME NULL,
      status VARCHAR(32), method VARCHAR(64), source VARCHAR(32), validation_status VARCHAR(32), invoice_number VARCHAR(128),
      fallback_reason TEXT, mode VARCHAR(16), sheet_written TINYINT DEFAULT 0, error TEXT, duration_ms INT,
      invoice_json LONGTEXT, rows_json LONGTEXT, validation_json LONGTEXT, tries_json LONGTEXT,
      processed_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP, INDEX (created_time), INDEX (status))`)
      .then(() => pool.query('ALTER TABLE pipeline_runs ADD COLUMN attempts INT DEFAULT 0').catch(() => {})); // older tables
  }
  await ready;
  return pool;
}

const readFile = () => { try { return JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch { return {}; } };
const toSqlTime = v => (v ? new Date(v).toISOString().slice(0, 19).replace('T', ' ') : null);

export async function saveRun(run) {
  const r = { ...run };
  for (const k of ['invoice_json', 'rows_json', 'validation_json', 'tries_json']) if (r[k] !== undefined && typeof r[k] !== 'string') r[k] = JSON.stringify(r[k]);
  if (useFile()) {
    const all = readFile();
    all[r.file_id] = { ...(all[r.file_id] || {}), ...r, processed_at: new Date().toISOString() };
    fs.writeFileSync(FILE, JSON.stringify(all, null, 1));
    return;
  }
  const p = await db();
  const cols = COLS.filter(c => c !== 'processed_at' && r[c] !== undefined);
  const vals = cols.map(c => (c === 'created_time' ? toSqlTime(r[c]) : r[c]));
  await p.query(`INSERT INTO pipeline_runs (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})
    ON DUPLICATE KEY UPDATE ${cols.filter(c => c !== 'file_id').map(c => `${c}=VALUES(${c})`).join(',')}`, vals);
}

export async function getRun(fileId) {
  if (useFile()) return readFile()[fileId] || null;
  const [rows] = await (await db()).query('SELECT * FROM pipeline_runs WHERE file_id = ?', [fileId]);
  return rows[0] || null;
}

export async function listRuns(limit = 50) {
  if (useFile()) return Object.values(readFile()).sort((a, b) => String(b.processed_at).localeCompare(String(a.processed_at))).slice(0, limit);
  const [rows] = await (await db()).query(`SELECT ${COLS.filter(c => !c.endsWith('_json')).join(',')} FROM pipeline_runs ORDER BY processed_at DESC LIMIT ?`, [Number(limit)]);
  return rows;
}

export async function latestCreatedTime() {
  if (useFile()) { const t = Object.values(readFile()).map(r => r.created_time).filter(Boolean).sort(); return t.length ? new Date(t[t.length - 1]) : null; }
  const [rows] = await (await db()).query('SELECT MAX(created_time) AS t FROM pipeline_runs');
  return rows[0]?.t ? new Date(rows[0].t) : null;
}

export async function runStats() {
  const rows = useFile() ? Object.values(readFile()) : (await (await db()).query('SELECT status, method FROM pipeline_runs'))[0];
  const out = {};
  for (const r of rows) out[r.status] = (out[r.status] || 0) + 1;
  return out;
}

// Runs that did not finish (no Gemini key, Gemini/ERP/Drive error) and may be tried again
export async function listUnfinished(statuses, maxAttempts) {
  if (useFile()) return Object.values(readFile()).filter(r => statuses.includes(r.status) && (r.attempts || 0) < maxAttempts);
  const [rows] = await (await db()).query(`SELECT file_id, status, attempts, processed_at FROM pipeline_runs
    WHERE status IN (?) AND COALESCE(attempts, 0) < ? ORDER BY created_time LIMIT 50`, [statuses, maxAttempts]);
  return rows;
}
