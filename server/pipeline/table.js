// Position-based table reading on top of Tesseract word boxes.
// A template describes its columns by header keywords; columns get x-ranges from
// the header positions, each data line is split into cells by x, and a cell that
// fails its format check is re-read alone (cropped, single-line OCR, whitelist).
import { ocrRegion } from './ocr.js';

const center = w => w.left + w.width / 2;

export function findLine(page, re, { after = -1, before = Infinity } = {}) {
  return page.lines.findIndex((l, i) => i > after && i < before && re.test(l.text));
}

// cols: [{ field, header: RegExp (matched against a single header word or two joined words) }]
// Returns cols with x centers, or null when fewer than minCols headers are found.
export function locateColumns(page, headerIdx, cols, { extraLines = 1, minCols = 3 } = {}) {
  const words = [];
  for (let i = headerIdx; i <= Math.min(page.lines.length - 1, headerIdx + extraLines); i++) words.push(...page.lines[i].words);
  const used = new Set();
  const located = [];
  for (const c of cols) {
    let hit = null;
    for (let i = 0; i < words.length && !hit; i++) {
      if (used.has(i)) continue;
      const one = words[i].text.replace(/[|]/g, '');
      const two = i + 1 < words.length ? one + ' ' + words[i + 1].text : '';
      if (c.header.test(one)) { hit = { i, x: center(words[i]), left: words[i].left }; }
      else if (two && c.header.test(two) && Math.abs(words[i + 1].top - words[i].top) < 30) {
        hit = { i, x: (words[i].left + words[i + 1].left + words[i + 1].width) / 2, left: words[i].left }; used.add(i + 1);
      }
    }
    if (hit) { used.add(hit.i); located.push({ ...c, x: hit.x, hleft: hit.left }); }
  }
  if (located.length < minCols) return null;
  located.sort((a, b) => a.x - b.x);
  for (let i = 0; i < located.length; i++) {
    const prev = located[i - 1], next = located[i + 1];
    located[i].from = prev ? (prev.x + located[i].x) / 2 : 0;
    located[i].to = next ? (located[i].x + next.x) / 2 : page.width;
    if (located[i].align === 'right' && next) located[i].to = next.hleft - 5;
  }
  return located;
}

export function splitCells(line, cols) {
  const cells = {};
  for (const c of cols) cells[c.field] = [];
  for (const w of line.words) {
    if (/^[|\[\](){}!\\/~_“”‘’'".,;:—–-]+$/.test(w.text)) continue; // grid lines / noise
    const x = center(w);
    const col = cols.find(c => x >= c.from && x < c.to);
    if (col) cells[col.field].push(w);
  }
  const out = {};
  for (const c of cols) out[c.field] = { text: cells[c.field].map(w => w.text).join(' ').replace(/^[|]+|[|]+$/g, '').trim(), words: cells[c.field] };
  return out;
}

// Row band: centre of the row's anchor word (e.g. the date) +/- half the row pitch,
// so a crop never contains the neighbouring row.
export function rowBand(line, anchorRe, pitch) {
  const w = line.words.find(x => anchorRe.test(x.text)) || line.words[0];
  const cy = w.top + w.height / 2;
  const half = Math.max(24, Math.min(45, (pitch || 70) * 0.45));
  return { top: cy - half, bottom: cy + half };
}

export function medianPitch(bands) {
  const ys = bands.map(b => (b.top + b.bottom) / 2).sort((a, b) => a - b);
  const d = ys.slice(1).map((y, i) => y - ys[i]).filter(x => x > 20).sort((a, b) => a - b);
  return d.length ? d[Math.floor(d.length / 2)] : 70;
}

// Re-read one cell (column x-range x row band). Tries block mode then single-line;
// returns every token so the caller's normalizer can pick the valid one.
export async function rereadCell(page, band, col, whitelist) {
  const box = { left: col.from + 10, top: band.top, width: col.to - col.from - 20, height: band.bottom - band.top };
  const a = await ocrRegion(page, box, { psm: 6, whitelist });
  const b = await ocrRegion(page, box, { psm: 7, whitelist });
  return [a, b].join('\n');
}

// Validated cell value: line-OCR text first, then the cropped re-read.
// normalize(text) must return null for invalid text.
export async function cellValue(page, band, col, cellText, normalize, whitelist) {
  const first = cellText === null || cellText === undefined ? null : normalize(cellText);
  if (first !== null && first !== undefined) return { value: first, source: 'ocr' };
  if (!col || !band) return { value: null, source: null };
  try {
    const again = await rereadCell(page, band, col, whitelist);
    for (const cand of [again, ...again.split(/\n/), ...again.split(/\s+/)]) {
      const v = normalize(cand);
      if (v !== null && v !== undefined) return { value: v, source: 'cell-reread' };
    }
  } catch { /* fall through */ }
  return { value: null, source: null, raw: cellText };
}

export const WL = {
  code: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-/',
  vehicle: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-',
  number: '0123456789.,',
  date: '0123456789/-.',
  lr: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-/'
};
