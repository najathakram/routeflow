import { buyerSubmitKeyFor, clearBuyerSubmitKey } from "./buyer-submit-key";

// B1094: the key follows the cart, so a double click / timeout retry sends the same Idempotency-Key.
describe("buyerSubmitKeyFor", () => {
  const cart = () => ({ items: [{ productId: "p1", qty: 3 }], notes: "n" });
  beforeEach(() => clearBuyerSubmitKey());

  it("the same cart submitted twice (double click) gets the same key", () => {
    expect(buyerSubmitKeyFor(cart())).toBe(buyerSubmitKeyFor(cart()));
  });

  it("an edited cart keeps the key until a submit succeeds", () => {
    const first = buyerSubmitKeyFor(cart());
    expect(buyerSubmitKeyFor({ items: [{ productId: "p1", qty: 4 }] })).toBe(first);
  });

  it("after a successful submit the next cart mints a fresh key", () => {
    const first = buyerSubmitKeyFor(cart());
    clearBuyerSubmitKey();
    expect(buyerSubmitKeyFor(cart())).not.toBe(first);
  });

  it("is a bounded printable token the server accepts (<= 128 chars, no spaces)", () => {
    expect(buyerSubmitKeyFor(cart())).toMatch(/^[\x21-\x7e]{1,128}$/);
  });
});
