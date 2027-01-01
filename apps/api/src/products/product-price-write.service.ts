import { BadRequestException, ConflictException, Injectable, Optional } from "@nestjs/common";
import {
  PricingRulesNotReadyError,
  applyCellPatches,
  authorityLevelOfRef,
  canonicalUnitRef,
  ladderPrice,
  materializePack,
  planCellEdit,
  priceAuthority,
  resolveFamilyCellEdits,
  priceSource,
  rowOf,
  roundMoney,
  validateSetPrice,
  type CellPatch,
  type PriceTier,
} from "@routeflow/pricing";
import type {
  CustomerPriceConflict,
  CustomerPriceMove,
  PriceCellPatch,
  SavePricesRequest,
  SavePricesResponse,
  SkippedCustomerCell,
  UndoPricesRequest,
  UndoSkipCell,
} from "@routeflow/types";
import { AUDIT_ACTIONS } from "../audit/audit-actions.constant";
import { API_ERROR_CODES } from "../common/api-error-codes";
import {
  STOCK_TX_OPTIONS,
  lockProductsForStock,
  setStockLockTimeout,
} from "../common/product-locks";
import { FeatureConfigService } from "../billing/feature-config.service";
import {
  familyOwnerIdOf,
  familyPriceAuthorityError,
  readFamilyPriceMode,
  recipeFamilyIdOf,
} from "./family-price";
import { priceActor, priceDiff, unitPriceKey, writeCustomerCellLines } from "./price-audit";
import { priceWriteReplay } from "./product-price-replay";
import { assertOrderUnitSwitchAllowed, pricingRulesNotReady } from "../common/pricing-rules-ready";
import { PrismaService } from "../prisma/prisma.service";
import { lockProductPack } from "../units/tenant-units-lock";
import {
  PIECE_NOT_SOLD,
  ProductPriceGridService,
  baseBackingUnit,
  type PriceModel,
} from "./product-price-grid.service";
import { firstPrice } from "./product-price-right";
import { ProductUnitsService } from "./product-units.service";

type Tx = any;

const STALE_MESSAGE =
  "These prices changed since you opened them. Reload to see the latest, then try again.";
const SKIP_NOT_REPORTED = "Only a customer price listed as changed can be skipped when undoing.";
const UNDO_UNAVAILABLE_MESSAGE = "That change can no longer be undone.";

const cellKey = (c: { ref: string; tier: number }) => `${c.ref}|${c.tier}`;
const sameMoney = (a: number | null, b: number | null) =>
  (a == null ? null : roundMoney(a)) === (b == null ? null : roundMoney(b));

/** The standard, tier and typed unit prices a write moved, for its History line. */
function priceHistory(before: PriceModel, after: PriceModel) {
  const out = priceDiff(before.product, after.product) ?? { before: {}, after: {} };
  for (const row of after.view.rows) {
    if (row.ref === "pack") continue;
    const old = before.view.rows.find((r) => r.ref === row.ref);
    row.set.forEach((value, i) => {
      const from = old?.set[i] ?? null;
      if (sameMoney(from, value)) return;
      const key = unitPriceKey(row.label, i + 1);
      out.before[key] = from;
      out.after[key] = value ?? null;
    });
  }
  return out;
}

/**
 * The saved row's `history`: it is this save's Activity line. One customer price and nothing else is told in full on it
 * (no second row); otherwise the customer prices are counted and each keeps its own History row.
 */
function rowHistory(before: PriceModel, after: PriceModel, writes: readonly WriteMove[]) {
  const prices = priceHistory(before, after);
  if (writes.length === 0) return prices;
  const [only] = writes;
  if (writes.length === 1 && Object.keys(prices.after).length === 0) {
    return {
      before: { price: only.from },
      after: { price: only.to, unit: rowOf(before.view, only.ref).label },
      customerId: only.customerId,
    };
  }
  return { before: prices.before, after: { ...prices.after, customerPrices: writes.length } };
}

/**
 * Units v2 price writes (SA-796 R-1, SA-799 b): POST products/:productId/prices and .../prices/undo.
 *
 * ONE transaction per call: lock the Product row, re-read the grid model under the lock, compare the client's
 * revision AND price-state token (R-1's value compare-and-set: legacy writers skip the revision bump), re-plan the
 * patches and keeps from the fresh view with the pricing core (a client's follower values are never trusted), write the
 * pack columns through `materializePack` and the unit rows, move customer cells under their own row locks and
 * per-cell value compare-and-set, bump `priceRevision` once in the same UPDATE as the pack columns, and write ONE audit
 * row that stores the inverse. Any mismatch is a 409 LADDER_REVISION_STALE with nothing written. No money math lives
 * here: every price is a core result or a `roundMoney`ed input.
 */
@Injectable()
export class ProductPriceWriteService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly grid: ProductPriceGridService,
    private readonly units: ProductUnitsService,
    @Optional() private readonly featureConfig?: FeatureConfigService,
  ) {}

  save(
    productId: string,
    dto: SavePricesRequest,
    actorId: string | null,
  ): Promise<SavePricesResponse> {
    return this.locked(productId, async (tx, read, tenantId, pieceSellable) => {
      await this.assertNotGoverned(tx, read, tenantId, [
        ...dto.patches.map((p) => p.ref),
        ...(dto.keeps ?? []).map((k) => k.ref),
      ]);
      if (!this.isFresh(read, dto.expectedRevision, dto.expectedPriceState)) {
        // SA-845: a would-be 409 that is this actor's own save, re-sent after a lost reply, is that save.
        const replayed = await this.replayedSave(tx, read, productId, tenantId, dto, actorId);
        if (replayed) return replayed;
        throw this.stale(read);
      }
      if (dto.orderUnit != null && dto.orderUnit !== read.view.anchor) {
        assertOrderUnitSwitchAllowed();
      }

      // SA-1082: the first price on the piece level creates its unit, in this transaction, under this lock. A refusal
      // anywhere below rolls the unit back with the rest.
      const createdUnitId =
        pieceSellable && this.pricesUnbackedBase(read, dto)
          ? await this.createBaseUnit(tx, read, productId, actorId)
          : null;
      const m = createdUnitId ? await this.grid.read(tx, productId, { pieceSellable }) : read;

      const cells = this.planCells(m, dto);
      const moves = await this.checkMoves(tx, m, productId, tenantId, dto.customerMoves ?? []);
      const { inverse } = await this.apply(tx, m, productId, cells, moves);

      const request = this.storedRequest(m, dto);
      const undo = { patches: inverse.patches, customerMoves: moves.inverse };
      const fresh = await this.grid.read(tx, productId, { pieceSellable });
      const history = rowHistory(m, fresh, moves.writes);
      const by = priceActor(actorId);
      const audit = await tx.auditLog.create({
        data: {
          userId: by.userId,
          impersonatedBy: by.impersonatedBy,
          action: AUDIT_ACTIONS.PRODUCT_PRICES_SAVED,
          entityType: "Product",
          entityId: productId,
          meta: {
            request,
            undo,
            revisionBefore: read.revision,
            revisionAfter: read.revision + 1,
            actor: actorId,
            // SA-845: the live states around this write, so a retry can prove nothing was written since.
            priceStateBefore: read.priceState,
            priceStateAfter: fresh.priceState,
            history,
            ...(createdUnitId ? { createdUnitId } : {}),
          },
        },
        select: { id: true },
      });
      if (!("customerId" in history))
        await this.writeCellLines(tx, m, productId, tenantId, moves.writes, actorId);
      return { revision: fresh.revision, auditId: audit.id, undo, grid: fresh.grid };
    });
  }

  undo(
    productId: string,
    dto: UndoPricesRequest,
    actorId: string | null,
  ): Promise<SavePricesResponse> {
    return this.locked(productId, async (tx, m, tenantId, pieceSellable) => {
      const saved = await tx.auditLog.findFirst({
        where: {
          id: dto.auditId,
          tenantId,
          entityType: "Product",
          entityId: productId,
          action: AUDIT_ACTIONS.PRODUCT_PRICES_SAVED,
        },
        select: { id: true, meta: true },
      });
      const savedMeta = saved?.meta as {
        undo?: { patches?: PriceCellPatch[]; customerMoves?: CustomerPriceMove[] };
        createdUnitId?: string;
      } | null;
      const stored = savedMeta?.undo;
      if (!saved || !stored) throw this.undoUnavailable();
      await this.assertNotGoverned(
        tx,
        m,
        tenantId,
        (stored.patches ?? []).map((p) => p.ref),
      );
      const already = await tx.auditLog.findFirst({
        where: {
          tenantId,
          entityType: "Product",
          entityId: productId,
          action: AUDIT_ACTIONS.PRODUCT_PRICES_UNDONE,
          meta: { path: ["undoes"], equals: dto.auditId },
        },
        select: { id: true, meta: true },
      });
      if (already) {
        // SA-845: this actor's own undo, re-sent after a lost reply, is that undo.
        const replay = priceWriteReplay({
          stored: already.meta,
          actorId,
          expectedRevision: dto.expectedRevision,
          request: { skip: dto.skip ?? [] },
          live: { revision: m.revision, priceState: m.priceState },
        });
        if (!replay) throw this.undoUnavailable();
        const skipped = (already.meta as { skipped?: SkippedCustomerCell[] }).skipped ?? [];
        return {
          revision: m.revision,
          auditId: already.id,
          grid: m.grid,
          ...(skipped.length > 0 ? { skipped } : {}),
          replayed: true,
        };
      }
      this.assertFresh(m, dto.expectedRevision, dto.expectedPriceState);

      const patches = (stored.patches ?? []).map((p) => ({
        ref: canonicalUnitRef(m.units, p.ref),
        tier: p.tier as PriceTier,
        to: p.to == null ? null : roundMoney(p.to),
      }));
      // A unit deleted since the save: its cells cannot be put back.
      const baseGone = !baseBackingUnit(m.units, m.view);
      if (
        patches.some(
          (p) =>
            !m.view.rows.some((r) => r.ref === p.ref) ||
            (p.ref === "base" && baseGone && p.to != null),
        )
      )
        throw this.undoUnavailable();
      // Strict: if ANY customer cell the inverse would restore changed since the save, the whole undo is refused
      // (409 with `conflicts`), never partly applied.
      const moves = await this.checkMoves(
        tx,
        m,
        productId,
        tenantId,
        stored.customerMoves ?? [],
        false,
        dto.skip ?? [],
      );
      await this.apply(tx, m, productId, patches, moves);
      // SA-1082: the save created this unit, so its undo takes it back unless something else now rests on it.
      const removedUnitId =
        savedMeta?.createdUnitId &&
        (await this.units.removeCreatedUnitIfUnused(tx, productId, savedMeta.createdUnitId))
          ? savedMeta.createdUnitId
          : null;

      const fresh = await this.grid.read(tx, productId, { pieceSellable });
      const history = rowHistory(m, fresh, moves.writes);
      const by = priceActor(actorId);
      const audit = await tx.auditLog.create({
        data: {
          userId: by.userId,
          impersonatedBy: by.impersonatedBy,
          action: AUDIT_ACTIONS.PRODUCT_PRICES_UNDONE,
          entityType: "Product",
          entityId: productId,
          meta: {
            undoes: dto.auditId,
            skipped: moves.skipped,
            revisionBefore: m.revision,
            revisionAfter: m.revision + 1,
            actor: actorId,
            // SA-845: what a re-sent undo must match.
            request: { skip: dto.skip ?? [] },
            priceStateAfter: fresh.priceState,
            history,
            ...(removedUnitId ? { removedUnitId } : {}),
          },
        },
        select: { id: true },
      });
      if (!("customerId" in history))
        await this.writeCellLines(tx, m, productId, tenantId, moves.writes, actorId);
      return {
        revision: fresh.revision,
        auditId: audit.id,
        grid: fresh.grid,
        ...(moves.skipped.length > 0 ? { skipped: moves.skipped } : {}),
      };
    });
  }

  private async writeCellLines(
    tx: Tx,
    m: PriceModel,
    productId: string,
    tenantId: string,
    writes: readonly WriteMove[],
    actorId: string | null,
  ): Promise<void> {
    if (writes.length === 0) return;
    const moves = writes.map((w) => ({ ...w, unit: rowOf(m.view, w.ref).label }));
    await writeCustomerCellLines(tx, tenantId, productId, moves, priceActor(actorId));
  }

  // ─── planning ───────────────────────────────────────────────────────────────

  /** Does this save put a price on a piece level no ProductUnit backs? A blank box there asks for nothing. */
  private pricesUnbackedBase(m: PriceModel, dto: SavePricesRequest): boolean {
    if (!m.view.rows.some((r) => r.ref === "base") || baseBackingUnit(m.units, m.view)) {
      return false;
    }
    const isBase = (ref: string) => canonicalUnitRef(m.units, ref) === "base";
    return (
      dto.patches.some((p) => isBase(p.ref) && p.to != null) ||
      (dto.keeps ?? []).some((k) => isBase(k.ref)) ||
      (dto.customerMoves ?? []).some((mv) => isBase(mv.ref) && mv.to != null)
    );
  }

  /** Through ProductUnitsService's own create, so the new level passes every level rule. */
  private async createBaseUnit(
    tx: Tx,
    m: PriceModel,
    productId: string,
    actorId: string | null,
  ): Promise<string> {
    const { label } = rowOf(m.view, "base");
    const unit = await this.units.createInTransaction(
      tx,
      productId,
      { label, factorToBase: 1 },
      actorId,
    );
    return unit.id;
  }

  /** Patches then keeps, re-planned on the fresh view by the core. Throws 400 PRICE_EDIT_INVALID with every refusal. */
  private planCells(m: PriceModel, dto: SavePricesRequest): CellPatch[] {
    // SA-809: every ref is the level's ref before anything reads it (a client may still send the factor-1 row's id).
    const level = (ref: string) => canonicalUnitRef(m.units, ref);
    const keeps = (dto.keeps ?? []).map((k) => ({ ...k, ref: level(k.ref) }));
    const patches = this.withFamilyEdits(
      m,
      dto.patches.map((p) => ({ ...p, ref: level(p.ref) })),
    );
    const customerMoves = dto.customerMoves ?? [];
    if (patches.length === 0 && keeps.length === 0 && customerMoves.length === 0) {
      throw this.invalid(["There is nothing to save."]);
    }
    const problems: string[] = [];
    const seen = new Set<string>();
    for (const c of [...patches, ...keeps]) {
      if (seen.has(cellKey(c))) problems.push("A price is listed twice in this change.");
      seen.add(cellKey(c));
    }

    // A price still on an unbacked piece level here means the business can't sell by a unit (`save` created the row
    // otherwise), so it is refused before anything is planned. A blank box there has nothing to do. When a factor-1 row
    // backs the level, "base" is that row's cell and plans like any other.
    const unbackedBase = m.view.rows.find(
      (r) => r.ref === "base" && !baseBackingUnit(m.units, m.view),
    );
    if (unbackedBase && this.pricesUnbackedBase(m, { ...dto, customerMoves: [] })) {
      problems.push(PIECE_NOT_SOLD);
    }

    let view = m.view;
    const out: CellPatch[] = [];
    for (const p of patches) {
      if (p.ref === "base" && unbackedBase) continue;
      const plan = planCellEdit(view, p.ref, p.tier as PriceTier, p.to, m.rules);
      if (plan.problems.length > 0) {
        problems.push(...plan.problems);
        continue;
      }
      view = plan.view;
      out.push(...plan.patches);
    }
    for (const k of keeps) {
      if (k.ref === "base" && unbackedBase) continue;
      const row = m.view.rows.find((r) => r.ref === k.ref);
      if (!row) {
        problems.push("That unit is not on this product.");
        continue;
      }
      // Already a set price: nothing to keep. The value a Keep pins is the fresh view's, never the client's.
      if (priceSource(rowOf(m.view, k.ref), k.tier as PriceTier) === "set") continue;
      const shown = ladderPrice(m.view, k.ref, k.tier as PriceTier, m.rules);
      if (!sameMoney(shown, k.value)) {
        problems.push(`${row.label}: that price is not what it shows now.`);
        continue;
      }
      const plan = planCellEdit(view, k.ref, k.tier as PriceTier, shown, m.rules);
      if (plan.problems.length > 0) {
        problems.push(...plan.problems);
        continue;
      }
      view = plan.view;
      out.push(...plan.patches);
    }
    if (problems.length > 0) throw this.invalid([...new Set(problems)]);
    if (unbackedBase && out.length === 0 && customerMoves.length === 0) {
      throw this.invalid(["There is nothing to save."]);
    }
    return out;
  }

  /**
   * SA-1082 rulings 6 and 7, on a variant's pack row: a blank box takes the family's number while Retail follows it, and
   * a Retail typed away from the family's takes the tiers still at its value with it. They run through the same plan and
   * undo as a typed cell. Anything left blank goes on to the ladder's own rules.
   */
  private withFamilyEdits(
    m: PriceModel,
    patches: readonly SavePricesRequest["patches"][number][],
  ): SavePricesRequest["patches"][number][] {
    const pack = patches.filter((p) => p.ref === "pack");
    if (!m.familyCells || pack.length === 0) return [...patches];
    const checked = pack.map((p) => ({ tier: p.tier, typed: validateSetPrice(p.to) }));
    // A price the ladder would refuse keeps its own sentence: nothing here decides over it.
    if (checked.some((c) => !c.typed.ok)) return [...patches];
    const edits = checked.map((c) => ({ tier: c.tier, to: c.typed.ok ? c.typed.value : null }));
    return [
      ...patches.filter((p) => p.ref !== "pack"),
      ...resolveFamilyCellEdits(m.familyCells, edits).map(
        (e) => ({ ...e, ref: "pack" }) as SavePricesRequest["patches"][number],
      ),
    ];
  }

  /**
   * Validates the customer cells, locks their rows (ordered) and applies the value compare-and-set: every cell whose
   * row no longer holds `from` is a conflict, and any conflict is a 409 LADDER_REVISION_STALE listing them all.
   */
  private async checkMoves(
    tx: Tx,
    m: PriceModel,
    productId: string,
    tenantId: string,
    raw: readonly CustomerPriceMove[],
    requireLiveCustomers = true,
    skip: readonly UndoSkipCell[] = [],
  ) {
    const problems: string[] = [];
    const seen = new Set<string>();
    const level = (ref: string) => canonicalUnitRef(m.units, ref);
    const unbackedBase = m.view.rows.find(
      (r) => r.ref === "base" && !baseBackingUnit(m.units, m.view),
    );
    const wanted = raw.map((mv) => ({
      customerId: mv.customerId,
      ref: level(mv.ref),
      tier: mv.tier,
      from: mv.from == null ? null : roundMoney(mv.from),
      to: mv.to == null ? null : roundMoney(mv.to),
    }));
    // A duplicate is worded after the live-customer lookup below, so it can name the customer (never the row id).
    const duplicates: { customerId: string; unit: string }[] = [];
    for (const mv of wanted) {
      const key = `${mv.customerId}|${mv.ref}`;
      const unitRow = m.view.rows.find((r) => r.ref === mv.ref);
      if (seen.has(key))
        duplicates.push({ customerId: mv.customerId, unit: unitRow?.label ?? "a unit" });
      seen.add(key);
      if (!unitRow) problems.push("That unit is not on this product.");
      else if (mv.ref === "base" && unbackedBase && mv.to != null) problems.push(PIECE_NOT_SOLD);
      if (mv.from == null && mv.to == null)
        problems.push("A customer price change needs a new price.");
      if ((mv.from != null && mv.from <= 0) || (mv.to != null && !validateSetPrice(mv.to).ok)) {
        problems.push("A customer price must be above $0.00.");
      }
    }
    const ids = [...new Set(wanted.map((mv) => mv.customerId))].sort();
    if (ids.length === 0) {
      if (skip.length > 0) throw this.invalid([SKIP_NOT_REPORTED]);
      return {
        writes: [] as WriteMove[],
        inverse: [] as CustomerPriceMove[],
        skipped: [] as SkippedCustomerCell[],
      };
    }

    // A save may only target a live customer (not outside the tenant, not soft-deleted). An Undo restores cells the
    // save wrote when the customer was live; a customer gone since shows up as a conflict below instead.
    const names = new Map<string, string>();
    if (requireLiveCustomers) {
      const found: { id: string; displayName: string | null; businessName: string }[] =
        await tx.customer.findMany({
          where: { id: { in: ids }, deletedAt: null },
          select: { id: true, displayName: true, businessName: true },
        });
      if (found.length !== ids.length) problems.push("A customer on this change was not found.");
      for (const c of found) names.set(c.id, c.displayName?.trim() || c.businessName);
    }
    for (const d of duplicates) {
      problems.push(
        `The customer price for ${names.get(d.customerId) ?? "a customer"} on ${d.unit} is listed twice in this change.`,
      );
    }
    if (problems.length > 0) throw this.invalid([...new Set(problems)]);

    await tx.$executeRaw`SELECT id FROM "CustomerUnitPrice" WHERE "productId" = ${productId} AND "tenantId" = ${tenantId} AND "customerId" = ANY(${ids}::text[]) ORDER BY "customerId", "unitRef" FOR UPDATE`;
    const rows: { id: string; customerId: string; unitRef: string; price: unknown }[] =
      await tx.customerUnitPrice.findMany({
        where: { productId, customerId: { in: ids } },
        select: { id: true, customerId: true, unitRef: true, price: true },
      });
    // A cell stored before SA-809 may carry the factor-1 row's id: it is the level's "base" cell (an exact "base" row wins).
    const byKey = new Map<string, (typeof rows)[number]>();
    for (const r of rows) {
      const key = `${r.customerId}|${level(r.unitRef)}`;
      if (!byKey.has(key) || r.unitRef === level(r.unitRef)) byKey.set(key, r);
    }

    const writes: WriteMove[] = [];
    const inverse: CustomerPriceMove[] = [];
    const conflicts: CustomerPriceConflict[] = [];
    const skipped: SkippedCustomerCell[] = [];
    const skipByKey = new Map<string, UndoSkipCell>();
    for (const k of skip) {
      const key = `${k.customerId}|${level(k.ref)}`;
      if (skipByKey.has(key)) throw this.invalid(["A skipped customer price is listed twice."]);
      skipByKey.set(key, { ...k, ref: level(k.ref) });
    }
    const reported = new Set<string>();
    for (const mv of wanted) {
      const row = byKey.get(`${mv.customerId}|${mv.ref}`);
      const current = row ? roundMoney(Number(row.price)) : null;
      if (current !== mv.from) {
        const key = `${mv.customerId}|${mv.ref}`;
        reported.add(key);
        const asked = skipByKey.get(key);
        // A skip is a compare-and-set on what the preview showed: still that value -> left as it is.
        if (asked && (asked.seen == null ? null : roundMoney(asked.seen)) === current) {
          skipped.push({ customerId: mv.customerId, ref: mv.ref, tier: mv.tier, current });
          continue;
        }
        conflicts.push({
          customerId: mv.customerId,
          ref: mv.ref,
          tier: mv.tier,
          expected: mv.from,
          current,
        });
        continue;
      }
      if (mv.from === mv.to) continue; // no change
      writes.push({ ...mv, rowId: row?.id ?? null });
      inverse.push({
        customerId: mv.customerId,
        ref: mv.ref,
        tier: mv.tier,
        from: mv.to,
        to: mv.from,
      });
    }
    // Only a customer cell that is in conflict can be skipped. A skip for a cell this undo does not restore at all is a
    // malformed request (400), whatever else is stale. A skip for a restored cell that is NOT in conflict now (it changed
    // back to the expected value after the preview) is stale, not malformed: 409, re-preview.
    const restored = new Set(wanted.map((mv) => `${mv.customerId}|${mv.ref}`));
    const absent = [...skipByKey.keys()].filter((key) => !restored.has(key));
    if (absent.length > 0) throw this.invalid([SKIP_NOT_REPORTED]);
    if ([...skipByKey.keys()].some((key) => !reported.has(key))) throw this.stale(m);
    if (conflicts.length > 0) throw this.stale(m, conflicts);
    return { writes, inverse, skipped };
  }

  // ─── writing ────────────────────────────────────────────────────────────────

  /** The pack columns (with the one revision bump), the changed unit rows, the customer cells. Returns the inverse patches. */
  private async apply(
    tx: Tx,
    m: PriceModel,
    productId: string,
    patches: readonly CellPatch[],
    moves: { writes: WriteMove[] },
  ) {
    const applied = applyCellPatches(m.view, patches);
    let pack;
    try {
      pack = materializePack(applied.view, m.rules);
    } catch (e) {
      if (e instanceof PricingRulesNotReadyError) throw pricingRulesNotReady();
      throw e;
    }
    await tx.product.update({
      where: { id: productId },
      data: {
        pricePerUnit: roundMoney(pack.pricePerUnit),
        priceTier2: roundMoney(pack.priceTier2),
        priceTier3: roundMoney(pack.priceTier3),
        priceTier4: roundMoney(pack.priceTier4),
        priceTier5: roundMoney(pack.priceTier5),
        packAuto: pack.packAuto,
        priceRevision: { increment: 1 },
        detailsIncomplete: firstPrice(m.product, pack).detailsIncomplete,
        portalVisible: firstPrice(m.product, pack).portalVisible,
      },
    });

    for (const row of applied.view.rows) {
      if (row.ref === "pack") continue;
      const before = m.view.rows.find((r) => r.ref === row.ref);
      if (!before || before.set.every((v, i) => sameMoney(v, row.set[i]))) continue;
      const data = {
        price: money(row.set[0]),
        priceTier2: money(row.set[1]),
        priceTier3: money(row.set[2]),
        priceTier4: money(row.set[3]),
        priceTier5: money(row.set[4]),
      };
      // "base" is a level ref; the row it prices is the factor-1 ProductUnit that backs it. `save` created that row, or
      // planning refused the price.
      let unitId = row.ref;
      if (row.ref === "base") {
        const backing = baseBackingUnit(m.units, m.view);
        if (!backing) throw this.invalid([PIECE_NOT_SOLD]);
        unitId = backing.id;
      }
      await tx.productUnit.update({ where: { id: unitId }, data });
    }

    for (const w of moves.writes) {
      if (w.to == null) await tx.customerUnitPrice.deleteMany({ where: { id: w.rowId } });
      else if (w.rowId)
        await tx.customerUnitPrice.update({
          where: { id: w.rowId },
          data: { price: w.to, unitRef: w.ref },
        });
      else {
        await tx.customerUnitPrice.create({
          data: { customerId: w.customerId, productId, unitRef: w.ref, price: w.to },
        });
      }
    }

    const inversePatches: PriceCellPatch[] = applied.undo.map((p) => ({
      ref: p.ref,
      tier: p.tier,
      to: p.to,
    }));
    return { inverse: { patches: inversePatches } };
  }

  // ─── plumbing ───────────────────────────────────────────────────────────────

  private async locked<T>(
    productId: string,
    fn: (tx: Tx, m: PriceModel, tenantId: string, pieceSellable: boolean) => Promise<T>,
  ): Promise<T> {
    const tenantId = this.prisma.getTenantId();
    if (!tenantId) throw new BadRequestException("Select a tenant before editing prices.");
    const pieceSellable = await this.grid.pieceSellable();
    let current: PriceModel | undefined;
    try {
      return await this.prisma.tenantTransaction(async (tx) => {
        // The same locks as ProductUnitsService.locked, taken FIRST (SA-1045's house order: tenant units shared, this
        // product's lock, then the row), so this write can create a unit and a unit add / edit / delete is serialised
        // with it. `lockProductPack` bounds its own wait and resets the timeout, so the stock timeout is set after it.
        await lockProductPack(tx, tenantId, productId);
        await setStockLockTimeout(tx);
        await lockProductsForStock(tx, tenantId, [productId], { forUpdate: true });
        current = await this.grid.read(tx, productId, { pieceSellable });
        return fn(tx, current, tenantId, pieceSellable);
      }, STOCK_TX_OPTIONS);
    } catch (e) {
      // P2002: a customer cell inserted by someone else between our lock and our insert. P2025: a row we meant to
      // update is gone (a unit or customer cell deleted by a writer outside the locks). Both mean "changed since".
      const code = (e as { code?: string } | null)?.code;
      if ((code === "P2002" || code === "P2025") && current) throw this.stale(current);
      throw e;
    }
  }

  /**
   * `priceAuthority` (@routeflow/pricing) decides per written cell: a base-level cell of a family-linked recipe
   * belongs to the family in mode "on"; a FAMILY is edited on its own page; a variant's cell and every other level is the
   * tenant's. The mode is read once per request; the recipe's family link only when the answer can depend on it.
   */
  private async assertNotGoverned(
    tx: Tx,
    m: PriceModel,
    tenantId: string,
    refs: readonly string[],
  ): Promise<void> {
    const p = m.product;
    const mode = await readFamilyPriceMode(this.featureConfig, tenantId);
    const recipeFamilyId =
      mode === "on" && p.kind === "RECIPE" && !p.familyPriceOverride
        ? await recipeFamilyIdOf(tx, tenantId, p.id)
        : null;
    const subject = { ...p, recipeFamilyId };
    const levels = new Set(
      (refs.length > 0 ? refs : ["·none"]).map((ref) => authorityLevelOfRef(m.units, ref)),
    );
    for (const level of levels) {
      const authority = priceAuthority(subject, mode, level);
      if (authority === "family") {
        throw familyPriceAuthorityError(familyOwnerIdOf(subject));
      }
      if (authority === "family-page") {
        throw this.invalid(["Family prices are edited on the family page."]);
      }
    }
  }

  private isFresh(m: PriceModel, expectedRevision: number, expectedPriceState: string): boolean {
    return m.revision === expectedRevision && m.priceState === expectedPriceState;
  }

  private assertFresh(m: PriceModel, expectedRevision: number, expectedPriceState: string): void {
    if (!this.isFresh(m, expectedRevision, expectedPriceState)) throw this.stale(m);
  }

  /** The stored request names levels, not rows (SA-809), like every ref this write stores. */
  private storedRequest(m: PriceModel, dto: SavePricesRequest) {
    const lv = (ref: string) => canonicalUnitRef(m.units, ref);
    return {
      patches: dto.patches.map((p) => ({ ...p, ref: lv(p.ref) })),
      keeps: (dto.keeps ?? []).map((k) => ({ ...k, ref: lv(k.ref) })),
      customerMoves: (dto.customerMoves ?? []).map((mv) => ({ ...mv, ref: lv(mv.ref) })),
      ...(dto.orderUnit != null ? { orderUnit: dto.orderUnit } : {}),
    };
  }

  /**
   * SA-845: the ONE save whose `revisionBefore` is the client's expected revision (the revision bumps once per write,
   * so there is at most one), replayed only if `priceWriteReplay` proves it is this actor's identical write with
   * nothing written since. Nothing is written; the stored undo and auditId come back so Undo still works.
   */
  private async replayedSave(
    tx: Tx,
    m: PriceModel,
    productId: string,
    tenantId: string,
    dto: SavePricesRequest,
    actorId: string | null,
  ): Promise<SavePricesResponse | null> {
    if (actorId == null) return null;
    const saved = await tx.auditLog.findFirst({
      where: {
        tenantId,
        entityType: "Product",
        entityId: productId,
        action: AUDIT_ACTIONS.PRODUCT_PRICES_SAVED,
        meta: { path: ["revisionBefore"], equals: dto.expectedRevision },
      },
      select: { id: true, meta: true },
    });
    if (!saved) return null;
    const ok = priceWriteReplay({
      stored: saved.meta,
      actorId,
      expectedRevision: dto.expectedRevision,
      expectedPriceState: dto.expectedPriceState,
      request: this.storedRequest(m, dto),
      live: { revision: m.revision, priceState: m.priceState },
    });
    if (!ok) return null;
    const undo = (saved.meta as { undo?: SavePricesResponse["undo"] }).undo;
    return { revision: m.revision, auditId: saved.id, undo, grid: m.grid, replayed: true };
  }

  private stale(m: PriceModel, conflicts?: CustomerPriceConflict[]): ConflictException {
    return new ConflictException({
      statusCode: 409,
      code: API_ERROR_CODES.LADDER_REVISION_STALE,
      message: STALE_MESSAGE,
      revision: m.revision,
      grid: m.grid,
      ...(conflicts ? { conflicts } : {}),
    });
  }

  private invalid(problems: string[]): BadRequestException {
    return new BadRequestException({
      statusCode: 400,
      code: API_ERROR_CODES.PRICE_EDIT_INVALID,
      message: problems[0],
      problems,
    });
  }

  private undoUnavailable(): ConflictException {
    return new ConflictException({
      statusCode: 409,
      code: API_ERROR_CODES.PRICE_UNDO_UNAVAILABLE,
      message: UNDO_UNAVAILABLE_MESSAGE,
    });
  }
}

type WriteMove = {
  customerId: string;
  ref: string;
  tier: number;
  from: number | null;
  to: number | null;
  rowId: string | null;
};

const money = (v: number | null): number | null => (v == null ? null : roundMoney(v));
