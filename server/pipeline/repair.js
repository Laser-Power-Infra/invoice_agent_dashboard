// Format rules and pattern-guarded OCR repairs, ported from the Gemini prompt
// (RULE 0, Rule 6b, Rule 7, Rule 8, Rule 9). Every function returns null when
// the value cannot be made to fit its known format: a wrong value is worse than null.

export const LASER_PAN = 'AAACL4776D';
export const LASER_GSTIN = '19AAACL4776D1ZF';

const STATE_CODES = new Set('AN AP AR AS BR CH CG DD DL DN GA GJ HP HR JH JK KA KL LA LD MH ML MN MP MZ NL OD OR PB PY RJ SK TN TR TS UK UP WB'.split(' '));

// digit-position / letter-position look-alike maps
const TO_DIGIT = { O: '0', D: '0', Q: '0', U: '0', I: '1', L: '1', '|': '1', J: '1', Z: '2', S: '5', B: '8', G: '6', E: '6', T: '7', A: '4' };
const TO_LETTER = { '0': 'O', '1': 'I', '2': 'Z', '5': 'S', '8': 'B', '6': 'G', '4': 'A', '7': 'T' };

export const isBlank = v => v === null || v === undefined || String(v).trim() === '' || String(v).trim() === '-';

export function toNumber(v) {
  if (v === null || v === undefined) return null;
  let s = String(v).replace(/rs\.?|inr|₹|\/-/gi, '').replace(/\s+/g, '').trim();
  if (!s) return null;
  if (/^\d+,\d{2}$/.test(s)) s = s.replace(',', '.'); // "165000,00"
  s = s.replace(/,/g, '');
  if (!/^-?\d+(\.\d+)?$/.test(s)) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

const MONTHS = { JAN: 1, FEB: 2, MAR: 3, APR: 4, MAY: 5, JUN: 6, JUL: 7, AUG: 8, SEP: 9, OCT: 10, NOV: 11, DEC: 12 };

// Any printed form -> DD-MM-YYYY, or null when not unambiguous.
export function normDate(v) {
  if (isBlank(v)) return null;
  const s = String(v).toUpperCase().replace(/[Oo]/g, m => m).trim();
  let d, m, y;
  let r = s.match(/(\d{1,2})\s*[-/.]\s*(\d{1,2})\s*[-/.]\s*(\d{2,4})/);
  if (r) { [d, m, y] = [r[1], r[2], r[3]]; }
  else if ((r = s.match(/(\d{1,2})\s*[-/. ]\s*([A-Z]{3})[A-Z]*\s*[-/. ,]\s*(\d{2,4})/))) { [d, m, y] = [r[1], MONTHS[r[2]], r[3]]; }
  else return null;
  d = +d; m = +m; y = +y;
  if (y < 100) y += 2000;
  if (!(d >= 1 && d <= 31 && m >= 1 && m <= 12 && y >= 2000 && y <= 2100)) return null;
  return `${String(d).padStart(2, '0')}-${String(m).padStart(2, '0')}-${y}`;
}

// Freight Order number: FO|FR|FP + YY + month/series code + "-" + 5 digits.
export function normFO(v) {
  if (isBlank(v)) return null;
  let s = String(v).toUpperCase().replace(/[\s.]/g, '').replace(/[–—_]/g, '-');
  const m = s.match(/F[O0RP]?[O0RP]\d{2}[0-9A-Z]-?[0-9OIL]{5}/) || s.match(/F[O0RP]\d{2}[0-9A-Z]-?[0-9OIL]{5}/);
  if (!m) return null;
  s = m[0].replace('-', '');
  let prefix = s.slice(0, 2).replace(/^F0$/, 'FO');
  if (!/^F[ORP]$/.test(prefix)) return null;
  const yy = s.slice(2, 4);
  let code = s.slice(4, 5);
  if (code === '0') code = 'O';            // there is no month 0
  const num = s.slice(5).replace(/O/g, '0').replace(/[IL]/g, '1');
  if (!/^\d{2}$/.test(yy) || !/^\d{5}$/.test(num) || !/^[1-9A-Z]$/.test(code)) return null;
  return `${prefix}${yy}${code}-${num}`;
}

// Vehicle registration: SS + 1-2 digits + 0-3 letters + 4 digits.
export function normVehicle(v) {
  if (isBlank(v)) return null;
  let s = String(v).toUpperCase().replace(/[\s/\-.,_]/g, '').replace(/[^A-Z0-9|]/g, '');
  if (s.length < 7 || s.length > 11) return null;
  // last 4 are digits
  const tail = s.slice(-4).split('').map(c => TO_DIGIT[c] || c).join('');
  if (!/^\d{4}$/.test(tail)) return null;
  let head = s.slice(0, -4);
  // state code: 2 letters
  let st = head.slice(0, 2).split('').map(c => TO_LETTER[c] || c).join('');
  if (!STATE_CODES.has(st)) {
    const swaps = { I: 'J', J: 'I', O: 'D', D: 'O', B: '8' };
    const alt = [st[0] + (swaps[st[1]] || st[1]), (swaps[st[0]] || st[0]) + st[1]].find(x => STATE_CODES.has(x));
    if (!alt) return null;
    st = alt;
  }
  const rest = head.slice(2);
  // RTO: 1-2 digits, then 0-3 letters
  const m = rest.match(/^([0-9OIZSBDL]{1,2})([A-Z0-9]{0,3})$/);
  if (!m) return null;
  const rto = m[1].split('').map(c => TO_DIGIT[c] || c).join('');
  const series = m[2].split('').map(c => TO_LETTER[c] || c).join('');
  if (!/^\d{1,2}$/.test(rto) || /^0+$/.test(rto) || !/^[A-Z]{0,3}$/.test(series)) return null;
  return st + rto + series + tail;
}

export function normPAN(v) {
  if (isBlank(v)) return null;
  const s = String(v).toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (s.length !== 10) return null;
  const fixed = s.split('').map((c, i) => (i < 5 || i === 9) ? (TO_LETTER[c] || c) : (TO_DIGIT[c] || c)).join('');
  return /^[A-Z]{5}\d{4}[A-Z]$/.test(fixed) ? fixed : null;
}

// GSTIN: 2 digits + PAN + 1 entity char + 'Z' + check char. PAN, if printed, repairs chars 3-12.
export function normGSTIN(v, pan = null) {
  if (isBlank(v)) return null;
  let s = String(v).toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (s.length === 16 && s[13] === '1' && s[14] === '2') s = s.slice(0, 13) + s.slice(14); // "...1 2Z X" noise
  if (s.length !== 15) return null;
  const st = s.slice(0, 2).split('').map(c => TO_DIGIT[c] || c).join('');
  let p = normPAN(s.slice(2, 12));
  const pp = normPAN(pan);
  if (pp && (!p || p !== pp)) {
    // accept the printed PAN only if the GSTIN reading is close to it (<=2 diffs)
    const diff = [...s.slice(2, 12)].filter((c, i) => c !== pp[i]).length;
    if (diff <= 2) p = pp;
  }
  if (!p) return null;
  const ent = TO_DIGIT[s[12]] && !/[A-Z]/.test(s[12]) ? s[12] : s[12];
  const z = 'Z';
  const chk = s[14];
  const out = st + p + ent + z + chk;
  return /^\d{2}[A-Z]{5}\d{4}[A-Z][0-9A-Z]Z[0-9A-Z]$/.test(out) ? out : null;
}

export const isLaserGstinOrPan = v => !isBlank(v) && /AAACL4776D|AAACL47760|AAACLA776D/.test(String(v).toUpperCase().replace(/[^A-Z0-9]/g, ''));

// LASER dispatch / gatepass codes: LP26Y-03675, L126915-007, LK..., LT..., BS26-....
export function normLaserCode(v) {
  if (isBlank(v)) return null;
  let s = String(v).toUpperCase().replace(/^\s*INV\s*[-_ ]\s*/, '').replace(/\s+/g, '').replace(/[–—_]/g, '-');
  s = s.replace(/¥/g, 'Y');
  let m;
  // LP/LK/LT + 26 + series letter + - + 5 digits
  if ((m = s.match(/^L([PKT])([0-9OIZE]{2})([A-Z0-9])-?([0-9OISB]{5})/))) {
    const yy = m[2].replace(/O/g, '0').replace(/I/g, '1').replace(/Z/g, '2').replace(/E/g, '6');
    let ser = m[3]; if (/\d/.test(ser)) ser = TO_LETTER[ser] || ser;
    const num = m[4].split('').map(c => TO_DIGIT[c] || c).join('');
    if (/^\d{2}$/.test(yy) && /^[A-Z]$/.test(ser) && /^\d{5}$/.test(num)) return `L${m[1]}${yy}${ser}-${num}`;
  }
  // L1/L2 + 5 digits + - + 3 digits  (LI26024-005 -> L126024-005)
  if ((m = s.match(/^L([12IL|])([0-9OISB]{5})-?([0-9OISB]{3})$/))) {
    const a = TO_DIGIT[m[1]] || m[1];
    const b = m[2].split('').map(c => TO_DIGIT[c] || c).join('');
    const c = m[3].split('').map(c => TO_DIGIT[c] || c).join('');
    if (/^[12]$/.test(a) && /^\d{5}$/.test(b) && /^\d{3}$/.test(c)) return `L${a}${b}-${c}`;
  }
  if ((m = s.match(/^BS([0-9OI]{2})-?([0-9A-Z]{3,})$/))) return `BS${m[1].replace(/O/g, '0').replace(/I/g, '1')}-${m[2]}`;
  return null;
}

// Rule 6b: "INV-LP26Y-01269, 01271" -> ["LP26Y-01269","LP26Y-01271"]
export function expandLaserCodes(v) {
  if (isBlank(v)) return [];
  const s = String(v).replace(/^\s*INV\s*[-_ ]\s*/i, '').trim();
  const parts = s.split(/\s*[,&]\s*/).filter(Boolean);
  if (parts.length > 1) {
    const first = normLaserCode(parts[0]);
    if (first) {
      const prefix = first.slice(0, first.lastIndexOf('-') + 1);
      const out = [first];
      for (const p of parts.slice(1)) out.push(normLaserCode(/^\d+$/.test(p.replace(/\s/g, '')) ? prefix + p.replace(/\s/g, '') : p));
      return out.every(Boolean) ? out : [];
    }
  }
  const one = normLaserCode(s);
  return one ? [one] : [];
}

// Indian amount in words -> number ("One Lac Ninety Six Thousand Only" -> 196000)
const UNITS = { zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19, twenty: 20, thirty: 30, forty: 40, fourty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90 };
const SCALES = { hundred: 100, thousand: 1000, lakh: 1e5, lac: 1e5, lakhs: 1e5, lacs: 1e5, crore: 1e7, crores: 1e7, million: 1e6 };
export function wordsToNumber(text) {
  if (isBlank(text)) return null;
  const s = String(text).toLowerCase().replace(/\b(rupees?|indian|only|and|inr|rs)\b/g, ' ').replace(/[^a-z\s]/g, ' ');
  const [rupeePart, paisePart] = s.split(/\bpaise\b|\bpaisa\b/).length > 1 ? [s.split(/\bpaise\b/)[0], ''] : [s, ''];
  let total = 0, current = 0, seen = false;
  for (const w of rupeePart.split(/\s+/).filter(Boolean)) {
    if (w in UNITS) { current += UNITS[w]; seen = true; }
    else if (w === 'hundred') { current = (current || 1) * 100; seen = true; }
    else if (w in SCALES) { total += (current || 1) * SCALES[w]; current = 0; seen = true; }
  }
  void paisePart;
  return seen ? total + current : null;
}

export function stateCodeFromGstin(g) {
  return g && /^\d{2}/.test(g) ? g.slice(0, 2) : null;
}
