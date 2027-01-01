// Layout-free (template-free) extraction. No AI.
// Header fields are found by label synonyms + value formats. Consignment rows are found
// by ERP guidance: every ERP row (sale bill / voucher, vehicle, LR) for the FO printed in
// the PDF is searched for in the OCR text; a row is taken only when the bill itself shows
// at least two of its identifiers. Amounts and dates are always read from the bill text.
import { fullText, fixNums, AMOUNT_RE, amountInWords, hasRcmStatement, gstAmounts, findGstins, tok } from './common.js';
import { normDate, normGSTIN, normPAN, normLaserCode, normVehicle, toNumber, wordsToNumber, isLaserGstinOrPan, LASER_PAN } from './repair.js';
import { gstinChecksumOk } from './checks.js';
import { erpCandidates, partyByGstin, confusableOneEdit, lookupParty } from './erp.js';

export const id = 'generic';
const dateIn = t => {
  const m = String(t).match(/\b\d{1,2}\s*[/.-]\s*\d{1,2}\s*[/.-]\s*\d{2,4}\b|\b\d{1,2}\s*-?\s*(?:JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)[A-Z]*\s*-?\s*\d{2,4}\b/i);
  return m ? normDate(m[0].replace(/(\d)([A-Za-z])/, '$1 $2').replace(/([A-Za-z])(\d)/, '$1 $2')) : null;
};
const C = v => String(v || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const C0 = v => C(v).replace(/O/g, '0').replace(/I/g, '1');          // code compare form (ERP/n8n use the same)

// wider look-alike groups, used only for a vehicle on a row that two other identifiers already confirm
const LOOK = ['0ODQU', '1ILJT|', '2Z', '5S', '8BE', '6G', 'YVX', 'MNH', 'FP', 'CG', 'KX', 'AH4'];
const lookAlike = (a, b) => a === b || LOOK.some(g => g.includes(a) && g.includes(b));
function nearVehicle(win, v) {
  if (win.length !== v.length) return false;
  let d = 0;
  for (let i = 0; i < v.length; i++) if (win[i] !== v[i]) { if (!lookAlike(win[i], v[i])) return false; d++; }
  return d <= 2;
}

// where does value v occur in the lines? returns [{line, exact}]
function findIn(lines, v, { mode }) {
  const out = [];
  const val = mode === 'code' ? C0(v) : C(v);
  if (val.length < 3) return out;
  lines.forEach((l, i) => {
    const raw = l.text.toUpperCase();
    if (mode === 'lr') {
      // LR: whole token match (short numbers would otherwise hit phone numbers); the numeric
      // tail may be printed with/without prefix or leading zeros ("1518" = "KOL/01518")
      const tail = x => (String(x).match(/(\d+)\D*$/) || [])[1]?.replace(/^0+/, '') || '';
      const vt = tail(v);
      for (const t of raw.split(/[^A-Z0-9/]+/).filter(Boolean)) {
        if (C(t) === val || (vt.length >= 3 && /\d/.test(t) && tail(t) === vt && !/^[A-Z]{2}\d{1,2}[A-Z]{0,3}\d{4}$/.test(C(t)))) { out.push({ line: i, exact: true, token: t.replace(/^\W+|\W+$/g, '') }); return; }
      }
      if (val.length >= 6 && C(raw).includes(val)) out.push({ line: i, exact: true, token: v });
      return;
    }
    const s = mode === 'code' ? C0(raw) : C(raw);
    if (s.includes(val)) { out.push({ line: i, exact: true }); return; }
    for (const len of [val.length, val.length - 1, val.length + 1]) {
      for (let k = 0; k + len <= s.length; k++) {
        const w = s.slice(k, k + len);
        if (confusableOneEdit(w, val) || (mode === 'vehicle-loose' && nearVehicle(w, val))) { out.push({ line: i, exact: false }); return; }
      }
    }
  });
  return out;
}
// numeric part of a code printed alone ("LP26Y-03696 , 03697" / "YOURINV NO. 3510")
function findSuffix(lines, code) {
  const num = String(code).split('-').pop().replace(/\D/g, '');
  if (num.length < 3) return [];
  const bare = num.replace(/^0+/, '');
  const re = new RegExp(`(^|[^0-9])0*${bare}([^0-9]|$)`);
  return lines.map((l, i) => (bare.length >= 3 && re.test(l.text) ? { line: i } : null)).filter(Boolean);
}
const INT_COMMA = /(?<![\d.,])\d{1,3}(?:,\d{2,3})+(?![\d.,]|\.\d)/g;
const lineAmounts = t => {
  const f = fixNums(t);
  const hits = [...f.matchAll(AMOUNT_RE), ...f.matchAll(INT_COMMA)].map(m => ({ i: m.index, v: toNumber(m[1] ?? m[0]) }));
  // garbled paisa ("33500.§"), only when nothing cleaner is on the line; never inside an identifier
  if (!hits.length) for (const m of f.matchAll(/(?<![\w.,\/-])(\d{3,7})\s*\.\s*(?=[^\d\s\w]|$)/g)) hits.push({ i: m.index, v: Number(m[1]) });
  return hits.sort((x, y) => x.i - y.i).map(h => h.v).filter(n => n !== null && n >= 50);
};

// ---------- header ----------
function headerFields(lines, text) {
  const h = {};
  // invoice number: "Bill No" first, then "Invoice No"; value must hold a digit, not be a LASER code
  for (const lab of [/\bBill\s*No\.?\s*[:.\-]?\s*(.+)$/i, /\b(?:Invoice|Inv)\s*No\.?\s*[:.\-]?\s*(.+)$/i]) {
    for (let i = 0; i < lines.length && !h.invoice_number; i++) {
      const t = lines[i].text;
      const m = t.match(lab);
      if (!m || /\b(your|party'?s|challan)\b[^:]{0,12}$/i.test(t.slice(0, m.index + 4))) continue;
      const v = m[1].replace(/\s*([/\-])\s*/g, '$1').trim().split(/\s+/)[0].replace(/[.,;:_|]+$/, '');
      if (!/\d/.test(v) || v.length < 3 || normLaserCode(v) || /^\d{1,2}[./-]\d{1,2}[./-]\d{2,4}$/.test(v)) continue;
      h.invoice_number = v.replace(/(\d{2})-(\d)[Y7T]$/, (m0, a, b) => `${a}-${b}${(Number(a) + 1) % 10}`); h._invLine = i;
    }
    if (h.invoice_number) break;
  }
  // invoice date: a "Date/Dated/Dt" label near the invoice number (not Ref/Challan/Order dates)
  const from = Math.max(0, (h._invLine ?? 0) - 3), to = Math.min(lines.length, (h._invLine ?? 8) + 4);
  for (let i = from; i < to && !h.invoice_date; i++) {
    const t = lines[i].text;
    for (const m of t.matchAll(/(?:Bill|Invoice)?\s*(?:Date|Dated|Dt)\.?\s*[:.\-]*\s*([0-9]{1,2}\s*[./\- ]\s*(?:[0-9]{1,2}|[A-Za-z]{3,9})\s*[./\- ,]\s*[0-9]{2,4})/gi)) {
      const before = t.slice(Math.max(0, m.index - 14), m.index);
      if (/(Ref|Challan|Order|C\/N|Note|LR)\W*$/i.test(before)) continue;
      const d = normDate(m[1]); if (d) { h.invoice_date = d; break; }
    }
  }
  // transporter GSTIN: checksum-valid, not LASER; a printed PAN repairs it
  const panM = text.toUpperCase().match(/PAN\s*(?:NO\.?)?\s*[:\-]?\s*([A-Z0-9]{10})\b/g) || [];
  const pans = panM.map(s => normPAN(s.replace(/^PAN\s*(NO\.?)?\s*[:\-]?\s*/i, ''))).filter(p => p && p !== LASER_PAN);
  const cands = [];
  for (const l of lines) for (const m of l.text.toUpperCase().matchAll(/\b[0-9OI]{2}\s?[A-Z0-9]{5}\s?[A-Z0-9]{4}\s?[A-Z0-9]\s?[A-Z0-9]{1,2}\s?[A-Z0-9]{1,2}\b/g)) cands.push(m[0]);
  for (const r of findGstins(text)) cands.push(r);
  for (const c0 of [...cands]) {
    const z = c0.replace(/\s/g, '');
    if (z.length === 16) for (let k = 11; k < 16; k++) cands.push(z.slice(0, k) + z.slice(k + 1));
  }
  for (const c of cands) {
    if (isLaserGstinOrPan(c)) continue;
    for (const p of [pans[0] || null, null]) {
      const g = normGSTIN(c.replace(/\s/g, ''), p);
      if (g && !isLaserGstinOrPan(g) && gstinChecksumOk(g)) { h.transporter_gstin = g; break; }
    }
    if (h.transporter_gstin) break;
  }
  h.pan_number = pans[0] || (h.transporter_gstin ? h.transporter_gstin.slice(2, 12) : null);
  // transporter name from the signature block "For XYZ LTD"
  const sig = text.match(/\bFOR\s+([A-Z][A-Z0-9 .&,'-]{3,60}?(?:LIMITED|LTD\.?|LLP|CORPORATIO\w*|LOGISTI\w*|CARRIERS?|TRANSPORT\w*|CARGO|EXPRESS|PVT\.?\s*LTD\.?))/i);
  h._sigName = sig ? sig[1].replace(/\s+/g, ' ').trim() : null;
  const buyer = lines.find(l => /LASER\s*POWER/i.test(l.text));
  h.buyer_name = buyer ? buyer.text.slice(buyer.text.search(/LASER\s*POWER/i)) : null;
  const sac = text.match(/\b(99[0-9]{4})\b/);
  h.sac_printed = sac ? sac[1] : null;
  return h;
}

function totals(lines, text) {
  const t = {};
  const words = amountInWords({ lines }) || (() => {
    const m = text.match(/RUPEES\s+([A-Z ,-]+?)\s+ONLY/i); return m ? { text: m[0], value: wordsToNumber(m[1]) } : null;
  })();
  t.words = words;
  const labelAmt = re => { for (const l of lines) if (re.test(l.text)) { const a = lineAmounts(l.text.slice(l.text.search(re))); if (a.length) return a[a.length - 1]; } return null; };
  const printed = [/GRAND\s*TOTAL/i, /Net\s*Bill\s*Amount/i, /Total\s*Bill\s*Amount/i, /Total\s*Value\s*\(?NET/i, /Net\s*(?:Payable|Amount)/i, /Bill\s*Amount/i, /Total\s*Amount/i, /\bTotal\b/i]
    .map(labelAmt).filter(v => v !== null);
  const W = words?.value ?? null;
  const allAmts = lines.flatMap(l => lineAmounts(l.text));
  const intComma = W ? new RegExp(`(^|[^0-9,])${W.toLocaleString('en-IN').replace(/,/g, ',?')}([^0-9]|$)`) : null;
  if (W && (printed.includes(W) || allAmts.includes(W) || (intComma && intComma.test(text)))) t.net_payable = W;
  else if (!W && printed.length) t.net_payable = printed[0];
  else t.net_payable = null;
  t.st_charges = labelAmt(/S\.?\s*T\.?\s*CHARGES|STATISTICAL\s*CHARGES|ST\.\s*CHARGES/i);
  if (t.st_charges === null) {
    const l = lines.find(x => /S\.?\s*T\.?\s*CHARGES|STATISTICAL\s*CHARGES/i.test(x.text));
    const m = l && l.text.match(/CHARGES\D{0,6}(\d{1,4})(?:\s*\.\s*\S{0,2})?\s*\W*$/i);
    if (m) t.st_charges = Number(m[1]);
  }
  const ro = lines.find(l => /Round(?:ed)?\s*-?\s*Off/i.test(l.text));
  t.round_off = ro ? (() => { const m = fixNums(ro.text).match(/(-?)\s*(\d+\.\d{2})(?!\d)\s*$/) || fixNums(ro.text).match(/(-?)\s*(\d+\.\d{2})(?!\d)/); return m ? Number(m[1] + m[2]) : 0; })() : 0;
  return t;
}

// ---------- rows (ERP guided) ----------
// srcs: one line list per OCR pass (psm6 / psm4 / psm11). Evidence is pooled over passes;
// amounts and dates are read inside the single pass that shows the row best.
function matchRows(srcs, cands) {
  const rows = [];
  for (const e of cands) {
    const per = srcs.map(lines => {
      const code = findIn(lines, e.code, { mode: 'code' });
      const suf = code.length ? [] : findSuffix(lines, e.code);
      const lr = e.lr_no ? findIn(lines, e.lr_no, { mode: 'lr' }) : [];
      const veh = e.vehicle_no ? findIn(lines, e.vehicle_no, { mode: 'vehicle' }) : [];
      return { code, suf, lr, veh };
    });
    const any = k => per.some(p => p[k].length);
    const codeOk = any('code'), sufOk = !codeOk && any('suf'), lrOk = any('lr');
    let vehOk = any('veh');
    const score = (codeOk ? 2 : sufOk ? 1 : 0) + (lrOk ? 1 : 0);
    if (!vehOk && score >= 3 && e.vehicle_no) {
      // code + LR confirm the row: accept a vehicle with up to 2 look-alike chars next to the row
      per.forEach((p, si) => {
        const rl = new Set([...p.code, ...p.lr].map(h => h.line));
        const loose = findIn(srcs[si], e.vehicle_no, { mode: 'vehicle-loose' }).filter(h => rl.has(h.line) || rl.has(h.line - 1) || rl.has(h.line + 1));
        if (loose.length) { p.veh = loose; vehOk = true; }
      });
    }
    if (score + (vehOk ? 2 : 0) < 3) continue;
    // best pass = most identifier types seen in it
    let si = 0, bestN = -1;
    per.forEach((p, i) => { const n = ['code', 'suf', 'lr', 'veh'].filter(k => p[k].length).length; if (n > bestN) { bestN = n; si = i; } });
    const p = per[si];
    const anchor = (p.code[0] || p.lr[0] || p.suf[0] || p.veh[0]).line;
    const lrTok = per.flatMap(x => x.lr).find(h => h.token)?.token;
    rows.push({ e, si, anchor, lines: new Set([...p.code, ...p.suf, ...p.lr, ...p.veh].map(h => h.line)), codeOk: codeOk || sufOk, vehOk, lrOk, lrToken: lrTok });
  }
  rows.sort((a, b) => a.si - b.si || a.anchor - b.anchor);
  return rows;
}

function rowAmountsAndDates(srcs, rows) {
  const allDates = srcs.flat().flatMap(l => [...l.text.matchAll(/\d{1,2}\s*[/.-]?\s*(?:\d{1,2}|[A-Za-z]{3,9})\s*[/.-]?\s*\d{2,4}/g)].map(m => dateIn(m[0]))).filter(Boolean);
  rows.forEach(r => {
    const lines = srcs[r.si];
    const next = rows.filter(x => x.si === r.si && x.anchor > r.anchor).map(x => x.anchor).sort((a, b) => a - b)[0] ?? Infinity;
    let amt = null;
    for (let i = r.anchor; i < Math.min(lines.length, r.anchor + 5, next); i++) {
      if (i > r.anchor && /TOTAL|RUPEES|WORDS|CHARGES|GST/i.test(lines[i].text)) break;
      const a = lineAmounts(lines[i].text);
      if (a.length) { amt = a[a.length - 1]; break; }
    }
    if (amt === null && /(?:^|[\s|])0\s*\.\s*(?:00|0|[^\d\s\w])?\W*$/.test(lines[r.anchor].text)) amt = 0;
    r.freight = amt; r.shared = false;
    let d = null;
    for (const i of [r.anchor, ...r.lines]) { d = dateIn(lines[i].text); if (d) break; }
    const erpD = r.e.lr_date ? normDate(new Date(r.e.lr_date).toISOString().slice(0, 10).split('-').reverse().join('-')) : null;
    if (!d && erpD && allDates.includes(erpD)) d = erpD;
    r.date = d;
  });
  const byAnchor = {};
  rows.forEach(r => (byAnchor[r.si + ':' + r.anchor] ||= []).push(r));
  for (const grp of Object.values(byAnchor)) if (grp.length > 1) grp.slice(1).forEach(r => { r.freight = null; r.shared = true; });
}

export async function extractGeneric(billPages, fo, allPagesText, { altSources = [] } = {}) {
  const sources = [billPages, ...altSources];
  const text0 = billPages.map(fullText).join('\n');
  const fos = [...new Set([fo?.fo_no, ...allPagesText.split('\n').map(tok.fo)].filter(Boolean))];
  const codesInText = [];
  for (const l of allPagesText.split('\n')) for (const m of l.toUpperCase().matchAll(/\b(?:INV-)?L[A-Z0-9|]{4,6}-?[0-9OISB]{3,5}\b/g)) { const c = normLaserCode(m[0]); if (c) codesInText.push(c); }
  const seen = new Set();
  const cands = (await erpCandidates({ fos, codes: codesInText })).filter(e => { const k = [e.src, C0(e.code), C(e.vehicle_no), C(e.lr_no)].join('|'); if (seen.has(k)) return false; seen.add(k); return true; });

  const srcs = sources.map(pages => pages.flatMap(p => p.lines));
  const rows = matchRows(srcs, cands);
  rowAmountsAndDates(srcs, rows);
  const lines = srcs.flat();
  const text = lines.map(l => l.text).join('\n');
  const hdr = headerFields(billPages.flatMap(p => p.lines), text0);
  if (!hdr.invoice_number || !hdr.invoice_date) { const h2 = headerFields(lines, text); hdr.invoice_number ||= h2.invoice_number; hdr.invoice_date ||= h2.invoice_date; }
  let tot = totals(billPages.flatMap(p => p.lines), text0);
  if (tot.net_payable === null) tot = totals(lines, text);
  const moneyish = /\d{2,}\s*\.\s*(\d{2}(?![\d.])|[^\d\s\w]|$)/;
  const rowLinesClean = rows.every(r => [...r.lines].every(i => !moneyish.test(srcs[r.si][i].text)));
  if (rows.length && rowLinesClean && rows.every(r => r.freight === null) && tot.net_payable !== null) {
    rows.forEach((r, k) => { r.freight = k === 0 ? +(tot.net_payable - (tot.st_charges || 0) - (tot.round_off || 0)).toFixed(2) : null; r.shared = k > 0; });
  }
  // W confirmed by rows: words value = row sum + ST + round-off
  if (tot.net_payable === null && tot.words?.value && rows.length && rows.every(r => r.freight !== null || r.shared)) {
    const sum = rows.reduce((a, r) => a + (r.freight || 0), 0) + (tot.st_charges || 0) + (tot.round_off || 0);
    if (Math.abs(sum - tot.words.value) < 1) tot.net_payable = tot.words.value;
  }
  let party = await partyByGstin(hdr.transporter_gstin);
  if (!party) { const nm = fo?.fo_transporter || hdr._sigName; if (nm) party = await lookupParty(nm).catch(() => null); }
  const gst = gstAmounts({ lines: billPages.flatMap(p => p.lines) });
  const toPlace = rows.map(r => r.e.to_place).find(p => p && new RegExp(String(p).slice(0, 5), 'i').test(text)) || null;

  const line_items = rows.map(r => ({
    date: r.date, truck_no: r.vehOk ? normVehicle(r.e.vehicle_no) : null,
    fo_no: r.e.freight_order && fos.includes(r.e.freight_order) ? r.e.freight_order : null,
    description: null, lr_no: r.lrOk ? (r.lrToken || r.e.lr_no) : null, type: null, gatepass_no: null,
    our_invoice_number: r.codeOk ? (normLaserCode(r.e.code) || r.e.code) : null,
    freight: r.freight, st_charges: null,
    _shared_amount: r.shared, _source: r.e.src
  }));
  return {
    invoice_number: hdr.invoice_number || null, invoice_date: hdr.invoice_date || null,
    buyer_name: hdr.buyer_name, transporter_name: party?.party_name || fo?.fo_transporter || hdr._sigName || null,
    transporter_gstin: hdr.transporter_gstin || null, pan_number: hdr.pan_number,
    to_place_name: toPlace, address: null, fo_no: fos[0] || null,
    line_items, net_payable: tot.net_payable, words: tot.words,
    bill_freight_val: line_items.some(r => r.freight !== null) ? line_items.reduce((a, r) => a + (r.freight || 0), 0) : null,
    st_charges: tot.st_charges, round_off: tot.round_off || 0,
    rcm_statement: hasRcmStatement(text0), ...gst, sac_printed: hdr.sac_printed,
    _party: party, _erp_candidates: cands.length
  };
}
