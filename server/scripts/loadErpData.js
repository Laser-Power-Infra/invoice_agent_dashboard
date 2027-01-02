// Load the ERP master sheets into the ERP MySQL tables (see pipeline/erpLoad.js).
//
//   node scripts/loadErpData.js                     dry run: read + validate, no DB writes
//   node scripts/loadErpData.js --apply             load every table
//   node scripts/loadErpData.js --apply grn_data    load only the named table(s)
//   add --force to replace a table even when the sheet yields < 50% of its live rows
import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { google } from 'googleapis';
import { loadErpData, TABLES } from '../pipeline/erpLoad.js';

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (envKey, file) => JSON.parse(process.env[envKey] || fs.readFileSync(path.join(dir, file), 'utf8'));
const cred = read('GOOGLE_CREDENTIALS', 'credentials.json');
const token = read('GOOGLE_TOKEN', 'token.json');
const c = cred.installed || cred.web;
const auth = new google.auth.OAuth2(c.client_id, c.client_secret, c.redirect_uris[0]);
auth.setCredentials(token);

const args = process.argv.slice(2);
const apply = args.includes('--apply');
const force = args.includes('--force');
const names = args.filter(a => !a.startsWith('--'));
const unknown = names.filter(n => !TABLES.some(t => t.table === n));
if (unknown.length) { console.error(`Unknown table(s): ${unknown.join(', ')}`); process.exit(1); }

const result = await loadErpData({ auth, tables: names.length ? names : undefined, apply, force });
console.log(`FY cutoff: rows dated before ${result.cutoff} are skipped`);
if (!apply) console.log('Dry run only. Re-run with --apply to load.');
process.exit(result.results.some(r => r.error) ? 1 : 0);
