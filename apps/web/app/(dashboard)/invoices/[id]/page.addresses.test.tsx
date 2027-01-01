import * as React from "react";
import userEvent from "@testing-library/user-event";
import { renderWithProviders, screen, within } from "@/test-utils/render";
import { seedSession } from "@/test-utils/session";
import InvoiceDetailPage from "./page";

const mockSave = jest.fn();
let mockStatus = "SENT";
let mockEmail: string | null = "buyer@acme.test";
let mockBalance = "107.00";
let mockExtra: Record<string, unknown> = {};
let mockDenied: string[] = [];
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  useParams: () => ({ id: "inv-1" }),
  usePathname: () => "/invoices/inv-1",
  useSearchParams: () => new URLSearchParams(),
}));
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: jest.fn().mockResolvedValue({ data: {} }),
    post: jest.fn(),
    patch: jest.fn(),
    delete: jest.fn(),
  },
}));
jest.mock("@/lib/read-only-gate", () => ({
  ...jest.requireActual("@/lib/read-only-gate"),
  useReadOnlyGate: () => ({ readOnly: false, line: null, hintId: "ro-line" }),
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
    useSaveInvoiceAddress: () => ({ mutate: mockSave, isPending: false }),
    useInvoice: () => ({
      data: {
        id: "inv-1",
        invoiceNumber: "INV-0014",
        status: mockStatus,
        total: "107.00",
        paidAmount: "0.00",
        balanceDue: mockBalance,
        issueDate: "2026-09-01T00:00:00.000Z",
        customerId: "c1",
        customer: { id: "c1", businessName: "Acme Foods", email: mockEmail },
        items: [],
        payments: [],
        orderId: "o1",
        order: { orderNumber: "SO-100", status: "DELIVERED" },
        sendState: { state: "markedSentNotEmailed", lastSentAt: null },
        ...mockExtra,
      },
      isLoading: false,
      isError: false,
    }),
  };
});
// The permissions read settles after the first paint; a fixed answer keeps the inventory steady.
jest.mock("@/lib/api/my-permissions", () => ({
  ...jest.requireActual("@/lib/api/my-permissions"),
  useDeniedGroups: () => mockDenied,
}));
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

/** The viewport: every `(max-width: Npx)` query answers from this width. */
function setWidth(width: number) {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: (q: string) => {
      const max = /max-width:\s*(\d+)px/.exec(q);
      return {
        matches: max ? width <= Number(max[1]) : false,
        media: q,
        onchange: null,
        addEventListener: jest.fn(),
        removeEventListener: jest.fn(),
        addListener: jest.fn(),
        removeListener: jest.fn(),
        dispatchEvent: () => false,
      };
    },
  });
}
const user = () => userEvent.setup({ pointerEventsCheck: 0 });

beforeEach(() => {
  jest.clearAllMocks();
  mockStatus = "SENT";
  mockEmail = "buyer@acme.test";
  mockBalance = "107.00";
  mockExtra = {};
  mockDenied = [];
  setWidth(1440);
  seedSession("OPERATOR");
});
afterEach(() => seedSession(null));

const MAIN = { id: "a1", label: "Main", line1: "1 Main St", line2: null, city: "Austin", state: "TX", zip: "78701" }; // prettier-ignore
const DOCK = { id: "a2", label: "Dock", line1: "9 Dock Rd", line2: "Gate 2", city: "Waco", state: "TX", zip: "76701", addressType: "DELIVERY" }; // prettier-ignore
const read = (over: object = {}) => ({
  customer: { id: "c1", businessName: "Acme Foods", addresses: [MAIN, DOCK] },
  billTo: MAIN,
  shipTo: null,
  addressesEditable: true,
  ...over,
});
const open = async (kind: string) => {
  const button = screen.getByRole("button", { name: new RegExp(`${kind} address`) });
  await user().click(button);
  return { button, dialog: screen.getByRole("dialog") };
};

/** W-1811 + W-3703: the page read `customer.address`, which the server never sends, so no address ever showed. */
describe("the invoice page's addresses", () => {
  it("W-1811: shows where it is billed and where it ships", () => {
    mockExtra = read({ shipTo: DOCK });
    renderWithProviders(<InvoiceDetailPage />);
    expect(screen.getByText("1 Main St")).toBeInTheDocument();
    expect(screen.getByText("Austin, TX 78701")).toBeInTheDocument();
    expect(screen.getByText("Ship To")).toBeInTheDocument();
    expect(screen.getByText("9 Dock Rd")).toBeInTheDocument();
    expect(screen.getByText("Gate 2")).toBeInTheDocument();
  });

  it.each(["DRAFT", "SENT", "PAID", "VOID"])(
    "%s: no ship-to yet, one press on the customer's shipping address adds it",
    async (status) => {
      mockStatus = status;
      mockExtra = read();
      renderWithProviders(<InvoiceDetailPage />);
      expect(screen.queryByText("9 Dock Rd")).not.toBeInTheDocument(); // the paper has none either
      const { button, dialog } = await open("ship-to");
      expect(button).toHaveTextContent("Add ship-to address");
      expect(dialog).toHaveTextContent("Changes invoice INV-0014 only.");
      const [first, second] = within(dialog).getAllByRole("radio");
      expect(first).toBe(within(dialog).getByRole("radio", { name: /9 Dock Rd/ }));
      expect(first).toBeChecked();
      expect(second).toBe(within(dialog).getByRole("radio", { name: /1 Main St/ }));
      await user().click(within(dialog).getByRole("button", { name: "Save" }));
      const { id: _id, label: _label, addressType: _type, ...address } = DOCK;
      expect(mockSave.mock.calls[0][0]).toEqual({ id: "inv-1", shipTo: address });
    },
  );

  it("the customer's address, shown as bill-to, can be kept on the invoice", async () => {
    mockExtra = read();
    renderWithProviders(<InvoiceDetailPage />);
    const { dialog } = await open("bill-to");
    expect(within(dialog).getByRole("radio", { name: /1 Main St/ })).toBeChecked();
    await user().click(within(dialog).getByRole("button", { name: "Save" }));
    expect(mockSave.mock.calls[0][0]).toMatchObject({ billTo: { line1: "1 Main St" } });
  });

  it("another address is typed; the street is needed", async () => {
    mockExtra = read();
    renderWithProviders(<InvoiceDetailPage />);
    const { dialog } = await open("bill-to");
    await user().click(within(dialog).getByRole("radio", { name: "Another address" }));
    await user().click(within(dialog).getByRole("button", { name: "Save" }));
    expect(mockSave).not.toHaveBeenCalled();
    await user().type(within(dialog).getByLabelText("Street"), "5 Office Ave");
    await user().type(within(dialog).getByLabelText("City"), "Austin");
    await user().click(within(dialog).getByRole("button", { name: "Save" }));
    expect(mockSave.mock.calls[0][0]).toEqual({
      id: "inv-1",
      billTo: { line1: "5 Office Ave", line2: "", city: "Austin", state: "", zip: "" },
    });
  });

  it("an address only this invoice has opens in the fields", async () => {
    mockExtra = read({ shipTo: { line1: "3 Own St", line2: null, city: "Waco", state: "TX", zip: "76701" } }); // prettier-ignore
    renderWithProviders(<InvoiceDetailPage />);
    const { dialog } = await open("ship-to");
    expect(within(dialog).getByLabelText("Street")).toHaveValue("3 Own St");
  });

  it("a stored ship-to can be taken off again", async () => {
    mockExtra = read({ shipTo: DOCK });
    renderWithProviders(<InvoiceDetailPage />);
    const { dialog } = await open("ship-to");
    await user().click(within(dialog).getByRole("radio", { name: "No ship-to address" }));
    await user().click(within(dialog).getByRole("button", { name: "Save" }));
    expect(mockSave.mock.calls[0][0]).toEqual({ id: "inv-1", shipTo: null });
  });

  it("a refused save says so and keeps the window and the text; a click outside keeps them too", async () => {
    mockSave.mockImplementation((_dto, on) => on.onError(new Error("Network Error")));
    mockExtra = read({ customer: { id: "c1", businessName: "Acme" } });
    renderWithProviders(<InvoiceDetailPage />);
    const { dialog } = await open("ship-to");
    await user().type(within(dialog).getByLabelText("Street"), "5 Office Ave");
    await user().click(within(dialog).getByRole("button", { name: "Save" }));
    expect(await screen.findByText("Address not changed")).toBeInTheDocument();
    await user().click(document.querySelector("[data-modal-overlay]")!);
    expect(within(screen.getByRole("dialog")).getByLabelText("Street")).toHaveValue("5 Office Ave");
  });

  it("Finance is closed for this person: the addresses without a button", () => {
    mockDenied = ["FINANCE"];
    mockExtra = read({ shipTo: DOCK });
    renderWithProviders(<InvoiceDetailPage />);
    expect(screen.getByText("9 Dock Rd")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /-to address/ })).not.toBeInTheDocument();
  });

  it("Escape closes it and focus goes back to the button", async () => {
    mockExtra = read();
    renderWithProviders(<InvoiceDetailPage />);
    const { button } = await open("ship-to");
    await user().keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(button).toHaveFocus();
  });

  it("no address yet: whoever may edit adds one", async () => {
    mockExtra = read({ billTo: null, shipTo: null, customer: { id: "c1", businessName: "Acme" } });
    renderWithProviders(<InvoiceDetailPage />);
    expect(screen.getByRole("button", { name: "Add ship-to address" })).toBeInTheDocument();
  });

  it("may not edit: the addresses without a button", () => {
    mockExtra = read({ addressesEditable: false, shipTo: DOCK });
    renderWithProviders(<InvoiceDetailPage />);
    expect(screen.getByText("1 Main St")).toBeInTheDocument();
    expect(screen.getByText("9 Dock Rd")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /-to address/ })).not.toBeInTheDocument();
  });

  it("a customer, who is sent no addresses, sees no empty heading", () => {
    seedSession("CUSTOMER");
    renderWithProviders(<InvoiceDetailPage />);
    expect(screen.queryByText("Ship To")).not.toBeInTheDocument();
  });
});
