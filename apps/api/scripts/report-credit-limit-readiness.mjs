/**
 * READ-ONLY, cross-tenant, COUNTS-ONLY credit-limit readiness report (W-1963 C0: "credit limit first").
 * The output never carries a tenant id, slug or name, a customer id or name, or an invoice id or number:
 * every query below returns only counts and a short bucket label, and `runReport` copies only those columns.
 *
 *   (a) `SystemConfig` rows for `credit_limit.enforce_new_orders` and `credit_limit.enforce_delivery`
 *       (read by orders/credit-limit-guard.ts): per key, absent (tenants with no row = tenants minus rows),
 *       "dark", "true" and "other" (every other stored value; never printed).
 *   (b) active `PolicyValue` rows for `credit.approvalThreshold` (policy-registry.ts; `value` is a JSON number
 *       or null; an active row is `supersededAt IS NULL`): count per distinct value.
 *   (c) `Customer.creditLimit` not null: customers, and distinct tenants that have any.
 *   (d) open invoices paid above their total. Basis: overpaid = roundMoney(total - sumConfirmed(payments)) < 0,
 *       via @routeflow/pricing (the classifyInvoiceBalance basis); open = OPEN_INVOICE_STATUSES (SENT, VIEWED,
 *       PARTIAL, OVERDUE). SQL only selects the open invoices with their payments' (amount, status); the money
 *       maths runs in JS. The invoice id is used to group rows and is never copied into the report or output.
 *   (e) customers WITH a credit limit who hold spendable credit on account (`loadAvailableCreditByCustomer`,
 *       customers/available-credit.ts: the wallet's own rule, total > 0), and how many of those are over their
 *       limit today: `loadCreditExposure` (invoices/credit-exposure.ts) gives `counted`; over = `counted > limit`,
 *       the comparison credit-limit-guard.ts makes (exposure > limit, with no order contribution). Both loaders
 *       are imported from the compiled dist, never mirrored. The wallet loader is called in batches over the ids
 *       of customers with a limit; the exposure loader is per customer, so it runs ONLY for customers with a
 *       limit AND credit > 0, one after another. Customer ids stay inside JS for those lookups.
 *   (f) DISTINCT customers with a limit holding OPENING credit: an AdvancePayment with its opening marker
 *       (`legacyDocumentId` not null, finance.prisma "IF-3b PR1", the AdvancePayment twin of isOpeningInvoice in
 *       common/invoiced-sales.ts) and balance > 0, UNION a non-VOID CreditNote raised against an opening invoice
 *       (`Invoice.legacyDocumentId` not null) whose remaining is > 0. The remaining is the wallet's own
 *       `creditNoteRemaining` (customers/available-credit.ts:55, from dist, expiry included), never SQL maths.
 *       A customer with both kinds counts once.
 *   Soft-deleted customers and customers/policies/configs of soft-deleted tenants are excluded everywhere
 *       (`deletedAt IS NULL`, the house pattern), including the tenant total (a)'s "absent" is worked out from.
 *   (d)/(g) also skip opening invoices (`Invoice.legacyDocumentId IS NULL`): the invoice gate excludes them (IF-3c D6).
 *   (g) (d)'s overpaid open invoices that ALSO have an AdvancePayment whose `sourcePaymentId` is one of the
 *       invoice's payments (a per-payment EXISTS in SQL, counted in JS on the same (d) basis).
 *
 * The (e) loaders need a Prisma-shaped client, built here read-only (pg pool option `default_transaction_read_only=on`
 * and a statement timeout) and disconnected in `finally`. Build the compiled output once first:
 *   npm run build -w apps/api
 * A missing or stale dist refuses with exit 2 BEFORE any connection.
 *
 * NEVER RUN FROM AN IMPLEMENTATION SESSION. The owner runs it:
 *
 *   railway run --service postgres node apps/api/scripts/report-credit-limit-readiness.mjs [--json]
 *
 * SAFETY: `default_transaction_read_only = on` is the first statement on the session, `statement_timeout` caps
 * every query, only SELECT appears below, the connection is closed in `finally`, and a missing database url
 * refuses (exit 2) before any connection. The redacted target goes to stderr, so `--json` stdout stays clean.
 */
import { createRequire } from "module";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { roundMoney, sumConfirmed } from "@routeflow/pricing";
import { resolveReportDbUrl } from "./lib/report-db-url.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));

/** The Prisma pool's session options: read-only and capped, set by the server on every pooled connection. */
export const PRISMA_POOL_OPTIONS = "-c default_transaction_read_only=on -c statement_timeout=45s";
export const readOnlyPoolConfig = (connectionString) => ({
  connectionString,
  options: PRISMA_POOL_OPTIONS,
});

export class DistMissingError extends Error {}

/** The two compiled loaders (customers/available-credit.js, invoices/credit-exposure.js) from the Nest build. */
export async function loadDist(distDir = process.env.CLR_DIST_DIR || resolve(HERE, "../dist")) {
  const files = {
    credit: join(distDir, "customers", "available-credit.js"),
    exposure: join(distDir, "invoices", "credit-exposure.js"),
  };
  const build = "run `npm run build -w apps/api` first";
  for (const f of Object.values(files))
    if (!existsSync(f)) throw new DistMissingError(`the compiled output is missing (${build})`);
  const pick = async (file, name) => {
    const mod = await import(pathToFileURL(file).href);
    const fn = mod[name] ?? mod.default?.[name];
    if (typeof fn !== "function")
      throw new DistMissingError(`the compiled output has no ${name}: it is stale (${build})`);
    return fn;
  };
  return {
    loadAvailableCreditByCustomer: await pick(files.credit, "loadAvailableCreditByCustomer"),
    loadCreditExposure: await pick(files.exposure, "loadCreditExposure"),
    creditNoteRemaining: await pick(files.credit, "creditNoteRemaining"),
  };
}

/** Live rows only: not soft-deleted themselves, and not in a soft-deleted tenant (house pattern: t."deletedAt" IS NULL). */
const LIVE_CUSTOMER = (c) => `${c}."deletedAt" IS NULL AND NOT EXISTS (
    SELECT 1 FROM "Tenant" dt WHERE dt.id = ${c}."tenantId" AND dt."deletedAt" IS NOT NULL)`;

export const KEYS = Object.freeze([
  "credit_limit.enforce_new_orders",
  "credit_limit.enforce_delivery",
]);

/** SELECT only. Buckets and value labels are decided in SQL; runReport re-checks them before anything prints. */
export const QUERIES = Object.freeze({
  tenants: `SELECT count(*)::int AS n FROM "Tenant" t WHERE t."deletedAt" IS NULL`,
  systemConfig: `
  SELECT c.key AS key,
         CASE WHEN c.value = 'dark' THEN 'dark' WHEN c.value = 'true' THEN 'true' ELSE 'other' END AS bucket,
         count(*)::int AS n
    FROM "SystemConfig" c JOIN "Tenant" t ON t.id = c."tenantId"
   WHERE t."deletedAt" IS NULL AND c.key IN ('credit_limit.enforce_new_orders', 'credit_limit.enforce_delivery')
   GROUP BY 1, 2`,
  approvalThreshold: `
  SELECT CASE WHEN jsonb_typeof(p.value::jsonb) = 'number' THEN (p.value::jsonb)::text
              WHEN jsonb_typeof(p.value::jsonb) = 'null' THEN 'null' ELSE 'other' END AS value,
         count(*)::int AS n
    FROM "PolicyValue" p JOIN "Tenant" t ON t.id = p."tenantId"
   WHERE t."deletedAt" IS NULL AND p.key = 'credit.approvalThreshold' AND p."supersededAt" IS NULL
   GROUP BY 1`,
  customers: `
  SELECT count(*)::int AS customers, count(DISTINCT c."tenantId")::int AS tenants,
         count(*) FILTER (WHERE c."creditLimit" = 0)::int AS "zeroLimit"
    FROM "Customer" c WHERE c."creditLimit" IS NOT NULL AND ${LIVE_CUSTOMER("c")}`,
  // Open = OPEN_INVOICE_STATUSES (SENT, VIEWED, PARTIAL, OVERDUE). The money maths is JS, not SQL.
  invoices: `
  SELECT i.id AS invoice, i.total AS total, p.amount AS amount, p.status::text AS "paymentStatus",
         EXISTS (SELECT 1 FROM "AdvancePayment" a WHERE a."sourcePaymentId" = p.id) AS "hasAdvance"
    FROM "Invoice" i JOIN "Customer" c ON c.id = i."customerId" -- Invoice.customerId is NOT NULL
    LEFT JOIN "InvoicePayment" p ON p."invoiceId" = i.id
   WHERE i.status::text IN ('SENT', 'VIEWED', 'PARTIAL', 'OVERDUE')
     AND i."legacyDocumentId" IS NULL AND ${LIVE_CUSTOMER("c")}`, // opening invoices are outside the credit limit (IF-3c D6)
  // (e): ids and limits stay inside JS for the loader lookups; never printed.
  limitCustomers: `SELECT c.id AS customer, c."creditLimit" AS "creditLimit" FROM "Customer" c WHERE c."creditLimit" IS NOT NULL AND ${LIVE_CUSTOMER("c")}`,
  // (f): opening marker = legacyDocumentId not null (AdvancePayment, finance.prisma IF-3b PR1).
  openingAdvance: `
  SELECT DISTINCT a."customerId" AS customer
    FROM "AdvancePayment" a JOIN "Customer" c ON c.id = a."customerId"
   WHERE c."creditLimit" IS NOT NULL AND ${LIVE_CUSTOMER("c")}
     AND a."legacyDocumentId" IS NOT NULL AND a.balance > 0`,
  // (f): a non-VOID credit note raised against an OPENING invoice. Its remaining is decided in JS by the wallet's own
  // creditNoteRemaining (dist), which also applies expiry; SQL only narrows the rows.
  openingNotes: `
  SELECT n."customerId" AS customer, n.amount AS amount, n."amountUsed" AS "amountUsed",
         n.status::text AS status, n."expiresAt" AS "expiresAt"
    FROM "CreditNote" n JOIN "Invoice" oi ON oi.id = n."invoiceId" JOIN "Customer" c ON c.id = n."customerId"
   WHERE n.status::text <> 'VOID' AND oi."legacyDocumentId" IS NOT NULL
     AND c."creditLimit" IS NOT NULL AND ${LIVE_CUSTOMER("c")}`,
});

const int = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const BUCKETS = ["absent", "dark", "true", "other"];
const NUMBER_LABEL = /^-?\d+(\.\d+)?$/;

/**
 * Groups invoice x payment rows by invoice (the id never leaves here). Overpaid = roundMoney(total -
 * sumConfirmed(payments)) < 0; `withAdvance` = overpaid AND one of its payments has an advance sourced from it.
 */
export function countOverpaid(rows) {
  const byInvoice = new Map();
  for (const r of rows) {
    const inv = byInvoice.get(r.invoice) ?? {
      total: Number(r.total),
      payments: [],
      advance: false,
    };
    if (r.paymentStatus != null) inv.payments.push({ amount: r.amount, status: r.paymentStatus });
    if (r.hasAdvance === true) inv.advance = true;
    byInvoice.set(r.invoice, inv);
  }
  let overpaid = 0;
  let withAdvance = 0;
  for (const inv of byInvoice.values()) {
    if (roundMoney(inv.total - sumConfirmed(inv.payments)) >= 0) continue;
    overpaid++;
    if (inv.advance) withAdvance++;
  }
  return { overpaid, withAdvance };
}

const BATCH = 500;

/** The Prisma pool: always the read-only config (session options set by the server on every connection). */
export const createPrismaPool = (url, PoolCtor) => new PoolCtor(readOnlyPoolConfig(url));

/** An error as printed: class and code only. The message can carry a row value, so it is never printed. */
export const failureLine = (e) => `${e?.name ?? "Error"}${e?.code ? ` (code ${e.code})` : ""}`;

/** (e): limit customers holding spendable credit, and how many of those are over their limit today. */
export async function countCreditHolders(rows, prisma, loaders) {
  const limits = new Map(rows.map((r) => [r.customer, Number(r.creditLimit)]));
  const ids = [...limits.keys()];
  const holders = [];
  for (let i = 0; i < ids.length; i += BATCH) {
    const credit = await loaders.loadAvailableCreditByCustomer(prisma, ids.slice(i, i + BATCH));
    for (const [id, c] of credit) if (c.total > 0) holders.push(id);
  }
  let overLimit = 0;
  // Per customer, sequential: the exposure loader is one customer at a time.
  for (const id of holders) {
    const { counted } = await loaders.loadCreditExposure(prisma, id);
    if (counted > limits.get(id)) overLimit++;
  }
  return { withCredit: holders.length, overLimit };
}

/** Runs every query on the injected client (read-only session first) and returns the counts only. */
export async function runReport(client, { prisma, loaders } = {}) {
  await client.query("SET default_transaction_read_only = on");
  await client.query("SET statement_timeout = '45s'");
  const rows = async (sql) => (await client.query(sql)).rows;

  const tenants = int((await rows(QUERIES.tenants))[0]?.n);
  const systemConfig = {};
  for (const key of KEYS) systemConfig[key] = { absent: 0, dark: 0, true: 0, other: 0 };
  for (const r of await rows(QUERIES.systemConfig)) {
    if (!KEYS.includes(r.key)) continue;
    const bucket = BUCKETS.includes(r.bucket) && r.bucket !== "absent" ? r.bucket : "other";
    systemConfig[r.key][bucket] += int(r.n);
  }
  for (const key of KEYS) {
    const b = systemConfig[key];
    b.absent = Math.max(0, tenants - b.dark - b.true - b.other);
  }

  const approvalThreshold = {};
  for (const r of await rows(QUERIES.approvalThreshold)) {
    const label =
      r.value === "null" || NUMBER_LABEL.test(String(r.value)) ? String(r.value) : "other";
    approvalThreshold[label] = (approvalThreshold[label] ?? 0) + int(r.n);
  }

  const cust = (await rows(QUERIES.customers))[0] ?? {};
  const inv = countOverpaid(await rows(QUERIES.invoices));
  // (f): distinct limit customers holding an opening advance, UNION a note against an opening invoice with
  // creditNoteRemaining (customers/available-credit.ts:55: non-VOID, unexpired, amount - amountUsed > epsilon) > 0.
  const openingHolders = new Set((await rows(QUERIES.openingAdvance)).map((r) => r.customer));
  if (loaders?.creditNoteRemaining) {
    const now = new Date();
    for (const n of await rows(QUERIES.openingNotes))
      if (loaders.creditNoteRemaining(n, now) > 0) openingHolders.add(n.customer);
  }
  const openingAdvance = openingHolders.size;
  const limitRows = await rows(QUERIES.limitCustomers);
  const credit = loaders
    ? await countCreditHolders(limitRows, prisma, loaders)
    : { withCredit: null, overLimit: null };
  return {
    tenants,
    systemConfig,
    approvalThreshold,
    creditLimit: {
      customers: int(cust.customers),
      tenants: int(cust.tenants),
      zeroLimit: int(cust.zeroLimit),
    },
    creditOnAccount: { ...credit, openingAdvance },
    invoices: { overpaidOpen: inv.overpaid, overpaidWithAdvance: inv.withAdvance },
  };
}

/** The report as plain output lines: one per distinct stored value. */
export function formatReport(report) {
  const lines = [`tenants: ${report.tenants}`];
  for (const key of KEYS)
    for (const b of BUCKETS) lines.push(`${key}  ${b}: ${report.systemConfig[key][b]}`);
  for (const [value, n] of Object.entries(report.approvalThreshold))
    lines.push(`credit.approvalThreshold  ${value}: ${n}`);
  lines.push(`customers with a credit limit: ${report.creditLimit.customers}`);
  lines.push(`tenants with a credit limit: ${report.creditLimit.tenants}`);
  lines.push(
    `customers with a credit limit of 0 (still enforced): ${report.creditLimit.zeroLimit}`,
  );
  lines.push(`open invoices overpaid (paid above total): ${report.invoices.overpaidOpen}`);
  const e = report.creditOnAccount;
  lines.push(
    `limit customers holding credit on account (includes opening credit; read with the opening line below): ${e.withCredit ?? "skipped"}`,
  );
  lines.push(`  of those over their limit today: ${e.overLimit ?? "skipped"}`);
  lines.push(`limit customers holding opening credit: ${e.openingAdvance}`);
  lines.push(
    `overpaid open invoices with an advance from their payment: ${report.invoices.overpaidWithAdvance}`,
  );
  return lines;
}

async function main() {
  const json = process.argv.slice(2).includes("--json");
  // Fail closed BEFORE any connection (B768: the shared report url resolution; target logged to stderr).
  const databaseUrl = resolveReportDbUrl("report-credit-limit-readiness");
  if (!databaseUrl) {
    process.exitCode = 2;
    return;
  }
  let loaders;
  try {
    loaders = await loadDist(); // BEFORE any connection
  } catch (e) {
    console.error(`report-credit-limit-readiness: ${e.message}`);
    process.exitCode = e instanceof DistMissingError ? 2 : 1;
    return;
  }
  const require = createRequire(import.meta.url);
  const { Client, Pool } = require("pg");
  const client = new Client({ connectionString: databaseUrl });
  let pool;
  let prisma;
  try {
    const { PrismaClient } = await import("@prisma/client");
    const { PrismaPg } = await import("@prisma/adapter-pg");
    pool = createPrismaPool(databaseUrl, Pool);
    prisma = new PrismaClient({ adapter: new PrismaPg(pool) });
    await client.connect();
    const report = await runReport(client, { prisma, loaders });
    if (json) console.log(JSON.stringify(report, null, 2));
    else {
      console.log("=== CREDIT LIMIT READINESS (counts only; session was read-only) ===");
      for (const line of formatReport(report)) console.log(line);
    }
  } catch (e) {
    console.error(`credit-limit readiness report failed: ${failureLine(e)}`);
    process.exitCode = 1;
  } finally {
    await prisma?.$disconnect().catch(() => {});
    await pool?.end().catch(() => {});
    await client.end().catch(() => {});
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) await main();
