import { AsyncLocalStorage } from "async_hooks";
import { getTierPrice, roundMoney } from "@routeflow/pricing";
import type { AuditRef, AuditSnapshot } from "@routeflow/types";
import { writeAuditEvent, type AuditEvent } from "../audit/audit-event";
import { bestEffortLine } from "../audit/best-effort-line";
import { auditActorOf, requestAuditActor, type AuditActor } from "../audit/request-actor";
import { FAMILY_PRICE_COLUMNS, PRICE_SELECT } from "./family-price";

/**
 * W-2963: the price lines of History and Activity. Every write is best effort (a price save never fails for its line),
 * one `createMany` per save. A save that moves more than one product writes a History-only row per product and ONE
 * Activity line with the count. A method that loops over saves (import, bulk assign) carries `@onePriceLine`.
 */
type Row = object;
export type PriceChange = {
  productId: string;
  before: Row;
  after: Row;
  /** Unit prices that moved (`unitPriceDiff`): they go on the same line as the product's own. */
  units?: PriceSides | null;
};
type PriceSides = { before: AuditSnapshot; after: AuditSnapshot };

export const unitPriceKey = (label: string, tier: number) =>
  `${label}, ${tier === 1 ? "standard" : `tier ${tier}`} price`;

/** One unit's own prices that moved, in the price table's words; `after: null` is a removed unit. */
export function unitPriceDiff(label: string, before: Row, after: Row | null): PriceSides | null {
  // On a unit, 0 is "no price of its own" in every column (`explicitPrice`), the standard one too.
  const columns = (unit: any) => ({ ...unit, pricePerUnit: Number(unit.price) || null });
  const removed = {
    price: null,
    priceTier2: null,
    priceTier3: null,
    priceTier4: null,
    priceTier5: null,
  };
  const diff = priceDiff(columns(before), columns(after ?? removed));
  if (!diff) return null;
  const named = (side: AuditSnapshot) =>
    Object.fromEntries(
      FAMILY_PRICE_COLUMNS.flatMap((col, i) =>
        col in side ? [[unitPriceKey(label, i + 1), side[col]]] : [],
      ),
    );
  return { before: named(diff.before), after: named(diff.after) };
}

const money = (v: unknown) => (v == null ? null : roundMoney(Number(v)));
/** A tier stored as 0 has no price of its own (`getTierPrice` falls back), so it reads as empty. */
const columnMoney = (v: unknown, col: string) =>
  col !== "pricePerUnit" && Number(v) === 0 ? null : money(v);

/** The price columns that really moved, at the stored 2 dp; null when none did. A column `after` omits wasn't written. */
export function priceDiff(before: Row, after: Row) {
  const out: PriceSides = { before: {}, after: {} };
  for (const col of FAMILY_PRICE_COLUMNS) {
    const next = (after as Record<string, unknown>)[col];
    if (next === undefined) continue;
    const from = columnMoney((before as Record<string, unknown>)[col], col);
    const to = columnMoney(next, col);
    if (from === to) continue;
    out.before[col] = from;
    out.after[col] = to;
  }
  return Object.keys(out.after).length ? out : null;
}

/** The signed-in staff user of the request; a queued job has none, so the door hands its own. */
export function priceActor(
  actorId?: string | null,
  impersonatedBy?: string | null,
  via?: AuditActor["via"],
): AuditActor {
  const request = requestAuditActor();
  if (request.via !== "SYSTEM") return via ? { ...request, via } : request;
  return auditActorOf(actorId ? { sub: actorId, impersonatedBy } : null, via);
}

async function insert(db: any, events: AuditEvent[]): Promise<void> {
  if (events.length === 0) return;
  const data: Record<string, unknown>[] = [];
  const collect = { auditLog: { create: async (a: { data: any }) => void data.push(a.data) } };
  for (const event of events) await writeAuditEvent(collect, event);
  await db.auditLog.createMany({ data });
}

const event = (
  tenantId: string,
  actor: AuditActor,
  action: AuditEvent["action"],
  id: string,
  before: AuditSnapshot | null,
  after: AuditSnapshot,
  refs: AuditRef[] = [],
): AuditEvent => ({
  tenantId,
  actor,
  action,
  entity: { type: "Product", id },
  before,
  after,
  refs,
});

const head = (tenantId: string, actor: AuditActor, products: number) =>
  event(tenantId, actor, "products.prices-changed", "many", null, { products });

type PriceRun = { ids: Set<string>; actor?: AuditActor };
const runs = new AsyncLocalStorage<PriceRun>();

export async function writePriceLines(
  db: any,
  tenantId: string,
  changes: readonly PriceChange[],
  opts: { actor?: AuditActor } = {},
): Promise<() => void> {
  const byId = new Map<string, PriceSides & { id: string }>();
  for (const c of changes) {
    for (const diff of [priceDiff(c.before, c.after), c.units]) {
      if (!diff) continue;
      const line = byId.get(c.productId) ?? { id: c.productId, before: {}, after: {} };
      Object.assign(line.before, diff.before);
      Object.assign(line.after, diff.after);
      byId.set(c.productId, line);
    }
  }
  const moved = [...byId.values()];
  if (moved.length === 0) return () => {};
  const actor = opts.actor ?? priceActor();
  const run = runs.getStore();
  const many = !!run || moved.length > 1;
  await bestEffortLine(db, "product price", async () => {
    const action = many ? "product.price-changed-part" : "product.price-changed";
    const events = moved.map((m) => event(tenantId, actor, action, m.id, m.before, m.after));
    if (many && !run) events.push(head(tenantId, actor, moved.length));
    await insert(db, events);
  });
  // For a looping caller: call it once the save has committed, so a rolled-back product is not counted.
  return () => {
    if (!run) return;
    run.actor = actor;
    for (const m of moved) run.ids.add(m.id);
  };
}

/**
 * Method decorator for a service holding `prisma`: the price saves made inside one call share one Activity line, written
 * at the end even when the call stops part way, as the last save's actor.
 */
export function onePriceLine(_target: object, _key: string, descriptor: PropertyDescriptor) {
  const method = descriptor.value;
  descriptor.value = function (this: { prisma: any }, ...args: unknown[]) {
    const run: PriceRun = { ids: new Set() };
    return runs.run(run, async () => {
      try {
        return await method.apply(this, args);
      } finally {
        const { ids, actor } = run;
        if (actor) {
          const tenantId = this.prisma.getTenantId();
          await bestEffortLine(this.prisma, "product prices", () =>
            insert(this.prisma.forTenant(), [head(tenantId, actor, ids.size)]),
          );
        }
      }
    });
  };
}

export type CustomerCellMove = {
  customerId: string;
  unit: string;
  from: number | null;
  to: number | null;
};

/** Typed customer cells of the price table. Each is History only: the save's own row is its Activity line. */
export async function writeCustomerCellLines(
  db: any,
  tenantId: string,
  productId: string,
  moves: readonly CustomerCellMove[],
  actor: AuditActor,
): Promise<void> {
  await bestEffortLine(db, "customer price", () =>
    insert(
      db,
      moves.map((m) =>
        event(
          tenantId,
          actor,
          "product.customer-price-changed-part",
          productId,
          { unit: m.unit, price: m.from },
          { unit: m.unit, price: m.to },
          [{ type: "Customer", id: m.customerId }],
        ),
      ),
    ),
  );
}

/** W-3030: a customer's general price tier, for the customer's History. `to` absent: the save did not send one. */
export async function writeCustomerPriceTierLine(
  db: any,
  tenantId: string,
  customerId: string,
  from: number,
  to: number | undefined,
  actor: AuditActor,
): Promise<void> {
  if (to === undefined || from === to) return;
  const entity = { type: "Customer", id: customerId };
  await bestEffortLine(db, "price tier", () =>
    insert(db, [
      {
        tenantId,
        actor,
        action: "customer.price-tier-changed",
        entity,
        before: { pricingTier: from },
        after: { pricingTier: to },
        refs: [entity],
      },
    ]),
  );
}

/** A customer's price tier on one product: the line says the price that tier gave before and gives now. */
export async function writeCustomerTierLine(
  db: any,
  tenantId: string,
  input: { customerId: string; productId: string; from: number | null; to: number | null },
): Promise<void> {
  if (input.from === input.to) return;
  await bestEffortLine(db, "customer price", async () => {
    const { customerId, productId } = input;
    const product = await db.product.findFirst({
      where: { id: productId, tenantId },
      select: PRICE_SELECT,
    });
    const customer = await db.customer.findFirst({
      where: { id: customerId, tenantId },
      select: { pricingTier: true },
    });
    const at = (tier: number | null) => {
      const customerTier = tier ?? customer.pricingTier;
      return { customerTier, price: roundMoney(getTierPrice(product, customerTier)) };
    };
    const before = at(input.from);
    const after = at(input.to);
    if (before.price === after.price) return;
    await insert(db, [
      event(tenantId, priceActor(), "product.customer-price-changed", productId, before, after, [
        { type: "Customer", id: customerId },
      ]),
    ]);
  });
}
