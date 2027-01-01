import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from "@nestjs/common";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { IdempotencyService } from "../common/idempotency.service";
import { keyedCreate, unkeyed } from "../common/keyed-create";
import { keyedInvoice } from "../invoices/invoice-door-replay";
import { numberYear } from "../common/number-year";
import { assertSellableLines } from "../products/sellable-lines";
import { EstimateStatus, PriceType } from "@prisma/client";
import { assertRefsInTenant } from "../common/assert-refs-in-tenant";
import { PrismaService } from "../prisma/prisma.service";
import { repriced } from "../orders/priced-at";
import {
  computeLineSubtotal,
  decideStaffOverride,
  getTierPrice,
  isSpecialPrice,
  round4,
  roundMoney,
  withinStaffOverrideTolerance,
  type DiscountTaxBase,
} from "@routeflow/pricing";
import {
  ESTIMATE_EMAIL_FROM,
  ESTIMATE_MOVES,
  canMoveEstimate,
  type EstimateAction,
} from "./estimate-moves";
import { loadMsrpMap } from "../common/msrp";
import { discountModeOf, stampDiscountMode } from "../common/discount-tax-mode";
import { configuredTaxRateFraction } from "../common/tax-rate";
import { assertNsfLinesUntaxed } from "../invoices/nsf-line-tax-guard";
import { EntitlementsService } from "../billing/entitlements.service";
import { EntitlementAuthority } from "../billing/entitlement-authority.service";
import { RegulatedLedgerService } from "../regulated/regulated-ledger.service";
import { defaultSaleFulfilmentKind } from "../orders/default-sale-fulfilment";
import { SellingRestrictionsService } from "../selling-restrictions/selling-restrictions.service";
import * as iGate from "../invoices/invoice-restriction-gate";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import {
  LINE_NAME_PRODUCT_SELECT,
  displayLineDescription,
  withFamilyNames,
} from "../invoices/invoice-line-name";
import { buildManualInvoiceLines } from "../invoices/manual-invoice-lines";
import { configReaderOf, seedLineGrouping } from "../invoices/invoice-line-grouping";
import { loadManualLineContext, zeroExemptCategoryTax } from "../invoices/manual-invoice-context";
import { packAtSaleByProduct, toSaleLedgerLines } from "../invoices/pack-at-sale";
import { resolveLineUnits } from "../products/line-units";
import {
  estimateAcceptedOn,
  estimateConvertLineItems,
  stampConvertedLinePrices,
} from "./estimate-convert-lines";
import { loadTierBaseline } from "../invoices/invoice-line-override";
import { calendarDayRange, localInstantRange } from "../common/calendar-date";
import { tenantTimeZone } from "../common/tenant-time-zone";
import { startOfCalendarDay } from "../common/calendar-date";
import { NumberingService } from "../import/numbering.service";
import {
  assertMoneyInvariantsOrThrow,
  sumInvoiceTotalsStrict,
  assertNoNegativeLineSubtotal,
} from "../common/money-invariants.util";
import { assertNoUnitAwareLines } from "../orders/unit-aware-guard";
import { customerPricing } from "../orders/units-prices-v2";
import {
  CreateEstimateDto,
  CreateEstimateItemDto,
  UpdateEstimateDto,
} from "./dto/create-estimate.dto";
import { priceEditAllowedFor } from "../auth/permissions/price-edit";
import { stampInvoicePositions } from "../invoices/invoice-line-position";
import { assertCustomPricesAllowed, assertPriceEditAllowed } from "../orders/staff-override";
import { describeUniqueViolation, uniqueViolationOn } from "../common/prisma-unique";

/** A line as a create or draft-edit request sends it; `id` names the held line an edit re-sends. */
type EstimateLineInput = CreateEstimateItemDto & { id?: string };

/** A draft's stored line, as the price-rights check reads it (a re-sent, unchanged price is no new authoring). */
interface HeldEstimateLine {
  id: string;
  productId: string | null;
  unitPrice: number;
}

/** The one refusal for editing an estimate that is not a draft. */
const notDraftRefusal = (status: string) =>
  new BadRequestException(
    `${status.charAt(0)}${status.slice(1).toLowerCase()} estimates cannot be edited. Move the estimate back to draft first.`,
  );

/**
 * B79: issueDate is optional and, unlike expiresAt, has no legacy loose-parse behavior to preserve — validate the shape
 * before touching the DB so a malformed value 400s instead of writing Invalid Date or a misparsed date.
 */
function parseIssueDate(value: string | null | undefined): Date | undefined {
  if (value == null) return undefined;
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new BadRequestException("issueDate must be YYYY-MM-DD");
  }
  const d = new Date(`${value}T00:00:00.000Z`);
  // The regex alone accepts an out-of-range day/month (e.g. "2026-02-31"), which Date's day-rollover then silently
  // turns into "2026-03-03" instead of failing — round-trip through ISO and compare to catch that class.
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== value) {
    throw new BadRequestException("issueDate must be YYYY-MM-DD");
  }
  return d;
}

/** The answer of POST /estimates. */
const CREATED_INCLUDE = {
  customer: { select: { id: true, businessName: true } },
  items: true,
} as const;

@Injectable()
export class EstimatesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly entitlements: EntitlementsService,
    private readonly numbering: NumberingService,
    private readonly ledger: RegulatedLedgerService,
    private readonly sellingRestrictions: SellingRestrictionsService,
    // #2198/SA-397: flag.msrp asks the same evaluation point as the route guard.
    private readonly authority: EntitlementAuthority,
    @Optional() private readonly idempotency?: IdempotencyService,
  ) {}

  private readonly logger = new Logger(EstimatesService.name);

  /** #2198/SA-397: flag.msrp asks EntitlementAuthority, the same evaluation point as the route guard. */
  private async msrpEnabled(tenantId: string | null | undefined): Promise<boolean> {
    return !!tenantId && (await this.authority.can(tenantId, "flag.msrp"));
  }

  /**
   * B70 / SA-1263: the atomic claim for every estimate status move. One UPDATE both guards and writes, so only one of
   * two concurrent calls wins; NotFoundException if the estimate is missing, BadRequestException if its status is not
   * one `ESTIMATE_MOVES[action]` lists. The guard is an allowlist (`in`): a status nobody listed (CONVERTED, VOID,
   * or a value added later) has no move, so no action can reopen it. B70 is that rule for CONVERTED: it is absorbing,
   * or send/decline/accept would launder it back to ACCEPTED and convert would mint a second invoice. VOID is absorbing
   * for the same reason: a voided quote must never reach convert. A revert also counts the revision in the same UPDATE.
   *
   * W-2474: the email path passes a `guard` (its own from-list and the `updatedAt` the email was rendered from). A guarded
   * miss is returned, never thrown, so the caller can say what happened (the row's status, or null when it is gone).
   */
  private async claimTransition(
    id: string,
    action: Exclude<EstimateAction, "edit" | "convert">,
    to: EstimateStatus,
    refusal: (humanizedActualStatus: string) => string,
    guard?: { from: readonly EstimateStatus[]; updatedAt: Date },
  ): Promise<{ missStatus: EstimateStatus | null } | undefined> {
    const r = await this.prisma.forTenant().estimate.updateMany({
      where: {
        id,
        status: { in: [...(guard?.from ?? ESTIMATE_MOVES[action])] },
        ...(guard ? { updatedAt: guard.updatedAt } : {}),
      },
      data: action === "revert" ? { status: to, revision: { increment: 1 } } : { status: to },
    });
    if (r.count === 1) return undefined;
    const row = await this.prisma.forTenant().estimate.findFirst({
      where: { id },
    });
    if (guard) return { missStatus: row?.status ?? null };
    if (!row) throw new NotFoundException("Estimate not found");
    // Name the row's REAL current status, not whichever exclusion member the
    // caller wrote the message around — refusing a repeat void/decline of an
    // already-DECLINED row must say Declined, not always claim "Converted".
    // Humanized (Title case) to match the pre-existing message style, since
    // the enum itself is upper-case ("CONVERTED", "DECLINED").
    const humanStatus = row.status.charAt(0) + row.status.slice(1).toLowerCase();
    throw new BadRequestException(refusal(humanStatus));
  }

  /**
   * The next `EST-<year>-####` number, from the SAME per-tenant-year primitive the
   * invoice series uses (fix-round-2.md D2). The inline scan this replaces was the
   * condemned B100 generator verbatim: `orderBy { estimateNumber: "desc" }` on TEXT
   * (so `EST-2026-10000` sorted below `EST-2026-9999` and the series stuck at the
   * 4-digit wall) over a `startsWith` filter that only the `forTenant()` extension
   * scoped. Format is preserved byte-for-byte — prefix "EST-", the year segment, and
   * `padStart(4)` widening rather than truncating past 9999 — because
   * `DEFAULTS.ESTIMATE` is `{ prefix: "EST-", padding: 4 }` and `format()` emits
   * `${prefix}${year}-${padded}` whenever `year > 0`. Reserved in reserveNext's own
   * short transaction: a rollback after this call leaves a gap in the series.
   */
  private async nextEstNumber() {
    const tenantId = this.prisma.getTenantId() ?? undefined;
    const year = await numberYear(this.prisma, tenantId);
    return this.numbering.reserveNext("ESTIMATE", { year, tenantId });
  }

  /** `key` (W-3715): a repeat of the same create answers the first estimate and uses no number. */
  createOnce(dto: CreateEstimateDto, actor: JwtPayload, key?: string) {
    return keyedCreate({
      prisma: this.prisma,
      idempotency: this.idempotency,
      key,
      scope: "estimateCreate",
      body: dto,
      what: "estimate",
      idField: "savedEstimateId",
      load: (id) =>
        this.prisma.forTenant().estimate.findFirst({
          where: { id, status: { not: "VOID" } },
          include: CREATED_INCLUDE,
        }),
      make: (keyed) => this.create(dto, actor, keyed),
    });
  }

  async create(dto: CreateEstimateDto, actor: JwtPayload, keyed = unkeyed) {
    const discountStamp = stampDiscountMode(); // W-989: one instant for the mode and the insert
    const issueDate = parseIssueDate(dto.issueDate);
    const priced = await this.priceEstimate(dto.customerId, dto.items ?? [], actor, [], {
      discount: Number((dto as any).discount ?? 0),
      discountBase: discountStamp.discountMode, // SA-1141 R3: a new quote is stamped now
    });

    try {
      const estimateNumber = await this.nextEstNumber();
      const write = keyed((tx) =>
        tx.estimate.create({
          data: {
            createdAt: discountStamp.createdAt, // W-989
            estimateNumber,
            customerId: dto.customerId,
            status: "DRAFT",
            subtotal: priced.subtotal,
            taxAmount: priced.tax,
            discount: priced.discount,
            total: priced.total,
            issueDate,
            expiresAt: dto.expiresAt
              ? new Date(dto.expiresAt)
              : dto.expiryDate
                ? new Date(dto.expiryDate)
                : null,
            notes: dto.notes,
            terms: dto.terms,
            items: { create: priced.itemsData },
          },
          include: CREATED_INCLUDE,
        }),
      );
      return await this.prisma.tenantTransaction(write);
    } catch (err: any) {
      // B277 pin (cause-ruling.md §2 D5): reserveNext is already collision-guarded,
      // so this is a zero-risk consistency catch — same shape as convertToInvoice's
      // P2002 catch below, applied to the estimate number instead of the invoice one.
      // The try also spans `items: { create: itemsData }`, so only a P2002 whose
      // constraint actually names estimateNumber is a number conflict; anything
      // else propagates untouched, and every P2002 leaves a log line.
      if (err?.code === "P2002") {
        this.logger.warn(
          `Estimate create failed customer=${dto.customerId} code=P2002 target=${describeUniqueViolation(err)}`,
        );
        if (uniqueViolationOn(err, "Estimate_tenantId_estimateNumber_key", { exact: true }))
          throw new ConflictException("Estimate number conflict — please retry.");
      }
      throw err;
    }
  }

  /**
   * Edit a DRAFT estimate: customer, dates, notes, terms and (replace-all) lines. The lines are priced by the SAME
   * `priceEstimate` create runs, so a draft edit and a fresh quote store the same price for the same input. Omitted
   * `items` re-prices the held lines as they stand (a customer change moves their tier prices). Only a DRAFT is
   * editable: a sent or accepted quote goes back to draft first (`revertToDraft`), a converted or void one never.
   */
  async update(id: string, dto: UpdateEstimateDto, actor: JwtPayload) {
    const held = await this.prisma.forTenant().estimate.findUnique({
      where: { id },
      include: { items: true },
    });
    if (!held) throw new NotFoundException("Estimate not found");
    if (!canMoveEstimate(held.status, "edit")) throw notDraftRefusal(held.status);

    const issueDate = dto.issueDate !== undefined ? parseIssueDate(dto.issueDate) : undefined;
    const customerId = dto.customerId ?? held.customerId;
    // A held price was judged against its customer. Under a new customer every held typed price is a new price for
    // them, so no line counts as unchanged and the price-rights checks run again (#4386 read A, M1).
    const heldLines: HeldEstimateLine[] =
      customerId !== held.customerId
        ? []
        : held.items.map((it: any) => ({
            id: it.id,
            productId: it.productId ?? null,
            unitPrice: Number(it.unitPrice),
          }));
    // No `items`: the held lines as they stand. A held typed price (DISCOUNTED / MANUAL, or a custom line) is re-sent
    // as typed; a tier-priced line is re-priced at the (possibly new) customer's tier, exactly as create would.
    const items: EstimateLineInput[] =
      dto.items ??
      held.items.map((it: any) => ({
        id: it.id,
        productId: it.productId ?? undefined,
        description: it.description,
        qty: Number(it.qty),
        boxes: it.boxes ?? undefined,
        pieces: it.pieces ?? undefined,
        ...(!it.productId || it.priceType === "DISCOUNTED" || it.priceType === "MANUAL"
          ? { unitPrice: Number(it.unitPrice) }
          : {}),
      }));
    const priced = await this.priceEstimate(customerId, items, actor, heldLines, {
      discount: Number(held.discount ?? 0),
      discountBase: discountModeOf(held), // a draft edit keeps the quote's own discount mode
    });

    const header = {
      customerId,
      subtotal: priced.subtotal,
      taxAmount: priced.tax,
      discount: priced.discount,
      total: priced.total,
      ...(issueDate !== undefined ? { issueDate } : {}),
      ...(dto.expiresAt !== undefined
        ? { expiresAt: dto.expiresAt ? new Date(dto.expiresAt) : null }
        : {}),
      ...(dto.notes !== undefined ? { notes: dto.notes.trim() || null } : {}),
      ...(dto.terms !== undefined ? { terms: dto.terms.trim() || null } : {}),
    };
    await this.prisma.tenantTransaction(async (tx) => {
      // The claim is the authority: a draft sent (or edited) between the read above and here is refused, never
      // silently overwritten with lines priced for a document the customer has already seen.
      const claimed = await tx.estimate.updateMany({
        where: { id, status: { in: [...ESTIMATE_MOVES.edit] } },
        data: header,
      });
      if (claimed.count !== 1) {
        const now = await tx.estimate.findFirst({ where: { id }, select: { status: true } });
        if (!now) throw new NotFoundException("Estimate not found");
        throw notDraftRefusal(now.status);
      }
      await tx.estimateItem.deleteMany({ where: { estimateId: id } });
      await tx.estimateItem.createMany({
        // W-3965: a line made again at its old price is as old as it was
        data: priced.itemsData.map((it, i) => {
          const was = held.items.find((h) => h.id === items[i].id);
          return { ...it, estimateId: id, createdAt: repriced(was, it).pricedAt };
        }),
      });
    });
    return this.findOne(id);
  }

  /**
   * Bring a SENT or ACCEPTED estimate back to DRAFT so it can be revised and sent again, counting the revision in the
   * same claim ("Rev 2" once it is sent again). A CONVERTED estimate has an invoice and stays converted; a DECLINED one
   * is also how a void is stored until A2, so it stays closed (A2 opens it, with Mark as void beside it).
   */
  async revertToDraft(id: string) {
    await this.claimTransition(
      id,
      "revert",
      "DRAFT",
      (status) => `${status} estimates cannot be moved back to draft`,
    );
    return this.findOne(id);
  }

  /**
   * The ONE line-pricing path for an estimate (create and draft edit). `held` are the draft's stored lines on an edit:
   * a line re-sent with its held id, product and price is no new authoring (SA-1034: "a resubmitted, unchanged line is
   * no authoring"), so neither price-rights check runs for it.
   */
  private async priceEstimate(
    customerId: string,
    items: EstimateLineInput[],
    actor: JwtPayload,
    held: HeldEstimateLine[],
    /** The quote's discount and its discount mode: a new quote is stamped now, a draft edit keeps its own. */
    totalsOpts: { discount: number; discountBase: DiscountTaxBase },
  ) {
    // 681 (R5-5): the estimate stores its customer and each item's productId; prove both in this tenant (one 404 for
    // foreign or missing) before any policy read and before the write.
    await assertRefsInTenant(this.prisma, {
      customerIds: [customerId],
      productIds: items.map((i) => i.productId),
    });
    const customer = await this.prisma
      .forTenant()
      .customer.findUnique({ where: { id: customerId } });
    if (!customer) throw new NotFoundException("Customer not found");

    const tenantId = this.prisma.getTenantId();
    const heldById = new Map(held.map((h) => [h.id, h]));
    const unchanged = (i: EstimateLineInput) => {
      const h = i.id ? heldById.get(i.id) : undefined;
      return (
        !!h &&
        h.productId === (i.productId ?? null) &&
        i.unitPrice != null &&
        withinStaffOverrideTolerance(Number(i.unitPrice), h.unitPrice)
      );
    };
    const authoring = items.filter((i) => !unchanged(i));
    // A custom line has no product to price it: its typed price is required (it would otherwise write NaN).
    if (items.some((i) => !i.productId && i.unitPrice == null)) {
      throw new BadRequestException("A custom line needs a price");
    }
    // SA-1034 rules 4-5: a custom estimate line, and a typed catalog price off the customer's price, are staff-typed
    // prices. The capability is read once here, before the write, and only when a NEW or changed line types a price.
    // The actor is required: the controller is the only caller.
    const needsPriceRights = authoring.some((i) => !i.productId || i.unitPrice != null);
    const priceEditAllowed =
      !needsPriceRights ||
      (await priceEditAllowedFor(this.prisma, actor, "EstimatesService.priceEstimate"));
    assertCustomPricesAllowed(authoring, priceEditAllowed);
    // H5: a quote is taxed the way an invoice is - the tenant rate and the customer's exempt flag, today.
    const taxRate = await configuredTaxRateFraction(this.prisma);
    const isTaxExempt = !!customer.isTaxExempt;

    // Load products for items that reference a product
    const productIds = items.map((i) => i.productId).filter((p): p is string => !!p);
    const products =
      productIds.length > 0
        ? await this.prisma.forTenant().product.findMany({
            where: { id: { in: productIds } },
            include: { parent: { select: { name: true } } }, // the family's name: a variant line reads "<Family> - <Variant>"
          })
        : [];
    const productMap = new Map(products.map((p) => [p.id, p]));
    assertSellableLines(products); // WS8: a FAMILY is never a line

    // Load per-product tier overrides for this customer
    const customerPrices =
      productIds.length > 0
        ? await this.prisma.forTenant().customerPrice.findMany({
            where: { customerId, productId: { in: productIds } },
          })
        : [];
    // S19: tier maps + (flag.units_prices_v2 only) the customer's typed pack prices; flag off = master's values.
    const svc = { prisma: this.prisma, entitlements: this.entitlements };
    const pc = await customerPricing(svc, customerId, productIds, customer, customerPrices);
    const { defaultTier, cpMap } = pc;

    let subtotal = 0;
    const itemsData = items.map((i) => {
      const product = i.productId ? productMap.get(i.productId) : null;
      // B645 / line-units-callsites ratchet: read this ONCE and reuse it below
      // (qty resolution, computeLineSubtotal, and the B645 snapshot on the
      // returned item) rather than re-reading `product.unitsPerBox` at each
      // site — keeps this file's direct-read count at the ratchet's baseline
      // instead of adding a third counted read for the same value.
      const productUnitsPerBox = product?.unitsPerBox ?? null;

      // Resolve qty from boxes/pieces when provided
      let qty = Number(i.qty);
      if (product && (i.boxes != null || i.pieces != null)) {
        const unitsPerBox = Number(productUnitsPerBox ?? 0);
        qty = (i.boxes ?? 0) * unitsPerBox + (i.pieces ?? 0);
      }

      let unitPrice: number;
      let priceType: PriceType = PriceType.STANDARD;
      let originalPrice: number | null = null;

      if (product) {
        // Resolve tier: per-product override > customer default tier
        const tierForProduct = cpMap.get(product.id) ?? defaultTier;
        const layer = pc.layer(product);
        const tierPrice = layer?.price ?? getTierPrice(product, tierForProduct);
        const listPrice = layer?.listPrice ?? Number(product.pricePerUnit);
        // H5: a typed override is money - cents, like every other written price
        const overridePrice = i.unitPrice != null ? roundMoney(Number(i.unitPrice)) : null;

        const specialPrice = isSpecialPrice(tierForProduct, listPrice, layer?.price);

        if (overridePrice != null) {
          // The staff-override rule every sale path uses (@routeflow/pricing), judged against the CUSTOMER's price:
          // within half a cent of it is that price (no override); below list is DISCOUNTED, at or above list MANUAL.
          const d = decideStaffOverride({
            overridePrice,
            baselinePrice: tierPrice,
            listPrice,
            isSpecialTier: specialPrice,
          });
          const overridden = d.priceType === "DISCOUNTED" || d.priceType === "MANUAL";
          // SA-1034 rule 5: a typed price off the customer's price is a staff price override (a held one re-sent is not).
          if (overridden && !unchanged(i)) assertPriceEditAllowed(priceEditAllowed);
          unitPrice = d.unitPrice;
          // S19 R2: the customer's own price above the unit's list, echoed back, stays the sticky upsell's twin.
          priceType =
            layer?.aboveList && d.priceType === "SPECIAL"
              ? PriceType.MANUAL
              : PriceType[d.priceType];
          originalPrice = d.originalPrice;
        } else if (specialPrice) {
          unitPrice = tierPrice;
          // S19 R2: the customer's own price above the unit's list is the sticky upsell's twin
          priceType = layer?.aboveList ? PriceType.MANUAL : PriceType.SPECIAL;
          originalPrice = listPrice;
        } else {
          unitPrice = tierPrice;
          priceType = PriceType.STANDARD;
        }
      } else {
        // Freeform item — the typed price, in cents (H5)
        unitPrice = roundMoney(Number(i.unitPrice));
      }

      const sub = computeLineSubtotal({
        unitPrice,
        qty,
        boxes: i.boxes ?? null,
        pieces: i.pieces ?? null,
        unitsPerBox: productUnitsPerBox,
      });
      subtotal += sub;
      return {
        description: displayLineDescription(i.description ?? product?.name ?? "", product),
        productId: i.productId ?? null,
        qty,
        unitPrice,
        subtotal: sub,
        priceType,
        originalPrice,
        boxes: i.boxes ?? null,
        pieces: i.pieces ?? null,
        // B645: snapshot the SAME factor just used above for qty/subtotal — the
        // live product's unitsPerBox at creation time — rather than letting it be
        // computed, spent, and discarded. Without this, a future repack of the
        // product silently changes what this estimate line means on any later
        // recompute (edit, convert, re-price). Null exactly when the line isn't
        // boxed, matching InvoiceItem's twin column.
        unitsPerBox: productUnitsPerBox,
        tenantId,
      };
    });

    subtotal = roundMoney(subtotal);
    // B451 gap 4: `discount` is not a declared input today (no caller sends one); a draft edit keeps the held value.
    // `taxAmount` is never an input (H5): it is computed, below.
    const discount = roundMoney(Number(totalsOpts.discount ?? 0));
    // H5: the invoice rule - each line's subtotal x the rate, summed unrounded, rounded once; $0 when exempt.
    const taxed = sumInvoiceTotalsStrict(
      itemsData.map((it) => ({ subtotal: it.subtotal, taxRate })),
      { discount, isTaxExempt, discountBase: totalsOpts.discountBase }, // SA-1141 R3: a new quote is stamped now
    );
    const tax = taxed.regularTax;
    const total = roundMoney(subtotal - discount + tax);

    assertMoneyInvariantsOrThrow({ subtotal, discount, tax, total });
    return { itemsData, subtotal, discount, tax, total };
  }

  async findAll(
    customerId?: string,
    status?: string,
    search?: string,
    dateFrom?: string,
    dateTo?: string,
    page = 1,
    limit = 20,
  ) {
    const skip = (page - 1) * limit;
    const where: any = {};
    if (customerId) where.customerId = customerId;
    if (status) where.status = status;
    // W-3064: by the date the list shows: the estimate's own, else the business's day it was made
    if (dateFrom || dateTo) {
      const made = localInstantRange(dateFrom, dateTo, await tenantTimeZone(this.prisma));
      where.AND = [
        {
          OR: [
            { issueDate: calendarDayRange(dateFrom, dateTo) },
            { issueDate: null, createdAt: made },
          ],
        },
      ];
    }
    if (search) {
      where.OR = [
        { estimateNumber: { contains: search, mode: "insensitive" } },
        { customer: { businessName: { contains: search, mode: "insensitive" } } },
      ];
    }
    const [data, total] = await Promise.all([
      this.prisma.forTenant().estimate.findMany({
        where,
        include: { customer: { select: { id: true, businessName: true } }, items: true },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        skip,
        take: limit,
      }),
      this.prisma.forTenant().estimate.count({ where }),
    ]);
    return { data, meta: { total, page, limit, totalPages: Math.ceil(total / limit) } };
  }

  async findOne(id: string) {
    const est = await this.prisma.forTenant().estimate.findUnique({
      where: { id },
      include: {
        // W-2474: the email address, so the email dialog and the send read the same recipient.
        customer: { select: { id: true, businessName: true, contactName: true, email: true } },
        items: {
          include: { product: { select: { id: true, unit: true, ...LINE_NAME_PRODUCT_SELECT } } },
        },
      },
    });
    if (!est) throw new NotFoundException("Estimate not found");
    return { ...est, discountTaxBase: discountModeOf(est), items: withFamilyNames(est.items) }; // a quote line still holding the bare variant name reads "<Family> - <Variant>"
  }

  async send(id: string) {
    await this.claimTransition(
      id,
      "send",
      "SENT",
      (status) => `${status} estimates cannot be re-sent`,
    );
    return this.prisma.forTenant().estimate.findUniqueOrThrow({ where: { id } });
  }
  /**
   * W-2474: the status move of an estimate that was just EMAILED. One guarded UPDATE: the estimate must still be in
   * `ESTIMATE_EMAIL_FROM` AND still have the `updatedAt` the email was rendered from, so an edit, an accept or a void that
   * landed while the email went out is never overwritten. A missing or unreadable date throws BEFORE any write (Prisma
   * drops an `undefined` where key, which would silently remove the guard). Returns what the claim found.
   */
  async claimEmailSend(
    id: string,
    expectedUpdatedAt: string | Date | null | undefined,
  ): Promise<{ claimed: true } | { claimed: false; status: EstimateStatus | null }> {
    const at = expectedUpdatedAt == null ? null : new Date(expectedUpdatedAt);
    if (!at || Number.isNaN(at.getTime())) {
      throw new BadRequestException({
        code: API_ERROR_CODES.ESTIMATE_EMAIL_DATE_INVALID,
        message: "expectedUpdatedAt must be a valid date",
      });
    }
    const miss = await this.claimTransition(
      id,
      "send",
      "SENT",
      (status) => `${status} estimates cannot be re-sent`,
      { from: ESTIMATE_EMAIL_FROM, updatedAt: at },
    );
    return miss ? { claimed: false, status: miss.missStatus } : { claimed: true };
  }

  // Atomic claim: a CONVERTED or VOID estimate must never be re-accepted, or convert could see it as ACCEPTED again.
  // DECLINED -> ACCEPTED is closed (SA-1263, W-1335): a void is still stored as DECLINED, and this move was how a void
  // became an invoice. A repeat accept of an ACCEPTED estimate stays allowed here (SA-1260 1a makes it a no-write).
  async accept(id: string) {
    // SA-1260 (W-1266): a repeat accept of an ACCEPTED quote writes nothing, so `updatedAt` (the accept date a convert
    // stamps, estimateAcceptedOn) stays the FIRST acceptance. The claim below is unchanged for every other status.
    const current = await this.prisma.forTenant().estimate.findFirst({ where: { id } });
    if (current?.status === "ACCEPTED") return current;
    await this.claimTransition(
      id,
      "accept",
      "ACCEPTED",
      (status) => `${status} estimates cannot be re-accepted`,
    );
    return this.prisma.forTenant().estimate.findUniqueOrThrow({ where: { id } });
  }
  async decline(id: string) {
    await this.claimTransition(
      id,
      "decline",
      "DECLINED",
      (status) => `${status} estimates cannot be declined`,
    );
    return this.prisma.forTenant().estimate.findUniqueOrThrow({ where: { id } });
  }
  async voidEstimate(id: string) {
    // A1: a void is still written as DECLINED. A2 writes VOID, once VOID is proven in the prod enum.
    await this.claimTransition(
      id,
      "void",
      "DECLINED",
      (status) => `${status} estimates cannot be voided`,
    );
    return this.prisma.forTenant().estimate.findUniqueOrThrow({ where: { id } });
  }

  /** W-3715: a repeat of a convert whose answer was lost gives the invoice it made, not "Only ACCEPTED estimates". */
  convertOnce(id: string, actor: JwtPayload, ack: iGate.Ack | undefined, key?: string) {
    return keyedInvoice({
      prisma: this.prisma,
      idempotency: this.idempotency,
      key,
      scope: "estimateConvert",
      body: { id }, // never the acknowledgement: it is not another invoice
      make: (keyed) => this.convertToInvoice(id, actor, ack, keyed),
    });
  }

  async convertToInvoice(id: string, actor?: JwtPayload, ack?: iGate.Ack, keyed = unkeyed) {
    // D9 (fix-round-2b.md): validate BEFORE reserving. Every reservation commits on
    // its own (see below), so a convert rejected AFTER one burns a number for good —
    // and "estimate missing" / "not ACCEPTED" is the ordinary rejection here, not a
    // rare one (any repeat click on an already-converted estimate hits it). This read
    // is advisory only: the authoritative check stays the atomic claim inside the
    // transaction, so a race LOSER still burns a number (accepted, rare) while the
    // common rejection now costs nothing.
    const existing = await this.prisma.forTenant().estimate.findUnique({
      where: { id },
      select: {
        id: true,
        estimateNumber: true,
        status: true,
        updatedAt: true, // SA-1260: the accept date, read BEFORE the CONVERTED claim moves it (estimateAcceptedOn)
        customerId: true,
        subtotal: true,
        discount: true,
        taxAmount: true,
        total: true,
        items: {
          orderBy: { id: "asc" }, // B659 finding 4: pins "line N" to the SAME line the tx builds
          select: {
            id: true,
            description: true,
            productId: true,
            qty: true,
            unitPrice: true,
            subtotal: true,
            boxes: true,
            pieces: true,
            unitLabel: true,
            unitsPerBox: true,
          },
        },
      },
    });
    if (!existing) throw new NotFoundException("Estimate not found");
    if (!canMoveEstimate(existing.status, "convert")) {
      throw new BadRequestException("Only ACCEPTED estimates can be converted");
    }
    // units_v1: no DTO can write a unit-aware estimate line today, but refuse it here — BEFORE a
    // number is reserved — with the same fence every other line rewrite/copy path uses. There is no
    // estimate-update path, so a hit here has no remedy short of voiding the estimate.
    assertNoUnitAwareLines(existing.items ?? [], "converted to an invoice");
    // B659 finding 5: the SAME guards InvoicesService.create() runs on a manual invoice — a
    // negative line subtotal, an invoice-level discount over subtotal, a negative total — run here
    // from the ESTIMATE'S OWN stored totals, before a number is reserved. The tx below recomputes
    // its own totals from the resolved lines, but a corrupt estimate must never burn a number first.
    assertNoNegativeLineSubtotal(existing.items ?? []);
    assertMoneyInvariantsOrThrow({
      subtotal: Number(existing.subtotal),
      discount: Number(existing.discount ?? 0),
      tax: Number(existing.taxAmount ?? 0),
      total: Number(existing.total),
    });
    // B659: a box-split line whose quoted pack cannot be established refuses here, BEFORE a number is
    // reserved (a deterministic rejection must not burn one per click).
    estimateConvertLineItems(existing.items ?? [], 0);
    // F-05 (#2093): an estimate becoming an invoice SELLS its goods — a banned product refuses (409) BEFORE a
    // number is reserved. Judged now, at the sale, by the tenant's rules (owner rulings 2026-09-25).
    const tenant = iGate.tenantId(this.prisma);
    const restriction = await this.sellingRestrictions.assertLinesSellable({
      ...iGate.copy(tenant, existing.customerId, existing.items, actor, ack, {
        // no order: how the next order would go
        fulfilmentKind: await defaultSaleFulfilmentKind(this.prisma, tenant, existing.customerId),
      }),
      channel: "STAFF",
    });

    // W-1266 / SA-1182 K2: the customer's price TODAY and the accept date, read once, before a number is reserved.
    const priceBaseline = await loadTierBaseline(
      this.prisma,
      { customerId: existing.customerId, items: existing.items ?? [] },
      this.entitlements,
    );
    const zone = await tenantTimeZone(this.prisma);
    const acceptedOn = estimateAcceptedOn(existing, zone);
    const quotedReason = `Quoted on ${existing.estimateNumber}${acceptedOn ? `, accepted on ${acceptedOn}` : ""}.`;

    // B100/F16b: reserved BEFORE the transaction below opens (fix-round-2.md D1).
    // reserveNext commits its own short transaction, so this one never holds the
    // NumberingSequence row lock, and it is not called from inside the transaction
    // either — that would need a second pooled connection while this one is held and
    // starves the pool under concurrent mints (REG-B100-C).
    const year = await numberYear(this.prisma, this.prisma.getTenantId());
    const invoiceNumber = await this.numbering.reserveNext("INVOICE", { year });
    const write = keyed(async (tx) => {
      // Claim before creating anything: two concurrent converts both passed the
      // old read-then-check and both minted an invoice. Claiming inside the tx
      // means a later failure rolls the claim back too.
      const claimed = await tx.estimate.updateMany({
        where: { id, status: { in: [...ESTIMATE_MOVES.convert] } },
        data: { status: "CONVERTED" },
      });
      if (claimed.count === 0) {
        throw new BadRequestException("Only ACCEPTED estimates can be converted");
      }

      const est = await tx.estimate.findUnique({
        where: { id },
        include: {
          items: { orderBy: { id: "asc" } }, // B659 finding 4: same order as the pre-flight read
          customer: { select: { isTaxExempt: true } },
        },
      });
      if (!est) throw new NotFoundException("Estimate not found");

      // MSRP snapshot at conversion time — same contract as
      // InvoicesService.applyMsrpSnapshots: no-op (every line stays null) when the
      // tenant lacks flag.msrp.
      const tenantId = this.prisma.getTenantId();
      const msrpMap = (await this.msrpEnabled(tenantId))
        ? await loadMsrpMap(tx, est.customerId, [
            ...new Set(est.items.map((i) => i.productId).filter(Boolean)),
          ] as string[])
        : new Map<string, number | null>();

      // H5 (owner ruling 2026-10-13): converting RE-TAKES the current basis - today's tenant rate and the
      // customer's exempt flag today - rather than recovering the quote's rate. The estimate carries only one flat
      // `taxAmount` over its subtotal (the quote's REGULAR tax), kept to report the difference. The rate is stamped on
      // every converted line (B294): a line built with `taxRate: 0` would silently zero the tax on the next
      // applyPriceAdjustment recompute even though the invoice was issued with the correct total.
      const currentRate = await configuredTaxRateFraction({ forTenant: () => tx });
      const lineTaxRate = est.customer?.isTaxExempt ? 0 : currentRate;

      // B659: the invoice is built through the SAME line path as an interactive invoice: the quoted PRICE
      // is honoured, but the regulated category (and its levy) is read from the product NOW and computed
      // through computeCategoryTax, and the SALE ledger rows are booked below, so a conversion can never
      // file a quote-date rate or skip the ledger. Pack = the estimate line's own (estimate-convert-lines.ts).
      const lines = estimateConvertLineItems(est.items, lineTaxRate);
      // #2656: an NSF-fee line is never taxed - the same 400 an invoice refuses it with (it would otherwise
      // convert at today's rate and tax the bounce fee).
      assertNsfLinesUntaxed(lines);
      const { productMap, categoryMap, unitsByProduct } = await loadManualLineContext(lines, {
        prisma: { getTenantId: () => tenantId, forTenant: () => tx }, // read on THIS transaction's connection
        entitlements: this.entitlements,
      });
      const resolved = lines.map((it) =>
        resolveLineUnits(
          productMap.get(it.productId ?? "") ?? {},
          unitsByProduct.get(it.productId ?? "") ?? [],
          it,
        ),
      );
      const { itemsData, subtotal: linesSubtotal } = buildManualInvoiceLines(lines, {
        productMap,
        categoryMap,
        tenantId,
        clampFreeUnits: () => 0,
        resolved,
      });
      itemsData.forEach((it, idx) => {
        Object.assign(it, { pricedAt: est.items[idx].createdAt }); // W-3965: the quote's price, not today's
        const pid = lines[idx].productId;
        it.msrp = pid ? (msrpMap.get(pid) ?? null) : null;
      });
      // W-1266 / SA-1182 K2: the quoted price is judged again by the staff-override rule against the customer's price
      // today; a real override records why on the line. The billed price is untouched (B659).
      stampConvertedLinePrices(itemsData, lines, productMap, {
        ...priceBaseline,
        reason: quotedReason,
        actorId: actor?.sub ?? null,
      });
      const subtotal = roundMoney(linesSubtotal);
      const isTaxExempt = !!est.customer?.isTaxExempt;
      // B294 (L-159): regular tax and levy both come from THIS call, at today's rate (H5). est.taxAmount holds the
      // quote's REGULAR tax only and is read below solely to report the difference; it is never an input here.
      stampInvoicePositions(itemsData); // W-1187: the converted invoice lists the estimate's lines in their order
      zeroExemptCategoryTax(itemsData, isTaxExempt); // exempt: $0 of BOTH taxes, snapshots zeroed
      const discount = Number(est.discount ?? 0);
      const {
        tax: taxTotal,
        total,
        regularTax: currentTax,
        categoryTax: currentLevy,
      } = sumInvoiceTotalsStrict(itemsData, {
        discount,
        isTaxExempt,
        discountBase: discountModeOf(est), // SA-1141 R4: the invoice takes the ESTIMATE's mode (the quoted tax must not move)
      });
      // H5: the quote's regular tax against today's, so the operator is told when the rate (or the exempt flag) moved.
      const quotedTax = roundMoney(Number(est.taxAmount ?? 0));
      const quotedSubtotal = Number(est.subtotal ?? 0);
      const taxDelta = roundMoney(currentTax - quotedTax);
      const taxBasis = {
        quotedTax,
        currentTax,
        // The regulated levy is computed at conversion from each product's category at the sale (B659); a quote
        // never carries one, so any levy on the invoice is news to the operator.
        currentLevy,
        invoiceTax: taxTotal,
        delta: taxDelta,
        changed: taxDelta !== 0 || currentLevy > 0,
        quotedRate: quotedSubtotal > 0 ? round4(quotedTax / quotedSubtotal) : 0,
        currentRate: lineTaxRate,
      };

      try {
        const inv = await tx.invoice.create({
          data: {
            invoiceNumber,
            customerId: est.customerId,
            status: "DRAFT",
            issueDate: startOfCalendarDay(new Date(), zone), // W-2840: the business's day, as on every other invoice
            subtotal,
            taxAmount: taxTotal,
            discount,
            shippingFee: 0,
            total,
            notes: est.notes,
            terms: est.terms,
            // B659 (rebased onto #1177/B645): the shared invoice line-builder path below
            // (estimateConvertLineItems -> buildManualInvoiceLines) supersedes #1177's direct
            // boxes/pieces/unitsPerBox carry-through — itemsData already carries the same
            // triplet (via packSnapshot / estimateLinePack, never the live product) PLUS the
            // regulated levy, unit resolution and MSRP snapshot #1177's mapper never had.
            lineGrouping: await seedLineGrouping(configReaderOf(tx, tenantId)), // W-1485: the setting at conversion
            items: { create: itemsData },
          },
          include: { customer: { select: { id: true, businessName: true } }, items: true },
        });
        await restriction?.stamp(tx, inv.id); // row 510: the staff override of a restricted line
        // Same pattern invoices.service.ts's own create() uses (pack-at-sale.ts): the FULL
        // boxes/pieces/unitsPerBox/packAtSale shape, never a thinner ledger-line mapping that
        // would re-derive the pack from the live product for a converted estimate line.
        const invItems: any[] = Array.isArray(inv.items) ? inv.items : [];
        if (invItems.some((it: any) => it.trackedCategoryId != null)) {
          const packMap = await packAtSaleByProduct(tx, invItems);
          await this.ledger.writeSaleEntries({
            tenantId,
            orderId: null,
            invoiceId: inv.id,
            soldAt: inv.issueDate ?? new Date(),
            lines: toSaleLedgerLines(invItems, packMap),
            db: tx,
            lockedPeriod: "BOOK_CURRENT", // W-2840: a convert running over midnight can find its month locked; it books in the open one
          });
        }

        // B17: link the estimate to the invoice it minted, inside the same transaction
        // as the claim above — a mismatch here (another write raced this same estimate
        // between the claim and this link) rolls the whole conversion back rather than
        // leaving a CONVERTED estimate with no invoiceId.
        const linked = await tx.estimate.updateMany({
          where: { id, status: "CONVERTED" },
          data: { invoiceId: inv.id },
        });
        if (linked.count !== 1) {
          throw new ConflictException("Estimate link failed");
        }

        return { ...inv, taxBasis };
      } catch (err: any) {
        // B100/F16b (REG-B100-F): had no P2002 catch — a concurrent convert's
        // unique-constraint hit propagated as a raw 500 (same message as the
        // sibling catches in invoices.service.ts).
        // B1186: only the two constraints this transaction can race on (the invoice number, or the
        // estimate's own one-invoice link) are that conflict; any other unique violation propagates.
        if (
          uniqueViolationOn(err, "Invoice_tenantId_invoiceNumber_key", { exact: true }) ||
          uniqueViolationOn(err, "Estimate_invoiceId_key", { exact: true })
        )
          throw new ConflictException("Invoice number conflict — please retry.");
        throw err;
      }
    });
    return this.prisma.tenantTransaction(write);
  }
}
