import { API_ERROR_CODES } from "@routeflow/types";
import { checkoutAnchorWindowCopy } from "./checkout-anchor-window";

// AUTOPAY-1 W2.5: the window before the 1st is worded from the refusal's `retryAt` FIELD (fixed copy plus that time),
// never from the server's message, on every surface that opens a checkout.
const refusal = (data: Record<string, unknown>) => ({ response: { status: 409, data } });

describe("checkoutAnchorWindowCopy", () => {
  it("names the time checkout reopens, from retryAt", () => {
    const at = new Date("2026-12-01T05:31:00.000Z");
    const copy = checkoutAnchorWindowCopy(
      refusal({
        code: API_ERROR_CODES.CHECKOUT_ANCHOR_WINDOW,
        retryAt: at.toISOString(),
        message: "raw",
      }),
    );
    expect(copy).toBe(
      `Checkout reopens at ${at.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}. Try again then.`,
    );
  });

  it("a missing or unreadable retryAt says it reopens soon, never the server's message", () => {
    const copy = checkoutAnchorWindowCopy(
      refusal({ code: API_ERROR_CODES.CHECKOUT_ANCHOR_WINDOW, message: "server words" }),
    );
    expect(copy).not.toContain("server words");
    expect(copy).toMatch(/reopens/i);
  });

  it("any other error is not the anchor window", () => {
    expect(checkoutAnchorWindowCopy(refusal({ code: "SOMETHING_ELSE" }))).toBeNull();
    expect(checkoutAnchorWindowCopy(new Error("x"))).toBeNull();
  });
});
