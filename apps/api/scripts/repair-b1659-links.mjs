// apps/api/scripts/repair-b1659-links.mjs
//
// B1659 (panel ruling quick-1906, owner-approved): repair the LINKS and COUNTERS of orders that are out of step with
// their live invoices, one tenant per run. Links and counters only: no amount, total, status or line is ever written,
// and an issued invoice is not changed in any way a customer can see.
//
//   node apps/api/scripts/repair-b1659-links.mjs --tenant=<uuid> [--orders <id,id>] [--accept-unbilled <id,id>] [--out <file>]   # DRY RUN
//   node apps/api/scripts/repair-b1659-links.mjs --tenant=<uuid> --apply --plan <file> \
//       --confirm-plan <sha256> --guard-sha <sha> --i-have-a-fresh-backup \
//       [--live-tenant-override --confirm "REPAIR <n> ORDERS"]      (n = REPAIR + REPAIR_UNBILLED orders)
//
// DRY RUN (the default) is READ ONLY: the session and the transaction are proved read-only, then rolled back. For each
// order the finder's predicate flags today (`orderInvoiceMismatch`, @routeflow/pricing) it pairs links with the ONE
// rule (`exactLinkPairs`, @routeflow/pricing), predicts the after-state with the same predicate, and classes the order:
//   REPAIR   every order-like line pairs exactly and the predicted after-state has no high finding;
//   PARTIAL  some lines pair, the rest do not (QTY_DIFF, PACK_DIFF, AMBIGUOUS, NO_ORDER_LINE, ...);
//   NONE     nothing pairs.
//   REPAIR_UNBILLED (R-1710 part 2) only for an order NAMED in `--accept-unbilled <orderId,...>` (the list is the flag;
//            --orders alone never widens it; an id that is not flagged today, not in the tenant or outside --orders
//            refuses the whole run, exit 1, nothing planned): every order-like invoice line pairs exactly and the
//            predicted after-state's high findings are exactly {DELIVERED_UNBILLED}. The plan records each line's
//            predicted unbilled qty (ids and qtys). The apply rolls back on any other high finding, an unbilled qty that
//            differs from the plan, or a lowered counter. It never bills: staff bill the gap through the normal split.
// HELD: an order with a PAID invoice whose live payments do not sum to its total (or any invoice paid beyond its total)
// is never REPAIR, whatever pairs: it prints as `held, PAYMENT_MISMATCH` and nothing is written for it.
// A counter is only ever RAISED to what linked lines bill; a line that bills less than its counter stays flagged, so
// the order is not REPAIR. The plan is written under local-assets/ only (ids and codes, no name, no amount) with its
// sha256. Output is counts only, never a slug.
//
// ONE WRITER: `--apply` calls the API's own compiled writers from dist - `relinkExactPairs` and `setInvoicedQty`,
// under `withOrderBillingLock` (SA-760 R-1: the Order row, then its invoices id-sorted). There is no SQL or Prisma
// write of a link or a counter in this file. Run `npm run build -w packages/pricing -w apps/api` first. It needs PR-B
// (relinkExactPairs) and the counter derive (F2) on the branch it runs from; a writer missing from dist stops it.
//
// APPLY (B681's gate set, ALL must pass or nothing is written): --plan with --confirm-plan equal to the plan's own
// sha256; --guard-sha (the code PR's merge) an ancestor of HEAD; --i-have-a-fresh-backup; the plan's tenant and
// database fingerprint match this run; a LIVE tenant also needs --live-tenant-override plus the typed phrase
// `REPAIR <n> ORDERS` (n = REPAIR orders in the plan), and the protected-tenant guard (row 195): a paying or
// Stripe-linked tenant needs its own operator override (--allow-protected <tenantId>, backup and the typed phrase at a
// real terminal). A test tenant goes through assertTestTenant. Only REPAIR orders are written, each in ONE short
// transaction with SET LOCAL lock_timeout: lock, re-verify the order against the plan (changed since: skipped), relink,
// re-derive the counters, re-read, and ROLL BACK on a counter that went down, a link that is not in the plan, or any
// high finding left. PARTIAL and NONE orders are never written; they stay on the review list in the result file.
//
// Exit: 0 ok (skipped and rolled-back orders are reported, not errors) - 1 refused or bad arguments, nothing written -
// 2 environment or connection error.

import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { Pool } from "pg";
import { exactLinkPairs, orderInvoiceMismatch, roundMoney } from "@routeflow/pricing";
import { resolveDatabaseUrl, scrubSecrets } from "./lib/railway-db-url.mjs";
import { guardTarget, runReadOnly, targetOf } from "./report-low-stock-digest.mjs";

const SCRIPT = "repair-b1659-links";
const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "../../..");
const LOCAL_ASSETS = join(REPO_ROOT, "local-assets");
const requireCjs = createRequire(import.meta.url);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EPS = 0.0005; // quantities are Decimal(10,3)
const CHUNK = 200;
let databaseUrl;

const num = (v) => Number(v ?? 0) || 0;
const byId = (a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
export const sha256Of = (obj) => createHash("sha256").update(JSON.stringify(obj)).digest("hex");

// ---- arguments ------------------------------------------------------------------------------------------------

const VALUE_FLAGS = {
  "--tenant": "tenantId",
  "--orders": "orders",
  "--plan": "plan",
  "--confirm-plan": "confirmPlan",
  "--guard-sha": "guardSha",
  "--confirm": "confirm",
  "--target-host": "targetHost",
  "--out": "out",
  "--accept-unbilled": "acceptUnbilled",
};
const BOOL_FLAGS = {
  "--apply": "apply",
  "--i-have-a-fresh-backup": "backup",
  "--backup-taken": "backup",
  "--live-tenant-override": "liveOverride",
};
const APPLY_ONLY = ["plan", "confirmPlan", "guardSha", "confirm", "backup", "liveOverride"];

/** One tenant uuid, every flag at most once (`--allow-protected` may repeat), unknown arguments refused. Pure. */
export function parseArgs(argv) {
  const fail = (message) => ({ ok: false, message });
  const out = { ok: true, apply: false, backup: false, liveOverride: false, allowProtected: [] };
  const seen = new Set();
  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i];
    const eq = raw.startsWith("--") ? raw.indexOf("=") : -1;
    const flag = eq > 0 ? raw.slice(0, eq) : raw;
    const inline = eq > 0 ? raw.slice(eq + 1) : undefined;
    if (flag in BOOL_FLAGS) {
      if (inline !== undefined || seen.has(flag)) return fail(`bad or repeated argument: ${flag}`);
      seen.add(flag);
      out[BOOL_FLAGS[flag]] = true;
      continue;
    }
    if (!(flag in VALUE_FLAGS) && flag !== "--allow-protected")
      return fail(`unknown argument: ${flag}`);
    let value = inline;
    if (value === undefined) {
      value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) return fail(`${flag} needs a value`);
      i += 1;
    }
    if (flag === "--allow-protected") {
      out.allowProtected.push(value);
      continue;
    }
    if (seen.has(flag)) return fail(`repeated argument: ${flag}`);
    seen.add(flag);
    out[VALUE_FLAGS[flag]] = value;
  }
  if (out.tenantId === undefined) return fail("--tenant=<uuid> is required (one tenant per run)");
  if (!UUID.test(out.tenantId)) return fail("--tenant must be a tenant uuid");
  const ids = (csv) => [
    ...new Set(
      csv
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  ];
  if (out.orders !== undefined) out.orders = ids(out.orders);
  // the list itself is the flag (R-1710 part 2): no boolean, and --orders alone never widens the rule
  out.acceptUnbilled = out.acceptUnbilled === undefined ? [] : ids(out.acceptUnbilled);
  if (out.apply && out.plan === undefined) return fail("--apply requires --plan <file>");
  if (!out.apply) {
    const stray = APPLY_ONLY.find((k) => out[k] !== undefined && out[k] !== false);
    if (stray) return fail(`${stray} is only valid with --apply`);
  } else if (out.out !== undefined || out.orders !== undefined || seen.has("--accept-unbilled")) {
    return fail(
      "--out, --orders and --accept-unbilled belong to the dry run; --apply replays the saved plan",
    );
  }
  return out;
}

/** Plan, result and plan-input files live under <repo>/local-assets/ only. Relative paths are repo-root relative. */
export function insideLocalAssets(p) {
  const rel = relative(LOCAL_ASSETS, resolve(REPO_ROOT, p));
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

// ---- the plan (pure) ------------------------------------------------------------------------------------------

const highCodes = (report) => [
  ...new Set((report?.findings ?? []).filter((f) => f.severity === "high").map((f) => f.code)),
];

export const PAYMENT_MISMATCH = "PAYMENT_MISMATCH";
export const DELIVERED_UNBILLED = "DELIVERED_UNBILLED";
const WRITES = ["REPAIR", "REPAIR_UNBILLED"];

/**
 * For each line the judge flags DELIVERED_UNBILLED: { orderItemId, qty } = delivered minus what the linked lines bill,
 * in order-line id order. Quantities only (Decimal(10,3)); no amount.
 */
export function unbilledGap(report, lines, billed) {
  const billedQty = new Map();
  for (const b of billed)
    if (b.orderItemId)
      billedQty.set(b.orderItemId, (billedQty.get(b.orderItemId) ?? 0) + num(b.qty));
  const deliveredOf = new Map(lines.map((l) => [l.id, num(l.deliveredQty)]));
  return (report?.findings ?? [])
    .filter((f) => f.code === DELIVERED_UNBILLED && f.orderItemId)
    .map((f) => ({
      orderItemId: f.orderItemId,
      qty: Number(
        ((deliveredOf.get(f.orderItemId) ?? 0) - (billedQty.get(f.orderItemId) ?? 0)).toFixed(3),
      ),
    }))
    .sort((a, b) => (a.orderItemId < b.orderItemId ? -1 : 1));
}

/**
 * The apply's after-state verdict for one order: null when it holds, else the rollback code. A REPAIR order must have
 * no high finding left. A REPAIR_UNBILLED order may have exactly DELIVERED_UNBILLED left, on exactly the lines and
 * quantities the plan recorded (anything else, COUNTER_DRIFT and the rest included, rolls back).
 */
export function highOutcome(entry, report, lines, billed) {
  if (entry.class !== "REPAIR_UNBILLED") return report?.high ? "ROLLED_BACK_HIGH" : null;
  if (highCodes(report).some((c) => c !== DELIVERED_UNBILLED)) return "ROLLED_BACK_HIGH";
  const now = unbilledGap(report, lines, billed);
  return JSON.stringify(now) === JSON.stringify(entry.unbilled ?? [])
    ? null
    : "ROLLED_BACK_UNBILLED_DIFF";
}

/**
 * A PAID invoice whose live payments (every non-VOID one) do not sum to its total, or any invoice paid beyond its
 * total. An invoice without `total` or `paid` (a hand-built unit row) is not judged. Compared to the cent.
 */
export function paymentMismatch(inv) {
  if (inv.total === undefined || inv.total === null || inv.paid === undefined || inv.paid === null)
    return false;
  const diff = roundMoney(num(inv.paid) - num(inv.total));
  return inv.status === "PAID" ? diff !== 0 : diff > 0;
}

/**
 * One order, read as { order: { id, status, lines }, invoices: [{ id, status, total, paid, items }], billed } (numbers, not
 * Decimals), -> its class and, for REPAIR, the exact links and counter raises the apply will make. `billed` is every
 * live invoice line that points at one of the order's lines, on whatever invoice (the predicate's own input).
 */
export function classifyOrder({ order, invoices, billed, accepted = false }) {
  const live = order.lines.filter((l) => l.status !== "CANCELLED");
  const judge = (lines, invs, b) =>
    orderInvoiceMismatch({ id: order.id, status: order.status, lines }, invs, b);
  const beforeReport = judge(live, invoices, billed);
  const none = {
    links: [],
    counters: [],
    review: [],
    pairable: 0,
    unbilled: [],
    reasons: [],
    before: [],
    after: [],
  };
  if (!beforeReport?.high) return { class: "CLEAN", ...none };

  const items = invoices.flatMap((i) => i.items);
  const itemById = new Map(items.map((i) => [i.id, i]));
  const verdicts = exactLinkPairs(items, order.lines);
  const pairs = verdicts.filter((v) => v.verdict === "PAIR" && v.orderItemId);
  const linkTo = new Map(pairs.map((p) => [p.invoiceItemId, p.orderItemId]));
  const afterInvoices = invoices.map((inv) => ({
    ...inv,
    items: inv.items.map((it) =>
      linkTo.has(it.id) ? { ...it, orderItemId: linkTo.get(it.id) } : it,
    ),
  }));
  const afterBilled = [
    ...billed,
    ...pairs.map((p) => ({
      orderItemId: p.orderItemId,
      qty: itemById.get(p.invoiceItemId).qty,
      subtotal: itemById.get(p.invoiceItemId).subtotal,
    })),
  ];
  const billedQty = new Map();
  for (const b of afterBilled)
    if (b.orderItemId)
      billedQty.set(b.orderItemId, (billedQty.get(b.orderItemId) ?? 0) + num(b.qty));
  // a counter is only raised to what linked lines bill; a line that bills less keeps its counter and stays flagged
  const counters = [];
  const afterLines = live.map((l) => {
    const want = billedQty.get(l.id) ?? 0;
    if (want > num(l.invoicedQty) + EPS) {
      counters.push({ orderItemId: l.id, from: num(l.invoicedQty), to: want });
      return { ...l, invoicedQty: want };
    }
    return l;
  });
  const afterReport = judge(afterLines, afterInvoices, afterBilled);
  const rest = verdicts.filter((v) => v.verdict !== "PAIR");
  const review = rest.map((v) => ({
    invoiceItemId: v.invoiceItemId,
    verdict: v.verdict,
    qty: num(itemById.get(v.invoiceItemId).qty),
  }));
  const after = highCodes(afterReport);
  // payments are outside the predicate: an invoice whose recorded payments do not match its total needs a person
  const hold = invoices.some(paymentMismatch);
  const writes = pairs.length + counters.length > 0;
  const repair = !hold && !afterReport?.high && writes;
  // R-1710 part 2: a LISTED order whose every order-like line pairs exactly and whose only residual is the unbilled gap
  const gap = unbilledGap(afterReport, afterLines, afterBilled);
  const unbilledOnly =
    accepted &&
    !hold &&
    !repair &&
    writes &&
    rest.length === 0 &&
    after.length === 1 &&
    after[0] === DELIVERED_UNBILLED &&
    gap.length > 0;
  const writesPlanned = repair || unbilledOnly;
  const cls = repair
    ? "REPAIR"
    : unbilledOnly
      ? "REPAIR_UNBILLED"
      : pairs.length > 0
        ? "PARTIAL"
        : "NONE";
  return {
    class: cls,
    // links and counters are planned for REPAIR and REPAIR_UNBILLED only: a PARTIAL or NONE order is never written
    links: writesPlanned
      ? pairs.map((p) => ({ invoiceItemId: p.invoiceItemId, orderItemId: p.orderItemId }))
      : [],
    counters: writesPlanned ? counters : [],
    // a not-written order with nothing unmatched (a repaired one, or one held for its payments) still shows the lines
    // staff must bill; an order with unmatched lines shows none, its gap would be a guess before the links exist
    unbilled: unbilledOnly
      ? gap
      : pairs.length === 0 && rest.length === 0
        ? unbilledGap(beforeReport, live, billed)
        : [],
    review,
    pairable: pairs.length,
    reasons: writesPlanned
      ? []
      : [
          ...new Set([
            ...after,
            ...rest.map((v) => v.verdict),
            ...(hold ? [PAYMENT_MISMATCH] : []),
          ]),
        ].sort(),
    before: highCodes(beforeReport).sort(),
    after: after.sort(),
  };
}

/** What the plan pins about an order: its status and updatedAt, every line, every live invoice and its lines. */
export function fingerprintOf({ order, invoices }) {
  const s = (v) => (v === null || v === undefined ? null : String(v));
  const d = (v) => (v instanceof Date ? v.toISOString() : s(v));
  return sha256Of({
    order: [order.id, order.status, d(order.updatedAt)],
    lines: [...order.lines]
      .sort(byId)
      .map((l) => [
        l.id,
        l.status,
        s(l.qty),
        s(l.subtotal),
        s(l.invoicedQty),
        s(l.deliveredQty),
        s(l.unitsPerBox),
        l.name ?? null,
        l.productId ?? null,
        d(l.updatedAt),
      ]),
    invoices: [...invoices]
      .sort(byId)
      .map((i) => [
        i.id,
        i.status,
        s(i.total),
        s(i.paid),
        d(i.updatedAt),
        [...i.items]
          .sort(byId)
          .map((it) => [
            it.id,
            it.orderItemId ?? null,
            it.productId ?? null,
            it.description,
            s(it.qty),
            s(it.subtotal),
            s(it.unitsPerBox),
            it.systemKind ?? null,
            d(it.updatedAt),
          ]),
      ]),
  });
}

/** True when any counter is lower than it was (by line id). A line missing afterwards is not a decrease. */
export function counterWentDown(beforeLines, afterLines) {
  const now = new Map(afterLines.map((l) => [l.id, l.invoicedQty]));
  return beforeLines.some((l) => now.has(l.id) && num(now.get(l.id)) + EPS < num(l.invoicedQty));
}

export const dbFingerprintOf = (url) => {
  const u = new URL(url);
  return sha256Of([u.hostname, u.port, decodeURIComponent(u.pathname.slice(1))]);
};

/** The apply gate set (B681), fail closed: { ok } or { ok: false, reason }, and the phrase a LIVE tenant must type. Pure. */
export function applyGate({ args, plan, planSha, dbFingerprint, tenant, isAncestor }) {
  const repair = plan.orders.filter((o) => WRITES.includes(o.class)).length;
  const phrase = tenant.live ? `REPAIR ${repair} ORDERS` : null;
  const refuse = (reason, extra = {}) => ({
    ok: false,
    reason,
    ...(phrase ? { phrase } : {}),
    ...extra,
  });
  if (!args.confirmPlan) return refuse("--confirm-plan <sha256> is required");
  if (args.confirmPlan !== planSha)
    return refuse("--confirm-plan does not equal the plan's own sha256");
  if (!args.guardSha) return refuse("--guard-sha <sha> is required");
  if (!/^[0-9a-f]{7,40}$/i.test(args.guardSha) || !isAncestor(args.guardSha))
    return refuse("--guard-sha is not a commit that is an ancestor of HEAD");
  if (!args.backup) return refuse("--i-have-a-fresh-backup is required");
  if (plan.version !== 1) return refuse("unknown plan version");
  if (plan.tenantId !== args.tenantId || tenant.id !== args.tenantId)
    return refuse("the plan is for another tenant");
  if (plan.dbFingerprint !== dbFingerprint)
    return refuse("the plan was made against another database");
  if (plan.live !== tenant.live)
    return refuse("the tenant's live or test class changed since the plan");
  if (repair === 0)
    return refuse("the plan has no REPAIR order: nothing to apply", { nothing: true });
  if (tenant.live && (!args.liveOverride || args.confirm !== phrase))
    return refuse(`a LIVE tenant needs --live-tenant-override and --confirm "${phrase}"`);
  return { ok: true, repair, ...(phrase ? { phrase } : {}) };
}

// ---- reading --------------------------------------------------------------------------------------------------

/** Orders (with their lines, live invoices and billed lines) as plain numbers. `db` is a client or a transaction. */
async function readOrders(db, tenantId, orderIds) {
  const orders = await db.order.findMany({
    where: { tenantId, id: { in: orderIds } },
    orderBy: { id: "asc" },
    select: {
      id: true,
      status: true,
      updatedAt: true,
      lineItems: {
        select: {
          id: true,
          name: true,
          productId: true,
          status: true,
          qty: true,
          deliveredQty: true,
          invoicedQty: true,
          subtotal: true,
          unitsPerBox: true,
          updatedAt: true,
        },
      },
    },
  });
  const invoices = await db.invoice.findMany({
    where: { tenantId, orderId: { in: orderIds }, status: { not: "VOID" } },
    orderBy: { id: "asc" },
    select: {
      id: true,
      orderId: true,
      status: true,
      total: true,
      updatedAt: true,
      payments: { where: { status: { not: "VOID" } }, select: { amount: true } },
      items: {
        orderBy: { id: "asc" },
        select: {
          id: true,
          orderItemId: true,
          productId: true,
          systemKind: true,
          description: true,
          qty: true,
          subtotal: true,
          unitsPerBox: true,
          updatedAt: true,
        },
      },
    },
  });
  const lineIds = orders.flatMap((o) => o.lineItems.map((l) => l.id));
  const billedRows = lineIds.length
    ? await db.invoiceItem.findMany({
        where: {
          orderItemId: { in: lineIds },
          invoice: { tenantId, status: { not: "VOID" } },
        },
        select: { orderItemId: true, qty: true, subtotal: true },
      })
    : [];
  const plain = (row, keys) =>
    Object.fromEntries(Object.entries(row).map(([k, v]) => [k, keys.includes(k) ? num(v) : v]));
  return orders.map((o) => {
    const own = new Set(o.lineItems.map((l) => l.id));
    return {
      order: {
        id: o.id,
        status: o.status,
        updatedAt: o.updatedAt,
        lines: o.lineItems.map((l) => plain(l, ["qty", "deliveredQty", "invoicedQty", "subtotal"])),
      },
      invoices: invoices
        .filter((i) => i.orderId === o.id)
        .map((i) => ({
          id: i.id,
          status: i.status,
          total: num(i.total),
          paid: roundMoney(i.payments.reduce((sum, p) => sum + num(p.amount), 0)),
          updatedAt: i.updatedAt,
          items: i.items.map((it) => plain(it, ["qty", "subtotal"])),
        })),
      billed: billedRows
        .filter((b) => own.has(b.orderItemId))
        .map((b) => ({ orderItemId: b.orderItemId, qty: num(b.qty), subtotal: num(b.subtotal) })),
    };
  });
}

async function readTenant(db, tenantId) {
  const t = await db.tenant.findUnique({
    where: { id: tenantId },
    select: { id: true, slug: true, status: true, class: true, deletedAt: true },
  });
  if (!t) return null;
  const sub = await db.tenantSubscription.findFirst({
    where: { tenantId },
    select: { planKey: true, stripeSubId: true, couponFull: true },
  });
  const { isTestTenant } = requireCjs("../../../scripts/lib/test-tenants.cjs");
  return {
    ...t,
    // the slug decides in memory only and is never printed
    live: !isTestTenant(t.slug),
    sub: sub ?? null, // no subscription row: protectedArm takes a null sub (never paying, never stripe-linked)
  };
}

/** Every order of the tenant that has a live invoice, in id order. */
async function scanOrderIds(db, tenantId) {
  const rows = await db.invoice.findMany({
    where: { tenantId, orderId: { not: null }, status: { not: "VOID" } },
    distinct: ["orderId"],
    orderBy: { orderId: "asc" },
    select: { orderId: true },
  });
  return rows.map((r) => r.orderId);
}

/**
 * The plan, or `{ refused: [orderId, ...] }` when --accept-unbilled names an order that is not flagged today, is not in
 * this tenant, or is outside --orders: the whole run is refused and nothing is planned or written.
 */
export async function buildPlan(db, tenant, { orderIds, dbFingerprint, acceptUnbilled = [] }) {
  const accept = new Set(acceptUnbilled);
  if (orderIds && acceptUnbilled.some((id) => !orderIds.includes(id)))
    return { refused: acceptUnbilled.filter((id) => !orderIds.includes(id)).sort() };
  const ids = orderIds ?? (await scanOrderIds(db, tenant.id));
  const orders = [];
  const flagged = new Set();
  let examined = 0;
  for (let i = 0; i < ids.length; i += CHUNK) {
    for (const read of await readOrders(db, tenant.id, ids.slice(i, i + CHUNK))) {
      examined += 1;
      const c = classifyOrder({ ...read, accepted: accept.has(read.order.id) });
      if (c.class === "CLEAN") continue;
      flagged.add(read.order.id);
      orders.push({
        orderId: read.order.id,
        orderStatus: read.order.status,
        class: c.class,
        reasons: c.reasons,
        fingerprint: fingerprintOf(read),
        links: c.links,
        counters: c.counters,
        pairable: c.pairable,
        unbilled: c.unbilled,
        review: c.review,
      });
    }
  }
  const missing = acceptUnbilled.filter((id) => !flagged.has(id)).sort();
  if (missing.length) return { refused: missing };
  orders.sort((a, b) => (a.orderId < b.orderId ? -1 : 1));
  const count = (cls) => orders.filter((o) => o.class === cls).length;
  return {
    version: 1,
    tenantId: tenant.id,
    live: tenant.live,
    dbFingerprint,
    scope: orderIds ? "listed" : "scan",
    counts: {
      examined,
      REPAIR: count("REPAIR"),
      REPAIR_UNBILLED: count("REPAIR_UNBILLED"),
      PARTIAL: count("PARTIAL"),
      NONE: count("NONE"),
    },
    orders,
  };
}

/**
 * The dry run's per-order printout (ids and counts only, no name, no amount): for each REPAIR order every link and
 * counter the apply would write, a PARTIAL or NONE order as not written, then one line saying nothing that carries money
 * moves. The plan holds links and counters and nothing else, so that line is the plan's own shape, not a prediction.
 */
export function describePlan(plan) {
  const n = (count, one, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;
  const lines = [];
  let links = 0;
  let counters = 0;
  let repaired = 0;
  for (const o of plan.orders) {
    if (WRITES.includes(o.class)) {
      repaired += 1;
      links += o.links.length;
      counters += o.counters.length;
      const gap = o.unbilled ?? [];
      lines.push(
        `order ${o.orderId} ${o.class}: ${n(o.links.length, "link")}, ${n(o.counters.length, "counter")}` +
          (gap.length ? `, ${n(gap.length, "unbilled line")} left for staff to bill` : ""),
      );
      for (const l of o.links)
        lines.push(`  link: invoice line ${l.invoiceItemId} -> order line ${l.orderItemId}`);
      for (const c of o.counters)
        lines.push(`  counter: order line ${c.orderItemId} invoiced qty ${c.from} -> ${c.to}`);
      for (const g of gap)
        lines.push(
          `  unbilled: order line ${g.orderItemId} qty ${g.qty} (nothing is billed by the repair)`,
        );
    } else {
      const held = (o.reasons ?? []).includes(PAYMENT_MISMATCH);
      const gap = o.unbilled ?? [];
      const parts = [];
      if (o.review.length > 0) parts.push(`${n(o.review.length, "line")} left for staff`);
      if (gap.length > 0) parts.push(`${n(gap.length, "unbilled line")} still to bill`);
      if (parts.length === 0)
        parts.push(held ? "nothing written until the payments are checked" : "nothing to match");
      lines.push(
        `order ${o.orderId} ${o.class}: ${held ? `held, ${PAYMENT_MISMATCH}` : "not written"}, ${parts.join(", ")}`,
      );
      for (const g of gap)
        lines.push(
          `  unbilled: order line ${g.orderItemId} qty ${g.qty} (still to bill; the script bills nothing)`,
        );
    }
  }
  lines.push(
    `totals unchanged: ${n(links, "link")} and ${n(counters, "counter")} on ${n(repaired, "order")}; ` +
      "no invoice amount, tax, total or status and no order total is written",
  );
  return lines;
}

/**
 * After an apply: for each REPAIR_UNBILLED order that was repaired, the lines staff still have to bill (ids and
 * quantities; the repair bills nothing). Empty when no such order was repaired.
 */
export function describeResults(plan, results) {
  const repaired = new Set(results.filter((r) => r.outcome === "REPAIRED").map((r) => r.orderId));
  const lines = [];
  for (const o of plan.orders) {
    if (o.class !== "REPAIR_UNBILLED" || !repaired.has(o.orderId)) continue;
    const gap = o.unbilled ?? [];
    lines.push(
      `order ${o.orderId} repaired; ${gap.length} unbilled ${gap.length === 1 ? "line" : "lines"} still to bill`,
    );
    for (const g of gap) lines.push(`  still to bill: order line ${g.orderItemId} qty ${g.qty}`);
  }
  return lines;
}

/**
 * Where an apply writes its result: `<plan>.result.json` the first time, then `<plan>.result-<UTC stamp>.json`
 * (with -2, -3 on a clash) once one exists, so a replayed plan never overwrites the first apply's record.
 */
export function resultPathFor(planPath, taken, at = new Date()) {
  const first = `${planPath}.result.json`;
  if (!taken(first)) return first;
  const stamp = at
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d+Z$/, "Z");
  let path = `${planPath}.result-${stamp}.json`;
  for (let k = 2; taken(path); k += 1) path = `${planPath}.result-${stamp}-${k}.json`;
  return path;
}

// ---- applying -------------------------------------------------------------------------------------------------

class Rollback extends Error {
  constructor(outcome) {
    super(outcome);
    this.outcome = outcome;
  }
}

function loadDist() {
  try {
    const mods = {
      relink: requireCjs(join(HERE, "..", "dist", "invoices", "invoice-line-relink.js")),
      derive: requireCjs(join(HERE, "..", "dist", "invoices", "invoiced-qty-derive.js")),
      lock: requireCjs(join(HERE, "..", "dist", "invoices", "order-billing-lock.js")),
      claim: requireCjs(join(HERE, "..", "dist", "invoices", "unvoid-billing-claim.js")),
    };
    const missing = [
      ["relinkExactPairs", mods.relink],
      ["setInvoicedQty", mods.derive],
      ["withOrderBillingLock", mods.lock],
    ].filter(([name, mod]) => typeof mod[name] !== "function");
    if (missing.length || !mods.claim.CLAIM_LINE_QUERY)
      throw new Error(
        `not exported from dist: ${missing.map(([n]) => n).join(", ") || "CLAIM_LINE_QUERY"}`,
      );
    return {
      relinkExactPairs: mods.relink.relinkExactPairs,
      setInvoicedQty: mods.derive.setInvoicedQty,
      withOrderBillingLock: mods.lock.withOrderBillingLock,
      CLAIM_LINE_QUERY: mods.claim.CLAIM_LINE_QUERY,
    };
  } catch (e) {
    throw new Error(
      `${SCRIPT}: cannot load the compiled writers from apps/api/dist. Build the branch that has them ` +
        `(\`npm run build -w packages/pricing -w apps/api\`) (${e.message})`,
    );
  }
}

/** One REPAIR or REPAIR_UNBILLED order in ONE short transaction. Returns an outcome code; a rollback leaves the order exactly as it was. */
async function repairOrder(prisma, dist, tenantId, entry) {
  try {
    return await prisma.$transaction(
      async (tx) => {
        await tx.$executeRawUnsafe("SET LOCAL lock_timeout = '5s'");
        await tx.$executeRaw`SELECT set_config('app.current_tenant_id', ${tenantId}, true)`;
        await dist.withOrderBillingLock(tx, tenantId, entry.orderId);
        const [before] = await readOrders(tx, tenantId, [entry.orderId]);
        if (!before || fingerprintOf(before) !== entry.fingerprint) return "SKIPPED_CHANGED";

        await dist.relinkExactPairs(tx, entry.orderId);
        const lineItems = await tx.orderItem.findMany({
          where: { orderId: entry.orderId, status: { not: "CANCELLED" } },
          ...dist.CLAIM_LINE_QUERY,
        });
        await dist.setInvoicedQty(tx, { id: entry.orderId, lineItems });

        const [after] = await readOrders(tx, tenantId, [entry.orderId]);
        if (counterWentDown(before.order.lines, after.order.lines))
          throw new Rollback("ROLLED_BACK_COUNTER_DOWN");
        const planned = new Map(entry.links.map((l) => [l.invoiceItemId, l.orderItemId]));
        const was = new Map(
          before.invoices.flatMap((i) => i.items.map((it) => [it.id, it.orderItemId])),
        );
        const now = new Map(
          after.invoices.flatMap((i) => i.items.map((it) => [it.id, it.orderItemId])),
        );
        const linksOk =
          was.size === now.size &&
          [...was].every(([id, link]) => now.get(id) === (planned.get(id) ?? link));
        if (!linksOk) throw new Rollback("ROLLED_BACK_LINK_DIFF");
        const report = orderInvoiceMismatch(
          {
            id: after.order.id,
            status: after.order.status,
            lines: after.order.lines.filter((l) => l.status !== "CANCELLED"),
          },
          after.invoices,
          after.billed,
        );
        const verdict = highOutcome(
          entry,
          report,
          after.order.lines.filter((l) => l.status !== "CANCELLED"),
          after.billed,
        );
        if (verdict) throw new Rollback(verdict);
        return "REPAIRED";
      },
      { timeout: 30_000, maxWait: 10_000 },
    );
  } catch (e) {
    if (e instanceof Rollback) return e.outcome;
    if (/lock timeout|55P03/i.test(String(e?.message))) return "SKIPPED_LOCK_TIMEOUT";
    throw e;
  }
}

// ---- main -----------------------------------------------------------------------------------------------------

const isAncestor = (sha) => {
  try {
    execFileSync("git", ["merge-base", "--is-ancestor", sha, "HEAD"], {
      cwd: REPO_ROOT,
      stdio: "ignore",
    });
    return true;
  } catch {
    return false;
  }
};

const writeJson = (file, body, flag = "w") => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(body, null, 2)}\n`, { flag });
};

async function main() {
  const argv = process.argv.slice(2);
  const args = parseArgs(argv);
  if (!args.ok) {
    console.error(`${SCRIPT}: ${args.message}`);
    process.exit(1);
  }
  for (const f of [args.out, args.plan]) {
    if (f !== undefined && !insideLocalAssets(f)) {
      console.error(`${SCRIPT}: files live under local-assets/ only`);
      process.exit(1);
    }
  }
  try {
    databaseUrl = resolveDatabaseUrl(process.env);
  } catch (err) {
    console.error(err.message);
    process.exit(2);
  }
  const target = targetOf(databaseUrl);
  console.error(`${SCRIPT}: DB host ${target.host} · database ${target.database}`);
  const guard = guardTarget(args.targetHost, target);
  if (!guard.ok) {
    console.error(`${SCRIPT}: ${guard.message}`);
    process.exit(guard.code);
  }
  const dbFingerprint = dbFingerprintOf(databaseUrl);
  const pool = new Pool({
    connectionString: databaseUrl,
    ...(args.apply ? {} : { options: "-c default_transaction_read_only=on" }),
  });
  const prisma = new PrismaClient({ adapter: new PrismaPg(pool) });
  try {
    if (!args.apply) return await dryRun({ args, pool, prisma, dbFingerprint });
    return await apply({ args, argv, prisma, dbFingerprint });
  } finally {
    await prisma.$disconnect();
    await pool.end();
  }
}

async function dryRun({ args, pool, prisma, dbFingerprint }) {
  const plan = await runReadOnly(pool, prisma, async (tx) => {
    const tenant = await readTenant(tx, args.tenantId);
    if (!tenant) return null;
    return buildPlan(tx, tenant, {
      orderIds: args.orders,
      acceptUnbilled: args.acceptUnbilled,
      dbFingerprint,
    });
  });
  if (!plan) {
    console.error(`${SCRIPT}: tenant not found`);
    process.exitCode = 1;
    return;
  }
  if (plan.refused) {
    console.error(
      `${SCRIPT}: refusing - --accept-unbilled names ${plan.refused.length} order(s) that are not flagged today, ` +
        `not in this tenant or outside --orders: ${plan.refused.join(", ")}. Nothing planned, nothing written.`,
    );
    process.exitCode = 1;
    return;
  }
  const sha = sha256Of(plan);
  const file =
    args.out ??
    join(
      "local-assets",
      "b1659-repair",
      `plan-${plan.tenantId.slice(0, 8)}-${sha.slice(0, 8)}.json`,
    );
  writeJson(resolve(REPO_ROOT, file), plan);
  const c = plan.counts;
  console.log(`plan sha256: ${sha}`);
  console.log(`plan file: ${file}`);
  console.log(
    `orders examined ${c.examined} · REPAIR ${c.REPAIR} · REPAIR_UNBILLED ${c.REPAIR_UNBILLED}` +
      ` · PARTIAL ${c.PARTIAL} · NONE ${c.NONE}` +
      ` · ${plan.live ? "LIVE" : "test"} tenant`,
  );
  for (const line of describePlan(plan)) console.log(line);
  console.log(
    "DRY RUN - nothing written. To apply: --apply --plan <file> --confirm-plan <sha256> " +
      "--guard-sha <merge sha> --i-have-a-fresh-backup" +
      (plan.live
        ? ` --live-tenant-override --confirm "REPAIR ${c.REPAIR + c.REPAIR_UNBILLED} ORDERS"`
        : ""),
  );
}

async function apply({ args, argv, prisma, dbFingerprint }) {
  const protectedGuard = requireCjs("./lib/live-target-guard.cjs");
  args.backup = protectedGuard.hasBackupAttestation(argv, "--i-have-a-fresh-backup", () => {});
  let plan;
  try {
    plan = JSON.parse(readFileSync(resolve(REPO_ROOT, args.plan), "utf8"));
  } catch {
    console.error(`${SCRIPT}: refusing to write - the plan file cannot be read`);
    process.exitCode = 1;
    return;
  }
  const tenant = await readTenant(prisma, args.tenantId);
  if (!tenant) {
    console.error(`${SCRIPT}: refusing to write - tenant not found`);
    process.exitCode = 1;
    return;
  }
  const gate = applyGate({
    args,
    plan,
    planSha: sha256Of(plan),
    dbFingerprint,
    tenant: { id: tenant.id, live: tenant.live },
    isAncestor,
  });
  if (!gate.ok) {
    console.error(`${SCRIPT}: refusing to write - ${gate.reason}`);
    process.exitCode = 1;
    return;
  }
  if (!tenant.live) {
    requireCjs("../../../scripts/lib/test-tenants.cjs").assertTestTenant(tenant.slug, SCRIPT);
  } else {
    // Row 195 (#3344): a paying or Stripe-linked tenant is a protected row; it needs its own operator override.
    try {
      protectedGuard.refuseRetiredFlags(argv);
      const { protectedArm } = requireCjs("./lib/paying-tenant.cjs");
      const slugs = requireCjs("./lib/protected-slugs.cjs").loadProtectedSlugs(
        process.env,
        databaseUrl,
      );
      const row = {
        id: tenant.id,
        slug: tenant.slug,
        status: tenant.status,
        class: tenant.class,
        deletedAt: tenant.deletedAt,
      };
      const override =
        protectedArm(row, tenant.sub, slugs) === null
          ? undefined
          : await protectedGuard.confirmProtectedOverride({ tenantId: tenant.id, argv });
      protectedGuard.assertWritableTenant(row, tenant.sub, slugs, { allowProtected: override });
    } catch (err) {
      console.error(`${SCRIPT}: refusing to write - ${err.message}`);
      process.exitCode = 1;
      return;
    }
  }
  const dist = loadDist();
  const results = [];
  for (const entry of plan.orders.filter((o) => WRITES.includes(o.class)))
    results.push({
      orderId: entry.orderId,
      outcome: await repairOrder(prisma, dist, tenant.id, entry),
    });
  const count = (pick) => results.filter((r) => pick(r.outcome)).length;
  const left = plan.orders.filter((o) => !WRITES.includes(o.class));
  // never overwrites: a replayed plan (a lock-timeout re-run, or a mistaken second apply) gets its own file
  const resultFile = resultPathFor(resolve(REPO_ROOT, args.plan), existsSync);
  writeJson(
    resultFile,
    {
      tenantId: tenant.id,
      planSha: sha256Of(plan),
      orders: results,
      review: left.map((o) => ({
        orderId: o.orderId,
        class: o.class,
        reasons: o.reasons,
        review: o.review,
      })),
    },
    "wx",
  );
  console.log(
    `repaired ${count((o) => o === "REPAIRED")} · skipped, changed since the plan ${count((o) => o === "SKIPPED_CHANGED")}` +
      ` · skipped, lock timeout ${count((o) => o === "SKIPPED_LOCK_TIMEOUT")}` +
      ` · rolled back ${count((o) => o.startsWith("ROLLED_BACK"))}` +
      ` · left for review (PARTIAL or NONE) ${left.length}`,
  );
  for (const line of describeResults(plan, results)) console.log(line);
  console.log(`result file: ${relative(REPO_ROOT, resultFile)}`);
}

const isMain = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;
if (isMain) {
  main().catch((err) => {
    const msg = err?.message ?? String(err);
    console.error(databaseUrl ? scrubSecrets(msg, databaseUrl) : msg);
    process.exit(2);
  });
}
