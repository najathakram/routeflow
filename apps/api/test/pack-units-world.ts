import { roundMoney } from "@routeflow/pricing";
import { ProductUnitsService } from "../src/products/product-units.service";

/**
 * W-930 slice 6: a stateful tenant client for ProductUnitsService. The product row, its unit rows and (for a FAMILY)
 * its recipe and variant rows change as the service writes them, and `calls` records the lock and write order.
 *
 * The default product is a 24-piece box whose order unit is the six-piece level ("u6", $12): its Retail and every tier
 * are Auto (packAuto 31), so the box is $12 x 24 / 6 = $48.
 */
export type Unit = {
  id: string;
  label: string;
  factorToBase: number;
  price: string | null;
  priceTier2: string | null;
  priceTier3: string | null;
  priceTier4: string | null;
  priceTier5: string | null;
  parentUnitId: string | null;
  perParent: number | null;
  isDefaultSelling: boolean;
  sortOrder: number;
  sku: string | null;
};

export const unit = (
  id: string,
  label: string,
  factorToBase: number,
  price: string | null,
): Unit => ({
  id,
  label,
  factorToBase,
  price,
  priceTier2: null,
  priceTier3: null,
  priceTier4: null,
  priceTier5: null,
  parentUnitId: null,
  perParent: null,
  isDefaultSelling: false,
  sortOrder: 0,
  sku: null,
});

export const PACK_COLUMNS = [
  "pricePerUnit",
  "priceTier2",
  "priceTier3",
  "priceTier4",
  "priceTier5",
] as const;

export interface WorldOptions {
  kind?: "STANDARD" | "FAMILY" | "VARIANT" | "RECIPE";
  mode?: "on" | "off";
  familyPriceOverride?: boolean;
  parentProductId?: string | null;
  /** The family the recipe's latest recipe row links to. */
  recipeFamilyId?: string | null;
  /** The anchor level's label (the ruling's "Case"). */
  anchorLabel?: string;
}

export function world(opts: WorldOptions = {}) {
  const tenantId = "t1";
  const calls: string[] = [];
  const product: Record<string, any> = {
    id: "p1",
    tenantId,
    unit: "Box",
    baseUnitLabel: null,
    packLabel: null,
    unitsPerBox: 24,
    pricePerUnit: "48",
    priceTier2: "0",
    priceTier3: "0",
    priceTier4: "0",
    priceTier5: "0",
    packAuto: 31,
    priceRevision: 3,
    orderUnitRef: "u6",
    trackedCategoryId: null,
    parentProductId: opts.parentProductId ?? null,
    kind: opts.kind ?? "STANDARD",
    familyPriceOverride: opts.familyPriceOverride ?? false,
    sku: null,
    barcode: null,
    unitSku: null,
  };
  const units: Unit[] = [
    unit("u1", "Piece", 1, null),
    unit("u6", opts.anchorLabel ?? "Six", 6, "12"),
  ];
  // A FAMILY's dependants: one recipe without the override, one with it, and a variant. Each starts at a stale $40.
  const dependant = (id: string, kind: string, extra: Record<string, unknown>) => ({
    id,
    tenantId,
    kind,
    pricePerUnit: "40",
    priceTier2: "0",
    priceTier3: "0",
    priceTier4: "0",
    priceTier5: "0",
    familyPriceOverride: false,
    parentProductId: null,
    ...extra,
  });
  const others: Record<string, Record<string, any>> = {
    r1: dependant("r1", "RECIPE", {}),
    r2: dependant("r2", "RECIPE", { familyPriceOverride: true }),
    v1: dependant("v1", "VARIANT", { parentProductId: "p1" }),
  };
  const audits: Array<Record<string, any>> = [];
  const sqlOf = (strings: unknown) =>
    Array.isArray(strings) ? (strings as readonly string[]).join("?") : String(strings);
  const db: any = {
    $executeRaw: jest.fn(async (strings: unknown) => {
      if (sqlOf(strings).includes("product-units")) calls.push("pack-lock");
      return 1;
    }),
    $queryRaw: jest.fn(async (strings: unknown) => {
      if (sqlOf(strings).includes("FOR UPDATE")) calls.push("family-row");
      return [];
    }),
    tenantUnit: {
      findFirst: jest.fn().mockResolvedValue({ id: "tu-1" }),
      createMany: jest.fn().mockResolvedValue({ count: 1 }),
      count: jest.fn().mockResolvedValue(3),
    },
    productTierUnit: { findMany: jest.fn().mockResolvedValue([]) },
    recipe: {
      findFirst: jest.fn(async () =>
        opts.recipeFamilyId ? { familyProductId: opts.recipeFamilyId } : null,
      ),
      findMany: jest.fn(async ({ where }: any) =>
        where.familyProductId === "p1" ? [{ productId: "r1" }, { productId: "r2" }] : [],
      ),
    },
    auditLog: {
      create: jest.fn(async ({ data }: any) => {
        audits.push(data);
        return data;
      }),
    },
    product: {
      findFirst: jest.fn(async ({ where }: any) => {
        const row = where?.id && where.id !== "p1" ? others[where.id] : product;
        return row ? { ...row } : null;
      }),
      update: jest.fn(async ({ data }: any) => {
        calls.push("pack-write");
        for (const [k, v] of Object.entries(data)) {
          if (k === "priceRevision") product.priceRevision += (v as any).increment ?? 0;
          else product[k] = v;
        }
        return { ...product };
      }),
      findMany: jest.fn(async ({ where }: any) =>
        (where.id?.in ?? [])
          .filter((id: string) => others[id])
          .map((id: string) => ({ ...others[id] })),
      ),
      updateMany: jest.fn(async ({ where, data }: any) => {
        calls.push("recipes");
        const ids: string[] = where.id?.in ?? [];
        let count = 0;
        for (const id of ids) {
          const row = others[id];
          if (!row || row.tenantId !== where.tenantId) continue;
          if (where.familyPriceOverride === false && row.familyPriceOverride) continue;
          Object.assign(row, data);
          count += 1;
        }
        return { count };
      }),
    },
    productUnit: {
      findMany: jest.fn(async () => units.map((u) => ({ ...u }))),
      findFirst: jest.fn(async ({ where }: any) => {
        const u = units.find((x) => x.id === where.id);
        return u ? { ...u } : null; // a copy, as Prisma returns
      }),
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      create: jest.fn(async ({ data }: any) => {
        const u = { ...unit("new", data.label, data.factorToBase, null), ...data, id: "new" };
        units.push(u);
        return u;
      }),
      update: jest.fn(async ({ where, data }: any) => {
        const u = units.find((x) => x.id === where.id)!;
        Object.assign(u, data);
        return { ...u };
      }),
      delete: jest.fn(async ({ where }: any) => {
        units.splice(
          units.findIndex((x) => x.id === where.id),
          1,
        );
        return {};
      }),
    },
  };
  const prisma = {
    getTenantId: () => tenantId,
    forTenant: () => db,
    tenantTransaction: jest.fn(async (fn: any) => fn(db)),
  };
  const featureConfig = { getEffectiveMode: jest.fn().mockResolvedValue(opts.mode ?? "off") };
  const service = new ProductUnitsService(prisma as never, featureConfig as never);
  return { service, product, units, others, audits, calls, db };
}

export const cols = (p: Record<string, any>) => ({
  pricePerUnit: roundMoney(Number(p.pricePerUnit)),
  priceTier2: roundMoney(Number(p.priceTier2)),
  priceTier3: roundMoney(Number(p.priceTier3)),
  priceTier4: roundMoney(Number(p.priceTier4)),
  priceTier5: roundMoney(Number(p.priceTier5)),
  packAuto: p.packAuto,
});

export const priceCols = (p: Record<string, any>) =>
  Object.fromEntries(PACK_COLUMNS.map((c) => [c, roundMoney(Number(p[c]))]));
