import type { Logger } from "@nestjs/common";
import { effectiveDepositPercent } from "@routeflow/pricing";
import type {
  RecurringSaleReasonCode,
  RecurringSaleRunKey,
  RecurringSaleShape,
  RestrictionAck,
} from "@routeflow/types"; // type only: the api never value-imports the package (L-261)
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { configuredTaxRateFraction } from "../common/tax-rate";
import { unattendedPrincipal } from "../common/unattended-principal";
import {
  INVOICE_EDIT_MOVES_STOCK_KEY,
  isInvoiceLed,
  type InvoiceLedConfig,
} from "../invoices/invoice-led";
import { isNsfLine } from "../invoices/nsf-line";
import {
  LINE_NAME_PRODUCT_SELECT,
  orderLineInvoiceDescription,
  type LooseLineProduct,
} from "../invoices/invoice-line-name";
import { uncarriedFigures, type UncarriedFigure } from "../invoices/order-carriable";
import type { PrismaService } from "../prisma/prisma.service";
import { isRestrictionWarning } from "../selling-restrictions/restriction-warning";
import { draftInvoiceFirstSale, finalizeInvoiceFirstSale } from "../orders/invoice-first-sale";
import { loadLiveUnitsPerBoxByProduct } from "../orders/live-pack-map";
import type { OrdersService } from "../orders/orders.service";
import { isPartialBoxLine, recurringLineSplit } from "./recurring-line-split";
import {
  RUN_SEND_FAILED_ERROR,
  RUN_STATUS_FAILED,
  RUN_STATUS_SUCCESS,
} from "./recurring-invoices.service"; // (a cycle: the service calls runRecurringSale; these are read only when a run is recorded)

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

/** What a product line is judged against: its names (what an order line prints), its category and whether it is archived. */
export type SaleProductFacts = LooseLineProduct & {
  name: string;
  trackedCategoryId?: string | null;
  isActive?: boolean;
};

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

const firstLine = (
  lines: JudgedLine[],
  test: (l: JudgedLine, i: number) => boolean,
): JudgedLine | undefined => lines.find(test);
const onLine = (l: JudgedLine | undefined, withProduct = false): Hit | null =>
  l ? { line: l.line, ...(withProduct ? { productId: l.productId } : {}) } : null;

const at = (i: number): Hit | null => (i < 0 ? null : { line: i + 1 });
const productFacts = (ctx: RecurringSaleContext, l: JudgedLine) => ctx.products.get(l.productId);
/** Rule 2c on EVERY line (record: "every line has discount 0, the tenant rate"): the first line, product or custom, with `figure`. */
const anyLine = (ri: RecurringSaleTemplate, ctx: RecurringSaleContext, figure: UncarriedFigure) =>
  at(
    ri.items.findIndex((i) =>
      uncarriedFigures(
        { discount: i.discount, taxRate: i.taxRate },
        { discount: 0, taxRate: ctx.taxRate ?? i.taxRate },
      ).includes(figure),
    ),
  );

/**
 * THE ORDER IS THE RULE (decision 2026-12-07, rule 2: a, b, c, d, e, f, g); the first rule that hits names the shape. How the
 * run leaves comes first (auto-send), then what the template holds that a sale never takes (an NSF line, a regulated or
 * archived product), then what an order line cannot carry (a discount, the line's tax rate, its wording, a unit, a product
 * twice), then stock (a partial box) and last the deposit. A reason about a product's own facts also names `productId`; one about a figure typed on the
 * template line names only the line.
 */
const RULES: readonly Rule[] = [
  { code: "AUTO_SEND_OFF", hit: (ri) => (ri.autoSend ? null : {}) },
  {
    code: "NSF_LINE",
    hit: (ri) => at(ri.items.findIndex((i) => isNsfLine({ description: i.description }))),
  },
  {
    code: "REGULATED_PRODUCT",
    hit: (_ri, lines, ctx) =>
      onLine(
        firstLine(lines, (l) => !!productFacts(ctx, l)?.trackedCategoryId),
        true,
      ),
  },
  {
    code: "ARCHIVED_PRODUCT",
    hit: (_ri, lines, ctx) =>
      onLine(
        firstLine(lines, (l) => productFacts(ctx, l)?.isActive === false),
        true,
      ),
  },
  {
    code: "LINE_DISCOUNT",
    hit: (ri, _lines, ctx) => anyLine(ri, ctx, "discount"),
  },
  {
    code: "OWN_TAX_RATE",
    hit: (ri, _lines, ctx) => anyLine(ri, ctx, "tax rate"),
  },
  {
    code: "CUSTOM_WORDING",
    hit: (_ri, lines) =>
      onLine(
        firstLine(lines, (l) => l.figures.includes("description")),
        true,
      ),
  },
  { code: "UNIT_LINE", hit: (ri) => at(ri.items.findIndex((i) => !!i.unitLabel)) },
  {
    code: "DUPLICATE_PRODUCT", // a source line is per product (source-line.ts): the SECOND line is the one named
    hit: (_ri, lines) =>
      onLine(
        firstLine(lines, (l, i) => lines.findIndex((m) => m.productId === l.productId) < i),
        true,
      ),
  },
  {
    code: "PARTIAL_BOX",
    hit: (_ri, lines) =>
      onLine(
        firstLine(lines, (l) => isPartialBoxLine(l.item, l.pack)),
        true,
      ),
  },
  { code: "DEPOSIT", hit: (_ri, _lines, ctx) => (ctx.depositPercent != null ? {} : null) },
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
      select: { id: true, ...LINE_NAME_PRODUCT_SELECT, trackedCategoryId: true, isActive: true },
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

/** What the run needs (the service's own members; a missing order engine throws for a stock-taking sale, never a silent fallback). */
export interface RecurringSaleDeps {
  orders?: OrdersService;
  prisma: PrismaService;
  featureConfig?: InvoiceLedConfig;
  logger: Logger;
}

/** The record's key for a refused finalize, by the code the refusal carries (never its text, #1965). */
const refusalKey = (err: any): RecurringSaleRunKey => {
  const code = err?.response?.code;
  if (
    code === API_ERROR_CODES.CREDIT_LIMIT_EXCEEDED ||
    code === API_ERROR_CODES.CREDIT_LIMIT_REFUSED
  )
    return "RECURRING_SALE_CREDIT";
  if (code === API_ERROR_CODES.SELLING_RESTRICTED || isRestrictionWarning(err))
    return "RECURRING_SALE_RESTRICTED";
  return "RECURRING_SALE_FAILED";
};

/**
 * The sale the template's lines make (rule 5): a product line is `{ productId, qty[, boxes, pieces] }` with NO `unitPrice`
 * (a price on the line would run `decideTierOverride` first), its agreed price and live pack riding `sourceLines` (a pack of 1
 * or none sends `unitsPerBox` null); every other line is an unlisted line. MANUAL: the price a person with price rights
 * authored on the template, so a later edit of the draft never re-quotes it. Header discount, shipping and terms go to
 * their own fields; no date is sent, so the issue day is the tenant's today on both paths.
 */
function saleDraft(ri: any, ctx: RecurringSaleContext, key: string, ack: RestrictionAck = {}) {
  const priced = ri.items.filter((i: any) => i.productId);
  return {
    dto: {
      customerId: ri.customerId,
      items: ri.items.map((item: any) =>
        item.productId
          ? {
              productId: item.productId,
              qty: Number(item.qty),
              ...recurringLineSplit(item, ctx.packs.get(item.productId)),
            }
          : { name: item.description, qty: Number(item.qty), unitPrice: Number(item.unitPrice) },
      ),
      discountAmount: Number(ri.discount),
      shippingFee: Number(ri.shippingFee),
      terms: ri.terms ?? undefined,
      idempotencyKey: key,
      deliveredNow: false, // the finalize delivers; a draft is never delivered on the spot
      ...ack,
    },
    internal: {
      sourceLines: Object.fromEntries(
        priced.map((item: any) => {
          const pack = ctx.packs.get(item.productId) ?? 0;
          return [
            item.productId,
            {
              unitsPerBox: pack > 1 ? pack : null,
              unitPrice: Number(item.unitPrice),
              priceType: "MANUAL" as const,
              originalPrice: null,
              overrideReason: null,
              overriddenBy: null,
            },
          ];
        }),
      ),
      priceEditAllowed: true, // nobody types a price here, so no denied-groups read runs
      invoiceNotes: ri.notes ?? null, // always set: the template's notes, never "Order #N" (rule 6)
      plainTerms: true as const, // the run's invoice stores exactly today's terms: no default due date or "Net 30" label
    },
  };
}

/**
 * W-2553: the run reads the switch from the database, never through `isInvoiceLed`: that read is cached and answers
 * "off" when it fails, so the run would bill on today's plain path, which takes no stock. No row or "off" is that path,
 * "on" is a sale; a failed read or any other value throws (before any write, so the caller gives the cycle back).
 */
async function runsAsSale(prisma: PrismaService, tenantId: string): Promise<boolean> {
  const row = await prisma.tenantFeatureConfig.findUnique({
    where: { tenantId_featureKey: { tenantId, featureKey: INVOICE_EDIT_MOVES_STOCK_KEY } },
    select: { mode: true },
  });
  if (!row || row.mode === "off") return false;
  if (row.mode === "on") return true;
  throw new Error(`Unknown invoice switch value "${row.mode}"`);
}

/**
 * IF-1S.R PR 3 (decision 2026-12-07, rules 1-9): the recurring run as an invoice-first SALE. Returns null when this template
 * keeps today's path (the tenant is not invoice-led, or `recurringSaleShape` says it takes no stock); nothing is written then.
 * Otherwise: draft (order + invoice, no stock), link the template, finalize (stock at the promote, delivered now, ONE email).
 * Called after the claim, inside the caller's try: a throw BEFORE any order gives the cycle back (REG-B106). From the first
 * write on, the cycle is SPENT when an order exists under this claim's key (one read, rule 4), and this function records the
 * outcome itself and never throws: a give-back there would bill the cycle twice.
 */
export async function runRecurringSale(
  d: RecurringSaleDeps,
  ri: any,
  claimedAt: Date,
  run?: { actor: JwtPayload; ack?: RestrictionAck },
): Promise<{ invoice: any } | null> {
  const tenantId = d.prisma.getTenantId();
  if (!tenantId || !(await runsAsSale(d.prisma, tenantId))) return null;
  const ctx = (await loadRecurringSaleContexts(d.prisma, [ri]))(ri.customerId);
  if (!recurringSaleShape(ri, ctx)?.takesStock) return null;
  // never bill a stock-taking template without the order engine: a throw here, before any write, gives the cycle back
  if (!d.orders)
    throw new Error(`Recurring invoice ${ri.id}: no order engine for a stock-taking sale`);
  const key = `recurring:${ri.id}:${claimedAt.getTime()}`; // the claim's own instant: it never repeats (staff can reset nextRunAt)
  const user = run?.actor ?? unattendedPrincipal(tenantId);
  const db = d.prisma.forTenant();
  const record = (lastError: string | null) =>
    db.recurringInvoice
      .update({
        where: { id: ri.id },
        data: {
          lastRunStatus: lastError === null ? RUN_STATUS_SUCCESS : RUN_STATUS_FAILED,
          lastError: lastError?.slice(0, 500) ?? null,
        },
      })
      .catch((e: any) =>
        d.logger.error(
          `Recurring invoice ${ri.id}: the sale outcome could not be recorded (${e?.message ?? e})`,
        ),
      );
  const { dto, internal } = saleDraft(ri, ctx, key, run?.ack);
  let invoice: any = null;
  try {
    invoice = await draftInvoiceFirstSale(d.orders, dto, user, internal);
    await db.invoice.update({ where: { id: invoice.id }, data: { recurringInvoiceId: ri.id } });
    await finalizeInvoiceFirstSale(d.orders, user, key, run?.ack, {
      email: true, // R5: sendEmail in place of sendSale
      oversellSource: run ? undefined : "template_cron", // Q2: billing never pauses; "Run now" stays a staff promote
    });
    await record(null);
    return { invoice }; // W-2594: the invoice, never the email send's receipt: "Run now" answers with what it made
  } catch (err: any) {
    const order = await db.order.findFirst({
      where: { idempotencyKey: key },
      select: { id: true, status: true },
    });
    if (!order) throw err; // nothing was written: today's give-back
    // spent. Which step failed is known by where it stopped, not by the error's shape
    const reason = err?.response?.code ?? err?.message ?? "unknown error";
    d.logger.warn(
      `Recurring invoice ${ri.id}: sale ${key} stopped after the order was saved (${reason})`,
    );
    await record(
      !invoice
        ? "RECURRING_SALE_DRAFT_KEPT"
        : order.status === "DELIVERED"
          ? `${RUN_SEND_FAILED_ERROR} (invoice ${invoice.id}): ${reason}` // B1251: delivered, billed, not emailed
          : refusalKey(err),
    );
    return { invoice };
  }
}
