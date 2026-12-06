// B1659 owner report: READ-ONLY, per-business detail of the orders the finder named as out of step with their invoices.
// Input is the finder's JSON (`find-out-of-step-invoices.mjs`). For each business it writes one Markdown file: the contact,
// each affected order and its invoices (links), a line-by-line money comparison, a workaround check (credit notes, other
// invoices, write-offs, audit log, payments) and a computed verdict. The judgement is `orderInvoiceMismatch` from
// @routeflow/pricing, the same predicate as the finder (no second copy); money comes from `computeLineSubtotal`,
// `normalizeBoxesPieces` and `roundMoney`. Build the package first: `npm run build -w packages/pricing`.
//
// WHAT AN ORDER IS DUE (R-1647): the sheet's own figure. At DELIVERED or PARTIALLY_DELIVERED, when the order has delivery
// records (DeliveryMutation rows that pass the house evidence rule), a line is due its delivered quantity
// (`deliveredQtyFromBasis`, folded by `basisFromRows`, both imported from the compiled api: `npm run build -w apps/api`);
// otherwise it is due its ordered quantity, which is what the house bills. The raw `deliveredQty` column is never evidence.
// A line with no record of its own on an order that has records is NEEDS A LOOK, with no amount.
// MONEY WORDS follow the predicate's codes only: "over-billed" where OVER_BILLED is raised, "not billed" where
// DELIVERED_UNBILLED stands after the in-memory pairing. Any other difference is a "differs" row, never totalled.
// Orders on test tenants (`isTestTenant`) stay out unless `--include-test-tenants` (local checks) is given.
//
// NEVER RUN FROM AN IMPLEMENTATION SESSION AGAINST PRODUCTION. Against the compose DB (no flags) it is a local check.
// Against production the owner or lead runs it in two steps (the live-target guard): once to see the host it resolves to,
// then naming that host.
//
//   railway run --service postgres node apps/api/scripts/report-out-of-step-detail.mjs --orders-from=<finder.json> --out=<dir> [--tenant=<id>] [--web-base=<url>] [--include-test-tenants]
//   ... the same line plus --target-host=<host>
//
// OUTPUT goes only to `--out=<dir>` (the path must contain a `local-assets` folder: never committed). stdout carries counts
// and paths only. The files hold real names and figures: they stay on this machine.
//
// SAFETY
//   - There is no write mode: `--apply` (or any other unknown argument) exits 2 before connecting.
//   - One session, forced read-only; every read runs inside BEGIN TRANSACTION READ ONLY ... ROLLBACK, after
//     SHOW transaction_read_only reads `on` (else exit 2). SELECT statements only, each naming the tenant.
//   - A non-loopback host is refused before connecting unless `--target-host` names it.
import { execFileSync } from "child_process";
import fs from "fs";
import { createRequire } from "module";
import path from "path";
import { fileURLToPath } from "url";
import { BEGIN_READ_ONLY } from "./find-out-of-step-invoices.mjs";
import { resolveReportDbUrl } from "./lib/report-db-url.mjs";
import { guardTarget, isInvokedDirectly, targetOf } from "./report-low-stock-digest.mjs";

const require = createRequire(import.meta.url);
const { isTestTenant } = require("../../../scripts/lib/test-tenants.cjs");
const NAME = "report-out-of-step-detail";
const COMPOSE_URL = "postgresql://user:pass@127.0.0.1:5432/routeflow_dev";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CAP = 100; // rows per list per order: the report is for reading, a longer list says so
const TOL = 0.005; // the pricing package's money tolerance (orderInvoiceMismatch)
// update-from-order.ts:42 (DELIVERED_BASIS, not exported): the statuses the sheet prices on delivery records. A pin in the
// script spec compares this set with that source line.
const DELIVERED_BASIS = new Set(["DELIVERED", "PARTIALLY_DELIVERED"]);
// The ONLY place the two money words are spelled. They are said only for amounts that come from a predicate code.
const WORDS = { over: "over-billed", under: "not billed" };
const cap = (w) => w.charAt(0).toUpperCase() + w.slice(1);

let basisFns;
/** The house delivered basis, from the compiled api (no copy). Missing build: exit 2 before anything is read. */
function deliveredBasis() {
  if (basisFns) return basisFns;
  const built = fileURLToPath(
    new URL("../dist/invoices/delivered-basis-by-line.js", import.meta.url),
  );
  if (!fs.existsSync(built))
    throw Object.assign(
      new Error(
        "build the api first (npm run build -w apps/api): delivered-basis-by-line.js is missing",
      ),
      { exitCode: 2 },
    );
  const { basisFromRows, deliveredQtyFromBasis } = require(built);
  basisFns = { basisFromRows, deliveredQtyFromBasis };
  return basisFns;
}

export const VERDICT_TEXT = {
  MONEY_GAP_STANDS: "MONEY GAP STANDS",
  PARTLY_OFFSET: "PARTLY OFFSET",
  LOOKS_FIXED: "LOOKS FIXED BY A WORKAROUND",
  BOOKKEEPING_ONLY: "BOOKKEEPING ONLY",
  NEEDS_A_LOOK: "NEEDS A LOOK",
  IN_STEP_NOW: "NOW IN STEP",
};

const FINDING_TEXT = {
  BROKEN_LINK: "an invoice line is not linked to its order line (or points at one that is gone)",
  COUNTER_DRIFT: "the order line's billed counter does not match what its invoice lines bill",
  OVER_BILLED: "invoice lines bill more than the order line's quantity",
  DELIVERED_UNBILLED: "a delivered quantity that no live invoice bills",
  LINE_MONEY_DIFF: "a fully billed line's invoice amount differs from the order line's",
  PARTIAL_OPEN: "a line is billed in part, the rest still to bill",
};

/** `--orders-from`, `--out`, `--tenant`, `--target-host`, `--web-base`, `--include-test-tenants`, each at most once. Anything else is refused. */
export function checkArgs(argv) {
  const out = { ok: true };
  const set = (k, v) => (out[k] === undefined ? ((out[k] = v), true) : false);
  for (const a of argv) {
    if (a === "--apply") return { ok: false, message: "read-only: there is no --apply" };
    if (a === "--include-test-tenants") {
      if (out.includeTestTenants) return { ok: false, message: `repeated argument: ${a}` };
      out.includeTestTenants = true;
      continue;
    }
    const m = /^--(orders-from|out|tenant|target-host|web-base)=(.+)$/.exec(a);
    const bad = () => ({ ok: false, message: `unknown, invalid or repeated argument: ${a}` });
    if (!m) return bad();
    const [, k, v] = m;
    if (k === "tenant" && !UUID.test(v)) return bad();
    if (k === "web-base" && !/^https?:\/\/[^\s/]+\/?$/.test(v)) return bad();
    if (k === "out" && !path.resolve(v).split(path.sep).includes("local-assets"))
      return { ok: false, message: "--out must be inside a local-assets folder (never committed)" };
    const key = {
      "orders-from": "ordersFrom",
      out: "out",
      tenant: "tenantId",
      "target-host": "targetHost",
      "web-base": "webBase",
    }[k];
    if (!set(key, v)) return bad();
  }
  if (!out.ordersFrom || !out.out)
    return { ok: false, message: "--orders-from=<finder json> and --out=<dir> are required" };
  return out;
}

const rows = async (client, sql, params) => (await client.query(sql, params)).rows;

/** Run `fn` inside one READ ONLY transaction, always rolled back. Not read-only: exit 2, `fn` never runs. */
export async function withReadOnly(client, fn) {
  await client.query("SET default_transaction_read_only = on");
  await client.query(BEGIN_READ_ONLY);
  try {
    const [{ transaction_read_only: ro }] = await rows(client, "SHOW transaction_read_only");
    if (ro !== "on")
      throw Object.assign(new Error("transaction is not read-only"), { exitCode: 2 });
    return await fn();
  } finally {
    await client.query("ROLLBACK");
  }
}

/**
 * The computed verdict. `gap` = due - billed for the order, after every unlinked line is paired (positive:
 * not billed, negative: billed too much), `offsets` = what the workaround check counted against it (never negative),
 * `ambiguity` = reasons the evidence is unclear, `findings` = the predicate's codes, `unresolved` = invoice lines that
 * pair to more than one order line or to none (no amount is ever stated for such an order). The tolerance is the
 * pricing package's.
 */
export function verdictOf({
  gap,
  under,
  over,
  offsets = 0,
  offsetsUnder,
  offsetsOver,
  ambiguity,
  findings,
  unresolved = [],
}) {
  const { roundMoney } = require("@routeflow/pricing");
  if (unresolved.length)
    return {
      verdict: "NEEDS_A_LOOK",
      net: null,
      netUnder: 0,
      netOver: 0,
      why: unresolved.join("; "),
      amountStated: false,
    };
  // The two directions are judged apart: an over-billed line is never netted against another line's under-bill.
  // (`gap` alone, as the unit table passes it, is one direction.)
  const u = roundMoney(under ?? Math.max(gap, 0));
  const o = roundMoney(over ?? Math.max(-gap, 0));
  const offU = offsetsUnder ?? (u > TOL && o <= TOL ? offsets : 0);
  const offO = offsetsOver ?? (o > TOL && u <= TOL ? offsets : 0);
  const hasU = u > TOL;
  const hasO = o > TOL;
  if (!hasU && !hasO)
    return findings.length
      ? { verdict: "BOOKKEEPING_ONLY", net: 0, netUnder: 0, netOver: 0, amountStated: true }
      : { verdict: "IN_STEP_NOW", net: 0, netUnder: 0, netOver: 0, amountStated: true };
  const netUnder = hasU ? roundMoney(u - offU) : 0;
  const netOver = hasO ? roundMoney(o - offO) : 0;
  const net = roundMoney(netUnder + netOver);
  const base = { net, netUnder, netOver, amountStated: true };
  const total = roundMoney(offU + offO);
  if (offU > u + TOL || offO > o + TOL)
    return {
      verdict: "NEEDS_A_LOOK",
      ...base,
      why: `the workarounds found total $${total.toFixed(2)}, more than the gap of $${(hasU ? u : o).toFixed(2)}`,
    };
  if (ambiguity.length && Math.abs(net) > TOL)
    return { verdict: "NEEDS_A_LOOK", ...base, why: ambiguity.join("; ") };
  if (hasU && hasO)
    return total <= TOL
      ? { verdict: "MONEY_GAP_STANDS", ...base }
      : {
          verdict: "NEEDS_A_LOOK",
          ...base,
          why: `one line is ${WORDS.under} and another ${WORDS.over}, and workarounds were found; the two are never netted, so check them by hand`,
        };
  if (total <= TOL) return { verdict: "MONEY_GAP_STANDS", ...base };
  if (Math.abs(net) <= TOL) return { verdict: "LOOKS_FIXED", ...base };
  return { verdict: "PARTLY_OFFSET", ...base };
}

const n = (v) => Number(v ?? 0) || 0;
const fmt = (v) => `${v < 0 ? "-" : ""}$${Math.abs(n(v)).toFixed(2)}`;
const day = (d) => (d ? new Date(d).toISOString().slice(0, 10) : "-");
const cell = (v) =>
  String(v ?? "-")
    .replace(/\|/g, "\\|")
    .replace(/\s+/g, " ")
    .trim() || "-";
const table = (head, body) =>
  body.length
    ? [
        `| ${head.join(" | ")} |`,
        `|${head.map(() => "---").join("|")}|`,
        ...body.map((r) => `| ${r.map(cell).join(" | ")} |`),
      ].join("\n")
    : "None found.";

/** Every read for one order. Each names the tenant; nothing is written. */
async function readOrder(client, tenantId, orderId) {
  const [order] = await rows(
    client,
    `SELECT o.id, o."orderNumber", o.status, o."orderDate", o."deliveredAt", o."createdAt", o."customerId",
            c."businessName", c."contactName", c.phone, c.email, c.mobile
     FROM "Order" o JOIN "Customer" c ON c.id = o."customerId" WHERE o.id = $1 AND o."tenantId" = $2`,
    [orderId, tenantId],
  );
  if (!order) return null;
  const lines = await rows(
    client,
    `SELECT oi.id, oi.name, oi."productId", p.name AS "productName", oi.qty, oi."deliveredQty", oi."invoicedQty",
            oi."unitPrice", oi.subtotal, oi.boxes, oi.pieces, oi."unitsPerBox", oi."promoFreeUnits", oi.status
     FROM "OrderItem" oi JOIN "Order" o ON o.id = oi."orderId" LEFT JOIN "Product" p ON p.id = oi."productId"
     WHERE o."tenantId" = $1 AND oi."orderId" = $2 ORDER BY oi.position NULLS LAST, oi."createdAt", oi.id`,
    [tenantId, orderId],
  );
  const invoices = await rows(
    client,
    `SELECT i.id, i."invoiceNumber", i.status, i."issueDate", i."dueDate", i.subtotal, i."taxAmount", i.total, i."createdAt",
            i.notes, i."internalNotes", i.subject, i."referenceNumber"
     FROM "Invoice" i WHERE i."tenantId" = $1 AND i."orderId" = $2 ORDER BY i."createdAt", i.id`,
    [tenantId, orderId],
  );
  const invIds = invoices.map((i) => i.id);
  const items = await rows(
    client,
    `SELECT ii.id, ii."invoiceId", ii."orderItemId", ii."productId", ii."systemKind", ii.description, ii.qty, ii."unitPrice",
            ii.subtotal, ii.boxes, ii.pieces, ii."unitsPerBox"
     FROM "InvoiceItem" ii JOIN "Invoice" i ON i.id = ii."invoiceId"
     WHERE i."tenantId" = $1 AND ii."invoiceId" = ANY($2) ORDER BY ii.position NULLS LAST, ii."createdAt", ii.id`,
    [tenantId, invIds],
  );
  const billed = await rows(
    client,
    `SELECT ii."orderItemId", ii.qty, ii.subtotal, i.id AS "invoiceId", i."invoiceNumber"
     FROM "InvoiceItem" ii JOIN "Invoice" i ON i.id = ii."invoiceId"
     WHERE i."tenantId" = $1 AND i.status <> 'VOID' AND ii."orderItemId" = ANY($2)`,
    [tenantId, lines.filter((l) => l.status !== "CANCELLED").map((l) => l.id)],
  );
  // The order's delivery records (read only), folded by the house `basisFromRows`. The tenant is named through the order.
  const delivery = await rows(
    client,
    `SELECT dm.type, dm."orderItemId", dm."quantityDelivered"
     FROM "DeliveryMutation" dm JOIN "Order" o ON o.id = dm."orderId"
     WHERE o."tenantId" = $1 AND dm."orderId" = $2 ORDER BY dm."createdAt", dm.id`,
    [tenantId, orderId],
  );
  const payments = await rows(
    client,
    `SELECT p.id, p."invoiceId", p.amount, p.method, p.status, p."paidAt", p."creditNoteId", p.reference
     FROM "InvoicePayment" p JOIN "Invoice" i ON i.id = p."invoiceId"
     WHERE i."tenantId" = $1 AND p."invoiceId" = ANY($2) ORDER BY p."paidAt", p.id`,
    [tenantId, invIds],
  );
  const from = order.orderDate ?? order.createdAt;
  const creditNotes = await rows(
    client,
    `SELECT cn.id, cn."creditNoteNumber", cn.amount, cn."amountUsed", cn.reason, cn.status, cn."createdAt", cn."invoiceId",
            ci."invoiceNumber" AS "invoiceNumber", co."orderNumber" AS "orderNumber"
     FROM "CreditNote" cn LEFT JOIN "Invoice" ci ON ci.id = cn."invoiceId" LEFT JOIN "Order" co ON co.id = ci."orderId"
     WHERE cn."tenantId" = $1 AND cn."customerId" = $2 AND cn."createdAt" >= $3 ORDER BY cn."createdAt", cn.id LIMIT ${CAP}`,
    [tenantId, order.customerId, from],
  );
  const cnIds = creditNotes.map((c) => c.id);
  const cnOrderLinks = await rows(
    client,
    `SELECT oc."creditNoteId", oc."orderId", oc.amount, o."orderNumber"
     FROM "OrderCreditNote" oc JOIN "Order" o ON o.id = oc."orderId"
     WHERE oc."tenantId" = $1 AND oc."creditNoteId" = ANY($2)`,
    [tenantId, cnIds],
  );
  const cnApplications = await rows(
    client,
    `SELECT p."creditNoteId", p.amount, p.status, p."paidAt", i."invoiceNumber"
     FROM "InvoicePayment" p JOIN "Invoice" i ON i.id = p."invoiceId"
     WHERE i."tenantId" = $1 AND p."creditNoteId" = ANY($2) ORDER BY p."paidAt"`,
    [tenantId, cnIds],
  );
  const others = await rows(
    client,
    `SELECT i.id, i."invoiceNumber", i.status, i."issueDate", i.total, i."orderId", i.notes, i."internalNotes", i.subject,
            i."referenceNumber", o."orderNumber"
     FROM "Invoice" i LEFT JOIN "Order" o ON o.id = i."orderId"
     WHERE i."tenantId" = $1 AND i."customerId" = $2 AND i.status <> 'VOID' AND i."issueDate" >= $3
       AND i."orderId" IS DISTINCT FROM $4 ORDER BY i."issueDate", i.id LIMIT ${CAP * 5}`,
    [tenantId, order.customerId, from, orderId],
  );
  const otherItems = await rows(
    client,
    `SELECT ii."invoiceId", ii."productId", ii.description, ii.qty, ii.subtotal
     FROM "InvoiceItem" ii JOIN "Invoice" i ON i.id = ii."invoiceId"
     WHERE i."tenantId" = $1 AND ii."invoiceId" = ANY($2)`,
    [tenantId, others.map((o) => o.id)],
  );
  const writeOffs = await rows(
    client,
    `SELECT w."invoiceId", w.kind, w.amount, w.at, w."createdAt", w.reason, u.username AS "by"
     FROM "InvoiceWriteOffEvent" w LEFT JOIN "User" u ON u.id = w."byId"
     WHERE w."tenantId" = $1 AND w."invoiceId" = ANY($2) ORDER BY w."createdAt", w.id`,
    [tenantId, invIds],
  );
  const audit = await rows(
    client,
    `SELECT a.action, a."entityType", a."entityId", a."createdAt", a.meta, u.username AS "by", a."impersonatedBy"
     FROM "AuditLog" a LEFT JOIN "User" u ON u.id = a."userId"
     WHERE a."tenantId" = $1 AND a."entityId" = ANY($2) ORDER BY a."createdAt", a.id LIMIT ${CAP}`,
    [tenantId, [orderId, ...invIds]],
  );
  return {
    order,
    lines,
    invoices,
    items,
    billed,
    delivery,
    payments,
    creditNotes,
    cnOrderLinks,
    cnApplications,
    others,
    otherItems,
    writeOffs,
    audit,
  };
}

const unitsText = (norm) =>
  norm.boxes != null
    ? `${norm.boxes} ${norm.boxes === 1 ? "box" : "boxes"} and ${norm.pieces} ${norm.pieces === 1 ? "piece" : "pieces"}`
    : String(norm.qty);

const TIE_DAYS = 7; // a separate invoice is tied to the order when it falls this close to delivery, with the same quantity
const EPS_QTY = 0.0005;

/**
 * The pure analysis of one read order: the predicate; every unlinked or dangling live invoice line paired to an order line
 * IN MEMORY by the one pairing rule (nothing is written); the line comparison on linked-plus-paired billing; the
 * workaround check; and the verdict. Lines on VOID invoices never count, in either direction.
 */
export function analyse(data, judge, contested = new Map()) {
  const {
    candidatesOf,
    computeLineSubtotal,
    isNsfLine,
    normalizeBoxesPieces,
    orderLineTest,
    pairOf,
    roundMoney,
    samePack,
  } = require("@routeflow/pricing");
  const {
    order,
    lines,
    invoices,
    items,
    billed,
    payments,
    creditNotes,
    cnOrderLinks,
    cnApplications,
    others,
    otherItems,
    writeOffs,
  } = data;
  const live = lines.filter((l) => l.status !== "CANCELLED");
  const liveIds = new Set(live.map((l) => l.id));
  const liveInv = invoices.filter((i) => i.status !== "VOID");
  const liveItems = items.filter((it) => liveInv.some((i) => i.id === it.invoiceId));
  const isDelivered = order.status === "DELIVERED";
  const orderArg = { id: order.id, status: order.status, lines: live };
  const invoicesArg = liveInv.map((i) => ({
    id: i.id,
    status: i.status,
    items: liveItems.filter((it) => it.invoiceId === i.id),
  }));
  const report = judge(orderArg, invoicesArg, billed);
  // What the order is due: the sheet's rule (update-from-order.ts:206-208). Delivery records decide only where the order has
  // them; the raw deliveredQty column is never evidence.
  const { basisFromRows, deliveredQtyFromBasis } = deliveredBasis();
  const basis = basisFromRows(data.delivery ?? []);
  const useDelivered = DELIVERED_BASIS.has(order.status) && basis.byLineId.size > 0;
  const basisWords = useDelivered
    ? "billed on: delivered quantity (delivery record)"
    : DELIVERED_BASIS.has(order.status)
      ? "billed on: ordered quantity (no delivery record)"
      : "billed on: ordered quantity (order not delivered)";
  const findings = report ? [...new Set(report.findings.map((f) => f.code))] : [];

  // Pair every unlinked order-like line and every dangling link (cancelled or missing order line) to one live order line.
  const forPair = live.map((l) => ({ id: l.id, productId: l.productId, name: l.name }));
  const isOrderLine = orderLineTest(live);
  const paired = [];
  const unresolved = [];
  for (const it of liveItems) {
    const dangling = !!it.orderItemId && !liveIds.has(it.orderItemId);
    if (!((!it.orderItemId && isOrderLine(it)) || dangling)) continue;
    const invoice = invoices.find((i) => i.id === it.invoiceId);
    const facts = {
      productId: it.productId,
      description: it.description,
      orderItemId: null,
      nsf: isNsfLine(it),
    };
    const hit = pairOf(facts, forPair, liveIds);
    const line = hit.id ? live.find((l) => l.id === hit.id) : null;
    if (line && samePack(it.unitsPerBox, line.unitsPerBox)) {
      paired.push({ it, invoice, line, dangling });
    } else {
      const cands = candidatesOf(facts, forPair).map((c) => live.find((l) => l.id === c.id));
      const why =
        cands.length > 1
          ? `pairs to ${cands.length} order lines`
          : cands.length === 1
            ? "its one candidate has a different pack size"
            : "pairs to no live order line";
      unresolved.push({ it, invoice, cands, dangling, why });
    }
  }

  // The predicate again, on the world after the in-memory pairing: its codes are the only judge of money.
  const after = judge(orderArg, invoicesArg, [
    ...billed,
    ...paired.map((p) => ({ orderItemId: p.line.id, qty: p.it.qty, subtotal: p.it.subtotal })),
  ]);
  const codeIds = (code) =>
    new Set((after?.findings ?? []).filter((f) => f.code === code).map((f) => f.orderItemId));
  const overIds = codeIds("OVER_BILLED");
  const unbilledIds = codeIds("DELIVERED_UNBILLED");
  const pricedAt = (l, qty, freeUnits = 0) => {
    const norm = normalizeBoxesPieces({ qty, unitsPerBox: l.unitsPerBox });
    const amount = computeLineSubtotal({
      unitPrice: n(l.unitPrice),
      qty: norm.qty,
      boxes: norm.boxes,
      pieces: norm.pieces,
      unitsPerBox: l.unitsPerBox,
      freeUnits,
    });
    return { norm, amount };
  };

  const lineRows = live.map((l) => {
    const orderedQty = n(l.qty);
    // A line with no record of its own, on an order that has records, is not priced: the delivery sheet and billing
    // coverage read it differently, so a person looks.
    const noRecord = useDelivered && !basis.byLineId.has(l.id);
    const dueQty = noRecord ? null : useDelivered ? deliveredQtyFromBasis(l, basis) : orderedQty;
    const sheetQty = noRecord ? deliveredQtyFromBasis(l, basis) : null;
    const full = dueQty !== null && Math.abs(dueQty - orderedQty) < EPS_QTY;
    const priced = dueQty === null ? null : pricedAt(l, dueQty, full ? n(l.promoFreeUnits) : 0);
    const norm =
      priced?.norm ?? normalizeBoxesPieces({ qty: orderedQty, unitsPerBox: l.unitsPerBox });
    const due = priced ? priced.amount : null;
    const hits = billed.filter((b) => b.orderItemId === l.id);
    const linkedMoney = roundMoney(hits.reduce((s, b) => s + n(b.subtotal), 0));
    const linkedQty = hits.reduce((s, b) => s + n(b.qty), 0);
    const mine = paired.filter((p) => p.line.id === l.id);
    const pairedMoney = roundMoney(mine.reduce((s, p) => s + n(p.it.subtotal), 0));
    const pairedQty = mine.reduce((s, p) => s + n(p.it.qty), 0);
    const billedMoney = roundMoney(linkedMoney + pairedMoney);
    const billedQty = linkedQty + pairedQty;
    // Money, only where a predicate code stands. "over": billed above the ORDERED quantity. "under": billed below what is due.
    let overQty = 0;
    let moneyOver = 0;
    if (overIds.has(l.id)) {
      overQty = billedQty - orderedQty;
      moneyOver = pricedAt(l, overQty).amount;
    }
    let missQty = 0;
    let moneyUnder = 0;
    if (unbilledIds.has(l.id) && dueQty !== null && dueQty - billedQty > EPS_QTY) {
      missQty = dueQty - billedQty;
      moneyUnder = pricedAt(l, missQty).amount;
    }
    // Any other difference between billed and due is a row to check, never a finding and never totalled. An undelivered
    // order's unbilled part is not yet owed.
    let residual = 0;
    if (dueQty !== null) {
      residual = overQty > 0 ? orderedQty - dueQty : missQty > 0 ? 0 : billedQty - dueQty;
      if (residual < 0 && !isDelivered) residual = 0;
    }
    const differs =
      Math.abs(residual) > EPS_QTY
        ? { qty: residual, amount: pricedAt(l, Math.abs(residual)).amount }
        : null;
    const shown = items
      .filter((it) => it.orderItemId === l.id)
      .map((it) => ({ ...it, invoice: invoices.find((i) => i.id === it.invoiceId) }));
    return {
      l,
      name: l.name ?? l.productName ?? "(unnamed line)",
      norm,
      orderedQty,
      dueQty,
      sheetQty,
      noRecord,
      due,
      linkedMoney,
      linkedQty,
      pairedMoney,
      pairedQty,
      billedMoney,
      billedQty,
      moneyOver: roundMoney(moneyOver),
      moneyUnder: roundMoney(moneyUnder),
      missQty,
      differs,
      gap: due === null ? null : roundMoney(due - billedMoney),
      shown,
      storedDiffers: full && due !== null && Math.abs(roundMoney(n(l.subtotal)) - due) > TOL,
    };
  });
  const totalDue = roundMoney(lineRows.reduce((s, r) => s + (r.due ?? 0), 0));
  // Only the predicate's two money codes enter a total, line by line: an over-billed line is never netted against another
  // line's unbilled part.
  const under = roundMoney(lineRows.reduce((s, r) => s + r.moneyUnder, 0));
  const over = roundMoney(lineRows.reduce((s, r) => s + r.moneyOver, 0));
  const gap = roundMoney(under - over); // signed net, for ordering only
  const differsRows = lineRows.filter((r) => r.differs);
  const noRecordRows = lineRows.filter((r) => r.noRecord);
  const hasMoney = under > TOL || over > TOL;

  const numbers = [order.orderNumber, ...invoices.map((i) => i.invoiceNumber)].filter(Boolean);
  const mentions = (row) => {
    const text = [row.notes, row.internalNotes, row.subject, row.referenceNumber, row.reason]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
    return numbers.some((x) => text.includes(String(x).toLowerCase()));
  };
  const gapRows = lineRows.filter((r) => r.moneyUnder > TOL);
  let offsetsUnder = 0;
  let offsetsOver = 0;
  const invIdSet = new Set(invoices.map((i) => i.id));
  const ambiguity = [];
  let offsets = 0;

  // Other invoices: a manual invoice (on no order) that carries a gap line counts ONLY when it ties to this order: it
  // names the order or an invoice number, or it falls within TIE_DAYS of delivery with exactly the line's missing quantity or amount.
  const deliveredOn = new Date(order.deliveredAt ?? order.orderDate ?? order.createdAt).getTime();
  const otherFound = [];
  for (const o of others) {
    const its = otherItems.filter((it) => it.invoiceId === o.id);
    const gapOf = (it) =>
      gapRows.find(
        (r) =>
          (it.productId && r.l.productId === it.productId) ||
          (!it.productId &&
            String(it.description ?? "").toLowerCase() === String(r.name).toLowerCase()),
      );
    const carry = its.filter((it) => gapOf(it));
    const mention = mentions(o);
    if (!carry.length && !mention) continue;
    const near = Math.abs(new Date(o.issueDate).getTime() - deliveredOn) <= TIE_DAYS * 86400000;
    const tied = carry.filter(
      (it) =>
        mention ||
        (near &&
          (Math.abs(n(it.qty) - n(gapOf(it).missQty)) < EPS_QTY ||
            Math.abs(n(it.subtotal) - gapOf(it).moneyUnder) <= TOL)),
    );
    const amount = roundMoney(tied.reduce((s, it) => s + n(it.subtotal), 0));
    // One manual invoice counts against at most ONE order: if it would tie to others too, it counts for none.
    const rivals = (contested.get(o.id) ?? []).filter((x) => x !== order.orderNumber);
    const wouldCount = !o.orderId && tied.length > 0 && under > TOL;
    const counted = wouldCount && !rivals.length;
    if (counted) offsetsUnder += amount;
    if (wouldCount && rivals.length)
      ambiguity.push(
        `invoice ${o.invoiceNumber} would tie to this order and also to order(s) ${rivals.join(", ")}; one invoice counts against at most one order, so it counts for none`,
      );
    if (!o.orderId && carry.length > tied.length && under > TOL)
      ambiguity.push(
        `invoice ${o.invoiceNumber} carries a gap product but nothing ties it to this order (it does not name the order or an invoice number, and it is not within ${TIE_DAYS} days of delivery with exactly the missing quantity or amount); possibly related, listed for a person to check`,
      );
    else if (mention && !carry.length)
      ambiguity.push(
        `invoice ${o.invoiceNumber} mentions the order or invoice number but carries none of the gap's lines`,
      );
    else if (mention && o.orderId)
      ambiguity.push(
        `invoice ${o.invoiceNumber} mentions the order or invoice number but is linked to order ${o.orderNumber ?? "(another)"}`,
      );
    otherFound.push({
      o,
      amount,
      counted,
      wouldCount,
      mention,
      carry: carry.length,
      tied: tied.length,
    });
  }

  // Credit notes: counted against an over-billed gap when they belong to this order's invoices or order links.
  const cnFound = creditNotes
    .map((c) => {
      const ownLink =
        (c.invoiceId && invIdSet.has(c.invoiceId)) ||
        cnOrderLinks.some((x) => x.creditNoteId === c.id && x.orderId === order.id);
      const mention = mentions(c);
      const isLive = c.status !== "VOID";
      const counted = isLive && ownLink && over > TOL;
      if (counted) offsetsOver += n(c.amount);
      else if (isLive && mention && !ownLink)
        ambiguity.push(
          `credit note ${c.creditNoteNumber} mentions the order or invoice number but is linked elsewhere`,
        );
      return {
        c,
        ownLink,
        mention,
        counted,
        orders: cnOrderLinks.filter((x) => x.creditNoteId === c.id),
        apps: cnApplications.filter((a) => a.creditNoteId === c.id),
      };
    })
    .filter((x) => x.c.status !== "VOID" || x.ownLink || x.mention);
  if (creditNotes.length >= CAP) ambiguity.push(`the credit-note list was capped at ${CAP}`);
  if (others.length >= CAP * 5) ambiguity.push(`the other-invoice search was capped at ${CAP * 5}`);

  // Write-offs: counted against an over-billed gap (net of reinstatements).
  const wo = writeOffs.reduce(
    (s, w) => s + (w.kind === "REINSTATE" ? -n(w.amount) : n(w.amount)),
    0,
  );
  if (over > TOL && wo > 0) offsetsOver += roundMoney(wo);

  // Payments: a PAID invoice whose payments differ from its total is shown, and is a reason to look.
  const paid = (invId) =>
    roundMoney(
      payments
        .filter((p) => p.invoiceId === invId && p.status === "PAID")
        .reduce((s, p) => s + n(p.amount), 0),
    );
  for (const i of liveInv)
    if (i.status === "PAID" && Math.abs(paid(i.id) - n(i.total)) > TOL && hasMoney)
      ambiguity.push(
        `invoice ${i.invoiceNumber} is PAID but its payments total ${fmt(paid(i.id))}, not ${fmt(i.total)}`,
      );
  for (const r of lineRows)
    if (r.storedDiffers && hasMoney)
      ambiguity.push(
        `line "${r.name}": the order's stored amount ${fmt(r.l.subtotal)} differs from the priced amount ${fmt(r.due)}`,
      );

  offsetsUnder = roundMoney(offsetsUnder);
  offsetsOver = roundMoney(offsetsOver);
  offsets = roundMoney(offsetsUnder + offsetsOver);
  let v = verdictOf({
    under,
    over,
    offsetsUnder,
    offsetsOver,
    ambiguity,
    findings,
    unresolved: [
      ...unresolved.map(
        (u) => `invoice ${u.invoice.invoiceNumber} line "${u.it.description}" ${u.why}`,
      ),
      ...noRecordRows.map((r) => `line "${r.name}": no delivery record for this line`),
    ],
  });
  // No money and no code to speak of, yet billed quantities that differ from the delivery record: a person checks them.
  if ((v.verdict === "IN_STEP_NOW" || v.verdict === "BOOKKEEPING_ONLY") && differsRows.length)
    v = {
      ...v,
      verdict: "NEEDS_A_LOOK",
      why: `the billed quantity differs from the delivery record on ${differsRows.length} line(s); that is a difference to check, not a finding`,
    };
  return {
    report,
    findings,
    lineRows,
    paired,
    unresolved,
    totalDue,
    gap,
    under,
    over,
    offsets,
    offsetsUnder,
    offsetsOver,
    ambiguity,
    otherFound,
    softTie: otherFound.some((x) => x.counted && !x.mention),
    cnFound,
    wo,
    paid,
    isDelivered,
    basisWords,
    useDelivered,
    differsRows,
    noRecordRows,
    pairingClear: unresolved.length === 0,
    ...v,
  };
}

/** The finder's codes on the linked lines only, as codes. No amount is said from a code list. */
function codesSaid(a) {
  return `${a.findings.length ? a.findings.join(", ") : "no code"} (linked lines only)`;
}

// The two directions are always said apart, and only for amounts a predicate code stands behind: "Not billed $60.00 and
// Over-billed $20.00". `a.over` is the sum of the lines where OVER_BILLED is raised, `a.under` where DELIVERED_UNBILLED stands.
const gapWords = (a) => {
  const parts = [];
  if (a.under > TOL) parts.push(`${cap(WORDS.under)} ${fmt(a.under)}`);
  if (a.over > TOL) parts.push(`${cap(WORDS.over)} ${fmt(a.over)}`);
  return parts.join(" and ");
};

/** What one line says in the Finding column. An order whose pairing is unclear states no amount. */
const findingOf = (r, a) => {
  const noRecord = r.noRecord
    ? `NEEDS A LOOK: no delivery record for this line (the delivery sheet would read ${r.sheetQty}, billing coverage reads the ordered ${r.orderedQty}); no amount`
    : null;
  if (!a.pairingClear) return noRecord ?? "not stated";
  const parts = [];
  if (noRecord) parts.push(noRecord);
  if (r.moneyOver > TOL) parts.push(`${cap(WORDS.over)} ${fmt(r.moneyOver)}`);
  if (r.moneyUnder > TOL) parts.push(`${cap(WORDS.under)} ${fmt(r.moneyUnder)}`);
  if (r.differs)
    parts.push(
      `differs from the delivery record: check (billed ${r.differs.qty > 0 ? "above" : "below"} it by ${Math.abs(r.differs.qty)}; ${fmt(r.differs.amount)} difference, not a finding)`,
    );
  return parts.join("; ") || "-";
};
const SOFT_TIE = "tied by date and quantity only, confirm with the business";
const sentence = (a) => {
  const text = sentenceCore(a);
  return a.softTie && a.offsets > TOL ? `${text} The workaround here is ${SOFT_TIE}.` : text;
};
const sentenceCore = (a) => {
  const abs = gapWords(a);
  switch (a.verdict) {
    case "MONEY_GAP_STANDS":
      return a.under > TOL && a.over > TOL
        ? `MONEY GAP STANDS (MIXED): ${abs} (on different lines, never netted), with nothing found that offsets it.`
        : `${abs}, with nothing found that offsets it.`;
    case "PARTLY_OFFSET":
      return `The gap is ${abs}; workarounds found total ${fmt(a.offsets)}; net still open ${fmt(a.net)}.`;
    case "LOOKS_FIXED":
      return `The gap was ${abs}; workarounds found total ${fmt(a.offsets)}; the net is about $0.00.`;
    case "BOOKKEEPING_ONLY":
      return `No money impact. Broken: ${a.findings.map((c) => FINDING_TEXT[c] ?? c).join("; ")}.`;
    case "NEEDS_A_LOOK":
      return a.amountStated
        ? `Needs a look: ${a.why}. Gap ${abs}, workarounds counted ${fmt(a.offsets)}.`
        : `Needs a look, no amount stated: ${a.why}.`;
    default:
      return "The finder named this order, but it reads in step now.";
  }
};

function renderOrder(i, data, a, webBase) {
  const o = data.order;
  const link = (p, id) => `${webBase}/${p}/${id}`;
  const out = [
    `### ${i + 1}. Order ${cell(o.orderNumber)} — ${VERDICT_TEXT[a.verdict]}`,
    "",
    `**Verdict: ${VERDICT_TEXT[a.verdict]}** — ${sentence(a)}`,
    "",
    `**Codes said:** ${codesSaid(a)}. **After pairing:** ${VERDICT_TEXT[a.verdict]}${a.paired.length ? ` (${a.paired.length} unlinked or dangling invoice line(s) paired to their order line in memory; nothing was written)` : ""}.`,
    "",
  ];
  out.push(
    "#### Order",
    "",
    table(
      ["Field", "Value"],
      [
        ["Order", `[${o.orderNumber ?? o.id}](${link("orders", o.id)})`],
        [
          "Customer",
          `${o.businessName} (${o.contactName}; ${[o.email, o.phone, o.mobile].filter(Boolean).join(", ") || "no contact on file"})`,
        ],
        ["Order date", o.orderDate ? day(o.orderDate) : `not set (created ${day(o.createdAt)})`],
        ["Status", o.status],
        ["Delivered", day(o.deliveredAt)],
      ],
    ),
    "",
    `${a.basisWords}.`,
    "",
  );
  out.push(
    "#### Invoices (VOID included and marked; a VOID invoice never counts)",
    "",
    table(
      ["Number", "Status", "Issued", "Due", "Subtotal", "Tax", "Total", "Paid", "Balance", "Page"],
      data.invoices.map((v) => {
        const p = a.paid(v.id);
        return [
          v.invoiceNumber,
          v.status === "VOID" ? "VOID (not counted)" : v.status,
          day(v.issueDate),
          day(v.dueDate),
          fmt(v.subtotal),
          fmt(v.taxAmount),
          fmt(v.total),
          fmt(p),
          v.status === "VOID" ? "-" : fmt(n(v.total) - p),
          `[open](${link("invoices", v.id)})`,
        ];
      }),
    ),
    "",
    "The invoice document (PDF) opens from the invoice page. Paid includes credit notes applied as payments. Amounts are before tax on the lines below.",
    "",
  );
  out.push(
    "#### Line by line (due = the quantity this order is billed on, priced by the pricing package; billed = linked lines plus lines paired in memory; money is named only where the finder's code stands behind it)",
    "",
    table(
      [
        "Line",
        "Due quantity",
        "Unit price",
        "Due",
        "Billed (linked)",
        "Billed (paired)",
        "Difference (due - billed)",
        "Finding",
        "Invoice lines that bill it",
      ],
      a.lineRows.map((r) => [
        r.name,
        r.noRecord
          ? `no delivery record for this line (ordered ${r.orderedQty})`
          : `${unitsText(r.norm)} (${a.useDelivered ? "delivery record" : "ordered"})`,
        fmt(r.l.unitPrice),
        r.due === null ? "not stated" : fmt(r.due),
        fmt(r.linkedMoney),
        fmt(r.pairedMoney),
        a.pairingClear && r.gap !== null ? fmt(r.gap) : "not stated",
        findingOf(r, a),
        r.shown
          .map(
            (s) =>
              `${s.invoice.invoiceNumber}${s.invoice.status === "VOID" ? " [VOID]" : ""}: qty ${n(s.qty)} × ${fmt(s.unitPrice)} = ${fmt(s.subtotal)}`,
          )
          .join("; ") || "none",
      ]),
    ),
    "",
  );
  out.push(
    "**Invoice lines paired to an order line in memory** (the link is missing or dangling; no link was written):",
    "",
    table(
      ["Invoice", "Description", "Qty", "Amount", "Paired to", "Why", "Note"],
      a.paired.map((p) => {
        const row = a.lineRows.find((r) => r.l.id === p.line.id);
        const dup = row.linkedQty >= (row.dueQty ?? row.orderedQty) - EPS_QTY; // a linked line already bills what is due
        return [
          p.invoice.invoiceNumber,
          p.it.description,
          n(p.it.qty),
          fmt(p.it.subtotal),
          row.name,
          p.dangling ? "its link points at a cancelled or missing line" : "no link",
          dup ? "DUPLICATE: a linked line already bills this line in full" : "-",
        ];
      }),
    ),
    "",
  );
  out.push(
    "**Invoice lines that could not be paired** (no amount is put on them):",
    "",
    table(
      ["Invoice", "Description", "Qty", "Why", "Candidate order lines"],
      a.unresolved.map((u) => [
        u.invoice.invoiceNumber,
        u.it.description,
        n(u.it.qty),
        u.why,
        u.cands.map((c) => `${c.name ?? c.productName ?? c.id} (${c.id})`).join("; ") || "none",
      ]),
    ),
    "",
  );
  out.push(
    !a.pairingClear
      ? "**Total:** not stated, because an invoice line could not be paired."
      : a.noRecordRows.length
        ? "**Total:** not stated, because a line has no delivery record."
        : `**Total:** due ${fmt(a.totalDue)}, billed ${fmt(a.lineRows.reduce((t, r) => t + r.billedMoney, 0))}; ${gapWords(a) || "no money finding"} (judged line by line, never netted across lines)${a.isDelivered ? "" : " (order not delivered: an unbilled part is not yet owed)"}.`,
    "",
  );
  out.push("#### Workaround check (same customer, from the order date to now)", "");
  out.push(
    "**Credit notes**",
    "",
    table(
      [
        "Number",
        "Date",
        "Amount",
        "Status",
        "Reason / memo",
        "Invoice",
        "Order",
        "Applications",
        "Counted",
      ],
      a.cnFound.map((x) => [
        x.c.creditNoteNumber,
        day(x.c.createdAt),
        fmt(x.c.amount),
        x.c.status,
        x.c.reason,
        x.c.invoiceNumber,
        x.orders.map((l) => l.orderNumber).join(", ") || x.c.orderNumber,
        x.apps
          .map((p) => `${fmt(p.amount)} on ${p.invoiceNumber} ${day(p.paidAt)} (${p.status})`)
          .join("; ") || "none",
        x.counted ? "yes" : "no",
      ]),
    ),
    "",
  );
  out.push(
    "**Other invoices (not on this order) that carry a gap line or mention these numbers**",
    "",
    table(
      [
        "Number",
        "Date",
        "Status",
        "Total",
        "On order",
        "Matching lines (tied to this order)",
        "Mentions",
        "Counted",
      ],
      a.otherFound.map((x) => [
        x.o.invoiceNumber,
        day(x.o.issueDate),
        x.o.status,
        fmt(x.o.total),
        x.o.orderNumber ?? "none",
        `${x.carry} (${x.tied} tied, ${fmt(x.amount)})`,
        x.mention ? "yes" : "no",
        x.counted ? (x.mention ? "yes" : `yes (${SOFT_TIE})`) : "no",
      ]),
    ),
    "",
  );
  out.push(
    "**Write-offs on these invoices**",
    "",
    table(
      ["Invoice", "Kind", "Amount", "When", "By", "Reason"],
      data.writeOffs.map((w) => [
        data.invoices.find((v) => v.id === w.invoiceId)?.invoiceNumber,
        w.kind,
        fmt(w.amount),
        day(w.at ?? w.createdAt),
        w.by,
        w.reason,
      ]),
    ),
    "",
  );
  out.push(
    "**Audit log on the order and its invoices**",
    "",
    table(
      ["When", "Who", "Action", "On", "What changed"],
      data.audit.map((e) => [
        new Date(e.createdAt).toISOString(),
        `${e.by ?? "system"}${e.impersonatedBy ? " (impersonated)" : ""}`,
        e.action,
        e.entityType,
        e.meta ? JSON.stringify(e.meta).slice(0, 300) : "-",
      ]),
    ),
    "",
  );
  out.push(
    "**Payments on these invoices**",
    "",
    table(
      ["Invoice", "Date", "Amount", "Method", "Status", "Reference"],
      data.payments.map((p) => [
        data.invoices.find((v) => v.id === p.invoiceId)?.invoiceNumber,
        day(p.paidAt),
        fmt(p.amount),
        p.creditNoteId ? `${p.method} (credit note)` : p.method,
        p.status,
        p.reference,
      ]),
    ),
    "",
  );
  if (a.ambiguity.length)
    out.push(
      "**Why this needs a look:**",
      "",
      ...[...new Set(a.ambiguity)].map((x) => `- ${x}`),
      "",
    );
  return out.join("\n");
}

/** The business file: contact, summary and one section per order, money orders first. Needs-a-look orders are never totalled. */
export function renderBusiness(biz, analysed, webBase) {
  const looks = analysed.filter((x) => x.a.verdict === "NEEDS_A_LOOK");
  const stated = analysed.filter((x) => x.a.verdict !== "NEEDS_A_LOOK");
  const money = stated.filter(
    (x) => x.a.verdict !== "BOOKKEEPING_ONLY" && x.a.verdict !== "IN_STEP_NOW",
  );
  const under = stated.reduce((s, x) => s + x.a.netUnder, 0);
  const over = stated.reduce((s, x) => s + x.a.netOver, 0);
  // Only stated orders reach this list: an order to check carries no amount into it or into any total.
  const raise = [...money]
    .sort((p, q) => q.a.net - p.a.net)
    .flatMap((x) => [
      ...(x.a.netUnder > TOL
        ? [`- Order ${x.data.order.orderNumber}: raise an invoice for ${fmt(x.a.netUnder)}.`]
        : []),
      ...(x.a.netOver > TOL
        ? [
            `- Order ${x.data.order.orderNumber}: correct the invoice by a credit note of ${fmt(x.a.netOver)}.`,
          ]
        : []),
    ]);
  const differsList = analysed.flatMap((x) =>
    x.a.pairingClear
      ? x.a.differsRows.map(
          (r) =>
            `  - Order ${x.data.order.orderNumber}, line "${r.name}": billed ${r.differs.qty > 0 ? "above" : "below"} the delivery record by ${Math.abs(r.differs.qty)} (${fmt(r.differs.amount)} difference, not a finding).`,
        )
      : [],
  );
  const rank = (x) => (x.a.verdict === "NEEDS_A_LOOK" ? 1 : 0);
  const sorted = [...analysed].sort(
    (p, q) => rank(p) - rank(q) || Math.abs(q.a.gap) - Math.abs(p.a.gap),
  );
  return [
    `# B1659 affected orders: ${biz.name} (${biz.slug})`,
    "",
    "## Contact",
    "",
    table(
      ["Field", "Value"],
      [
        ["Business", `${biz.name} · slug ${biz.slug} · status ${biz.status}`],
        [
          "Owner (settings)",
          [
            biz.config?.ownerName,
            biz.config?.phone,
            biz.config?.customerEmail,
            biz.config?.smtpFromEmail,
          ]
            .filter(Boolean)
            .join(" · ") || "none on file",
        ],
        [
          "Admin users",
          biz.admins.map((u) => `${u.username} <${u.email}> (${u.status})`).join("; ") || "none",
        ],
      ],
    ),
    "",
    "## Summary",
    "",
    `- Orders affected: ${analysed.length}; with a money gap: ${money.length}; needing a look: ${looks.length}.`,
    `- Total ${WORDS.under} (net of workarounds): ${fmt(under)}. Total ${WORDS.over} (net of workarounds): ${fmt(over)}. Only the finder's two money codes count here; orders needing a look are not in these totals.`,
    `- Net, as a third figure only (under minus over; nothing is netted line by line): ${fmt(under - over)} (positive: the business is owed), before the orders to check.`,
    "- Invoices to raise or correct:",
    ...(raise.length ? raise.map((r) => `  ${r}`) : ["  - None: no stated money gap is open."]),
    "- To check (no amount is put on these, they are in no total and no invoice list; the reason is shown):",
    ...(looks.length
      ? looks.map((x) => `  - Order ${x.data.order.orderNumber}: ${x.a.why}.`)
      : ["  - None."]),
    "- Differs from the delivery record (a difference to check, not a finding, in no total):",
    ...(differsList.length ? differsList : ["  - None."]),
    "",
    "## Orders (money orders first, orders that need a look last)",
    "",
    ...sorted.map((x, i) => renderOrder(i, x.data, x.a, webBase)),
    ...biz.missing.map((id) => `\n### Order ${id}: not found in this business\n`),
    "",
  ].join("\n");
}

export function renderIndex({
  host,
  database,
  sha,
  finderPath,
  webBase,
  generatedAt,
  excludedTest = 0,
  rows: bizRows,
}) {
  const counts = (r) =>
    Object.values(VERDICT_TEXT)
      .map((t) => `${t}: ${r.verdicts[t] ?? 0}`)
      .join(", ");
  return [
    "# B1659 affected orders: index",
    "",
    `- Run time: ${generatedAt}`,
    `- Database: ${host} / ${database} (read-only)`,
    `- Script git sha: ${sha}`,
    `- Finder file: ${path.basename(finderPath)}`,
    `- Web base for links: ${webBase}`,
    "",
    "## By business (the totals leave out the orders to check: no total is put on them)",
    "",
    table(
      [
        "Business",
        "File",
        "Orders",
        "Money orders",
        cap(WORDS.under),
        cap(WORDS.over),
        "Net",
        "Verdicts",
      ],
      bizRows.map((r) => [
        `${r.name} (${r.slug})`,
        `[${r.slug}.md](${r.slug}.md)`,
        r.orders,
        r.money,
        fmt(r.under),
        fmt(r.over),
        fmt(r.net),
        counts(r),
      ]),
    ),
    "",
    `Left out: ${excludedTest} order(s) on test businesses (a test tenant is never part of a list or a total).`,
    "",
    "## How to open the links",
    "",
    `- Order pages are ${webBase}/orders/<id>; invoice pages are ${webBase}/invoices/<id>. The invoice PDF opens from the invoice page.`,
    "- Sign in as that business's admin to open them. A super admin opens the business under /admin/tenants/<tenant id> and impersonates it first.",
    "",
    "The existing wrong invoices were not changed by any fix: the fixes stop new ones, and this report only reads.",
    "",
  ].join("\n");
}

const gitSha = () => {
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const run = (a) =>
      execFileSync("git", a, {
        cwd: here,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
    return `${run(["rev-parse", "HEAD"])}${run(["status", "--porcelain", "--", fileURLToPath(import.meta.url)]) ? " (script modified)" : ""}`;
  } catch {
    return "unknown";
  }
};

const safe = (s) => String(s).replace(/[^a-z0-9._-]/gi, "_");

/** Read, analyse and write: one Markdown file per business plus INDEX.md. Returns counts and paths only. */
export async function runReport(
  client,
  { ordersFrom, out, tenantId, webBase, target, includeTestTenants = false },
) {
  const { orderInvoiceMismatch } = require("@routeflow/pricing");
  deliveredBasis(); // fail before anything is read when the api build is missing
  const input = JSON.parse(fs.readFileSync(ordersFrom, "utf8"));
  const listedRows = input.list ?? [];
  const valid = listedRows.filter((x) => UUID.test(x.tenantId) && UUID.test(x.orderId));
  const unreadable = listedRows.length - valid.length;
  const wanted = valid.filter((x) => !tenantId || x.tenantId === tenantId);
  const missingTenants = [];
  let excludedTest = 0;
  const byTenant = new Map();
  for (const w of wanted)
    byTenant.set(w.tenantId, [...(byTenant.get(w.tenantId) ?? []), w.orderId]);
  const result = await withReadOnly(client, async () => {
    const done = [];
    for (const [tid, orderIds] of byTenant) {
      const [t] = await rows(client, `SELECT id, slug, name, status FROM "Tenant" WHERE id = $1`, [
        tid,
      ]);
      if (!t) {
        missingTenants.push({ tenantId: tid, orders: orderIds });
        continue;
      }
      if (isTestTenant(t.slug) && !includeTestTenants) {
        excludedTest += orderIds.length; // a count only: no slug
        continue;
      }
      const [config] = await rows(
        client,
        `SELECT "ownerName", phone, "customerEmail", "smtpFromEmail" FROM "TenantConfig" WHERE "tenantId" = $1`,
        [tid],
      );
      const admins = await rows(
        client,
        `SELECT username, email, status FROM "User" WHERE "tenantId" = $1 AND role = 'TENANT_ADMIN' AND "deletedAt" IS NULL ORDER BY "createdAt", id`,
        [tid],
      );
      const analysed = [];
      const missing = [];
      for (const id of orderIds) {
        const data = await readOrder(client, tid, id);
        if (!data) missing.push(id);
        else analysed.push({ data, a: analyse(data, orderInvoiceMismatch) });
      }
      // One manual invoice counts against at most one order: an invoice that would count for two or more of this
      // business's orders counts for none, and each of those orders is read again with that known.
      const claims = new Map();
      for (const x of analysed)
        for (const f of x.a.otherFound)
          if (f.wouldCount)
            claims.set(f.o.id, [...(claims.get(f.o.id) ?? []), x.data.order.orderNumber]);
      const contested = new Map([...claims].filter(([, nums]) => new Set(nums).size > 1));
      if (contested.size)
        for (const x of analysed)
          if (x.a.otherFound.some((f) => contested.has(f.o.id)))
            x.a = analyse(x.data, orderInvoiceMismatch, contested);
      done.push({ biz: { ...t, config, admins, missing }, analysed });
    }
    return done;
  });
  fs.mkdirSync(out, { recursive: true });
  const indexRows = [];
  for (const { biz, analysed } of result) {
    fs.writeFileSync(
      path.join(out, `${safe(biz.slug)}.md`),
      renderBusiness(biz, analysed, webBase),
    );
    const verdicts = {};
    for (const x of analysed)
      verdicts[VERDICT_TEXT[x.a.verdict]] = (verdicts[VERDICT_TEXT[x.a.verdict]] ?? 0) + 1;
    const stated = analysed.filter((x) => x.a.verdict !== "NEEDS_A_LOOK");
    const under = stated.reduce((s, x) => s + x.a.netUnder, 0);
    const over = stated.reduce((s, x) => s + x.a.netOver, 0);
    const net = under - over;
    indexRows.push({
      name: biz.name,
      slug: safe(biz.slug),
      orders: analysed.length,
      money: analysed.filter(
        (x) => !["BOOKKEEPING_ONLY", "IN_STEP_NOW", "NEEDS_A_LOOK"].includes(x.a.verdict),
      ).length,
      under,
      over,
      net,
      verdicts,
    });
  }
  fs.writeFileSync(
    path.join(out, "INDEX.md"),
    renderIndex({
      ...target,
      sha: gitSha(),
      finderPath: ordersFrom,
      webBase,
      generatedAt: new Date().toISOString(),
      excludedTest,
      rows: indexRows,
    }),
  );
  const missingOrders = result.flatMap((r) => r.biz.missing);
  return {
    businesses: indexRows.length,
    orders: indexRows.reduce((s, r) => s + r.orders, 0),
    files: indexRows.map((r) => path.join(out, `${r.slug}.md`)).concat(path.join(out, "INDEX.md")),
    listed: { orders: wanted.length, businesses: byTenant.size },
    excludedTest,
    // The finder listed these and the report could not read them (exit 3): a short read is never a quiet success.
    missing: { tenants: missingTenants, orders: missingOrders, unreadable },
  };
}

async function main() {
  const args = checkArgs(process.argv.slice(2));
  if (!args.ok) {
    console.error(`${NAME}: ${args.message}`);
    process.exit(2);
  }
  const underRailway = Object.keys(process.env).some((k) => k.startsWith("RAILWAY_"));
  const url =
    process.env.REPORT_DATABASE_URL ?? (underRailway ? resolveReportDbUrl(NAME) : COMPOSE_URL);
  if (!url) process.exit(2);
  const target = targetOf(url);
  console.error(`${NAME}: DB host ${target.host} · database ${target.database}`);
  const guard = guardTarget(args.targetHost, target);
  if (!guard.ok) {
    console.error(`${NAME}: ${guard.message}`);
    process.exit(guard.code);
  }
  const { Client } = require("pg");
  const client = new Client({
    connectionString: url,
    options: "-c default_transaction_read_only=on",
  });
  try {
    await client.connect();
    const webBase = (args.webBase ?? process.env.WEB_URL ?? "http://localhost:3001").replace(
      /\/$/,
      "",
    );
    const r = await runReport(client, {
      ordersFrom: args.ordersFrom,
      out: path.resolve(args.out),
      tenantId: args.tenantId,
      webBase,
      target,
      includeTestTenants: args.includeTestTenants === true,
    });
    console.log(
      `${NAME}: ${r.businesses} business(es), ${r.orders} order(s) reported; ${r.excludedTest} order(s) on test businesses left out`,
    );
    for (const f of r.files) console.log(f);
    const { tenants, orders, unreadable } = r.missing;
    if (tenants.length || orders.length || unreadable) {
      console.error(
        `${NAME}: INCOMPLETE: the finder lists ${r.listed.orders} order(s) in ${r.listed.businesses} business(es) and some could not be read. ` +
          `Businesses not found: ${tenants.map((t) => `${t.tenantId} (${t.orders.length} order(s))`).join(", ") || "none"}. ` +
          `Orders not found in their business: ${orders.join(", ") || "none"}. Unreadable finder entries: ${unreadable}.`,
      );
      process.exitCode = 3;
    }
  } catch (e) {
    console.error(`${NAME}: ${e.code ? `failed (${e.code})` : e.message}`);
    process.exitCode = e.exitCode ?? 1;
  } finally {
    await client.end().catch(() => {});
  }
}

if (isInvokedDirectly(process.argv[1], fileURLToPath(import.meta.url))) {
  main().catch((e) => {
    console.error(`${NAME}: ${e.message}`);
    process.exit(e.exitCode ?? 1);
  });
}
