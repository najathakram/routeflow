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
import { BadRequestException } from "@nestjs/common";
import { FulfillPath, ItemStatus, OrderStatus } from "@prisma/client";
import { calendarDateFromIso } from "../common/calendar-date";
import type { PrismaService } from "../prisma/prisma.service";
import { resolveFulfilPath, type FulfilCaller, type FulfilPathDeps } from "./fulfil-path-resolver";
import { EDIT_BLOCKING_INVOICE_WHERE } from "../invoices/order-edit-revert-set";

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

/** The later day an order waits for; "" when it can go out now: no day, `today`, or a day gone by. */
function laterDay(o: { requestedDeliveryDate?: Date | null }, today: string): string {
  const day = calendarDateFromIso(o.requestedDeliveryDate);
  return day > today ? day : "";
}

/**
 * The orders that fold together in one pass.
 * With `today` (the automatic join, W-3576): each later delivery day is a group of its own, like a path.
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
  const groupOf = (o: T) => effectiveFulfilPath(o) + (today ? laterDay(o, today) : "");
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
}

/**
 * Find the most recent active (DRAFT/PENDING) order for a customer (the buyer portal merges new items
 * into it; staff create offers it as a merge target). `mergeAs` limits the search to orders on the
 * incoming order's path (see the module doc).
 */
export async function findActiveOrderImpl(
  prisma: Pick<PrismaService, "forTenant">,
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
  return prisma.forTenant().order.findFirst({
    where: {
      customerId,
      status: { in: [OrderStatus.DRAFT, OrderStatus.PENDING] },
      skipAutoMerge: false,
      // units_v1: a unit-aware order is never a MERGE target; display reads keep it visible.
      ...mergeGuard,
      shippedAt: null, // an already-shipped order is never a merge target (see `unshipped`)
      // SA-1144 Decision 6: a paid, part-paid or written-off order (or one holding a live payment) is never a merge target:
      // the edit refuses it, so the new order is created on its own, never refused at placement.
      ...(opts.forMerge ? { invoices: { none: EDIT_BLOCKING_INVOICE_WHERE } } : {}),
      ...mergeCandidateWhere(fulfillPath),
    },
    include: {
      lineItems: {
        where: { status: { not: ItemStatus.CANCELLED } },
        include: { product: { select: { id: true, name: true, unit: true } } },
      },
      customer: { select: { id: true, businessName: true } },
    },
    orderBy: { createdAt: "desc" },
  });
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
): Promise<void> {
  if (await orders.findActiveOrder(customerId, { forMerge: true, mergeAs })) {
    throw new BadRequestException(
      "This customer has an open order. Enter a backdated order as a separate order.",
    );
  }
}
