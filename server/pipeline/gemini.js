// Gemini fallback: the exact n8n "Analyze document3" call (models/gemini-2.5-flash, PDF as
// binary input, same prompt), then the n8n "Code in JavaScript37" parser on its answer.
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { js37 } from './n8nCode.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const GEMINI_PROMPT = fs.readFileSync(path.join(__dirname, 'geminiPrompt.txt'), 'utf8');
const MODEL = process.env.GEMINI_MODEL || 'gemini-2.5-flash';

export const geminiConfigured = () => !!process.env.GEMINI_API_KEY;

export async function geminiExtract(pdfBuffer) {
  const key = process.env.GEMINI_API_KEY;
  if (!key) throw new Error('GEMINI_API_KEY is not set');
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`;
  const body = {
    contents: [{ role: 'user', parts: [
      { inline_data: { mime_type: 'application/pdf', data: Buffer.from(pdfBuffer).toString('base64') } },
      { text: GEMINI_PROMPT }
    ] }]
  };
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 240000);
  let res;
  try {
    res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key }, body: JSON.stringify(body), signal: ctrl.signal });
  } finally { clearTimeout(t); }
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Gemini API ${res.status}: ${json?.error?.message || 'request failed'}`);
  const content = json?.candidates?.[0]?.content;
  if (!content) throw new Error('Gemini returned no content' + (json?.promptFeedback?.blockReason ? ` (${json.promptFeedback.blockReason})` : ''));
  // Same parser n8n runs after the Gemini node
  const items = js37(() => ({}), { first: () => ({ json: { content } }), all: () => [{ json: { content } }] });
  return items[0].json;
}
