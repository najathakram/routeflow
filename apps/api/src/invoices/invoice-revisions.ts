import { NotFoundException } from "@nestjs/common";
import { roundMoney } from "@routeflow/pricing";
import type { InvoiceRevisionEntry, InvoiceRevisionSource } from "@routeflow/types";
import { revisedAtByInvoice, revisedRowsOf } from "./invoice-detail-read";

/**
 * IF-2b (decision record 2026-12-01 invoice-first, section 11): the `invoice.revised` audit row IS the revision record.
 * No model, no stored number: an entry's `number` is its place in the rows, oldest first. Read only; `db` is the tenant
 * client, so another tenant's invoice is a 404 before any audit row is read.
 */
type RevisionsDb = {
  invoice: { findFirst(args: any): Promise<{ id: string } | null> };
  auditLog: { findMany(args: any): Promise<any[]> };
  user?: { findMany(args: any): Promise<Array<{ id: string; username: string | null }>> };
};

const money = (v: unknown) => roundMoney(Number(v ?? 0));

/** B1611: every source a writer stores; a stored value in this list reads as itself. */
const REVISION_SOURCES = [
  "invoice-edit",
  "order-edit",
  "sale-edit",
] as const satisfies readonly InvoiceRevisionSource[];

// Compile-time: REVISION_SOURCES lists EVERY shared InvoiceRevisionSource (a new source breaks the build).
type MissingRevisionSource = Exclude<InvoiceRevisionSource, (typeof REVISION_SOURCES)[number]>;
const allSourcesListed: [MissingRevisionSource] extends [never] ? true : never = true;
void allSourcesListed;

const isRevisionSource = (v: unknown): v is InvoiceRevisionSource =>
  (REVISION_SOURCES as readonly unknown[]).includes(v);

/** The editors' names, one tenant-scoped read: a removed user or another tenant's id has none. */
export async function editorNamesOf(
  db: Pick<RevisionsDb, "user">,
  rows: Array<{ userId?: string | null }>,
): Promise<Map<string, string | null>> {
  const ids = [...new Set(rows.map((r) => r.userId).filter((v): v is string => !!v))];
  const users =
    ids.length && db.user
      ? await db.user.findMany({
          where: { id: { in: ids }, deletedAt: null },
          select: { id: true, username: true },
        })
      : [];
  return new Map(users.map((u) => [u.id, u.username ?? null]));
}

export async function readInvoiceRevisions(
  db: RevisionsDb,
  invoiceId: string,
): Promise<InvoiceRevisionEntry[]> {
  const invoice = await db.invoice.findFirst({ where: { id: invoiceId }, select: { id: true } });
  if (!invoice) throw new NotFoundException("Invoice not found");
  const rows = await db.auditLog.findMany({
    where: revisedRowsOf(invoiceId),
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: { userId: true, impersonatedBy: true, createdAt: true, meta: true },
  });
  // IF-2.13: one tenant-scoped read names every editor; an unknown or removed user stays null (the screen says so).
  const nameOf = await editorNamesOf(db, rows);
  return rows.map((r, i) => {
    const m = (r.meta ?? {}) as Record<string, any>;
    return {
      number: i + 1,
      byName: r.userId ? (nameOf.get(r.userId) ?? null) : null,
      // Only that support was involved; never the support user's name or id.
      bySupport: !!r.impersonatedBy,
      at: new Date(r.createdAt).toISOString(),
      byUserId: r.userId ?? null,
      impersonatedBy: r.impersonatedBy ?? null,
      // A row written before `source` existed came from the order-edit writer (the only writer then); a source no writer
      // stores reads the same way.
      source: isRevisionSource(m.source) ? m.source : "order-edit",
      reason: typeof m.reason === "string" ? m.reason : null,
      fromStatus: m.fromStatus ?? null,
      toStatus: m.toStatus ?? null,
      totalBefore: money(m.totalBefore),
      totalAfter: money(m.totalAfter),
      moneyEdit: m.figureFree !== true,
      before: m.before ?? null,
      after: m.after ?? null,
      billedTo: m.billedTo,
    };
  });
}

/** IF-2b: the invoice read's `revisionCount`, money edits only (a figure-free save is an entry, not a money revision). */
export async function revisionCountOf(
  db: { auditLog: { count(args: any): Promise<number> } },
  invoiceId: string,
): Promise<number> {
  const where = revisedRowsOf(invoiceId);
  const [all, figureFree] = await Promise.all([
    db.auditLog.count({ where }),
    db.auditLog.count({ where: { ...where, meta: { path: ["figureFree"], equals: true } } }),
  ]);
  return all - figureFree;
}

/** IF-2b: the invoice read's revision fields: when it was last revised, and how many money edits it has had. */
export async function revisionFieldsOf(
  db: Parameters<typeof revisedAtByInvoice>[0] & Parameters<typeof revisionCountOf>[0],
  invoiceId: string,
) {
  const [revisedAt, revisionCount] = await Promise.all([
    revisedAtByInvoice(db, [invoiceId]).then((m) => m.get(invoiceId) ?? null),
    revisionCountOf(db, invoiceId),
  ]);
  return { revisedAt, revisionCount };
}

/** IF-2b: both sides of an order-edit restatement: the row before with the lines it billed, the row after with its own. */
export const revisionSides = <B extends object, A extends { items?: unknown[] | null }>(
  before: B,
  beforeLines: unknown[] | null | undefined,
  after: A,
) => ({
  before: { ...before, lines: (beforeLines ?? []) as Array<Record<string, any>> },
  after: { ...after, lines: (after.items ?? []) as Array<Record<string, any>> },
});
