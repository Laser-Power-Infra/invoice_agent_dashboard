// Non-AI OCR: poppler (pdftoppm) renders each PDF page at 300 dpi, Tesseract 5
// detects orientation (OSD), sharp straightens the page, then Tesseract reads it
// and returns word boxes so table columns can be parsed by position.
import { execFile } from 'child_process';
import { promisify } from 'util';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import sharp from 'sharp';

const run = promisify(execFile);
const TESSERACT = process.env.TESSERACT_PATH || 'tesseract';
const PDFTOPPM = process.env.PDFTOPPM_PATH || 'pdftoppm';
const DPI = 300;

async function tess(args) {
  const { stdout } = await run(TESSERACT, args, { maxBuffer: 64 * 1024 * 1024, windowsHide: true });
  return stdout;
}

// Returns clockwise degrees needed to make the page upright (0/90/180/270).
async function detectRotation(imgPath) {
  try {
    const out = await tess([imgPath, 'stdout', '--psm', '0']);
    const rot = Number((out.match(/Rotate:\s*(\d+)/) || [])[1] || 0);
    const conf = Number((out.match(/Orientation confidence:\s*([\d.]+)/) || [])[1] || 0);
    return conf >= 1.5 ? rot : 0;
  } catch {
    return 0; // OSD fails on near-empty pages: leave as is
  }
}

function parseTsv(tsv) {
  const rows = tsv.split(/\r?\n/).slice(1).filter(Boolean).map(l => l.split('\t'));
  const words = [];
  for (const r of rows) {
    if (r.length < 12 || r[0] !== '5') continue;
    const text = r.slice(11).join('\t').trim();
    if (!text) continue;
    words.push({
      block: +r[2], par: +r[3], line: +r[4],
      left: +r[6], top: +r[7], width: +r[8], height: +r[9],
      conf: +r[10], text
    });
  }
  return words;
}

// Groups words into visual lines (same block/par/line from psm 6), sorted top->bottom.
function buildLines(words) {
  const map = new Map();
  for (const w of words) {
    const k = `${w.block}.${w.par}.${w.line}`;
    if (!map.has(k)) map.set(k, []);
    map.get(k).push(w);
  }
  const lines = [...map.values()].map(ws => {
    ws.sort((a, b) => a.left - b.left);
    const top = Math.min(...ws.map(w => w.top));
    const bottom = Math.max(...ws.map(w => w.top + w.height));
    return { words: ws, top, bottom, left: ws[0].left, text: ws.map(w => w.text).join(' ') };
  });
  lines.sort((a, b) => a.top - b.top || a.left - b.left);
  return lines;
}

async function ocrImage(imgPath, workDir, idx) {
  const rotation = await detectRotation(imgPath);
  let src = imgPath;
  if (rotation) {
    src = path.join(workDir, `rot-${idx}.png`);
    await sharp(imgPath).rotate(rotation).toFile(src);
  }
  // Light clean-up: grayscale + contrast stretch helps faint dot-matrix / stamp-covered prints.
  const clean = path.join(workDir, `clean-${idx}.png`);
  await sharp(src).grayscale().normalise().toFile(clean);
  const tsv = await tess([clean, 'stdout', '--psm', '6', '-c', 'preserve_interword_spaces=1', 'tsv']);
  const words = parseTsv(tsv);
  const lines = buildLines(words);
  const meta = await sharp(clean).metadata();
  return { rotation, width: meta.width, height: meta.height, words, lines, text: lines.map(l => l.text).join('\n'), image: clean };
}

// Re-reads one region of a page (e.g. a vehicle-number cell) with a single-line
// mode and an optional character whitelist. Used to double-check weak fields.
export async function ocrRegion(page, box, { psm = 7, whitelist } = {}) {
  const pad = 6;
  const left = Math.max(0, Math.round(box.left - pad));
  const top = Math.max(0, Math.round(box.top - pad));
  const width = Math.min(page.width - left, Math.round(box.width + pad * 2));
  const height = Math.min(page.height - top, Math.round(box.height + pad * 2));
  if (width < 5 || height < 5) return '';
  const out = page.image.replace(/\.png$/, `-r${left}_${top}.png`);
  await sharp(page.image).extract({ left, top, width, height }).resize({ height: Math.max(height * 2, 60) }).toFile(out);
  const args = [out, 'stdout', '--psm', String(psm)];
  if (whitelist) args.push('-c', `tessedit_char_whitelist=${whitelist}`);
  return (await tess(args)).trim();
}

// Second-opinion pass over an already rendered page with another layout mode
// (psm 4 = single column of variable-size text; reads tables with dashed rules
// that psm 6 sometimes skips).
export async function reocrPage(page, psm = 4) {
  const tsv = await tess([page.image, 'stdout', '--psm', String(psm), '-c', 'preserve_interword_spaces=1', 'tsv']);
  const words = parseTsv(tsv);
  const lines = buildLines(words);
  return { ...page, words, lines, text: lines.map(l => l.text).join('\n'), psm };
}

export async function ocrPdf(pdfPath, { keepDir } = {}) {
  const workDir = keepDir || await fs.mkdtemp(path.join(os.tmpdir(), 'inv-ocr-'));
  await fs.mkdir(workDir, { recursive: true });
  await run(PDFTOPPM, ['-r', String(DPI), '-png', pdfPath, path.join(workDir, 'page')], { windowsHide: true });
  const imgs = (await fs.readdir(workDir)).filter(f => /^page-\d+\.png$/.test(f))
    .sort((a, b) => Number(a.match(/\d+/)[0]) - Number(b.match(/\d+/)[0]));
  const pages = [];
  for (let i = 0; i < imgs.length; i++) pages.push(await ocrImage(path.join(workDir, imgs[i]), workDir, i + 1));
  return { workDir, pages };
}

export async function cleanupOcr(result) {
  if (result?.workDir) await fs.rm(result.workDir, { recursive: true, force: true }).catch(() => {});
}
