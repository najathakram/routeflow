import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { CreateTrackedCategoryDto } from "./dto/create-tracked-category.dto";
import { UpdateTrackedCategoryDto } from "./dto/update-tracked-category.dto";
import { ListTrackedCategoriesDto } from "./dto/list-tracked-categories.dto";
import { CreateSubcategoryDto } from "./dto/create-subcategory.dto";
import { UpdateSubcategoryDto } from "./dto/update-subcategory.dto";
import { templateByKey, allColumnKeys } from "../regulated/template-registry";
import { isTobaccoCategoryName } from "../common/tobacco-category";
import { syncCategoryLabelForProducts } from "../product-categories/label-writer";
import {
  assertNoOpenRecipe,
  lockProductsForCategoryWrite,
} from "../products/recipe-category-guard";
import { auditTrackedCategoryWrite, type TrackedCategoryActor } from "./tracked-category-audit";
import { assertSafeCategoryName, assertSafeSubcategoryName } from "../common/text-cell-guards";
import { sameAnyCase } from "../common/any-case";

/**
 * CRUD for tenant-defined regulated ("tracked") categories — the generic system
 * that generalizes the hardcoded tobacco flag (Phase 4 W2). Tobacco is seed row
 * #1, created by the W1 backfill; it is edited/created/toggled here like any other
 * category. All access is tenant-scoped via `prisma.forTenant()`.
 */
// Every response carries `productCount` (assigned products) so the shape is
// identical across the list / detail / mutation endpoints.
const WITH_COUNT = { _count: { select: { products: true } } } as const;

type WithCount<T> = T & { _count: { products: number } };

@Injectable()
export class TrackedCategoriesService {
  constructor(private readonly prisma: PrismaService) {}

  private serialize<T extends object>(row: WithCount<T>) {
    const { _count, ...rest } = row;
    return {
      ...rest,
      productCount: _count.products,
      // Computed, never stored: the compliance-pack anchor flag clients key on.
      isTobaccoCategory: isTobaccoCategoryName((rest as { name?: string }).name),
    };
  }

  async findAll(query: ListTrackedCategoriesDto) {
    const where: Prisma.TrackedCategoryWhereInput = {};
    if (query.search) where.name = { contains: query.search, mode: "insensitive" };
    if (query.active !== undefined) where.active = query.active;

    const rows = await this.prisma.forTenant().trackedCategory.findMany({
      where,
      orderBy: { name: "asc" },
      include: WITH_COUNT,
    });
    return rows.map((r) => this.serialize(r));
  }

  async findOne(id: string) {
    const cat = await this.prisma.forTenant().trackedCategory.findUnique({
      where: { id },
      include: WITH_COUNT,
    });
    if (!cat) throw new NotFoundException("Tracked category not found");
    return this.serialize(cat);
  }

  /**
   * RF-4: tax-inclusive category pricing (`priceIncludesTax=true`) is NOT yet
   * supported for the per-category tax fold — computeCategoryTax returns the tax
   * ALREADY EMBEDDED in the price, which must not be added on top of the total (it
   * would over-charge). Reject the config so no order/invoice ever books it; the
   * common add-on case (priceIncludesTax=false) is fully supported. Remove this once
   * the totals subtract the embedded portion.
   */
  private assertSupportedTaxConfig(
    taxType: string | null | undefined,
    rate: unknown,
    priceIncludesTax: boolean | null | undefined,
  ): void {
    if (priceIncludesTax && taxType && taxType !== "NONE" && Number(rate) > 0) {
      throw new BadRequestException(
        "Tax-inclusive category pricing (priceIncludesTax) is not yet supported for per-category tax. Set priceIncludesTax to false.",
      );
    }
  }

  /**
   * `reportColumnPrefs` is a free-form `{ [templateKey]: string[] }` map, but it must
   * only ever reference real templates/columns — otherwise a stale template rename or
   * a typo'd column key would silently produce an unprojectable report layout later.
   * `null` clears the override (falls back to the template default) and is allowed.
   */
  private assertValidReportColumnPrefs(prefs: unknown): void {
    if (prefs === undefined || prefs === null) return;
    if (typeof prefs !== "object" || Array.isArray(prefs)) {
      throw new BadRequestException("reportColumnPrefs must be an object keyed by template key.");
    }
    for (const [templateKey, columns] of Object.entries(prefs as Record<string, unknown>)) {
      const template = templateByKey(templateKey);
      if (!template) {
        throw new BadRequestException(`Unknown report template "${templateKey}".`);
      }
      if (!Array.isArray(columns) || columns.length === 0) {
        throw new BadRequestException(
          `reportColumnPrefs for "${templateKey}" must be a non-empty array of column keys.`,
        );
      }
      const valid = new Set(allColumnKeys(templateKey));
      for (const col of columns) {
        if (typeof col !== "string" || !valid.has(col)) {
          throw new BadRequestException(
            `Unknown column "${String(col)}" for report template "${templateKey}".`,
          );
        }
      }
    }
  }

  async create(dto: CreateTrackedCategoryDto, actor?: TrackedCategoryActor) {
    const tenantId = this.prisma.getTenantId();
    if (!tenantId) {
      throw new BadRequestException("A tenant context is required to create a category.");
    }
    assertSafeCategoryName(dto.name); // B983: refuse a formula-led name before any write
    this.assertSupportedTaxConfig(dto.taxType, dto.rate, dto.priceIncludesTax);
    this.assertValidReportColumnPrefs((dto as any).reportColumnPrefs);
    try {
      const row = await this.prisma.tenantTransaction(async (tx: Prisma.TransactionClient) => {
        const created = await tx.trackedCategory.create({
          data: { ...this.toData(dto), tenantId },
          include: WITH_COUNT,
        });
        await auditTrackedCategoryWrite(tx, {
          tenantId,
          actor,
          created: true,
          before: null,
          after: created,
        });
        return created;
      });
      return this.serialize(row);
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") {
        throw new ConflictException(`A category named "${dto.name}" already exists.`);
      }
      throw e;
    }
  }

  async update(id: string, dto: UpdateTrackedCategoryDto, actor?: TrackedCategoryActor) {
    const existing = await this.findOne(id);
    if (dto.name !== undefined) assertSafeCategoryName(dto.name, (existing as any).name); // B983: change-only
    // Validate the MERGED config so a partial update (e.g. flipping only
    // priceIncludesTax) is checked against the row's existing taxType/rate.
    this.assertSupportedTaxConfig(
      dto.taxType ?? (existing as any).taxType,
      dto.rate ?? (existing as any).rate,
      dto.priceIncludesTax ?? (existing as any).priceIncludesTax,
    );
    this.assertValidReportColumnPrefs((dto as any).reportColumnPrefs);
    try {
      const tenantId = this.tenantIdOrThrow();
      const row = await this.prisma.tenantTransaction(async (tx: Prisma.TransactionClient) => {
        const updated = await tx.trackedCategory.update({
          where: { id },
          data: this.toData(dto),
          include: WITH_COUNT,
        });
        await auditTrackedCategoryWrite(tx, {
          tenantId,
          actor,
          created: false,
          before: existing as Record<string, unknown>,
          after: updated,
        });
        return updated;
      });
      return this.serialize(row);
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") {
        throw new ConflictException(`A category named "${dto.name ?? ""}" already exists.`);
      }
      throw e;
    }
  }

  /**
   * Normalize a DTO into Prisma data. `appliesScope` and `reportColumnPrefs` are
   * free-form JSON objects in the DTO but Prisma's Json input type is stricter, so
   * cast them explicitly (omitted when the DTO didn't provide them). A nullable Json
   * column cannot be cleared with a bare `null` — Prisma requires `Prisma.DbNull`.
   */
  private toData<T extends CreateTrackedCategoryDto | UpdateTrackedCategoryDto>(dto: T) {
    const { appliesScope, reportColumnPrefs, ...rest } = dto;
    return {
      ...rest,
      ...(appliesScope !== undefined
        ? { appliesScope: appliesScope as Prisma.InputJsonValue }
        : {}),
      ...(reportColumnPrefs !== undefined
        ? {
            reportColumnPrefs:
              reportColumnPrefs === null
                ? Prisma.DbNull
                : (reportColumnPrefs as Prisma.InputJsonValue),
          }
        : {}),
    };
  }

  /** Flip active on/off. Deactivation keeps historic sales/ledger data intact. */
  async toggle(id: string, actor?: TrackedCategoryActor) {
    const cat = await this.findOne(id);
    const tenantId = this.tenantIdOrThrow();
    const row = await this.prisma.tenantTransaction(async (tx: Prisma.TransactionClient) => {
      const updated = await tx.trackedCategory.update({
        where: { id },
        data: { active: !cat.active },
        include: WITH_COUNT,
      });
      await auditTrackedCategoryWrite(tx, {
        tenantId,
        actor,
        created: false,
        before: cat as Record<string, unknown>,
        after: updated,
      });
      return updated;
    });
    return this.serialize(row);
  }

  /**
   * Bulk-assign products to this category (one category max per product — this
   * overwrites any prior assignment). Sets `Product.trackedCategoryId` and, at
   * the end, syncs the `isTobacco` mirror on the full id set — membership in
   * the Tobacco type IS the flag (2026-08-24 write-sync consolidation).
   */
  async assignProducts(id: string, productIds: string[]) {
    const category = await this.findOne(id);
    const tenantId = this.tenantIdOrThrow();
    return this.prisma.tenantTransaction(async (tx: any) => {
      await lockProductsForCategoryWrite(tx, tenantId, productIds);
      // Movers/new assignees get the section AND a cleared subcategory (a
      // subcategory's parent must equal the product's section — leaving the old
      // one behind strands an invariant violation that 400s later product
      // updates). Rows already in this section are untouched.
      // NOT a `NOT: { trackedCategoryId: id }`: `NOT (col = id)` is NULL for a product with no
      // category, so the most common mover (an uncategorised row) was silently skipped and the
      // bulk assign answered `assigned: 0`. A NULL category is a mover, spelled out.
      const moverWhere = {
        id: { in: productIds },
        OR: [{ trackedCategoryId: null }, { trackedCategoryId: { not: id } }],
      };
      // One-category-axis rule: a mover's free-text Product.category is cleared
      // too, but ONLY when it was synced to its OLD subcategory's name — a
      // diverged free-text category (legacy) survives the move. updateMany can't
      // join, so partition the movers first.
      const movers = await tx.product.findMany({
        where: moverWhere,
        select: { id: true, category: true, trackedSubcategory: { select: { name: true } } },
      });
      // I6 (SA-587a): decided after the locks; a 409 here has written nothing.
      await assertNoOpenRecipe(
        tx,
        movers.map((p: { id: string }) => p.id),
      );
      const syncedIds = movers
        .filter((p) => p.category != null && p.category === p.trackedSubcategory?.name)
        .map((p) => p.id);
      if (syncedIds.length > 0) {
        await tx.product.updateMany({
          where: { id: { in: syncedIds } },
          data: { category: null },
        });
      }
      const { count } = await tx.product.updateMany({
        where: moverWhere,
        data: { trackedCategoryId: id, trackedSubcategoryId: null },
      });
      // Compliance-pack sync: isTobacco mirrors membership in the Tobacco type.
      // Applied to the full id set (movers AND rows already in this category) so
      // a drifted mirror is healed by any re-assign.
      const { count: processed } = await tx.product.updateMany({
        where: { id: { in: productIds } },
        data: { isTobacco: isTobaccoCategoryName((category as { name?: string }).name) },
      });
      // `assigned` is MOVERS ONLY — rows already in this category are excluded by
      // the mover clause though they were processed just the same. `processed` is
      // every requested row this tenant can see (the mirror sync above spans the
      // full id set), so a caller can tell "already in this type" from "not in
      // this tenant" instead of reporting the first as a skip.
      return { assigned: count, processed };
    });
  }

  /** Remove the given products from this category (revert to standard). */
  async unassignProducts(id: string, productIds: string[]) {
    await this.findOne(id);
    const tenantId = this.tenantIdOrThrow();
    return this.prisma.tenantTransaction(async (tx: any) => {
      await lockProductsForCategoryWrite(tx, tenantId, productIds);
      const targetWhere = { id: { in: productIds }, trackedCategoryId: id };
      // Same synced-category clear as assignProducts — see comment there.
      const targets = await tx.product.findMany({
        where: targetWhere,
        select: { id: true, category: true, trackedSubcategory: { select: { name: true } } },
      });
      await assertNoOpenRecipe(
        tx,
        targets.map((p: { id: string }) => p.id),
      );
      const syncedIds = targets
        .filter((p) => p.category != null && p.category === p.trackedSubcategory?.name)
        .map((p) => p.id);
      if (syncedIds.length > 0) {
        await tx.product.updateMany({
          where: { id: { in: syncedIds } },
          data: { category: null },
        });
      }
      const { count } = await tx.product.updateMany({
        where: targetWhere,
        data: { trackedCategoryId: null, trackedSubcategoryId: null },
      });
      const targetIds = targets.map((t) => t.id);
      if (targetIds.length > 0) {
        // Unassigned products are in no regulated type — never tobacco.
        await tx.product.updateMany({
          where: { id: { in: targetIds } },
          data: { isTobacco: false },
        });
      }
      return { unassigned: count };
    });
  }

  private tenantIdOrThrow(): string {
    const tenantId = this.prisma.getTenantId();
    if (!tenantId) throw new BadRequestException("A tenant context is required.");
    return tenantId;
  }

  // ── Subcategories (classification children of a section) ──────────────────
  // Reporting/classification only — no license/tax/invoice semantics (those stay
  // on the parent section). Nested under a section so listing is section-scoped.

  private serializeSub<T extends object>(row: WithCount<T>) {
    const { _count, ...rest } = row;
    return { ...rest, productCount: _count.products };
  }

  /** Load a subcategory and assert it belongs to the given section (+ tenant). */
  private async getSubcategoryOrThrow(categoryId: string, subId: string) {
    const sub = await this.prisma
      .forTenant()
      .trackedSubcategory.findUnique({ where: { id: subId }, include: WITH_COUNT });
    if (!sub || sub.trackedCategoryId !== categoryId) {
      throw new NotFoundException("Subcategory not found");
    }
    return sub;
  }

  /** List a section's subcategories (all — the manager toggles inactive ones). */
  async listSubcategories(categoryId: string) {
    await this.findOne(categoryId);
    const rows = await this.prisma.forTenant().trackedSubcategory.findMany({
      where: { trackedCategoryId: categoryId },
      orderBy: { name: "asc" },
      include: WITH_COUNT,
    });
    return rows.map((r) => this.serializeSub(r));
  }

  async createSubcategory(categoryId: string, dto: CreateSubcategoryDto) {
    await this.findOne(categoryId);
    const tenantId = this.prisma.getTenantId();
    if (!tenantId) {
      throw new BadRequestException("A tenant context is required to create a subcategory.");
    }
    const name = dto.name.trim();
    if (!name) {
      throw new BadRequestException("Subcategory name is required.");
    }
    assertSafeSubcategoryName(name); // B983: refuse a formula-led name before any read or write
    const existing = await this.prisma.forTenant().trackedSubcategory.findFirst({
      where: {
        trackedCategoryId: categoryId,
        name: sameAnyCase(name),
      },
    });
    if (existing) {
      throw new ConflictException(
        `A subcategory named "${existing.name}" already exists in this section.`,
      );
    }
    try {
      const row = await this.prisma.forTenant().trackedSubcategory.create({
        data: {
          name,
          active: dto.active ?? true,
          trackedCategoryId: categoryId,
          tenantId,
        },
        include: WITH_COUNT,
      });
      return this.serializeSub(row);
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") {
        throw new ConflictException(
          `A subcategory named "${name}" already exists in this section.`,
        );
      }
      throw e;
    }
  }

  async updateSubcategory(categoryId: string, subId: string, dto: UpdateSubcategoryDto) {
    const existingSub = await this.getSubcategoryOrThrow(categoryId, subId);
    let name: string | undefined;
    if (dto.name !== undefined) {
      name = dto.name.trim();
      if (!name) {
        throw new BadRequestException("Subcategory name is required.");
      }
      assertSafeSubcategoryName(name, existingSub.name); // B983: change-only; before the product mirror
      const existing = await this.prisma.forTenant().trackedSubcategory.findFirst({
        where: {
          trackedCategoryId: categoryId,
          id: { not: subId },
          name: sameAnyCase(name),
        },
      });
      if (existing) {
        throw new ConflictException(
          `A subcategory named "${existing.name}" already exists in this section.`,
        );
      }
    }
    try {
      // ONE tx: the rename and its product mirror (+ the add-only label sync) commit together, so a busy label lock
      // (a coded 409) rolls the rename back too and a retry re-mirrors — never a renamed subcategory with stale products.
      const row = await this.prisma.tenantTransaction(async (tx: any) => {
        const updated = await tx.trackedSubcategory.update({
          where: { id: subId },
          data: {
            ...(name !== undefined ? { name } : {}),
            ...(dto.active !== undefined ? { active: dto.active } : {}),
          },
          include: WITH_COUNT,
        });
        // One-category-axis rule: a rename must propagate to every product whose
        // Product.category mirrors this subcategory — either already synced to
        // the OLD name, or never synced (NULL). Products whose category diverged
        // (legacy free-text) are left alone until the one-time tidy script.
        if (name !== undefined && name !== existingSub.name) {
          const tenantId = this.tenantIdOrThrow();
          const newName = name;
          // The SAME guard as before (still mirroring the old name, or blank) in the write itself, so a product
          // whose text changed meanwhile is never overwritten; only the rows actually renamed are synced.
          const renamed: Array<{ id: string }> = await tx.product.updateManyAndReturn({
            where: {
              trackedSubcategoryId: subId,
              OR: [{ category: existingSub.name }, { category: null }],
            },
            data: { category: newName },
            select: { id: true },
          });
          if (renamed.length > 0) {
            await syncCategoryLabelForProducts(tx, {
              tenantId,
              productIds: renamed.map((p) => p.id),
              text: newName,
            });
          }
        }
        return updated;
      });
      return this.serializeSub(row);
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") {
        throw new ConflictException(
          `A subcategory named "${name ?? ""}" already exists in this section.`,
        );
      }
      throw e;
    }
  }

  /** Flip active on/off. Deactivation keeps historic product tags intact. */
  async toggleSubcategory(categoryId: string, subId: string) {
    const sub = await this.getSubcategoryOrThrow(categoryId, subId);
    const row = await this.prisma.forTenant().trackedSubcategory.update({
      where: { id: subId },
      data: { active: !sub.active },
      include: WITH_COUNT,
    });
    return this.serializeSub(row);
  }
}
