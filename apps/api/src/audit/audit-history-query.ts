import { BadRequestException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import type {
  AuditArea,
  AuditCustomerMove,
  AuditHistoryEntry,
  AuditHistoryPage,
  MovementType,
} from "@routeflow/types";
import {
  AUDIT_ACTIVITY_DEFAULT_DAYS,
  AUDIT_HISTORY_CHILD_MAX,
  AUDIT_HISTORY_PAGE,
  AUDIT_HISTORY_PAGE_MAX,
  AUDIT_SUPPORT_ACTOR_NAME,
} from "./audit-event-registry";
import {
  INTERCEPTOR_VERBS,
  auditReadableActions,
  toHistoryFields,
  type StoredAuditRow,
} from "./audit-history-fields";
import { AUDIT_ACTIONS } from "./audit-actions.constant";
import { auditSubjects } from "./audit-subjects";
import { roundMoney } from "@routeflow/pricing";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { stockLedgerFields } from "./stock-ledger-fields";
import {
  CUSTOMER_MOVE_ACTION,
  customerNames,
  ORDER_MOVE_ACTION,
  returnFlags,
  readMoveMeta,
  type MoveMeta,
} from "../invoices/invoice-moved-from";
import { oldCostToday } from "../products/cost-put-back";
import { packIntrosOf } from "../products/pack-intro-undo";
import { DELIVERED_WITHOUT_ROW } from "../invoices/invoice-send-state";
import type { PrismaService } from "../prisma/prisma.service";

/**
 * W-1504 PR-7a (R12): the ONE reader of the audit trail. History (one record) and Activity (the business's feed) both
 * come from here; web and mobile render `AuditHistoryEntry` and never see a stored action or meta.
 *
 * - Tenant scope: SA-1551's guard. `tenantId` is required, `tenantContext` is required (null only on a system path),
 *   and a request tenant that differs from `tenantId` throws. Every query also filters on `tenantId`.
 * - Keyset `(createdAt desc, id desc)`, page 25, max 50. Each source reads `limit + 1` rows after the cursor; the
 *   sources are merged here by the same key, so ties on `createdAt` never duplicate or skip a row.
 * - A split payment's one feed line is totalled by one more read, only when the page holds one (`groupTotals`).
 * - Queries per page, at most five, and two more (W-1949) when the page holds a customer move: one tenant-scoped read of that
 *   invoice's moves (ids only, so a return is read from the whole chain, never the page) and one of the customers' names for
 *   its line. The five are: the record's rows; for an invoice, its payment and credit-note ids (capped) and the
 *   rows of those that ref the invoice; for a product, one `StockMovement` page (SA-Q10: the stock ledger IS the
 *   inventory trail) and, when it holds an adjustment, one read of the actors behind it; then one read of the actors' names.
 * - W-3651: an invoice also reads one page of its delivered emails that wrote no row of their own (`DELIVERED_WITHOUT_ROW`).
 * - W-2963: a page holding a customer price line reads those customers' names once more.
 * - W-3902: a page holding a cost line reads those products' pack answers once, to say the old cost in today's pieces.
 * - W-3020: the feed also reads each line's subjects, one query per record type on the page (`audit-subjects.ts`).
 * - Interceptor rows (`POST /api/...`) are request logs and never returned.
 * - W-3030: a customer's History returns registered actions only (its other stored rows are evidence, not History).
 */
export type AuditReadDb = Pick<
  PrismaService,
  | "advancePayment"
  | "auditLog"
  | "creditNote"
  | "customer"
  | "emailDelivery"
  | "invoice"
  | "invoicePayment"
  | "product"
  | "return"
  | "stockMovement"
  | "supplier"
  | "supplierCredit"
  | "user"
  | "vendorBill"
>;

export type AuditHistoryScope = {
  tenantId: string;
  tenantContext: { getOrNull(): string | null } | null;
  /** One record's history. Exclusive with the feed filters. */
  entity?: { type: string; id: string };
  /** Activity feed filters. */
  area?: AuditArea;
  actorId?: string;
  from?: Date;
  to?: Date;
  cursor?: string;
  limit?: number;
  /** The clock the feed's default range is judged at. */
  now?: Date;
  /**
   * R13 (R-715): whether the caller may see cost (`maySeeCost`, common/cost-fields.ts). False leaves every COST-area
   * action out of the query (history and feed alike), so a refused caller never receives a cost row. Required: no
   * caller reads without saying.
   */
  costVisible: boolean;
};

type Cursor = { at: Date; id: string };

export function encodeAuditCursor(at: Date, id: string): string {
  return Buffer.from(JSON.stringify([at.toISOString(), id])).toString("base64url");
}

export function decodeAuditCursor(raw: string): Cursor {
  const bad = () => new BadRequestException("This page link is out of date. Reload the list.");
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
  } catch {
    throw bad();
  }
  if (!Array.isArray(parsed) || parsed.length !== 2) throw bad();
  const [iso, id] = parsed as unknown[];
  if (typeof iso !== "string" || typeof id !== "string" || !id) throw bad();
  const at = new Date(iso);
  if (Number.isNaN(at.getTime()) || at.toISOString() !== iso) throw bad();
  return { at, id };
}

/** `(createdAt, id) < cursor` in the `(createdAt desc, id desc)` order. */
const after = (c: Cursor | null) =>
  c ? { OR: [{ createdAt: { lt: c.at } }, { createdAt: c.at, id: { lt: c.id } }] } : {};
const ORDER = [{ createdAt: "desc" as const }, { id: "desc" as const }];
const NOT_INTERCEPTOR = { NOT: INTERCEPTOR_VERBS.map((v) => ({ action: { startsWith: v } })) };

const AUDIT_SELECT = {
  id: true,
  createdAt: true,
  userId: true,
  impersonatedBy: true,
  action: true,
  entityType: true,
  entityId: true,
  meta: true,
} as const;

type Line = {
  entry: Omit<AuditHistoryEntry, "actor">;
  userId: string | null;
  support: boolean;
  /** The stored meta of an AUDIT row (W-1949 reads a move's ids from it); never returned. */
  meta?: unknown;
  /** The record the row is about (a move's previous move is the next older one of the same record). */
  entityId?: string | null;
  entityType?: string;
  /** W-3020: a split's one line also names the other parts' invoices (set by `groupTotals`). */
  also?: AuditHistoryEntry["refs"];
};

function auditLine(r: StoredAuditRow): Line {
  const f = toHistoryFields(r);
  return {
    userId: r.userId,
    support: !!r.impersonatedBy,
    meta: r.meta,
    entityId: r.entityId,
    entityType: r.entityType,
    entry: {
      id: r.id,
      at: r.createdAt.toISOString(),
      action: r.action,
      label: f.label,
      area: f.area,
      bySupport: !!r.impersonatedBy,
      via: f.via,
      before: f.before,
      after: f.after,
      reason: f.reason,
      refs: f.refs,
      source: "AUDIT",
      legacy: f.legacy,
    },
  };
}

type MovementRow = {
  id: string;
  createdAt: Date;
  type: MovementType;
  quantity: { toString(): string } | number;
  stockAfter: { toString(): string } | number | null;
  performedById: string | null;
  reason: string | null;
  reasonNote: string | null;
  notes: string | null;
  reference: string | null;
};

// Keyed by the shared MovementType mirror (L-072): a new movement type does not compile until it has a label.
const MOVEMENT_LABEL: Record<MovementType, string> = {
  ADJUSTMENT: "Stock adjusted",
  PURCHASE: "Stock received",
  SALE: "Stock sold",
  RETURN: "Stock returned",
  WRITE_OFF: "Stock written off",
  COST_BASIS: "Stock value changed",
  LANDED_COST: "Purchase charge added to stock value",
};

/** Who really made the change, from the `stock.adjusted` row that refs the movement (the ledger names only the JWT user). */
type MovementActor = { userId: string | null; impersonatedBy: string | null };

function movementLine(m: MovementRow, actor?: MovementActor): Line {
  const f = stockLedgerFields(m);
  return {
    userId: actor ? actor.userId : m.performedById,
    support: !!actor?.impersonatedBy,
    entry: {
      id: m.id,
      at: m.createdAt.toISOString(),
      action: `stock.${m.type.toLowerCase()}`,
      label: MOVEMENT_LABEL[m.type],
      area: "STOCK",
      bySupport: !!actor?.impersonatedBy,
      via: null,
      before: f.before,
      after: f.after,
      reason: f.reason,
      refs: [],
      source: "STOCK_LEDGER",
      legacy: false,
    },
  };
}

const PAYMENT_LINE = "payment.recorded";
/** The first row of a payment: a split's one feed line, carrying its total. */
const PAYMENT_HEADS = [PAYMENT_LINE, "payment.recorded-by-support"];
/** A later invoice of a split payment: its invoice's History shows it, the feed leaves it out. */
const PAYMENT_PARTS = ["payment.recorded-part", "payment.recorded-by-support-part"];
/** W-2963: rows of a many-line price save; the save's one line stands for them in the feed. W-3965: an import can change thousands of box sizes. */
const PRICE_PARTS = [
  "product.price-changed-part",
  "product.customer-price-changed-part",
  "product.box-size-changed",
];
/** A split's rows are written in one request, so within minutes of its first. */
const SPLIT_WINDOW_MS = 10 * 60_000;
const splitEnd = (at: string) => new Date(Date.parse(at) + SPLIT_WINDOW_MS).toISOString();
const groupOf = (refs: AuditHistoryEntry["refs"]) =>
  refs.find((r) => r.type === "PaymentGroup")?.id;

/** Each split payment line's total: its own row plus its own later rows, read once for the page (newest first). */
async function groupTotals(
  db: AuditReadDb,
  tenantId: string,
  page: Line[],
): Promise<Map<string, number>> {
  const heads = page.filter((l) => PAYMENT_HEADS.includes(l.entry.action) && groupOf(l.entry.refs));
  if (!heads.length) return new Map();
  const rows = (await db.auditLog.findMany({
    where: {
      tenantId,
      entityType: "payment",
      action: { in: [...PAYMENT_HEADS, ...PAYMENT_PARTS] },
      createdAt: {
        gte: new Date(heads[heads.length - 1].entry.at),
        lte: new Date(splitEnd(heads[0].entry.at)),
      },
      OR: heads.map((l) => ({
        meta: {
          path: ["refs"],
          array_contains: [{ type: "PaymentGroup", id: groupOf(l.entry.refs)! }],
        },
      })),
    },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: AUDIT_SELECT,
  })) as StoredAuditRow[];
  const all = rows.map(auditLine);
  return new Map(
    heads.map((head) => {
      const { entry } = head;
      const end = splitEnd(entry.at);
      const mine = all.filter(
        (l) =>
          groupOf(l.entry.refs) === groupOf(entry.refs) &&
          l.entry.at >= entry.at &&
          l.entry.at <= end,
      );
      // the same group paid again at once (one order's hand-over group) has its own line and total
      const next = mine.find((l) => PAYMENT_HEADS.includes(l.entry.action) && l.entry.at > entry.at)
        ?.entry.at;
      const parts = next ? mine.filter((l) => l.entry.at < next) : mine;
      head.also = parts.flatMap((l) => l.entry.refs.filter((r) => r.type === "Invoice"));
      return [
        entry.id,
        roundMoney(parts.reduce((sum, l) => sum + Number(l.entry.after?.amount ?? 0), 0)),
      ];
    }),
  );
}

/** A line that may ref the customer whose price moved: its own action, its tier, or a price table row. */
const isCustomerPrice = (l: Line) =>
  /^(product\.(customer-price-changed|prices-)|customer\.price-tier-)/.test(l.entry.action);

const FEED_MAX_MS = AUDIT_ACTIVITY_DEFAULT_DAYS * 86_400_000;

/**
 * SA-Q7 (prod 2026-12-01): the feed walks the createdAt index and filters by tenant (no (tenantId, createdAt) index
 * yet: PR-S). Bounded to 30 days its p95 is 8.26 ms; unbounded it walks the whole index (p95 980 ms). So EVERY feed
 * query carries both bounds, at most 30 days apart, and a wider ask is a 400 before any query. A cursor is ANDed with
 * this window, so paging never reads past it. Widen only after PR-S lands.
 */
function feedWindow(scope: AuditHistoryScope): { gte: Date; lte: Date } {
  const lte = scope.to ?? scope.now ?? new Date();
  const gte = scope.from ?? new Date(lte.getTime() - FEED_MAX_MS);
  if (gte > lte) throw new BadRequestException("The start date is after the end date.");
  if (lte.getTime() - gte.getTime() > FEED_MAX_MS)
    throw new BadRequestException({
      code: API_ERROR_CODES.AUDIT_RANGE_TOO_WIDE,
      message: `Pick a range of ${AUDIT_ACTIVITY_DEFAULT_DAYS} days or less.`,
    });
  return { gte, lte };
}

function checkScope(scope: AuditHistoryScope): number {
  if (!scope.tenantId)
    throw new Error("readAuditHistory needs a tenant id (never an unscoped read)");
  if (scope.tenantContext === undefined)
    throw new Error("readAuditHistory needs a tenantContext (null only on a system path)");
  const requestTenant = scope.tenantContext?.getOrNull() ?? null;
  if (requestTenant && requestTenant !== scope.tenantId)
    throw new Error("readAuditHistory: the tenant id differs from the request's tenant");
  if (scope.entity && (scope.area || scope.actorId || scope.from || scope.to))
    throw new Error("readAuditHistory reads either one record or the feed, not both");
  const limit = scope.limit ?? AUDIT_HISTORY_PAGE;
  if (!Number.isInteger(limit) || limit < 1 || limit > AUDIT_HISTORY_PAGE_MAX)
    throw new Error(`readAuditHistory: limit must be 1..${AUDIT_HISTORY_PAGE_MAX}`);
  return limit;
}

/**
 * The ledger line names `performedById`, the JWT user: under a support token that is the tenant's own staff member.
 * The `stock.adjusted` row that refs the movement holds the real actor (R-597), so the line takes it from there.
 * One read per page, only when the page holds an ADJUSTMENT; older movements have no row and keep the ledger's name.
 */
async function stockActors(
  db: AuditReadDb,
  tenantId: string,
  productId: string,
  moves: MovementRow[],
): Promise<Map<string, MovementActor>> {
  const adjusted = moves.filter((m) => m.type === "ADJUSTMENT").map((m) => m.id);
  if (!adjusted.length) return new Map();
  const rows = await db.auditLog.findMany({
    where: {
      tenantId,
      entityType: "Product",
      entityId: productId,
      action: { in: auditReadableActions("STOCK") },
      OR: adjusted.map((mid) => ({ meta: { path: ["refs"], array_contains: [{ id: mid }] } })),
    },
    select: { userId: true, impersonatedBy: true, meta: true },
  });
  const out = new Map<string, MovementActor>();
  for (const r of rows) {
    const refs = (r.meta as { refs?: Array<{ id?: string }> } | null)?.refs ?? [];
    for (const ref of refs)
      if (ref.id) out.set(ref.id, { userId: r.userId, impersonatedBy: r.impersonatedBy });
  }
  return out;
}

/** W-1949: each customer-move line's names and payer, from one name read for the page (none when the page holds no move). */
async function customerMoves(
  db: AuditReadDb,
  tenantId: string,
  page: Line[],
): Promise<Map<string, AuditCustomerMove>> {
  const rows = page
    .filter((l) => l.entry.action === CUSTOMER_MOVE_ACTION && !l.entry.legacy)
    .map((l) => ({ id: l.entry.id, line: l, m: readMoveMeta(l.meta) }));
  // B1: a move is a return by the whole chain's walk (`returnFlags`), not by what this page happens to hold: ONE tenant-scoped
  // read of the moves (ids only, oldest first) of the invoices that have a move on this page, only when the page holds one.
  const flagOf = new Map<string, boolean>();
  const entityIds = [...new Set(rows.map((r) => r.line.entityId).filter((x): x is string => !!x))];
  if (entityIds.length) {
    const chainRows: Array<{ id: string; entityId: string | null; meta: unknown }> =
      await db.auditLog.findMany({
        where: {
          tenantId,
          entityType: "invoice",
          action: CUSTOMER_MOVE_ACTION,
          entityId: { in: entityIds },
        },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        select: { id: true, entityId: true, meta: true },
      });
    const chains = new Map<string, Array<{ id: string; m: MoveMeta }>>();
    for (const c of chainRows) {
      const m = readMoveMeta(c.meta);
      if (!m || !c.entityId) continue;
      chains.set(c.entityId, [...(chains.get(c.entityId) ?? []), { id: c.id, m }]);
    }
    for (const chain of chains.values()) {
      const flags = returnFlags(chain.map((c) => c.m));
      chain.forEach((c, i) => flagOf.set(c.id, flags[i]));
    }
  }
  const names = await customerNames(
    db,
    tenantId,
    rows.flatMap((r) => (r.m ? [r.m.fromId, r.m.toId] : [])),
  );
  return new Map(
    rows.map(({ id, m }): [string, AuditCustomerMove] => [
      id,
      {
        fromName: (m && names.get(m.fromId)) ?? null,
        toName: (m && names.get(m.toId)) ?? null,
        paidByName: (m?.paidByNew && names.get(m.toId)) || null,
        undo: m ? (flagOf.get(id) ?? m.undo) : false,
      },
    ]),
  );
}

export async function readAuditHistory(
  db: AuditReadDb,
  scope: AuditHistoryScope,
): Promise<AuditHistoryPage> {
  const limit = checkScope(scope);
  const window = scope.entity ? null : feedWindow(scope);
  const { tenantId } = scope;
  const cursor = scope.cursor ? decodeAuditCursor(scope.cursor) : null;
  const take = limit + 1;
  const lines: Line[] = [];
  // A product's History reads the stock ledger (SA-Q10), so the STOCK audit rows would repeat its lines; they reach it
  // through the ledger line's actor instead (`stockActors`). The Activity feed has no ledger lines and keeps the rows.
  const readsLedger = scope.entity?.type === "Product";
  const hidden = [
    ...(scope.costVisible ? [] : auditReadableActions("COST")),
    ...(readsLedger ? auditReadableActions("STOCK") : []),
  ];
  const audit = async (where: Prisma.AuditLogWhereInput) => {
    const rows = await db.auditLog.findMany({
      where: {
        AND: [
          { tenantId },
          where,
          after(cursor),
          ...(hidden.length ? [{ action: { notIn: hidden } }] : []),
        ],
      },
      orderBy: ORDER,
      take,
      select: AUDIT_SELECT,
    });
    lines.push(...(rows as StoredAuditRow[]).map(auditLine));
  };

  if (scope.entity) {
    const { type, id } = scope.entity;
    await audit({
      entityType: type,
      entityId: id,
      ...(type === "Customer" ? { action: { in: auditReadableActions() } } : NOT_INTERCEPTOR),
    });
    if (type === "invoice") {
      const mails = await db.emailDelivery.findMany({
        where: { AND: [{ tenantId, entityId: id }, DELIVERED_WITHOUT_ROW, after(cursor)] },
        orderBy: ORDER,
        take,
        select: { id: true, createdAt: true, kind: true, toAddress: true },
      });
      for (const m of mails) {
        const line = auditLine({
          id: m.id,
          createdAt: m.createdAt,
          userId: null,
          impersonatedBy: null,
          action: AUDIT_ACTIONS.INVOICE_EMAILED,
          entityType: "invoice",
          entityId: id,
          meta: { to: m.toAddress },
        });
        if (m.kind === "INVOICE_REMINDER") line.entry.label = "Payment reminder emailed";
        lines.push(line);
      }
      const children = await db.invoicePayment.findMany({
        where: { tenantId, invoiceId: id },
        select: { id: true, creditNoteId: true },
        orderBy: { id: "asc" },
        take: AUDIT_HISTORY_CHILD_MAX,
      });
      // W-2591: and the customer credit kept from one of its payments (made, used or given back by its own edits)
      const credits = children.length
        ? await db.advancePayment.findMany({
            where: { tenantId, sourcePaymentId: { in: children.map((c) => c.id) } },
            select: { id: true },
            orderBy: { id: "asc" },
            take: AUDIT_HISTORY_CHILD_MAX,
          })
        : [];
      const childIds = [
        ...new Set([
          ...children.flatMap((c) => (c.creditNoteId ? [c.id, c.creditNoteId] : [c.id])),
          ...credits.map((c) => c.id),
        ]),
      ].slice(0, AUDIT_HISTORY_CHILD_MAX);
      if (childIds.length)
        await audit({
          entityId: { in: childIds },
          meta: { path: ["refs"], array_contains: [{ id }] },
          ...NOT_INTERCEPTOR,
        });
    }
    if (readsLedger) {
      const moves = await db.stockMovement.findMany({
        where: { AND: [{ tenantId, productId: id }, after(cursor)] },
        orderBy: ORDER,
        take,
        select: {
          id: true,
          createdAt: true,
          type: true,
          quantity: true,
          stockAfter: true,
          performedById: true,
          reason: true,
          reasonNote: true,
          notes: true,
          reference: true,
        },
      });
      const actors = await stockActors(db, tenantId, id, moves as MovementRow[]);
      lines.push(...(moves as MovementRow[]).map((m) => movementLine(m, actors.get(m.id))));
    }
  } else {
    await audit({
      action: {
        in: auditReadableActions(scope.area).filter(
          (a) => !PAYMENT_PARTS.includes(a) && !PRICE_PARTS.includes(a) && a !== ORDER_MOVE_ACTION,
        ),
      },
      createdAt: window!,
      ...(scope.actorId ? { userId: scope.actorId } : {}),
    });
  }

  lines.sort((a, b) =>
    a.entry.at === b.entry.at
      ? b.entry.id < a.entry.id
        ? -1
        : b.entry.id > a.entry.id
          ? 1
          : 0
      : a.entry.at < b.entry.at
        ? 1
        : -1,
  );
  const page = lines.slice(0, limit);
  const userIds = [...new Set(page.filter((l) => !l.support && l.userId).map((l) => l.userId!))];
  const names = new Map(
    userIds.length
      ? (
          await db.user.findMany({
            where: { tenantId, id: { in: userIds } },
            select: { id: true, username: true },
          })
        ).map((u) => [u.id, u.username])
      : [],
  );
  const moves = await customerMoves(db, tenantId, page);
  const totals = scope.entity ? new Map() : await groupTotals(db, tenantId, page);
  // W-2963: a customer price line names its customer at read time (the row stores the id only).
  const priced = await customerNames(
    db,
    tenantId,
    page.filter(isCustomerPrice).flatMap((l) => l.entry.refs.map((r) => r.id)),
  );
  const costLines = page.filter((l) => l.entry.action === "product.cost-changed");
  const packs = costLines.length
    ? await packIntrosOf(db, { tenantId, entityId: { in: costLines.map((l) => l.entityId!) } })
    : [];
  const subjects = scope.entity ? new Map() : await auditSubjects(db, tenantId, page);
  const entries: AuditHistoryEntry[] = page.map((l) => ({
    ...l.entry,
    ...(isCustomerPrice(l)
      ? { refs: l.entry.refs.map((r) => ({ ...r, label: priced.get(r.id) ?? undefined })) }
      : {}),
    ...(totals.has(l.entry.id)
      ? { after: { ...l.entry.after, amount: totals.get(l.entry.id) } }
      : {}),
    ...(moves.has(l.entry.id) ? { customerMove: moves.get(l.entry.id) } : {}),
    ...(costLines.includes(l)
      ? { cost: oldCostToday({ ...l, createdAt: new Date(l.entry.at) }, packs) }
      : {}),
    ...subjects.get(l),
    actor: l.support
      ? { id: null, name: AUDIT_SUPPORT_ACTOR_NAME }
      : l.entry.via === "BUYER_ONLINE" && l.entry.action.startsWith(PAYMENT_LINE)
        ? { id: null, name: "Customer" } // they paid; a staff approval does not make it staff's
        : l.userId && names.has(l.userId)
          ? { id: l.userId, name: names.get(l.userId)! }
          : null,
  }));
  const last = page[page.length - 1];
  return {
    entries,
    nextCursor:
      lines.length > limit && last
        ? encodeAuditCursor(new Date(last.entry.at), last.entry.id)
        : null,
  };
}
