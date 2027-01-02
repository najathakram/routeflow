import type { BuyerReorderSkippedLine } from "@routeflow/types";
import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Logger,
  Optional,
  Param,
  Patch,
  Put,
  Post,
  Query,
  UseGuards,
  UseInterceptors,
} from "@nestjs/common";
import { ApiTags, ApiOperation, ApiBearerAuth, ApiHeader } from "@nestjs/swagger";
import { Throttle } from "@nestjs/throttler";
import { FulfillPath, InvoiceStatus, OrderStatus, UserRole, UserStatus } from "@prisma/client";
import { StaffOrderEmailService } from "../messaging/staff-order-email";
import { BuyerService } from "./buyer.service";
import { BuyerCatalogService } from "./buyer-catalog.service";
import { BuyerDashboardService } from "./buyer-dashboard.service";
import { ReplenishmentService } from "./replenishment.service";
import { ShelfService } from "./shelf.service";
import { StockAlertService } from "../stock-alerts/stock-alert.service";
import { PromotionsService } from "../promotions/promotions.service";
import { BuyerJwtAuthGuard, PublicBuyer } from "./guards/buyer-jwt-auth.guard";
import { BuyerSellerContextGuard } from "./guards/buyer-seller-context.guard";
import { BuyerTenantInterceptor } from "./buyer-tenant.interceptor";
import { CurrentBuyer, CurrentBuyerCustomer } from "./decorators/current-buyer.decorator";
import type { BuyerJwtPayload } from "./interfaces/buyer-jwt-payload.interface";
import { ForbiddenException, NotFoundException, ServiceUnavailableException } from "@nestjs/common";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { RequestSellerDto } from "./dto/request-seller.dto";
import { PrismaService } from "../prisma/prisma.service";
import { BuyerCreateOrderDto } from "./dto/buyer-create-order.dto";
import { UpdateBuyerProfileDto } from "./dto/update-buyer-profile.dto";
import { OrdersService } from "../orders/orders.service";
import { addChangedUnitPrices } from "../orders/buyer-unit-price";
import { assertDeliveryDateNotPast } from "../orders/delivery-date-guard";
import { assertBuyerCreateItemsWithinCap } from "../orders/buyer-line-cap";
import { assertFoldedBuyerLinesWithinCap } from "../orders/buyer-edit-lines";
import { loadLiveUnitsPerBoxByProduct } from "../orders/live-pack-map";
import { ChangeRequestsService } from "../orders/change-requests.service";
import { takeTypedPrices } from "../orders/typed-prices";
import { CreateChangeRequestDto } from "../orders/dto/create-change-request.dto";
import { InvoicesService } from "../invoices/invoices.service";
import { neverIssuedVoidIds } from "./buyer-invoice-visibility";
import { ownNotes } from "../invoices/invoice-moved-from";
import { InvoicePdfService } from "../invoices/invoice-pdf.service";
import { withOwnSingles } from "../invoices/loose-line-pack";
import { StatementService } from "./statement.service";
import { StatementPdfService } from "./statement-pdf.service";
import { CustomersService } from "../customers/customers.service";
import { omitStaffOnlyCustomerFields } from "../customers/self-service-fields";
import { withTaxIdLast4 } from "../customers/customer-identity";
import { OrderTemplatesService } from "../order-templates/order-templates.service";
import { UpdateBuyerOrderTemplateDto } from "../order-templates/dto/update-buyer-order-template.dto";
import { AuthorizationsService } from "../authorizations/authorizations.service";
import { SystemConfigService } from "../system-config/system-config.service";
import { ListOrdersDto } from "../orders/dto/list-orders.dto";
import { ListInvoicesDto } from "../invoices/dto/list-invoices.dto";
import { UpdateOrderItemsDto } from "../orders/dto/update-order-items.dto";
import { ASK_THROTTLE, askEditTotal } from "../orders/order-edit-total";
import { ReorderLinesDto } from "../orders/dto/reorder-lines.dto";
import { SubmitAuthorizationDto } from "../authorizations/dto/submit-authorization.dto";
import { normalizeScanCode } from "@routeflow/scanning";
import { findScanMatches } from "../products/scan-match";
import { redactUpsellForCustomer } from "../common/upsell-redaction";
import {
  CUSTOMER_VISIBLE_PAYMENT_WHERE,
  pickCustomerInvoiceFields,
  toCustomerOrder,
} from "../common/staff-only-fields";
import {
  foldMergeItems,
  normalizeBareIncomingSellingUnits,
  normalizeBoxUnawareSnapshots,
} from "../orders/merge-items";
import { withAdvisoryLock } from "../common/db-locks";
import {
  OWN_ORDER_INSTEAD,
  refusalCode,
  savedAsDraftBefore,
  saveOrTwin,
} from "../orders/merge-candidates";
import type { CreateOrderOptions } from "../orders/order-create-options";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { logDiscountedSkip, mergeBlockedByDiscount } from "../orders/merge-discount-guard";
import { mergeRounds } from "../orders/merge-rounds";
import { collectedDayOf, overdueCutoff } from "../common/calendar-date";
import { tenantTimeZone } from "../common/tenant-time-zone";
import { buyerAnalyticsSpend } from "./buyer-spend";
import { summarizeOpenInvoices } from "../invoices/invoice-balance-classify";
import { OPEN_INVOICE_STATUSES } from "../invoices/invoice-status-sets";
import { CONFIRMED_PAYMENT } from "../invoices/payment-predicates";
import { resolveOversellAllowed } from "../orders/oversell-policy";
import { assertBuyerQtySplit } from "./buyer-qty-split";
import { feeInvoiceStatuses, shownNsfFee } from "../invoices/nsf-fee-invoice";
import { PolicyOversellReader } from "../orders/policy-oversell-reader";
import { toBuyerStatement } from "./buyer-statement-view";
import {
  LOCK_UNAVAILABLE,
  LOCK_UNAVAILABLE_MESSAGE,
  isMergeContention,
  mapLockError,
} from "../orders/merge-contention";
import {
  buyerSubmitHash,
  normalizeBuyerIdempotencyKey,
  scrubForeignOrderId,
} from "./buyer-order-idempotency";

/** Upper bound on `GET /buyer/products?ids=` — a cart is far smaller than this. */
const MAX_PRODUCT_IDS = 200;

/** #2142: every invoice status a buyer may see — all of them but DRAFT (derived, never re-typed). */
const BUYER_VISIBLE_INVOICE_STATUSES: InvoiceStatus[] = Object.values(InvoiceStatus).filter(
  (s) => s !== InvoiceStatus.DRAFT,
);

/**
 * Builds a JwtPayload that looks like a tenant user.
 * Used so existing tenant services can scope their queries correctly:
 *   - `sub`      → User.id (the Customer's user account; may be null for portal-only buyers)
 *   - `role`     → defaults to CUSTOMER; pass OPERATOR to skip userId-lookup paths in services
 *   - `type`     → ALWAYS "BUYER", whatever the role: the restrictions channel is BUYER_PORTAL
 *   - `tenantId` → from BuyerSellerContextGuard (set by BuyerTenantInterceptor ALS run)
 */
export function makePseudoUser(ctx: {
  userId?: string | null;
  tenantId: string;
  tenantSlug: string;
  role?: UserRole;
}): JwtPayload {
  return {
    sub: ctx.userId ?? "",
    username: "",
    role: ctx.role ?? UserRole.CUSTOMER,
    status: UserStatus.ACTIVE,
    forcePasswordChange: false,
    tenantId: ctx.tenantId,
    tenantSlug: ctx.tenantSlug,
    type: "BUYER",
  };
}

@ApiTags("buyer")
@Controller("buyer")
@UseGuards(BuyerJwtAuthGuard)
@ApiBearerAuth()
export class BuyerController {
  private readonly logger = new Logger(BuyerController.name);

  constructor(
    private readonly buyerService: BuyerService,
    private readonly catalogService: BuyerCatalogService,
    private readonly dashboardService: BuyerDashboardService,
    private readonly replenishmentService: ReplenishmentService,
    private readonly shelfService: ShelfService,
    private readonly stockAlertService: StockAlertService,
    private readonly promotionsService: PromotionsService,
    private readonly ordersService: OrdersService,
    private readonly changeRequestsService: ChangeRequestsService,
    private readonly invoicesService: InvoicesService,
    private readonly invoicePdfService: InvoicePdfService,
    private readonly statementService: StatementService,
    private readonly statementPdfService: StatementPdfService,
    private readonly customersService: CustomersService,
    private readonly templatesService: OrderTemplatesService,
    private readonly authorizationsService: AuthorizationsService,
    private readonly prisma: PrismaService,
    private readonly systemConfigService: SystemConfigService,
    // WS9: reads the backorder policy for a buyer's standing-order "Reorder" (once, before the run).
    private readonly oversellReader: PolicyOversellReader,
    // SA-1063: the office is told of a customer's order, edit or cancel. Last and optional so the
    // controller's positional specs keep compiling; `staff-order-email-callers.spec.ts` pins the wiring.
    @Optional() private readonly staffOrderEmail?: StaffOrderEmailService,
  ) {}

  // ─── Unscoped endpoints (no seller context needed) ────────────────────────────

  @Get("sellers")
  @ApiOperation({ summary: "List all sellers the buyer is connected or invited to" })
  getSellers(@CurrentBuyer() buyer: BuyerJwtPayload) {
    return this.buyerService.getSellers(buyer.sub);
  }

  @Get("invites/:token/details")
  @PublicBuyer()
  @ApiOperation({ summary: "Preview invite details before accepting (no auth required)" })
  getInviteDetails(@Param("token") token: string) {
    return this.buyerService.getInviteDetails(token);
  }

  @Post("invites/:token/accept")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Accept a seller invite and link the buyer account" })
  acceptInvite(@Param("token") token: string, @CurrentBuyer() buyer: BuyerJwtPayload) {
    return this.buyerService.acceptInvite(token, buyer.sub);
  }

  @Post("sellers/request")
  @HttpCode(HttpStatus.OK)
  // F4: this endpoint is an email-enumeration surface (a matching customer at the
  // seller is a connect request; a non-match is a 404). Tighten beyond the global
  // throttle. 10/min still comfortably covers a buyer connecting to several sellers.
  @Throttle({ default: { ttl: 60_000, limit: 10 } })
  @ApiOperation({ summary: "Request to connect with a seller by slug" })
  requestSeller(@CurrentBuyer() buyer: BuyerJwtPayload, @Body() dto: RequestSellerDto) {
    return this.buyerService.requestSeller(buyer.sub, dto);
  }

  @Delete("sellers/:sellerSlug")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Disconnect self from a seller" })
  disconnectFromSeller(
    @CurrentBuyer() buyer: BuyerJwtPayload,
    @Param("sellerSlug") sellerSlug: string,
  ) {
    return this.buyerService.disconnectSelf(buyer.sub, sellerSlug);
  }

  // ─── Seller-scoped endpoints (require X-Tenant-Slug + active CustomerLink) ────

  @Get("profile")
  @UseGuards(BuyerSellerContextGuard)
  @UseInterceptors(BuyerTenantInterceptor)
  @ApiHeader({ name: "X-Tenant-Slug", required: true })
  @ApiOperation({ summary: "Get buyer's customer profile at the selected seller" })
  async getProfile(@CurrentBuyerCustomer() ctx: any) {
    return omitStaffOnlyCustomerFields(await withTaxIdLast4(this.prisma, ctx.customer));
  }

  @Get("orders")
  @UseGuards(BuyerSellerContextGuard)
  @UseInterceptors(BuyerTenantInterceptor)
  @ApiHeader({ name: "X-Tenant-Slug", required: true })
  @ApiOperation({ summary: "List buyer's orders at the selected seller" })
  async getOrders(@CurrentBuyerCustomer() ctx: any, @Query() query: ListOrdersDto) {
    // Inject customerId directly so ordersService.findAll() doesn't need to look
    // up the customer by userId (which is null for buyer-portal-only accounts).
    const result = await this.ordersService.findAll(
      { ...query, customerId: ctx.customerId },
      makePseudoUser({ ...ctx, role: UserRole.OPERATOR }),
    );
    // findAll runs as an OPERATOR pseudo-user, so the service-layer customer
    // redaction never fires — strip upsell bases and project the customer-facing allowlist here at
    // the buyer boundary.
    return { ...result, data: result.data.map((o) => toCustomerOrder(o)) };
  }

  @Get("invoices")
  @UseGuards(BuyerSellerContextGuard)
  @UseInterceptors(BuyerTenantInterceptor)
  @ApiHeader({ name: "X-Tenant-Slug", required: true })
  @ApiOperation({ summary: "List buyer's invoices at the selected seller" })
  async getInvoices(@CurrentBuyerCustomer() ctx: any, @Query() query: ListInvoicesDto) {
    // Inject customerId directly; pass OPERATOR role so invoicesService.findAll()
    // uses the where.customerId path rather than the userId-lookup path (which also skips its
    // CUSTOMER-role DRAFT filter, so the buyer boundary applies it here).
    // #2142: buyers never see a DRAFT, WHATEVER status filter they send. The request's filter
    // (statuses first, as findAll reads it, else status, else everything) is narrowed to the
    // buyer-visible statuses; a filter that names only DRAFT matches nothing. `status` is
    // dropped so findAll reads the narrowed `statuses` alone.
    const requested: InvoiceStatus[] = query.statuses?.length
      ? query.statuses
      : query.status
        ? [query.status]
        : BUYER_VISIBLE_INVOICE_STATUSES;
    const visible = requested.filter((s) => s !== InvoiceStatus.DRAFT);
    if (visible.length === 0) {
      const page = query.page ?? 1;
      const limit = query.limit ?? 20;
      return { data: [], meta: { total: 0, page, limit, totalPages: 0 } };
    }
    const buyerQuery: ListInvoicesDto = {
      ...query,
      status: undefined,
      statuses: visible,
      customerId: ctx.customerId,
    };
    // W-1901: a draft voided before it was ever issued is hidden like a DRAFT (one predicate, buyer-invoice-visibility.ts).
    const hidden = await neverIssuedVoidIds(this.prisma.forTenant(), {
      customerId: ctx.customerId,
    });
    const result = await this.invoicesService.findAll(
      buyerQuery,
      makePseudoUser({ ...ctx, role: UserRole.OPERATOR }),
      { excludeIds: [...hidden] },
    );
    // The OPERATOR pseudo-user also skips the service's customer-facing pass, so apply it here:
    // no staff-only fields, and confirmed (PAID) payment rows only (balances are already derived).
    return {
      ...result,
      data: result.data.map((inv) =>
        pickCustomerInvoiceFields(inv, { confirmedPaymentsOnly: true }),
      ),
    };
  }

  @Get("invoices/:id")
  @UseGuards(BuyerSellerContextGuard)
  @UseInterceptors(BuyerTenantInterceptor)
  @ApiHeader({ name: "X-Tenant-Slug", required: true })
  @ApiOperation({ summary: "Get invoice detail with items and payments" })
  async getInvoice(@Param("id") id: string, @CurrentBuyerCustomer() ctx: any) {
    const invoice = await this.invoicesService.findOne(id);
    // Ownership check: invoice must belong to this buyer's customer
    if (invoice.customerId !== ctx.customerId) {
      throw new ForbiddenException("This invoice does not belong to your account");
    }
    // #2142 N1: a DRAFT is the seller's unissued working copy: to the buyer it does not exist yet
    // (the same 404 as a missing id), and opening it must not mark it viewed.
    if (invoice.status === InvoiceStatus.DRAFT) {
      throw new NotFoundException("Invoice not found");
    }
    // W-1901: the same 404 for a draft voided before it was ever issued (and no viewedAt stamp).
    if ((await neverIssuedVoidIds(this.prisma.forTenant(), { id })).has(id)) {
      throw new NotFoundException("Invoice not found");
    }
    // Mark as viewed if not already
    if (!invoice.viewedAt) {
      await this.prisma.forTenant().invoice.update({
        where: { id },
        data: { viewedAt: new Date() },
      });
    }
    if (invoice.pdfUrl) {
      invoice.pdfUrl = await this.invoicePdfService.getOrGenerate(id);
    }
    // findOne was called without a user, so its customer redaction didn't fire —
    // strip upsell bases and staff-only fields here at the buyer boundary.
    redactUpsellForCustomer(invoice);
    await ownNotes(this.prisma.forTenant(), invoice);
    const zone = await tenantTimeZone(this.prisma);
    // W-3064: each payment also names the business's day; paidAt stays the moment.
    for (const p of invoice.payments ?? [])
      if (p.paidAt) Object.assign(p, { day: collectedDayOf(new Date(p.paidAt), zone) });
    return pickCustomerInvoiceFields(invoice);
  }

  @Get("statement")
  @UseGuards(BuyerSellerContextGuard)
  @UseInterceptors(BuyerTenantInterceptor)
  @ApiHeader({ name: "X-Tenant-Slug", required: true })
  @ApiOperation({ summary: "Get buyer's account statement at the selected seller" })
  async getStatement(@CurrentBuyerCustomer() ctx: any) {
    // SA-1214: the buyer reads the credit TOTAL and the credit list (never the staff notes-only tile).
    const statement = toBuyerStatement(
      await this.customersService.getStatementForOperator(ctx.customerId),
    );
    // PR5 (owner Q4): the portal lists each refund too, with no staff name.
    return {
      ...statement,
      recentRefunds: await this.customersService.getRecentRefunds(ctx.customerId),
    };
  }

  @Get("account-statement")
  @UseGuards(BuyerSellerContextGuard)
  @UseInterceptors(BuyerTenantInterceptor)
  @ApiHeader({ name: "X-Tenant-Slug", required: true })
  @ApiOperation({ summary: "Get buyer's open-balance account statement at the selected seller" })
  getAccountStatement(@CurrentBuyerCustomer() ctx: any) {
    // The buyer's view: no emailOnFile and none of the staff-only collection fields (SA-1078 S17).
    return this.customersService.getAccountStatement(ctx.customerId, { staff: false });
  }

  @Get("account-statement/pdf")
  @UseGuards(BuyerSellerContextGuard)
  @UseInterceptors(BuyerTenantInterceptor)
  @ApiHeader({ name: "X-Tenant-Slug", required: true })
  @ApiOperation({
    summary: "Render the buyer's open-balance statement PDF + return its signed URL",
  })
  async getAccountStatementPdf(@CurrentBuyerCustomer() ctx: any) {
    // The customer comes from the buyer's seller link, never from the request; the PDF is built customer-shaped.
    const url = await this.statementPdfService.generateCurrent(ctx.customerId);
    return { url };
  }

  @Get("statements")
  @UseGuards(BuyerSellerContextGuard)
  @UseInterceptors(BuyerTenantInterceptor)
  @ApiHeader({ name: "X-Tenant-Slug", required: true })
  @ApiOperation({ summary: "List month buckets available for statement PDFs (P5-15)" })
  getStatementMonths(@CurrentBuyerCustomer() ctx: any) {
    return this.statementService.listAvailableMonths(ctx.customerId);
  }

  @Get("statements/:month")
  @UseGuards(BuyerSellerContextGuard)
  @UseInterceptors(BuyerTenantInterceptor)
  @ApiHeader({ name: "X-Tenant-Slug", required: true })
  @ApiOperation({
    summary: "Generate the monthly statement PDF + return its presigned URL (P5-15)",
  })
  async getStatementPdf(@Param("month") month: string, @CurrentBuyerCustomer() ctx: any) {
    // The URL is presigned (R2 GET or local HMAC) — browser downloads it WITHOUT
    // a JWT (no 401). Month format validated inside buildMonthlyStatement (400).
    const url = await this.statementPdfService.generateAndUpload(ctx.customerId, month);
    return { url };
  }

  @Get("payments")
  @UseGuards(BuyerSellerContextGuard)
  @UseInterceptors(BuyerTenantInterceptor)
  @ApiHeader({ name: "X-Tenant-Slug", required: true })
  @ApiOperation({ summary: "Paginated payment history across the buyer's invoices (P5-14)" })
  async getPayments(
    @CurrentBuyerCustomer() ctx: any,
    @Query("page") page?: string,
    @Query("limit") limit?: string,
  ) {
    const parsedPage = Number(page);
    const parsedLimit = Number(limit);
    const pageNum = Number.isFinite(parsedPage) && parsedPage >= 1 ? Math.floor(parsedPage) : 1;
    const limitNum =
      Number.isFinite(parsedLimit) && parsedLimit >= 1
        ? Math.min(Math.floor(parsedLimit), 100)
        : 20;

    const db = this.prisma.forTenant();
    // W-1469 H-3p (owner, Q4b): received payments and bounced checks only. Page and count alike.
    const where = { invoice: { customerId: ctx.customerId }, ...CUSTOMER_VISIBLE_PAYMENT_WHERE };
    const [rows, total] = await Promise.all([
      db.invoicePayment.findMany({
        where,
        include: { invoice: { select: { invoiceNumber: true } } },
        orderBy: [{ paidAt: "desc" }, { id: "desc" }], // the staff payments list order
        skip: (pageNum - 1) * limitNum,
        take: limitNum,
      }),
      db.invoicePayment.count({ where }),
    ]);

    const feeStatus = await feeInvoiceStatuses(db, rows); // W-1903: one read by ids for the page
    const zone = await tenantTimeZone(this.prisma); // W-3064: `day` is the business's
    return {
      // Stored money only — amounts read back, never computed here.
      data: rows.map((p) => ({
        id: p.id,
        invoiceId: p.invoiceId,
        invoiceNumber: p.invoice.invoiceNumber,
        amount: Number(p.amount),
        method: p.method,
        status: p.status,
        checkStatus: p.checkStatus ?? null,
        nsfFeeAmount: shownNsfFee(p, feeStatus.get(p.nsfFeeInvoiceId ?? "")), // W-1903: a waived fee is never shown as owed
        paidAt: p.paidAt.toISOString(),
        day: collectedDayOf(p.paidAt, zone),
      })),
      meta: {
        total,
        page: pageNum,
        limit: limitNum,
        totalPages: Math.max(1, Math.ceil(total / limitNum)),
      },
    };
  }

  @Get("remittance")
  @UseGuards(BuyerSellerContextGuard)
  @UseInterceptors(BuyerTenantInterceptor)
  @ApiHeader({ name: "X-Tenant-Slug", required: true })
  @ApiOperation({ summary: "Seller's how-to-pay / remittance instructions (P5-14)" })
  getRemittance() {
    // Tenant set by BuyerTenantInterceptor → SystemConfigService.get()'s
    // forTenant() resolves the SELLER's config. Buyer-visible by design.
    return this.systemConfigService.getRemittanceConfig();
  }

  // ─── Product catalog ──────────────────────────────────────────────────────────

  @Get("products/categories")
  @UseGuards(BuyerSellerContextGuard)
  @UseInterceptors(BuyerTenantInterceptor)
  @ApiHeader({ name: "X-Tenant-Slug", required: true })
  @ApiOperation({ summary: "List distinct product categories for filter dropdowns" })
  getCategories(@CurrentBuyerCustomer() ctx: any) {
    return this.catalogService.getCategories(ctx.customerId);
  }

  @Get("products/counts")
  @UseGuards(BuyerSellerContextGuard)
  @UseInterceptors(BuyerTenantInterceptor)
  @ApiHeader({ name: "X-Tenant-Slug", required: true })
  @ApiOperation({ summary: "Category-rail counts: per-category + smart collections + locked" })
  getCatalogCounts(@CurrentBuyer() buyer: BuyerJwtPayload, @CurrentBuyerCustomer() ctx: any) {
    return this.catalogService.getCatalogCounts(ctx.customerId, buyer.sub);
  }

  @Get("products")
  @UseGuards(BuyerSellerContextGuard)
  @UseInterceptors(BuyerTenantInterceptor)
  @ApiHeader({ name: "X-Tenant-Slug", required: true })
  @ApiOperation({ summary: "Browse product catalog with buyer-specific pricing" })
  getProducts(
    @CurrentBuyer() buyer: BuyerJwtPayload,
    @CurrentBuyerCustomer() ctx: any,
    @Query("search") search?: string,
    @Query("category") category?: string,
    @Query("page") page?: string,
    @Query("limit") limit?: string,
    @Query("sort") sort?: string,
    @Query("collection") collection?: string,
    @Query("ids") ids?: string,
    @Query("group") group?: string,
  ) {
    const parsedPage = page ? Number(page) : undefined;
    const parsedLimit = limit ? Number(limit) : undefined;
    const validCollections = ["usuals", "favorites", "new", "deals"];
    // Explicit id filter (cart pricing): resolve exactly these products rather
    // than paging the catalog. Capped so a crafted query can't fetch-all.
    const parsedIds = ids
      ? [
          ...new Set(
            ids
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean),
          ),
        ].slice(0, MAX_PRODUCT_IDS)
      : undefined;
    return this.catalogService.getCatalog(
      {
        search,
        category,
        ids: parsedIds?.length ? parsedIds : undefined,
        page: Number.isFinite(parsedPage) && parsedPage! >= 1 ? parsedPage : undefined,
        limit: Number.isFinite(parsedLimit) && parsedLimit! >= 1 ? parsedLimit : undefined,
        sort,
        collection: validCollections.includes(collection ?? "")
          ? (collection as "usuals" | "favorites" | "new" | "deals")
          : undefined,
        group: group === "family" ? group : undefined,
      },
      ctx.customerId,
      buyer.sub,
    );
  }

  @Get("products/:id")
  @UseGuards(BuyerSellerContextGuard)
  @UseInterceptors(BuyerTenantInterceptor)
  @ApiHeader({ name: "X-Tenant-Slug", required: true })
  @ApiOperation({ summary: "Get single product detail with buyer-specific pricing" })
  async getProduct(@Param("id") id: string, @CurrentBuyerCustomer() ctx: any) {
    const detail = await this.catalogService.getProductDetail(id, ctx.customerId);
    const alertSubscribed = await this.stockAlertService.isSubscribed(ctx.customerId, id);
    return { ...detail, alertSubscribed };
  }

  // F30/R12 (B200): customer-role scanning had NO reachable rung at all —
  // GET /products and GET /products/barcode are @Roles(OPERATOR, DRIVER), so
  // every buyer-side scan attempt 403'd on both. This reuses the SAME
  // normalize/match functions ProductsService.findByBarcode is built on
  // (normalizeScanCode's candidate-set match across barcode/sku/unitSku, so a
  // scan resolves regardless of which symbology the decoder picked, then
  // pickBestScanMatch's deterministic tie-break) — called here directly
  // against this.prisma (already injected) rather than via ProductsService,
  // so this endpoint adds no new constructor dependency. The result is routed
  // through getProductDetail — the SAME isActive + regulated-category
  // visibility gate every other buyer-catalog surface on this controller
  // already enforces — so a scan can never surface a product this buyer isn't
  // allowed to see.
  @Get("products/scan/:code")
  @UseGuards(BuyerSellerContextGuard)
  @UseInterceptors(BuyerTenantInterceptor)
  @ApiHeader({ name: "X-Tenant-Slug", required: true })
  @ApiOperation({ summary: "Resolve a scanned barcode/sku/unitSku against the buyer's catalog" })
  async scanProduct(@Param("code") code: string, @CurrentBuyerCustomer() ctx: any) {
    const candidates = normalizeScanCode(code);
    if (candidates.length === 0) throw new NotFoundException("Product not found");

    // One shared lookup (L-167). The buyer's scope is the ONE catalog visibility builder (active, not a FAMILY,
    // portal-visible, visible parent), which findScanMatches applies to every product query; getProductDetail
    // below still applies the regulated-category gate, so a row code on a hidden product 404s here too.
    const hit = await findScanMatches(
      this.prisma.forTenant(),
      candidates,
      // B1211: the parent-visibility filter is tenant-scoped, so a parent link across tenants decides nothing.
      // The restriction-hidden ids ride the same builder, so a scanned code on a hidden product 404s too.
      await this.catalogService.scanVisibilityWhere(ctx.customerId, ctx.tenantId),
    );
    if (!hit) throw new NotFoundException("Product not found");
    const match = hit.product;

    const detail = await this.catalogService.getProductDetail(match.id, ctx.customerId);
    const alertSubscribed = await this.stockAlertService.isSubscribed(ctx.customerId, match.id);
    return { ...detail, alertSubscribed };
  }

  // ─── Licenses (W7b expiry bell) ───────────────────────────────────────────────

  @Get("authorizations/expiring")
  @UseGuards(BuyerSellerContextGuard)
  @UseInterceptors(BuyerTenantInterceptor)
  @ApiHeader({ name: "X-Tenant-Slug", required: true })
  @ApiOperation({ summary: "The buyer's own expiring/expired licenses at this seller" })
  expiringAuthorizations(@CurrentBuyerCustomer() ctx: any) {
    return this.authorizationsService.findExpiringForCustomer(ctx.customerId);
  }

  // ─── Order CRUD ───────────────────────────────────────────────────────────────

  @Get("orders/active")
  @UseGuards(BuyerSellerContextGuard)
  @UseInterceptors(BuyerTenantInterceptor)
  @ApiHeader({ name: "X-Tenant-Slug", required: true })
  @ApiOperation({ summary: "Get the buyer's active DRAFT/PENDING order (or null)" })
  async getActiveOrder(
    @CurrentBuyerCustomer() ctx: any,
    @Query("fulfillPath") fulfillPath?: string,
    @Query("requestedDeliveryDate") day?: string,
  ) {
    // `fulfillPath` and the cart's day scope the read to the order that cart would fold into (the SAME
    // search create runs), so the cart banner matches the server. Absent or unknown = today's read.
    const path = (Object.values(FulfillPath) as string[]).includes(fulfillPath ?? "")
      ? (fulfillPath as FulfillPath)
      : null;
    const order =
      path || day
        ? await this.ordersService.findActiveOrder(ctx.customerId, {
            forMerge: true,
            mergeAs: {
              audience: "buyer",
              role: UserRole.CUSTOMER,
              deniedGroups: [],
              explicit: path,
            },
            day,
          })
        : await this.ordersService.findActiveOrder(ctx.customerId);
    if (order) await ownNotes(this.prisma.forTenant(), order);
    return toCustomerOrder(order);
  }

  @Get("orders/:id")
  @UseGuards(BuyerSellerContextGuard)
  @UseInterceptors(BuyerTenantInterceptor)
  @ApiHeader({ name: "X-Tenant-Slug", required: true })
  @ApiOperation({ summary: "Get order detail with line items" })
  async getOrder(@Param("id") id: string, @CurrentBuyerCustomer() ctx: any) {
    // findOne's CUSTOMER branch already applies this; the boundary pass keeps it independent of the role.
    const order = toCustomerOrder(await this.ordersService.findOne(id, makePseudoUser(ctx)));
    return addChangedUnitPrices(this.ordersService, ctx.customerId, order); // W-2968
  }

  @Get("orders/:id/tracking")
  @UseGuards(BuyerSellerContextGuard)
  @UseInterceptors(BuyerTenantInterceptor)
  @ApiHeader({ name: "X-Tenant-Slug", required: true })
  @ApiOperation({ summary: "Get live delivery tracking (route/stop/ETA) for an order" })
  getOrderTrackingForBuyer(@Param("id") id: string, @CurrentBuyerCustomer() ctx: any) {
    // Reuses the SAME service method + ownership-check shape as the staff-side
    // GET /orders/:id/tracking (orders.controller.ts) — zero new business logic.
    // makePseudoUser(ctx) defaults role: CUSTOMER, matching getOrder() directly
    // above — NOT the role: OPERATOR workaround getTemplates() uses further
    // down. That workaround is specific to OrderTemplatesService's own
    // customerId-based lookup path; getOrderTracking()'s ownership gate is the
    // IDENTICAL userId-based check findOne() already uses for getOrder()'s own
    // ordersService.findOne(id, makePseudoUser(ctx)) call one method up, which
    // buyer order reads already rely on in production. No new risk introduced.
    return this.ordersService.getOrderTracking(id, makePseudoUser(ctx));
  }

  @Post("orders")
  @UseGuards(BuyerSellerContextGuard)
  @UseInterceptors(BuyerTenantInterceptor)
  @ApiHeader({ name: "X-Tenant-Slug", required: true })
  @ApiHeader({ name: "Idempotency-Key", required: false })
  @ApiOperation({ summary: "Create a new order or merge into existing active order" })
  async createOrder(
    @Body() dto: BuyerCreateOrderDto,
    @CurrentBuyerCustomer() ctx: any,
    @Headers("Idempotency-Key") rawIdempotencyKey?: string,
  ) {
    // B1386: a line whose built PIECE total passes the cap is refused first, before the key, the lock, the create or
    // the fold into an open order (each incoming line is judged on its own here).
    const capPacks = await loadLiveUnitsPerBoxByProduct(
      this.prisma.forTenant(),
      dto.items.map((i) => i.productId),
    );
    assertBuyerCreateItemsWithinCap(dto.items, capPacks);
    // Row 531 F2: a contradictory qty / box split is refused before the key, the lock or any write.
    await assertBuyerQtySplit(
      this.prisma.forTenant(),
      dto.items,
      "buyer.createOrder",
      ctx.tenantId,
    );
    // B1094: a client-minted key makes a double submit (two concurrent POSTs of one cart) apply ONCE.
    const idempotencyKey = normalizeBuyerIdempotencyKey(rawIdempotencyKey);
    const requestHash = idempotencyKey ? buyerSubmitHash(ctx.customerId, dto.items) : undefined;
    // The cart folds only into an order on the path it asked for (merge-candidates.ts; the SAME resolver as create).
    const search = {
      forMerge: true,
      mergeAs: {
        audience: "buyer" as const,
        role: UserRole.CUSTOMER,
        deniedGroups: [],
        ...(dto.fulfillPath ? { explicit: dto.fulfillPath } : {}),
      },
    };
    // W-3578: the order this cart would have joined before days were kept apart; what it allowed stays allowed.
    let beside = undefined as CreateOrderOptions["besideOrder"];
    let joinRefused = false;
    let otherOrder = false; // that day's order isn't the one above
    const wasDraft = async (e: unknown) =>
      !dto.forceNew &&
      savedAsDraftBefore(this.ordersService, ctx.customerId, search, e, this.prisma, beside);
    // Check if buyer has an active DRAFT/PENDING order (unless forceNew is set)
    if (!dto.forceNew) {
      // IMP-02 (R2 companion): this is the SAME read-fold-absolute-write critical
      // section the staff merge guards, over the SAME rows — findActiveOrder →
      // foldMergeItems → updateOrderItems({ replaceAll: true }) writes ABSOLUTE
      // totals folded from the snapshot read at the top. Without the lock a staff
      // merge (or a second buyer submit) committing between that read and this
      // write is silently overwritten — a lost update on money, on ONE replica.
      // Same family + customer key as the staff path and OrdersService's sweeps,
      // so all of them serialize against each other across replicas.
      //
      // ⚠️ The sibling sweep and the response read below stay OUTSIDE the lock on
      // purpose: `mergeAllPendingForCustomer` takes this very (family, key) itself,
      // and a nested acquire runs on a DIFFERENT pooled connection — nested, it can
      // only lose to the lock this call already holds (under `wait`, by blocking until
      // lock_timeout and 409-ing every buyer merge; under the `try` the sweep now uses,
      // by deferring every single time, so the sweep would never run at all). This
      // mirrors the staff controller, which likewise sweeps and re-reads after its lock
      // has been released.
      let merged: { orderId: string; replayed: boolean } | null = null;
      try {
        const lock = await withAdvisoryLock(
          // 10s, not the module default of 20s: the mobile api client aborts every request
          // at 15s (apps/mobile/lib/api-client.ts), so a 20s wait can only ever be seen by
          // the operator as a client-side timeout — the 409 that tells them to retry must be
          // reachable inside that budget. This PRE-commit acquire is the only one on this path
          // that waits at all: both POST-COMMIT consolidations below pass `{ lockMode: "try" }`,
          // and only the sweep/force paths (no client attached) take the service's 20s wait.
          { family: "order-merge", key: ctx.customerId, mode: "wait", waitMs: 10_000 },
          mergeRounds(async ({ prices }) => {
            const waiting = await this.ordersService.findActiveOrder(ctx.customerId, search);
            if (!waiting) return null;
            if (!mergeBlockedByDiscount([waiting])) beside = waiting;
            // W-3578 (owner Q57): a cart with a day joins that day's order only, else it becomes its own. Read before the key,
            // so an order the same key makes meanwhile is never folded into; judged after it, so a retry still replays.
            const day = dto.requestedDeliveryDate;
            const activeOrder = day
              ? await this.ordersService.findActiveOrder(ctx.customerId, { ...search, day })
              : waiting;
            // B1094: the fold writes ABSOLUTE totals, so a retry that serialized behind the submit that
            // already folded this cart must replay it, not fold it in a second time (2 + 3 + 3 = 8).
            if (idempotencyKey) {
              const replayed = await this.ordersService
                .findOrderIdByIdempotencyKey(
                  idempotencyKey,
                  ctx.customerId,
                  requestHash,
                  undefined,
                  { items: dto.items }, // BUG-A: a column hit compares the body to the order it made
                )
                .catch(scrubForeignOrderId); // never hand a buyer another customer's order id
              if (replayed) {
                // The fold's convergent tail may not have run (the key commits inside the fold's tx).
                await this.ordersService.replayMergeReconcile(
                  replayed.orderId,
                  ctx.customerId,
                  undefined,
                );
                return { orderId: replayed.orderId, replayed: true };
              }
            }
            if (!activeOrder) return null;
            // W-762 / SA-918: never fold into an order that carries an order discount (SA-780 decides the
            // allocation): the cart becomes its own order. After the replay branch, so a landed fold still replays.
            if (mergeBlockedByDiscount([activeOrder])) {
              logDiscountedSkip("buyer.createOrder", ctx.customerId);
              return null;
            }
            otherOrder = activeOrder.id !== waiting.id;
            // Row 718: the cart's delivery day is a CHANGE of this order's date. A day before the TENANT's today is refused
            // (400 DELIVERY_DATE_IN_PAST) before anything is folded - applyBuyerMergeHeader below is best-effort by design, so
            // it cannot carry the refusal - while the order's own date, resent as it is, is not a change. After the replay
            // branch above, so a retry of a merge that already landed still replays.
            await assertDeliveryDateNotPast(this.prisma, dto.requestedDeliveryDate, {
              tenantId: ctx.tenantId,
              existing: activeOrder.requestedDeliveryDate,
            });
            // REG-B47: denomination-aware fold (F30's staff exemplar, shared module) over
            // LIVE-normalized snapshots — a box-unaware line of a boxed product counts
            // selling units, so give the fold its real box split before summing.
            // REG-B51: unlisted lines are server-preserved by updateOrderItems now —
            // filter them out of the payload entirely (single owner).
            const db = this.prisma.forTenant();
            const lineItems = await withOwnSingles(db, activeOrder.lineItems); // W-4052
            const incomingItems = dto.items ?? [];
            // REG-B47, denomination convention: on every BUYER path a bare `{productId,
            // qty}` counts SELLING UNITS, never loose pieces — create() stores such a
            // line box-unaware and bills qty x the BOX price, and both cart builders say
            // so out loud (shelf.service.ts lowItems(), mobile shelf-logic.ts's header).
            // foldMergeItems was written for the STAFF scan path, where a bare incoming
            // qty IS a loose piece, so the two halves of the fold must be reconciled per
            // denomination pair (see merge-items.ts): a box-UNAWARE stored line is
            // rewritten only when its incoming counterpart carries a split, and a bare
            // incoming item is expanded only when the STORED line is box-split (where
            // the accumulator is in pieces). Where both sides are bare they already
            // agree in selling units and neither is touched. W-4052: a line sold in single pieces before its
            // product had a size is the exception: there a bare qty is pieces, as the line is.
            const productIds = lineItems
              .map((li: { productId?: string | null }) => li.productId)
              .filter((id: string | null | undefined): id is string => !!id);
            const products = productIds.length
              ? await this.prisma.forTenant().product.findMany({
                  where: { id: { in: productIds } },
                  select: { id: true, unitsPerBox: true },
                })
              : [];
            const upbByProduct = new Map(products.map((p) => [p.id, Number(p.unitsPerBox ?? 0)]));
            // Row 355: "box-aware" is read from the incoming AFTER the bare ones are expanded against a
            // box-split stored line — a stored PACK line of that product must be normalized to pieces too,
            // or its packs fold into the expanded boxes as if they were pieces.
            const normalizedIncoming = normalizeBareIncomingSellingUnits(
              incomingItems,
              lineItems,
              upbByProduct,
            );
            const boxAwareIncoming = new Set(
              normalizedIncoming
                .filter((i) => i.boxes != null || i.pieces != null)
                .map((i) => i.productId),
            );
            const upbForStoredSnapshots = new Map(
              [...upbByProduct].filter(([id]) => boxAwareIncoming.has(id)),
            );
            // Row 497 (what the fold below does with prices): `updateOrderItems`' CUSTOMER branch recreates every
            // line and prices each one itself; it never reads a client-supplied `item.unitPrice` (B13). A line the
            // fold names by `sourceLineId` KEEPS its stored price, type, original price, reason and stamp ONLY if
            // it is an operator OVERRIDE (DISCOUNTED / MANUAL, or SPECIAL with a stored reason), the product and
            // unit are unchanged and its box size is unchanged; the subtotal is recomputed from the kept price
            // (@routeflow/pricing). W-3131: a line whose quantity this save does not change stays as stored unless
            // today's rules make it cheaper. W-2973: so does the price of one whose quantity changes, if it is the product's
            // only line, counted as it was sold. A new line, a changed product and the extra quantity a fold SPLITS
            // onto a new line price at the buyer's CURRENT tier (SA-507b); that split never inherits the override.
            const foldResult = foldMergeItems(
              normalizeBoxUnawareSnapshots(lineItems, upbForStoredSnapshots),
              normalizedIncoming,
              {
                // SA-124e(3) + SA-841: the live pack map (already built above for the denomination normalizers),
                // read by the stored-line merge only for a line with no pack of its own.
                liveUnitsPerBoxByProductId: upbByProduct,
                // a buyer's bare qty is selling units
                bare: "sellingUnits",
                // W-4052: credit on the draft refused a cheaper price: a line sold in pieces keeps its own
                ...(prices === "typed" ? {} : { open: prices }),
                // B297 row 343 (foldTarget): the rate trio a NEW sale of each incoming product takes today —
                // an existing line sold at a different trio does not absorb the added quantity.
                liveTrioByProductId: await this.ordersService.liveTrioByProduct(
                  incomingItems.map((i) => i.productId).filter(Boolean) as string[],
                ),
              },
            );
            if (foldResult.livePackFallbackProductIds.length > 0) {
              this.logger.warn(
                `foldMergeItems: order ${activeOrder.id} product(s) [${foldResult.livePackFallbackProductIds.join(", ")}] had box data but no resolvable pack of their own — deferred to the live product pack in updateOrderItems (B776/SA-124)`,
              );
            }
            const mergedItems = foldResult.items.filter((i) => i.productId);
            // B1386 (REG-B1386 M1-M3): the cart's fold into this order is capped, rise-only against the line each
            // item merges into, on the stored lines and packs read above (no second read); before anything is written.
            // The in-lock pack read (`upbByProduct`) wins over the pre-lock cap read (`capPacks`), which only fills products
            // the order does not hold.
            assertFoldedBuyerLinesWithinCap(
              mergedItems,
              lineItems,
              new Map([...capPacks, ...upbByProduct]),
            );
            await this.ordersService.updateOrderItems(
              activeOrder.id,
              { items: mergedItems, replaceAll: true } as UpdateOrderItemsDto,
              makePseudoUser(ctx),
              ...(idempotencyKey
                ? [{ idempotency: { key: idempotencyKey, responseHash: requestHash! } }]
                : []),
            );
            if (idempotencyKey) {
              // Order-column stamp for create()'s replay path (best-effort; the key row already
              // committed with the fold above).
              await this.ordersService
                .recordIdempotencyKey(activeOrder.id, idempotencyKey)
                .catch((err: unknown) =>
                  this.logger.error(
                    `buyer idempotency record failed order=${activeOrder.id} key=${idempotencyKey}: ${
                      err instanceof Error ? err.message : String(err)
                    }`,
                  ),
                );
            }
            // REG-B78: carry the buyer's header fields onto the merged order (append/OR/set
            // semantics) BEFORE the sibling-order sweep, so they land on the surviving order.
            // BEST-EFFORT ON PURPOSE: the line write above has already COMMITTED (it runs in
            // its own transaction), so a throw here would report a merge that DID land as a
            // failure. The cart clears only on success, so the buyer would re-submit — and
            // the fold above computes ABSOLUTE totals, so the same cart would be added a
            // second time. Losing a note/urgent flag is far cheaper than a double order; the
            // realistic failure is a concurrent sweep consolidating this order away between
            // the two calls, which the sweep below reconciles anyway.
            try {
              await this.ordersService.applyBuyerMergeHeader(
                activeOrder.id,
                {
                  notes: dto.notes,
                  urgent: dto.urgent,
                  requestedDeliveryDate: dto.requestedDeliveryDate,
                },
                makePseudoUser(ctx),
              );
            } catch (err) {
              this.logger.error(
                `Buyer merge header (notes/urgent/date) not applied to order ${activeOrder.id}: ${
                  err instanceof Error ? err.message : String(err)
                }`,
              );
            }

            return { orderId: activeOrder.id, replayed: false };
          }),
        );
        // `wait` mode either acquires or throws, so this is defensive only — but it must NOT
        // collapse into `null`. That is the same value "this customer has no active order"
        // produces, and it would fall through to the create path below: a buyer whose merge
        // never ran would silently get a SECOND order instead of the retryable signal. Same
        // coded body as mapLockError's 503, so `isMergeContention` recognises it downstream
        // exactly as it does on the staff path and in the service.
        if (!lock.acquired) {
          throw new ServiceUnavailableException({
            code: LOCK_UNAVAILABLE,
            message: LOCK_UNAVAILABLE_MESSAGE,
          });
        }
        merged = lock.value;
      } catch (lockErr) {
        // W-3578: only the newest order, or the cart itself, may refuse it. That day's older order can't: the cart is its own.
        const code = refusalCode(lockErr);
        const own =
          code === API_ERROR_CODES.IDEMPOTENCY_KEY_DRAFT_MISMATCH ||
          (otherOrder && OWN_ORDER_INSTEAD.includes(code));
        if (!own && !(await wasDraft(lockErr))) mapLockError(lockErr);
        joinRefused = !own;
      }

      if (merged) {
        const mergedOrderId = merged.orderId;
        // B1094: a replayed submit already had its sweep when it first landed.
        if (merged.replayed) {
          void this.staffOrderEmail?.notifyBuyerOrderPlaced(mergedOrderId, {
            merged: false,
            pendingBefore: [],
          });
          const stored = await this.ordersService.findOne(mergedOrderId, makePseudoUser(ctx));
          // W-2762: the buyer is told nothing was added.
          return { ...toCustomerOrder(stored), replayed: true };
        }
        // Sweep any other PENDING orders for this customer into the winner. The
        // buyer drove this, so a merged BUY_N_GET_M line earns the free units the
        // combined quantity qualifies for (split carts keep the promo).
        //
        // POST-COMMIT (see ../orders/merge-contention.ts): the fold inside the lock has already
        // committed and the buyer's cart clears on success, so a 409 here would send them back
        // to a cart they already submitted — and the fold is ABSOLUTE, so re-submitting doubles
        // the order. Contention is deferred: warn and return the merged order.
        // `lockMode: "try"`: this consolidation is deferrable by construction, so it must not
        // wait out another holder's turn inside a request whose write already landed.
        try {
          await this.ordersService.mergeAllPendingForCustomer(
            ctx.customerId,
            { buyerInitiated: true },
            { lockMode: "try" },
          );
        } catch (e) {
          if (!isMergeContention(e)) throw e;
          this.logger.warn(
            `post-commit consolidation deferred (merge in progress) tenant=${ctx.tenantId} customer=${ctx.customerId}`,
          );
        }

        // SA-1063: after the commit and the sweep, off the request path, for the surviving order.
        void this.staffOrderEmail?.notifyBuyerOrderPlaced(mergedOrderId, {
          merged: true,
          pendingBefore: [],
        });
        // Return the updated order
        return toCustomerOrder(
          await this.ordersService.findOne(mergedOrderId, makePseudoUser(ctx)),
        );
      }
    }

    // No active order or forceNew — create a new one
    const createDto = {
      items: dto.items.map((item) => ({
        productId: item.productId,
        qty: item.qty,
        boxes: item.boxes,
        pieces: item.pieces,
        notes: item.notes,
      })),
      notes: dto.notes,
      urgent: dto.urgent,
      requestedDeliveryDate: dto.requestedDeliveryDate,
      status: dto.status ?? "PENDING",
      ...(dto.fulfillPath ? { fulfillPath: dto.fulfillPath } : {}),
    };
    // W-2762: a replayed key answers `replayed: true`, so the buyer is told nothing was added.
    let replayed: { replayed?: true } = {};
    const createOptions = {
      // B1239: forceNew is the buyer's explicit "create new order instead" — the new order is kept
      // apart exactly like a staff "separate" choice (skipAutoMerge), so the sweep below and the hourly
      // one never fold it back into the pending order they chose to leave alone.
      ...(dto.forceNew ? { skipAutoMerge: true } : {}),
      ...(idempotencyKey ? { onReplay: () => void (replayed = { replayed: true }) } : {}),
      ...(beside && { besideOrder: beside }),
    };
    const save = (asDraft: boolean) => {
      const body = asDraft ? { ...createDto, status: "DRAFT" } : createDto;
      const options = { ...createOptions, ...(asDraft && { internalCustomerDraft: true }) };
      return this.ordersService.create(
        (idempotencyKey ? { ...body, idempotencyKey } : body) as any, // B1094: replays by key
        makePseudoUser(ctx),
        ...(Object.keys(options).length ? [options] : []),
      );
    };
    const place = (asDraft: boolean) =>
      saveOrTwin(this.ordersService, idempotencyKey, ctx.customerId, save, asDraft);
    // Refused, so a draft that staff check when they confirm it; never live by another way.
    const created = joinRefused
      ? await place(true)
      : await place(false).catch(async (e: unknown) => {
          if (!(await wasDraft(e))) throw e;
          return place(true);
        });
    if (created.status === "DRAFT" && !replayed.replayed)
      void this.staffOrderEmail?.notifyStaffEvent("STAFF_NEW_ORDER", { orderId: created.id });
    if (dto.forceNew) {
      // B1239: no consolidation. The sweep's winner is the newest order, so the NEW order won and the
      // PRE-EXISTING pending order was the loser: deleted, its number burned, its lines moved into the new
      // order. A duplicate tap then met a changed cart in assertReplayOfCart (409 / cart mismatch). A
      // kept-apart order has nothing to consolidate; the pending order is untouched and the key stays on
      // THIS order, so a duplicate submit replays it (create()'s key replay).
      void this.staffOrderEmail?.notifyBuyerOrderPlaced(created.id, {
        merged: false,
        pendingBefore: [],
      });
      await ownNotes(this.prisma.forTenant(), created);
      return { ...toCustomerOrder(created), ...replayed };
    }
    // Newly-created order may share a customer with pre-existing PENDINGs —
    // consolidate them so the customer ends up with a single PENDING (buyer-driven,
    // so the merged quantity earns its own BUY_N_GET_M free units).
    //
    // POST-COMMIT (see ../orders/merge-contention.ts): `created` exists already, so contention
    // must not become the response — the buyer would be told their order failed and would place
    // a second one. Return the unconsolidated order; the hourly sweep folds it later.
    // SA-1063 A-1: the pending orders BEFORE the sweep. It keeps the newest order and deletes the folded ones, so
    // this read is how the office email names them. It never rejects.
    const pendingBefore = (await this.staffOrderEmail?.pendingOrdersOf(ctx.customerId)) ?? [];
    let merged: Awaited<ReturnType<OrdersService["mergeAllPendingForCustomer"]>> | null = null;
    try {
      merged = await this.ordersService.mergeAllPendingForCustomer(
        ctx.customerId,
        // focusOrderId: only the new order's path folds, so `merged` is never another path's pair
        { buyerInitiated: true, focusOrderId: created.id },
        // POST-COMMIT: never wait — see the sibling sweep above.
        { lockMode: "try" },
      );
    } catch (e) {
      if (!isMergeContention(e)) throw e;
      this.logger.warn(
        `post-commit consolidation deferred (merge in progress) tenant=${ctx.tenantId} customer=${ctx.customerId}`,
      );
    }
    // SA-1063: the surviving order. The sweep keeps the NEWEST order, so a fold usually makes this new order the
    // survivor and deletes the older ones (`pendingBefore` names them). `merged` is the created order itself when
    // nothing folded, so only a different id is a merge.
    void this.staffOrderEmail?.notifyBuyerOrderPlaced((merged ?? created).id, {
      merged: merged != null && merged.id !== created.id,
      pendingBefore,
    });
    await ownNotes(this.prisma.forTenant(), merged ?? created);
    return { ...toCustomerOrder(merged ?? created), ...replayed };
  }

  @Patch("orders/:id/items")
  @UseGuards(BuyerSellerContextGuard)
  @UseInterceptors(BuyerTenantInterceptor)
  @ApiHeader({ name: "X-Tenant-Slug", required: true })
  @ApiOperation({ summary: "Edit items on a DRAFT/PENDING order" })
  async updateOrderItems(
    @Param("id") id: string,
    @Body() dto: UpdateOrderItemsDto,
    @CurrentBuyerCustomer() ctx: any,
  ) {
    takeTypedPrices(dto.items); // W-3965: staff's word, never a customer's
    // Row 531 F2 + S3: each entry that names a stored line is checked in THAT line's own pack.
    await assertBuyerQtySplit(
      this.prisma.forTenant(),
      dto.items,
      "buyer.updateOrderItems",
      ctx.tenantId,
      { orderId: id, customerId: ctx.customerId },
    );
    // B297 row 352: the entries name their lines (`orderItemId`), so a line keeps the rate it was sold at.
    const edited = await this.ordersService.updateOrderItems(id, dto, makePseudoUser(ctx), {
      buyerLineIds: true,
    });
    void this.staffOrderEmail?.notifyBuyerOrderEdited(id); // SA-1063
    await ownNotes(this.prisma.forTenant(), edited);
    return toCustomerOrder(edited);
  }

  /** W-3683: the total the Save above would store for this body. Nothing is saved or sent. */
  @Post("orders/:id/items/total")
  @HttpCode(HttpStatus.OK)
  @Throttle(ASK_THROTTLE)
  @UseGuards(BuyerSellerContextGuard)
  @UseInterceptors(BuyerTenantInterceptor)
  @ApiHeader({ name: "X-Tenant-Slug", required: true })
  @ApiOperation({ summary: "The total an edit of your order would save (saves nothing)" })
  async updateOrderItemsTotal(
    @Param("id") id: string,
    @Body() dto: UpdateOrderItemsDto,
    @CurrentBuyerCustomer() ctx: any,
  ) {
    takeTypedPrices(dto.items);
    await assertBuyerQtySplit(
      this.prisma.forTenant(),
      dto.items,
      "buyer.updateOrderItems",
      ctx.tenantId,
      { orderId: id, customerId: ctx.customerId },
    );
    return askEditTotal(this.ordersService, id, dto, makePseudoUser(ctx));
  }

  @Put("orders/:id/line-order")
  @UseGuards(BuyerSellerContextGuard)
  @UseInterceptors(BuyerTenantInterceptor)
  @ApiHeader({ name: "X-Tenant-Slug", required: true })
  @ApiOperation({
    summary: "Put the lines of your own order in the order you arranged them (edit window open)",
  })
  reorderLines(
    @Param("id") id: string,
    @Body() dto: ReorderLinesDto,
    @CurrentBuyerCustomer() ctx: any,
  ) {
    // W-1187 (D11): the tenant comes from the seller context, never from the body. The service settles ownership FIRST
    // (a bare 403), then the edit window, the CAS and the id set. No email and no push: a drag session would send a burst
    // about a change with no money in it; staff see it on the order (`linesRearranged`).
    return this.ordersService.reorderLines(id, dto, makePseudoUser(ctx));
  }

  @Post("orders/:id/change-requests")
  @UseGuards(BuyerSellerContextGuard)
  @UseInterceptors(BuyerTenantInterceptor)
  @ApiHeader({ name: "X-Tenant-Slug", required: true })
  @ApiOperation({ summary: "File a post-dispatch change request against an order" })
  createChangeRequest(
    @Param("id") id: string,
    @Body() dto: CreateChangeRequestDto,
    @CurrentBuyerCustomer() ctx: any,
  ) {
    return this.changeRequestsService.create(id, dto, makePseudoUser(ctx));
  }

  @Get("orders/:id/change-requests")
  @UseGuards(BuyerSellerContextGuard)
  @UseInterceptors(BuyerTenantInterceptor)
  @ApiHeader({ name: "X-Tenant-Slug", required: true })
  @ApiOperation({ summary: "List change requests filed against an order" })
  listChangeRequests(@Param("id") id: string, @CurrentBuyerCustomer() ctx: any) {
    return this.changeRequestsService.listForOrder(id, makePseudoUser(ctx));
  }

  @Post("orders/:id/cancel")
  @HttpCode(HttpStatus.OK)
  @UseGuards(BuyerSellerContextGuard)
  @UseInterceptors(BuyerTenantInterceptor)
  @ApiHeader({ name: "X-Tenant-Slug", required: true })
  @ApiOperation({ summary: "Cancel a DRAFT or PENDING order" })
  async cancelOrder(@Param("id") id: string, @CurrentBuyerCustomer() ctx: any) {
    // SA-1063: a draft cancel is no event for the office; read it before the cancel changes anything.
    const wasDraft = await this.staffOrderEmail?.orderIsDraft(id);
    await this.ordersService.changeStatus(
      id,
      { status: OrderStatus.CANCELLED },
      makePseudoUser(ctx),
    );
    void this.staffOrderEmail?.notifyBuyerOrderCancelled(id, { wasDraft: wasDraft ?? true });
    return { message: "Order cancelled" };
  }

  // ─── Dashboard ────────────────────────────────────────────────────────────────

  @Get("dashboard")
  @UseGuards(BuyerSellerContextGuard)
  @UseInterceptors(BuyerTenantInterceptor)
  @ApiHeader({ name: "X-Tenant-Slug", required: true })
  @ApiOperation({ summary: "Dashboard data: recent orders, frequent items, spend stats" })
  getDashboard(@CurrentBuyerCustomer() ctx: any, @Query("frequentWindow") frequentWindow?: string) {
    const validWindows = ["30d", "90d", "all"];
    const window = validWindows.includes(frequentWindow ?? "")
      ? (frequentWindow as "30d" | "90d" | "all")
      : "all";
    return this.dashboardService.getDashboard(ctx.customerId, window);
  }

  @Get("replenishment")
  @UseGuards(BuyerSellerContextGuard)
  @UseInterceptors(BuyerTenantInterceptor)
  @ApiHeader({ name: "X-Tenant-Slug", required: true })
  @ApiOperation({
    summary: "Per-product replenishment estimates (cadence, days-left, suggested qty)",
  })
  getReplenishment(@CurrentBuyerCustomer() ctx: any) {
    return this.replenishmentService.estimates(ctx.customerId);
  }

  // ─── Your Shelf (P5-06/07) ────────────────────────────────────────────────────
  // NOTE: the route-day/cutoff delivery calendar from the P5-06 acceptance is
  // DEFERRED — there is no delivery-schedule model in schema.prisma. The
  // data-backed portion (the open-order card via `activeOrder`) is served here.

  @Get("shelf")
  @UseGuards(BuyerSellerContextGuard)
  @UseInterceptors(BuyerTenantInterceptor)
  @ApiHeader({ name: "X-Tenant-Slug", required: true })
  @ApiOperation({
    summary: "Your Shelf: snooze-overlaid replenishment estimates + open-order summary",
  })
  async getShelf(@CurrentBuyerCustomer() ctx: any) {
    const [estimates, active] = await Promise.all([
      this.shelfService.shelf(ctx.customerId),
      this.ordersService.findActiveOrder(ctx.customerId),
    ]);
    return {
      estimates,
      // Stored money only — total is read back, never computed here.
      activeOrder: active
        ? {
            id: active.id,
            orderNumber: active.orderNumber ?? null,
            itemCount: active.lineItems.length,
            total: Number(active.total),
          }
        : null,
    };
  }

  @Post("replenishment/:productId/snooze")
  @HttpCode(HttpStatus.OK)
  @UseGuards(BuyerSellerContextGuard)
  @UseInterceptors(BuyerTenantInterceptor)
  @ApiHeader({ name: "X-Tenant-Slug", required: true })
  @ApiOperation({ summary: "Snooze a replenishment suggestion for one cycle" })
  snoozeReplenishment(@Param("productId") productId: string, @CurrentBuyerCustomer() ctx: any) {
    return this.shelfService.snooze(ctx.customerId, productId, ctx.tenantId);
  }

  @Delete("replenishment/:productId/snooze")
  @HttpCode(HttpStatus.OK)
  @UseGuards(BuyerSellerContextGuard)
  @UseInterceptors(BuyerTenantInterceptor)
  @ApiHeader({ name: "X-Tenant-Slug", required: true })
  @ApiOperation({ summary: "Remove a replenishment snooze" })
  unsnoozeReplenishment(@Param("productId") productId: string, @CurrentBuyerCustomer() ctx: any) {
    return this.shelfService.unsnooze(ctx.customerId, productId);
  }

  @Post("shelf/add-all-low")
  @HttpCode(HttpStatus.OK)
  @UseGuards(BuyerSellerContextGuard)
  @UseInterceptors(BuyerTenantInterceptor)
  @ApiHeader({ name: "X-Tenant-Slug", required: true })
  @ApiOperation({ summary: "Seed the cart with every running-low item at its suggested qty" })
  async addAllLow(@CurrentBuyerCustomer() ctx: any) {
    const items = await this.shelfService.lowItems(ctx.customerId);
    if (items.length === 0) {
      // No low items — no-op: return the active order (or null) unchanged.
      const active = await this.ordersService.findActiveOrder(ctx.customerId);
      if (active) await ownNotes(this.prisma.forTenant(), active);
      return toCustomerOrder(active);
    }
    // Delegate to the EXACT create/merge path the buyer cart uses (@Post("orders")):
    // pricing, active-order merge and the pending-sweep are inherited, never re-implemented.
    return this.createOrder({ items } as BuyerCreateOrderDto, ctx);
  }

  @Get("promotions")
  @UseGuards(BuyerSellerContextGuard)
  @UseInterceptors(BuyerTenantInterceptor)
  @ApiHeader({ name: "X-Tenant-Slug", required: true })
  @ApiOperation({ summary: "Active merchandising promotions at the selected seller" })
  getPromotions() {
    // Tenant is set by the interceptor; returns only in-window active promos.
    return this.promotionsService.activeForCatalog();
  }

  // ─── Buyer self-profile ───────────────────────────────────────────────────────

  @Get("me")
  @UseGuards(BuyerSellerContextGuard)
  @UseInterceptors(BuyerTenantInterceptor)
  @ApiHeader({ name: "X-Tenant-Slug", required: true })
  @ApiOperation({ summary: "Get authenticated buyer's own profile" })
  async getMe(@CurrentBuyerCustomer() ctx: any) {
    return omitStaffOnlyCustomerFields(await withTaxIdLast4(this.prisma, ctx.customer));
  }

  @Patch("me")
  @UseGuards(BuyerSellerContextGuard)
  @UseInterceptors(BuyerTenantInterceptor)
  @ApiHeader({ name: "X-Tenant-Slug", required: true })
  @ApiOperation({ summary: "Update authenticated buyer's own profile" })
  async updateMe(
    @CurrentBuyerCustomer() ctx: any,
    @CurrentBuyer() buyer: BuyerJwtPayload,
    @Body() dto: UpdateBuyerProfileDto,
  ) {
    // SECURITY (F4-001): dto is a strict buyer-profile DTO, so the ValidationPipe rejects seller-controlled
    // commercial fields. Second layer: updateOwnProfile applies the same explicit allowlist as
    // /customers/me and writes the audit row, so the write never depends on the pipe alone.
    return this.customersService.updateOwnProfile({
      customerId: ctx.customerId,
      actor: buyer,
      source: "buyer/me",
      body: dto,
    });
  }

  // ─── Order templates ──────────────────────────────────────────────────────────

  @Get("templates")
  @UseGuards(BuyerSellerContextGuard)
  @UseInterceptors(BuyerTenantInterceptor)
  @ApiHeader({ name: "X-Tenant-Slug", required: true })
  @ApiOperation({ summary: "List buyer's standing order templates" })
  getTemplates(@CurrentBuyerCustomer() ctx: any) {
    // By customerId (buyer-portal-only accounts may have userId=null on the Customer record); lines for
    // products the catalog hides from this buyer are dropped (row 479).
    return this.templatesService.findAllForBuyer(ctx.customerId);
  }

  @Get("standing-orders")
  @UseGuards(BuyerSellerContextGuard)
  @UseInterceptors(BuyerTenantInterceptor)
  @ApiHeader({ name: "X-Tenant-Slug", required: true })
  @ApiOperation({
    summary: "Alias: list buyer's standing order templates (same as /buyer/templates)",
  })
  getStandingOrders(@CurrentBuyerCustomer() ctx: any) {
    // Same buyer-filtered list as GET /buyer/templates.
    return this.templatesService.findAllForBuyer(ctx.customerId);
  }

  @Post("templates/:id/reorder")
  @HttpCode(HttpStatus.OK)
  @UseGuards(BuyerSellerContextGuard)
  @UseInterceptors(BuyerTenantInterceptor)
  @ApiHeader({ name: "X-Tenant-Slug", required: true })
  @ApiOperation({ summary: "Generate a new order from a standing order template" })
  async reorderFromTemplate(@Param("id") id: string, @CurrentBuyerCustomer() ctx: any) {
    // Row 531 S4 (intentional): this path is NOT enforced by assertBuyerQtySplit. Its lines come from the stored
    // template rows, not from a client cart, so a disagreeing qty / split here is stored-data drift for the
    // WARN-mode log inside OrdersService.create() (path "orders.create.lines") to surface, not a buyer payload to refuse.
    // Enforcement on template-generated orders waits for its own ruling, like every staff / shared path.
    // Ownership check: verify the template belongs to this buyer's customer
    const template = await this.prisma
      .forTenant()
      .orderTemplate.findFirst({ where: { id }, select: { customerId: true } });
    if (!template) throw new NotFoundException("Template not found");
    if (template.customerId !== ctx.customerId) {
      throw new ForbiddenException("This template does not belong to your account");
    }
    // #1208 review LOW-MED / WS9: this buyer-portal path has no JwtPayload (ownership is verified above
    // against ctx.customerId), so it resolves the policy itself, ONCE, before the run: role CUSTOMER
    // (never a staff role) and source "buyer" (never "template_cron" - a buyer's Reorder is a buyer
    // action). A buyer's Reorder gets the SAME answer their own checkout gets; the boolean is all the
    // template service receives; `isStaffRole=false` (2nd arg) keeps the BUYER selling-restriction channel.
    const allowOversell = await resolveOversellAllowed(this.oversellReader, {
      tenantId: ctx.tenantId,
      role: UserRole.CUSTOMER,
      source: "buyer",
      customerId: ctx.customerId,
    });
    // The generated order goes back to the buyer: the customer-facing allowlist, never the staff row. Lines a
    // selling restriction hides from this buyer are left out and listed in `skipped` (BuyerReorderSkipped).
    const outcome: { skipped: BuyerReorderSkippedLine[] } = { skipped: [] };
    // SA-1063 A-1: the pending orders BEFORE generating (the sweep inside folds older ones into the new order).
    const pendingBefore = (await this.staffOrderEmail?.pendingOrdersOf(ctx.customerId)) ?? [];
    const generated = await this.templatesService.generateOrder(id, false, allowOversell, outcome);
    if (generated?.id)
      void this.staffOrderEmail?.notifyBuyerOrderPlaced(generated.id, {
        merged: false,
        pendingBefore,
      }); // SA-1063
    const order = toCustomerOrder(generated);
    return order ? { ...order, skipped: outcome.skipped } : order;
  }

  @Patch("templates/:id")
  @UseGuards(BuyerSellerContextGuard)
  @UseInterceptors(BuyerTenantInterceptor)
  @ApiHeader({ name: "X-Tenant-Slug", required: true })
  @ApiOperation({ summary: "Update a standing order template (e.g. pause/resume)" })
  async updateTemplate(
    @Param("id") id: string,
    @Body() dto: UpdateBuyerOrderTemplateDto,
    @CurrentBuyerCustomer() ctx: any,
  ) {
    const template = await this.prisma
      .forTenant()
      .orderTemplate.findFirst({ where: { id }, select: { customerId: true } });
    if (!template) throw new NotFoundException("Template not found");
    if (template.customerId !== ctx.customerId) {
      throw new ForbiddenException("This template does not belong to your account");
    }
    return this.templatesService.updateForUser(id, { isActive: dto.isActive }, makePseudoUser(ctx));
  }

  // ─── Analytics ───────────────────────────────────────────────────────────────

  @Get("analytics")
  @UseGuards(BuyerSellerContextGuard)
  @UseInterceptors(BuyerTenantInterceptor)
  @ApiHeader({ name: "X-Tenant-Slug", required: true })
  @ApiOperation({
    summary: "Buyer financial analytics: monthly spend, invoice breakdown, payments",
  })
  async getAnalytics(@CurrentBuyerCustomer() ctx: any) {
    const db = this.prisma.forTenant();
    const customerId: string = ctx.customerId;

    // SA-1211 A1.3: spend is the buyer's issued invoices less posted credit notes, by the tenant's
    // days (buyer-spend.ts); Avg order value stays order-based. Orders are never summed.
    const zone = await tenantTimeZone(this.prisma);
    const { totalSpend, monthlySpend, totalOrders, avgOrderValue } = await buyerAnalyticsSpend(
      db,
      customerId,
      zone,
    );

    // Invoice breakdown (SA-770 r-note): the staff rule - an open invoice that still owes a balance and
    // whose due day has ended in THIS seller's zone is overdue; the total is BALANCE due, never gross.
    // Bounded: PAID invoices are only counted, and only OPEN ones are fetched, each with just the
    // confirmed payments (amount, status, method) the classifier nets.
    const [paidInvoiceCount, openInvoices] = await Promise.all([
      db.invoice.count({ where: { customerId, status: "PAID" } }),
      db.invoice.findMany({
        where: { customerId, status: { in: [...OPEN_INVOICE_STATUSES] } },
        select: {
          status: true,
          total: true,
          dueDate: true,
          payments: {
            where: CONFIRMED_PAYMENT,
            select: { amount: true, status: true, method: true },
          },
        },
      }),
    ]);
    const summary = summarizeOpenInvoices(openInvoices, overdueCutoff(new Date(), zone));
    const paidCount = paidInvoiceCount + summary.settledCount;
    const { unpaidCount, overdueCount, unpaidTotal } = summary;

    // Recent payments (last 20): CONFIRMED only (W-1469 H-1), never a voided or draft row.
    const payments = await db.invoicePayment.findMany({
      where: { invoice: { customerId }, ...CONFIRMED_PAYMENT },
      include: { invoice: { select: { invoiceNumber: true } } },
      orderBy: { paidAt: "desc" },
      take: 20,
    });
    const recentPayments = payments.map((p) => ({
      date: p.paidAt.toISOString(),
      day: collectedDayOf(p.paidAt, zone),
      amount: Number(p.amount),
      method: p.method,
      invoiceNumber: p.invoice.invoiceNumber,
    }));

    return {
      monthlySpend,
      summary: {
        totalOrders,
        totalSpend,
        avgOrderValue,
        unpaidInvoiceCount: unpaidCount + overdueCount,
        unpaidInvoiceTotal: unpaidTotal,
      },
      invoiceBreakdown: { paid: paidCount, unpaid: unpaidCount, overdue: overdueCount },
      recentPayments,
    };
  }

  // ─── Favorites ──────────────────────────────────────────────────────────────

  @Get("favorites")
  @UseGuards(BuyerSellerContextGuard)
  @UseInterceptors(BuyerTenantInterceptor)
  @ApiHeader({ name: "X-Tenant-Slug", required: true })
  @ApiOperation({ summary: "List buyer's favorite products at this seller" })
  getFavorites(@CurrentBuyer() buyer: BuyerJwtPayload, @CurrentBuyerCustomer() ctx: any) {
    return this.catalogService.getFavorites(buyer.sub, ctx.customerId);
  }

  @Post("favorites/:productId")
  @HttpCode(HttpStatus.CREATED)
  @UseGuards(BuyerSellerContextGuard)
  @UseInterceptors(BuyerTenantInterceptor)
  @ApiHeader({ name: "X-Tenant-Slug", required: true })
  @ApiOperation({ summary: "Add a product to favorites" })
  addFavorite(
    @Param("productId") productId: string,
    @CurrentBuyer() buyer: BuyerJwtPayload,
    @CurrentBuyerCustomer() ctx: any,
  ) {
    return this.catalogService.addFavorite(buyer.sub, ctx.customerId, productId, ctx.tenantId);
  }

  @Delete("favorites/:productId")
  @HttpCode(HttpStatus.OK)
  @UseGuards(BuyerSellerContextGuard)
  @UseInterceptors(BuyerTenantInterceptor)
  @ApiHeader({ name: "X-Tenant-Slug", required: true })
  @ApiOperation({ summary: "Remove a product from favorites" })
  removeFavorite(
    @Param("productId") productId: string,
    @CurrentBuyer() buyer: BuyerJwtPayload,
    @CurrentBuyerCustomer() ctx: any,
  ) {
    return this.catalogService.removeFavorite(buyer.sub, ctx.customerId, productId);
  }

  // ─── Stock alerts / Notify-me (P5-03) ────────────────────────────────────────

  @Get("stock-alerts")
  @UseGuards(BuyerSellerContextGuard)
  @UseInterceptors(BuyerTenantInterceptor)
  @ApiHeader({ name: "X-Tenant-Slug", required: true })
  @ApiOperation({ summary: "Product ids the buyer has a PENDING restock alert on" })
  getStockAlerts(@CurrentBuyerCustomer() ctx: any) {
    return this.stockAlertService.subscriptionsFor(ctx.customerId);
  }

  @Post("products/:productId/stock-alert")
  @HttpCode(HttpStatus.OK)
  @UseGuards(BuyerSellerContextGuard)
  @UseInterceptors(BuyerTenantInterceptor)
  @ApiHeader({ name: "X-Tenant-Slug", required: true })
  @ApiOperation({ summary: "Subscribe to a restock alert (idempotent upsert)" })
  subscribeStockAlert(@Param("productId") productId: string, @CurrentBuyerCustomer() ctx: any) {
    return this.stockAlertService.subscribe(ctx.customerId, productId, ctx.tenantId);
  }

  @Delete("products/:productId/stock-alert")
  @HttpCode(HttpStatus.OK)
  @UseGuards(BuyerSellerContextGuard)
  @UseInterceptors(BuyerTenantInterceptor)
  @ApiHeader({ name: "X-Tenant-Slug", required: true })
  @ApiOperation({ summary: "Cancel a restock alert" })
  unsubscribeStockAlert(@Param("productId") productId: string, @CurrentBuyerCustomer() ctx: any) {
    return this.stockAlertService.unsubscribe(ctx.customerId, productId);
  }

  // ─── Licenses & Authorizations (W6b — buyer self-serve) ────────────────────────

  @Get("authorizations")
  @UseGuards(BuyerSellerContextGuard)
  @UseInterceptors(BuyerTenantInterceptor)
  @ApiHeader({ name: "X-Tenant-Slug", required: true })
  @ApiOperation({
    summary: "List this seller's license-required categories with the buyer's status for each",
  })
  listAuthorizations(@CurrentBuyerCustomer() ctx: any) {
    return this.authorizationsService.listForBuyer(ctx.customerId);
  }

  @Post("authorizations")
  @HttpCode(HttpStatus.OK)
  @UseGuards(BuyerSellerContextGuard)
  @UseInterceptors(BuyerTenantInterceptor)
  @ApiHeader({ name: "X-Tenant-Slug", required: true })
  @ApiOperation({
    summary: "Submit or renew a license for review (RETAILER_SUBMITTED → PENDING_REVIEW)",
  })
  submitAuthorization(@CurrentBuyerCustomer() ctx: any, @Body() dto: SubmitAuthorizationDto) {
    return this.authorizationsService.submit(ctx.customerId, dto);
  }
}
