// Builds the exact Gemini output schema from template + Freight Order page data,
// applying the prompt's derivation / hardcode / default rules in code.
import { normPAN, normFO, isLaserGstinOrPan, stateCodeFromGstin, isBlank } from './repair.js';
import { gstinChecksumOk } from './checks.js';

export const OUR_REG_ADDR = '19th Floor, Adventz Infinty@ 5,BN BLOCK Saltlake Sector - v,Kolkata,700091.';

const has = (s, re) => re.test(String(s || ''));
const DHUL = /DHULAG\w*|DHULAGOR\w*|POLY\s*-?\s*PARK/i, KGP = /KHARAGPUR|\bKGP\b/i, HWH = /HOWRAH/i;

// tnature for one route (from, to) per the prompt's step 1; gatepass fallback step 2.
function tnatureFor(from, to, any, code) {
  const all = `${from || ''} ${to || ''} ${any || ''}`;
  const isPlant = s => has(s, DHUL) || has(s, HWH);
  if ((has(all, KGP)) && (has(all, DHUL) || has(all, HWH))) return 'Interlock transfer';
  if (from && isPlant(from) && to && !isPlant(to) && !has(to, KGP)) return 'Sales Related';
  if (from && !isPlant(from) && !has(from, KGP) && to && (has(to, DHUL) || has(to, KGP) || has(to, HWH))) return 'Purchase related';
  if (!has(all, KGP) && !has(all, DHUL) && !has(all, HWH) && code) {
    if (/^L[12]/.test(code)) return 'Interlock transfer';
    if (/^BS26/.test(code)) return 'Purchase related';
    if (/^L[PKT]/.test(code)) return 'Sales Related';
  }
  return null;
}

function seriesFor(tn, from, to, code) {
  if (tn === 'Purchase related') return 'INWARD';
  if (tn === 'Sales Related') return 'OUTWARD';
  if (tn === 'Interlock transfer') {
    if (has(from, KGP) && (has(to, DHUL) || has(to, HWH))) return 'INWARD';
    if ((has(from, DHUL) || has(from, HWH)) && has(to, KGP)) return 'OUTWARD';
  }
  if (code) { if (/^(L[12]|BS26)/.test(code)) return 'INWARD'; if (/^L[PKT]/.test(code)) return 'OUTWARD'; }
  return null;
}

// "M/s. LASER POWER & INFRA LIMITED <stamp noise>" -> "LASER POWER & INFRA LIMITED"
const cleanBuyer = b => {
  if (isBlank(b)) return null;
  let s = String(b).replace(/^\W*(M\/s\.?|Messers:?|To,?)\s*/i, '').trim();
  const m = s.match(/^(.*?\b(LIMITED|LTD\.?|PVT\.?\s*LTD\.?))\b/i);
  return (m ? m[1] : s).trim() || null;
};

const collapse = arr => (arr.length && arr.every(v => v === arr[0]) ? arr[0] : (arr.length ? arr : null));

export function derive(raw, fo, allText) {
  const t = String(allText || '');
  const gstin = isLaserGstinOrPan(raw.transporter_gstin) ? null : raw.transporter_gstin || null;
  let pan = isLaserGstinOrPan(raw.pan_number) ? null : normPAN(raw.pan_number);
  const panPrinted = !!pan;
  // A checksum-valid GSTIN is the stronger reading of the PAN (chars 3-12)
  if (gstin && gstinChecksumOk(gstin) && (!pan || pan !== gstin.slice(2, 12))) pan = gstin.slice(2, 12);
  if (!pan && gstin) pan = gstin.slice(2, 12);

  // FO number: FO page wins on conflict (Rule 8)
  const foPageNo = fo?.fo_no || null;
  const masterFo = foPageNo || normFO(raw.fo_no) || null;
  const items = (raw.line_items || []).map(r => ({
    date: r.date ?? null, truck_no: r.truck_no ?? null, fo_no: r.fo_no || masterFo, description: r.description ?? null,
    lr_no: r.lr_no ?? null, type: r.type || fo?.carriage_type || null, gatepass_no: r.gatepass_no ?? null,
    our_invoice_number: r.our_invoice_number ?? null, freight: r.freight ?? null, st_charges: r.st_charges ?? null
  }));

  // FO page fields: scalars for one order row, aligned arrays for several
  const rows = fo?.rows || [];
  const foField = k => rows.length === 0 ? null : rows.length === 1 ? rows[0][k] ?? null : rows.map(r => r[k] ?? null);
  let foTo = foField('fo_to_place');
  // To place unreadable in the FO table but the bill's destination is printed in the FO Remark
  if (rows.length === 1 && !foTo && fo?.remark && raw.to_place_name) {
    const d = raw.to_place_name.split(/\s+to\s+|\s+/i).pop();
    if (d && new RegExp(d.slice(0, 5), 'i').test(fo.remark)) foTo = d.charAt(0) + d.slice(1).toLowerCase();
  }

  // tnature / series per row
  const foFrom = rows[0]?.fo_from_place || null;
  const tn = [], se = [];
  for (const r of items) {
    const code = r.gatepass_no || (Array.isArray(r.our_invoice_number) ? r.our_invoice_number[0] : r.our_invoice_number);
    let from = foFrom || raw._route_from || (r.description && r.description.split(/\s+to\s+/i)[1] ? r.description.split(/\s+to\s+/i)[0] : null);
    let to = (rows[0]?.fo_to_place) || (r.description && r.description.split(/\s+to\s+/i).pop()) || raw.to_place_name;
    if (!from && /from\s*-?\s*KOLKATA/i.test(t) && /FROM\s+LASER\s+DHULAGARH/i.test(fo?.remark || '')) from = 'Dhulagarh';
    const n = tnatureFor(from, to, fo?.remark, code);
    tn.push(n); se.push(seriesFor(n, from, to, code));
  }

  const gst = { c: raw.cgst_amount ?? null, s: raw.sgst_amount ?? null, i: raw.igst_amount ?? null };
  const stax = stateCodeFromGstin(gstin);
  let rcm = null;
  if (raw.rcm_statement) rcm = '5%';
  else if (gst.c === null && gst.s === null && gst.i === null) rcm = stax === '19' ? '5%' : null;
  let gstType = null;
  if (gst.i !== null && gst.c === null && gst.s === null) gstType = 'IGST';
  else if (gst.c !== null && gst.s !== null && gst.i === null) gstType = 'CGST_SGST';
  else if (gst.c === null && gst.s === null && gst.i === null && raw.gst_label) gstType = 'NONE';

  const tdsChar = gstin ? gstin[5] : (panPrinted ? pan[3] : null);
  const tds = tdsChar === 'P' || tdsChar === 'H' ? '1%' : (tdsChar === 'C' || tdsChar === 'F' ? '2%' : null);
  const material = fo?.material_text || '';
  const stInv = raw.st_charges ?? (items.some(r => r.st_charges) ? items.reduce((a, r) => a + (r.st_charges || 0), 0) : null);

  return {
    invoice_number: raw.invoice_number ?? null,
    invoice_date: raw.invoice_date ?? null,
    buyer_name: cleanBuyer(raw.buyer_name),
    transporter_name: raw.transporter_name ?? null,
    transporter_gstin: gstin,
    pan_number: pan,
    driver_num: null,
    to_place_name: raw.to_place_name || foTo || null,
    address: raw.address ?? null,
    item_name: raw.item_name && !/^DRUMS?$/i.test(raw.item_name) ? raw.item_name : null,
    drum_qty: raw.drum_qty ?? null,
    fo_order_number: foField('fo_order_number'),
    fo_from_place: foField('fo_from_place'),
    fo_to_place: foTo,
    fo_rate: foField('fo_rate'),
    fo_qty: foField('fo_qty'),
    fo_order_value: foField('fo_order_value'),
    line_items: items,
    party_code: null,
    party_name: raw.transporter_name ?? null,
    party_slno: null,
    party_reg_addr: raw.party_reg_addr ?? null,
    our_slno: null,
    our_reg_addr: OUR_REG_ADDR,
    fo_no: masterFo,
    tnature: collapse(tn),
    Expense_acc_code: null,
    Expense_acc_name: /DRUM/i.test(material + '\n' + t) ? 'Drump' : 'Raw Material',
    Sub_acc_code: null,
    Sub_acc_name: cleanBuyer(raw.buyer_name),
    service_acc_name: /TRANSPORT|TRANFPORT/i.test(t) ? 'GOODS TRANFORT' : null,
    sac_code: raw.sac_printed ? `SAC_${raw.sac_printed}` : 'SAC_996791',
    series: collapse(se),
    div_code: 'UNIT1',
    addon_code_str: 'GST15',
    stax_code_str: stax,
    bill_freight_val: raw.bill_freight_val ?? null,
    taxable_value: null,
    tds_percent: tds,
    tds_value: null,
    net_payable: raw.net_payable ?? null,
    RCM: rcm,
    cgst_amount: gst.c,
    sgst_amount: gst.s,
    igst_amount: gst.i,
    gst_type: gstType,
    Service_acc_code: null,
    st_charges: stInv || null
  };
}

export { isBlank };
