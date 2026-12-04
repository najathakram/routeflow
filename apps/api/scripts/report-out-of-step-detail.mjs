// B1659 owner report: READ-ONLY, per-business detail of the orders the finder named as out of step with their invoices.
// Input is the finder's JSON (`find-out-of-step-invoices.mjs`). For each business it writes one Markdown file: the contact,
// each affected order and its invoices (links), a line-by-line money comparison, a workaround check (credit notes, other
// invoices, write-offs, audit log, payments) and a computed verdict. The judgement is `orderInvoiceMismatch` from
// @routeflow/pricing, the same predicate as the finder (no second copy); money comes from `computeLineSubtotal`,
// `normalizeBoxesPieces` and `roundMoney`. Build the package first: `npm run build -w packages/pricing`.
//
// NEVER RUN FROM AN IMPLEMENTATION SESSION AGAINST PRODUCTION. Against the compose DB (no flags) it is a local check.
// Against production the owner or lead runs it in two steps (the live-target guard): once to see the host it resolves to,
// then naming that host.
//
//   railway run --service postgres node apps/api/scripts/report-out-of-step-detail.mjs --orders-from=<finder.json> --out=<dir> [--tenant=<id>] [--web-base=<url>]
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
const NAME = "report-out-of-step-detail";
const COMPOSE_URL = "postgresql://user:pass@127.0.0.1:5432/routeflow_dev";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CAP = 100; // rows per list per order: the report is for reading, a longer list says so
const TOL = 0.005; // the pricing package's money tolerance (orderInvoiceMismatch)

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

/** `--orders-from`, `--out`, `--tenant`, `--target-host`, `--web-base`, each at most once. Anything else is refused. */
export function checkArgs(argv) {
  const out = { ok: true };
  const set = (k, v) => (out[k] === undefined ? ((out[k] = v), true) : false);
  for (const a of argv) {
    if (a === "--apply") return { ok: false, message: "read-only: there is no --apply" };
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
 * The computed verdict. `gap` = due - billed for the order (positive: under-billed, negative: over-billed), `offsets`
 * = what the workaround check counted against it (never negative), `ambiguity` = reasons the evidence is unclear,
 * `findings` = the predicate's codes. The tolerance is the pricing package's.
 */
export function verdictOf({ gap, offsets, ambiguity, findings }) {
  const { roundMoney } = require("@routeflow/pricing");
  const abs = Math.abs(roundMoney(gap));
  if (abs <= TOL)
    return findings.length
      ? { verdict: "BOOKKEEPING_ONLY", net: 0 }
      : { verdict: "IN_STEP_NOW", net: 0 };
  const net = roundMoney(abs - offsets);
  if (offsets > abs + TOL)
    return {
      verdict: "NEEDS_A_LOOK",
      net,
      why: `the workarounds found total $${offsets.toFixed(2)}, more than the gap of $${abs.toFixed(2)}`,
    };
  if (ambiguity.length && Math.abs(net) > TOL)
    return { verdict: "NEEDS_A_LOOK", net, why: ambiguity.join("; ") };
  if (offsets <= TOL) return { verdict: "MONEY_GAP_STANDS", net: abs };
  if (Math.abs(net) <= TOL) return { verdict: "LOOKS_FIXED", net: 0 };
  return { verdict: "PARTLY_OFFSET", net };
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

/** The pure analysis of one read order: the predicate, the line comparison, the workaround check and the verdict. */
export function analyse(data, judge) {
  const {
    computeLineSubtotal,
    normalizeBoxesPieces,
    orderLineTest,
    roundMoney,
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
  const liveInv = invoices.filter((i) => i.status !== "VOID");
  const liveItems = items.filter((it) => liveInv.some((i) => i.id === it.invoiceId));
  const delivered = order.status === "DELIVERED";
  const report = judge(
    { id: order.id, status: order.status, lines: live },
    liveInv.map((i) => ({
      id: i.id,
      status: i.status,
      items: liveItems.filter((it) => it.invoiceId === i.id),
    })),
    billed,
  );
  const findings = report ? [...new Set(report.findings.map((f) => f.code))] : [];

  const lineRows = live.map((l) => {
    const basis = delivered ? n(l.deliveredQty) : n(l.qty);
    const norm = normalizeBoxesPieces({ qty: basis, unitsPerBox: l.unitsPerBox });
    const full = Math.abs(basis - n(l.qty)) < 0.0005;
    const due = computeLineSubtotal({
      unitPrice: n(l.unitPrice),
      qty: norm.qty,
      boxes: norm.boxes,
      pieces: norm.pieces,
      unitsPerBox: l.unitsPerBox,
      freeUnits: full ? n(l.promoFreeUnits) : 0,
    });
    const hits = billed.filter((b) => b.orderItemId === l.id);
    const billedMoney = roundMoney(hits.reduce((s, b) => s + n(b.subtotal), 0));
    const billedQty = hits.reduce((s, b) => s + n(b.qty), 0);
    const shown = items
      .filter((it) => it.orderItemId === l.id)
      .map((it) => ({ ...it, invoice: invoices.find((i) => i.id === it.invoiceId) }));
    return {
      l,
      name: l.name ?? l.productName ?? "(unnamed line)",
      norm,
      basis,
      due,
      billedMoney,
      billedQty,
      gap: roundMoney(due - billedMoney),
      shown,
      storedDiffers: full && Math.abs(roundMoney(n(l.subtotal)) - due) > TOL,
    };
  });

  const isOrderLine = orderLineTest(live);
  const liveIds = new Set(live.map((l) => l.id));
  const unmatched = liveItems
    .filter(
      (it) =>
        (!it.orderItemId && isOrderLine(it)) || (it.orderItemId && !liveIds.has(it.orderItemId)),
    )
    .map((it) => ({
      ...it,
      invoice: invoices.find((i) => i.id === it.invoiceId),
      dangling: !!it.orderItemId,
    }));
  const unmatchedMoney = roundMoney(unmatched.reduce((s, it) => s + n(it.subtotal), 0));
  const gapRaw = roundMoney(
    lineRows.reduce((s, r) => s + r.due, 0) -
      lineRows.reduce((s, r) => s + r.billedMoney, 0) -
      unmatchedMoney,
  );
  const gap = delivered ? gapRaw : Math.min(0, gapRaw); // an undelivered order's unbilled part is not yet owed

  const numbers = [order.orderNumber, ...invoices.map((i) => i.invoiceNumber)].filter(Boolean);
  const mentions = (row) => {
    const text = [row.notes, row.internalNotes, row.subject, row.referenceNumber, row.reason]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
    return numbers.some((x) => text.includes(String(x).toLowerCase()));
  };
  const gapNames = new Set(
    lineRows.filter((r) => r.gap > TOL).map((r) => String(r.name).toLowerCase()),
  );
  const gapProducts = new Set(
    lineRows.filter((r) => r.gap > TOL && r.l.productId).map((r) => r.l.productId),
  );
  const invIdSet = new Set(invoices.map((i) => i.id));
  const ambiguity = [];
  let offsets = 0;

  // Other invoices: only a manual invoice (on no order) that carries a gap product or name counts as a workaround.
  const otherFound = [];
  for (const o of others) {
    const its = otherItems.filter((it) => it.invoiceId === o.id);
    const carry = its.filter(
      (it) =>
        (it.productId && gapProducts.has(it.productId)) ||
        gapNames.has(String(it.description ?? "").toLowerCase()),
    );
    const mention = mentions(o);
    if (!carry.length && !mention) continue;
    const amount = roundMoney(carry.reduce((s, it) => s + n(it.subtotal), 0));
    const counted = !o.orderId && carry.length > 0 && gap > TOL;
    if (counted) offsets += amount;
    else if (mention && !carry.length)
      ambiguity.push(
        `invoice ${o.invoiceNumber} mentions the order or invoice number but carries none of the gap's lines`,
      );
    else if (mention && o.orderId)
      ambiguity.push(
        `invoice ${o.invoiceNumber} mentions the order or invoice number but is linked to order ${o.orderNumber ?? "(another)"}`,
      );
    otherFound.push({ o, amount, counted, mention, carry: carry.length });
  }

  // Credit notes: counted against an over-billed gap when they belong to this order's invoices or order links.
  const cnFound = creditNotes
    .map((c) => {
      const ownLink =
        (c.invoiceId && invIdSet.has(c.invoiceId)) ||
        cnOrderLinks.some((x) => x.creditNoteId === c.id && x.orderId === order.id);
      const mention = mentions(c);
      const live = c.status !== "VOID";
      const counted = live && ownLink && gap < -TOL;
      if (counted) offsets += n(c.amount);
      else if (live && mention && !ownLink)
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
  if (gap < -TOL && wo > 0) offsets += roundMoney(wo);

  // Payments: a PAID invoice whose payments differ from its total is shown, and is a reason to look.
  const paid = (invId) =>
    roundMoney(
      payments
        .filter((p) => p.invoiceId === invId && p.status === "PAID")
        .reduce((s, p) => s + n(p.amount), 0),
    );
  for (const i of liveInv)
    if (i.status === "PAID" && Math.abs(paid(i.id) - n(i.total)) > TOL && gap !== 0)
      ambiguity.push(
        `invoice ${i.invoiceNumber} is PAID but its payments total ${fmt(paid(i.id))}, not ${fmt(i.total)}`,
      );
  for (const r of lineRows)
    if (r.storedDiffers && gap !== 0)
      ambiguity.push(
        `line "${r.name}": the order's stored amount ${fmt(r.l.subtotal)} differs from the priced amount ${fmt(r.due)}`,
      );

  offsets = roundMoney(offsets);
  const v = verdictOf({ gap, offsets, ambiguity, findings });
  return {
    report,
    findings,
    lineRows,
    unmatched,
    unmatchedMoney,
    gap,
    offsets,
    ambiguity,
    otherFound,
    cnFound,
    wo,
    paid,
    ...v,
  };
}

const sentence = (a) => {
  const abs = Math.abs(a.gap);
  const dir = a.gap > 0 ? "under-billed" : "over-billed";
  switch (a.verdict) {
    case "MONEY_GAP_STANDS":
      return `${fmt(abs)} ${dir}, with nothing found that offsets it.`;
    case "PARTLY_OFFSET":
      return `The gap is ${fmt(abs)} ${dir}; workarounds found total ${fmt(a.offsets)}; net still open ${fmt(a.net)}.`;
    case "LOOKS_FIXED":
      return `The gap was ${fmt(abs)} ${dir}; workarounds found total ${fmt(a.offsets)}; the net is about $0.00.`;
    case "BOOKKEEPING_ONLY":
      return `No money impact. Broken: ${a.findings.map((c) => FINDING_TEXT[c] ?? c).join("; ")}.`;
    case "NEEDS_A_LOOK":
      return `Needs a look: ${a.why}. Gap ${fmt(abs)} ${dir}, workarounds counted ${fmt(a.offsets)}.`;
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
  );
  out.push(
    "#### Invoices (VOID included and marked)",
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
    "#### Line by line (due = delivered quantity priced by the pricing package; gap = due - billed, positive = under-billed)",
    "",
    table(
      ["Line", "Qty", "Unit price", "Due", "Billed (linked)", "Gap", "Invoice lines that bill it"],
      a.lineRows.map((r) => [
        r.name,
        `${unitsText(r.norm)} (${delivered(o) ? "delivered" : "ordered"})`,
        fmt(r.l.unitPrice),
        fmt(r.due),
        fmt(r.billedMoney),
        fmt(r.gap),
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
    "**Invoice lines not linked to an order line** (their amount is counted as billed):",
    "",
    table(
      ["Invoice", "Description", "Qty", "Amount", "Note"],
      a.unmatched.map((u) => [
        u.invoice.invoiceNumber,
        u.description,
        n(u.qty),
        fmt(u.subtotal),
        u.dangling ? "points at a line that is not live" : "not linked to its order line",
      ]),
    ),
    "",
  );
  out.push(
    `**Total:** due ${fmt(a.lineRows.reduce((s, r) => s + r.due, 0))}, billed ${fmt(a.lineRows.reduce((s, r) => s + r.billedMoney, 0) + a.unmatchedMoney)}, gap ${fmt(a.gap)}${delivered(o) ? "" : " (order not delivered: under-billing is not yet owed, only over-billing counts)"}.`,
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
      ["Number", "Date", "Status", "Total", "On order", "Matching lines", "Mentions", "Counted"],
      a.otherFound.map((x) => [
        x.o.invoiceNumber,
        day(x.o.issueDate),
        x.o.status,
        fmt(x.o.total),
        x.o.orderNumber ?? "none",
        `${x.carry} (${fmt(x.amount)})`,
        x.mention ? "yes" : "no",
        x.counted ? "yes" : "no",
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
const delivered = (o) => o.status === "DELIVERED";

/** The business file: contact, summary and one section per order, money orders first. */
export function renderBusiness(biz, analysed, webBase) {
  const money = analysed.filter(
    (x) => x.a.verdict !== "BOOKKEEPING_ONLY" && x.a.verdict !== "IN_STEP_NOW",
  );
  const under = analysed.reduce((s, x) => s + (x.a.gap > 0 ? x.a.net : 0), 0);
  const over = analysed.reduce((s, x) => s + (x.a.gap < 0 ? x.a.net : 0), 0);
  const raise = [...money]
    .sort((p, q) => q.a.net - p.a.net)
    .filter((x) => x.a.net > TOL)
    .map(
      (x) =>
        `- Order ${x.data.order.orderNumber}: ${x.a.gap > 0 ? "raise an invoice for" : "correct the invoice by a credit note of"} ${fmt(x.a.net)}.`,
    );
  const sorted = [...analysed].sort((p, q) => Math.abs(q.a.gap) - Math.abs(p.a.gap));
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
    `- Orders affected: ${analysed.length}, of which with a money gap: ${money.length}.`,
    `- Total under-billed (net of workarounds): ${fmt(under)}. Total over-billed (net of workarounds): ${fmt(over)}.`,
    `- Net open: ${fmt(under - over)} (positive: the business is owed).`,
    "- Invoices to raise or correct:",
    ...(raise.length ? raise.map((r) => `  ${r}`) : ["  - None: no money gap is open."]),
    "",
    "## Orders (money orders first)",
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
    "## By business",
    "",
    table(
      ["Business", "File", "Orders", "Money orders", "Net open", "Verdicts"],
      bizRows.map((r) => [
        `${r.name} (${r.slug})`,
        `[${r.slug}.md](${r.slug}.md)`,
        r.orders,
        r.money,
        fmt(r.net),
        counts(r),
      ]),
    ),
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
export async function runReport(client, { ordersFrom, out, tenantId, webBase, target }) {
  const { orderInvoiceMismatch } = require("@routeflow/pricing");
  const input = JSON.parse(fs.readFileSync(ordersFrom, "utf8"));
  const wanted = (input.list ?? []).filter(
    (x) => UUID.test(x.tenantId) && UUID.test(x.orderId) && (!tenantId || x.tenantId === tenantId),
  );
  const byTenant = new Map();
  for (const w of wanted)
    byTenant.set(w.tenantId, [...(byTenant.get(w.tenantId) ?? []), w.orderId]);
  const result = await withReadOnly(client, async () => {
    const done = [];
    for (const [tid, orderIds] of byTenant) {
      const [t] = await rows(client, `SELECT id, slug, name, status FROM "Tenant" WHERE id = $1`, [
        tid,
      ]);
      if (!t) continue;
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
    const net = analysed.reduce(
      (s, x) => s + (x.a.gap > 0 ? x.a.net : x.a.gap < 0 ? -x.a.net : 0),
      0,
    );
    indexRows.push({
      name: biz.name,
      slug: safe(biz.slug),
      orders: analysed.length,
      money: analysed.filter((x) => !["BOOKKEEPING_ONLY", "IN_STEP_NOW"].includes(x.a.verdict))
        .length,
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
      rows: indexRows,
    }),
  );
  return {
    businesses: indexRows.length,
    orders: indexRows.reduce((s, r) => s + r.orders, 0),
    files: indexRows.map((r) => path.join(out, `${r.slug}.md`)).concat(path.join(out, "INDEX.md")),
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
    });
    console.log(`${NAME}: ${r.businesses} business(es), ${r.orders} order(s) reported`);
    for (const f of r.files) console.log(f);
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
