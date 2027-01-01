// Helpers shared by all bill templates: label lookups, totals, GST/RCM statements,
// and row-token parsing. All values are raw-but-validated; business fields are
// derived later in derive.js.
import { toNumber, normDate, normFO, normGSTIN, normPAN, normLaserCode, normVehicle, isLaserGstinOrPan, wordsToNumber } from './repair.js';
import { ocrRegion } from './ocr.js';

export const fullText = page => page.lines.map(l => l.text).join('\n');

// OCR splits decimals: "26600 .00" / "26600. 00" -> "26600.00"
export const fixNums = t => String(t || '').replace(/(\d)\s+\.\s*(\d{2})(?!\d)/g, '$1.$2').replace(/(\d)\.\s+(\d{2})(?!\d)/g, '$1.$2');

// First capture of re in any line (optionally restricted to a line range).
export function labelValue(page, re, { from = 0, to = Infinity } = {}) {
  for (let i = from; i < Math.min(page.lines.length, to); i++) {
    const m = page.lines[i].text.match(re);
    if (m) return { value: (m[1] ?? m[0]).trim(), line: i, match: m };
  }
  return null;
}

const AMT = String.raw`(\d{1,3}(?:,\d{2,3})*(?:\.\d{2})(?!\d)|\d+\.\d{2}(?!\d))`;
export const AMOUNT_RE = new RegExp(AMT, 'g');

export function amountAfter(page, labelRe) {
  for (const l of page.lines) {
    if (!labelRe.test(l.text)) continue;
    const after = fixNums(l.text.slice(l.text.search(labelRe)));
    const nums = after.match(AMOUNT_RE);
    if (nums) return toNumber(nums[nums.length - 1]);
  }
  return null;
}

// Re-read the area to the right of a label word (for values hidden by stamps).
export async function rereadRightOf(page, lineIdx, labelRe, widthPx = 700, whitelist) {
  const line = page.lines[lineIdx];
  if (!line) return '';
  const ws = line.words;
  let k = ws.findIndex((w, i) => labelRe.test(ws.slice(Math.max(0, i - 2), i + 1).map(x => x.text).join(' ')));
  if (k < 0) return '';
  const start = ws[k].left + ws[k].width + 10;
  return ocrRegion(page, { left: start, top: line.top - 10, width: widthPx, height: line.bottom - line.top + 20 }, { psm: 7, whitelist });
}

export function amountInWords(page) {
  for (const l of page.lines) {
    const m = l.text.match(/(?:rupees|in\s*words)\s*[:\-]?\s*(.*?only)/i);
    if (m) return { text: m[0], value: wordsToNumber(m[1].replace(/^indian\s*rupees/i, '')) };
  }
  return null;
}

// Explicit "GST payable by recipient under reverse charge" statement (RCM step 1).
export function hasRcmStatement(text) {
  return /(reverse\s*charge|\bRCM\b)/i.test(text) &&
    /(payable|payble|borne|paid\s+by\s+the\s+recipient|reverse\s*charge\s*[:\-]?\s*yes|basis\s*-\s*yes|payable\s+usnder\s+reverse)/i.test(text);
}

// CGST/SGST/IGST amounts printed against their labels. "I-GST @0% ... 0.00" -> label present, amount null.
export function gstAmounts(page) {
  const out = { cgst_amount: null, sgst_amount: null, igst_amount: null, gst_label: false };
  for (const l of page.lines) {
    const t = l.text;
    for (const [key, re] of [['cgst_amount', /\bC\s*-?\s*GST\b/i], ['sgst_amount', /\bS\s*-?\s*GST\b/i], ['igst_amount', /\bI\s*-?\s*GST\b/i]]) {
      if (!re.test(t) || /act\b|section/i.test(t) || /payable\s+by|reverse/i.test(t)) continue;
      if (!/@|%|amount|rs\.?/i.test(t)) continue;
      out.gst_label = true;
      const rs = t.match(/is\s*Rs\.?\s*([\d,]+\.\d{2})/i);
      const nums = t.match(AMOUNT_RE);
      const v = rs ? toNumber(rs[1]) : (nums ? toNumber(nums[nums.length - 1]) : null);
      if (v && v > 0.5 && out[key] === null) out[key] = v; // OCR "0.06" for a printed 0.00 is noise
    }
  }
  return out;
}

export function findGstins(text) {
  const raw = String(text).toUpperCase().match(/\b\d{2}\s?[A-Z0-9]{5}\s?[0-9A-Z]{4}\s?[A-Z0-9]\s?[0-9A-Z]{1,2}\s?Z?\s?[0-9A-Z]\b/g) || [];
  return raw.map(r => r.replace(/\s/g, ''));
}

// Transporter GSTIN: labelled value, never LASER's.
export function transporterGstin(page, pan) {
  const cands = [];
  for (const l of page.lines) {
    if (!/GST(IN)?|ENROLMENT|Enrolment|GST\s*No/i.test(l.text)) continue;
    const m = l.text.toUpperCase().match(/(?:GSTIN|ENROLMENT\s*NO|GST\s*NO)[^A-Z0-9]*([0-9A-Z][0-9A-Z\s]{13,18})/);
    if (m) cands.push(m[1]);
  }
  for (const c of cands) {
    if (isLaserGstinOrPan(c)) continue;
    const g = normGSTIN(c.replace(/\s/g, '').slice(0, 16), pan);
    if (g && !isLaserGstinOrPan(g)) return g;
  }
  return null;
}

export function transporterPan(page) {
  for (const l of page.lines) {
    const m = l.text.toUpperCase().match(/PAN\s*(?:NO\.?)?\s*[:\-]?\s*([A-Z0-9]{10})\b/);
    if (m && !isLaserGstinOrPan(m[1])) { const p = normPAN(m[1]); if (p) return p; }
  }
  return null;
}

// Token finders for a row of text.
export const tok = {
  date: t => { const m = t.match(/\b\d{1,2}\s*[/.-]\s*\d{1,2}\s*[/.-]\s*\d{2,4}\b|\b\d{1,2}-[A-Za-z]{3}-\d{2,4}\b/); return m ? normDate(m[0]) : null; },
  laser: t => { for (const m of t.toUpperCase().matchAll(/\b(?:INV-)?L[A-Z0-9|]{4,6}-?[0-9OISB]{3,5}\b/g)) { const c = normLaserCode(m[0]); if (c) return c; } return null; },
  vehicle: t => {
    const s = t.toUpperCase();
    for (const m of s.matchAll(/\b[A-Z0-9]{2}[\s-]?[0-9OIZSBDL]{1,2}[\s-]?[A-Z0-9]{0,3}[\s-]?[0-9OIZSBDGT]{4}\b/g)) { const v = normVehicle(m[0]); if (v && !/^\d+$/.test(m[0].replace(/\W/g, ''))) return v; }
    return null;
  },
  fo: t => { const m = t.toUpperCase().match(/F\s?[O0RP]\s?\d\s?\d\s?[0-9A-Z]\s?-\s?[0-9OIL]{5}/); return m ? normFO(m[0].replace(/\s/g, '')) : null; },
  amounts: t => (fixNums(t).match(AMOUNT_RE) || []).map(toNumber)
};
