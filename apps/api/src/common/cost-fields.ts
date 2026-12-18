import { ForbiddenException, Logger, SetMetadata } from "@nestjs/common";
import { UserRole } from "@prisma/client";
import type { OperatorPermissionGroup } from "@prisma/client";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { operatorDeniedGroups } from "../auth/permissions/operator-denied-groups";
import type { PrismaService } from "../prisma/prisma.service";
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
 * `maySeeCost` for a request's principal, the deny list read live (once per request, see `operatorDeniedGroups`).
 * A deny list that cannot be read hides cost (fail closed).
 */
export async function costVisibleFor(
  prisma: PrismaService,
  user: Pick<JwtPayload, "sub" | "tenantId" | "role"> | undefined,
): Promise<boolean> {
  if (!user) return false;
  try {
    return maySeeCost({ role: user.role, deniedGroups: await operatorDeniedGroups(prisma, user) });
  } catch (err) {
    new Logger("costVisibleFor").warn(
      `deny list not read, cost hidden (${(err as Error)?.message})`,
    );
    return false;
  }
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

/** One stock movement row: the server-computed cost columns out when the caller may not see cost. */
export const redactMovement = <T extends object>(m: T, costVisible: boolean): T =>
  costVisible ? m : (nullKeys(m as Row, ["unitCost", "avgCostAfter", "costValue"]) as T);

/** The movements list page: cost columns out of every row. */
export const redactMovementsPage = <T extends { data: object[] }>(page: T, costVisible: boolean) =>
  redactPage(page, costVisible, (m) => redactMovement(m, costVisible));

/**
 * W-2207: product reads (list, detail, barcode) follow the shared cost rule. A caller `maySeeCost` refuses gets `null`
 * `averageCost` and `standardCost` on the row, its parent and its variants; prices and pack size stay.
 */
export function redactProductCost<T extends object>(product: T, costVisible: boolean): T {
  if (costVisible) return product;
  const keys = ["averageCost", "standardCost"] as const;
  const row = nullKeys(product as Row, keys);
  if (row.parent && typeof row.parent === "object") row.parent = nullKeys(row.parent as Row, keys);
  if ("variants" in row) row.variants = mapRows(row.variants, keys);
  return row as T;
}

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
