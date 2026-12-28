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
const secondRead = jest.fn(() => ({ data: undefined, isLoading: false }));
jest.mock("@/lib/api/credit-notes", () => ({
  ...jest.requireActual("@/lib/api/credit-notes"),
  useCreditNote: () => secondRead(),
}));
let recorded: (r: unknown, info: unknown) => void;
jest.mock("@/app/(dashboard)/returns/_components/RecordInlineReturnDialog", () => ({
  RecordInlineReturnDialog: (p: { onRecorded: typeof recorded }) => {
    recorded = p.onRecorded;
    return null;
  },
}));

it("a return worth 0.00 says there is no credit memo", async () => {
  renderWithProviders(<CounterReturnAction orderId="o1" />);
  act(() => recorded({ creditNoteId: null }, { resolution: "STORE_CREDIT", amount: 0 }));
  expect(await screen.findByText("Return saved. No credit memo.")).toBeInTheDocument();
});

it.each([
  [{ used: 20, left: 5, on: [] }, "$20.00 came off invoices. $5.00 given as store credit for Jo."],
  [{ used: 25, left: 0, on: ["INV-1"] }, "$25.00 came off INV-1 for Jo."],
  [{ used: 0, left: 25, on: [] }, "$25.00 given as store credit for Jo."],
  [undefined, "$25.00 credited for Jo."],
])("the answer says %p", async (creditLine, line) => {
  renderWithProviders(<CounterReturnAction orderId="o1" />);
  act(() =>
    recorded({ creditNoteId: "cn1" }, { resolution: "STORE_CREDIT", amount: 25, creditLine }),
  );
  expect(await screen.findByText(`Return recorded. ${line}`)).toBeInTheDocument();
  expect(secondRead).not.toHaveBeenCalled(); // the line never waits for another read
});

it("W-3198: part in cash, part as store credit: both parts, and only the cash is handed back", () => {
  renderWithProviders(<CounterReturnAction orderId="o1" />);
  const info = { resolution: "REFUND", amount: 25, cashPaid: 5 };
  act(() => recorded({ creditNoteId: "cn1" }, info));
  expect(screen.getByRole("status")).toHaveTextContent(
    "Refunded $5.00 in cash, $20.00 as store credit. Hand $5.00 back to the customer.",
  );
});
