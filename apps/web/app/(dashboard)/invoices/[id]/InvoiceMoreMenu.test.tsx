import * as React from "react";
import userEvent from "@testing-library/user-event";
import { renderWithProviders, screen, waitFor } from "@/test-utils/render";
import { seedSession } from "@/test-utils/session";
import type { Invoice } from "@/lib/api/invoices";
import { fmtDate } from "@/lib/formatting";
import { InvoiceMoreMenu } from "./InvoiceMoreMenu";

/** W-3140: "Record return" in the invoice's first menu, the order page's form with this sale set. */
const mockDialog = jest.fn();
let mockAddon = true;
let mockDenied: string[] = [];
let mockPending = false;
let mockFlagOn = true;
let mockReturns: unknown[] = [];
jest.mock("@/lib/api/returns", () => ({ useReturns: () => ({ data: { data: mockReturns } }) }));
jest.mock("../../returns/_components/RecordInlineReturnDialog", () => ({
  RecordInlineReturnDialog: (props: { open: boolean }) => {
    mockDialog(props);
    return props.open ? <div data-testid="return-form" /> : null;
  },
}));
let mockReadOnly = false;
jest.mock("@/lib/read-only-gate", () => ({
  ...jest.requireActual("@/lib/read-only-gate"),
  useReadOnlyGate: () => ({ readOnly: mockReadOnly, line: "Read only.", hintId: "ro-line" }),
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
const item = () => screen.queryByRole("menuitem", { name: /Record return/ });
const mount = async (invoice = sale()) => {
  const view = renderWithProviders(
    <InvoiceMoreMenu
      invoice={invoice}
      items={[{ label: "Void invoice", danger: true, onSelect: jest.fn() }]}
    />,
  );
  await userEvent.click(screen.getByRole("button", { name: "More actions" }));
  return view;
};

describe("InvoiceMoreMenu: Record return (W-3140)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockReadOnly = false;
    mockAddon = true;
    mockDenied = [];
    mockPending = false;
    mockFlagOn = true;
    mockReturns = [];
    seedSession("OPERATOR");
  });
  afterEach(() => seedSession(null));

  it("sits above the destructive entries and opens the order page's form with this sale", async () => {
    await mount();
    expect(screen.getAllByRole("menuitem").map((i) => i.textContent)).toEqual([
      "Record return",
      "Void invoice",
    ]);
    await userEvent.click(item()!);
    expect(await screen.findByTestId("return-form")).toBeInTheDocument();
    expect(mockDialog.mock.calls[mockDialog.mock.calls.length - 1][0]).toMatchObject({
      customerId: "c1",
      customerName: "Acme Foods",
      orderId: "o1",
      allowRefund: true,
      note: "This form shows the whole sale, not only this invoice.",
    });
  });

  it("refreshes invoices again when the form reports a refund or store credit", async () => {
    const { queryClient } = await mount();
    const spy = jest.spyOn(queryClient, "invalidateQueries");
    const props = mockDialog.mock.calls[mockDialog.mock.calls.length - 1][0];
    props.onRecorded({ id: "r1" });
    expect(spy).toHaveBeenCalledWith({ queryKey: ["invoices"] });
    expect(spy).toHaveBeenCalledWith({ queryKey: ["returns"] });
  });

  // measured on master: 2 sold, 2 back for $20.00 cash, and the form opens again with nothing refused
  it("says what already came back, and still opens the form", async () => {
    mockReturns = [
      {
        id: "r1",
        status: "REFUNDED",
        kind: "INLINE",
        createdAt: "2026-12-26T12:00:00.000Z",
        items: [{ qty: 2 }],
        refundAmount: "20",
        refundMethod: "EXTERNAL_REFUND",
        refundTender: "CASH",
        refundedAt: "2026-12-26T12:00:00.000Z",
      },
    ];
    await mount();
    expect(item()).not.toHaveAttribute("data-disabled");
    await userEvent.click(item()!);
    expect(await screen.findByTestId("return-form")).toBeInTheDocument();
    await waitFor(() =>
      expect(mockDialog.mock.calls[mockDialog.mock.calls.length - 1][0].note).toBe(
        `This form shows the whole sale, not only this invoice. Already returned: 2 pcs on ${fmtDate("2026-12-26T12:00:00.000Z")}, $20.00 refunded.`,
      ),
    );
  });

  it("puts focus back on the menu button when the form closes", async () => {
    await mount();
    const props = mockDialog.mock.calls[mockDialog.mock.calls.length - 1][0];
    await userEvent.keyboard("{Escape}"); // the menu closed, as it is by the time the form is open
    const event = { preventDefault: jest.fn() };
    props.onCloseAutoFocus(event);
    expect(event.preventDefault).toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "More actions", hidden: true })).toHaveFocus();
  });

  it("is offered to an admin and on an unpaid, part paid or sent invoice", async () => {
    seedSession("TENANT_ADMIN");
    for (const status of ["SENT", "PARTIAL", "OVERDUE", "PAID"]) {
      const { unmount } = await mount(sale({ status }));
      expect(item()).not.toHaveAttribute("data-disabled");
      unmount();
    }
  });

  it("is off, with the reason, while the workspace is read-only", async () => {
    mockReadOnly = true;
    await mount();
    expect(item()).toHaveAttribute("data-disabled");
    expect(item()).toHaveTextContent("Read only.");
  });

  it.each([
    ["a draft", { status: "DRAFT" }],
    ["a void invoice", { status: "VOID" }],
    ["a written-off invoice", { status: "WRITTEN_OFF" }],
    ["an invoice with no order", { orderId: null }],
    ["an invoice with no customer", { customer: null }],
  ])("is not offered on %s", async (_name, over) => {
    await mount(sale(over));
    expect(item()).not.toBeInTheDocument();
  });

  it.each([
    ["without the returns add-on", () => (mockAddon = false)],
    ["without the returns plan flag", () => (mockFlagOn = false)],
    ["to staff without orders access", () => (mockDenied = ["ORDERS"])],
    ["while the permissions read is pending", () => (mockPending = true)],
    ["to a customer", () => seedSession("CUSTOMER")],
  ])("is not offered %s", async (_name, arrange) => {
    arrange();
    await mount();
    expect(item()).not.toBeInTheDocument();
  });
});
