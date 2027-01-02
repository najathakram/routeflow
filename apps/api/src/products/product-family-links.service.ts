import { randomUUID } from "crypto";
import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { AUDIT_ACTIONS } from "../audit/audit-actions.constant";
import { PrismaService } from "../prisma/prisma.service";
import { effectiveCategoryIdsUnder } from "../product-labels/keep-labels-on-reparent";
import type { FamilyRef } from "@routeflow/types";
import type { BulkAssignParentDto, UndoFamilyLinkDto } from "./dto/bulk-assign-parent.dto";
import type { CatalogTx } from "./product-catalog-sync";
import { MAX_ROWS, ProductFamiliesService } from "./product-families.service";
import { lockFamilyRow } from "./family-price";
import { assertNameFree } from "./product-name-rules";
import { RENAME_ENTITY } from "./family-rename";
import {
  assertValidParent,
  isAsLinked,
  LINK_STATE_SELECT,
  linkState,
  writeFamilyAssigned,
  type HeldState,
  type LinkState,
} from "./product-parent";
import { variantNameSave } from "./product-variant-name";
import { ProductsService } from "./products.service";

type Actor = { actorId: string | null; actorName: string | null };
/** One request of a press, as its history row keeps it. */
type Press = { familyId: string; made: boolean; productIds: string[]; via?: "auto" };
type Linked = {
  id: string;
  labelIds: string[];
  category?: string | null;
  before: LinkState;
  after: HeldState;
  isUndone: boolean;
};

/**
 * W-3743: product families in bulk, and the one Undo of a whole press. Every product moves through ProductsService (its
 * bulk loop, and update() for the Undo), each in its own transaction; this service writes only the heading, through its
 * one maker, and one history row a request (entityType ProductLink, entityId = the link id).
 * A family's rename has the same rows (family-rename.ts), so the same Undo takes it back.
 */
@Injectable()
export class ProductFamilyLinksService {
  private readonly logger = new Logger(ProductFamilyLinksService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly products: ProductsService,
    private readonly families: ProductFamiliesService,
  ) {}

  private tenant(): string {
    const t = this.prisma.getTenantId();
    if (!t) throw new BadRequestException({ message: "No tenant context" });
    return t;
  }

  /** POST /products/bulk-assign-parent. A body with neither a name nor a link id is the group window's, as ever. */
  async link(dto: BulkAssignParentDto, actor: Actor) {
    const { parentProductId, assignments } = dto;
    if (parentProductId && !dto.linkId) {
      return this.products.bulkAssignParent({ parentProductId, assignments }, actor);
    }
    if (assignments.length > MAX_ROWS) {
      throw new BadRequestException([`assignments must contain at most ${MAX_ROWS} products`]);
    }
    this.products.assertFlavorNames(assignments); // before a heading is made for them
    const linkId = dto.linkId ?? randomUUID();
    const { made, labelIds, family } = await this.prisma.tenantTransaction((tx: CatalogTx) =>
      this.open(tx, dto, linkId, actor.actorId),
    );
    const result = await this.products.bulkAssignParent(
      { parentProductId: family.id, assignments },
      actor,
      { linkId, labelIds },
    );
    if (made && result.succeeded.length === 0) await this.archiveIfEmpty(family.id);
    return { ...result, linkId, family };
  }

  /** The family of this request, found or made, and the request's history row, in one transaction. */
  private async open(
    tx: CatalogTx,
    dto: BulkAssignParentDto,
    linkId: string,
    actorId: string | null,
    via?: "auto",
  ) {
    const tenantId = this.tenant();
    const productIds = dto.assignments.map((a) => a.id);
    const target = dto.parentProductId
      ? { id: dto.parentProductId, made: false, mark: null }
      : await this.families.findOrMakeFamily(tx, dto.familyName as string, productIds, actorId);
    const { id: familyId, made, mark } = target;
    await assertValidParent(tx, { tenantId, id: null, parentId: familyId });
    const { kind, _count, ...family } = await tx.product.findFirstOrThrow({
      where: { id: familyId, tenantId },
      select: {
        id: true,
        name: true,
        kind: true,
        _count: { select: { variants: { where: { isActive: true } } } },
      },
    });
    // as a heading it could not be picked on an order any more
    if (kind !== "FAMILY" && !_count.variants) {
      throw new ConflictException({
        code: API_ERROR_CODES.NAME_TAKEN,
        message: `There is already a product called "${family.name}". Give the family another name.`,
      });
    }
    const labels = await effectiveCategoryIdsUnder(tx, tenantId, familyId, null);
    const given = mark?.trackedCategoryId ? mark : {}; // so an import knows that no person gave it
    const meta: Press = { familyId, made, productIds, ...(via && { via }), ...given };
    await tx.auditLog.create({
      data: {
        tenantId,
        userId: actorId,
        action: AUDIT_ACTIONS.PRODUCT_FAMILY_LINKED,
        entityType: "ProductLink",
        entityId: linkId,
        meta,
      },
    });
    return { family, kind, made, labelIds: [...(labels ?? [])] };
  }

  /**
   * N6: new products join one family in one transaction: `link` sends each through update(), too slow for an import of
   * hundreds. They are in no family, so they lose no label, and only the name can clash; no price, code, pack or stock is
   * written. Answers who joined: not one changed meanwhile, or whose name the family has. `via` "auto": see `last`.
   */
  async joinNew(
    { id: parentProductId, name: family }: FamilyRef,
    flavors: ReadonlyArray<{ id: string; name: string; flavor: string }>,
    linkId: string,
    actorId: string | null,
    via?: "auto",
  ): Promise<string[]> {
    const tenantId = this.tenant();
    const work = async (tx: CatalogTx) => {
      const assignments: Array<{ id: string; variantName: string }> = [];
      // the names, then the family, then its new products: the lock order of update()
      for (const { id, name, flavor } of [...flavors].sort((a, b) => (a.name < b.name ? -1 : 1))) {
        try {
          // eslint-disable-next-line no-await-in-loop
          await assertNameFree(tx, { tenantId, parentProductId, name, family, excludeId: id });
          assignments.push({ id, variantName: flavor });
        } catch (err) {
          if (!(err instanceof ConflictException)) throw err;
        }
      }
      if (!assignments.length) return [];
      await lockFamilyRow(tx, tenantId, parentProductId);
      const dto = { parentProductId, assignments };
      const { kind, labelIds } = await this.open(tx, dto, linkId, actorId, via);
      const rows: Array<LinkState & { id: string }> = await tx.product.findMany({
        where: { id: { in: assignments.map((a) => a.id) }, tenantId, variants: { none: {} } },
        select: { id: true, ...LINK_STATE_SELECT },
        orderBy: { id: "asc" },
      });
      const joined: string[] = [];
      for (const { id: productId, ...now } of rows) {
        const before = linkState(now);
        const sent = { variantName: assignments.find((a) => a.id === productId)!.variantName };
        const { name, variantName, nameIsWhole } = variantNameSave(
          before,
          family,
          sent,
          true,
        ).names;
        const kindNow = kind === "FAMILY" ? "VARIANT" : before.kind;
        // eslint-disable-next-line no-await-in-loop
        const { count } = await tx.product.updateMany({
          where: { id: productId, tenantId, isActive: true, parentProductId: null, name: now.name },
          data: { name, variantName, nameIsWhole, kind: kindNow, parentProductId },
        });
        if (!count) continue;
        const move = { fromParentId: null, toParentId: parentProductId, via: "auto" as const };
        const after = { name, variantName, nameIsWhole, kind: kindNow, parentProductId };
        const link = { linkId, labelIds, before, after };
        // eslint-disable-next-line no-await-in-loop
        await writeFamilyAssigned(tx, { tenantId, actorId, productId, variantName, ...move, link });
        joined.push(productId);
      }
      return joined;
    };
    return this.prisma.tenantTransaction(work, { timeout: 60_000 });
  }

  /**
   * POST /products/family-links/undo. Puts back name, flavor, mark, family and kind of every product that still holds what
   * the link wrote. Any other one stays in its family and is listed. Ordered by id, so a caller that goes on from `next`
   * reaches the end whatever stays.
   */
  async undo(dto: UndoFamilyLinkDto, actor: Actor) {
    const { presses, linked } = await this.read(dto.linkId);
    if (!presses.length) throw new NotFoundException("Nothing to undo");
    const rest = linked.filter((p) => !dto.after || p.id > dto.after);
    const part = rest.slice(0, MAX_ROWS);
    const done: string[] = [];
    const kept: { id: string; name: string; reason: string }[] = [];
    const headings = new Map<string, boolean>(); // the families they go back to: did this Undo switch it on?
    for (const { id, labelIds, category, before, after, isUndone } of part) {
      try {
        if (!isUndone) {
          const home = before.parentProductId;
          // eslint-disable-next-line no-await-in-loop
          if (home && !headings.has(home)) headings.set(home, await this.reopen(home, actor));
          // eslint-disable-next-line no-await-in-loop -- one at a time, each in its own transaction, as the link
          await this.products.update(id, { parentProductId: home } as never, {
            ...actor,
            packPrecondition: "internal",
            reparentVia: "undo",
            suppressEmit: true,
            names: before,
            link: { linkId: dto.linkId, labelIds, category, back: { before, after } },
          });
        }
        done.push(id);
      } catch (err) {
        const now = await this.prisma.forTenant().product.findFirst({ where: { id } });
        const reason = this.products.failureReason("family link undo", id, err);
        // another Undo of the same press was first: it is back
        if (now && isAsLinked(now, before)) done.push(id);
        else kept.push({ id, name: now?.name ?? after.name, reason });
      }
    }
    if (done.length > 0) this.products.emitCatalogBulkChanged();
    const left = rest.length - part.length;
    const made = left === 0 ? presses.filter((p) => p.made).map((p) => p.familyId) : [];
    const opened = [...headings.keys()].filter((id) => headings.get(id));
    // eslint-disable-next-line no-await-in-loop
    for (const id of new Set([...made, ...opened])) await this.archiveIfEmpty(id, actor);
    return { done, kept, left, next: left > 0 ? part[part.length - 1].id : null };
  }

  /**
   * GET /products/family-links/last: the newest press of this business with a product an Undo would still put back. A file
   * import counts as one: its note goes with the page. A single new product (N6, "auto") must not take the card's Undo.
   */
  async last() {
    const tenantId = this.tenant();
    const seen: string[] = [];
    while (seen.length < 20) {
      // eslint-disable-next-line no-await-in-loop -- nearly always the first one
      const press = await this.prisma.forTenant().auditLog.findFirst({
        where: {
          tenantId,
          entityType: "ProductLink",
          entityId: { notIn: seen },
          meta: { path: ["via"], equals: Prisma.DbNull },
        },
        orderBy: { createdAt: "desc" },
        select: { entityId: true, createdAt: true },
      });
      if (!press?.entityId) break;
      // eslint-disable-next-line no-await-in-loop
      const { linked } = await this.read(press.entityId);
      const open = linked.filter((p) => !p.isUndone);
      // eslint-disable-next-line no-await-in-loop
      const rows = await this.prisma.forTenant().product.findMany({
        where: { id: { in: open.map((p) => p.id) } },
        select: { id: true, ...LINK_STATE_SELECT },
      });
      const held = open.filter((p) => rows.some((r) => r.id === p.id && isAsLinked(r, p.after)));
      if (held.length > 0) {
        const families = new Set(held.map((p) => p.after.parentProductId)).size;
        return {
          last: { linkId: press.entityId, at: press.createdAt, families, products: held.length },
        };
      }
      seen.push(press.entityId);
    }
    return { last: null };
  }

  /** A press: its requests, and what each product had before and after, by product id. */
  private async read(linkId: string): Promise<{ presses: Press[]; linked: Linked[] }> {
    const tenantId = this.tenant();
    const log = this.prisma.forTenant().auditLog;
    const presses = (
      await log.findMany({
        where: { tenantId, entityType: { in: ["ProductLink", RENAME_ENTITY] }, entityId: linkId },
        select: { meta: true },
      })
    ).map((r) => r.meta as unknown as Press);
    const rows = await log.findMany({
      where: {
        tenantId,
        entityType: "Product",
        entityId: { in: [...new Set(presses.flatMap((p) => p.productIds))] },
        action: {
          in: [AUDIT_ACTIONS.PRODUCT_FAMILY_ASSIGNED, AUDIT_ACTIONS.PRODUCT_FAMILY_RENAMED],
        },
      },
      orderBy: { createdAt: "asc" },
      select: { entityId: true, action: true, meta: true },
    });
    const linked = new Map<string, Linked>();
    for (const { entityId, action, meta } of rows) {
      const id = entityId as string;
      const row = meta as unknown as Linked & { linkId?: string; undoOf?: string };
      const was = linked.get(id);
      const isRename = action === AUDIT_ACTIONS.PRODUCT_FAMILY_RENAMED;
      if (row.linkId === linkId) {
        if (!isRename && row.after) row.after.names = [row.after.name]; // a rename's own Undo takes back no later rename
        linked.set(id, { ...row, id, isUndone: false });
      } else if (row.undoOf === linkId && was) was.isUndone = true;
      else if (isRename && was?.after.names?.includes(row.before.name)) {
        was.after.names.push(row.after.name);
      }
    }
    return { presses, linked: [...linked.values()].sort((a, b) => (a.id < b.id ? -1 : 1)) };
  }

  /** Switches a heading on again that an Undo archived and nobody changed since. One a person archived stays off. */
  private async reopen(id: string, { actorId }: Actor): Promise<boolean> {
    const db = this.prisma.forTenant();
    const off = await db.product.findFirst({ where: { id, isActive: false } });
    if (!off) return false;
    const action = AUDIT_ACTIONS.PRODUCT_FAMILY_UNDO_ARCHIVED;
    const meta = { equals: { archivedAt: off.updatedAt.toISOString() } };
    const where = { tenantId: this.tenant(), entityType: "Product", entityId: id, action, meta };
    if (!(await db.auditLog.findFirst({ where, select: { id: true } }))) return false;
    try {
      await this.families.reactivateFamilyContainer(id, actorId, undefined, "undo");
    } catch (err) {
      const { code } = (err as { response?: { code?: string } }).response ?? {};
      if (code !== API_ERROR_CODES.FAMILY_ROWS_CONFLICT) throw err;
      // the name can be its own: another Undo switched it on first
      if (await db.product.findFirst({ where: { id, isActive: true } })) return false;
      const message = `The family can't come back: another product is already called "${off.name}"`;
      throw new ConflictException({ code, message });
    }
    return true;
  }

  /** A heading a press made and nobody is in: archived, never deleted. An Undo leaves a row, so `reopen` knows it. */
  private async archiveIfEmpty(id: string, undoneBy?: Actor): Promise<void> {
    const empty = await this.prisma.forTenant().product.findFirst({
      where: { id, isActive: true, variants: { none: {} } },
      select: { id: true },
    });
    if (!empty) return;
    try {
      const { updatedAt } = await this.products.remove(id);
      if (!undoneBy) return;
      const meta = { archivedAt: updatedAt.toISOString() };
      const action = AUDIT_ACTIONS.PRODUCT_FAMILY_UNDO_ARCHIVED;
      const heading = { entityType: "Product", entityId: id };
      await this.prisma.forTenant().auditLog.create({
        data: { tenantId: this.tenant(), userId: undoneBy.actorId, action, ...heading, meta },
      });
    } catch (err) {
      this.products.failureReason("archive empty family", id, err);
    }
  }
}
