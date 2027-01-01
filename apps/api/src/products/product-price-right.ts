import type { PermissionPrincipal } from "../auth/permissions/operator-permissions.service";
import { mayHoldAnyOf } from "../common/cost-read-viewer";
import { priceEditRefusal } from "../orders/staff-override";
import type { PrismaService, TxOrClient } from "../prisma/prisma.service";
import { costAt4, costChanged } from "./cost-audit";
import { priceDiff } from "./price-audit";

/**
 * W-3980: a product's prices, cost and MSRP follow the price right (PRICING), read live. True when `user` is named and
 * doesn't hold it; an internal writer names nobody. Ask before a transaction, compare inside it.
 */
export const pricesHeld = async (prisma: PrismaService, user?: PermissionPrincipal) =>
  !!user && !(await mayHoldAnyOf(prisma, user, ["PRICING"]));
export async function assertMayPrice(prisma: PrismaService, user?: PermissionPrincipal) {
  if (await pricesHeld(prisma, user)) throw priceEditRefusal();
}

const TIERS = ["priceTier2", "priceTier3", "priceTier4", "priceTier5"] as const;
const OWN_KEYS = ["pricePerUnit", ...TIERS, "msrp", "standardCost"] as const;
type Row = Record<string, any>;
const msrpOf = (v: unknown) => (Number(v) > 0 ? Number(v) : null);

/** Refuses a save that moves a price, MSRP or cost away from `stored`; else drops those keys, so an echo writes nothing. */
export function holdPrices(stored: object, dto: object): void {
  const was = stored as Row;
  const sent = dto as Row;
  // An empty cost from someone who isn't shown costs means "not shown", never "clear it".
  const cost =
    costAt4(sent.standardCost) !== null && costChanged(was.standardCost, sent.standardCost);
  const msrp = sent.msrp !== undefined && msrpOf(was.msrp) !== msrpOf(sent.msrp);
  if (cost || msrp || priceDiff(was, sent)) throw priceEditRefusal();
  for (const key of [...OWN_KEYS, "moveVariantIds"]) delete sent[key];
}

/** A new product: 0 or blank is "not typed"; a typed figure is refused, unless it is the family's own. */
export function holdNewPrices(family: object | null, dto: object): void {
  const sent = dto as Row;
  for (const key of OWN_KEYS) if (!(Number(sent[key]) > 0)) delete sent[key];
  holdPrices(family ?? {}, sent);
}

const awaitsPrice = (row: Row | null | undefined): boolean =>
  !!row?.detailsIncomplete && !(Number(row.pricePerUnit) > 0);
/** Made without a price (alone, or in a family without one): on the Finish setup list, off the buyer portal. */
export const unpriced = (held: boolean, family: Row | null) =>
  held && (!family || awaitsPrice(family)) ? { detailsIncomplete: true, portalVisible: false } : {};
/** Before a price write: a first price puts the product on the portal, unless someone hid it by hand (on record). */
export async function firstPrice(db: TxOrClient, id: string, before: Row | null, price: unknown) {
  if (!awaitsPrice(before) || !(Number(price) > 0)) return;
  const hid = { entityType: "Product", entityId: id, action: "product.portal_visibility_changed" };
  if (await db.auditLog.findFirst({ where: hid, select: { id: true } })) return;
  await db.product.update({
    where: { id },
    data: { detailsIncomplete: false, portalVisible: true },
  });
}
