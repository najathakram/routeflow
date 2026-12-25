import { savedWithoutInvoice, savedWithoutInvoiceSentence } from "@routeflow/types";
import { createSaleKeyHolder, saleRecoveryBody } from "@routeflow/types/sale-attempt";
import { genericToastCopy } from "./generic-toast-copy";
import { keptSale } from "./kept-draft-invoice";

/** W-2934: an order that was saved without its invoice is never told as "not saved". */
const fact = { saved: { orderId: "o1", orderNumber: "ORD-7" }, missing: "invoice" as const };
const error = (status: number, data: Record<string, unknown>) => ({ response: { status, data } });
const sale = error(503, { code: "SALE_INVOICE_CREATE_FAILED", orderId: "o1", ...fact });

describe("saved without its invoice (W-2934)", () => {
  it("New sale and the counter say it, and offer Try again and the order page's button", () => {
    const holder = createSaleKeyHolder(() => "k1");
    holder.keyFor("cart");
    holder.settle({ ok: false, error: sale });
    const body = saleRecoveryBody(holder.unknown()!);
    expect(body).toBe(savedWithoutInvoiceSentence(fact, true));
    expect(body).toMatch(/^Order ORD-7 is saved\. Its invoice isn't there yet\./);
    expect(body).toMatch(
      /“Try again” \(it won't sell twice\).*“Generate Invoice \(full order\)”, or ask someone who can make invoices\./,
    );
    expect(keptSale(sale)).toEqual({ href: "/orders/o1", sentence: body });
    expect(holder.peek()).toBe("k1");
  });

  it("names the button only when the invoice is missing, and never claims what was not looked up", () => {
    const made = {
      ...fact,
      invoices: [
        { id: "i1", number: "INV-3" },
        { id: "i2", number: "INV-3-1" },
      ],
    };
    const say = (missing: string, more = made as object) =>
      genericToastCopy(error(409, { ...more, missing }));
    expect(say("nothing")).toBe("Order ORD-7 is saved. Its invoices are INV-3 and INV-3-1.");
    expect(say("rest")).toMatch(/INV-3 and INV-3-1 cover part of it; the rest isn't billed yet/);
    expect(say("unchecked", fact)).toBe("Order ORD-7 is saved. Check the order for its invoice.");
    for (const text of [say("nothing"), say("rest"), say("unchecked", fact)])
      expect(text).not.toMatch(/Generate Invoice|isn't there/);
    const draft = { ...fact, saved: { ...fact.saved, status: "draft" as const } };
    expect(savedWithoutInvoiceSentence(draft, true)).toBe(
      "Order ORD-7 is saved as a draft. Its invoice isn't there yet. Press “Try again” (it won't sell twice), or open the draft.",
    );
  });

  it("an answer that never arrived, or from an older api, stays 'couldn't confirm'", () => {
    for (const err of [new Error("Network Error"), error(503, { message: "x", orderId: "o1" })]) {
      expect(savedWithoutInvoice(err)).toBeNull();
      expect(keptSale(err).sentence).toBeNull();
    }
  });

  it("a status change says delivered, never 'This wasn't saved'", () => {
    const delivered = { ...fact, saved: { ...fact.saved, status: "delivered" } };
    const toast = genericToastCopy(
      error(409, { code: "ORDER_INVOICE_SETTLE_FAILED", ...delivered }),
    );
    expect(toast).toMatch(/^Order ORD-7 is delivered\./);
    expect(toast).not.toMatch(/wasn't saved/);
    // no fact (the invoice exists, or an older api): still nothing that reads as "not saved"
    expect(genericToastCopy(error(409, { code: "ORDER_INVOICE_SETTLE_FAILED" }))).not.toMatch(
      /wasn't saved/,
    );
  });
});
