import { fireEvent, waitFor } from "@testing-library/react";
import { renderWithProviders, screen } from "@/test-utils/render";
import VendorBillDetailPage from "./page";

/** W-3628: note, due date, terms and the supplier's number change in place on a received or paid bill. */
jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "bill-1" }),
  useRouter: () => ({ push: jest.fn(), back: jest.fn(), replace: jest.fn() }),
}));
jest.mock("@/lib/tenant-timezone", () => ({
  ...jest.requireActual("@/lib/tenant-timezone"),
  useTenantToday: () => "2027-01-10",
}));

let bill: Record<string, unknown>;
let history: unknown[];
const mockPatch = jest.fn();
const mockGet = jest.fn((url: string) => {
  if (url === "/vendor-bills/bill-1") return Promise.resolve({ data: bill });
  if (url === "/audit/history")
    return Promise.resolve({ data: { entries: history, nextCursor: null } });
  return Promise.resolve({ data: [] });
});
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: (url: string) => mockGet(url),
    post: jest.fn(),
    patch: (...a: unknown[]) => mockPatch(...a),
    delete: jest.fn(),
  },
}));

beforeEach(() => {
  jest.clearAllMocks();
  history = [];
  bill = {
    id: "bill-1",
    billNumber: "BILL-000001",
    supplierId: "sup-1",
    supplier: { id: "sup-1", name: "Acme Supply" },
    status: "RECEIVED",
    billDate: "2026-12-01T00:00:00.000Z",
    dueDate: "2027-01-05T00:00:00.000Z",
    termsLabel: null,
    notes: "old note",
    totalOwed: 40,
    totalPaid: 0,
    supplierInvoiceNumber: "INV1001",
    items: [{ id: "i1", description: "Acme Cola", qty: 1, unitCost: 40, productId: "p1" }],
    payments: [],
    createdAt: "2026-12-01T10:00:00.000Z",
    updatedAt: "2026-12-01T10:00:00.000Z",
  };
  mockPatch.mockImplementation((_url: string, sent: Record<string, unknown>) => {
    bill = { ...bill, ...sent };
    return Promise.resolve({ data: bill });
  });
});

const open = async () => {
  renderWithProviders(<VendorBillDetailPage />);
  fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
};
const type = (label: string | RegExp, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
const save = () => fireEvent.click(screen.getByRole("button", { name: "Save" }));

describe("VendorBillDetailPage: details of a posted bill (W-3628)", () => {
  it("terms move the due date from the bill's date; Save sends only what changed; Overdue follows", async () => {
    await open();
    expect(screen.getAllByText(/Overdue/).length).toBeGreaterThan(0);
    type("Terms", "Net 45");
    expect(screen.getByLabelText("Due date")).toHaveValue("2027-01-15");
    save();
    await waitFor(() =>
      expect(mockPatch.mock.calls).toEqual([
        ["/vendor-bills/bill-1", { termsLabel: "Net 45", dueDate: "2027-01-15" }],
      ]),
    );
    expect(await screen.findByText("Net 45")).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByText(/Overdue/)).not.toBeInTheDocument());
    expect(screen.getByRole("button", { name: "Edit" })).toHaveFocus();
    // History shows the new row without a reload
    expect(mockGet.mock.calls.filter(([url]) => url === "/audit/history")).toHaveLength(2);
  });

  it("a paid bill: a due date typed after the terms stays, and an emptied note is sent empty", async () => {
    bill = { ...bill, status: "PAID", totalPaid: 40 };
    await open();
    type("Terms", "Net 30");
    type("Due date", "2027-02-01");
    type("Notes", "");
    save();
    await waitFor(() =>
      expect(mockPatch.mock.calls[0]?.[1]).toEqual({
        termsLabel: "Net 30",
        dueDate: "2027-02-01",
        notes: "",
      }),
    );
  });

  it("nothing changed: Save closes without a request", async () => {
    await open();
    save();
    expect(await screen.findByRole("button", { name: "Edit" })).toBeInTheDocument();
    expect(mockPatch).not.toHaveBeenCalled();
  });

  it("a void bill offers no Edit", async () => {
    bill = { ...bill, status: "VOID" };
    renderWithProviders(<VendorBillDetailPage />);
    expect(await screen.findByText("This bill is void.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Edit" })).not.toBeInTheDocument();
  });

  it("a duplicate number asks first; Save anyway sends the note with it", async () => {
    mockPatch.mockRejectedValueOnce({
      response: {
        status: 409,
        data: {
          code: "DUPLICATE_VENDOR_BILL",
          duplicate: { billId: "b9", billNumber: "BILL-9", status: "RECEIVED", totalOwed: 1 },
        },
      },
    });
    await open();
    type(/Supplier's invoice no\./, "INV-9");
    type("Notes", "new note");
    save();
    fireEvent.click(await screen.findByRole("button", { name: "Save anyway" }));
    await waitFor(() =>
      expect(mockPatch.mock.calls[1]?.[1]).toEqual({
        supplierInvoiceNumber: "INV-9",
        notes: "new note",
        allowDuplicate: true,
      }),
    );
  });

  it("a draft's emptied note and due date are sent empty", async () => {
    bill = { ...bill, status: "DRAFT" };
    await open();
    fireEvent.change(screen.getByDisplayValue("old note"), { target: { value: "" } });
    fireEvent.change(screen.getByDisplayValue("2027-01-05"), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: /save changes/i }));
    await waitFor(() =>
      expect(mockPatch.mock.calls[0]?.[1]).toMatchObject({ notes: "", dueDate: "" }),
    );
  });

  it("History names each change, from and to", async () => {
    history = [
      {
        id: "e1",
        at: "2027-01-10T15:04:00.000Z",
        action: "supplier-bill.details-edited",
        label: "Supplier bill details changed",
        actor: { id: "u1", name: "Pat Admin" },
        before: { status: "PAID", total: 40, dueDate: "2027-01-05", notes: null },
        after: { status: "PAID", total: 40, dueDate: "2027-01-20", notes: "Call Acme first" },
        reason: null,
        refs: [],
        legacy: false,
      },
    ];
    renderWithProviders(<VendorBillDetailPage />);
    expect(
      await screen.findByText("Due date changed from Jan 5, 2027 to Jan 20, 2027"),
    ).toBeInTheDocument();
    expect(screen.getByText("Note changed from empty to Call Acme first")).toBeInTheDocument();
    expect(screen.queryByText(/^(Status|Total): /)).not.toBeInTheDocument();
  });
});
