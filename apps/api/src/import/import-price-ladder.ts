/**
 * PR-4a of the import-stock decision (live ruling 2026-12-02): what a products-import row does to a
 * product's prices and pack that its own cells don't say. Preview and warnings only; the write is unchanged.
 *
 * - B1580: a Rate write lists every tier it moves and warns on any tier it leaves above the Rate.
 * - S2: introducing a pack keeps stock and cost as they are; say so, and check both costs.
 * - C6/S8: a new product whose Cost x Units Per Box is above its Rate.
 */
import {
  buildLadderView,
  ladderPrice,
  round4,
  roundMoney,
  type PriceTier,
} from "@routeflow/pricing";
import { ownRetailTierMoves } from "../products/family-price";
import { asLadderProduct } from "../products/line-units";
import type { CatalogTx } from "../products/product-catalog-sync";
import { costAbovePiecePrice } from "../products/pack-intro-cost-check";
import { PACK_COST_ABOVE_PIECE_WARNING } from "./import-pack-reading";

const TIER_COLUMNS = ["priceTier2", "priceTier3", "priceTier4", "priceTier5"] as const;
const PRICE_COLUMNS = ["pricePerUnit", ...TIER_COLUMNS] as const;
type Row = Record<string, unknown>;
type Planned = Record<string, { from: unknown; to: unknown }>;

const money = (v: unknown) => roundMoney(Number(v)).toFixed(2);
const label = (col: string) => `Price Tier ${col.slice(-1)}`;

/** B1580: the row warning on a tier left above the Rate; it names the tier and both figures. */
export const tierAboveRateWarning = (col: string, tier: number, rate: number) =>
  `${label(col)} will be ${money(tier)}, above the Rate ${money(rate)}`;

/**
 * S19b: the pack's tier N as the price grid and the units_prices_v2 resolver read it (buildLadderView, rules at their 0%
 * default): a set price is itself; a blank or 0 cell follows the Rate, and so does an Auto-flagged cell (its `packAuto`
 * bit set) once the write path is complete (SA-795 P8); until then (B1581 S1 amendment 1) a number under the bit that is
 * not a copy of Retail is what the grid bills and reads as set. The one reading, not `getTierPrice`. A product's own list
 * price for an office preview: no customer is priced here.
 */
const packTierPrice = (row: Row, tier: PriceTier): number =>
  ladderPrice(
    buildLadderView(asLadderProduct(row), [], { packAuto: row.packAuto as number | null }),
    "pack",
    tier,
  );

/** The tiers the row didn't type whose price, read as the grid reads it, ends above the Rate. */
export function tiersAboveRate(after: Row, typed: ReadonlySet<string>): string[] {
  const rate = roundMoney(Number(after.pricePerUnit));
  return TIER_COLUMNS.flatMap((col, i) => {
    if (typed.has(col)) return [];
    const tier = packTierPrice(after, (i + 2) as PriceTier);
    return tier > rate ? [tierAboveRateWarning(col, tier, rate)] : [];
  });
}

/** The five price columns a row carries, plus the Auto bits that say which tier cells are Auto. */
const prices = (row: Row): Row =>
  Object.fromEntries(
    [...PRICE_COLUMNS, "packAuto"].filter((c) => row[c] !== undefined).map((c) => [c, row[c]]),
  );

/**
 * B1580, update row: the tiers update() moves with a variant's new Rate (SA-1082 ruling 7, through the same
 * `ownRetailTierMoves` update() runs) and the tiers left above it. A moved tier follows the new Rate.
 */
export async function updatePriceLadder(
  db: Pick<CatalogTx, "product" | "productTierUnit">,
  input: {
    tenantId: string;
    existing: Row;
    changes: Row;
    typed: ReadonlySet<string>;
    regroup: boolean;
    /** the units-and-prices flag, as update() reads it: on, a tier that follows the Rate is stored blank (Auto) */
    flagged?: boolean;
  },
): Promise<{ moved: Planned; warnings: string[] }> {
  const { tenantId, existing, changes, typed, regroup, flagged } = input;
  if (!("pricePerUnit" in changes)) return { moved: {}, warnings: [] };
  const rate = roundMoney(Number(changes.pricePerUnit));
  const familyId = existing.parentProductId as string | null | undefined;
  // a regroup goes through assignToParent: a parent change, which takes no tiers along
  const moves =
    familyId && !regroup
      ? await ownRetailTierMoves(db, {
          tenantId,
          id: existing.id as string,
          familyId,
          dto: prices(changes) as never,
          flagged: flagged === true,
        })
      : {};
  const moved: Planned = {};
  // `from` is the price the tier reads today (the grid's reading: blank, 0 or Auto follows the Rate), not the raw column
  for (const col of Object.keys(moves)) {
    // `to` is what update() stores: the new Rate, or 0.00 (Auto) when the flag is on
    moved[col] = {
      from: packTierPrice(existing, Number(col.slice(-1)) as PriceTier),
      to: roundMoney(Number(moves[col])),
    };
  }
  const after = {
    ...prices(existing),
    ...prices(changes),
    ...Object.fromEntries(Object.keys(moves).map((c) => [c, rate])),
  };
  return { moved, warnings: tiersAboveRate(after, typed) };
}

/** A family's tiers and pack, read once per family for the whole run (the one cache a variant row and its notes share). */
async function readFamily(
  db: Pick<CatalogTx, "product">,
  tenantId: string,
  familyId: string,
  families: Map<string, Row | null>,
): Promise<Row | null> {
  if (!families.has(familyId)) {
    families.set(
      familyId,
      await db.product.findFirst({
        where: { id: familyId, tenantId },
        select: {
          unitsPerBox: true,
          priceTier2: true,
          priceTier3: true,
          priceTier4: true,
          priceTier5: true,
        },
      }),
    );
  }
  return families.get(familyId) ?? null;
}

/**
 * B1580, new variant of an existing family (family pricing is off for a Family file): create() gives every tier the
 * row leaves blank the family's stored value. Those are listed, and warned on when above the row's Rate.
 */
export async function newVariantPriceLadder(
  db: Pick<CatalogTx, "product">,
  input: { tenantId: string; familyId: string | null; dto: Row; families: Map<string, Row | null> },
): Promise<{ inherited: Planned; warnings: string[] }> {
  const { tenantId, familyId, dto, families } = input;
  if (!familyId) return { inherited: {}, warnings: [] };
  const family = await readFamily(db, tenantId, familyId, families);
  if (!family) return { inherited: {}, warnings: [] };
  const inherited: Planned = {};
  for (const col of TIER_COLUMNS) {
    // a family tier at 0 (Auto) leaves the variant's tier reading its own Rate: nothing to list
    if (dto[col] === undefined && Number(family[col]) > 0) {
      inherited[col] = { from: null, to: roundMoney(Number(family[col])) };
    }
  }
  const after = {
    ...prices(dto),
    ...Object.fromEntries(Object.entries(inherited).map(([c, v]) => [c, v.to])),
  };
  const typed = new Set(Object.keys(dto).filter((k) => dto[k] !== undefined));
  return { inherited, warnings: tiersAboveRate(after, typed) };
}

/**
 * C6/S8 (and B-b, W-2407): Cost is per piece and Rate per box, so a Cost x Units Per Box above the Rate means one of
 * them is off. The pack is the row's own, else the family's (`row.unitsPerBox` is filled from it by the caller). A row
 * that came in through Cost per box (`boxCell`) is judged on the box figure and gets its own line.
 */
export function packCostAboveRateWarning(row: Row, boxCell?: string): string | null {
  const n = Number(row.unitsPerBox);
  if (!(n > 1) || row.standardCost == null || row.pricePerUnit == null) return null;
  const box = Number(row.standardCost) * n;
  if (!(Number(row.standardCost) > round4(Number(row.pricePerUnit) / n))) return null;
  if (boxCell !== undefined) {
    return `Cost per box ${boxCell} is above the Rate ${money(row.pricePerUnit)}. Check both figures.`;
  }
  const cost = round4(Number(row.standardCost));
  return `Cost ${cost} x Units Per Box ${n} = ${money(box)} is above the Rate ${money(row.pricePerUnit)}. Cost is for one piece. If ${cost} is the cost of the whole box, put it in the Cost per box column.`;
}

/**
 * S2: an import that introduces a pack keeps stock and cost as they are (SA-961 R1, `packReading: "piece"`). Says what
 * the stock now reads as, and checks the cost after the row (average cost, else standard cost) against the price.
 */
export function packIntroWarnings(
  existing: Row,
  changes: Row,
): { warnings: string[]; costAbove: boolean } {
  const n = Number(changes.unitsPerBox);
  const warnings: string[] = [];
  const stock = Number(existing.currentStock ?? 0);
  if (n > 1 && stock !== 0) {
    warnings.push(
      `Stock ${stock} is kept as ${stock} pieces (${round4(stock / n)} cases of ${n}). If it was counted in cases, set it again with the inventory import.`,
    );
  }
  const cost = changes.standardCost ?? existing.averageCost ?? existing.standardCost;
  const price = changes.pricePerUnit ?? existing.pricePerUnit;
  return {
    warnings,
    costAbove: costAbovePiecePrice({ pricePerUnit: price, averageCost: cost }, n),
  };
}

/** What a row's Cost per box cell said (import-cost-per-box.ts): its notes, and the typed cell when it carried one. */
export type BoxNotes = { notes: string[]; cell?: string };

/** The cost-above-the-piece line of an update row: its own words for a row that came in through Cost per box. */
const aboveWarning = (cell: string | undefined, changes: Row, existing: Row): string =>
  cell === undefined
    ? PACK_COST_ABOVE_PIECE_WARNING
    : `Cost per box ${cell} is above the Rate ${money(changes.pricePerUnit ?? existing.pricePerUnit)}. Check both figures.`;

/** The PrismaService: reads go through its tenant client. */
type Db = {
  getTenantId(): string | null | undefined;
  forTenant(): unknown;
};
/** The tenant client, as the catalog reads see it. */
const catalogOf = (db: Db) => db.forTenant() as Pick<CatalogTx, "product" | "productTierUnit">;

/** The family a variant joins, from the run's once-per-family cache (no new per-row query); null for no family. */
export async function familyRowOf(
  db: Db,
  familyId: string | null | undefined,
  families: Map<string, Row | null>,
): Promise<Row | null> {
  if (!familyId) return null;
  return readFamily(catalogOf(db), db.getTenantId() as string, familyId, families);
}

/** Everything an UPDATE row says about its prices and pack beyond its own cells (S2, B1580). */
export async function updateRowNotes(
  db: Db,
  input: {
    existing: Row;
    changes: Row;
    values: Row;
    regroup: boolean;
    flagged?: boolean;
    box?: BoxNotes;
  },
): Promise<{ warnings: string[]; moved: Planned; costAbove: boolean }> {
  const { existing, changes, values, regroup, flagged, box } = input;
  const intro =
    "unitsPerBox" in changes
      ? packIntroWarnings(existing, changes)
      : { warnings: [], costAbove: false };
  // B-a (W-2407): a cost written on a row that does not introduce the pack is checked against the pack it already has
  const bare =
    !("unitsPerBox" in changes) &&
    "standardCost" in changes &&
    costAbovePiecePrice(
      {
        pricePerUnit: changes.pricePerUnit ?? existing.pricePerUnit,
        averageCost: changes.standardCost,
      },
      Number(existing.unitsPerBox),
    );
  const costAbove = intro.costAbove || bare;
  const typed = new Set(Object.keys(values).filter((k) => values[k] !== undefined));
  const tenantId = db.getTenantId() as string;
  const tiers = await updatePriceLadder(catalogOf(db), {
    tenantId,
    existing,
    changes,
    typed,
    regroup,
    flagged,
  });
  return {
    warnings: [
      ...(box?.notes ?? []),
      ...intro.warnings,
      ...(costAbove ? [aboveWarning(box?.cell, changes, existing)] : []),
      ...tiers.warnings,
    ],
    moved: tiers.moved,
    costAbove,
  };
}

/** Everything a CREATE row says about its prices and pack beyond its own cells (C6/S8, B1580). */
export async function createRowNotes(
  db: Db,
  input: { familyId: string | null; dto: Row; families: Map<string, Row | null>; box?: BoxNotes },
): Promise<{ warnings: string[]; inherited: Planned; costAbove: boolean }> {
  const { box, ...rest } = input;
  // B-b (W-2407): a variant that states no pack leaves with its family's, so that is the pack its cost is judged on
  const family = await familyRowOf(db, rest.familyId, rest.families);
  const unitsPerBox = rest.dto.unitsPerBox ?? family?.unitsPerBox;
  const packCost = packCostAboveRateWarning({ ...rest.dto, unitsPerBox }, box?.cell);
  const tenantId = db.getTenantId() as string;
  const variant = await newVariantPriceLadder(catalogOf(db), { tenantId, ...rest });
  return {
    warnings: [...(box?.notes ?? []), ...(packCost ? [packCost] : []), ...variant.warnings],
    inherited: variant.inherited,
    costAbove: packCost !== null,
  };
}
