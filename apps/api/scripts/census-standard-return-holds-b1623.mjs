/**
 * READ-ONLY census for B1623 (owner box 2 evidence): what the standard-return hold doors D1-D3 would meet. The lead runs it under the
 * standing read-only yes for number-only reads, and records the result in Ops. Two queries, run one at a time, every one split by
 * tenant class (`test` = an approved test tenant, `live` = any other tenant; the classification is `scripts/lib/test-tenants.cjs`,
 * passed in as parameters):
 *   Q1  live STANDARD returns (not REJECTED / CANCELLED) on orders that still have a line a cut can reach (a REFUSED order, a live
 *       line with nothing delivered, or a DRAFT invoice), by return status, refund method, credit note or none, and order status
 *   Q2  invoice lines (invoice not VOID / WRITTEN_OFF) with a live QUANTITY credit, from a credit note item or a line-cited return,
 *       by invoice status
 * The output is counts and enum names only: the SQL selects no id, order id, tenant id, slug, name, email or document number (a
 * distinct count of ids is a number), and there is no tenant argument (it counts across every business).
 *
 *   railway run --service postgres node apps/api/scripts/census-standard-return-holds-b1623.mjs
 *   optional: --timeout-s=<1-1800, default 120>  (statement timeout for each query)
 *
 * SAFETY: the session is read-only before any query (`default_transaction_read_only = on`, confirmed with SHOW, exit 2 otherwise)
 * and each query runs in its own BEGIN READ ONLY ... ROLLBACK; `statement_timeout` is set; SELECTs only. The target (redacted) goes
 * to stderr, the JSON to stdout. DATABASE_URL comes from the environment. NEVER RUN FROM AN IMPLEMENTATION SESSION AGAINST
 * PRODUCTION.
 */
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { resolveReportDbUrl } from "./lib/report-db-url.mjs";

const require = createRequire(import.meta.url);
const { TEST_TENANT_SLUGS, TEST_TENANT_PATTERN } = require("../../../scripts/lib/test-tenants.cjs");
const NAME = "census-standard-return-holds-b1623";
export const DEFAULT_TIMEOUT_S = 120;

/** The test-tenant classification as query parameters ($1 = exact slugs, $2 = pattern source); never printed. */
export function classParams() {
  return [[...TEST_TENANT_SLUGS], TEST_TENANT_PATTERN.source];
}

export const CENSUS_SQL = String.raw`-- B1623 census. SELECT only, for a read-only session. Counts and enum names only: no id, order id, tenant id, slug, name, email or number.
-- Q1 live STANDARD returns on orders that still have a line a cut can reach (B1623 box 1 evidence; PROCESSED = the legacy count)
SELECT
  CASE WHEN t.slug = ANY($1::text[]) OR t.slug ~ $2::text THEN 'test' ELSE 'live' END AS tenant_class,
  r.status::text AS return_status,
  CASE WHEN r."refundMethod" IS NULL THEN 'none'
       WHEN r."refundMethod" IN ('CREDIT_NOTE','EXTERNAL_REFUND') THEN r."refundMethod"
       ELSE 'other' END AS refund_method,
  (r."creditNoteId" IS NULL) AS no_credit_note,
  o.status::text AS order_status,
  count(*) AS returns,
  count(DISTINCT r."orderId") AS orders,
  count(DISTINCT r."tenantId") AS tenants
FROM "Return" r
JOIN "Order" o ON o.id = r."orderId"
LEFT JOIN "Tenant" t ON t.id = r."tenantId"
WHERE r.kind = 'STANDARD'
  AND r.status NOT IN ('REJECTED','CANCELLED')
  AND (o.status = 'REFUSED'
    OR EXISTS (SELECT 1 FROM "OrderItem" li
               WHERE li."orderId" = o.id AND li.status <> 'CANCELLED' AND li."deliveredQty" = 0)
    OR EXISTS (SELECT 1 FROM "Invoice" i WHERE i."orderId" = o.id AND i.status = 'DRAFT'))
GROUP BY 1, 2, 3, 4, 5
ORDER BY 1, 2, 3, 4, 5;
-- Q2 invoice lines with a live credit (quantity credit note item, line-cited return, or a money-only credit note item), by invoice status (B1623 box 2 evidence: credited_lines = option A, credited_lines - money_only = option C)
SELECT
  CASE WHEN t.slug = ANY($1::text[]) OR t.slug ~ $2::text THEN 'test' ELSE 'live' END AS tenant_class,
  i.status::text AS invoice_status,
  count(DISTINCT ii.id) AS credited_lines,
  count(DISTINCT ii.id) FILTER (WHERE EXISTS (
    SELECT 1 FROM "CreditNoteItem" ci JOIN "CreditNote" c ON c.id = ci."creditNoteId"
    WHERE ci."invoiceItemId" = ii.id AND c.status <> 'VOID' AND ci.qty > 0)) AS by_credit_note,
  count(DISTINCT ii.id) FILTER (WHERE EXISTS (
    SELECT 1 FROM "ReturnItem" ri JOIN "Return" r ON r.id = ri."returnId"
    WHERE ri."sourceInvoiceItemId" = ii.id AND r.status NOT IN ('REJECTED','CANCELLED'))) AS by_return,
  count(DISTINCT ii.id) FILTER (WHERE NOT EXISTS (
    SELECT 1 FROM "CreditNoteItem" ci JOIN "CreditNote" c ON c.id = ci."creditNoteId"
    WHERE ci."invoiceItemId" = ii.id AND c.status <> 'VOID' AND ci.qty > 0)
    AND NOT EXISTS (
    SELECT 1 FROM "ReturnItem" ri JOIN "Return" r ON r.id = ri."returnId"
    WHERE ri."sourceInvoiceItemId" = ii.id AND r.status NOT IN ('REJECTED','CANCELLED'))) AS money_only,
  count(DISTINCT i.id) AS invoices,
  count(DISTINCT i."tenantId") AS tenants
FROM "InvoiceItem" ii
JOIN "Invoice" i ON i.id = ii."invoiceId"
LEFT JOIN "Tenant" t ON t.id = i."tenantId"
WHERE i.status NOT IN ('VOID','WRITTEN_OFF')
  AND (EXISTS (SELECT 1 FROM "CreditNoteItem" ci JOIN "CreditNote" c ON c.id = ci."creditNoteId"
               WHERE ci."invoiceItemId" = ii.id AND c.status <> 'VOID'
                 AND (ci.qty > 0 OR ci.amount > 0))
    OR EXISTS (SELECT 1 FROM "ReturnItem" ri JOIN "Return" r ON r.id = ri."returnId"
               WHERE ri."sourceInvoiceItemId" = ii.id AND r.status NOT IN ('REJECTED','CANCELLED')))
GROUP BY 1, 2
ORDER BY 1, 2;
`;
export const CENSUS_SQL_SHA256 = createHash("sha256").update(CENSUS_SQL).digest("hex");

export function splitCensusSql(text = CENSUS_SQL) {
  const parts = text.split(/^-- (?=Q\d+ )/m).slice(1);
  return parts.map((p) => ({
    name: p.slice(0, p.indexOf(" ")).toLowerCase(),
    sql: `-- ${p}`.trim(),
  }));
}

export function checkArgs(argv) {
  let timeoutS = DEFAULT_TIMEOUT_S;
  for (const a of argv) {
    const m = /^--timeout-s=(\d+)$/.exec(a);
    if (!m || Number(m[1]) < 1 || Number(m[1]) > 1800) {
      return {
        ok: false,
        message: `unknown or invalid argument: ${a} (usage: [--timeout-s=<1-1800>])`,
      };
    }
    timeoutS = Number(m[1]);
  }
  return { ok: true, timeoutS };
}

/** No stop verdict: the counts are evidence for an owner box, not a gate. 0 on success. */
export function exitCodeFor() {
  return 0;
}

export async function runCensus(client, { timeoutS = DEFAULT_TIMEOUT_S, log = () => {} } = {}) {
  await client.query("SET default_transaction_read_only = on");
  const [{ transaction_read_only: ro }] = (await client.query("SHOW transaction_read_only")).rows;
  if (ro !== "on") throw Object.assign(new Error("session is not read-only"), { exitCode: 2 });
  await client.query(`SET statement_timeout = '${timeoutS}s'`);
  const out = { spec: { sqlSha256: CENSUS_SQL_SHA256 }, timingMs: {} };
  const t0 = Date.now();
  for (const q of splitCensusSql()) {
    const t = Date.now();
    await client.query("BEGIN READ ONLY");
    try {
      out[q.name] = (await client.query(q.sql, classParams())).rows;
    } finally {
      await client.query("ROLLBACK");
    }
    out.timingMs[q.name] = Date.now() - t;
    log(`${NAME}: ${q.name} ${out[q.name].length} rows in ${out.timingMs[q.name]} ms`);
  }
  out.timingMs.total = Date.now() - t0;
  return out;
}

async function main(argv) {
  const args = checkArgs(argv);
  if (!args.ok) {
    console.error(`${NAME}: ${args.message}`);
    return 2;
  }
  const url = resolveReportDbUrl(NAME);
  if (!url) return 2;
  const { Client } = require("pg");
  const client = new Client({ connectionString: url });
  let connected = false;
  try {
    try {
      await client.connect();
      connected = true;
    } catch (e) {
      // only the error code: a connect error message can carry the host
      console.error(`${NAME}: connect failed (${e.code ?? "no code"})`);
      return 1;
    }
    const census = await runCensus(client, { timeoutS: args.timeoutS, log: console.error });
    console.log(JSON.stringify(census, null, 2));
    return exitCodeFor();
  } catch (e) {
    console.error(`${NAME}: ${e.message}`);
    return e.exitCode ?? 1;
  } finally {
    if (connected) await client.end();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (c) => process.exit(c),
    (e) => {
      console.error(e.message);
      process.exit(1);
    },
  );
}
