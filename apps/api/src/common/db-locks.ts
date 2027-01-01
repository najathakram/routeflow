/**
 * Cross-process critical sections on PostgreSQL advisory locks.
 *
 * WHY A DEDICATED CONNECTION: a session-level advisory lock lives on the connection that took
 * it, so the whole critical section has to run on ONE pinned connection. Prisma's pool is
 * private (`PrismaService` builds its own `pg.Pool` for `@prisma/adapter-pg` and never hands a
 * client out), and Prisma exposes no "pin this connection" API — an interactive transaction is
 * the only pinning primitive it offers, and the merge paths must NOT be wrapped in one (the
 * writes they guard run their own transactions with their own timeouts). So this module keeps
 * its own small `pg.Pool`s (one per family, sized below) purely for lock sessions: connect →
 * lock → run → unlock → release. They never run application queries, so they cannot deadlock
 * against the Prisma pool.
 *
 * WHY THE KEY IS (hashtext(family), hashtext(key)): `pg_advisory_lock` addresses a lock by two
 * 32-bit ints in ONE global namespace. Hashing the family into the first int and the key into
 * the second means an "order-merge" lock on some id can never collide with a different
 * subsystem's lock on the same id — each family gets its own effective namespace, and both
 * halves are computed by Postgres so every replica derives the identical pair.
 *
 * `wait` blocks up to `waitMs` (Postgres raises SQLSTATE 55P03 on `lock_timeout`, mapped to
 * `LockTimeoutError`); `try` returns `{ acquired: false }` instead of waiting. `fn` never runs
 * without the lock held.
 *
 * WHY ONE POOL PER FAMILY (the sizing derivation): the three workloads have different hold
 * profiles, so they must not share slots. An `order-merge` checkout is request-path and short;
 * a `cron` checkout is a `@LeaderCron` tick (`./cron-lock.ts`, `mode: "try"`) whose LOSERS free
 * their slot at once but whose WINNER pins one for the WHOLE tick — full-tenant sweeps that run
 * for minutes. One shared pool therefore let the schedule starve the request path: 5 jobs share
 * the top of every hour (4 × `EVERY_HOUR` + `orders.cronSweepPendingOrders`), rising to 7 at
 * 02:00 UTC on the 1st (+ `billing-cron.applyScheduledDowngrades` +
 * `tobacco-report.generateMonthlyReports`), which left 3 slots for merges hourly and 1 on the
 * monthly peak — a merge finding none waits `connectionTimeoutMillis` and then 503s on a key
 * nobody was holding.
 *
 * `pools` keys one pool per family instead, each sized for its OWN peak, so the peak above is
 * bounded inside the family that causes it. `cron` gets `max: 12`: the monthly 7-holder peak plus
 * a straggling hourly sweep still holding its slot when the next hour's five fire must not
 * exhaust the pool, because a cron holder that cannot get a connection skips its tick outright.
 * `order-merge` keeps `max: 8` — its checkouts are request-path and short, and its real bound is
 * the callers' wait budgets, not the schedule. `billing` gets `max: 4`: like `order-merge` its
 * checkouts (`addon.service.ts`'s `enableAddon`, serialising the Stripe-item-create + row-upsert
 * window per `(tenantId, addonKey)`) are short and request-path, but toggling an add-on is a rare
 * admin/self-serve settings action, not a per-order hot path — nowhere near order-merge's
 * checkout volume — so 4 slots covers plausible concurrent enables across different tenants
 * without idling connections sized for a workload this family doesn't have; a caller that still
 * can't get a slot within its wait budget surfaces cleanly as a 503 to retry. `tenant-mirror`
 * (F3, review round, 2026-09-15) gets `max: 4` for the same reason as `billing`: its callers are
 * `createTenant()`/`updateTenantConfig()` (rare admin actions, one per source tenant) plus the
 * nightly `mirrorSync()` sweep, which holds at most ONE slot at a time — its own loop awaits each
 * tenant's `upsert()` serially, never fanning out. `mode: "try"`, matching the service's
 * best-effort contract: a caller that loses the race skips this sync rather than blocking a
 * live admin request, and the next sweep or admin action retries it. Worst case is therefore
 * 12 + 8 + 4 + 4 = 28 lock connections; with Prisma's two pools (8 + 2) that is 38 — far
 * below Postgres's `max_connections`, so the split costs nothing it cannot pay for.
 * Exhausting the CRON pool surfaces as `LockUnavailableError`, which `@LeaderCron` turns into a
 * skipped tick plus a warn — never a request-path error. `LOCK_FAMILIES` is the closed
 * allow-list of families (they are code literals, never derived from data), enforced before any
 * connect, so a typo cannot silently stand up a FOURTH pool whose holders serialize against
 * nobody while reading as locked.
 *
 * RETIRED (F5 round 2 / N1, independent review round 2, PR-2, 2026-09-15): a fourth
 * `"idempotency"` family briefly lived here (round 1, `max: 6`) backing
 * `ReturnsService#create`'s check-then-create-then-save guard. The independent review judged a
 * whole dedicated 6-connection pool an unjustified extra failure surface for that one caller —
 * it now takes a TRANSACTION-scoped `pg_advisory_xact_lock` on its own transaction's connection
 * instead (`common/idempotency.service.ts#acquireLock`), needing no pool here at all. If a
 * future caller has a genuinely SESSION-scoped (not transaction-scoped) locking need, mirror
 * `billing`'s sizing reasoning rather than reusing this note.
 *
 * WHY KEEPALIVE (`keepAlive: true`, `keepAliveInitialDelayMillis: 30_000`, on BOTH families —
 * `pg` forwards both straight to the socket): a Postgres advisory lock lives with the SESSION,
 * and a cron leader's lock connection is SOCKET-IDLE for the whole tick — the tick's actual work
 * runs on the Prisma pool, so nothing is sent on the lock connection between
 * `pg_try_advisory_lock` and the `pg_advisory_unlock` minutes later. Any intermediate idle-reap
 * on that path (NAT table, load balancer, the platform's own network) would drop the session
 * silently; Postgres then releases the lock while the tick is still running, and the next
 * replica's election WINS a job that is already in flight — precisely the duplicate money run
 * `@LeaderCron` exists to prevent. TCP keepalive probes every 30 s keep the session provably
 * alive, so the lock is released only when the session really ends. `order-merge` gets the same
 * setting: its holds are short, but a reaped socket strands a merge there the same way.
 *
 * RESIDUAL (known, bounded, not fixed here): a `wait` caller pins one slot of ITS family's pool
 * for the WHOLE time it waits, so contention on a single hot customer can occupy all 8
 * order-merge slots — and every other customer's merge then fails `pool.connect()` on
 * `connectionTimeoutMillis` and surfaces as `LockUnavailableError` → 503, even though its own key
 * was free. Contention on one key degrading an unrelated key is the residual; it is now confined
 * to the family that caused it, and bounded by the callers' wait budgets (the staff controller
 * waits 10s precisely to cap how long a slot can be held by a loser).
 *
 * A pinned client also carries its own `error` listener (added at checkout,
 * removed before release) so a socket failure mid-lock destroys the connection instead of
 * crashing the process the way an idle client's unhandled `error` event would.
 */

import { ConflictException, Logger } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { Pool, type PoolClient } from "pg";
import { utcPoolConfig } from "./pg-session";
import { API_ERROR_CODES } from "./api-error-codes";
import { STOCK_LOCK_TIMEOUT } from "./product-locks";

export type LockMode = "wait" | "try";
/**
 * Every advisory-lock family this module will open a pool for. Families are code literals, never
 * derived from data, so the list is closed: `withAdvisoryLock` rejects anything else BEFORE it
 * connects (see the header's "WHY ONE POOL PER FAMILY").
 */
export const LOCK_FAMILIES = [
  "order-merge",
  "cron",
  "billing",
  "tenant-mirror",
  "demo-booking",
  "mailbox",
  "policy-write",
  // Key space (SA-877): `<orderId>` = the counter tender window (session lock: ring's tender, void, pickup hand-over);
  // `after-tender:<orderId>` = SA-849's over-after-tender audit write (xact LEAF lock: lock -> findFirst -> create only).
  "counter-tender",
  "fulfilment-settings",
  "tenant-price",
  "counter-park",
  "stock-count",
  "stock-count-product",
  "payment-ref",
  // B844: `<tenantId>` serialises the BILL-YYYY-NNNN mint with the insert (xact lock, vendor-bills create).
  "vendor-bill-number",
  // W-1437 A3 (SA-1338 guard 3): `<tenantId>:<fileSha256>` serialises the live-duplicate-file check with the batch insert
  // (xact lock, legacy-import upload). It opens no lock pool.
  "legacy-import-file",
  // T1e: `<tenantId>` serialises the no-invoice credit-note creates of one business BEFORE their Serializable tx opens
  // (session lock around the attempt loop; an invoice-linked create is serialised by its Invoice row lock instead).
  "credit-note-create",
  // IF-1S.7 7a: `<tenantId>:<idempotencyKey>` serialises ONE invoice-first sale (draft create -> invoice, or finalize: promote ->
  // deliver -> send) across replicas, so two parallel first submits of one key never both resume it (session lock around the whole run).
  "invoice-first-sale",
  // IF-7a 7a-2 (R-2553): `<tenantId>` serialises the sidebar-menu save with the undo check that reads the same audit trail
  // (session lock around `writeNavLayout`; a rare tenant-admin write, so a 2-slot pool like `fulfilment-settings`).
  "nav-layout",
  // W-1963 C3: `<tenantId>:<customerId>` serialises the credit-limit judge with the write that makes the exposure real, for one
  // customer under Block with a limit set. READ COMMITTED writes take it as an xact lock inside their own tx; Serializable
  // writes (draft promotion, plain-invoice send) take the same key as a SESSION lock before their tx opens. One holder never
  // takes both forms of one key (they conflict).
  "customer-credit",
  // W-3664: `<tenantId>:<invoiceId>` serialises one invoice's emails across servers (was it already emailed -> PDF -> email -> flip to SENT), wait mode.
  "invoice-send",
  // B1549: `<tenantId>:<poId>` serialises one purchase-order email send (status read -> PDF -> email -> flip to SENT) against the
  // PO cancel and the draft edit (session lock around each, taken before its transaction opens). Order: po-send -> mailbox -> PO row.
  "po-send",
  // W-2474: `<tenantId>:<estimateId>` serialises one estimate email send (stale check -> PDF -> email -> claim), try mode: a second send is refused.
  "estimate-send",
  // W-3658: `<tenantId>:<creditNoteId>` serialises one credit memo email send (cap -> PDF -> email), try mode: a second send is refused.
  "credit-memo-send",
  // W-3827: `<tenantId>` serialises the next customer number with the insert, and a typed one with its check (xact lock, customers/customer-number.ts).
  "customer-number",
  // W-3478: `<tenantId>` serialises ONE invoice of an invoices or payments import with the same business's other imports (is it already
  // here -> customer -> invoice or payment; session lock per invoice, never over the file). It takes `customer-number` and row locks inside.
  "import-row",
] as const;
export type LockFamily = (typeof LOCK_FAMILIES)[number];
/**
 * Advisory-lock families a caller may take in the SHARED form alongside its first lock (`sharedAlso`). They name no pool
 * (the shared lock rides the first lock's pinned connection); the list is closed for the same typo reason as `LOCK_FAMILIES`.
 */
export const SHARED_LOCK_FAMILIES = ["counter-close"] as const;

/**
 * B135 (REG-B135), the approve-at-the-door note (`OrdersService.approveChangeRequestAtStop`; the call site points here).
 * The ORDER row is locked first, then the stop, and the transaction NEVER waits on a stop row. Order -> stop is the acquisition
 * order the rest of the repo already uses (reopenStop, routes.service.ts: order.update then routeRunStop.update; the
 * customers.service merge and purge paths: order writes then routeRunStop writes), so taking a blocking stop lock first would
 * invert it and could deadlock (40P01). The stop lock is NOWAIT: it is never a blocking wait, so it cannot close a cycle with
 * the stop -> order writers (completeWithPayment / completeStop, which write the stop and then the orders). NO KEY UPDATE, not
 * FOR UPDATE, so a transaction merely holding an FK KEY SHARE on the stop (a DeliveryMutation insert) does not trip it, while a
 * stop completion's own UPDATE does: an in-flight completion surfaces as an immediate 409 instead of merging an edit into a
 * delivered order, and a committed one is still caught by the `live` re-read. The refusal is CONCURRENT_UPDATE, not
 * CHANGE_WINDOW_CLOSED: the stop is merely BUSY for this instant, so presenting it as a terminal "the window has closed" sent the
 * resolver away from an edit that would succeed on a retry a second later.
 * W-1963 C3 changes one fact: under Block the Order row is no longer that transaction's only blocking wait, because
 * `customer-credit` is taken before it. That still cannot form a cycle: the credit lock comes before any row lock
 * (it holds no row lock while it waits, so nothing can wait on it through that wait), and no holder of an Order row ever takes
 * `customer-credit` (the other stop -> order writers take none; the order reopen takes it first in its transaction, Deliver again and the stop reopen take it after the returns lock, all before their row locks, and the invoice raise takes it BEFORE its Order and Invoice row locks, W-2009). Pinned in
 * order-lock-callers.guard.spec.ts: in each transaction that takes it (create, edit, at-door) it comes before the first Order,
 * Stop or Invoice row lock, and every call site of it is classified, so a new one cannot appear unreviewed. The promote and
 * send holds are session locks taken before their transaction opens.
 */
/**
 * W-1963 C3: the ADVISORY half of the one lock order, outermost first. A holder of one of these never takes an earlier one;
 * `customer-credit` sits after `order-merge` (a merge may edit orders, which take it) and before `payment-ref`, and nothing that
 * holds it takes `order-merge` or `invoice-first-sale`. `counter-close` is the shared form (`SHARED_LOCK_FAMILIES`).
 */
export const ADVISORY_LOCK_ORDER = [
  // W-3478: taken around one invoice of an import, before every other lock of its rows.
  "import-row",
  "invoice-first-sale",
  "order-merge",
  // W-2153: the customer's returns lock (`returns.customer`, return-customer-lock.ts; a transaction advisory lock in the idempotency
  // namespace, not a session family), the first statement of every transaction that takes it, so it precedes `customer-credit`.
  "returns-customer",
  // W-3664: held across one invoice's email; the sale's finalize sends under `invoice-first-sale`, and the send's credit hold comes after it.
  "invoice-send",
  "customer-credit",
  "payment-ref",
  "counter-tender",
  "counter-close",
] as const;
/**
 * SA-893 (row 631, amends SA-821 MUST 1): THE ONE LOCK ORDER. A transaction takes its advisory locks first, in the order
 * invoice-first-sale (IF-1S.7, the outermost, session-scoped around the whole sale) -> order-merge -> invoice-send (W-3664) -> customer-credit (W-1963 C3) -> payment-ref -> counter-tender -> counter-close (SA-851), and then its ROW locks in this order, each
 * table's rows id-sorted: Return -> Order -> Invoice -> CreditNote -> AdvancePayment (SA-1552 PR1: a credit payout
 * locks the one advance row after any note; a path that also locks a CustomerRefund row takes it before either) -> PurchaseOrder (W-1482 C3: a PO charge locks the PO row in its own request; W-1483 P4a-2 inserts VendorBill directly before it). Two transactions that take two of these tables in
 * opposite orders deadlock (40P01), so every path follows it. That includes the implicit row lock of an UPDATE or DELETE:
 * an Order-centric path that must touch EXISTING Return rows locks them first, in one query by order or customer id, as
 * `releaseLiveOrderStockInTx` does (an insert locks no other row and is exempt). `order-lock-callers.guard.spec.ts`
 * reads this constant and classifies every transaction that touches two of the tables.
 */
export const ROW_LOCK_ORDER = [
  "Return",
  "Order",
  "Invoice",
  "CreditNote",
  "AdvancePayment",
  "VendorBill",
  "PurchaseOrder",
] as const;
export type RowLockTable = (typeof ROW_LOCK_ORDER)[number];
export interface AdvisoryLockOptions {
  family: string;
  key: string;
  mode: LockMode;
  waitMs?: number;
  /**
   * SA-750r3: a SHARED advisory lock (`pg_advisory_lock_shared`) taken on the SAME pinned connection right after the first
   * lock, and released (`pg_advisory_unlock_shared`) BEFORE it, even when `fn` throws. The counter-sale tender uses it for
   * the end-of-day close lock; a second connection could exhaust the 4-slot `counter-tender` pool. Same `mode` and `waitMs`
   * as the first lock (a `try` that loses the shared race returns `{ acquired: false }` and unlocks the first lock).
   */
  sharedAlso?: { family: (typeof SHARED_LOCK_FAMILIES)[number]; key: string };
}
export type LockResult<T> = { acquired: true; value: T } | { acquired: false };

export class LockTimeoutError extends Error {
  constructor(
    public readonly family: string,
    public readonly key: string,
    public readonly waitMs: number,
  ) {
    super(`advisory lock ${family}:${key} not acquired within ${waitMs}ms`);
    this.name = "LockTimeoutError";
  }
}
export class LockUnavailableError extends Error {
  constructor(public readonly cause: unknown) {
    super("advisory lock connection unavailable");
    this.name = "LockUnavailableError";
  }
}

const logger = new Logger("db-locks");

// One pool per family, created on that family's first use. Sharing a pool across families let a
// cron tick that pins a slot for minutes starve the request-path merges — see the header.
const pools = new Map<string, Pool>();
/**
 * Per-family `max`, derived in the header's "WHY ONE POOL PER FAMILY": `cron` needs room for the
 * monthly 7-holder peak PLUS a straggling hourly sweep (a cron holder that finds no slot skips
 * its tick); `order-merge` checkouts are short and request-path with real checkout volume;
 * `billing` checkouts are the same short, request-path shape but a far rarer settings action, so
 * it gets a smaller pool rather than order-merge's size. Declared `number | undefined` so the
 * fallback below is a real branch: `withAdvisoryLock` rejects an unknown family before `lockPool`
 * is ever reached, so it is unreachable in practice.
 */
const POOL_MAX: Record<string, number | undefined> = {
  "order-merge": 8,
  cron: 12,
  billing: 4,
  // `credit-note-create`: request-path, one short Serializable tx per no-invoice credit note, per business; same size as `billing`.
  "credit-note-create": 4,
  // `customer-credit` (W-1963 C3): staff request-path, held for one short write (a Serializable promotion or send holds one slot
  // from judge to commit); waiters of one customer pin a slot each, so a loser that finds none is the coded 503 to retry.
  "customer-credit": 4,
  // `invoice-first-sale` (IF-1S.7 7a): staff request-path, one checkout per keyed draft/finalize call, held across create -> invoice
  // (-> deliver -> send); waiters of one key pin a slot each, so the pool is sized above `billing`'s 4 (a loser that finds none is a 503 to retry).
  "invoice-first-sale": 8,
  // `invoice-send` (W-3664): one pinned connection per in-flight invoice email (seconds), plus one per press waiting on the same invoice.
  // 4 keeps a mass send off the connections other pages need; the rest waits in memory (INVOICE_SEND_POOL_WAIT_MS).
  "invoice-send": 4,
  // `po-send` (B1549): staff request-path, one pinned connection per in-flight PO email (held across the SMTP / Resend call, seconds);
  // a cancel or edit waiting on the same PO pins one more. Same size as `invoice-first-sale`, which also holds across a send.
  "po-send": 8,
  // `estimate-send` (W-2474): staff request-path, one pinned connection per in-flight estimate email (held across the send, seconds); try mode, no waiters.
  "estimate-send": 4,
  // `credit-memo-send` (W-3658): the same shape as `estimate-send`.
  "credit-memo-send": 4,
  "tenant-mirror": 4,
  // Public, anonymous, request-path and short (check-slot-then-create), same
  // shape as `billing`'s reasoning — but reachable by anyone on the internet
  // rather than an authenticated admin action, so it gets `billing`'s size
  // rather than `order-merge`'s: there is no real tenant base bounding how
  // many concurrent submissions arrive, but each holds its slot only for one
  // availability re-check + one insert.
  "demo-booking": 4,
  // `mailbox` (email-connect-google, PR-3): `MailboxSendService`'s lazy access-token
  // refresh, one checkout per connected-mailbox send that finds the cached access token
  // within 60s of expiry — request-path and short (one token POST + one row update), and
  // bounded by how many tenants have a connected mailbox AND are sending concurrently at
  // the exact moment their token expires, a narrower slice than `billing`'s per-tenant
  // admin actions. Same size as `billing`/`tenant-mirror` for the same reason: short,
  // request-path, no real hot-path volume.
  mailbox: 4,
  // `policy-write` (SA-138 policy layer phase 1): `PolicyService#set/#clear`, keyed
  // `${tenantId}:${key}` — the supersede-then-insert window that keeps ONE active PolicyValue row
  // per (tenant, key, scope) (Prisma cannot express that partial unique index). A tenant-admin
  // settings action: request-path, short (one tx), rarer than even `billing`'s add-on toggles —
  // same size as `billing` for the same reason.
  "policy-write": 4,
  // `counter-tender` (SA-672 M1): `CounterSaleService`'s re-read -> "no tender yet" -> recordPayment
  // window, keyed on the order id. Staff request-path and short (one invoice read + one or two
  // recordPayment calls), one checkout per counter-sale call; same size as `billing` for the same
  // reason.
  "counter-tender": 4,
  // `fulfilment-settings` (fulfilment toggle PR1, M2): the tenant-admin Settings PATCH and the Feature
  // Console set()/clear() of the two fulfilment keys, keyed on the tenant id. A rare, short,
  // request-path settings write: a deliberately small pool. W-3162: the Console's write of the two invoice switches
  // uses this family as a transaction lock ({@link advisoryXactLock}) under its own key `invoice-switches:<tenantId>`.
  "fulfilment-settings": 2,
  "nav-layout": 2,
  // `tenant-price` (SA-733 D8): every writer that moves a tenant's Stripe price serialises per tenant on
  // this one family — the tenant-facing in-app upgrade, the admin plan edit, the price override, the
  // catalog fan-out and the scheduled-downgrade sweep (which holds ONE slot at a time). A holder pins its
  // slot across Stripe calls (seconds), and a WAITER pins one too, so the size is a deliberate bound, not
  // a convenience: admin / cron writers wait up to 20 s, but the tenant-facing upgrade waits only ~2.5 s
  // (`billing/price-lock.ts`) so a double-click burst or a slow Stripe cannot hold all 4 slots for the
  // long wait; a caller that cannot get a slot surfaces as a retryable 409 / 503, never a hang.
  // LOCK ORDER (G1a): `tenant-price` is taken BEFORE `billing` `addon:<tenant>:<sku>`, never the reverse - the
  // scheduled-downgrade sweep and the admin plan edit hold the price lock while they bill leaving add-ons under the
  // add-on lock. No code path may take an add-on lock and then wait for the tenant-price lock.
  "tenant-price": 4,
  // `counter-park` (SA-748): the parked-cart cap in `CounterParkService#park`, keyed on the tenant id. That
  // lock is a transaction-scoped `pg_advisory_xact_lock` taken on the park transaction's own Prisma connection
  // (the idempotency-service pattern), so this family opens no lock pool today. It is listed so the family name
  // is reserved in the one namespace (a `withAdvisoryLock` caller can never collide with it by accident) and
  // sized small in case a pinned caller is ever added.
  "counter-park": 2,
  // `stock-count` (SA-767 L-2.2): `InventoryService#commitStockCountSession`, keyed on the count session id,
  // mode `try`. The single committer of a count holds its slot across ALL of the commit's batch transactions
  // (minutes for a warehouse-wide count), so the size is the cap on counts committing at the same moment
  // across every tenant; a committer that finds no slot gets the retryable 503 LOCK_UNAVAILABLE, and a
  // second commit of the same session loses the try-lock at once (409 STOCK_COUNT_COMMITTING).
  "stock-count": 4,
  // `payment-ref` (row 498, SA-837): every InvoicePayment writer that carries a typed reference serialises per
  // `tenant:method:normalisedRef` around its transaction, so two NEW attempts with the same reference cannot both
  // pass the duplicate check. Staff/counter request-path and short (one payment transaction); a waiter pins a slot,
  // bounded by its 10 s wait (a retryable 503). LOCK ORDER: the customer merge lock ("order-merge"), when a path
  // holds it, is ALWAYS taken BEFORE this lock; nothing under this lock takes it (pinned by
  // invoices/payment-ref-writers.census.spec.ts).
  "payment-ref": 8,
  // `stock-count-product` (SA-767 r-note 5 SA-3) opens no lock pool: it is the one-open-count-per-product lock,
  // a transaction-scoped `pg_advisory_xact_lock` on the adder's own Prisma connection ({@link advisoryXactLock}),
  // keyed `<tenantId>:<productId>`. It is listed so the family name is reserved in the one namespace.
};
const DEFAULT_POOL_MAX = 8;
/** How long a caller waits for a free slot of its family's pool before it is refused (LockUnavailableError, a 503). */
const POOL_WAIT_MS = 5_000;
/** W-3664: a fifth invoice email at once waits its turn (each takes seconds); the pools together already add up to about 100 connections. */
const INVOICE_SEND_POOL_WAIT_MS = 60_000;
function lockPool(family: string): Pool {
  let pool = pools.get(family);
  if (!pool) {
    // `connectionTimeoutMillis` matters here because every checkout is pinned for the whole
    // critical section: without it `pool.connect()` queues with NO timer once `max` is reached
    // (pg-pool `connect()`), so an overflowing caller would hang unbounded instead of surfacing
    // as LockUnavailableError → 503.
    pool = new Pool(
      utcPoolConfig({
        connectionString: process.env.DATABASE_URL,
        max: POOL_MAX[family] ?? DEFAULT_POOL_MAX,
        connectionTimeoutMillis:
          family === "invoice-send" ? INVOICE_SEND_POOL_WAIT_MS : POOL_WAIT_MS,
        // A lock connection is idle at the SOCKET for the whole critical section — a cron leader's
        // tick does its work on the Prisma pool — so an intermediate idle-reap would end the
        // session and release the advisory lock mid-tick, letting another replica win an election
        // for a job still running. See the header's "WHY KEEPALIVE".
        keepAlive: true,
        keepAliveInitialDelayMillis: 30_000,
      }),
    );
    // pg-pool re-emits an idle client's socket error on the pool; with no listener an
    // EventEmitter "error" throws as an uncaught exception and takes the API process down.
    // The client is already removed from the pool by the time this runs — log and nothing else.
    pool.on("error", (err) =>
      logger.error(`db-locks: idle ${family} lock connection error — ${err?.message ?? err}`),
    );
    pools.set(family, pool);
  }
  return pool;
}
/** Test hook: end and drop EVERY lazily-created pool so a suite can start clean. */
export async function _resetLockPoolForTests(): Promise<void> {
  const open = [...pools.values()];
  pools.clear();
  await Promise.all(open.map((p) => p.end()));
}

const LOCK_SQL = {
  wait: "SELECT pg_advisory_lock(hashtext($1), hashtext($2))",
  try: "SELECT pg_try_advisory_lock(hashtext($1), hashtext($2)) AS ok",
} as const;
const UNLOCK_SQL = "SELECT pg_advisory_unlock(hashtext($1), hashtext($2))";
const SHARED_LOCK_SQL = {
  wait: "SELECT pg_advisory_lock_shared(hashtext($1), hashtext($2))",
  try: "SELECT pg_try_advisory_lock_shared(hashtext($1), hashtext($2)) AS ok",
} as const;
const SHARED_UNLOCK_SQL = "SELECT pg_advisory_unlock_shared(hashtext($1), hashtext($2))";

const DEFAULT_WAIT_MS = 20_000;

/**
 * Run `fn` inside the advisory lock named by `(family, key)`, on a dedicated pinned connection.
 *
 * Resolves `{ acquired: true, value }` when `fn` ran, or `{ acquired: false }` when `mode: "try"`
 * found the lock held (in which case `fn` is not called and no UNLOCK is issued). Rejects with
 * `LockTimeoutError` when a `wait` acquire hits `lock_timeout` (55P03), with `LockUnavailableError`
 * when the connection or its session setup fails, and with whatever `fn` threw otherwise — the
 * lock is always released first.
 */
export async function withAdvisoryLock<T>(
  opts: AdvisoryLockOptions,
  fn: () => Promise<T>,
): Promise<LockResult<T>> {
  // Validate BEFORE taking a connection. `hashtext(NULL)` is NULL, so a missing key would
  // acquire a lock on (family, NULL) — a namespace every other bad caller shares — and the
  // critical section would run believing it was serialized. Failing loudly here also means a
  // programming error never consumes one of its family's pool slots.
  if (
    typeof opts.family !== "string" ||
    opts.family.length === 0 ||
    typeof opts.key !== "string" ||
    opts.key.length === 0
  ) {
    throw new TypeError("withAdvisoryLock: family and key must be non-empty strings");
  }
  // Closed allow-list, checked for the same reason and at the same point as the emptiness check
  // above: an unknown family would lazily stand up a POOL OF ITS OWN (8 more pinned connections)
  // whose holders serialize against nothing, so a typo would read as "locked" while running
  // concurrently with the family it meant to join.
  if (!(LOCK_FAMILIES as readonly string[]).includes(opts.family)) {
    throw new TypeError(
      `withAdvisoryLock: unknown lock family "${opts.family}" (expected one of ${LOCK_FAMILIES.join(", ")})`,
    );
  }
  if (opts.sharedAlso) {
    const { family, key } = opts.sharedAlso;
    if (
      !(SHARED_LOCK_FAMILIES as readonly string[]).includes(family) ||
      typeof key !== "string" ||
      key.length === 0
    ) {
      throw new TypeError(
        `withAdvisoryLock: sharedAlso needs a known family (${SHARED_LOCK_FAMILIES.join(", ")}) and a non-empty key`,
      );
    }
  }
  // `SET lock_timeout` is a utility statement: it takes no bind parameters, so the value has to
  // be interpolated. Only a validated finite integer ever reaches the string.
  const waitMs = Number.isFinite(opts.waitMs)
    ? Math.max(1, Math.floor(opts.waitMs as number))
    : DEFAULT_WAIT_MS;
  let client: PoolClient;
  try {
    client = await lockPool(opts.family).connect();
  } catch (e: any) {
    logger.error(`db-locks: could not obtain a lock connection — ${e?.message ?? e}`);
    throw new LockUnavailableError(e);
  }
  const args = [opts.family, opts.key];
  // The value `release(err)` reports when the connection must be destroyed. `failure` alone
  // cannot say whether one was recorded (a thrown `undefined`, or any non-Error, is
  // indistinguishable from "no failure"), so `hasFailure` tracks that separately — and the FIRST
  // failure recorded wins, so a later unlock error never masks what actually went wrong.
  let failure: unknown;
  let hasFailure = false;
  const recordFailure = (e: unknown) => {
    if (hasFailure) return;
    failure = e;
    hasFailure = true;
  };
  // `release(err)` DESTROYS the connection instead of returning it to the pool. Set ONLY where
  // the session may still hold state — see the `finally` at the bottom for the exhaustive list.
  let destroy = false;
  // A socket-level failure while this client is checked out would otherwise emit "error" on a
  // listener-less EventEmitter (pg-pool removes its idle listener at checkout) and crash the process.
  const onClientError = (err: Error) => {
    logger.error(
      `[db-locks] pinned connection error family=${opts.family} key=${opts.key}: ${err.message}`,
    );
    recordFailure(err);
    destroy = true;
  };
  client.on("error", onClientError);
  try {
    try {
      await client.query(`SET lock_timeout = '${waitMs}ms'`);
    } catch (e) {
      recordFailure(e);
      destroy = true;
      throw new LockUnavailableError(e);
    }
    let acquired = true;
    try {
      const res = await client.query(LOCK_SQL[opts.mode], args);
      if (opts.mode === "try") acquired = res.rows[0]?.ok === true;
    } catch (e: any) {
      if (e?.code === "55P03") {
        // A `lock_timeout` means the acquire gave up WITHOUT taking the lock, on a connection
        // that is otherwise healthy: there is nothing to unlock and nothing to destroy. So this
        // path deliberately leaves `destroy` false and takes the clean `release()` below —
        // destroying here would burn a good connection on every contended merge and shrink the
        // 8-slot pool exactly when it is busiest. `destroy` stays reserved for the two cases
        // where the session may still hold state: a failed unlock, and a connection/session-setup
        // error (which may have left the session mid-statement or the socket half-dead).
        logger.warn(`db-locks: lock timeout after ${waitMs}ms for ${opts.family}:${opts.key}`);
        throw new LockTimeoutError(opts.family, opts.key, waitMs);
      }
      recordFailure(e);
      destroy = true;
      throw e;
    }
    // `try` that lost the race returns BEFORE the inner try, so no UNLOCK is ever issued for a
    // lock this call does not hold (unlocking someone else's lock would be a no-op plus a
    // warning, but the query would still be wrong).
    if (!acquired) return { acquired: false };
    const shared = opts.sharedAlso ? [opts.sharedAlso.family, opts.sharedAlso.key] : null;
    let sharedHeld = false;
    try {
      if (shared) {
        // SA-750r3: the SHARED close lock, on THIS connection (lock_timeout above bounds the wait).
        try {
          const res = await client.query(SHARED_LOCK_SQL[opts.mode], shared);
          sharedHeld = opts.mode === "try" ? res.rows[0]?.ok === true : true;
        } catch (e: any) {
          if (e?.code === "55P03") {
            logger.warn(`db-locks: lock timeout after ${waitMs}ms for ${shared[0]}:${shared[1]}`);
            throw new LockTimeoutError(shared[0], shared[1], waitMs);
          }
          recordFailure(e);
          destroy = true;
          throw e;
        }
        if (!sharedHeld) return { acquired: false };
      }
      return { acquired: true, value: await fn() };
    } catch (e) {
      // Deliberately NOT `destroy`: the `finally` below unlocks either way, and an unlock that
      // lands leaves the session holding nothing — a thrown `fn` is an APPLICATION failure, not
      // a sick connection, and destroying on it would burn one of the 8 slots every time a merge
      // hits a validation error or a dead dependency. The failure is still recorded, because it
      // is the value `release(err)` must report if the unlock then fails too.
      recordFailure(e);
      throw e;
    } finally {
      // The shared lock goes first (reverse of acquisition); its failed unlock must not skip the first unlock.
      if (sharedHeld && shared) {
        try {
          await client.query(SHARED_UNLOCK_SQL, shared);
        } catch (e: any) {
          logger.error(
            `db-locks: shared unlock failed for ${shared[0]}:${shared[1]} — ${e?.message ?? e}; connection will be destroyed`,
          );
          recordFailure(e);
          destroy = true;
        }
      }
      try {
        await client.query(UNLOCK_SQL, args);
      } catch (e: any) {
        logger.error(
          `db-locks: unlock failed for ${opts.family}:${opts.key} — ${e?.message ?? e}; connection will be destroyed`,
        );
        recordFailure(e);
        destroy = true;
      }
    }
  } finally {
    // release(err) DESTROYS the connection instead of returning it to the pool, so the server
    // drops any session lock still held on it. That is reserved for the three cases where this
    // session may still hold state: an unlock that never landed, a connection/session-setup
    // error, and a socket-level error reported by the `onClientError` listener above. Everything
    // else — including a thrown `fn` whose unlock succeeded, and a 55P03 that never took the lock
    // — releases CLEANLY with no argument (a truthy arg would destroy a healthy connection).
    client.removeListener("error", onClientError);
    if (destroy) client.release(failure instanceof Error ? failure : new Error(String(failure)));
    else client.release();
  }
}

/**
 * Tables `lockRowsNoWait` will take a row lock on. Closed list for the same reason
 * `LOCK_FAMILIES` is: the caller passes a code literal, never data, and a table name cannot be
 * bound as a parameter — so the SQL below is written out once PER TABLE instead of interpolating
 * an identifier at all.
 */
export const NOWAIT_LOCK_TABLES = ["RouteRunStop", "Invoice", "Order"] as const;
export type NoWaitLockTable = (typeof NOWAIT_LOCK_TABLES)[number];

/**
 * True for Postgres `lock_not_available` (SQLSTATE 55P03: a NOWAIT miss or a `lock_timeout`), however Prisma wraps it.
 * Prisma surfaces the SQLSTATE on `meta.code` for a raw query, but not on every driver/error shape, so the message check is the
 * fallback: a wrapped error is never mistaken for a real failure and rethrown as a 500.
 */
export function isLockUnavailableError(err: unknown): boolean {
  const e = err as any;
  return (
    e?.meta?.code === "55P03" ||
    // the driver-adapter shape (the SQLSTATE rides on the cause, as the SA-218 lane reads it)
    e?.meta?.driverAdapterError?.cause?.originalCode === "55P03" ||
    e?.cause?.originalCode === "55P03" ||
    /55P03|could not obtain lock/i.test(String(e?.message ?? ""))
  );
}

/**
 * Take `FOR NO KEY UPDATE NOWAIT` on the given rows inside `tx`; a lock held by an in-flight
 * writer surfaces as 409 CONCURRENT_UPDATE (retryable) instead of a wait.
 *
 * What NOWAIT buys is exactly this much: the transaction never WAITS on these rows, so it cannot
 * deadlock while ACQUIRING them. It still HOLDS them for the rest of the tx — so this is not a
 * licence to take them out of order. The canonical row-lock order across documents is Return →
 * Order → Invoice → InvoicePayment/CreditNote, each set id-sorted (SA-214 / SA-214b): take any
 * subset in that order, never the reverse. E.g. `InvoicesService.voidInvoice` locks Order →
 * Invoice FIRST (SA-404) and only then deletes payments and restores credit notes. A caller that
 * breaks the order can still close a cycle through a later blocking lock.
 *
 * NO KEY UPDATE, not FOR UPDATE, so a transaction merely holding an FK KEY SHARE on the row does
 * not trip it while a real UPDATE does. The busy path writes nothing — callers take this before
 * their first mutation.
 */
export async function lockRowsNoWait(
  tx: any,
  table: NoWaitLockTable,
  ids: string[],
  reason: string,
  tenantId?: string,
): Promise<void> {
  if (ids.length === 0) return;
  if (!(NOWAIT_LOCK_TABLES as readonly string[]).includes(table)) {
    throw new Error(
      `lockRowsNoWait: unknown table "${table}" (expected one of ${NOWAIT_LOCK_TABLES.join(", ")})`,
    );
  }
  // W-1187 PR-1g: raw SQL is outside the tenant-scoped client, so a caller that knows its tenant passes it and the
  // predicate carries it; rows are locked in id order (ORDER BY id) so two lockers over overlapping sets cannot deadlock.
  const mine = tenantId ? Prisma.sql`AND "tenantId" = ${tenantId}` : Prisma.empty;
  try {
    // One literal statement per table rather than an interpolated identifier: the table name
    // never reaches the SQL from a value. This helper is the shared home of the lock — the
    // hand-written statements it replaced locked a single id (`WHERE id = $1`); it takes a set.
    if (table === "RouteRunStop") {
      await tx.$executeRaw`SELECT id FROM "RouteRunStop" WHERE id IN (${Prisma.join(ids)}) ${mine} ORDER BY id FOR NO KEY UPDATE NOWAIT`;
    } else if (table === "Order") {
      // B1053: the order-merge guard. FOR UPDATE (not NO KEY UPDATE) so it also conflicts with the FK
      // KEY SHARE an invoice insert takes on the order; ORDER BY id so two lockers share one order.
      await tx.$executeRaw`SELECT id FROM "Order" WHERE id IN (${Prisma.join(ids)}) ${mine} ORDER BY id FOR UPDATE NOWAIT`;
    } else {
      await tx.$executeRaw`SELECT id FROM "Invoice" WHERE id IN (${Prisma.join(ids)}) ${mine} ORDER BY id FOR NO KEY UPDATE NOWAIT`;
    }
  } catch (err) {
    // Prisma surfaces the SQLSTATE on `meta.code` for a raw query, but not on every driver/error
    // shape — the message check is the fallback so a wrapped error is never mistaken for a real
    // failure and rethrown as a 500.
    if (!isLockUnavailableError(err)) throw err;
    throw concurrentUpdateConflict(reason);
  }
}

/** The retryable 409 a NOWAIT lock miss becomes; one body for `lockRowsNoWait` and the order delete's Invoice lock. */
export function concurrentUpdateConflict(reason: string): ConflictException {
  return new ConflictException({
    code: API_ERROR_CODES.CONCURRENT_UPDATE,
    reason,
    retryable: true,
    message: "Another update to this record is in progress. Try again in a moment.",
  });
}

/**
 * Several advisory locks of ONE family, taken together on ONE pinned connection (#3199 review: a
 * caller that needs N keys must not pin N pool slots for its whole critical section). Same
 * mechanism as `withAdvisoryLock` (session-level `pg_advisory_lock`, `wait` mode only):
 *  - keys are de-duplicated and taken in SORTED order, so two callers over overlapping key sets can
 *    never deadlock against each other (a single-key holder can only wait, never cycle);
 *  - a `lock_timeout` (55P03) on any key releases the keys already taken, then rejects with
 *    `LockTimeoutError` naming that key; a connection/session failure is `LockUnavailableError`;
 *  - every key taken is unlocked in `finally` whatever `fn` did; an unlock that fails destroys the
 *    connection (the server then drops whatever it still held), exactly as the single-key helper.
 * The single-key `withAdvisoryLock` is unchanged.
 */
export async function withAdvisoryLocks<T>(
  opts: { family: string; keys: readonly string[]; waitMs?: number },
  fn: () => Promise<T>,
): Promise<T> {
  if (
    typeof opts.family !== "string" ||
    opts.family.length === 0 ||
    !Array.isArray(opts.keys) ||
    opts.keys.length === 0 ||
    opts.keys.some((k) => typeof k !== "string" || k.length === 0)
  ) {
    throw new TypeError("withAdvisoryLocks: family and every key must be non-empty strings");
  }
  if (!(LOCK_FAMILIES as readonly string[]).includes(opts.family)) {
    throw new TypeError(
      `withAdvisoryLocks: unknown lock family "${opts.family}" (expected one of ${LOCK_FAMILIES.join(", ")})`,
    );
  }
  const keys = [...new Set(opts.keys)].sort();
  const waitMs = Number.isFinite(opts.waitMs)
    ? Math.max(1, Math.floor(opts.waitMs as number))
    : DEFAULT_WAIT_MS;
  let client: PoolClient;
  try {
    client = await lockPool(opts.family).connect();
  } catch (e: any) {
    logger.error(`db-locks: could not obtain a lock connection — ${e?.message ?? e}`);
    throw new LockUnavailableError(e);
  }
  let failure: unknown;
  let hasFailure = false;
  const recordFailure = (e: unknown) => {
    if (hasFailure) return;
    failure = e;
    hasFailure = true;
  };
  let destroy = false;
  const onClientError = (err: Error) => {
    logger.error(
      `[db-locks] pinned connection error family=${opts.family} keys=${keys.join(",")}: ${err.message}`,
    );
    recordFailure(err);
    destroy = true;
  };
  client.on("error", onClientError);
  const held: string[] = [];
  try {
    try {
      await client.query(`SET lock_timeout = '${waitMs}ms'`);
    } catch (e) {
      recordFailure(e);
      destroy = true;
      throw new LockUnavailableError(e);
    }
    for (const key of keys) {
      try {
        await client.query(LOCK_SQL.wait, [opts.family, key]);
        held.push(key);
      } catch (e: any) {
        if (e?.code === "55P03") {
          logger.warn(`db-locks: lock timeout after ${waitMs}ms for ${opts.family}:${key}`);
          throw new LockTimeoutError(opts.family, key, waitMs);
        }
        recordFailure(e);
        destroy = true;
        throw e;
      }
    }
    try {
      return await fn();
    } catch (e) {
      recordFailure(e);
      throw e;
    }
  } finally {
    // Unlock every key this call took (in reverse), whatever happened above.
    for (const key of [...held].reverse()) {
      try {
        await client.query(UNLOCK_SQL, [opts.family, key]);
      } catch (e: any) {
        logger.error(
          `db-locks: unlock failed for ${opts.family}:${key} — ${e?.message ?? e}; connection will be destroyed`,
        );
        recordFailure(e);
        destroy = true;
      }
    }
    client.removeListener("error", onClientError);
    if (destroy) client.release(failure instanceof Error ? failure : new Error(String(failure)));
    else client.release();
  }
}

/**
 * Take the EXCLUSIVE, transaction-scoped advisory lock on `(family, key)` inside `tx`, WAITING for it
 * (blocking `pg_advisory_xact_lock`; released by Postgres when `tx` ends). For a check-then-insert that
 * must serialise concurrent adders - SA-767 r-note 5 SA-3: two sessions adding the same product take
 * `stock-count-product:<tenantId>:<productId>` one after the other, and the second one sees the first
 * one's committed line. The wait is bounded (lock_timeout, below). The key pair is derived like {@link withAdvisoryLock}'s (`hashtext` x 2). A caller
 * that needs several keys takes them in SORTED order, so two such callers can never deadlock.
 */
export async function advisoryXactLock(
  tx: { $executeRaw: (...args: any[]) => unknown },
  family: LockFamily,
  key: string,
): Promise<void> {
  if (typeof key !== "string" || key.length === 0) {
    throw new TypeError("advisoryXactLock: key must be a non-empty string");
  }
  if (!(LOCK_FAMILIES as readonly string[]).includes(family)) {
    throw new TypeError(`advisoryXactLock: unknown lock family "${family}"`);
  }
  // The wait is bounded like every other stock lock (common/product-locks.ts): a tx with no lock_timeout
  // yet gets the stock default (SET LOCAL, so the pooled connection never carries it out), and a stuck
  // holder surfaces as 55P03 - which retryStockTx and the lock filter map - instead of a hung backend.
  await tx.$executeRaw`SELECT set_config('lock_timeout', ${STOCK_LOCK_TIMEOUT}, true) WHERE current_setting('lock_timeout') = '0'`;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${family}), hashtext(${key}))`;
}

/**
 * Row 562 S1: take MANY exclusive, transaction-scoped advisory locks of one `family` in ONE statement
 * (the multi-key form of {@link advisoryXactLock}: a seeding batch of 200 products is one round trip, not
 * 200). The keys are de-duplicated and locked in sorted order. That order is decided here and in the
 * statement (`WITH ORDINALITY ... ORDER BY ord` inside a subquery the planner cannot flatten, so the lock
 * function runs row by row in that order), never by the caller's list, so two callers that name the same
 * keys in any order cannot deadlock. Postgres releases every lock when `tx` ends. The wait is bounded like
 * {@link advisoryXactLock}'s (a 55P03 that `retryStockTx` maps to the coded 503).
 */
export async function advisoryXactLocks(
  tx: { $executeRaw: (...args: any[]) => unknown },
  family: LockFamily,
  keys: readonly string[],
): Promise<void> {
  if (!(LOCK_FAMILIES as readonly string[]).includes(family)) {
    throw new TypeError(`advisoryXactLocks: unknown lock family "${family}"`);
  }
  if (keys.some((k) => typeof k !== "string" || k.length === 0)) {
    throw new TypeError("advisoryXactLocks: every key must be a non-empty string");
  }
  const sorted = [...new Set(keys)].sort();
  if (sorted.length === 0) return;
  await tx.$executeRaw`SELECT set_config('lock_timeout', ${STOCK_LOCK_TIMEOUT}, true) WHERE current_setting('lock_timeout') = '0'`;
  await tx.$executeRaw`
    SELECT pg_advisory_xact_lock(hashtext(${family}), hashtext(s.k))
    FROM (SELECT k FROM unnest(${sorted}::text[]) WITH ORDINALITY AS t(k, ord) ORDER BY ord) AS s`;
}

/**
 * Take the SHARED, transaction-scoped advisory lock on `(family, key)` inside `tx`, in try mode (never
 * waits). The key pair is derived EXACTLY like {@link withAdvisoryLock}'s - `hashtext(family)`,
 * `hashtext(key)` - so it conflicts with a holder of that lock's exclusive session-level form: the
 * committer of a durable stock count holds `stock-count:<sessionId>` exclusively across all of its
 * batch transactions, while a line edit or a discard holds the shared form for its own transaction
 * (many edits run side by side; none runs beside the committer). Returns `false` when an exclusive
 * holder has it; the lock is released by Postgres when `tx` ends, so there is nothing to unlock.
 */
export async function tryAdvisoryXactLockShared(
  tx: { $queryRaw: (...args: any[]) => unknown },
  family: LockFamily,
  key: string,
): Promise<boolean> {
  if (typeof key !== "string" || key.length === 0) {
    throw new TypeError("tryAdvisoryXactLockShared: key must be a non-empty string");
  }
  if (!(LOCK_FAMILIES as readonly string[]).includes(family)) {
    throw new TypeError(`tryAdvisoryXactLockShared: unknown lock family "${family}"`);
  }
  const rows = (await tx.$queryRaw`
    SELECT pg_try_advisory_xact_lock_shared(hashtext(${family}), hashtext(${key})) AS ok
  `) as Array<{ ok?: boolean }> | undefined;
  // Fails CLOSED: only an explicit true is "the shared lock is held". An odd client shape (no row, no
  // boolean) must read as "not acquired" (the edit is refused, nothing is written), never as a grant.
  return rows?.[0]?.ok === true;
}
