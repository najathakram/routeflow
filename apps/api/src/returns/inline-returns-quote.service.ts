/**
 * Returns Inside Order Creation — PR-1b: `POST /returns/inline/quote`.
 *
 * Resolves the matching set (§3.1: this customer's invoiced sales within the sold
 * window, REAL_INVOICE_STATUSES ∪ non-VOID DRAFT of a DELIVERED/PARTIALLY_DELIVERED
 * order), the PR-1a prior-returned-pieces reader, and tier/CustomerPrice pricing —
 * then hands everything to the pure `inline-returns-pricing.ts` engine. Read-only:
 * nothing here writes a Return/ReturnItem row (that's PR-1c/1d's capture path).
 */
import { billedAtSoldSize } from "../products/billed-at-sold-size";
import { ownPacksOf, packSizeOf } from "../products/pack-history";
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Optional,
  NotFoundException,
} from "@nestjs/common";
import {
  InvoiceStatus,
  type Prisma,
  OrderStatus,
  RouteRunStatus,
  RouteRunStopStatus,
  UserRole,
} from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { SystemConfigService } from "../system-config/system-config.service";
import { EntitlementsService } from "../billing/entitlements.service";
import { customerPricing } from "../orders/units-prices-v2";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { priceEditAllowedFor } from "../auth/permissions/price-edit";
import { ACCRUAL_REVENUE_STATUSES, REAL_INVOICE_STATUSES } from "../common/invoiced-sales";
import { FeatureConfigService } from "../billing/feature-config.service";
import { quoteExcludedInvoiceIds } from "../invoices/order-edit-revert-set";
import { currentTaxRate } from "../common/tax-rate";
import { finiteStoredLevy } from "../common/money-invariants.util";
import {
  getTierPrice,
  isWholeCents,
  packFromOwnSplit,
  refundableInvoiceOf,
  refundableLineShare,
  roundMoney,
} from "@routeflow/pricing";
import {
  billedPiecesReturned,
  returnedPiecesByProduct,
  type ReturnedCount,
} from "./returns-pieces.util";
import { DEAD_RETURN_STATUSES } from "./return-statuses";
import { takesNeverBilledFirst, unbilledFirst } from "./never-billed-split";
import { packCleared } from "./returns-restock-pieces";
import {
  boxIntrosIn,
  introsAfterLine,
  packFactor,
  packIntrosOf,
  type PackIntroRow,
} from "../products/pack-intro-undo";
import {
  frozenPiecesByProduct,
  readNeverBilledGap,
  takeNeverBilledPieces,
  type NeverBilledGap,
} from "./never-billed-gap";
import { NO_RESTOCK_REASONS } from "./returns.service";
import {
  lineTakeRefusal,
  loadLineCredits,
  loadOrderPool,
  orderWideCredits,
  toHeadroomLine,
  type HeadroomLine,
} from "../credit-notes/line-credit-headroom";
import {
  allocateReturnedPieces,
  applyCreditOverride,
  lastPaidCapOf,
  noteChunkTaken,
  priceMatchedChunk,
  priceUnreferencedChunk,
  returnLinesBySize,
  totalChunks,
  type AllocatedChunk,
  type CandidateInvoiceLine,
  type CreditOverride,
  type LastSale,
  type PricedChunk,
  type QuoteBreakdown,
  type RemainingSupply,
  type TakenAmounts,
} from "./inline-returns-pricing";
import type { QuoteInlineReturnDto, QuoteInlineReturnItemDto } from "./dto/quote-inline-return.dto";
import { API_ERROR_CODES } from "../common/api-error-codes";
import type { InlineReturnInvoiceLine } from "@routeflow/types";
import {
  canRefundRole,
  loadSourceInvoicesState,
  lockRefundOrders,
  sourcesAreRefundable,
} from "./inline-return-refund";
import { assertWalkInCoveredBySale, resolveSourceSale } from "./inline-returns-source-sale";

/** PR-1..3 ship fixed defaults (design.md §8) — config reading comes after
 * feature-grants PR-3a's EntitlementsService wiring. */
export const DEFAULT_SOLD_WINDOW_DAYS = 90;

const DELIVERED_ORDER_STATUSES = [OrderStatus.DELIVERED, OrderStatus.PARTIALLY_DELIVERED];

/** #2695 (SA-557): the 400 codes of a per-line credit price override. */
export const RETURN_CREDIT_OVERRIDE_ERROR_CODES = {
  /** A caller other than OPERATOR/TENANT_ADMIN sent an override field — refused, never dropped. */
  FORBIDDEN: "RETURN_CREDIT_OVERRIDE_FORBIDDEN",
  /** A price without a reason (or a reason without a price), or an unusable value. */
  INVALID: "RETURN_CREDIT_OVERRIDE_INVALID",
  /** Above the engine's default per-selling-unit price for a chunk: overrides only LOWER a credit. */
  OVER_CAP: "RETURN_CREDIT_OVER_CAP",
} as const;

const CREDIT_OVERRIDE_ROLES: ReadonlySet<string> = new Set([
  UserRole.OPERATOR,
  UserRole.TENANT_ADMIN,
]);

/**
 * #2695: each request item's validated override (undefined = none), keyed by the item. Runs
 * before any read, on the quote and the capture alike (both reach `priceInlineReturn`), so the two
 * can never price different chunks. `undefined` is "not sent"; any other value (null included) is
 * a field the caller sent.
 *
 * SA-1034: the PRICE half reads the one price-edit capability (`priceEditAllowed`, from `priceEditAllowedFor`), the
 * same right as a typed sale price; the status and code stay the 400 RETURN_CREDIT_OVERRIDE_FORBIDDEN clients map. The
 * "already returned" confirmation reason is not a price and keeps its role set.
 */
export function creditOverridesOf(
  items: readonly QuoteInlineReturnItemDto[],
  user: JwtPayload,
  priceEditAllowed: boolean,
): Map<QuoteInlineReturnItemDto, CreditOverride> {
  const out = new Map<QuoteInlineReturnItemDto, CreditOverride>();
  for (const item of items) {
    const price = item.creditUnitPrice;
    const rawReason = item.overrideReason;
    // B961: the "already returned" confirmation reason is staff-only too (a driver's capture is HELD, never confirmed).
    if (item.alreadyReturnedReason !== undefined && !CREDIT_OVERRIDE_ROLES.has(user.role)) {
      throw new BadRequestException({
        code: RETURN_CREDIT_OVERRIDE_ERROR_CODES.FORBIDDEN,
        message: "Only office staff can confirm a return of goods already returned or credited.",
      });
    }
    if (price === undefined && rawReason === undefined) continue;
    if (!priceEditAllowed) {
      throw new BadRequestException({
        code: RETURN_CREDIT_OVERRIDE_ERROR_CODES.FORBIDDEN,
        message: "Only office staff can override a return's credit price.",
      });
    }
    const reason = typeof rawReason === "string" ? rawReason.trim() : "";
    if (
      typeof price !== "number" ||
      price < 0 ||
      // SA-557c: the one shared cents predicate (finite + roundMoney-exact), never a hand-rolled cents multiply.
      !isWholeCents(price)
    ) {
      throw new BadRequestException({
        code: RETURN_CREDIT_OVERRIDE_ERROR_CODES.INVALID,
        message: "A credit price override needs a price of $0.00 or more, in cents.",
      });
    }
    if (reason.length === 0 || reason.length > 200) {
      throw new BadRequestException({
        code: RETURN_CREDIT_OVERRIDE_ERROR_CODES.INVALID,
        message: "A credit price override needs a reason (up to 200 characters).",
      });
    }
    out.set(item, { unitPrice: price, reason, overriddenBy: user.sub });
  }
  return out;
}

/** What the cap on goods past the sale reads of an invoice (`lastPaidCapOf`). */
const LAST_SALE_BILL = {
  taxAmount: true,
  discount: true,
  items: {
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: {
      id: true,
      productId: true,
      boxes: true,
      unitsPerBox: true,
      systemKind: true,
      description: true,
      qty: true,
      subtotal: true,
      taxRate: true,
      categoryTaxAmount: true,
      orderItem: {
        select: {
          productId: true,
          createdAt: true,
          boxes: true,
          pieces: true,
          unitsPerBox: true,
          unitLabel: true,
        },
      },
    },
  },
} satisfies Prisma.InvoiceSelect;

@Injectable()
export class InlineReturnsQuoteService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly systemConfig: SystemConfigService,
    // S19: the customer layer (flag.units_prices_v2) prices an unreferenced return like the sale; absent = master's tier.
    @Optional() private readonly entitlements?: EntitlementsService,
    // SA-1060 A-4: reads the business's billing moment, so the quote knows whether an edited order is with the carrier.
    @Optional() private readonly featureConfig?: FeatureConfigService,
  ) {}

  async quote(
    dto: QuoteInlineReturnDto,
    user: JwtPayload,
    // B1660 PR-3a: the Credit memo door asks for the five form fields; the gated order-entry and driver quote does not, so it pays no extra reads.
    opts: { memoFields?: boolean } = {},
  ): Promise<
    QuoteBreakdown & {
      productBreakdown: Record<string, QuoteBreakdown>;
      canRefund: boolean;
      paidInFull: boolean;
      paidMethods: string[];
      paidWithStoreCredit: boolean;
      customerIsWalkIn: boolean;
      carryingOrderId?: string | null;
      noProductsReason?: "NO_SALES" | "ORDERLESS_INVOICES" | null;
      invoiceLines?: InlineReturnInvoiceLine[];
    }
  > {
    const db = this.prisma.forTenant();
    // SA-1060 A-4 (M1): on an order edit the screen prices the same post-revert matching set the edit's dry run and capture do.
    // `priceInlineReturn` resolves `editingOrderId` itself, after its buyer and driver checks (check order: those run first).
    const priced = await this.priceInlineReturn(dto, user, db, {
      editingOrderId: dto.editingOrderId,
    });
    // SA-727 (additive): what the counter dialog needs to offer a cash/card/check refund. Read-only and unlocked: a hint
    // only; POST /returns/inline/:id/refund re-checks everything under its locks.
    const [customer, source] = await Promise.all([
      db.customer.findFirst({
        where: { id: dto.customerId, deletedAt: null },
        select: { isWalkIn: true },
      }),
      loadSourceInvoicesState(
        db,
        priced.chunks.map((c) => c.sourceInvoiceItemId),
      ),
    ]);
    return {
      ...priced,
      ...(opts.memoFields ? await this.memoFields(db, dto, priced) : {}),
      // F4/F5: paid in full AND none of it paid with store credit (store credit is never turned into cash) AND worth money
      canRefund: canRefundRole(user.role) && sourcesAreRefundable(source) && priced.total > 0.001,
      paidInFull: source.paidInFull,
      paidMethods: source.paidMethods,
      paidWithStoreCredit: source.paidWithStoreCredit,
      customerIsWalkIn: customer?.isWalkIn === true,
    };
  }

  /**
   * B1660 PR-3a: what the Credit memo form needs, additive (no price, tax or matching rule changes here). Per chunk: the source
   * invoice's number, `leftToCredit` (pieces, from the capture's own per-line counter: the whole invoice's lines read like
   * `assertWithinLineHeadroom` does, then `loadLineCredits` + `lineTakeRefusal`) and the capture's restock default. Top level:
   * the order a capture can carry the memo on (the first matched sale's order, else the customer's newest order that is not
   * cancelled: the capture's own carrying-order checks), and, when there is none, why.
   */
  private async memoFields(
    db: any,
    dto: QuoteInlineReturnDto,
    priced: QuoteBreakdown & { productBreakdown: Record<string, QuoteBreakdown> },
  ) {
    const all = [priced, ...Object.values(priced.productBreakdown)].flatMap((b) => b.chunks);
    const itemIds = [...new Set(all.map((c) => c.sourceInvoiceItemId).filter(Boolean))];
    const src: Array<{ id: string; invoiceId: string; invoice: { invoiceNumber: string } }> =
      itemIds.length === 0
        ? []
        : await db.invoiceItem.findMany({
            where: { id: { in: itemIds } },
            select: { id: true, invoiceId: true, invoice: { select: { invoiceNumber: true } } },
          });
    const left = new Map<string, number>();
    // PR-3c A2: when an invoice is named, the SAME read below also covers that order's non-void invoices, fully credited lines
    // included, so the form can list each line's "up to N" from the one counter (no second sum, L-425).
    const orderInvoices: Array<{ id: string; invoiceNumber: string }> = dto.sourceOrderId
      ? await db.invoice.findMany({
          where: { orderId: dto.sourceOrderId, status: { not: InvoiceStatus.VOID } },
          select: { id: true, invoiceNumber: true },
          orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        })
      : [];
    const linesOf = new Map<string, HeadroomLine[]>();
    for (const invoiceId of new Set([
      ...src.map((r) => r.invoiceId),
      ...orderInvoices.map((i) => i.id),
    ])) {
      const rows: any[] = await db.invoiceItem.findMany({
        where: { invoiceId },
        select: {
          id: true,
          orderItemId: true,
          productId: true,
          subtotal: true,
          qty: true,
          boxes: true,
          unitsPerBox: true,
          pieces: true,
          product: { select: { unitsPerBox: true } },
        },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      });
      await billedAtSoldSize(db, rows);
      const lines = rows.map(toHeadroomLine);
      linesOf.set(invoiceId, lines);
      const own = await loadLineCredits(db, invoiceId, lines);
      const credited = await orderWideCredits(db, invoiceId, own);
      for (const line of lines) {
        // The capture's own helper, read for BOTH halves: qty room, and (a line that has money) the money room it also binds on.
        // A line whose money is used up takes nothing, whatever qty it has left (SA 02:12Z, L-425). No price math here.
        const probe = lineTakeRefusal(line, credited, { qty: Infinity, amount: 0 });
        const moneyUsedUp = line.subtotal > 0 && (probe?.remainingAmount ?? 0) <= 0;
        const room = moneyUsedUp ? 0 : (probe?.remainingQty ?? 0);
        left.set(line.id, Math.round(room * (line.piecesPerQty ?? 1) * 1000) / 1000);
      }
    }
    const numberOf = new Map(src.map((r) => [r.id, r.invoice.invoiceNumber]));
    const enrich = (c: PricedChunk): PricedChunk => {
      const reason = dto.items.find((i) => i.productId === c.productId)?.reason ?? dto.reason;
      return {
        ...c,
        sourceInvoiceNumber: (c.sourceInvoiceItemId && numberOf.get(c.sourceInvoiceItemId)) || null,
        leftToCredit: c.sourceInvoiceItemId ? (left.get(c.sourceInvoiceItemId) ?? null) : null,
        restockDefault: !c.neverSold && !NO_RESTOCK_REASONS.has(reason ?? "EXCESS_ORDER"),
      };
    };
    const live = { customerId: dto.customerId, status: { not: OrderStatus.CANCELLED } };
    const first = priced.chunks.find((c) => c.sourceOrderId)?.sourceOrderId;
    const carrying =
      (first &&
        (await db.order.findFirst({ where: { ...live, id: first }, select: { id: true } }))) ||
      (await db.order.findFirst({
        where: live,
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        select: { id: true },
      }));
    const carryingOrderId: string | null = carrying?.id ?? null;
    const hasInvoices =
      !carryingOrderId &&
      (await db.invoice.count({
        // only invoices with no order behind them: a customer whose orders are all cancelled is not "orderless"
        where: {
          customerId: dto.customerId,
          orderId: null,
          status: { not: InvoiceStatus.VOID },
        },
      })) > 0;
    return {
      chunks: priced.chunks.map(enrich),
      productBreakdown: Object.fromEntries(
        Object.entries(priced.productBreakdown).map(([k, b]) => [
          k,
          { ...b, chunks: b.chunks.map(enrich) },
        ]),
      ),
      carryingOrderId,
      noProductsReason: carryingOrderId
        ? null
        : hasInvoices
          ? ("ORDERLESS_INVOICES" as const)
          : ("NO_SALES" as const),
      ...(dto.sourceOrderId
        ? {
            invoiceLines: orderInvoices.flatMap((inv) =>
              (linesOf.get(inv.id) ?? []).map((l) => ({
                invoiceItemId: l.id,
                invoiceNumber: inv.invoiceNumber,
                productId: l.productId,
                leftToCredit: left.get(l.id) ?? 0,
              })),
            ),
          }
        : {}),
    };
  }

  /**
   * The pricing engine itself — shared by the read-only `quote()` above (tenant-scoped,
   * no lock) and `InlineReturnsService.capture()` (PR-1c), which calls this with its OWN
   * capture transaction's `tx` client so pricing reads the exact same locked snapshot the
   * write then commits against (design.md §5's lock order: this must run AFTER the
   * carrying/source `Order FOR UPDATE`s, never before — a pre-lock price could be stale by
   * the time capture writes it). `db` is deliberately typed loosely (`any`) so a plain `tx`
   * client (no `forTenant()` extension) is a valid caller too.
   */
  async priceInlineReturn(
    dto: QuoteInlineReturnDto,
    user: JwtPayload,
    db: any,
    // #2178: invoices to leave out of the matching set — the order-edit preflight passes the ones
    // the edit's revert is about to turn into DRAFTs of an undelivered order (which §3.1 excludes).
    // SA-740: `defaultSourceOrderId` is the capture's carrying order, the source a WALK-IN return defaults to.
    // SA-1060 A-4: `editingOrderId` (the quote's order edit) is resolved into the invoices to leave out AFTER the buyer and driver
    // checks below, so those refusals never depend on it; an explicit `excludeInvoiceIds` wins and nothing is read.
    // F8: `lockGapOrders` (the capture only) names the Order rows the capture already holds (its ONE id-sorted lock over the
    // carrying, pinned and gap orders, `gapOrderIdsForCapture`); a gap order outside that set (a sale invoiced in between) is
    // locked before its gap is read, so a capture and a truck receive (which holds that row) cannot both take one gap. The quote
    // and the dry runs read unlocked.
    opts: {
      excludeInvoiceIds?: readonly string[];
      defaultSourceOrderId?: string | null;
      editingOrderId?: string;
      lockGapOrders?: readonly string[];
    } = {},
  ): Promise<QuoteBreakdown & { productBreakdown: Record<string, QuoteBreakdown> }> {
    // Q5/§7: buyers keep the post-delivery request flow — never captured at order-entry
    // time. `@Roles` on the controller already excludes CUSTOMER, but this is the money-
    // writing-adjacent quote path, so it's refused explicitly here too (defense in depth —
    // matches the house convention of never trusting a decorator alone for a money surface).
    if (user.role === UserRole.CUSTOMER) {
      throw new ForbiddenException("Buyers cannot capture returns at order entry");
    }
    // #2695: a driver's override is a 400 before any read; staff overrides are validated here too.
    const priceEditAllowed = await priceEditAllowedFor(
      this.prisma,
      user,
      "InlineReturnsQuoteService.priceInlineReturn",
    );
    const overrides = creditOverridesOf(dto.items, user, priceEditAllowed);

    // M8 scoping (§7): a DRIVER may only quote for the customer of a stop on their
    // OWN currently-IN_PROGRESS run — mirrors orders.service.ts's B309 driver-
    // isolation guard for the exact same "own run, own stop" invariant. Runs BEFORE
    // any other read so a scoping failure never leaks whether the customer/invoices
    // even exist.
    if (user.role === UserRole.DRIVER) {
      if (!dto.routeRunStopId) {
        throw new ForbiddenException("routeRunStopId is required for a driver quote");
      }
      const driver = await db.driver.findFirst({ where: { userId: user.sub } });
      const stop = await db.routeRunStop.findFirst({
        where: { id: dto.routeRunStopId },
        select: { id: true, routeRunId: true, customerId: true, status: true },
      });
      if (!stop) throw new ForbiddenException("Stop not found");
      if (stop.customerId !== dto.customerId) {
        throw new ForbiddenException("Stop does not belong to this customer");
      }
      // B309 parity (orders.service.ts:2035-2036): a completed/skipped stop is no longer an
      // active part of the run — a return can't be captured "at" a stop the driver has
      // already left.
      if (
        stop.status === RouteRunStopStatus.COMPLETED ||
        stop.status === RouteRunStopStatus.SKIPPED
      ) {
        throw new ForbiddenException("Stop is already completed or skipped");
      }
      const run = await db.routeRun.findFirst({
        where: { id: stop.routeRunId },
        select: { id: true, driverId: true, status: true },
      });
      if (!driver || !run || run.driverId !== driver.id) {
        throw new ForbiddenException("You do not have access to this route run");
      }
      if (run.status !== RouteRunStatus.IN_PROGRESS) {
        throw new ForbiddenException("Route run is not in progress");
      }
    }

    // findFirst (not findUnique) — the tenant-scoping extension injects `where.tenantId` into
    // findFirst/findMany, but a findUnique keyed purely on `id` bypasses that post-filter
    // entirely, so a foreign-tenant customerId would otherwise resolve. deletedAt: null also
    // refuses a soft-deleted (removed) customer, matching the B131 removed-customer convention
    // used elsewhere (orders.service.ts).
    const customer = await db.customer.findFirst({
      where: { id: dto.customerId, deletedAt: null },
      select: { id: true, pricingTier: true, isTaxExempt: true, isWalkIn: true },
    });
    if (!customer) throw new NotFoundException("Customer not found");

    const excludeInvoiceIds: readonly string[] =
      opts.excludeInvoiceIds ??
      (opts.editingOrderId
        ? await quoteExcludedInvoiceIds(db, dto.customerId, opts.editingOrderId, this.featureConfig)
        : []);

    // SA-740 (row 190): the walk-in is decided HERE from the row, never from the client. A walk-in names its source sale
    // (the quote requires it; the capture defaults to the carrying order); a named customer is pinned only if they send one.
    const walkIn = customer.isWalkIn === true;
    const sourceOrderId = await resolveSourceSale(db, {
      customerId: dto.customerId,
      isWalkIn: walkIn,
      requested: dto.sourceOrderId,
      defaultSourceOrderId: opts.defaultSourceOrderId,
    });

    const productIds = [...new Set(dto.items.map((i) => i.productId))];

    // products must resolve BEFORE the matching set: fetchMatchingSet needs each
    // product's own unitsPerBox to fall back on when an invoice line's own unitsPerBox
    // snapshot is null (DRAFT invoices store boxed lines with unitsPerBox: null —
    // invoices.service.ts's `update()`), matching the orders fallback convention at
    // invoices.service.ts:427-428.
    const [customerPrices, products] = (await Promise.all([
      db.customerPrice.findMany({
        where: { customerId: dto.customerId, productId: { in: productIds } },
        select: { productId: true, pricingTier: true, orderUnitRef: true },
      }),
      db.product.findMany({
        where: { id: { in: productIds } },
        select: {
          id: true,
          name: true,
          pricePerUnit: true,
          priceTier2: true,
          priceTier3: true,
          priceTier4: true,
          priceTier5: true,
          unitsPerBox: true,
          unit: true,
          packLabel: true,
          baseUnitLabel: true,
          orderUnitRef: true,
          packAuto: true,
        },
      }),
      // `db` is typed loosely (`any` — see priceInlineReturn's doc comment) so a plain `tx`
      // client is a valid caller too; that makes both findMany calls resolve to `any` at
      // this call's type-check, but a Promise.all over TWO `any`s can still infer `unknown`
      // element types depending on the caller's own inference context — cast explicitly so
      // `products`/`customerPrices` are never anything narrower than `any[]` below.
    ])) as [any[], any[]];

    const productMap = new Map(products.map((p) => [p.id, p]));
    const productUpbMap = new Map(products.map((p) => [p.id, p.unitsPerBox]));
    // F8: every order whose invoice the matching read saw (newest first), a product line or not: a sale that delivered the
    // product but dropped it from the bill still holds its never-billed pieces (B1531)
    const seenOrderIds: string[] = [];
    const matchingSet = await this.fetchMatchingSet(db, dto.customerId, productIds, productUpbMap, {
      excludeInvoiceIds,
      sourceOrderId,
      withPriorCredits: true, // B905: the pricing set telescopes over what each line already had credited
      seenOrderIds,
    });
    const gapOrderIds = [...new Set([...seenOrderIds, ...(sourceOrderId ? [sourceOrderId] : [])])];

    // S19: flag.units_prices_v2 only: the customer layer (null otherwise: master's tier below, byte for byte).
    const pc = await customerPricing(
      { prisma: this.prisma, entitlements: this.entitlements },
      dto.customerId,
      productIds,
      customer,
      customerPrices,
      db,
    );
    const tierByProduct = new Map(
      customerPrices
        .filter((cp) => cp.pricingTier != null)
        .map((cp) => [cp.productId, cp.pricingTier as number]),
    );

    // Sold PIECES per (sourceOrderId, productId) — from the SAME matching-set lines the
    // allocation itself draws from, never a live re-price. Pools on `piecesQty`, never `qty`
    // (a selling-unit line's `qty` is boxes, not pieces — pooling on it undercounts supply by
    // a factor of unitsPerBox and silently caps a boxed return short).
    const soldByOrderProduct = new Map<string, number>();
    for (const line of matchingSet) {
      const key = `${line.sourceOrderId}::${line.productId}`;
      soldByOrderProduct.set(key, (soldByOrderProduct.get(key) ?? 0) + line.piecesQty);
    }

    // PR-1a's shared prior-returned reader is keyed per source order — call it once
    // per distinct order in the matching set and merge.
    const distinctOrderIds = [...new Set(matchingSet.map((l) => l.sourceOrderId))];
    const returnedCounts = new Map<string, ReturnedCount[]>(distinctOrderIds.map((id) => [id, []]));
    const priorReturnedByOrder = await Promise.all(
      distinctOrderIds.map(async (orderId) => ({
        orderId,
        byProduct: await returnedPiecesByProduct(
          db as any,
          orderId,
          undefined,
          returnedCounts.get(orderId),
        ),
      })),
    );
    const priorReturnedMap = new Map(priorReturnedByOrder.map((r) => [r.orderId, r.byProduct]));
    // W-3008: earlier returns in the bill's own pieces (`billedPiecesReturned`), per order and product, and per line (a line
    // billed twice can't tell which row gave)
    const billedReturned = new Map<string, number>();
    for (const [orderId, counts] of returnedCounts)
      for (const c of counts) {
        const mine = matchingSet.filter(
          (l) => l.sourceOrderId === orderId && l.productId === c.productId,
        );
        const rows = c.lineId ? mine.filter((l) => l.sourceOrderItemId === c.lineId) : mine;
        const pieces = billedPiecesReturned(c, rows);
        const key = `${orderId}::${c.productId}`;
        billedReturned.set(key, (billedReturned.get(key) ?? 0) + pieces);
        if (c.lineId && rows.length === 1)
          rows[0].returnedPieces = (rows[0].returnedPieces ?? 0) + pieces;
      }

    // W-3008: with several lines to choose from, what the save counts as credited on each (`creditedPieces`)
    for (const orderId of distinctOrderIds) {
      const mine = matchingSet.filter((l) => l.sourceOrderId === orderId);
      if (mine.length === new Set(mine.map((l) => l.productId)).size) continue;
      const pool = await loadOrderPool(db, orderId);
      for (const l of mine) {
        const per = pool.lines.find((p) => p.id === l.sourceInvoiceItemId)?.piecesPerQty ?? 1;
        const pieces = (pool.credited.get(l.sourceInvoiceItemId)?.qty ?? 0) * per;
        l.creditedPieces = per > 1 ? Math.round(pieces) : pieces; // a part of a box is stored to 3 decimals
      }
    }

    // F8: each source order's never-billed gap, read once per quote (cached). On a capture no gap is read or taken outside its
    // order's row lock: the capture's own sorted lock holds the expected set; one outside it is locked here first.
    const lockedForGap = opts.lockGapOrders ? new Set(opts.lockGapOrders) : null;
    const gapCache = new Map<string, Promise<NeverBilledGap>>();
    const gapOf = (orderId: string): Promise<NeverBilledGap> => {
      let g = gapCache.get(orderId);
      if (!g) {
        g = (async () => {
          if (lockedForGap && !lockedForGap.has(orderId)) {
            await lockRefundOrders(db, this.prisma.getTenantId(), [orderId]);
            lockedForGap.add(orderId);
          }
          return readNeverBilledGap(db, orderId);
        })();
        gapCache.set(orderId, g);
      }
      return g;
    };
    // L-427: the billed supply leaves out what earlier returns froze as never billed (their pieces were never on the bill).
    // One read finds the orders that have any; only those read their gap.
    const frozenOrders = await this.ordersWithFrozenNeverBilled(db, distinctOrderIds);
    const priorNeverBilled = new Map<string, Map<string, number>>();
    for (const orderId of frozenOrders) {
      const gap = await gapOf(orderId);
      priorNeverBilled.set(orderId, frozenPiecesByProduct(gap));
      // W-3157: a truck return's never-billed pieces used up none of the billed line it names
      for (const f of gap.standardFrozen) {
        const rows = matchingSet.filter(
          (l) => l.sourceOrderId === orderId && l.sourceOrderItemId === f.sourceOrderItemId,
        );
        if (rows.length === 1)
          rows[0].returnedPieces = Math.max(0, (rows[0].returnedPieces ?? 0) - (f.pieces ?? 0));
      }
    }

    const remainingByKey: RemainingSupply[] = [];
    for (const [key, sold] of soldByOrderProduct) {
      const [sourceOrderId, productId] = key.split("::");
      // An unclassifiable prior refuses THIS product's line below; the supply entry is inert.
      const priorBilled = Math.max(
        0,
        (billedReturned.get(key) ?? 0) - (priorNeverBilled.get(sourceOrderId)?.get(productId) ?? 0),
      );
      remainingByKey.push({
        sourceOrderId,
        productId,
        remainingPieces: Math.max(0, sold - priorBilled),
      });
    }
    // F8 + SA-1328 (widened): a driver's inline return takes never-billed pieces first; every other role is billed first.
    const neverBilledFirst = takesNeverBilledFirst({ kind: "INLINE", capturedRole: user.role });

    const productBreakdown: Record<string, QuoteBreakdown> = {};
    const allChunks: PricedChunk[] = [];

    // PR-1b deferred item / m-7 sibling: §3.2 cases 2/3 price an unreferenced chunk's tax at
    // the tenant's CURRENT rate — the same reader orders.service.ts's getTaxRate() uses, via
    // common/tax-rate.ts's shared currentTaxRate() (never a hand-rolled 0, and never the
    // matched-chunk SNAPSHOT rate, which stays m-7's `line.taxRate` verbatim). Read once per
    // quote — it does not vary per item — never inside the per-item loop below.
    const tenantTaxRate = await currentTaxRate(this.systemConfig);

    // B961 (SA-071h): the in-window candidate lines of this product carry prior returns (priorReturnedMap) or non-refund credits.
    const windowHasPriorReturns = async (productId: string): Promise<boolean> => {
      const lines = matchingSet.filter((l) => l.productId === productId);
      if (lines.length === 0) return false;
      for (const orderId of new Set(lines.map((l) => l.sourceOrderId))) {
        const prior = priorReturnedMap.get(orderId)?.[productId];
        if (prior && "pieces" in prior && prior.pieces > 0) return true;
      }
      return (await this.creditNotedPiecesOutsideReturns(db, lines)) > 0;
    };

    // B961 (SA-071f): Σ returned + Σ credit-noted pieces >= Σ sold pieces across ALL this customer's live invoices of the product.
    // Cached per product; an unclassifiable prior return counts as exhausted (fail toward staff review).
    const lifetimeCache = new Map<string, boolean>();
    const lifetimeExhausted = async (productId: string): Promise<boolean> => {
      const cached = lifetimeCache.get(productId);
      if (cached !== undefined) return cached;
      // ONE product-filtered read of the sold lines (null window = whole history; only invoices that HAVE the product)
      const lifeSet = await this.fetchMatchingSet(db, dto.customerId, [productId], productUpbMap, {
        soldWindowDays: null,
        excludeInvoiceIds,
      });
      const lines = lifeSet.filter((l) => l.productId === productId);
      const sold = lines.reduce((n, l) => n + l.piecesQty, 0);
      let exhausted = false;
      if (sold > 0) {
        const { returned, unknown } = await this.lifetimeReturned(
          db,
          lines,
          productId,
          priorReturnedMap,
        );
        const credited = unknown ? 0 : await this.creditNotedPiecesOutsideReturns(db, lines);
        exhausted = unknown || returned + credited >= sold - 0.001;
      }
      lifetimeCache.set(productId, exhausted);
      return exhausted;
    };

    // SA-1060 A-4 (MUST 5): the customer has NO live invoice line of this product in their whole history, so goods past what was
    // bought did not come from us. Its own read, NOT `fetchMatchingSet` (which keeps only invoices that have an order and is the
    // pricing pool): a sale on an invoice with no order (an estimate convert, an import, a manual invoice, a duplicate) is a sale.
    // Live = ACCRUAL_REVENUE_STATUSES (a written-off sale counts: the goods left and the tax was charged) plus a DRAFT of a delivered
    // order; a line needs qty > 0. Asked only for a product with a no-sale chunk, cached per product (one findFirst on the
    // product index, however many items name it).
    // W-1316: the same read now keeps the NEWEST live sale (invoice date desc) and its invoice, so an old sale's last paid price
    // can cap the credit; "never sold" is still exactly "no row". One read per product, cached, as before.
    const lastSaleCache = new Map<string, LastSale | null>();
    const lastSaleOf = async (productId: string): Promise<LastSale | null> => {
      const cached = lastSaleCache.get(productId);
      if (cached !== undefined) return cached;
      // Prisma drops an undefined `where` key: refuse here rather than read every customer's or every product's sales
      if (!dto.customerId || !productId)
        throw new Error("lastSaleOf needs a customer and a product");
      const excluded = excludeInvoiceIds;
      const live = {
        ...(excluded.length > 0 ? { id: { notIn: [...excluded] } } : {}),
        OR: [
          { status: ACCRUAL_REVENUE_STATUSES },
          { status: InvoiceStatus.DRAFT, order: { status: { in: DELIVERED_ORDER_STATUSES } } },
        ],
      };
      const sale = (await db.invoiceItem.findFirst({
        where: {
          productId,
          qty: { gt: 0 },
          invoice: { customerId: dto.customerId, ...live },
        },
        // SA-1244 A2: the INVOICE is chosen (date, created, id), then the pool takes every line of the product on it
        orderBy: [
          { invoice: { issueDate: "desc" } },
          { invoice: { createdAt: "desc" } },
          { invoice: { id: "desc" } },
        ],
        select: {
          id: true,
          invoice: {
            select: {
              ...LAST_SALE_BILL,
              order: { select: { invoices: { where: live, select: LAST_SALE_BILL } } },
            },
          },
        },
      })) as LastSale | null;
      const found = sale ?? null;
      lastSaleCache.set(productId, found);
      return found;
    };

    const askedByProduct = new Map<string, number>(); // in pieces, by the items so far
    for (const item of dto.items) {
      const product = productMap.get(item.productId);

      // SA-101(2)/B3/B765 interim guard, precision round SA-107/SA-108: resolve the pack
      // size from EVERY candidate line for this product, not just the newest
      // (`matchingSet.find(...)` picked the first — i.e. newest-invoice — match, silently
      // applying ITS pack size even when an older line, the one the operator was actually
      // shown, used a different one). A product whose candidate lines DISAGREE on a pack
      // size > 1 refuses outright rather than guess. This refusal set is a SUPERSET of the
      // pricing set below (it includes lines already exhausted or at 0 remaining pieces),
      // so the interim can over-refuse a line that pricing itself would never have touched
      // — the safe direction, accepted for this interim guard.
      // W-3008: only between sales; two sizes on ONE sale go line by line (returnLinesBySize).
      const {
        factor: resolvedUnitsPerBox,
        conflictingPacks,
        lines: linesBySize,
        pieces: requestedPieces,
      } = returnLinesBySize(
        matchingSet,
        remainingByKey,
        item.productId,
        { qty: item.qty ?? 0, boxes: item.boxes ?? null, pieces: item.pieces ?? null },
        product?.unitsPerBox ?? null,
      );
      const askedPieces = (askedByProduct.get(item.productId) ?? 0) + requestedPieces;
      askedByProduct.set(item.productId, askedPieces);
      const productName = product?.name ?? "This product";
      // SA-159: a prior STANDARD return of THIS product whose basis cannot be classified refuses only
      // this product's line; other products on the same source order still quote.
      for (const orderId of new Set(
        matchingSet.filter((l) => l.productId === item.productId).map((l) => l.sourceOrderId),
      )) {
        const prior = priorReturnedMap.get(orderId)?.[item.productId];
        if (prior && "unknown" in prior) {
          throw new ConflictException({
            code: API_ERROR_CODES.INLINE_RETURN_PRIOR_BASIS_UNKNOWN,
            message: `${productName}: an earlier return on this customer's order cannot be counted (${prior.reason}) — credit it with a credit memo or ask support; the standard return cannot classify it either.`,
          });
        }
      }
      if (conflictingPacks) {
        throw new ConflictException({
          code: API_ERROR_CODES.INLINE_RETURN_PACK_CONFLICT,
          message:
            `${productName} is packed at more than one size in this customer's recent ` +
            `history (${conflictingPacks.join(", ")}) — return these lines from the order ` +
            `page's standard return instead.`,
        });
      }
      // B786: a matched line whose sold pack cannot be known (fetchMatchingSet) refuses rather than count at the live pack
      if (matchingSet.some((l) => l.productId === item.productId && l.packUnknown)) {
        throw new ConflictException({
          code: API_ERROR_CODES.INLINE_RETURN_PACK_UNKNOWN,
          message:
            `${productName}'s pack size is unknown — return these lines from the order ` +
            `page's standard return instead.`,
        });
      }
      // A return typed as an explicit BOX count needs a real factor to convert to pieces —
      // an unknown factor must never silently multiply boxes by 0 and credit $0 for real
      // returned goods (the returnRequestPieces boxes*upb branch does exactly that when
      // unitsPerBox is null). `buildQuoteRequest`/`buildCaptureRequest` always send `boxes`
      // explicitly (0 for a non-boxed product), so gating on "boxes was PROVIDED" rather
      // than "boxes is a real, positive count" refused every loose-product return outright
      // — a pieces-only entry (boxes: 0) never needs a pack at all.
      if (
        Number(item.boxes ?? 0) > 0 &&
        (resolvedUnitsPerBox == null || resolvedUnitsPerBox <= 0)
      ) {
        throw new ConflictException({
          code: API_ERROR_CODES.INLINE_RETURN_PACK_UNKNOWN,
          message:
            `${productName}'s pack size is unknown — return these lines from the order ` +
            `page's standard return instead.`,
        });
      }

      // F8 (owner R3 = A): pieces that left on a matched sale but were never billed come back at 0.00 and go back in stock.
      // They are taken from each source order's gap (W-2663 group first, else newest sale first; a pinned sale alone) through the
      // one take function. A driver takes them first; every other role takes them only from what is past the billed lines (the
      // overflow).
      const gapOrders = gapOrderIds;
      // W-2663: the order the return was started on runs the staff steps below alone, then the other sales take what is left.
      // A preference, never a pin: an id none of this customer's matched sales carries changes nothing.
      const first = dto.preferOrderId;
      const staffGroups =
        first && gapOrders.includes(first)
          ? [[first], gapOrders.filter((id) => id !== first)]
          : [gapOrders];
      // W-2146 O1: a non-driver first takes the units handed over above the ordered qty (`overDelivery`), then billed lines.
      const neverBilledTaken: Array<{
        sourceOrderId: string;
        pieces: number;
        overDelivery: boolean;
      }> = [];
      const takeGap = async (
        want: number,
        overDelivery = false,
        orders: readonly string[] = gapOrders,
        handedOverOnly = false,
        // W-3157: the over-delivery step widened to every handed-over unbilled piece (not on a cleared pack)
        anyUnbilled = false,
      ): Promise<number> => {
        let left = want;
        for (const orderId of orders) {
          if (!(left > 1e-6)) break;
          const gap = await gapOf(orderId);
          const wide = anyUnbilled && !packCleared(gap.packBases, item.productId);
          const t = takeNeverBilledPieces(
            gap,
            item.productId,
            left,
            overDelivery && !wide,
            handedOverOnly || wide,
            wide,
          );
          if (t > 0) {
            const had = neverBilledTaken.find(
              (n) => n.sourceOrderId === orderId && n.overDelivery === overDelivery,
            );
            if (had) had.pieces = Math.round((had.pieces + t) * 1000) / 1000;
            else neverBilledTaken.push({ sourceOrderId: orderId, pieces: t, overDelivery });
            left -= t;
          }
        }
        return want - left;
      };
      let allocated: AllocatedChunk[];
      if (neverBilledFirst) {
        const taken = await takeGap(requestedPieces);
        allocated = allocateReturnedPieces(
          linesBySize,
          remainingByKey,
          item.productId,
          requestedPieces - taken,
        );
      } else {
        allocated = [];
        let want = requestedPieces;
        // the opened order's own group: pieces that never reached the customer do not come first
        const opened = staffGroups.length > 1 ? staffGroups[0] : null;
        for (const orders of staffGroups) {
          // W-3157: more back than this group still has billed: the handed-over unbilled pieces come first
          const billedLeft = remainingByKey
            .filter((r) => r.productId === item.productId && orders.includes(r.sourceOrderId))
            .reduce((n, r) => n + r.remainingPieces, 0);
          const extra = await takeGap(want, true, orders, false, unbilledFirst(want, billedLeft));
          const part = allocateReturnedPieces(
            linesBySize.filter((l) => orders.includes(l.sourceOrderId)),
            remainingByKey,
            item.productId,
            want - extra,
          );
          allocated.push(...part.filter((c) => c.line));
          const over = part.find((c) => !c.line)?.pieces ?? 0;
          const rest = over ? await takeGap(over, false, orders, orders === opened) : 0;
          want = Math.round((over - rest) * 1000) / 1000;
        }
        // then whatever is still never billed, on any matched sale
        want = Math.round((want - (await takeGap(want))) * 1000) / 1000;
        // past every sale: the one chunk with no line
        if (want > 1e-6) allocated.push({ line: null, pieces: want });
      }
      // SA-740: a walk-in never gets an unreferenced chunk (cash out with no sale behind it): over the sale is a 409.
      if (walkIn) assertWalkInCoveredBySale(item.productId, productName, allocated);

      const tierForProduct = pc.layered
        ? (pc.cpMap.get(item.productId) ?? pc.defaultTier)
        : (tierByProduct.get(item.productId) ?? customer.pricingTier);
      // S19: an unreferenced return is credited what the sale would have billed: the customer layer when the pack is in it.
      const layer = product ? pc.layer(product) : null;
      const unreferencedPrice = layer
        ? layer.price
        : product
          ? Number(getTierPrice(product, tierForProduct))
          : 0;
      const unreferencedSource =
        layer || tierByProduct.has(item.productId)
          ? ("CUSTOMER_PRICE" as const)
          : tierForProduct > 1
            ? ("TIER" as const)
            : ("BASE" as const);
      // The candidate lines are ALL the same product's own tax rate lineage; for the
      // unreferenced chunk (no matched line at all) fall back to whichever candidate
      // line names the widest-known rate, else the tenant's CURRENT rate (deferred PR-1b
      // item / §3.2 cases 2/3 — never a hand-rolled 0, which silently zero-taxed every
      // unreferenced chunk on a product with no candidate invoice line at all).
      // B463: when that candidate's invoice charged NO tax (m-7), the over-return is untaxed too: never credit a tax the sale
      // did not charge. A product with a sale outside the window takes the tenant's current rate; one the customer was never sold, ever, is
      // untaxed (SA-1060 PR-2: the pricer zeroes it from `neverSold`).
      const candidateLine = matchingSet.find((l) => l.productId === item.productId);
      const fallbackTaxRate = candidateLine
        ? candidateLine.invoiceTaxAmount === 0
          ? 0
          : candidateLine.taxRate
        : tenantTaxRate;

      const override = overrides.get(item);
      // B961 (SA-071h): flag = unreferenced AND (the in-window lines carry prior returns/credits OR lifetime exhaustion). The 90-day
      // window still scopes PRICING; an old never-returned sale alone is not exhaustion, but it is no reason for silence when the
      // recent purchases were returned (repeat buyer).
      const hasPriorReturns = allocated.some((c) => !c.line)
        ? (await windowHasPriorReturns(item.productId)) || (await lifetimeExhausted(item.productId))
        : false;
      // SA-1060 PR-2: goods this customer was never sold, ever, carry no sales tax and are not added to stock; the pricer reads
      // this flag, not the rate. Only a product with a no-sale chunk asks (at most one whole-history read per product).
      const lastSale = allocated.some((c) => !c.line) ? await lastSaleOf(item.productId) : null;
      const neverSold = allocated.some((c) => !c.line) ? lastSale == null : false;
      // The pack an unreferenced chunk is priced (and so overridden) against.
      const unreferencedUpb = product?.unitsPerBox ?? null;
      // SA-1244 A2: a sold-before chunk never credits more than the product's pooled price on its newest invoice.
      const lastPaid = lastSale ? lastPaidCapOf(lastSale, item.productId, unreferencedUpb) : null;
      const noPack = packSizeOf(unreferencedUpb) === 1;
      const bills = (noPack && lastSale?.invoice?.order?.invoices) || [lastSale?.invoice];
      const sold = lastSale ? await billsAtSoldSize(db, lastSale, bills, item.productId) : null;
      const soldCap = sold ? lastPaidCapOf(sold, item.productId, unreferencedUpb) : null;
      // W-3008: goods of a voided or written-off invoice, the pack since gone: today's price is a single's, so that invoice's is used
      const dead: string[] = [];
      let stillOut = 0;
      if (allocated.some((c) => !c.line))
        for (const id of gapOrders) {
          const gap = await gapOf(id);
          const rows = gap.deadRows.get(item.productId) ?? [];
          dead.push(...rows);
          if (rows.length > 0) stillOut += gap.stillOut.get(item.productId) ?? 0;
        }
      // the ones that came back name no order: with them taken off, goods the customer still has are no second return
      if (hasPriorReturns && stillOut > 0) {
        const by = { customerId: dto.customerId, status: { notIn: DEAD_RETURN_STATUSES } };
        const { _sum } = await db.returnItem.aggregate({
          where: {
            productId: item.productId,
            sourceOrderId: null,
            return: { ...by, kind: "INLINE" },
          },
          _sum: { qty: true },
        });
        stillOut -= Number(_sum.qty ?? 0);
      }
      const secondReturn = hasPriorReturns && askedPieces > stillOut + 0.001;
      const where = { items: { some: { id: { in: dead } } } };
      const deadBills =
        dead.length > 0 && (await db.invoice.findMany({ where, select: LAST_SALE_BILL }));
      const own = deadBills
        ? await billsAtSoldSize(
            db,
            { id: "", invoice: deadBills[0] },
            deadBills,
            item.productId,
            true,
          )
        : null;
      const ownPrice = own ? lastPaidCapOf(own, item.productId, null) : () => null;
      const capOf = (pieces: number) => {
        const caps = [lastPaid?.(pieces), soldCap?.(pieces)].filter((c) => c != null);
        return caps.length > 0 ? Math.min(...caps) : null;
      };
      const chunks: PricedChunk[] = allocated.map((chunk) => {
        const priced = chunk.line
          ? priceMatchedChunk(chunk.line, chunk.pieces, customer.isTaxExempt)
          : priceUnreferencedChunk(
              item.productId,
              chunk.pieces,
              {
                unitPrice: Math.max(unreferencedPrice, ownPrice(chunk.pieces) ?? 0),
                source: unreferencedSource,
                capSubtotal: ownPrice(chunk.pieces) ?? capOf(chunk.pieces),
                unitsPerBox: unreferencedUpb,
              },
              fallbackTaxRate,
              customer.isTaxExempt,
              neverSold,
            );
        // B961: the unreferenced chunk of a product the customer DID buy AND already has prior returns of is "already returned
        // or credited", not "not on any invoice"; flagged AFTER pricing so an override keeps it.
        const flag = (c: PricedChunk): PricedChunk =>
          !chunk.line && secondReturn ? { ...c, alreadyReturned: true } : c;
        if (!override) {
          if (chunk.line) noteChunkTaken(chunk.line, priced);
          return flag(priced);
        }
        // #2695 (SA-557): lower-only, against THIS chunk's default, at the basis that priced it —
        // a matched chunk's pack and InvoiceItem.taxRate snapshot (m-7: exempt when the invoice
        // charged no tax), an unreferenced chunk's product pack and quote rate.
        const result = applyCreditOverride(
          priced,
          override,
          chunk.line
            ? {
                unitsPerBox: chunk.line.unitsPerBox,
                taxRate: chunk.line.taxRate,
                taxExempt: chunk.line.invoiceTaxAmount === 0 || customer.isTaxExempt,
              }
            : {
                unitsPerBox: unreferencedUpb,
                taxRate: fallbackTaxRate,
                taxExempt: customer.isTaxExempt,
              },
        );
        if (result.overCap) {
          throw new BadRequestException({
            code: RETURN_CREDIT_OVERRIDE_ERROR_CODES.OVER_CAP,
            productId: item.productId,
            creditUnitPrice: override.unitPrice,
            defaultUnitPrice: result.defaultUnitPrice,
            message:
              `${productName}: a credit price can only be lowered — the most this return can ` +
              `credit is $${roundMoney(result.defaultUnitPrice).toFixed(2)} per unit.`,
          });
        }
        if (chunk.line) noteChunkTaken(chunk.line, result.chunk);
        return flag(result.chunk);
      });

      // F8: the never-billed pieces, at 0.00 (no tax, no levy), restocked like any sold-before chunk. Sourced to the order whose
      // gap they took and to no invoice line; the capture freezes them on `ReturnItem.neverBilledQty`.
      const neverBilledChunks: PricedChunk[] = neverBilledTaken.map((n) => ({
        sourceOrderId: n.sourceOrderId,
        sourceInvoiceItemId: null,
        sourceOrderItemId: null,
        productId: item.productId,
        pieces: n.pieces,
        subtotal: 0,
        taxAmount: 0,
        categoryTax: 0,
        priceSource: "SOURCE_INVOICE",
        unitPrice: 0,
        neverSold: false,
        neverBilled: true,
        ...(n.overDelivery ? { overDelivery: true } : {}),
      }));
      chunks.unshift(...neverBilledChunks);
      productBreakdown[item.productId] = totalChunks(chunks);
      allChunks.push(...chunks);
    }

    return { ...totalChunks(allChunks), productBreakdown };
  }

  /**
   * B961 (SA-071f/h, lead N-a): Σ returned pieces of one product across many source orders in a BOUNDED number of reads (2), never a
   * per-order or per-invoice loop (the capture runs this inside a 5 s transaction). Orders already read for pricing are reused. For the
   * rest: one read of the STANDARD return items (their qty is in the order line's own unit, converted to pieces with that order's
   * sold-line factor, Σ piecesQty / Σ qty of the product's lines on that order) and one of the INLINE items (already pieces). The flag
   * is a soft reason for staff, so this conversion is deliberately the simple one (an unclassifiable pack no longer short-circuits).
   */
  private async lifetimeReturned(
    db: any,
    lines: ReadonlyArray<{
      sourceOrderId: string;
      sourceOrderItemId?: string | null;
      piecesQty: number;
      qty: number;
    }>,
    productId: string,
    priorReturnedMap: Map<string, Awaited<ReturnType<typeof returnedPiecesByProduct>>>,
  ): Promise<{ returned: number; unknown: boolean }> {
    const orderIds = [...new Set(lines.map((l) => l.sourceOrderId))];
    let returned = 0;
    let unknown = false;
    const need: string[] = [];
    for (const orderId of orderIds) {
      const known = priorReturnedMap.get(orderId);
      if (!known) need.push(orderId);
      else {
        const prior = known[productId];
        if (prior && "unknown" in prior) unknown = true;
        else returned += prior?.pieces ?? 0;
      }
    }
    if (need.length === 0) return { returned, unknown };
    const notDead = { notIn: DEAD_RETURN_STATUSES };
    const [standardItems, inlineItems] = await Promise.all([
      db.returnItem.findMany({
        where: {
          productId,
          return: { orderId: { in: need }, kind: "STANDARD", status: notDead },
        },
        select: { qty: true, sourceOrderItemId: true, return: { select: { orderId: true } } },
      }),
      db.returnItem.findMany({
        where: {
          sourceOrderId: { in: need },
          productId,
          return: { kind: "INLINE", status: notDead },
        },
        select: { sourceOrderId: true, qty: true },
      }),
    ]);
    const factorOf = (of: typeof lines): number => {
      const qty = of.reduce((n, l) => n + l.qty, 0);
      return qty > 0 ? of.reduce((n, l) => n + l.piecesQty, 0) / qty : 1;
    };
    for (const it of (standardItems ?? []) as Array<{
      qty: unknown;
      sourceOrderItemId?: string | null;
      return: { orderId: string };
    }>) {
      // W-3008: lines of one product can differ in size, so an item that names its line counts at that line's
      const mine = lines.filter((l) => l.sourceOrderId === it.return.orderId);
      const named = mine.filter((l) => l.sourceOrderItemId === (it.sourceOrderItemId ?? ""));
      returned += Number(it.qty) * factorOf(named.length ? named : mine);
    }
    for (const it of (inlineItems ?? []) as Array<{ qty: unknown }>) returned += Number(it.qty);
    return { returned, unknown };
  }

  /**
   * B961 (SA-071f): pieces of these invoice lines credited by CREDIT NOTES that are NOT a return's own refund (a return's refund
   * note is already counted as a returned piece by the prior-returned reader, so counting its items too would double it).
   * Non-VOID notes only; qty is on the line's own axis, converted to pieces by the line's piecesQty / qty.
   */
  private async creditNotedPiecesOutsideReturns(
    db: any,
    lines: ReadonlyArray<{ sourceInvoiceItemId: string; piecesQty: number; qty: number }>,
  ): Promise<number> {
    const ids = lines.map((l) => l.sourceInvoiceItemId);
    const items: Array<{ invoiceItemId: string | null; qty: unknown; creditNoteId: string }> =
      (await db.creditNoteItem.findMany({
        where: { invoiceItemId: { in: ids }, creditNote: { status: { not: "VOID" } } },
        select: { invoiceItemId: true, qty: true, creditNoteId: true },
      })) ?? [];
    if (items.length === 0) return 0;
    const noteIds = [...new Set(items.map((i) => i.creditNoteId))];
    const linked: Array<{ creditNoteId: string | null }> =
      (await db.return.findMany({
        where: { creditNoteId: { in: noteIds } },
        select: { creditNoteId: true },
      })) ?? [];
    const returnNotes = new Set(linked.map((r) => r.creditNoteId));
    const byId = new Map(lines.map((l) => [l.sourceInvoiceItemId, l]));
    let pieces = 0;
    for (const it of items) {
      if (returnNotes.has(it.creditNoteId)) continue;
      const line = it.invoiceItemId ? byId.get(it.invoiceItemId) : undefined;
      if (!line || !(line.qty > 0)) continue;
      pieces += Number(it.qty ?? 0) * (line.piecesQty / line.qty);
    }
    return pieces;
  }

  /** §3.1's matching set: REAL_INVOICE_STATUSES ∪ non-VOID DRAFT of a DELIVERED/
   * PARTIALLY_DELIVERED order, within the sold window, newest invoice first. */
  /**
   * F8 (ROW_LOCK_ORDER, SA-893): the source orders a capture's pricing reads a never-billed gap from (the same source pin and
   * matching read `priceInlineReturn` makes), read UNLOCKED before the capture's lock so the carrying, pinned and gap orders are
   * taken in ONE id-sorted statement. Best effort: a refusal here is left to the priced read under the lock, which raises it.
   */
  async gapOrderIdsForCapture(
    db: any,
    dto: {
      customerId: string;
      items: ReadonlyArray<{ productId: string }>;
      sourceOrderId?: string | null;
    },
    opts: { defaultSourceOrderId?: string | null } = {},
  ): Promise<string[]> {
    try {
      const customer = await db.customer.findFirst({
        where: { id: dto.customerId, deletedAt: null },
        select: { id: true, isWalkIn: true },
      });
      if (!customer) return [];
      const sourceOrderId = await resolveSourceSale(db, {
        customerId: dto.customerId,
        isWalkIn: customer.isWalkIn === true,
        requested: dto.sourceOrderId ?? undefined,
        defaultSourceOrderId: opts.defaultSourceOrderId,
      });
      const seenOrderIds: string[] = [];
      const productIds = [...new Set(dto.items.map((i) => i.productId))];
      await this.fetchMatchingSet(db, dto.customerId, productIds, new Map(), {
        sourceOrderId,
        seenOrderIds,
      });
      return [...new Set([...seenOrderIds, ...(sourceOrderId ? [sourceOrderId] : [])])];
    } catch {
      return [];
    }
  }

  /**
   * F8: the source orders (of `orderIds`) that already carry a frozen never-billed split: a STANDARD return on the order, or an
   * INLINE item sourced to it. ONE read; only these orders read their full gap for the billed supply.
   */
  private async ordersWithFrozenNeverBilled(db: any, orderIds: string[]): Promise<string[]> {
    if (orderIds.length === 0) return [];
    const rows: any[] = await db.returnItem.findMany({
      where: {
        neverBilledQty: { not: null },
        OR: [
          {
            return: {
              orderId: { in: orderIds },
              kind: "STANDARD",
              status: { notIn: DEAD_RETURN_STATUSES },
            },
          },
          {
            sourceOrderId: { in: orderIds },
            return: { kind: "INLINE", status: { notIn: DEAD_RETURN_STATUSES } },
          },
        ],
      },
      select: { sourceOrderId: true, return: { select: { orderId: true, kind: true } } },
    });
    const out = new Set<string>();
    for (const r of rows) {
      const id = r.return?.kind === "INLINE" ? r.sourceOrderId : r.return?.orderId;
      if (id && orderIds.includes(id)) out.add(id);
    }
    return [...out].sort();
  }

  private async fetchMatchingSet(
    db: ReturnType<PrismaService["forTenant"]>,
    customerId: string,
    productIds: string[],
    productUpbMap: Map<string, number | null>,
    o: {
      // null = the customer's WHOLE history (B961's lifetime flag): no date filter, and only invoices that HAVE the product
      soldWindowDays?: number | null;
      excludeInvoiceIds?: readonly string[];
      // SA-740: pin the matching set to ONE source sale (the walk-in rule, or a named customer who named one)
      sourceOrderId?: string | null;
      // B905: also read the pieces each line already had credited by live INLINE returns (one constant read)
      withPriorCredits?: boolean;
      // F8: filled with the order id of every invoice read, newest first (no extra read)
      seenOrderIds?: string[];
    } = {},
  ): Promise<CandidateInvoiceLine[]> {
    const soldWindowDays =
      o.soldWindowDays === undefined ? DEFAULT_SOLD_WINDOW_DAYS : o.soldWindowDays;
    const excludeInvoiceIds = o.excludeInvoiceIds ?? [];
    const sourceOrderId = o.sourceOrderId ?? null;
    const since = new Date();
    since.setDate(since.getDate() - (soldWindowDays ?? 0));

    const invoices = await db.invoice.findMany({
      where: {
        customerId,
        orderId: sourceOrderId ?? { not: null },
        ...(excludeInvoiceIds.length > 0 ? { id: { notIn: [...excludeInvoiceIds] } } : {}),
        ...(soldWindowDays === null
          ? { items: { some: { productId: { in: productIds } } } }
          : { issueDate: { gte: since } }),
        OR: [
          { status: REAL_INVOICE_STATUSES },
          {
            status: InvoiceStatus.DRAFT,
            order: { status: { in: DELIVERED_ORDER_STATUSES } },
          },
        ],
      },
      // W-2663: definite, so two sales on one day are never the database's pick
      orderBy: [{ issueDate: "desc" }, { createdAt: "desc" }, { id: "desc" }],
      select: {
        orderId: true,
        subtotal: true,
        discount: true,
        taxAmount: true,
        // SA-1091 A-1: EVERY line of the invoice (the helper prices a slice against the whole invoice's charges), in row order
        // like the standard path; the requested products are picked out in code below. Still one read.
        items: {
          orderBy: [{ createdAt: "asc" }, { id: "asc" }],
          select: {
            id: true,
            systemKind: true,
            description: true,
            orderItemId: true,
            productId: true,
            qty: true,
            unitPrice: true,
            subtotal: true,
            boxes: true,
            pieces: true,
            unitsPerBox: true,
            promoFreeUnits: true,
            taxRate: true,
            categoryTaxAmount: true,
            // B786 Amendment 1: the line's own date, against the product's pack introductions
            createdAt: true,
            // B786: the pack the ORDER line was sold at, the last fallback for a line that stored none
            orderItem: { select: { unitsPerBox: true, createdAt: true } },
          },
        },
      },
    });

    await billedAtSoldSize(
      db,
      invoices.flatMap((inv: any) => inv.items),
    );
    const lines: CandidateInvoiceLine[] = [];
    // B786 Amendment 1: each product's pack introductions, read once and only for a line nothing else resolved
    const introsByProduct = new Map<string, Promise<PackIntroRow[]>>();
    const introsOf = (productId: string) => {
      let p = introsByProduct.get(productId);
      if (!p) introsByProduct.set(productId, (p = packIntrosOf(db as any, productId)));
      return p;
    };
    // every item id of every invoice read -> that invoice's shared `invoiceTaken` (see attachPriorCredits)
    const takenByItem = new Map<string, TakenAmounts>();
    for (const inv of invoices) {
      if (!inv.orderId) continue;
      if (o.seenOrderIds && !o.seenOrderIds.includes(inv.orderId)) o.seenOrderIds.push(inv.orderId);
      const view = refundableInvoiceOf(inv);
      const invoiceTaken: TakenAmounts = { net: 0, tax: 0, categoryTax: 0 };
      for (const item of inv.items) takenByItem.set(item.id, invoiceTaken);
      // W-3008: rows written in one save share a date: the older sale line first, never the lower id
      const rows = [...inv.items].sort(
        (a, b) =>
          Number(a.createdAt) - Number(b.createdAt) ||
          Number(a.orderItem?.createdAt ?? 0) - Number(b.orderItem?.createdAt ?? 0),
      );
      for (const item of rows) {
        if (!item.productId || !productIds.includes(item.productId)) continue;
        const qty = Number(item.qty);
        // §3.1/Opus fix-round: piecesQty is the TRUE piece count, computed once here — a
        // box-split line's qty is already pieces; a selling-unit line's qty is boxes, so it
        // must be multiplied by unitsPerBox. Pooling/capping uses ONLY piecesQty; qty stays
        // the line's own axis for proration inside priceMatchedChunk. A DRAFT invoice's
        // `update()` (invoices.service.ts:3500) can store a boxed line with unitsPerBox:
        // null, so first try recovering the pack from THIS line's own boxes/pieces/qty split
        // (SA-101(a)/SA-107 — a null-snapshot line still names its own pack via the split it
        // was actually stored with), then the pack the ORDER line was sold at. B786 (SA plan-w1475
        // ruling 12-02): NEVER the product's CURRENT unitsPerBox; a repack after the sale would count
        // the sold line at the new pack. Resolved ONCE here and stored on the line itself so
        // priceMatchedChunk and resolveReturnPackFactor's refusal set both see the same value.
        let upb: number | null =
          item.unitsPerBox ??
          packFromOwnSplit({ qty, boxes: item.boxes, pieces: item.pieces }) ??
          item.orderItem?.unitsPerBox ??
          null;
        let packUnknown = false;
        if (upb == null && item.boxes == null) {
          // B786 Amendment 1 (SA plan-w1475): a pack answered after this line was written says what the line counted in
          // (SA-1093: Boxes x N multiplies, a Pieces answer is 1). With no answer since, a product loose today is pieces and
          // one packed above 1 today is unknown: the item loop refuses (409), never the live pack.
          const livePack = Number(productUpbMap.get(item.productId) ?? 0);
          const intros = await introsOf(item.productId);
          if (intros.some((i) => i.at > item.createdAt)) {
            upb = packFactor(
              introsAfterLine(boxIntrosIn(intros), { createdAt: item.createdAt }, livePack),
            );
          } else if (livePack > 1) packUnknown = true;
        }
        const upbNum = Number(upb) || 0;
        // B661-sweep: a box-unaware multiply — follow-up PR converts this to
        // @routeflow/pricing's regulatedUnitBasis; see no-second-legacy-line-pieces.spec.ts's allowlist.
        const piecesQty = item.boxes != null ? qty : upbNum > 1 ? qty * upbNum : qty;
        lines.push({
          sourceOrderId: inv.orderId,
          sourceInvoiceItemId: item.id,
          sourceOrderItemId: item.orderItemId ?? null,
          productId: item.productId,
          soldAt: item.orderItem?.createdAt ?? item.createdAt,
          qty,
          piecesQty,
          unitPrice: Number(item.unitPrice),
          subtotal: Number(item.subtotal),
          boxes: item.boxes,
          pieces: item.pieces,
          unitsPerBox: upb,
          ...(packUnknown ? { packUnknown: true } : {}),
          promoFreeUnits: item.promoFreeUnits,
          taxRate: Number(item.taxRate),
          // §4/§5: the QUOTE's category-tax figure is a pro-rated preview of this
          // snapshot; the actual capped-at-the-ledger-booking credit is computed at
          // capture time (PR-1c), which is the only place a mismatch can be caught.
          // SA-816: a stored non-finite levy is refused (400), never read as "no levy" (NaN || null).
          categoryTax: finiteStoredLevy(item, `Invoice line ${item.id} category tax`) || null,
          invoiceSubtotal: Number(inv.subtotal),
          invoiceDiscount: Number(inv.discount),
          invoiceTaxAmount: Number(inv.taxAmount),
          invoice: view,
          invoiceTaken,
        });
      }
    }
    if (o.withPriorCredits && lines.length > 0)
      await this.attachPriorCredits(db, lines, takenByItem);
    return lines;
  }

  /**
   * B905: sets `priorPieces` on each line to the pieces earlier live INLINE returns already credited against it (their
   * `ReturnItem.sourceInvoiceItemId`; `ReturnItem.qty` of an inline row is in pieces). ONE read however many lines. A STANDARD
   * return carries no line link, so it cannot be attributed to a line and does not count here (the first-slice price stands).
   */
  private async attachPriorCredits(
    db: any,
    lines: CandidateInvoiceLine[],
    takenByItem: ReadonlyMap<string, TakenAmounts>,
  ): Promise<void> {
    // SA-1091 A-1: the rows of EVERY line of the invoices read (not only the requested products'), with the net / tax / levy
    // they took, so a slice also stops at what is left of each charge across the invoice (old rows are never repriced).
    const rows: Array<{
      sourceInvoiceItemId: string | null;
      qty: unknown;
      subtotal: unknown;
      taxAmount: unknown;
      categoryTax: unknown;
    }> =
      (await db.returnItem.findMany({
        where: {
          sourceInvoiceItemId: { in: [...takenByItem.keys()] },
          return: { kind: "INLINE", status: { notIn: DEAD_RETURN_STATUSES } },
        },
        select: {
          sourceInvoiceItemId: true,
          qty: true,
          subtotal: true,
          taxAmount: true,
          categoryTax: true,
        },
      })) ?? [];
    const byLine = new Map<string, number>();
    const amountsByLine = new Map<string, TakenAmounts>();
    for (const r of rows) {
      if (!r.sourceInvoiceItemId) continue;
      byLine.set(r.sourceInvoiceItemId, (byLine.get(r.sourceInvoiceItemId) ?? 0) + Number(r.qty));
      const own = amountsByLine.get(r.sourceInvoiceItemId) ?? { net: 0, tax: 0, categoryTax: 0 };
      own.net = roundMoney(own.net + Number(r.subtotal ?? 0));
      own.tax = roundMoney(own.tax + Number(r.taxAmount ?? 0));
      own.categoryTax = roundMoney(own.categoryTax + Number(r.categoryTax ?? 0));
      amountsByLine.set(r.sourceInvoiceItemId, own);
      const inv = takenByItem.get(r.sourceInvoiceItemId);
      if (inv) {
        inv.net = roundMoney(inv.net + Number(r.subtotal ?? 0));
        inv.tax = roundMoney(inv.tax + Number(r.taxAmount ?? 0));
        inv.categoryTax = roundMoney(inv.categoryTax + Number(r.categoryTax ?? 0));
      }
    }
    for (const l of lines) {
      l.priorPieces = byLine.get(l.sourceInvoiceItemId) ?? 0;
      l.priorAmounts = amountsByLine.get(l.sourceInvoiceItemId) ?? {
        net: 0,
        tax: 0,
        categoryTax: 0,
      };
    }
  }
}

/**
 * W-3008: the last sale's bills as one, each row at the size it was sold in and net of its own bill's discount; null when no
 * row was sold by the pack or none has a size of its own. With a pack today it is the newest invoice alone: 2 boxes of 24 for
 * 72.00, billed at a pack of 12, are 48 pieces at 1.50, not 24 at 3.00. With none it is the whole order: 4 packs of 24 and 2
 * singles for 30.00 are 98 pieces, not 6 or the singles' bill alone. A second cap: it only lowers the first.
 */
async function billsAtSoldSize(
  db: any,
  sale: LastSale,
  bills: ReadonlyArray<LastSale["invoice"] | undefined>,
  productId: string,
  always = false,
): Promise<LastSale | null> {
  const items = bills.flatMap((bill) =>
    (bill?.items ?? [])
      .filter((it) => it.productId === productId)
      .map((it) => {
        const whole = { lineId: it.id ?? "", returnedQty: Number(it.qty) };
        const prior = { qty: 0, net: 0, tax: 0, categoryTax: 0 };
        const invoice = refundableInvoiceOf(bill!);
        return { ...it, subtotal: refundableLineShare({ invoice, ...whole, prior }).net };
      }),
  );
  const mine = items.filter((it) => it.boxes == null && it.orderItem);
  const own = await ownPacksOf(
    db,
    mine.map((it) => it.orderItem!),
  );
  for (const it of mine) it.unitsPerBox = own.get(it.orderItem!) ?? it.unitsPerBox;
  if (!always && (own.size === 0 || !items.some((it) => packSizeOf(it.unitsPerBox) > 1)))
    return null;
  return { id: sale.id, invoice: { ...sale.invoice, discount: 0, items } };
}
