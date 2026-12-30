import { act, fireEvent, waitFor, within } from "@testing-library/react";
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
const mockPost = jest.fn();
const mockGet = jest.fn((url: string) => {
  if (url === "/vendor-bills/bill-1") return Promise.resolve({ data: bill });
  if (url === "/audit/history")
    return Promise.resolve({ data: { entries: history, nextCursor: null } });
  return Promise.resolve({ data: [] });
});
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: (url: string) => mockGet(url),
    post: (...a: unknown[]) => mockPost(...a),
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

  describe("the bill stops being a draft while its draft form is open", () => {
    const RECEIVED =
      "This bill was received while you were editing. Your changes aren't saved. Revert the bill to draft to save them, or press Cancel to see the bill as it is now.";
    const received = {
      status: "RECEIVED",
      receivedDate: "2027-01-09T00:00:00.000Z",
      dueDate: "2027-01-20T00:00:00.000Z",
    };
    const draftSave = () => screen.queryByRole("button", { name: /save changes/i });
    /** Edits the draft: the line's cost, the note and the due date. */
    const editDraft = async () => {
      bill = { ...bill, status: "DRAFT" };
      const { queryClient } = renderWithProviders(<VendorBillDetailPage />);
      fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
      for (const [was, now] of [
        ["40", "55"],
        ["old note", "typed note"],
        ["2027-01-05", "2027-02-01"],
      ])
        fireEvent.change(screen.getByDisplayValue(was!), { target: { value: now } });
      return queryClient;
    };
    /** A colleague changes the bill; the save is refused. */
    const refusedSave = async (over: Record<string, unknown>) => {
      await editDraft();
      mockPatch.mockImplementationOnce(() => {
        bill = { ...bill, ...over };
        return Promise.reject({ response: { status: 400, data: { code: "BILL_NOT_EDITABLE" } } });
      });
      fireEvent.click(draftSave()!);
      await waitFor(() => expect(draftSave()).not.toBeInTheDocument());
    };
    /** The bill is read again with no save sent. */
    const reread = async (over: Record<string, unknown>) => {
      const queryClient = await editDraft();
      bill = { ...bill, ...over };
      await act(() => queryClient.invalidateQueries());
      await waitFor(() => expect(draftSave()).not.toBeInTheDocument());
      expect(mockPatch).not.toHaveBeenCalled();
    };
    const typedIsThere = () => {
      for (const value of ["55", "typed note", "2027-02-01"])
        expect(screen.getByDisplayValue(value)).toBeInTheDocument();
    };
    const revert = async (thenShows = "Save changes") => {
      mockPost.mockImplementationOnce(() => {
        bill = { ...bill, status: "DRAFT", receivedDate: null };
        return Promise.resolve({ data: bill });
      });
      fireEvent.click(screen.getByRole("button", { name: "Revert to draft" }));
      const dialog = await screen.findByRole("dialog");
      fireEvent.click(within(dialog).getByRole("button", { name: "Revert to draft" }));
      await waitFor(() =>
        expect(screen.queryByRole("button", { name: "Revert to draft" })).not.toBeInTheDocument(),
      );
      expect(screen.getByRole("button", { name: thenShows })).toBeInTheDocument();
    };

    it.each([
      ["a refused save", refusedSave],
      ["a re-read, no save sent", reread],
    ])("received, %s: all that was typed stays, with a notice and Cancel", async (_how, happen) => {
      await happen(received);
      expect(screen.getByText(RECEIVED)).toHaveAttribute("role", "status");
      typedIsThere();
      expect(screen.queryByRole("button", { name: "Edit" })).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      expect((await screen.findAllByText("Jan 20, 2027")).length).toBeGreaterThan(0);
      expect(screen.queryByText(RECEIVED)).not.toBeInTheDocument();
      expect(screen.queryByDisplayValue("typed note")).not.toBeInTheDocument();
      // The details form starts from the bill, not from the draft.
      fireEvent.click(screen.getByRole("button", { name: "Edit" }));
      expect(screen.getByLabelText("Notes")).toHaveValue("old note");
    });

    it("after a revert Save is back, sends what stands in the form, and no older text returns", async () => {
      await refusedSave(received);
      await revert();
      expect(screen.queryByText(RECEIVED)).not.toBeInTheDocument();
      typedIsThere();
      fireEvent.change(screen.getByDisplayValue("2027-02-01"), { target: { value: "2027-02-15" } });
      fireEvent.click(draftSave()!);
      await waitFor(() =>
        expect(mockPatch.mock.calls[1]?.[1]).toMatchObject({
          notes: "typed note",
          dueDate: "2027-02-15",
          items: [{ unitCost: 55 }],
        }),
      );
      await waitFor(() => expect(draftSave()).not.toBeInTheDocument());
    });

    it("text typed in the details form stays through a revert, and Save sends only it", async () => {
      bill = { ...bill, ...received };
      await open();
      type(/Supplier's invoice no\./, "INV-9");
      await revert("Save");
      expect(screen.getByLabelText(/Supplier's invoice no\./)).toHaveValue("INV-9");
      save();
      await waitFor(() =>
        expect(mockPatch.mock.calls.map((c) => c[1])).toEqual([{ supplierInvoiceNumber: "INV-9" }]),
      );
    });

    it("details form, revert, Edit, Save, received again: no form opens by itself", async () => {
      bill = { ...bill, ...received };
      const { queryClient } = renderWithProviders(<VendorBillDetailPage />);
      fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
      type("Due date", "2027-02-01");
      await revert("Save");
      fireEvent.click(screen.getByRole("button", { name: "Edit" }));
      expect(screen.queryByDisplayValue("2027-02-01")).not.toBeInTheDocument();
      fireEvent.change(screen.getByDisplayValue("2027-01-20"), { target: { value: "2027-02-15" } });
      fireEvent.click(draftSave()!);
      await waitFor(() => expect(draftSave()).not.toBeInTheDocument());
      bill = { ...bill, status: "RECEIVED", receivedDate: received.receivedDate };
      await act(() => queryClient.invalidateQueries());
      expect(await screen.findByRole("button", { name: "Revert to draft" })).toBeInTheDocument();
      expect(screen.queryByLabelText("Notes")).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Edit" })).toBeInTheDocument();
    });

    const paid = (method: string) => [
      {
        id: "pay-1",
        method,
        amount: 10,
        supplierCreditId: method === "CREDIT_NOTE" ? "credit-1" : null,
        createdAt: "2027-01-09T00:00:00.000Z",
      },
    ];
    const PAYMENT =
      "A payment was recorded while you were editing. Your changes can't be saved. Press Cancel to see the bill.";
    const VOIDED =
      "This bill was voided while you were editing. Your changes can't be saved. Press Cancel to see the bill.";
    /**
     * Every state a bill can be in, by payment. The server's answer to a revert for the same rows is in
     * apps/api/src/vendor-bills/vendor-bills.cash-payments.spec.ts ("which bills go back to draft").
     */
    const STATES: [status: string, receipt: boolean, payment: string, notice: string | null][] = [
      ["DRAFT", false, "none", null],
      ["DRAFT", false, "CREDIT_NOTE", null],
      ["RECEIVED", true, "none", RECEIVED],
      ["RECEIVED", true, "CREDIT_NOTE", RECEIVED],
      ["RECEIVED", true, "CASH", PAYMENT],
      ["PARTIAL", true, "none", RECEIVED],
      ["PARTIAL", true, "CREDIT_NOTE", RECEIVED],
      ["PARTIAL", true, "CASH", PAYMENT],
      ["PARTIAL", false, "CASH", PAYMENT],
      ["PAID", true, "CREDIT_NOTE", PAYMENT],
      ["PAID", true, "CASH", PAYMENT],
      ["PAID", false, "CASH", PAYMENT],
      ["VOID", true, "none", VOIDED],
      ["VOID", false, "none", VOIDED],
    ];
    const stateOf = (status: string, receipt: boolean, payment: string) => ({
      status,
      receivedDate: receipt ? received.receivedDate : null,
      payments: payment === "none" ? [] : paid(payment),
      totalPaid: payment === "none" ? 0 : status === "PAID" ? 40 : 10,
    });
    const buttons = () =>
      ["Edit", "Cancel", "Save", "Save changes", "Revert to draft"].filter(
        (name) => screen.queryAllByRole("button", { name }).length > 0,
      );
    const REVERTS = ["RECEIVED", "PARTIAL"];

    it.each(STATES)("table, no form open: %s, receipt %s, payment %s", async (...row) => {
      const [status, receipt, payment] = row;
      bill = { ...bill, ...stateOf(status, receipt, payment) };
      renderWithProviders(<VendorBillDetailPage />);
      await screen.findByText("Bill Details");
      expect(buttons()).toEqual([
        ...(status === "VOID" ? [] : ["Edit"]),
        ...(REVERTS.includes(status) ? ["Revert to draft"] : []),
      ]);
      expect(screen.queryByText(/while you were editing/)).not.toBeInTheDocument();
    });

    it.each(STATES)("table, draft form open: %s, receipt %s, payment %s", async (...row) => {
      const [status, receipt, payment, notice] = row;
      const queryClient = await editDraft();
      bill = { ...bill, ...stateOf(status, receipt, payment) };
      await act(() => queryClient.invalidateQueries());
      await waitFor(() => expect(draftSave() === null).toBe(status !== "DRAFT"));
      expect(screen.queryByText(/while you were editing/)?.textContent ?? null).toBe(notice);
      typedIsThere();
      const shown = buttons();
      expect(shown).toEqual([
        "Cancel",
        ...(status === "DRAFT" ? ["Save changes"] : []),
        ...(REVERTS.includes(status) ? ["Revert to draft"] : []),
      ]);
      // Each way out the notice names is on the page.
      for (const name of ["Cancel", "Revert to draft"])
        if (notice?.includes(name.replace(" to draft", " the bill to draft")))
          expect(shown).toContain(name);
    });

    it.each(STATES)("table, details form open: %s, receipt %s, payment %s", async (...row) => {
      const [status, receipt, payment] = row;
      bill = { ...bill, ...received };
      const { queryClient } = renderWithProviders(<VendorBillDetailPage />);
      fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
      type("Notes", "typed note");
      bill = { ...bill, ...stateOf(status, receipt, payment) };
      await act(() => queryClient.invalidateQueries());
      await waitFor(() =>
        expect(buttons()).toEqual([
          ...(status === "DRAFT" ? ["Edit"] : []),
          "Cancel",
          "Save",
          ...(REVERTS.includes(status) ? ["Revert to draft"] : []),
        ]),
      );
      expect(screen.getByLabelText("Notes")).toHaveValue("typed note");
      expect(screen.queryByText(/while you were editing/)).not.toBeInTheDocument();
    });
  });

  it("a half-typed due date on a draft holds the save, with the field's own message", async () => {
    bill = { ...bill, status: "DRAFT" };
    await open();
    const due = screen.getByDisplayValue("2027-01-05") as HTMLInputElement;
    // jsdom can't half-type a date: a browser gives the value "" and refuses the field.
    due.reportValidity = jest.fn(() => false);
    fireEvent.change(due, { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: /save changes/i }));
    await new Promise((r) => setTimeout(r, 50));
    expect(mockPatch).not.toHaveBeenCalled();
    expect(due.reportValidity).toHaveBeenCalled();
  });

  it("an emptied number that also stands in the note says Bill updated", async () => {
    mockPatch.mockImplementationOnce(() => Promise.resolve({ data: bill }));
    await open();
    type(/Supplier's invoice no\./, "");
    save();
    expect((await screen.findAllByText("Bill updated")).length).toBeGreaterThan(0);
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
