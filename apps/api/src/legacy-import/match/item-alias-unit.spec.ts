import { resolveItem } from "./resolve-item";
import type { CatalogItemRow, ItemAliasRow } from "./types";

// W-1437 PR-12 (S5, OD-3, OD-4): a confirmed alias wins, and carries the kind and unit a person confirmed.
const catalog: CatalogItemRow[] = [
  { id: "p-gum", name: "Acme Gum" },
  { id: "p-chips", name: "Acme Chips Large" },
];

describe("PR-12 resolveItem carries the alias kind and unit", () => {
  it("S5: a confirmed alias beats an exact catalog name and carries its kind and unit", () => {
    const aliases: ItemAliasRow[] = [
      {
        sourceItemKey: "Acme Gum",
        productId: "p-chips",
        ignore: false,
        kind: "PRODUCT",
        unitLabel: "Case",
      },
    ];
    const r = resolveItem("Acme Gum", catalog, aliases);
    expect(r.kind).toBe("ALIAS");
    expect(r.productId).toBe("p-chips");
    expect(r.itemKind).toBe("PRODUCT");
    expect(r.unitLabel).toBe("Case");
    expect(r.unitKnown).toBe(true);
  });

  it("an unconfirmed unit is not known and reads 'unit unknown'", () => {
    const aliases: ItemAliasRow[] = [
      { sourceItemKey: "Acme Gum", productId: "p-gum", ignore: false },
    ];
    const r = resolveItem("Acme Gum", catalog, aliases);
    expect(r.unitKnown).toBe(false);
    expect(r.unitLabel).toBeNull();
    expect(r.itemKind).toBeNull();
  });

  it("an exact match with no alias has no unit and no kind until a person confirms", () => {
    const r = resolveItem("Acme Gum", catalog, []);
    expect(r.kind).toBe("EXACT");
    expect(r.unitKnown).toBe(false);
    expect(r.itemKind).toBeNull();
  });

  it("a blank unit label is not a confirmed unit", () => {
    const aliases: ItemAliasRow[] = [
      { sourceItemKey: "Acme Gum", productId: "p-gum", ignore: false, unitLabel: "  " },
    ];
    expect(resolveItem("Acme Gum", catalog, aliases).unitKnown).toBe(false);
  });
});
