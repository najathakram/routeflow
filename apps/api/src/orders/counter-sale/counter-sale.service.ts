import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from "@nestjs/common";
import { FulfillPath } from "@prisma/client";
import { recorderOf } from "../../invoices/payment-row-writer";
import { roundMoney, confirmedRemaining } from "@routeflow/pricing";
import { sumInlineReturnCredit } from "../../returns/inline-return-credit.util";
import type { CounterSaleResponse, CounterTenderSplitFields } from "@routeflow/types";
import { API_ERROR_CODES } from "../../common/api-error-codes";
import { creditAfterTender } from "../credit-limit-guard";
import { configuredTaxRatePercent } from "../../common/tax-rate";
import { calendarDateFromIso, tenantTodayDay } from "../../common/calendar-date";
import { tenantTimeZone } from "../../common/tenant-time-zone";
import { PrismaService } from "../../prisma/prisma.service";
import { InvoicesService } from "../../invoices/invoices.service";
import { TILL_LOCK_HELD } from "../../invoices/counter-payment-guard";
import { walkInStoreCreditRefusal } from "../../credit-notes/walk-in-credit-guard";
import type { JwtPayload } from "../../auth/jwt-payload.interface";
import { OrdersService } from "../orders.service";
import type { CounterSaleDto } from "./counter-sale.dto";
import { assertCounterSalesEnabled } from "./counter-sale-gate";
import { resolveLineUnits, type LineUnitsProduct } from "../../products/line-units";
import { saleChangedConflict, saleVoidedConflict, storedSaleState } from "../sale-replay-guard";
import { toCounterOrderItem } from "./counter-sale-lines";
import { resolveTierPrices } from "./counter-sale-tier-price";
import { assertReplaySamePrices } from "./counter-sale-replay-price";
import { AuditService } from "../../audit/audit.service";
import { operatorDeniedGroups } from "../../auth/permissions/operator-denied-groups";
import { mayEditPrice } from "../../auth/permissions/price-edit-answer";
import {
  buildCounterSaleResponse,
  isCounterTenderCashRow,
  isTender,
  type InvoiceRow,
} from "./counter-sale-readback";
import { readReceiptProductTotals } from "../../documents/receipt-product-totals";
import {
  FULFILMENT_CAPABILITY_READER,
  type FulfilmentCapabilityReader,
} from "./fulfilment-capability-reader";
import {
  allocateOldestFirst,
  assertCheckNotPostdatedForTenant,
  assertPaymentShape,
  type CounterPaymentInput,
  assertWalkInTenderCoversTotal,
  counterCreditPaidNow,
  type CounterPaymentMethod,
  planCounterPayment,
  toPrismaMethod,
} from "./counter-sale-payment";
import { LockTimeoutError, LockUnavailableError, withAdvisoryLock } from "../../common/db-locks";
import type { DuplicatePaymentRefExisting } from "@routeflow/types";
import { duplicateOf, tenderRefDedupe } from "./counter-duplicate-ref";
import { markOpenInvoicesToCollect } from "../../invoices/to-collect";
import { WalkInCustomerService } from "./walk-in-customer";
import { readReturnData, readReturnItems } from "./counter-return-read";
import { counterReturnSplit, type CounterReturnSplit } from "./counter-sale-today";
import { counterCloseShared, counterTenderPaidAt } from "./counter-tender-window";

// A customer id no row holds: lets the tenant-wide steps of the replay lookup answer by key alone.
const NO_CUSTOMER = "00000000-0000-0000-0000-000000000000";

/**
 * POST /orders/counter-sale (SA-655): ONE staff call that rings an over-the-counter sale as a
 * PICKUP order, invoices it, and records the tender.
 *
 * It composes services that each own their own transaction, so the unit is NOT atomic, and is built
 * so every failure leaves something honest:
 *  - everything judged from the request alone is refused BEFORE anything is written;
 *  - `OrdersService.createSale` (create -> DELIVERED -> invoice -> send) writes the sale. A refusal from
 *    create() (credit limit, license, selling restriction) is atomic inside create(): nothing written.
 *    A failure after create leaves a DELIVERED order that a retry with the SAME Idempotency-Key finishes;
 *  - the payment runs after the sale commits against the invoice's server-computed POST-send balance.
 *    If it cannot be recorded the sale stays an open invoice on account and the 201 says so
 *    (`paymentRecorded: false` + `paymentErrorCode`); it is never rolled back;
 *  - `recordPayment` has no key of its own, so a replay records only the SHORTFALL between the planned
 *    allocation and the tender already stored per invoice (a partial first attempt is resumed, never
 *    repeated), and `paymentRecorded` always comes from what is STORED.
 *
 * No line/tax/total math lives here (create() + @routeflow/pricing own it) and no stock call: the one
 * decrement is create()'s. Staff oversell is allowed by policy (oversell-policy.ts), so there is no
 * stock refusal to map. No lock is added: skipAutoMerge bypasses every merge path.
 *
 * Known gap: two truly concurrent first submits of one key can both resume the invoice step (createSale
 * has no order-keyed lock); the key makes a sequential retry safe, and the invoice row lock keeps the
 * payment single.
 */
@Injectable()
export class CounterSaleService {
  private readonly logger = new Logger(CounterSaleService.name);

  constructor(
    private readonly orders: OrdersService,
    private readonly invoices: InvoicesService,
    private readonly walkIns: WalkInCustomerService,
    private readonly prisma: PrismaService,
    @Inject(FULFILMENT_CAPABILITY_READER)
    private readonly capability: FulfilmentCapabilityReader,
    private readonly audit: AuditService,
  ) {}

  async ring(
    dto: CounterSaleDto,
    user: JwtPayload,
    idempotencyKey?: string,
  ): Promise<CounterSaleResponse> {
    // 1. Gate: the tenant's capability must offer a counter.
    await assertCounterSalesEnabled(this.capability, this.prisma.getTenantId());

    // 2. Request-only validation: nothing is written until all of it passes.
    if (dto.walkIn && dto.customerId) {
      throw new BadRequestException({
        code: API_ERROR_CODES.WALK_IN_WITH_CUSTOMER,
        message: "Choose a customer or a walk-in, not both",
      });
    }
    if (!dto.walkIn && !dto.customerId) {
      throw new BadRequestException("Choose a customer or mark the sale as a walk-in");
    }
    let walkIn = !!dto.walkIn;
    // W-863 (SA-932): a walk-in return is refunded at the till, never credited to the shared walk-in account.
    if (walkIn && dto.inlineReturn) throw walkInStoreCreditRefusal();
    assertPaymentShape(dto.payment, walkIn);
    // Interim till guard: judged on the TENANT's day, before any write.
    await assertCheckNotPostdatedForTenant(this.prisma, dto.payment);

    // 3. Tenant-scoped existence checks (another tenant's ids are simply not found).
    const packs = await this.assertProductsExist(dto.items.map((i) => i.productId));
    let customerId: string;
    if (walkIn) {
      customerId = await this.walkIns.getOrCreateWalkIn();
    } else {
      const customer = await this.prisma.forTenant().customer.findFirst({
        where: { id: dto.customerId, deletedAt: null },
        select: { id: true, isWalkIn: true },
      });
      if (!customer) throw new NotFoundException("Customer not found");
      customerId = customer.id;
      // The kept walk-in RECORD (park/resume) is a walk-in however the request names it: same refusals,
      // same tender rule, before any write.
      if (customer.isWalkIn === true) {
        if (dto.inlineReturn) throw walkInStoreCreditRefusal();
        walkIn = true;
        assertPaymentShape(dto.payment, true);
      }
    }

    // S1: a CHECK dated after the tenant's today is not paid now; the zone is read only when one is sent.
    let checkToday: string | undefined;
    const tender: CounterPaymentInput = dto.payment; // the shape that may carry a checkDate
    if (tender.method === "CHECK" && tender.checkDate) {
      const zone = await tenantTimeZone(this.prisma);
      checkToday = tenantTodayDay(zone, new Date());
    }

    // 4. The sale. create()'s own refusals propagate untouched.
    let replayed = false;
    const primary = await this.orders.createSale(
      {
        customerId,
        items: dto.items.map((i) => toCounterOrderItem(i, packs.get(i.productId) ?? null)),
        notes: dto.notes,
        deliveredNow: true,
        // W-1188: the till sends nothing for Today, so the default path is byte-identical to before.
        ...(dto.orderDate ? { orderDate: dto.orderDate } : {}),
        idempotencyKey,
        // Row 510: the till's acknowledgement of a RESTRICTION_WARNING. create() judges the sale at the STORE's state
        // (counterSale -> COUNTER -> sale-fulfilment.ts) and stamps for THIS user; it is not part of the replay's cart.
        restrictionOverrides: dto.restrictionOverrides,
        warningHash: dto.warningHash,
        // W-863: create() captures the return and issues its credit in the sale's own transaction (the one return writer).
        ...(dto.inlineReturn ? { inlineReturn: dto.inlineReturn } : {}),
      } as never,
      user,
      {
        fulfillPath: FulfillPath.PICKUP,
        counterSale: true,
        // POS-5: create() refuses a real price change from a caller who may not make one (403
        // PRICE_EDIT_NOT_PERMITTED), against its own server-resolved price and before any write.
        // W-870: over the OPERATOR's denied groups, read live (PRICING switched off = no price change at the till);
        // the office answer (`priceEditAllowedFor`) reads the same denied groups, so the till and the office agree.
        priceEditAllowed: mayEditPrice(user.role, await operatorDeniedGroups(this.prisma, user)),
        // B1209: a walk-in's tender is judged against the SERVER total inside create(), before anything is written.
        beforeWrite: walkIn
          ? ({ total }) => assertWalkInTenderCoversTotal(dto.payment, total)
          : undefined,
        // S1 (C42): the credit gate counts only what stays owed after this tender (cash/card paid now);
        // a pending check and ON_ACCOUNT count 0. The total is create()'s own, so this is a function of it.
        creditPaidNow: (total) => counterCreditPaidNow(tender, total, checkToday),
        // The walk-in has no mailbox: no INVOICE_SENT message (never sendEmail for them either).
        suppressInvoiceNotify: walkIn || undefined,
        onReplay: (existing, cart) => {
          // The replay lookup does not filter on counterSale (keys are client UUIDs per tenant), so a
          // key that belongs to an ordinary staff/buyer order lands here. Refuse BEFORE any write.
          if (existing.counterSale !== true) {
            throw new ConflictException({
              code: API_ERROR_CODES.COUNTER_SALE_KEY_CONFLICT,
              message:
                "This Idempotency-Key already belongs to another order, not a counter sale. Start a new sale.",
            });
          }
          // W-1188: a different business day on the same key is a changed sale, refused before any write.
          if ((calendarDateFromIso(existing.orderDate) || null) !== (dto.orderDate ?? null)) {
            throw new ConflictException({
              code: API_ERROR_CODES.COUNTER_SALE_KEY_CONFLICT,
              message:
                "This Idempotency-Key already belongs to a sale with a different date. Start a new sale.",
            });
          }
          // POS-5: a price that differs from the stored sale's is a changed cart, like any other.
          assertReplaySamePrices(existing, cart ?? dto.items);
          replayed = true;
        },
      },
    );
    const orderId: string = primary.orderId;
    const order = await this.prisma.forTenant().order.findFirst({
      where: { id: orderId },
      select: {
        id: true,
        orderNumber: true,
        registerKey: true, // SA-750r3: the till this sale is counted on
        tax: true,
        total: true, // SA-849: what the gate netted the tender against
        // POS-5: only the lines a staff price change produced (read back from storage for the audit row).
        lineItems: {
          where: { overriddenBy: { not: null } },
          select: {
            productId: true,
            unitPrice: true,
            originalPrice: true,
            priceType: true,
            overrideReason: true,
          },
          orderBy: { position: "asc" },
        },
      },
    });
    if (!replayed) await this.auditPriceEdits(user, order, customerId);

    // 5. The tender, against what is STORED now. The re-read -> "no tender yet" -> record window runs
    // under the shared advisory lock keyed on the order, so two concurrent same-key submits cannot
    // both pass the test (recordPayment has no key of its own). ON_ACCOUNT takes no money: no lock.
    const method = dto.payment.method;
    let invoices: InvoiceRow[];
    let planError: string | undefined;
    let duplicate: DuplicatePaymentRefExisting | undefined;
    if (method === "ON_ACCOUNT") {
      invoices = await this.readInvoices(orderId);
      // SA-1026: "the check is not in hand yet": the invoice(s) of this sale are marked To collect right after the sale
      // committed (createSale is several steps, so there is no one transaction to ride). Replay-safe: the first intent stays,
      // and a retry of a half-finished first attempt completes the mark. The response reads the column back.
      if (dto.payment.expectedMethod) {
        await markOpenInvoicesToCollect(this.prisma, invoices as never, dto.payment.expectedMethod);
        invoices = await this.readInvoices(orderId);
      }
    } else {
      try {
        // SA-750r3: the SHARED end-of-day close lock rides this pinned connection (lock order: counter-tender -> counter-close
        // -> Invoice FOR UPDATE), so a close waits for a tender in flight and the tender never lands behind its cutoff.
        const till = { counterSale: true, registerKey: order?.registerKey };
        const locked = await withAdvisoryLock(
          {
            family: "counter-tender",
            key: orderId,
            mode: "wait",
            sharedAlso: counterCloseShared(this.prisma.getTenantId(), till),
          },
          () => this.tender(dto, orderId, till, user),
        );
        if (!locked.acquired) throw new LockTimeoutError("counter-tender", orderId, 0);
        ({ invoices, planError, duplicate } = locked.value);
      } catch (e) {
        // The sale is already committed: a contended or unavailable lock must not turn into a 500 over a
        // finished sale. It reads as an unrecorded payment (the invoice stays open; the same key retried
        // finishes it). Errors from inside the locked section are not lock errors and still propagate.
        if (!(e instanceof LockTimeoutError || e instanceof LockUnavailableError)) {
          // SA-849 path (d): a closed day's 409 after the sale committed gets the re-check's log + audit; its body is unchanged.
          const code = (e as { getResponse?: () => { code?: string } })?.getResponse?.()?.code;
          if (code === API_ERROR_CODES.COUNTER_SALE_DAY_CLOSED)
            // SA-876: never let the re-check replace the 409 (async, and its failure is swallowed)
            await this.creditRecheck(
              orderId,
              customerId,
              order?.total,
              tender,
              checkToday,
              code,
              user,
            ).catch(() => undefined);
          throw e;
        }
        this.logger.warn(`counter sale ${orderId}: tender lock not taken (${e.message})`);
        planError = API_ERROR_CODES.COUNTER_PAYMENT_NOT_RECORDED;
        invoices = await this.readInvoices(orderId);
      }
    }

    // SA-849: the gate counted this tender; it did not fully record -> the ONE post-tender re-check (never blocks).
    const creditOverLimit = planError
      ? await this.creditRecheck(
          orderId,
          customerId,
          order?.total,
          tender,
          checkToday,
          planError,
          user,
        ).catch(() => null) // an alert never fails a finished sale (SA-849 rule 1)
      : null;

    // SA-764: the stored tendered as the tender left it (the pre-tender read above may hold a stale figure).
    // EVERY request method (row 290), so a CARD or ON_ACCOUNT replay on a sale first tendered in CASH serves
    // what by-key serves. A new ON_ACCOUNT sale stores no tendered (null): nothing is served, nothing is written.
    const tendered = await this.prisma.forTenant().order.findFirst({
      where: { id: orderId },
      select: { counterCashTendered: true, tax: true },
    });
    const response = buildCounterSaleResponse({
      payment: dto.payment,
      order: order && {
        ...order,
        counterCashTendered: tendered?.counterCashTendered,
        // the tax as the tender left it (the invoice back-sync can move it)
        tax: tendered?.tax ?? order.tax,
      },
      configuredTaxPercent: await configuredTaxRatePercent(this.prisma),
      invoices,
      replayed,
      planError,
      duplicate,
      split: await this.tenderSplit(orderId, invoices, replayed),
      totals: await readReceiptProductTotals(this.prisma.forTenant(), orderId), // W-2719
    });
    return creditOverLimit ? { ...response, creditOverLimit } : response;
  }

  /**
   * SA-849 (S1 S-1): what the gate netted (the same `counterCreditPaidNow` over the stored total) and, when it was
   * anything, `creditAfterTender`: DARK warns, ENFORCED warns + audits once per order + answers the figures. `"read-only"`
   * (W-736, by-key): the figures alone, no log line or audit row.
   */
  private async creditRecheck(
    orderId: string,
    customerId: string | null | undefined,
    total: unknown,
    tender: CounterPaymentInput,
    checkToday: string | undefined,
    planError: string,
    user: JwtPayload | "read-only",
  ) {
    const gross = Number(total ?? 0);
    // W-863 (SA-945 MUST 6): the return credit stored on this sale (the SERVER's figure, read back, never the request's)
    // pays the order down before the tender, so it is netted, not on account: judge what is left after it.
    const credit = Math.min(
      gross,
      await sumInlineReturnCredit(this.prisma.forTenant(), orderId).catch(() => 0),
    );
    const sum = roundMoney(gross - credit);
    const netted = roundMoney(counterCreditPaidNow(tender, sum, checkToday) + credit);
    const deps = {
      prisma: this.prisma,
      entitlements: this.orders.entitlements,
      logger: this.logger,
      policies: this.orders.policies,
    };
    // SA-849 rule 1: the SAME switch as the gate that netted the till tender (the counter sale's create gate: "order")
    const at = {
      tenantId: this.prisma.getTenantId(),
      customerId,
      orderId,
      total: sum,
      netted,
      action: "order" as const,
    };
    if (user === "read-only") return creditAfterTender(deps, { ...at, planError, readOnly: true });
    return creditAfterTender(deps, {
      ...at,
      planError,
      actor: user.sub ?? null,
      impersonatedBy: user.impersonatedBy ?? null,
    });
  }

  /**
   * POS-5: ONE `counter-sale.price-edited` audit row per NEW sale that carries a price change, written from the
   * STORED lines (never the request). No row when nothing was edited or on a replay (known gap: if the first attempt
   * died after the sale committed, its retry is a replay and writes none; the line's own `overriddenBy` +
   * `overrideReason` remain the durable record). The sale is already committed: a failure here is logged, never thrown.
   */
  private async auditPriceEdits(
    user: JwtPayload,
    order: {
      id: string;
      orderNumber?: string | null;
      lineItems?: Array<{
        productId?: string | null;
        unitPrice: unknown;
        originalPrice?: unknown;
        priceType?: string | null;
        overrideReason?: string | null;
      }> | null;
    } | null,
    customerId: string,
  ): Promise<void> {
    const edited = order?.lineItems ?? [];
    if (!order || edited.length === 0) return;
    try {
      // The TIER price each edit started from (originalPrice is the LIST price): server-resolved, read-only.
      const tierPrices = await resolveTierPrices(
        this.prisma.forTenant(),
        customerId,
        edited.flatMap((l) => (l.productId ? [l.productId] : [])),
        { prisma: this.prisma, entitlements: this.orders.entitlements },
      );
      await this.audit.log({
        tenantId: this.prisma.getTenantId() ?? null,
        userId: user.sub,
        impersonatedBy: user.impersonatedBy ?? null,
        action: "counter-sale.price-edited",
        entityType: "Order",
        entityId: order.id,
        meta: {
          orderNumber: order.orderNumber,
          lines: edited.map((l) => ({
            productId: l.productId ?? null,
            originalPrice: l.originalPrice == null ? null : Number(l.originalPrice),
            tierPrice: (l.productId ? tierPrices.get(l.productId) : undefined) ?? null,
            unitPrice: Number(l.unitPrice),
            priceType: l.priceType ?? null,
            reason: l.overrideReason ?? null,
          })),
        },
      });
    } catch (e) {
      this.logger.warn(
        `counter sale ${order.id}: price-edit audit not written (${(e as Error)?.message ?? e})`,
      );
    }
  }

  /**
   * The locked half of the tender. Replay-safe by comparing what is STORED per invoice with the planned
   * allocation and recording only the shortfall. That comparison is sound here because a counter sale's
   * invoices are born in the same request as the tender, so any stored tender is this sale's own earlier
   * attempt (pickup-complete's invoice pre-exists, so it must key on the request instead).
   */
  private async tender(
    dto: CounterSaleDto,
    orderId: string,
    till: { counterSale: boolean; registerKey?: string | null },
    user: JwtPayload,
  ): Promise<{
    invoices: InvoiceRow[];
    planError?: string;
    duplicate?: DuplicatePaymentRefExisting;
  }> {
    let invoices = await this.readInvoices(orderId);
    let planError: string | undefined;
    let duplicate: DuplicatePaymentRefExisting | undefined;
    const method = dto.payment.method;
    // The plan is made against each invoice's balance BEFORE any tender of this sale (its total less the
    // wallet credit applied), so a replay computes the SAME allocation the first call did; what is already
    // stored per invoice is then subtracted and only the SHORTFALL is recorded. "A tender exists" is not
    // "recorded": a first call that paid sibling 1 and failed on sibling 2 is resumed, never repeated.
    const balances = invoices.map((i) => ({
      id: i.id,
      balance: confirmedRemaining(
        Number(i.total),
        (i.payments ?? []).filter((p) => !isTender(p)),
      ),
    }));
    const plan = planCounterPayment({
      method,
      amount: dto.payment.amount,
      balance: roundMoney(balances.reduce((sum, b) => sum + b.balance, 0)),
    });
    if (plan.kind === "refuse") {
      // A refusal only stands when nothing was taken yet: a stored tender means a payment already went in.
      if (!invoices.some((i) => (i.payments ?? []).some(isTender))) {
        // Row 638: a refused retry must not leave a crashed cash attempt's figure standing as "cash handed over".
        planError = (await this.clearStaleCashTendered(orderId))
          ? plan.code
          : API_ERROR_CODES.COUNTER_PAYMENT_NOT_RECORDED;
      }
    } else if (plan.kind === "pay") {
      // The allocation is pure, so it is made first: the closed-day check below must run before ANY write.
      const writes = allocateOldestFirst(balances, plan.amount)
        .map((part) => {
          const row = invoices.find((i) => i.id === part.invoiceId)!;
          const stored = roundMoney(
            (row.payments ?? [])
              .filter((p) => isTender(p))
              .reduce((sum, p) => sum + Number(p.amount), 0),
          );
          const due = roundMoney(
            Math.min(part.amount - stored, confirmedRemaining(Number(row.total), row.payments)),
          );
          return { invoiceId: part.invoiceId, due };
        })
        .filter((w) => w.due > 0);
      // SA-750r3: with the shared close lock held, the instant the payment is dated (the DATABASE clock) must not sit in a
      // closed window: 409 COUNTER_SALE_DAY_CLOSED, nothing written. It runs BEFORE the SA-764 cash-tendered write below, so a
      // closed-day refusal leaves nothing stored, and outside the try so it is not mapped to "not recorded". A replay with
      // nothing left to record writes nothing and is never refused.
      const paidAt = writes.length
        ? await counterTenderPaidAt(this.prisma, this.prisma.getTenantId(), till)
        : undefined;
      // SA-764: the CASH handed over is stored BEFORE any money moves, so a paid sale can never lack its tender.
      // Until a CASH tender row anchors it the amount is overwritten (a failed first attempt's stale figure must
      // not survive a retry); once one exists it is frozen (only a NULL is filled). A replay with NOTHING left to record
      // (`writes` empty) is frozen too, anchored or not: it only fills a NULL. Same lock, no transaction.
      if (method === "CASH") {
        const anchored = invoices.some((i) => (i.payments ?? []).some(isCounterTenderCashRow));
        const fillNullOnly = anchored || writes.length === 0;
        try {
          await this.prisma.forTenant().order.updateMany({
            where: fillNullOnly ? { id: orderId, counterCashTendered: null } : { id: orderId },
            data: { counterCashTendered: roundMoney(plan.tendered) },
          });
        } catch (e) {
          this.logger.warn(
            `counter sale ${orderId}: cash tendered not stored (${(e as Error)?.message ?? e})`,
          );
          planError = API_ERROR_CODES.COUNTER_PAYMENT_NOT_RECORDED;
        }
      }
      // Row 638: a card / check tender states no cash figure, so one left by a crashed cash attempt (written before
      // any row, see above) is cleared BEFORE any money moves, unless a tender row already stands (then it is
      // frozen, as for cash). A clear that fails takes no money, like a cash figure that could not be stored.
      if (method !== "CASH" && !invoices.some((i) => (i.payments ?? []).some(isTender))) {
        if (!(await this.clearStaleCashTendered(orderId)))
          planError = API_ERROR_CODES.COUNTER_PAYMENT_NOT_RECORDED;
      }
      // A tender that could not be stored takes NO money: the payment loop is skipped entirely.
      if (!planError) {
        try {
          // Row 498: this sale's payments are ONE attempt for the reference dedupe (its sibling invoices, and a resumed
          // call's earlier stored tender rows), so they never collide with each other; any OTHER sale's payment does.
          const paymentAttempt = {
            ids: new Set(
              invoices.flatMap((i) => (i.payments ?? []).filter(isTender).map((p) => p.id)),
            ),
          };
          for (const [i, { invoiceId, due }] of writes.entries()) {
            // SA-750r3: the shared close lock is already held on the pinned connection (tillLockHeld)
            await this.invoices.recordPayment(
              invoiceId,
              {
                amount: due,
                method: toPrismaMethod(method)!,
                reference: dto.payment.reference,
                ...(paidAt ? { paidAt } : {}),
              } as never,
              {
                by: recorderOf(user, "COUNTER"), // W-1503 K2a
                tillLockHeld: TILL_LOCK_HELD,
                paymentAttempt,
                refDedupe: tenderRefDedupe(user, dto.payment),
                // the ROW stays ungrouped: that is how the sale's own tender is recognised (counter-tender-row.ts)
                ...(writes.length > 1 && { lineGroupId: orderId, laterPart: i > 0 }),
              },
            );
          }
        } catch (e) {
          this.logger.warn(
            `counter sale ${orderId}: payment not recorded (${(e as Error)?.message ?? e})`,
          );
          planError = API_ERROR_CODES.COUNTER_PAYMENT_NOT_RECORDED;
          duplicate = duplicateOf(e) ?? undefined; // WHY, for the till's "Record anyway" (SA-837b)
        }
      }
      invoices = await this.readInvoices(orderId);
    }
    return { invoices, planError, duplicate };
  }

  /**
   * Row 638: NULL the sale's stored cash tendered. Only called while no tender row is stored and the request states no
   * cash figure, so whatever is there came from a cash attempt that wrote it and crashed before its row. Filtered on a
   * set figure, so the usual sale (nothing stored) matches nothing. Returns false (logged) when the write fails.
   */
  private async clearStaleCashTendered(orderId: string): Promise<boolean> {
    try {
      await this.prisma.forTenant().order.updateMany({
        where: { id: orderId, counterCashTendered: { not: null } },
        data: { counterCashTendered: null },
      });
      return true;
    } catch (e) {
      this.logger.warn(
        `counter sale ${orderId}: stale cash tendered not cleared (${(e as Error)?.message ?? e})`,
      );
      return false;
    }
  }

  /**
   * GET /orders/counter-sale/by-key/:key. The sale this key rang, from STORAGE: the same replay lookup
   * create() uses (`findReplayCandidateByKey`: key table first, then the Order column; tenant-scoped), then
   * the same read-back `ring` ends with, `replayed: true`. No writes, no payment, no capability gate.
   * Without the request's payment the body carries no `change`, and `paymentRecorded` is read from what is
   * stored: an ON_ACCOUNT sale (no tender, nothing asked of the till) reads `paymentRecorded:true`, a stored
   * tender that leaves balance owing reads `false`. With the till's own `method` POST's rule applies to it
   * (a tender that failed completely reads `false`). A half-written sale (no invoice rows at all, or an invoice still DRAFT on a PENDING / DELIVERED order) is a coded 409
   * COUNTER_SALE_INCOMPLETE (re-POST finishes it); a voided or cancelled one is COUNTER_SALE_VOIDED (start a
   * new sale); a moved order with no invoice is COUNTER_SALE_CHANGED (check with the office, do not re-ring); nothing stored for the key, or an order whose Order.counterSale marker is not true (a staff/buyer order that shares the key store), is a definitive 404.
   */
  async byKey(key: string, method?: CounterPaymentMethod): Promise<CounterSaleResponse> {
    // The replay lookup rides forTenant(), which is UNSCOPED without a tenant: refuse, like create().
    if (!this.prisma.getTenantId()) {
      throw new ForbiddenException("Idempotency-Key requires a tenant-scoped session");
    }
    // A customer id no row can hold: only the tenant-wide steps of the lookup can match (the key is the
    // identity here, not the customer).
    const order = await this.orders.findReplayCandidateByKey(key, NO_CUSTOMER);
    if (!order || order.counterSale !== true) {
      throw new NotFoundException({
        code: API_ERROR_CODES.COUNTER_SALE_NOT_FOUND,
        message: "No sale exists for this key",
      });
    }
    // The ONE stored-sale rule (shared with createSale's replay guard): voided / cancelled is definitive,
    // an order with no invoice rows at all (or a still-DRAFT invoice) is half-written, anything else is a live sale.
    const all = await this.prisma
      .forTenant()
      .invoice.findMany({ where: { orderId: order.id }, select: { status: true } });
    const state = storedSaleState(
      order.status,
      all.map((r: { status: string }) => r.status),
    );
    if (state === "voided") throw saleVoidedConflict();
    if (state === "changed") throw saleChangedConflict();
    if (state === "incomplete") {
      throw new ConflictException({
        code: API_ERROR_CODES.COUNTER_SALE_INCOMPLETE,
        message: "This sale was not finished: re-POST with the same key to finish it",
      });
    }
    const invoices = await this.readInvoices(order.id);
    // With the till's own method the SAME rule POST applies decides paymentRecorded (one function, no copy).
    const response = buildCounterSaleResponse({
      payment: method ? { method } : undefined,
      order,
      invoices,
      replayed: true,
      configuredTaxPercent: await configuredTaxRatePercent(this.prisma),
      split: await this.tenderSplit(order.id, invoices, true),
      totals: await readReceiptProductTotals(this.prisma.forTenant(), order.id), // W-2719
    });
    // W-736 (SA-876 LOW 2): the same credit line the POST answered, READ-ONLY (no log line, no audit row). Only with the
    // till's method: without it the tender, and so what the gate netted, is unknown.
    const creditOverLimit =
      method && response.paymentRecorded === false
        ? await this.creditRecheck(
            order.id,
            order.customerId,
            order.total,
            { method } as CounterPaymentInput,
            undefined,
            response.paymentErrorCode ?? API_ERROR_CODES.COUNTER_PAYMENT_NOT_RECORDED,
            "read-only",
          ).catch(() => null)
        : null;
    return creditOverLimit ? { ...response, creditOverLimit } : response;
  }

  /**
   * SA-1077 / W-1090: the sale's tender split, by the ONE derivation the Today's row and the emailed receipt call
   * (`counterReturnSplit`), so the till's receipt reads the same Payment method / Paid / Returned rows as the reprint.
   * - A NEW sale none of whose payments applied a credit note has no return of its own to find: the split is worked out with
   *   empty reads, so a plain sale gains no query.
   * - Anything else reads the returns and credit notes (`readReturnData`, the email's read). `invoiceIds` holds EVERY invoice
   *   of the order, live or dead (`readInvoices` drops the dead ones), so a credit applied on a dead sibling is never "elsewhere".
   * - Any throw logs a warning and serves NO split: the sale has committed, a failed read never turns a finished sale into a 500,
   *   and the receipt keeps its earlier words.
   */
  private async tenderSplit(
    orderId: string,
    invoices: InvoiceRow[],
    replayed: boolean,
  ): Promise<(CounterReturnSplit & Pick<CounterTenderSplitFields, "returnItems">) | undefined> {
    try {
      const payments = invoices.flatMap((i) =>
        (i.payments ?? []).map((p) => ({
          invoiceId: i.id,
          method: p.method ?? "",
          amount: p.amount,
          status: p.status ?? "",
          creditNoteId: p.creditNoteId ?? null,
          reference: p.reference ?? null,
        })),
      );
      if (!replayed && !payments.some((p) => !!p.creditNoteId)) {
        return counterReturnSplit({
          orderId,
          invoiceIds: invoices.map((i) => i.id),
          payments,
          returns: [],
        });
      }
      const db = this.prisma.forTenant();
      const tenantId = this.prisma.getTenantId();
      if (!tenantId) return undefined;
      const allInvoices: Array<{ id: string }> = await db.invoice.findMany({
        where: { orderId },
        select: { id: true },
      });
      const read = await readReturnData(tenantId, db, orderId, payments);
      const split = counterReturnSplit({
        orderId,
        invoiceIds: allInvoices.map((i) => i.id),
        payments: read.payments,
        returns: read.returnData.returns,
        carriedReturns: read.returnData.carriedReturns,
        creditNotes: read.returnData.creditNotes,
      });
      // SA-1211 A1.1 / SA-1231: the goods of the returns rung on THIS sale (never an older credit applied as a tender); its
      // own try, so a failed list never drops the money fields above
      let returnItems: Awaited<ReturnType<typeof readReturnItems>>;
      try {
        returnItems = await readReturnItems(tenantId, db, read.returnData.returns);
      } catch (e) {
        this.logger.warn(
          `counter sale ${orderId}: returned items not read (${(e as Error).message})`,
        );
      }
      return returnItems ? { ...split, returnItems } : split;
    } catch (e) {
      this.logger.warn(`counter sale ${orderId}: tender split not read (${(e as Error).message})`);
      return undefined;
    }
  }

  /** Every product must exist for this tenant; answers each one's pack size (the writer's `unitsPerBox`). */
  private async assertProductsExist(productIds: string[]): Promise<Map<string, number | null>> {
    const unique = [...new Set(productIds)];
    const found: Array<LineUnitsProduct & { id: string }> = await this.prisma
      .forTenant()
      .product.findMany({
        where: { id: { in: unique } },
        select: { id: true, unit: true, unitsPerBox: true },
      });
    if (found.length !== unique.length) throw new NotFoundException("Product not found");
    // The pack factor of a plain, label-less counter line, read the ONE sanctioned way (resolveLineUnits,
    // units_v1), never off the product.
    return new Map(found.map((row) => [row.id, resolveLineUnits(row, [], null).unitsPerBox]));
  }

  private async readInvoices(orderId: string): Promise<InvoiceRow[]> {
    return this.prisma.forTenant().invoice.findMany({
      // A VOID / WRITTEN_OFF invoice is not part of the sale (recordPayment refuses both): reading it
      // back would put its id, total and balance into the response and the tender plan.
      where: { orderId, status: { notIn: ["VOID", "WRITTEN_OFF"] } },
      include: {
        payments: { orderBy: { createdAt: "asc" } },
        // the stored lines: the rate the sale's tax rate is read from, and the price facts a receipt strikes a list price from
        items: {
          select: {
            id: true,
            createdAt: true,
            // the order line's scan position: the read-back sorts by it (lines of one transaction share createdAt)
            orderItem: { select: { position: true } },
            taxRate: true,
            productId: true,
            unitPrice: true,
            originalPrice: true,
            priceType: true,
            // CQ-03: the levy each line billed and its category name, so the receipt prints it as its own charge
            categoryTaxAmount: true,
            trackedCategoryId: true,
            categoryTaxType: true,
            trackedCategory: { select: { id: true, name: true, taxType: true } },
          },
          // a deterministic base order (row 322a); the read-back then sorts by scan position (inScanOrder)
          orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        },
      },
      orderBy: { createdAt: "asc" },
    });
  }
}
