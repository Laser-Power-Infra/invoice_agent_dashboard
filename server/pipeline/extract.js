// Rule-based (no AI) extraction of one invoice PDF into the Gemini output schema.
// Returns { data, complete, issues, template } — complete=false means "send to Gemini".
import { ocrPdf, cleanupOcr, reocrPage } from './ocr.js';
import { fullText } from './common.js';
import { isFoPage, parseFoPage, mergeFoPages } from './foPage.js';
import { derive } from './derive.js';
import { completenessIssues } from './checks.js';
import * as kolkataBill from './templates/kolkataBill.js';
import * as prakash from './templates/prakash.js';
import * as barrabazar from './templates/barrabazar.js';
import * as supreme from './templates/supreme.js';
import { extractGeneric } from './generic.js';

export const TEMPLATES = [prakash, barrabazar, supreme, kolkataBill];

export async function extractFromOcr(ocr, { mode = 'auto' } = {}) {
  const pages = ocr.pages;
  const billPages = pages.filter(p => !isFoPage(p));
  const foPages = pages.filter(isFoPage);
  const fo = foPages.length ? mergeFoPages(await Promise.all(foPages.map(parseFoPage))) : null;
  const allText = pages.map(fullText).join('\n');

  if (!billPages.length) {
    // Freight-Order-only PDF: bill fields stay null (Step 0); always needs review
    const data = derive({ line_items: [] }, fo, allText);
    return { data, complete: false, issues: ['no transporter bill page found'], template: null };
  }
  const tpl = mode === 'generic' ? null : TEMPLATES.find(t => t.match(billPages));
  if (!tpl) {
    // Layout-free path: label synonyms + ERP-guided row search
    const runG = async alt => {
      const raw = await extractGeneric(billPages, fo, allText, { altSources: alt || [] });
      const data = derive(raw, fo, allText);
      return { data, raw, issues: completenessIssues(data, raw) };
    };
    let best = await runG(null);
    if (best.issues.length) {
      const alt = await runG([await Promise.all(billPages.map(p => reocrPage(p, 4))), await Promise.all(billPages.map(p => reocrPage(p, 11)))]);
      if (alt.issues.length < best.issues.length) best = { ...alt, ocr_pass: 'psm6+4+11' };
    }
    return { ...best, complete: best.issues.length === 0, template: 'generic' };
  }

  const run = async bp => {
    const raw = await tpl.extract(bp);
    const data = derive(raw, fo, allText);
    return { data, raw, issues: completenessIssues(data, raw) };
  };
  let best = await run(billPages);
  if (best.issues.length) {
    // Second opinion: re-OCR the bill page(s) in another layout mode, keep the better result
    const alt = await run(await Promise.all(billPages.map(p => reocrPage(p, 4))));
    if (alt.issues.length < best.issues.length) best = { ...alt, ocr_pass: 'psm4' };
  }
  return { ...best, complete: best.issues.length === 0, template: tpl.id };
}

export async function extractInvoice(pdfPath) {
  const ocr = await ocrPdf(pdfPath);
  try {
    return await extractFromOcr(ocr);
  } finally {
    await cleanupOcr(ocr);
  }
}
