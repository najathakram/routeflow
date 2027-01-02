import { AsyncLocalStorage } from "async_hooks";
import { Injectable, OnModuleInit, OnModuleDestroy, Optional } from "@nestjs/common";
import { Prisma, PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { Pool } from "pg";
import { TenantContextService, type TenantContextKind } from "../tenant/tenant-context.service";
import { utcPoolConfig } from "../common/pg-session";
import { CUSTOMER_IDENTITY_OMIT } from "../customers/customer-identity-fields";
import { INVOICE_STAFF_OMIT } from "../invoices/invoice-staff-note";
import { callPlace } from "../common/call-place";
import { refuseAfterEnd } from "./finished-tx-guard";
import {
  checkTenantNested,
  checkTenantRead,
  checkTenantWrite,
  type TenantWriteOp,
} from "./tenant-context-guard";
import { findNestedTenantGaps, stampNestedTenant } from "./tenant-nested-walker";

/**
 * The exact error Prisma's own `*OrThrow` operations raise when no row matches
 * (P2025). Cross-tenant reads must be indistinguishable from "not found", so a
 * foreign-tenant row rejects with this instead of resolving.
 */
function tenantNotFound(model: string): Prisma.PrismaClientKnownRequestError {
  return new Prisma.PrismaClientKnownRequestError(`No ${model} found`, {
    code: "P2025",
    clientVersion: Prisma.prismaVersion.client,
  });
}

/**
 * Models that carry a scalar `tenantId` column, derived from the generated client
 * (`Prisma.ModelName` x `Prisma.<Model>ScalarFieldEnum`) — never a hand-written list, so a
 * model added later is covered the day it lands (pinned by `tenant-unique-lookup.spec.ts`).
 * The set is keyed BOTH ways: the PascalCase model name the `$extends` handler receives
 * (`Customer`) and the camelCase delegate key the transaction proxy sees (`customer`).
 * Built lazily on first use.
 */
let tenantModelKeys: ReadonlySet<string> | undefined;
export function getTenantModelNames(): ReadonlySet<string> {
  if (!tenantModelKeys) {
    const keys = new Set<string>();
    for (const name of Object.keys(Prisma.ModelName)) {
      const fields = (Prisma as unknown as Record<string, Record<string, string> | undefined>)[
        `${name}ScalarFieldEnum`
      ];
      if (fields && "tenantId" in fields) {
        keys.add(name);
        keys.add(name.charAt(0).toLowerCase() + name.slice(1));
      }
    }
    tenantModelKeys = keys;
  }
  return tenantModelKeys;
}

/** `model` is a model name (`Order`, extension layer) or a client delegate key (`order`,
 *  transaction-proxy layer). */
export function isTenantModel(model: string): boolean {
  return !!model && getTenantModelNames().has(model);
}

/**
 * Fail closed at boot: if the derived tenant-model set is empty or misses a model that is known
 * to be tenant-scoped, the guard would silently leave unique lookups unscoped, so refuse to load.
 */
const EXPECTED_TENANT_MODELS = ["Customer", "Order", "Invoice"];
export function assertTenantModelSet(names: ReadonlySet<string>): void {
  const missing = EXPECTED_TENANT_MODELS.flatMap((m) => [
    m,
    m.charAt(0).toLowerCase() + m.slice(1),
  ]).filter((m) => !names.has(m));
  if (names.size === 0 || missing.length > 0) {
    throw new Error(
      `tenant guard: derived tenant-model set is incomplete (size ${names.size}, missing: ${missing.join(", ") || "-"})`,
    );
  }
}
assertTenantModelSet(getTenantModelNames());

export const FOR_SYSTEM_MIN_REASON = 12;

declare const SYSTEM_CLIENT_BRAND: unique symbol;
/**
 * B1296 / SA-1131: the client `forSystem` hands its callback, the same PrismaService instance under a compile-time brand.
 * A helper that does system work declares `db: SystemClient`, so it can be called only with the callback's client, never
 * with an injected `this.prisma`. Typing only: the kind still comes from the SYSTEM frame (AsyncLocalStorage), and
 * direct `this.*` captures inside a callback are the `for-system.allow-list.spec` pin's job.
 */
export type SystemClient = PrismaService & { readonly [SYSTEM_CLIENT_BRAND]: true };

const CREATE_OPS = new Set<string>(["create", "createMany", "createManyAndReturn", "upsert"]);
const UPDATE_OPS = new Set<string>(["update", "updateMany", "updateManyAndReturn"]);

/** SA-1110: every payload of the write that can hold a nested create (an upsert has two), read by the walker at every depth. */
function nestedGaps(model: string, operation: string, args: any): string[] {
  const payloads = operation === "upsert" ? [args?.create, args?.update] : [args?.data];
  return [...new Set(payloads.flatMap((d) => findNestedTenantGaps(model, d)))];
}

/**
 * The one dispatch from a Prisma operation to the guard: a create's payload and an upsert's `create`, nested creates
 * of every write at every depth (SA-1110), else an access (an update is also an access under NONE and ANONYMOUS).
 */
function checkTenantOp(
  kind: TenantContextKind,
  delegateOrModel: string,
  operation: string,
  args: any,
  where?: string,
): void {
  if (!isTenantModel(delegateOrModel)) return;
  // B1285: a route's handler label (passed in) wins; a scheduled job or queue processor is named by its call place.
  where ??= callPlace();
  // The tx proxy sees a delegate key (`customer`), the extension a model name (`Customer`): one name in the counter.
  const model = delegateOrModel.charAt(0).toUpperCase() + delegateOrModel.slice(1);
  if (CREATE_OPS.has(operation)) {
    const data = operation === "upsert" ? args?.create : args?.data;
    const gaps = nestedGaps(model, operation, args);
    checkTenantWrite(kind, model, operation as TenantWriteOp, data, gaps, where);
    return;
  }
  checkTenantRead(kind, model, where);
  if (UPDATE_OPS.has(operation)) checkTenantNested(kind, nestedGaps(model, operation, args), where);
}

/**
 * ONE implementation of the `findUnique` / `findUniqueOrThrow` tenant guard, shared by the
 * `forTenant()` extension and the `tenantTransaction` proxy so the two layers cannot drift.
 *
 * - Non-tenant models pass through untouched.
 * - For a tenant model the tenant filter travels in the query itself: Prisma accepts
 *   non-unique filters beside the unique selector in a unique `where`, so the lookup is
 *   scoped exactly like the other verbs, whatever the caller's `select` returns.
 * - The result is still checked afterwards as defense in depth, and that check fails CLOSED:
 *   a row whose `tenantId` is missing or different is treated as not found. So the check
 *   stays meaningful when a caller's `select` leaves the column out, `tenantId` is added to
 *   the selection for the query and removed again from what the caller receives.
 */
export async function runTenantUniqueLookup(opts: {
  model: string;
  operation: "findUnique" | "findUniqueOrThrow";
  args: any;
  tenantId: string;
  run: (args: any) => Promise<any>;
}): Promise<any> {
  const { model, operation, tenantId, run } = opts;
  if (!isTenantModel(model)) return run(opts.args);

  const args: any = { ...(opts.args ?? {}) };
  args.where = { ...args.where, tenantId };

  let stripTenantId = false;
  if (args.select && args.select.tenantId !== true) {
    args.select = { ...args.select, tenantId: true };
    stripTenantId = true;
  } else if (args.omit && args.omit.tenantId) {
    args.omit = { ...args.omit, tenantId: false };
    stripTenantId = true;
  }

  const result = await run(args);
  if (result == null || result.tenantId !== tenantId) {
    if (operation === "findUniqueOrThrow") throw tenantNotFound(model);
    return null;
  }
  if (stripTenantId) {
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const { tenantId: _scopeOnly, ...rest } = result;
    return rest;
  }
  return result;
}

/**
 * SA-394 (#2201): true iff `db` is a Prisma 7 interactive-transaction client, raw or wrapped by
 * `tenantTransaction`'s tenant Proxy (which passes `$`-prefixed keys straight through).
 *
 * Do NOT test for `$transaction`: Prisma 7 builds the tx client as a "nested" client that still
 * exposes `$transaction` (for savepoints), so that test is always false on a real DB. What a tx
 * client lacks is the runtime's itx deny-list (`$connect`, `$disconnect`, `$on`, `$use`,
 * `$extends` read as undefined). A base client and a `forTenant()` (`$extends`ed) client keep
 * `$connect`. `null`/`undefined` is not a transaction.
 */
export function isTxClient(db: unknown): boolean {
  return db != null && typeof (db as { $connect?: unknown }).$connect !== "function";
}

/** Customer identity values (SA-1084) and the staff's private invoice note (W-3530). */
const GLOBAL_OMIT = { ...CUSTOMER_IDENTITY_OMIT, ...INVOICE_STAFF_OMIT } as const;
/** The client options this service is built with: the stock options plus the global omit, as a literal type. */
export type RfClientOptions = Omit<Prisma.PrismaClientOptions, "omit"> & {
  omit: typeof GLOBAL_OMIT;
};
/** The app's client type: query results leave out the GLOBAL_OMIT fields (types follow the runtime omit). */
export type RfPrismaClient = PrismaClient<RfClientOptions>;
/** A helper that only needs the tables: it accepts a plain transaction client or the app client (SA-1084). */
export type TxOrClient = Prisma.TransactionClient | RfPrismaClient;

/** W-3880: set while a `tenantTransaction` callback runs; `open` goes false at its end, also for work left running. */
const insideTx = new AsyncLocalStorage<{ open: boolean }>();
async function markInside<T>(fn: () => Promise<T>): Promise<T> {
  const mark = { open: true };
  try {
    return await insideTx.run(mark, fn);
  } finally {
    mark.open = false;
  }
}

/** W-3345: what runs once the `tenantTransaction` it was queued in is committed. One that is undone drops it. */
export const afterCommit = new AsyncLocalStorage<Array<() => void>>();

@Injectable()
export class PrismaService
  extends PrismaClient<RfClientOptions>
  implements OnModuleInit, OnModuleDestroy
{
  /** W-720: the pool this service built; PrismaPg never ends a pool its caller supplied. */
  private readonly pgPool: Pool;
  /** W-3880: for single statements sent on the plain client inside a transaction: they never wait for held connections. */
  private readonly besideTxPool: Pool;
  private pgPoolEnded = false;

  constructor(@Optional() private readonly tenantCtx?: TenantContextService) {
    // Row 361: the session time zone is pinned to UTC on every connection (common/pg-session.ts).
    const connectionString = process.env.DATABASE_URL;
    const pool = new Pool(utcPoolConfig({ connectionString, max: 8 }));
    const beside = new Pool(utcPoolConfig({ connectionString, max: 2 }));
    beside.on("error", () => undefined); // pg already dropped that idle connection; unheard, the event ends the process
    type Query = (...args: unknown[]) => unknown;
    const onMain = pool.query.bind(pool) as Query;
    const onSide = beside.query.bind(beside) as Query;
    pool.query = (...args: unknown[]): any =>
      (insideTx.getStore()?.open ? onSide : onMain)(...args);
    const adapter = refuseAfterEnd(new PrismaPg(pool));
    // SA-1084, W-3530: these leave every query unless a reader names them (see GLOBAL_OMIT).
    super({ adapter, omit: GLOBAL_OMIT });
    this.pgPool = pool;
    this.besideTxPool = beside;
  }

  async onModuleInit() {
    await this.$connect();
  }

  /**
   * W-720: app shutdown stops the engine only and never ends the pool. Work still draining after
   * this hook must keep reconnecting lazily on it: Nest closes HTTP/websockets (dispose) and stops
   * crons only after destroy hooks, and each Bull queue closes in its own onApplicationShutdown,
   * waiting for its active jobs, possibly after this provider's. The process exit frees the pool.
   */
  async onModuleDestroy() {
    await super.$disconnect();
  }

  /**
   * W-720: an explicit `$disconnect()` (DB specs, test harnesses, scripts) also ends the pg.Pool
   * built above, once. Without it the pool's idle clients outlived the disconnect until pg's 10 s
   * idle timeout: every DB spec's "Jest did not exit" tail. pg throws on a second `end()`, so a
   * repeat disconnect (or a pool pg already marks `ending`, e.g. via a `$extends` copy whose flag
   * is its own) skips it.
   */
  override async $disconnect(): Promise<void> {
    await super.$disconnect();
    if (this.pgPoolEnded || (this.pgPool as unknown as { ending?: boolean }).ending) return;
    this.pgPoolEnded = true;
    await Promise.all([this.pgPool.end(), this.besideTxPool.end()]);
  }

  /** Returns the current request's tenantId (null for SUPER_ADMIN / unset context). */
  getTenantId(): string | null {
    return this.tenantCtx?.getOrNull() ?? null;
  }

  /**
   * Tenant-aware transaction wrapper. The `tx` passed to the callback has the
   * same forTenant() auto-injection as the regular client, so creates inside
   * the transaction automatically receive the current tenantId.
   *
   * Usage: replace `this.prisma.$transaction(async (tx) => {...})`
   *        with   `this.prisma.tenantTransaction(async (tx) => {...})`
   */
  async tenantTransaction<T>(
    fn: (tx: any) => Promise<T>,
    options?: Parameters<PrismaClient["$transaction"]>[1],
  ): Promise<T> {
    const tenantId = this.getTenantId();
    const queued: Array<() => void> = [];
    const run = async (rawTx: any) => {
      queued.length = 0; // a second attempt starts anew
      // Layer 3: set PostgreSQL session variable for RLS policies
      if (tenantId) {
        await rawTx.$executeRaw`SELECT set_config('app.current_tenant_id', ${tenantId}, true)`;
      } else {
        await rawTx.$executeRaw`SELECT set_config('app.current_tenant_id', '', true)`;
      }
      // SA-1105 (dark): a tenantless transaction is still the raw client, but its tenant-owned writes are observed.
      if (!tenantId)
        return markInside(() => fn(this._observeTx(rawTx, this.tenantCtx?.kind() ?? "NONE")));
      return markInside(() => fn(this._wrapTxWithTenant(rawTx, tenantId)));
    };
    const around = insideTx.getStore();
    const outer = afterCommit.getStore();
    const done = await afterCommit.run(queued, () => this.$transaction(run, options as any));
    // Inside another transaction it waits for that one. Else the save is in: nothing queued can fail it or hold it up.
    if (around?.open && outer) outer.push(...queued);
    else void Promise.allSettled(queued.map(async (next) => next()));
    return done;
  }

  /**
   * SA-1105 / SA-619a (dark): the raw transaction client of a tenantless context, with every tenant-owned operation
   * reported to the guard first and then run UNCHANGED (no scoping: a SUPER_ADMIN is unscoped by design).
   */
  private _observeTx(rawTx: any, kind: TenantContextKind): any {
    const label = this.tenantCtx?.label();
    return new Proxy(rawTx, {
      get(target, name) {
        const delegate = target[name];
        if (
          !delegate ||
          typeof delegate !== "object" ||
          typeof name !== "string" ||
          name.startsWith("$") ||
          name.startsWith("_")
        ) {
          return typeof delegate === "function" ? delegate.bind(target) : delegate;
        }
        return new Proxy(delegate, {
          get(modelTarget, method) {
            const fn = modelTarget[method];
            if (typeof fn !== "function" || typeof method !== "string") return fn;
            return (args: any = {}) => {
              checkTenantOp(kind, name, method, args, label);
              return fn.call(modelTarget, args);
            };
          },
        });
      },
    });
  }

  /**
   * Creates a JavaScript Proxy around a Prisma transaction client that
   * auto-injects tenantId into all write/read operations. Used because
   * the PrismaPg driver adapter does not support $extends on transaction clients.
   */
  private _wrapTxWithTenant(rawTx: any, tenantId: string): any {
    // Every method a Prisma 7 model delegate exposes must land in exactly one of the
    // sets below or in the explicit throw at the bottom of the model proxy — nothing
    // may fall through unscoped. Enumerated from the generated client
    // (`Object.getOwnPropertyNames` walked over a delegate and its prototype chain):
    //   aggregate · aggregateRaw · count · create · createMany · createManyAndReturn ·
    //   delete · deleteMany · findFirst · findFirstOrThrow · findMany · findRaw ·
    //   findUnique · findUniqueOrThrow · groupBy · update · updateMany ·
    //   updateManyAndReturn · upsert
    const WRITE_METHODS = new Set(["create", "createMany", "createManyAndReturn", "upsert"]);
    const SCOPED_METHODS = new Set([
      "findMany",
      "findFirst",
      "findFirstOrThrow",
      "count",
      "update",
      "updateMany",
      "updateManyAndReturn",
      "delete",
      "deleteMany",
      "aggregate",
      "groupBy",
    ]);
    // findUnique / findUniqueOrThrow carry the tenant filter in `where` for tenant models and
    // are re-checked on the way out (fail closed) — see runTenantUniqueLookup.
    const UNIQUE_METHODS = new Set(["findUnique", "findUniqueOrThrow"]);
    // Model verbs deliberately left unscoped. Empty on purpose, and the honest answer
    // rather than a decorative list: the client-level escape hatches ($queryRaw,
    // $executeRaw, $transaction, $connect, …) never reach a model proxy — the outer
    // proxy below returns them bound and untouched — and every model verb Prisma
    // exposes for the Postgres provider is scoped above. `aggregateRaw`/`findRaw` are
    // MongoDB-only, carry no tenant-scopable `where`, and are therefore left to the
    // throw rather than waved through.
    const PASS_THROUGH_METHODS = new Set<string>();

    return new Proxy(rawTx, {
      get(target, modelName) {
        const model = target[modelName];
        // `_`-prefixed keys are PrismaClient's own internal state (`_engine`,
        // `_extensions`, `_originalClient`, `_runtimeDataModel`, …) — object-valued
        // and not `$`-prefixed, so without this they would be wrapped as if they
        // were model delegates and every method on them would hit the fail-closed
        // throw below. A Prisma model name can never start with `_`, so nothing
        // scopable is lost.
        if (
          !model ||
          typeof model !== "object" ||
          typeof modelName !== "string" ||
          modelName.startsWith("$") ||
          modelName.startsWith("_")
        ) {
          return typeof model === "function" ? model.bind(target) : model;
        }
        // The walker takes a model name (`VendorBill`); the proxy sees a delegate key (`vendorBill`).
        const modelClass = modelName.charAt(0).toUpperCase() + modelName.slice(1);
        // Wrap model operations
        return new Proxy(model, {
          get(modelTarget, method) {
            const fn = modelTarget[method];
            if (typeof fn !== "function" || typeof method !== "string") return fn;

            if (WRITE_METHODS.has(method)) {
              return (args: any = {}) => {
                if (method === "create") {
                  const data = { ...args.data, tenantId };
                  args = { ...args, data: stampNestedTenant(modelClass, data, tenantId) };
                } else if (method === "createMany" || method === "createManyAndReturn") {
                  const data = Array.isArray(args.data)
                    ? args.data.map((d: any) => ({ ...d, tenantId }))
                    : { ...args.data, tenantId };
                  args = { ...args, data };
                } else if (method === "upsert") {
                  // `where` is deliberately NOT tenant-scoped here: Prisma compiles an
                  // extra non-unique filter in an upsert `where` into the
                  // `ON CONFLICT DO UPDATE … WHERE` predicate, so a row whose `tenantId`
                  // column is NULL (legacy `PaymentCounter` rows, created before the
                  // create-side injection landed) makes the upsert resolve `null` and the
                  // caller 500s. Scoping `where` needs (1) a null guard throwing
                  // `tenantNotFound` and (2) a backfill migration for legacy rows —
                  // tracked follow-on; today most tx-proxy upsert callers key on the
                  // tenant id or a compound unique; the driver row (ensureDriverRow) keys on its unique userId.
                  args = {
                    ...args,
                    create: stampNestedTenant(modelClass, { ...args.create, tenantId }, tenantId),
                    update: stampNestedTenant(modelClass, args.update, tenantId),
                  };
                }
                // SA-1105 (Q5): the same check as the extension; belt and braces here, the id was just injected.
                checkTenantOp("TENANT", modelName, method, args);
                return fn.call(modelTarget, args);
              };
            }

            if (SCOPED_METHODS.has(method)) {
              return (args: any = {}) => {
                args = { ...args, where: { ...args.where, tenantId } };
                if (UPDATE_OPS.has(method)) {
                  // SA-1110: a nested create inside an update is stamped like one inside a create, then re-checked.
                  if (args.data !== undefined) {
                    args.data = stampNestedTenant(modelClass, args.data, tenantId);
                  }
                  checkTenantOp("TENANT", modelName, method, args);
                }
                return fn.call(modelTarget, args);
              };
            }

            if (UNIQUE_METHODS.has(method)) {
              return (args: any = {}) =>
                runTenantUniqueLookup({
                  model: modelName,
                  operation: method as "findUnique" | "findUniqueOrThrow",
                  args,
                  tenantId,
                  run: (a) => fn.call(modelTarget, a),
                });
            }

            if (PASS_THROUGH_METHODS.has(method)) return fn.bind(modelTarget);

            // Fail closed. A Prisma upgrade that adds a model verb — or a typo'd
            // one — must not slip past the tenant guard unscoped and unnoticed,
            // which is precisely how `findUniqueOrThrow` went unguarded (L-060).
            // Thrown when the operation is CALLED, not when it is read, so the
            // failure lands exactly where the unscoped query would have run.
            return () => {
              throw new Error(
                `tenant guard: unhandled Prisma operation "${method}" on ${modelName}`,
              );
            };
          },
        });
      },
    });
  }

  private _tenantExtension(tenantId: string) {
    // ONE dispatch point, on purpose. Prisma COMPOSES a `$allModels.$allOperations`
    // handler with per-operation handlers rather than choosing between them — a named
    // handler's own `query(args)` call runs the catch-all next — so a fail-closed
    // catch-all cannot coexist with a named map: every scoped operation would throw
    // on its way to the database (verified against the generated client, and caught
    // by the DB-backed tenant-findunique pins). Dispatching here instead keeps the
    // per-operation scoping identical to the map it replaces AND gives this layer the
    // same explicit `default` fall-through the tx proxy has.
    return {
      query: {
        $allModels: {
          async $allOperations({ args, query, model, operation }: any) {
            switch (operation) {
              // Tenant filter in `where` + fail-closed re-check; one implementation shared
              // with the tx proxy (runTenantUniqueLookup).
              case "findUnique":
              case "findUniqueOrThrow":
                return runTenantUniqueLookup({
                  model,
                  operation,
                  args,
                  tenantId,
                  run: query,
                });

              case "create":
                args.data = stampNestedTenant(model, { ...args.data, tenantId }, tenantId);
                checkTenantOp("TENANT", model, operation, args);
                return query(args);

              case "createMany":
              case "createManyAndReturn":
                args.data = Array.isArray(args.data)
                  ? args.data.map((d: any) => ({ ...d, tenantId }))
                  : { ...args.data, tenantId };
                checkTenantOp("TENANT", model, operation, args);
                return query(args);

              case "upsert":
                args.where = { ...args.where, tenantId };
                args.create = stampNestedTenant(model, { ...args.create, tenantId }, tenantId);
                args.update = stampNestedTenant(model, args.update, tenantId);
                checkTenantOp("TENANT", model, operation, args);
                return query(args);

              // SA-1110: scoped like every other verb, and a nested create in the data is stamped, then re-checked.
              case "update":
              case "updateMany":
              case "updateManyAndReturn":
                args.where = { ...args.where, tenantId };
                if (args.data !== undefined)
                  args.data = stampNestedTenant(model, args.data, tenantId);
                checkTenantOp("TENANT", model, operation, args);
                return query(args);

              case "findMany":
              case "findFirst":
              case "findFirstOrThrow":
              case "count":
              case "delete":
              case "deleteMany":
              case "aggregate":
              case "groupBy":
                args.where = { ...args.where, tenantId };
                return query(args);

              // Fail closed, mirroring the tx proxy's throw. The client-level escape
              // hatches ($queryRaw/$executeRaw/$transaction) sit outside `$allModels`
              // and never arrive here; what does is a model verb this switch does not
              // scope — today only MongoDB's `aggregateRaw`/`findRaw`, and tomorrow
              // whatever a Prisma upgrade adds, which must then be scoped deliberately
              // rather than inherited unscoped (how `findUniqueOrThrow` slipped through
              // in the first place — L-060).
              default:
                throw new Error(
                  `tenant guard: unhandled Prisma operation "${operation}" on ${model}`,
                );
            }
          },
        },
      },
    };
  }

  /**
   * Returns a Prisma client extension that automatically injects `tenantId`
   * into every query for the current request context.
   *
   * - SUPER_ADMIN (tenantId === null): returns unscoped `this` — full DB access
   * - All other roles: every read/write is silently scoped to the tenant
   *
   * Usage in services: replace `this.prisma.model.*` → `this.prisma.forTenant().model.*`
   */
  forTenant() {
    const tenantId = this.tenantCtx?.getOrNull() ?? null;
    if (!tenantId) {
      // SA-1105 (dark): still the unscoped client, but a tenant-owned access or write with no tenant is reported.
      const kind = this.tenantCtx?.kind() ?? "NONE";
      if (kind === "SYSTEM") return this;
      return this.$extends(
        this._observeExtension(kind, this.tenantCtx?.label()),
      ) as unknown as this;
    }
    return this.$extends(this._tenantExtension(tenantId)) as unknown as this;
  }

  /** The tenantless layer of `forTenant()`: report to the guard, then run the query exactly as given. */
  private _observeExtension(kind: TenantContextKind, label?: string) {
    return {
      query: {
        $allModels: {
          async $allOperations({ args, query, model, operation }: any) {
            checkTenantOp(kind, model, operation, args, label);
            return query(args);
          },
        },
      },
    };
  }

  /**
   * SA-1105 Q3 + A-1: the one deliberate unscoped door, in the callback shape only. It runs `fn` with this (unscoped, never
   * extended) client inside a tenantless context of kind SYSTEM, so the guard sees the body as deliberate: a `forTenant()`
   * read inside it is not reported, and a nested `tenantCtx.run(tenantId, ...)` is TENANT as usual. No form that returns
   * a client exists, so `forSystem(reason)` without `fn` does not compile. `reason` must be a string LITERAL of at least
   * 12 characters: the `for-system.allow-list.spec` reads every call site and holds the list set-equal to its own.
   */
  forSystem<T>(reason: string, fn: (db: SystemClient) => Promise<T>): Promise<T> {
    if (typeof reason !== "string" || reason.trim().length < FOR_SYSTEM_MIN_REASON) {
      throw new Error(
        `forSystem(reason): a literal reason of at least ${FOR_SYSTEM_MIN_REASON} characters is required`,
      );
    }
    const db = this as unknown as SystemClient; // B1296: the brand only; the same instance
    if (!this.tenantCtx) return fn(db);
    return this.tenantCtx.runSystem(reason, () => fn(db));
  }
}
