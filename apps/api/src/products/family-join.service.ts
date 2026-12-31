import { randomUUID } from "crypto";
import { Injectable, Logger } from "@nestjs/common";
import { findProductLines, flavorInName } from "@routeflow/pricing";
import type { FamilyJoinDto, FamilyRef } from "@routeflow/types";
import { productNameViolation } from "../common/text-cell-guards";
import { PrismaService } from "../prisma/prisma.service";
import { MAX_ROWS } from "./product-families.service";
import { ProductFamilyLinksService } from "./product-family-links.service";
import { ProductsService } from "./products.service";

/**
 * W-3743 (N6): new products that are saved already join the one family their names fit, through the bulk link and its Undo.
 * Only a family that has a flavor of that name is found; none is ever made here. Any doubt leaves the product on its own.
 */
@Injectable()
export class FamilyJoinService {
  private readonly logger = new Logger(FamilyJoinService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly links: ProductFamilyLinksService,
    private readonly products: ProductsService,
  ) {}

  /** Never throws: the products are saved. Undefined when no family fits any of them. */
  async join(
    ids: string[],
    actor: { actorId: string | null; actorName: string | null },
  ): Promise<FamilyJoinDto | undefined> {
    if (!ids.length) return undefined;
    try {
      const { fits, unsure } = await this.look(ids);
      const out: FamilyJoinDto = { linkId: randomUUID(), joined: [], unsure };
      const byFamily = new Map<string, typeof fits>();
      for (const p of fits) {
        const { id } = p.families[0];
        byFamily.set(id, [...(byFamily.get(id) ?? []), p]);
      }
      for (const [parentProductId, all] of byFamily) {
        for (let i = 0; i < all.length; i += MAX_ROWS) {
          const part = all.slice(i, i + MAX_ROWS);
          const assignments = part.map(({ id, flavor }) => ({
            id,
            variantName: flavor,
            seenParentId: null,
          }));
          // eslint-disable-next-line no-await-in-loop -- each product in its own transaction, as every bulk link
          const done = await this.links
            .link({ parentProductId, linkId: out.linkId, assignments }, actor, "auto")
            .then((r) => new Set(r.succeeded))
            .catch((err: unknown) => {
              this.products.failureReason("family join", parentProductId, err);
              return new Set<string>();
            });
          for (const { families, ...p } of part) {
            if (done.has(p.id)) out.joined.push({ id: p.id, name: p.name, family: families[0] });
            else out.unsure.push({ ...p, why: "failed", families });
          }
        }
      }
      if (out.joined.length) this.products.emitCatalogBulkChanged();
      return out.joined.length || out.unsure.length ? out : undefined;
    } catch (err) {
      this.logger.warn(`family join skipped: ${err instanceof Error ? err.message : String(err)}`);
      return undefined;
    }
  }

  /** One read of the flavors of all families and the new products: names and box sizes only. */
  private async look(ids: string[]) {
    const rows = await this.prisma.forTenant().product.findMany({
      where: { isActive: true, OR: [{ id: { in: ids } }, { parent: { isActive: true } }] },
      select: {
        id: true,
        name: true,
        nameIsWhole: true,
        kind: true,
        unitsPerBox: true,
        parentProductId: true,
        parent: { select: { name: true } },
      },
    });
    const find = (of: typeof rows) => findProductLines(of, [], { families: true });
    const byId = new Map(rows.map((r) => [r.id, r]));
    const fits: Array<{ id: string; name: string; flavor: string; families: FamilyRef[] }> = [];
    const unsure: FamilyJoinDto["unsure"] = [];
    for (const { families: near, products } of find(rows)) {
      if (!near.length) continue;
      const linked = rows.filter((r) => near.some((f) => f.id === r.parentProductId));
      for (const { id, name } of products) {
        const read = flavorInName(name) ?? "";
        // "Acme 7 Broom" and the family "Acme 7 Cola" begin the same: what the family says further on must be there too
        const families = near.filter((f) =>
          name.toLowerCase().includes((flavorInName(f.name) ?? "").toLowerCase()),
        );
        if (!families.length) continue;
        // a big import must not hold up everybody else's requests
        // eslint-disable-next-line no-await-in-loop
        await new Promise(setImmediate);
        // each on its own: the others of an import must not make its doubts
        const own = linked.filter((r) => families.some((f) => f.id === r.parentProductId));
        const doubts = find([...own, byId.get(id)!])[0].doubts.map((d) => d.why);
        const flavor = productNameViolation({ variantName: read }) ? "" : read;
        const p = { id, name, flavor, families };
        const why = (["families", "pack"] as const).find((w) => doubts.includes(w));
        if (doubts.length || !read) unsure.push({ ...p, why: why ?? "name" });
        else fits.push(p);
      }
    }
    return { fits, unsure };
  }
}
