import { effectiveDepositPercent } from "@routeflow/pricing";
import type { RecurringSaleReasonCode, RecurringSaleShape } from "@routeflow/types"; // type only: the api never value-imports the package (L-261)
import { configuredTaxRateFraction } from "../common/tax-rate";
import { isInvoiceLed, type InvoiceLedConfig } from "../invoices/invoice-led";
import {
  LINE_NAME_PRODUCT_SELECT,
  orderLineInvoiceDescription,
  type LooseLineProduct,
} from "../invoices/invoice-line-name";
import { uncarriedFigures, type UncarriedFigure } from "../invoices/order-carriable";
import type { PrismaService } from "../prisma/prisma.service";
import { loadLiveUnitsPerBoxByProduct } from "../orders/live-pack-map";
import { isPartialBoxLine } from "./recurring-line-split";

/**
 * IF-1S.R PR 1 (dark; decision 2026-12-07, rule 2): could this template be run as a SALE (an order that takes stock,
 * then its invoice) and, if not, what is the first thing in the way? Read-only: it changes no run, writes nothing, and a
 * business that is not invoice-led never reaches the context reads.
 *
 * A template with no product line has no shape (null): it takes no stock, so there is nothing to carry. Only its PRODUCT
 * lines are judged; a custom charge stays an invoice-only line.
 *
 * The questions are not re-derived here: what an order line cannot carry is `uncarriedFigures` (invoices/order-carriable.ts,
 * also the sale-edit translator's), a boxed line's partial pack is `isPartialBoxLine` (the run's own warning), the deposit
 * is `effectiveDepositPercent` (@routeflow/pricing), the tenant rate is `configuredTaxRateFraction`, and a line's text is
 * `orderLineInvoiceDescription`.
 */

/** The template as the list and detail reads return it (a Prisma row with its items). */
export interface RecurringSaleTemplate {
  customerId: string;
  autoSend: boolean;
  items: ReadonlyArray<{
    description: string;
    productId: string | null;
    qty: unknown;
    discount: unknown;
    taxRate: unknown;
    unitLabel?: string | null;
  }>;
}

/** What a product line's text is judged against: the product's names (what an order line prints). */
export type SaleProductFacts = LooseLineProduct & { name: string };

/** The facts one template needs, for ITS customer. `taxRate` null: an exempt customer is billed no tax whatever the line says. */
export interface RecurringSaleContext {
  depositPercent: number | null;
  taxRate: number | null;
  products: ReadonlyMap<string, SaleProductFacts>;
  /** each product's LIVE pack (`loadLiveUnitsPerBoxByProduct`: 0 when it has none) */
  packs: ReadonlyMap<string, number>;
}

const NO_CONTEXT: RecurringSaleContext = {
  depositPercent: null,
  taxRate: 0,
  products: new Map(),
  packs: new Map(),
};

interface Hit {
  line?: number;
  productId?: string;
}
interface JudgedLine {
  line: number; // 1-based, the template's own line order
  item: RecurringSaleTemplate["items"][number];
  productId: string;
  pack: number | null | undefined;
  figures: UncarriedFigure[];
}
type Rule = {
  code: RecurringSaleReasonCode;
  hit: (ri: RecurringSaleTemplate, lines: JudgedLine[], ctx: RecurringSaleContext) => Hit | null;
};

const firstLine = (lines: JudgedLine[], test: (l: JudgedLine) => boolean): JudgedLine | undefined =>
  lines.find(test);
const onLine = (l: JudgedLine | undefined, withProduct = false): Hit | null =>
  l ? { line: l.line, ...(withProduct ? { productId: l.productId } : {}) } : null;

/**
 * THE ORDER IS THE RULE (rule 2); the first rule that hits names the shape. What the customer is billed comes first (a
 * line discount, a deposit), then what stock moves (a partial box), then how the invoice reads (the line's tax rate, its
 * wording), and last how it leaves (auto-send). A reason about a product's own facts (its pack, its name) also names
 * `productId`; one about a figure typed on the template line names only the line.
 */
const RULES: readonly Rule[] = [
  {
    code: "LINE_DISCOUNT",
    hit: (_ri, lines) => onLine(firstLine(lines, (l) => l.figures.includes("discount"))),
  },
  { code: "DEPOSIT", hit: (_ri, _lines, ctx) => (ctx.depositPercent != null ? {} : null) },
  {
    code: "PARTIAL_BOX",
    hit: (_ri, lines) =>
      onLine(
        firstLine(lines, (l) => isPartialBoxLine(l.item, l.pack)),
        true,
      ),
  },
  {
    code: "OWN_TAX_RATE",
    hit: (_ri, lines) => onLine(firstLine(lines, (l) => l.figures.includes("tax rate"))),
  },
  {
    code: "CUSTOM_WORDING",
    hit: (_ri, lines) =>
      onLine(
        firstLine(lines, (l) => l.figures.includes("description")),
        true,
      ),
  },
  { code: "AUTO_SEND_OFF", hit: (ri) => (ri.autoSend ? null : {}) },
];

/** The reason codes in rule order; `recurring-sale.spec.ts` pins them equal to RECURRING_SALE_REASON_VALUES (same order). */
export const RECURRING_SALE_REASONS: readonly RecurringSaleReasonCode[] = RULES.map((r) => r.code);

/** Pure. null when the template has no product line (nothing to take stock of). */
export function recurringSaleShape(
  ri: RecurringSaleTemplate,
  ctx: RecurringSaleContext,
): RecurringSaleShape | null {
  const lines: JudgedLine[] = [];
  ri.items.forEach((item, i) => {
    if (!item.productId) return;
    const product = ctx.products.get(item.productId);
    const figures = uncarriedFigures(
      // only what an order line has no place for: its discount, its own tax rate, its text (the run sends no free units or unit)
      { discount: item.discount, taxRate: item.taxRate, description: item.description },
      {
        discount: 0,
        taxRate: ctx.taxRate ?? item.taxRate,
        description: product
          ? orderLineInvoiceDescription({ product, name: product.name })
          : item.description,
      },
    );
    lines.push({
      line: i + 1,
      item,
      productId: item.productId,
      pack: ctx.packs.get(item.productId),
      figures,
    });
  });
  if (lines.length === 0) return null;
  for (const rule of RULES) {
    const hit = rule.hit(ri, lines, ctx);
    if (hit) return { takesStock: false, reasonCode: rule.code, ...hit };
  }
  return { takesStock: true, reasonCode: null };
}

type SaleReadDb = Pick<PrismaService, "forTenant" | "getTenantId">;
const DEPOSIT_KEY = "invoice.depositDefaultPercent"; // read the way invoices.service.ts and default-terms.ts read it

/**
 * The context of a whole read, batched: each customer's deposit default and tax exemption, each product's names and live
 * pack, the business deposit default and tax rate. One query per kind however many templates; none for a read with no
 * product line. Returns the per-customer context.
 */
export async function loadRecurringSaleContexts(
  prisma: SaleReadDb,
  templates: ReadonlyArray<Pick<RecurringSaleTemplate, "customerId" | "items">>,
): Promise<(customerId: string) => RecurringSaleContext> {
  const productIds = [
    ...new Set(
      templates.flatMap((t) => t.items.map((i) => i.productId).filter((id): id is string => !!id)),
    ),
  ];
  if (productIds.length === 0) return () => NO_CONTEXT;
  const db = prisma.forTenant();
  const customerIds = [...new Set(templates.map((t) => t.customerId))];
  const [customers, products, packs, tenantDeposit, tenantRate] = await Promise.all([
    db.customer.findMany({
      where: { id: { in: customerIds } },
      select: { id: true, defaultDepositPercent: true, isTaxExempt: true },
    }),
    db.product.findMany({
      where: { id: { in: productIds } },
      select: { id: true, ...LINE_NAME_PRODUCT_SELECT },
    }),
    loadLiveUnitsPerBoxByProduct(db, productIds), // the one live-pack read (orders/live-pack-map.ts), never a direct product.unitsPerBox
    db.systemConfig.findFirst({ where: { key: DEPOSIT_KEY }, select: { value: true } }),
    configuredTaxRateFraction(prisma),
  ]);
  const productMap = new Map<string, SaleProductFacts>((products ?? []).map((p: any) => [p.id, p]));
  const customerMap = new Map<string, any>((customers ?? []).map((c: any) => [c.id, c]));
  return (customerId) => {
    const c = customerMap.get(customerId);
    return {
      depositPercent: effectiveDepositPercent(
        c?.defaultDepositPercent?.toString() ?? null,
        tenantDeposit?.value ?? null,
      ),
      taxRate: c?.isTaxExempt ? null : tenantRate,
      products: productMap,
      packs,
    };
  };
}

/** The list read's rows, each with `saleShape` (null when the business is not invoice-led; then nothing else is read). */
export async function withSaleShapes<R extends RecurringSaleTemplate>(
  prisma: SaleReadDb,
  featureConfig: InvoiceLedConfig,
  rows: R[],
): Promise<Array<R & { saleShape: RecurringSaleShape | null }>> {
  if (!(await isInvoiceLed(featureConfig, prisma.getTenantId())))
    return rows.map((r) => ({ ...r, saleShape: null }));
  const contextOf = await loadRecurringSaleContexts(prisma, rows);
  return rows.map((r) => ({ ...r, saleShape: recurringSaleShape(r, contextOf(r.customerId)) }));
}

/** The detail read's row with its `saleShape`. */
export async function withSaleShape<R extends RecurringSaleTemplate>(
  prisma: SaleReadDb,
  featureConfig: InvoiceLedConfig,
  row: R,
): Promise<R & { saleShape: RecurringSaleShape | null }> {
  return (await withSaleShapes(prisma, featureConfig, [row]))[0];
}
