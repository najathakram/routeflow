/**
 * ONE merge predicate for every order-merge entry point (L-167): two orders only ever fold into each
 * other when they share the same EFFECTIVE fulfil path. A carrier (SHIP) order must never be folded
 * into a delivery (ROUTE) order, or the parcel disappears from the shipping flow (or a route stop grows
 * a carrier line).
 *
 *  - `findActiveOrder` (staff create auto-merge, the buyer's active-order fold, the backdated-order check)
 *    narrows its candidate search with `mergeCandidateWhere`;
 *  - `mergeAllPendingForCustomer` (also the post-commit sweeps, the standing-order templates and the
 *    hourly sweep) and `forceConsolidateCustomer` keep only the winner's path via `sameFulfilPathAsWinner`.
 *
 * No new lock: the callers' `withAdvisoryLock("order-merge")` stays the only one.
 */
import { BadRequestException, HttpException } from "@nestjs/common";
import { FulfillPath, ItemStatus, OrderStatus } from "@prisma/client";
import { API_ERROR_CODES } from "../common/api-error-codes";
import {
  calendarDateFromIso,
  calendarStampFromInput,
  tenantTodayDay,
} from "../common/calendar-date";
import { tenantTimeZone } from "../common/tenant-time-zone";
import type { PrismaService } from "../prisma/prisma.service";
import type { OrdersService } from "./orders.service";
import { resolveFulfilPath, type FulfilCaller, type FulfilPathDeps } from "./fulfil-path-resolver";
import { EDIT_BLOCKING_INVOICE_WHERE } from "../invoices/order-edit-revert-set";
import { ORDER_LINE_ORDER_BY } from "./line-position";
import { mergeBlockedByDiscount } from "./merge-discount-guard";
import { OFFLINE_GATE_FINDING_CODES } from "./offline/offline-create";
import { LINE_CANCELLED_BY_SELLER } from "./order-edit-cancelled";

/** An order's path; a row with none (never the case in production: the column is NOT NULL) is ROUTE. */
export function effectiveFulfilPath(o: { fulfillPath?: FulfillPath | null }): FulfillPath {
  return o.fulfillPath ?? FulfillPath.ROUTE;
}

/**
 * An order that has already SHIPPED (`shippedAt` is stamped only by the ship transition and survives an
 * unmark and a reopen) is never a merge candidate, winner or loser: a fold deletes the losers, which would
 * destroy a shipped order and its `shippedAt` (and walk around the carrier-order cancel/delete guard).
 */
export function unshipped<T extends { shippedAt?: Date | null }>(orders: T[]): T[] {
  return orders.filter((o) => !o.shippedAt);
}

type Dated = { requestedDeliveryDate?: Date | null; routeRun?: { scheduledDate: Date } | null };

/**
 * The day an order goes out (W-3578, owner Q57): its route's day, else the day it is wanted; "" for `today` and for no
 * day, which go out together. RouteFlow makes two orders one only when this is the same, at every door.
 */
function dayOf(o: Dated, today: string): string {
  const day = calendarDateFromIso(o.routeRun?.scheduledDate ?? o.requestedDeliveryDate);
  return day === today ? "" : day;
}

/** The wanted day after a join: the staying order's (the first) own, else the earliest it takes in. Never lost. */
export function joinedDay(orders: Dated[]): Date | null {
  const [own, ...taken] = orders.map((o) => o.requestedDeliveryDate);
  return own ?? taken.filter((d) => !!d).sort((a, b) => +a! - +b!)[0] ?? null;
}

/**
 * The orders that fold together in one pass.
 * With `today` (the automatic join, W-3576): each delivery day is a group of its own, like a path.
 *  - With `focusId` (a post-create sweep): exactly the focus order's path group, so the sweep's winner is
 *    always the order the caller just created (or what it folded into), never another path's pair; a
 *    focus that is not a candidate folds nothing.
 *  - Without (the hourly sweep, force-consolidate): the first path (most recent first) that has MORE THAN
 *    ONE order, so [SHIP newest, ROUTE, ROUTE] still merges the ROUTE pair and never touches the SHIP
 *    order; with no path holding two, just the winner (the most recent), a no-op fold.
 * Orders on other paths are left exactly as they are (the next sweep takes the next pair).
 */
export function sameFulfilPathAsWinner<
  T extends {
    id?: string;
    fulfillPath?: FulfillPath | null;
    requestedDeliveryDate?: Date | null;
  },
>(orders: T[], focusId?: string, today?: string): T[] {
  const groupOf = (o: T) => effectiveFulfilPath(o) + (today ? dayOf(o, today) : "");
  const groups = new Map<string, T[]>();
  for (const o of orders) groups.set(groupOf(o), [...(groups.get(groupOf(o)) ?? []), o]);
  if (focusId) {
    // not a candidate itself (skipAutoMerge, already shipped, ...): fold nothing for this caller
    const focus = orders.find((o) => o.id === focusId);
    return focus ? groups.get(groupOf(focus))! : [];
  }
  if (orders.length <= 1) return orders;
  return [...groups.values()].find((g) => g.length > 1) ?? [orders[0]];
}

/** The `where` fragment that limits a merge-target search to the incoming order's path. */
export function mergeCandidateWhere(fulfillPath?: FulfillPath): { fulfillPath?: FulfillPath } {
  return fulfillPath ? { fulfillPath } : {};
}

/**
 * The path an incoming order will carry, resolved EXACTLY as order create resolves it (the caller passes
 * the shared resolver, `fulfil-path-resolver.ts`): the pre-merge candidate search and the create can
 * never disagree about which path an order is on.
 */
export type ResolveIncomingPath = (
  explicit: FulfillPath | null | undefined,
  stored: FulfillPath | null | undefined,
) => Promise<FulfillPath>;

async function incomingFulfilPath(
  prisma: Pick<PrismaService, "forTenant">,
  customerId: string,
  explicit: FulfillPath | null | undefined,
  resolve: ResolveIncomingPath,
): Promise<FulfillPath> {
  const customer = await prisma
    .forTenant()
    .customer.findFirst({ where: { id: customerId }, select: { fulfillPath: true } });
  return resolve(explicit, customer?.fulfillPath);
}

/**
 * The incoming order's path: `explicit` when it asked for one, else the customer's stored path. The
 * audience and the role are REQUIRED (SA-763r M1) so the search resolves the path exactly as create
 * does, POS mode included.
 */
export type MergeAs = { explicit?: FulfillPath | null } & FulfilCaller;

export interface MergeSearchOpts {
  /** A merge-target search: exclude orders a merge must not touch (unit-aware lines). */
  forMerge?: boolean;
  mergeAs?: MergeAs;
  /** The incoming order's day: only an order for that day is a target. None: the newest one, whatever its day. */
  day?: string;
  /** With `day`, where a person is asked first: else the newest of another day, never one already on a route. */
  orOtherDay?: boolean;
  /** Drafts only. */
  drafts?: true;
}

/**
 * Find the most recent active (DRAFT/PENDING) order for a customer (the buyer portal merges new items
 * into it; staff create offers it as a merge target). `mergeAs` limits the search to orders on the
 * incoming order's path (see the module doc).
 */
export async function findActiveOrderImpl(
  prisma: PrismaService,
  customerId: string,
  opts: MergeSearchOpts = {},
  /** units_v1: the caller's guard fragment (a unit-aware order is never a merge target). */
  mergeGuard: object = {},
  /** The shared resolver's inputs (`fulfil-path-resolver.ts`): the incoming path resolves EXACTLY as create's. */
  fulfilDeps: FulfilPathDeps = { tenantId: null },
) {
  // `mergeAs`: the caller is about to fold an incoming order in; resolve ITS path (explicit, else the
  // customer's stored one) and only consider orders on the same path.
  const { mergeAs } = opts;
  const fulfillPath = mergeAs
    ? await incomingFulfilPath(prisma, customerId, mergeAs.explicit, (explicit, stored) =>
        resolveFulfilPath(fulfilDeps, {
          explicit,
          stored,
          audience: mergeAs.audience,
          role: mergeAs.role,
          deniedGroups: mergeAs.deniedGroups,
        }),
      )
    : undefined;
  // Orders flagged skipAutoMerge are intentionally kept separate by an operator —
  // do NOT propose them as a merge target. The next operator-initiated create for
  // the same customer should still see no "active" order to merge into.
  const where = {
    customerId,
    status: opts.drafts ? OrderStatus.DRAFT : { in: [OrderStatus.DRAFT, OrderStatus.PENDING] },
    skipAutoMerge: false,
    // units_v1: a unit-aware order is never a MERGE target; display reads keep it visible.
    ...mergeGuard,
    shippedAt: null, // an already-shipped order is never a merge target (see `unshipped`)
    // SA-1144 Decision 6: a paid, part-paid or written-off order (or one holding a live payment) is never a merge target:
    // the edit refuses it, so the new order is created on its own, never refused at placement.
    ...(opts.forMerge ? { invoices: { none: EDIT_BLOCKING_INVOICE_WHERE } } : {}),
    ...mergeCandidateWhere(fulfillPath),
  };
  const orderBy = { createdAt: "desc" as const };
  const wanted = opts.day ? calendarStampFromInput(opts.day) : null;
  let id: string | undefined;
  if (wanted) {
    const today = tenantTodayDay(await tenantTimeZone(prisma, { tenantId: fulfilDeps.tenantId }));
    const waiting = await prisma.forTenant().order.findMany({
      where,
      select: {
        id: true,
        requestedDeliveryDate: true,
        routeRun: { select: { scheduledDate: true } },
      },
      orderBy,
    });
    const day = dayOf({ requestedDeliveryDate: wanted }, today);
    id = (
      waiting.find((o) => dayOf(o, today) === day) ??
      (opts.orOtherDay ? waiting.find((o) => !o.routeRun) : undefined)
    )?.id;
    // a day gone by can't become its own order: without a match the newest one is the target, as without a day
    if (!id && calendarDateFromIso(wanted) >= today) return null;
  }
  return prisma.forTenant().order.findFirst({
    where: { ...where, ...(id ? { id } : {}) },
    include: {
      lineItems: {
        where: { status: { not: ItemStatus.CANCELLED } },
        include: { product: { select: { id: true, name: true, unit: true, unitsPerBox: true } } },
        orderBy: ORDER_LINE_ORDER_BY, // W-1187: a merge writes the lines back in the order it reads them
      },
      customer: { select: { id: true, businessName: true } },
    },
    orderBy,
  });
}

/** The code of a coded refusal, else "". */
export function refusalCode(error: unknown): string {
  const body = error instanceof HttpException ? error.getResponse() : null;
  return (body as { code?: string } | null)?.code ?? "";
}

/** What a draft isn't asked, as a buyer is refused it (a hidden item is: it stays refused). */
const DRAFT_TAKES: readonly string[] = [
  ...OFFLINE_GATE_FINDING_CODES,
  API_ERROR_CODES.CREDIT_LIMIT_REFUSED,
  API_ERROR_CODES.INSUFFICIENT_STOCK,
];

/** Refusals of the order a cart joins; if that isn't the newest, the cart is its own. Never a "try again" code: saved twice. */
export const OWN_ORDER_INSTEAD: readonly string[] = [
  ...DRAFT_TAKES,
  LINE_CANCELLED_BY_SELLER,
  API_ERROR_CODES.FILED_PERIOD_LOCKED,
  API_ERROR_CODES.BUYER_LINE_QTY_OVER_MAX,
  API_ERROR_CODES.FAMILY_NOT_SELLABLE,
];

/** W-3578: `save` is refused, but the same key's other press made its order meanwhile: that order is the answer (a replay). */
export const saveOrTwin = <T>(
  orders: Pick<OrdersService, "findReplayCandidateByKey">,
  key: string | undefined,
  customerId: string,
  save: (asDraft: boolean) => Promise<T>,
  asDraft: boolean,
): Promise<T> =>
  save(asDraft).catch(async (e: unknown) => {
    if (!key || !(e instanceof HttpException) || e.getStatus() >= 500) throw e;
    const twin = await orders.findReplayCandidateByKey(key, customerId);
    if (!twin || twin.customerId !== customerId) throw e; // a key can be another customer's
    return save(twin.status === "DRAFT");
  });

/**
 * W-3578: a buyer's cart was refused, but before days were kept apart it was taken in: by a waiting draft, unjudged, or by
 * `beside`, the order it would have joined, under staff's license exception for that order alone.
 */
export async function savedAsDraftBefore(
  orders: { findActiveOrder(id: string, opts: MergeSearchOpts): Promise<object | null> },
  customerId: string,
  search: MergeSearchOpts,
  error: unknown,
  prisma: Pick<PrismaService, "forTenant">,
  beside?: { id: string },
): Promise<boolean> {
  const code = refusalCode(error);
  if (!DRAFT_TAKES.includes(code)) return false;
  const draft = await orders.findActiveOrder(customerId, { ...search, drafts: true });
  if (draft && !mergeBlockedByDiscount([draft])) return true;
  if (!beside || code !== API_ERROR_CODES.REGULATED_AUTH_REQUIRED) return false;
  const where = { customerId, scope: `ORDER:${beside.id}` };
  return !!(await prisma.forTenant().authorizationOverride.findFirst({ where }));
}

/**
 * A backdated order is refused while an open order it would MERGE into exists (an auto-merge folds into the
 * existing order, whose own business date stays authoritative). "Would merge into" = same fulfil path, the
 * same `mergeAs` rule the create's own merge search uses.
 */
export async function assertNoBackdatedMerge(
  orders: { findActiveOrder(customerId: string, opts: MergeSearchOpts): Promise<unknown> },
  customerId: string,
  mergeAs: MergeAs,
  day?: string,
): Promise<void> {
  // the search staff's window asks: refused only where that question was there to answer (W-3578)
  const search = { forMerge: true, mergeAs, day, orOtherDay: true };
  if (await orders.findActiveOrder(customerId, search)) {
    throw new BadRequestException(
      "This customer has an open order. Enter a backdated order as a separate order.",
    );
  }
}
