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
let mockPreviewError = false;
const mockRefetchPreview = jest.fn();
jest.mock("@/lib/api/credit-notes", () => ({
  ...jest.requireActual("@/lib/api/credit-notes"),
  useVoidPreview: (_id: string, enabled: boolean) => ({
    data: enabled ? mockPreview : undefined,
    isLoading: false,
    isError: mockPreviewError,
    refetch: mockRefetchPreview,
  }),
}));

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

describe("UndoReturnSheet (B1660 PR-1)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockReturn = inlineReturn();
    mockPreviewError = false;
    mockPreview = { refusal: null, refusalCode: null, restoresTotal: 0, invoices: [] };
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
          statusBefore: "PAID",
          statusAfter: "SENT",
        },
      ],
    };
    openSheet();
    const sheet = within(await screen.findByRole("dialog"));
    expect(sheet.getByText("INV-9 will owe $20.00 again.")).toBeInTheDocument();
  });

  it("preview invoice statusBefore WRITTEN_OFF: no 'Undo return' button; written-off support line shown", async () => {
    mockPreview = {
      ...mockPreview,
      invoices: [
        {
          invoiceId: "inv-4",
          invoiceNumber: "INV-4",
          amount: 20,
          statusBefore: "WRITTEN_OFF",
          statusAfter: "WRITTEN_OFF",
        },
      ],
    };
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
    mockPreview = {
      ...mockPreview,
      invoices: [
        {
          invoiceId: "inv-4",
          invoiceNumber: "INV-4",
          amount: 20,
          statusBefore: "WRITTEN_OFF",
          statusAfter: "WRITTEN_OFF",
        },
      ],
    };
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
    mockPreview = {
      ...mockPreview,
      invoices: [
        {
          invoiceId: "inv-4",
          invoiceNumber: "INV-4",
          amount: 20,
          statusBefore: "WRITTEN_OFF",
          statusAfter: "WRITTEN_OFF",
        },
      ],
    };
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

  it("m4: no memo on the return: the success toast is just 'Undone.'", async () => {
    mockReturn = inlineReturn({ creditNote: undefined, creditNoteId: undefined });
    post.mockResolvedValue({ data: { id: "r1", status: "CANCELLED" } });
    const user = userEvent.setup();
    openSheet();
    const sheet = within(await screen.findByRole("dialog"));
    await user.click(sheet.getByRole("button", { name: "Undo return" }));
    expect(await screen.findByText("Undone.")).toBeInTheDocument();
  });

  it("L1: the void preview errors: primary disabled, 'Couldn't load what this changes.' alert, Try again refetches", async () => {
    mockPreviewError = true;
    mockPreview = undefined;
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
          statusBefore: "PAID",
          statusAfter: "SENT",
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
