// "Kolkata billing software" layout used by SRI GANAPATI TRANSPORT CORPORATION (table rows)
// and S.N.P. LOGISTIC (block rows: "Cn # : ... Trk # ... Invoice No : ...").
// Common header: To, / Bill No. / Bill Dt. / Ref. No. (FO) / SAC Code / Consignment Total /
// I-GST S-GST C-GST lines / Net|Total Bill Amount / Rupees ... Only / RCM statement.
import { normDate, normFO, toNumber, normVehicle, normLaserCode, expandLaserCodes } from '../repair.js';
import { labelValue, amountAfter, amountInWords, hasRcmStatement, gstAmounts, transporterGstin, transporterPan, fullText, tok, rereadRightOf } from '../common.js';
import { findLine, locateColumns, splitCells, cellValue, rowBand, medianPitch, WL } from '../table.js';

const KNOWN = [
  { name: 'SRI GANAPATI TRANSPORT CORPORATION', marks: [/GANAPATI/i, /Premier Road Carrier/i, /jitukedia/i, /Poddar Court/i] },
  { name: 'S.N.P.LOGISTIC', marks: [/S\.?\s*N\.?\s*P\.?\s*LOGISTIC/i, /snplogistic@/i, /MAHARSHI DEVENDRA/i] }
];

export const id = 'kolkata-bill';

export function match(pages) {
  const t = fullText(pages[0]);
  return /Bill\s*No\.?\s*:/i.test(t) && /Bill\s*Dt/i.test(t) && /(Total|Net)\s*Bill\s*Amount|Consignment\s*Total/i.test(t);
}

function transporterName(t) {
  for (const k of KNOWN) if (k.marks.filter(r => r.test(t)).length >= 2) return k.name;
  const m = t.match(/For\s+([A-Z][A-Z .&]{5,60}?)(?:\s{2,}|\n|$)/);
  return m ? m[1].trim() : null;
}

function letterheadAddress(page) {
  // lines above "ALL DISPUTES"/"To," that look like an address (skip name/phone/email)
  const stop = page.lines.findIndex(l => /ALL DISPUTES|^\s*To,|GSTIN\/Enrolment/i.test(l.text));
  const parts = [];
  for (let i = 0; i < (stop < 0 ? 6 : stop); i++) {
    let t = page.lines[i].text;
    t = t.replace(/(Ph\.?|Phone|E-?mail|Email)\s*(No)?\s*:.*$/i, '').replace(/Premier Road Carrier.*$/i, '').replace(/^[^A-Za-z0-9(]+/, '').trim();
    if (/(Court|Road|Street|Floor|Suite|Kolkata|Sarani|Lane|Address|\d{6})/i.test(t)) parts.push(t.replace(/^Address\s*:\s*/i, ''));
  }
  return parts.length ? parts.join(', ').replace(/\s+/g, ' ').replace(/,\s*,/g, ',') : null;
}

async function header(page, out) {
  const t = fullText(page);
  out.transporter_name = transporterName(t);
  const pan = transporterPan(page);
  out.transporter_gstin = transporterGstin(page, pan);
  out.pan_number = pan;
  const bill = labelValue(page, /Bill\s*No\.?\s*:\s*([A-Z0-9][A-Z0-9/~\-]{4,})/i);
  out.invoice_number = bill ? bill.value.replace(/~/g, '').replace(/[/.\-]+$/, '') : null;
  const dt = labelValue(page, /Bill\s*Dt\.?\s*:\s*([\d/.\-]{8,10})/i);
  out.invoice_date = dt ? normDate(dt.value) : null;
  const ref = labelValue(page, /Ref\W{0,2}\s*No\.?\s*:\s*(.+)$/i);
  out.fo_no = ref ? tok.fo(ref.value) : null;
  if (!out.fo_no && ref) out.fo_no = tok.fo(await rereadRightOf(page, ref.line, /No\.?\s*:/i, 500, WL.code));
  const sac = labelValue(page, /SAC\s*Code\s*:?\s*(\d{6})/i);
  out.sac_printed = sac ? sac.value : null;
  // Buyer and buyer address: "To," then "M/s. ..." then address lines up to the GSTIN/State line
  const to = page.lines.findIndex(l => /^\W*To[,;]/i.test(l.text));
  if (to >= 0) {
    const ms = page.lines.slice(to, to + 3).find(l => /M\/s/i.test(l.text));
    out.buyer_name = ms ? ms.text.replace(/Bill\s*(No|Dt).*$/i, '').replace(/^.*?(M\/s\.?)/i, '$1').trim() : null;
    const addr = [];
    for (let i = to + 2; i < to + 6 && i < page.lines.length; i++) {
      const l = page.lines[i].text;
      if (/Phone|State Name|GSTIN|^\s*\d{2}[A-Z]{5}/i.test(l)) break;
      addr.push(l.replace(/(Bill\s*Dt|Ref\.?\s*(No|Dt)).*$/i, '').trim());
    }
    out.address = addr.join(' ').replace(/\s+/g, ' ').trim() || null;
  }
  out.party_reg_addr = letterheadAddress(page);
  out.bill_freight_val = amountAfter(page, /Consignment\s*Total/i);
  out.st_charges = amountAfter(page, /STATISTICAL\s*CHARGES|ST\s*CHARGES/i);
  out.net_payable = amountAfter(page, /(Net|Total)\s*Bill\s*Amount/i);
  out.words = amountInWords(page);
  out.rcm_statement = hasRcmStatement(t);
  Object.assign(out, gstAmounts(page));
}

async function sgtcRows(page, out) {
  const h = findLine(page, /Cn\.?\s*No.*(Lorry|Destination)/i);
  const end = findLine(page, /Consignment\s*Total/i, { after: h });
  if (h < 0) return;
  const cols = locateColumns(page, h, [
    { field: 'lr', header: /^Cn\.?No\.?$|^Cn\.?$/i },
    { field: 'date', header: /^Date$/i },
    { field: 'inv', header: /^Party'?s?$|^Party's Invoice$/i },
    { field: 'lorry', header: /^Lorry$|^Lorry No\.?$/i },
    { field: 'dest', header: /^Destination$/i },
    { field: 'goods', header: /^Goods$/i },
    { field: 'pkg', header: /^Pkg$/i },
    { field: 'wt', header: /Weight$/i },
    { field: 'rate', header: /^Rate$/i },
    { field: 'amount', header: /^Amount$/i }
  ], { minCols: 5 });
  const col = f => cols && cols.find(c => c.field === f);
  const DATE_W = /\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4}/;
  const rows = [];
  for (let i = h + 1; i < (end < 0 ? page.lines.length : end); i++) {
    const date = tok.date(page.lines[i].text);
    if (date) rows.push({ line: page.lines[i], date, band: rowBand(page.lines[i], DATE_W) });
  }
  const pitch = medianPitch(rows.map(r => r.band));
  const foYY = out.fo_no ? out.fo_no.slice(2, 4) : null;
  const laserOk = s => { const c = normLaserCode(s) || tok.laser(String(s || '')); return c && (!foYY || !/^L[PKT]/.test(c) || c.slice(2, 4) === foYY) ? c : null; };
  for (const { line, date } of rows) {
    const band = rowBand(line, DATE_W, pitch);
    const cells = cols ? splitCells(line, cols) : {};
    const lrText = (line.text.match(/^\W*([A-Z0-9]{2,8})\b/i) || [])[1] || '';
    const lr = await cellValue(page, band, col('lr'), /^\d{3,6}[A-Z]?$/i.test(lrText) ? lrText : (cells.lr && cells.lr.text), s => { const m = String(s || '').toUpperCase().match(/\b\d{3,6}[A-Z]?\b/); return m ? m[0] : null; }, WL.lr);
    const inv = await cellValue(page, band, col('inv'), laserOk(line.text) || (cells.inv && cells.inv.text), laserOk, WL.code);
    const veh = await cellValue(page, band, col('lorry'), tok.vehicle(line.text) || (cells.lorry && cells.lorry.text), s => normVehicle(s), WL.vehicle);
    const amounts = tok.amounts(line.text);
    const amt = await cellValue(page, band, col('amount'), amounts.length ? amounts[amounts.length - 1] : null, s => toNumber(s), WL.number);
    const wt = (line.text.match(/\b\d{1,3}\.\d{3}\b/) || [null])[0];
    const dest = cells.dest ? cells.dest.text.replace(/[^A-Z ]/gi, ' ').replace(/\s+/g, ' ').trim() : null;
    const goods = cells.goods ? cells.goods.text.replace(/[^A-Z ]/gi, ' ').replace(/\s+/g, ' ').trim() : null;
    out.line_items.push({
      date, truck_no: veh.value, fo_no: null, description: dest || null, lr_no: lr.value, type: null, gatepass_no: null,
      our_invoice_number: inv.value, freight: amt.value, st_charges: null,
      _weight: wt ? toNumber(wt) : null, _rate_fixed: /fixe?d/i.test(line.text), _goods: goods, _src: { lr: lr.source, inv: inv.source, veh: veh.source, amt: amt.source }
    });
  }
}

async function snpRows(page, out) {
  // Blocks start at "Cn # :<lr> / Dt:<date> <FROM> To <TO>"
  for (let i = 0; i < page.lines.length; i++) {
    const m = page.lines[i].text.match(/Cn\s*#\s*:?\s*([A-Z0-9/\-]+?)\s*\/?\s*Dt\s*:?\s*([\d/.\-]{8,10})\s*(.*)$/i);
    if (!m) continue;
    const block = page.lines.slice(i, i + 5);
    const trkLine = block.find(l => /Trk\s*#/i.test(l.text));
    const invLine = block.find(l => /Invoice\s*No/i.test(l.text));
    let truck = trkLine ? normVehicle((trkLine.text.match(/Trk\s*#\s*:?\s*([A-Z0-9 \-]{6,14})/i) || [])[1]) : null;
    if (!truck && trkLine) {
      const { ocrRegion } = await import('../ocr.js');
      const w = trkLine.words.find(x => /#/.test(x.text));
      if (w) truck = tok.vehicle(await ocrRegion(page, { left: w.left + w.width, top: trkLine.top - 8, width: 420, height: trkLine.bottom - trkLine.top + 16 }, { psm: 7, whitelist: WL.vehicle }));
    }
    let codes = [];
    if (invLine) {
      const raw = (invLine.text.match(/Invoice\s*No\s*:?\s*(.+?)(?:\/\s*@|@|Rate|$)/i) || [])[1] || '';
      codes = expandLaserCodes(raw.replace(/\s+/g, ''));
      if (!codes.length) {
        const again = await rereadRightOf(page, page.lines.indexOf(invLine), /No\s*:?/i, 420, WL.code);
        codes = expandLaserCodes(again.split('/')[0]);
      }
    }
    const amtLine = invLine || block[block.length - 1];
    const amounts = tok.amounts(amtLine.text);
    const route = m[3].replace(/[^A-Za-z ]/g, ' ').replace(/\s+/g, ' ').trim();
    out.line_items.push({
      date: normDate(m[2]), truck_no: truck, fo_no: null, description: route || null, lr_no: m[1].replace(/[/\-]+$/, ''), type: null,
      gatepass_no: null, our_invoice_number: codes.length > 1 ? codes : (codes[0] || null),
      freight: amounts.length ? Math.round(amounts[amounts.length - 1]) === amounts[amounts.length - 1] ? amounts[amounts.length - 1] : null : null,
      st_charges: null, _rate_fixed: /Fixe?d/i.test(amtLine.text)
    });
  }
  // OCR "12000.98" for 12000.00: confirm the single-row amount against Consignment Total
  if (out.line_items.length === 1 && out.bill_freight_val && out.line_items[0].freight === null) out.line_items[0].freight = out.bill_freight_val;
}

export async function extract(pages) {
  const page = pages[0];
  const out = { line_items: [], _template: id };
  await header(page, out);
  if (/Cn\s*#/i.test(fullText(page))) await snpRows(page, out); else await sgtcRows(page, out);
  const items = out.line_items;
  if (items.length && items.every(r => !r.description)) {
    const to = fullText(page).match(/To\s+([A-Z]{4,})/);
    if (to) items.forEach(r => { r.description = to[1]; });
  }
  out.to_place_name = items.find(r => r.description)?.description || null;
  out.item_name = items.find(r => r._goods)?._goods || null;
  return out;
}
