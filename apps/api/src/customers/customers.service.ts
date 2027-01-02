import { assertNotWalkIn, assertWalkInLoginUntouched, excludeWalkIn } from "./walk-in-protected";
import { createPaymentRowInTx, type PaymentRecorder } from "../invoices/payment-row-writer";
import { sellerDisplayName } from "../common/seller-display-name";
import {
  approvePending,
  changeLinkIf,
  disconnectBySeller,
  linkStateWhere,
} from "../buyer/link-state";
import { restoredUsernameFor } from "./restore-username";
import { resumeSchedulesOnRestore } from "../recurring-invoices/recurring-schedule";
import { buildAccountStatement, recentRefundsOf } from "./account-statement";
import { buildMyStatement, buildOperatorStatement } from "./customer-statement";
import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  ForbiddenException,
  ServiceUnavailableException,
  UnprocessableEntityException,
  Optional,
} from "@nestjs/common";
import * as crypto from "crypto";
import {
  BuyerMergeRequestStatus,
  MergeInitiator,
  type PaymentMethod,
  type Prisma,
} from "@prisma/client";
import type { PaymentRefOpts } from "../invoices/payment-ref-dedupe";
import { ConfigService } from "@nestjs/config";
import * as bcrypt from "bcrypt";
import { equalsAnyCase } from "../common/any-case";
import { assertRefsInTenant } from "../common/assert-refs-in-tenant";
import {
  priceActor,
  writeCustomerPriceTierLine,
  writeCustomerTierLine,
} from "../products/price-audit";
import { PrismaService } from "../prisma/prisma.service";
import { isInternalEmail } from "../common/internal-email";
import { assertCleanupImportedEnabled } from "./cleanup-imported-disabled";
import {
  assertNoBlockingInvoices,
  assertNoDeliveryHistory,
  assertNoMoneyRecords,
  assertNoMoneyRecordsInTx,
  assertRecordFreeInTx,
  countDeliveryHistory,
  countMoneyRecords,
  deleteCustomerRowsFkRaceAs409,
  deleteDeliveryHistoryCas,
  deleteMoneyRecordCas,
  deleteNonBlockingInvoicesCas,
  readInvoicesAssertingNoneBlocking,
} from "./customer-delete-preflight";
import { assertOrdersUnchanged, releaseLiveOrderStockInTx } from "./customer-delete-stock";
import {
  moveCustomerCollectionsRows,
  removeCustomerCollectionsRows,
} from "../collections/collections-rows-lifecycle";
import { CommissionEngineService } from "../sales-agents/commission-engine.service";
import { RegulatedLedgerService } from "../regulated/regulated-ledger.service";
import { roundMoney, remainingCapacity } from "@routeflow/pricing";
import { createAdvanceInTx, debitAdvanceBalanceInTx } from "./advance-balance-write";
import { filterAvailableAdvances, loadAvailableCreditByCustomer } from "./available-credit";
import { loadAdvanceHistory } from "./advance-history";
import { loadPaymentHistory } from "../invoices/payment-history-query";
import { assertStaffPaymentMethod } from "../invoices/payment-method-rules";
import {
  advancePaymentKey,
  keyedPayment,
  type KeyedWriterOpts,
} from "../invoices/payment-idempotency";
import { collectedDateOf, sumConfirmed } from "../invoices/payment-predicates";
import { settledInPeriodFilter } from "../invoices/settled-date-filter";
import { collectedDayOf, tenantPeriod, tenantTodayDay } from "../common/calendar-date";
import { withoutBilledPurchases } from "../common/purchase-once";
import { loadMoneyReceived } from "../invoices/money-received";
import { CREDIT_NOT_APPLICABLE } from "../invoices/invoice-status-sets";
import { assertPayable } from "../invoices/invoice-send-guard";
import { statusFromPayments } from "../invoices/invoice-status";
import { tenantTimeZone } from "../common/tenant-time-zone";
import { startOfCalendarDay } from "../common/calendar-date";
import { openBalancesByCustomer } from "./open-balances";
import { customerBalanceReadable } from "./balance-access";
import type { PermissionPrincipal } from "../auth/permissions/operator-permissions.service";
import {
  geocodeAddress,
  GeocodableAddress,
  GeocodeCoords,
  hasBlankStreet,
} from "../common/geocode.util";
import { withAdvisoryLock, LockTimeoutError, LockUnavailableError } from "../common/db-locks";
import { SCHEDULED_ROUTE_KIND_WHERE } from "../routes/route-stop-filters.util";
import { StorageService } from "../storage/storage.service";
import { compressDocument } from "../storage/compress.util";
import { CreateCustomerDto } from "./dto/create-customer.dto";
import { UpdateCustomerDto } from "./dto/update-customer.dto";
import { nextCustomerNumber, toCustomerNumber, withFreeCustomerNumber } from "./customer-number";
import { UpdateBuyerProfileDto } from "../buyer/dto/update-buyer-profile.dto";
import { omitStaffOnlyCustomerFields } from "./self-service-fields";
import { withTaxIdLast4 } from "./customer-identity";
import { type SelfServiceWriteArgs, writeSelfServiceProfile } from "./self-service-audit";
import { toCustomerOrder } from "../common/staff-only-fields";
import { customerUpdateData } from "./customer-update-data";
import { assertSafeCustomerNames, assertSafeCustomerUpdate } from "./customer-name-guard";
import { assertSafeAddress, assertSafePersonName } from "../common/text-cell-guards";
import { ChangeCustomerStatusDto } from "./dto/change-customer-status.dto";
import { CreateAddressDto } from "./dto/create-address.dto";
import { UpdateAddressDto } from "./dto/update-address.dto";
import { ListCustomersDto } from "./dto/list-customers.dto";
import { UpsertCustomerPriceDto } from "./dto/customer-price.dto";
import { JwtPayload } from "../auth/jwt-payload.interface";
import { UserRole } from "@prisma/client";
import { MeterService, MeterReading } from "../billing/meter.service";
import { PlanCatalogService } from "../billing/plan-catalog.service";
import { EntitlementAuthority } from "../billing/entitlement-authority.service";
import { EntitlementsService } from "../billing/entitlements.service";
import { PolicyService } from "../policy/policy.service";
import {
  creditCountedOf,
  creditSiteActs,
  judgeCreditAt,
  resolveCreditModeIfWired,
} from "../orders/credit-sites";
import { buildPlanGateBody, PlanGateUpgrade } from "../billing/plan-gate";
import { EmailService } from "../email/email.service";
import { addressStateFields } from "./address-state";
import { defaultAddresses, isBillingType } from "./address-state-writes";
import * as compliance from "./customer-compliance-input";
// Same grace window BillingCronService.expireGrace() clears hourly — the create()
// gate applies it synchronously rather than waiting for the cron to run.
import { GRACE_DAYS } from "../billing/plan-catalog.constants";
import { portalInviteEmail } from "./portal-invite-email";
import { revokeUserLinkTokens, revokeUserSessions } from "../auth/link-token-revocation";
import { buildCustomersCsv } from "./customers-csv";
import { API_ERROR_CODES, PLAN_GATE_FLAG_KEYS } from "../common/api-error-codes";
import { prismaFkConstraint } from "../common/prisma-unique";
import { assertProductIdNotFamily } from "../products/sellable-lines";
import { AuditService } from "../audit/audit.service";
import { recordCreditLimitChange, type CreditLimitActor } from "./credit-limit-audit";
import { lockInvoiceRowsInOrder } from "../regulated/ledger-locks";
import { advancePaymentData } from "./advance-payment-data";
import { assertAdvanceApplyGuard, type AdvanceApplyGuard } from "./advance-apply-guard";
import { ownNotes } from "../invoices/invoice-moved-from";
import { DISPUTE_FLAG_INCLUDE } from "../collections/dispute-flags";
import { isLicenceExpired, licenceZone } from "../authorizations/licence-validity";
import { assertOrderReviewed } from "../orders/offline/order-review-gate";
import { repointCustomerRefundsInTx } from "../refunds/refund-writer";

const MS_PER_DAY = 24 * 60 * 60 * 1000;

/** The address fields that place it on the map: a change to any of them re-geocodes. */
const LOCATION_FIELDS = ["line1", "line2", "city", "state", "zip"] as const;

@Injectable()
export class CustomersService {
  private readonly logger = new Logger(CustomersService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly storage: StorageService,
    private readonly meter: MeterService,
    private readonly catalog: PlanCatalogService,
    private readonly authority: EntitlementAuthority,
    private readonly commissionEngine: CommissionEngineService,
    // Every path that DESTROYS an invoice must reverse its regulated-sales
    // ledger rows first — the ledger is append-only with no FK to Invoice, so
    // once the invoice row is gone the entries can never be matched back.
    private readonly ledger: RegulatedLedgerService,
    private readonly email: EmailService,
    @Optional() private readonly audit?: AuditService,
    /** W-1963 C2: the credit mode, so a merge that takes the kept customer over the limit is recorded (never refused). */
    @Optional() private readonly policies?: PolicyService,
    @Optional() private readonly entitlements?: EntitlementsService,
  ) {}

  /**
   * MSRP writes are flag-gated INSIDE the service, not on the whole route —
   * mirrors ProductsService.assertMsrpAllowed. Callers only invoke this when
   * the DTO actually carries an `msrp` key.
   */
  private async assertMsrpAllowed(): Promise<void> {
    const tenantId = this.prisma.getTenantId();
    if (!tenantId) return; // no tenant context (e.g. SUPER_ADMIN) — nothing to gate
    // #2198: the ONE evaluation point the flag.msrp route guard uses (overrides + live-mode resolver).
    if (await this.authority.can(tenantId, "flag.msrp")) return;
    const upgrade = await this.catalog.upgradeTargetForFlag("flag.msrp").catch(() => ({
      planKey: null,
      planMonthlyPrice: null,
      addonSku: null,
      addonMonthlyPrice: null,
    }));
    throw new ForbiddenException(buildPlanGateBody("flag.msrp", upgrade));
  }

  /**
   * Geocode an address, best-effort. Wraps the shared `geocodeAddress` util with this
   * service's own API key + logger — geocoding failure NEVER fails the caller's write,
   * it just leaves lat/lng null.
   */
  private async geocodeIfPossible(addr: GeocodableAddress): Promise<GeocodeCoords | null> {
    const key = this.config.get<string>("googleMaps.apiKey") ?? "";
    return geocodeAddress(addr, key, this.logger);
  }

  /**
   * Geocode all CustomerAddress records that are missing lat/lng. Returns counts. A blank-street
   * address (no street, no city) is skipped and counted as `skipped`, never pinned to a centroid.
   */
  async geocodeAllAddresses(): Promise<{
    total: number;
    geocoded: number;
    failed: number;
    skipped: number;
  }> {
    const addresses = await this.prisma.forTenant().customerAddress.findMany({
      where: { OR: [{ lat: null }, { lng: null }] },
    });
    let geocoded = 0;
    let failed = 0;
    let skipped = 0;
    for (const addr of addresses) {
      if (hasBlankStreet(addr)) {
        skipped++;
        continue;
      }
      const coords = await this.geocodeIfPossible(addr);
      if (coords) {
        await this.prisma.forTenant().customerAddress.update({
          where: { id: addr.id },
          data: coords,
        });
        geocoded++;
      } else {
        failed++;
      }
    }
    return { total: addresses.length, geocoded, failed, skipped };
  }

  /**
   * REG-B158: the ONE where-builder for both the paginated list and the CSV
   * export — they drifted (export had no supplierOnly/deletedAt/regulated
   * clause at all) because each hand-rolled its own `where`. Also the landing
   * site for REG-B156 (unassigned) and REG-B170 (removed): list/export drift
   * on a new filter becomes unwritable, not merely tested.
   */
  private buildListWhere(query: ListCustomersDto): any {
    const where: any = {
      // Exclude supplier-only contacts (vendors imported from expense CSVs that have no orders)
      supplierOnly: false,
      // REG-B170: default excludes soft-deleted customers (RF-197); removed=1 is an explicit
      // trash view — it shows ONLY removed customers, never mixed with live ones.
      deletedAt: query.removed === "1" ? { not: null } : null,
    };
    if (query.search) {
      const q = query.search;
      const id = q.replace(/^#/, ""); // W-3739: the customer ID (imported "Customer ID"), typed with or without "#"
      where.OR = [
        { businessName: { contains: q, mode: "insensitive" } },
        { contactName: { contains: q, mode: "insensitive" } },
        { phone: { contains: q, mode: "insensitive" } },
        { email: { contains: q, mode: "insensitive" } },
        { displayName: { contains: q, mode: "insensitive" } },
        ...(id
          ? [
              { customerNumber: { contains: id, mode: "insensitive" } },
              { zohoContactId: { contains: id, mode: "insensitive" } },
            ]
          : []),
      ];
    }
    // W-1934: an exact business-name lookup (trim, case-fold), so "is this name taken" never depends on the page size.
    if (query.exactName?.trim()) {
      where.businessName = equalsAnyCase(query.exactName);
    }
    if (query.status) {
      where.user = { status: query.status };
    }
    if (query.customerType) {
      where.customerType = query.customerType;
    }
    if (query.tag) {
      where.tagAssignments = {
        some: { tagId: query.tag },
      };
    }
    // Customers authorized to sell regulated items — i.e. holding at least one authorization
    // against a license-requiring tracked category. Mirrors the `tag` relation filter above.
    if (query.regulated === "1") {
      where.authorizations = { some: { trackedCategory: { requiresLicense: true } } };
    }
    // REG-B156: no stop on a currently SCHEDULED route. Shares SCHEDULED_ROUTE_KIND_WHERE with
    // routes.service.ts's getCustomerRouteAssignments so the "Currently in" hint on the same
    // screen can never disagree with this filter about what counts as assigned.
    if (query.unassigned === "1") {
      where.routeStops = { none: { route: SCHEDULED_ROUTE_KIND_WHERE } };
    }
    return excludeWalkIn(where);
  }

  /**
   * IF-5a: `viewer` is the caller. A caller who may not open the statement (`customerBalanceReadable`) gets rows with no
   * `openBalance` key at all, never 0; no caller is treated the same way (fails closed).
   */
  async findAll(query: ListCustomersDto, viewer?: PermissionPrincipal | null) {
    const page = Number(query.page ?? 1);
    const limit = Number(query.limit ?? 20);
    const skip = (page - 1) * limit;

    const where = this.buildListWhere(query);

    // Build orderBy. F4-002: sortBy reaches Prisma's orderBy, so it MUST be an
    // allowlisted scalar column — a free-form field name lets a caller inject an
    // unknown/relation field (Prisma 500 → DoS) or probe relation ordering.
    // Non-scalar UI columns (e.g. "receivables", a retired computed column) and any
    // unknown value fall back to the safe default instead of hitting Prisma.
    const validSortFields: Record<string, string> = {
      businessName: "businessName",
      contactName: "contactName",
      displayName: "displayName",
      customerType: "customerType",
      pricingTier: "pricingTier",
      createdAt: "createdAt",
      updatedAt: "updatedAt",
    };
    // Object.hasOwn (not a bare index) so prototype keys — __proto__, constructor,
    // toString, valueOf… — can't resolve to a truthy inherited value and reach Prisma
    // as a malformed orderBy (→ 500). Unknown OR inherited → safe createdAt-desc default.
    const orderField =
      query.sortBy && Object.hasOwn(validSortFields, query.sortBy)
        ? validSortFields[query.sortBy]
        : undefined;
    const dir = query.sortDir === "asc" ? "asc" : "desc";
    // REG-B169: an id tiebreaker — createdAt (or any other sortable column)
    // can tie across many rows (a bulk import routinely shares one
    // createdAt), so a single-key orderBy leaves those rows in
    // undefined/unstable order across pages.
    const orderBy: any = orderField
      ? [{ [orderField]: dir }, { id: dir }]
      : [{ createdAt: "desc" }, { id: "desc" }];

    const include = {
      user: { select: { id: true, email: true, username: true, status: true } },
      addresses: true,
      tagAssignments: { include: { tag: true } },
      // Per-row count of regulated authorizations (badge on the "Regulated" filter).
      _count: {
        select: { authorizations: { where: { trackedCategory: { requiresLicense: true } } } },
      },
    };
    // W-3827: the customer whose number is exactly what was typed comes first; the rest follow in order, one place later.
    const customerNumber = toCustomerNumber({ value: query.search }) as string | null | undefined;
    const exact = customerNumber
      ? await this.prisma
          .forTenant()
          .customer.findFirst({ where: { AND: [where, { customerNumber }] }, include })
      : null;
    const onThisPage = exact && page === 1 ? [exact] : [];
    const [rest, total] = await Promise.all([
      this.prisma.forTenant().customer.findMany({
        where: exact ? { AND: [where, { id: { not: exact.id } }] } : where,
        include,
        skip: exact ? Math.max(0, skip - 1) : skip,
        take: limit - onThisPage.length,
        orderBy,
      }),
      this.prisma.forTenant().customer.count({ where }),
    ]);
    const data = [...onThisPage, ...rest];

    // Open balance (SA-1078 PR-5: the statement's own figure) and unusedCredits for each customer
    const customerIds = data.map((c) => c.id);

    // SA-1214 A1: "Credit" is the one available-credit total (notes + spendable advances), three bounded reads.
    const showBalance = await customerBalanceReadable(this.prisma, viewer);
    const [openBalances, creditByCustomer] = await Promise.all([
      showBalance ? openBalancesByCustomer(this.prisma, customerIds, new Date()) : null,
      loadAvailableCreditByCustomer(this.prisma.forTenant(), customerIds),
    ]);

    const enriched = data.map((c) => ({
      ...c,
      ...(openBalances ? { openBalance: roundMoney(openBalances.get(c.id) ?? 0) } : {}),
      unusedCredits: creditByCustomer.get(c.id)?.total ?? 0,
      regulatedCount: (c as any)._count?.authorizations ?? 0,
    }));

    return { data: enriched, meta: { total, page, limit, totalPages: Math.ceil(total / limit) } };
  }

  async findMyProfile(user: JwtPayload) {
    const customer = await this.prisma.forTenant().customer.findFirst({
      where: { userId: user.sub },
      include: {
        user: { select: { id: true, email: true, username: true, status: true } },
        addresses: true,
      },
    });
    if (!customer) throw new NotFoundException("Customer profile not found");
    return omitStaffOnlyCustomerFields(await withTaxIdLast4(this.prisma, customer));
  }

  async updateMyProfile(user: JwtPayload, dto: UpdateBuyerProfileDto) {
    const where = { userId: user.sub };
    const customer = await this.prisma.forTenant().customer.findFirst({ where });
    if (!customer) throw new NotFoundException("Customer profile not found");
    const args = { customerId: customer.id, actor: user, source: "customers/me" as const };
    return this.updateOwnProfile({ ...args, body: dto });
  }

  /** Self-service write for both routes: allowlisted fields only, audited (self-service-audit.ts). */
  updateOwnProfile(args: SelfServiceWriteArgs) {
    return writeSelfServiceProfile(this.prisma, (f) => this.update(args.customerId, f), args);
  }

  async getMyStatement(user: JwtPayload) {
    return buildMyStatement(this.prisma, user);
  }

  async findOne(id: string, user: JwtPayload) {
    const customer = await this.prisma.forTenant().customer.findUnique({
      where: { id },
      include: {
        user: { select: { id: true, email: true, username: true, status: true } },
        addresses: true,
        tagAssignments: { include: { tag: true } },
      },
    });
    if (!customer) throw new NotFoundException("Customer not found");
    if (
      user.role !== UserRole.OPERATOR &&
      user.role !== UserRole.TENANT_ADMIN &&
      user.role !== UserRole.DRIVER &&
      customer.userId !== user.sub
    ) {
      throw new ForbiddenException();
    }
    // A customer reading its own record gets the customer-facing shape; staff keep the row, and a driver reads the
    // row without any identity value (SA-1084). The customer and staff get the tax ID as its last 4 only.
    if (user.role === UserRole.CUSTOMER) {
      return omitStaffOnlyCustomerFields(await withTaxIdLast4(this.prisma, customer));
    }
    if (user.role === UserRole.DRIVER) return customer;
    return withTaxIdLast4(this.prisma, customer);
  }

  async create(dto: CreateCustomerDto) {
    assertSafeCustomerNames(dto); // B956: refuse a formula-led name before any read or write
    assertSafePersonName(dto); // B984: salutation / first / last name, same rule
    for (const addr of dto.addresses ?? []) assertSafeAddress(addr); // B964: every address row, before any read or write
    // Soft-cap gate: only ever blocks a BRAND-NEW create, and only once a prior
    // over-cap grace window has expired. Never blocks anything else.
    await this.assertCustomerCapNotExceeded();

    const email = dto.email?.trim() || undefined;
    // Only treat email as a uniqueness key when one was actually provided —
    // `{ email: undefined }` inside the OR would match every user.
    const existingUser = await this.prisma.forTenant().user.findFirst({
      where: { OR: [...(email ? [{ email }] : []), { username: dto.username }] },
    });
    if (existingUser)
      throw new BadRequestException({
        code: API_ERROR_CODES.CUSTOMER_EMAIL_OR_USERNAME_TAKEN,
        message: "Email or username already taken",
      });

    // User.email is required + unique per tenant; mint a non-routable internal
    // placeholder when the customer has no email. Customer.email stays null so
    // nothing customer-facing ever shows the placeholder.
    const userEmail = email ?? `no-email+${crypto.randomUUID()}@placeholder.local`;

    const tempPassword = this.generateTempPassword();
    const hashedPassword = await bcrypt.hash(tempPassword, 10);

    // Geocode addresses BEFORE opening the transaction — createMany can't carry
    // per-row computed values conditionally, and an HTTP call must never hold a DB
    // transaction open. Geocode failure never blocks the create; it just leaves
    // that row's lat/lng null (same semantics as addAddress).
    const addressCoords = dto.addresses
      ? await Promise.all(dto.addresses.map((addr) => this.geocodeIfPossible(addr)))
      : [];

    // The agent's first day is the business's day, so that day's invoice gets the agent.
    const agentFrom = dto.salesAgentId
      ? startOfCalendarDay(new Date(), await tenantTimeZone(this.prisma))
      : null;
    const result = await this.prisma.tenantTransaction(async (tx) => {
      const user = await tx.user.create({
        data: {
          email: userEmail,
          username: dto.username,
          password: hashedPassword,
          role: UserRole.CUSTOMER,
          forcePasswordChange: true,
        },
      });

      const customer = await tx.customer.create({
        data: {
          userId: user.id,
          ...(email && { email }),
          businessName: dto.businessName,
          contactName: dto.contactName,
          phone: dto.phone,
          notes: dto.notes,
          fulfillPath: dto.fulfillPath ?? "ROUTE",
          customerNumber: await nextCustomerNumber(tx, this.prisma.getTenantId()),
          ...(dto.mobile !== undefined && { mobile: dto.mobile }),
          ...(dto.customerType !== undefined && { customerType: dto.customerType }),
          ...(dto.displayName !== undefined && { displayName: dto.displayName }),
          ...(dto.salutation !== undefined && { salutation: dto.salutation }),
          ...(dto.firstName !== undefined && { firstName: dto.firstName }),
          ...(dto.lastName !== undefined && { lastName: dto.lastName }),
          ...(dto.taxId !== undefined && { taxId: dto.taxId }),
          ...(dto.isTaxExempt !== undefined && { isTaxExempt: dto.isTaxExempt }),
          ...(dto.creditLimit !== undefined && { creditLimit: dto.creditLimit }),
          ...(dto.currency !== undefined && { currency: dto.currency }),
          ...(dto.pricingTier !== undefined && { pricingTier: dto.pricingTier }),
          // "" clears to null ("use the tenant default"); a real label is stored verbatim.
          ...(dto.defaultPaymentTerms !== undefined && {
            defaultPaymentTerms: dto.defaultPaymentTerms || null,
          }),
          ...(dto.defaultDepositPercent !== undefined && {
            defaultDepositPercent: dto.defaultDepositPercent,
          }),
          ...(dto.invoiceUnitDefault !== undefined && {
            invoiceUnitDefault: dto.invoiceUnitDefault,
          }),
        },
      });

      // Sales agents & commissions: opens the customer's first attribution
      // window inside this same create tx. No entitlement check here —
      // writing an assignment for an un-flagged tenant is inert (the engine
      // never reads it while flag.sales_agents is off) and the field is only
      // surfaced in UI in PR-D. No CommissionEngineService injection needed —
      // this is a plain tx insert, not an engine call.
      if (dto.salesAgentId) {
        const agent = await tx.salesAgent.findFirst({
          where: { id: dto.salesAgentId, deletedAt: null },
          select: { id: true },
        });
        if (!agent)
          throw new BadRequestException({
            code: API_ERROR_CODES.CUSTOMER_SALES_AGENT_UNKNOWN,
            message: "Unknown sales agent",
          });
        await tx.agentAssignment.create({
          data: { customerId: customer.id, agentId: agent.id, effectiveFrom: agentFrom! },
        });
      }

      if (dto.addresses && dto.addresses.length > 0) {
        await tx.customerAddress.createMany({
          data: dto.addresses.map((addr, idx) => ({
            customerId: customer.id,
            label: addr.label,
            line1: addr.line1,
            line2: addr.line2,
            city: addr.city,
            state: addr.state,
            ...addressStateFields(addr.state, addr.zip),
            zip: addr.zip,
            isDefault: idx === 0,
            ...(addressCoords[idx] ?? {}),
          })),
        });
      }

      return {
        customer,
        // Surface the real email (null when the customer has none) — never the
        // internal placeholder minted for the User record.
        user: { id: user.id, email: email ?? null, username: user.username },
        tempPassword,
      };
    });

    // The create ALWAYS succeeds — this only opens a grace window when the new
    // count pushes the tenant over cap; it never undoes or gates the create above.
    await this.maybeStartCustomerGrace();

    return result;
  }

  // ─── Plan cap: CUSTOMERS soft-cap + grace ─────────────────────────────────

  /**
   * Soft-cap guard for CUSTOMERS, run BEFORE a create. While under cap, or
   * within an open grace window, this is a no-op — the create always proceeds.
   * It blocks ONLY a brand-new customer create, and only once a prior over-cap
   * grace window is older than {@link GRACE_DAYS} while the tenant
   * is still over cap. FAILS OPEN: any billing/catalog lookup failure (no
   * catalog, DB error) is treated as unlimited so a billing outage never blocks
   * customer creation.
   *
   * The aged window this reads is what makes the block durable:
   * `BillingCronService.expireGrace()` deliberately does NOT clear a CUSTOMERS window
   * while the tenant is over cap, because a cleared window reads here as "no grace yet"
   * and {@link maybeStartCustomerGrace} would simply open a fresh one.
   *
   * Public so the CSV/bulk contact import (`ImportService.importContacts`) gates on
   * the same rule as the single-create path instead of re-implementing it.
   */
  async assertCustomerCapNotExceeded(): Promise<void> {
    const tenantId = this.prisma.getTenantId();
    if (!tenantId) return; // no tenant context (e.g. SUPER_ADMIN) — nothing to gate

    let reading: MeterReading;
    try {
      reading = await this.meter.read(tenantId, "CUSTOMERS");
    } catch (err) {
      this.logger.warn(
        `Customer cap lookup failed for tenant ${tenantId}; failing open.`,
        err as Error,
      );
      return;
    }
    // Unlimited, or at/under cap — the create that would breach the cap is the
    // one that is always allowed to succeed (it's what starts the grace window).
    if (reading.included == null || reading.used <= reading.included) return;

    let sub: { graceStartedAt: Date | null } | null;
    try {
      sub = await this.prisma.tenantSubscription.findUnique({
        where: { tenantId },
        select: { graceStartedAt: true },
      });
    } catch (err) {
      this.logger.warn(
        `Customer cap grace lookup failed for tenant ${tenantId}; failing open.`,
        err as Error,
      );
      return;
    }
    if (!sub?.graceStartedAt) return; // over cap but no grace window yet — allow (post-create hook opens one)

    const graceAgeMs = Date.now() - sub.graceStartedAt.getTime();
    if (graceAgeMs <= GRACE_DAYS * MS_PER_DAY) return; // still within grace

    // Grace window expired and still over cap — block only this NEW create.
    const upgrade = await this.customerPackUpgrade();
    throw new ForbiddenException(buildPlanGateBody(PLAN_GATE_FLAG_KEYS.METER_CUSTOMERS, upgrade));
  }

  /**
   * Post-create hook: if the tenant is now over the CUSTOMERS cap and no grace
   * window is open, start one. Never throws — a failure here must never appear
   * to undo a customer that was already created successfully.
   *
   * Public for the same reason as {@link assertCustomerCapNotExceeded}: the CSV
   * import calls it once after its run instead of duplicating the grace logic.
   */
  async maybeStartCustomerGrace(): Promise<void> {
    const tenantId = this.prisma.getTenantId();
    if (!tenantId) return;
    try {
      const reading = await this.meter.read(tenantId, "CUSTOMERS");
      if (reading.included == null || reading.used <= reading.included) return; // unlimited or still within cap

      const sub = await this.prisma.tenantSubscription.findUnique({
        where: { tenantId },
        select: { graceStartedAt: true },
      });
      if (sub?.graceStartedAt) return; // a grace window is already open

      // upsert, not update: most tenants have NO TenantSubscription row (caps still
      // resolve for them — EntitlementsService falls back to the tenant `plan` enum), and
      // `update` would throw P2025 on every over-cap create, logging an error and never
      // recording the window. `planKey` stays null — a grace window pins nothing, so
      // snapshot-based MRR (`mrr.service.ts`, which filters `planKey != null`) ignores the
      // row. `currentPlan` must still be stamped from the tenant: its Prisma default is
      // STARTER, and platform-admin reads `currentPlan` straight out of this table (billing
      // overview + tenant detail), so a defaulted row would report a Scale tenant as Starter.
      // Same write billing.service.ts makes when it mints a row for a Stripe customer.
      const tenant = await this.prisma.tenant.findUnique({
        where: { id: tenantId },
        select: { plan: true },
      });
      const startedAt = new Date();
      await this.prisma.tenantSubscription.upsert({
        where: { tenantId },
        create: {
          tenantId,
          currentPlan: tenant?.plan ?? "STARTER",
          graceStartedAt: startedAt,
          graceMeter: "CUSTOMERS",
        },
        update: { graceStartedAt: startedAt, graceMeter: "CUSTOMERS" },
      });
    } catch (err) {
      // Best-effort: opening the grace window must never affect the (already
      // successful) customer creation.
      this.logger.error(
        `Failed to open customer-cap grace window for tenant ${tenantId}`,
        err as Error,
      );
    }
  }

  /** À-la-carte upsell target for the customer soft-cap gate (INLINE_RESOLVE). */
  private async customerPackUpgrade(): Promise<PlanGateUpgrade> {
    const empty: PlanGateUpgrade = {
      planKey: null,
      planMonthlyPrice: null,
      addonSku: "CUSTOMER_PACK_100",
      addonMonthlyPrice: null,
    };
    try {
      const version = await this.catalog.getPublishedVersion();
      const addon = version?.addonSkus.find((s) => s.sku === "CUSTOMER_PACK_100");
      return {
        ...empty,
        addonMonthlyPrice: addon?.monthlyPrice != null ? addon.monthlyPrice.toString() : null,
      };
    } catch {
      return empty; // catalog unresolvable — still name the SKU, just without a price
    }
  }

  async update(
    id: string,
    dto: UpdateCustomerDto,
    options?: compliance.CustomerUpdateOptions,
    actor?: CreditLimitActor,
  ) {
    const existing = await this.findCustomerOrThrow(id);
    // REG-B170: refuse writes to a removed customer (its page still rendered edit controls).
    if (existing.deletedAt) {
      throw new ConflictException("Restore the customer first");
    }
    assertWalkInLoginUntouched(existing, dto); // the walk-in customer's sign-in email stays fixed
    // B964's change-only license guard compares with the stored value, so the importer path reads it (SA-1084).
    const stored = options?.compliance
      ? await this.prisma
          .forTenant()
          .customer.findUnique({ where: { id }, select: { tobaccoLicenseNo: true } })
      : null;
    assertSafeCustomerUpdate(dto, { ...existing, ...stored }, options?.compliance); // B956 / B984 / B964
    const write = (db: Pick<Prisma.TransactionClient, "customer">) =>
      db.customer.update({
        where: { id },
        data: compliance.withCompliance(options, customerUpdateData(dto)),
      });
    const updated =
      dto.customerNumber && existing.tenantId && dto.customerNumber !== existing.customerNumber
        ? await withFreeCustomerNumber(this.prisma, existing, dto.customerNumber, write)
        : await write(this.prisma.forTenant() as unknown as Prisma.TransactionClient);
    await writeCustomerPriceTierLine(
      this.prisma.forTenant(),
      existing.tenantId!,
      id,
      existing.pricingTier,
      options?.justCreated ? undefined : dto.pricingTier,
      priceActor(actor?.sub, actor?.impersonatedBy),
    );
    await recordCreditLimitChange(this.audit, this.prisma.getTenantId(), existing, dto, actor);
    return updated;
  }

  /** SA-305 (2): sole consent writer, self-opening tx; never call inside a tenantTransaction. */
  readonly setCustomerConsent = (...args: compliance.ConsentArgs) =>
    compliance.writeConsentWithEvidence(this.prisma, ...args);

  async changeStatus(id: string, dto: ChangeCustomerStatusDto) {
    const customer = await this.findCustomerOrThrow(id);
    // REG-B170: changeStatus had no removed gate at all — clicking "Active" on a removed
    // customer's still-visible status buttons wrote a zombie (deletedAt set + User.status
    // ACTIVE) hidden from every list yet able to log in. Refuse instead; restore first.
    if (customer.deletedAt) {
      throw new ConflictException("Restore the customer first");
    }
    if (dto.status !== "ACTIVE") assertNotWalkIn(customer);
    // F03 slice 2 (SA-1096): deactivating a customer's login burns its live reset/verify links, same transaction.
    return this.prisma.tenantTransaction(async (tx) => {
      const updated = await tx.user.update({
        where: { id: customer.userId },
        data: { status: dto.status },
        select: { id: true, status: true },
      });
      if (dto.status !== "ACTIVE") {
        await revokeUserLinkTokens(tx, customer.userId);
        await revokeUserSessions(tx, customer.userId);
      }
      return updated;
    });
  }

  async findRoutes(id: string) {
    await this.findCustomerOrThrow(id);
    const stops = await this.prisma.forTenant().routeStop.findMany({
      where: { customerId: id },
      include: {
        route: {
          include: {
            driver: {
              select: { id: true, contactName: true, user: { select: { username: true } } },
            },
          },
        },
        customerAddress: { select: { id: true, label: true, line1: true, city: true } },
      },
      orderBy: { route: { name: "asc" } },
    });

    // Deduplicate by routeId — keep the first stop per route
    const seen = new Set<string>();
    return stops
      .filter((s) => {
        if (seen.has(s.routeId)) return false;
        seen.add(s.routeId);
        return true;
      })
      .map((s) => ({
        id: s.route.id,
        name: s.route.name,
        isActive: s.route.isActive,
        stopNumber: s.stopNumber,
        stopId: s.id,
        addressLabel: s.customerAddress?.label ?? null,
        driverName: s.route.driver?.contactName ?? s.route.driver?.user?.username ?? null,
      }));
  }

  async findOrders(id: string, user: JwtPayload) {
    const customer = await this.findCustomerOrThrow(id);
    if (
      user.role !== UserRole.OPERATOR &&
      user.role !== UserRole.TENANT_ADMIN &&
      customer.userId !== user.sub
    ) {
      throw new ForbiddenException();
    }
    const [data, total] = await Promise.all([
      this.prisma.forTenant().order.findMany({
        where: { customerId: id },
        orderBy: { createdAt: "desc" },
        take: 50,
      }),
      this.prisma.forTenant().order.count({ where: { customerId: id } }),
    ]);
    // Customer-facing fields only for the customer themself (common/staff-only-fields.ts).
    if (user.role === UserRole.CUSTOMER) await ownNotes(this.prisma.forTenant(), ...data);
    const rows = user.role === UserRole.CUSTOMER ? data.map((o) => toCustomerOrder(o)) : data;
    return { data: rows, meta: { total, page: 1, limit: 50, totalPages: Math.ceil(total / 50) } };
  }

  async addAddress(id: string, dto: CreateAddressDto) {
    await this.findCustomerOrThrow(id);
    assertSafeAddress(dto); // B964: before the geocode call and the transaction
    // Geocode before creating so lat/lng are set from the start
    const coords = await this.geocodeIfPossible(dto);
    const hasUsableState = addressStateFields(dto.state, dto.zip).stateCode !== null;
    return this.prisma.tenantTransaction(async (tx) => {
      if (dto.isDefault) {
        await tx.customerAddress.updateMany({
          where: { customerId: id },
          data: { isDefault: false },
        });
      }
      // Addendum D: with no explicit choice, a billing address becomes the default when the customer
      // has NO default address of any type, or when every default is a blank-street placeholder (a
      // "minimal", state-only address) and this one is real: the placeholder is demoted in this
      // transaction, so exactly one default remains. A default with a street or a city is never demoted, and
      // neither is a placeholder when the new address has no usable state (M1: that would lose the state the
      // placeholder carries, e.g. a bulk-set TX, and leave the customer unresolved).
      let becomesDefaultBilling = false;
      if (dto.isDefault !== true && isBillingType(dto.addressType ?? "BILLING")) {
        const defaults = await defaultAddresses(tx, id);
        const placeholders = defaults.filter((a) => hasBlankStreet(a));
        if (defaults.length === 0) becomesDefaultBilling = true;
        else if (
          !hasBlankStreet(dto) &&
          hasUsableState &&
          placeholders.length === defaults.length
        ) {
          await tx.customerAddress.updateMany({
            where: { customerId: id, isDefault: true, id: { in: placeholders.map((a) => a.id) } },
            data: { isDefault: false },
          });
          becomesDefaultBilling = true;
        }
      }
      return tx.customerAddress.create({
        data: {
          customerId: id,
          label: dto.label,
          line1: dto.line1,
          line2: dto.line2,
          city: dto.city,
          state: dto.state,
          ...addressStateFields(dto.state, dto.zip),
          zip: dto.zip,
          isDefault: dto.isDefault === true || becomesDefaultBilling,
          addressType: dto.addressType ?? "BILLING",
          ...(coords ?? {}),
        },
      });
    });
  }

  async updateAddress(id: string, addrId: string, dto: UpdateAddressDto) {
    await this.findCustomerOrThrow(id);
    // B964: a formula-led CHANGE is refused before the transaction; the stored row is read once (change-only: a legacy value echoed back passes)
    const storedAddress = await this.prisma.forTenant().customerAddress.findFirst({
      where: { id: addrId, customerId: id },
    });
    assertSafeAddress(dto, storedAddress);
    let locationChanged = false;
    const updated = await this.prisma.tenantTransaction(async (tx) => {
      if (dto.isDefault) {
        await tx.customerAddress.updateMany({
          where: { customerId: id, id: { not: addrId } },
          data: { isDefault: false },
        });
      }
      // Recompute BOTH derived columns when the state or zip CHANGED (the form resends them unchanged
      // on every save) or the code is NULL: a written code must never contradict its zip.
      const current = await tx.customerAddress.findFirst({
        where: { id: addrId, customerId: id },
        select: { line1: true, line2: true, city: true, state: true, zip: true, stateCode: true },
      });
      if (!current) throw new NotFoundException("Address not found");
      const stateChanged =
        (dto.state !== undefined && dto.state !== current.state) ||
        (dto.zip !== undefined && dto.zip !== current.zip) ||
        current.stateCode == null;
      // Only a real change to a location field moves the pin; a default/label/type-only edit (or the
      // form resending stored values) keeps lat/lng and skips the geocode. A blank resent for a null is no change.
      locationChanged = LOCATION_FIELDS.some(
        (f) => dto[f] !== undefined && (dto[f] ?? "") !== (current[f] ?? ""),
      );
      return tx.customerAddress.update({
        where: { id: addrId, customerId: id },
        data: {
          ...dto,
          ...(stateChanged
            ? addressStateFields(dto.state ?? current.state, dto.zip ?? current.zip)
            : {}),
          ...(locationChanged ? { lat: null, lng: null } : {}),
        },
      });
    });
    if (!locationChanged) return updated;
    // Re-geocode asynchronously (don't block the response)
    this.geocodeIfPossible(updated)
      .then((coords) => {
        if (coords) {
          this.prisma
            .forTenant()
            .customerAddress.update({ where: { id: addrId }, data: coords })
            .catch(() => {
              /* ignore */
            });
        }
      })
      .catch(() => {
        /* ignore */
      });
    return updated;
  }

  async deleteAddress(id: string, addrId: string) {
    await this.findCustomerOrThrow(id);
    const address = await this.prisma.forTenant().customerAddress.findFirst({
      where: { id: addrId, customerId: id },
    });
    if (!address) throw new NotFoundException("Address not found");

    // Deleting an address a live route stop points at would orphan the stop —
    // block with a clear reason instead. Both RouteStop (the route template)
    // and RouteRunStop (a scheduled run's per-stop instance) can reference it.
    const [stopCount, runStopCount] = await Promise.all([
      this.prisma.forTenant().routeStop.count({ where: { customerAddressId: addrId } }),
      this.prisma.forTenant().routeRunStop.count({ where: { customerAddressId: addrId } }),
    ]);
    if (stopCount > 0 || runStopCount > 0) {
      throw new ConflictException(
        "This address is used by a delivery route stop — remove it from the route first.",
      );
    }

    return this.prisma.tenantTransaction(async (tx) => {
      await tx.customerAddress.delete({ where: { id: addrId, customerId: id } });
      // Deleting the primary leaves the customer without one — promote the
      // oldest remaining address so isDefault always resolves to exactly one
      // row (or zero, if this was the last address).
      if (address.isDefault) {
        const oldestRemaining = await tx.customerAddress.findFirst({
          where: { customerId: id },
          orderBy: { createdAt: "asc" },
        });
        if (oldestRemaining) {
          await tx.customerAddress.update({
            where: { id: oldestRemaining.id },
            data: { isDefault: true },
          });
        }
      }
      return { success: true };
    });
  }

  private async findCustomerOrThrow(id: string) {
    const customer = await this.prisma.forTenant().customer.findUnique({ where: { id } });
    if (!customer) throw new NotFoundException("Customer not found");
    return customer;
  }

  private generateTempPassword(): string {
    const chars = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
    const raw = Array.from(crypto.randomBytes(8))
      .map((b) => chars[b % chars.length])
      .join("");
    return `${raw.slice(0, 4)}-${raw.slice(4)}`;
  }

  // ─── Operator statement ────────────────────────────────────────────────────

  /**
   * `includeExposure` (operator route only) adds creditExposure/pendingExposure (D6 / B462); the
   * keys are ABSENT otherwise — the buyer portal reuses this and must never see them.
   */
  async getStatementForOperator(customerId: string, opts?: { includeExposure?: boolean }) {
    await this.findCustomerOrThrow(customerId);
    return buildOperatorStatement(this.prisma, customerId, opts);
  }

  /** SA-1078: the account statement read; `staff` adds emailOnFile + toCollect (the buyer's own view omits them). */
  async getAccountStatement(customerId: string, opts: { staff: boolean; now?: Date }) {
    const customer = await this.findCustomerOrThrow(customerId);
    // W-3827: the portal's own page does not show the customer number yet.
    const shown = opts.staff ? customer : { ...customer, customerNumber: null };
    return buildAccountStatement(this.prisma, shown, opts);
  }

  /** PR5: the buyer portal's statement lines of refunds (no staff name), the same 30-day read as the account statement. */
  async getRecentRefunds(customerId: string, now = new Date()) {
    const customer = await this.findCustomerOrThrow(customerId);
    return recentRefundsOf(this.prisma, customer, now, await tenantTimeZone(this.prisma));
  }

  // ─── Advance payments ──────────────────────────────────────────────────────

  async createAdvancePayment(
    customerId: string,
    dto: {
      amount: number;
      method: PaymentMethod;
      reference?: string;
      checkNumber?: string; // W-1474 R2: the reference for a CHECK
      notes?: string;
      receivedAt?: string;
    },
    by: PaymentRecorder, // W-1503 K2a: `recorderOf(user, "STAFF")` from the route
    opts?: KeyedWriterOpts<any> & PaymentRefOpts,
  ) {
    // CREDIT_NOTE / ADVANCE are written only by the dedicated apply actions (they debit the source balance): refused
    // with the invoice record's message, before any read or write.
    assertStaffPaymentMethod(dto.method, "record");
    await this.findCustomerOrThrow(customerId);
    if (roundMoney(dto.amount) <= 0) throw new BadRequestException("Amount must be greater than 0");
    const data = await advancePaymentData(this.prisma, customerId, dto);
    // SA-824: a key claims as the FIRST statement of one transaction with the create and its settle, or replays the
    // stored advance. SA-837b item 2 / G4: with or without a key the create runs behind the ONE payment-reference
    // predicate and lock (keyedPayment), so an advance repeats neither an advance nor an invoice payment.
    return keyedPayment(this.prisma, advancePaymentKey(customerId, dto), opts, (o) =>
      this.prisma.tenantTransaction(async (tx) => {
        await o?.claim?.(tx);
        const created = await createAdvanceInTx(tx, data, by, { refs: [] });
        await o?.inTx?.(tx, created);
        return created;
      }),
    );
  }

  async getAdvancePayments(customerId: string) {
    await this.findCustomerOrThrow(customerId);
    const db = this.prisma.forTenant();
    const advances = await db.advancePayment.findMany({
      where: { customerId },
      orderBy: { receivedAt: "desc" },
    });
    return filterAvailableAdvances(db, advances); // B1385: an unconfirmed (DRAFT/PENDING) excess is not offered
  }

  /** B1397: the staff history card: every advance with an `available` flag (the apply list above stays filtered). */
  async getAdvancePaymentHistory(customerId: string) {
    await this.findCustomerOrThrow(customerId);
    return loadAdvanceHistory(this.prisma.forTenant(), customerId, { uses: true });
  }

  /** W-1469 H-6a: the profile History tab's payments, advances and who voided or edited (invoices/payment-history-query.ts). */
  async getPaymentHistory(customerId: string) {
    await this.findCustomerOrThrow(customerId);
    return loadPaymentHistory(this.prisma.forTenant(), customerId);
  }

  // ─── Customer Prices ───────────────────────────────────────────────────────

  async getCustomerPrices(customerId: string) {
    return this.prisma.forTenant().customerPrice.findMany({
      where: { customerId },
      include: {
        product: {
          select: {
            id: true,
            name: true,
            sku: true,
            unit: true,
            pricePerUnit: true,
            priceTier2: true,
            priceTier3: true,
            priceTier4: true,
            priceTier5: true,
            // For the Price Memory margin column (their price vs cost now).
            averageCost: true,
            unitsPerBox: true,
            // Product-level MSRP default, rendered beside the per-customer override.
            msrp: true,
          },
        },
      },
      orderBy: { createdAt: "desc" },
    });
  }

  /**
   * Partial update: only touches the field(s) the caller actually sent, so a
   * tier-only PATCH never clobbers an existing MSRP override and vice versa. A
   * row cleared of BOTH fields has nothing left to say and is deleted instead
   * of left behind empty (frees the customerId_productId unique slot).
   */
  async upsertCustomerPrice(customerId: string, dto: UpsertCustomerPriceDto, user: JwtPayload) {
    // B132: authorization before semantics and before ANY read — a non-operator must
    // not learn whether an override exists. The role set is the DELETE sibling's
    // effective set under RolesGuard's ROLE_SATISFIES (TENANT_ADMIN ⊇ OPERATOR).
    const role = user?.role as UserRole | undefined;
    const operatorLevel =
      role === UserRole.OPERATOR || role === UserRole.TENANT_ADMIN || role === UserRole.SUPER_ADMIN;
    if (!operatorLevel) {
      throw new ForbiddenException("Only operators can change a price override");
    }
    if (dto.pricingTier === undefined && dto.msrp === undefined) {
      throw new BadRequestException("Provide a pricing tier, an MSRP override, or both");
    }
    // 681 (R5-5): the route customer and the body product are stored, so both must be in this tenant (a 404, the
    // same for foreign and missing) BEFORE the MSRP gate and the family policy below.
    await assertRefsInTenant(this.prisma, {
      customerIds: [customerId],
      productIds: [dto.productId],
    });
    if (dto.msrp !== undefined) {
      await this.assertMsrpAllowed();
    }

    const existing = await this.prisma.forTenant().customerPrice.findUnique({
      where: { customerId_productId: { customerId, productId: dto.productId } },
    });

    const nextPricingTier =
      dto.pricingTier !== undefined ? dto.pricingTier : (existing?.pricingTier ?? null);
    const nextMsrp =
      dto.msrp !== undefined
        ? dto.msrp === null
          ? null
          : roundMoney(dto.msrp)
        : existing?.msrp != null
          ? Number(existing.msrp)
          : null;

    if (nextPricingTier == null && nextMsrp == null) {
      if (existing) {
        // Clearing both fields removes the row (role already gated above — B132).
        await this.prisma.forTenant().customerPrice.delete({ where: { id: existing.id } });
        await this.writeTierLine(customerId, dto.productId, existing.pricingTier, null);
      }
      return null;
    }

    await assertProductIdNotFamily(this.prisma, dto.productId, "customer price"); // B1216
    const saved = await this.prisma.forTenant().customerPrice.upsert({
      where: {
        customerId_productId: { customerId, productId: dto.productId },
      },
      create: {
        customerId,
        productId: dto.productId,
        pricingTier: nextPricingTier,
        msrp: nextMsrp,
        notes: dto.notes,
      },
      update: {
        pricingTier: nextPricingTier,
        msrp: nextMsrp,
        notes: dto.notes,
      },
      include: {
        product: {
          select: {
            id: true,
            name: true,
            sku: true,
            unit: true,
            pricePerUnit: true,
            priceTier2: true,
            priceTier3: true,
            priceTier4: true,
            priceTier5: true,
          },
        },
      },
    });
    await this.writeTierLine(customerId, dto.productId, existing?.pricingTier, nextPricingTier);
    return saved;
  }

  async deleteCustomerPrice(customerId: string, priceId: string) {
    const cp = await this.prisma.forTenant().customerPrice.findUnique({ where: { id: priceId } });
    if (!cp || cp.customerId !== customerId) {
      throw new NotFoundException("Customer price not found");
    }
    await this.prisma.forTenant().customerPrice.delete({ where: { id: priceId } });
    await this.writeTierLine(customerId, cp.productId, cp.pricingTier, null);
  }

  /** W-2963: the History line of a customer-price write, after it. */
  private writeTierLine(
    customerId: string,
    productId: string,
    from: number | null | undefined,
    to: number | null,
  ): Promise<void> {
    return writeCustomerTierLine(this.prisma.forTenant(), this.prisma.getTenantId()!, {
      customerId,
      productId,
      from: from ?? null,
      to,
    });
  }

  /**
   * B310: reading `ap.balance` and later decrementing it were two separate statements with no
   * lock between them — two concurrent applies of the SAME advance could both read the
   * balance BEFORE either decrement landed, both pass the "has remaining balance" check, and
   * both apply, driving `balance` negative (money spent twice). Serialized with the house
   * `withAdvisoryLock` primitive (`family: "order-merge"`, customer-keyed — the same
   * customer-level lock order-merges already use for money serialization; see CLAUDE.md
   * "Money discipline"), never a second in-process lock. The pre-lock read below only fetches
   * the immutable `customerId` to build the lock key — it never informs the balance decision,
   * which is re-read fresh INSIDE the lock.
   */
  async applyAdvancePaymentToInvoice(
    advancePaymentId: string,
    dto: { invoiceId: string; amount?: number },
    /** The route's customer id (`:id`): the advance must belong to this customer (B808). */
    routeCustomerId: string,
    by: PaymentRecorder, // W-1503 K2a: `recorderOf(user, "STAFF")` from the route
    guard?: AdvanceApplyGuard, // W-1491 P3: what the caller saw, checked under the lock
  ) {
    const apStub = await this.prisma.forTenant().advancePayment.findUnique({
      where: { id: advancePaymentId },
      select: { customerId: true },
    });
    // B808: an advance under another customer is the same 404 as a missing advance.
    if (!apStub || apStub.customerId !== routeCustomerId) {
      throw new NotFoundException("Advance payment not found");
    }

    // SA-968: the tenant's zone is read BEFORE the lock and the transaction (never after FOR UPDATE), once per apply.
    const zone = await tenantTimeZone(this.prisma);
    try {
      const lock = await withAdvisoryLock(
        { family: "order-merge", key: apStub.customerId, mode: "wait", waitMs: 10_000 },
        () => this.applyAdvancePaymentToInvoiceLocked(advancePaymentId, dto, zone, by, guard),
      );
      // Unreachable in practice: `mode: "wait"` either resolves acquired (fn ran) or the
      // acquire itself rejects (LockTimeoutError/LockUnavailableError, caught below) — it
      // never returns `{ acquired: false }`. Narrowed so `lock.value` type-checks.
      if (!lock.acquired) {
        throw new ServiceUnavailableException({
          code: API_ERROR_CODES.LOCK_UNAVAILABLE,
          message: "Wallet lock unavailable — retry shortly.",
        });
      }
      return lock.value;
    } catch (e) {
      if (e instanceof LockTimeoutError) {
        throw new ConflictException({
          code: API_ERROR_CODES.WALLET_LOCK_BUSY,
          message:
            "Another payment against this customer's wallet is in progress. Try again in a moment.",
        });
      }
      if (e instanceof LockUnavailableError) {
        throw new ServiceUnavailableException({
          code: API_ERROR_CODES.LOCK_UNAVAILABLE,
          message: "Wallet lock unavailable — retry shortly.",
        });
      }
      throw e;
    }
  }

  private async applyAdvancePaymentToInvoiceLocked(
    advancePaymentId: string,
    dto: { invoiceId: string; amount?: number },
    zone: string | null,
    by: PaymentRecorder,
    guard?: AdvanceApplyGuard,
  ) {
    return this.prisma.tenantTransaction(async (tx) => {
      const ap = await tx.advancePayment.findUnique({ where: { id: advancePaymentId } });
      if (!ap) throw new NotFoundException("Advance payment not found");
      if (Number(ap.balance) <= 0) {
        // W-1491 P3: a bulk row whose advance was spent meanwhile is the coded 409, like any other change since the preview
        if (guard?.exact)
          throw new ConflictException({
            code: API_ERROR_CODES.ADVANCE_BALANCE_CHANGED,
            message: "This advance was used since it was shown. Nothing was applied.",
            balance: 0,
          });
        throw new BadRequestException("Advance payment has no remaining balance");
      }
      // B1385: the server half of B839: money from a DRAFT, PENDING or VOID group is not spendable credit.
      if ((await filterAvailableAdvances(tx, [ap])).length === 0) {
        throw new BadRequestException({
          code: API_ERROR_CODES.ADVANCE_NOT_AVAILABLE,
          message:
            "This advance comes from a payment that is not confirmed yet, so it cannot be applied.",
        });
      }

      // Opus review (F39): withAdvisoryLock above only serializes concurrent applies of THIS
      // advance against EACH OTHER (keyed by customerId) — it does nothing against a totally
      // different writer of the same Invoice, e.g. a concurrent invoices.service.ts
      // `recordPayment` insert (invoices.service.ts never calls withAdvisoryLock, so that path
      // takes no such lock). Without locking the row here too, that path could still overpay
      // the invoice from the other side — the B311 race, reachable through this door instead.
      // The `SELECT ... FOR UPDATE` below is what actually conflicts with it: an ordinary
      // InsertPayment only holds `FOR KEY SHARE` on the parent Invoice row, and plain
      // `FOR UPDATE` (not the NOWAIT house primitive) is strong enough to block against that —
      // `FOR NO KEY UPDATE` would not be.
      // W-1491 P3 (D11): the lock query carries the tenant, like every other tenant-scoped read here.
      await tx.$executeRaw`SELECT id FROM "Invoice" WHERE id = ${dto.invoiceId} AND "tenantId" = ${this.prisma.getTenantId()} FOR UPDATE`;

      const inv = await tx.invoice.findUnique({
        where: { id: dto.invoiceId },
        include: { payments: true, ...DISPUTE_FLAG_INCLUDE },
      });
      if (!inv) throw new NotFoundException("Invoice not found");
      // B808: the invoice must belong to the advance's own customer (checked before any write).
      if (inv.customerId !== ap.customerId) {
        throw new BadRequestException({
          code: API_ERROR_CODES.ADVANCE_CUSTOMER_MISMATCH,
          message: "An advance payment can only be applied to an invoice of the same customer.",
        });
      }
      assertPayable(inv.status); // B1396: DRAFT / VOID / WRITTEN_OFF get the coded INVOICE_NOT_PAYABLE (mobile shows its words)
      if (CREDIT_NOT_APPLICABLE.includes(inv.status)) {
        throw new BadRequestException(
          `Cannot apply advance payment to invoice with status ${inv.status}`,
        );
      }

      if (inv.orderId) await assertOrderReviewed(tx, inv.orderId); // SA-1124 PR-1b: staff money waits for the price review

      // Ignore VOID payments (a bounced check reverses to VOID in P5-12); otherwise a
      // reversed payment would understate the balance and under-apply the advance.
      // PR-2 (check-payments B1 hardening, N4): shared remainingCapacity() — same
      // DRAFT+PAID(+PENDING) basis as the old not-void filter, zero behavior change
      // today (N4: capacity must keep counting DRAFT).
      const invoiceBalance = remainingCapacity(Number(inv.total), inv.payments);
      assertAdvanceApplyGuard(guard, {
        amount: dto.amount,
        advance: ap,
        invoice: inv,
        capacity: invoiceBalance,
      });
      const applyAmount = Math.min(Number(ap.balance), invoiceBalance, dto.amount ?? Infinity);

      if (applyAmount <= 0) throw new BadRequestException("Invoice has no outstanding balance");

      const ip = await createPaymentRowInTx(
        tx,
        {
          invoiceId: dto.invoiceId,
          amount: roundMoney(applyAmount),
          method: "ADVANCE" as any,
          advancePaymentId: ap.id,
          reference: `AP-${ap.id.slice(0, 8)}`,
        },
        by,
      );

      // W-1556: ONE conditional write (not reversed, balance >= amount). A reversal or another draw that committed
      // after the unlocked read above makes it match nothing: it throws a coded 409 and this whole tx rolls back,
      // the InvoicePayment row with it. Never catch it here.
      await debitAdvanceBalanceInTx(tx, ap.id, applyAmount, {
        refs: [
          { type: "Invoice", id: dto.invoiceId },
          { type: "InvoicePayment", id: ip.id },
        ],
      });

      // PR-2 review (routeflow-Lead, 2026-09-16): the status recompute must stay
      // CONFIRMED-basis (sumConfirmed), never `total - invoiceBalance` — that
      // capacity figure is DRAFT-inclusive (remainingCapacity), so a $40 advance
      // applied on top of a $60 DRAFT sibling was flipping a $100 invoice straight
      // to PAID off unconfirmed money. Matches credit-notes.service.ts's
      // applyCreditInTx and restoreCreditFromPaymentInTx's own basis — including
      // the roundMoney wrap (PR-2 re-review nit): without it, a float remainder
      // (e.g. 0.1 + 0.2) can leave a fully-covered invoice reading PARTIAL.
      const newPaid = roundMoney(sumConfirmed(inv.payments) + applyAmount);
      const total = Number(inv.total);
      // SA-964 §3: the ONE status predicate (tenant zone, [L-O2] NOT_PAID: a credit apply is never the deliberate overpayment).
      const newStatus = statusFromPayments(
        newPaid,
        total,
        inv.dueDate,
        inv.status,
        zone,
        "NOT_PAID",
      );

      const updatedInvoice = await tx.invoice.update({
        where: { id: dto.invoiceId },
        data: { status: newStatus, paidAt: newStatus === "PAID" ? new Date() : null },
        include: {
          customer: { select: { id: true, businessName: true } },
          items: true,
          payments: { orderBy: { createdAt: "desc" } },
        },
      });

      // Commission hook: applying an advance IS cash hitting the invoice —
      // the accrual's payable must move with it in the same tx.
      await this.commissionEngine.syncInvoiceCommissionSafe(dto.invoiceId, tx);

      // F7 (money discipline): report the SERVER's own applied amount instead of making
      // the caller re-derive it client-side (e.g. web's `Math.min(remaining, balanceDue)`,
      // which can drift from what actually got applied). Additive field — existing
      // consumers (mobile) that ignore it are unaffected.
      return { ...updatedInvoice, appliedAmount: roundMoney(applyAmount) };
    });
  }

  // ─── Contact Persons CRUD ─────────────────────────────────────────────────

  async listContactPersons(customerId: string) {
    await this.findCustomerOrThrow(customerId);
    return this.prisma.forTenant().contactPerson.findMany({
      where: { customerId },
      orderBy: [{ isPrimary: "desc" }, { createdAt: "asc" }],
    });
  }

  async addContactPerson(
    customerId: string,
    dto: {
      salutation?: string;
      firstName: string;
      lastName?: string;
      email?: string;
      phone?: string;
      mobile?: string;
      isPrimary?: boolean;
    },
  ) {
    await this.findCustomerOrThrow(customerId);
    assertSafePersonName(dto); // B984: refuse a formula-led name before any write
    return this.prisma.tenantTransaction(async (tx) => {
      if (dto.isPrimary) {
        await tx.contactPerson.updateMany({
          where: { customerId },
          data: { isPrimary: false },
        });
      }
      return tx.contactPerson.create({
        data: {
          customerId,
          salutation: dto.salutation,
          firstName: dto.firstName,
          lastName: dto.lastName,
          email: dto.email,
          phone: dto.phone,
          mobile: dto.mobile,
          isPrimary: dto.isPrimary ?? false,
        },
      });
    });
  }

  async updateContactPerson(
    customerId: string,
    contactId: string,
    dto: {
      salutation?: string;
      firstName?: string;
      lastName?: string;
      email?: string;
      phone?: string;
      mobile?: string;
      isPrimary?: boolean;
    },
  ) {
    await this.findCustomerOrThrow(customerId);
    const existing = await this.prisma.forTenant().contactPerson.findFirst({
      where: { id: contactId, customerId },
    });
    if (!existing) throw new NotFoundException("Contact person not found");
    assertSafePersonName(dto, existing); // B984: only a CHANGED name is checked

    return this.prisma.tenantTransaction(async (tx) => {
      if (dto.isPrimary) {
        await tx.contactPerson.updateMany({
          where: { customerId, id: { not: contactId } },
          data: { isPrimary: false },
        });
      }
      return tx.contactPerson.update({
        where: { id: contactId },
        data: {
          ...(dto.salutation !== undefined && { salutation: dto.salutation }),
          ...(dto.firstName !== undefined && { firstName: dto.firstName }),
          ...(dto.lastName !== undefined && { lastName: dto.lastName }),
          ...(dto.email !== undefined && { email: dto.email }),
          ...(dto.phone !== undefined && { phone: dto.phone }),
          ...(dto.mobile !== undefined && { mobile: dto.mobile }),
          ...(dto.isPrimary !== undefined && { isPrimary: dto.isPrimary }),
        },
      });
    });
  }

  async deleteContactPerson(customerId: string, contactId: string) {
    await this.findCustomerOrThrow(customerId);
    const existing = await this.prisma.forTenant().contactPerson.findFirst({
      where: { id: contactId, customerId },
    });
    if (!existing) throw new NotFoundException("Contact person not found");
    await this.prisma.forTenant().contactPerson.delete({ where: { id: contactId } });
    return { success: true };
  }

  // ─── Tags ─────────────────────────────────────────────────────────────────

  async listTags() {
    return this.prisma.forTenant().customerTag.findMany({
      orderBy: { name: "asc" },
      include: { _count: { select: { assignments: true } } },
    });
  }

  async createTag(dto: { name: string; color?: string }) {
    return this.prisma.forTenant().customerTag.create({
      data: {
        name: dto.name,
        ...(dto.color && { color: dto.color }),
      },
    });
  }

  async deleteTag(tagId: string) {
    const tag = await this.prisma.forTenant().customerTag.findUnique({ where: { id: tagId } });
    if (!tag) throw new NotFoundException("Tag not found");
    await this.prisma.forTenant().customerTag.delete({ where: { id: tagId } });
    return { success: true };
  }

  async assignTag(customerId: string, tagId: string) {
    await this.findCustomerOrThrow(customerId);
    const tag = await this.prisma.forTenant().customerTag.findUnique({ where: { id: tagId } });
    if (!tag) throw new NotFoundException("Tag not found");

    // Upsert to avoid duplicate constraint errors
    return this.prisma.forTenant().customerTagAssignment.upsert({
      where: { customerId_tagId: { customerId, tagId } },
      create: { customerId, tagId },
      update: {},
      include: { tag: true },
    });
  }

  async removeTag(customerId: string, tagId: string) {
    await this.findCustomerOrThrow(customerId);
    const assignment = await this.prisma.forTenant().customerTagAssignment.findUnique({
      where: { customerId_tagId: { customerId, tagId } },
    });
    if (!assignment) throw new NotFoundException("Tag assignment not found");
    await this.prisma.forTenant().customerTagAssignment.delete({
      where: { customerId_tagId: { customerId, tagId } },
    });
    return { success: true };
  }

  // ─── Comments ─────────────────────────────────────────────────────────────

  async listComments(customerId: string) {
    await this.findCustomerOrThrow(customerId);
    return this.prisma.forTenant().customerComment.findMany({
      where: { customerId },
      orderBy: { createdAt: "desc" },
    });
  }

  async addComment(customerId: string, userId: string, content: string) {
    await this.findCustomerOrThrow(customerId);
    if (!content || content.trim().length === 0) {
      throw new BadRequestException("Comment content cannot be empty");
    }
    return this.prisma.forTenant().customerComment.create({
      data: { customerId, userId, content: content.trim() },
    });
  }

  async deleteComment(customerId: string, commentId: string) {
    await this.findCustomerOrThrow(customerId);
    const comment = await this.prisma.forTenant().customerComment.findFirst({
      where: { id: commentId, customerId },
    });
    if (!comment) throw new NotFoundException("Comment not found");
    await this.prisma.forTenant().customerComment.delete({ where: { id: commentId } });
    return { success: true };
  }

  // ─── Income Chart ─────────────────────────────────────────────────────────

  async getIncomeChart(customerId: string) {
    await this.findCustomerOrThrow(customerId);

    // W-3064: this month and the five before it, on the business's own days
    const zone = await tenantTimeZone(this.prisma);
    const [y, m] = tenantTodayDay(zone).split("-").map(Number);
    const months = [5, 4, 3, 2, 1, 0].map((back) => new Date(Date.UTC(y, m - 1 - back, 1)));
    const dayOf = (d: Date) => d.toISOString().slice(0, 10);
    const period = tenantPeriod(
      { fromDay: dayOf(months[0]), toDay: dayOf(new Date(Date.UTC(y, m, 0))) },
      zone,
    );

    // Money received (W-2567, the same rule as getCashFlow) for this customer in the last 6 months: CONFIRMED only, never
    // a credit memo (B421), on the settledAt ?? paidAt basis (check-payments PR-2b, M2).
    const money = await loadMoneyReceived(this.prisma.forTenant(), customerId);
    const payments = await this.prisma.forTenant().invoicePayment.findMany({
      where: money.where({
        invoice: { customerId },
        ...settledInPeriodFilter(period),
      }),
      select: { id: true, status: true, amount: true, paidAt: true, settledAt: true },
    });

    // This customer's expenses in the last 6 months, as the expenses-by-customer report counts them (W-3675)
    const expenses = await withoutBilledPurchases(
      this.prisma.forTenant(),
      this.prisma.getTenantId()!,
      await this.prisma.forTenant().expense.findMany({
        where: {
          customerId,
          date: period.days,
          deletedAt: null,
        },
        select: { amount: true, date: true, vendorBillId: true },
      }),
    );

    return months.map((start) => {
      const key = dayOf(start).slice(0, 7);
      const income = payments
        .filter((p) => collectedDayOf(collectedDateOf(p) as Date, zone).startsWith(key))
        .reduce((sum, p) => sum + money.amountOf(p), 0);

      const expense = expenses
        .filter((e) => dayOf(e.date).startsWith(key))
        .reduce((sum, e) => sum + Number(e.amount), 0);

      return {
        month: start.toLocaleString("en-US", { month: "short", year: "numeric", timeZone: "UTC" }),
        income: roundMoney(income),
        expenses: roundMoney(expense),
      };
    });
  }

  // ─── Export CSV ────────────────────────────────────────────────────────────

  /** IF-5a: the same balance answer as `findAll`; a hidden balance is an empty cell. */
  async exportCustomers(
    query: ListCustomersDto,
    viewer?: PermissionPrincipal | null,
  ): Promise<string> {
    const where = this.buildListWhere(query);

    const customers = await this.prisma.forTenant().customer.findMany({
      where,
      include: {
        user: { select: { status: true } },
      },
      orderBy: { createdAt: "desc" },
    });

    // The same figure as the list and the sheet (open-balances.ts); the CSV builder only formats.
    const openBalances = (await customerBalanceReadable(this.prisma, viewer))
      ? await openBalancesByCustomer(
          this.prisma,
          customers.map((c) => c.id),
          new Date(),
        )
      : null;
    // SA-1214 A1: the same "Credit" total as the list (one batch helper, never a per-customer read).
    const credits = await loadAvailableCreditByCustomer(
      this.prisma.forTenant(),
      customers.map((c) => c.id),
    );
    return buildCustomersCsv(
      customers.map((c) => ({
        businessName: c.businessName,
        contactName: c.contactName,
        email: c.email,
        phone: c.phone,
        customerType: c.customerType,
        status: c.user?.status,
        openBalance: openBalances ? (openBalances.get(c.id) ?? 0) : undefined,
        credits: credits.get(c.id)?.total ?? 0,
      })),
    );
  }

  // ─── Merge Customers ──────────────────────────────────────────────────────

  /**
   * Effective strength of a regulated authorization, used to resolve a
   * per-category collision when merging two customers. Mirrors the guard's
   * lazy-expiry semantics: a VERIFIED row past its expiry is no stronger than an
   * EXPIRED one. Higher wins. An explicit REJECTED outranks a default NONE so a
   * deliberate denial is never silently replaced by "never asked".
   */
  private authRank(
    a: { status: string; expiresAt: Date | string | null },
    now: Date,
    zone: string | null,
  ): number {
    // B330: the one licence rule (valid through the printed day in the tenant zone), not an instant compare.
    const expired = isLicenceExpired(a.expiresAt, now, zone);
    switch (a.status) {
      case "VERIFIED":
        return expired ? 2 : 4;
      case "PENDING_REVIEW":
        return 3;
      case "EXPIRED":
        return 2;
      case "REJECTED":
        return 1;
      default:
        return 0; // NONE
    }
  }

  /** True if the secondary authorization is strictly stronger than the primary's
   * (rank, then later expiry). Ties keep the primary — the surviving customer. */
  private authSecondaryWins(
    sec: { status: string; expiresAt: Date | string | null },
    pri: { status: string; expiresAt: Date | string | null },
    now: Date = new Date(),
    zone: string | null = null,
  ): boolean {
    const rs = this.authRank(sec, now, zone);
    const rp = this.authRank(pri, now, zone);
    if (rs !== rp) return rs > rp;
    const es = sec.expiresAt ? new Date(sec.expiresAt).getTime() : -Infinity;
    const ep = pri.expiresAt ? new Date(pri.expiresAt).getTime() : -Infinity;
    return es > ep;
  }

  async mergeCustomers(primaryId: string, secondaryId: string) {
    if (primaryId === secondaryId) {
      throw new BadRequestException("Cannot merge a customer into itself");
    }

    const primary = await this.findCustomerOrThrow(primaryId);
    const secondary = await this.findCustomerOrThrow(secondaryId);
    assertNotWalkIn(primary);
    assertNotWalkIn(secondary);
    // F2: a removed customer on either side must be restored before it can be merged —
    // merging financial records onto (or off of) a tombstoned row leaves them attached to
    // an identity that is mid-removal.
    if (primary.deletedAt || secondary.deletedAt) {
      throw new ConflictException("Restore the customer first");
    }
    // W-763 (SA-903): ONE business only, checked before the transaction reads or moves anything. A SUPER_ADMIN merge runs with
    // no tenant, so `forTenant()` above is unscoped and the two rows can belong to different businesses. Refuse a
    // pair of different (or missing) tenants, and a pair the session's own tenant does not own. The message names no tenant.
    const sessionTenant = this.prisma.getTenantId() ?? null;
    if (
      !primary.tenantId ||
      primary.tenantId !== secondary.tenantId ||
      (sessionTenant !== null && primary.tenantId !== sessionTenant)
    ) {
      throw new BadRequestException({
        code: API_ERROR_CODES.CUSTOMER_MERGE_TENANT_MISMATCH,
        message: "These customers can't be merged: they don't belong to the same business.",
      });
    }
    // Narrowed by the guard above; a const keeps the narrowing inside the transaction callback below.
    const mergeTenantId: string = primary.tenantId;

    // B330: rank a licence by the one validity rule (the printed day in THIS business's zone).
    const licenceNow = new Date();
    const zone = await licenceZone(this.prisma, primary.tenantId);
    const creditCheck = await resolveCreditModeIfWired(
      {
        prisma: this.prisma,
        entitlements: this.entitlements,
        logger: this.logger,
        policies: this.policies,
      },
      primary.tenantId,
    );

    try {
      return await this.prisma.tenantTransaction(
        async (tx) => {
          // SA-893 (ROW_LOCK_ORDER, common/db-locks.ts): both customers' Returns are locked FIRST, id-sorted, before the
          // first Order row lock below. Moving orders and invoices first and the returns last was Order -> Invoice ->
          // Return, the inverse of every return path (Return -> Order): 40P01 against an inline approve on the same order.
          // NULL-safe tenant filter (SA-900): a SUPER_ADMIN merge runs with no tenant and must still lock the Returns.
          const tenantId = this.prisma.getTenantId() ?? null;
          await tx.$queryRaw`SELECT id FROM "Return" WHERE "customerId" IN (${primaryId}, ${secondaryId}) AND (${tenantId}::text IS NULL OR "tenantId" = ${tenantId}) ORDER BY id FOR UPDATE`;
          const movedIn =
            creditCheck && creditSiteActs("customer.merge", creditCheck)
              ? await creditCountedOf(tx, secondaryId)
              : 0; // W-1963 C2: before the move
          // Move orders FIRST, then invoices (SA-218, house lock order: Order before Invoice).
          // Invoices first was an Invoice → Order edge: 40P01 against any Order → Invoice writer.
          await tx.order.updateMany({
            where: { customerId: secondaryId },
            data: { customerId: primaryId },
          });
          // SA-1552: refund rows lock before notes and advances, the refund writer's order.
          await repointCustomerRefundsInTx(tx, tenantId, secondaryId, primaryId);

          // Move invoices
          await tx.invoice.updateMany({
            where: { customerId: secondaryId },
            data: { customerId: primaryId },
          });

          if (creditCheck) {
            await judgeCreditAt(
              "customer.merge",
              { db: tx, check: creditCheck, logger: this.logger, tenantId, record: true },
              {
                customerId: primaryId,
                projectedTotal: movedIn,
                moved: true,
                ref: secondaryId,
                entity: { type: "Customer", id: primaryId },
              },
            );
          }

          // Move estimates
          await tx.estimate.updateMany({
            where: { customerId: secondaryId },
            data: { customerId: primaryId },
          });

          // Move credit notes
          await tx.creditNote.updateMany({
            where: { customerId: secondaryId },
            data: { customerId: primaryId },
          });

          // Move returns
          await tx.return.updateMany({
            where: { customerId: secondaryId },
            data: { customerId: primaryId },
          });

          // Move advance payments
          await tx.advancePayment.updateMany({
            where: { customerId: secondaryId },
            data: { customerId: primaryId },
          });

          // Move expenses
          await tx.expense.updateMany({
            where: { customerId: secondaryId },
            data: { customerId: primaryId },
          });

          // Move transactions
          await tx.transaction.updateMany({
            where: { customerId: secondaryId },
            data: { customerId: primaryId },
          });

          // Portal link, sales-agent bookkeeping, buyer-portal artifacts, and delivery
          // history must be RE-POINTED to the primary, never dropped (B101): these are
          // Restrict relations, so an unconditional delete/deleteMany here either
          // destroys history (RouteRunStop's POD photos/signatures) or crashes the
          // customer.delete below with a P2003.
          //
          // CustomerLink.customerId is unique — a primary that already has a link
          // cannot also receive the secondary's, so the secondary's (now-redundant)
          // link is dropped instead of re-pointed.
          const primaryLink = await tx.customerLink.findFirst({
            where: { customerId: primaryId },
          });
          if (primaryLink) {
            await tx.customerLink.deleteMany({ where: { customerId: secondaryId } });
          } else {
            await tx.customerLink.updateMany({
              where: { customerId: secondaryId },
              data: { customerId: primaryId },
            });
          }
          // Optional-chained: these five models postdate several older tests' fixtures
          // (see the ad-hoc attachment in customers.service.spec.ts) — a real Prisma tx
          // always has them, so this is a no-op only against those older test doubles.
          await tx.agentAssignment?.updateMany({
            where: { customerId: secondaryId },
            data: { customerId: primaryId },
          });
          await tx.commissionAccrual?.updateMany({
            where: { customerId: secondaryId },
            data: { customerId: primaryId },
          });
          await tx.customerCommissionRate?.updateMany({
            where: { customerId: secondaryId },
            data: { customerId: primaryId },
          });
          await tx.buyerPaymentRequest?.updateMany({
            where: { customerId: secondaryId },
            data: { customerId: primaryId },
          });
          await tx.customerDocument?.updateMany({
            where: { customerId: secondaryId },
            data: { customerId: primaryId },
          });

          // Clean up secondary's own records before deleting
          await tx.contactPerson.deleteMany({ where: { customerId: secondaryId } });
          await tx.customerTagAssignment.deleteMany({ where: { customerId: secondaryId } });
          await tx.customerComment.deleteMany({ where: { customerId: secondaryId } });
          await tx.customerPrice.deleteMany({ where: { customerId: secondaryId } });
          await tx.customerAddress.deleteMany({ where: { customerId: secondaryId } });
          // POD photos/signatures live on RouteRunStop — re-point, never delete (B101).
          await tx.routeRunStop.updateMany({
            where: { customerId: secondaryId },
            data: { customerId: primaryId },
          });
          await tx.routeCustomer.deleteMany({ where: { customerId: secondaryId } });
          // RouteStop must be re-pointed too, NOT deleted: the run stops re-pointed just
          // above still carry their original routeStopId, and
          // RouteRunStop_routeStopId_fkey is ON DELETE RESTRICT (0_init/migration.sql) —
          // deleting the parent stops here would raise a P2003 and roll the whole merge
          // back for exactly the customers with delivery history (B101). RouteStop has no
          // (routeId, customerId) uniqueness, so a re-point can never collide.
          await tx.routeStop.updateMany({
            where: { customerId: secondaryId },
            data: { customerId: primaryId },
          });
          await tx.recurringInvoice.updateMany({
            where: { customerId: secondaryId },
            data: { customerId: primaryId },
          });
          await tx.orderTemplate.updateMany({
            where: { customerId: secondaryId },
            data: { customerId: primaryId },
          });

          // Regulated compliance: re-point the secondary's licenses/overrides to the
          // primary. Both CustomerAuthorization and AuthorizationOverride FK-cascade on
          // customer delete, so WITHOUT this the merge below would silently destroy the
          // secondary's regulated authorizations. CustomerAuthorization is unique per
          // (customerId, trackedCategoryId), so per-category collisions are resolved by
          // keeping the stronger authorization (see authSecondaryWins); the loser is
          // deleted so the re-point never trips the unique constraint.
          const [primaryAuths, secondaryAuths] = await Promise.all([
            tx.customerAuthorization.findMany({ where: { customerId: primaryId } }),
            tx.customerAuthorization.findMany({ where: { customerId: secondaryId } }),
          ]);
          const primaryAuthByCategory = new Map<string, (typeof primaryAuths)[number]>(
            primaryAuths.map((a) => [a.trackedCategoryId, a]),
          );
          for (const sec of secondaryAuths) {
            const pri = primaryAuthByCategory.get(sec.trackedCategoryId);
            if (!pri) {
              await tx.customerAuthorization.update({
                where: { id: sec.id },
                data: { customerId: primaryId },
              });
            } else if (this.authSecondaryWins(sec, pri, licenceNow, zone)) {
              await tx.customerAuthorization.delete({ where: { id: pri.id } });
              await tx.customerAuthorization.update({
                where: { id: sec.id },
                data: { customerId: primaryId },
              });
            } else {
              await tx.customerAuthorization.delete({ where: { id: sec.id } });
            }
          }
          // Overrides carry no per-category uniqueness — move them all.
          await tx.authorizationOverride.updateMany({
            where: { customerId: secondaryId },
            data: { customerId: primaryId },
          });

          // W-2358: the secondary's contact log and collections state move to the primary first (RESTRICT FKs)
          await moveCustomerCollectionsRows(tx, mergeTenantId, secondaryId, primaryId);
          // Delete secondary customer and their user
          await tx.customer.delete({ where: { id: secondaryId } });
          await tx.user.delete({ where: { id: secondary.userId } });

          // Return the primary customer
          return tx.customer.findUnique({
            where: { id: primaryId },
            include: {
              user: { select: { id: true, email: true, username: true, status: true } },
              addresses: true,
              tagAssignments: { include: { tag: true } },
            },
          });
        },
        { timeout: 30_000 },
      );
    } catch (err: any) {
      // Any relation this method's re-point list doesn't yet know about still
      // Restricts the delete above — surface it as a named 409 instead of a raw
      // P2003 escaping as a 500 (B101c).
      if (err?.code === "P2003") {
        const constraint = prismaFkConstraint(err);
        // Never the constraint name: it is internal and would show a table name to the user.
        const relation = err?.meta?.field_name ?? err?.meta?.modelName ?? "a related record";
        // W-2376: the collections rows move above, so only a contact logged mid-merge reaches these two.
        if (
          constraint === "CollectionEntry_customerId_fkey" ||
          constraint === "CustomerCollectionState_customerId_fkey"
        ) {
          throw new ConflictException({
            code: API_ERROR_CODES.CUSTOMER_MERGE_CONTACT_RACE,
            message: "A contact was just logged for this customer. Merge again.",
          });
        }
        throw new ConflictException(
          `Cannot merge customers: ${relation} still references the customer being merged away.`,
        );
      }
      throw err;
    }
  }

  // ─── Restore ───────────────────────────────────────────────────────────────

  /**
   * Restore a soft-deleted customer — the server side of the 8-second Undo
   * (unified/ux-standards.html). Clears `deletedAt` and reactivates the
   * customer's user account to `restoreStatus` (the caller passes the user's
   * pre-delete status so the undo restores exactly — e.g. a SUSPENDED customer
   * comes back SUSPENDED, not ACTIVE). Idempotent: restoring a live customer is
   * a no-op.
   *
   * `tenantId` is selected so `forTenant()`'s findUnique post-filter can reject
   * cross-tenant ids (returns null → NotFound), preventing a tenant-isolation
   * oracle.
   */
  async restoreCustomer(
    id: string,
    restoreStatus?: string,
    overrideUsername?: string,
    actorUserId?: string,
  ) {
    const customer = await this.prisma.forTenant().customer.findUnique({
      where: { id },
      select: {
        id: true,
        userId: true,
        deletedAt: true,
        tenantId: true,
        email: true,
        user: { select: { username: true, status: true } },
      },
    });
    if (!customer) throw new NotFoundException("Customer not found");
    if (!customer.deletedAt) return { success: true, restored: false };

    // F4: an explicit restoreStatus (the 8-second Undo passes the user's pre-delete
    // status) always wins. Otherwise fall back to whatever status is already on the
    // User row — post-fix, the tombstone write no longer overwrites it to INACTIVE, so
    // that row already carries the right status. The INACTIVE fallback exists only for
    // a LEGACY pre-fix tombstone (which does carry INACTIVE): those must still restore
    // to ACTIVE, exactly as master did, rather than coming back permanently INACTIVE.
    const status =
      restoreStatus === "SUSPENDED" || restoreStatus === "ACTIVE"
        ? restoreStatus
        : customer.user.status === "INACTIVE"
          ? "ACTIVE"
          : customer.user.status;

    // REG-B159: reverse the soft-delete tombstone. A pre-fix removed row carries no
    // "~removed~<id8>" suffix — nothing to strip, its username was never touched. The real
    // email always lived on Customer.email (untouched by the delete), so restoring it here
    // is correct whether or not this row was ever tombstoned; a customer created with no
    // email gets a fresh placeholder, same as create() mints for one today.
    const restoredUsername = restoredUsernameFor(id, customer.user.username, overrideUsername);
    const restoredEmail = customer.email ?? `no-email+${crypto.randomUUID()}@placeholder.local`;

    try {
      await this.prisma.tenantTransaction(async (tx) => {
        await tx.customer.update({ where: { id }, data: { deletedAt: null } });
        // F-05 (SA-290): a restore ends a pause — resume its templates from the next occurrence, not a make-up
        await resumeSchedulesOnRestore(tx, customer, actorUserId);

        // F6: a live user may have since claimed this customer's real email (a fresh
        // signup, or another restore) while this one was removed. tx is already
        // tenant-scoped (prisma.service.ts _wrapTxWithTenant injects tenantId into every
        // findFirst), so this check never crosses tenants. Falling back to a placeholder
        // here — rather than letting the write hit the @@unique([tenantId, email])
        // constraint — keeps restore from failing outright over an email collision that
        // has nothing to do with the username the caller may be retrying with.
        let emailToRestore = restoredEmail;
        if (customer.email) {
          const emailHolder = await tx.user.findFirst({
            where: { email: customer.email, id: { not: customer.userId } },
          });
          if (emailHolder) {
            emailToRestore = `no-email+${crypto.randomUUID()}@placeholder.local`;
          }
        }

        await tx.user.update({
          where: { id: customer.userId },
          data: {
            status,
            deletedAt: null,
            username: restoredUsername,
            email: emailToRestore,
          },
        });
      });
    } catch (err: any) {
      // A newer customer claimed this username or (in the unlikely race the pre-check
      // above missed) email while the original was removed.
      if (err?.code !== "P2002") throw err;
      throw new ConflictException(
        "Another customer now uses this username or email — restore with a different username",
      );
    }
    return { success: true, restored: true };
  }

  // ─── Delete ────────────────────────────────────────────────────────────────

  /**
   * RF-197: Delete a customer safely.
   *
   * Without force: rejects with ConflictException if the customer has any
   * orders, invoices, or returns — financial records must never be silently
   * destroyed.
   *
   * With force=true (operator-only): performs a soft-delete (sets deletedAt)
   * instead of a hard delete, preserving all financial records with their
   * customer FK intact.  The customer user account is also deactivated
   * (status INACTIVE) rather than deleted.  This is the contract the web's
   * "Remove customer" + 8-second Undo relies on (useSoftDeleteCustomer always
   * sends force=true, and Undo calls POST /customers/:id/restore), so force
   * must keep meaning "reversible" for every HTTP caller.
   *
   * `opts.hardDeleteWhenRecordFree` narrows force to "waive the 409 only": a
   * customer with NO financial records is still hard-deleted. Internal callers
   * only — batchDelete() uses it so a record-holding customer soft-deletes
   * while a record-free one is genuinely removed (F02b/B130).
   *
   * Previously this method unconditionally cascade-deleted all related
   * financial data in a single transaction.
   */
  async deleteCustomer(
    id: string,
    force = false,
    opts: { hardDeleteWhenRecordFree?: boolean } = {},
  ) {
    const customer = await this.prisma.forTenant().customer.findUnique({
      where: { id },
      include: { user: { select: { status: true, username: true } } },
    });
    if (!customer) throw new NotFoundException("Customer not found");
    assertNotWalkIn(customer);
    // F1: a second delete on an already-tombstoned customer must be a no-op. Without this,
    // the soft-delete branch below re-appends "~removed~<id8>" onto a username that already
    // carries the suffix (restoreCustomer only ever strips ONE), permanently mangling the
    // login identity on a repeat delete.
    if (customer.deletedAt) return { success: true, softDeleted: true };

    // Count financial records that would be orphaned by a hard delete. Deliberately
    // kind-agnostic (PR-1a review): a hard/soft customer delete counts and removes
    // every Return regardless of kind — there is no INLINE-specific record here to
    // miss (its CreditNote/OrderCreditNote rows are already covered by the credit
    // note cleanup below, same as a STANDARD return's).
    //
    // B320: a "record-free" customer (zero orders/invoices/returns) can still hold a
    // prepaid AdvancePayment balance (a deposit taken before any order existed) or a
    // surviving CreditNote (B214: deleting an invoice leaves the credit notes it
    // sourced fully spendable — so invoiceCount can be 0 while a credit note from a
    // since-deleted invoice is still open). Neither showed up in the counts above, so
    // the hard-delete path below ran unconditionally and destroyed real liabilities
    // with no soft-delete, no statement, no audit row.
    const [orderCount, invoiceCount, returnCount, advanceBalance, openCreditNotes, money, history] =
      await Promise.all([
        this.prisma.forTenant().order.count({ where: { customerId: id } }),
        this.prisma.forTenant().invoice.count({ where: { customerId: id } }),
        this.prisma.forTenant().return.count({ where: { customerId: id } }),
        this.prisma.forTenant().advancePayment.aggregate({
          where: { customerId: id },
          _sum: { balance: true },
        }),
        this.prisma.forTenant().creditNote.findMany({
          where: { customerId: id, status: { not: "VOID" } },
          select: { amount: true, amountUsed: true },
        }),
        countMoneyRecords(this.prisma.forTenant(), [id]), // #2587/SA-516: any status, any balance
        countDeliveryHistory(this.prisma.forTenant(), [id]), // #2591/SA-516b
      ]);

    const hasAdvanceBalance = Number(advanceBalance._sum.balance ?? 0) > 0.001;
    // "Open" mirrors the suggested test name: a fully-consumed (or VOID, already
    // excluded above) credit note has nothing left to lose by a hard delete.
    const hasOpenCreditNote = openCreditNotes.some(
      (cn) => Number(cn.amount) - Number(cn.amountUsed) > 0.001,
    );
    const hasMoneyRecords = money.length > 0;
    const hasDeliveryHistory = history.length > 0;
    const hasFinancialRecords =
      orderCount + invoiceCount + returnCount > 0 ||
      hasAdvanceBalance ||
      hasOpenCreditNote ||
      hasMoneyRecords ||
      hasDeliveryHistory;

    if (hasFinancialRecords && !force) {
      const parts = [
        `${orderCount} order(s)`,
        `${invoiceCount} invoice(s)`,
        `${returnCount} return(s)`,
      ];
      if (hasAdvanceBalance) parts.push("an outstanding advance balance");
      if (hasOpenCreditNote) parts.push("an open credit memo");
      if (hasMoneyRecords && !hasAdvanceBalance && !hasOpenCreditNote)
        parts.push("credit memos, payments or advance payments");
      if (hasDeliveryHistory) parts.push("delivery history");
      throw new ConflictException(
        `Cannot delete customer with existing financial records. ` +
          `Affected: ${parts.join(", ")}. ` +
          `Use force=true to soft-delete the customer account while preserving all records.`,
      );
    }

    if (hasFinancialRecords || (force && !opts.hardDeleteWhenRecordFree)) {
      // Soft-delete: mark the customer and deactivate their user account.
      // All financial records are preserved with their customerId FK intact.
      // A forced delete stays reversible unless the caller explicitly opted into
      // hardDeleteWhenRecordFree (batchDelete) — the web's Undo depends on it.
      //
      // REG-B159: also release the User row's identity. tenantId-scoped @@unique
      // constraints on email/username/googleId (tenancy.prisma) stayed occupied by a
      // merely-deactivated row, so re-adding the same shop (or a CSV re-import) always
      // collided — the real email lives on Customer.email untouched, so nothing is lost;
      // the real username is deterministically recoverable as the prefix before
      // "~removed~". isInternalEmail already treats @placeholder.local as non-routable.
      await this.prisma.tenantTransaction(async (tx) => {
        await tx.customer.update({ where: { id }, data: { deletedAt: new Date() } });
        await tx.user.update({
          where: { id: customer.userId },
          data: {
            // F4: status is deliberately left untouched — login is already refused on
            // User.deletedAt (auth.service.ts:63, :272, :440), so overwriting status to
            // INACTIVE only threw away the pre-delete status restoreCustomer needs to
            // bring back exactly (a SUSPENDED customer must come back SUSPENDED).
            deletedAt: new Date(),
            username: `${customer.user.username}~removed~${id.slice(0, 8)}`,
            email: `removed+${id}@placeholder.local`,
            // F5: googleId is deliberately left untouched — restoreCustomer never restores
            // it, so nulling it here made restore lossy for no gain.
          },
        });
        await revokeUserLinkTokens(tx, customer.userId); // F03 slice 2 (SA-1096)
      });
      return { success: true, softDeleted: true };
    }

    // Hard-delete path (only reached when there are no financial records).
    // Delete all dependent non-financial records in correct order.
    await this.prisma.tenantTransaction(async (tx) => {
      // SA-510a (3): this branch runs only for a customer the pre-flight counted record-free, but
      // that count is read OUTSIDE this tx; refuse (409, rollback) rather than destroy an invoice or
      // payment created in between.
      await assertRecordFreeInTx(tx, id);
      await assertNoMoneyRecordsInTx(tx, [id]); // #2587/SA-516
      await assertNoDeliveryHistory(tx, [id]); // #2591/SA-516b
      // B1241: orders that slipped in after the pre-flight booked stock; hand it back before they go.
      const lockedOrderIds = await releaseLiveOrderStockInTx(
        tx,
        this.prisma.getTenantId(),
        this.logger,
        [id],
      );

      // #2587/SA-516: credit notes are never destroyed (so no order links to clear either)
      await deleteMoneyRecordCas(tx.creditNote, { customerId: id });

      // Returns must be deleted BEFORE orders (Return has orderId FK on Order). Kind-agnostic
      // by design (PR-1a review) — removes every Return regardless of kind.
      const returns = await tx.return.findMany({ where: { customerId: id }, select: { id: true } });
      if (returns.length) {
        await tx.returnItem.deleteMany({ where: { returnId: { in: returns.map((r) => r.id) } } });
        await tx.return.deleteMany({ where: { customerId: id } });
      }

      // Orders and their items (must delete referencing records first)
      const orders = await tx.order.findMany({ where: { customerId: id }, select: { id: true } });
      assertOrdersUnchanged(
        orders.map((o) => o.id),
        lockedOrderIds,
      ); // B1241
      if (orders.length) {
        const orderIds = orders.map((o) => o.id);
        // Delivery mutations reference orders and order items
        await tx.deliveryMutation.deleteMany({ where: { orderId: { in: orderIds } } });
        // Transactions and their items/payments reference orders
        const transactions = await tx.transaction.findMany({
          where: { orderId: { in: orderIds } },
          select: { id: true },
        });
        if (transactions.length) {
          const txIds = transactions.map((t) => t.id);
          await deleteMoneyRecordCas(tx.payment, { transactionId: { in: txIds } });
          await tx.transactionItem.deleteMany({ where: { transactionId: { in: txIds } } });
          await tx.transaction.deleteMany({ where: { id: { in: txIds } } });
        }
        await tx.orderItem.deleteMany({ where: { orderId: { in: orderIds } } });
        await tx.order.deleteMany({ where: { id: { in: orderIds } } });
      }

      // Estimates
      const estimates = await tx.estimate.findMany({
        where: { customerId: id },
        select: { id: true },
      });
      if (estimates.length) {
        await tx.estimateItem.deleteMany({
          where: { estimateId: { in: estimates.map((e) => e.id) } },
        });
        await tx.estimate.deleteMany({ where: { customerId: id } });
      }

      // Recurring invoices
      const recurrings = await tx.recurringInvoice.findMany({
        where: { customerId: id },
        select: { id: true },
      });
      if (recurrings.length) {
        await tx.recurringInvoiceItem.deleteMany({
          where: { recurringInvoiceId: { in: recurrings.map((r) => r.id) } },
        });
        await tx.recurringInvoice.deleteMany({ where: { customerId: id } });
      }

      // Order templates
      const templates = await tx.orderTemplate.findMany({
        where: { customerId: id },
        select: { id: true },
      });
      if (templates.length) {
        await tx.orderTemplateItem.deleteMany({
          where: { templateId: { in: templates.map((t) => t.id) } },
        });
        await tx.orderTemplate.deleteMany({ where: { customerId: id } });
      }

      // Route associations (RouteRunStop references RouteStop, so delete run stops first)
      await deleteDeliveryHistoryCas(tx, [id]); // #2591: expects zero rows
      await tx.routeCustomer.deleteMany({ where: { customerId: id } });
      await tx.routeStop.deleteMany({ where: { customerId: id } });

      // Misc — Transactions that might still reference this customer directly (not via orders)
      const remainingTxns = await tx.transaction.findMany({
        where: { customerId: id },
        select: { id: true },
      });
      if (remainingTxns.length) {
        const txnIds = remainingTxns.map((t) => t.id);
        await deleteMoneyRecordCas(tx.payment, { transactionId: { in: txnIds } });
        await tx.transactionItem.deleteMany({ where: { transactionId: { in: txnIds } } });
        await tx.transaction.deleteMany({ where: { customerId: id } });
      }
      await deleteMoneyRecordCas(tx.advancePayment, { customerId: id });
      await tx.customerPrice.deleteMany({ where: { customerId: id } });
      await tx.customerAddress.deleteMany({ where: { customerId: id } });

      // Delete new related records
      await tx.contactPerson.deleteMany({ where: { customerId: id } });
      await tx.customerTagAssignment.deleteMany({ where: { customerId: id } });
      await tx.customerComment.deleteMany({ where: { customerId: id } });

      // Expenses
      await tx.expense.updateMany({ where: { customerId: id }, data: { customerId: null } });

      // Finally delete customer + user
      await removeCustomerCollectionsRows(tx, this.prisma.getTenantId(), [id]); // W-2358
      await deleteCustomerRowsFkRaceAs409(tx.customer.delete({ where: { id } })); // #2572
      await tx.user.delete({ where: { id: customer.userId } });
    });

    return { success: true };
  }

  /**
   * RF-080: Bulk customer delete.
   *
   * Before attempting any deletion the method checks every customer for PAID
   * or SENT invoices and returns a per-customer breakdown.  The entire batch
   * is blocked if any customer has such invoices — financial records from PAID
   * or SENT invoices must never be silently destroyed.
   *
   * Previously batchDelete() called deleteCustomer() in a plain loop without
   * checking invoice statuses, allowing bulk deletion to destroy PAID invoices.
   */
  async batchDelete(
    ids: string[],
  ): Promise<{ deleted: number; failed: { id: string; reason: string }[] }> {
    // #2558/SA-510a: the pre-flight breakdown (the tx-side guards live in deleteCustomer).
    await assertNoBlockingInvoices(this.prisma.forTenant(), ids);

    const failed: { id: string; reason: string }[] = [];
    let deleted = 0;
    for (const id of ids) {
      try {
        // force=true: the pre-flight above already blocked the whole batch on any
        // PAID/SENT invoice, so a customer reaching here that still holds records
        // (orders, non-PAID/SENT invoices, returns) takes deleteCustomer's
        // soft-delete branch instead of 409-ing per-id into failed[] (B130).
        // hardDeleteWhenRecordFree keeps a record-free customer a real delete —
        // force alone means "reversible" for the HTTP callers, and this batch
        // path must not inherit that.
        await this.deleteCustomer(id, true, { hardDeleteWhenRecordFree: true });
        deleted++;
      } catch (e: any) {
        failed.push({ id, reason: e?.message ?? "unknown" });
      }
    }
    return { deleted, failed };
  }

  async deleteAllCustomers(): Promise<{ deleted: number }> {
    // R2 — refuse a null tenant. forTenant() returns the UNSCOPED client and
    // tenantTransaction hands back the raw tx when there is no tenant context
    // (prisma.service.ts `if (!tenantId) return this` / `return fn(rawTx)`), so on a
    // SUPER_ADMIN token every query below — the listing, the pre-flight groupBy and
    // the wipe itself — would span EVERY tenant. A destructive bulk delete has no
    // legitimate all-tenant mode; refuse, exactly as the financial-data wipe does.
    const tenantId = this.prisma.getTenantId();
    if (!tenantId) {
      throw new ForbiddenException(
        "Deleting all customers requires a tenant context; it cannot be run across tenants.",
      );
    }

    const customers = (
      await this.prisma
        .forTenant()
        .customer.findMany({ select: { id: true, userId: true, isWalkIn: true } })
    ).filter((c) => !c.isWalkIn); // the system walk-in survives a wipe
    if (customers.length === 0) return { deleted: 0 };

    const customerIds = customers.map((c) => c.id);
    const userIds = customers.map((c) => c.userId);

    // #2558/SA-510a: the pre-flight breakdown; re-checked inside the tx, and the delete is a CAS.
    await assertNoBlockingInvoices(this.prisma.forTenant(), customerIds, { capList: true });
    await assertNoMoneyRecords(this.prisma.forTenant(), customerIds); // #2587/SA-516
    await assertNoDeliveryHistory(this.prisma.forTenant(), customerIds); // #2591/SA-516b

    await this.prisma.tenantTransaction(
      async (tx) => {
        const invoices = await readInvoicesAssertingNoneBlocking(tx, customerIds); // SA-510a (1)
        await assertNoMoneyRecordsInTx(tx, customerIds); // #2587/SA-516
        await assertNoDeliveryHistory(tx, customerIds); // #2591/SA-516b: the in-tx twin
        // B1241: the live orders booked stock; hand it back (Order rows, then Products) before anything is deleted.
        const lockedOrderIds = await releaseLiveOrderStockInTx(
          tx,
          tenantId,
          this.logger,
          customerIds,
        );
        const invoiceIds = invoices.map((i) => i.id);
        if (invoiceIds.length) {
          // Reverse each invoice's regulated-sales ledger rows BEFORE its items
          // are removed. The ledger keeps its own snapshot and has no FK to
          // Invoice, so an invoice destroyed without this leaves entries that
          // permanently overstate regulated sales and excise. Same ordering and
          // shape as invoices.service deleteInvoice. NOTE: a DRAFT invoice DOES
          // carry ledger rows — createSplitInvoices writes them at creation,
          // before the DRAFT is ever sent — so filtering by status here would
          // reintroduce the leak.
          // SA-839 F3: the Invoice rows (id order) before their ledger settles, so a concurrent
          // return cancel / credit-note void of one of them serialises with this purge.
          await lockInvoiceRowsInOrder(tx, this.prisma.getTenantId(), invoiceIds);
          for (const invoiceId of invoiceIds) {
            await this.ledger.settleRegulatedLedger(tx, { kind: "INVOICE_ZEROED", invoiceId });
          }
          await deleteMoneyRecordCas(tx.invoicePayment, { invoiceId: { in: invoiceIds } });
          await tx.invoiceItem.deleteMany({ where: { invoiceId: { in: invoiceIds } } });
        }
        await deleteNonBlockingInvoicesCas(
          tx,
          customerIds,
          invoiceIds.length,
          this.prisma.getTenantId(),
        ); // SA-510a (2)

        // #2587/SA-516: credit notes are never destroyed (so no order links to clear either)
        await deleteMoneyRecordCas(tx.creditNote, { customerId: { in: customerIds } });

        // Returns must be deleted BEFORE orders (Return has orderId FK on Order). Kind-agnostic
        // by design (PR-1a review) — removes every Return regardless of kind.
        const returns = await tx.return.findMany({
          where: { customerId: { in: customerIds } },
          select: { id: true },
        });
        if (returns.length) {
          await tx.returnItem.deleteMany({ where: { returnId: { in: returns.map((r) => r.id) } } });
          await tx.return.deleteMany({ where: { customerId: { in: customerIds } } });
        }

        const orders = await tx.order.findMany({
          where: { customerId: { in: customerIds } },
          select: { id: true },
        });
        assertOrdersUnchanged(
          orders.map((o) => o.id),
          lockedOrderIds,
        ); // B1241
        if (orders.length) {
          const orderIds = orders.map((o) => o.id);
          await tx.deliveryMutation.deleteMany({ where: { orderId: { in: orderIds } } });
          const txns = await tx.transaction.findMany({
            where: { orderId: { in: orderIds } },
            select: { id: true },
          });
          if (txns.length) {
            const txnIds = txns.map((t) => t.id);
            await deleteMoneyRecordCas(tx.payment, { transactionId: { in: txnIds } });
            await tx.transactionItem.deleteMany({ where: { transactionId: { in: txnIds } } });
            await tx.transaction.deleteMany({ where: { id: { in: txnIds } } });
          }
          await tx.orderItem.deleteMany({ where: { orderId: { in: orderIds } } });
          await tx.order.deleteMany({ where: { id: { in: orderIds } } });
        }

        const estimates = await tx.estimate.findMany({
          where: { customerId: { in: customerIds } },
          select: { id: true },
        });
        if (estimates.length) {
          await tx.estimateItem.deleteMany({
            where: { estimateId: { in: estimates.map((e) => e.id) } },
          });
          await tx.estimate.deleteMany({ where: { customerId: { in: customerIds } } });
        }

        const recurrings = await tx.recurringInvoice.findMany({
          where: { customerId: { in: customerIds } },
          select: { id: true },
        });
        if (recurrings.length) {
          await tx.recurringInvoiceItem.deleteMany({
            where: { recurringInvoiceId: { in: recurrings.map((r) => r.id) } },
          });
          await tx.recurringInvoice.deleteMany({ where: { customerId: { in: customerIds } } });
        }

        const templates = await tx.orderTemplate.findMany({
          where: { customerId: { in: customerIds } },
          select: { id: true },
        });
        if (templates.length) {
          await tx.orderTemplateItem.deleteMany({
            where: { templateId: { in: templates.map((t) => t.id) } },
          });
          await tx.orderTemplate.deleteMany({ where: { customerId: { in: customerIds } } });
        }

        await deleteDeliveryHistoryCas(tx, customerIds); // #2591: expects zero rows
        await tx.routeCustomer.deleteMany({ where: { customerId: { in: customerIds } } });
        await tx.routeStop.deleteMany({ where: { customerId: { in: customerIds } } });
        await tx.transaction.deleteMany({ where: { customerId: { in: customerIds } } });
        await deleteMoneyRecordCas(tx.advancePayment, { customerId: { in: customerIds } });
        await tx.customerPrice.deleteMany({ where: { customerId: { in: customerIds } } });
        await tx.customerAddress.deleteMany({ where: { customerId: { in: customerIds } } });

        // Delete new related records
        await tx.contactPerson.deleteMany({ where: { customerId: { in: customerIds } } });
        await tx.customerTagAssignment.deleteMany({ where: { customerId: { in: customerIds } } });
        await tx.customerComment.deleteMany({ where: { customerId: { in: customerIds } } });

        // Expenses — detach rather than delete
        await tx.expense.updateMany({
          where: { customerId: { in: customerIds } },
          data: { customerId: null },
        });

        await removeCustomerCollectionsRows(tx, this.prisma.getTenantId(), customerIds); // W-2358
        await deleteCustomerRowsFkRaceAs409(
          tx.customer.deleteMany({ where: { id: { in: customerIds } } }),
        ); // #2572
        await tx.user.deleteMany({ where: { id: { in: userIds } } });
      },
      { timeout: 60_000 },
    );

    return { deleted: customers.length };
  }

  // ─── Cleanup Imported Customers ───────────────────────────────────────────────
  // #2629: DISABLED until a real import marker exists — see cleanup-imported-disabled.ts.

  async previewImportedCleanup(): Promise<{
    toDelete: number;
    toKeep: number;
    buyers: { id: string; businessName: string }[];
  }> {
    assertCleanupImportedEnabled();
    return this.runImportedCleanupPreview();
  }

  async deleteImportedCustomers(): Promise<{ deleted: number; preserved: number }> {
    assertCleanupImportedEnabled();
    return this.runImportedCustomersCleanup();
  }

  async runImportedCleanupPreview(): Promise<{
    toDelete: number;
    toKeep: number;
    buyers: { id: string; businessName: string }[];
  }> {
    const all = await this.prisma.forTenant().customer.findMany({
      select: {
        id: true,
        businessName: true,
        customerLink: { select: { status: true } },
      },
    });
    const buyers = all.filter((c) => c.customerLink?.status === "ACTIVE");
    const toDelete = all.filter((c) => c.customerLink?.status !== "ACTIVE");
    return {
      toDelete: toDelete.length,
      toKeep: buyers.length,
      buyers: buyers.map((b) => ({ id: b.id, businessName: b.businessName })),
    };
  }

  /** #2629: the kept body, verbatim (its safety pins still run); no controller reaches it. */
  async runImportedCustomersCleanup(): Promise<{ deleted: number; preserved: number }> {
    // #2569: a destructive bulk delete has no all-tenant mode (forTenant() is UNSCOPED without a
    // tenant); refuse a null tenant exactly as deleteAllCustomers does.
    if (!this.prisma.getTenantId())
      throw new ForbiddenException("Deleting imported customers requires a tenant context.");
    const all = await this.prisma.forTenant().customer.findMany({
      select: {
        id: true,
        userId: true,
        customerLink: { select: { status: true } },
      },
    });

    const toDelete = all.filter((c) => c.customerLink?.status !== "ACTIVE");
    const preserved = all.length - toDelete.length;
    if (toDelete.length === 0) return { deleted: 0, preserved };

    const ids = toDelete.map((c) => c.id);
    const uids = toDelete.map((c) => c.userId);
    // #2569 (SA-510): the same guards as deleteAllCustomers: the pre-flight breakdown, then the
    // in-tx re-check and the compare-and-set invoice delete (customer-delete-preflight.ts).
    await assertNoBlockingInvoices(this.prisma.forTenant(), ids, { capList: true });
    await assertNoMoneyRecords(this.prisma.forTenant(), ids); // #2587/SA-516
    await assertNoDeliveryHistory(this.prisma.forTenant(), ids); // #2591/SA-516b

    await this.prisma.tenantTransaction(
      async (tx) => {
        // Invoices (DRAFT only by now: any blocking one is a 409 and a rollback here)
        const invoices = await readInvoicesAssertingNoneBlocking(tx, ids);
        await assertNoMoneyRecordsInTx(tx, ids); // #2587/SA-516
        await assertNoDeliveryHistory(tx, ids); // #2591/SA-516b: the in-tx twin
        // B1241: as deleteAllCustomers: live orders hand their booked stock back first.
        const lockedOrderIds = await releaseLiveOrderStockInTx(
          tx,
          this.prisma.getTenantId(),
          this.logger,
          ids,
        );
        const invoiceIds = invoices.map((i) => i.id);
        if (invoiceIds.length) {
          // Reverse each invoice's regulated-sales ledger rows BEFORE its items
          // are removed. The ledger keeps its own snapshot and has no FK to
          // Invoice, so an invoice destroyed without this leaves entries that
          // permanently overstate regulated sales and excise. Same ordering and
          // shape as invoices.service deleteInvoice. NOTE: a DRAFT invoice DOES
          // carry ledger rows — createSplitInvoices writes them at creation,
          // before the DRAFT is ever sent — so filtering by status here would
          // reintroduce the leak.
          // SA-839 F3: the Invoice rows (id order) before their ledger settles, so a concurrent
          // return cancel / credit-note void of one of them serialises with this purge.
          await lockInvoiceRowsInOrder(tx, this.prisma.getTenantId(), invoiceIds);
          for (const invoiceId of invoiceIds) {
            await this.ledger.settleRegulatedLedger(tx, { kind: "INVOICE_ZEROED", invoiceId });
          }
          await deleteMoneyRecordCas(tx.invoicePayment, { invoiceId: { in: invoiceIds } });
          await tx.invoiceItem.deleteMany({ where: { invoiceId: { in: invoiceIds } } });
        }
        await deleteNonBlockingInvoicesCas(tx, ids, invoiceIds.length, this.prisma.getTenantId());

        // #2587/SA-516: credit notes are never destroyed (so no order links to clear either)
        await deleteMoneyRecordCas(tx.creditNote, { customerId: { in: ids } });

        // Returns (must precede orders due to FK). Kind-agnostic by design (PR-1a
        // review) — removes every Return regardless of kind.
        const returns = await tx.return.findMany({
          where: { customerId: { in: ids } },
          select: { id: true },
        });
        if (returns.length) {
          await tx.returnItem.deleteMany({ where: { returnId: { in: returns.map((r) => r.id) } } });
          await tx.return.deleteMany({ where: { customerId: { in: ids } } });
        }

        // Orders
        const orders = await tx.order.findMany({
          where: { customerId: { in: ids } },
          select: { id: true },
        });
        assertOrdersUnchanged(
          orders.map((o) => o.id),
          lockedOrderIds,
        ); // B1241
        if (orders.length) {
          const orderIds = orders.map((o) => o.id);
          await tx.deliveryMutation.deleteMany({ where: { orderId: { in: orderIds } } });
          const txns = await tx.transaction.findMany({
            where: { orderId: { in: orderIds } },
            select: { id: true },
          });
          if (txns.length) {
            const txnIds = txns.map((t) => t.id);
            await deleteMoneyRecordCas(tx.payment, { transactionId: { in: txnIds } });
            await tx.transactionItem.deleteMany({ where: { transactionId: { in: txnIds } } });
            await tx.transaction.deleteMany({ where: { id: { in: txnIds } } });
          }
          await tx.orderItem.deleteMany({ where: { orderId: { in: orderIds } } });
          await tx.order.deleteMany({ where: { id: { in: orderIds } } });
        }

        // Estimates
        const estimates = await tx.estimate.findMany({
          where: { customerId: { in: ids } },
          select: { id: true },
        });
        if (estimates.length) {
          await tx.estimateItem.deleteMany({
            where: { estimateId: { in: estimates.map((e) => e.id) } },
          });
          await tx.estimate.deleteMany({ where: { customerId: { in: ids } } });
        }

        // Recurring invoices
        const recurrings = await tx.recurringInvoice.findMany({
          where: { customerId: { in: ids } },
          select: { id: true },
        });
        if (recurrings.length) {
          await tx.recurringInvoiceItem.deleteMany({
            where: { recurringInvoiceId: { in: recurrings.map((r) => r.id) } },
          });
          await tx.recurringInvoice.deleteMany({ where: { customerId: { in: ids } } });
        }

        // Order templates
        const templates = await tx.orderTemplate.findMany({
          where: { customerId: { in: ids } },
          select: { id: true },
        });
        if (templates.length) {
          await tx.orderTemplateItem.deleteMany({
            where: { templateId: { in: templates.map((t) => t.id) } },
          });
          await tx.orderTemplate.deleteMany({ where: { customerId: { in: ids } } });
        }

        // Route associations
        await deleteDeliveryHistoryCas(tx, ids); // #2591: expects zero rows
        await tx.routeCustomer.deleteMany({ where: { customerId: { in: ids } } });
        await tx.routeStop.deleteMany({ where: { customerId: { in: ids } } });

        // Remaining transactions
        const remainingTxns = await tx.transaction.findMany({
          where: { customerId: { in: ids } },
          select: { id: true },
        });
        if (remainingTxns.length) {
          const txnIds = remainingTxns.map((t) => t.id);
          await deleteMoneyRecordCas(tx.payment, { transactionId: { in: txnIds } });
          await tx.transactionItem.deleteMany({ where: { transactionId: { in: txnIds } } });
          await tx.transaction.deleteMany({ where: { customerId: { in: ids } } });
        }
        await deleteMoneyRecordCas(tx.advancePayment, { customerId: { in: ids } });
        await tx.customerPrice.deleteMany({ where: { customerId: { in: ids } } });
        await tx.customerAddress.deleteMany({ where: { customerId: { in: ids } } });
        await tx.contactPerson.deleteMany({ where: { customerId: { in: ids } } });
        await tx.customerTagAssignment.deleteMany({ where: { customerId: { in: ids } } });
        await tx.customerComment.deleteMany({ where: { customerId: { in: ids } } });

        // Expenses — detach rather than delete
        await tx.expense.updateMany({
          where: { customerId: { in: ids } },
          data: { customerId: null },
        });

        // CustomerLink records (FK constraint — must delete before customer rows)
        await tx.customerLink.deleteMany({ where: { customerId: { in: ids } } });

        // Finally delete customer + user rows
        await removeCustomerCollectionsRows(tx, this.prisma.getTenantId(), ids); // W-2358
        await deleteCustomerRowsFkRaceAs409(tx.customer.deleteMany({ where: { id: { in: ids } } })); // #2572
        await tx.user.deleteMany({ where: { id: { in: uids } } });
      },
      { timeout: 120_000 },
    );

    return { deleted: toDelete.length, preserved };
  }

  // ─── Buyer Portal Management ──────────────────────────────────────────────────
  // Direct Prisma queries — no BuyerModule dependency to avoid circular imports

  async sendPortalInvite(
    customerId: string,
    dto: { method: "EMAIL" | "SMS"; overrideEmail?: string },
    tenantId: string,
  ) {
    // SMS has no real transport anywhere in this codebase (the messaging
    // stack is a stub provider) — reject before any DB write rather than
    // creating an INVITED CustomerLink for a channel nothing will ever use.
    if (dto.method === "SMS") {
      throw new BadRequestException("SMS portal invites are not available yet. Use email instead.");
    }

    const customer = await this.prisma.customer.findFirst({
      where: { id: customerId, tenantId },
      include: { user: { select: { email: true } } },
    });
    if (!customer) throw new NotFoundException("Customer not found");
    assertNotWalkIn(customer);

    // Use override email first, then customer's own email, then User's login email.
    // Import sentinels (`@imported.local` / `@placeholder.local`) are non-routable —
    // filter them from ALL three sources (older clients echo the on-file address into
    // the override), so a sentinel-only customer behaves exactly like "no email on file".
    const requestedEmail = isInternalEmail(dto.overrideEmail) ? null : dto.overrideEmail;
    const onFileEmail = isInternalEmail(customer.email) ? null : customer.email;
    const loginEmail = isInternalEmail(customer.user?.email) ? null : customer.user?.email;
    const toEmail = requestedEmail ?? onFileEmail ?? loginEmail ?? null;
    if (!toEmail) {
      throw new BadRequestException(
        "Customer has no email address. Add an email or provide an override.",
      );
    }

    // `crypto` is already imported statically at the top of this file — the
    // dynamic `await import("crypto")` this replaced was pure dead weight
    // (redundant with that import) and, incidentally, threw under Jest's CJS
    // transform (`--experimental-vm-modules` required for dynamic import of a
    // built-in), which is exactly why zero tests ever exercised this method.
    const token = crypto.randomBytes(32).toString("hex");
    const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);

    await this.prisma.customerLink.upsert({
      where: { customerId },
      create: {
        customerId,
        tenantId,
        buyerAccountId: null,
        status: "INVITED",
        inviteToken: token,
        inviteExpiresAt: expiresAt,
        inviteMethod: dto.method as any,
      },
      update: {
        buyerAccountId: null,
        status: "INVITED",
        inviteToken: token,
        inviteExpiresAt: expiresAt,
        inviteMethod: dto.method as any,
        disconnectedAt: null,
        disconnectedBy: null,
        linkedAt: null,
      },
    });

    const tenantCfg = await this.prisma.tenantConfig.findFirst({
      where: { tenantId },
      select: { businessName: true },
    });
    const sellerName = sellerDisplayName(tenantCfg, null, "Your supplier");
    const webUrl = this.config.get<string>("WEB_URL") ?? "http://localhost:3001";
    const inviteUrl = `${webUrl}/buyer/invite/${token}`;

    this.logger.log(
      `Portal invite for customer ${customerId} → ${toEmail} | token ${token.slice(0, 8)}...`,
    );

    // B212-class fix (2026-09-12): this used to claim "Email sending is
    // best-effort — if no email transport, it logs only" and then never sent
    // anything at all — no EmailService call existed anywhere in this method.
    // The CustomerLink row still flipped to INVITED and the web customer page
    // renders that as "Invite Sent", so an operator believed a real email went
    // out while the customer received nothing, with no way for either of them
    // to discover the gap.
    const sendResult = await this.email.send({
      tenantId: this.prisma.getTenantId() ?? null,
      to: toEmail,
      // W-1163: the LOOK is the tenant's (finished html, so the platform path needs no `layout`).
      ...portalInviteEmail(sellerName, inviteUrl, await this.email.tenantLook()),
      // Security review Phase 2 (#824): the TRANSPORT stays the platform sender. The link is a
      // bearer account-link token; a copy must never sit in a tenant's mailbox or SMTP provider.
      senderClass: "platform",
    });

    if (!sendResult.delivered) {
      this.logger.error(
        `Portal invite email NOT delivered for customer ${customerId} (tenant ${tenantId}) ` +
          `to ${toEmail} — transport=${sendResult.transport} ` +
          `error=${sendResult.error ?? sendResult.smtpFallbackReason ?? "unknown"}. ` +
          `The CustomerLink row is still INVITED with a valid token — share the link manually ` +
          `or fix the underlying mail config and use Resend Invite.`,
      );
    }

    return {
      message: sendResult.delivered
        ? `Invite emailed to ${toEmail}.`
        : `Invite created for ${toEmail}, but the email could not be sent right now. ` +
          `Share this link manually, or fix your email settings and try Resend Invite: ${inviteUrl}`,
      inviteUrl,
      expiresAt,
      emailSent: sendResult.delivered,
    };
  }

  async resendPortalInvite(customerId: string, tenantId: string) {
    const link = await this.prisma.customerLink.findFirst({ where: { customerId, tenantId } });
    if (!link) throw new NotFoundException("No invite found for this customer");
    if (link.status === "ACTIVE") {
      throw new BadRequestException("Customer is already connected to the buyer portal");
    }
    return this.sendPortalInvite(
      customerId,
      { method: (link.inviteMethod as any) ?? "EMAIL" },
      tenantId,
    );
  }

  async disconnectPortal(customerId: string, tenantId: string) {
    const done = await disconnectBySeller(this.prisma, { customerId, tenantId });
    if (done === "not-connected") {
      return { message: "Customer is not connected to the buyer portal" };
    }
    return { message: "Customer disconnected from buyer portal. All business data preserved." };
  }

  async getPortalStatus(customerId: string, tenantId: string) {
    const link = await this.prisma.customerLink.findFirst({
      where: { customerId, tenantId },
      include: { buyerAccount: { select: { id: true, email: true, name: true } } },
    });
    if (!link) return { status: "NOT_INVITED" };
    const isPending = link.status === "PENDING_SELLER_APPROVAL";
    return {
      status: link.status,
      inviteMethod: link.inviteMethod,
      inviteExpiresAt: link.inviteExpiresAt,
      linkedAt: link.linkedAt,
      disconnectedAt: link.disconnectedAt,
      disconnectedBy: link.disconnectedBy,
      buyerAccount: link.status === "ACTIVE" ? link.buyerAccount : null,
      // Additive: who is asking, so the Buyer Portal card can say WHO wants to connect
      // while the request is pending (buyerAccount above stays gated to ACTIVE only).
      buyerName: isPending ? (link.buyerAccount?.name ?? null) : null,
      buyerEmail: isPending ? (link.buyerAccount?.email ?? null) : null,
    };
  }

  async approveBuyerRequest(customerId: string, tenantId: string) {
    const link = await this.prisma.customerLink.findFirst({
      where: { customerId, tenantId },
      include: { customer: true },
    });
    if (!link) throw new NotFoundException("No pending buyer request found");
    if (link.status !== "PENDING_SELLER_APPROVAL") {
      throw new ConflictException("This request is no longer pending");
    }
    assertNotWalkIn(link.customer);
    // Approving consumes the link slot: an inherited INVITED invite token is spent with it.
    const approved = await approvePending(this.prisma, link);
    if (!approved) throw new ConflictException("This request is no longer pending");
    return { message: "Buyer connection approved" };
  }

  async declineBuyerRequest(customerId: string, tenantId: string) {
    const link = await this.prisma.customerLink.findFirst({ where: { customerId, tenantId } });
    if (!link) throw new NotFoundException("No pending buyer request found");
    if (link.status !== "PENDING_SELLER_APPROVAL") {
      throw new ConflictException("This request is no longer pending");
    }
    const declined = (done: boolean) => {
      if (!done) throw new ConflictException("This request is no longer pending");
      return { declined: true };
    };
    // A row the seller disconnected goes back to the seller's decision: kept, DISCONNECTED, no buyer.
    if (link.disconnectedBy === "SELLER") {
      return declined(
        await changeLinkIf(this.prisma, link, {
          status: "DISCONNECTED",
          buyerAccountId: null,
          inviteToken: null,
          inviteExpiresAt: null,
        }),
      );
    }
    // A row with a LIVE invite token was an INVITED link a buyer requested against (the request keeps the token
    // so the invitee's emailed link works): revert it to INVITED and drop the requester. An expired token falls through to the delete.
    const inviteStillLive =
      !!link.inviteToken && (!link.inviteExpiresAt || link.inviteExpiresAt > new Date());
    if (inviteStillLive) {
      return declined(
        await changeLinkIf(this.prisma, link, { status: "INVITED", buyerAccountId: null }),
      );
    }
    // customerId is @unique on CustomerLink: a declined stranger must not occupy that one slot, so decline DELETES
    // the row (DISCONNECTED stays reserved for severing an ACTIVE link); a re-request creates a fresh pending row.
    const { count } = await this.prisma.customerLink.deleteMany({ where: linkStateWhere(link) });
    return declined(count === 1);
  }

  async listPendingPortalApprovals(tenantId: string) {
    const links = await this.prisma.customerLink.findMany({
      where: { tenantId, status: "PENDING_SELLER_APPROVAL" },
      include: {
        customer: {
          select: { id: true, businessName: true, contactName: true, email: true },
        },
        buyerAccount: {
          select: { id: true, email: true, name: true },
        },
      },
      orderBy: { createdAt: "asc" },
    });
    // Additive: flatten the requesting buyer's identity onto each row so consumers (the
    // web bell's pinned "Action needed" list) don't need to reach into nested relations.
    return links.map((link) => ({
      ...link,
      customerName: link.customer?.businessName || link.customer?.contactName || "Unknown customer",
      buyerName: link.buyerAccount?.name ?? null,
      buyerEmail: link.buyerAccount?.email ?? null,
      requestedAt: link.updatedAt,
    }));
  }

  // ─── Suggest buyer account merge (tenant-initiated) ───────────────────────────

  async suggestMerge(
    tenantId: string,
    primaryCustomerId: string,
    secondaryCustomerId: string,
    notes?: string,
  ) {
    if (primaryCustomerId === secondaryCustomerId) {
      throw new BadRequestException("Cannot merge a customer with itself");
    }

    const [primaryLink, secondaryLink] = await Promise.all([
      this.prisma.customerLink.findFirst({
        where: { customerId: primaryCustomerId, tenantId },
        include: { customer: { select: { businessName: true } } },
      }),
      this.prisma.customerLink.findFirst({
        where: { customerId: secondaryCustomerId, tenantId },
        include: { customer: { select: { businessName: true } } },
      }),
    ]);

    if (!primaryLink?.buyerAccountId) {
      const name = primaryLink?.customer?.businessName ?? primaryCustomerId;
      throw new UnprocessableEntityException(
        `Customer "${name}" is not connected to a buyer portal account`,
      );
    }
    if (!secondaryLink?.buyerAccountId) {
      const name = secondaryLink?.customer?.businessName ?? secondaryCustomerId;
      throw new UnprocessableEntityException(
        `Customer "${name}" is not connected to a buyer portal account`,
      );
    }
    if (primaryLink.buyerAccountId === secondaryLink.buyerAccountId) {
      throw new ConflictException("Both customers are already linked to the same buyer account");
    }

    const existing = await this.prisma.buyerMergeRequest.findFirst({
      where: {
        primaryAccountId: primaryLink.buyerAccountId,
        secondaryAccountId: secondaryLink.buyerAccountId,
        status: {
          in: [
            BuyerMergeRequestStatus.PENDING_VERIFICATION,
            BuyerMergeRequestStatus.PENDING_REVIEW,
          ],
        },
      },
    });
    if (existing) {
      throw new ConflictException("An open merge request between these accounts already exists");
    }

    const mergeRequest = await this.prisma.buyerMergeRequest.create({
      data: {
        primaryAccountId: primaryLink.buyerAccountId,
        secondaryAccountId: secondaryLink.buyerAccountId,
        status: BuyerMergeRequestStatus.PENDING_REVIEW,
        initiatedBy: MergeInitiator.TENANT,
        initiatedByTenantId: tenantId,
        initiatorNotes: notes,
      },
    });

    return {
      id: mergeRequest.id,
      status: mergeRequest.status,
      message: "Merge suggestion submitted for platform admin review.",
    };
  }

  // ── Tax-exempt document upload ───────────────────────────────────────────────

  async uploadTaxDocument(id: string, buffer: Buffer, originalName: string, mimetype: string) {
    const customer = await this.prisma.forTenant().customer.findUnique({ where: { id } });
    if (!customer) throw new NotFoundException("Customer not found");

    const compressed = await compressDocument(buffer, mimetype);
    const key = `customers/${id}/tax-documents/${crypto.randomUUID()}.${compressed.ext}`;
    await this.storage.upload(key, compressed.buffer, compressed.mimeType);

    await this.prisma.forTenant().customer.update({
      where: { id },
      data: { taxExemptDocumentKeys: { push: key } },
    });

    const url = await this.storage.presignedUrl(key);
    return { key, url };
  }

  async deleteTaxDocument(id: string, key: string): Promise<void> {
    const customer = await this.prisma.forTenant().customer.findUnique({ where: { id } });
    if (!customer) throw new NotFoundException("Customer not found");
    if (!(customer as any).taxExemptDocumentKeys?.includes(key)) {
      throw new NotFoundException("Document not found on this customer");
    }
    await this.storage.delete(key);
    await this.prisma.forTenant().customer.update({
      where: { id },
      data: {
        taxExemptDocumentKeys: {
          set: (customer as any).taxExemptDocumentKeys.filter((k: string) => k !== key),
        },
      },
    });
  }

  async getTaxDocumentUrls(id: string): Promise<{ key: string; url: string }[]> {
    const customer = await this.prisma.forTenant().customer.findUnique({ where: { id } });
    if (!customer) throw new NotFoundException("Customer not found");
    const keys: string[] = (customer as any).taxExemptDocumentKeys ?? [];
    return Promise.all(
      keys.map(async (key) => ({ key, url: await this.storage.presignedUrl(key) })),
    );
  }

  // ── Generic customer documents ──────────────────────────────────────────────

  async uploadCustomerDocument(
    id: string,
    buffer: Buffer,
    originalName: string,
    mimetype: string,
    docType: string,
    uploadedById?: string,
  ) {
    const customer = await this.prisma.forTenant().customer.findUnique({ where: { id } });
    if (!customer) throw new NotFoundException("Customer not found");

    const compressed = await compressDocument(buffer, mimetype);
    const key = `customers/${id}/documents/${crypto.randomUUID()}.${compressed.ext}`;
    await this.storage.upload(key, compressed.buffer, compressed.mimeType);

    const doc = await this.prisma.forTenant().customerDocument.create({
      data: {
        customerId: id,
        storageKey: key,
        originalName,
        mimeType: compressed.mimeType,
        sizeBytes: compressed.buffer.length,
        docType,
        uploadedById: uploadedById ?? null,
      },
    });

    const url = await this.storage.presignedUrl(key);
    return {
      id: doc.id,
      docType: doc.docType,
      originalName: doc.originalName,
      mimeType: doc.mimeType,
      sizeBytes: doc.sizeBytes,
      createdAt: doc.createdAt,
      url,
    };
  }

  async listCustomerDocuments(id: string) {
    const customer = await this.prisma.forTenant().customer.findUnique({ where: { id } });
    if (!customer) throw new NotFoundException("Customer not found");
    const docs = await this.prisma.forTenant().customerDocument.findMany({
      where: { customerId: id },
      orderBy: { createdAt: "desc" },
    });
    return Promise.all(
      docs.map(async (d) => ({
        id: d.id,
        docType: d.docType,
        originalName: d.originalName,
        mimeType: d.mimeType,
        sizeBytes: d.sizeBytes,
        createdAt: d.createdAt,
        url: await this.storage.presignedUrl(d.storageKey),
      })),
    );
  }

  async deleteCustomerDocument(customerId: string, docId: string): Promise<void> {
    const doc = await this.prisma.forTenant().customerDocument.findFirst({
      where: { id: docId, customerId },
    });
    if (!doc) throw new NotFoundException("Document not found");
    await this.storage.delete(doc.storageKey).catch(() => {});
    await this.prisma.forTenant().customerDocument.delete({ where: { id: docId } });
  }
}
