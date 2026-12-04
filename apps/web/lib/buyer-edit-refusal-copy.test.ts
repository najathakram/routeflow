import {
  buyerEditOwnsToast,
  BUYER_EDIT_INVOICES_NEED_REVIEW_COPY,
} from "./buyer-edit-refusal-copy";
import { genericToastCopy } from "./generic-toast-copy";

/**
 * B1659 (SA chair N4): the global copy for 409 ORDER_INVOICES_NEED_REVIEW is the office's. A buyer who saves an order edit
 * on the portal never reads it: the buyer page shows its own fixed sentence, and the mutation does not toast the office's
 * words on top. Staff keep today's copy.
 */
const refused = (code: string) => ({ response: { status: 409, data: { code, message: "RAW" } } });

describe("buyer order edit refusal copy (B1659 N4)", () => {
  it("is exactly the sentence the SA chair ruled", () => {
    expect(BUYER_EDIT_INVOICES_NEED_REVIEW_COPY).toBe(
      "We couldn't change this order. Contact your supplier to update it.",
    );
  });

  it("the buyer mutation owns the refusal, so no office toast lands on top of the page's sentence", () => {
    expect(buyerEditOwnsToast(refused("ORDER_INVOICES_NEED_REVIEW"))).toBe(true);
    expect(buyerEditOwnsToast(refused("ORDER_REVISION_STALE"))).toBe(true);
    expect(buyerEditOwnsToast(refused("SOMETHING_ELSE"))).toBe(false);
    expect(buyerEditOwnsToast(null)).toBe(false);
  });

  it("staff keep today's global copy for the same refusal", () => {
    const staff = genericToastCopy(refused("ORDER_INVOICES_NEED_REVIEW"));
    expect(staff).toContain("doesn't match its items");
    expect(staff).not.toBe(BUYER_EDIT_INVOICES_NEED_REVIEW_COPY);
  });
});
