// Appends rows to the n8n spreadsheet the way the n8n Google Sheets "append" node does:
// columns are matched to the sheet's header row by name, values entered as USER_ENTERED.
import { google } from 'googleapis';
import { SPREADSHEET_ID } from './sheetRows.js';

const headerCache = {};

export async function canWriteSheets(auth) {
  try {
    const t = await auth.getAccessToken();
    const info = await auth.getTokenInfo(t.token || t);
    return (info.scopes || []).some(s => s === 'https://www.googleapis.com/auth/spreadsheets' || s === 'https://www.googleapis.com/auth/drive');
  } catch { return false; }
}

async function headers(sheets, sheet) {
  if (!headerCache[sheet]) {
    const r = await sheets.spreadsheets.values.get({ spreadsheetId: SPREADSHEET_ID, range: `'${sheet}'!1:1` });
    headerCache[sheet] = (r.data.values && r.data.values[0]) || [];
  }
  return headerCache[sheet];
}

export async function appendRow(auth, sheet, row) {
  const sheets = google.sheets({ version: 'v4', auth });
  const head = await headers(sheets, sheet);
  if (!head.length) throw new Error(`Sheet "${sheet}" has no header row`);
  const byTrim = Object.fromEntries(Object.entries(row).map(([k, v]) => [k.trim(), v]));
  const values = head.map(h => {
    const v = h in row ? row[h] : byTrim[h.trim()];
    return v === undefined || v === null ? '' : v;
  });
  await sheets.spreadsheets.values.append({
    spreadsheetId: SPREADSHEET_ID, range: `'${sheet}'!A1`, valueInputOption: 'USER_ENTERED', insertDataOption: 'INSERT_ROWS',
    requestBody: { values: [values] }
  });
}
