/**
 * W-1949: reading a customer move back from its audit row (`invoice.customer-changed`, written by `InvoiceCustomerMove`
 * with `before.customerId`, `after.customerId`, and `extra.paidBy` / `extra.undoOf` on a PAID move). Read only: nothing
 * here writes, and the writer is not touched. Ids come from the row; names come from the customers' rows.
 */
import { Prisma } from "@prisma/client";
import { notesWithoutStatusLines } from "../orders/order-status-lines";
import { INVOICE_REVISED_ACTION, revisedAtByInvoice } from "./invoice-detail-read";

export const CUSTOMER_MOVE_ACTION = "invoice.customer-changed";
/** W-3910: the order's own row of the same move; the invoice's line stands for it in the feed. */
export const ORDER_MOVE_ACTION = "order.customer-moved";

export type MoveMeta = { fromId: string; toId: string; paidByNew: boolean; undo: boolean };

/** The ids and answers a stored move row holds, or null for a row of unknown shape. */
export function readMoveMeta(meta: unknown): MoveMeta | null {
  const m = meta as {
    before?: { customerId?: unknown };
    after?: { customerId?: unknown };
    extra?: { paidBy?: unknown; undoOf?: unknown };
  } | null;
  const fromId = m?.before?.customerId;
  const toId = m?.after?.customerId;
  if (typeof fromId !== "string" || typeof toId !== "string") return null;
  return {
    fromId,
    toId,
    paidByNew: m?.extra?.paidBy === "NEW_CUSTOMER",
    undo: typeof m?.extra?.undoOf === "string",
  };
}

/** The latest `invoice.customer-changed` row of an invoice (the one reader of "the last move": Undo and the response id). */
export async function lastCustomerMove(
  db: any,
  tenantId: string | null | undefined,
  invoiceId: string,
) {
  return db.auditLog.findFirst({
    where: {
      tenantId,
      entityType: "invoice",
      entityId: invoiceId,
      action: CUSTOMER_MOVE_ACTION,
    },
    orderBy: { createdAt: "desc" },
    select: { id: true, createdAt: true, meta: true },
  });
}

/** W-3910: an order's change requests made while it was this customer's: the next move's `before` says whose it was. */
export async function requestsOfCustomer<T extends { createdAt: Date }>(
  db: any,
  order: { id: string; customerId: string },
  requests: T[],
): Promise<T[]> {
  if (!requests.length) return requests;
  const invoices: Array<{ id: string }> = await db.invoice.findMany({
    where: { orderId: order.id },
    select: { id: true },
  });
  const ofOrder = { path: ["refs"], array_contains: [{ id: order.id }] };
  const deleted: Array<{ entityId: string }> = await db.auditLog.findMany({
    where: { action: "invoice.deleted", meta: ofOrder }, // its moves are still there
    select: { entityId: true },
  });
  const ids = [order.id, ...invoices.map((i) => i.id), ...deleted.map((d) => d.entityId)];
  const rows: Array<{ createdAt: Date; meta: any }> = await db.auditLog.findMany({
    where: {
      entityType: { in: ["invoice", "Order"] },
      action: { in: [CUSTOMER_MOVE_ACTION, ORDER_MOVE_ACTION] },
      entityId: { in: ids },
    },
    orderBy: { createdAt: "asc" },
    select: { createdAt: true, meta: true },
  });
  // A void invoice that followed later (`sale.order` false) moved no order.
  const moves = rows.filter((m) => JSON.parse(m.meta?.extra?.sale ?? "{}").order !== false);
  return requests.filter((r) => {
    const next = moves.find((m) => m.createdAt > r.createdAt);
    return !next || readMoveMeta(next.meta)?.fromId === order.customerId;
  });
}

const noteLines = (row: any): string[] =>
  ((notesWithoutStatusLines(row.notes) ?? "") as string).split("\n").filter((line) => line.trim());

/** An order with its lines; of an invoice the lines only, its own note is the business's words. */
const noted = (paper: any): any[] =>
  "orderId" in paper ? (paper.items ?? []) : [paper, ...(paper.lineItems ?? paper.items ?? [])];

/** W-3910: an online order's note lines at a move, for its audit row; only `ownNotes` reads them back. */
export async function notesAtMove(tx: any, id: string) {
  const order = await tx.order.findFirst({
    where: { id, source: "APP", sourceRecorded: true, templateId: null },
    include: { lineItems: true, invoices: { include: { items: true } } },
  });
  return JSON.stringify(
    (order ? [order, ...order.invoices] : []).flatMap(noted).flatMap(noteLines),
  );
}

/** W-3910: the notes on a customer's papers and pages. A line the order had at a move follows whoever it left first. */
export async function ownNotes(db: any, ...papers: any[]): Promise<void> {
  if (!papers.flatMap(noted).some((row) => row.notes)) return;
  const orderOf = (paper: any) => paper.orderId ?? paper.id;
  const moves: any[] = await db.auditLog.findMany({
    where: {
      entityType: "Order",
      action: ORDER_MOVE_ACTION,
      entityId: { in: papers.map(orderOf) },
    },
    orderBy: { createdAt: "desc" }, // the first move that holds a line has the last word
  });
  for (const paper of papers) {
    const own = moves.filter((m) => m.entityId === orderOf(paper));
    const whose = new Map<string, string>(
      own.flatMap(({ meta }) =>
        JSON.parse(meta.extra?.notes ?? "[]").map((line: string) => [line, meta.before.customerId]),
      ),
    );
    for (const row of noted(paper)) {
      const isOwn = (line: string) => [undefined, paper.customerId].includes(whose.get(line));
      const lines = noteLines(row);
      if (!lines.every(isOwn)) row.notes = lines.filter(isOwn).join("\n") || null;
    }
  }
}

/** W-3621: a line as the invoice's last move wrote it down, when its price was no staff discount then. */
export async function lineBeforeMove(db: any, tenantId: string | null | undefined, id: string) {
  const move = await lastCustomerMove(db, tenantId, id);
  const lines: any[] = JSON.parse(move?.meta?.extra?.lines ?? "[]");
  return (lineId?: string) =>
    lines.find((l) => l.id === lineId && ["STANDARD", "SPECIAL"].includes(l.priceType));
}

/** A tenant client or the global one: only the customer model is read here, and every where carries `tenantId`. */
type Db = { auditLog: any; customer: any };

/** `{ id -> businessName }` for these customers: one read, tenant-scoped. */
export async function customerNames(
  db: Db,
  tenantId: string,
  ids: string[],
): Promise<Map<string, string>> {
  const want = [...new Set(ids)];
  if (!want.length) return new Map();
  const rows: Array<{ id: string; businessName: string }> = await db.customer.findMany({
    where: { tenantId, id: { in: want } },
    select: { id: true, businessName: true },
  });
  return new Map(rows.map((c) => [c.id, c.businessName]));
}

/**
 * Which of one invoice's moves are RETURNS. `moves` is the invoice's WHOLE chain, oldest to newest, so the answer never
 * depends on a page. A move is a return when it carries `extra.undoOf`, or when it exactly reverses the move before it
 * (its to is that move's from, and its from is that move's to) AND that earlier move was not itself a return. So
 * A to B to A is a return (no list label, History reads "Moved back"), A to B to A to B is a move again (B's list reads
 * "Moved from A"), and A to B to A to B to A is a return once more. One function for the list and for History.
 */
export function returnFlags(moves: MoveMeta[]): boolean[] {
  const flags: boolean[] = [];
  moves.forEach((cur, i) => {
    const prev = moves[i - 1];
    flags.push(
      cur.undo || (!!prev && !flags[i - 1] && cur.toId === prev.fromId && cur.fromId === prev.toId),
    );
  });
  return flags;
}

export type MovedFrom = { customerId: string; businessName: string };

type AuditFactRow = {
  entityId: string | null;
  action: string;
  createdAt: Date;
  fromId: string | null;
  toId: string | null;
  paidBy: string | null;
  undoOf: string | null;
  rn: number;
};

/**
 * The list page's ONE audit read, replacing the `revisedAtByInvoice` groupBy so `findAll` keeps its pinned call count. One
 * tenant-scoped `$queryRaw` through the `Prisma.sql` tagged template (every value bound, never interpolated text):
 *  - revisions: `DISTINCT ON ("entityId", action) ... ORDER BY "entityId", action, "createdAt" DESC`, so one row per invoice,
 *    its latest `invoice.revised`; only its `createdAt` is selected (never its meta: it holds the line snapshots), which
 *    is exactly the groupBy's `_max(createdAt)`;
 *  - moves (staff only): every move of the page's invoices, oldest first (`rn` is its place in that invoice's chain), with
 *    only the ids and flags the reader uses pulled out of the meta with `#>>`, so `returnFlags` can walk the whole chain
 *    (a move row holds ids only and an invoice has a handful).
 * Without a tenant id nothing is read raw: revisions come from the tenant client as before and no move is read.
 */
async function readAuditFacts(
  raw: { $queryRaw: (sql: Prisma.Sql) => Promise<unknown> },
  tenantId: string,
  ids: string[],
  withMoves: boolean,
): Promise<AuditFactRow[]> {
  const revisions = Prisma.sql`
    SELECT DISTINCT ON ("entityId", action)
      "entityId", action, "createdAt",
      NULL::text AS "fromId", NULL::text AS "toId", NULL::text AS "paidBy", NULL::text AS "undoOf", 1::int AS rn
    FROM "AuditLog"
    WHERE "tenantId" = ${tenantId} AND "entityType" = 'invoice'
      AND action = ${INVOICE_REVISED_ACTION} AND "entityId" = ANY(${ids}::text[])
      AND meta #>> '{unsent}' IS DISTINCT FROM 'true'
    ORDER BY "entityId", action, "createdAt" DESC`;
  if (!withMoves) return (await raw.$queryRaw(revisions)) as AuditFactRow[];
  const moves = Prisma.sql`
    SELECT "entityId", action, "createdAt", "fromId", "toId", "paidBy", "undoOf", rn::int AS rn
    FROM (
      SELECT "entityId", action, "createdAt",
        meta #>> '{before,customerId}' AS "fromId", meta #>> '{after,customerId}' AS "toId",
        meta #>> '{extra,paidBy}' AS "paidBy", meta #>> '{extra,undoOf}' AS "undoOf",
        ROW_NUMBER() OVER (PARTITION BY "entityId" ORDER BY "createdAt" ASC, id ASC) AS rn
      FROM "AuditLog"
      WHERE "tenantId" = ${tenantId} AND "entityType" = 'invoice'
        AND action = ${CUSTOMER_MOVE_ACTION} AND "entityId" = ANY(${ids}::text[])
    ) m`;
  return (await raw.$queryRaw(Prisma.sql`(${revisions}) UNION ALL (${moves})`)) as AuditFactRow[];
}

/**
 * For the list: each row's `revisedAt` and (staff, `withMoves`) "Moved from {A}". A buyer path asks for revisions only and
 * never reads names. An invoice shows a label only when its latest move put it with its current customer and is not a
 * return (`returnFlags`). The name read runs only when a shown move exists, once for the page; a from-customer whose
 * name cannot be read shows no label.
 */
export async function listAuditFacts(
  raw: { $queryRaw: (sql: Prisma.Sql) => Promise<unknown> },
  tdb: Db,
  tenantId: string | null,
  rows: Array<{ id: string; customerId: string }>,
  withMoves: boolean,
): Promise<{ revisedAt: Map<string, Date>; movedFrom: Map<string, MovedFrom> }> {
  const revisedAt = new Map<string, Date>();
  const movedFrom = new Map<string, MovedFrom>();
  if (!rows.length) return { revisedAt, movedFrom };
  const ids = rows.map((r) => r.id);
  if (!tenantId) return { revisedAt: await revisedAtByInvoice(tdb, ids), movedFrom };
  const facts = await readAuditFacts(raw, tenantId, ids, withMoves);
  const customerOf = new Map(rows.map((r) => [r.id, r.customerId]));
  const chains = new Map<string, Array<{ rn: number; m: MoveMeta }>>();
  for (const f of facts) {
    if (!f.entityId) continue;
    if (f.action === INVOICE_REVISED_ACTION) {
      if (!revisedAt.has(f.entityId)) revisedAt.set(f.entityId, f.createdAt);
    } else if (withMoves && f.action === CUSTOMER_MOVE_ACTION && f.fromId && f.toId) {
      const m: MoveMeta = {
        fromId: f.fromId,
        toId: f.toId,
        paidByNew: f.paidBy === "NEW_CUSTOMER",
        undo: !!f.undoOf,
      };
      const chain = chains.get(f.entityId) ?? [];
      chain.push({ rn: Number(f.rn), m });
      chains.set(f.entityId, chain);
    }
  }
  // Walk each invoice's moves oldest to newest; its label comes from the LAST move, when it is not a return.
  const shown: Array<[string, MoveMeta]> = [];
  for (const [id, chain] of chains) {
    const moves = chain.sort((x, y) => x.rn - y.rn).map((c) => c.m);
    const last = moves[moves.length - 1];
    if (last.toId === customerOf.get(id) && !returnFlags(moves)[moves.length - 1])
      shown.push([id, last]);
  }
  if (!shown.length) return { revisedAt, movedFrom };
  const names = await customerNames(
    tdb,
    tenantId,
    shown.map(([, m]) => m.fromId),
  );
  for (const [id, m] of shown) {
    const businessName = names.get(m.fromId);
    if (businessName) movedFrom.set(id, { customerId: m.fromId, businessName });
  }
  return { revisedAt, movedFrom };
}
