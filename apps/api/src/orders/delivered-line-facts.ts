import { Logger, ServiceUnavailableException } from "@nestjs/common";
import { InvoiceStatus, OrderStatus, UserRole } from "@prisma/client";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { txConflictState } from "../common/tx-retry";
import { evidenceOrigin, isEvidenceRow, writtenOnRoute } from "../invoices/delivered-basis-by-line";
import { isInvoiceLed, readInvoiceLedStrict } from "../invoices/invoice-led";
import { mayEditIssuedInvoice } from "../invoices/issued-edit-permission";
import { liveReturnWhere } from "../returns/live-return-guard";
import { bookedOutByProduct } from "../returns/returns-pieces.util";
import {
  deliveredLineEditMode,
  lineEditFields,
  type DeliveredLineFacts,
  type LineEditDecision,
} from "./delivered-line-edit-mode";
import {
  isDeliveredLine,
  isLiveDeliveredLine,
  type DeliveredLockLine,
} from "./delivered-line-lock";
import { heldWithCounts } from "./old-delivered-count";
import { loadLiveUnitsPerBoxByProduct } from "./live-pack-map";
import { shouldSkipInPlaceResync } from "./merge-idempotency";
import * as carrierGuard from "./order-carrier-guard";
import { bookedPieces, needsLivePack } from "./order-stock";

/**
 * SA-1506 PR-1a: the one load of the order-level facts `deliveredLineEditMode` reads, and the per-line decision map
 * built from them. READ ONLY. Called on the pre-transaction read (advisory) and again on the Order-locked read inside
 * the edit transaction (authoritative); the order detail read calls it for the viewing user so the clients show what
 * the server will decide. An order that holds no live delivered line reads nothing (an ordinary edit pays no query).
 */
type FactsDb = {
  deliveryMutation: { findMany(args: any): Promise<any[]> };
  return: { count(args: any): Promise<number> };
  invoice: { findFirst(args: any): Promise<{ invoiceNumber: string } | null> };
  invoiceItem: { findMany(args: any): Promise<Array<{ id: string }>> };
  order: { findUnique(args: any): Promise<any> };
  product: { findMany(args: any): Promise<any[]> };
  stockMovement: { findMany(args: any): Promise<any[]> };
};

export interface DeliveredModeInput {
  /** `CarrierDeps`: the service itself (its `featureConfig` + prisma). */
  deps: Parameters<typeof carrierGuard.carrierEditGuard>[0];
  db: FactsDb;
  order: Parameters<typeof carrierGuard.carrierEditGuard>[1] & { id: string; status: string };
  /** The order's lines: the pre-tx read, or the locked `heldItems`. */
  held: ReadonlyArray<
    DeliveredLockLine & { status?: unknown; qty?: unknown; invoicedQty?: unknown }
  >;
  /**
   * W-1726: the lines a decrease-only cut would leave (`projectedHeldForCut`). Absent = judge on `held`, so the staff read
   * and every other caller answer as before; only `partlyInvoiced` reads it.
   */
  projected?: DeliveredModeInput["held"];
  /** The status to judge by: the one read under the Order lock, else the pre-tx one. */
  status: string;
  user: { role?: string } | undefined;
  /** The REQUEST's tenant id (`prisma.getTenantId()`), never the token's. */
  tenantId: string | null | undefined;
  /**
   * IF-2c (R-1158): "may this caller correct the issued invoice", the tenant's `invoicing.issuedEditBy` answer
   * (`mayEditIssuedInvoice`). Callers build it with `issuedEditAsker`, so it is asked at most once per request, and only
   * on an invoice-led sale (the one branch that reads it).
   */
  mayEditIssued: () => Promise<boolean>;
  /** W-2574: the edit's own switch read (`readInvoiceLed`). Absent = a page read, which keeps the cached answer. */
  readLed?: () => Promise<boolean>;
}

const USER_ROLES: readonly string[] = Object.values(UserRole);
const isUserRole = (r: string | undefined): r is UserRole => r != null && USER_ROLES.includes(r);

/**
 * The request's one `mayEditIssuedInvoice` answer, asked on first use (before any transaction) and then reused. The
 * actor is built typed, never cast: a caller with no user id or an unknown role asks as no one (fail closed, no read).
 */
export function issuedEditAsker(
  prisma: { forTenant(): unknown; getTenantId(): string | null | undefined },
  user: { role?: string; sub?: string } | undefined,
  tenantId: string | null | undefined,
): () => Promise<boolean> {
  const actor: Pick<JwtPayload, "sub" | "role"> | undefined =
    user?.sub && isUserRole(user.role) ? { sub: user.sub, role: user.role } : undefined;
  let answer: Promise<boolean> | undefined;
  return () => (answer ??= mayEditIssuedInvoice(prisma, actor, tenantId));
}

export type DeliveredModes = Map<string, LineEditDecision>;

/** The one evidence read of the edit (A5 j): rows + whether the order sits on a stop, handed on to the correction writer. */
export interface EvidenceRowRead {
  orderItemId: string | null;
  type: string;
  quantityDelivered: unknown;
  routeRunStopId: string | null;
  driverId: string | null;
}
export interface LoadedEvidence {
  rows: ReadonlyArray<EvidenceRowRead>;
}
const evidenceByModes = new WeakMap<DeliveredModes, LoadedEvidence>();
/** The evidence the decisions in `modes` were made from (undefined when the order held no live delivered line). */
export const evidenceOfModes = (modes: DeliveredModes): LoadedEvidence | undefined =>
  evidenceByModes.get(modes);
const factsByModes = new WeakMap<DeliveredModes, DeliveredLineFacts>();
/** IF-1S PR 2: the facts the decisions in `modes` were made from (undefined when the order held no live delivered line). */
export const factsOfModes = (modes: DeliveredModes | undefined): DeliveredLineFacts | undefined =>
  modes ? factsByModes.get(modes) : undefined;

const ledLog = new Logger("InvoiceLedRead");

/**
 * W-2574: the switch read a WRITE decides by. The cached read answers "off" when it fails, so its "off" is confirmed from
 * the database; a read that fails refuses the save instead of leaving the invoice behind the order.
 */
export async function readInvoiceLed(
  deps: Pick<DeliveredModeInput["deps"], "featureConfig">,
  prisma: Parameters<typeof readInvoiceLedStrict>[0],
  tenantId: string | null | undefined,
): Promise<boolean> {
  if (!deps.featureConfig || !tenantId) return false;
  if (await isInvoiceLed(deps.featureConfig, tenantId)) return true;
  return confirmInvoiceLed(prisma, tenantId);
}

/** The database's answer alone; a failed read is 503 "try again" (W-2620: the plain void's own read). */
export async function confirmInvoiceLed(
  prisma: Parameters<typeof readInvoiceLedStrict>[0],
  tenantId: string,
): Promise<boolean> {
  try {
    return await readInvoiceLedStrict(prisma, tenantId);
  } catch (err) {
    // A Serializable write conflict is the caller's retry, not an unreadable switch.
    if (txConflictState(err)) throw err;
    ledLog.error(`invoice switch unreadable, save refused: ${String(err)}`);
    throw new ServiceUnavailableException({
      code: API_ERROR_CODES.INVOICE_SWITCH_UNREADABLE,
      message: "Nothing was saved. Please try again in a moment.",
    });
  }
}

export async function loadDeliveredLineFacts(
  i: DeliveredModeInput,
  out?: { evidence?: LoadedEvidence },
): Promise<DeliveredLineFacts> {
  const rows: EvidenceRowRead[] = await i.db.deliveryMutation.findMany({
    where: { orderId: i.order.id },
    select: {
      orderItemId: true,
      type: true,
      quantityDelivered: true,
      routeRunStopId: true,
      driverId: true,
    },
  });
  const routeLineIds = new Set<string>();
  const officeLineIds = new Set<string>();
  for (const m of rows.filter(isEvidenceRow)) {
    if (!m.orderItemId) continue;
    (evidenceOrigin(m) === "route" ? routeLineIds : officeLineIds).add(m.orderItemId);
  }
  const head: {
    routeRunId: string | null;
    routeRunStopId: string | null;
    routeRunStop?: { status: string } | null;
  } | null = await i.db.order.findUnique({
    where: { id: i.order.id },
    select: {
      routeRunId: true,
      routeRunStopId: true,
      routeRunStop: { select: { status: true } },
    },
  });
  if (out) out.evidence = { rows };
  const stopStatus = head?.routeRunStopId ? (head.routeRunStop?.status ?? "PENDING") : null;
  const invoiceLed = await (i.readLed
    ? i.readLed()
    : isInvoiceLed(i.deps.featureConfig, i.tenantId)); // IF-1S, off by default
  const writtenOff = await i.db.invoice.findFirst({
    where: { orderId: i.order.id, status: InvoiceStatus.WRITTEN_OFF },
    select: { invoiceNumber: true },
    orderBy: { id: "asc" },
  });
  return {
    role: i.user?.role,
    hasTenant: !!i.tenantId,
    orderStatus: i.status,
    onRun: stopStatus != null && stopStatus !== "COMPLETED",
    stopCompleted: stopStatus === "COMPLETED",
    routeRunLinked: head?.routeRunId != null,
    orderRouteRows: rows.some((m) => writtenOnRoute(m)), // SA-1546 (be): any stop or driver row, evidence or not
    routeLineIds,
    officeLineIds,
    liveReturn: await holdingReturn(i.db, i.order.id, invoiceLed),
    partlyInvoiced: shouldSkipInPlaceResync(i.projected ?? i.held),
    writtenOffInvoiceNumber: writtenOff?.invoiceNumber ?? null,
    shipmentBilled: (await carrierGuard.carrierEditGuard(i.deps, i.order)).withCarrier,
    invoiceLed,
    mayCorrectIssued: invoiceLed && (await i.mayEditIssued()), // IF-2c: the issued-invoice edit policy's one answer
    restockAdminOnly: false, // IF-1S box 1: the admin-only limit's settings row lands in a later slice
    offSizeLineIds:
      i.status === OrderStatus.DELIVERED && !invoiceLed
        ? await offSizeLines(i.db, i.order.id, i.held)
        : new Set(),
  };
}

/**
 * W-3175: the plain lines (no box size of their own) whose product's stock log booked other pieces than the order's lines
 * make at today's box size: it was set or changed after the sale, or the sale has no log. Lowering one would put the wrong
 * pieces back. A line that stores its own size (W-3345) never needs this.
 */
async function offSizeLines(db: FactsDb, orderId: string, held: DeliveredModeInput["held"]) {
  const live = held.filter((l) => l.productId && l.status !== "CANCELLED") as any[];
  const plain = live.filter(needsLivePack);
  if (plain.length === 0) return new Set<string>();
  const packs = await loadLiveUnitsPerBoxByProduct(
    db,
    plain.map((l) => l.productId),
  );
  const booked = await bookedOutByProduct(db, orderId);
  const off = ({ productId }: any) => {
    const lines = live.filter((l) => l.productId === productId);
    const today = bookedPieces(lines, [], packs.get(productId)).before;
    return Math.abs((booked.get(productId) ?? 0) - today) > 0.0005;
  };
  return new Set<string>(plain.filter(off).map((l) => l.id));
}

/**
 * The return that locks every delivered line: any live one (SA-1101 A-6). W-2601: on an invoice-led sale, only one that
 * can't be tied to a line, i.e. with no items or an item naming no line of this sale's live invoices; a tied return
 * holds its own line, through the credit floor (`creditRefusalOf`, which counts returns by that line).
 */
async function holdingReturn(db: FactsDb, orderId: string, invoiceLed: boolean): Promise<boolean> {
  const live = liveReturnWhere([orderId]);
  if (!invoiceLed) return (await db.return.count({ where: live })) > 0;
  const lines = await db.invoiceItem.findMany({
    where: { invoice: { orderId, status: { not: InvoiceStatus.VOID } } },
    select: { id: true },
  });
  const untied = {
    OR: [
      { sourceInvoiceItemId: null }, // SQL `NOT IN` never matches a null
      { sourceInvoiceItemId: { notIn: lines.map((l) => l.id) } },
    ],
  };
  const where = { AND: [live, { OR: [{ items: { none: {} } }, { items: { some: untied } }] }] };
  return (await db.return.count({ where })) > 0;
}

/** Every delivered line of the order (struck-off ones included, they keep the legacy rules) -> its decision. */
export async function deliveredLineModes(i: DeliveredModeInput): Promise<DeliveredModes> {
  const modes: DeliveredModes = new Map();
  if (!i.held.some(isLiveDeliveredLine)) {
    for (const l of i.held) if (isDeliveredLine(l)) modes.set(l.id, { mode: "EDIT" });
    return modes;
  }
  const out: { evidence?: LoadedEvidence } = {};
  const facts = await loadDeliveredLineFacts(i, out);
  for (const l of i.held) if (isDeliveredLine(l)) modes.set(l.id, deliveredLineEditMode(l, facts));
  if (out.evidence) evidenceByModes.set(modes, out.evidence);
  factsByModes.set(modes, facts);
  return modes;
}

const attachLog = new Logger("DeliveredLineModes");

/**
 * The wire (`LineEditModeFields`): every line of a STAFF order read carries `lineEditMode` and `lockedReason`, decided by
 * the same function the edit's guards call, for the viewing user. A customer or driver read gets neither (they never edit
 * a delivered line here). Advisory: a database failure leaves the fields out and the clients fall back to the legacy lock,
 * the edit itself still judges authoritatively.
 */
export async function attachLineEditModes(
  self: DeliveredModeInput["deps"] & { prisma: { forTenant(): any; getTenantId(): string | null } },
  order: DeliveredModeInput["order"] & { lineItems?: DeliveredModeInput["held"] },
  user: { role?: string; sub?: string },
): Promise<void> {
  if (user.role === UserRole.CUSTOMER || user.role === UserRole.DRIVER) return;
  try {
    const held = order.lineItems ?? [];
    const db = self.prisma.forTenant();
    const led = () => isInvoiceLed(self.featureConfig, self.prisma.getTenantId());
    const modes = await deliveredLineModes({
      deps: self,
      db,
      order,
      held: await heldWithCounts(db, order, held, led), // W-2598: as the edit will judge it; the read keeps the stored figure
      status: order.status,
      user,
      tenantId: self.prisma.getTenantId(),
      mayEditIssued: issuedEditAsker(self.prisma, user, self.prisma.getTenantId()),
    });
    for (const line of held as Array<{ id: string }>) {
      Object.assign(line, lineEditFields(modes.get(line.id) ?? { mode: "EDIT" }));
    }
  } catch (err) {
    attachLog.warn(
      `lineEditModes for order ${order.id} skipped: ${(err as Error)?.message ?? err}`,
    );
  }
}
