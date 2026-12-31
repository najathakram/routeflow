import { randomUUID } from "crypto";
import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from "@nestjs/common";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { AUDIT_ACTIONS } from "../audit/audit-actions.constant";
import { PrismaService } from "../prisma/prisma.service";
import { effectiveCategoryIdsUnder } from "../product-labels/keep-labels-on-reparent";
import type { BulkAssignParentDto, UndoFamilyLinkDto } from "./dto/bulk-assign-parent.dto";
import type { CatalogTx } from "./product-catalog-sync";
import { MAX_ROWS, ProductFamiliesService } from "./product-families.service";
import { RENAME_ENTITY } from "./family-rename";
import {
  assertValidParent,
  isAsLinked,
  LINK_STATE_SELECT,
  type HeldState,
  type LinkState,
} from "./product-parent";
import { ProductsService } from "./products.service";

type Actor = { actorId: string | null; actorName: string | null };
/** One request of a press, as its history row keeps it. */
type Press = { familyId: string; made: boolean; productIds: string[] };
type Linked = {
  id: string;
  labelIds: string[];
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
  ) {
    const tenantId = this.tenant();
    const productIds = dto.assignments.map((a) => a.id);
    const { id: familyId, made } = dto.parentProductId
      ? { id: dto.parentProductId, made: false }
      : await this.families.findOrMakeFamily(tx, dto.familyName as string, productIds, actorId);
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
    const meta: Press = { familyId, made, productIds };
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
    return { family, made, labelIds: [...(labels ?? [])] };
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
    for (const { id, labelIds, before, after, isUndone } of part) {
      try {
        if (!isUndone) {
          // eslint-disable-next-line no-await-in-loop -- one at a time, each in its own transaction, as the link
          await this.products.update(id, { parentProductId: before.parentProductId } as never, {
            ...actor,
            packPrecondition: "internal",
            reparentVia: "undo",
            suppressEmit: true,
            names: before,
            link: { linkId: dto.linkId, labelIds, back: { before, after } },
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
    if (left === 0) {
      const made = new Set(presses.filter((p) => p.made).map((p) => p.familyId));
      // eslint-disable-next-line no-await-in-loop
      for (const id of made) await this.archiveIfEmpty(id);
    }
    return { done, kept, left, next: left > 0 ? part[part.length - 1].id : null };
  }

  /** GET /products/family-links/last: the newest press of this business with a product an Undo would still put back. */
  async last() {
    const tenantId = this.tenant();
    const seen: string[] = [];
    while (seen.length < 20) {
      // eslint-disable-next-line no-await-in-loop -- nearly always the first one
      const press = await this.prisma.forTenant().auditLog.findFirst({
        where: { tenantId, entityType: "ProductLink", entityId: { notIn: seen } },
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

  /** A heading a press made and nobody is in: archived, never deleted. */
  private async archiveIfEmpty(id: string): Promise<void> {
    const empty = await this.prisma.forTenant().product.findFirst({
      where: { id, isActive: true, variants: { none: {} } },
      select: { id: true },
    });
    if (!empty) return;
    await this.products
      .remove(id)
      .catch((err: unknown) => this.products.failureReason("archive empty family", id, err));
  }
}
