// One invoice through the no-AI pipeline: transporter template (if one matches) ->
// layout-free generic extractor -> ERP validation. Only a bill that fails every
// no-AI path is returned with needsAi=true (Gemini fallback).
import { extractFromOcr } from './extract.js';
import { runErp, classify, erpNearMiss } from './erp.js';

const copy = o => JSON.parse(JSON.stringify(o));

export async function processOcr(ocr) {
  const tries = [];
  const attempt = async mode => {
    const r = await extractFromOcr(ocr, { mode });
    const erp = r.data ? await runErp(copy(r.data), { assist: true }) : null;
    let ok = !!(r.complete && erp?.passed);
    let extra = [], crossFail = false;
    if (ok) {
      const data = erp.fixes?.length ? applyFixes(r.data, erp.fixes) : r.data;
      extra = erpCrossCheck(ocr, data, erp);
      if (extra.some(x => x.fail)) { ok = false; crossFail = true; }
      else if (extra.length) { r.data = data; erp.fixes = [...(erp.fixes || []), ...extra.map(x => x.fix)]; }
    }
    tries.push({ method: r.template, complete: r.complete, issues: [...r.issues, ...extra.filter(x => x.fail).map(x => x.fail)], erp_source: erp?.source, erp_failed: erp?.validation?.failed || [] });
    return { r, erp, ok, crossFail };
  };
  const all = [await attempt('auto')];                 // template if known, else generic
  let a = all[0];
  if (!a.ok && a.r.template && a.r.template !== 'generic') {
    const b = await attempt('generic');
    all.push(b);
    if (b.ok) a = b;
  }
  const reason = a.ok ? null : tries.map(t => `${t.method}: ${[...t.issues, ...t.erp_failed.map(f => 'ERP ' + f.check)].join('; ') || 'ERP ' + t.erp_source}`).join(' || ');
  const final = x => (x.erp?.fixes?.length ? applyFixes(x.r.data, x.erp.fixes) : x.r.data);
  if (a.ok) return { data: final(a), method: `RULES:${a.r.template}`, needsAi: false, reason: null, decision: null, erp: a.erp, tries };

  // No clean PASS. Gemini is only worth calling if its reading could change the outcome.
  const d = await decideWithoutAi(ocr, all);
  if (d) return { data: final(d.att), method: `RULES:${d.att.r.template}`, needsAi: false, reason, decision: d.decision, erp: d.att.erp, tries };
  return { data: final(a), method: null, needsAi: true, reason, decision: null, erp: a.erp, tries };
}

// ---- outcomes the AI cannot change
// FO numbers and LASER sale-bill codes in their exact printed formats
const ID_RES = [/\bF[OP]\d{2}[A-Z0-9]-\d{5}\b/g, /\bL[A-Z]\d{2}Y-\d{5}\b/g, /\bWB\d{10}\b/g];
const PLATE = /^[A-Z]{2}\d{1,2}[A-Z]{0,3}\d{4}$/;
function editDistance(a, b) {
  const dp = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) dp[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++)
    dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return dp[a.length][b.length];
}
async function decideWithoutAi(ocr, attempts) {
  // 1) NOT FOUND: the bill's identifiers are printed in exact format, the n8n lookup finds
  //    none of them, and no ERP value is one character away from any of them.
  //    Only the transporter's bill number is needed for the NOT FOUND sheet row.
  const text = ocr.pages.map(p => p.lines.map(l => l.text).join('\n')).join('\n').toUpperCase();
  const ids = new Set(ID_RES.flatMap(re => text.match(re) || []));
  for (const t of attempts) for (const li of t.r.data?.line_items || []) for (const v of [li.our_invoice_number, li.gatepass_no, li.fo_no].flat()) if (v) ids.add(String(v));
  const withBillNo = attempts.find(t => t.r.data?.invoice_number);
  const interlock = [...ids].some(v => /^L[12]/.test(C(v)));
  if (withBillNo && ids.size && !interlock && attempts.every(t => !t.erp || t.erp.source === 'NOT FOUND')) {
    const codes = [...ids].map(C0), fos = codes.filter(v => /^F[0P]/.test(v));
    if ((await classify({ codes, fos, is_interlock: 0, prefer_interlock: 0 })) === 'NOT FOUND' && !(await erpNearMiss([...ids], text)).length) {
      withBillNo.erp = await runErp(copy(withBillNo.r.data));
      if (withBillNo.erp.source === 'NOT FOUND') return { att: withBillNo, decision: `NOT FOUND without AI: ${[...ids].slice(0, 6).join(', ')}${ids.size > 6 ? '…' : ''} not in ERP` };
    }
  }
  // 2) Confirmed mismatch: everything was read and is self-consistent (rows = total = amount in
  //    words, GSTIN checksum, ERP LR cross-check), and the ONLY failures are truck numbers that
  //    are valid plates and differ from the ERP plate in 2+ characters (not an OCR slip).
  //    The n8n validation then gives the same FAIL that Gemini's reading would.
  for (const t of attempts) {
    const failed = t.erp?.validation?.failed || [];
    if (!t.r.complete || !t.erp || t.erp.source === 'NOT FOUND' || !failed.length) continue;
    if (t.crossFail) continue;
    const data = t.erp.fixes?.length ? applyFixes(t.r.data, t.erp.fixes) : copy(t.r.data);
    const extra = erpCrossCheck(ocr, data, t.erp);                  // LR + missing-row checks must pass too
    if (extra.some(x => x.fail)) continue;
    if (extra.length) t.erp.fixes = [...(t.erp.fixes || []), ...extra.map(x => x.fix)];
    const solid = failed.every(f => f.check === 'Vehicle' && PLATE.test(C(f.invoice_data)) && editDistance(C(f.invoice_data), C(f.erp_data)) >= 2);
    if (solid) return { att: t, decision: `ERP mismatch without AI: ${failed.map(f => `truck ${f.invoice_data} vs ERP ${f.erp_data}`).join('; ')}` };
  }
  return null;
}

function applyFixes(data, fixes) {
  const d = copy(data);
  for (const f of fixes) if (d.line_items[f.row - 1]) d.line_items[f.row - 1][f.field] = f.field === 'truck_no' ? String(f.erp).toUpperCase().replace(/[^A-Z0-9]/g, '') : f.erp;
  return d;
}

// ---- extra ERP cross-checks (stricter than n8n, where an LR mismatch is only a warning)
const C = v => String(v || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const C0 = v => C(v).replace(/O/g, '0').replace(/I/g, '1');
// main serial of an LR: "0987/26-27" -> 987, "SGTC/KOL/4424B" -> 4424B, "KOL/01032" -> 1032
const lrCore = v => {
  const s = String(v || '').toUpperCase().replace(/\/\s*\d{2}\s*-\s*\d{2}\s*$/, '');
  const m = s.match(/(\d+[A-Z]?)\W*$/);
  return m ? m[1].replace(/^0+(?=\d)/, '') : C(s);
};
const LOOK = ['01', '8B', '0O', '0D', '1I', '5S', '2Z', '6G'];
function oneConfusable(a, b) {
  if (a.length !== b.length) return false;
  const d = [...a].map((c, i) => [c, b[i]]).filter(([x, y]) => x !== y);
  return d.length === 1 && LOOK.some(p => p.includes(d[0][0]) && p.includes(d[0][1]));
}
function erpCrossCheck(ocr, data, erp) {
  const out = [];
  const rows = erp.erpRows || [];
  const codeCol = erp.source === 'INTERLOCK' ? 'voucher_no' : 'sale_bill_number';
  if (erp.source === 'SALES' || erp.source === 'INTERLOCK') {
    // 1) LR of every row must equal the ERP LR of its sale bill / voucher
    data.line_items.forEach((r, i) => {
      const e = rows.find(x => C0(x[codeCol]) === C0(r.our_invoice_number));
      if (!e || !e.lr_no || !r.lr_no) return;
      const a = lrCore(r.lr_no), b = lrCore(e.lr_no);
      if (a === b) return;
      const bPad = b.padStart(a.length, '0');
      if (oneConfusable(a, bPad)) {
        const fixed = String(r.lr_no).replace(new RegExp(a.replace(/^0*/, '0*') + '(?=\\W*(\\/\\s*\\d{2}\\s*-\\s*\\d{2})?\\s*$)'), bPad);
        out.push({ fix: { row: i + 1, field: 'lr_no', ocr: r.lr_no, erp: fixed } });
        r.lr_no = fixed;
      } else out.push({ fail: `row ${i + 1}: LR ${r.lr_no} != ERP ${e.lr_no}` });
    });
    // 2) an ERP bill code of this FO printed on the bill but missing from the rows
    const billText = C0(ocr.pages.map(p => p.lines.map(l => l.text).join(' ')).join(' '));
    const have = new Set(data.line_items.flatMap(r => [].concat(r.our_invoice_number || [])).map(C0));
    for (const e of rows) {
      const code = e[codeCol];
      if (code && !have.has(C0(code)) && billText.includes(C0(code))) out.push({ fail: `ERP bill ${code} is printed on the bill but missing from the rows` });
    }
  }
  return out;
}
