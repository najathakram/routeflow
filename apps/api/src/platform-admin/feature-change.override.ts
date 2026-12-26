import { BadRequestException, ConflictException } from "@nestjs/common";
import { FeatureOverrideKind, Prisma } from "@prisma/client";
import type { FeatureChangeConfirm, FeatureChangeLost } from "@routeflow/types";
import type { PrismaService } from "../prisma/prisma.service";
import type { EntitlementAuthority } from "../billing/entitlement-authority.service";
import { FeatureOverrideService, FeatureOverrideEffect } from "../billing/feature-override.service";
import type { FeaturePreviewService } from "../billing/feature-preview.service";
import type { PlanCatalogService } from "../billing/plan-catalog.service";
import { loadRowCatalogFacts, planGivesFor } from "../billing/feature-row-routes";
import {
  checkFeatureRequires,
  describeUnmetFeatureRequirement,
  featureDefByKey,
  isRegisteredFeatureKey,
} from "../billing/feature-registry";
import { isLiveOverride } from "../billing/feature-override-rule";
import { API_ERROR_CODES } from "../common/api-error-codes";
import {
  ApplyFeatureChangesDto,
  FEATURE_CHANGE_SET_CAP,
  FeatureChangeDto,
} from "./dto/feature-changes.dto";
import type {
  FeatureChangePreviewRow,
  FeatureChangeRecord,
  OverrideSnapshot,
  SkippedExpired,
} from "./feature-change.service";

const snap = (r: {
  id: string;
  effect: FeatureOverrideEffect;
  kind: FeatureOverrideKind;
  reason: string;
  expiresAt: Date | null;
}): OverrideSnapshot => ({
  id: r.id,
  effect: r.effect,
  kind: r.kind,
  reason: r.reason,
  expiresAt: r.expiresAt ? r.expiresAt.toISOString() : null,
});

export const refuse = (code: string, message: string, extra: Record<string, unknown> = {}) =>
  new ConflictException({ statusCode: 409, code, message, ...extra });

/** The "override" kind of change (grant, deny, clear). `FeatureChangeService` owns the transaction, lock, hash and audit. */
export class OverrideChanges {
  constructor(
    private readonly prisma: PrismaService,
    private readonly overrides: FeatureOverrideService,
    private readonly authority: EntitlementAuthority,
    private readonly planCatalog: PlanCatalogService | undefined,
    private readonly previewer: FeaturePreviewService | undefined,
    private readonly readInputs: (
      tenantId: string,
      db: PrismaService,
    ) => Promise<{ addonRows: { addonKey: string; active: boolean }[] }>,
  ) {}

  /** Whole-set checks that need no write and no lock. Throws the first problem naming the key. */
  async validate(tenantId: string, dto: ApplyFeatureChangesDto): Promise<void> {
    if (dto.changes.length > FEATURE_CHANGE_SET_CAP) {
      throw new BadRequestException(`A save holds at most ${FEATURE_CHANGE_SET_CAP} changes.`);
    }
    const seen = new Set<string>();
    for (const c of dto.changes) {
      if (seen.has(c.key)) {
        throw new BadRequestException(`"${c.key}" appears twice in this save.`);
      }
      seen.add(c.key);
      if (!isRegisteredFeatureKey(c.key)) {
        throw new BadRequestException({
          statusCode: 400,
          code: API_ERROR_CODES.FEATURE_KEY_UNKNOWN,
          message: `"${c.key}" is not a registered feature key.`,
        });
      }
      if (c.action === "CLEAR") continue;
      if (featureDefByKey(c.key)?.grant.override === false) {
        throw new ConflictException({
          statusCode: 409,
          code: API_ERROR_CODES.FEATURE_NOT_OVERRIDABLE,
          key: c.key,
          message: `An override can't change "${c.key}", so nothing was saved.`,
        });
      }
      if (c.expiresAt && new Date(c.expiresAt).getTime() <= Date.now()) {
        throw new BadRequestException({
          statusCode: 400,
          code: API_ERROR_CODES.EXPIRES_AT_MUST_BE_FUTURE,
          key: c.key,
          message: "expiresAt must be in the future.",
        });
      }
    }
    await this.assertGrantsHaveAnEndChoice(tenantId, dto);
    await this.assertNoDenyOnBilledExtra(tenantId, dto);
    // `requires` is counted across the set: granting a feature and the one it needs in one save is fine.
    const grants = dto.changes.filter((c) => c.action === "GRANT");
    if (grants.some((c) => featureDefByKey(c.key)?.requires)) {
      const resolved = await this.authority.resolveAll(tenantId);
      if (resolved) {
        const have = new Set(
          [...resolved.byKey.entries()].filter(([, v]) => v.strict).map(([k]) => k),
        );
        for (const c of dto.changes) {
          if (c.action === "GRANT") have.add(c.key);
          else if (c.action === "DENY") have.delete(c.key);
        }
        for (const c of grants) {
          const def = featureDefByKey(c.key);
          if (!def?.requires) continue;
          const status = checkFeatureRequires(def.requires, have);
          if (!status.satisfied) {
            throw new BadRequestException({
              statusCode: 400,
              code: API_ERROR_CODES.FEATURE_REQUIRES_UNMET,
              key: c.key,
              missing: describeUnmetFeatureRequirement(status),
              message: `"${c.key}" depends on ${describeUnmetFeatureRequirement(status)}, which this save does not turn on, so nothing was saved.`,
            });
          }
        }
      }
    }
  }

  /** What `planGivesFor` says about each key (the ONE rule for "the plan has it"); a plan that cannot be read has none. */
  private async planHolds(tenantId: string): Promise<(key: string) => boolean> {
    const resolved = this.planCatalog ? await this.authority.resolveAll(tenantId) : null;
    if (!this.planCatalog || !resolved) return () => false;
    const facts = await loadRowCatalogFacts(
      this.planCatalog,
      resolved.planKey,
      resolved.catalogVersionId,
    );
    return (key) => {
      const def = featureDefByKey(key);
      return def ? planGivesFor(def, facts)?.on === true : false;
    };
  }

  /**
   * W-1954 A1c (owner 02:00Z, "Yes, with an end date"): a GRANT on a key the plan lacks is a free paid feature, so the
   * change must say how it ends: a date, or `expiresAt: null` for no end. Absent is refused, naming the key.
   */
  private async assertGrantsHaveAnEndChoice(tenantId: string, dto: ApplyFeatureChangesDto) {
    const open = dto.changes.filter((c) => c.action === "GRANT" && c.expiresAt === undefined);
    if (open.length === 0) return;
    const planHas = await this.planHolds(tenantId);
    const missing = open.find((c) => !planHas(c.key));
    if (missing) {
      throw new BadRequestException({
        statusCode: 400,
        code: API_ERROR_CODES.END_DATE_REQUIRED,
        key: missing.key,
        message: `"${missing.key}" is not in this business's plan, so giving it free needs an end date or an explicit "no end date". Nothing was saved.`,
      });
    }
  }

  /**
   * W-1954 A1c: a DENY never stops a charge (FG-1 WP4), so turning off a feature a charged extra serves is refused
   * until the extra is ended. The answer is `FeaturePreviewService`'s `stillBilled`, the one "which keys does a row bill".
   */
  private async assertNoDenyOnBilledExtra(tenantId: string, dto: ApplyFeatureChangesDto) {
    const denies = dto.changes.filter((c) => c.action === "DENY");
    if (denies.length === 0) return;
    // Never skip this check silently: without the preview service a DENY on a billed extra could not be refused.
    if (!this.previewer) throw new Error("FeaturePreviewService is not provided");
    const { stillBilled } = await this.previewer.preview(tenantId, {
      overrides: denies.map((c) => ({
        featureKey: c.key,
        effect: "DENY" as const,
        kind: c.kind,
        reason: dto.reason,
        expiresAt: c.expiresAt ?? null,
      })),
    });
    const key = stillBilled?.[0];
    if (key) {
      throw refuse(
        API_ERROR_CODES.EXTRA_STILL_BILLED,
        `"${key}" is served by an extra the business pays for, so turning it off would not stop the charge. Nothing was saved.`,
        { key },
      );
    }
  }

  /**
   * W-1954 A1c (Q5): "if it changes the bill or takes something away, you tick". A feature change set moves no price
   * (a DENY on a charged extra is refused above), so the tick is for a free grant of what the plan lacks, or for a loss:
   * a DENY of a feature the business is served, or a cleared free grant nothing else still serves. `typed` is a plan move's.
   */
  async confirmFor(
    tenantId: string,
    dto: ApplyFeatureChangesDto,
    rows: FeatureChangePreviewRow[],
  ): Promise<{ confirm: FeatureChangeConfirm; lost: FeatureChangeLost[] }> {
    const [resolved, planHas, inputs] = await Promise.all([
      this.authority.resolveAll(tenantId),
      this.planHolds(tenantId),
      this.readInputs(tenantId, this.prisma),
    ]);
    const lost: FeatureChangeLost[] = [];
    let freeGrant = false;
    rows.forEach((row, i) => {
      const c = dto.changes[i];
      const now = resolved?.byKey.get(c.key);
      if (c.action === "GRANT") {
        if (!row.unchanged && !planHas(c.key)) freeGrant = true;
      } else if (c.action === "DENY") {
        if (now?.effective) lost.push({ key: c.key, why: "denied" });
      } else if (row.before?.effect === "GRANT") {
        // CLEAR: the business keeps the feature only if its plan, a charged extra or a held add-on row still serves it.
        const held = inputs.addonRows.some((a) => a.active && a.addonKey === c.key);
        if (!planHas(c.key) && !now?.charged && !held)
          lost.push({ key: c.key, why: "grant_removed" });
      }
    });
    return { confirm: lost.length > 0 || freeGrant ? "tick" : "none", lost };
  }

  private async liveRows(
    db: Prisma.TransactionClient | PrismaService,
    tenantId: string,
    key: string,
  ) {
    return db.tenantFeatureOverride.findMany({
      where: { tenantId, featureKey: key, revokedAt: null },
      orderBy: { createdAt: "asc" },
    });
  }

  private sameAsLive(
    live:
      | { effect: FeatureOverrideEffect; kind: FeatureOverrideKind; expiresAt: Date | null }
      | undefined,
    c: FeatureChangeDto,
  ): boolean {
    if (!live || c.action === "CLEAR") return false;
    const wantExpires = c.expiresAt ? new Date(c.expiresAt).getTime() : null;
    return (
      live.effect === c.action &&
      live.kind === (c.kind ?? "COMP") &&
      (live.expiresAt ? live.expiresAt.getTime() : null) === wantExpires
    );
  }

  async previewRow(
    tenantId: string,
    dto: ApplyFeatureChangesDto,
    c: FeatureChangeDto,
  ): Promise<FeatureChangePreviewRow> {
    const open = await this.liveRows(this.prisma, tenantId, c.key);
    const live = open.find((r) => isLiveOverride(r, Date.now()));
    return {
      type: "override",
      key: c.key,
      action: c.action,
      before: live ? snap(live) : null,
      after:
        c.action === "CLEAR"
          ? null
          : { effect: c.action, kind: c.kind ?? "COMP", expiresAt: c.expiresAt ?? null },
      unchanged: c.action === "CLEAR" ? !live : this.sameAsLive(live, c),
    };
  }

  /** One change of a save, inside its transaction. Null = nothing to do for this key. */
  async applyOne(
    tx: Prisma.TransactionClient,
    tenantId: string,
    actorId: string,
    dto: ApplyFeatureChangesDto,
    c: FeatureChangeDto,
  ): Promise<FeatureChangeRecord | null> {
    const open = await this.liveRows(tx, tenantId, c.key);
    // SA-1133: an ended row is not "before" (it no longer applies); it is still swept so the one-open-row index stays free.
    const live = open.filter((r) => isLiveOverride(r, Date.now()));
    if (c.action === "CLEAR") {
      if (live.length === 0) return null; // nothing to clear
      const revoked: OverrideSnapshot[] = [];
      for (const row of open) {
        revoked.push(snap(row));
        await this.overrides.revoke(tenantId, row.id, tx);
      }
      return {
        type: "override",
        key: c.key,
        before: snap(live[0]),
        after: null,
        createdIds: [],
        revokedIds: revoked.map((r) => r.id),
        revoked,
      };
    }
    if (this.sameAsLive(live[0], c)) return null; // already exactly this
    const revoked: OverrideSnapshot[] = [];
    for (const row of open) {
      revoked.push(snap(row));
      await this.overrides.revoke(tenantId, row.id, tx);
    }
    const created = await this.overrides.create(
      {
        tenantId,
        featureKey: c.key,
        effect: c.action,
        kind: c.kind,
        reason: dto.reason,
        expiresAt: c.expiresAt ? new Date(c.expiresAt) : null,
        createdById: actorId,
      },
      tx,
    );
    return {
      type: "override",
      key: c.key,
      before: live[0] ? snap(live[0]) : null,
      after: snap(created),
      createdIds: [created.id],
      revokedIds: revoked.map((r) => r.id),
      revoked,
    };
  }

  /** Put one saved change back, inside the undo transaction. */
  async undoOne(
    tx: Prisma.TransactionClient,
    tenantId: string,
    actorId: string,
    c: FeatureChangeRecord,
    inputs: { rows: { id: string; revokedAt: Date | null }[] },
    skippedExpired: SkippedExpired[],
  ): Promise<FeatureChangeRecord> {
    // Only a row that is still open: one the expiry job already closed keeps its own revoke time (SA-1133).
    const revokedNow = c.createdIds.filter((id) =>
      inputs.rows.some((r) => r.id === id && r.revokedAt == null),
    );
    for (const id of revokedNow) await this.overrides.revoke(tenantId, id, tx);
    const recreated: OverrideSnapshot[] = [];
    for (const old of c.revoked) {
      // An earlier override whose end date has passed since the save is already gone; putting it back would be
      // refused (an end date must be in the future), so the set could never be undone. Skip it and say so.
      if (
        !isLiveOverride({ expiresAt: old.expiresAt ? new Date(old.expiresAt) : null }, Date.now())
      ) {
        skippedExpired.push({ key: c.key, id: old.id, expiresAt: old.expiresAt });
        continue;
      }
      const row = await this.overrides.create(
        {
          tenantId,
          featureKey: c.key,
          effect: old.effect,
          kind: old.kind,
          reason: old.reason,
          expiresAt: old.expiresAt ? new Date(old.expiresAt) : null,
          createdById: actorId,
        },
        tx,
      );
      recreated.push(snap(row));
    }
    return {
      type: "override",
      key: c.key,
      before: c.after,
      after: recreated[0] ?? null,
      createdIds: recreated.map((r) => r.id),
      revokedIds: revokedNow,
      revoked: [],
    };
  }
}
