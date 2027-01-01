// PRAKASH PARIVAHAN "TAX INVOICE": "Being the cost of transportation of material from ..."
// Rows: C.N.Date C.N.No. Invoice No. Destination Lorry No. Delivery Dt. Pkgs Weight Rate Amount,
// each followed by a stacked "ST CHARGES ... 100.00" line (Rule 5b: same consignment).
import { normDate, toNumber, normVehicle, normLaserCode } from '../repair.js';
import { labelValue, amountInWords, hasRcmStatement, gstAmounts, transporterGstin, transporterPan, fullText, tok, rereadRightOf, fixNums, AMOUNT_RE } from '../common.js';
import { findLine, locateColumns, splitCells, cellValue, rowBand, medianPitch, WL } from '../table.js';

export const id = 'prakash-parivahan';

export const match = pages => /PRAKASH\s*PARIVAHAN/i.test(fullText(pages[0])) && /Being the cost of transportation/i.test(fullText(pages[0]));

const LR_RE = /^\d{3,5}\/\d{2}-\d{2}$/;
const normLR = s => {
  const t = String(s || '').toUpperCase().replace(/[^0-9/\-]/g, '');
  const m = t.match(/(\d{3,5})\/?(\d{2})-?(\d{2})/);
  if (!m) return null;
  const v = `${m[1].padStart(4, '0')}/${m[2]}-${m[3]}`;
  return LR_RE.test(v) && +m[3] === +m[2] + 1 ? v : null;
};

export async function extract(pages) {
  const page = pages[0];
  const t = fullText(page);
  const out = { line_items: [], _template: id, transporter_name: 'PRAKASH PARIVAHAN' };
  const pan = transporterPan(page);
  out.pan_number = pan;
  out.transporter_gstin = transporterGstin(page, pan);
  // Invoice No. is often under the transporter's stamp: re-read right of the label.
  const invL = page.lines.findIndex(l => /Inv\w*\s*N\w*\.?\s*[:+]/i.test(l.text) || /Invoice\s*No/i.test(l.text));
  let inv = invL >= 0 ? normLR((page.lines[invL].text.match(/[:+]\s*(.+)$/) || [])[1]) : null;
  if (!inv) {
    // "Invoice No." is printed directly above "Invoice Dt." (which OCR finds reliably);
    // the stamp often merges it into the buyer line. Re-read the label block above Dt.
    const { ocrRegion } = await import('../ocr.js');
    const dtIdx = page.lines.findIndex(l => /Invoice\s*Dt/i.test(l.text));
    const dtLine = page.lines[dtIdx];
    const w = dtLine && dtLine.words.find(x => /^Invoice$/i.test(x.text));
    if (w) {
      const h = dtLine.bottom - dtLine.top;
      for (const psm of [6, 4]) {
        const txt = await ocrRegion(page, { left: w.left - 20, top: dtLine.top - h * 2.6, width: page.width - w.left - 40, height: h * 3.6 }, { psm });
        const m = txt.match(/No\.?\s*[:;.]?\s*(\d{3,5}\s*\/\s*\d{2}\s*-\s*\d{2})/i);
        inv = normLR(m && m[1]);
        if (inv) break;
      }
    }
  }
  out.invoice_number = inv;
  const dt = labelValue(page, /Invoice\s*Dt\.?\s*:?\s*([\d/.\- ]{6,12})/i);
  out.invoice_date = dt ? normDate(dt.value.replace(/\s/g, '')) : null;
  if (!out.invoice_date && dt) out.invoice_date = normDate(await rereadRightOf(page, dt.line, /Dt\.?\s*:?/i, 400, WL.date));
  const sac = labelValue(page, /\[SAC\]\s*:?\s*(\d{6})/i);
  out.sac_printed = sac ? sac.value : null;
  const ms = page.lines.findIndex(l => /^\W*M\/s/i.test(l.text));
  if (ms >= 0) {
    out.buyer_name = page.lines[ms + 1]?.text.replace(/Invoice.*$/i, '').trim() || null;
    const addr = [];
    for (let i = ms + 2; i < ms + 5; i++) { const l = page.lines[i]?.text || ''; if (/GSTIN|Being/i.test(l)) break; addr.push(l.replace(/(Invoice\s*Dt|Station|Service A\/c).*$/i, '').trim()); }
    out.address = addr.join(', ').replace(/\s+/g, ' ') || null;
  }
  const lh = page.lines.slice(0, 6).map(l => l.text).filter(x => /LANE|FLOOR|KOLKATA-\d/i.test(x)).map(x => x.replace(/GSTIN.*$/i, '').trim());
  out.party_reg_addr = lh.length ? lh.join(', ') : null;
  out.fo_no = tok.fo((labelValue(page, /FO\s*No\.?\s*-?\s*(F.{9,14})/i) || {}).value || '');
  out.words = amountInWords(page);
  const tot = page.lines.find(l => /\bTOTAL\b/.test(l.text) && /RUPEES|ONLY/i.test(l.text)) || page.lines.find(l => /^\s*TOTAL\b/i.test(l.text));
  const totNums = tot ? (fixNums(tot.text).match(AMOUNT_RE) || []) : [];
  out.net_payable = totNums.length ? toNumber(totNums[totNums.length - 1]) : null;
  out.rcm_statement = hasRcmStatement(t);
  Object.assign(out, gstAmounts(page));
  const from = t.match(/transportation of material from\s+([A-Z\- ]+)/i);
  out._route_from = from ? from[1].trim() : null;

  const h = findLine(page, /C\.?N\.?\s*Date.*Lorry/i);
  const end = findLine(page, /ENCL|CGST|RUPEES/i, { after: h });
  if (h >= 0) {
    const cols = locateColumns(page, h, [
      { field: 'date', header: /^C\.?N\.?Date$/i }, { field: 'lr', header: /^C\.?N\.?No\.?$/i }, { field: 'inv', header: /^Invoice$/i },
      { field: 'dest', header: /^Destination$/i }, { field: 'lorry', header: /^Lorry$/i }, { field: 'deliv', header: /^Delivery$/i },
      { field: 'pkgs', header: /^Pkgs$/i }, { field: 'wt', header: /^Weight$/i }, { field: 'rate', header: /^Rate/i }, { field: 'amount', header: /^Amount$/i }
    ], { minCols: 5 });
    const col = f => cols && cols.find(c => c.field === f);
    const DATE_W = /\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4}/;
    const rows = [];
    for (let i = h + 1; i < (end < 0 ? page.lines.length : end); i++) {
      const l = page.lines[i];
      if (/ST\s*CHARGE/i.test(l.text)) {
        const n = tok.amounts(l.text); if (rows.length && n.length) rows[rows.length - 1].st = n[n.length - 1];
        continue;
      }
      if (tok.date(l.text)) rows.push({ line: l, st: null });
    }
    const pitch = medianPitch(rows.map(r => rowBand(r.line, DATE_W)));
    for (const r of rows) {
      const line = r.line, band = rowBand(line, DATE_W, pitch);
      const cells = cols ? splitCells(line, cols) : {};
      const date = tok.date(line.text);
      const lr = await cellValue(page, band, col('lr'), (line.text.match(/\b\d{3,5}\/\d{2}-\d{2}\b/) || [null])[0] || (cells.lr && cells.lr.text), normLR, '0123456789/-');
      const inv = await cellValue(page, band, col('inv'), tok.laser(line.text) || (cells.inv && cells.inv.text), s => normLaserCode(s) || tok.laser(String(s || '')), WL.code);
      const veh = await cellValue(page, band, col('lorry'), tok.vehicle(line.text) || (cells.lorry && cells.lorry.text), normVehicle, WL.vehicle);
      const nums = tok.amounts(line.text);
      const amt = await cellValue(page, band, col('amount'), nums.length ? nums[nums.length - 1] : null, toNumber, WL.number);
      const rate = nums.length >= 2 ? nums[nums.length - 2] : null;
      const wt = (line.text.match(/(\d{1,3}\.\d{3})\s*MT/i) || [])[1];
      const dest = cells.dest ? cells.dest.text.replace(/[^A-Z ]/gi, ' ').replace(/\s+/g, ' ').trim() : null;
      out.line_items.push({
        date, truck_no: veh.value, fo_no: null, description: dest || null, lr_no: lr.value, type: null, gatepass_no: null,
        our_invoice_number: inv.value, freight: amt.value, st_charges: r.st && r.st > 0 ? r.st : null,
        _weight: wt ? toNumber(wt) : null, _rate_shown: rate, _rate_fixed: /FIXE?D/i.test(line.text), _goods: /DRUM/i.test(line.text) ? 'DRUM' : null,
        _src: { lr: lr.source, inv: inv.source, veh: veh.source, amt: amt.source }
      });
    }
  }
  const stSum = out.line_items.reduce((a, r) => a + (r.st_charges || 0), 0);
  out.st_charges = stSum || null;
  const fr = out.line_items.map(r => r.freight);
  out.bill_freight_val = fr.length && fr.every(x => x !== null) ? fr.reduce((a, b) => a + b, 0) : null;
  out.to_place_name = out.line_items.find(r => r.description)?.description || null;
  out.item_name = null; // only a package type ("DRUM") is printed
  out.drum_qty = out.line_items.find(r => r._weight)?._weight ?? null;
  return out;
}
