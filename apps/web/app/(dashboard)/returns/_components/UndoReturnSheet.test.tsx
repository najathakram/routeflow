import * as React from "react";
import userEvent from "@testing-library/user-event";
import { API_ERROR_CODES } from "@routeflow/types";
import { renderWithProviders, screen, within, waitFor } from "@/test-utils/render";
import { apiClient } from "@/lib/api-client";
import type { Return } from "@/lib/api/returns";
import { UndoReturnSheet } from "./UndoReturnSheet";

// B1660 PR-1: the plain-words confirm before an INLINE return is undone (POST /returns/inline/:id/cancel).
jest.mock("@/lib/api-client", () => ({
  apiClient: { get: jest.fn(), post: jest.fn(), patch: jest.fn(), delete: jest.fn() },
}));
let mockReturn: Return | undefined;
const mockRefetchReturn = jest.fn();
jest.mock("@/lib/api/returns", () => ({
  ...jest.requireActual("@/lib/api/returns"),
  useReturn: () => ({
    data: mockReturn,
    isLoading: false,
    isError: false,
    refetch: mockRefetchReturn,
  }),
}));
let mockPreview: any;
let mockDenied: string[] = [];
jest.mock("@/lib/api/my-permissions", () => ({
  ...jest.requireActual("@/lib/api/my-permissions"),
  useDeniedGroups: () => mockDenied,
}));
const mockRefetchPreview = jest.fn();

// An INLINE return's own preview: `mockPreview` here; the STANDARD rows use the real hook.
let mockCashError: unknown = null;
let mockRealHook = false;
jest.mock("@/lib/api/inline-returns", () => {
  const real = jest.requireActual("@/lib/api/inline-returns");
  return {
    ...real,
    useUndoPreview: (id: string, enabled: boolean, kind: "INLINE" | "STANDARD") =>
      kind === "STANDARD" || mockRealHook
        ? real.useUndoPreview(id, enabled, kind)
        : {
            data: mockCashError ? undefined : mockPreview,
            isLoading: false,
            isError: !!mockCashError,
            error: mockCashError,
            refetch: mockRefetchPreview,
          },
  };
});

const post = apiClient.post as jest.Mock;
const itemA = (restock: boolean) => ({
  id: "ri-1",
  productId: "p-a",
  product: { id: "p-a", name: "Item A" },
  orderedQty: 2,
  qty: 2,
  restock,
  line: { unitLabel: "case", unitsPerBox: 1, boxes: null, pieces: null, qty: 2 },
});
const inlineReturn = (over: Partial<Return> = {}): Return =>
  ({
    id: "r1",
    returnNumber: "RET-7",
    kind: "INLINE",
    status: "REFUNDED",
    customerId: "c1",
    orderId: "o1",
    reason: "DAMAGED",
    items: [itemA(false)],
    refundMethod: "CREDIT_NOTE",
    refundAmount: 708,
    creditNoteId: "cn-1",
    creditNote: { id: "cn-1", creditNoteNumber: "CN-0001", amount: 708, status: "ISSUED" },
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    ...over,
  }) as unknown as Return;

const openSheet = (onClose = jest.fn()) =>
  renderWithProviders(<UndoReturnSheet open onClose={onClose} returnId="r1" creditNoteId="cn-1" />);
const coded = (status: number, code: string) => ({
  response: { status, data: { code, message: "RAW SERVER TEXT" } },
});

const writtenOff = {
  response: {
    status: 409,
    data: { code: API_ERROR_CODES.INVOICE_WRITTEN_OFF_LOCKED, invoiceNumber: "INV-4" },
  },
};

describe("UndoReturnSheet (B1660 PR-1)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockReturn = inlineReturn();
    mockCashError = null;
    mockRealHook = false;
    mockPreview = { invoices: [] };
  });

  it("restock false: 'The $708.00 credit is taken back.' and 'Nothing goes in or out of stock.'", async () => {
    openSheet();
    const sheet = within(await screen.findByRole("dialog"));
    expect(sheet.getByText("Undo return RET-7?")).toBeInTheDocument();
    expect(sheet.getByText("The $708.00 credit is taken back.")).toBeInTheDocument();
    expect(sheet.getByText("Nothing goes in or out of stock.")).toBeInTheDocument();
    expect(sheet.getByRole("button", { name: "Undo return" })).toBeEnabled();
    expect(sheet.getByRole("button", { name: "Keep it" })).toBeInTheDocument();
  });

  it("A1: opened from the credit memo, it reads 'Undo credit memo CN-0001?' with primary 'Undo credit memo'", async () => {
    renderWithProviders(
      <UndoReturnSheet open onClose={jest.fn()} returnId="r1" creditNoteId="cn-1" from="memo" />,
    );
    const sheet = within(await screen.findByRole("dialog"));
    expect(sheet.getByText("Undo credit memo CN-0001?")).toBeInTheDocument();
    expect(sheet.getByRole("button", { name: "Undo credit memo" })).toBeEnabled();
    expect(sheet.getByText("The $708.00 credit is taken back.")).toBeInTheDocument();
  });

  it("applied INLINE with 2 restocked cases names them; held DRIVER_CAP RECEIVED: 'Nothing goes in or out of stock.'", async () => {
    mockReturn = inlineReturn({ items: [itemA(true)] as Return["items"] });
    const view = openSheet();
    let sheet = within(await screen.findByRole("dialog"));
    expect(sheet.getByText(/^2 cases? of Item A go back out of stock$/i)).toBeInTheDocument();
    expect(sheet.queryByText("Nothing goes in or out of stock.")).not.toBeInTheDocument();
    view.unmount();

    mockReturn = inlineReturn({
      status: "RECEIVED",
      holdReason: "DRIVER_CAP",
      items: [itemA(true)] as Return["items"],
    });
    openSheet();
    sheet = within(await screen.findByRole("dialog"));
    expect(sheet.getByText("Nothing goes in or out of stock.")).toBeInTheDocument();
    expect(sheet.queryByText(/go back out of stock/)).not.toBeInTheDocument();
  });

  it("preview invoices [{INV-9, 20}]: 'INV-9 will owe $20.00 again.'", async () => {
    mockPreview = {
      ...mockPreview,
      invoices: [
        {
          invoiceId: "inv-9",
          invoiceNumber: "INV-9",
          amount: 20,
        },
      ],
    };
    openSheet();
    const sheet = within(await screen.findByRole("dialog"));
    expect(sheet.getByText("INV-9 will owe $20.00 again.")).toBeInTheDocument();
  });

  it("the preview refuses for a written-off invoice: no 'Undo return' button; written-off support line shown", async () => {
    mockCashError = writtenOff;
    openSheet();
    const sheet = within(await screen.findByRole("dialog"));
    expect(
      sheet.getByText(
        "This credit was used on a written-off invoice (INV-4). Contact support to undo this return.",
      ),
    ).toBeInTheDocument();
    expect(sheet.queryByRole("button", { name: "Undo return" })).not.toBeInTheDocument();
    expect(sheet.getByTestId("undo-exit-close")).toBeInTheDocument();
    expect(sheet.queryByText(/will owe/)).not.toBeInTheDocument();
  });

  it("B1660 smooth-it 1 (R8 'instead'): a written-off invoice shows only the written-off line: no 'credit is taken back', no stock lines", async () => {
    mockReturn = inlineReturn({ items: [itemA(true)] as Return["items"] });
    mockCashError = writtenOff;
    openSheet();
    const sheet = within(await screen.findByRole("dialog"));
    expect(sheet.getByText(/written-off invoice \(INV-4\)/)).toBeInTheDocument();
    expect(sheet.queryByText(/credit is taken back/)).not.toBeInTheDocument();
    expect(sheet.queryByText(/go back out of stock/)).not.toBeInTheDocument();
    expect(sheet.queryByText("Nothing goes in or out of stock.")).not.toBeInTheDocument();
  });

  it("B1660 smooth-it 2: while the return is still loading, the sheet does not claim 'Nothing goes in or out of stock.'", async () => {
    mockReturn = undefined;
    openSheet();
    const sheet = within(await screen.findByRole("dialog"));
    expect(sheet.queryByText("Nothing goes in or out of stock.")).not.toBeInTheDocument();
    expect(sheet.queryByText(/credit is taken back/)).not.toBeInTheDocument();
    expect(sheet.getByText("Checking what this changes…")).toBeInTheDocument();
    expect(sheet.getByRole("button", { name: "Undo return" })).toBeDisabled();
  });

  it("B1660 r2-a #2: while loading, a written-off preview shows only 'Checking what this changes…', never beside the refusal", async () => {
    mockReturn = undefined;
    mockCashError = writtenOff;
    openSheet();
    const sheet = within(await screen.findByRole("dialog"));
    expect(sheet.getByText("Checking what this changes…")).toBeInTheDocument();
    expect(sheet.queryByText(/written-off invoice/)).not.toBeInTheDocument();
  });

  it("B1660 r2-a #3: while loading, the title has no stray space and no empty number", async () => {
    mockReturn = undefined;
    const view = renderWithProviders(
      <UndoReturnSheet open onClose={jest.fn()} returnId="r1" creditNoteId="cn-1" from="memo" />,
    );
    expect(await screen.findByText("Undo credit memo?")).toBeInTheDocument();
    view.unmount();
    openSheet();
    expect(await screen.findByText("Undo return?")).toBeInTheDocument();
  });

  describe("B1660 PR-2b: a STANDARD return (lines from GET returns/:id/undo-preview)", () => {
    const get = apiClient.get as jest.Mock;
    const standardPreview = {
      returnId: "r1",
      creditNoteId: "cn-1",
      creditNoteNumber: "CN-0001",
      creditRemoved: 20,
      invoices: [{ invoiceId: "inv-9", invoiceNumber: "INV-9", amount: 20 }],
      stock: [{ productId: "p-a", quantity: 3 }],
    };
    const openStandard = () =>
      renderWithProviders(
        <UndoReturnSheet
          open
          onClose={jest.fn()}
          returnId="r1"
          creditNoteId="cn-1"
          kind="STANDARD"
        />,
      );
    beforeEach(() => {
      get.mockReset();
      get.mockResolvedValue({ data: standardPreview });
      mockReturn = inlineReturn({ kind: "STANDARD", items: [itemA(true)] as Return["items"] });
      // the INLINE source must stay unread: its (different) invoice would show if the sheet used it
      mockPreview = {
        ...mockPreview,
        invoices: [
          {
            invoiceId: "x",
            invoiceNumber: "INV-WRONG",
            amount: 1,
          },
        ],
      };
    });

    it("the lines come from undo-preview, and confirm posts POST /returns/r1/undo once on a double click", async () => {
      // a request still in flight when the second press lands (the sheet closes only once it settles)
      let settle: (v: unknown) => void = () => undefined;
      post.mockReturnValue(new Promise((resolve) => (settle = resolve)));
      const user = userEvent.setup();
      openStandard();
      const sheet = within(await screen.findByRole("dialog"));
      expect(await sheet.findByText("The $20.00 credit is taken back.")).toBeInTheDocument();
      expect(sheet.getByText("3 pieces of Item A go back out of stock")).toBeInTheDocument();
      expect(sheet.getByText("INV-9 will owe $20.00 again.")).toBeInTheDocument();
      expect(sheet.queryByText(/INV-WRONG/)).not.toBeInTheDocument();
      expect(get).toHaveBeenCalledWith("/returns/r1/undo-preview");
      await user.dblClick(sheet.getByRole("button", { name: "Undo return" }));
      await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
      expect(post).toHaveBeenCalledWith("/returns/r1/undo", {});
      settle({ data: { id: "r1", status: "CANCELLED" } });
    });

    it.each([
      [API_ERROR_CODES.RETURN_UNDO_CREDIT_PENDING, /still being made/, "Try again"],
      [API_ERROR_CODES.RETURN_UNDO_LEGACY, /too old to undo here/, "Close"],
      [API_ERROR_CODES.RETURN_UNDO_NOTHING_BILLED, /Nothing was billed/, "Adjust stock"],
      [API_ERROR_CODES.RETURN_UNDO_WRITTEN_OFF, /written off/, "Close"],
    ])(
      "%s: fixed copy and exactly one exit (%s), never the server's text",
      async (code, copy, exit) => {
        get.mockRejectedValue(coded(409, code));
        openStandard();
        const sheet = within(await screen.findByRole("dialog"));
        expect(await sheet.findByText(copy)).toBeInTheDocument();
        expect(sheet.queryByText("RAW SERVER TEXT")).not.toBeInTheDocument();
        expect(sheet.queryByRole("button", { name: "Undo return" })).not.toBeInTheDocument();
        expect(sheet.queryByRole("button", { name: "Keep it" })).not.toBeInTheDocument();
        const exitControl =
          exit === "Adjust stock"
            ? sheet.getByRole("link", { name: exit })
            : exit === "Close"
              ? sheet.getByTestId("undo-exit-close") // the modal's own X is also named Close
              : sheet.getByRole("button", { name: exit });
        expect(exitControl).toBeInTheDocument();
        if (exit === "Adjust stock") expect(exitControl).toHaveAttribute("href", "/inventory");
      },
    );

    it("NOTHING_BILLED with the catalog group denied: no 'Adjust stock' link to a page the operator can't open, a Close instead", async () => {
      mockDenied = ["CATALOG"];
      try {
        get.mockRejectedValue(coded(409, API_ERROR_CODES.RETURN_UNDO_NOTHING_BILLED));
        openStandard();
        const sheet = within(await screen.findByRole("dialog"));
        expect(await sheet.findByText(/Nothing was billed/)).toBeInTheDocument();
        expect(sheet.queryByRole("link", { name: "Adjust stock" })).not.toBeInTheDocument();
        expect(sheet.getByTestId("undo-exit-close")).toBeInTheDocument();
      } finally {
        mockDenied = [];
      }
    });

    it("a code the undo itself answers (the race after the preview) shows the same copy", async () => {
      post.mockRejectedValueOnce(coded(409, API_ERROR_CODES.RETURN_UNDO_NOTHING_BILLED));
      const user = userEvent.setup();
      openStandard();
      const sheet = within(await screen.findByRole("dialog"));
      await user.click(await sheet.findByRole("button", { name: "Undo return" }));
      expect(await sheet.findByText(/Nothing was billed/)).toBeInTheDocument();
      expect(sheet.getByRole("link", { name: "Adjust stock" })).toBeInTheDocument();
    });

    it("PENDING: 'Try again' re-reads the preview and the Undo button comes back", async () => {
      get.mockRejectedValueOnce(coded(409, API_ERROR_CODES.RETURN_UNDO_CREDIT_PENDING));
      const user = userEvent.setup();
      openStandard();
      const sheet = within(await screen.findByRole("dialog"));
      await user.click(await sheet.findByRole("button", { name: "Try again" }));
      expect(await sheet.findByRole("button", { name: "Undo return" })).toBeEnabled();
      expect(get).toHaveBeenCalledTimes(2);
    });
  });

  it("M2: an uncoded 400 on an already cancelled return: 'This return was already undone.', Close exit, no toast", async () => {
    post.mockRejectedValueOnce({
      response: { status: 400, data: { message: "Return is already cancelled" } },
    });
    mockRefetchReturn.mockResolvedValue({ data: inlineReturn({ status: "CANCELLED" }) });
    const user = userEvent.setup();
    openSheet();
    const sheet = within(await screen.findByRole("dialog"));
    await user.click(sheet.getByRole("button", { name: "Undo return" }));
    expect(await sheet.findByText("This return was already undone.")).toBeInTheDocument();
    expect(sheet.getByTestId("undo-exit-close")).toBeInTheDocument();
    expect(sheet.queryByRole("button", { name: "Undo return" })).not.toBeInTheDocument();
    expect(screen.queryByText(/Couldn't undo this return/)).not.toBeInTheDocument();
  });

  it("W-3361: the toast names the sale's other memos it changed, and cash that is out", async () => {
    mockReturn = inlineReturn();
    post.mockResolvedValue({
      data: {
        id: "r1",
        memosReplaced: [
          { from: { number: "CM-12", amount: 12 }, to: { number: "CM-15", amount: 4 } },
          { from: { number: "CM-13", amount: 5 }, to: null },
          { from: null, to: { number: "CM-16", amount: 6 } },
        ],
        cashLeft: 12,
      },
    });
    openSheet();
    await userEvent.click(await screen.findByRole("button", { name: "Undo return" }));
    expect(
      await screen.findByText(
        "Credit memo CM-12 of $12.00 was replaced by CM-15 of $4.00. Credit memo CM-13 of $5.00 was taken back. Credit memo CM-16 of $6.00 was issued. $12.00 was paid out for goods that aren't back.",
      ),
    ).toBeInTheDocument();
  });

  it("W-3361: the same before the press: the invoice, the memos without a new number, and what nobody is billed for", async () => {
    mockPreview = {
      invoices: [{ invoiceId: "inv-10", invoiceNumber: "INV-10", amount: 60 }],
      memosReplaced: [
        { from: { number: "CM-12", amount: 20 }, to: { number: "CM-15", amount: 12 } },
        { from: { number: "CM-13", amount: 5 }, to: null },
        { from: null, to: { number: "CM-16", amount: 6 } }, // a return that had no memo gets one
      ],
      cashLeft: 8,
    };
    openSheet();
    const sheet = within(await screen.findByRole("dialog"));
    for (const line of [
      "INV-10 will owe $60.00 again.",
      "Credit memo CM-12 of $20.00 is replaced by one of $12.00.",
      "Credit memo CM-13 of $5.00 is taken back.",
      "A new credit memo of $6.00 is issued.",
      "$8.00 was paid out for goods that aren't back.",
    ])
      expect(sheet.getByText(line)).toBeInTheDocument();
    expect(sheet.queryByText(/CM-15|CM-16/)).not.toBeInTheDocument();
  });

  it("m4: no memo on the return: the success toast is just 'Undone.'", async () => {
    mockReturn = inlineReturn({ creditNote: undefined, creditNoteId: undefined });
    post.mockResolvedValue({ data: { id: "r1", status: "CANCELLED" } });
    const user = userEvent.setup();
    openSheet();
    const sheet = within(await screen.findByRole("dialog"));
    await user.click(sheet.getByRole("button", { name: "Undo return" }));
    expect(await screen.findByText("Undone.")).toBeInTheDocument();
  });

  it("L1: the preview errors: primary disabled, 'Couldn't load what this changes.' alert, Try again refetches", async () => {
    mockCashError = new Error("Network Error");
    const user = userEvent.setup();
    openSheet();
    const sheet = within(await screen.findByRole("dialog"));
    expect(sheet.getByRole("button", { name: "Undo return" })).toBeDisabled();
    expect(sheet.getByRole("alert")).toHaveTextContent("Couldn't load what this changes.");
    await user.click(sheet.getByRole("button", { name: "Try again" }));
    expect(mockRefetchPreview).toHaveBeenCalledTimes(1);
  });

  it("confirm posts POST /returns/inline/r1/cancel exactly once on a double click; success toast 'Undone. $708.00 credit taken back.'", async () => {
    let resolve!: (v: unknown) => void;
    post.mockReturnValue(new Promise((r) => (resolve = r)));
    const onClose = jest.fn();
    const user = userEvent.setup();
    openSheet(onClose);
    const sheet = within(await screen.findByRole("dialog"));
    await user.dblClick(sheet.getByRole("button", { name: "Undo return" }));
    expect(post).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledWith("/returns/inline/r1/cancel", {});
    resolve({ data: { id: "r1", status: "CANCELLED", customerId: "c1", orderId: "o1" } });
    expect(await screen.findByText("Undone. $708.00 credit taken back.")).toBeInTheDocument();
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });

  describe("W-3361: the credit was paid out", () => {
    const BACK = /Undo puts \$708\.00 back on the customer's balance, on a new invoice\./;
    const cash = { amount: 708, inCash: true, canBill: true };

    it("all of it in cash: said before the press, and the toast names the invoice", async () => {
      mockPreview = { ...mockPreview, cash };
      post.mockResolvedValue({
        data: {
          id: "r1",
          status: "CANCELLED",
          cashInvoice: { id: "inv-90", invoiceNumber: "INV-90", amount: 708 },
        },
      });
      const user = userEvent.setup();
      openSheet();
      const sheet = within(await screen.findByRole("dialog"));
      expect(
        sheet.getByText(/^The \$708\.00 credit of this return was paid out in cash\./),
      ).toHaveTextContent(BACK);
      expect(sheet.queryByText(/credit is taken back/)).not.toBeInTheDocument();
      await user.click(sheet.getByRole("button", { name: "Undo return" }));
      expect(
        await screen.findByText("Undone. The $708.00 paid out in cash is on invoice INV-90."),
      ).toBeInTheDocument();
    });

    it("sends the amount it showed: 708.00, 0 for none, nothing when the server doesn't say", async () => {
      const user = userEvent.setup();
      post.mockResolvedValue({ data: { id: "r1", status: "CANCELLED" } });
      for (const [said, sent] of [
        [cash, { expectedCash: 708 }],
        [null, { expectedCash: 0 }],
        [undefined, {}],
      ] as const) {
        post.mockClear();
        mockPreview = { ...mockPreview, cash: said };
        const view = openSheet();
        const sheet = within(await screen.findByRole("dialog"));
        await user.click(sheet.getByRole("button", { name: "Undo return" }));
        await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
        expect(post.mock.calls[0]).toEqual(["/returns/inline/r1/cancel", sent]);
        view.unmount();
      }
    });

    it("paid out meanwhile: reads the preview again, says the amount, then the next press sends it", async () => {
      const user = userEvent.setup();
      mockPreview = { ...mockPreview, cash: null };
      mockRefetchPreview.mockImplementation(async () => {
        mockPreview = { ...mockPreview, cash };
      });
      post.mockRejectedValueOnce(coded(409, API_ERROR_CODES.RETURN_CANCEL_RETRY));
      openSheet();
      const sheet = within(await screen.findByRole("dialog"));
      expect(sheet.queryByText(BACK)).not.toBeInTheDocument();
      await user.click(sheet.getByRole("button", { name: "Undo return" }));
      expect(await sheet.findByText(BACK)).toBeInTheDocument();
      expect(mockRefetchPreview).toHaveBeenCalledTimes(1);
      post.mockResolvedValueOnce({ data: { id: "r1", status: "CANCELLED" } });
      await user.click(sheet.getByRole("button", { name: "Try again" }));
      await waitFor(() => expect(post).toHaveBeenCalledTimes(2));
      expect(post.mock.calls[1][1]).toEqual({ expectedCash: 708 });
      mockRefetchPreview.mockReset();
    });

    it("asks the inline route, and says a refusal before any press", async () => {
      mockRealHook = true;
      const get = apiClient.get as jest.Mock;
      get.mockReset();
      get.mockRejectedValue(coded(400, API_ERROR_CODES.RETURN_CREDIT_CONSUMED));
      openSheet();
      const sheet = within(await screen.findByRole("dialog"));
      expect(await sheet.findByRole("alert")).toHaveTextContent(
        "Some of this credit was already used, so it can't be taken back.",
      );
      expect(get).toHaveBeenCalledWith("/returns/inline/r1/undo-preview");
      expect(sheet.queryByRole("button", { name: "Undo return" })).not.toBeInTheDocument();
    });

    it("paid out of another return only: for goods that aren't back, and this credit is taken back", async () => {
      mockPreview = { ...mockPreview, cash: { ...cash, amount: 12, ofOthers: 12 } };
      openSheet();
      const sheet = within(await screen.findByRole("dialog"));
      expect(sheet.getByText("The $708.00 credit is taken back.")).toBeInTheDocument();
      expect(
        sheet.getByText(
          /^\$12\.00 was paid out in cash for goods that aren't back\. Undo puts \$12\.00 on a new invoice\./,
        ),
      ).toBeInTheDocument();
    });

    it("the others' memos change too: this sentence says only the bill, their own lines say the rest", async () => {
      const older = {
        invoiceId: "inv-10",
        invoiceNumber: "INV-10",
        owes: 12,
        dueDate: null,
        opensAgain: true,
      };
      // one undo, two pay-outs: CM-13's cash is billed, CM-12 only gets smaller
      const memosReplaced = [
        { from: { number: "CM-13", amount: 20 }, to: null },
        { from: { number: "CM-12", amount: 20 }, to: { number: "CM-15", amount: 12 } },
      ];
      const paidOut = { ...cash, amount: 20, ofOthers: 20 };
      mockPreview = { ...mockPreview, memosReplaced, cash: paidOut };
      const view = openSheet();
      expect(
        await screen.findByText(/Undo puts \$20\.00 on a new invoice\. Voiding that/),
      ).toBeInTheDocument();
      expect(
        screen.getByText("Credit memo CM-12 of $20.00 is replaced by one of $12.00."),
      ).toBeInTheDocument();
      expect(screen.queryByText(/on the customer's balance/)).not.toBeInTheDocument();
      view.unmount();
      mockPreview = { ...mockPreview, cash: { ...paidOut, older } };
      openSheet();
      expect(await screen.findByText(/Undo bills the \$20\.00\.$/)).toBeInTheDocument();
    });

    it("only this return's own cash is billed: the other memo just shrinks, and the sentence stays as it was", async () => {
      const memosReplaced = [
        { from: { number: "CM-12", amount: 20 }, to: { number: "CM-15", amount: 12 } },
      ];
      mockPreview = { ...mockPreview, memosReplaced, cash: { ...cash, ofOthers: 0 } };
      openSheet();
      const sheet = within(await screen.findByRole("dialog"));
      expect(sheet.getByText(BACK)).toBeInTheDocument();
      expect(sheet.queryByText(/gives a new credit memo/)).not.toBeInTheDocument();
      expect(
        sheet.getByText("Credit memo CM-12 of $20.00 is replaced by one of $12.00."),
      ).toBeInTheDocument();
    });

    it("paid out of this return and of another: both, then the sum", async () => {
      mockPreview = { ...mockPreview, cash: { ...cash, amount: 720, ofOthers: 12 } };
      openSheet();
      const sheet = within(await screen.findByRole("dialog"));
      expect(
        sheet.getByText(
          /^The \$708\.00 credit of this return was paid out in cash\. \$12\.00 was paid out in cash for goods that aren't back\. Undo puts \$720\.00 on a new invoice\./,
        ),
      ).toBeInTheDocument();
    });

    it("the preview can't be read: no press, and Try again reads it", async () => {
      const user = userEvent.setup();
      mockCashError = new Error("Network Error");
      openSheet();
      const sheet = within(await screen.findByRole("dialog"));
      expect(sheet.getByRole("alert")).toHaveTextContent("Couldn't load what this changes.");
      expect(sheet.getByRole("button", { name: "Undo return" })).toBeDisabled();
      await user.click(sheet.getByRole("button", { name: "Try again" }));
      expect(mockRefetchPreview).toHaveBeenCalledTimes(1);
    });

    it("undone by somebody else before this opened: says so", async () => {
      mockReturn = inlineReturn({ status: "CANCELLED" });
      mockCashError = { response: { status: 400, data: { message: "RAW SERVER TEXT" } } };
      openSheet();
      const sheet = within(await screen.findByRole("dialog"));
      expect(sheet.getByRole("alert")).toHaveTextContent("This return was already undone.");
      expect(sheet.getByTestId("undo-exit-close")).toBeInTheDocument();
    });

    it("another return keeps too much credit: refused before any press", async () => {
      mockPreview = { ...mockPreview, cash: { ...cash, overCredited: true } };
      openSheet();
      const sheet = within(await screen.findByRole("dialog"));
      expect(sheet.getByRole("alert")).toHaveTextContent(
        "Some of this credit was already used, so it can't be taken back.",
      );
      expect(sheet.queryByRole("button", { name: "Undo return" })).not.toBeInTheDocument();
    });

    it("says that voiding the invoice waives the amount", async () => {
      mockPreview = { ...mockPreview, cash };
      openSheet();
      const sheet = within(await screen.findByRole("dialog"));
      expect(sheet.getByText(BACK)).toHaveTextContent(
        "Voiding that invoice waives the amount, and the return stays undone.",
      );
    });

    it("undone before, the answer lost: the second press names the invoice", async () => {
      const user = userEvent.setup();
      mockPreview = { ...mockPreview, cash };
      post.mockRejectedValueOnce({
        response: {
          status: 400,
          data: {
            message: "RAW SERVER TEXT",
            cashInvoice: { id: "inv-90", invoiceNumber: "INV-90", amount: 708 },
          },
        },
      });
      mockRefetchReturn.mockResolvedValueOnce({ data: { status: "CANCELLED" } });
      openSheet();
      const sheet = within(await screen.findByRole("dialog"));
      await user.click(sheet.getByRole("button", { name: "Undo return" }));
      expect(await sheet.findByRole("alert")).toHaveTextContent(
        "This return was already undone. The $708.00 paid out is on invoice INV-90.",
      );
    });

    it("the first answer lost: it asks once more, and the line names both invoices", async () => {
      const user = userEvent.setup();
      mockPreview = { ...mockPreview, cash };
      post.mockRejectedValueOnce(new Error("Network Error"));
      const paidFrom = { invoiceNumber: "INV-10", owes: 708 };
      post.mockRejectedValueOnce({
        response: {
          status: 400,
          data: {
            cashInvoice: { id: "inv-90", invoiceNumber: "INV-90", amount: 708, paidFrom },
          },
        },
      });
      mockRefetchReturn.mockResolvedValueOnce({ data: { status: "CANCELLED" } });
      openSheet();
      const sheet = within(await screen.findByRole("dialog"));
      await user.click(sheet.getByRole("button", { name: "Undo return" }));
      expect(await sheet.findByRole("alert")).toHaveTextContent(
        "This return was already undone. The $708.00 paid out is on invoice INV-90, paid from INV-10, which owes $708.00.",
      );
    });

    describe("where it goes (1a2)", () => {
      const older = {
        invoiceId: "inv-10",
        invoiceNumber: "INV-10",
        owes: 708,
        dueDate: "2026-01-12T00:00:00.000Z",
        opensAgain: true,
      };

      it("asks where, set to the new invoice, which sends no choice", async () => {
        const user = userEvent.setup();
        mockPreview = { ...mockPreview, cash: { ...cash, older } };
        post.mockResolvedValue({ data: { id: "r1", status: "CANCELLED" } });
        openSheet();
        const sheet = within(await screen.findByRole("dialog"));
        expect(sheet.getByRole("group", { name: "Where should it go?" })).toBeInTheDocument();
        expect(
          sheet.getByRole("radio", {
            name: "On a new invoice. It says what the $708.00 is for. Voiding it waives the amount, and the return stays undone.",
          }),
        ).toBeChecked();
        expect(
          sheet.getByRole("radio", {
            name: "On INV-10. It will open again and owe $708.00, late since Jan 12, 2026. The cash gets its own invoice, already paid.",
          }),
        ).not.toBeChecked();
        await user.click(sheet.getByRole("button", { name: "Undo return" }));
        await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
        expect(post.mock.calls[0][1]).toEqual({ expectedCash: 708 });
      });

      it("the older one picked: sends it with its figure, and the toast names both", async () => {
        const user = userEvent.setup();
        mockPreview = { ...mockPreview, cash: { ...cash, older } };
        const paidFrom = { invoiceNumber: "INV-10", owes: 708 };
        post.mockResolvedValue({
          data: {
            id: "r1",
            status: "CANCELLED",
            cashInvoice: { id: "inv-90", invoiceNumber: "INV-90", amount: 708, paidFrom },
          },
        });
        openSheet();
        const sheet = within(await screen.findByRole("dialog"));
        await user.click(sheet.getByRole("radio", { name: /^On INV-10\./ }));
        await user.click(sheet.getByRole("button", { name: "Undo return" }));
        expect(
          await screen.findByText(
            "Undone. INV-10 now owes $708.00. The cash is on invoice INV-90, already paid.",
          ),
        ).toBeInTheDocument();
        expect(post.mock.calls[0][1]).toEqual({
          expectedCash: 708,
          olderInvoiceId: "inv-10",
          olderOwes: 708,
        });
      });

      it("something changed: read again, and set to the new invoice again", async () => {
        const user = userEvent.setup();
        mockPreview = { ...mockPreview, cash: { ...cash, older } };
        mockRefetchPreview.mockImplementation(async () => {
          mockPreview = { ...mockPreview, cash: { ...cash, older: { ...older, owes: 711 } } };
        });
        post.mockRejectedValueOnce(coded(409, API_ERROR_CODES.RETURN_CANCEL_RETRY));
        openSheet();
        const sheet = within(await screen.findByRole("dialog"));
        await user.click(sheet.getByRole("radio", { name: /^On INV-10\./ }));
        await user.click(sheet.getByRole("button", { name: "Undo return" }));
        expect(await sheet.findByRole("radio", { name: /owe \$711\.00/ })).not.toBeChecked();
        expect(sheet.getByRole("radio", { name: /^On a new invoice\./ })).toBeChecked();
        mockRefetchPreview.mockReset();
      });

      it("paid in part: it will owe, and does not open again", async () => {
        const part = { ...older, owes: 21, opensAgain: false, dueDate: "2099-01-27T00:00:00.000Z" };
        mockPreview = { ...mockPreview, cash: { ...cash, older: part } };
        openSheet();
        const sheet = within(await screen.findByRole("dialog"));
        expect(
          sheet.getByRole("radio", {
            name: "On INV-10. It will owe $21.00, due Jan 27, 2099. The cash gets its own invoice, already paid.",
          }),
        ).toBeInTheDocument();
      });

      it.each([
        ["new invoice", /^On a new invoice\./, 1],
        ["older invoice", /^On INV-10\./, 0],
      ])("the credit had paid INV-10 too, %s picked: its own line", async (_, name, shown) => {
        const user = userEvent.setup();
        const invoices = [
          { invoiceId: "inv-10", invoiceNumber: "INV-10", amount: 5 },
          { invoiceId: "inv-9", invoiceNumber: "INV-9", amount: 20 },
        ];
        mockPreview = { ...mockPreview, invoices, cash: { ...cash, older } };
        openSheet();
        const sheet = within(await screen.findByRole("dialog"));
        await user.click(sheet.getByRole("radio", { name }));
        expect(sheet.queryAllByText("INV-10 will owe $5.00 again.")).toHaveLength(shown);
        expect(sheet.getByText("INV-9 will owe $20.00 again.")).toBeInTheDocument();
      });

      it("already undone by somebody else: the answer alone, without the old question", async () => {
        const user = userEvent.setup();
        mockPreview = { ...mockPreview, cash: { ...cash, older } };
        post.mockRejectedValueOnce({
          response: {
            status: 400,
            data: { cashInvoice: { id: "inv-90", invoiceNumber: "INV-90", amount: 708 } },
          },
        });
        mockRefetchReturn.mockResolvedValueOnce({ data: { status: "CANCELLED" } });
        openSheet();
        const sheet = within(await screen.findByRole("dialog"));
        await user.click(sheet.getByRole("radio", { name: /^On INV-10\./ }));
        await user.click(sheet.getByRole("button", { name: "Undo return" }));
        expect(await sheet.findByRole("alert")).toHaveTextContent(
          "This return was already undone. The $708.00 paid out is on invoice INV-90.",
        );
        expect(sheet.queryByRole("radio")).not.toBeInTheDocument();
        expect(sheet.queryByText(/Undo puts|out of stock/)).not.toBeInTheDocument();
        expect(sheet.getByTestId("undo-exit-close")).toBeInTheDocument();
      });

      it.each([
        ["SEVERAL", null, "The goods aren't all on one invoice, so those stay as they are."],
        [
          "CLOSED",
          "INV-10",
          "INV-10 stays as it is: it was voided, written off or moved to another customer.",
        ],
        [
          "TILL",
          "INV-10",
          "INV-10 stays as it is: it was paid at the till, and that day's count includes it.",
        ],
        ["SHORT", "INV-10", "INV-10 stays as it is: less than $708.00 was paid on it in money."],
      ])("%s: the reason, and no choice", async (why, invoiceNumber, line) => {
        mockPreview = { ...mockPreview, cash: { ...cash, older: { invoiceNumber, why } } };
        openSheet();
        const sheet = within(await screen.findByRole("dialog"));
        expect(sheet.getByText(line)).toBeInTheDocument();
        expect(sheet.getByText(BACK)).toBeInTheDocument();
        expect(sheet.queryByRole("radio")).not.toBeInTheDocument();
      });

      it("an operator with ORDERS only", async () => {
        mockDenied = ["FINANCE"];
        mockPreview = { ...mockPreview, cash: { ...cash, older } };
        openSheet();
        const sheet = within(await screen.findByRole("dialog"));
        expect(sheet.getByText(BACK)).toBeInTheDocument();
        expect(sheet.queryByRole("radio")).not.toBeInTheDocument();
        mockDenied = [];
      });
    });

    it("a part by check: the rest is taken back, and nothing says cash", async () => {
      mockPreview = { ...mockPreview, cash: { amount: 8, inCash: false, canBill: true } };
      openSheet();
      const sheet = within(await screen.findByRole("dialog"));
      expect(sheet.getByText("The $700.00 credit is taken back.")).toBeInTheDocument();
      expect(
        sheet.getByText(/^\$8\.00 of this return's credit was paid out\. Undo puts \$8\.00 back/),
      ).toBeInTheDocument();
      expect(sheet.queryByText(/cash/)).not.toBeInTheDocument();
    });

    it("nobody to bill: the refusal names the amount before any press", async () => {
      mockPreview = { ...mockPreview, cash: { ...cash, canBill: false } };
      openSheet();
      const sheet = within(await screen.findByRole("dialog"));
      expect(sheet.getByRole("alert")).toHaveTextContent(
        "$708.00 of this credit was paid out in cash and this customer can't be billed, so the return can't be undone.",
      );
      expect(sheet.queryByRole("button", { name: "Undo return" })).not.toBeInTheDocument();
      expect(post).not.toHaveBeenCalled();
    });

    it("a STANDARD return reads it from undo-preview", async () => {
      (apiClient.get as jest.Mock).mockResolvedValue({
        data: {
          returnId: "r1",
          creditNoteId: "cn-1",
          creditNoteNumber: "CN-0001",
          creditRemoved: 708,
          invoices: [],
          stock: [],
          cash,
        },
      });
      mockReturn = inlineReturn({ kind: "STANDARD" });
      renderWithProviders(
        <UndoReturnSheet
          open
          onClose={jest.fn()}
          returnId="r1"
          creditNoteId="cn-1"
          kind="STANDARD"
        />,
      );
      expect(await screen.findByText(BACK)).toBeInTheDocument();
    });
  });

  it("refusals use fixed copy by code, each with one real exit", async () => {
    const user = userEvent.setup();

    // 409 RETURN_REFUNDED_CASH: fixed copy and only Close.
    post.mockRejectedValueOnce(coded(409, API_ERROR_CODES.RETURN_REFUNDED_CASH));
    let view = openSheet();
    let sheet = within(await screen.findByRole("dialog"));
    await user.click(sheet.getByRole("button", { name: "Undo return" }));
    expect(
      await sheet.findByText(
        "This return was paid back in cash, card or check, so it can't be undone here.",
      ),
    ).toBeInTheDocument();
    expect(sheet.getByTestId("undo-exit-close")).toBeInTheDocument();
    expect(sheet.queryByRole("button", { name: "Undo return" })).not.toBeInTheDocument();
    expect(screen.queryByText(/RAW SERVER TEXT/)).not.toBeInTheDocument();
    view.unmount();

    // 400 RETURN_CREDIT_CONSUMED: fixed copy and a link to where it was used.
    mockPreview = {
      ...mockPreview,
      invoices: [
        {
          invoiceId: "inv-9",
          invoiceNumber: "INV-9",
          amount: 20,
        },
      ],
    };
    post.mockRejectedValueOnce(coded(400, "RETURN_CREDIT_CONSUMED"));
    view = openSheet();
    sheet = within(await screen.findByRole("dialog"));
    await user.click(sheet.getByRole("button", { name: "Undo return" }));
    expect(
      await sheet.findByText("Some of this credit was already used, so it can't be taken back."),
    ).toBeInTheDocument();
    expect(sheet.getByRole("link", { name: "See where it was used" })).toHaveAttribute(
      "href",
      "/credit-notes/cn-1",
    );
    view.unmount();

    // M3: from the memo page the credit's use is already on screen, so the exit is Close.
    post.mockRejectedValueOnce(coded(400, "RETURN_CREDIT_CONSUMED"));
    view = renderWithProviders(
      <UndoReturnSheet open onClose={jest.fn()} returnId="r1" creditNoteId="cn-1" from="memo" />,
    );
    sheet = within(await screen.findByRole("dialog"));
    await user.click(sheet.getByRole("button", { name: "Undo credit memo" }));
    expect(await sheet.findByTestId("undo-exit-close")).toBeInTheDocument();
    expect(sheet.queryByRole("link", { name: "See where it was used" })).not.toBeInTheDocument();
    view.unmount();

    // 409 RETURN_CANCEL_RETRY: 'Try again' re-posts.
    post.mockReset();
    post
      .mockRejectedValueOnce(coded(409, API_ERROR_CODES.RETURN_CANCEL_RETRY))
      .mockResolvedValueOnce({
        data: { id: "r1", status: "CANCELLED", customerId: "c1", orderId: "o1" },
      });
    openSheet();
    sheet = within(await screen.findByRole("dialog"));
    await user.click(sheet.getByRole("button", { name: "Undo return" }));
    expect(
      await sheet.findByText("Something changed while you were undoing this. Try again."),
    ).toBeInTheDocument();
    await user.click(sheet.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(post).toHaveBeenCalledTimes(2));
    expect(post).toHaveBeenLastCalledWith("/returns/inline/r1/cancel", {});
  });
});
