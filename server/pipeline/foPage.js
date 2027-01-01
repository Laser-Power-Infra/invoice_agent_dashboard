// Parser for LASER's own FREIGHT ORDER page (fixed system layout).
import { normFO, normDate, toNumber } from './repair.js';
import { labelValue, fullText, tok } from './common.js';
import { ocrRegion } from './ocr.js';

export const isFoPage = page => /FREIGHT\s*ORDER/i.test(fullText(page)) && /F\.?\s*[O0]\.?\s*No|Transporter/i.test(fullText(page));

const PLACE_FIX = [[/dhulag\w*|chula\w*|dhulagori/i, 'Dhulagarh'], [/kharag\w*|kgp/i, 'Kharagpur'], [/howrah/i, 'Howrah']];
const cleanPlace = s => {
  if (!s) return null;
  const t = s.replace(/[^A-Za-z ,.]/g, ' ').replace(/\s+/g, ' ').trim().split(' ')[0];
  if (!t || t.length < 4 || !/^[A-Z][a-z]+$/.test(t)) return null;
  for (const [re, v] of PLACE_FIX) if (re.test(t)) return v;
  return t;
};

export async function parseFoPage(page) {
  const text = fullText(page);
  const out = { fo_no: null, fo_date: null, fo_transporter: null, rows: [], carriage_type: null, remark: '', material_text: '' };

  const foL = labelValue(page, /F\s*\.?\s*[O0]\s*\.?\s*No\.?\s*[:.]?\s*(F\s?[O0RP][\w\s-]{6,12})/i);
  if (foL) out.fo_no = normFO(foL.value.replace(/\s/g, ''));
  if (!out.fo_no && foL) {
    const again = await ocrRegion(page, { left: page.width * 0.55, top: page.lines[foL.line].top - 10, width: page.width * 0.4, height: 70 }, { psm: 7 });
    out.fo_no = tok.fo(again);
  }
  const dt = labelValue(page, /F\s*\.?\s*[O0]\s*\.?\s*Date\s*\W*\s*(\d{1,2}-[A-Z]{3}-\d{2,4})/i);
  if (dt) out.fo_date = normDate(dt.value);

  const tIdx = page.lines.findIndex(l => /Transporter/i.test(l.text));
  if (tIdx >= 0 && page.lines[tIdx + 1]) out.fo_transporter = page.lines[tIdx + 1].text.replace(/F\.?\s*[O0]\.?\s*Date.*$/i, '').replace(/^[^A-Z]*\d?\s*/, '').trim() || null;

  // Order rows: "<sr> <order no?> <from> <to> dd-mm-yy dd-mm-yy rate qty value"
  for (let i = 0; i < page.lines.length; i++) {
    const l = page.lines[i];
    const m = l.text.match(/^(.*?)(\d{2}-\d{2}-\d{2,4})(.*)$/);
    if (!m || /Date\s*:|REF/i.test(l.text)) continue;
    const tail = m[3].replace(/\[?\d{2}-\d{2}-\d{2,4}/, ' ');
    const money = (tail.match(/\d{1,3}(?:,\d{2,3})+\.\d{2}(?!\d)|\d+\.\d{2}(?!\d)/g) || []).map(toNumber);
    const qtys = (tail.match(/(?<![\d,.])\d{1,4}\.\d{3}(?!\d)/g) || []).map(toNumber);
    if (!money.length) continue;
    let rate = money[0], value = money.length > 1 ? money[money.length - 1] : null, qty = qtys.length ? qtys[0] : null;
    // V4: rate x qty = value. Fill/repair only where the other two values confirm it.
    if (qty === null && rate && value) { const q = value / rate; qty = Math.abs(q - Math.round(q)) < 1e-9 && q >= 1 ? Math.round(q) : null; if (qty === null) rate = null; }
    if (value === null && rate && qty) value = +(rate * qty).toFixed(2);
    // value off by a misread paisa digit (\"12000.01\"): rate x qty is the confirmed reading
    if (rate && qty && value && Math.abs(rate * qty - value) < 1 && Number.isInteger(rate * qty)) value = rate * qty;
    if (rate && qty && value && Math.abs(rate * qty - value) > 1) { const r = value / qty; rate = Math.abs(r - Math.round(r)) < 1e-9 ? r : null; }
    const pre = m[1].replace(/^[^A-Za-z]*/, ' ');
    const order = (pre.match(/\b[A-Z]{1,2}\d{2}[A-Z0-9]-\d{3,5}\b/i) || [null])[0];
    const words = pre.replace(order || '', ' ').split(/[\[\]|]+|\s{2,}/).map(x => x.trim()).filter(x => /^[A-Z][a-z]{3,}/.test(x));
    const places = words.map(cleanPlace).filter(Boolean);
    out.rows.push({ fo_order_number: order, fo_from_place: places[0] || null, fo_to_place: places.length > 1 ? places[places.length - 1] : null, fo_rate: rate, fo_qty: qty, fo_order_value: value, line: i });
  }
  // Remark block
  const rIdx = page.lines.findIndex(l => /Remark\s*:/i.test(l.text));
  if (rIdx >= 0) {
    const rem = [];
    for (let i = rIdx; i < page.lines.length && i < rIdx + 8; i++) {
      if (i > rIdx && /PAN\s*No|Authori[sz]ed|Rate Basis|^\s*\d+\s*\|/i.test(page.lines[i].text)) break;
      rem.push(page.lines[i].text);
    }
    out.remark = rem.join(' ').replace(/Remark\s*:/i, '').replace(/\s+/g, ' ').trim();
  }
  const ct = labelValue(page, /Carriage\s*Type\s*:?\s*([A-Za-z0-9-]+)/i);
  if (ct) out.carriage_type = ct.value.replace(/TrucK/i, 'Truck');
  // From place via Remark "FROM LASER DHULAGARH" when the table cell is unreadable
  for (const r of out.rows) {
    if (!r.fo_from_place) { const m = out.remark.match(/FROM\s+(?:LASER\s+)?([A-Z]+)/i); r.fo_from_place = cleanPlace(m && m[1]); }
  }
  out.material_text = text;
  return out;
}

// Duplicate FO pages / rows collapse to one (Step 0).
export function mergeFoPages(parsed) {
  const seen = new Set();
  const rows = [];
  let fo_no = null, carriage_type = null, remark = '', fo_date = null, material = '', fo_transporter = null;
  for (const p of parsed) {
    fo_transporter = fo_transporter || p.fo_transporter; fo_no = fo_no || p.fo_no; carriage_type = carriage_type || p.carriage_type; fo_date = fo_date || p.fo_date;
    remark += ' ' + p.remark; material += '\n' + p.material_text;
    for (const r of p.rows) {
      const k = [r.fo_order_number, r.fo_rate, r.fo_qty, r.fo_order_value].join('|');
      if (!seen.has(k)) { seen.add(k); rows.push(r); }
    }
  }
  return { fo_no, fo_date, fo_transporter, carriage_type, remark: remark.trim(), rows, material_text: material };
}
