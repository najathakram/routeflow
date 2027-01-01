import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  Optional,
} from "@nestjs/common";
import { Prisma } from "@prisma/client";
import {
  baseLabelOf,
  deriveChainFactors,
  namesBase,
  packLabelOf,
  validateUnitChain,
  type ChainLevel,
  type ChainViolation,
} from "@routeflow/pricing";
import { FeatureConfigService } from "../billing/feature-config.service";
import { API_ERROR_CODES } from "../common/api-error-codes";
import type { PermissionPrincipal } from "../auth/permissions/operator-permissions.service";
import { priceEditRefusal } from "../orders/staff-override";
import { PrismaService } from "../prisma/prisma.service";
import { isPieceSynonym, unitNameKey } from "../units/piece-words";
import { sqlKeyOf } from "../units/unit-name-sql";
import { unitRoom } from "../units/unit-room";
import { lockProductPack } from "../units/tenant-units-lock";
import { MAX_UNIT_NAME_LENGTH } from "../units/units.service";
import { CreateProductUnitDto, UpdateProductUnitDto } from "./dto/product-unit.dto";
import { readFamilyPriceMode, recipeFamilyIdOf } from "./family-price";
import { assertUnitPriceWritable } from "./product-units-price-guard";
import { rematerializePack } from "./pack-rematerialize";
import { unitPriceDiff, writePriceLines, type PriceChange } from "./price-audit";
import { assertMayPrice, pricesHeld } from "./product-price-right";

interface PackInfo {
  label: string;
  /** The pack's legacy unit text (Product.unit) — also names the pack. */
  legacyLabel: string;
  /** Units rebuild P0b: the base unit's name (baseLabelOf — "Piece" when unset). */
  baseLabel: string;
  factor: number;
  regulated: boolean;
  /** What the price guard reads (row 749): variant / family / recipe prices are not set here. */
  governed: {
    id: string;
    parentProductId: string | null;
    kind: string | null;
    familyPriceOverride: boolean;
    recipeFamilyId: string | null;
  };
}

interface LevelKey {
  label: string;
  factorToBase: number;
}

type Sibling = LevelKey & {
  id: string;
  parentUnitId?: string | null;
  perParent?: number | null;
};

const norm = unitNameKey;

/** A level's link to its tenant unit; `unitNotListed` = the name was not added because the list is full. */
interface UnitLink {
  tenantUnitId: string | null;
  unitNotListed?: string;
}

/** A saved level, plus `unitNotListed: [name]` when its name was not added to the full unit list (SA-810). */
const withNotListed = <T extends object>(
  row: T,
  link: UnitLink,
): T & { unitNotListed?: string[] } =>
  link.unitNotListed ? { ...row, unitNotListed: [link.unitNotListed] } : row;

/** What the API returns for a level — never `tenantId` or audit columns. */
const UNIT_SELECT = {
  id: true,
  label: true,
  factorToBase: true,
  price: true,
  priceTier2: true,
  priceTier3: true,
  priceTier4: true,
  priceTier5: true,
  isDefaultSelling: true,
  sortOrder: true,
  parentUnitId: true,
  perParent: true,
} as const;

/** Every table whose lines keep a unit by name. A level any of them names is in use. */
const UNIT_LINE_TABLES = [
  "OrderItem",
  "InvoiceItem",
  "EstimateItem",
  "RecurringInvoiceItem",
  "OrderTemplateItem",
  "PurchaseOrderItem",
  "VendorBillItem",
] as const;

const isUniqueViolation = (e: unknown) => (e as { code?: string } | null)?.code === "P2002";

/** A unit row's five price keys. */
const PRICE_KEYS = ["price", "priceTier2", "priceTier3", "priceTier4", "priceTier5"] as const;
/** True when a create DTO or a stored row carries any price (a priced level). */
const isPriced = (row: Partial<Record<(typeof PRICE_KEYS)[number], unknown>>) =>
  PRICE_KEYS.some((k) => row[k] != null);

/**
 * CRUD on a product's `ProductUnit` ladder (units_v1). Every rule here protects a money/stock
 * invariant: a line snapshots its factor, so what must never change under an existing document
 * is the (label → factor) meaning — a level is immutable once any line carries it (mint a new
 * level instead).
 *
 * Every mutation runs as ONE transaction holding a per-product advisory lock, with all reads
 * (pack, siblings, line check) inside it: the label/factor uniqueness, the single default unit
 * and the immutability check all see the committed truth and cannot race a concurrent editor.
 */
@Injectable()
export class ProductUnitsService {
  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly featureConfig?: FeatureConfigService,
  ) {}

  async list(productId: string) {
    await this.loadPack(this.prisma.forTenant(), productId);
    return this.prisma.forTenant().productUnit.findMany({
      where: { productId },
      select: UNIT_SELECT,
      orderBy: [{ sortOrder: "asc" }, { factorToBase: "asc" }],
    });
  }

  async create(
    productId: string,
    dto: CreateProductUnitDto,
    actorId: string | null = null,
    viewer?: PermissionPrincipal,
  ) {
    if (unitPriceDiff("", {}, dto)) await assertMayPrice(this.prisma, viewer);
    return this.locked(productId, async (tx) => {
      const created = await this.createInTransaction(tx, productId, dto, actorId);
      // W-930 slice 6: a priced level can anchor the pack, so the pack columns follow it (SA-795 h, R-1315).
      if (isPriced(dto)) {
        const changes: PriceChange[] = [];
        await this.rematerialize(tx, productId, await this.loadPack(tx, productId), changes);
        await this.writeLine(tx, changes);
      }
      return created;
    });
  }

  /**
   * The body of `create`, for a writer already in its own transaction and holding `lockProductPack` (SA-1082: the price
   * write's first Piece price). Every level rule runs here, so a level has one way in.
   */
  async createInTransaction(
    tx: any,
    productId: string,
    dto: CreateProductUnitDto,
    actorId: string | null = null,
  ) {
    const pack = await this.loadPack(tx, productId);
    assertUnitPriceWritable(pack.governed, dto, {
      mode: await this.priceMode(),
      level: dto.factorToBase === 1 ? "base" : "other",
      op: "create",
    });
    const label = this.cleanLabel(dto.label, dto.factorToBase, pack);
    const siblings = await this.siblings(tx, productId);
    this.assertLevelValid(pack, siblings, { label, factorToBase: dto.factorToBase });
    this.assertChain(siblings, {
      id: "__new__",
      label,
      factorToBase: dto.factorToBase,
      parentUnitId: dto.parentUnitId ?? null,
      perParent: dto.perParent ?? null,
    });
    await this.assertNoLineDisagrees(tx, productId, label, dto.factorToBase);
    const makeDefault = dto.isDefaultSelling === true;
    if (makeDefault) await this.clearDefaults(tx, productId);
    const link = await this.tenantUnitIdFor(tx, productId, label, actorId);
    const created = await tx.productUnit.create({
      data: {
        productId,
        label,
        factorToBase: dto.factorToBase,
        parentUnitId: dto.parentUnitId ?? null,
        perParent: dto.perParent ?? null,
        price: dto.price ?? null,
        priceTier2: dto.priceTier2 ?? null,
        priceTier3: dto.priceTier3 ?? null,
        priceTier4: dto.priceTier4 ?? null,
        priceTier5: dto.priceTier5 ?? null,
        isDefaultSelling: makeDefault,
        sortOrder: dto.sortOrder ?? 0,
        tenantUnitId: link.tenantUnitId,
      },
      select: UNIT_SELECT,
    });
    return withNotListed(created, link);
  }

  async update(
    productId: string,
    unitId: string,
    dto: UpdateProductUnitDto,
    actorId: string | null = null,
    viewer?: PermissionPrincipal,
  ) {
    const held =
      PRICE_KEYS.some((k) => dto[k] !== undefined) && (await pricesHeld(this.prisma, viewer));
    return this.locked(productId, async (tx) => {
      const pack = await this.loadPack(tx, productId);
      const row = await tx.productUnit.findFirst({ where: { id: unitId, productId } });
      if (!row) throw new NotFoundException("Unit not found");
      if (held) {
        const price = dto.price === undefined ? row.price : dto.price;
        if (unitPriceDiff("", row, { ...dto, price })) throw priceEditRefusal();
        for (const k of PRICE_KEYS) delete dto[k];
      }
      assertUnitPriceWritable(pack.governed, dto, {
        mode: await this.priceMode(),
        level: (dto.factorToBase ?? row.factorToBase) === 1 ? "base" : "other",
        op: "update",
      });
      const factorToBase = dto.factorToBase ?? row.factorToBase;
      const label = this.cleanLabel(dto.label ?? row.label, factorToBase, pack);
      const all = await this.siblings(tx, productId);
      const siblings = all.filter((s) => s.id !== unitId);
      this.assertLevelValid(pack, siblings, { label, factorToBase });
      await this.assertImmutableIfUsed(tx, productId, row, { label, factorToBase });
      // P0b: validate the whole tree with this edit applied; a parent edit recomputes descendants
      // (factorToBase = perParent x parent) and each changed descendant is checked + written below.
      const descendants = this.assertChain(
        siblings,
        {
          id: unitId,
          label,
          factorToBase,
          parentUnitId:
            dto.parentUnitId !== undefined ? dto.parentUnitId : (row.parentUnitId ?? null),
          perParent: dto.perParent !== undefined ? dto.perParent : (row.perParent ?? null),
        },
        true,
      );
      for (const d of descendants) {
        await this.assertNoLineDisagrees(tx, productId, d.label, d.factorToBase);
      }
      const { label: _l, factorToBase: _f, isDefaultSelling, ...rest } = dto;
      if (isDefaultSelling === true) await this.clearDefaults(tx, productId, unitId);
      for (const d of descendants) {
        await tx.productUnit.update({
          where: { id: d.id },
          data: { factorToBase: d.factorToBase },
        });
      }
      // The link follows the NAME: a retyped label must leave the old unit's rename behind.
      const link =
        dto.label !== undefined ? await this.tenantUnitIdFor(tx, productId, label, actorId) : null;
      const updated = await tx.productUnit.update({
        where: { id: unitId },
        data: {
          ...rest,
          label,
          factorToBase,
          ...(isDefaultSelling !== undefined ? { isDefaultSelling } : {}),
          ...(link ? { tenantUnitId: link.tenantUnitId } : {}),
        },
        select: UNIT_SELECT,
      });
      // W-930 slice 6: a price, a factor (descendants included) or the tree moves the ladder the pack may be anchored on.
      const moved =
        PRICE_KEYS.some((k) => dto[k] !== undefined) ||
        factorToBase !== row.factorToBase ||
        descendants.length > 0 ||
        dto.parentUnitId !== undefined ||
        dto.perParent !== undefined;
      // W-2963: the unit's own prices, and the pack's if they move, on one line.
      const units = unitPriceDiff(label, row, updated);
      const changes: PriceChange[] = [{ productId, before: {}, after: {}, units }];
      if (moved) await this.rematerialize(tx, productId, pack, changes);
      await this.writeLine(tx, changes);
      return link ? withNotListed(updated, link) : updated;
    });
  }

  /**
   * Lines snapshot their own factor + price, so deleting a level cannot change what a document
   * charged. (Their `unitLabel` then names a level that no longer exists — a later re-resolution
   * of that label must fall back to the line's own snapshot, never throw.)
   */
  async remove(productId: string, unitId: string, viewer?: PermissionPrincipal) {
    const held = await pricesHeld(this.prisma, viewer);
    return this.locked(productId, async (tx) => {
      const pack = await this.loadPack(tx, productId);
      const row = await tx.productUnit.findFirst({
        where: { id: unitId, productId },
        select: {
          id: true,
          label: true,
          price: true,
          priceTier2: true,
          priceTier3: true,
          priceTier4: true,
          priceTier5: true,
        },
      });
      if (!row) throw new NotFoundException("Unit not found");
      const units = unitPriceDiff(row.label, row, null);
      if (held && units) throw priceEditRefusal();
      const child = (await this.siblings(tx, productId)).find((s) => s.parentUnitId === unitId);
      if (child) {
        throw new ConflictException(
          `"${child.label}" is counted in this unit — remove or re-parent it first.`,
        );
      }
      await tx.productUnit.delete({ where: { id: unitId } });
      // W-930 slice 6: removing a priced level can move the pack's anchor.
      const changes: PriceChange[] = [{ productId, before: {}, after: {}, units }];
      if (isPriced(row)) await this.rematerialize(tx, productId, pack, changes);
      await this.writeLine(tx, changes);
      return { deleted: true };
    });
  }

  /**
   * SA-1082: undoing the first price that created a unit takes the unit back, or an undone price would leave a new way to
   * sell. Only while nothing else came to rest on it: a price, the default or an order unit, a child, a customer's cell
   * or unit, a barcode, or any document line. Otherwise the row stays. The caller holds `lockProductPack`.
   */
  async removeCreatedUnitIfUnused(tx: any, productId: string, unitId: string): Promise<boolean> {
    const row = await tx.productUnit.findFirst({
      where: { id: unitId, productId },
      select: {
        ...UNIT_SELECT,
        sku: true,
        children: { select: { id: true }, take: 1 },
        barcodes: { select: { id: true }, take: 1 },
      },
    });
    if (!row) return false;
    const prices = [row.price, row.priceTier2, row.priceTier3, row.priceTier4, row.priceTier5];
    if (
      prices.some((v: unknown) => v != null) ||
      row.isDefaultSelling ||
      row.sku ||
      row.children.length > 0 ||
      row.barcodes.length > 0
    ) {
      return false;
    }
    const refs = ["base", unitId];
    const [asOrderUnit, tierUnit, customerUnit, customerCell] = await Promise.all([
      tx.product.findFirst({
        where: { id: productId, orderUnitRef: { in: refs } },
        select: { id: true },
      }),
      tx.productTierUnit.findFirst({
        where: { productId, orderUnitRef: { in: refs } },
        select: { id: true },
      }),
      tx.customerPrice.findFirst({
        where: {
          productId,
          OR: [{ orderUnitRef: { in: refs } }, { invoiceUnitRef: { in: refs } }],
        },
        select: { id: true },
      }),
      tx.customerUnitPrice.findFirst({
        where: { productId, unitRef: { in: refs } },
        select: { id: true },
      }),
    ]);
    if (asOrderUnit || tierUnit || customerUnit || customerCell) return false;
    if (await this.anyLineCarriesLabel(tx, productId, row.label)) return false;
    await tx.productUnit.delete({ where: { id: unitId } });
    return true;
  }

  // ─── helpers ────────────────────────────────────────────────────────────────

  /**
   * Does any document or template line of this product name the level? By the product id, which is this tenant's own, so
   * a NULL-tenant line counts too. The label is compared by the shared NFC key in SQL, as in `assertNoLineDisagrees`.
   */
  private async anyLineCarriesLabel(db: any, productId: string, label: string): Promise<boolean> {
    const key = unitNameKey(label);
    const carries = (table: string) =>
      Prisma.sql`SELECT 1 FROM ${Prisma.raw(`"${table}"`)} x
        WHERE x."productId" = ${productId} AND ${sqlKeyOf(Prisma.sql`x."unitLabel"`)} = ${key}`;
    const queries = UNIT_LINE_TABLES.map(carries);
    const hit: unknown[] = await db.$queryRaw(
      Prisma.sql`${Prisma.join(queries, " UNION ALL ")} LIMIT 1`,
    );
    return hit.length > 0;
  }

  /** One transaction + the tenant units lock (shared) + a per-product advisory xact lock; unique-index races become a 409. */
  private async locked<T>(productId: string, fn: (tx: any) => Promise<T>): Promise<T> {
    // A write needs a tenant: without one `tenantTransaction` hands back the raw client and the
    // insert would carry no tenantId (a 500 on the NOT NULL column). SUPER_ADMIN must act inside a tenant.
    const tenantId = this.prisma.getTenantId();
    if (!tenantId) {
      throw new BadRequestException("Select a tenant before editing a product's units.");
    }
    try {
      return await this.prisma.tenantTransaction(async (tx) => {
        // Tenant units lock (shared; a rename holds it exclusive), then this product's lock.
        await lockProductPack(tx, tenantId, productId);
        return fn(tx);
      });
    } catch (e) {
      if (isUniqueViolation(e)) {
        throw new ConflictException("This product already has a unit with that name or size.");
      }
      throw e;
    }
  }

  /**
   * The tenant unit a level's label names, so a unit rename relabels the level. The unit is added
   * when the tenant has none (ON CONFLICT DO NOTHING: a racing add must not abort this transaction).
   * Piece and its synonyms, and any name past the unit-name limit, are never units: unlinked (null).
   * An ARCHIVED unit is refused (UNIT_ARCHIVED) unless this product already uses it: a level that
   * already carries the name keeps its meaning, but archiving means "stop offering it", so no new
   * level may pick it up. This is the ONE place that rule lives (create and update both come here).
   *
   * At the active-unit cap (SA-810, `unitRoom`) a NEW name is not added and not refused: the level saves
   * unlinked with its label (a names list is never a math source) and the result reports
   * `unitNotListed`. Refusing would block a catalog save over a names list (L-207); adding would make the
   * cap meaningless. The count is read under the SHARED tenant-units lock this write already holds.
   */
  private async tenantUnitIdFor(
    tx: any,
    productId: string,
    label: string,
    actorId: string | null,
  ): Promise<UnitLink> {
    const name = label.normalize("NFC").trim();
    if (!name || name.length > MAX_UNIT_NAME_LENGTH || isPieceSynonym(name)) {
      return { tenantUnitId: null };
    }
    // Every caller runs inside locked(), which refused a call with no tenant.
    const tenantId = this.prisma.getTenantId() as string;
    const nameKey = unitNameKey(name);
    const find = () =>
      tx.tenantUnit.findFirst({
        where: { tenantId, nameKey },
        select: { id: true, archivedAt: true },
      });
    let unit = await find();
    if (!unit) {
      if ((await unitRoom(tx, tenantId)) <= 0) return { tenantUnitId: null, unitNotListed: name };
      const { count } = await tx.tenantUnit.createMany({
        data: [{ tenantId, name, nameKey }],
        skipDuplicates: true,
      });
      unit = await find();
      // Only the creator audits: a skipDuplicates loser (count 0) re-read the winner's row.
      if (count === 1 && unit) {
        await tx.auditLog.create({
          data: {
            tenantId,
            userId: actorId,
            action: "tenant_unit.created",
            entityType: "TenantUnit",
            entityId: unit.id,
            meta: { name, via: "level" },
          },
        });
      }
    }
    if (unit?.archivedAt) {
      const used = await tx.productUnit.findFirst({
        where: { productId, tenantUnitId: unit.id },
        select: { id: true },
      });
      if (!used) {
        throw new ConflictException({
          code: API_ERROR_CODES.UNIT_ARCHIVED,
          message: `The unit ${name} is archived. Restore it in Settings > Units first.`,
        });
      }
    }
    return { tenantUnitId: unit?.id ?? null };
  }

  /** `findFirst` (not `findUnique`) so the tenant filter is ANDed into the WHERE — a foreign
   *  product 404s instead of leaking its pack shape. */
  private async loadPack(db: any, productId: string): Promise<PackInfo> {
    const p = await db.product.findFirst({
      where: { id: productId },
      select: {
        unit: true,
        baseUnitLabel: true,
        packLabel: true,
        unitsPerBox: true,
        trackedCategoryId: true,
        parentProductId: true,
        kind: true,
        familyPriceOverride: true,
      },
    });
    if (!p) throw new NotFoundException("Product not found");
    const mode = await this.priceMode();
    const tenantId = this.prisma.getTenantId();
    const recipeFamilyId =
      mode === "on" && tenantId && p.kind === "RECIPE" && !p.familyPriceOverride
        ? await recipeFamilyIdOf(db, tenantId, productId)
        : null;
    const upb = Math.trunc(Number(p.unitsPerBox ?? 0));
    return {
      label: packLabelOf(p),
      legacyLabel: (p.unit ?? "").trim(),
      baseLabel: baseLabelOf(p),
      factor: upb > 1 ? upb : 1,
      regulated: p.trackedCategoryId != null,
      governed: {
        id: productId,
        parentProductId: p.parentProductId ?? null,
        kind: p.kind ?? null,
        familyPriceOverride: p.familyPriceOverride === true,
        recipeFamilyId,
      },
    };
  }

  /** R-1315: the pack follows the ladder by `priceAuthority` of the subject `loadPack` built, in the request's mode. */
  private async rematerialize(
    tx: any,
    productId: string,
    pack: PackInfo,
    priceChanges: PriceChange[],
  ): Promise<boolean> {
    return rematerializePack(tx, productId, {
      subject: pack.governed,
      mode: await this.priceMode(),
      tenantId: this.prisma.getTenantId() as string,
      priceChanges,
    });
  }

  private async writeLine(tx: any, changes: PriceChange[]): Promise<void> {
    await writePriceLines(tx, this.prisma.getTenantId() as string, changes);
  }

  private priceMode() {
    return readFamilyPriceMode(this.featureConfig, this.prisma.getTenantId());
  }

  private siblings(db: any, productId: string): Promise<Sibling[]> {
    return db.productUnit.findMany({
      where: { productId },
      select: { id: true, label: true, factorToBase: true, parentUnitId: true, perParent: true },
    });
  }

  /**
   * P0b: the ladder is a tree rooted at the base. Validates `others + level` with the pure
   * @routeflow/pricing validator (structure → 400; a collision or over-cap → 409) and returns the
   * descendants of `level` whose factor a recompute changed (only when `recompute`).
   */
  private assertChain(
    others: Sibling[],
    level: Sibling,
    recompute = false,
  ): Array<{ id: string; label: string; factorToBase: number }> {
    const toChain = (s: Sibling): ChainLevel => ({
      key: s.id,
      factorToBase: s.factorToBase,
      parentKey: s.parentUnitId ?? null,
      perParent: s.perParent ?? null,
    });
    const before = [...others, level].map(toChain);
    const derived = recompute ? deriveChainFactors(before) : before;
    const result = validateUnitChain(derived);
    if (!result.ok) {
      const worst: ChainViolation =
        result.violations.find((v) => v.code === "OVER_CAP" || v.code === "DUPLICATE_FACTOR") ??
        result.violations[0];
      if (worst.code === "OVER_CAP" || worst.code === "DUPLICATE_FACTOR") {
        throw new ConflictException(worst.message);
      }
      throw new BadRequestException(worst.message);
    }
    const labelOf = new Map(others.map((o) => [o.id, o.label]));
    return derived
      .filter((d, i) => d.key !== level.id && d.factorToBase !== before[i].factorToBase)
      .map((d) => ({ id: d.key, label: labelOf.get(d.key) ?? "", factorToBase: d.factorToBase }));
  }

  private clearDefaults(db: any, productId: string, exceptUnitId?: string) {
    return db.productUnit.updateMany({
      where: {
        productId,
        isDefaultSelling: true,
        ...(exceptUnitId ? { NOT: { id: exceptUnitId } } : {}),
      },
      data: { isDefaultSelling: false },
    });
  }

  /** The base level is always factor 1 and factor 1 is always exactly the base label (P0b: the tenant's
   *  name, "Piece" when unset; the legacy "Piece" spelling is still accepted and canonicalised). */
  private cleanLabel(raw: string, factorToBase: number, pack: PackInfo): string {
    const label = (raw ?? "").trim();
    if (!label) throw new BadRequestException("A unit needs a name");
    const isBase = namesBase({ pricePerUnit: 0, baseUnitLabel: pack.baseLabel }, label);
    if (factorToBase === 1 && !isBase) {
      throw new BadRequestException(`A 1-piece unit is always named "${pack.baseLabel}".`);
    }
    if (factorToBase !== 1 && isBase) {
      throw new BadRequestException(`"${pack.baseLabel}" is always exactly 1 piece.`);
    }
    return factorToBase === 1 ? pack.baseLabel : label;
  }

  private assertLevelValid(pack: PackInfo, siblings: LevelKey[], level: LevelKey): void {
    if (level.factorToBase === pack.factor) {
      throw new BadRequestException(
        pack.factor === 1
          ? "This product has no pack size — a piece is the product itself; set its price on the product."
          : `${level.factorToBase} pieces is the pack size — set the pack's own price on the product.`,
      );
    }
    if (
      norm(level.label) === norm(pack.label) ||
      (pack.legacyLabel !== "" && norm(level.label) === norm(pack.legacyLabel))
    ) {
      throw new BadRequestException(`"${level.label}" is already the name of the pack.`);
    }
    if (pack.regulated && level.factorToBase > pack.factor) {
      throw new BadRequestException(
        "A regulated product cannot be sold above its pack size (a filing could not count it).",
      );
    }
    if (siblings.some((s) => norm(s.label) === norm(level.label))) {
      throw new ConflictException(`This product already has a unit named "${level.label}".`);
    }
    if (siblings.some((s) => s.factorToBase === level.factorToBase)) {
      throw new ConflictException(
        `This product already has a unit of ${level.factorToBase} pieces.`,
      );
    }
  }

  /** A factor change checks the OLD label (its lines keep the old factor); any factor or label
   *  change checks the NEW pair. A price/default/order-only edit never queries the lines. */
  private async assertImmutableIfUsed(
    tx: any,
    productId: string,
    row: LevelKey,
    next: LevelKey,
  ): Promise<void> {
    const factorChanged = next.factorToBase !== row.factorToBase;
    const labelChanged = norm(next.label) !== norm(row.label);
    // Factor AND label both change: the OLD label's lines would no longer match this row.
    if (factorChanged && labelChanged) {
      await this.assertNoLineDisagrees(tx, productId, row.label, next.factorToBase);
    }
    if (factorChanged || labelChanged) {
      await this.assertNoLineDisagrees(tx, productId, next.label, next.factorToBase);
    }
  }

  /**
   * Factors are immutable once used: refuse when any order/invoice line for this product carries
   * `label` with a DIFFERENT factor than the one being written. Catches a factor edit, a rename
   * onto a used label, and delete-then-recreate with a new factor.
   */
  private async assertNoLineDisagrees(
    db: any,
    productId: string,
    label: string,
    factorToBase: number,
  ): Promise<void> {
    // Through the PARENT order / invoice of THIS tenant, never the item tables top-level: a top-level
    // read is scoped by the ITEM's nullable tenantId and would miss a NULL-tenant line. The label is
    // compared by the shared NFC key in SQL (a Prisma `equals`/insensitive cannot fold NFC), so lines
    // carrying the NFD spelling of the label are found too. A line with no size snapshot counts as a
    // different size (SQL `<>` drops NULLs, hence the explicit IS NULL).
    const tenantId = this.prisma.getTenantId();
    const key = unitNameKey(label);
    const hit: unknown[] = await db.$queryRaw(Prisma.sql`
      SELECT 1 FROM "OrderItem" oi JOIN "Order" o ON o."id" = oi."orderId"
      WHERE o."tenantId" = ${tenantId} AND oi."productId" = ${productId}
        AND ${sqlKeyOf(Prisma.sql`oi."unitLabel"`)} = ${key}
        AND (oi."unitsPerBox" IS NULL OR oi."unitsPerBox" <> ${factorToBase})
      UNION ALL
      SELECT 1 FROM "InvoiceItem" ii JOIN "Invoice" i ON i."id" = ii."invoiceId"
      WHERE i."tenantId" = ${tenantId} AND ii."productId" = ${productId}
        AND ${sqlKeyOf(Prisma.sql`ii."unitLabel"`)} = ${key}
        AND (ii."unitsPerBox" IS NULL OR ii."unitsPerBox" <> ${factorToBase})
      LIMIT 1`);
    if (hit.length > 0) {
      throw new ConflictException({
        code: API_ERROR_CODES.UNIT_SIZE_IN_USE,
        message: `"${label}" is already used on an order or invoice at a different size, so its size cannot change.`,
      });
    }
  }
}
