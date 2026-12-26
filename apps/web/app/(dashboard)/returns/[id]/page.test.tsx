import * as React from "react";
import userEvent from "@testing-library/user-event";
import { renderWithProviders, screen, fireEvent, waitFor, within } from "@/test-utils/render";
import ReturnDetailPage from "./page";
import { seedSession } from "@/test-utils/session";
import type { Return } from "@/lib/api/returns";

// #2406 (SA-484c): an INLINE return renders on this page, but never with the STANDARD
// approve/reject actions (it has its own capture/approve flow, PR-1c/1d).
jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "ret-1" }),
}));

jest.mock("@/lib/api-client", () => ({
  apiClient: { get: jest.fn().mockResolvedValue({ data: {} }) },
}));

let mockReturn: Return | undefined;
let mockAddon = true;
const mockCancelMutate = jest.fn();
const mockRefundMutate = jest.fn();
jest.mock("@/lib/api/returns", () => ({
  useReturn: () => ({ data: mockReturn, isLoading: false, isError: false }),
  useApproveReturn: () => ({ mutate: jest.fn(), isPending: false }),
  useRejectReturn: () => ({ mutate: jest.fn(), isPending: false }),
  useMarkReturnInTransit: () => ({ mutate: jest.fn(), isPending: false }),
  useMarkReturnReceived: () => ({ mutate: jest.fn(), isPending: false }),
  useProcessRefund: () => ({ mutate: mockRefundMutate, isPending: false }),
  useCancelReturn: () => ({ mutate: mockCancelMutate, isPending: false }),
}));
// B1660: the undo needs the inline-returns addon and the ORDERS group (an OPERATOR's).
jest.mock("@/lib/api/tobacco", () => ({
  ...jest.requireActual("@/lib/api/tobacco"),
  useHasAddon: () => mockAddon,
}));
jest.mock("@/lib/api/my-permissions", () => ({
  ...jest.requireActual("@/lib/api/my-permissions"),
  useDeniedGroups: () => [],
}));

const baseReturn = {
  id: "ret-1",
  returnNumber: "R-100",
  customerId: "c1",
  orderId: "o1",
  reason: "DAMAGED",
  notes: "",
  items: [],
  createdAt: "2026-09-01T00:00:00.000Z",
  updatedAt: "2026-09-01T00:00:00.000Z",
} as unknown as Return;

describe("ReturnDetailPage (#2406)", () => {
  it("OB-13: a return that is not found shows its message as the one visible h1", () => {
    mockReturn = undefined;
    renderWithProviders(<ReturnDetailPage />);
    const h1s = screen.getAllByRole("heading", { level: 1 });
    expect(h1s).toHaveLength(1);
    expect(h1s[0]).toHaveTextContent("Return not found.");
  });

  it("a STANDARD PENDING return still shows Approve/Reject", () => {
    mockReturn = { ...baseReturn, kind: "STANDARD", status: "PENDING" } as Return;
    renderWithProviders(<ReturnDetailPage />);
    expect(screen.getByRole("button", { name: /approve/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /reject/i })).toBeInTheDocument();
  });

  it("an INLINE return shows no Approve/Reject actions, even if PENDING", () => {
    mockReturn = { ...baseReturn, kind: "INLINE", status: "PENDING" } as Return;
    renderWithProviders(<ReturnDetailPage />);
    expect(screen.queryByRole("button", { name: /approve/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^reject$/i })).not.toBeInTheDocument();
  });

  it("an INLINE row still renders its return number", () => {
    mockReturn = {
      ...baseReturn,
      kind: "INLINE",
      status: "REFUNDED",
      refundAmount: 14.97,
      refundEstimate: null,
      refundEstimateReason: "INLINE",
    } as Return;
    renderWithProviders(<ReturnDetailPage />);
    expect(screen.getByRole("heading", { name: "R-100" })).toBeInTheDocument();
  });

  // Lead fold on #2601: an INLINE row sits at RECEIVED (or APPROVED/IN_TRANSIT) too, and the
  // server refuses every standard-path action on it — so none may render.
  it.each(["APPROVED", "IN_TRANSIT", "RECEIVED"])(
    "an INLINE %s return shows no Resolve / Cancel / receive / in-transit actions",
    (status) => {
      mockReturn = { ...baseReturn, kind: "INLINE", status } as Return;
      renderWithProviders(<ReturnDetailPage />);
      for (const name of [/resolve/i, /cancel return/i, /^cancel$/i, /received/i, /in transit/i]) {
        expect(screen.queryByRole("button", { name })).not.toBeInTheDocument();
      }
    },
  );

  it("a STANDARD RECEIVED return still shows Resolve and Cancel (control)", () => {
    mockReturn = { ...baseReturn, kind: "STANDARD", status: "RECEIVED" } as Return;
    renderWithProviders(<ReturnDetailPage />);
    expect(screen.getAllByRole("button", { name: /resolve/i }).length).toBeGreaterThan(0);
    expect(screen.getAllByRole("button", { name: /cancel/i }).length).toBeGreaterThan(0);
  });

  it("Train 4: a refunded return offers Print slip (from this same record)", async () => {
    mockReturn = {
      ...baseReturn,
      kind: "INLINE",
      status: "REFUNDED",
      refundAmount: 14.97,
      refundMethod: "EXTERNAL_REFUND",
      refundTender: "CASH",
      refundedAt: "2026-10-09T14:00:00.000Z",
      order: { id: "o1", orderNumber: "ORD-1", counterSale: true },
    } as unknown as Return;
    renderWithProviders(<ReturnDetailPage />);
    expect(await screen.findByRole("button", { name: "Print slip" })).toBeEnabled();
  });

  it.each(["PENDING", "APPROVED", "RECEIVED", "REJECTED"])(
    "Train 4: a %s return has no Print slip",
    (status) => {
      mockReturn = { ...baseReturn, kind: "STANDARD", status } as Return;
      renderWithProviders(<ReturnDetailPage />);
      expect(screen.queryByRole("button", { name: "Print slip" })).toBeNull();
    },
  );
  it("SA-839 §3: a cancel whose reversal sat in a filed month adds the amended-month line to the toast", async () => {
    mockCancelMutate.mockImplementation((_id: string, opts: any) =>
      opts.onSuccess({
        id: "ret-1",
        status: "CANCELLED",
        amendedPeriod: { periodKey: "2026-09", status: "LOCKED", trackedCategoryId: "cat-1" },
      }),
    );
    mockReturn = { ...baseReturn, kind: "STANDARD", status: "RECEIVED" } as Return;
    const user = userEvent.setup();
    renderWithProviders(<ReturnDetailPage />);
    await user.click(screen.getByRole("button", { name: /cancel return/i }));
    const dialog = within(await screen.findByRole("dialog"));
    await user.click(dialog.getByRole("button", { name: /cancel return/i }));
    expect(mockCancelMutate).toHaveBeenCalledWith("ret-1", expect.anything());
    expect(
      await screen.findByText(
        /This return was in the September 2026 filing, which is already filed/,
      ),
    ).toBeInTheDocument();
  });

  it("B1660: INLINE REFUNDED by credit: OPERATOR sees 'Undo this return'; CUSTOMER does not; INLINE refunded in cash (refundedAt set): no button", async () => {
    const byCredit = {
      ...baseReturn,
      kind: "INLINE",
      status: "REFUNDED",
      refundAmount: 708,
      refundMethod: "CREDIT_NOTE",
      creditNoteId: "cn-1",
      creditNote: { id: "cn-1", creditNoteNumber: "CN-0001", amount: 708, status: "ISSUED" },
    } as unknown as Return;
    mockReturn = byCredit;
    const view = renderWithProviders(<ReturnDetailPage />);
    expect(await screen.findByRole("button", { name: "Undo this return" })).toBeEnabled();
    expect(screen.queryByText("Return fully processed.")).not.toBeInTheDocument();
    view.unmount();

    seedSession("CUSTOMER");
    const asCustomer = renderWithProviders(<ReturnDetailPage />);
    expect(await screen.findByRole("heading", { name: "R-100" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Undo this return" })).not.toBeInTheDocument();
    asCustomer.unmount();

    seedSession("OPERATOR");
    mockReturn = {
      ...byCredit,
      refundMethod: "EXTERNAL_REFUND",
      refundTender: "CASH",
      refundedAt: "2026-12-01T10:00:00.000Z",
      creditNoteId: undefined,
      creditNote: undefined,
    } as unknown as Return;
    renderWithProviders(<ReturnDetailPage />);
    expect(await screen.findByRole("heading", { name: "R-100" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Undo this return" })).not.toBeInTheDocument();
  });

  it("B1660 C-10: an INLINE return paid back in cash says why it can't be undone (the sheet's own words); a CUSTOMER keeps the plain line", async () => {
    const cash = {
      ...baseReturn,
      kind: "INLINE",
      status: "REFUNDED",
      refundAmount: 708,
      refundMethod: "EXTERNAL_REFUND",
      refundTender: "CASH",
      refundedAt: "2026-12-01T10:00:00.000Z",
    } as unknown as Return;
    mockReturn = cash;
    const view = renderWithProviders(<ReturnDetailPage />);
    expect(
      await screen.findByText(
        "This return was paid back in cash, card or check, so it can't be undone here.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText("Return fully processed.")).not.toBeInTheDocument();
    view.unmount();

    seedSession("CUSTOMER");
    renderWithProviders(<ReturnDetailPage />);
    expect(await screen.findByText("Return fully processed.")).toBeInTheDocument();
    expect(screen.queryByText(/can't be undone here/)).not.toBeInTheDocument();
  });

  it("B1660 PR-2b: STANDARD refunded to credit: 'Undo this return' replaces 'Return fully processed.'; in cash: why, no button; CUSTOMER: neither", async () => {
    const byCredit = {
      ...baseReturn,
      kind: "STANDARD",
      status: "REFUNDED",
      refundAmount: 20,
      refundMethod: "CREDIT_NOTE",
      creditNoteId: "cn-1",
      creditNote: { id: "cn-1", creditNoteNumber: "CN-0001", amount: 20, status: "ISSUED" },
    } as unknown as Return;
    mockReturn = byCredit;
    const view = renderWithProviders(<ReturnDetailPage />);
    expect(await screen.findByRole("button", { name: "Undo this return" })).toBeEnabled();
    expect(screen.queryByText("Return fully processed.")).not.toBeInTheDocument();
    view.unmount();

    mockReturn = {
      ...byCredit,
      refundMethod: "EXTERNAL_REFUND",
      refundTender: "CASH",
      refundedAt: "2026-12-01T10:00:00.000Z",
      creditNoteId: undefined,
      creditNote: undefined,
    } as unknown as Return;
    const cash = renderWithProviders(<ReturnDetailPage />);
    expect(await screen.findByText(/paid back in cash, card or check/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Undo this return" })).not.toBeInTheDocument();
    cash.unmount();

    seedSession("CUSTOMER");
    mockReturn = byCredit;
    renderWithProviders(<ReturnDetailPage />);
    expect(await screen.findByRole("heading", { name: "R-100" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Undo this return" })).not.toBeInTheDocument();
  });

  // pc-7 on #5046: POST /returns/:id/undo and GET undo-preview carry no add-on gate; only the INLINE cancel still does (until PR-5).
  it("B1660 PR-2b: with the inline-returns add-on OFF, a STANDARD return still gets 'Undo this return'; an INLINE one gets the support line", async () => {
    mockAddon = false;
    try {
      const byCredit = {
        ...baseReturn,
        status: "REFUNDED",
        refundAmount: 20,
        refundMethod: "CREDIT_NOTE",
        creditNoteId: "cn-1",
        creditNote: { id: "cn-1", creditNoteNumber: "CN-0001", amount: 20, status: "ISSUED" },
      };
      mockReturn = { ...byCredit, kind: "STANDARD" } as unknown as Return;
      const view = renderWithProviders(<ReturnDetailPage />);
      expect(await screen.findByRole("button", { name: "Undo this return" })).toBeEnabled();
      expect(screen.queryByText(/contact support/i)).not.toBeInTheDocument();
      view.unmount();

      mockReturn = { ...byCredit, kind: "INLINE" } as unknown as Return;
      renderWithProviders(<ReturnDetailPage />);
      expect(await screen.findByText("Contact support to undo this return.")).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Undo this return" })).not.toBeInTheDocument();
    } finally {
      mockAddon = true;
    }
  });

  it.each([
    [
      "a refusal with no code: the server's sentence, and the goods stay in",
      { response: { status: 400, data: { message: "Refund 30 exceeds the room on INV-7." } } },
      "Refund 30 exceeds the room on INV-7. Nothing was refunded. The return stays received, and goods already back in stock stay there.",
    ],
    [
      "a server error (B1660 PR-2b): never its text, and check first",
      { response: { status: 500, data: { message: "RAW SERVER TEXT" } } },
      "We couldn't confirm whether this went through. Refresh and check before trying again.",
    ],
  ])("a resolve that fails, %s", async (_name, error, text) => {
    mockRefundMutate.mockImplementation((_vars: unknown, opts: any) => opts.onError(error));
    mockReturn = { ...baseReturn, kind: "STANDARD", status: "RECEIVED" } as Return;
    const user = userEvent.setup();
    renderWithProviders(<ReturnDetailPage />);
    await user.click(await screen.findByRole("button", { name: "Resolve Return" }));
    const dialog = within(await screen.findByRole("dialog"));
    await user.click(dialog.getByRole("button", { name: "Resolve Return" }));
    expect(await screen.findByText(text)).toBeInTheDocument();
    expect(screen.queryByText("RAW SERVER TEXT")).not.toBeInTheDocument();
  });

  it("refunded in a second tab: says so, and the read after it takes Resolve Return away", async () => {
    mockReturn = { ...baseReturn, kind: "STANDARD", status: "RECEIVED" } as Return;
    mockRefundMutate.mockImplementation((_vars: unknown, opts: any) => {
      mockReturn = { ...mockReturn, status: "REFUNDED" } as Return; // what the hook's re-read brings
      opts.onError({
        response: {
          status: 400,
          data: {
            code: "RETURN_ALREADY_RESOLVED",
            message: "Only RECEIVED returns can be refunded",
          },
        },
      });
    });
    const user = userEvent.setup();
    const { rerender } = renderWithProviders(<ReturnDetailPage />);
    await user.click(await screen.findByRole("button", { name: "Resolve Return" }));
    const dialog = within(await screen.findByRole("dialog"));
    await user.click(dialog.getByRole("button", { name: "Resolve Return" }));
    expect(
      await screen.findByText("This return was already settled or changed. Refresh to see it."),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Nothing was refunded/)).not.toBeInTheDocument();
    rerender(<ReturnDetailPage />);
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(screen.queryByRole("button", { name: "Resolve Return" })).not.toBeInTheDocument();
  });

  // m8 pin: a held INLINE return (stock never moved, no memo yet) can still be undone.
  it("INLINE RECEIVED, held DRIVER_CAP, no memo: OPERATOR sees 'Undo this return'", async () => {
    mockReturn = {
      ...baseReturn,
      kind: "INLINE",
      status: "RECEIVED",
      holdReason: "DRIVER_CAP",
      refundAmount: 708,
    } as unknown as Return;
    renderWithProviders(<ReturnDetailPage />);
    expect(await screen.findByRole("button", { name: "Undo this return" })).toBeEnabled();
  });

  // W-3157: a $0.00 capture (never billed) stays RECEIVED with no memo; a mistyped one must still be undoable.
  it("INLINE closed at 0.00 with no memo: OPERATOR sees 'Undo this return'", async () => {
    mockReturn = {
      ...baseReturn,
      kind: "INLINE",
      status: "RECEIVED",
      refundAmount: 0,
    } as unknown as Return;
    renderWithProviders(<ReturnDetailPage />);
    expect(await screen.findByRole("button", { name: "Undo this return" })).toBeEnabled();
  });

  it("W-3157: the resolve dialog says what gets no credit before saving", async () => {
    mockReturn = {
      ...baseReturn,
      kind: "STANDARD",
      status: "RECEIVED",
      refundEstimate: 0,
      items: [
        { id: "ri-1", productId: "p-a", qty: 34, neverBilledQty: 34, restock: true },
        { id: "ri-2", productId: "p-b", qty: 2, neverBilledQty: null, restock: true },
      ],
    } as unknown as Return;
    renderWithProviders(<ReturnDetailPage />);
    fireEvent.click(screen.getByRole("button", { name: /resolve/i }));
    expect(await screen.findByText("34 not billed · no credit")).toBeInTheDocument();
    expect(
      screen.getByText("No credit memo is made. The goods stay in stock."),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Mints a/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("radio", { name: /refund \(cash/i }));
    expect(screen.queryByText(/was returned to the customer/)).not.toBeInTheDocument();
  });

  it("W-3157: a counter sale at 0.00 closes without a 'Refund by'", async () => {
    mockReturn = {
      ...baseReturn,
      kind: "STANDARD",
      status: "RECEIVED",
      refundEstimate: 0,
      order: { counterSale: true },
      customer: { isWalkIn: true },
      items: [{ id: "ri-1", productId: "p-a", qty: 34, neverBilledQty: 34, restock: true }],
    } as unknown as Return;
    renderWithProviders(<ReturnDetailPage />);
    fireEvent.click(screen.getByRole("button", { name: /resolve/i }));
    expect(await screen.findByText("Nothing to pay back.")).toBeInTheDocument();
    expect(screen.queryByLabelText("Refund by")).not.toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "Resolve Return" }).pop()).toBeEnabled();
  });

  it("W-3157: a 0.00 close with no memo reads 'No credit' as its method", () => {
    mockReturn = {
      ...baseReturn,
      kind: "STANDARD",
      status: "REFUNDED",
      refundMethod: "CREDIT_NOTE",
      refundAmount: 0,
      refundedAt: "2026-12-01T10:00:00.000Z",
    } as unknown as Return;
    renderWithProviders(<ReturnDetailPage />);
    expect(screen.getByText("No credit")).toBeInTheDocument();
  });

  it("W-3157: at 0.00 with nothing restocked the dialog claims no stock", async () => {
    mockReturn = {
      ...baseReturn,
      kind: "STANDARD",
      status: "RECEIVED",
      refundEstimate: 0,
      items: [{ id: "ri-1", productId: "p-a", qty: 34, neverBilledQty: 34, restock: false }],
    } as unknown as Return;
    renderWithProviders(<ReturnDetailPage />);
    fireEvent.click(screen.getByRole("button", { name: /resolve/i }));
    expect(await screen.findByText("No credit memo is made.")).toBeInTheDocument();
  });

  it("W-3157: a 0.00 return closed as cash offers Undo and never says it was paid back", async () => {
    mockReturn = {
      ...baseReturn,
      kind: "STANDARD",
      status: "REFUNDED",
      refundMethod: "EXTERNAL_REFUND",
      refundAmount: 0,
      refundedAt: "2026-12-01T10:00:00.000Z",
    } as unknown as Return;
    renderWithProviders(<ReturnDetailPage />);
    expect(await screen.findByRole("button", { name: "Undo this return" })).toBeEnabled();
    expect(screen.queryByText(/paid back|Refunded \(cash/)).not.toBeInTheDocument();
    expect(screen.getByText("No credit")).toBeInTheDocument();
  });
});

// REG-B1: the return actions are staff-only on the web, so these suites run as an operator.
beforeEach(() => seedSession("OPERATOR"));
afterEach(() => seedSession(null));
