import * as React from "react";
import { act, renderWithProviders, screen } from "@/test-utils/render";
import { CounterReturnAction } from "./CounterReturnAction";

/** W-2861: the counter's own line says what the dialog says: what came off invoices, then the rest. */
jest.mock("@/lib/api/tobacco", () => ({ useHasAddon: () => true }));
jest.mock("@/lib/api/orders", () => ({
  useOrder: () => ({ data: { id: "o1", customerId: "c1", customer: { businessName: "Jo" } } }),
}));
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useOptionalAuth: () => ({ user: { role: "OPERATOR" } }),
}));
let mockUsed = 20;
jest.mock("@/lib/api/credit-notes", () => ({
  ...jest.requireActual("@/lib/api/credit-notes"),
  useCreditNote: () => ({
    data: { amount: 25, amountUsed: mockUsed, status: "OPEN" },
    isLoading: false,
  }),
}));
let recorded: (r: unknown, info: unknown) => void;
jest.mock("@/app/(dashboard)/returns/_components/RecordInlineReturnDialog", () => ({
  RecordInlineReturnDialog: (p: { onRecorded: typeof recorded }) => {
    recorded = p.onRecorded;
    return null;
  },
}));

it.each([
  [20, "Return recorded. $20.00 came off invoices. $5.00 given as store credit for Jo."],
  [25, "Return recorded. $25.00 came off invoices for Jo."],
  [0, "Return recorded. $25.00 given as store credit for Jo."],
])("used %p", (used, line) => {
  mockUsed = used;
  renderWithProviders(<CounterReturnAction orderId="o1" />);
  act(() => recorded({ creditNoteId: "cn1" }, { resolution: "STORE_CREDIT", amount: 25 }));
  expect(screen.getByRole("status")).toHaveTextContent(line);
});

it("W-3198: part in cash, part as store credit: both parts, and only the cash is handed back", () => {
  renderWithProviders(<CounterReturnAction orderId="o1" />);
  const info = { resolution: "REFUND", amount: 25, cashPaid: 5 };
  act(() => recorded({ creditNoteId: "cn1" }, info));
  expect(screen.getByRole("status")).toHaveTextContent(
    "Refunded $5.00 in cash, $20.00 as store credit. Hand $5.00 back to the customer.",
  );
});
