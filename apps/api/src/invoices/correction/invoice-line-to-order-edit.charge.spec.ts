/** W-2653: a line with no product added to a sale is a charge. The translator's own reading, no database. */
jest.mock("../../orders/orders.service", () => ({ OrdersService: class {} }));
jest.mock("../invoices.service", () => ({ InvoicesService: class {} }));
jest.mock("../../billing/feature-config.service", () => ({ FeatureConfigService: class {} }));

import { toOrderEdit } from "./invoice-line-to-order-edit";

const add = (item: Record<string, unknown>) => () =>
  toOrderEdit([], [], [item as never], new Map());
const charge = { description: " Delivery ", qty: 1, unitPrice: 10 };

describe("an added charge", () => {
  it("is an unlisted order line: trimmed name, rounded price, no product", () => {
    expect(add({ ...charge, unitPrice: 10.004, notes: " by van " })()).toEqual([
      { name: "Delivery", qty: 1, unitPrice: 10, notes: "by van" },
    ]);
  });

  it.each([
    ["a blank name", { description: "  " }],
    ["no name at all", { description: undefined }],
    ["a price of 0", { unitPrice: 0 }],
    ["a price that rounds to 0", { unitPrice: 0.004 }],
  ])("is refused with words for %s, never dropped", (_name, bad) => {
    expect(add({ ...charge, ...bad })).toThrow(
      expect.objectContaining({
        response: {
          code: "INVOICE_SALE_LINE_REFUSED",
          message: "Enter a name and a price for this charge, or remove it.",
        },
      }),
    );
  });

  it.each([0, 1.5])("says the quantity is the fault for a quantity of %s", (qty) => {
    expect(add({ ...charge, qty })).toThrow(
      "The quantity of a charge must be a whole number, 1 or more.",
    );
  });

  it("cleans the name and limits it as New invoice's line name is", () => {
    expect(add({ ...charge, description: "<b>Delivery</b> & setup" })()).toEqual([
      expect.objectContaining({ name: "Delivery & setup" }),
    ]);
    expect(add({ ...charge, description: "x".repeat(256) })()).toHaveLength(1);
    expect(add({ ...charge, description: "x".repeat(257) })).toThrow(
      "A charge name can be 256 characters at most.",
    );
  });

  it("can't be named as the returned-check fee", () => {
    expect(add({ ...charge, description: "NSF fee — returned check" })).toThrow(
      expect.objectContaining({
        response: expect.objectContaining({ code: "SALE_LINE_RETURNED_CHECK" }),
      }),
    );
  });
});
