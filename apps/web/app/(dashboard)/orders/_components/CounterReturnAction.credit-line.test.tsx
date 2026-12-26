import * as React from "react";
import { act, renderWithProviders, screen } from "@/test-utils/render";
import { CounterReturnAction } from "./CounterReturnAction";

/** W-2861: the counter's own line says what the dialog says: what came off invoices, then the rest. */
jest.mock("@/lib/api/tobacco", () => ({ useHasAddon: () => true }));
jest.mock("@/lib/api/orders", () => ({
  useOrder: () => ({
    data: { id: "o1", customerId: "c1", customer: { businessName: "Jo", isWalkIn: mockWalkIn } },
  }),
}));
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useOptionalAuth: () => ({ user: { role: "OPERATOR" } }),
}));
let mockUsed = 20;
let mockWalkIn = false;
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

it("W-3157: a return that credits nothing says so", () => {
  renderWithProviders(<CounterReturnAction orderId="o1" />);
  act(() => recorded({ creditNoteId: null }, { resolution: "STORE_CREDIT", amount: 0 }));
  expect(screen.getByRole("status")).toHaveTextContent("Return recorded. No credit memo is made.");
});

it("W-3157: a walk-in's 0.00 return says there is nothing to pay back", () => {
  mockWalkIn = true;
  renderWithProviders(<CounterReturnAction orderId="o1" />);
  act(() => recorded({ creditNoteId: null }, { resolution: "STORE_CREDIT", amount: 0 }));
  expect(screen.getByRole("status")).toHaveTextContent("Return recorded. Nothing to pay back.");
});
