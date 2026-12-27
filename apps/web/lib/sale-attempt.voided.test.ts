import { createSaleKeyHolder } from "@routeflow/types/sale-attempt";
import { API_ERROR_CODES } from "@routeflow/types";

const refused = (code: string) => ({ response: { status: 409, data: { code } } });

/** A sale whose first answer was lost, then tried again under the same key. */
const lostThen = (code: string) => {
  const holder = createSaleKeyHolder();
  const first = holder.keyFor("cart");
  holder.settle({ ok: false, error: new Error("Network Error") });
  expect(holder.keyFor("cart")).toBe(first);
  holder.settle({ ok: false, error: refused(code) });
  return { holder, first };
};

it("W-3296: Try again on a sale that was voided meanwhile unlocks it, and the next press is a new sale", () => {
  const { holder, first } = lostThen(API_ERROR_CODES.COUNTER_SALE_VOIDED);
  expect(holder.unknown()).toBeNull();
  expect(holder.keyFor("cart")).not.toBe(first);
});

it("any other refusal after a lost answer keeps the key and the lock: the first call may still land", () => {
  const { holder, first } = lostThen("SOMETHING_ELSE");
  expect(holder.unknown()).not.toBeNull();
  expect(holder.keyFor("cart")).toBe(first);
});
