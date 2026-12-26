import * as React from "react";
import userEvent from "@testing-library/user-event";
import { screen, renderWithProviders } from "@/test-utils/render";
import { seedSession } from "@/test-utils/session";
import InvoiceDetailPage from "./page";

/** W-2915: "Change sent invoices" switched off for a person hides Adjust prices and Revert to draft on a sent invoice. */
let mockInvoice: Record<string, unknown>;

let mockDenied: string[] = [];
jest.mock("@/lib/api/my-permissions", () => ({
  ...jest.requireActual("@/lib/api/my-permissions"),
  useDeniedGroups: () => mockDenied,
}));
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  useParams: () => ({ id: "inv-1" }),
  usePathname: () => "/invoices/inv-1",
  useSearchParams: () => new URLSearchParams(),
}));
jest.mock("@/lib/api/invoices", () => {
  const actual = jest.requireActual("@/lib/api/invoices");
  const idle = () => ({
    data: undefined,
    isLoading: false,
    isError: false,
    isPending: false,
    mutate: jest.fn(),
    mutateAsync: jest.fn(),
  });
  const hooks: Record<string, unknown> = {};
  for (const key of Object.keys(actual)) {
    if (/^use[A-Z]/.test(key)) hooks[key] = idle;
  }
  return {
    ...actual,
    ...hooks,
    useInvoice: () => ({ data: mockInvoice, isLoading: false, isError: false }),
  };
});
jest.mock("@/lib/api/tracked-categories", () => ({
  useTrackedCategories: () => ({ data: [] }),
}));
jest.mock("@/lib/api/credit-notes", () => ({
  ...jest.requireActual("@/lib/api/credit-notes"),
  useUnapplyCreditNote: () => ({ mutate: jest.fn(), isPending: false }),
}));
jest.mock("@/lib/api/customers", () => ({
  ...jest.requireActual("@/lib/api/customers"),
  useCustomerAdvancePayments: () => ({ data: [], isLoading: false }),
}));
jest.mock("@/lib/use-duplicate-invoice-action", () => ({
  useDuplicateInvoiceAction: () => ({ duplicate: jest.fn() }),
}));

const invoice = (over: Record<string, unknown> = {}) => ({
  id: "inv-1",
  invoiceNumber: "INV-0014",
  status: "OVERDUE",
  total: "35.00",
  paidAmount: "0.00",
  balanceDue: "35.00",
  issueDate: "2026-09-01T00:00:00.000Z",
  dueDate: "2026-10-01",
  customer: { id: "c1", businessName: "Acme Foods" },
  items: [],
  payments: [],
  ...over,
});

afterEach(() => seedSession(null));

const show = (denied: string[], over: Record<string, unknown> = {}) => {
  seedSession("OPERATOR");
  mockDenied = denied;
  mockInvoice = invoice({ status: "SENT", editBlocked: { reason: "NOT_ADMIN" }, ...over });
  renderWithProviders(<InvoiceDetailPage />);
};
const button = (name: string) => screen.queryByRole("button", { name });
/** Revert to draft sits behind "More actions" then "More options" on the narrow bar. */
const revertOffered = async () => {
  const user = userEvent.setup({ pointerEventsCheck: 0 });
  await user.click(screen.getByRole("button", { name: "More actions" }));
  await screen.findByText("Edit terms");
  const more = screen.queryByText("More options");
  if (more) await user.click(more);
  return (
    screen.queryByRole("button", { name: "Revert to draft" }) !== null ||
    screen.queryByRole("menuitem", { name: "Revert to draft" }) !== null
  );
};

describe("W-2915 invoice page, the switch", () => {
  it("switched off: a sent invoice offers no Adjust prices and no Revert to draft", async () => {
    show(["ISSUED_EDIT"]);
    expect(button("Adjust prices")).toBeNull();
    expect(await revertOffered()).toBe(false);
  });

  it("guard: a business that chose admins only keeps both for staff who are not switched off", async () => {
    show([]);
    expect(button("Adjust prices")).not.toBeNull();
    expect(await revertOffered()).toBe(true);
  });

  it.each([
    ["switched off", ["ISSUED_EDIT"], false],
    ["not switched off", [], true],
  ])("Reopen invoice on a paid invoice, %s", async (_name, denied, offered) => {
    show(denied as string[], {
      status: "PAID",
      paidAmount: "35.00",
      balanceDue: "0.00",
      payments: [{ id: "p1", amount: "35.00", method: "CASH", status: "PAID" }],
    });
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    await user.click(screen.getByRole("button", { name: "More actions" }));
    await screen.findByText("Edit terms");
    expect(screen.queryByText("Reopen invoice") !== null).toBe(offered);
  });

  it.each([
    ["switched off, had been sent", ["ISSUED_EDIT"], "2026-09-02T00:00:00.000Z", false],
    ["switched off, a voided draft", ["ISSUED_EDIT"], null, true],
    ["not switched off", [], "2026-09-02T00:00:00.000Z", true],
  ])("Unvoid: %s", (_name, denied, sentAt, offered) => {
    show(denied as string[], { status: "VOID", sentAt, editBlocked: null });
    expect(screen.queryAllByRole("button", { name: /unvoid/i }).length > 0).toBe(offered);
  });

  it("guard: switched off, a draft keeps Adjust prices", () => {
    show(["ISSUED_EDIT"], { status: "DRAFT", editBlocked: null });
    expect(button("Adjust prices")).not.toBeNull();
  });

  it.each([
    ["may change sent invoices", null, false],
    ["may not", { reason: "NOT_ADMIN" }, true],
  ])("terms fields for staff who %s", async (_name, editBlocked, held) => {
    show([], { editBlocked });
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    await user.click(screen.getByRole("button", { name: "More actions" }));
    await user.click(await screen.findByText("Edit terms"));
    expect((screen.getByLabelText("Due date") as HTMLInputElement).disabled).toBe(held);
  });
});
