import { renderHook } from "@testing-library/react";
import { useInvoiceMissing } from "./useInvoiceMissing";

/** W-2934: Mark delivered saved, the invoice didn't: the reader is told what works for THEM. */
let groups: string[] = [];
const toast = jest.fn();
jest.mock("@/lib/api/my-permissions", () => ({
  useMyPermissions: () => ({ data: { groups } }),
}));
jest.mock("@/lib/auth-context", () => ({
  useOptionalAuth: () => ({ user: { id: "u1", role: "OPERATOR" } }),
}));
jest.mock("@routeflow/ui/web", () => ({ useToast: () => ({ toast }) }));

const error = {
  response: {
    status: 409,
    data: {
      code: "ORDER_INVOICE_SETTLE_FAILED",
      saved: { orderId: "o1", orderNumber: "ORD-7", status: "delivered" },
      missing: "invoice",
    },
  },
};

it.each([
  [["ORDERS"], /Order ORD-7 is delivered\..*“Generate Invoice \(full order\)”/],
  [["DISPATCH"], /Order ORD-7 is delivered\..*Ask someone who can make invoices\./],
])("holding %j", (held, words) => {
  groups = held;
  const show = jest.fn();
  expect(renderHook(() => useInvoiceMissing()).result.current.handle(error, show)).toBe(true);
  expect(show).toHaveBeenCalledWith("DELIVERED");
  expect(toast.mock.calls.at(-1)[0].title).toMatch(words);
});
