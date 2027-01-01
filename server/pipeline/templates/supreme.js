// SUPREME ROAD TRANSPORT PVT. LTD. "TRANSPORTATION BILL" (landscape, auto-rotated).
// Row: CN No | CN Date | consignor Invoice No | Source | Destination | Vehicle | Description | Div | Pkgs |
//      Weight Actual | Charged | Rate (PMT) | Freight | Oth1 | Oth2 | Gross Amount
import { normDate, toNumber, normVehicle } from '../repair.js';
import { labelValue, amountAfter, amountInWords, hasRcmStatement, gstAmounts, transporterGstin, transporterPan, fullText, tok, fixNums, AMOUNT_RE } from '../common.js';

export const id = 'supreme-road';
export const match = pages => /SUPREME\s*ROAD\s*TRANSPORT/i.test(fullText(pages[0]));

export async function extract(pages) {
  const page = pages[0];
  const t = fullText(page);
  const out = { line_items: [], _template: id, transporter_name: 'SUPREME ROAD TRANSPORT PVT. LTD.' };
  const pan = transporterPan(page);
  out.pan_number = pan;
  out.transporter_gstin = transporterGstin(page, pan);
  const bill = labelValue(page, /Bill\s*No\.?\s*[.:]*\s*([A-Z0-9]{8,})/i);
  out.invoice_number = bill ? bill.value : null;
  const dt = labelValue(page, /\bDate\s*:\s*([\d/.\-]{8,10})/i);
  out.invoice_date = dt ? normDate(dt.value) : null;
  const sac = labelValue(page, /SAC\s*CODE\s*:?-?\s*(\d{6})/i);
  out.sac_printed = sac ? sac.value : null;
  const billing = page.lines.find(l => /M\/s/i.test(l.text));
  out.buyer_name = billing ? (billing.text.match(/M\/s[._\s]+(LASER[^M]*?LIMITED)/i) || [])[1] || null : null;
  out.address = null;
  const lh = page.lines.slice(0, 5).map(l => l.text).filter(x => /Floor|Flat|Orissa|Jharsuguda/i.test(x)).map(x => x.replace(/^\W+/, '').trim());
  out.party_reg_addr = lh.length ? lh.join(', ') : null;
  const totLine = page.lines.find(l => /^\s*Total\b/i.test(l.text) && /\d{3,}\.\d{2}/.test(l.text));
  const tn = totLine ? (fixNums(totLine.text).match(AMOUNT_RE) || []).map(toNumber).filter(n => n > 1000) : [];
  out.bill_freight_val = tn.length ? tn[tn.length - 1] : null;
  out.net_payable = amountAfter(page, /GRAND\s*TOTAL/i);
  out.round_off = amountAfter(page, /Round\s*Off/i);
  out.words = amountInWords(page);
  out.rcm_statement = hasRcmStatement(t) || /GST\s*5%\s*\(RCM\)/i.test(t);
  Object.assign(out, gstAmounts(page));
  out.fo_no = null; // the FO number is only on the attached FREIGHT ORDER page

  for (const l of page.lines) {
    const m = l.text.match(/^\W*(\d{6})\s+(\d{1,2}\/\d{1,2}\/\d{2,4})\s+(\S+)\s+([A-Z]+)\s+([A-Z]+)\s+(\S+)/i);
    if (!m) continue;
    const vehRaw = m[6].replace(/\)/g, 'J');
    const nums = (fixNums(l.text).match(AMOUNT_RE) || []).map(toNumber);
    const wts = l.text.match(/\b\d{1,3}\.\d{3}\b/g) || [];
    const rate = nums.length >= 3 ? nums[nums.length - 3] : null;
    out.line_items.push({
      date: normDate(m[2]), truck_no: normVehicle(vehRaw), fo_no: null, description: `${m[4]} ${m[5]}`, lr_no: m[1], type: null,
      gatepass_no: null, our_invoice_number: null, // consignor's invoice (e.g. F226122157) is not a LASER code
      freight: nums.length >= 2 ? nums[nums.length - 2] : null, st_charges: null,
      _weight: wts.length ? toNumber(wts[wts.length - 1]) : null, _rate: rate, _rate_per_mt: true, _rate_fixed: false,
      _goods: (l.text.match(/ALU\.?\s*INGOT/i) || [null])[0]
    });
  }
  out.to_place_name = out.line_items[0]?.description?.split(' ').pop() || null;
  out.item_name = out.line_items.find(r => r._goods)?._goods || null;
  return out;
}
