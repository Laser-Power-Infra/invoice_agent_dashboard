# Invoice pipeline (replaces the n8n workflow M_IN_INVOICE)

Every new PDF in the Drive folder (or a dashboard upload) goes through:

1. **OCR, no AI**: poppler renders pages at 300 dpi, Tesseract 5 (eng model pinned to tessdata_fast 4.1.0) reads them.
2. **Rules, no AI**: a transporter template if one matches (`templates/`), else the layout-free extractor (`generic.js`: label synonyms + ERP-guided row search).
3. **Gate** (`checks.js`): required fields, row sum + ST = total, total = amount in words, GSTIN checksum, invoice-number year = invoice-date year.
4. **ERP** (`erp.js`, `index.js`): the n8n validation code run verbatim (`n8nCode.js`), plus strict LR and missing-row checks.
4b. **Decided without AI** (when reading the bill again could not change the result):
   - **NOT FOUND**: the FO / sale-bill codes are printed in exact format, none is in the ERP, and no ERP record one character away belongs to this bill (same FO or truck).
   - **FAIL**: every field was read and is self-consistent, and the only failures are truck numbers that differ from the ERP plate in 2+ characters.
   Duplicate bills are never skipped; reprocess by hand with `POST /api/pipeline/process/:fileId?force=1`.
4c. **Party name vs GSTIN** (extra check, rules and AI): if the bill's GSTIN belongs in `party_db` to a different party than the printed name, the bill FAILS ("Party Name / GSTIN Mismatch" under Failed in AI SUMMRY). A GSTIN missing from `party_db` is only a warning.
5. **Gemini fallback** (`gemini.js`): only if step 3 or 4 fails. Same model and prompt as n8n (`geminiPrompt.txt`), then the same ERP checks.
6. **Sheet rows** (`sheetRows.js`): the n8n "Append row" column expressions (`n8nSheets.json`) evaluated as-is.
7. **Write** (`service.js`): `live` mode appends to the Sheet and sends the same notifications as n8n. Every run is logged to MySQL table `pipeline_runs`.

## Settings (server/.env)

| Variable | Meaning |
|---|---|
| `PIPELINE_ENABLED` | `true` starts the Drive poll and processing |
| `PIPELINE_MODE` | `shadow` (default): process and log only, no Sheet writes. `live`: write the Sheet like n8n. **Turn n8n off before `live`.** |
| `PIPELINE_POLL_SECONDS` | Drive poll interval (default 60) |
| `PIPELINE_START_FROM` | ISO time for the very first poll (default: now; history is never reprocessed) |
| `ERP_MYSQL_HOST / _PORT / _USER / _PASSWORD / _DATABASE` | ERP database (Aiven, SSL) |
| `GEMINI_API_KEY` | Gemini key for the fallback (without it such bills stop at `NEEDS_AI`) |
| `PIPELINE_TZ` | timezone for `upload_date` (default Asia/Kolkata, same as the n8n rows) |

`MYSQL_*` stays the dashboard database; `pipeline_runs` is created there.

## API

- `GET /api/pipeline/status`: mode, queue, last poll, totals
- `GET /api/pipeline/runs?limit=50`: recent runs (status, method RULES/AI, reason)
- `GET /api/pipeline/runs/:fileId`: one run with its invoice JSON, sheet rows and validation
- `POST /api/pipeline/process/:fileId?force=1`: (re)process one Drive PDF

Run statuses: `DONE`, `NOT_FOUND`, `NEEDS_AI` (rules failed, no Gemini key), `AI_ERROR`, `ERROR`, `PROCESSING`.

A bill that stops half-way never blocks the others. It is retried on its own:
- `NEEDS_AI`: once `GEMINI_API_KEY` is set (after a restart).
- `AI_ERROR` / `ERROR`: after 10, 20, 30... minutes, up to `PIPELINE_MAX_ATTEMPTS` (6) tries.

In live mode the dashboard gets the n8n "API Key not Working" alert on the first failure. A retry never appends a Sheet row twice.

## 8. ERP master data load (`erpLoad.js`)

Replaces the n8n workflow "Invoice Loading erp to db" (it crashed on the 32k-row GRN sheet
after emptying `grn_data`). Reads the sheets of `N8n_ALL INVOICE DETAILS` and loads:

| Table | Sheet | Row kept only if |
|---|---|---|
| `fo_engine` | FO ENGINE | FO number, FO date and **Qty Lift** present |
| `grn_data` | GRN | GRN number and GRN date present |
| `sales_reg_data` | SALES_REG_DATA | sale bill number and date present |
| `purchase_invoice_data_interlock` | Purchase_invoice_data | voucher no. and date present |
| `party_db` | Tranporter Master | ACC CODE and ACC NAME present |

- Only the listed columns are loaded (plus `waybill_number`, `freight_order_rate`, `gstinno`,
  `country`, which the invoice checks read). Values are read unformatted, so the GRN sheet's
  date-formatted quantities load as numbers. Dates are stored as `yyyy-mm-dd`.
- Dated tables keep the previous and current financial year (from 1 April of the previous FY).
  Exact duplicate rows are dropped; item rows of one bill are all kept.
- Each table loads into `<table>_new` and is swapped in with one `RENAME TABLE`; on any error
  the live table stays as it was. A load below 50% of the live row count is refused (`--force`).

Run: `node scripts/loadErpData.js` (dry run), `--apply` to load, optionally table names.
API: `POST /api/erp/load` (`?tables=grn_data`, `?dryRun=1`), `GET /api/erp/load/status`.
Automatic: `ERP_LOAD_INTERVAL_HOURS=24` in `.env`.
