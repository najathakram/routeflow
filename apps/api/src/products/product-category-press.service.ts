import { BadRequestException, Injectable } from "@nestjs/common";
import type { BulkSetCategoryResult, UndoSetCategoryResult } from "@routeflow/types";
import { AUDIT_ACTIONS } from "../audit/audit-actions.constant";
import { auditIdentity } from "../audit/request-actor";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { assertSafeProductCategory } from "../common/text-cell-guards";
import { PrismaService } from "../prisma/prisma.service";
import {
  labelNameKey,
  lockLabelCategoriesForText,
  syncCategoryLabelForProducts,
} from "../product-categories/label-writer";
import type { BulkSetCategoryDto } from "./dto/bulk-set-category.dto";
import type { CatalogTx } from "./product-catalog-sync";
import { productDisplayName, type DisplayNameProduct } from "./product-display-name";
import { ProductsService } from "./products.service";
import { lockProductsForCategoryWrite } from "./recipe-category-guard";

const ENTITY = "ProductCategoryPress";
const { PRODUCT_CATEGORY_SET: SET, PRODUCT_CATEGORY_UNDONE: UNDONE } = AUDIT_ACTIONS;
type Stage = { tenantId: string; pressId: string; action: typeof SET | typeof UNDONE };
/** `before`: what each changed product had, blank as it was stored. */
type Press = { to: string; before: Array<{ id: string; from: string | null }> };
type Row = Press["before"][number] & { to: string | null };

/**
 * W-4027: one category for many products in ONE transaction, and the one Undo of that press. Like a family link, a press
 * is a history row (entityId = the press id); each product it changed has a row of its own.
 */
@Injectable()
export class ProductCategoryPressService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly products: ProductsService,
  ) {}

  async set(
    { pressId, ids, category: to }: BulkSetCategoryDto,
    user: JwtPayload,
  ): Promise<BulkSetCategoryResult> {
    assertSafeProductCategory(to);
    return this.write(async (tx, tenantId) => {
      await lockLabelCategoriesForText(tx, tenantId, [to]); // the label before the products, as everywhere
      await lockProductsForCategoryWrite(tx, tenantId, ids);
      const first = await this.saved<Press & { result: BulkSetCategoryResult }>(tx, {
        tenantId,
        pressId,
        action: SET,
      });
      if (first) return first.result;
      const rows = await this.read(tx, tenantId, ids);
      const moving = rows.filter((r) => r.category !== to);
      // its regulated type gives the category: a save of it alone keeps the type's too
      const regulated = moving.filter((r) => r.trackedSubcategoryId).map((r) => r.shown);
      const gone = ids.length - rows.length;
      if (regulated.length || gone) return { changed: 0, unchanged: 0, regulated, gone };

      const changed = moving.map((r) => r.id);
      await tx.product.updateMany({
        where: { id: { in: changed }, tenantId },
        data: { category: to },
      });
      await syncCategoryLabelForProducts(tx, {
        tenantId,
        // only a new name, as in ProductsService.update: another spelling brings no removed label back
        productIds: moving
          .filter((r) => labelNameKey(r.category) !== labelNameKey(to))
          .map((r) => r.id),
        text: to,
        actor: { id: user.sub ?? null, name: user.username ?? null },
      });
      const before = moving.map((r) => ({ id: r.id, from: r.category }));
      const result = {
        changed: changed.length,
        unchanged: rows.length - changed.length,
        regulated,
        gone,
      };
      const each = before.map((b) => ({ ...b, to }));
      await this.log(tx, user, { tenantId, pressId, action: SET }, { to, before, result }, each);
      return result;
    });
  }

  /** Puts back what each product had, if it still has what the press wrote. Any other one stays and is named. */
  async undo(pressId: string, user: JwtPayload): Promise<UndoSetCategoryResult> {
    return this.write(async (tx, tenantId) => {
      const press = await this.saved<Press>(tx, { tenantId, pressId, action: SET });
      if (!press) return { changed: 0, kept: [] };
      const from = new Map(press.before.map((b) => [b.id, b.from]));
      await lockProductsForCategoryWrite(tx, tenantId, [...from.keys()]);
      const first = await this.saved<{ result: UndoSetCategoryResult }>(tx, {
        tenantId,
        pressId,
        action: UNDONE,
      });
      if (first) return first.result;
      const rows = await this.read(tx, tenantId, [...from.keys()]);
      const back = rows.filter((r) => r.category === press.to && !r.trackedSubcategoryId);
      for (const category of new Set(back.map((r) => from.get(r.id) ?? null))) {
        const id = { in: back.filter((r) => from.get(r.id) === category).map((r) => r.id) };
        // eslint-disable-next-line no-await-in-loop -- one write for each category there was
        await tx.product.updateMany({ where: { id, tenantId }, data: { category } });
      }
      const kept = rows.filter((r) => !back.includes(r) && r.category !== from.get(r.id));
      const result = { changed: back.length, kept: kept.map((r) => r.shown) };
      const each = back.map((r) => ({ id: r.id, from: press.to, to: from.get(r.id) ?? null }));
      await this.log(tx, user, { tenantId, pressId, action: UNDONE }, { result }, each);
      return result;
    });
  }

  private async write<T>(fn: (tx: CatalogTx, tenantId: string) => Promise<T>): Promise<T> {
    const tenantId = this.prisma.getTenantId();
    if (!tenantId) throw new BadRequestException({ message: "No tenant context" });
    const out = await this.prisma.tenantTransaction((tx: CatalogTx) => fn(tx, tenantId), {
      timeout: 60_000, // 1,000 products
    });
    this.products.emitCatalogBulkChanged();
    return out;
  }

  /** The row of this press, once it is written: what a repeat answers. */
  private async saved<T>(
    tx: CatalogTx,
    { pressId: entityId, ...stage }: Stage,
  ): Promise<T | undefined> {
    const where = { ...stage, entityType: ENTITY, entityId };
    return (await tx.auditLog.findFirst({ where, select: { meta: true } }))?.meta;
  }

  private async read(tx: CatalogTx, tenantId: string, ids: string[]) {
    const rows = await tx.product.findMany({
      where: { id: { in: ids }, tenantId },
      select: {
        id: true,
        name: true,
        variantName: true,
        nameIsWhole: true,
        parentProductId: true,
        category: true,
        trackedSubcategoryId: true,
        parent: { select: { name: true } },
      },
      orderBy: { name: "asc" },
    });
    type Found = DisplayNameProduct & { id: string; category: string | null };
    type Kept = Found & { trackedSubcategoryId: string | null; parent: { name: string } | null };
    return (rows as Kept[]).map((r) => ({ ...r, shown: productDisplayName(r, r.parent?.name) }));
  }

  /** The press's own row, and one on each product it changed. */
  private async log(
    tx: CatalogTx,
    user: JwtPayload,
    { pressId, ...stage }: Stage,
    meta: object,
    changed: Row[],
  ): Promise<void> {
    const { sub, role, impersonatedBy } = user;
    const who = { ...auditIdentity(sub ?? null, role ?? null, impersonatedBy ?? null), ...stage };
    const each = changed.map(({ id, ...was }) => {
      return { ...who, entityType: "Product", entityId: id, meta: { pressId, ...was } };
    });
    const press = { ...who, entityType: ENTITY, entityId: pressId, meta };
    await tx.auditLog.createMany({ data: [press, ...each] });
  }
}
