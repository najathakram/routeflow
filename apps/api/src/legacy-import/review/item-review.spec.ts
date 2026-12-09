import { BadRequestException, NotFoundException } from "@nestjs/common";
import { ItemReviewService } from "./item-review.service";

const WRITES = ["create", "createMany", "update", "updateMany", "upsert", "delete", "deleteMany"];

function harness(opts: {
  tenant?: string | undefined;
  products?: any[];
  aliases?: any[];
  lines?: any[];
}) {
  const writes: string[] = [];
  const upsert = jest.fn(async (a: any) => ({ ...a.create }));
  const model = (name: string, reads: Record<string, any>) =>
    new Proxy(reads, {
      get: (t, k: string) => {
        if (k === "upsert" && name === "sourceItemAlias") return upsert;
        if (WRITES.includes(k)) return () => void writes.push(`${name}.${k}`);
        return t[k];
      },
    });
  const t: any = {
    legacySalesLine: model("legacySalesLine", { findMany: async () => opts.lines ?? [] }),
    product: model("product", {
      findMany: async () => opts.products ?? [],
      findFirst: async ({ where }: any) =>
        (opts.products ?? []).find((p) => p.id === where.id) ?? null,
    }),
    sourceItemAlias: model("sourceItemAlias", { findMany: async () => opts.aliases ?? [] }),
  };
  const prisma = {
    getTenantId: () => ("tenant" in opts ? opts.tenant : "t-1"),
    forTenant: () => t,
  };
  return { svc: new ItemReviewService(prisma as any), upsert, writes };
}

const gum = {
  id: "p-gum",
  name: "Acme Gum",
  pricePerUnit: 24,
  unitsPerBox: 12,
  baseUnitLabel: null,
  packLabel: null,
};

describe("PR-12 item review service", () => {
  it("a super admin with no business context is a 400 and reads nothing", async () => {
    const { svc } = harness({ tenant: undefined });
    await expect(svc.items()).rejects.toBeInstanceOf(BadRequestException);
  });

  it("lists each source item once with an unconfirmed unit reading 'unit unknown'", async () => {
    const { svc } = harness({
      products: [gum],
      lines: [
        { sourceItemKey: "Acme Gum", unitPrice: 24, qty: 1 },
        { sourceItemKey: "Acme Gum", unitPrice: 24, qty: 2 },
        { sourceItemKey: "Acme Freight", unitPrice: null, qty: null },
      ],
    });
    const rows = await svc.items();
    const g = rows.find((r) => r.sourceItemKey === "Acme Gum")!;
    expect(g.lines).toBe(2);
    expect(g.match).toBe("EXACT");
    expect(g.unitText).toBe("unit unknown");
    expect(g.suggestedUnit).toBe("Case");
    const f = rows.find((r) => r.sourceItemKey === "Acme Freight")!;
    expect(f.excluded).toBe(true);
    expect(f.suggestedKind).toBe("SHIPPING");
  });

  it("an alias beats an exact name in the list", async () => {
    const { svc } = harness({
      products: [gum, { ...gum, id: "p-other", name: "Acme Other" }],
      aliases: [
        {
          sourceItemKey: "Acme Gum",
          productId: "p-other",
          ignore: false,
          kind: "PRODUCT",
          unitLabel: "Piece",
        },
      ],
      lines: [{ sourceItemKey: "Acme Gum", unitPrice: 2, qty: 1 }],
    });
    const [row] = await svc.items();
    expect(row.match).toBe("ALIAS");
    expect(row.productId).toBe("p-other");
    expect(row.unitText).toBe("Piece");
  });

  it("confirming a match writes only the alias, scoped to the tenant", async () => {
    const { svc, upsert, writes } = harness({ products: [gum] });
    await svc.confirmMatch("u-1", { sourceItemKey: " Acme Gum ", productId: "p-gum" });
    expect(upsert).toHaveBeenCalledTimes(1);
    const arg = upsert.mock.calls[0][0];
    expect(arg.where.tenantId_source_sourceItemKey.tenantId).toBe("t-1");
    expect(arg.where.tenantId_source_sourceItemKey.sourceItemKey).toBe("Acme Gum");
    expect(arg.create).toMatchObject({
      tenantId: "t-1",
      productId: "p-gum",
      ignore: false,
      createdById: "u-1",
    });
    expect(writes).toEqual([]);
  });

  it("a match to a product another business owns is a 404 and writes nothing", async () => {
    const { svc, upsert } = harness({ products: [] });
    await expect(
      svc.confirmMatch("u-1", { sourceItemKey: "Acme Gum", productId: "p-x" }),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(upsert).not.toHaveBeenCalled();
  });

  it("a match needs a product or ignore, never both, never neither", async () => {
    const { svc, upsert } = harness({ products: [gum] });
    for (const dto of [
      { sourceItemKey: "A" },
      { sourceItemKey: "A", productId: "p-gum", ignore: true },
    ]) {
      await expect(svc.confirmMatch("u-1", dto)).rejects.toBeInstanceOf(BadRequestException);
    }
    expect(upsert).not.toHaveBeenCalled();
  });

  it("marking a kind stores the kind on the alias and nothing else", async () => {
    const { svc, upsert, writes } = harness({});
    await svc.setKind("u-1", { sourceItemKey: "Acme Freight", kind: "SHIPPING" });
    expect(upsert.mock.calls[0][0].update).toEqual({ kind: "SHIPPING" });
    expect(upsert.mock.calls[0][0].create).toMatchObject({
      kind: "SHIPPING",
      productId: null,
      ignore: false,
    });
    expect(writes).toEqual([]);
  });

  it("confirming a unit stores the trimmed label; a blank label is a 400", async () => {
    const { svc, upsert } = harness({});
    await svc.setUnit("u-1", { sourceItemKey: "Acme Gum", unitLabel: "  Case " });
    expect(upsert.mock.calls[0][0].update).toEqual({ unitLabel: "Case" });
    await expect(
      svc.setUnit("u-1", { sourceItemKey: "Acme Gum", unitLabel: "  " }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(upsert).toHaveBeenCalledTimes(1);
  });
});
