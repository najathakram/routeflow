import { assertPartKeepsALine, readPartLines } from "./assert-part-keeps-a-line";
import { handSplitDrafts } from "./split-draft-reconcile";

jest.mock("./split-draft-reconcile", () => ({
  ...jest.requireActual("./split-draft-reconcile"),
  handSplitDrafts: jest.fn().mockResolvedValue(false),
}));

const line = (id: string, more = {}) => ({
  id,
  productId: `p-${id}`,
  name: null,
  status: "PENDING",
  qty: 2,
  ...more,
});
const invoice = (invoiceNumber: string, ids: Array<string | null>, status = "DRAFT") => ({
  id: invoiceNumber,
  invoiceNumber,
  status,
  items: ids.map((orderItemId) => ({ orderItemId })),
});
/** The part read asks the order for its invoices; the split rebuild's own order read finds nothing. */
const tx = (invoices: any[], lines: any[]) => ({
  invoice: { findMany: jest.fn().mockResolvedValue(invoices) }, // the split rebuild's read
  orderItem: { findMany: jest.fn().mockResolvedValue(lines) },
  orderRevision: { count: jest.fn().mockResolvedValue(0) }, // never edited since its invoices
  order: { findUnique: jest.fn(async (a: any) => (a?.select?.invoices ? { invoices } : null)) },
});
const two = [invoice("INV-1", ["a"]), invoice("INV-2", ["b", null])];
const before = () => readPartLines(tx(two, [line("a"), line("b")]), "o");
const struck = line("b", { status: "CANCELLED", qty: 0 });

describe("assertPartKeepsALine (W-2646)", () => {
  it("watches nothing on an order with one invoice", async () => {
    expect(await readPartLines(tx([invoice("INV-1", ["a"])], [line("a")]), "o")).toBeNull();
  });

  it.each([
    ["struck off", [line("a"), struck]],
    ["set to 0", [line("a"), line("b", { qty: 0 })]],
    ["deleted", [line("a")]],
  ])("refuses the draft whose only line is %s", async (_n, after) => {
    await expect(
      assertPartKeepsALine(tx(two, after), "o", await before(), "OPERATOR"),
    ).rejects.toMatchObject({
      response: {
        code: "ORDER_EDIT_EMPTIES_ONE_INVOICE",
        invoiceNumber: "INV-2",
        message:
          "This is the only product on invoice INV-2. Void that invoice, then make this change on the order.",
      },
    });
  });

  it("says it in the plural when the draft billed two products", async () => {
    const parts = [invoice("INV-1", ["a"]), invoice("INV-2", ["b", "c"])];
    const held = await readPartLines(tx(parts, [line("a"), line("b"), line("c")]), "o");
    await expect(
      assertPartKeepsALine(tx(parts, [line("a")]), "o", held, "TENANT_ADMIN"),
    ).rejects.toThrow(
      "These are the only products on invoice INV-2. Void that invoice, then make this change on the order.",
    );
  });

  it("gives a driver the ask-the-office words and no invoice number", async () => {
    await expect(
      assertPartKeepsALine(tx(two, [line("a"), struck]), "o", await before(), "DRIVER"),
    ).rejects.toMatchObject({
      response: {
        reason: "ASK_OFFICE",
        message: "This product is on its own invoice. Ask the office to remove it.",
      },
    });
  });

  it.each([
    ["the line stays", [line("a"), line("b")]],
    ["it is re-created for the same product", [line("a"), line("b2", { productId: "p-b" })]],
  ])("passes when %s", async (_n, after) => {
    await expect(
      assertPartKeepsALine(tx(two, after), "o", await before(), "OPERATOR"),
    ).resolves.toBeUndefined();
  });

  it("W-2667: drafts split by hand: the emptied one follows, nothing is refused", async () => {
    const held = await before();
    jest.mocked(handSplitDrafts).mockResolvedValueOnce(true);
    await expect(
      assertPartKeepsALine(tx(two, [line("a"), struck]), "o", held, "OPERATOR"),
    ).resolves.toBeUndefined();
  });

  it("never refuses a draft that was already empty before the edit", async () => {
    const held = await readPartLines(tx(two, [line("a"), struck]), "o");
    await expect(
      assertPartKeepsALine(tx(two, [line("a"), struck]), "o", held, "OPERATOR"),
    ).resolves.toBeUndefined();
  });
});
