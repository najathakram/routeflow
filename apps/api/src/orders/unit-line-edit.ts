import { ConflictException, ForbiddenException } from "@nestjs/common";
import {
  namesBase,
  type CustomerLayerPrice,
  type HeldSplitLine,
  type LadderUnit,
  type LineSplit,
  type TrackedCategoryRow,
} from "@routeflow/pricing";
import {
  assertMayUseUnits,
  buildUnitLine,
  type StoredUnitLine,
  type UnitSnapshotLine,
  categoryTaxForLine,
  keptLooseSplit,
  loadUnitLadders,
  requestsUnit,
  type UnitLineProduct,
} from "./unit-line-build";
import { keepLineDiscount, orderLineDiscount, type HeldOrderLine } from "./line-discounts";
import {
  asLadderProduct,
  normalizeDerivedBaseLine,
  type ResolvedLineUnits,
} from "../products/line-units";
import { raisedBy, type LineAuthorLookup } from "./line-author-channel";
import { assertBuyerLinesWithinCap } from "./buyer-line-cap";
import { norm } from "./unit-label-norm";
import { customerPricing, type CustomerPricing } from "./units-prices-v2";
import { liveLines } from "./order-edit-cancelled";
import { writeLineUpdate } from "./order-line-removal";
import { repriced, type PricedLine } from "./priced-at";
import type { UpdateOrderItemsDto } from "./dto/update-order-items.dto";
import type { OrdersService } from "./orders.service";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { assertQtyNotBelowDelivered } from "./delivered-line-lock";
import {
  deliveredLineEditMode,
  NO_ORDER_FACTS,
  type LineEditDecision,
} from "./delivered-line-edit-mode";
import { linesPriceAtCustomerTier } from "./driver-line-price";
import { orderTotalsOf } from "./order-totals";
import { recomputeLineCategoryTaxes } from "./recompute-line-category-taxes";
import { discountModeOf, type DiscountModeDoc } from "../common/discount-tax-mode";

/**
 * units_v1 (A1) — everything `updateOrderItems` needs to touch a unit-aware line, kept out of
 * `orders.service.ts` to fit its size ratchet. The method itself keeps exactly ONE literal call to
 * `resolveLineUnits` (the AST call proof in `unit-line-writers.ast.spec.ts` reads class methods;
 * this file is not one of its FREE_WRITER_FILES) — resolved ONCE per dto item, up front, into a
 * map; every write site below just reads its own row back out, so a per-Case number can never be
 * re-derived inconsistently at a second site (the B606 shape).
 */

type LineLike = {
  id: string;
  productId?: string | null;
  unitLabel?: string | null;
  unitsPerBox?: number | null;
  status?: string | null;
  deliveredQty?: unknown;
  qty?: unknown;
};

export interface UnitEditContext {
  /** Every product a dto item or an existing line names, by id. */
  products: Map<string, any>;
  ladders: Map<string, LadderUnit[]>;
  existingById: Map<string, LineLike>;
}

/**
 * Pre-tx (mirrors the other reference reads updateOrderItems already hoists out of the
 * transaction): the staff+flag gate, then the ladder + minimal product row for every product a
 * dto item or an existing order line names — covers a bare `{id, qty}` UPDATE entry too, which
 * carries no productId of its own and must fall back to the existing line's.
 */
export async function prepareUnitEditContext(
  self: OrdersService,
  order: { lineItems: ReadonlyArray<LineLike> },
  dto: UpdateOrderItemsDto,
  user: { role?: string } | undefined,
): Promise<UnitEditContext> {
  const items = dto.items ?? [];
  // SA-422b(b): drop CANCELLED lines ONLY for the roles planCancelledLines refuses (CUSTOMER,
  // DRIVER) — it has already answered their edits of a cancelled id. EVERY other role (staff,
  // SUPER_ADMIN) and a missing principal keep every line (Opus delta items 6 + follow-up): the
  // lock-time map (heldById) keeps cancelled rows too, so dropping them here let an edit of a
  // cancelled Case line pass this pre-lock check, commit the linked-invoice revert, then 409.
  const refusedByPlan = user?.role === "CUSTOMER" || user?.role === "DRIVER";
  const existingById = new Map<string, LineLike>(
    (refusedByPlan ? liveLines(order.lineItems) : order.lineItems).map((li) => [li.id, li]),
  );
  // SA-407: a buyer's count edit KEEPS its line's own stored unit (the price basis fixed at order
  // time) — that is not choosing a unit, so it skips the staff-only gate. A buyer NAMING any other
  // unit was already refused 409 by the guard; staff keep the gate exactly as before.
  const isStaff = user?.role === "OPERATOR" || user?.role === "TENANT_ADMIN";
  const keepsOwnUnit = (i: (typeof items)[number]) =>
    user?.role === "CUSTOMER" &&
    i.id != null &&
    i.unitLabel != null &&
    existingById.get(i.id)?.unitLabel === i.unitLabel;
  await assertMayUseUnits(isStaff ? items : items.filter((i) => !keepsOwnUnit(i)), {
    isStaff,
    tenantId: self.prisma.getTenantId(),
    hasFlag: (t, f) => self.entitlements.hasFlag(t, f),
  });
  // Nothing to resolve (the common case — no item names a unit, no existing line is one) reads
  // NOTHING new: a plain pack-only edit stays byte-identical to pre-A1, no extra query at all.
  const productIds = [
    ...new Set([
      ...order.lineItems.filter((li) => li.unitLabel != null).map((li) => li.productId),
      ...items.filter(requestsUnit).map((i) => i.productId),
      ...items.filter(requestsUnit).map((i) => i.substituteProductId),
    ]),
  ].filter((v): v is string => !!v);
  const db = self.prisma.forTenant();
  const products = productIds.length
    ? await db.product.findMany({ where: { id: { in: productIds } } })
    : [];
  return {
    products: new Map(products.map((p: any) => [p.id, p])),
    ladders: await loadUnitLadders(db, productIds),
    existingById,
  };
}

/**
 * The edit's customer tier for a staff write: the customer's default tier plus their per-product
 * rows for `productIds`. A null `customerId` (a non-staff edit) reads nothing and prices at tier 1.
 */
export async function loadOperatorTiers(
  tx: {
    customer: { findFirst(a: any): Promise<any> };
    customerPrice: { findMany(a: any): Promise<any[]> };
  },
  customerId: string | null | undefined,
  productIds: string[],
  /** The service: tier maps and S19's typed unit prices (flag.units_prices_v2) are built by `customerPricing`. */
  svc: Parameters<typeof customerPricing>[0],
): Promise<{
  operatorCpMap: Map<string, number | null>;
  operatorDefaultTier: number;
  operatorPc: CustomerPricing;
}> {
  const customer = customerId
    ? await tx.customer.findFirst({ where: { id: customerId }, select: { pricingTier: true } })
    : null;
  const rows =
    customerId && productIds.length
      ? await tx.customerPrice.findMany({ where: { customerId, productId: { in: productIds } } })
      : [];
  const pc = await customerPricing(svc, customerId, productIds, customer, rows, tx as never);
  return { operatorCpMap: pc.cpMap, operatorDefaultTier: pc.defaultTier, operatorPc: pc };
}

/**
 * SA-812a G-1: the edit's customer-prices read, run EARLY and its answer thrown away. The real read happens inside the edit
 * transaction, but `revertLinkedInvoicesForOrderEdit` commits on its own connection BEFORE that transaction opens. So if the
 * flag read is going to fail (the coded 503 CUSTOMER_PRICES_UNAVAILABLE), it must fail here, before any commit, or a SENT
 * invoice's mirror would stay reverted to DRAFT with nothing left to re-sync it. Same ids and same customer as the in-tx
 * read (payload products, substitutes, and the products of the existing lines the payload names). Only roles that price
 * from the customer's tier (staff, buyer, driver) read anything.
 */
export async function preflightCustomerPrices(
  svc: Parameters<typeof customerPricing>[0],
  order: { customerId?: string | null },
  dto: {
    items?: ReadonlyArray<{
      id?: string | null;
      productId?: string | null;
      substituteProductId?: string | null;
    }>;
  },
  user: { role?: string } | undefined,
  ctx: Pick<UnitEditContext, "existingById">,
): Promise<void> {
  const role = user?.role;
  // B1036: a DRIVER's NEW / SUBSTITUTED lines resolve the customer's prices too (ruling 2026-10-03).
  if (role !== "OPERATOR" && role !== "TENANT_ADMIN" && role !== "CUSTOMER" && role !== "DRIVER")
    return;
  const productIds = [
    ...new Set(
      (dto.items ?? []).flatMap((i) => [
        i.productId,
        i.substituteProductId,
        i.id ? ctx.existingById.get(i.id)?.productId : null,
      ]),
    ),
  ].filter((id): id is string => !!id);
  if (productIds.length === 0) return;
  await customerPricing(svc, order.customerId, productIds, null, []);
}

/**
 * SA-728 / units P0b: an OLD client names the base ("Piece" / the tenant's base label) for a DERIVED
 * base unit. Rewrites that dto item IN PLACE into the pack line's pieces (no unitLabel, boxes/pieces
 * via normalizeBoxesPieces, no echoed per-piece price) so computeLineSubtotal prorates it. Reads the
 * customer's tier ONLY when an item actually names the base; otherwise nothing is read.
 */
export async function normalizeDerivedBaseItems(
  db: {
    customer: { findFirst(a: any): Promise<any> };
    customerPrice: { findMany(a: any): Promise<any[]> };
  },
  order: { customerId?: string | null },
  dto: { items?: ReadonlyArray<any> },
  ctx: UnitEditContext,
  user: { role?: string } | undefined,
  /**
   * The LOCKED lines (the in-tx call): the held label and product are read off them, never the pre-lock snapshot. A line
   * the pre-lock pass already rewrote is not named any more and stays rewritten; one the pre-lock pass left alone
   * (held as a Piece unit line then, a pack line under the lock) is rewritten here. The reverse (rewritten, then held
   * as a Piece) fails closed in `assertNoPackRedenomination`.
   */
  heldById?: ReadonlyMap<string, any>,
): Promise<void> {
  const existing = heldById ?? ctx.existingById;
  const productOf = (i: any): any => {
    const pid = i.substituteProductId ?? i.productId ?? existing.get(i.id)?.productId;
    return pid ? ctx.products.get(pid) : undefined;
  };
  const named = (i: any) => {
    const p = productOf(i);
    const l = norm(i.unitLabel ?? "");
    return !!p && l !== "" && namesBase(p, l);
  };
  const candidates = (dto.items ?? []).filter(named);
  if (candidates.length === 0) return;
  // B1036: the one "who gets the customer's price" predicate (a driver cannot name a unit, so this is staff in practice).
  const atCustomerTier = linesPriceAtCustomerTier(user);
  let defaultTier = 1;
  const overrides = new Map<string, number | null>();
  if (atCustomerTier && order.customerId) {
    const c = await db.customer.findFirst({
      where: { id: order.customerId },
      select: { pricingTier: true },
    });
    defaultTier = c?.pricingTier ?? 1;
    const rows = await db.customerPrice.findMany({
      where: {
        customerId: order.customerId,
        productId: { in: candidates.map((i) => productOf(i).id) },
      },
    });
    for (const r of rows) overrides.set(r.productId, r.pricingTier);
  }
  for (const item of candidates) {
    const p = productOf(item);
    const out = normalizeDerivedBaseLine(
      item,
      asLadderProduct(p),
      ctx.ladders.get(p.id) ?? [],
      atCustomerTier ? (overrides.get(p.id) ?? defaultTier) : 1,
      // A substitute is a different product: the held label belongs to the line's OLD product, so it holds nothing here.
      { held: item.id && !item.substituteProductId ? existing.get(item.id)?.unitLabel : null },
    );
    if (out === item) continue;
    Object.assign(item, out);
    if (!("unitPrice" in out)) delete item.unitPrice;
  }
}

/**
 * The money seam: an edit that targets an existing unit-aware line (qty, price, or substitute —
 * never a bare CANCEL/DELETE/reason-only touch, which changes no money) MUST name that line's
 * unit; an item with no unitLabel aimed at one is REFUSED here, never silently interpreted against
 * either the held unit OR the pack — staff included. Named-and-different is allowed through (a
 * genuine re-denomination), resolved normally below.
 */
export function assertUnitLabelNamed(
  li: LineLike | undefined,
  item: {
    unitLabel?: string | null;
    qty?: number;
    boxes?: number | null;
    pieces?: number | null;
    unitPrice?: number;
    substituteProductId?: string;
  },
): void {
  const isSubstantiveEdit =
    item.qty !== undefined ||
    item.boxes != null ||
    item.pieces != null ||
    item.unitPrice !== undefined ||
    item.substituteProductId != null;
  if (li?.unitLabel != null && item.unitLabel === undefined && isSubstantiveEdit) {
    throw new ConflictException({
      code: API_ERROR_CODES.UNIT_AWARE_LINE,
      message: `This line is sold by the ${li.unitLabel} — name the unit to edit it (never interpreted as pieces).`,
    });
  }
}

/**
 * SA-474 (#2443): an edit that takes a held unit-aware line back to the PACK — `unitLabel: null`,
 * or the pack's own label, both resolve to a label-less pack row — is REFUSED, nothing written.
 * The pack branch would half-apply it: sized at the HELD factor, the held unit's price kept, the
 * label never cleared. A substitute is a new line and CANCEL/DELETE change no money, so both pass.
 * Re-denominating to the pack (priced from @routeflow/pricing) is the post-freeze feature.
 */
export function assertNoPackRedenomination(
  li: LineLike | undefined,
  item: { action?: string; substituteProductId?: string; billOnly?: true; qty?: number },
  resolved: ResolvedLineUnits | undefined,
): void {
  if (li?.unitLabel == null || resolved == null || resolved.unitLabel != null) return;
  if (item.substituteProductId != null || item.action === "CANCEL" || item.action === "DELETE")
    return;
  // W-3151: "customer has them" on a sale edit. Removing and re-adding would take the goods off the shelf twice.
  if (item.billOnly)
    throw new ConflictException({
      code: API_ERROR_CODES.UNIT_AWARE_LINE,
      reason: "UNIT_TO_PIECES",
      delivered: Number(li.deliveredQty),
      billed: item.qty,
      // No line named when pieces were already kept: "Back on the shelf" would not move them.
      lineId: Number(li.deliveredQty) > Number(li.qty) ? undefined : li.id,
      message: `The customer has ${Number(li.deliveredQty)} pieces and this bills ${item.qty}. Bill all ${Number(li.deliveredQty)}, or keep the ${li.unitLabel}.`,
    });
  throw new ConflictException({
    code: API_ERROR_CODES.UNIT_AWARE_LINE,
    message: `This line is sold by the ${li.unitLabel} — switching it back to the pack isn't supported yet. Remove the line and re-add it.`,
  });
}

/**
 * A take-off that leaves a shipped line live at 0 with its delivered figure: "kept" (IF-1S PR 2), or, on an invoice's own sale
 * edit only, "came back" with pieces kept earlier (W-2581). Any other entry at 0 is skipped as before.
 */
export const staysAtZero = (
  item: { billOnly?: true; correctDelivered?: boolean },
  sale: unknown,
): boolean => item.billOnly === true || (sale != null && item.correctDelivered === true);

/** W-2581: a line billed at 0 has no count of its unit to price: it takes the plain path, and its unit stays on the row. */
export const unitRowOf = (
  rows: ReadonlyMap<object, ResolvedLineUnits>,
  item: { qty?: number; billOnly?: true; correctDelivered?: boolean },
  sale: unknown,
): ResolvedLineUnits | undefined =>
  item.qty === 0 && staysAtZero(item, sale) ? undefined : rows.get(item);

export interface UnitWriteContext {
  tx: {
    orderItem: { create(a: any): Promise<unknown>; update(a: any): Promise<unknown> };
  };
  /** #2577: the order being edited — every line rewrite is scoped to it. */
  orderId: string;
  ladders: Map<string, LadderUnit[]>;
  tenantId: string | null | undefined;
  tier: (productId: string) => number;
  /** S19, flag.units_prices_v2 only: a product's unit in the customer layer (null = master's tier price). */
  layerOf?: (product: any, label: string) => CustomerLayerPrice | null;
  /** H3: the acting staff user, stamped on a unit line whose typed price overrides the customer's price. */
  overriddenBy?: string | null;
  /** SA-1034: the acting user's price-edit capability (`staffMay(role, "EDIT_LINE_PRICE", deniedGroups)`). */
  priceEditAllowed: boolean;
  /** H3: the order's lines as held under the edit's row lock, by id: the stored side of a re-sent price. */
  held?: ReadonlyMap<string, HeldOrderLine>;
  /**
   * IF-1S PR 6: the edit's own per-line decisions (`dl.assertLocked`'s map, real facts), so an invoice-led unit line is
   * judged CORRECT / BILL_ONLY like a plain one. Absent: the no-order facts, i.e. a delivered unit line is LOCKED UNIT.
   */
  lineModes?: ReadonlyMap<string, LineEditDecision>;
  /** SA-1149 F1: the delivered floor per line id, from the one `heldAtBookedFloor` read in updateOrderItems (required: no second read, no second rule). */
  flooredDelivered: ReadonlyMap<string, unknown>;
  /**
   * H3: the buyer's count diff re-prices a tier line at the current tier on a qty-only edit (SA-507b). Set exactly
   * when the editor is a CUSTOMER (orders.service.ts updateOrderItems' merge-branch context), so B1386's buyer line
   * cap in `updateUnitLine` keys on it too.
   */
  repriceTierOnQtyOnly?: boolean;
  /** trackedCategoryId -> TrackedCategory row, for the products this edit touches (B297). */
  categoryMap: Map<string, TrackedCategoryRow>;
  /** SA ruling (#3418): each re-created line's author marker, and `.editor` (the acting principal's). */
  authorOf: LineAuthorLookup;
}

/**
 * H3: the stored line a replace-all entry re-writes, per the ONE pairing helper (`sourceLineId`: by id, or
 * the strict same-product, same-unit fallback). The builder re-checks the unit; none = a new sale.
 */
export function pairedStoredLine(
  ctx: Pick<UnitWriteContext, "held">,
  item: { sourceLineId?: string },
  productId: string,
): (StoredUnitLine & HeldOrderLine) | null {
  const line = item.sourceLineId ? ctx.held?.get(item.sourceLineId) : undefined;
  return line && (line as { productId?: string | null }).productId === productId
    ? (line as StoredUnitLine & HeldOrderLine)
    : null;
}

/**
 * units P0b: the held line's own snapshot (unit, price, type, override stamp), for a rewrite that must re-resolve a unit
 * the ladder lost. Same-product only, like {@link pairedStoredLine}: another product has no claim on that line's price.
 */
function snapshotOfHeldLine(
  ctx: Pick<UnitWriteContext, "held">,
  lineId: string | undefined,
  productId: string,
): UnitSnapshotLine | undefined {
  const line = lineId ? ctx.held?.get(lineId) : undefined;
  return line && (line as { productId?: string | null }).productId === productId
    ? (line as UnitSnapshotLine)
    : undefined;
}

/**
 * This function's own `tx.orderItem.create` call is listed in `unit-line-writers.ast.spec.ts`'s
 * KNOWN_UNSCANNED_FREE_WRITERS baseline (seen, not classified); `updateOrderItems`'s literal
 * `resolveLineUnits` call is what the AST proof pins.
 *
 * Replace-all create + diff-ADD (both create a brand-new order line).
 */
export async function createUnitLine(
  ctx: UnitWriteContext,
  orderId: string,
  product: UnitLineProduct & { id: string },
  resolved: ResolvedLineUnits,
  item: any,
  position: number,
  // SA ruling (#3418): replace-all re-creates a line, so it keeps the product's carried marker (true); a diff-add
  // (false) is the editor's own line.
  carried = false,
): Promise<void> {
  // B297: price + stamp the trio at WRITE, like every other writer — a NULL/zero placeholder here
  // would become a PERMANENT $0 levy once PR 3's "keep the stored amount" rule reads it back.
  const category = product.trackedCategoryId
    ? ctx.categoryMap.get(product.trackedCategoryId)
    : null;
  const built = buildUnitLine({
    product,
    units: ctx.ladders.get(product.id) ?? [],
    resolved,
    item: { ...item, productId: product.id },
    tier: ctx.tier(product.id),
    customerLayer: ctx.layerOf?.(product, resolved.unitLabel as string),
    taxFor: (qty, sub) => categoryTaxForLine(category, qty, sub),
    position,
    tenantId: ctx.tenantId,
    overriddenBy: ctx.overriddenBy,
    priceEditAllowed: ctx.priceEditAllowed,
    stored: pairedStoredLine(ctx, item, product.id),
    // units P0b: the line's own snapshot, so a rewrite re-resolves a unit the ladder lost; ONLY for the same product
    // (a replace-all entry naming another product under a held line's id must not be billed at that line's price)
    existing: snapshotOfHeldLine(ctx, item.id, product.id),
    lineDiscount: orderLineDiscount(pairedStoredLine(ctx, item, product.id)),
  });
  // Row 373b: a line paired with a stored line (the ONE pairing helper sets `carriedLine`) keeps that line's
  // category, trio and createdAt: a re-created unit line is not a new sale.
  await ctx.tx.orderItem.create({
    data: {
      orderId,
      ...built,
      ...((item.carriedLine as Record<string, unknown> | undefined) ?? {}),
      authorChannel: carried ? ctx.authorOf(product.id) : ctx.authorOf.editor, // after the carry: it wins
    },
  });
}

/** W-2973: a held line's pieces when its product is on no other live line (two lines wait for W-3154). */
function soleLineQty(ctx: Pick<UnitWriteContext, "held">, lineId: string): number | undefined {
  const live = [...(ctx.held?.values() ?? [])].filter(
    (l: any) => l.status !== "CANCELLED",
  ) as any[];
  const own = live.find((l) => l.id === lineId);
  return own && live.every((l) => l === own || l.productId !== own.productId)
    ? Number(own.qty)
    : undefined;
}

/**
 * SUBSTITUTE + the qty/price UPDATE of an existing line — same product or a new one.
 *
 * B297 (SA-098a b): `isSubstitute` decides the trio's fate — the two cases are NOT the same
 * writer. A SUBSTITUTE is, in substance, a new line (the product and its category changed), so it
 * re-stamps from the NEW product's category, same as `createUnitLine`. A same-product qty/price
 * edit is NOT a new sale, so the trio must never move — the 3 trio keys are stripped out of
 * `buildUnitLine`'s return before the Prisma call, so `data` never names them and the existing
 * columns are left untouched (Prisma only writes fields present in `data`). A SUBSTITUTE's amount prices
 * from the new product's category; on a same-product edit the amount is not written at all (row 338,
 * below): `recomputeLineCategoryTaxes` re-derives every active line's amount from the line's OWN rate
 * snapshot right after this transaction (B297 PR3; it was the live category before). Only the TRIO is the
 * thing this function must not touch on a same-product edit.
 * B297 row 338: a same-product edit also leaves `trackedCategoryId` / `trackedSubcategoryId` /
 * `categoryTaxAmount` untouched. They used to be written from the product's CURRENT category, so a product
 * that had left (or changed) its category re-filed the line and the recompute then priced it from a trio that
 * no longer matched, or dropped its sale-time excise. The line keeps the category it was sold under; its
 * amount is re-derived from its own snapshot by `recomputeLineCategoryTaxes` (a no-category line keeps its
 * stored levy, L1).
 */
export async function updateUnitLine(
  ctx: UnitWriteContext,
  lineId: string,
  product: UnitLineProduct & { id: string },
  resolved: ResolvedLineUnits,
  item: any,
  isSubstitute: boolean,
  // SA ruling (#3418): the line's quantity before a same-product edit; a BUYER raise stamps it BUYER.
  beforeQty?: unknown,
  /** W-2968: a new count that keeps the line's loose pieces (server-built, never from a request). */
  split?: LineSplit,
): Promise<void> {
  const category = product.trackedCategoryId
    ? ctx.categoryMap.get(product.trackedCategoryId)
    : null;
  const {
    position: _position,
    categoryTaxType,
    categoryTaxRate,
    categoryPriceIncludesTax,
    // B297 row 338: the category the line was SOLD under (and its levy) belong to the line, not to the
    // product's CURRENT category; only a substitute (a new sale) takes the new product's.
    trackedCategoryId,
    trackedSubcategoryId,
    categoryTaxAmount,
    ...rest
  } = buildUnitLine({
    product,
    units: ctx.ladders.get(product.id) ?? [],
    resolved,
    item: { ...item, productId: product.id },
    tier: ctx.tier(product.id),
    customerLayer: ctx.layerOf?.(product, resolved.unitLabel as string),
    taxFor: (qty, sub) => categoryTaxForLine(category, qty, sub),
    position: 0,
    tenantId: ctx.tenantId,
    overriddenBy: ctx.overriddenBy,
    priceEditAllowed: ctx.priceEditAllowed,
    // a substitute is a new sale: judged against the tier price, never against the line it replaces
    stored: isSubstitute ? null : (ctx.held?.get(lineId) as StoredUnitLine | undefined),
    lineDiscount: isSubstitute ? 0 : orderLineDiscount(ctx.held?.get(lineId)),
    repriceTierOnQtyOnly: ctx.repriceTierOnQtyOnly,
    raisedFrom: isSubstitute ? undefined : soleLineQty(ctx, lineId),
    // units P0b: a SUBSTITUTE is a different product: the old line's snapshot says nothing about it
    existing: isSubstitute ? undefined : (ctx.held?.get(lineId) as UnitSnapshotLine | undefined),
    keptSplit: isSubstitute
      ? null
      : (split ??
        keptLooseSplit(item, {
          ...(ctx.held?.get(lineId) as HeldSplitLine | undefined),
          unitsPerBox: resolved.unitsPerBox, // the line's own, or the ladder's when the line has none
        })),
  });
  if (!isSubstitute) {
    const held = ctx.held?.get(lineId) as any;
    assertQtyNotBelowDelivered(
      ctx.flooredDelivered.get(lineId) ?? held?.deliveredQty,
      held?.qty,
      rest.qty,
      held
        ? (ctx.lineModes?.get(lineId) ?? deliveredLineEditMode(held, NO_ORDER_FACTS))
        : undefined,
      item.billOnly === true, // IF-1S PR 6: only an honoured "kept" mark survives dl.reduce
    ); // SA-1149 D2 / F1
    // B1386 (SA-1285 section 1): a buyer's count diff on a unit-aware line (SA-407) skips the replace pairing, so it
    // is capped here on the built PIECE total, rise-only against the held line. Before the write.
    if (ctx.repriceTierOnQtyOnly === true) {
      assertBuyerLinesWithinCap([
        {
          productId: product.id,
          pieces: Number(rest.qty ?? 0),
          storedPieces: Number(held?.qty ?? beforeQty ?? 0),
        },
      ]);
    }
  }
  const data = isSubstitute
    ? {
        ...rest,
        trackedCategoryId,
        trackedSubcategoryId,
        categoryTaxAmount,
        categoryTaxType,
        categoryTaxRate,
        categoryPriceIncludesTax,
      }
    : rest;
  const stamp =
    beforeQty !== undefined && !isSubstitute
      ? raisedBy(ctx.authorOf.editor, beforeQty, rest.qty)
      : {};
  const held = ctx.held?.get(lineId) as PricedLine | undefined;
  const priced = repriced(held, { productId: product.id, unitPrice: rest.unitPrice }); // W-3965
  await writeLineUpdate(ctx.tx, ctx.orderId, lineId, { ...data, ...stamp, ...priced }); // #2577: { id, orderId }, never bare
}

/**
 * W-2801, the credit limit: the edited order's total with each unit line at its whole units, where its loose pieces were
 * already on it before the save (`held`) and its count stays. A credit refusal is judged on it (`CreditFacts.refusalTotal`),
 * so pieces the save only keeps never cause one; the order stores its full total. Same formula, tax and discount included.
 * W-3487: a line staff's Merge rebuilt counts as it was without the new order's price (`asBefore`, by its new id): a
 * newer price is saved, never refused over the limit, and goods over it are refused as before.
 */
export async function totalWithoutKeptPieces(
  tx: unknown,
  lines: readonly any[],
  held: readonly any[],
  order: { discountAmount?: unknown } & DiscountModeDoc,
  o: {
    taxRate: number;
    isTaxExempt: boolean;
    shipping: number;
    asBefore?: Map<string, object>;
  },
): Promise<number> {
  const before = new Map(held.map((l) => [l.id, l]));
  const keeps = (li: any, was: any) =>
    li.unitLabel != null &&
    Number(li.pieces) > 0 &&
    (["productId", "unitLabel"] as const).every((k) => li[k] === was?.[k]) &&
    (["qty", "boxes", "pieces"] as const).every((k) => Number(li[k]) === Number(was?.[k]));
  const whole = lines.map((li) => {
    if (!keeps(li, before.get(li.id))) return { ...li, ...o.asBefore?.get(li.id) };
    const boxes = Number(li.boxes ?? 0);
    const unitsPerBox = Number(li.unitsPerBox);
    const split = { qty: boxes * unitsPerBox, boxes, pieces: 0 };
    const freeUnits = Number(li.promoFreeUnits ?? 0);
    const unitPrice = Number(li.unitPrice);
    return {
      ...li,
      ...split,
      ...keepLineDiscount(before.get(li.id), {
        ...split,
        unitPrice,
        unitsPerBox,
        freeUnits,
      }),
    };
  });
  await recomputeLineCategoryTaxes(tx, whole, undefined, o.isTaxExempt, true);
  const discountBase = discountModeOf(order);
  const discount = Number(order.discountAmount ?? 0);
  return Math.max(0, orderTotalsOf(whole, { ...o, discount, discountBase }).total);
}

/**
 * SA-407: a CUSTOMER's per-line diff runs the merge branch, not the replace branch that re-checks
 * ownership inside the transaction (REG-B131: `deletedAt: null` — a removed customer's still-valid
 * session must not mutate an order). The same check, for the merge branch. No-op for everyone else.
 */
export async function assertBuyerOwnsOrder(
  tx: { customer: { findFirst(a: any): Promise<{ id: string } | null> } },
  user: { role?: string; sub?: string } | undefined,
  customerId: string,
): Promise<void> {
  if (user?.role !== "CUSTOMER") return;
  const owner = await tx.customer.findFirst({ where: { userId: user.sub, deletedAt: null } });
  if (!owner || owner.id !== customerId) throw new ForbiddenException();
}
