import * as React from "react";
import { fireEvent, renderWithProviders, screen } from "@/test-utils/render";
import { seedSession } from "@/test-utils/session";
import type { Invoice } from "@/lib/api/invoices";
import { InvoiceCreditActions } from "./InvoiceCreditActions";

/** W-3140: "Record return" beside "Give credit" on the invoice, the order page's form with this sale set. */
const mockDialog = jest.fn();
let mockAddon = true;
let mockDenied: string[] = [];
let mockPending = false;
let mockFlagOn = true;
jest.mock("../../returns/_components/RecordInlineReturnDialog", () => ({
  RecordInlineReturnDialog: (props: { open: boolean }) => {
    mockDialog(props);
    return props.open ? <div data-testid="return-form" /> : null;
  },
}));
jest.mock("../../credit-notes/_components/CreditMemoForm", () => ({
  CreditMemoForm: () => null,
  useCreditMemoModes: () => ({ products: true, amount: true }),
}));
jest.mock("@/lib/api/tobacco", () => ({ useHasAddon: () => mockAddon }));
jest.mock("@/lib/api/orders", () => ({ useOrder: () => ({ data: undefined }) }));
jest.mock("@/lib/api/plan-flags", () => ({
  usePlanFlag: () => ({ enabled: mockFlagOn, resolved: true, failed: false }),
}));
jest.mock("@/lib/api/my-permissions", () => ({
  useDeniedGroupsState: () => ({ denied: mockDenied, pending: mockPending }),
}));

const sale = (over: Partial<Record<string, unknown>> = {}) =>
  ({
    id: "inv-1",
    invoiceNumber: "INV-0014",
    status: "PAID",
    orderId: "o1",
    customer: { id: "c1", businessName: "Acme Foods" },
    ...over,
  }) as unknown as Invoice;
const button = () => screen.queryByRole("button", { name: "Record return" });
const mount = (invoice = sale(), readOnly = false) =>
  renderWithProviders(<InvoiceCreditActions invoice={invoice} readOnly={readOnly} />);

describe("InvoiceCreditActions: Record return (W-3140)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockAddon = true;
    mockDenied = [];
    mockPending = false;
    mockFlagOn = true;
    seedSession("OPERATOR");
  });
  afterEach(() => seedSession(null));

  it("opens the order page's form with this sale, customer and refund choice", () => {
    mount();
    fireEvent.click(button()!);
    expect(screen.getByTestId("return-form")).toBeInTheDocument();
    expect(mockDialog.mock.calls[mockDialog.mock.calls.length - 1][0]).toMatchObject({
      customerId: "c1",
      customerName: "Acme Foods",
      orderId: "o1",
      allowRefund: true,
    });
  });

  it("is offered to an admin and on an unpaid, part paid or sent invoice", () => {
    seedSession("TENANT_ADMIN");
    for (const status of ["SENT", "PARTIAL", "OVERDUE", "PAID"]) {
      const { unmount } = mount(sale({ status }));
      expect(button()).toBeEnabled();
      unmount();
    }
  });

  it("is disabled while the workspace is read-only", () => {
    mount(sale(), true);
    // the gate's own context is what WriteButton reads
    expect(button()).toBeDisabled();
  });

  it.each([
    ["a draft", { status: "DRAFT" }],
    ["a void invoice", { status: "VOID" }],
    ["a written-off invoice", { status: "WRITTEN_OFF" }],
    ["an invoice with no order", { orderId: null }],
    ["an invoice with no customer", { customer: null }],
  ])("is not offered on %s", (_name, over) => {
    mount(sale(over));
    expect(button()).not.toBeInTheDocument();
  });

  it.each([
    ["without the returns add-on", () => (mockAddon = false)],
    ["without the returns plan flag", () => (mockFlagOn = false)],
    ["to staff without orders access", () => (mockDenied = ["ORDERS"])],
    ["while the permissions read is pending", () => (mockPending = true)],
    ["to a customer", () => seedSession("CUSTOMER")],
  ])("is not offered %s", (_name, arrange) => {
    arrange();
    mount();
    expect(button()).not.toBeInTheDocument();
  });
});
