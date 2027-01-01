// One invoice through the no-AI pipeline: transporter template (if one matches) ->
// layout-free generic extractor -> ERP validation. Only a bill that fails every
// no-AI path is returned with needsAi=true (Gemini fallback).
import { extractFromOcr } from './extract.js';
import { runErp } from './erp.js';

const copy = o => JSON.parse(JSON.stringify(o));

export async function processOcr(ocr) {
  const tries = [];
  const attempt = async mode => {
    const r = await extractFromOcr(ocr, { mode });
    const erp = r.data ? await runErp(copy(r.data), { assist: true }) : null;
    let ok = !!(r.complete && erp?.passed);
    let extra = [];
    if (ok) {
      const data = erp.fixes?.length ? applyFixes(r.data, erp.fixes) : r.data;
      extra = erpCrossCheck(ocr, data, erp);
      if (extra.some(x => x.fail)) ok = false;
      else if (extra.length) { r.data = data; erp.fixes = [...(erp.fixes || []), ...extra.map(x => x.fix)]; }
    }
    tries.push({ method: r.template, complete: r.complete, issues: [...r.issues, ...extra.filter(x => x.fail).map(x => x.fail)], erp_source: erp?.source, erp_failed: erp?.validation?.failed || [] });
    return { r, erp, ok };
  };
  let a = await attempt('auto');                       // template if known, else generic
  if (!a.ok && a.r.template && a.r.template !== 'generic') {
    const b = await attempt('generic');
    if (b.ok) a = b;
  }
  const reason = a.ok ? null : tries.map(t => `${t.method}: ${[...t.issues, ...t.erp_failed.map(f => 'ERP ' + f.check)].join('; ') || 'ERP ' + t.erp_source}`).join(' || ');
  return { data: a.erp?.fixes?.length ? applyFixes(a.r.data, a.erp.fixes) : a.r.data, method: a.ok ? `RULES:${a.r.template}` : null, needsAi: !a.ok, reason, erp: a.erp, tries };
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
