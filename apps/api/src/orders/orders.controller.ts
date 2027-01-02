import type { BannedMergedLine } from "./merge-restriction-warning";
import type { KeptSeparateOrder } from "./merge-lock-recheck";
import {
  Controller,
  Get,
  Post,
  Patch,
  Put,
  Delete,
  Body,
  Param,
  Query,
  Headers,
  HttpCode,
  UseGuards,
  BadRequestException,
  ConflictException,
  Logger,
  Optional,
  ParseUUIDPipe,
  ServiceUnavailableException,
} from "@nestjs/common";
import { ApiTags, ApiBearerAuth, ApiHeader } from "@nestjs/swagger";
import { Throttle } from "@nestjs/throttler";
import { notesOnly } from "./note-alone";
import { OrdersService } from "./orders.service";
import { draftInvoiceFirstSale, finalizeInvoiceFirstSale } from "./invoice-first-sale";
import { requireIdempotencyKey } from "./counter-sale/required-idempotency-key";
import { assertInvoiceFirstSaleDoor, plainSaleOptions } from "./invoice-first-sale-gate";
import { assertCreditCustomerNotWalkIn } from "../credit-notes/walk-in-credit-guard";
import { RestrictionAckDto } from "../selling-restrictions/dto/restriction-ack.dto";
import { EditDryRun } from "./edit-dry-run"; // B1659 C1b
import { ASK_THROTTLE, askEditTotal } from "./order-edit-total";
import { fulfilCaller } from "./fulfil-path-resolver";
import { posModeDeniedGroups } from "./counter-sale/till-permission.guard";
import { ChangeRequestsService } from "./change-requests.service";
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard";
import { RolesGuard } from "../auth/guards/roles.guard";
import { Roles } from "../auth/decorators/roles.decorator";
import { CostRead, redactOrderCost } from "../common/cost-fields";
import { CurrentUser } from "../auth/decorators/current-user.decorator";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { OrderStatus, UserRole } from "@prisma/client";
import { StaffOrderEmailService, type PendingOrderRef } from "../messaging/staff-order-email";
import { ListOrdersDto } from "./dto/list-orders.dto";
import { CreateOrderDto } from "./dto/create-order.dto";
import { ResolveReviewFlagDto } from "./dto/resolve-review-flag.dto";
import { offlineCreateOptions, resolveOfflineRequest } from "./offline/offline-create";
import { resolveReviewFlag as resolveFlag } from "./offline/review-flags";
import { CreateSaleDto } from "./dto/create-sale.dto";
import { ChangeOrderStatusDto } from "./dto/change-order-status.dto";
import { UpdateOrderItemsDto } from "./dto/update-order-items.dto";
import { ReorderLinesDto } from "./dto/reorder-lines.dto";
import { UpdateShipmentDto } from "./dto/update-shipment.dto";
import { UpdateFulfillPathDto } from "./dto/update-fulfill-path.dto";
import { ReopenOrderDto } from "./dto/reopen-order.dto";
import { CreateChangeRequestDto } from "./dto/create-change-request.dto";
import { ResolveChangeRequestDto } from "./dto/resolve-change-request.dto";
import { backToDelivered } from "./back-to-delivered";
import { foldTarget } from "./fold-target";
import { joinedHeader, pricesStayed } from "./merge-header";
import { changeOrderDates, OrderDatesDto } from "./order-dates-edit";
import { foldMergeItems, type FoldMergeOptions } from "./merge-items";
import { mergeRounds, type MergeRound } from "./merge-rounds";
import { latestEditRevisionNumber } from "./order-revisions";
import { assertNoUnitAwareLines } from "./unit-aware-guard";
import { mergeRequestHash } from "./merge-idempotency";
import { assertBuyerCreateItemsWithinCap } from "./buyer-line-cap";
import { withAdvisoryLock } from "../common/db-locks";
import {
  LOCK_UNAVAILABLE,
  LOCK_UNAVAILABLE_MESSAGE,
  isMergeContention,
  mapLockError,
} from "./merge-contention";
import { logDiscountedSkip, mergeBlockedByDiscount } from "./merge-discount-guard";
import { OWN_ORDER_INSTEAD, refusalCode, saveOrTwin } from "./merge-candidates";
import type { CreateOrderOptions } from "./order-create-options";
import { orderAsItIs, stampTypedPrices, takeOrderTypedPrices } from "./typed-prices";
import { PrismaService } from "../prisma/prisma.service";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { calendarStampFromInput, tenantTodayDay } from "../common/calendar-date";
import { tenantTimeZone } from "../common/tenant-time-zone";
import { BatchShipDto, PackingSlipsDto } from "./dto/batch-ship.dto";
import { OrderBatchShipService } from "./order-batch-ship";
import { PackingSlipService } from "./packing-slip.service";
import { toCustomerOrder } from "../common/staff-only-fields";
import { StockAvailabilityService } from "./stock-availability.service";
import { StockAvailabilityQueryDto } from "./dto/stock-availability-query.dto";
import { MAX_STOCK_AVAILABILITY_IDS } from "./stock-availability";

import { RequirePermission, PermissionBase } from "../auth/permissions/permission.decorators";
import { OperatorPermissionsService } from "../auth/permissions/operator-permissions.service";
import { permissionDeniedException } from "../auth/permissions/permission-errors";
import { ownNotes } from "../invoices/invoice-moved-from";
import { withOwnSingles } from "../invoices/loose-line-pack";
import { priceEditAllowedFor } from "../auth/permissions/price-edit";
import type { OperatorPermissionGroup } from "@routeflow/types";

/** Who may print an order's slip; an invoice's slip adds FINANCE. */
const ORDER_SLIP_GROUPS: OperatorPermissionGroup[] = ["ORDERS", "DISPATCH"];
@RequirePermission("ORDERS")
@ApiTags("orders")
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller("orders")
export class OrdersController {
  constructor(
    private readonly ordersService: OrdersService,
    private readonly changeRequestsService: ChangeRequestsService,
    private readonly batchShipService: OrderBatchShipService,
    private readonly packingSlipService: PackingSlipService,
    // SA-1086: the live stock note's read (pieces on hand + the save's own oversell verdict).
    private readonly stockAvailability: StockAvailabilityService,
    // SA-1063: tell the office when a CUSTOMER principal places, edits or cancels an order (see the pin spec).
    @Optional() private readonly staffOrderEmail?: StaffOrderEmailService,
    // IF-6b: the per-document rule on POST /orders/packing-slips (a Global module; absent only in bare unit builds).
    @Optional() private readonly permissions?: OperatorPermissionsService,
    @Optional() private readonly prisma?: PrismaService, // W-3965: absent only in bare unit builds
  ) {}

  private readonly logger = new Logger(OrdersController.name);

  /** SA-1063: after the commit, off the request path. Only a CUSTOMER principal is a buyer event. */
  private tellOfficeOfCustomerOrder(
    user: JwtPayload,
    orderId: string,
    merged: boolean,
    pendingBefore: PendingOrderRef[],
  ): void {
    if (user.role === UserRole.CUSTOMER) {
      void this.staffOrderEmail?.notifyBuyerOrderPlaced(orderId, { merged, pendingBefore });
    }
  }

  /** A CUSTOMER caller gets customer-facing fields only (common/staff-only-fields.ts); staff get `order` itself. */
  private async forCaller<T>(user: JwtPayload, order: T): Promise<T> {
    if (user.role !== UserRole.CUSTOMER) return order;
    await ownNotes(this.ordersService.prisma.forTenant(), order);
    return toCustomerOrder(order);
  }

  // F30/R11 (B199): the staff merge's read-fold-write critical section is
  // serialized by `withAdvisoryLock` (../common/db-locks) — a Postgres
  // advisory lock in the "order-merge" family, keyed by CUSTOMER and held on
  // a dedicated pinned connection, so it serializes across replicas and not
  // merely within one process. Do NOT reintroduce an in-process lock (the
  // former `mergeLocksByOrder` Map): it cannot see the other replicas.

  /**
   * F30/R8 (B196): `Idempotency-Key` arrives as a raw, entirely client-chosen
   * header and is written straight into a btree unique index — an oversized
   * one fails the INSERT with a raw index-row-size error that surfaces as a
   * 500. Bound it here, at the edge, before it reaches Prisma: a single
   * printable-ASCII token of at most 128 chars (the client sends a uuid). An
   * absent or blank header means "no key", never "the empty key".
   */
  private normalizeIdempotencyKey(raw: string | undefined): string | undefined {
    if (raw == null) return undefined;
    const key = raw.trim();
    if (!key) return undefined;
    if (!/^[\x21-\x7e]{1,128}$/.test(key)) {
      throw new BadRequestException(
        "Idempotency-Key must be at most 128 printable characters with no spaces",
      );
    }
    return key;
  }

  @Get()
  @UseGuards(RolesGuard)
  @Roles(UserRole.OPERATOR, UserRole.CUSTOMER)
  findAll(@Query() query: ListOrdersDto, @CurrentUser() user: JwtPayload) {
    return this.ordersService.findAll(query, user);
  }

  // F30/R8 (B196): a client-generated uuid-per-cart-session key. Threaded onto
  // the DTO (never a declared body field — see OrdersService.create's
  // comment) so a duplicate submit — queue self-duplication, a timed-out
  // request that actually completed — replays the ORIGINAL order instead of
  // creating a second one.
  @Post()
  @UseGuards(RolesGuard)
  @Roles(UserRole.OPERATOR, UserRole.CUSTOMER, UserRole.DRIVER)
  @ApiHeader({ name: "Idempotency-Key", required: false })
  @CostRead(redactOrderCost) // W-2210: the merged-order branch returns findOne
  async create(
    @Body() dto: CreateOrderDto,
    @CurrentUser() user: JwtPayload,
    @Headers("Idempotency-Key") rawIdempotencyKey?: string,
  ) {
    const idempotencyKey = this.normalizeIdempotencyKey(rawIdempotencyKey);
    const offline = resolveOfflineRequest(dto, user); // SA-1124: role, money and quote checks FIRST, before any merge logic
    // B1386: a CUSTOMER's line is capped on the piece total create builds (staff keep the DTO's own field bounds).
    if (user.role === UserRole.CUSTOMER) {
      const productIds = (dto.items ?? [])
        .map((i) => i.productId)
        .filter((id): id is string => !!id);
      const packs = productIds.length
        ? await this.ordersService.liveUnitsPerBoxByProduct(productIds)
        : new Map<string, number>();
      assertBuyerCreateItemsWithinCap(dto.items, packs);
    }
    const isStaff = user.role === UserRole.OPERATOR || (user.role as string) === "TENANT_ADMIN";
    // Legacy: forceNew=true is treated as an explicit "separate" choice.
    const choice: "merge" | "separate" | undefined =
      dto.mergeChoice ?? (dto.forceNew ? "separate" : undefined);

    // W-762 / SA-918: an order discount on either side never merges — the order is created on its own.
    let separateForDiscount = false;
    let beside = undefined as CreateOrderOptions["besideOrder"];
    let own: { asDraft: boolean; requestHash?: string } | undefined; // a refused Merge, saved as its own order
    if (isStaff && dto.customerId && !offline) {
      // A merge target must share the incoming order's fulfil path (merge-candidates.ts).
      const mergeAs = {
        explicit: dto.fulfillPath,
        ...fulfilCaller(
          user,
          await posModeDeniedGroups(this.ordersService.prisma, user, dto.fulfillPath),
        ),
      };
      // W-3578: that day's order first; another day's is offered too, and the question names both days.
      const day = dto.requestedDeliveryDate;
      const search = { forMerge: true, mergeAs, day, orOtherDay: true };
      const activeOrder = await this.ordersService.findActiveOrder(dto.customerId, search);
      if (activeOrder && mergeBlockedByDiscount([activeOrder, dto])) {
        separateForDiscount = true;
        logDiscountedSkip("orders.create", dto.customerId);
      } else if (activeOrder) {
        // Operator hasn't told us what to do — make them choose.
        if (!choice) {
          throw new ConflictException({
            code: API_ERROR_CODES.MERGE_CHOICE_REQUIRED,
            message: "An open draft/pending order exists for this customer.",
            activeOrder: await this.mergeSummary(activeOrder),
          });
        }
        if (choice === "merge") {
          // The merge writes items onto the existing order, whose own business date
          // stays authoritative — OrdersService.create (the only place orderDate is
          // parsed and stored) does not run on the merge path, so accepting a date here
          // would silently drop it. Rejecting it up here also keeps the "stale" branch
          // below honest: if the merge target turns out to be gone and the request falls
          // through to create(), `dto.orderDate` is guaranteed absent by this guard.
          if (dto.orderDate) {
            throw new BadRequestException(
              "A backdated order cannot be merged. Enter it as a separate order.",
            );
          }
          // F30/R11 (B199): denomination-aware fold (foldMergeItems above),
          // computed and written under the CUSTOMER advisory lock so concurrent
          // merges serialize — across replicas — instead of racing a lost
          // update. `activeOrder` above may already be stale by the time this
          // request's turn in the lock arrives, so re-read fresh state INSIDE it
          // rather than reuse that snapshot — and write to / return THAT order,
          // never the stale one.
          // B215: the fingerprint a same-key retry must match to be replayed (stored with the key).
          const requestHash = idempotencyKey
            ? mergeRequestHash({
                customerId: dto.customerId!,
                items: dto.items,
                appliedCreditNotes: dto.appliedCreditNotes,
                inlineReturn: dto.inlineReturn,
              })
            : undefined;
          // W-3578 (owner Q57): on a Merge the typed day counts. One gone by or unreadable is left out, as before: no new refusal.
          // Read here, before any goods move, and written in the goods' own save: both land or neither does.
          const typed = day ? calendarStampFromInput(day) : undefined;
          const today = typed && tenantTodayDay(await tenantTimeZone(this.ordersService.prisma));
          const typedDay = typed && typed.toISOString().slice(0, 10) >= today! ? typed : undefined;
          // W-3487: read before the lock. Without the right the open order's prices stay, and the merge still saves.
          const mayPrice = await priceEditAllowedFor(
            this.ordersService.prisma,
            user,
            "OrdersController.create merge",
          );
          let joining = activeOrder.id;
          let merged:
            | {
                kind: "merged";
                orderId: string;
                replayed: boolean;
                typed?: Array<Record<string, unknown>>;
              }
            | { kind: "stale" }
            | { kind: "discounted" };
          try {
            const lock = await withAdvisoryLock(
              // 10s, not the module default of 20s: the mobile api client aborts every request
              // at 15s (apps/mobile/lib/api-client.ts), so a 20s wait can only ever be seen by
              // the operator as a client-side timeout — the 409 that tells them to retry must be
              // reachable inside that budget. This is the ONE lock on this path that waits at
              // all: it is PRE-commit, so waiting buys a correct merge. Every POST-COMMIT
              // consolidation below passes `{ lockMode: "try" }` and never waits — only the
              // sweep/force paths (no client attached) take the service's 20s wait.
              { family: "order-merge", key: dto.customerId, mode: "wait", waitMs: 10_000 },
              mergeRounds(async ({ prices, check }) => {
                // The revision first: a change saved between the two reads is then seen as one (`mergeRounds`).
                const db = this.ordersService.prisma.forTenant();
                const seen = await latestEditRevisionNumber(db, joining);
                const current = await this.ordersService.findActiveOrder(dto.customerId!, search);
                if (current && current.id !== joining) {
                  joining = current.id; // another order by now: a fresh round reads its revision first
                  if (check)
                    throw new ConflictException({ code: API_ERROR_CODES.ORDER_REVISION_STALE });
                }
                // The in-lock re-read is AUTHORITATIVE. A null here means the pre-lock snapshot
                // is stale — the request that held this lock before us merged that order away or
                // deleted it — so there is nothing to fold into. Folding into `activeOrder`
                // anyway (the old `?? activeOrder` fallback) would write ABSOLUTE totals onto a
                // row that no longer exists or no longer belongs to this cart. Hand a sentinel
                // back instead and let the caller take the create path, exactly as it would have
                // had the PRE-lock read returned null.
                if (!current) return { kind: "stale" as const };
                // W-762: the open order took a discount while this request queued: keep the new order separate.
                if (mergeBlockedByDiscount([current])) return { kind: "discounted" as const };
                // F30/R8 (B196): this branch returns without ever reaching
                // OrdersService.create, so honour the replay key HERE too — the
                // fold computes ABSOLUTE totals, so a replayed merge (queue
                // re-delivery of a frozen mergeChoice:"merge" body) would fold the
                // same incoming items in a second time and inflate the order.
                // Scoped to THIS customer as well as the key — the key is
                // client-chosen, so a bare match could replay onto another
                // customer's order (and hand it back through findOne below).
                if (idempotencyKey) {
                  // B215: reads OrderIdempotencyKey (every merge wave's own key) before the Order
                  // column; the same key with a different cart is refused (409), never folded.
                  const replayed = await this.ordersService.findOrderIdByIdempotencyKey(
                    idempotencyKey,
                    dto.customerId!,
                    requestHash,
                    dto.inlineReturn, // #2424: the replay compares its items too
                    { items: dto.items, status: dto.status }, // BUG-A: a column hit compares the body
                  );
                  if (replayed) {
                    const replayedOrderId = replayed.orderId;
                    // B215: the fold runs at most ONCE per key — but its convergent tail may
                    // never have run. The key commits INSIDE the fold's transaction, so a retry
                    // that arrives after that commit and before (or during) the post-fold
                    // invoice resync + credit sync/settle lands here, and returning straight
                    // away would leave the order's linked invoice and applied credits silently
                    // out of sync forever. Re-run that tail — it is idempotent and may run N
                    // times — while still holding the customer advisory lock, so it cannot race
                    // a concurrent fold. The revision append is NOT re-run: it is append-only,
                    // not convergent.
                    //
                    // B215/R1 (round 2): the retry's own credit selection is applied ONLY on a
                    // VERIFIED hit — the key TABLE row whose stored fingerprint matched this
                    // body, i.e. provably the same cart the fold applied. A hit on the Order
                    // COLUMN carries no fingerprint (nothing stored to compare), so this body may
                    // be a DIFFERENT cart that merely reuses the key; passing its
                    // `appliedCreditNotes` would re-point a real order's credits from an
                    // unvalidated request. `undefined` there means "settle only, leave the stored
                    // selection alone" (reconcileOrderAfterEdit skips the sync outright).
                    await this.ordersService.replayMergeReconcile(
                      replayedOrderId,
                      dto.customerId!,
                      replayed.verified ? dto.appliedCreditNotes : undefined,
                    );
                    return { kind: "merged" as const, orderId: replayedOrderId, replayed: true };
                  }
                }
                // B649: foldMergeItems has no unitLabel field on MergeIncomingItem and never
                // reads or forwards one — a Case count merged into an open order would
                // silently fold as loose pieces/pack units at the pack price. The existing
                // unit-aware fence (assertOrderEditAllowed, called inside updateOrderItems
                // below) only inspects the ORDER's pre-fold lineItems, never this incoming
                // dto.items — by the time that guard runs, the fold has already happened and
                // the label is already gone. Refuse here instead, while the real unitLabel is
                // still on the wire, same fail-closed posture as every other un-converted
                // rewrite path (unit-aware-guard.ts's own doc comment).
                assertNoUnitAwareLines(
                  dto.items ?? [],
                  "added to an existing order this way",
                  // SA-142: this is the CREATE path — there is no existing order to send the
                  // operator to edit yet. The actual remedy is to not merge at all.
                  'Choose "Create as a separate order" instead.',
                );
                const incomingIds = (dto.items ?? [])
                  .map((i) => i.productId)
                  .filter(Boolean) as string[];
                const lines = await withOwnSingles(db, current.lineItems); // W-4052
                const fold = (as: MergeRound["prices"]) =>
                  foldMergeItems(lines, dto.items ?? [], {
                    ...foldOpts,
                    ...(as === "typed" ? { mayPrice } : { open: as }),
                  });
                const foldOpts: FoldMergeOptions = {
                  // B297 row 340 (foldTarget): the rate trio a NEW sale of each incoming product takes today —
                  // an existing line sold at a different trio does not absorb the added quantity.
                  liveTrioByProductId: await this.ordersService.liveTrioByProduct(incomingIds),
                  // SA-841 (B207): the live pack map, read HERE inside the advisory lock after the in-lock
                  // re-read (no second lock), over the stored ∪ incoming products; used only for a line with
                  // no pack of its own, and as the SA-124e(3) price basis.
                  liveUnitsPerBoxByProductId: await this.ordersService.liveUnitsPerBoxByProduct([
                    ...((current.lineItems ?? [])
                      .map((li) => li.productId)
                      .filter(Boolean) as string[]),
                    ...incomingIds,
                  ]),
                  // REG-B199: a bare staff scan qty is loose pieces
                  bare: "pieces",
                };
                const foldResult = fold(prices);
                if (foldResult.livePackFallbackProductIds.length > 0) {
                  this.logger.warn(
                    `foldMergeItems: order ${current.id} product(s) [${foldResult.livePackFallbackProductIds.join(", ")}] had box data but no resolvable pack of their own — deferred to the live product pack in updateOrderItems (B776/SA-124)`,
                  );
                }
                const header = joinedHeader(current, dto);
                const foldDto = {
                  items: foldResult.items,
                  expectedRevisionNumber: check ? seen : undefined,
                  // W-3487: the larger fee, once. Sent only when it is the new order's.
                  ...(header.shippingFee > Number(current.shippingFee ?? 0)
                    ? { shippingFee: header.shippingFee }
                    : {}),
                  // foldMergeItems returns the order's COMPLETE new line set, so
                  // this is a full replace. R10 made `replaceAll` explicit-only —
                  // without saying so out loud the merged absolute totals would
                  // land in the incremental-ADD branch and be appended on top of
                  // the untouched originals (every merged product duplicated).
                  replaceAll: true,
                  // Thread the operator's credit-note selection into the merge winner
                  // so the existing sync+settle logic applies it (else it's dropped).
                  ...(dto.appliedCreditNotes !== undefined
                    ? { appliedCreditNotes: dto.appliedCreditNotes }
                    : {}),
                  // #2094: a return taken on a merge lands on the winner in the same tx (updateOrderItems).
                  ...(dto.inlineReturn ? { inlineReturn: dto.inlineReturn } : {}),
                  // Row 510: the staff's acknowledgement of a restriction warning rides the fold unchanged.
                  restrictionOverrides: dto.restrictionOverrides,
                  warningHash: dto.warningHash,
                } as any;
                // B215: the idempotency key (when present) rides INTO updateOrderItems and
                // commits inside the fold's own transaction — a crash or a later throw can no
                // longer separate the two.
                // B465: isCreateMerge tells updateOrderItems this replace-all IS the staff
                // create path's own auto-merge, not an operator editing an existing order —
                // a line NEW to the order (no existing counterpart) skips the reason-required
                // guard here, exactly as separate create (no merge at all) already does. This
                // is an internal flag threaded from THIS call site only, never inferred from
                // the request body or the order's own state.
                await this.ordersService.updateOrderItems(current.id, foldDto, user, {
                  isCreateMerge: true,
                  header: {
                    requestedDeliveryDate: typedDay,
                    notes: dto.notes || undefined,
                    urgent: dto.urgent ? header.urgent : undefined,
                  },
                  ...(idempotencyKey
                    ? { idempotency: { key: idempotencyKey, responseHash: requestHash! } }
                    : {}),
                });
                // W-3487: a later round saved: the answer says which typed prices gave way.
                const typed = prices !== "typed" && mayPrice ? fold("typed").items : undefined;
                // Recorded only after the fold actually landed: a merge that threw
                // is retryable, and a retry must re-run rather than replay a write
                // that never happened.
                if (idempotencyKey) {
                  // Order-column stamp, kept for create()'s replay path (first key wins, best-effort,
                  // a separate commit). Merge replay no longer depends on it: the authoritative key
                  // row committed together with the fold above (B215).
                  try {
                    await this.ordersService.recordIdempotencyKey(current.id, idempotencyKey);
                  } catch (err) {
                    this.logger.error(
                      `idempotency record failed after merge commit tenant=${user.tenantId} customer=${dto.customerId} order=${current.id} key=${idempotencyKey}`,
                      err instanceof Error ? err.stack : String(err),
                    );
                  }
                }
                return { kind: "merged" as const, orderId: current.id, replayed: false, typed };
              }),
            );
            // `wait` mode either acquires or throws, so this is defensive only. Carries the
            // same coded body as mapLockError's 503 so downstream `isMergeContention` callers
            // recognise it too — it is the identical "no lock, nothing written" signal.
            if (!lock.acquired) {
              throw new ServiceUnavailableException({
                code: LOCK_UNAVAILABLE,
                message: LOCK_UNAVAILABLE_MESSAGE,
              });
            }
            merged = lock.value;
          } catch (e) {
            // 55P03 → 409 MERGE_IN_PROGRESS, no lock connection → 503, anything else rethrown.
            // This is PRE-commit: nothing has been written, so a retryable 409 is honest here.
            // W-3578: that day's order refused. Only the newest order, or the cart itself, may: else the cart is its own
            // order (a day gone by is left out, as above), a draft if the newest is one: a draft isn't judged.
            if (!OWN_ORDER_INSTEAD.includes(refusalCode(e))) mapLockError(e);
            const anyDay = { forMerge: true, mergeAs };
            const newest = await this.ordersService.findActiveOrder(dto.customerId, anyDay);
            if (!newest || newest.id === joining) mapLockError(e);
            merged = { kind: "stale" };
            const joins = !mergeBlockedByDiscount([newest]);
            if (joins) beside = newest;
            own = { asDraft: joins && newest.status === "DRAFT", requestHash };
            dto.requestedDeliveryDate = typedDay && day;
          }
          if (merged.kind === "discounted") {
            separateForDiscount = true;
            logDiscountedSkip("orders.create", dto.customerId);
          } else if (merged.kind === "stale") {
            // The merge target vanished while we queued for the lock. Nothing was written, so
            // this falls to `OrdersService.create`, whose customer-scoped key replay answers a
            // cart-mismatch 409 for a replayed merge (no second row); pre-lock-null behaviour,
            // unchanged.
            this.logger.warn(
              `merge target gone or refused — creating a new order instead tenant=${user.tenantId} customer=${dto.customerId} staleOrderId=${activeOrder.id}`,
            );
          } else {
            if (!merged.replayed) {
              // After merging, sweep any other unflagged PENDING orders for this customer.
              //
              // POST-COMMIT (see ./merge-contention.ts): the fold above has already committed, so
              // contention on this sweep is DEFERRED work, not a failed request — swallow it and
              // hand back the merged order. Raising 409 here would tell the client to retry a
              // merge that already landed, and the fold computes ABSOLUTE totals, so the retry
              // would fold the same items in a second time. The hourly sweep picks up the leftover.
              // `lockMode: "try"`: deferrable work must not sit on a held lock for 20 s inside a
              // request that has already committed its write.
              try {
                await this.ordersService.mergeAllPendingForCustomer(
                  dto.customerId,
                  {},
                  { lockMode: "try", actor: user },
                );
              } catch (e) {
                if (!isMergeContention(e)) throw e;
                this.logger.warn(
                  `post-commit consolidation deferred (merge in progress) tenant=${user.tenantId} customer=${dto.customerId}`,
                );
              }
            }
            const order = await this.ordersService.findOne(merged.orderId, user);
            if (!merged.typed) return order;
            return { ...order, pricesStayed: pricesStayed(merged.typed, order.lineItems) };
          }
        }
        // Fall through to the plain create below: either choice === "separate" (with
        // skipAutoMerge=true), or the merge found its target already gone (the "stale" branch).
      }
    }

    const body = idempotencyKey ? ({ ...dto, idempotencyKey } as CreateOrderDto) : dto;
    const options =
      // SA-923: a discount keeps this order apart ONCE; persisting skipAutoMerge would opt it out of every future merge.
      // SA-1124: an offline request never asks and never merges; it is created apart and its open order is flagged.
      offline
        ? await offlineCreateOptions(this.ordersService, dto, user, offline)
        : {
            skipAutoMerge: choice === "separate",
            ...(separateForDiscount && { separateOnce: true }),
            ...(beside && { besideOrder: beside }),
          };
    const save = (asDraft: boolean) => {
      const draft = { ...body, status: "DRAFT" as const, immediateDelivery: false };
      return this.ordersService.create(asDraft ? draft : body, user, options);
    };
    const created = own
      ? await saveOrTwin(this.ordersService, idempotencyKey, dto.customerId!, save, own.asDraft)
      : await save(false);
    // The same press sent again finds this key and gets the draft, as after a Merge. Held already: the other press did it.
    if (own?.asDraft && idempotencyKey) {
      const key = { key: idempotencyKey, responseHash: own.requestHash! };
      const db = this.ordersService.prisma.forTenant();
      await this.ordersService.recordMergeIdempotencyKey(db, created.id, key).catch(() => null);
    }
    // SA-1063 A-1: the customer's pending orders BEFORE the sweep. The sweep keeps the newest order and deletes the
    // folded ones, so this read is how the office email can name them. It never rejects.
    const pendingBefore =
      user.role === UserRole.CUSTOMER && created.customerId
        ? ((await this.staffOrderEmail?.pendingOrdersOf(created.customerId)) ?? [])
        : [];
    // For non-staff (driver / customer) callers, keep the old auto-consolidate behaviour
    // for newly-created orders that don't have skipAutoMerge set.
    if (!isStaff && created.customerId) {
      // POST-COMMIT (see ./merge-contention.ts): `created` is already in the database, so lock
      // contention here must NOT become the response — the caller would be told its order
      // failed while the row exists, and a retry would create a second one. Fall through and
      // return the created order unconsolidated; the hourly sweep folds it later.
      try {
        // Only the CUSTOMER's own consolidation may earn NEW BUY_N_GET_M free units
        // for the combined quantity — a driver's order is priced like staff's.
        // focusOrderId: fold only the new order's path, so `merged` is never another path's pair (M2)
        const merged = await this.ordersService.mergeAllPendingForCustomer(
          created.customerId,
          { buyerInitiated: user.role === UserRole.CUSTOMER, focusOrderId: created.id },
          // POST-COMMIT: never wait. A held lock means someone else is consolidating this very
          // customer anyway, so `try` defers to them instead of spending this request's budget.
          { lockMode: "try", actor: user },
        );
        if (merged) {
          // The sweep returns the lone order when nothing folded: that is the created order, not a merge
          // (a replay of the same Idempotency-Key lands here too and must not read as an edit).
          this.tellOfficeOfCustomerOrder(user, merged.id, merged.id !== created.id, pendingBefore);
          return this.forCaller(user, merged);
        }
      } catch (e) {
        if (!isMergeContention(e)) throw e;
        this.logger.warn(
          `post-commit consolidation deferred (merge in progress) tenant=${user.tenantId} customer=${created.customerId}`,
        );
      }
    }
    this.tellOfficeOfCustomerOrder(user, created.id, false, pendingBefore);
    return this.forCaller(user, created);
  }

  /**
   * "Bill now": create an order and its invoice in one step (the invoice screen's "New sale" flow).
   * deliveredNow=true issues a van/cash sale (order DELIVERED + invoice SENT); deliveredNow=false
   * creates a PENDING order + linked DRAFT invoice. Returns the created Invoice so the UI can open it.
   */
  @Post("sell")
  @RequirePermission("ORDERS", "FINANCE") // IF-1S.7 7b: billing too, behind the invoice-first door below
  @UseGuards(RolesGuard)
  @Roles(UserRole.OPERATOR)
  @ApiHeader({ name: "Idempotency-Key", required: false })
  sell(
    @Body() dto: CreateSaleDto,
    @CurrentUser() user: JwtPayload,
    @Headers("Idempotency-Key") rawIdempotencyKey?: string,
  ) {
    // Row 485: an optional per-attempt key (the body field stays internal and is refused). With it a
    // retried ring resumes the stored order instead of writing a second one.
    const idempotencyKey = this.normalizeIdempotencyKey(rawIdempotencyKey);
    const sale = idempotencyKey ? Object.assign(dto, { idempotencyKey }) : dto;
    // IF-1S.7 7a: `asDraft` saves an invoice-led business's sale as a draft (no stock); any other sale rings as before.
    return assertInvoiceFirstSaleDoor(this.saleDoor(), user).then(async () => {
      await this.assertMayTakeBack(dto, user);
      if (!dto.asDraft)
        return this.ordersService.createSale(
          sale,
          user,
          ...(await plainSaleOptions(this.ordersService.featureConfig, user, sale)),
        );
      return draftInvoiceFirstSale(this.ordersService, sale, user);
    });
  }

  /**
   * IF-1S.7 7b: finalize the draft sale saved under this Idempotency-Key (required): promote it (stock is taken there),
   * deliver it now and send its invoice, resuming wherever a crash stopped. Billing: invoice-first on, or their own draft.
   */
  @Post("sell/finalize")
  @RequirePermission("ORDERS", "FINANCE")
  @UseGuards(RolesGuard)
  @Roles(UserRole.OPERATOR)
  @ApiHeader({ name: "Idempotency-Key", required: true })
  async finalizeSell(
    @Headers("Idempotency-Key") rawIdempotencyKey: string | undefined,
    @CurrentUser() user: JwtPayload,
    @Body() ack: RestrictionAckDto,
  ) {
    const key = requireIdempotencyKey(rawIdempotencyKey, "finalize a sale");
    await assertInvoiceFirstSaleDoor(this.saleDoor(), user, key);
    return finalizeInvoiceFirstSale(this.ordersService, user, key, ack);
  }

  /**
   * W-3736: a return typed in New sale, checked before any write. It needs ORDERS, as New order's return does (billing alone
   * may sell, not take back). A draft would restock and credit goods for a sale not issued yet, so it carries none.
   */
  private async assertMayTakeBack(dto: CreateSaleDto, user: JwtPayload): Promise<void> {
    if (!dto.inlineReturn) return;
    await this.requireGroups(user, ["ORDERS"], "sell return");
    if (dto.asDraft)
      throw new BadRequestException({
        code: API_ERROR_CODES.SALE_DRAFT_HAS_RETURN,
        message: "Save the sale to record the return.",
      });
    await assertCreditCustomerNotWalkIn(this.ordersService.prisma.forTenant(), dto.customerId);
  }

  private saleDoor() {
    const { featureConfig, prisma } = this.ordersService;
    return { permissions: this.permissions, featureConfig, prisma };
  }

  /** #3168: mark several carrier orders shipped in one request (per-order outcomes, never all-or-nothing). */
  @RequirePermission("ORDERS", "DISPATCH")
  @Post("batch-ship")
  @UseGuards(RolesGuard)
  @Roles(UserRole.OPERATOR, UserRole.TENANT_ADMIN)
  batchShip(@Body() dto: BatchShipDto, @CurrentUser() user: JwtPayload) {
    return this.batchShipService.batchShip(
      dto.orders.map((o) => ({
        orderId: o.orderId,
        carrier: o.carrier,
        trackingNumber: o.trackingNumber,
      })),
      user,
    );
  }

  /** Mirrors RolesGuard.checkGroups for one part of a request; a bare unit build (no permissions service) skips it. */
  private async requireGroups(
    user: JwtPayload,
    groups: OperatorPermissionGroup[],
    part: string,
  ): Promise<void> {
    const permissions = this.permissions;
    if (!permissions) return;
    const where = `handler=OrdersController.${part} tenant=${user.tenantId ?? "-"}`;
    let mode: ReturnType<OperatorPermissionsService["mode"]> | undefined;
    let allowed: boolean;
    try {
      mode = permissions.mode();
      allowed = await permissions.hasAny(user, groups);
    } catch (err) {
      if (mode === "shadow") {
        this.logger.error(
          `permission lookup failed (shadow, allowed) groups=${groups.join("|")} ${where}`,
        );
        return;
      }
      throw err;
    }
    if (allowed) return;
    if (mode !== "shadow") throw permissionDeniedException(groups);
    this.logger.warn(`would-deny groups=${groups.join("|")} ${where}`);
  }

  /**
   * #3168: one PDF with a packing slip page per carrier order (no prices). IF-6b: anyone who can open the document.
   * An invoice's slip needs FINANCE, ORDERS or DISPATCH; an order's keeps ORDERS or DISPATCH (billing-only staff cannot
   * open orders). Customers and drivers stay out through @Roles.
   */
  @RequirePermission("ORDERS", "DISPATCH", "FINANCE")
  @Post("packing-slips")
  @UseGuards(RolesGuard)
  @Roles(UserRole.OPERATOR, UserRole.TENANT_ADMIN)
  async packingSlips(@Body() dto: PackingSlipsDto, @CurrentUser() user: JwtPayload) {
    // The per-document rule, run through the guard's own mode rule (roles.guard.ts checkGroups): shadow logs, live refuses.
    if (dto.orderIds?.length)
      await this.requireGroups(user, ORDER_SLIP_GROUPS, "packingSlips doc=order");
    if (dto.invoiceIds?.length)
      await this.requireGroups(user, [...ORDER_SLIP_GROUPS, "FINANCE"], "packingSlips doc=invoice");
    return this.packingSlipService.generate(dto.orderIds, dto.invoiceIds);
  }

  /**
   * Returns the most recent DRAFT/PENDING order summary for a customer, or null.
   * The operator UI calls this when a customer is picked so it can prompt
   * "Merge into existing order or create separate?"
   */
  @PermissionBase("cross-cutting lookup other areas need (spec-operator-permissions §4.3)")
  @Get("active")
  @UseGuards(RolesGuard)
  @Roles(UserRole.OPERATOR)
  async getActiveOrderForCustomer(
    @Query("customerId") customerId: string,
    // The path the order being built is on: the preview looks for the SAME merge target create would
    // (merge-candidates.ts); omitted = the customer's own path.
    @Query("fulfillPath") fulfillPath: string | undefined,
    @CurrentUser() user: JwtPayload,
    // W-3578: the typed delivery day, so the question names the order create would pick.
    @Query("requestedDeliveryDate") day?: string,
  ) {
    if (!customerId) return null;
    // Staff may ask for PICKUP (POS mode): the preview searches for the same target create would.
    const explicit =
      fulfillPath === "SHIP" || fulfillPath === "ROUTE" || fulfillPath === "PICKUP"
        ? fulfillPath
        : undefined;
    const order = await this.ordersService.findActiveOrder(customerId, {
      forMerge: true,
      mergeAs: {
        explicit,
        ...fulfilCaller(user, await posModeDeniedGroups(this.ordersService.prisma, user, explicit)),
      },
      day,
      orOtherDay: true,
    });
    if (!order) return null;
    const { shippingFee, urgent, lines, ...base } = await this.mergeSummary(order);
    // W-3487: what a merge changes is for whoever may save the order.
    const saves = await this.permissions?.hasAny(user, ["ORDERS"]);
    return saves ? { ...base, shippingFee, urgent, lines } : base;
  }

  /** The open order as the merge question shows it. `lines`: those that take an added quantity of their product (`foldTarget`). */
  private async mergeSummary(
    order: NonNullable<Awaited<ReturnType<OrdersService["findActiveOrder"]>>>,
  ) {
    const products = order.lineItems.flatMap((li) => li.productId ?? []);
    const live = await this.ordersService.liveTrioByProduct(products);
    return {
      id: order.id,
      orderNumber: order.orderNumber,
      status: order.status,
      itemCount: order.lineItems.length,
      total: Number(order.total),
      createdAt: order.createdAt,
      requestedDeliveryDate: order.requestedDeliveryDate,
      shippingFee: Number(order.shippingFee ?? 0),
      urgent: order.urgent,
      lines: order.lineItems.flatMap((li) => {
        const { productId, qty, unitPrice, unitsPerBox, promoFreeUnits } = li;
        const sells = productId && live.get(productId);
        if (!productId || (sells && foldTarget(li, sells) !== "ADD")) return [];
        const freeUnits = promoFreeUnits ?? 0;
        return [
          { productId, qty: Number(qty), unitPrice: Number(unitPrice), unitsPerBox, freeUnits },
        ];
      }),
    };
  }

  @PermissionBase("cross-cutting lookup other areas need (spec-operator-permissions §4.3)")
  @Get("price-history")
  @UseGuards(RolesGuard)
  @Roles(UserRole.OPERATOR)
  getCustomerPriceHistory(
    @Query("customerId") customerId: string,
    @CurrentUser() user: JwtPayload,
    // W-1870: the invoice being edited is not its own memory; resolved server-side, never an order id from the client.
    @Query("excludeInvoiceId", new ParseUUIDPipe({ optional: true })) excludeInvoiceId?: string,
  ) {
    if (!user.tenantId || !customerId) return {};
    return this.ordersService.getCustomerPriceHistory(customerId, excludeInvoiceId);
  }

  /**
   * SA-1086: what is left on each product of a draft order, in pieces, plus whether the save would let
   * this actor go below it. A read for the order screens' note, never a gate: the save re-reads under
   * its lock and stays the authority. Staff only (OPERATOR and up, under ORDERS): no buyer screen calls
   * it, so SA-714 holds. It must stay above `:id` or "stock-availability" is read as an order id.
   */
  @Get("stock-availability")
  @UseGuards(RolesGuard)
  @Roles(UserRole.OPERATOR)
  getStockAvailability(@Query() q: StockAvailabilityQueryDto, @CurrentUser() user: JwtPayload) {
    const ids = (q.productIds ?? "")
      .split(",")
      .map((id) => id.trim())
      .filter(Boolean)
      .slice(0, MAX_STOCK_AVAILABILITY_IDS);
    return this.stockAvailability.get(ids, user, q.mode ?? "entry", q.customerId);
  }

  @Get(":id/tracking")
  getTracking(@Param("id") id: string, @CurrentUser() user: JwtPayload) {
    return this.ordersService.getOrderTracking(id, user);
  }

  /** What cancelling would do to this order's invoices and applied credits —
   *  read-only, so the confirmation can state it before the operator commits. */
  @Get(":id/cancel-impact")
  @UseGuards(RolesGuard)
  @Roles(UserRole.OPERATOR)
  cancelImpact(@Param("id") id: string) {
    return this.ordersService.cancelImpact(id);
  }

  @Get(":id")
  @CostRead(redactOrderCost) // W-2210: line products' averageCost follow the shared cost rule
  findOne(@Param("id") id: string, @CurrentUser() user: JwtPayload) {
    return this.ordersService.findOne(id, user);
  }

  /** SA-1124: mark a review flag on an offline order reviewed (price, open order, backorder kinds only). */
  @Post(":id/review-flags/:flagId/resolve")
  @HttpCode(200)
  @UseGuards(RolesGuard)
  @Roles(UserRole.OPERATOR)
  resolveReviewFlag(
    @Param("id") id: string,
    @Param("flagId") flagId: string,
    @Body() dto: ResolveReviewFlagDto,
    @CurrentUser() user: JwtPayload,
  ) {
    return resolveFlag(this.ordersService.prisma, {
      orderId: id,
      flagId,
      resolution: dto.resolution,
      user,
    });
  }

  // Staff-only demotions (incl. the DELIVERED → CONFIRMED "Reopen Order" action
  // and PENDING → DRAFT) are gated by role INSIDE changeStatus — TENANT_ADMIN
  // must be allowed through here too, or the RolesGuard 403s before the service
  // ever gets a chance to allow it.
  @RequirePermission("ORDERS", "DISPATCH")
  @Patch(":id/status")
  @UseGuards(RolesGuard)
  @Roles(UserRole.OPERATOR, UserRole.TENANT_ADMIN, UserRole.CUSTOMER, UserRole.DRIVER)
  async changeStatus(
    @Param("id") id: string,
    @Body() dto: ChangeOrderStatusDto,
    @CurrentUser() user: JwtPayload,
  ) {
    // SA-1063: a customer's cancel tells the office; a draft cancel does not (read before the cancel).
    const customerCancel = user.role === UserRole.CUSTOMER && dto.status === OrderStatus.CANCELLED;
    const wasDraft = customerCancel ? await this.staffOrderEmail?.orderIsDraft(id) : undefined;
    const changed = dto.backToDelivered
      ? await backToDelivered(this.ordersService, id, dto, user) // W-3761
      : await this.ordersService.changeStatus(id, dto, user);
    if (customerCancel) {
      void this.staffOrderEmail?.notifyBuyerOrderCancelled(id, { wasDraft: wasDraft ?? true });
    }
    return this.forCaller(user, changed);
  }

  @Post(":id/reopen")
  @CostRead(redactOrderCost) // R-3849: the reopened order carries whole `product: true` rows
  @UseGuards(RolesGuard)
  @Roles(UserRole.OPERATOR)
  reopenOrder(
    @Param("id") id: string,
    @Body() dto: ReopenOrderDto,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.ordersService.reopenOrder(id, user, dto);
  }

  @Patch(":id/items")
  @UseGuards(RolesGuard)
  @Roles(UserRole.OPERATOR, UserRole.CUSTOMER, UserRole.DRIVER)
  async updateOrderItems(
    @Param("id") id: string,
    @Body() dto: UpdateOrderItemsDto,
    @CurrentUser() user: JwtPayload,
  ) {
    // B297 row 352: a CUSTOMER principal on this route names its lines exactly as on the buyer route.
    const typed = takeOrderTypedPrices(dto, user); // W-3965
    const notes = notesOnly(dto); // W-2783: read before the save, which rewrites its entries
    const run = typed.alone
      ? orderAsItIs(this.prisma!, id)
      : user.role === UserRole.CUSTOMER
        ? this.ordersService.updateOrderItems(id, dto, user, { buyerLineIds: true })
        : this.ordersService.updateOrderItems(
            id,
            dto,
            user,
            ...(notes ? [{ keepSent: true }] : []),
          );
    // B1659 C1b (amendment 4): a requested dry run is an answer, not an error: 200 with the preview, already rolled back
    let edited: Awaited<typeof run>;
    try {
      edited = await run;
    } catch (e) {
      if (e instanceof EditDryRun) return e.result;
      if (!notes) throw e;
      edited = await this.ordersService.saveNotesAlone({
        orderId: id,
        sent: notes,
        user,
        refusal: e,
      });
    }
    if (typed.ids.length)
      await stampTypedPrices(this.prisma!, user, { orderId: id, id: { in: typed.ids } });
    if (user.role === UserRole.CUSTOMER) void this.staffOrderEmail?.notifyBuyerOrderEdited(id); // SA-1063
    return this.forCaller(user, edited);
  }

  /** W-3683: the total the Save above would store for this body. Nothing is saved or sent. */
  @Post(":id/items/total")
  @HttpCode(200)
  @Throttle(ASK_THROTTLE)
  @UseGuards(RolesGuard)
  @Roles(UserRole.OPERATOR, UserRole.CUSTOMER, UserRole.DRIVER)
  updateOrderItemsTotal(
    @Param("id") id: string,
    @Body() dto: UpdateOrderItemsDto,
    @CurrentUser() user: JwtPayload,
  ) {
    takeOrderTypedPrices(dto, user);
    return askEditTotal(this.ordersService, id, dto, user, notesOnly(dto));
  }

  /**
   * W-1187: put the order's lines in the order the staff arranged them (every line id, cancelled rows included, plus the
   * `updatedAt` the client read). Staff only: a buyer's drag goes through `PUT /buyer/orders/:id/line-order`.
   */
  @Put(":id/line-order")
  @UseGuards(RolesGuard)
  @Roles(UserRole.OPERATOR)
  reorderLines(
    @Param("id") id: string,
    @Body() dto: ReorderLinesDto,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.ordersService.reorderLines(id, dto, user);
  }

  // ─── P5-09: post-dispatch change requests ───────────────────────────────────

  @Post(":id/change-requests")
  @UseGuards(RolesGuard)
  @Roles(UserRole.OPERATOR, UserRole.CUSTOMER, UserRole.DRIVER)
  createChangeRequest(
    @Param("id") id: string,
    @Body() dto: CreateChangeRequestDto,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.changeRequestsService.create(id, dto, user);
  }

  @Get(":id/change-requests")
  @UseGuards(RolesGuard)
  @Roles(UserRole.OPERATOR, UserRole.CUSTOMER, UserRole.DRIVER)
  listChangeRequests(@Param("id") id: string, @CurrentUser() user: JwtPayload) {
    return this.changeRequestsService.listForOrder(id, user);
  }

  // G6: driver-at-stop is the primary authority; the office (OPERATOR /
  // TENANT_ADMIN via RolesGuard) may resolve only while PENDING. First
  // resolution wins and locks — a second resolve 409s. Buyers cannot resolve.
  @Post(":id/change-requests/:crId/resolve")
  @UseGuards(RolesGuard)
  @Roles(UserRole.OPERATOR, UserRole.DRIVER)
  resolveChangeRequest(
    @Param("id") id: string,
    @Param("crId") crId: string,
    @Body() dto: ResolveChangeRequestDto,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.changeRequestsService.resolve(id, crId, dto, user);
  }

  // Set/clear carrier shipment tracking on an order shipped via a carrier (not
  // delivered on our own route). Mirrors the values onto its non-void invoices.
  @RequirePermission("ORDERS", "DISPATCH")
  @Patch(":id/shipment")
  @UseGuards(RolesGuard)
  @Roles(UserRole.OPERATOR, UserRole.TENANT_ADMIN)
  updateShipment(
    @Param("id") id: string,
    @Body() dto: UpdateShipmentDto,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.ordersService.updateShipment(id, dto, user);
  }

  // W-3627: the order day and the delivery day of a saved order (right: ORDERS, from the class).
  @Patch(":id/dates")
  @UseGuards(RolesGuard)
  @Roles(UserRole.OPERATOR, UserRole.TENANT_ADMIN)
  changeDates(
    @Param("id") id: string,
    @Body() dto: OrderDatesDto,
    @CurrentUser() user: JwtPayload,
  ) {
    return changeOrderDates(this.ordersService, id, dto, user);
  }

  // Ad-hoc trips + fulfillment mode: staff-only ROUTE/SHIP switch. Locked once
  // the order has left the "open" states (service enforces the 400).
  @RequirePermission("ORDERS", "DISPATCH")
  @Patch(":id/fulfill-path")
  @UseGuards(RolesGuard)
  @Roles(UserRole.OPERATOR, UserRole.TENANT_ADMIN)
  updateFulfillPath(
    @Param("id") id: string,
    @Body() dto: UpdateFulfillPathDto,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.ordersService.updateFulfillPath(id, dto, user);
  }

  // F2-005: drivers have no business flipping order urgency — restrict to the
  // office and the owning customer (service still enforces CUSTOMER own-order).
  @Patch(":id/urgent")
  @UseGuards(RolesGuard)
  @Roles(UserRole.OPERATOR, UserRole.CUSTOMER)
  async toggleUrgent(
    @Param("id") id: string,
    @Body() body: { urgent?: boolean },
    @CurrentUser() user: JwtPayload,
  ) {
    return this.forCaller(user, await this.ordersService.toggleUrgent(id, user, body.urgent));
  }

  // Sales agents & commissions: staff-only per-order commission-rate override
  // (0 = exempt, null = clear). Body kept as an inline type — no dedicated DTO
  // file — mirroring the toggleUrgent precedent above; validated in the
  // service (setCommissionRate), same gate as parseOrderDate.
  @RequirePermission("ORDERS", "FINANCE")
  @Patch(":id/commission-rate")
  @UseGuards(RolesGuard)
  @Roles(UserRole.OPERATOR)
  setCommissionRate(
    @Param("id") id: string,
    @Body() body: { commissionRatePct: number | null },
    @CurrentUser() user: JwtPayload,
  ) {
    return this.ordersService.setCommissionRate(id, body.commissionRatePct, user);
  }

  @Post("sweep-pending")
  @UseGuards(RolesGuard)
  @Roles(UserRole.OPERATOR)
  sweepPending() {
    return this.ordersService.sweepAllPendingOrders();
  }

  @Post("force-consolidate/:customerId")
  @UseGuards(RolesGuard)
  @Roles(UserRole.OPERATOR)
  async forceConsolidate(@Param("customerId") customerId: string, @CurrentUser() user: JwtPayload) {
    // F-05 (SA-255): merge-and-warn — the banned lines of the merged order ride along for the acting UI.
    // B1343 (SA-1330 A1): so do the orders kept out of it, each with a reason code (never a sentence).
    let bannedLines: BannedMergedLine[] = [];
    let keptSeparate: KeptSeparateOrder[] = [];
    const merged = await this.ordersService.forceConsolidateCustomer(customerId, {
      actor: user,
      onBannedLines: (lines) => (bannedLines = lines),
      onKeptSeparate: (rows) => (keptSeparate = rows),
    });
    if (!merged) return merged;
    return {
      ...merged,
      ...(bannedLines.length > 0 ? { bannedLines } : {}),
      ...(keptSeparate.length > 0 ? { keptSeparate } : {}),
    };
  }

  // Delete-any: staff (OPERATOR/TENANT_ADMIN) may delete an order in any status;
  // the service 409s when a linked invoice has recorded payments. `user` is
  // threaded through so the service can apply its per-role delete rules.
  @Delete("bulk")
  @UseGuards(RolesGuard)
  @Roles(UserRole.OPERATOR, UserRole.TENANT_ADMIN)
  bulkDelete(@Body() dto: { ids: string[] }, @CurrentUser() user: JwtPayload) {
    return this.ordersService.bulkDeleteOrders(dto.ids, user);
  }

  @Delete(":id")
  @UseGuards(RolesGuard)
  @Roles(UserRole.OPERATOR, UserRole.TENANT_ADMIN)
  remove(@Param("id") id: string, @CurrentUser() user: JwtPayload) {
    return this.ordersService.deleteOrder(id, user);
  }
}
