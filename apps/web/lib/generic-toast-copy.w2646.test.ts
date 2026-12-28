import { API_ERROR_CODES } from "@routeflow/types";
import { codedToastCopy } from "./generic-toast-copy";

const refusal = (data: object) => ({
  response: {
    status: 409,
    data: { code: API_ERROR_CODES.ORDER_EDIT_EMPTIES_ONE_INVOICE, ...data },
  },
});

it("W-2938: all that was delivered is invoiced already: says so", () => {
  const data = { code: API_ERROR_CODES.ORDER_DELIVERED_ALL_INVOICED };
  expect(codedToastCopy({ response: { status: 400, data } })).toBe(
    "Everything delivered on this order is already invoiced. Refresh the page and check this order's invoices.",
  );
});

describe("W-2646: emptying one invoice of an order", () => {
  it("names the invoice to staff", () => {
    expect(codedToastCopy(refusal({ invoiceNumber: "INV-2", products: 1 }))).toBe(
      "This is the only product on invoice INV-2. Void that invoice, then make this change on the order.",
    );
    expect(codedToastCopy(refusal({ invoiceNumber: "INV-2", products: 2 }))).toBe(
      "These are the only products on invoice INV-2. Void that invoice, then make this change on the order.",
    );
  });

  it("without a usable number, says one of the order's invoices", () => {
    expect(codedToastCopy(refusal({}))).toBe(
      "This is the only product on one of this order's invoices. Void that invoice, then make this change on the order.",
    );
  });

  it("tells a buyer or driver to ask the office", () => {
    expect(codedToastCopy(refusal({ reason: "ASK_OFFICE" }))).toBe(
      "This product is on its own invoice. Ask the office to remove it.",
    );
  });
});
