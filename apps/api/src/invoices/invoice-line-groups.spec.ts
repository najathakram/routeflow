import { groupOrderLinesForInvoicing } from "./invoice-line-groups";

/** W-2606 pin: a charge (no product, no category) is billed once, on the standard invoice. */
describe("groupOrderLinesForInvoicing with a charge", () => {
  const line = (id: string, trackedCategoryId: string | null) => ({
    li: { id, trackedCategoryId },
    remainingQty: 1,
  });
  const db = {
    trackedCategory: {
      findMany: async () => [
        { id: "reg", name: "Regulated", invoiceTreatment: "SEPARATE_INVOICE" },
      ],
    },
  };
  const idsOf = async (lines: ReturnType<typeof line>[]) =>
    (await groupOrderLinesForInvoicing(lines, db, () => undefined)).map((g) => [
      g.trackedCategoryId,
      g.items.map((e) => e.li.id),
    ]);

  it("only separate-invoice products plus a charge: the charge is on the standard invoice, once", async () => {
    expect(await idsOf([line("reg-line", "reg"), line("fee", null)])).toEqual([
      [null, ["fee"]],
      ["reg", ["reg-line"]],
    ]);
  });
  it("standard + regulated + charge: the charge sits with the standard line", async () => {
    expect(await idsOf([line("std", null), line("reg-line", "reg"), line("fee", null)])).toEqual([
      [null, ["std", "fee"]],
      ["reg", ["reg-line"]],
    ]);
  });
});
