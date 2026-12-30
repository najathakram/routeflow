import { orderFixture, BRANDING, INVOICE } from "./receipt.fixtures";
import { buildReceiptModel } from "./receipt-model";

/** W-3743: the receipt names a product by the one name rule, not by a copy of it. */
describe("receipt: a flavor with a complete name", () => {
  const printed = (nameIsWhole: boolean, name: string) => {
    const order = orderFixture();
    const line = {
      ...order.lineItems[0],
      product: {
        name,
        variantName: "Mint",
        nameIsWhole,
        parentProductId: "fam-1",
        parent: { name: "Acme Bar 20K" },
      },
    };
    const model = buildReceiptModel(
      { ...order, lineItems: [line] },
      [INVOICE],
      [],
      BRANDING,
      "UTC",
    );
    return model.lines[0].name;
  };

  it("prints the stored name after its family was renamed", () => {
    expect(printed(true, "Acme Bar 15K - Mint")).toBe("Acme Bar 15K - Mint");
  });

  it("prints a short name with its family, as before", () => {
    expect(printed(false, "Mint")).toBe("Acme Bar 20K - Mint");
  });
});
