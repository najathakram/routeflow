import { randomUUID } from "crypto";
import { Injectable, Logger } from "@nestjs/common";
import { findProductLines, flavorInName, isSureOfFamily } from "@routeflow/pricing";
import type { FamilyJoinDto, FamilyRef } from "@routeflow/types";
import { productNameViolation } from "../common/text-cell-guards";
import { PrismaService } from "../prisma/prisma.service";
import { MAX_ROWS } from "./product-families.service";
import { productDisplayName } from "./product-display-name";
import { ProductFamilyLinksService } from "./product-family-links.service";
import { ProductsService } from "./products.service";

/**
 * W-3743 (N6): new products that are saved already join the one family their names fit, in bulk, with the Undo of every link.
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

  /** Never throws: the products are saved. Undefined when no family fits any of them. `via`: see `joinNew`. */
  async join(
    ids: string[],
    actor: { actorId: string | null },
    via?: "auto",
    linkId: string = randomUUID(),
  ): Promise<FamilyJoinDto | undefined> {
    if (!ids.length) return undefined;
    try {
      const { fits, unsure } = await this.look(ids);
      const out: FamilyJoinDto = { linkId, joined: [], unsure };
      const byFamily = new Map<string, typeof fits>();
      for (const p of fits) {
        const { id } = p.families[0];
        byFamily.set(id, [...(byFamily.get(id) ?? []), p]);
      }
      for (const all of byFamily.values()) {
        const [family] = all[0].families;
        for (let i = 0; i < all.length; i += MAX_ROWS) {
          const part = all.slice(i, i + MAX_ROWS);
          // eslint-disable-next-line no-await-in-loop -- one family after another, each in its own transaction
          const done = await this.links
            .joinNew(family, part, out.linkId, actor.actorId, via)
            .catch((err: unknown) => {
              this.products.failureReason("family join", family.id, err);
              return [] as string[];
            });
          for (const { families, ...p } of part) {
            if (done.includes(p.id)) out.joined.push({ id: p.id, name: p.name, family });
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
    // nobody is asked here, so a pack behind the flavor is no reason to join: the card offers those
    const find = (of: typeof rows) =>
      findProductLines(of, [], { families: true, skipsPack: false });
    const byId = new Map(rows.map((r) => [r.id, r]));
    const fits: Array<{ id: string; name: string; flavor: string; families: FamilyRef[] }> = [];
    const unsure: FamilyJoinDto["unsure"] = [];
    for (const { families: near, products } of find(rows)) {
      if (!near.length) continue;
      const linked = rows.filter((r) => near.some((f) => f.id === r.parentProductId));
      const key = (family: string | null, name: string) => `${family} ${name.toLowerCase()}`;
      const names = new Set(
        linked.map((r) => key(r.parentProductId, productDisplayName(r, r.parent?.name))),
      );
      for (const { id, name } of products) {
        // a big import must not hold up everybody else's requests
        // eslint-disable-next-line no-await-in-loop
        await new Promise(setImmediate);
        // each on its own: the others of an import must not make its doubts
        const [own] = find([...linked, byId.get(id)!]);
        if (!own?.families.length) continue;
        const { families } = own;
        const doubts = own.doubts.map((d) => d.why);
        const read = flavorInName(name) ?? "";
        const flavor = productNameViolation({ variantName: read }) ? "" : read;
        const p = { id, name, flavor, families };
        const pack = byId.get(id)!.unitsPerBox == null ? "box" : "pack";
        const why = doubts.includes("families")
          ? "families"
          : doubts.includes("pack")
            ? pack
            : "name";
        const taken = families.find((f) => names.has(key(f.id, name)));
        const isSure = !doubts.length && isSureOfFamily(name, families[0].name);
        if (taken) unsure.push({ ...p, why: "taken", families: [taken] });
        else if (!isSure || !flavor) unsure.push({ ...p, why });
        else fits.push(p);
      }
    }
    return { fits, unsure };
  }
}
