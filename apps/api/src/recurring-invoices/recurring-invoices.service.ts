import { ConflictException, Injectable, Logger, NotFoundException, Optional } from "@nestjs/common";
import type { RestrictionAck } from "@routeflow/types";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { LeaderCron } from "../common/cron-lock";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { IdempotencyService } from "../common/idempotency.service";
import { keyedCreate, unkeyed } from "../common/keyed-create";
import { assertRefsInTenant } from "../common/assert-refs-in-tenant";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { InvoicesService } from "../invoices/invoices.service";
import { SellingRestrictionsService } from "../selling-restrictions/selling-restrictions.service";
import { requireRestrictionTenantId } from "../selling-restrictions/restriction-tenant";
import { startOfCalendarDay } from "../common/calendar-date";
import { tenantTimeZone } from "../common/tenant-time-zone";
import { defaultSaleFulfilmentKind } from "../orders/default-sale-fulfilment";
import { blockedTemplateLines } from "./recurring-invoice-restrictions";
import { calcNextRunAt, lastTickAtOrBefore } from "./recurring-schedule";
import { NotificationsService } from "../notifications/notifications.service";
import { CreateRecurringInvoiceDto } from "./dto/create-recurring-invoice.dto";
import { UpdateRecurringInvoiceDto } from "./dto/update-recurring-invoice.dto";
import { Prisma, RecurringFrequency } from "@prisma/client";
import { isPartialBoxLine, recurringLineSplit, runUnitPrice } from "./recurring-line-split";
import { runRecurringSale, withSaleShape, withSaleShapes } from "./recurring-sale";
import { loadLiveUnitsPerBoxByProduct } from "../orders/live-pack-map";
import { OrdersService } from "../orders/orders.service";
import { FeatureConfigService } from "../billing/feature-config.service";
import { assertNsfLinesUntaxed, nsfSafeTaxRate } from "../invoices/nsf-line-tax-guard";
import { linesAsStored, linesSinceRead, lockProductsForList } from "../products/price-reading";
import { assertSellableLines } from "../products/sellable-lines";
import { pieceMark, roundMoney } from "@routeflow/pricing";
import { priceEditAllowedFor } from "../auth/permissions/price-edit";
import {
  assertCustomPricesAllowed,
  assertPriceEditAllowed,
  packPriceMovesBaseline,
} from "../orders/staff-override";
import { loadTierBaseline } from "../invoices/invoice-line-override";
import { EntitlementsService } from "../billing/entitlements.service";
import {
  RUN_SEND_FAILED_ERROR,
  RUN_STATUS_SUCCESS,
  RUN_UNFINALIZED_ERROR,
  runSendFailure,
} from "./recurring-run-issued";
import { NOT_LIMITED_STAFF } from "../auth/access/invoices-only";
import { countSuppressedByRemoval } from "../common/suppressed-by-removal";

/** REG-B106: RecurringInvoice.lastRunStatus values (schema comment: "SUCCESS" | "FAILED"). */
export const RUN_STATUS_FAILED = "FAILED";
/** F-05: the `lastError` prefix a selling-restriction suspension records (reactivation clears exactly that notice). */
export const SUSPENDED_ERROR_PREFIX = "Suspended:";
/** Provisional lastError stamped at claim time; overwritten by SUCCESS or the real failure. */
export const RUN_INTERRUPTED_ERROR = "Generation was interrupted before the invoice was created";
/**
 * REG-B106 / B1251: the two "already billed" lastError prefixes (finalize failed, auto-send failed). The cycle is ALREADY
 * BILLED, so the schedule is never given back and operator surfaces must not offer a re-run. The api never value-imports
 * `@routeflow/types` (raw TS: `node dist/main.js` would require it and crash), so these are literals in
 * ./recurring-run-issued.ts; the single-source spec pins them equal to
 * `RUN_SEND_FAILED_PREFIX` / `RUN_UNFINALIZED_PREFIX` in `packages/types/api/finance.ts`.
 */
export { RUN_SEND_FAILED_ERROR, RUN_STATUS_SUCCESS, RUN_UNFINALIZED_ERROR };

/** B351: the template read joins each line's product so the archived ones can be listed live (no stored text). */
const ITEMS_WITH_PRODUCT = {
  include: {
    product: {
      select: { id: true, name: true, isActive: true, updatedAt: true, unitsPerBox: true },
    },
  },
};

/** B351: the template's products that are archived NOW (staff-only; read time, never what a past run billed). */
function withArchivedProducts<R extends { items: any[] }>(row: R) {
  const seen = new Set<string>();
  const archivedProducts: Array<{ id: string; name: string }> = [];
  for (const it of row.items ?? []) {
    const p = it.product;
    if (p && p.isActive === false && !seen.has(p.id)) {
      seen.add(p.id);
      archivedProducts.push({ id: p.id, name: p.name });
    }
  }
  return {
    ...row,
    // W-3898: when and with what box size this read saw the product; the form sends both back (`linesSinceRead`).
    items: (row.items ?? []).map(({ product: p, ...rest }: any) => ({
      ...rest,
      product: p && { updatedAt: p.updatedAt, unitsPerBox: p.unitsPerBox },
    })),
    archivedProducts,
  };
}

/** W-2594: the period the person saw is no longer the one due. Thrown with nothing claimed or written. */
const periodChanged = (nextRunAt: Date) =>
  new ConflictException({
    code: API_ERROR_CODES.RECURRING_PERIOD_CHANGED,
    message: "The schedule changed. Nothing was billed now.",
    nextRunAt: nextRunAt.toISOString(),
  });

/** The answer of POST /recurring-invoices. */
const CREATED_INCLUDE = {
  customer: { select: { id: true, businessName: true } },
  items: true,
} as const;

@Injectable()
export class RecurringInvoicesService {
  private readonly logger = new Logger(RecurringInvoicesService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly tenantCtx: TenantContextService,
    private readonly invoicesService: InvoicesService,
    private readonly sellingRestrictions: SellingRestrictionsService,
    private readonly notifications: NotificationsService,
    private readonly entitlements: EntitlementsService,
    // IF-1S.R PR 1: global provider; absent (a spec's module) reads as the switch off, so no template carries a shape
    @Optional() private readonly featureConfig?: FeatureConfigService,
    // IF-1S.R PR 3: the order engine of the recurring sale; absent only in a spec's module (recurring-sale.ts throws for an invoice-led tenant)
    @Optional() private readonly orders?: OrdersService,
    @Optional() private readonly idempotency?: IdempotencyService,
  ) {}

  // ─── Next run calculation ──────────────────────────────────────────────────

  private calcNextRunAt(
    frequency: RecurringFrequency,
    dayOfWeek?: number | null,
    dayOfMonth?: number | null,
    from: Date = new Date(),
    billedFor?: Date,
  ): Date {
    return calcNextRunAt(frequency, dayOfWeek, dayOfMonth, from, billedFor);
  }

  /** W-3063: the business's own calendar day at `at`, as `nextRunAt` stores a day (its UTC midnight). */
  private async businessDay(at = new Date()): Promise<Date> {
    return startOfCalendarDay(at, await tenantTimeZone(this.prisma));
  }

  // ─── CRUD ─────────────────────────────────────────────────────────────────

  /** `key` (W-3715): a repeat of the same create answers the first template. */
  createOnce(dto: CreateRecurringInvoiceDto, actor: JwtPayload, key?: string) {
    return keyedCreate({
      prisma: this.prisma,
      idempotency: this.idempotency,
      key,
      scope: "recurringInvoiceCreate",
      body: dto,
      what: "repeating invoice",
      idField: "savedRecurringInvoiceId",
      load: (id) =>
        this.prisma
          .forTenant()
          .recurringInvoice.findUnique({ where: { id }, include: CREATED_INCLUDE }),
      make: (keyed) => this.create(dto, actor, keyed),
    });
  }

  async create(dto: CreateRecurringInvoiceDto, actor: JwtPayload, keyed = unkeyed) {
    assertNsfLinesUntaxed(dto.items ?? []); // #2656: a template's NSF-described line is never taxed
    // 681 (R5-5): the template stores its customer and each item's productId; prove both in this tenant first.
    await assertRefsInTenant(this.prisma, {
      customerIds: [dto.customerId],
      productIds: (dto.items ?? []).map((i) => i.productId),
    });
    // REG-B131: a removed (soft-deleted) customer is not a recurring-invoice target — the sweep
    // already skips their schedules, so creating one would only schedule a silent no-op. Refuse
    // through the existing not-found branch so no customer state leaks.
    const customer = await this.prisma
      .forTenant()
      .customer.findUnique({ where: { id: dto.customerId, deletedAt: null } });
    if (!customer) throw new NotFoundException("Customer not found");
    await this.assertNoFamilyLines(dto.items ?? []);
    const tenantId = this.prisma.getTenantId();
    const sent = dto.items ?? [];
    await this.assertAuthoredPricesAllowed(
      dto.customerId,
      await linesSinceRead(this.prisma.forTenant(), tenantId, sent),
      [],
      actor,
      "RecurringInvoicesService.create",
    );

    // one transaction: an answer "for one piece" waits until the schedule it has to change is there
    const write = keyed(async (tx) => {
      const items = await linesSinceRead(tx, tenantId, sent);
      return tx.recurringInvoice.create({
        data: {
          customerId: dto.customerId,
          frequency: dto.frequency,
          dayOfWeek: dto.dayOfWeek,
          dayOfMonth: dto.dayOfMonth,
          autoSend: dto.autoSend ?? false,
          notes: dto.notes,
          terms: dto.terms,
          discount: dto.discount ?? 0,
          shippingFee: dto.shippingFee ?? 0,
          nextRunAt: new Date(dto.nextRunAt),
          items: {
            create: items.map((i) => ({
              description: i.description,
              productId: i.productId,
              qty: i.qty,
              unitPrice: i.unitPrice,
              discount: i.discount ?? 0,
              taxRate: i.taxRate ?? 0,
              ...pieceMark(i), // W-3898
              tenantId: this.prisma.getTenantId(), // nested creates bypass forTenant() extension
            })),
          },
        },
        include: CREATED_INCLUDE,
      });
    });
    return this.prisma.tenantTransaction(write);
  }

  /**
   * SA-1034 rules 4 and 6 (AUTHORING): a template line carries a staff-typed price. A line with no product is a custom
   * charge; a catalog line is judged against the baseline the run would bill it at (the customer's tier or layer price,
   * `loadTierBaseline`, the invoice create's own). A line the template already holds (a custom one: same text and cent
   * price; a catalog one: same product and cent price) is only re-sent by an edit and is not authoring. The capability is
   * read once, and only when something is authored that needs it: a custom charge, or a catalog price moved more than half
   * a cent. No new reason-required 400: a template line has no reason. The run itself COPIES the authored price
   * (InvoicesService.create source "template-run") and never reaches this check.
   */
  private async assertAuthoredPricesAllowed(
    customerId: string,
    items: ReadonlyArray<{ description: string; productId?: string | null; unitPrice: number }>,
    held: ReadonlyArray<{ description: string; productId?: string | null; unitPrice: unknown }>,
    actor: JwtPayload,
    site: string,
  ) {
    const text = (d: string) => (d ?? "").trim();
    const sameCents = (a: unknown, b: unknown) => roundMoney(Number(a)) === roundMoney(Number(b));
    const isHeld = (i: (typeof items)[number]) =>
      held.some((h) =>
        i.productId
          ? h.productId === i.productId && sameCents(h.unitPrice, i.unitPrice)
          : !h.productId &&
            text(h.description) === text(i.description) &&
            sameCents(h.unitPrice, i.unitPrice),
      );
    const authored = items.filter((i) => !isHeld(i));
    const custom = authored.filter((i) => !i.productId);
    const moved = await this.catalogPriceMoved(
      customerId,
      authored.filter((i) => i.productId),
    );
    if (custom.length === 0 && !moved) return;
    const allowed = await priceEditAllowedFor(this.prisma, actor, site);
    assertCustomPricesAllowed(custom, allowed);
    if (moved) assertPriceEditAllowed(allowed);
  }

  /** Does any authored catalog line type a price more than half a cent off the customer's baseline for it? */
  private async catalogPriceMoved(
    customerId: string,
    lines: ReadonlyArray<{ productId?: string | null; unitPrice: number }>,
  ): Promise<boolean> {
    if (lines.length === 0) return false;
    const baseline = await loadTierBaseline(
      this.prisma,
      { customerId, items: lines },
      this.entitlements,
    );
    const ids = [...new Set(lines.map((l) => l.productId as string))];
    const rows: any[] = await this.prisma.forTenant().product.findMany({
      where: { id: { in: ids } },
      select: {
        id: true,
        name: true,
        pricePerUnit: true,
        priceTier2: true,
        priceTier3: true,
        priceTier4: true,
        priceTier5: true,
      },
    });
    const byId = new Map<string, any>((rows ?? []).map((p) => [p.id, p]));
    return lines.some((l) => {
      const product = byId.get(l.productId as string);
      if (!product) return false; // assertRefsInTenant proved it; a row read away since is not this check's refusal
      return packPriceMovesBaseline(
        product,
        baseline.tierOf(product.id),
        Number(l.unitPrice),
        baseline.layerOf?.(product, null),
      );
    });
  }

  /** WS8: a template line never names a FAMILY (the generated invoice line would). */
  private async assertNoFamilyLines(items: ReadonlyArray<{ productId?: string | null }>) {
    const ids = [...new Set(items.map((i) => i.productId).filter((id): id is string => !!id))];
    if (ids.length === 0) return;
    const products = await this.prisma.forTenant().product.findMany({
      where: { id: { in: ids } },
      select: { id: true, name: true, kind: true },
    });
    assertSellableLines(products);
  }

  async findAll(customerId?: string) {
    const rows = await this.prisma.forTenant().recurringInvoice.findMany({
      where: customerId ? { customerId } : {},
      include: {
        customer: { select: { id: true, businessName: true } },
        items: ITEMS_WITH_PRODUCT,
      },
      orderBy: { nextRunAt: "asc" },
    });
    // IF-1S.R PR 1: one batched context read, none when off
    return (await withSaleShapes(this.prisma, this.featureConfig, rows)).map(withArchivedProducts);
  }

  /** The detail read (GET /:id): `findOne` plus its sale shape. The write paths keep the plain `findOne`. */
  async findOneWithShape(id: string) {
    const row = await this.findOne(id, true);
    return withArchivedProducts(await withSaleShape(this.prisma, this.featureConfig, row));
  }

  async findOne(id: string, withProducts = false) {
    const ri = await this.prisma.forTenant().recurringInvoice.findUnique({
      where: { id },
      include: {
        customer: { select: { id: true, businessName: true } },
        items: withProducts ? ITEMS_WITH_PRODUCT : true,
      },
    });
    if (!ri) throw new NotFoundException("Recurring invoice not found");
    return ri;
  }

  async update(id: string, dto: UpdateRecurringInvoiceDto, actor: JwtPayload) {
    assertNsfLinesUntaxed(dto.items ?? []); // #2656: 400 before any read or write
    const held = await this.findOne(id);
    const include = { customer: { select: { id: true, businessName: true } }, items: true };
    const data = {
      ...(dto.frequency && { frequency: dto.frequency }),
      ...(dto.dayOfWeek !== undefined && { dayOfWeek: dto.dayOfWeek }),
      ...(dto.dayOfMonth !== undefined && { dayOfMonth: dto.dayOfMonth }),
      ...(dto.autoSend !== undefined && { autoSend: dto.autoSend }),
      ...(dto.notes !== undefined && { notes: dto.notes }),
      ...(dto.terms !== undefined && { terms: dto.terms }),
      ...(dto.discount !== undefined && { discount: dto.discount }),
      ...(dto.shippingFee !== undefined && { shippingFee: dto.shippingFee }),
      ...(dto.nextRunAt && { nextRunAt: new Date(dto.nextRunAt) }),
    };
    if (!dto.items) {
      return this.prisma.forTenant().recurringInvoice.update({ where: { id }, data, include });
    }
    // REG-B92: replace the lines in ONE transaction — a failure between the delete and
    // the re-create must never leave a template with no items.
    const tenantId = this.prisma.getTenantId();
    const sent = dto.items;
    // 681 (R5-5): update never writes customerId; the replacement items' productIds are proven before the tx.
    await assertRefsInTenant(this.prisma, { productIds: sent.map((i) => i.productId) });
    await this.assertNoFamilyLines(sent);
    await this.assertAuthoredPricesAllowed(
      held.customerId,
      await linesSinceRead(this.prisma.forTenant(), tenantId, sent),
      held.items,
      actor,
      "RecurringInvoicesService.update",
    );
    return this.prisma.tenantTransaction(async (tx) => {
      await lockProductsForList(
        tx,
        tenantId as string,
        sent.map((i) => i.productId),
      );
      const items = await linesSinceRead(tx, tenantId, sent);
      await tx.recurringInvoiceItem.deleteMany({ where: { recurringInvoiceId: id } });
      return tx.recurringInvoice.update({
        where: { id },
        data: {
          ...data,
          items: {
            create: items.map((i) => ({
              description: i.description,
              productId: i.productId,
              qty: i.qty,
              unitPrice: i.unitPrice,
              discount: i.discount ?? 0,
              taxRate: i.taxRate ?? 0,
              ...pieceMark(i), // W-3898
              tenantId, // nested creates bypass forTenant() extension
            })),
          },
        },
        include,
      });
    });
  }

  async deactivate(id: string) {
    await this.findOne(id);
    return this.prisma
      .forTenant()
      .recurringInvoice.update({ where: { id }, data: { isActive: false } });
  }

  /** Resume a paused template. Counterpart to deactivate() — the only path that
   *  sets isActive back to true (update() intentionally never maps isActive). */
  async activate(id: string, actorUserId: string | null = null) {
    const ri = await this.findOne(id);
    // Toggling an ACTIVE template is a no-op (a stale list, a double click): advancing its nextRunAt here would
    // silently skip a cycle whose run FAILED, which is then never billed.
    if (ri.isActive) return ri;
    // F-05 (SA-247(b), SA-268): a resumed schedule bills from the NEXT occurrence — a cycle that fell inside ANY
    // pause (a selling-restriction suspension or an admin pause) is billed only by an explicit "Run now". If a
    // billing tick has reached nextRunAt, the next run would otherwise issue a make-up for it, so reactivation moves
    // it to the first occurrence no tick has reached, in the same transaction, and records the skipped cycle in the
    // audit row. A nextRunAt no tick has reached is left untouched.
    const billedDay = await this.businessDay(lastTickAtOrBefore(new Date()));
    const stale = ri.nextRunAt != null && ri.nextRunAt <= billedDay;
    // The suspension notice must not outlive the suspension (the card would show it on an active template).
    const clearNotice = String(ri.lastError ?? "").startsWith(SUSPENDED_ERROR_PREFIX);
    const nextRunAt = stale
      ? this.calcNextRunAt(ri.frequency, ri.dayOfWeek, ri.dayOfMonth, billedDay)
      : undefined;
    return this.prisma.tenantTransaction(async (tx: any) => {
      // Conditional on the row still being inactive: a concurrent toggle makes this a no-op, never a second advance.
      const { count } = await tx.recurringInvoice.updateMany({
        where: { id, isActive: false },
        data: {
          isActive: true,
          ...(nextRunAt ? { nextRunAt } : {}),
          ...(clearNotice ? { lastRunStatus: null, lastError: null } : {}),
        },
      });
      if (count === 0) return tx.recurringInvoice.findUnique({ where: { id } }); // a fresh read, never the stale row
      // F-05: a reactivation is an explicit, audited act (it may follow a selling-restriction suspension)
      await this.auditInTx(
        tx,
        "recurring-invoice.reactivated",
        id,
        actorUserId,
        stale ? { skippedCycleDueAt: ri.nextRunAt!.toISOString(), resumedAt: nextRunAt } : {},
      );
      return tx.recurringInvoice.findUnique({ where: { id } });
    });
  }

  /** F-05: an audit row committed in the SAME transaction as the change it records. */
  private async auditInTx(
    tx: any,
    action: string,
    entityId: string,
    userId: string | null,
    meta: Record<string, unknown>,
  ): Promise<void> {
    await tx.auditLog.create({
      data: {
        tenantId: this.prisma.getTenantId(),
        userId,
        action,
        entityType: "recurring-invoices",
        entityId,
        meta: meta as any,
      },
    });
  }

  /**
   * `actor` + `ack`: the clicker and the acknowledgement of a prior 409 RESTRICTION_WARNING (row 510). `body.nextRunAt`
   * (W-2594): the period the clicker saw; it never travels on with the ack.
   */
  async runNow(id: string, actor?: JwtPayload, body?: RestrictionAck & { nextRunAt?: string }) {
    const { nextRunAt: seen, ...ack } = body ?? {};
    const ri = await this.prisma.forTenant().recurringInvoice.findUnique({
      where: { id },
      include: { items: true, customer: true },
    });
    if (!ri) throw new NotFoundException("Recurring invoice not found");
    if (seen && new Date(seen).getTime() !== ri.nextRunAt.getTime())
      throw periodChanged(ri.nextRunAt);
    return this.generateInvoiceFromTemplate(ri, false, actor ? { actor, ack } : undefined, !!seen);
  }

  // ─── Core generation logic ────────────────────────────────────────────────

  private async suspendForSellingRestriction(
    ri: {
      id: string;
      customerId: string;
      frequency: RecurringFrequency;
      dayOfWeek?: number | null;
      dayOfMonth?: number | null;
      nextRunAt?: Date | string | null;
    },
    reasons: Array<{ productName?: string | null; ruleId?: string | null }>,
  ): Promise<void> {
    const names = [...new Set(reasons.map((r) => r.productName).filter(Boolean))].join(", ");
    // The skipped cycle is NEVER billed as a make-up: nextRunAt moves to the next occurrence AFTER today in
    // the SAME update that suspends, so reactivation resumes from the schedule. The flag and its audit row
    // commit together (AuditService swallows errors, so it cannot be the record of a state change).
    const today = await this.businessDay();
    const dueAt = ri.nextRunAt ? new Date(ri.nextRunAt) : today;
    const nextRunAt = this.calcNextRunAt(
      ri.frequency,
      ri.dayOfWeek,
      ri.dayOfMonth,
      dueAt > today ? dueAt : today,
    );
    await this.prisma.tenantTransaction(async (tx: any) => {
      await tx.recurringInvoice.update({
        where: { id: ri.id },
        data: {
          isActive: false,
          nextRunAt,
          lastRunStatus: RUN_STATUS_FAILED,
          lastError: `${SUSPENDED_ERROR_PREFIX} a line is under a selling restriction${names ? ` (${names})` : ""}. Fix the template and reactivate it; the skipped cycle is not billed.`,
        },
      });
      await this.auditInTx(tx, "recurring-invoice.suspended", ri.id, null, {
        reason: "SELLING_RESTRICTED",
        ruleIds: [...new Set(reasons.map((r) => r.ruleId).filter(Boolean))],
        skippedCycle: dueAt.toISOString(),
      });
    });
    const operators = await this.prisma.user.findMany({
      where: {
        tenantId: this.prisma.getTenantId(),
        ...NOT_LIMITED_STAFF,
        role: { in: ["OPERATOR", "TENANT_ADMIN"] },
        status: "ACTIVE",
      },
      select: { id: true },
    });
    for (const op of operators) {
      await this.notifications
        .sendToUser(op.id, {
          title: "Recurring invoice suspended",
          body: `A recurring invoice was not issued and is suspended: a line is under a selling restriction${names ? ` (${names})` : ""}. Fix the template and reactivate it.`,
        })
        .catch(() => {});
    }
  }

  /** B646: the boxed split of a template line; warns (findable later) when a boxed line's qty is not a whole number of pieces. */
  private boxedSplitOrWarn(ri: any, item: any, livePack: number | null | undefined) {
    const split = recurringLineSplit(item, livePack);
    if (split) return { ...split, packSnapshot: Math.trunc(Number(livePack)) };
    if (isPartialBoxLine(item, livePack)) {
      this.logger.warn(
        `Recurring invoice ${ri.id}: template line "${item.description}" (product ${item.productId}) qty ${item.qty} is not a whole number of pieces of a ${livePack}-pack; generated as today (qty stored in the pieces column)`,
      );
    }
    return split;
  }

  /** #2656 / B142: billing never pauses — a legacy NSF template line's rate is billed at 0 and logged. */
  private runLineTaxRate(ri: any, item: any): number {
    const { taxRate, zeroed } = nsfSafeTaxRate(item);
    if (zeroed)
      this.logger.warn(
        `Recurring invoice ${ri.id}: NSF fee line carried taxRate ${String(item.taxRate)}; billed at 0 (#2656)`,
      );
    return taxRate;
  }

  private saleDeps = () => ({
    orders: this.orders,
    prisma: this.prisma,
    featureConfig: this.featureConfig,
    logger: this.logger,
  });

  private async generateInvoiceFromTemplate(
    ri: any,
    unattended = true,
    /** Row 510, "Run now" only: who clicked and what they acknowledged (stamps are written by THAT user). */
    run?: { actor: JwtPayload; ack?: RestrictionAck },
    /** W-2594: the press named its period, so losing the claim is the same 409 as a stale date. */
    namedPeriod = false,
  ) {
    // #2656 / SA-549e: "Run now" is an operator deciding — a template whose NSF line carries a rate is
    // refused (400 NSF_LINE_UNTAXED) before the cycle is claimed, so nothing is issued or written.
    // Only the UNATTENDED run bills that line at 0 and logs it (B142: billing never pauses).
    if (!unattended) assertNsfLinesUntaxed(ri.items ?? []);
    // F-05 (SA-205): a banned line refuses the whole document — it is never dropped so the rest issues, since
    // that would change the invoice's money with nobody deciding. "Run now" is a staff member deciding (row 510:
    // 409 RESTRICTION_WARNING, the template untouched; a resubmit with the ack generates with stamps by the
    // clicker); the unattended run skips the cycle BEFORE it is claimed, notifies once and SUSPENDS the template
    // until a tenant admin reactivates it. A tenant-owned template sells as STAFF.
    const restrictionTenantId = requireRestrictionTenantId(this.prisma.getTenantId());
    const blocked = await blockedTemplateLines(
      this.sellingRestrictions,
      restrictionTenantId,
      ri,
      unattended,
      {
        fulfilmentKind: await defaultSaleFulfilmentKind(
          this.prisma,
          restrictionTenantId,
          ri.customerId,
        ),
      },
      run,
    );
    if (blocked) {
      await this.suspendForSellingRestriction(ri, blocked);
      return null;
    }
    // Claim the cycle BEFORE creating anything (B9 — see the history in this comment's
    // previous version). REG-B106: the claim also stamps a PROVISIONAL outcome — until
    // the invoice exists this cycle has NOT succeeded, so a process crash between here
    // and the create below leaves an honest FAILED behind instead of a fresh lastRunAt
    // that reads as success. SUCCESS is written LAST (after the invoice is linked); a
    // create failure overwrites the provisional text with the real error and gives the
    // cycle back (below).
    // REG-B46: advance from the LATER of the due date and the business's today (W-3063: not the UTC day, which on a
    // US evening is already tomorrow and would jump over a cycle due then). Advancing from `ri.nextRunAt`
    // alone is one cycle at a time, which is still in the PAST for a backlogged template —
    // and B46 froze every MONTHLY template at its original due date (a long pause via
    // deactivate/activate, or an operator-set past date, does the same). The cron selects on
    // `nextRunAt <= today`, so such a template would be re-selected every night, minting one
    // real customer invoice per night until it caught up. Missed cycles are deliberately NOT
    // billed retroactively: this run is the single make-up invoice and the schedule resumes
    // at the first occurrence after today, so the claim is always strictly future (R4).
    const today = await this.businessDay();
    const dueAt = ri.nextRunAt ? new Date(ri.nextRunAt) : today;
    const advanceFrom = dueAt > today ? dueAt : today;
    const nextRunAt = this.calcNextRunAt(
      ri.frequency,
      ri.dayOfWeek,
      ri.dayOfMonth,
      advanceFrom,
      dueAt,
    );
    const claimedAt = new Date(); // IF-1S.R PR 3: ONE instant, the claim's lastRunAt and the sale's replay key (never nextRunAt)
    const claimed = await this.prisma.forTenant().recurringInvoice.updateMany({
      where: { id: ri.id, nextRunAt: ri.nextRunAt },
      data: {
        nextRunAt,
        lastRunAt: claimedAt,
        lastRunStatus: RUN_STATUS_FAILED,
        lastError: RUN_INTERRUPTED_ERROR,
      },
    });
    if (claimed.count === 0) {
      this.logger.warn(`Recurring invoice ${ri.id}: cycle already claimed, skipping`);
      if (namedPeriod) {
        const row = await this.prisma.forTenant().recurringInvoice.findUnique({
          where: { id: ri.id },
          select: { nextRunAt: true },
        });
        throw periodChanged(row?.nextRunAt ?? nextRunAt);
      }
      return null;
    }

    // B142 (cause-ruling.md §2/§3, D3 batch path): billing must NEVER pause on a catalog flag: a reject here
    // would throw inside invoicesService.create() and re-fail every night. B351: the archived remark is staff-only,
    // so it is NOT written into the customer's notes; the template read lists its archived products live.
    const templateProductIds = [
      ...new Set(ri.items.map((item: any) => item.productId).filter(Boolean) as string[]),
    ];

    let invoice: any;
    try {
      // B646: the LIVE pack at generation time (generation is the sale), to store a boxed line's boxes.
      // Read INSIDE the try, after the claim: a failed read records FAILED and gives the cycle back.
      // W-3898: the lines again, in ONE snapshot with the packs: a box size answered since the list was loaded has changed
      // the line, its own price and the pack together.
      const packByProduct = await this.prisma.tenantTransaction(
        async (tx) => {
          const stored = await tx.recurringInvoiceItem.findMany({
            where: { recurringInvoiceId: ri.id },
          });
          ri = { ...ri, items: linesAsStored(ri.items, stored) };
          return loadLiveUnitsPerBoxByProduct(tx, templateProductIds);
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
      );
      // IF-1S.R PR 3: an invoice-led template that takes stock runs as a sale (null: today's path below, unchanged)
      const sale = await runRecurringSale(this.saleDeps(), ri, claimedAt, run, packByProduct);
      if (sale) return sale.invoice;
      invoice = await this.invoicesService.create(
        {
          customerId: ri.customerId,
          // row 510: the clicker's acknowledgement rides to the create, which stamps with the same line keys
          ...(run?.ack ?? {}),
          discount: Number(ri.discount),
          shippingFee: Number(ri.shippingFee),
          // B1579 / R-1300: a null template column means "none of its own", so send it ABSENT and create() applies
          // the business default; a sent null would be stored as "no text".
          notes: ri.notes ?? undefined,
          terms: ri.terms ?? undefined,
          items: ri.items.map((item: any) => ({
            description: item.description,
            productId: item.productId,
            qty: Number(item.qty),
            unitPrice: runUnitPrice(item, packByProduct.get(item.productId)),
            discount: Number(item.discount),
            taxRate: unattended ? this.runLineTaxRate(ri, item) : Number(item.taxRate),
            // B646: a boxed pack count carries its split, so qty is stored in PIECES (boxes x pack), and
            // SA-135: the pack it was split with rides along as packSnapshot (ONE read, never re-read).
            ...this.boxedSplitOrWarn(ri, item, packByProduct.get(item.productId)),
          })),
        },
        run?.actor,
        // SA-1034 rule 6: the template re-sends prices a person with price rights authored; nobody types one here.
        { source: "template-run" },
      );
    } catch (err) {
      // REG-B106: record the failure AND give the cycle back. invoicesService.create
      // commits the invoice + its ledger rows in ONE tenantTransaction and has no
      // post-commit step on this path (it never passes `send`), so a throw means no
      // invoice exists — restoring nextRunAt cannot mint a duplicate, and it lets the
      // next cron run retry / "Run now" bill THIS cycle rather than the next.
      // lastRunAt is deliberately kept: it is the time of the attempt.
      // REG-B106: the restore is a COMPARE-AND-SET on the value this run's own claim
      // wrote (`nextRunAt`), not a plain update on the id. Between the claim and this
      // catch a newer run ("Run now", or the next tick) can claim the row and bill the
      // cycle for real; an unconditional restore would hand the schedule back to a
      // pre-claim date for a cycle that is already invoiced and mint a duplicate. A
      // `count: 0` means someone newer owns the row — write NOTHING and still rethrow.
      const message = (err instanceof Error ? err.message : String(err)).slice(0, 500);
      const rolledBack = await this.prisma
        .forTenant()
        .recurringInvoice.updateMany({
          where: { id: ri.id, nextRunAt },
          data: { nextRunAt: ri.nextRunAt, lastRunStatus: RUN_STATUS_FAILED, lastError: message },
        })
        .catch((e: any) => {
          this.logger.error(
            `Recurring invoice ${ri.id}: generation failed AND the failure could not be recorded (${e?.message ?? e})`,
          );
          return null;
        });
      if (rolledBack && rolledBack.count === 0) {
        this.logger.warn(
          `Recurring invoice ${ri.id}: recurring-invoice rollback skipped: row re-claimed ` +
            `(claimed nextRunAt ${nextRunAt.toISOString()}, pre-claim nextRunAt ${
              ri.nextRunAt ? new Date(ri.nextRunAt).toISOString() : "null"
            })`,
        );
      }
      throw err;
    }

    try {
      // The link goes first (W-3664): it moves the invoice's version, and a send that emailed and then failed to issue is
      // recognised only while the invoice has not changed since the email.
      await this.prisma.forTenant().invoice.update({
        where: { id: invoice.id },
        data: { recurringInvoiceId: ri.id },
      });

      // If autoSend, actually EMAIL the invoice to the customer. R5: this previously used
      // the mark-as-sent-only path (`send`), so the invoice flipped to SENT without any
      // email going out — despite the "Auto-send generated invoices to customer" setting.
      // Failures (no email on file, email not configured, send error) are logged and leave
      // the invoice as a DRAFT for the operator to send manually — never a dishonest SENT.
      let sendFailure: string | null = null;
      if (ri.autoSend) {
        try {
          await this.invoicesService.sendEmail(invoice.id);
        } catch (err: any) {
          sendFailure = runSendFailure(invoice.id, err); // B1251: the run is recorded as FAILED below, never SUCCESS
          this.logger.warn(`Recurring invoice ${invoice.id}: left as DRAFT. ${sendFailure}`);
        }
      }

      // REG-B106: only now — invoice created and linked — is the cycle a success. Never
      // carries nextRunAt (the claim above is the single schedule write on this path).
      // B1251: unless the auto-send email failed — the invoice is then a DRAFT nobody was told about, so the run is
      // FAILED with the not-emailed text (still billed: no retry offered, no schedule change).
      await this.prisma.forTenant().recurringInvoice.update({
        where: { id: ri.id },
        data:
          sendFailure === null
            ? { lastRunStatus: RUN_STATUS_SUCCESS, lastError: null }
            : { lastRunStatus: RUN_STATUS_FAILED, lastError: sendFailure },
      });
    } catch (err) {
      // REG-B106: the invoice EXISTS here — committed, and maybe already emailed when autoSend is
      // on — and only the bookkeeping failed. Two rules follow. (1) Never restore
      // nextRunAt: this cycle IS billed, so giving the schedule back would bill it twice.
      // (2) Never leave the claim's "interrupted before the invoice was created" text
      // behind: it is false, and a FAILED cycle reads as retryable on the operator
      // surfaces, so a "Run now" would claim the advanced nextRunAt and mint a SECOND
      // invoice for the same cycle. The message is rewritten to RUN_UNFINALIZED_ERROR,
      // which those surfaces use to suppress the retry hint. The error is not rethrown:
      // the invoice was created, so the caller gets it and the log carries the detail.
      const message = (err instanceof Error ? err.message : String(err)).slice(0, 200);
      this.logger.error(
        `Recurring invoice ${ri.id}: invoice ${invoice.id} was created but the run could not be finalized (${message})`,
      );
      await this.prisma
        .forTenant()
        .recurringInvoice.update({
          where: { id: ri.id },
          data: {
            lastRunStatus: RUN_STATUS_FAILED,
            lastError: `${RUN_UNFINALIZED_ERROR} (invoice ${invoice.id}): ${message}`.slice(0, 500),
          },
        })
        .catch((e: any) =>
          this.logger.error(
            `Recurring invoice ${ri.id}: the unfinalized outcome could not be recorded (${e?.message ?? e})`,
          ),
        );
    }

    return invoice;
  }

  // ─── Scheduled cron ──────────────────────────────────────────────────────

  @LeaderCron("0 0,10 * * *", "recurring-invoices.generateDueRecurringInvoices")
  async generateDueRecurringInvoices() {
    // RF-008: cron has no HTTP request context so ALS is empty. Fetch all
    // active tenants and run each in its own ALS scope so forTenant() works.
    const activeTenants = await this.prisma.tenant.findMany({
      where: { status: "ACTIVE" },
      select: { id: true },
    });

    let totalSuccess = 0;
    let totalFail = 0;
    let totalSuppressed = 0;

    // W-3672: one business's error never stops the ones behind it; what is due stays due for the next run.
    const runBusiness = (tenant: { id: string }) =>
      this.tenantCtx.run(tenant.id, async () => {
        const today = await this.businessDay(); // W-3063: due when its date has come on the business's own calendar
        const due = await this.prisma.forTenant().recurringInvoice.findMany({
          // REG-B131: never generate (or auto-email) for a removed customer. Stateless, so a restored
          // customer's schedule resumes on its own; nextRunAt is left untouched while removed.
          where: { isActive: true, nextRunAt: { lte: today }, customer: { deletedAt: null } },
          include: { items: true, customer: true },
        });

        totalSuppressed += await countSuppressedByRemoval(
          this.prisma.forTenant().recurringInvoice,
          { isActive: true, nextRunAt: { lte: today } },
          this.logger,
          tenant.id,
          "recurring invoice(s)",
        );

        if (due.length === 0) return;
        this.logger.log(`[tenant:${tenant.id}] Processing ${due.length} due recurring invoice(s)…`);

        for (const ri of due) {
          try {
            // null = skipped (cycle already claimed, or suspended by a selling restriction): not "generated"
            if (await this.generateInvoiceFromTemplate(ri)) totalSuccess++;
          } catch (err) {
            totalFail++;
            this.logger.error(
              `[tenant:${tenant.id}] Failed to generate invoice for recurring template ${ri.id} (customer: ${ri.customerId}): ${err instanceof Error ? err.message : err}`,
            );
          }
        }
      });
    for (const tenant of activeTenants)
      await runBusiness(tenant).catch((err) =>
        this.logger.error(`[tenant:${tenant.id}] Recurring invoices stopped: ${err?.stack ?? err}`),
      );

    this.logger.log(
      `Recurring invoices: ${totalSuccess} generated, ${totalFail} failed, ${totalSuppressed} suppressed (customer removed) across ${activeTenants.length} tenant(s).`,
    );
  }
}
