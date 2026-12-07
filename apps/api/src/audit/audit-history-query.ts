import { BadRequestException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import type {
  AuditArea,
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
import { API_ERROR_CODES } from "../common/api-error-codes";
import type { PrismaService } from "../prisma/prisma.service";

/**
 * W-1504 PR-7a (R12): the ONE reader of the audit trail. History (one record) and Activity (the business's feed) both
 * come from here; web and mobile render `AuditHistoryEntry` and never see a stored action or meta.
 *
 * - Tenant scope: SA-1551's guard. `tenantId` is required, `tenantContext` is required (null only on a system path),
 *   and a request tenant that differs from `tenantId` throws. Every query also filters on `tenantId`.
 * - Keyset `(createdAt desc, id desc)`, page 25, max 50. Each source reads `limit + 1` rows after the cursor; the
 *   sources are merged here by the same key, so ties on `createdAt` never duplicate or skip a row.
 * - Queries per page, at most four: the record's rows; for an invoice, its payment and credit-note ids (capped) and the
 *   rows of those that ref the invoice; for a product, one `StockMovement` page (SA-Q10: the stock ledger IS the
 *   inventory trail); then one read of the actors' names.
 * - Interceptor rows (`POST /api/...`) are request logs and never returned.
 */
export type AuditReadDb = Pick<
  PrismaService,
  "auditLog" | "invoicePayment" | "stockMovement" | "user"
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

type Line = { entry: Omit<AuditHistoryEntry, "actor">; userId: string | null; support: boolean };

/** Stock quantities are Decimal(10,3): integer math at that scale, never a float residue. */
const qty3 = (v: { toString(): string } | number | null): number | null =>
  v == null ? null : Math.round(Number(v.toString()) * 1000) / 1000;

function auditLine(r: StoredAuditRow): Line {
  const f = toHistoryFields(r);
  return {
    userId: r.userId,
    support: !!r.impersonatedBy,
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

function movementLine(m: MovementRow): Line {
  const afterQty = qty3(m.stockAfter);
  const q = qty3(m.quantity);
  const beforeQty = afterQty != null && q != null ? Math.round((afterQty - q) * 1000) / 1000 : null;
  const reason = [m.reason, m.reasonNote?.trim()].filter((s) => !!s).join(": ") || null;
  return {
    userId: m.performedById,
    support: false,
    entry: {
      id: m.id,
      at: m.createdAt.toISOString(),
      action: `stock.${m.type.toLowerCase()}`,
      label: MOVEMENT_LABEL[m.type],
      area: "STOCK",
      bySupport: false,
      via: null,
      before: beforeQty == null ? null : { stock: beforeQty },
      after: afterQty == null ? null : { stock: afterQty },
      reason,
      refs: [],
      source: "STOCK_LEDGER",
      legacy: false,
    },
  };
}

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
  // W-1504 PR2: a product's own History shows the stock ledger lines (SA-Q10), so its `stock.adjusted` row would repeat
  // them; the Activity feed has no ledger lines and keeps the row.
  const hidden = [
    ...(scope.costVisible ? [] : auditReadableActions("COST")),
    ...(scope.entity?.type === "Product" ? ["stock.adjusted"] : []),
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
    await audit({ entityType: type, entityId: id, ...NOT_INTERCEPTOR });
    if (type === "invoice") {
      const children = await db.invoicePayment.findMany({
        where: { tenantId, invoiceId: id },
        select: { id: true, creditNoteId: true },
        orderBy: { id: "asc" },
        take: AUDIT_HISTORY_CHILD_MAX,
      });
      const childIds = [
        ...new Set(children.flatMap((c) => (c.creditNoteId ? [c.id, c.creditNoteId] : [c.id]))),
      ].slice(0, AUDIT_HISTORY_CHILD_MAX);
      if (childIds.length)
        await audit({
          entityId: { in: childIds },
          meta: { path: ["refs"], array_contains: [{ id }] },
          ...NOT_INTERCEPTOR,
        });
    }
    if (type === "Product") {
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
          reference: true,
        },
      });
      lines.push(...(moves as MovementRow[]).map(movementLine));
    }
  } else {
    await audit({
      action: { in: auditReadableActions(scope.area) },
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
  const entries: AuditHistoryEntry[] = page.map((l) => ({
    ...l.entry,
    actor: l.support
      ? { id: null, name: AUDIT_SUPPORT_ACTOR_NAME }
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
