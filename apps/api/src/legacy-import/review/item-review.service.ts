import { BadRequestException, Injectable, NotFoundException } from "@nestjs/common";
import type { LegacySalesLineKindValue } from "@routeflow/types/api/enums";
import type { LegacyItemReviewList } from "@routeflow/types/api/legacy-item-review";
import { uniqueViolationConstraints } from "../../common/prisma-unique";
import { asLadderProduct } from "../../products/line-units";
import { PrismaService } from "../../prisma/prisma.service";
import { isExcluded, itemSourceKey, resolveItem, suggestKind } from "../match";
import { confirmedUnit, suggestUnit, unitText } from "../match/item-unit";
import { LEGACY_SOURCE } from "../stage/stage-constants";

export interface ConfirmMatchInput {
  sourceItemKey: string;
  productId?: string;
  ignore?: boolean;
}

/** A super admin has no business context and `forTenant()` with none reads across businesses: refuse first. */
function tenantOrRefuse(prisma: Pick<PrismaService, "getTenantId">): string {
  const id = prisma.getTenantId();
  if (id) return id;
  throw new BadRequestException("A tenant context is required.");
}

/**
 * W-1437 PR-12: item review, staged history only. Every write is one SourceItemAlias row (the match, the kind, the unit a
 * person confirmed); no product, stock, ledger, customer or email write happens here.
 */
@Injectable()
export class ItemReviewService {
  constructor(private readonly prisma: PrismaService) {}

  private requireTenant(): string {
    return tenantOrRefuse(this.prisma);
  }

  async items(): Promise<LegacyItemReviewList> {
    this.requireTenant();
    const t = this.prisma.forTenant();
    const [lines, products, aliases] = await Promise.all([
      t.legacySalesLine.findMany({
        where: { sourceItemKey: { not: null } },
        select: { sourceItemKey: true, unitPrice: true },
        orderBy: [{ docDate: "desc" }, { id: "asc" }],
      }),
      t.product.findMany({
        select: {
          id: true,
          name: true,
          unit: true,
          pricePerUnit: true,
          unitsPerBox: true,
          baseUnitLabel: true,
          packLabel: true,
        },
      }),
      t.sourceItemAlias.findMany({ where: { source: LEGACY_SOURCE } }),
    ]);
    const per = new Map<string, { lines: number; price: number | null }>();
    for (const l of lines as { sourceItemKey: string; unitPrice: unknown }[]) {
      const e = per.get(l.sourceItemKey) ?? { lines: 0, price: null };
      e.lines += 1;
      if (e.price === null && l.unitPrice != null) e.price = Number(l.unitPrice);
      per.set(l.sourceItemKey, e);
    }
    const rows = [...per.entries()].map(([key, e]) => {
      const m = resolveItem(key, products, aliases);
      // a kind-or-unit-only alias is not a match, but what a person marked still stands
      const own = (aliases as any[]).find((a) => a.sourceItemKey === m.sourceKey);
      const itemKind = (own?.kind ?? null) as LegacySalesLineKindValue | null;
      const unit = confirmedUnit(own?.unitLabel);
      const p = (products as any[]).find((x) => x.id === m.productId) ?? null;
      const ladder = p ? asLadderProduct(p) : null;
      return {
        sourceItemKey: m.sourceKey,
        lines: e.lines,
        match: m.kind,
        productId: m.productId,
        ignore: m.ignore,
        itemKind,
        suggestedKind: suggestKind(key),
        excluded: isExcluded(key, itemKind),
        unitLabel: unit.unitLabel,
        unitText: unitText(unit.unitLabel),
        suggestions: m.suggestions.map(({ productId, name }) => ({ productId, name })),
        suggestedUnit: suggestUnit({
          sourcePrice: e.price,
          ladder,
          boxed: (ladder?.unitsPerBox ?? 0) > 1,
        }),
      };
    });
    return { items: rows };
  }

  async confirmMatch(userId: string, input: ConfirmMatchInput) {
    const hasProduct = !!input.productId;
    if (hasProduct === !!input.ignore) {
      throw new BadRequestException("Choose a product, or ignore the item, not both.");
    }
    if (hasProduct) {
      this.requireTenant();
      const p = await this.prisma.forTenant().product.findFirst({ where: { id: input.productId } });
      if (!p) throw new NotFoundException("Product not found.");
    }
    const match = { productId: input.productId ?? null, ignore: !!input.ignore };
    return this.save(userId, input.sourceItemKey, match);
  }

  async setKind(userId: string, input: { sourceItemKey: string; kind: LegacySalesLineKindValue }) {
    return this.save(userId, input.sourceItemKey, { kind: input.kind });
  }

  async setUnit(userId: string, input: { sourceItemKey: string; unitLabel: string }) {
    const { unitLabel } = confirmedUnit(input.unitLabel);
    if (!unitLabel) throw new BadRequestException("A unit is required.");
    return this.save(userId, input.sourceItemKey, { unitLabel });
  }

  /**
   * The only write of this module: one alias row, keyed by tenant, source and the full source name, inside
   * `tenantTransaction` (SA-1338). Two first writes of one key race: the loser's P2002 is re-run as a plain update.
   */
  private async save(
    userId: string,
    rawKey: string,
    patch: Record<string, unknown>,
  ): Promise<void> {
    const tenantId = this.requireTenant();
    const sourceItemKey = itemSourceKey(rawKey);
    if (!sourceItemKey) throw new BadRequestException("An item name is required.");
    const key = {
      tenantId_source_sourceItemKey: { tenantId, source: LEGACY_SOURCE, sourceItemKey },
    };
    try {
      await this.prisma.tenantTransaction((tx: any) =>
        tx.sourceItemAlias.upsert({
          where: key,
          update: patch,
          create: {
            tenantId,
            source: LEGACY_SOURCE,
            sourceItemKey,
            sourceItemText: sourceItemKey,
            productId: null,
            ignore: false,
            createdById: userId,
            ...patch,
          },
        }),
      );
    } catch (e) {
      if (!uniqueViolationConstraints(e)) throw e;
      await this.prisma.tenantTransaction((tx: any) =>
        tx.sourceItemAlias.update({ where: key, data: patch }),
      );
    }
  }
}
