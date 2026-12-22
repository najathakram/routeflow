import { API_ERROR_CODES } from "@routeflow/types";
import { codedToastCopy } from "./generic-toast-copy";

const refusal = (data: object) => ({
  response: {
    status: 409,
    data: { code: API_ERROR_CODES.ORDER_EDIT_EMPTIES_ONE_INVOICE, ...data },
  },
});

describe("W-2646: emptying one invoice of an order", () => {
  it("tells staff to void that invoice first", () => {
    expect(codedToastCopy(refusal({ invoiceNumber: "INV-2" }))).toBe(
      "This is the only product on one of this order's invoices. Void that invoice, then take it off on the order.",
    );
  });

  it("tells a buyer or driver to ask the office", () => {
    expect(codedToastCopy(refusal({ reason: "ASK_OFFICE" }))).toBe(
      "This product is on its own invoice. Ask the office to remove it.",
    );
  });
});
