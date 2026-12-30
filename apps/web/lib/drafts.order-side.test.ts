import * as fs from "fs";
import * as path from "path";
import { orderSideDrafts } from "./drafts";

// SA-1222 PR-A: a PURCHASE_ORDER draft is absent from the orders Parked window.
const d = (id: string, kind: string) => ({ id, kind }) as never;

describe("orderSideDrafts (SA-1222)", () => {
  it("drops a PO draft, keeps order and invoice drafts in order; a PO-only list is empty", () => {
    expect(
      orderSideDrafts([d("a", "ORDER"), d("po", "PURCHASE_ORDER"), d("b", "INVOICE")]).map(
        (x) => x.id,
      ),
    ).toEqual(["a", "b"]);
    expect(orderSideDrafts([d("po", "PURCHASE_ORDER")])).toHaveLength(0);
  });

  it("an allowlist: a kind this build has never heard of is dropped (mobile openableDrafts parity)", () => {
    expect(orderSideDrafts([d("x", "ESTIMATE"), d("a", "ORDER")]).map((x) => x.id)).toEqual(["a"]);
  });

  it("a non-array (loading or mocked read) is no drafts", () => {
    expect(orderSideDrafts(undefined)).toEqual([]);
    expect(orderSideDrafts({})).toEqual([]);
  });

  it("the Parked window reads its drafts through it; the orders page reads none", () => {
    const root = path.resolve(__dirname, "..");
    const page = fs.readFileSync(path.join(root, "app/(dashboard)/orders/page.tsx"), "utf8");
    const parked = fs.readFileSync(
      path.join(root, "app/(dashboard)/orders/_components/ParkedSales.tsx"),
      "utf8",
    );
    // W-1765: the header's Drafts button lists every kind, so the page has no spacer and no read of its own.
    expect(page).not.toContain("useDrafts(");
    expect(parked).toContain("orderSideDrafts(draftRows)");
  });
});
