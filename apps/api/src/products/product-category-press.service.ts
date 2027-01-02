import { BadRequestException, Injectable } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import type { BulkSetCategoryResult, UndoSetCategoryResult } from "@routeflow/types";
import { AUDIT_ACTIONS } from "../audit/audit-actions.constant";
import { requestAuditActor } from "../audit/request-actor";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { assertSafeProductCategory } from "../common/text-cell-guards";
import { PrismaService } from "../prisma/prisma.service";
import { PromotionsService } from "../promotions/promotions.service";
import {
  labelIdForText,
  labelNameKey,
  lockLabelCategoriesForText,
  lockLabelCategory,
  syncCategoryLabelForProducts,
  takeBackIncludes,
} from "../product-categories/label-writer";
import { isTenantAdmin, labelHasActiveFederalRule } from "../selling-restrictions-admin/rule-lock";
import type { BulkSetCategoryDto } from "./dto/bulk-set-category.dto";
import type { CatalogTx } from "./product-catalog-sync";
import { productDisplayName } from "./product-display-name";
import { ProductsService } from "./products.service";
import { lockProductsForCategoryWrite } from "./recipe-category-guard";

const pressRow = (tenantId: string, pressId: string, action: string) => {
  return { tenantId, entityType: "ProductCategoryPress", entityId: pressId, action };
};
type PressRow = ReturnType<typeof pressRow>;
const SELECT = {
  id: true,
  name: true,
  variantName: true,
  nameIsWhole: true,
  parentProductId: true,
  category: true,
  trackedSubcategoryId: true,
  parent: { select: { name: true } },
} as const;
type Change = { id: string; from: string | null; to: string | null };

/**
 * W-4027: one category for the products that can take it, in ONE transaction, and the one Undo of that press. Like a
 * family link, a press is a history row (entityId = the press id); each product it changed has a row of its own.
 */
@Injectable()
export class ProductCategoryPressService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly products: ProductsService,
    private readonly promotions: PromotionsService,
  ) {}

  async set({ pressId, ids: sent, category: typed }: BulkSetCategoryDto, user: JwtPayload) {
    assertSafeProductCategory(typed);
    const ids = [...new Set(sent)];
    return this.write<BulkSetCategoryResult>(async (tx, tenantId) => {
      await lockLabelCategoriesForText(tx, tenantId, [typed]); // the label before the products, as everywhere
      const press = pressRow(tenantId, pressId, AUDIT_ACTIONS.PRODUCT_CATEGORY_SET);
      const { first, rows } = await this.begin(tx, press, ids);
      if (first) return { out: first };
      const { to, isNew } = await this.spelling(tx, tenantId, typed);
      const others = rows.filter((r) => r.category !== to);
      // its regulated type gives the category: a save of it alone keeps the type's too
      const regulated = others.filter((r) => r.trackedSubcategoryId).map((r) => r.shown);
      const moving = others.filter((r) => !r.trackedSubcategoryId);
      const unchanged = rows.length - others.length;
      const gone = ids.length - rows.length;
      const out = { category: to, isNew, changed: moving.length, unchanged, regulated, gone };
      if (!moving.length) return { out };

      const where = { id: { in: moving.map((r) => r.id) }, tenantId };
      await tx.product.updateMany({ where, data: { category: to } });
      // only a new name, as in ProductsService.update: another spelling brings no removed label back
      const renamed = moving.filter((r) => labelNameKey(r.category) !== labelNameKey(to));
      const { addedProductIds } = await syncCategoryLabelForProducts(tx, {
        tenantId,
        productIds: renamed.map((r) => r.id),
        text: to,
        actor: { id: user.sub ?? null, name: user.username ?? null },
      });
      const changes = moving.map((r) => ({ id: r.id, from: r.category, to }));
      const label = { id: await labelIdForText(tx, tenantId, to), on: addedProductIds };
      await this.log(tx, press, { to, changes, label, result: out }, changes);
      return { out, wrote: true };
    });
  }

  /** Of the spellings of one name, the first that applies. A deal matches its category to the letter. */
  private async spelling(tx: CatalogTx, tenantId: string, typed: string) {
    const same = (rows: { category: string | null }[]) =>
      rows.flatMap((r) => (labelNameKey(r.category) === labelNameKey(typed) ? [r.category!] : []));
    const onlyOne = (names: string[]) => (new Set(names).size === 1 ? names[0] : undefined);
    const now = new Date();
    const notEnded = (await this.promotions.findAll(tx)).filter(
      (d) => d.scope === "CATEGORY" && d.endsAt >= now,
    );
    const live = notEnded.filter((d) => d.isActive);
    const deals = same(live);
    const running = same(live.filter((d) => d.startsAt <= now)); // as a sale does (activeForCatalog)
    const orderBy = [{ _count: { category: "desc" } }, { category: "asc" }];
    const used = same(await tx.product.groupBy({ by: ["category"], where: { tenantId }, orderBy }));
    const to =
      (same(notEnded).includes(typed) && typed) || // running, coming or paused
      onlyOne(running) ||
      (!running.length && onlyOne(deals)) || // coming
      (used.includes(typed) && typed) ||
      used[0]?.trim() || // the most used
      typed;
    return { to, isNew: !used.length };
  }

  /** Puts back what each product had, if it still has what the press wrote. Any other one stays and is named. */
  async undo(pressId: string, user: JwtPayload) {
    return this.write<UndoSetCategoryResult>(async (tx, tenantId) => {
      const where = pressRow(tenantId, pressId, AUDIT_ACTIONS.PRODUCT_CATEGORY_SET);
      const row = await this.saved(tx, where);
      if (!row) return { out: { changed: 0, kept: [] } };
      const done = row.meta;
      const { id: categoryId, on } = done.label;
      if (on.length) await lockLabelCategory(tx, tenantId, categoryId); // before the products
      const from = new Map((done.changes as Change[]).map((c) => [c.id, c.from]));
      const press = pressRow(tenantId, pressId, AUDIT_ACTIONS.PRODUCT_CATEGORY_UNDONE);
      const { first, rows } = await this.begin(tx, press, [...from.keys()]);
      if (first) return { out: first };
      const back = rows.filter((r) => r.category === done.to && !r.trackedSubcategoryId);
      const changes = back.map((r) => ({ id: r.id, from: done.to, to: from.get(r.id) ?? null }));
      for (const category of new Set(changes.map((c) => c.to))) {
        const id = { in: changes.filter((c) => c.to === category).map((c) => c.id) };
        // eslint-disable-next-line no-await-in-loop -- one write for each category there was
        await tx.product.updateMany({ where: { id, tenantId }, data: { category } });
      }
      // a label under an all-customer rule is an admin's to take off, here too
      const may =
        isTenantAdmin(user) || !(await labelHasActiveFederalRule(tx, tenantId, categoryId));
      const productIds = back.map((r) => r.id).filter((id) => on.includes(id));
      const by = { tenantId, categoryId, text: done.to, at: row.createdAt };
      if (may && productIds.length) await takeBackIncludes(tx, { ...by, productIds });
      const still = { categoryId, productId: { in: productIds }, mode: "INCLUDE" as const };
      const count = () => tx.productCategoryLabel.count({ where: { tenantId, ...still } });
      const left = productIds.length && (await count()); // without one there may be no label at all
      const label = left ? { name: done.to, on: left, admin: !may } : undefined;
      const kept = rows.filter((r) => !back.includes(r) && r.category !== from.get(r.id));
      const out = { changed: back.length, kept: kept.map((r) => r.shown), ...(label && { label }) };
      await this.log(tx, press, { result: out }, changes);
      return { out, wrote: true };
    });
  }

  /** One transaction; the open pages hear of it when it wrote something. */
  private async write<T>(
    fn: (tx: CatalogTx, tenantId: string) => Promise<{ out: T; wrote?: boolean }>,
  ): Promise<T> {
    const tenantId = this.prisma.getTenantId();
    if (!tenantId) throw new BadRequestException({ message: "No tenant context" });
    const { out, wrote } = await this.prisma.tenantTransaction(
      (tx: CatalogTx) => fn(tx, tenantId),
      { timeout: 60_000 }, // 1,000 products
    );
    if (wrote) this.products.emitCatalogBulkChanged();
    return out;
  }

  /** What this press wrote in its row, once it is there. */
  private async saved(tx: CatalogTx, where: PressRow) {
    return tx.auditLog.findFirst({ where, select: { meta: true, createdAt: true } });
  }

  /** Locks the products. A repeat gets the `first` answer, decided under the locks; else the products as they are. */
  private async begin(tx: CatalogTx, press: PressRow, ids: string[]) {
    await lockProductsForCategoryWrite(tx, press.tenantId, ids);
    const first = (await this.saved(tx, press))?.meta.result;
    const where = { id: { in: first ? [] : ids }, tenantId: press.tenantId };
    const rows: Prisma.ProductGetPayload<{ select: typeof SELECT }>[] = await tx.product.findMany({
      where,
      select: SELECT,
      orderBy: { name: "asc" },
    });
    return {
      first,
      rows: rows.map((r) => ({ ...r, shown: productDisplayName(r, r.parent?.name) })),
    };
  }

  /** The press's own row, and one on each product it changed. */
  private async log(tx: CatalogTx, press: PressRow, meta: object, changes: Change[]) {
    const { userId, impersonatedBy } = requestAuditActor();
    const row = { ...press, userId, impersonatedBy };
    const each = changes.map(({ id, ...was }) => {
      return {
        ...row,
        entityType: "Product",
        entityId: id,
        meta: { pressId: press.entityId, ...was },
      };
    });
    await tx.auditLog.createMany({ data: [{ ...row, meta }, ...each] });
  }
}
