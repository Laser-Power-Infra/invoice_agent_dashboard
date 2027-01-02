// One-time repair for the `Item Details` / `Invoice Details` `array` column.
// Older record updates nested the previous JSON under an `array` key on every
// edit, so some rows grew to several MB and the dashboard load took ~16s.
// This drops the nested copy (the dashboard only reads the top-level fields).
//
//   node scripts/cleanArrayColumn.js          dry run: report only
//   node scripts/cleanArrayColumn.js --apply  back up the column, then clean it
//
// The backup goes to table `array_backup_<yyyymmddhhmm>` (id, tbl, array).
import 'dotenv/config';
import mysql from 'mysql2/promise';

const APPLY = process.argv.includes('--apply');
const TABLES = ['Item Details', 'Invoice Details'];

function stripNested(raw) {
  if (!raw || typeof raw !== 'string' || raw.indexOf('"array"') === -1) return null;
  let obj;
  try { obj = JSON.parse(raw); } catch (e) { return null; }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj) || !('array' in obj)) return null;
  delete obj.array;
  return JSON.stringify(obj);
}

const conn = await mysql.createConnection({
  host: process.env.MYSQL_HOST || 'localhost',
  port: parseInt(process.env.MYSQL_PORT || '3306', 10),
  user: process.env.MYSQL_USER || 'root',
  password: process.env.MYSQL_PASSWORD,
  database: process.env.MYSQL_DATABASE || 'invoice_db'
});

const stamp = new Date().toISOString().replace(/\D/g, '').slice(0, 12);
const backupTable = `array_backup_${stamp}`;
let backupReady = false;

for (const table of TABLES) {
  const [cols] = await conn.query(`SHOW COLUMNS FROM \`${table}\``);
  if (!cols.some(c => c.Field === 'array') || !cols.some(c => c.Field === 'id')) {
    console.log(`${table}: no array/id column, skipped`);
    continue;
  }
  const [rows] = await conn.query(`SELECT id, \`array\` FROM \`${table}\``);
  const fixes = [];
  let before = 0, after = 0;
  for (const row of rows) {
    const len = (row.array || '').length;
    before += len;
    const cleaned = stripNested(row.array);
    if (cleaned === null) { after += len; continue; }
    after += cleaned.length;
    fixes.push({ id: row.id, raw: row.array, cleaned });
  }
  console.log(`${table}: ${rows.length} rows, ${fixes.length} nested, ${(before / 1e6).toFixed(1)} MB -> ${(after / 1e6).toFixed(1)} MB`);
  if (!APPLY || fixes.length === 0) continue;

  if (!backupReady) {
    await conn.query(`CREATE TABLE \`${backupTable}\` (id INT, tbl VARCHAR(64), \`array\` LONGTEXT)`);
    backupReady = true;
  }
  for (const f of fixes) {
    await conn.query(`INSERT INTO \`${backupTable}\` (id, tbl, \`array\`) VALUES (?, ?, ?)`, [f.id, table, f.raw]);
    await conn.query(`UPDATE \`${table}\` SET \`array\` = ? WHERE id = ?`, [f.cleaned, f.id]);
  }
  console.log(`${table}: cleaned ${fixes.length} rows (backup in ${backupTable})`);
}

if (!APPLY) console.log('Dry run only. Re-run with --apply to back up and clean.');
await conn.end();
