import express from 'express';
import cors from 'cors';
import multer from 'multer';
import { google } from 'googleapis';
import fs from 'fs';
import path from 'path';
import { Readable } from 'stream';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';
import compression from 'compression';
import mysql from 'mysql2/promise';
import crypto from 'crypto';
import zlib from 'zlib';
import { initPipeline, enqueue as enqueuePipeline, pipelineStatus, listRuns as listPipelineRuns, getRun as getPipelineRun } from './pipeline/service.js';
import { loadErpData, erpLoadStatus, TABLES as ERP_TABLES } from './pipeline/erpLoad.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.join(__dirname, '.env') });
dotenv.config({ path: path.join(__dirname, '../.env') });

const PORT = process.env.PORT || 4000;
const DRIVE_FOLDER_ID = process.env.DRIVE_FOLDER_ID || '1gTwzZ76i7saaiEiM_cd09LSL1IiAospQ';
const APPS_SCRIPT_URL = process.env.APPS_SCRIPT_URL || 'https://script.googleusercontent.com/a/macros/laserpowerinfra.com/echo?user_content_key=AUkAhnRbaozyyNWL9eu7_fIHDNLWMJWVPXGbo7VaSiXO5wYxvm8LyfJkvU5Kot7MhIFNQKvWm-A61v0hr5OJfR-WxqiAZyyzeyQmr-hV0_XE1-Mpfj_TqEoYT12KNBOnmPS8z_F2n7i5pommqswcxOcHccelol2Rb7yot5lPlTd3qfB-BGsHZNba9EqvOPqfxquHwnhLj4vJsqjEACTVmIHfxHgeD8Ty_lUS3wM4G_BkV8OirgS3UKeTVBIwU4Qt9H9qpjOTbPfnfYdnXvmHdY12ElqV_iF8sITaLhhRaOjXg-ii2ro0SKw&lib=MFM2aVIbH7o_Nh-tZ9ZBLaYEDlfBAFrHw';
const DELETE_SCRIPT_URL = process.env.DELETE_SCRIPT_URL || 'https://script.google.com/macros/s/AKfycbxwEK3DeHneW-aPSLBijXkuGziaH3iW_pJ12itbxoMzydyOquuXbfxfa_viNoeCFbc9/exec';

// ---------- Google OAuth2 ----------
let credentials;
if (process.env.GOOGLE_CREDENTIALS) {
  try {
    credentials = JSON.parse(process.env.GOOGLE_CREDENTIALS);
  } catch (err) {
    console.error('Failed to parse GOOGLE_CREDENTIALS from environment:', err.message);
  }
}

if (!credentials) {
  const credentialsPath = path.join(__dirname, 'credentials.json');
  if (fs.existsSync(credentialsPath)) {
    credentials = JSON.parse(fs.readFileSync(credentialsPath, 'utf8'));
  } else {
    console.error('ERROR: Google credentials not found in env (GOOGLE_CREDENTIALS) or file (credentials.json).');
    process.exit(1);
  }
}

const oauth2Client = new google.auth.OAuth2(
  credentials.installed.client_id,
  credentials.installed.client_secret,
  credentials.installed.redirect_uris[0]
);

let token;
if (process.env.GOOGLE_TOKEN) {
  try {
    token = JSON.parse(process.env.GOOGLE_TOKEN);
  } catch (err) {
    console.error('Failed to parse GOOGLE_TOKEN from environment:', err.message);
  }
}

if (!token) {
  const tokenPath = path.join(__dirname, 'token.json');
  if (fs.existsSync(tokenPath)) {
    token = JSON.parse(fs.readFileSync(tokenPath, 'utf8'));
  } else {
    console.error('ERROR: Google token not found in env (GOOGLE_TOKEN) or file (token.json).');
    process.exit(1);
  }
}

oauth2Client.setCredentials(token);

// Auto-refresh and persist token
oauth2Client.on('tokens', (newTokens) => {
  if (newTokens.refresh_token) {
    console.log('New Google OAuth2 refresh token received:', newTokens.refresh_token);
  }
  const tokenPath = path.join(__dirname, 'token.json');
  try {
    let existing = {};
    if (fs.existsSync(tokenPath)) {
      existing = JSON.parse(fs.readFileSync(tokenPath, 'utf8'));
    }
    fs.writeFileSync(tokenPath, JSON.stringify({ ...existing, ...newTokens }, null, 2));
    console.log('Saved updated tokens to token.json');
  } catch (err) {
    console.warn('Could not save refreshed token to token.json:', err.message);
  }
});

// ---------- Express app ----------
const app = express();

app.use(compression());
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS, PATCH');
  res.setHeader('Access-Control-Allow-Headers', 'Origin, X-Requested-With, Content-Type, Accept, Authorization, ngrok-skip-browser-warning');
  res.setHeader('ngrok-skip-browser-warning', 'true');
  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }
  next();
});
app.use(cors());
app.use(express.json({ limit: '100mb' }));
app.use(express.urlencoded({ limit: '100mb', extended: true }));

// Health check
app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

// Cache & Concurrency variables
let dataCache = null;
let dataCacheTime = 0;
const CACHE_TTL = 300000; // 5 minutes in milliseconds
let activeFetchPromise = null;

// MySQL connection pool configuration for high concurrency
const dbConfig = {
  host: process.env.MYSQL_HOST || 'localhost',
  port: parseInt(process.env.MYSQL_PORT || '3306', 10),
  user: process.env.MYSQL_USER || 'root',
  password: process.env.MYSQL_PASSWORD || 'Minmoy@1234@',
  database: process.env.MYSQL_DATABASE || 'invoice_db'
};

const dbPool = mysql.createPool({
  ...dbConfig,
  waitForConnections: true,
  connectionLimit: 30,
  queueLimit: 0,
  enableKeepAlive: true,
  keepAliveInitialDelay: 0
});

// ---------- Real-Time Database Query Monitor & Metrics ----------
class DBQueryTracker {
  constructor() {
    this.queries = []; // Rolling 60s window: { timestamp, type, durationMs }
    this.wastedSyncsSkipped = 0;
    this.totalSyncsExecuted = 0;
    this.singleRowUpdatesCount = 0;
  }

  record(type, durationMs = 0) {
    const now = Date.now();
    this.queries.push({ timestamp: now, type, durationMs });
    this.cleanup(now);
  }

  recordSkippedSync() {
    this.wastedSyncsSkipped++;
  }

  recordExecutedSync() {
    this.totalSyncsExecuted++;
  }

  recordSingleRowUpdate() {
    this.singleRowUpdatesCount++;
  }

  cleanup(now = Date.now()) {
    const cutoff = now - 60000;
    while (this.queries.length > 0 && this.queries[0].timestamp < cutoff) {
      this.queries.shift();
    }
  }

  getMetrics() {
    this.cleanup();
    const breakdown = {};
    let totalDuration = 0;
    this.queries.forEach(q => {
      breakdown[q.type] = (breakdown[q.type] || 0) + 1;
      totalDuration += q.durationMs;
    });
    const queriesLastMinute = this.queries.length;
    const avgDurationMs = queriesLastMinute > 0 ? Number((totalDuration / queriesLastMinute).toFixed(2)) : 0;
    return {
      queriesPerMinute: queriesLastMinute,
      queryBreakdownLastMinute: breakdown,
      wastedSyncsPrevented: this.wastedSyncsSkipped,
      totalSyncsExecuted: this.totalSyncsExecuted,
      singleRowUpdatesTotal: this.singleRowUpdatesCount,
      avgQueryDurationMs: avgDurationMs,
      readCacheTtlSeconds: 60,
      serverUptimeSeconds: Math.floor(process.uptime())
    };
  }
}
const dbTracker = new DBQueryTracker();

// In-memory cache for table column metadata to eliminate repeated SHOW COLUMNS queries
const schemaColumnsCache = {};
async function getTableColumns(conn, tableName) {
  if (schemaColumnsCache[tableName]) {
    return schemaColumnsCache[tableName];
  }
  const start = Date.now();
  const [cols] = await conn.query(`SHOW COLUMNS FROM \`${tableName}\``);
  dbTracker.record('SCHEMA_METADATA', Date.now() - start);
  schemaColumnsCache[tableName] = cols;
  return cols;
}

async function getDBConnection() {
  try {
    return await dbPool.getConnection();
  } catch (err) {
    if (err.code === 'ER_BAD_DB_ERROR') {
      console.log(`Database "${dbConfig.database}" does not exist yet. Creating database...`);
      const tempConn = await mysql.createConnection({
        host: dbConfig.host,
        port: dbConfig.port,
        user: dbConfig.user,
        password: dbConfig.password
      });
      await tempConn.query(`CREATE DATABASE IF NOT EXISTS \`${dbConfig.database}\``);
      await tempConn.end();
      return await dbPool.getConnection();
    }
    throw err;
  }
}

function getAllKeys(rows) {
  const keys = new Set();
  rows.forEach(row => {
    Object.keys(row).forEach(k => keys.add(k));
  });
  return Array.from(keys);
}

function sanitizeRows(rows) {
  return rows.map(r => {
    const row = { ...r };
    if (row.array) {
      try {
        const arr = typeof row.array === 'string' ? JSON.parse(row.array) : row.array;
        const jsonDate = arr.invoice_date || arr.party_inv_date;
        if (jsonDate && typeof jsonDate === 'string' && !jsonDate.includes('T')) {
          row.party_inv_date = jsonDate;
        }
      } catch (e) {}
    }
    return row;
  });
}

let isSyncingToMySQL = false;

// Build a unique deduplication key for each row to detect new insertions
function getRowUniqueKey(row, tableName) {
  if (tableName === 'Invoice Details') {
    // For Purchases / Bills: one transporter bill (party_inv_no) can cover several of our
    // invoices / LRs (e.g. HLDB/2627/00145 -> LP26Y-02915 and LP26Y-02916), so the key must
    // include present_our_invoice - otherwise the 2nd split row is never inserted into MySQL.
    const inv = String(row.party_inv_no || row.invoice_number || '').trim().toLowerCase();
    if (!inv) return '';
    const ours = String(row.present_our_invoice || '').trim().toLowerCase();
    return `${inv}::${ours}`;
  }
  // For Invoices (Item Details): composite key includes party_inv_no and LR / vehicle to support split shipments
  const inv = String(row.party_inv_no || row.invoice_number || row.our_bill_no || '').trim().toLowerCase();
  const lr = String(row.cn_lr_no || row.lr_no || '').trim().toLowerCase();
  const lorry = String(row.lorry_vehicle_no || row.truck_no || '').trim().toLowerCase();
  return `${inv}::${lr}::${lorry}`;
}

async function ensureTableExists(conn, tableName, columns) {
  let sql = `CREATE TABLE IF NOT EXISTS \`${tableName}\` (id INT AUTO_INCREMENT PRIMARY KEY`;
  columns.forEach(col => {
    sql += `, \`${col}\` LONGTEXT`;
  });
  sql += `) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;`;
  await conn.query(sql);

  // Add search column indexes to boost multi-user query speed
  try {
    const idxCols = ['party_inv_no', 'our_bill_no', 'present_our_invoice'];
    for (const c of idxCols) {
      if (!columns.includes(c)) continue;
      const [existingIdx] = await conn.query(
        `SELECT INDEX_NAME FROM information_schema.STATISTICS
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?`,
        [tableName, c]
      );
      if (existingIdx.length === 0) {
        await conn.query(`CREATE INDEX \`idx_${c}\` ON \`${tableName}\` (\`${c}\`(100))`);
      }
    }
  } catch (e) {
    console.warn('Could not create search index:', e.message);
  }
}

async function insertNewRowsOnly(conn, tableName, rows, columns) {
  if (rows.length === 0) return 0;

  // 1. Ensure live table exists with columns
  await ensureTableExists(conn, tableName, columns);

  // 2. Check if table already has rows
  const [countResult] = await conn.query(`SELECT COUNT(*) AS count FROM \`${tableName}\``);
  const totalInDb = countResult[0]?.count || 0;

  let newRowsToInsert = rows;

  if (totalInDb > 0) {
    // Read existing keys from MySQL (fast indexed / minimal column read)
    const [existingTableCols] = await conn.query(`SHOW COLUMNS FROM \`${tableName}\``);
    const existingColNames = existingTableCols.map(c => c.Field.toLowerCase());
    
    const candidateCols = ['party_inv_no', 'our_bill_no', 'cn_lr_no', 'lorry_vehicle_no', 'invoice_number', 'present_our_invoice'];
    const validSelectCols = candidateCols
      .filter(c => existingColNames.includes(c.toLowerCase()))
      .map(c => `\`${c}\``)
      .join(', ');

    if (validSelectCols) {
      const [existingKeysRows] = await conn.query(`SELECT ${validSelectCols} FROM \`${tableName}\``);
      const existingKeySet = new Set(existingKeysRows.map(r => getRowUniqueKey(r, tableName)));

      // Filter strictly for rows that do NOT exist in MySQL. Adding each key to the set as we go
      // also drops repeats inside the sheet itself (same PDF uploaded to Drive several times).
      newRowsToInsert = rows.filter(r => {
        const k = getRowUniqueKey(r, tableName);
        if (!k || existingKeySet.has(k)) return false;
        existingKeySet.add(k);
        return true;
      });
    }
  }

  if (newRowsToInsert.length === 0) {
    console.log(`✅ [${tableName}] All ${totalInDb} rows are already up-to-date in MySQL. 0 new rows to insert.`);
    return 0;
  }

  console.log(`✨ [${tableName}] Found ${newRowsToInsert.length} brand-new row(s) to insert into MySQL (Current: ${totalInDb}).`);

  // 3. Insert ONLY the new rows directly into the live table (NEVER DROP live table!)
  const colNames = columns.map(c => `\`${c}\``).join(', ');
  const chunkSize = 100;
  for (let i = 0; i < newRowsToInsert.length; i += chunkSize) {
    const chunk = newRowsToInsert.slice(i, i + chunkSize);
    let sql = `INSERT INTO \`${tableName}\` (${colNames}) VALUES `;
    const values = [];
    const placeholders = [];

    chunk.forEach(row => {
      const rowPlaceholders = columns.map(col => {
        let val = row[col];
        if (val === null || val === undefined) {
          val = '';
        } else if (typeof val === 'object') {
          val = JSON.stringify(val);
        } else {
          val = String(val);
        }
        values.push(val);
        return '?';
      });
      placeholders.push(`(${rowPlaceholders.join(', ')})`);
    });

    sql += placeholders.join(', ');
    const qStart = Date.now();
    await conn.query(sql, values);
    dbTracker.record('SYNC_NEW_ROWS_INSERT', Date.now() - qStart);
  }

  return newRowsToInsert.length;
}

// Dynamically create tables and insert ONLY new rows incrementally
async function syncSheetsToMySQL(fullData) {
  if (isSyncingToMySQL) {
    console.log('Sync to MySQL already in progress, skipping concurrent duplicate run.');
    return;
  }
  isSyncingToMySQL = true;
  let conn;
  try {
    conn = await getDBConnection();
    
    // 1. Process Invoices -> Table: "Item Details"
    const invoices = sanitizeRows(fullData.invoices || []);
    let newInvoicesCount = 0;
    if (invoices.length > 0) {
      const columns = getAllKeys(invoices);
      newInvoicesCount = await insertNewRowsOnly(conn, 'Item Details', invoices, columns);
    }

    // 2. Process Purchases -> Table: "Invoice Details"
    const purchases = sanitizeRows(fullData.purchases || []);
    let newPurchasesCount = 0;
    if (purchases.length > 0) {
      const columns = getAllKeys(purchases);
      newPurchasesCount = await insertNewRowsOnly(conn, 'Invoice Details', purchases, columns);
    }
    
    if (newInvoicesCount > 0 || newPurchasesCount > 0) {
      localDbMemoryCache = null; // Invalidate memory cache only when new records were added
      console.log(`🎉 Successfully added ${newInvoicesCount} new invoices and ${newPurchasesCount} new purchases into MySQL.`);
    } else {
      console.log('✅ MySQL database is fully synchronized. Zero writes performed.');
    }
  } catch (err) {
    console.error('Error syncing to MySQL:', err.message);
  } finally {
    isSyncingToMySQL = false;
    if (conn) conn.release();
  }
}

let localDbMemoryCache = null;
let localDbMemoryCacheTime = 0;
const CACHE_TTL_MYSQL = 600000; // 10 minutes TTL (single-row updates patch the cache in-place,
                                // and the background Sheets sync invalidates it on real changes)
let localDbMemoryCacheEtag = null; // { for, etag, json: Buffer, gzip: Buffer }

// Serialize + gzip the payload ONCE per data version (object identity) instead of
// stringifying and compressing multiple MB on every single request
function getSerializedPayload(dbData) {
  if (localDbMemoryCacheEtag && localDbMemoryCacheEtag.for === dbData) {
    return localDbMemoryCacheEtag;
  }
  const json = Buffer.from(JSON.stringify(dbData), 'utf8');
  const etag = 'W/"' + crypto.createHash('md5').update(json).digest('hex') + '"';
  const gzip = zlib.gzipSync(json, { level: 6 });
  localDbMemoryCacheEtag = { for: dbData, etag, json, gzip };
  return localDbMemoryCacheEtag;
}

// Sends the dataset with revalidation headers, returning 304 when unchanged.
// Serves a pre-compressed gzip buffer directly (zero per-request stringify/compress cost).
function sendDbData(req, res, dbData) {
  const payload = getSerializedPayload(dbData);
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('ETag', payload.etag);
  if (req.headers['if-none-match'] === payload.etag) {
    return res.status(304).end();
  }
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  const acceptsGzip = /\bgzip\b/.test(req.headers['accept-encoding'] || '');
  if (acceptsGzip) {
    res.setHeader('Content-Encoding', 'gzip');
    res.setHeader('Vary', 'Accept-Encoding');
    return res.end(payload.gzip);
  }
  return res.end(payload.json);
}

async function loadDataFromMySQL() {
  const now = Date.now();
  if (localDbMemoryCache && (now - localDbMemoryCacheTime < CACHE_TTL_MYSQL)) {
    return localDbMemoryCache;
  }

  let conn;
  const start = Date.now();
  try {
    conn = await getDBConnection();
    const [tables] = await conn.query('SHOW TABLES');
    const tableNames = tables.map(t => Object.values(t)[0].toLowerCase());
    
    let invoices = [];
    if (tableNames.includes('item details')) {
      const [rows] = await conn.query('SELECT * FROM `Item Details`');
      invoices = cleanMySQLRows(rows);
    }
    
    let purchases = [];
    if (tableNames.includes('invoice details')) {
      const [rows] = await conn.query('SELECT * FROM `Invoice Details`');
      purchases = cleanMySQLRows(rows);
    }
    
    let notFound = [];
    if (tableNames.includes('pipeline_runs')) {
      try {
        const [rows] = await conn.query(
          `SELECT file_id, file_name, pdf_url, invoice_number, invoice_json, fallback_reason, processed_at
           FROM pipeline_runs WHERE status = 'NOT_FOUND' AND mode = 'live' ORDER BY processed_at DESC LIMIT 1000`);
        notFound = rows.map(notFoundBill);
      } catch (e) {
        console.warn('Could not read NOT FOUND bills:', e.message);
      }
    }

    dbTracker.record('SELECT_ALL_TABLES', Date.now() - start);

    localDbMemoryCache = {
      success: true,
      invoices,
      purchases,
      not_found: notFound
    };
    localDbMemoryCacheTime = now;

    return localDbMemoryCache;
  } catch (err) {
    console.error('Error reading from MySQL:', err.message);
    throw err;
  } finally {
    if (conn) conn.release();
  }
}

// A bill the invoice pipeline marked NOT FOUND (its FO / sale bill / voucher is not in
// the ERP), shaped for the Purchase Ledger. missing_ids lists the ERP ids printed on the
// bill, none of which the ERP has.
const ERP_ID_RES = [/\bF[OP]\d{2}[A-Z0-9]-\d{5}\b/g, /\bL[A-Z]\d{2}Y-\d{5}\b/g, /\bWB\d{10}\b/g];
function notFoundBill(run) {
  let inv = {};
  try { inv = JSON.parse(run.invoice_json || '{}') || {}; } catch (e) {}
  const items = Array.isArray(inv.line_items) ? inv.line_items : [];
  const ids = new Set();
  const add = v => { const s = String(v || '').trim().toUpperCase(); if (s) ids.add(s); };
  items.forEach(li => { add(li.fo_no); add(li.our_invoice_number); });
  add(inv.fo_no); add(inv.fo_order_number);
  const reason = String(run.fallback_reason || '');
  ERP_ID_RES.forEach(re => (reason.match(re) || []).forEach(add));
  const sum = items.reduce((t, li) => t + (Number(li.freight) || 0), 0);
  return {
    file_id: run.file_id,
    file_name: run.file_name,
    pdf_url: run.pdf_url || '',
    party_inv_no: run.invoice_number || inv.invoice_number || run.file_name || '',
    party_inv_date: inv.invoice_date || '',
    party_name: inv.party_name || inv.transporter_name || '',
    transporter_gstin: inv.transporter_gstin || '',
    bill_freight_val: Number(inv.bill_freight_val) || sum || 0,
    net_payable: Number(inv.net_payable) || 0,
    upload_date: run.processed_at ? new Date(run.processed_at).toISOString() : '',
    line_count: items.length,
    // Read-only details for the "Not in ERP" view: what the pipeline read from the PDF.
    details: {
      transporter_name: inv.transporter_name || '',
      pan_number: inv.pan_number || '',
      buyer_name: inv.buyer_name || '',
      to_place_name: inv.to_place_name || '',
      item_name: inv.item_name || '',
      fo_order_number: inv.fo_order_number || inv.fo_no || '',
      taxable_value: Number(inv.taxable_value) || 0,
      cgst_amount: Number(inv.cgst_amount) || 0,
      sgst_amount: Number(inv.sgst_amount) || 0,
      igst_amount: Number(inv.igst_amount) || 0,
      tds_value: Number(inv.tds_value) || 0
    },
    line_items: items.slice(0, 200).map(li => ({
      date: li.date || '',
      truck_no: li.truck_no || '',
      fo_no: li.fo_no || '',
      our_invoice_number: li.our_invoice_number || '',
      lr_no: li.lr_no || '',
      description: li.description || '',
      type: li.type || '',
      freight: Number(li.freight) || 0
    })),
    missing_ids: (() => {
      const all = [...ids];
      const erpLike = all.filter(id => ERP_ID_RES.some(re => { re.lastIndex = 0; return re.test(id); }));
      return erpLike.length ? erpLike : all;
    })(),
    reason
  };
}

function cleanMySQLRows(rows) {
  return rows.map(row => {
    const cleaned = { ...row };
    delete cleaned.id;
    return cleaned;
  });
}

// The `array` column holds the invoice JSON. Older updates merged the client's
// array string into the stored object under an `array` key, nesting the whole
// previous JSON on every edit (rows grew to MBs and slowed every load). Drop the
// nested copy: the top-level fields are what the dashboard reads and shows.
function parseArrayJson(value) {
  let obj = value;
  if (typeof obj === 'string') {
    try { obj = JSON.parse(obj); } catch (e) { return null; }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  const { array: _nested, ...top } = obj;
  return top;
}

async function updateRecordInMySQL(sheetName, searchColumn, searchValue, updates) {
  let conn;
  const start = Date.now();
  try {
    conn = await getDBConnection();
    const tableName = sheetName === 'Purchase_data' ? 'Invoice Details' : 'Item Details';
    
    // Fetch columns using in-memory schema cache to save queries
    const cols = await getTableColumns(conn, tableName);
    const validUpdates = {};
    Object.entries(updates).forEach(([k, v]) => {
      const matchedCol = cols.find(c => c.Field.toLowerCase() === k.toLowerCase());
      if (matchedCol) {
        validUpdates[matchedCol.Field] = v;
      }
    });

    const searchColField = cols.find(c => c.Field.toLowerCase() === searchColumn.toLowerCase())?.Field || searchColumn;
    const cleanSearchVal = String(searchValue).trim();

    // Sync array JSON field in MySQL if present
    const hasArrayCol = cols.some(c => c.Field.toLowerCase() === 'array');
    if (hasArrayCol) {
      try {
        const [existingRows] = await conn.query(
          `SELECT \`array\` FROM \`${tableName}\` WHERE TRIM(LOWER(\`${searchColField}\`)) = TRIM(LOWER(?)) LIMIT 1`,
          [cleanSearchVal]
        );
        dbTracker.record('SELECT_SINGLE_ROW', 1);
        const { array: sentArray, ...fieldUpdates } = updates;
        const existing = existingRows && existingRows.length > 0 ? parseArrayJson(existingRows[0].array) : null;
        const sent = sentArray !== undefined ? parseArrayJson(sentArray) : null;
        if (existing || sent) {
          const arrObj = { ...(existing || {}), ...(sent || {}), ...fieldUpdates };
          delete arrObj.array;
          validUpdates['array'] = JSON.stringify(arrObj);
        }
      } catch (e) {
        console.warn('Could not update array JSON column in MySQL:', e.message);
      }
    }

    const setKeys = Object.keys(validUpdates);
    if (setKeys.length === 0) {
      console.warn(`No valid columns to update in table "${tableName}".`);
      return null;
    }

    const setClauses = setKeys.map(k => `\`${k}\` = ?`).join(', ');
    const values = setKeys.map(k => {
      let val = validUpdates[k];
      if (val === null || val === undefined) {
        return '';
      } else if (typeof val === 'object') {
        return JSON.stringify(val);
      }
      return String(val);
    });

    // Primary query: TRIM search match
    const sql = `UPDATE \`${tableName}\` SET ${setClauses} WHERE TRIM(\`${searchColField}\`) = ?`;
    let [result] = await conn.query(sql, [...values, cleanSearchVal]);
    let matchedColUsed = searchColField;

    // Fallback search columns if primary match yielded 0 affected rows
    if (result.affectedRows === 0) {
      const fallbackCols = ['party_inv_no', 'our_bill_no', 'present_our_invoice', 'invoice_number'].filter(
        c => cols.some(col => col.Field.toLowerCase() === c)
      );
      for (const fCol of fallbackCols) {
        const actualColName = cols.find(col => col.Field.toLowerCase() === fCol).Field;
        const fbSql = `UPDATE \`${tableName}\` SET ${setClauses} WHERE TRIM(LOWER(\`${actualColName}\`)) = TRIM(LOWER(?))`;
        const [fbResult] = await conn.query(fbSql, [...values, cleanSearchVal]);
        if (fbResult.affectedRows > 0) {
          matchedColUsed = actualColName;
          result = fbResult;
          console.log(`MySQL Fallback Update succeeded on column "${actualColName}":`, fbResult.affectedRows, 'rows affected');
          break;
        }
      }
    } else {
      console.log('MySQL Update result:', result.affectedRows, 'rows affected');
    }

    dbTracker.record('UPDATE_SINGLE_ROW', Date.now() - start);
    dbTracker.recordSingleRowUpdate();

    // Fetch strictly the single updated row from MySQL (1-row fast query)
    let updatedSingleRow = null;
    if (result.affectedRows > 0) {
      const [rows] = await conn.query(
        `SELECT * FROM \`${tableName}\` WHERE TRIM(LOWER(\`${matchedColUsed}\`)) = TRIM(LOWER(?)) LIMIT 1`,
        [cleanSearchVal]
      );
      dbTracker.record('SELECT_SINGLE_ROW', 1);
      if (rows && rows.length > 0) {
        updatedSingleRow = cleanMySQLRows(rows)[0];
      }
    }

    // In-place patch of server memory cache WITHOUT clearing or reloading the whole database!
    if (localDbMemoryCache && updatedSingleRow) {
      const listKey = sheetName === 'Purchase_data' ? 'purchases' : 'invoices';
      const idKey = sheetName === 'Purchase_data' ? 'party_inv_no' : 'invoice_number';
      const list = localDbMemoryCache[listKey] || [];
      const idx = list.findIndex(item =>
        String(item[idKey] || item.party_inv_no || item.our_bill_no || '').trim().toLowerCase() === cleanSearchVal.toLowerCase()
      );
      if (idx !== -1) {
        list[idx] = { ...list[idx], ...updatedSingleRow };
      } else {
        list.push(updatedSingleRow);
      }
      localDbMemoryCacheEtag = null; // Content changed in-place: re-serialize on next request
    }

    return updatedSingleRow;
  } catch (err) {
    console.error('MySQL Update record failed:', err.message);
    return null;
  } finally {
    if (conn) conn.release();
  }
}

async function fetchFreshData() {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 120000); // 2 minutes timeout for large datasets

  try {
    const response = await fetch(APPS_SCRIPT_URL, { signal: controller.signal, redirect: 'follow' });
    clearTimeout(timeout);

    if (!response.ok) {
      throw new Error(`Apps Script returned ${response.status}`);
    }

    const rawText = await response.text();
    if (rawText.trim().startsWith('{') && rawText.includes('"success":true')) {
      return rawText;
    } else {
      throw new Error("Invalid or unsuccessful response format from Apps Script");
    }
  } catch (err) {
    clearTimeout(timeout);
    const causeMsg = err.cause ? ` (cause: ${err.cause.code || err.cause.message || err.cause})` : '';
    const enrichedErr = new Error(`${err.message}${causeMsg}`);
    enrichedErr.cause = err.cause;
    throw enrichedErr;
  }
}

// GET /api/data — proxy to Google Sheets with local MySQL storage & fast retrieval
app.get('/api/data', async (req, res) => {
  try {
    const forceRefresh = req.query.refresh === 'true' || req.query.forceRefresh === 'true';
    
    // Serve from MySQL database if not forcing a refresh
    if (!forceRefresh) {
      try {
        const dbData = await loadDataFromMySQL();
        if (dbData.invoices.length > 0 || dbData.purchases.length > 0) {
          console.log(`Serving data from local MySQL database: ${dbData.invoices.length} invoices, ${dbData.purchases.length} purchases`);
          return sendDbData(req, res, dbData);
        }
      } catch (dbErr) {
        console.warn('MySQL read failed, falling back to cache/sheets:', dbErr.message);
      }
    }

    if (activeFetchPromise) {
      console.log('Fetch already in progress, queuing request to wait for active fetch...');
      await activeFetchPromise;
      const dbData = await loadDataFromMySQL();
      return sendDbData(req, res, dbData);
    }

    console.log('ForceRefresh requested or MySQL empty. Fetching fresh data from Google Sheets...');
    activeFetchPromise = fetchFreshData();
    const rawText = await activeFetchPromise;
    activeFetchPromise = null; // Clear the active promise

    const fullData = JSON.parse(rawText);
    await syncSheetsToMySQL(fullData);

    const dbData = await loadDataFromMySQL();
    sendDbData(req, res, dbData);
  } catch (err) {
    activeFetchPromise = null; // Clear the active promise on error
    console.error('Data proxy error:', err.message);
    try {
      const dbData = await loadDataFromMySQL();
      if (dbData.invoices.length > 0 || dbData.purchases.length > 0) {
        console.log('Serving stale data from MySQL due to sheets fetch error');
        return sendDbData(req, res, dbData);
      }
    } catch (e) {}
    res.status(502).json({ success: false, error: err.message });
  }
});

// POST /api/update-record — proxy record updates back to Google Sheets database & MySQL
app.post('/api/update-record', async (req, res) => {
  const { sheetName, searchColumn, searchValue, updates } = req.body || {};
  let scriptResult = { success: true, status: 'success', message: 'Updated locally in MySQL database' };
  let updatedRow = null;

  try {
    // 1. Always update MySQL database first and get the updated single record
    if (sheetName && searchColumn && searchValue && updates) {
      dataCache = null;
      updatedRow = await updateRecordInMySQL(sheetName, searchColumn, searchValue, updates);
    }

    // 2. Proxy update to Google Sheets in background with graceful fallback
    const UPDATE_SCRIPT_URL = process.env.APPS_SCRIPT_URL || APPS_SCRIPT_URL;
    const updateKeys = updates ? Object.keys(updates).join(', ') : 'none';
    console.log(`📤 Syncing update to Google Sheets [${sheetName}] for ${searchColumn}: "${searchValue}" (Fields: ${updateKeys})`);

    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 45000); // 45s timeout for Google Apps Script

      const response = await fetch(UPDATE_SCRIPT_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(req.body),
        signal: controller.signal,
        redirect: 'follow'
      });

      clearTimeout(timeout);
      if (response.ok) {
        const jsonResult = await response.json();
        if (jsonResult) {
          console.log('Apps Script update response:', jsonResult);
          scriptResult = jsonResult;
        }
      }
    } catch (scriptErr) {
      const causeMsg = scriptErr.cause ? ` (${scriptErr.cause.code || scriptErr.cause.message || scriptErr.cause})` : '';
      console.warn(`Google Sheets sync warning (MySQL updated cleanly): ${scriptErr.message}${causeMsg}`);
    }

    res.json({
      ...scriptResult,
      updatedRecord: updatedRow
    });
  } catch (err) {
    console.error('Update record handler error:', err.message);
    res.json({ success: true, status: 'success', warning: err.message, updatedRecord: updatedRow });
  }
});

// GET /api/record — fetch strictly a single invoice or purchase by number (ultra-light 1ms query)
app.get('/api/record', async (req, res) => {
  const type = (req.query.type || 'invoice').toLowerCase();
  const number = String(req.query.number || req.query.invoiceNumber || '').trim();
  if (!number) {
    return res.status(400).json({ success: false, error: 'Query parameter "number" is required.' });
  }

  let conn;
  const start = Date.now();
  try {
    conn = await getDBConnection();
    const tableName = type === 'purchase' ? 'Invoice Details' : 'Item Details';
    const cols = await getTableColumns(conn, tableName);
    const searchCol = type === 'purchase' ? 'party_inv_no' : 'our_bill_no';
    const searchField = cols.find(c => c.Field.toLowerCase() === searchCol.toLowerCase())?.Field || cols[1]?.Field || 'id';

    const [rows] = await conn.query(
      `SELECT * FROM \`${tableName}\` WHERE TRIM(LOWER(\`${searchField}\`)) = TRIM(LOWER(?)) LIMIT 1`,
      [number]
    );
    dbTracker.record('SELECT_SINGLE_ROW', Date.now() - start);

    if (rows && rows.length > 0) {
      const single = cleanMySQLRows(rows)[0];
      return res.json({ success: true, record: single });
    }
    return res.status(404).json({ success: false, message: 'Record not found.' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  } finally {
    if (conn) conn.release();
  }
});

// GET /api/db-metrics — track database queries per minute, query breakdown, and CPU savings
app.get('/api/db-metrics', (req, res) => {
  res.json({
    success: true,
    metrics: dbTracker.getMetrics()
  });
});

// POST /upload — upload PDF to Google Drive
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (!file.originalname.toLowerCase().endsWith('.pdf')) {
      return cb(new Error('Only PDF files are allowed'));
    }
    cb(null, true);
  }
});

app.post('/upload', (req, res, next) => {
  upload.single('file')(req, res, (err) => {
    if (err) {
      return res.status(400).json({ success: false, error: err.message });
    }
    next();
  });
}, async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ success: false, error: 'No file provided' });
    }

    const invoiceNumber = req.body.invoiceNumber || 'UNKNOWN';
    const drive = google.drive({ version: 'v3', auth: oauth2Client });
    const folderId = DRIVE_FOLDER_ID;

    // Upload file
    const fileMetadata = {
      name: req.file.originalname,
      parents: [folderId]
    };
    const media = {
      mimeType: req.file.mimetype,
      body: Readable.from(req.file.buffer)
    };

    const driveRes = await drive.files.create({
      resource: fileMetadata,
      media: media,
      fields: 'id, name, webViewLink, mimeType'
    });

    // Set sharing to Anyone with link (view)
    await drive.permissions.create({
      fileId: driveRes.data.id,
      requestBody: { role: 'reader', type: 'anyone' }
    });

    console.log(`Uploaded: ${req.file.originalname} (${driveRes.data.id})`);
    // Start invoice processing right away (the Drive poll would pick it up within a minute anyway)
    if (process.env.PIPELINE_ENABLED === 'true') {
      try { enqueuePipeline(driveRes.data.id, 'upload'); } catch (e) { console.warn('[pipeline] enqueue failed:', e.message); }
    }

    res.json({
      success: true,
      fileUrl: driveRes.data.webViewLink,
      fileId: driveRes.data.id,
      filename: req.file.originalname,
      invoiceNumber: invoiceNumber
    });
  } catch (err) {
    console.error('Upload error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// ---------- Drive File Re-Sharing ----------
// POST /api/share/:fileId — re-share a single Drive file as "Anyone with the link"
app.post('/api/share/:fileId', async (req, res) => {
  try {
    const fileId = req.params.fileId;
    const drive = google.drive({ version: 'v3', auth: oauth2Client });

    const perms = await drive.permissions.list({ fileId, fields: 'permissions(id,type,role)' });
    const existing = perms.data.permissions.find(p => p.type === 'anyone');
    if (existing) {
      return res.json({ success: true, alreadyPublic: true, fileId });
    }

    await drive.permissions.create({
      fileId,
      requestBody: { role: 'reader', type: 'anyone' }
    });

    res.json({ success: true, fileId });
  } catch (err) {
    console.error('Share file error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/share-folder — bulk re-share every PDF in the Drive folder
app.post('/api/share-folder', async (req, res) => {
  try {
    const drive = google.drive({ version: 'v3', auth: oauth2Client });
    const files = [];
    let pageToken = null;
    do {
      const resp = await drive.files.list({
        q: `'${DRIVE_FOLDER_ID}' in parents`,
        fields: 'nextPageToken, files(id, name, mimeType)',
        pageSize: 100,
        pageToken
      });
      files.push(...(resp.data.files || []));
      pageToken = resp.data.nextPageToken;
    } while (pageToken);

    const pdfs = files.filter(f => f.mimeType === 'application/pdf' || String(f.name || '').toLowerCase().endsWith('.pdf'));

    const results = [];
    for (const f of pdfs) {
      try {
        const perms = await drive.permissions.list({ fileId: f.id, fields: 'permissions(type,role)' });
        const existing = perms.data.permissions.find(p => p.type === 'anyone');
        if (existing) {
          results.push({ id: f.id, name: f.name, status: 'already_public' });
        } else {
          await drive.permissions.create({ fileId: f.id, requestBody: { role: 'reader', type: 'anyone' } });
          results.push({ id: f.id, name: f.name, status: 'shared' });
        }
      } catch (e) {
        results.push({ id: f.id, name: f.name, status: 'error', error: e.message });
      }
    }

    res.json({
      success: true,
      total: pdfs.length,
      shared: results.filter(r => r.status === 'shared').length,
      alreadyPublic: results.filter(r => r.status === 'already_public').length,
      errors: results.filter(r => r.status === 'error').length,
      results
    });
  } catch (err) {
    console.error('Share folder error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/reupload - duplicate a Google Drive PDF to trigger n8n processing again
app.post('/api/reupload', async (req, res) => {
  try {
    const { fileUrl, invoiceNumber, billType } = req.body;
    if (!fileUrl) {
      return res.status(400).json({ success: false, error: 'No fileUrl provided' });
    }

    const extractFileId = (url) => {
      const match = url.match(/\/file\/d\/([a-zA-Z0-9_-]+)/) || url.match(/[?&]id=([a-zA-Z0-9_-]+)/);
      return match ? match[1] : null;
    };

    const fileId = extractFileId(fileUrl);
    if (!fileId) {
      return res.status(400).json({ success: false, error: 'Invalid Google Drive URL' });
    }

    const drive = google.drive({ version: 'v3', auth: oauth2Client });
    
    console.log(`Reprocessing Drive file ID: ${fileId}`);
    const metadata = await drive.files.get({ fileId, fields: 'name' });
    const originalName = metadata.data.name;

    const copyRes = await drive.files.copy({
      fileId: fileId,
      requestBody: {
        name: originalName,
        parents: [DRIVE_FOLDER_ID]
      },
      fields: 'id, name, webViewLink'
    });

    await drive.permissions.create({
      fileId: copyRes.data.id,
      requestBody: { role: 'reader', type: 'anyone' }
    });

    console.log(`Re-upload copy completed: ${copyRes.data.name} (${copyRes.data.id})`);
    
    res.json({
      success: true,
      fileId: copyRes.data.id,
      fileUrl: copyRes.data.webViewLink,
      filename: copyRes.data.name,
      invoiceNumber
    });
  } catch (err) {
    console.error('Re-upload error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});


// ---------- Google Sheets Write-Back Row Deletion ----------
async function deleteRowsFromSheet(sheetName, conditions) {
  try {
    console.log(`Sending delete request to Google Apps Script for ${sheetName}:`, conditions);
    const response = await fetch(DELETE_SCRIPT_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ sheet: sheetName, conditions }),
      redirect: 'follow'
    });
    
    const result = await response.json();
    console.log(`Apps Script response for ${sheetName}:`, result);
    
    if (result.success || result.status === 'success') {
      return true;
    }
    return false;
  } catch (e) {
    const causeMsg = e.cause ? ` (${e.cause.code || e.cause.message || e.cause})` : '';
    console.error(`Delete request error: ${e.message}${causeMsg}`);
    return false;
  }
}

app.post('/api/delete-invoice', async (req, res) => {
  try {
    const { invoice_number, lorry_vehicle_no, bill_freight_val } = req.body;
    console.log(`\nDeleting specific invoice record: ${invoice_number} | ${lorry_vehicle_no} | ${bill_freight_val}`);
    
    // 1. Delete matching shipment row in Invoice_Items
    const deletedInvoices = await deleteRowsFromSheet('Invoice_Items', {
      party_inv_no: invoice_number,
      lorry_vehicle_no: lorry_vehicle_no || '',
      bill_freight_val: bill_freight_val ? String(bill_freight_val) : ''
    });
    
    // 2. Delete matching purchase row in Purchase_data
    const deletedPurchases = await deleteRowsFromSheet('Purchase_data', {
      party_inv_no: invoice_number,
      bill_freight_val: bill_freight_val ? String(bill_freight_val) : ''
    });
    
    if (deletedInvoices || deletedPurchases) {
      console.log('Clearing data cache due to delete-invoice success');
      dataCache = null;
      warmCacheBackground();
      res.json({
        success: true,
        message: `Deleted matching rows from Google Sheets.`,
        deletedInvoices,
        deletedPurchases
      });
    } else {
      res.status(400).json({
        success: false,
        error: `Google Sheets deletion failed (No matching row found in sheet).`,
        deletedInvoices,
        deletedPurchases
      });
    }
  } catch (err) {
    console.error('Delete error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// ---------- N8N Webhook Alerts / Notifications ----------
let latestNotification = null;

// POST /agentError
app.post('/agentError', (req, res) => {
  latestNotification = {
    id: Date.now() + Math.random().toString(36).substr(2, 5),
    type: 'error',
    endpoint: '/agentError',
    message: 'Please Connect to the Developer API Key not Working',
    timestamp: Date.now()
  };
  console.log('Received agentError hook:', latestNotification);
  warmCacheBackground();
  res.json({ success: true, notification: latestNotification });
});

// POST /notfound
app.post('/notfound', (req, res) => {
  latestNotification = {
    id: Date.now() + Math.random().toString(36).substr(2, 5),
    type: 'warning',
    endpoint: '/notfound',
    message: 'Bill not found or missing records in ERP.',
    timestamp: Date.now()
  };
  console.log('Received notfound hook:', latestNotification);
  warmCacheBackground();
  res.json({ success: true, notification: latestNotification });
});

// POST /excutedSucess
app.post('/excutedSucess', (req, res) => {
  latestNotification = {
    id: Date.now() + Math.random().toString(36).substr(2, 5),
    type: 'success',
    endpoint: '/excutedSucess',
    message: 'Check the Bill, booking is complete.',
    timestamp: Date.now()
  };
  console.log('Received excutedSucess hook:', latestNotification);
  warmCacheBackground(); // Immediately sync new data to MySQL
  res.json({ success: true, notification: latestNotification });
});

// POST /executedSuccess (spelling fallback)
app.post('/executedSuccess', (req, res) => {
  latestNotification = {
    id: Date.now() + Math.random().toString(36).substr(2, 5),
    type: 'success',
    endpoint: '/executedSuccess',
    message: 'Check the Bill, booking is complete.',
    timestamp: Date.now()
  };
  console.log('Received executedSuccess hook:', latestNotification);
  warmCacheBackground(); // Immediately sync new data to MySQL
  res.json({ success: true, notification: latestNotification });
});

// GET /api/agent-notification
app.get('/api/agent-notification', (req, res) => {
  res.json({ success: true, notification: latestNotification });
});


// ---------- Invoice pipeline (replaces the n8n workflow; see server/pipeline/service.js) ----------
const PIPELINE_NOTIFICATIONS = {
  excutedSucess: { type: 'success', endpoint: '/excutedSucess', message: 'Check the Bill, booking is complete.' },
  notfound: { type: 'warning', endpoint: '/notfound', message: 'Bill not found or missing records in ERP.' },
  agentError: { type: 'error', endpoint: '/agentError', message: 'Please Connect to the Developer API Key not Working' }
};
function setPipelineNotification(kind, billNo) {
  const n = PIPELINE_NOTIFICATIONS[kind];
  if (!n) return;
  latestNotification = {
    id: Date.now() + Math.random().toString(36).substr(2, 5), ...n, timestamp: Date.now(),
    ...(billNo ? { bill: billNo, message: `${billNo}: ${n.message}` } : {})
  };
  console.log(`[pipeline] notification ${kind}`);
}

app.get('/api/pipeline/status', async (req, res) => {
  try { res.json({ success: true, ...(await pipelineStatus()) }); } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});
app.get('/api/pipeline/runs', async (req, res) => {
  try { res.json({ success: true, runs: await listPipelineRuns(Math.min(500, Number(req.query.limit) || 50)) }); } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});
app.get('/api/pipeline/runs/:fileId', async (req, res) => {
  try { res.json({ success: true, run: await getPipelineRun(req.params.fileId) }); } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});
// POST /api/pipeline/process/:fileId?force=1 — (re)process one Drive PDF
app.post('/api/pipeline/process/:fileId', (req, res) => {
  try {
    const queued = enqueuePipeline(req.params.fileId, 'manual', { force: req.query.force === '1' || req.body?.force === true });
    res.json({ success: true, queued });
  } catch (e) { res.status(400).json({ success: false, error: e.message }); }
});

// Warm cache background runner with checksum diffing (eliminates redundant MySQL table drops & writes)
let lastDataChecksum = null;

async function warmCacheBackground(force = false) {
  if (activeFetchPromise) {
    console.log('Cache check already in progress, skipping background trigger.');
    return;
  }
  console.log('Background cache check started...');
  try {
    activeFetchPromise = fetchFreshData();
    const rawText = await activeFetchPromise;
    activeFetchPromise = null;

    const currentChecksum = crypto.createHash('md5').update(rawText).digest('hex');
    if (!force && lastDataChecksum && currentChecksum === lastDataChecksum) {
      dbTracker.recordSkippedSync();
      console.log(`⚡ Google Sheets data unchanged (checksum: ${currentChecksum.slice(0, 8)}). Skipped redundant MySQL sync.`);
      return;
    }

    lastDataChecksum = currentChecksum;
    dbTracker.recordExecutedSync();
    
    // Invalidate schema cache so new columns are detected
    Object.keys(schemaColumnsCache).forEach(k => delete schemaColumnsCache[k]);

    const fullData = JSON.parse(rawText);
    await syncSheetsToMySQL(fullData);
    localDbMemoryCache = null; // Invalidate memory cache on fresh sync
    console.log('Successfully synchronized fresh Google Sheets data into MySQL.');
  } catch (err) {
    activeFetchPromise = null;
    const causeMsg = err.cause ? ` (${err.cause.code || err.cause.message || err.cause})` : '';
    console.warn(`Background cache check failed: ${err.message}${causeMsg}`);
  }
}

// Sync Sheets -> MySQL and resolve once rows appended *before this call* are in MySQL.
// A sync already running may have read the sheet before the append, so callers wait for
// a fresh one; callers arriving while one is queued share it.
let dashboardSyncRunning = null;
let dashboardSyncQueued = null;
function syncDashboardNow() {
  const start = () => {
    const p = (async () => {
      while (activeFetchPromise) { try { await activeFetchPromise; } catch (e) {} }
      await warmCacheBackground(true);
    })().finally(() => { if (dashboardSyncRunning === p) dashboardSyncRunning = null; });
    dashboardSyncRunning = p;
    return p;
  };
  if (dashboardSyncQueued) return dashboardSyncQueued;
  if (!dashboardSyncRunning) return start();
  dashboardSyncQueued = dashboardSyncRunning.catch(() => {}).then(() => { dashboardSyncQueued = null; return start(); });
  return dashboardSyncQueued;
}

initPipeline({
  auth: oauth2Client,
  folderId: DRIVE_FOLDER_ID,
  notify: setPipelineNotification,
  onDataChanged: () => syncDashboardNow()
});

// ---------- ERP master data load (replaces the n8n workflow "Invoice Loading erp to db") ----------
// Sheets (FO ENGINE, GRN, SALES_REG_DATA, Purchase_invoice_data, Tranporter Master) -> ERP MySQL.
// POST /api/erp/load            load every table (?tables=grn_data,fo_engine for some; ?dryRun=1 to only validate)
// GET  /api/erp/load/status     running flag + last result
// ERP_LOAD_INTERVAL_HOURS=N     also load automatically every N hours (off when unset)
app.post('/api/erp/load', (req, res) => {
  const tables = req.query.tables ? String(req.query.tables).split(',').map(t => t.trim()).filter(Boolean) : undefined;
  const unknown = (tables || []).filter(t => !ERP_TABLES.some(d => d.table === t));
  if (unknown.length) return res.status(400).json({ success: false, error: `Unknown table(s): ${unknown.join(', ')}` });
  if (erpLoadStatus().running) return res.status(409).json({ success: false, error: 'An ERP load is already running' });
  const apply = !(req.query.dryRun === '1' || req.query.dryRun === 'true');
  loadErpData({ auth: oauth2Client, tables, apply, force: req.query.force === '1' }).catch(e => console.error('[erp-load]', e.message));
  res.status(202).json({ success: true, started: true, apply, tables: tables || ERP_TABLES.map(d => d.table) });
});
app.get('/api/erp/load/status', (req, res) => res.json({ success: true, ...erpLoadStatus() }));

const ERP_LOAD_HOURS = Number(process.env.ERP_LOAD_INTERVAL_HOURS || 0);
if (ERP_LOAD_HOURS > 0 && process.env.ERP_MYSQL_HOST) {
  setInterval(() => {
    loadErpData({ auth: oauth2Client }).catch(e => console.error('[erp-load]', e.message));
  }, Math.max(1, ERP_LOAD_HOURS) * 3600 * 1000);
  console.log(`[erp-load] automatic load every ${ERP_LOAD_HOURS}h`);
}

// Start cache warming immediately on start-up
warmCacheBackground(true);

// Lazy background fallback check every 15 minutes (with checksum verification to prevent wasted DB writes)
setInterval(() => warmCacheBackground(false), 15 * 60 * 1000);

if (process.env.NODE_ENV !== 'production' || !process.env.VERCEL) {
  app.listen(PORT, () => {
    console.log(`\n  Invoice Dashboard Server`);
    console.log(`  ─────────────────────`);
    console.log(`  Data API:   http://localhost:${PORT}/api/data`);
    console.log(`  Upload API: http://localhost:${PORT}/upload`);
    console.log(`  Port:       ${PORT}`);
    console.log(`  Apps Script URL:   ${APPS_SCRIPT_URL}`);
    console.log(`  Delete Script URL: ${DELETE_SCRIPT_URL}\n`);
  });
}

export default app;
