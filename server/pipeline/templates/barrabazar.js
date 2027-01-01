// Barrabazar Logistics Pvt Limited "FREIGHT INVOICE" (landscape scan, auto-rotated).
// Row: "Bill for <SAC> <CN BLPL/nnnn/yy-yy> <d-Mon-yy> <FROM> <TO> <LP code> <vehicle> <item> <pkg> <qty|Fixed> <amount>"
import { normDate, toNumber, normVehicle } from '../repair.js';
import { labelValue, amountAfter, amountInWords, hasRcmStatement, gstAmounts, transporterGstin, transporterPan, fullText, tok, rereadRightOf } from '../common.js';
import { ocrRegion } from '../ocr.js';
import { WL } from '../table.js';

export const id = 'barrabazar';
export const match = pages => /Barrabazar\s*Logistics/i.test(fullText(pages[0]));

const normBill = s => { const m = String(s || '').toUpperCase().replace(/\s/g, '').match(/BL\/K\/(\d{3,5})\/(\d{2})-(\d{2})/); return m ? `BL/K/${m[1]}/${m[2]}-${m[3]}` : null; };

export async function extract(pages) {
  const page = pages[0];
  const t = fullText(page);
  const out = { line_items: [], _template: id, transporter_name: 'Barrabazar Logistics Pvt Limited' };
  const pan = transporterPan(page);
  out.pan_number = pan;
  out.transporter_gstin = transporterGstin(page, pan);
  const bill = labelValue(page, /Bill\s*No\.?\s*:?\s*(BL\S+)/i);
  out.invoice_number = bill ? normBill(bill.value) : null;
  if (!out.invoice_number && bill) out.invoice_number = normBill(await rereadRightOf(page, bill.line, /No\.?\s*:?/i, 600, WL.code));
  const dt = labelValue(page, /Bill\s*Date\s*:?\s*(\d{1,2}-[A-Za-z]{3}-\d{2,4})/i);
  out.invoice_date = dt ? normDate(dt.value) : null;
  out.fo_no = tok.fo((labelValue(page, /FO\s*NO\s*-?\s*(F.{9,14})/i) || {}).value || '');
  const bt = page.lines.findIndex(l => /Bill\s*To/i.test(l.text));
  if (bt >= 0) {
    out.buyer_name = page.lines[bt + 1]?.text.replace(/Bill\s*Date.*$/i, '').replace(/^\W+/, '').trim() || null;
    const addr = [];
    for (let i = bt + 2; i < bt + 4; i++) addr.push((page.lines[i]?.text || '').replace(/PO\s*No.*$/i, '').trim());
    out.address = addr.join(', ') || null;
  }
  const lh = page.lines.slice(0, 6).map(l => l.text).filter(x => /Sarani|Kolkata\s*-\s*\d/i.test(x)).map(x => x.replace(/^\W+/, '').trim());
  out.party_reg_addr = lh.length ? lh.join(', ') : null;
  out.net_payable = amountAfter(page, /Total\s*Value\s*\(?NET\)?/i);
  out.bill_freight_val = out.net_payable;
  out.words = amountInWords(page);
  out.rcm_statement = hasRcmStatement(t);
  Object.assign(out, gstAmounts(page));
  const sac = t.match(/\b(99\d{4})\b/); out.sac_printed = sac ? sac[1] : null;

  for (const l of page.lines) {
    const cn = l.text.match(/BLPL\s*\/\s*(\d{3,5})\s*\/\s*(\d{2}-\d{2})/i);
    if (!cn) continue;
    const date = tok.date(l.text);
    let veh = tok.vehicle(l.text.replace(/\\/g, ''));
    if (!veh) {
      const w = l.words.find(x => /LP\d|L[P1]2/i.test(x.text));
      if (w) veh = tok.vehicle(await ocrRegion(page, { left: w.left + w.width + 5, top: l.top - 10, width: 380, height: l.bottom - l.top + 20 }, { psm: 7, whitelist: WL.vehicle }));
    }
    const nums = tok.amounts(l.text);
    const route = (l.text.match(/\d{2,4}\s+([A-Za-z]+)\s+([A-Za-z]+)\s+L/) || []);
    out.line_items.push({
      date, truck_no: veh, fo_no: null, description: route[2] ? `${route[1]} ${route[2]}` : null,
      lr_no: `BLPL/${cn[1]}/${cn[2]}`, type: null, gatepass_no: null, our_invoice_number: tok.laser(l.text),
      freight: nums.length ? nums[nums.length - 1] : null, st_charges: null, _rate_fixed: /Fixed/i.test(l.text),
      _goods: (l.text.match(/\b(Conductor|Cable|Wire|Drum)s?\b/i) || [null])[0]
    });
  }
  // A single consignment whose amount is unreadable: the printed NET total is that row's amount
  if (out.line_items.length === 1 && out.line_items[0].freight === null) out.line_items[0].freight = out.net_payable;
  out.to_place_name = out.line_items[0]?.description?.split(' ').pop() || null;
  out.item_name = out.line_items.find(r => r._goods)?._goods || null;
  return out;
}
