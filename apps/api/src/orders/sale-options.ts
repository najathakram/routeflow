import { BadRequestException } from "@nestjs/common";
import type { FulfillPath } from "@prisma/client";
import type {
  CreateOrderOptions,
  PricedForWrite,
  ReplayedCart,
  ReplayedOrder,
} from "./order-create-options";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import type { CreateSaleDto } from "./dto/create-sale.dto";
import type { SourceLines } from "./source-line";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { resolveOrderDate, type OrderDatePolicy } from "./order-date";
import { calendarDateFromIso, startOfCalendarDay, tenantTodayDay } from "../common/calendar-date";

/**
 * INTERNAL options of `OrdersService.createSale` (SA-655): the counter sale threads these through the
 * prod-proven create -> DELIVERED -> invoice -> send flow. POST /orders/sell passes none and is unchanged.
 *  - `fulfillPath`: handed to create() as an internal option (PICKUP is not a writable DTO value).
 *  - `counterSale` (SA-672e): stamp Order.counterSale (only the counter POST sets it).
 *  - `suppressInvoiceNotify`: send the invoice without the INVOICE_SENT message (the walk-in has no mailbox).
 *  - `priceEditAllowed` (POS-5): create()'s option of the same name (counter sale only; absent for /sell).
 *  - `creditPaidNow` (S1): create()'s option of the same name (counter sale only; absent for /sell).
 *  - `onReplay`: called when `dto.idempotencyKey` replayed an earlier sale; createSale then RESUMES it.
 */
export interface SaleOptions {
  fulfillPath?: FulfillPath;
  counterSale?: boolean;
  /** IF-1S.7 7b: create()'s `invoiceFirstDraft` (the draft wrapper only). */
  invoiceFirstDraft?: boolean;
  /** W-2860: an invoice-led plain sale; when it ends up delivered later its order takes the same origin mark. */
  markDeliverLater?: true;
  suppressInvoiceNotify?: boolean;
  priceEditAllowed?: boolean;
  onReplay?: (order: ReplayedOrder, cart?: ReplayedCart) => void;
  /** B1209: create()'s `beforeWrite` (the server total, before anything is written). */
  beforeWrite?: (priced: PricedForWrite) => void | Promise<void>;
  /** S1: create()'s `creditPaidNow` (the credit gate counts only what stays owed after this tender). */
  creditPaidNow?: (total: number) => number;
  /** IF-1S.R PR 3: create()'s INTERNAL `sourceLines` (the recurring sale's agreed price and pack, per product). */
  sourceLines?: SourceLines;
  /** IF-1S.R PR 3: the invoice's notes; the key set (null included) stores `newInvoiceText`, never "Order #N". */
  invoiceNotes?: string | null;
  /** IF-1S.R PR 3: the invoice stores today's template-run terms (no default due date or label), never the default terms. */
  plainTerms?: true;
}

/**
 * The delivery-date picker (owner 2026-08-25): `deliveredOn` REPLACES `deliveredNow`'s binary when
 * present — past/today is a (back)dated delivered sale, a future date is a scheduled deliver-later
 * order carrying that requested date. `deliveredNow` is still honoured alone for older clients; when
 * both are sent, `deliveredOn` wins. Extracted verbatim from createSale.
 *
 * Row 735b: "today" is the TENANT's calendar day in `zone` (`TenantConfig.timezone`, UTC when null/invalid - the
 * `calendar-date.ts` contract and the same helpers as the past-date guard), not the UTC day. The day the picker
 * sent is read by its literal first ten characters (the house rule) and compared as a day: later than the tenant's
 * today is a scheduled order, today and earlier a delivered sale. `now` is the clock (tests).
 */
export function resolveSaleDelivery(
  dto: CreateSaleDto,
  user: JwtPayload,
  zone: string | null | undefined,
  now: Date,
  /** W-1188: the gate's required inputs (the caller's denied groups, and COUNTER for the till, else OFFICE). */
  gate: { deniedGroups: readonly string[]; policy: OrderDatePolicy },
) {
  let deliveredNow = dto.deliveredNow;
  const resolved = (raw: string | undefined, policy: OrderDatePolicy) =>
    resolveOrderDate(raw, { role: user.role, deniedGroups: gate.deniedGroups, zone, now, policy });
  // W-1188: a forward date never stamps a physical hand-over in the future: deliveredAt = min(orderDate, now).
  const dated = resolved(dto.orderDate, gate.policy);
  // (a zone ahead of UTC reads its own today as a stamp later than `now`: only a day after the tenant's today is "future")
  let deliveredAt = dated && calendarDateFromIso(dated) > tenantTodayDay(zone, now) ? now : dated;
  let requestedDeliveryDate = dto.requestedDeliveryDate;
  if (dto.deliveredOn != null) {
    const parsed = new Date(dto.deliveredOn);
    if (Number.isNaN(parsed.getTime())) throw new BadRequestException("Invalid delivery date");
    if (dto.deliveredOn.slice(0, 10) > calendarDateFromIso(startOfCalendarDay(now, zone))) {
      deliveredNow = false;
      requestedDeliveryDate = dto.deliveredOn;
    } else {
      // Past/today: the sale happened on that day, so it goes through the same
      // staff-only gate and 2-year floor backdating has always had.
      deliveredNow = true;
      deliveredAt = resolved(dto.deliveredOn, "OFFICE"); // past or today by construction
    }
  }
  assertDraftNotDelivered(dto.asDraft, deliveredNow); // 7b: refused before the order is created
  return { deliveredNow, deliveredAt, requestedDeliveryDate };
}

/**
 * A draft is never delivered on the spot: 400 ORDER_DRAFT_CANNOT_DELIVER_NOW, refused before anything is written. ONE owner
 * (R-2413/R-2414): POST /orders (SA-1158, a DRAFT with immediateDelivery) and the draft sale (IF-1S.7 7b, asDraft with
 * deliveredNow) both call it.
 */
export function assertDraftNotDelivered(isDraft: boolean | undefined, deliveredNow: boolean): void {
  if (isDraft && deliveredNow)
    throw new BadRequestException({
      code: API_ERROR_CODES.ORDER_DRAFT_CANNOT_DELIVER_NOW,
      message: "A draft can't be delivered on the spot. Finish the draft first, then deliver it.",
    });
}

/**
 * The invoices of a replayed sale oldest first (createInvoiceFromOrder lists an already-invoiced order newest first); two
 * made at the same instant (a split sale writes its siblings together) keep the lower invoice NUMBER first (the standard
 * invoice, then its "-R1" regulated sibling), so "the oldest" is one row whatever order the database returned them in. The
 * id is the last resort only: invoice ids are random uuids, a tiebreak on them is deterministic but meaningless.
 */
export function oldestFirst<
  T extends { createdAt?: Date | string | null; id?: string; invoiceNumber?: string | null },
>(invoices: readonly T[]): T[] {
  return [...invoices].sort(
    (a, b) =>
      +new Date(a.createdAt ?? 0) - +new Date(b.createdAt ?? 0) ||
      (a.invoiceNumber ?? "").localeCompare(b.invoiceNumber ?? "", undefined, { numeric: true }) ||
      (a.id ?? "").localeCompare(b.id ?? ""),
  );
}

/**
 * create()'s options for a sale: always `skipAutoMerge`; plus the internal PICKUP path and, ONLY when an
 * Idempotency-Key is present, the replay signal (so a plain /sell call is byte-identical to before).
 */
export function saleCreateOptions(
  sale: SaleOptions,
  idempotencyKey: string | undefined,
  markReplay: () => void,
  deliveredNow?: boolean,
): CreateOrderOptions {
  return {
    skipAutoMerge: true,
    ...(sale.fulfillPath ? { fulfillPath: sale.fulfillPath } : {}),
    ...(sale.counterSale ? { counterSale: true } : {}),
    ...(sale.invoiceFirstDraft ? { invoiceFirstDraft: true as const } : {}),
    ...(sale.markDeliverLater && deliveredNow === false
      ? { invoiceFirstDraft: true as const, deliverLater: true as const }
      : {}),
    ...(sale.priceEditAllowed !== undefined ? { priceEditAllowed: sale.priceEditAllowed } : {}),
    ...(sale.beforeWrite ? { beforeWrite: sale.beforeWrite } : {}),
    ...(sale.sourceLines ? { sourceLines: sale.sourceLines } : {}),
    ...(sale.creditPaidNow ? { creditPaidNow: sale.creditPaidNow } : {}),
    ...(idempotencyKey
      ? {
          saleReplay: true as const,
          onReplay: (order, cart) => {
            markReplay();
            sale.onReplay?.(order, cart);
          },
        }
      : {}),
  };
}
