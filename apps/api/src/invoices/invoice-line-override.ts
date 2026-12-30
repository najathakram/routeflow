import { BadRequestException, Logger } from "@nestjs/common";
import type { UserRole } from "@prisma/client";
import {
  InvalidTierError,
  UnknownUnitError,
  decideStaffOverride,
  heldLevelState,
  heldSnapshotPrices,
  isSpecialPrice,
  resolveUnitPrice,
  roundMoney,
  withinStaffOverrideTolerance,
  type CustomerLayerPrice,
  type HeldLevel,
  type LadderProduct,
  type LadderUnit,
} from "@routeflow/pricing";
import { assertSafeTextCell } from "../common/safe-text-cell";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { priceEditAllowedFor } from "../auth/permissions/price-edit";
import type { PrismaService } from "../prisma/prisma.service";
import {
  assertPriceEditAllowed,
  decideTierOverride,
  reasonOnHeldPrice,
} from "../orders/staff-override";
import { norm } from "../orders/unit-label-norm";
import { customerPricing } from "../orders/units-prices-v2";
import type { CreateInvoiceDto } from "./dto/create-invoice.dto";
import { lineBeforeMove } from "./invoice-moved-from";
import type { ManualLineItem } from "./manual-invoice-lines";

/**
 * H3b — a typed price on a manual-invoice line (POST /invoices create, PATCH /invoices/:id edit) is judged
 * by THE staff-override rule (`decideStaffOverride`, @routeflow/pricing — the rule POST /orders/sell runs)
 * against the customer's TIER price, never the list price, so the same typed input stores the same
 * `priceType`, `originalPrice`, `overrideReason` and `overriddenBy` on either path:
 *   - within half a cent of the tier price is no override: SPECIAL (original = list) on a special tier,
 *     STANDARD otherwise, the clean tier price stored, no reason, no stamp;
 *   - an override below list is DISCOUNTED, at or above list MANUAL; both keep the list price as
 *     `originalPrice` and carry the trimmed reason (or none) and the acting user.
 * The tier price of a PACK line is the product's tier pack price (`decideTierOverride`, the helper the order
 * create() calls); of a UNIT line the ladder's unit price at the tier (`resolveUnitPrice`, the call the order
 * unit builder makes). Opt-in: only the HTTP create/edit pass a ctx; estimate conversion and recurring
 * invoices carry an already-agreed price and never reach this file.
 */

export type ManualInvoiceDto = Omit<CreateInvoiceDto, "items"> & { items: ManualLineItem[] };

/**
 * SA-1034 rule 6: who is asking for the invoice. `request` is a staff member typing lines (POST /invoices, PATCH
 * /invoices/:id): both price-edit checks apply. `template-run` is a recurring template re-sending the lines a person
 * with price rights authored: no one typed a price, so neither check applies (the run is a COPY site).
 */
export type InvoiceSource = "request" | "template-run";

export type LinePriceType = "STANDARD" | "SPECIAL" | "DISCOUNTED" | "MANUAL";

/** The four price columns a decided line writes (the stamp is null unless the price is a real override). */
export interface LinePriceStamp {
  priceType: LinePriceType;
  originalPrice: number | null;
  overrideReason: string | null;
  overriddenBy: string | null;
}

export interface LineOverrideCtx {
  /** The acting staff user, written as `overriddenBy` on a real override. */
  actorId: string;
  /** SA-1034: the acting user's price-edit capability (`staffMay(role, "EDIT_LINE_PRICE", deniedGroups)`). */
  priceEditAllowed: boolean;
  /** The customer's tier for a product: its CustomerPrice tier, else the customer's default tier. */
  tierOf: (productId: string) => number;
  /** The server ladder (ProductUnit rows) of the products a line sells by a unit. */
  ladders: ReadonlyMap<string, readonly LadderUnit[]>;
  /** S19, flag.units_prices_v2 only: a product's unit in the customer layer (null = master's tier baseline). */
  layerOf?: (
    product: PricedProduct & { id: string },
    label: string | null,
  ) => CustomerLayerPrice | null;
  /** W-3621: a stored line before the invoice's last customer change, for an Undo that comes after a save. */
  beforeMove?: Awaited<ReturnType<typeof lineBeforeMove>>;
}

/** The product columns the decision reads. */
export interface PricedProduct {
  id?: string;
  name?: string | null;
  unit?: string | null;
  unitsPerBox?: number | null;
  pricePerUnit?: unknown;
  priceTier2?: unknown;
  priceTier3?: unknown;
  priceTier4?: unknown;
  priceTier5?: unknown;
}

/** The stored line an edit re-writes (same product, same unit): a re-sent price on it is not a new override. */
export interface HeldLine {
  id?: string;
  unitLabel?: string | null;
  /** SA-1044: the factor the line was sold at; judged against the live ladder (`heldLevelState`). */
  unitsPerBox?: number | null;
  unitPrice?: unknown;
  priceType?: string | null;
  originalPrice?: unknown;
  overrideReason?: string | null;
  overriddenBy?: string | null;
}

export interface PricedLine {
  /** The price to write (clean tier price within half a cent of it; the typed price rounded to cents otherwise). */
  unitPrice: number;
  stamp: LinePriceStamp;
}

/** A Prisma Decimal, number or numeric string as text (null stays null). */
const str = (v: unknown): string | null => {
  if (v == null) return null;
  if (typeof v === "string") return v;
  if (typeof v === "number") return String(v);
  return (v as { toString(): string }).toString();
};
const log = new Logger("invoice-line-override");
export const ladderProduct = (p: PricedProduct): LadderProduct => ({
  unit: p.unit,
  unitsPerBox: p.unitsPerBox,
  pricePerUnit: str(p.pricePerUnit) ?? "0",
  priceTier2: str(p.priceTier2),
  priceTier3: str(p.priceTier3),
  priceTier4: str(p.priceTier4),
  priceTier5: str(p.priceTier5),
});

/**
 * The customer's price baseline for these lines: its tier per product and its customer layer (SA-1034 rule 6 asks the same
 * question for a template line as the invoice create does, so it is read here, once). Two reads: the customer's default
 * tier and its per-product CustomerPrice tiers (a null tier = msrp-only row).
 */
export async function loadTierBaseline(
  prisma: PrismaService,
  {
    customerId,
    items,
  }: { customerId: string; items: ReadonlyArray<{ productId?: string | null }> },
  entitlements?: Parameters<typeof customerPricing>[0]["entitlements"],
): Promise<Pick<LineOverrideCtx, "tierOf" | "layerOf">> {
  const db = prisma.forTenant();
  const ids = [...new Set(items.flatMap((i) => (i.productId ? [i.productId] : [])))];
  const customer = await db.customer.findFirst({
    where: { id: customerId },
    select: { pricingTier: true },
  });
  const rows: Array<{
    productId: string;
    pricingTier: number | null;
    orderUnitRef?: string | null;
  }> = ids.length
    ? await db.customerPrice.findMany({ where: { customerId, productId: { in: ids } } })
    : [];
  // S19: master's `cp.pricingTier ?? customer.pricingTier ?? 1` flag off; customerTierFor + typed prices flag on.
  const pc = await customerPricing({ prisma, entitlements }, customerId, ids, customer, rows);
  return { tierOf: (pid) => pc.cpMap.get(pid) ?? pc.defaultTier, layerOf: pc.layer };
}

/** The customer's tier resolver for a create/edit, or undefined when the caller is internal (no actor). */
export async function loadOverride(
  prisma: PrismaService,
  {
    customerId,
    items,
    id,
    tenantId,
  }: {
    customerId: string;
    items: ReadonlyArray<{ productId?: string | null }>;
    id?: string;
    tenantId?: string | null;
  },
  ladders: ReadonlyMap<string, readonly LadderUnit[]>,
  actor: { sub?: string; role?: string | null; tenantId?: string | null } | undefined,
  /** Required, never defaulted here: `create()` and the edit say which they are (SA-1034 rule 6). */
  source: InvoiceSource,
  entitlements?: Parameters<typeof customerPricing>[0]["entitlements"],
): Promise<LineOverrideCtx | undefined> {
  const actorId = actor?.sub;
  if (!actorId) return undefined;
  const baseline = await loadTierBaseline(prisma, { customerId, items }, entitlements);
  return {
    actorId,
    // SA-1034: the one price-edit capability, read once per request here (both callers sit before their transaction).
    // A template run re-sends an authored price: nobody typed one, so it carries the capability without a read.
    priceEditAllowed:
      source === "template-run"
        ? true
        : await priceEditAllowedFor(
            prisma,
            { sub: actorId, tenantId: actor?.tenantId ?? null, role: actor?.role as UserRole },
            "InvoicesService.loadOverride",
          ),
    ladders,
    ...baseline,
    // only a label hangs on it, so a failed read never stops the save
    beforeMove: id
      ? await lineBeforeMove(prisma.forTenant(), tenantId, id).catch(() => undefined)
      : undefined,
  };
}

/**
 * The price and stamp for ONE line. `unitLabel` is the line's resolved selling unit (null = the pack). `held` is
 * the stored line an edit re-writes: its price re-sent (within half a cent) keeps ITS price, type, original
 * price and author (a sent reason replaces a staff price's text); a changed price is decided afresh, with the reason sent.
 * Pure: no reads (the caller resolved the tier and the ladder).
 */
export function priceInvoiceLine(args: {
  ctx: LineOverrideCtx;
  item: { unitPrice: number; overrideReason?: string | null };
  product: PricedProduct;
  unitLabel: string | null;
  held?: HeldLine | null;
}): PricedLine {
  const { ctx, item, product, unitLabel } = args;
  const held =
    args.held && norm(args.held.unitLabel ?? "") === norm(unitLabel ?? "") ? args.held : null;
  const typed = Number(item.unitPrice);
  if (item.overrideReason != null) {
    assertSafeTextCell(
      { overrideReason: item.overrideReason },
      { overrideReason: held?.overrideReason },
    );
  }
  if (held && withinStaffOverrideTolerance(typed, Number(held.unitPrice))) {
    return {
      unitPrice: roundMoney(Number(held.unitPrice)),
      stamp: {
        priceType: (held.priceType ?? "STANDARD") as LinePriceType,
        originalPrice: held.originalPrice == null ? null : Number(held.originalPrice),
        overrideReason: reasonOnHeldPrice(item.overrideReason, held),
        overriddenBy: held.overriddenBy ?? null,
      },
    };
  }
  const reason = item.overrideReason?.trim() || null;
  const tier = ctx.tierOf(String(product.id));
  const decision =
    unitLabel == null
      ? decideTierOverride(
          { ...product, pricePerUnit: product.pricePerUnit },
          tier,
          typed,
          ctx.layerOf?.({ ...product, id: String(product.id) }, null),
        )
      : decideUnit(ctx, product, unitLabel, tier, typed, held);
  // A layer-MANUAL echo (SA-811a R2) carries `overridden: false`: the ladder priced it, not a staff override.
  const overridden =
    "overridden" in decision
      ? decision.overridden
      : decision.priceType === "DISCOUNTED" || decision.priceType === "MANUAL";
  if (overridden) assertPriceEditAllowed(ctx.priceEditAllowed); // SA-1034: pack and unit line alike
  const was = overridden && !reason && held ? ctx.beforeMove?.(held.id) : undefined;
  if (
    was &&
    norm(was.unitLabel ?? "") === norm(unitLabel ?? "") &&
    (was.unitsPerBox ?? 1) === (held!.unitsPerBox ?? 1) &&
    withinStaffOverrideTolerance(typed, was.unitPrice)
  ) {
    const { unitPrice, priceType, originalPrice } = was;
    const stamp = { priceType, originalPrice, overrideReason: null, overriddenBy: null };
    return { unitPrice, stamp };
  }
  return {
    unitPrice: decision.unitPrice,
    stamp: {
      priceType: decision.priceType,
      originalPrice: decision.originalPrice,
      overrideReason: overridden ? reason : null,
      overriddenBy: overridden ? ctx.actorId : null,
    },
  };
}

/** A unit's list and tier price: the ladder's, or the customer layer's own when it has a row. */
export function unitPrices(
  ctx: Pick<LineOverrideCtx, "ladders" | "layerOf">,
  product: PricedProduct,
  label: string,
  tier: number,
) {
  const lp = ladderProduct(product);
  const units = ctx.ladders.get(String(product.id)) ?? [];
  const layer = ctx.layerOf?.({ ...product, id: String(product.id) }, label) ?? null;
  try {
    // the ladder is still resolved (unknown unit / invalid tier refused as master); the layer row's own list and price win
    const ladderList = resolveUnitPrice(lp, units, label, 1);
    const ladderTier = resolveUnitPrice(lp, units, label, tier);
    return {
      listPrice: layer ? layer.listPrice : ladderList,
      tierPrice: layer ? layer.price : ladderTier,
      layer,
    };
  } catch (e) {
    if (e instanceof InvalidTierError) {
      throw new BadRequestException(
        "This customer's pricing tier is invalid (must be 1-5) — fix it on the customer first.",
      );
    }
    if (e instanceof UnknownUnitError) {
      throw new BadRequestException({
        code: API_ERROR_CODES.UNIT_NOT_OFFERED,
        message: `The ${e.unitLabel} is no longer offered for this product — choose another unit, or ask an admin to add it back.`,
      });
    }
    throw e;
  }
}

/** A unit line: the ladder's tier-1 (list) and tier unit prices, then the one rule. */
function decideUnit(
  ctx: LineOverrideCtx,
  product: PricedProduct,
  label: string,
  tier: number,
  typed: number,
  held: HeldLine | null,
) {
  const lp = ladderProduct(product);
  const units = ctx.ladders.get(String(product.id)) ?? [];
  // SA-1044: a held row whose level the ladder deleted or resized bills at its own snapshot (list and tier),
  // the customer layer ignored; a NEW row on a missing level still gets the 400 below.
  const snap: HeldLevel | null = held
    ? {
        unitLabel: held.unitLabel,
        unitsPerBox: held.unitsPerBox,
        unitPrice: str(held.unitPrice),
        originalPrice: str(held.originalPrice),
      }
    : null;
  const state = snap ? heldLevelState(snap, lp, units) : null;
  if (state === "unknown") {
    log.warn(
      `SA-1044: held line ${held?.id ?? "(no id)"} has an unusable unit snapshot; re-priced from the ladder`,
    );
  }
  const keep = snap != null && (state === "gone" || state === "resized");
  const { listPrice, tierPrice, layer } = keep
    ? { ...heldSnapshotPrices(snap), layer: null }
    : unitPrices(ctx, product, label, tier);
  const d = decideStaffOverride({
    overridePrice: typed,
    baselinePrice: tierPrice,
    listPrice,
    isSpecialTier: isSpecialPrice(tier, listPrice, layer?.price),
  });
  // SA-811a R2: the customer's own price above the unit's Retail ladder price is the sticky upsell's twin (MANUAL).
  return layer?.aboveList && d.priceType === "SPECIAL"
    ? { ...d, priceType: "MANUAL" as const, overridden: false }
    : d;
}

/**
 * One line, priced: `item` carrying the decided price, and the four price columns to spread onto the built
 * line. Nothing is decided (the item is returned as sent, no stamp) without a ctx, for a line with no catalog
 * product (an unlisted charge), or when the product is unknown.
 */
export function priceLineItem<T extends { productId?: string | null; unitPrice: number }>(
  ctx: LineOverrideCtx | undefined,
  item: T & { overrideReason?: string | null },
  product: PricedProduct | undefined,
  unitLabel: string | null,
  held?: HeldLine | null,
): { item: T; stamp: Partial<LinePriceStamp> } {
  if (!ctx || !item.productId || !product) return { item, stamp: {} };
  const priced = priceInvoiceLine({
    ctx,
    item,
    product: { ...product, id: item.productId },
    unitLabel,
    held,
  });
  return { item: { ...item, unitPrice: priced.unitPrice }, stamp: priced.stamp };
}
