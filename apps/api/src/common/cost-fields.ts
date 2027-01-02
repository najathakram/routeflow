import { ForbiddenException, SetMetadata } from "@nestjs/common";
import { UserRole } from "@prisma/client";
import type { OperatorPermissionGroup } from "@prisma/client";
import { effectiveUnitCost, type UnitCostFacts } from "../inventory/effective-unit-cost";
import { API_ERROR_CODES } from "./api-error-codes";

/**
 * W-1498 / SA-1548 s8: who may see a product's cost-derived figures (cost of sale, margin).
 *
 * SA-1548 T6a adds `COST_FIELDS` and `redactCostFields` to THIS file; keep the viewer predicate
 * here so there is one place that answers "may this caller see cost".
 */
export interface CostViewerPrincipal {
  role: UserRole | null | undefined;
  /** The operator's denied permission groups (`operatorDeniedGroups`); undefined = not read. */
  deniedGroups: readonly string[] | undefined;
}

/**
 * TENANT_ADMIN and SUPER_ADMIN see cost; an OPERATOR only while holding PRICING ("Pricing, costs &
 * margins"). An OPERATOR whose denied groups were not read (undefined) is refused: fail closed.
 * Everyone else: false.
 */
export function maySeeCost(p: CostViewerPrincipal): boolean {
  if (p.role === UserRole.TENANT_ADMIN || p.role === UserRole.SUPER_ADMIN) return true;
  if (p.role === UserRole.OPERATOR) {
    return p.deniedGroups !== undefined && !p.deniedGroups.includes("PRICING");
  }
  return false;
}

/**
 * W-2234: how a handler's response follows the cost rule, enforced by the one `CostReadInterceptor`.
 * "refuse" = the PRICING 403 before the handler runs; `{ anyOf }` = 403 unless the operator holds one of the groups;
 * a redactor = runs on the body when the caller may not see cost (null amounts + `costVisible: false`).
 */
export type CostReadTreatment =
  "refuse" | { anyOf: readonly OperatorPermissionGroup[] } | ((body: never) => unknown); // a redactor; `never` lets each declare its own body shape
export const COST_READ_KEY = "cost-read";
export const CostRead = (treatment: CostReadTreatment) => SetMetadata(COST_READ_KEY, treatment);

/**
 * W-2044: purchase order and stock movement reads follow the shared cost rule. A caller `maySeeCost` refuses gets
 * `null` amounts and `costVisible: false`; never 0, never a missing key. Quantities, pack size, supplier, status
 * and dates stay. One redactor per record kind; every PO or movement response path goes through them
 * (`inventory.controller.cost-rule.spec.ts` pins the controller).
 */
type Row = Record<string, unknown>;
const nullKeys = (row: Row, keys: readonly string[]): Row => {
  const out: Row = { ...row };
  for (const k of keys) if (k in out) out[k] = null;
  return out;
};
const mapRows = (rows: unknown, keys: readonly string[]): unknown =>
  Array.isArray(rows)
    ? rows.map((r) => (r && typeof r === "object" ? nullKeys(r as Row, keys) : r))
    : rows;

/** A charge row (expected extra cost): amount and tax are cost figures. */
export function redactPoCharge<T extends object>(charge: T, costVisible: boolean): T {
  return costVisible ? charge : (nullKeys(charge as Row, ["amount", "taxAmount"]) as T);
}

/** A purchase order in any shape the PO routes return (row, detail, patch result): amounts out, `costVisible` in. */
export function redactPurchaseOrder<T extends object>(
  po: T,
  costVisible: boolean,
): T & { costVisible: boolean } {
  if (costVisible) return { ...po, costVisible: true };
  const row = nullKeys(po as Row, ["totalAmount"]);
  if ("items" in row) row.items = mapRows(row.items, ["unitCost", "totalCost"]);
  if ("charges" in row) row.charges = mapRows(row.charges, ["amount", "taxAmount"]);
  if ("receipts" in row) row.receipts = mapRows(row.receipts, ["unitCost"]);
  return { ...row, costVisible: false } as T & { costVisible: boolean };
}

/** A list page: `costVisible` beside `data` and `meta`, never added to the rows by the page itself. */
const redactPage = <T extends { data: object[] }>(
  page: T,
  costVisible: boolean,
  row: (r: object) => object,
): T & { costVisible: boolean } =>
  ({ ...page, data: page.data.map(row), costVisible }) as T & { costVisible: boolean };

/** The PO list page: every row redacted (each row also says `costVisible`). */
export const redactPurchaseOrderPage = <T extends { data: object[] }>(
  page: T,
  costVisible: boolean,
) => redactPage(page, costVisible, (po) => redactPurchaseOrder(po, costVisible));

/**
 * W-3821: does a movement's note spell out a cost? A literal copy of `noteNamesCost` in `@routeflow/types` (the API
 * never value-imports that package); `cost-withheld.spec.ts` pins the two equal.
 */
const COUNT_NOTE = /^Stock count STOCK_COUNT-[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/i;
export const noteNamesCost = (type: string, notes: string | null | undefined): boolean =>
  type === "COST_BASIS" && /\d/.test(notes ?? "") && !COUNT_NOTE.test(notes ?? "");

/** A movement's note for this caller: "Cost hidden" in place of a note that spells out a cost they may not see. */
export const movementNote = (
  m: { type: string; notes?: string | null },
  costVisible: boolean,
): string | null =>
  !costVisible && noteNamesCost(m.type, m.notes) ? "Cost hidden" : (m.notes ?? null);

/** One stock movement row: the server-computed cost columns and a note that names a cost out for a caller without cost. */
export const redactMovement = <T extends object>(m: T, costVisible: boolean): T => {
  if (costVisible) return m;
  const row = nullKeys(m as Row, ["unitCost", "avgCostAfter", "costValue"]);
  if ("notes" in row) row.notes = movementNote(m as { type: string; notes?: string | null }, false);
  return row as T;
};

/** The movements list page: cost columns out of every row. */
export const redactMovementsPage = <T extends { data: object[] }>(page: T, costVisible: boolean) =>
  redactPage(page, costVisible, (m) => redactMovement(m, costVisible));

/** W-3902: is a cost saved (0 counts), never the figure? Left out where the row lacks a field the cost rule reads. */
const costSaved = (p: Row): { hasCost?: boolean } =>
  [p.costingMethod, p.averageCost, p.standardCost].includes(undefined)
    ? {}
    : { hasCost: effectiveUnitCost(p as unknown as UnitCostFacts) !== null };

/**
 * W-2207: product reads (list, detail, barcode) follow the shared cost rule. A caller `maySeeCost` refuses gets `null`
 * `averageCost` and `standardCost` on the row, its parent and its variants; prices and pack size stay. The row also
 * says `hasStandardCost` (stored and above 0), so the costing method picker offers Standard without the figure, and it
 * and its variants say `hasCost`, so Set cost can ask before it replaces one.
 */
export function redactProductCost<T extends object>(product: T, costVisible: boolean): T {
  if (costVisible) return product;
  const keys = ["averageCost", "standardCost"] as const;
  const row: Row = { ...nullKeys(product as Row, keys), ...costSaved(product as Row) };
  const { standardCost } = product as Row;
  if (standardCost !== undefined) row.hasStandardCost = Number(standardCost) > 0;
  if (row.parent && typeof row.parent === "object") row.parent = nullKeys(row.parent as Row, keys);
  if (Array.isArray(row.variants))
    row.variants = row.variants.map((v: Row) => ({ ...nullKeys(v, keys), ...costSaved(v) }));
  return row as T;
}

/**
 * W-2210: the order read, the customer price list and the order suggestions carry a product's `averageCost` for the
 * margin hints. Each redactor nulls it (never 0) wherever a product sits in that body, and tolerates any other shape.
 */
const hideProduct = (holder: unknown): unknown =>
  holder && typeof holder === "object" && (holder as Row).product
    ? { ...holder, product: redactProductCost((holder as Row).product as object, false) }
    : holder;

/** An order (the GET and the create that returns it): every line's product. */
export const redactOrderCost = (order: Row): unknown =>
  order && Array.isArray(order.lineItems)
    ? { ...order, lineItems: order.lineItems.map(hideProduct) }
    : order;

/** `GET /customers/:id/prices`: the rows of the customer's price list. */
export const redactCustomerPrices = (rows: unknown[]): unknown =>
  Array.isArray(rows) ? rows.map(hideProduct) : rows;

/** `GET /customers/:id/order-suggestions`: the `products` map keyed by product id. */
export const redactOrderSuggestions = (body: Row): unknown =>
  body && body.products && typeof body.products === "object"
    ? {
        ...body,
        products: Object.fromEntries(
          Object.entries(body.products as Row).map(([id, p]) => [
            id,
            redactProductCost(p as object, false),
          ]),
        ),
      }
    : body;

/** W-3821: a product row, or a list of them, answered by a handler that changes or lists products. */
export const redactProductRow = (product: object): unknown => redactProductCost(product, false);
export const redactProductRows = (rows: object[]): unknown => rows.map(redactProductRow);

/** W-3821: the counter's quick keys: every key's product. */
export const redactQuickKeys = (grid: { keys: object[] }): unknown => ({
  ...grid,
  keys: grid.keys.map(hideProduct),
});

/** W-3821: a split into variants: the cost each variant took. */
export const redactVariantAssign = (result: Row): unknown => ({
  ...result,
  assignments: mapRows(result.assignments, ["unitCost"]),
});

/** W-3821: one stock count line. `unitCostSet` says a cost is stored on it, without the figure. */
export const redactCountLine = (line: Row): unknown => ({
  ...(hideProduct(nullKeys(line, ["unitCostOverride"])) as Row),
  unitCostSet: line.unitCostOverride != null,
});

/** W-3821: a stock count with its lines. */
export const redactCount = (count: { lines: Row[] }): unknown => ({
  ...count,
  lines: count.lines.map(redactCountLine),
  costVisible: false,
});

/** W-3821: the list of stock counts: each count's net variance is pieces times cost. */
export const redactCountsPage = (page: { data: object[] }): unknown =>
  redactPage(page, false, (c) => nullKeys(c as Row, ["netVarianceMoney"]));

/** W-3053: `GET /vendor-bills/last-prices`: every row is a cost, so none is given. */
export const redactLastPrices = (): unknown => [];

const costNeeded = (message: string): ForbiddenException =>
  new ForbiddenException({
    statusCode: 403,
    code: API_ERROR_CODES.PERMISSION_DENIED,
    message,
    groups: ["PRICING"],
  });

/** 403 for a purchase order write that needs the items' costs from a caller who may not see cost. Nothing is written. */
export const COST_NEEDED_FOR_ITEMS =
  "You need cost permission to change the items on this purchase order. Ask an admin.";
export const costNeededForItems = (): ForbiddenException => costNeeded(COST_NEEDED_FOR_ITEMS);

/** 403 for a document that prints cost (the PO PDF and email) asked for by a caller who may not see cost. */
export const costNeededForDocument = (): ForbiddenException =>
  costNeeded("You need cost permission to print or email this purchase order. Ask an admin.");

/** 403 for a report or file made of cost figures, asked for by a caller who may not see cost. */
export const costNeededForReport = (): ForbiddenException =>
  costNeeded("You need cost permission to see this report. Ask an admin.");

/**
 * W-2234: the tobacco reads. Value fields (stock, purchase, unit cost) out for a caller who may not see cost; quantity,
 * sales and tax stay. Array bodies carry `costVisible: false` on each row.
 */
const hideRows =
  (keys: readonly string[]) =>
  (rows: Row[]): unknown =>
    Array.isArray(rows) ? rows.map((r) => ({ ...nullKeys(r, keys), costVisible: false })) : rows;

export const redactTobaccoInventory = hideRows(["averageCost", "totalValue"]);
export const redactTobaccoPurchases = hideRows(["unitCost", "value"]);
export const redactTobaccoMonthly = hideRows(["purchaseValue"]);

export const redactTobaccoOverview = (o: Row): unknown => ({
  ...o,
  inventory: nullKeys(o.inventory as Row, ["totalValue"]),
  purchases: nullKeys(o.purchases as Row, ["totalValue"]),
  costVisible: false,
});

/** A stored monthly report: its two value totals, and the purchase and ending-stock value on each product row. */
export const redactTobaccoReports = (reports: Row[]): unknown =>
  Array.isArray(reports)
    ? reports.map((r) => ({
        ...nullKeys(r, ["totalPurchaseValue", "endingStockValue"]),
        rows: mapRows(r.rows, ["purchaseValue", "endingStockValue"]),
        costVisible: false,
      }))
    : reports;
