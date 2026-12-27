import {
  BadRequestException,
  ConflictException,
  NotFoundException,
  Injectable,
  Logger,
} from "@nestjs/common";
import { PrismaService, type TxOrClient } from "../prisma/prisma.service";
import { AuditService } from "../audit/audit.service";
import { AddonService } from "./addon.service";
import { EntitlementsService } from "./entitlements.service";
import { FeatureOverrideService } from "./feature-override.service";
import { FEATURE_REGISTRY, gateVia } from "./feature-registry";
import { FLEET_KEYS, isFleetHeld } from "./fulfilment-capability";
import { FeatureConfigStore } from "./feature-config.store";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { isFulfilmentLockedKey, underFulfilmentLock } from "./fulfilment-settings-lock";
import { assertNoCarrierInTransit } from "../orders/carrier-in-transit-guard";
import {
  invoiceLedBlockers,
  invoiceLedConflict,
  invoiceLedOpenWork,
  isInvoiceSwitch,
  waitingReturnCount,
} from "../invoices/invoice-led-change-guard";
import {
  INVOICE_EDIT_BEFORE_DELIVERY_KEY,
  INVOICE_EDIT_MOVES_STOCK_KEY,
} from "../invoices/invoice-led";
import { advisoryXactLock } from "../common/db-locks";
import { retryStockTx } from "../common/tx-retry";
import {
  INVOICE_START_MODE_CONFIG_KEY,
  parseInvoiceStartMode,
  type InvoiceStartMode,
} from "../system-config/invoice-start-mode";

export const FEATURE_CONFIG_SET_ACTION = "FEATURE_CONFIG_SET";
export const FEATURE_CONFIG_CLEARED_ACTION = "FEATURE_CONFIG_CLEARED";

/** W-3162: one Setup question, two rows. The first is the key the question is asked under. */
const INVOICE_PAIR = [INVOICE_EDIT_MOVES_STOCK_KEY, INVOICE_EDIT_BEFORE_DELIVERY_KEY] as const;

/** The 409 for own delivery (`delivery` / `both`) on an account with neither fleet module: ONE copy, shared
 *  by `set()` / `setAuditedInTx()` and the tenant Settings preview. */
export function fleetNeededConflict(key: string, mode: string): ConflictException {
  return new ConflictException({
    code: API_ERROR_CODES.FULFILMENT_MODE_NEEDS_FLEET,
    key,
    mode,
    missing: [...FLEET_KEYS],
    message: "Own delivery needs Routes or Order delivery turned on for this account first.",
  });
}

/** The 409 of a compare-and-set that lost: the value moved since the admin's page read it. */
function changedMeanwhile(): ConflictException {
  return new ConflictException({
    statusCode: 409,
    code: API_ERROR_CODES.FEATURE_INPUTS_CHANGED,
    message: "Changed by someone else. Nothing was saved. Reload and review again.",
    cause: "CHANGED",
  });
}

export interface FeatureConfigModeState {
  value: string;
  effective: string;
  source: "TENANT" | "REGISTRY_DEFAULT";
  allowed: string[];
  blocked: string[];
  /** W-3162: the invoice switch only; left out when it cannot be read. */
  invoiceStartMode?: InvoiceStartMode;
}

/**
 * Feature grants v2 brief C (PR-4). Validates and writes a tenant's per-feature config-mode
 * override — separate class from `FeatureConfigStore` on purpose: this one injects "the
 * authority" (AddonService/EntitlementsService, to check `requires.allOf`), and only
 * `FeatureConfigStore` (Prisma-only) is bound to the optional `FEATURE_MODE_PROVIDER` token A's
 * future authority injects, so there is no constructor cycle between the two.
 */
@Injectable()
export class FeatureConfigService {
  private readonly logger = new Logger(FeatureConfigService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly store: FeatureConfigStore,
    private readonly audit: AuditService,
    private readonly addons: AddonService,
    private readonly entitlements: EntitlementsService,
    private readonly featureOverrides: FeatureOverrideService,
  ) {}

  /**
   * True when `tenantId` currently holds `key`. Fix round 1 (Opus review, item 2): an active
   * #795 override on `key` is checked FIRST and is absolute — GRANT/DENY decide outright,
   * exactly like `AddonGuard`/`EntitlementsService.hasFlag` already do — only its absence falls
   * through to the key's own gate kind (`gateVia`, not `routes_dispatch`'s):
   * `recurring_routes`/`order_delivery` (the only `requires.allOf` targets today) are
   * RequireAddon keys, so that resolves via AddonService; a future config mode naming a
   * RequirePlanFlag key resolves via EntitlementsService.hasFlag. This is a stand-in for brief
   * A's real authority `can()` (not on this base yet) — remove once that lands. A key with no
   * separate grant surface (`gate.via` "none"/"guard"/"service", or unregistered) has nothing
   * left to check — treated as held, matching how those keys behave everywhere else.
   */
  private async can(tenantId: string, key: string): Promise<boolean> {
    const override = await this.featureOverrides.get(tenantId, key);
    if (override === "GRANT") return true;
    if (override === "DENY") return false;

    const via = gateVia(key);
    if (via === "RequireAddon") return this.addons.hasAddon(tenantId, key);
    if (via === "RequirePlanFlag") return this.entitlements.hasFlag(tenantId, key);
    return true;
  }

  private registryRow(key: string) {
    return FEATURE_REGISTRY.find((f) => f.key === key);
  }

  /**
   * Fix round 1 (Opus review, item 1): the STORED value is not necessarily the EFFECTIVE one —
   * a tenant set to "scheduled" who later lost `recurring_routes` (addon revoked, override
   * flipped to DENY, …) must fall back to the registry `fallbackMode` ("unset", which allows
   * every kind) rather than stay stuck enforcing a mode it no longer qualifies for. A stored
   * value naming a mode that no longer exists in the registry (a removed mode) falls back the
   * same way.
   *
   * Fix round 2 (Opus review, item 1): wrapped in try/catch — `can()`'s reads (the override
   * lookup, AddonService/EntitlementsService) can throw on a DB blip, and this method's whole
   * point is deciding what a request-path consumer (RoutesService.createRun) gates dispatch on.
   * A thrown error here must never fail that request; it falls back to the same registry
   * default a normal "requires not met" resolution would, exactly like FeatureConfigStore's own
   * fail-open-to-default convention.
   */
  private async resolveEffective(
    tenantId: string,
    config: {
      fallbackMode: string;
      modes: Record<string, { requires?: { allOf?: readonly string[] } }>;
    },
    value: string,
  ): Promise<string> {
    try {
      const modeDef = config.modes[value];
      if (!modeDef) return config.fallbackMode;
      for (const required of modeDef.requires?.allOf ?? []) {
        if (!(await this.can(tenantId, required))) return config.fallbackMode;
      }
      return value;
    } catch (err) {
      this.logger.warn(
        `resolveEffective(${tenantId}, value="${value}") failed, falling back to registry ` +
          `default "${config.fallbackMode}": ${(err as Error)?.message ?? err}`,
      );
      return config.fallbackMode;
    }
  }

  /** The tenant's effective `key` mode — what a consumer (RoutesService.createRun) should
   * actually gate on, never the raw stored value. Returns the registry fallback for a key with
   * no config block, so a defensive caller never has to special-case "not configurable". */
  async getEffectiveMode(tenantId: string, key: string): Promise<string> {
    const row = this.registryRow(key);
    if (!row?.config) return "unset";
    const { value } = await this.store.getMode(tenantId, key);
    return this.resolveEffective(tenantId, row.config, value);
  }

  /** Read-only projection used by the controller's GET and by consumers that want the full
   * allowed/blocked breakdown, not just the raw stored value. `hypothetical` is the preview's
   * "after": the value a write would store, read through the SAME `resolveEffective` and tagged
   * `TENANT` (a write always stores a row), so before and after compare like for like and nothing
   * is written (SA-1028 section 5). */
  async getState(
    tenantId: string,
    key: string,
    hypothetical?: string,
  ): Promise<FeatureConfigModeState> {
    const row = this.registryRow(key);
    if (!row?.config) {
      throw new BadRequestException(`"${key}" has no config modes`);
    }
    const { value, source }: Pick<FeatureConfigModeState, "value" | "source"> =
      hypothetical !== undefined
        ? { value: hypothetical, source: "TENANT" }
        : await this.store.getMode(tenantId, key);
    const allowed: string[] = [];
    const blocked: string[] = [];
    for (const [modeName, mode] of Object.entries(row.config.modes)) {
      const requiredKeys = mode.requires?.allOf ?? [];
      let holdsAll = true;
      for (const req of requiredKeys) {
        if (!(await this.can(tenantId, req))) {
          holdsAll = false;
          break;
        }
      }
      // Same fleet rule as set(): delivery/both are blocked (not "allowed" then 409) without a key.
      if (
        holdsAll &&
        key === "fulfilment_model" &&
        (modeName === "delivery" || modeName === "both")
      ) {
        holdsAll = await isFleetHeld(this.addons, this.featureOverrides, tenantId);
      }
      (holdsAll ? allowed : blocked).push(modeName);
    }
    const effective = await this.resolveEffective(tenantId, row.config, value);
    const state = { value, effective, source, allowed, blocked };
    if (!isInvoiceSwitch(key)) return state;
    try {
      const stored = await this.prisma.systemConfig.findUnique({
        where: { tenantId_key: { tenantId, key: INVOICE_START_MODE_CONFIG_KEY } },
        select: { value: true },
      });
      return { ...state, invoiceStartMode: parseInvoiceStartMode(stored?.value) ?? "chooser" };
    } catch (err) {
      this.logger.warn(
        `invoice start mode of ${tenantId} unread: ${(err as Error)?.message ?? err}`,
      );
      return state;
    }
  }

  /**
   * The checks every writer shares (`set()` and `setAuditedInTx()`): unknown key / mode -> 400, an
   * unavailable mode -> 400, own delivery without a fleet -> 409, a mode whose `requires.allOf`
   * names an entitlement the tenant does NOT hold -> 409 naming the first missing key, an unknown
   * tenant -> 404, then a new save of a not-ready choice -> 409. Reads only; writes nothing.
   */
  private async validate(tenantId: string, key: string, mode: string): Promise<void> {
    const row = this.registryRow(key);
    if (!row?.config) {
      throw new BadRequestException(`"${key}" has no config modes`);
    }
    const modeDef = row.config.modes[mode];
    if (!modeDef) {
      throw new BadRequestException(
        `"${mode}" is not a valid mode for "${key}" (valid: ${Object.keys(row.config.modes).join(", ")})`,
      );
    }
    // Fix round 1 (Opus review, item 4): a mode can exist in the registry but be marked
    // unavailable for selection (e.g. catalog_varieties' "single_sku") — refuse it the same way
    // as an unknown mode name, not just an unknown key.
    if (!modeDef.available) {
      throw new BadRequestException(`"${mode}" is not available for "${key}"`);
    }

    // Business profiles: a tenant with neither fleet key cannot be set to deliver on its own
    // trucks. `ship` is always allowed, even with the fleet on. The registry's mode schema stays
    // allOf-only (lead ruling 2026-10-04), so this OR-group lives here, for this key alone.
    if (key === "fulfilment_model" && (mode === "delivery" || mode === "both")) {
      if (!(await isFleetHeld(this.addons, this.featureOverrides, tenantId))) {
        throw fleetNeededConflict(key, mode);
      }
    }

    for (const required of modeDef.requires?.allOf ?? []) {
      if (!(await this.can(tenantId, required))) {
        throw new ConflictException({
          code: API_ERROR_CODES.FEATURE_MODE_REQUIRES,
          key,
          mode,
          missing: required,
          message: `"${mode}" requires "${required}", which this tenant does not hold`,
        });
      }
    }

    // Fix round 1 (Opus review, item 4): an unknown tenant id would otherwise hit the
    // TenantFeatureConfig.tenant FK constraint on create() and surface as an unhandled 500 —
    // a clean 404 names the actual problem.
    const tenant = await this.prisma.tenant.findUnique({
      where: { id: tenantId },
      select: { id: true },
    });
    if (!tenant) {
      throw new NotFoundException(`Tenant "${tenantId}" not found`);
    }

    // W-2545 R1: the fallback and the value already stored always save; anything else is a new pick.
    if (
      row.incomplete?.refuse &&
      mode !== row.config.fallbackMode &&
      mode !== (await this.storedMode(tenantId, key))
    ) {
      throw new ConflictException({
        code: API_ERROR_CODES.FEATURE_NOT_READY,
        key,
        mode,
        message: `${row.label} isn't ready yet, so it can't be turned on. Nothing was saved.`,
      });
    }
  }

  /**
   * Sets `tenantId`'s mode for `key`. Unknown key/mode -> 400. A mode whose `requires.allOf`
   * names an entitlement the tenant does NOT hold -> 409 naming the first missing key. Never
   * touches another tenant's row: `where: { tenantId, featureKey }` is always scoped together
   * (the compound unique index), never `featureKey` alone.
   *
   * The two fulfilment keys run under the per-tenant `fulfilment-settings` lock (M2), the same one
   * the tenant Settings PATCH takes; its audit stays on `AuditService.log`.
   */
  /**
   * Drops this replica's cached modes for one tenant, so the next read comes from the DB. A confirm
   * re-plans after this, under its lock: its pre-write checks (the in-transit dry run) must see the
   * same stored mode that set()'s own guard reads, or billing could stop before a refusal.
   */
  forgetCachedModes(tenantId: string): void {
    this.store.invalidateTenant(tenantId);
  }

  async set(
    tenantId: string,
    key: string,
    mode: string,
    reason: string,
    byUserId: string | null,
    /** W-1954 A5-api: the stored mode the admin saw (null = no row). Compared inside the write; absent = no check. */
    expectedValue?: string | null,
    /** W-2589: the admin was told what is open and goes on anyway (the invoice switch only). */
    acknowledged?: boolean,
  ): Promise<void | false> {
    if (isInvoiceSwitch(key)) {
      await this.validate(tenantId, key, mode);
      return this.writeInvoicePair(tenantId, mode, reason, byUserId, expectedValue, acknowledged);
    }
    const write = () =>
      this.setUnlocked(tenantId, key, mode, reason, byUserId, expectedValue, acknowledged);
    return isFulfilmentLockedKey(key) ? underFulfilmentLock(tenantId, write) : write();
  }

  /**
   * BO-04 (seam S4): the carrier-in-transit rule for the Feature Console and the profile apply's mode step. Only
   * `fulfilment_model` moves the billing moment. `from` is the STORED row read from the DB (never the cache), else
   * the registry fallback; `to` is the mode being set, or the fallback when clearing. Called INSIDE the
   * `fulfilment-settings` lock, before the row is written or audited, so a refusal leaves nothing behind.
   * (`setAuditedInTx` has no call here: its only caller, tenant Settings, guards in its own transaction.)
   */
  private async assertNoCarrierInTransitFor(
    tenantId: string,
    key: string,
    to: string | null,
  ): Promise<void> {
    if (key !== "fulfilment_model") return;
    const fallback = this.registryRow(key)?.config?.fallbackMode ?? "unset";
    const stored = await this.prisma.tenantFeatureConfig.findUnique({
      where: { tenantId_featureKey: { tenantId, featureKey: key } },
      select: { mode: true },
    });
    await assertNoCarrierInTransit(this.prisma, tenantId, stored?.mode ?? fallback, to ?? fallback);
  }

  /** W-1954 A5-api: the stored mode straight from the DB (never the cache), or null when no row; for compare-and-set. */
  async storedMode(
    tenantId: string,
    key: string,
    db: TxOrClient = this.prisma,
  ): Promise<string | null> {
    const row = await db.tenantFeatureConfig.findUnique({
      where: { tenantId_featureKey: { tenantId, featureKey: key } },
      select: { mode: true },
    });
    return row?.mode ?? null;
  }

  /**
   * W-2589: the check before the invoice switch, made at the write so a count is never older than the save. Open
   * work is a 409 unless `acknowledged`; a value changed meanwhile wins over it. Returns what the audit row records.
   * Turning off (and clearing, which puts "off" back) is never refused and reads nothing.
   */
  private async checkInvoiceSwitch(
    tenantId: string,
    key: string,
    to: string,
    acknowledged?: boolean,
    expected?: string | null,
    db: TxOrClient = this.prisma,
  ): Promise<Record<string, unknown>> {
    if (!isInvoiceSwitch(key) || to === this.registryRow(key)?.config?.fallbackMode) return {};
    const stored = await this.storedMode(tenantId, key, db);
    if (expected !== undefined && stored !== expected) throw changedMeanwhile();
    const from = stored ?? this.registryRow(key)?.config?.fallbackMode ?? "unset";
    const work = await invoiceLedBlockers(db, tenantId, from, to);
    if (work && !acknowledged) {
      throw invoiceLedConflict(key, to, work, await waitingReturnCount(db, tenantId));
    }
    return {
      openOrders: work?.openOrders ?? 0,
      repeatingInvoices: work?.repeatingInvoices ?? 0,
      acknowledged: acknowledged === true,
    };
  }

  /**
   * W-1954 A5-api: the dry run of `set()`. Runs the same checks (`validate`, the carrier-in-transit rule), reads the
   * stored mode and writes nothing, takes no lock. `confirm` is the server's: the fulfilment model moves the billing
   * moment, so it needs a tick; every other mode key needs none.
   */
  async previewMode(tenantId: string, key: string, mode: string) {
    await this.validate(tenantId, key, mode);
    await this.assertNoCarrierInTransitFor(tenantId, key, mode);
    const before = (await this.storedMode(tenantId, key)) ?? null;
    // No stored row reads as the registry fallback ("Not set: works as today"), so setting that same mode changes nothing.
    let unchanged = (before ?? this.registryRow(key)?.config?.fallbackMode) === mode;
    const from = before ?? this.registryRow(key)?.config?.fallbackMode ?? "unset";
    const lines = [{ key, from: before, to: mode }];
    if (isInvoiceSwitch(key)) {
      const second = await this.storedMode(tenantId, INVOICE_EDIT_BEFORE_DELIVERY_KEY);
      unchanged &&= (second ?? this.registryRow(key)?.config?.fallbackMode) === mode;
      lines.push({ key: INVOICE_EDIT_BEFORE_DELIVERY_KEY, from: second, to: mode });
    }
    return {
      key,
      before,
      after: mode,
      unchanged,
      // W-2589: the invoice switch also says what is open, whichever way it goes
      ...(isInvoiceSwitch(key) ? await invoiceLedOpenWork(this.prisma, tenantId, from, mode) : {}),
      confirm: (isFulfilmentLockedKey(key) && !unchanged ? "tick" : "none") as
        "none" | "tick" | "typed",
      lines,
    };
  }

  /**
   * W-1954 A5-api: compare-and-set in ONE statement, so two admins who saw the same mode cannot both win. A stored
   * `expected` mode is an `updateMany` that matches on it; "no row" (null) is a `create`, whose unique key refuses a
   * row that appeared meanwhile. Either miss is 409 FEATURE_INPUTS_CHANGED, cause CHANGED, and nothing is audited.
   */
  private async writeIfStillAs(
    tenantId: string,
    key: string,
    mode: string,
    reason: string,
    byUserId: string | null,
    expected: string | null,
    db: TxOrClient = this.prisma,
  ): Promise<void> {
    let won: boolean;
    if (expected === null) {
      try {
        await db.tenantFeatureConfig.create({
          data: { tenantId, featureKey: key, mode, reason, updatedById: byUserId },
        });
        won = true;
      } catch (e) {
        if ((e as { code?: string })?.code !== "P2002") throw e;
        won = false;
      }
    } else {
      const r = await db.tenantFeatureConfig.updateMany({
        where: { tenantId, featureKey: key, mode: expected },
        data: { mode, reason, updatedById: byUserId },
      });
      won = r.count === 1;
    }
    if (!won) throw changedMeanwhile();
  }

  /**
   * W-3162: both invoice switches are written (`to` null = cleared) in ONE transaction under their own lock, so neither
   * a failure nor two admins at once can leave them different. A set-up restore takes no lock, so `expected` (the first
   * row's value the admin saw) is still compared inside the write. The history entry comes after the commit and never
   * undoes it: `false` = saved, entry not written.
   */
  private async writeInvoicePair(
    tenantId: string,
    to: string | null,
    reason: string,
    byUserId: string | null,
    expected?: string | null,
    acknowledged?: boolean,
  ): Promise<void | false> {
    const [key, second] = INVOICE_PAIR;
    const fallback = this.registryRow(key)?.config?.fallbackMode ?? "unset";
    const run = () =>
      this.prisma.$transaction(
        async (tx) => {
          // before the lock, which keeps a value already set
          await tx.$executeRaw`SELECT set_config('lock_timeout', '10s', true)`;
          await advisoryXactLock(tx, "fulfilment-settings", `invoice-switches:${tenantId}`);
          const before = {
            [key]: await this.storedMode(tenantId, key, tx),
            [second]: await this.storedMode(tenantId, second, tx),
          };
          if (expected !== undefined && before[key] !== expected) throw changedMeanwhile();
          // off and clear never ask and count nothing
          const counted = await this.checkInvoiceSwitch(
            tenantId,
            key,
            to ?? fallback,
            acknowledged,
            expected,
            tx,
          );

          // the second key first, the order a set-up restore writes them in, so the two never wait on each other
          for (const featureKey of [second, key]) {
            if (to === null) {
              await tx.tenantFeatureConfig.deleteMany({ where: { tenantId, featureKey } });
            } else if (featureKey === key && expected !== undefined) {
              await this.writeIfStillAs(tenantId, key, to, reason, byUserId, expected, tx);
            } else {
              await tx.tenantFeatureConfig.upsert({
                where: { tenantId_featureKey: { tenantId, featureKey } },
                create: { tenantId, featureKey, mode: to, reason, updatedById: byUserId },
                update: { mode: to, reason, updatedById: byUserId },
              });
            }
          }
          return { before, counted };
        },
        { timeout: 15_000, maxWait: 10_000 },
      );
    const { before, counted } = await retryStockTx("featureConfig.writeInvoicePair", run, {
      busyMessage: "This setting is busy right now. Nothing was saved. Try again in a moment.",
    });
    for (const featureKey of INVOICE_PAIR) this.store.invalidate(tenantId, featureKey);

    try {
      await this.prisma.auditLog.create({
        data: {
          tenantId,
          userId: byUserId,
          action: to === null ? FEATURE_CONFIG_CLEARED_ACTION : FEATURE_CONFIG_SET_ACTION,
          entityType: "TenantFeatureConfig",
          entityId: key,
          meta: {
            key,
            ...(to === null ? {} : { mode: to }),
            reason,
            ...counted,
            before,
            after: { [key]: to, [second]: to },
          },
        },
      });
    } catch (err) {
      this.logger.error(
        `invoice switch audit of ${tenantId} failed: ${(err as Error)?.message ?? err}`,
      );
      return false;
    }
  }

  private async setUnlocked(
    tenantId: string,
    key: string,
    mode: string,
    reason: string,
    byUserId: string | null,
    expectedValue?: string | null,
    acknowledged?: boolean,
  ): Promise<void> {
    await this.validate(tenantId, key, mode);
    await this.assertNoCarrierInTransitFor(tenantId, key, mode);
    const counted = await this.checkInvoiceSwitch(tenantId, key, mode, acknowledged, expectedValue);

    if (expectedValue === undefined) {
      await this.prisma.tenantFeatureConfig.upsert({
        where: { tenantId_featureKey: { tenantId, featureKey: key } },
        create: { tenantId, featureKey: key, mode, reason, updatedById: byUserId },
        update: { mode, reason, updatedById: byUserId },
      });
    } else {
      await this.writeIfStillAs(tenantId, key, mode, reason, byUserId, expectedValue);
    }
    this.store.invalidate(tenantId, key);

    await this.audit.log({
      tenantId,
      userId: byUserId,
      action: FEATURE_CONFIG_SET_ACTION,
      entityType: "TenantFeatureConfig",
      entityId: key,
      meta: { key, mode, reason, ...counted },
    });
  }

  /**
   * The tenant-Settings writer: validates like `set()`, then upserts the row AND writes the audit
   * row through the caller's transaction `tx`, awaited, so an audit failure rolls the setting back
   * (unlike `AuditService.log`, which swallows). It takes NO lock and does NOT invalidate the
   * store: the caller holds the `fulfilment-settings` lock around its whole transaction and calls
   * `store.invalidate(tenantId, key)` after the commit.
   */
  async setAuditedInTx(
    tx: {
      tenantFeatureConfig: { upsert(args: any): Promise<unknown> };
      auditLog: { create(args: any): Promise<unknown> };
    },
    tenantId: string,
    key: string,
    mode: string,
    actor: { userId: string | null; impersonatedBy: string | null; reason: string },
    meta: Record<string, unknown>,
  ): Promise<void> {
    await this.validate(tenantId, key, mode);
    // a tenant's own writer cannot acknowledge, so open work refuses it
    const counted = await this.checkInvoiceSwitch(tenantId, key, mode);

    await tx.tenantFeatureConfig.upsert({
      where: { tenantId_featureKey: { tenantId, featureKey: key } },
      create: { tenantId, featureKey: key, mode, reason: actor.reason, updatedById: actor.userId },
      update: { mode, reason: actor.reason, updatedById: actor.userId },
    });
    await tx.auditLog.create({
      data: {
        tenantId,
        userId: actor.userId,
        impersonatedBy: actor.impersonatedBy,
        action: FEATURE_CONFIG_SET_ACTION,
        entityType: "TenantFeatureConfig",
        entityId: key,
        meta: { key, mode, ...meta, ...counted },
      },
    });
  }

  /** Clears `tenantId`'s override for `key`, reverting it to the registry `fallbackMode`. A
   * clear on a key with no existing row is a no-op (still audited, still `where:{tenantId,
   * featureKey}` scoped) — deleteMany rather than delete so it never throws P2025. */
  async clear(
    tenantId: string,
    key: string,
    reason: string,
    byUserId: string | null,
  ): Promise<void | false> {
    if (isInvoiceSwitch(key)) return this.writeInvoicePair(tenantId, null, reason, byUserId);
    if (isFulfilmentLockedKey(key)) {
      return underFulfilmentLock(tenantId, () =>
        this.clearUnlocked(tenantId, key, reason, byUserId),
      );
    }
    return this.clearUnlocked(tenantId, key, reason, byUserId);
  }

  private async clearUnlocked(
    tenantId: string,
    key: string,
    reason: string,
    byUserId: string | null,
  ): Promise<void> {
    const row = this.registryRow(key);
    if (!row?.config) {
      throw new BadRequestException(`"${key}" has no config modes`);
    }
    await this.assertNoCarrierInTransitFor(tenantId, key, null);
    // puts the default ("off") back, which the invoice check never refuses
    await this.checkInvoiceSwitch(tenantId, key, row.config.fallbackMode);

    await this.prisma.tenantFeatureConfig.deleteMany({
      where: { tenantId, featureKey: key },
    });
    this.store.invalidate(tenantId, key);

    await this.audit.log({
      tenantId,
      userId: byUserId,
      action: FEATURE_CONFIG_CLEARED_ACTION,
      entityType: "TenantFeatureConfig",
      entityId: key,
      meta: { key, reason },
    });
  }
}
