import * as React from "react";
import { act, render, screen, fireEvent, within, waitFor } from "@testing-library/react";
import { PurchaseOrderDetail } from "./PurchaseOrderDetail";
import { poActions } from "./po-detail-logic";
import { fmtDate } from "@/lib/formatting";

const setTitle = jest.fn();
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle }) }));
jest.mock("./LandedCharges", () => ({ LandedCharges: () => null }));
jest.mock("@routeflow/ui/web", () => {
  const actual = jest.requireActual("@routeflow/ui/web");
  return { ...actual, useToast: () => ({ toast }) };
});

const refetch = jest.fn();
const sendMutate = jest.fn();
const closeMutate = jest.fn();
const cancelMutate = jest.fn();
const reopenMutate = jest.fn();
const pdfMutateAsync = jest.fn();
const toast = jest.fn();
let poState: { data?: unknown; isLoading: boolean; isError: boolean; error?: unknown } = {
  isLoading: false,
  isError: false,
};
let planFlag = { enabled: true, resolved: true, failed: false };

jest.mock("@/lib/api/plan-flags", () => ({ usePlanFlag: () => planFlag }));
jest.mock("@/lib/api/inventory", () => ({
  usePurchaseOrder: () => ({ ...poState, refetch }),
  useSendPurchaseOrder: () => ({ mutate: sendMutate, isPending: false }),
  useClosePurchaseOrder: () => ({ mutate: closeMutate, isPending: false }),
  useCancelPurchaseOrder: () => ({ mutate: cancelMutate, isPending: false }),
  useReopenPurchaseOrder: () => ({ mutate: reopenMutate, isPending: false }),
  usePurchaseOrderPdf: () => ({ mutateAsync: pdfMutateAsync, isPending: false }),
  useReceivePurchaseOrder: () => ({ mutate: jest.fn(), isPending: false }),
  useUpdatePurchaseOrder: () => ({ mutate: jest.fn(), isPending: false }),
  useSuppliers: () => ({ data: [{ id: "s1", name: "Acme Supply", isActive: true }] }),
}));
jest.mock("./PoReconciliation", () => ({ PoReconciliation: () => null }));
jest.mock("@/lib/api/products", () => ({
  useProducts: () => ({ data: { data: [{ id: "p1", name: "Widget", sku: "W-1" }] } }),
  useProductsByIds: () => ({
    data: [{ id: "p1", name: "Widget", sku: "W-1" }],
    isLoading: false,
    isError: false,
  }),
}));
// the edit modal has its own tests; here it is a marker
jest.mock("../../inventory/_components/PurchaseOrdersEditModal", () => ({
  PurchaseOrdersEditModal: ({ po }: { po: { poNumber: string } }) => (
    <div data-testid="edit-modal">{po.poNumber}</div>
  ),
}));
const push = jest.fn();
const replace = jest.fn();
let search = "";
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push, replace }),
  useSearchParams: () => new URLSearchParams(search),
}));

const po = (over: Record<string, unknown> = {}) => ({
  id: "po1",
  poNumber: "PO-0007",
  status: "DRAFT",
  supplier: { id: "s1", name: "Acme Supply", isActive: true },
  expectedDate: "2026-10-15T00:00:00.000Z",
  notes: "Dock 2, before noon",
  totalAmount: "80.00",
  createdAt: "2026-10-01T00:00:00.000Z",
  items: [
    {
      id: "i1",
      productId: "p1",
      product: { id: "p1", name: "Widget", unit: "ea" },
      qtyOrdered: "20",
      qtyReceived: "0",
      unitCost: "4",
      totalCost: "80",
    },
  ],
  receipts: [],
  vendorBill: null,
  ...over,
});

const show = (data: unknown) => {
  poState = { data, isLoading: false, isError: false };
  return render(<PurchaseOrderDetail id="po1" />);
};

beforeEach(() => {
  jest.clearAllMocks();
  search = "";
  poState = { isLoading: false, isError: false };
  planFlag = { enabled: true, resolved: true, failed: false };
});

describe("poActions (status to actions)", () => {
  it.each([
    ["DRAFT", { edit: true, send: true, receive: true, close: false, cancel: true, reopen: false }],
    ["SENT", { edit: true, send: false, receive: true, close: true, cancel: true, reopen: false }],
    [
      "PARTIAL",
      { edit: true, send: false, receive: true, close: true, cancel: false, reopen: false },
    ],
    [
      "RECEIVED",
      { edit: true, send: false, receive: true, close: true, cancel: false, reopen: false },
    ],
    [
      "CLOSED",
      { edit: false, send: false, receive: false, close: false, cancel: false, reopen: true },
    ],
    [
      "CANCELLED",
      { edit: false, send: false, receive: false, close: false, cancel: false, reopen: true },
    ],
  ])("%s", (status, expected) => {
    expect(poActions(status as never)).toEqual(expected);
  });
});

describe("PurchaseOrderDetail", () => {
  it("W-1477 S2b: DRAFT offers Cancel PO behind a confirm, and the confirm cancels this PO", () => {
    show(po());
    fireEvent.click(screen.getByRole("button", { name: "Cancel PO" }));
    expect(cancelMutate).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Yes, cancel PO" }));
    expect(cancelMutate).toHaveBeenCalledWith("po1", expect.anything());
  });

  it("B1549: cancelling an emailed PO says the supplier was emailed; a cancel that met a send shows the reason", () => {
    show(po({ status: "SENT" }));
    fireEvent.click(screen.getByRole("button", { name: "Cancel PO" }));
    expect(screen.getByText(/The supplier already has this PO by email\./)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Yes, cancel PO" }));
    const opts = cancelMutate.mock.calls[0]?.[1] as {
      onSuccess: (r: unknown) => void;
      onError: (e: unknown) => void;
    };
    act(() => opts.onSuccess({ supplierEmailed: true }));
    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({
        title: expect.stringContaining("The supplier was already emailed this order"),
        variant: "success",
      }),
    );
    act(() =>
      opts.onError({
        response: { status: 409, data: { code: "PO_SEND_IN_PROGRESS", message: "x" } },
      }),
    );
    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({
        title:
          "This purchase order is being emailed to the supplier right now. Wait a moment, then try again.",
        variant: "error",
      }),
    );
  });

  it("W-1477 S2b: no Cancel PO once anything was received, or while a live bill is linked", () => {
    const first = show(po({ status: "PARTIAL" }));
    expect(screen.queryByRole("button", { name: "Cancel PO" })).toBeNull();
    first.unmount();
    show(
      po({
        status: "SENT",
        vendorBill: { id: "b1", billNumber: "BILL-2026-0003", status: "DRAFT" },
      }),
    );
    expect(screen.queryByRole("button", { name: "Cancel PO" })).toBeNull();
  });

  it("W-1477 S2b: a CANCELLED PO shows its badge and date and offers only Reopen", () => {
    show(
      po({
        status: "CANCELLED",
        cancelledAt: "2026-12-02T15:00:00.000Z",
        sentAt: "2026-12-01T09:00:00.000Z",
      }),
    );
    expect(screen.getByText("Cancelled")).toBeInTheDocument();
    for (const name of ["Edit", "Send", "Receive", "Close", "Cancel PO"]) {
      expect(screen.queryByRole("button", { name })).toBeNull();
    }
    expect(screen.getByTestId("po-lifecycle")).toHaveTextContent(
      `Sent ${fmtDate("2026-12-01T09:00:00.000Z")} · Cancelled ${fmtDate("2026-12-02T15:00:00.000Z")}`,
    );
  });

  describe("W-3632: Reopen", () => {
    const press = (over: Record<string, unknown>) => {
      show(po(over));
      fireEvent.click(screen.getByRole("button", { name: "Reopen" }));
      expect(reopenMutate).toHaveBeenCalledWith("po1", expect.anything());
      return reopenMutate.mock.calls[0]?.[1] as {
        onSuccess: (r: unknown) => void;
        onError: (e: unknown) => void;
      };
    };

    it.each([
      ["CLOSED", "SENT", "PO reopened."],
      ["CLOSED", "PARTIAL", "PO reopened."],
      [
        "CANCELLED",
        "DRAFT",
        "PO-0007 is a draft again. If the supplier already has it, press Mark as sent.",
      ],
      [
        "CANCELLED",
        "SENT",
        "PO-0007 reopened. The supplier may think it's cancelled, so let them know it's on again.",
      ],
    ])("a %s order that comes back %s: one press, no question", (status, after, title) => {
      const opts = press({ status });
      opts.onSuccess({ status: after });
      expect(toast).toHaveBeenCalledWith({ title, variant: "success" });
    });

    it("a failure says what to do", () => {
      press({ status: "CLOSED" }).onError({ response: { status: 400, data: { message: "x" } } });
      expect(toast).toHaveBeenCalledWith({
        title: "Couldn't reopen the purchase order. Refresh and try again.",
        variant: "error",
      });
    });

    it.each(["DRAFT", "SENT", "PARTIAL", "RECEIVED"])("a %s order offers no Reopen", (status) => {
      show(po({ status }));
      expect(screen.queryByRole("button", { name: "Reopen" })).toBeNull();
    });

    it("the cancel question says the order can be reopened", () => {
      show(po());
      fireEvent.click(screen.getByRole("button", { name: "Cancel PO" }));
      expect(screen.getByText(/You can reopen it later\./)).toBeInTheDocument();
      expect(screen.queryByText(/cannot be undone/)).toBeNull();
    });
  });

  it("renders the header, notes, expected date, total and the lines", () => {
    show(po());
    expect(screen.getByRole("heading", { name: "PO-0007" })).toBeInTheDocument();
    expect(screen.getAllByText("Acme Supply").length).toBeGreaterThan(0);
    expect(screen.getByText(/Dock 2, before noon/)).toBeInTheDocument();
    expect(screen.getByText("Widget")).toBeInTheDocument();
    expect(screen.getByTestId("po-total")).toHaveTextContent("$80.00");
    expect(setTitle).toHaveBeenCalledWith("PO-0007");
  });

  it("DRAFT offers Edit, Send to supplier, Mark as sent and Receive (W-3632), and no Close", () => {
    show(po());
    expect(screen.getByRole("button", { name: "Edit" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Send to supplier" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Mark as sent" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Receive" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Close" })).toBeNull();
  });

  it("W-2087: the Mark as sent caption shows with the button and not without it", () => {
    const note = "Mark as sent records it only. No email goes out.";
    const { unmount } = show(po());
    expect(screen.getByText(note)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Mark as sent" })).not.toHaveTextContent(note);
    unmount();
    show(po({ status: "SENT" }));
    expect(screen.queryByText(note)).toBeNull();
  });

  describe("W-1477 S3b: sending the PO to the supplier", () => {
    const withEmail = (over: Record<string, unknown> = {}) =>
      po({
        supplier: { id: "s1", name: "Acme Supply", isActive: true, email: "orders@acme.test" },
        ...over,
      });

    it("Send to supplier opens a dialog with the supplier address and says the notes print on the PDF", () => {
      show(withEmail());
      fireEvent.click(screen.getByRole("button", { name: "Send to supplier" }));
      const dialog = screen.getByRole("dialog");
      expect(within(dialog).getByLabelText("Email to")).toHaveValue("orders@acme.test");
      expect(within(dialog).getByText("Notes print on the PDF.")).toBeInTheDocument();
      expect(sendMutate).not.toHaveBeenCalled();
    });

    it("sends with email to the address in the field, which may be edited for this one send", () => {
      show(withEmail());
      fireEvent.click(screen.getByRole("button", { name: "Send to supplier" }));
      const dialog = screen.getByRole("dialog");
      fireEvent.change(within(dialog).getByLabelText("Email to"), {
        target: { value: "  buyer@acme.test " },
      });
      fireEvent.click(within(dialog).getByRole("button", { name: "Send" }));
      expect(sendMutate).toHaveBeenCalledWith(
        { id: "po1", email: true, to: "buyer@acme.test" },
        expect.anything(),
      );
    });

    it("toasts SA-C's words: who it went to, or that it did not go", () => {
      show(withEmail());
      fireEvent.click(screen.getByRole("button", { name: "Send to supplier" }));
      fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Send" }));
      const opts = sendMutate.mock.calls[0]?.[1] as {
        onSuccess: (r: { sentTo?: string }) => void;
        onError: (e: unknown) => void;
      };
      opts.onSuccess({ sentTo: "orders@acme.test" });
      expect(toast).toHaveBeenCalledWith(
        expect.objectContaining({ title: "Sent PO-0007 to orders@acme.test.", variant: "success" }),
      );
      opts.onError({ response: { data: { message: "Email is not set up for this business." } } });
      expect(toast).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "Couldn't send PO-0007. Try again.",
          description: "Email is not set up for this business.",
          variant: "error",
        }),
      );
    });

    it("R-610: an email that went out but whose status did not move says it was sent, never 'Couldn't send'", () => {
      show(withEmail());
      fireEvent.click(screen.getByRole("button", { name: "Send to supplier" }));
      fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Send" }));
      const opts = sendMutate.mock.calls[0]?.[1] as { onError: (e: unknown) => void };
      act(() =>
        opts.onError({
          response: {
            data: { code: "PO_SENT_STATUS_PENDING", message: "Sent PO-0007 to x, but …" },
          },
        }),
      );
      expect(toast).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "Sent PO-0007, but its status didn't update. Refresh to see it.",
          variant: "warning",
        }),
      );
      expect(toast).not.toHaveBeenCalledWith(
        expect.objectContaining({ title: "Couldn't send PO-0007. Try again." }),
      );
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    it("with no supplier email, Send to supplier is disabled and says why", () => {
      show(po());
      expect(screen.getByRole("button", { name: "Send to supplier" })).toBeDisabled();
      expect(
        screen.getByText("Add an email for this supplier to send the PO."),
      ).toBeInTheDocument();
    });

    it("Mark as sent marks it without an email and says so", () => {
      show(po());
      fireEvent.click(screen.getByRole("button", { name: "Mark as sent" }));
      expect(sendMutate).toHaveBeenCalledWith({ id: "po1" }, expect.anything());
      const opts = sendMutate.mock.calls[0]?.[1] as { onSuccess: () => void };
      opts.onSuccess();
      expect(toast).toHaveBeenCalledWith(
        expect.objectContaining({ title: "PO-0007 marked as sent.", variant: "success" }),
      );
    });

    // R-610 LOW: a tab opened after the request answers is stopped by popup blockers, so the tab is claimed on the
    // click, before the request, and pointed at the signed URL when it arrives.
    it.each(["DRAFT", "SENT", "CLOSED"])(
      "%s: Download PDF claims the tab on the click, then opens the signed URL in it",
      async (status) => {
        const tab = { location: { href: "" }, opener: {} as unknown, close: jest.fn() };
        const open = jest.spyOn(window, "open").mockImplementation(() => tab as unknown as Window);
        let answer!: (url: string) => void;
        pdfMutateAsync.mockReturnValue(new Promise<string>((r) => (answer = r)));
        show(po({ status }));
        fireEvent.click(screen.getByRole("button", { name: "Download PDF" }));
        expect(open).toHaveBeenCalledWith("", "_blank");
        expect(tab.opener).toBeNull();
        expect(pdfMutateAsync).toHaveBeenCalledWith("po1");
        answer("https://files.example/po.pdf");
        await waitFor(() => expect(tab.location.href).toBe("https://files.example/po.pdf"));
        expect(tab.close).not.toHaveBeenCalled();
        open.mockRestore();
      },
    );

    it("Download PDF with the tab refused falls back to a download link", async () => {
      const open = jest.spyOn(window, "open").mockImplementation(() => null);
      const clicked: Array<{ href: string; download: string }> = [];
      const click = jest.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
        this: HTMLAnchorElement,
      ) {
        clicked.push({ href: this.href, download: this.download });
      });
      pdfMutateAsync.mockResolvedValue("https://files.example/po.pdf");
      show(po());
      fireEvent.click(screen.getByRole("button", { name: "Download PDF" }));
      await waitFor(() =>
        expect(clicked).toEqual([
          { href: "https://files.example/po.pdf", download: "PO-0007.pdf" },
        ]),
      );
      click.mockRestore();
      open.mockRestore();
    });

    it("Download PDF that fails closes the claimed tab and says so", async () => {
      const tab = { location: { href: "" }, opener: null, close: jest.fn() };
      const open = jest.spyOn(window, "open").mockImplementation(() => tab as unknown as Window);
      pdfMutateAsync.mockRejectedValue(new Error("boom"));
      show(po());
      fireEvent.click(screen.getByRole("button", { name: "Download PDF" }));
      await waitFor(() => expect(tab.close).toHaveBeenCalled());
      expect(toast).toHaveBeenCalledWith(
        expect.objectContaining({ title: "Couldn't open the PDF for PO-0007. Try again." }),
      );
      open.mockRestore();
    });
  });

  it("SENT offers Receive and Close, and Receive opens the receive page for this PO", () => {
    show(po({ status: "SENT" }));
    expect(screen.queryByRole("button", { name: "Send to supplier" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Mark as sent" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Receive" }));
    expect(push).toHaveBeenCalledWith("/purchase-orders/po1/receive");
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(closeMutate).toHaveBeenCalledWith("po1", expect.anything());
  });

  it("Edit opens the existing edit modal for this PO", () => {
    show(po());
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    expect(screen.getByTestId("edit-modal")).toHaveTextContent("PO-0007");
  });

  it("CLOSED has no actions but the PDF download", () => {
    show(po({ status: "CLOSED" }));
    for (const name of ["Edit", "Send to supplier", "Mark as sent", "Receive", "Close"]) {
      expect(screen.queryByRole("button", { name })).toBeNull();
    }
    expect(screen.getByRole("button", { name: "Download PDF" })).toBeInTheDocument();
  });

  it("receipts: empty copy, then a populated list that flags a reversal", () => {
    const { unmount } = show(po());
    expect(screen.getByText("Nothing received yet.")).toBeInTheDocument();
    unmount();
    show(
      po({
        status: "PARTIAL",
        receipts: [
          {
            id: "m2",
            kind: "RECEIPT",
            productId: "p1",
            productName: "Widget",
            quantity: 20,
            unitCost: 6,
            at: "2026-10-03T10:00:00.000Z",
          },
          {
            id: "m1x",
            kind: "REVERSAL",
            productId: "p1",
            productName: "Widget",
            quantity: -20,
            unitCost: 4,
            at: "2026-10-03T09:59:00.000Z",
            reversesId: "m1",
          },
          {
            id: "m1",
            kind: "RECEIPT",
            productId: "p1",
            productName: "Widget",
            quantity: 20,
            unitCost: 4,
            at: "2026-10-02T10:00:00.000Z",
          },
        ],
      }),
    );
    const section = screen.getByRole("region", { name: "Receipts" });
    const rows = within(section).getAllByRole("row").slice(1);
    expect(rows).toHaveLength(3);
    expect(within(rows[0]).getByText("Received")).toBeInTheDocument();
    expect(within(rows[1]).getByText("Correction")).toBeInTheDocument();
    expect(within(rows[2]).getByText("Received")).toBeInTheDocument();
  });

  it("receipts say who received each entry, and a dash when no user was recorded (W-1477 S2a)", () => {
    show(
      po({
        status: "PARTIAL",
        receipts: [
          {
            id: "m2",
            kind: "RECEIPT",
            productId: "p1",
            productName: "Widget",
            quantity: 20,
            unitCost: 6,
            at: "2026-10-03T10:00:00.000Z",
            receivedBy: { id: "u1", username: "acme-receiver" },
          },
          {
            id: "m1",
            kind: "RECEIPT",
            productId: "p1",
            productName: "Widget",
            quantity: 5,
            unitCost: 6,
            at: "2026-10-02T10:00:00.000Z",
            receivedBy: null,
          },
        ],
      }),
    );
    const section = screen.getByRole("region", { name: "Receipts" });
    expect(within(section).getByRole("columnheader", { name: "Received by" })).toBeInTheDocument();
    const rows = within(section).getAllByRole("row").slice(1);
    expect(within(rows[0]).getByText("acme-receiver")).toBeInTheDocument();
    expect(within(rows[1]).getByText("—")).toBeInTheDocument();
  });

  it("links the bill (Open bill) when the plan has bills, and not otherwise", () => {
    const bill = { id: "b1", billNumber: "BILL-2026-0003", status: "DRAFT" };
    const first = show(po({ vendorBill: bill }));
    expect(screen.getByRole("link", { name: /Open bill BILL-2026-0003/ })).toHaveAttribute(
      "href",
      "/vendor-bills/b1",
    );
    first.unmount();

    planFlag = { enabled: false, resolved: true, failed: false };
    const second = show(po({ vendorBill: bill }));
    expect(screen.queryByRole("link", { name: /Open bill/ })).toBeNull();
    expect(screen.getByText(/BILL-2026-0003/)).toBeInTheDocument(); // still says it is billed
    second.unmount();

    planFlag = { enabled: true, resolved: true, failed: false };
    show(po());
    expect(screen.queryByRole("link", { name: /Open bill/ })).toBeNull();
  });

  it("receipt unit cost shows 4dp for a boxed product and 2dp otherwise", () => {
    const receipt = (productId: string, unitCost: number) => ({
      id: `m-${productId}`,
      kind: "RECEIPT",
      productId,
      productName: "Widget",
      quantity: 12,
      unitCost,
      at: "2026-10-03T10:00:00.000Z",
    });
    const base = po().items[0];
    const first = show(
      po({
        status: "PARTIAL",
        items: [{ ...base, packSize: 12 }],
        receipts: [receipt("p1", 0.4167)],
      }),
    );
    const inReceipts = () => within(screen.getByRole("region", { name: "Receipts" }));
    expect(inReceipts().getByText("$0.4167")).toBeInTheDocument();
    first.unmount();
    show(po({ status: "PARTIAL", receipts: [receipt("p1", 4)] }));
    expect(inReceipts().getByText("$4.00")).toBeInTheDocument();
  });

  it("a VOID bill is shown as voided, not as a live bill", () => {
    show(po({ vendorBill: { id: "b1", billNumber: "BILL-2026-0003", status: "VOID" } }));
    expect(screen.getByText("Bill voided")).toBeInTheDocument();
  });

  it("receipt dates are timestamps in the viewer's zone, not pinned-UTC calendar days", () => {
    const at = "2026-10-03T02:30:00.000Z";
    show(
      po({
        status: "PARTIAL",
        receipts: [
          {
            id: "m1",
            kind: "RECEIPT",
            productId: "p1",
            productName: "Widget",
            quantity: 5,
            unitCost: 4,
            at,
          },
        ],
      }),
    );
    const section = screen.getByRole("region", { name: "Receipts" });
    const cell = within(section).getAllByRole("row")[1].querySelectorAll("td")[0];
    expect(cell.textContent).toBe(fmtDate(at));
  });

  it("loading shows a skeleton, not the not-found copy", () => {
    poState = { isLoading: true, isError: false };
    const { container } = render(<PurchaseOrderDetail id="po1" />);
    expect(container.querySelectorAll(".skeleton").length).toBeGreaterThan(0);
    expect(screen.queryByText(/not found/i)).toBeNull();
  });

  it("a 404 says the PO was not found and links back", () => {
    poState = {
      isLoading: false,
      isError: true,
      error: { response: { status: 404, data: { message: "Purchase order not found" } } },
    };
    render(<PurchaseOrderDetail id="po1" />);
    expect(screen.getByText("Purchase order not found")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Back to purchase orders/i })).toHaveAttribute(
      "href",
      "/purchase-orders",
    );
  });

  it("other errors offer Retry and never show the raw message", () => {
    poState = {
      isLoading: false,
      isError: true,
      error: { response: { status: 500, data: { message: "AxiosError: 500 boom" } } },
    };
    render(<PurchaseOrderDetail id="po1" />);
    expect(screen.getByText("Couldn't load this purchase order.")).toBeInTheDocument();
    expect(screen.queryByText(/boom|AxiosError/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(refetch).toHaveBeenCalled();
  });

  // SA-1207 P2b (decision item 19): the Bill cell offers to create the supplier bill from this PO.
  describe("Create supplier bill", () => {
    const href = (name: string) => screen.getByRole("link", { name }).getAttribute("href");

    it("a sent PO with no bill offers Create supplier bill, to the bill form with this PO", () => {
      show(po({ status: "SENT" }));
      expect(href("Create supplier bill")).toBe("/vendor-bills?tab=inventory&fromPo=po1");
    });

    it("after a partial receive the button says what it bills", () => {
      show(po({ status: "PARTIAL" }));
      expect(href("Bill what arrived so far")).toBe("/vendor-bills?tab=inventory&fromPo=po1");
      expect(screen.queryByRole("link", { name: "Create supplier bill" })).toBeNull();
    });

    it("a draft, a closed PO, a missing bills plan or a live bill offers no creation", () => {
      const none = () =>
        expect(
          screen.queryByRole("link", { name: /Create supplier bill|Bill what arrived/ }),
        ).toBeNull();
      const a = show(po({ status: "DRAFT" }));
      none();
      a.unmount();
      const b = show(po({ status: "CLOSED" }));
      none();
      b.unmount();
      planFlag = { enabled: false, resolved: true, failed: false };
      const c = show(po({ status: "SENT" }));
      none();
      c.unmount();
      planFlag = { enabled: true, resolved: true, failed: false };
      show(
        po({ status: "RECEIVED", vendorBill: { id: "b1", billNumber: "BILL-1", status: "DRAFT" } }),
      );
      none();
      expect(screen.getByRole("link", { name: /Open bill BILL-1/ })).toBeInTheDocument();
    });

    it("a voided bill leaves the PO billable again", () => {
      show(
        po({ status: "RECEIVED", vendorBill: { id: "b1", billNumber: "BILL-1", status: "VOID" } }),
      );
      expect(screen.getByRole("link", { name: "Create supplier bill" })).toBeInTheDocument();
    });

    it("W-3633: reads the list: any live bill of it counts, a void one before it does not", () => {
      const voided = { id: "b1", billNumber: "BILL-1", status: "VOID" };
      const live = { id: "b2", billNumber: "BILL-2", status: "DRAFT" };
      const a = show(po({ status: "SENT", vendorBills: [voided, live], vendorBill: null }));
      expect(screen.queryByRole("link", { name: "Create supplier bill" })).toBeNull();
      expect(screen.getByRole("link", { name: /Open bill BILL-2/ })).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Cancel PO" })).toBeNull();
      a.unmount();
      show(po({ status: "RECEIVED", vendorBills: [voided], vendorBill: voided }));
      expect(screen.getByRole("link", { name: "Create supplier bill" })).toBeInTheDocument();
    });

    it("a full receive offers the same button where the success lands (?received=1)", () => {
      search = "received=1";
      show(po({ status: "RECEIVED" }));
      const strip = screen.getByTestId("po-received-strip");
      expect(within(strip).getByRole("link", { name: "Create supplier bill" })).toBeInTheDocument();
    });

    it("D3: showing the strip clears ?received=1, so a reload or Back does not show it again", () => {
      search = "received=1";
      replace.mockClear();
      show(po({ status: "RECEIVED" }));
      expect(screen.getByTestId("po-received-strip")).toBeInTheDocument();
      expect(replace).toHaveBeenCalledTimes(1);
      expect(replace).toHaveBeenCalledWith("/purchase-orders/po1");
    });

    it("D3: the strip can be dismissed", () => {
      search = "received=1";
      show(po({ status: "RECEIVED" }));
      fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
      expect(screen.queryByTestId("po-received-strip")).toBeNull();
      expect(replace).toHaveBeenCalledWith("/purchase-orders/po1");
    });
  });
});
