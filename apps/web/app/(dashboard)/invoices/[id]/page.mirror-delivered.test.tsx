import * as React from "react";
import { fireEvent, screen, waitFor, renderWithProviders } from "@/test-utils/render";
import { seedSession } from "@/test-utils/session";
import InvoiceDetailPage from "./page";

/** W-3147: "Mark delivered" on the invoice of any undelivered sale, through the order page's own status door. */
let mockInvoice: Record<string, unknown>;
let mockOrder: Record<string, unknown>;
let mockDenied: string[] = [];
let mockReadOnly = false;
const mockSend = jest.fn();
const mockInvalidate = jest.fn();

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
  for (const key of Object.keys(actual)) if (/^use[A-Z]/.test(key)) hooks[key] = idle;
  return {
    ...actual,
    ...hooks,
    invalidateInvoiceMoney: (...args: unknown[]) => mockInvalidate(...args),
    useInvoice: () => ({ data: mockInvoice, isLoading: false, isError: false }),
  };
});
jest.mock("@/lib/api/orders", () => ({
  ...jest.requireActual("@/lib/api/orders"),
  useOrder: () => ({ refetch: async () => ({ data: mockOrder, isError: false }) }),
  useUpdateOrderStatus: () => ({ mutateAsync: mockSend }),
  useDeleteOrder: () => ({ mutateAsync: jest.fn(), isPending: false }),
}));
jest.mock("@/lib/api/my-permissions", () => ({
  ...jest.requireActual("@/lib/api/my-permissions"),
  useDeniedGroups: () => mockDenied,
}));
jest.mock("@/lib/read-only-gate", () => ({
  ...jest.requireActual("@/lib/read-only-gate"),
  useReadOnlyGate: () => ({ readOnly: mockReadOnly, line: null, hintId: "h" }),
}));
jest.mock("@/lib/api/counter-sale", () => ({
  ...jest.requireActual("@/lib/api/counter-sale"),
  useCounterSaleGate: () => ({ capability: undefined, mayUseTill: true, loading: false }),
}));
jest.mock("../../orders/[id]/_components/PickupCompleteDialog", () => ({
  PickupCompleteDialog: ({ open, orderNumber }: { open: boolean; orderNumber: string }) =>
    open ? <div role="dialog">Hand over {orderNumber}</div> : null,
}));
jest.mock("@/lib/api/tracked-categories", () => ({ useTrackedCategories: () => ({ data: [] }) }));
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

const order = (status: string, fulfillPath = "ROUTE") => ({
  id: "o1",
  orderNumber: "ORD-9",
  status,
  fulfillPath,
  lineItems: [],
});
const sale = (status: string, fulfillPath = "ROUTE", more: object = {}) => {
  mockOrder = order(status, fulfillPath);
  mockInvoice = {
    id: "inv-1",
    invoiceNumber: "INV-0015",
    status: "DRAFT",
    pendingMirror: true,
    total: "100.00",
    paidAmount: "0.00",
    balanceDue: "100.00",
    issueDate: "2026-09-01T00:00:00.000Z",
    customer: { id: "c1", businessName: "Acme Foods" },
    items: [],
    payments: [],
    orderId: "o1",
    order: { status, orderNumber: "ORD-9", fulfillPath },
    ...more,
  };
};

beforeEach(() => {
  seedSession("OPERATOR");
  mockDenied = [];
  mockReadOnly = false;
  mockSend.mockReset().mockResolvedValue({});
  mockInvalidate.mockReset();
});
afterEach(() => seedSession(null));

const show = () => renderWithProviders(<InvoiceDetailPage />);
const button = (name = "Mark delivered") => screen.queryByRole("button", { name });
const press = () => {
  fireEvent.click(button()!);
  const all = screen.getAllByRole("button", { name: "Mark delivered" });
  fireEvent.click(all[all.length - 1]!);
};
const sent = () => mockSend.mock.calls.map(([v]) => v.status);

describe("Mark delivered on an undelivered sale's invoice", () => {
  it("a pending sale is confirmed, then delivered, then the invoice is re-read", async () => {
    sale("PENDING");
    show();
    press();
    await waitFor(() => expect(sent()).toEqual(["CONFIRMED", "DELIVERED"]));
    await waitFor(() => expect(mockInvalidate).toHaveBeenCalledWith(expect.anything(), "inv-1"));
  });

  it.each(["CONFIRMED", "OUT_FOR_DELIVERY"])("a %s sale takes one step", async (status) => {
    sale(status);
    show();
    press();
    await waitFor(() => expect(sent()).toEqual(["DELIVERED"]));
  });

  it("a refused second step says why, keeps the button and goes on from Confirmed", async () => {
    sale("PENDING");
    mockSend.mockImplementation(async ({ status }) => {
      if (status === "CONFIRMED") {
        mockOrder = order("CONFIRMED");
        return {};
      }
      throw { response: { status: 409, data: { message: "This order is on a delivery run." } } };
    });
    show();
    press();
    expect(
      await screen.findByText(
        "The order is confirmed, but not delivered yet. This order is on a delivery run.",
      ),
    ).toBeInTheDocument();
    expect(mockInvalidate).toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Not yet" }));
    mockSend.mockClear().mockResolvedValue({});
    press();
    await waitFor(() => expect(sent()).toEqual(["DELIVERED"]));
  });

  it("two quick presses send once", async () => {
    sale("CONFIRMED");
    show();
    fireEvent.click(button()!);
    const yes = screen.getAllByRole("button", { name: "Mark delivered" }).pop()!;
    fireEvent.click(yes);
    fireEvent.click(yes);
    await waitFor(() => expect(mockInvalidate).toHaveBeenCalled());
    expect(sent()).toEqual(["DELIVERED"]);
  });

  it("someone else delivered it first: nothing is sent", async () => {
    sale("CONFIRMED");
    mockOrder = order("DELIVERED");
    show();
    press();
    await waitFor(() => expect(mockInvalidate).toHaveBeenCalled());
    expect(mockSend).not.toHaveBeenCalled();
  });

  it("a credit-limit refusal opens the credit dialog", async () => {
    sale("CONFIRMED");
    mockSend.mockRejectedValue({
      response: {
        status: 409,
        data: { code: "CREDIT_LIMIT_EXCEEDED", message: "Over the limit.", limit: 1, exposure: 2 },
      },
    });
    show();
    press();
    expect(await screen.findByText("Credit limit exceeded")).toBeInTheDocument();
  });

  it("a pickup sale says Picked up and opens the hand-over", async () => {
    sale("CONFIRMED", "PICKUP");
    show();
    expect(button()).toBeNull();
    fireEvent.click(button("Picked up")!);
    expect(await screen.findByText("Hand over ORD-9")).toBeInTheDocument();
    expect(mockSend).not.toHaveBeenCalled();
  });

  it.each([
    ["a carrier sale", () => sale("CONFIRMED", "SHIP")],
    ["a pending pickup", () => sale("PENDING", "PICKUP")],
    ["a partly delivered order", () => sale("PARTIALLY_DELIVERED")],
    ["no orders access", () => (sale("CONFIRMED"), (mockDenied = ["ORDERS"]))],
    ["a read-only workspace", () => (sale("CONFIRMED"), (mockReadOnly = true))],
  ])("%s gets the note with no button", (_name, set) => {
    set();
    show();
    expect(document.body.textContent).toContain("This invoice follows order #ORD-9");
    expect(button()).toBeNull();
    expect(button("Picked up")).toBeNull();
  });

  it("never two buttons: a deliver-later sale keeps the W-2860 button only", () => {
    sale("PENDING", "ROUTE", { issueSaleOffered: true, deliverLater: true });
    show();
    expect(screen.getAllByRole("button", { name: "Mark delivered" })).toHaveLength(1);
    expect(document.body.textContent).not.toContain("This invoice follows");
  });

  it("'edit the order' is a link to the order where the lines can't be changed here", () => {
    sale("CONFIRMED");
    show();
    expect(screen.getByRole("link", { name: "edit the order" })).toHaveAttribute(
      "href",
      "/orders/o1",
    );
  });
});
