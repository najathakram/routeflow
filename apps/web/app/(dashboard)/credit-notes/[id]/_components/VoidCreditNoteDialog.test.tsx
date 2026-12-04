import * as React from "react";
import userEvent from "@testing-library/user-event";
import { API_ERROR_CODES } from "@routeflow/types";
import { renderWithProviders, screen, within } from "@/test-utils/render";
import { seedSession } from "@/test-utils/session";
import { VoidCreditNoteDialog } from "./VoidCreditNoteDialog";
import { CREDIT_NOTE_ERROR_COPY } from "@/lib/credit-note-error-copy";

const voidMutate = jest.fn();
let previewData: any;
let previewError = false;
jest.mock("@/lib/api/credit-notes", () => ({
  ...jest.requireActual("@/lib/api/credit-notes"),
  useVoidPreview: (_id: string, enabled: boolean) => ({
    data: enabled ? previewData : undefined,
    isLoading: false,
    isError: enabled && previewError,
  }),
  useVoidWithReversal: () => ({ mutate: voidMutate, isPending: false }),
}));
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: jest.fn().mockResolvedValue({ data: {} }),
    post: jest.fn(),
    patch: jest.fn(),
    delete: jest.fn(),
  },
}));
// B1660: who may undo a return (role, the ORDERS group, the inline-returns addon).
let mockHasAddon = true;
let mockDenied: string[] = [];
jest.mock("@/lib/api/tobacco", () => ({
  ...jest.requireActual("@/lib/api/tobacco"),
  useHasAddon: () => mockHasAddon,
}));
jest.mock("@/lib/api/my-permissions", () => ({
  ...jest.requireActual("@/lib/api/my-permissions"),
  useDeniedGroups: () => mockDenied,
}));

const SECRET = "RAW SERVER TEXT cn=CN-2026-0042 cust=Acme Mart";
const openDialog = (onClose = jest.fn()) =>
  renderWithProviders(
    <VoidCreditNoteDialog open onClose={onClose} noteId="cn-1" noteNumber="CN-2026-0007" />,
  );

describe("VoidCreditNoteDialog (#2418 U1)", () => {
  afterEach(() => seedSession(null));
  beforeEach(() => {
    jest.clearAllMocks();
    previewData = {
      refusal: null,
      refusalCode: null,
      restoresTotal: 30,
      invoices: [
        {
          invoiceId: "inv-9",
          invoiceNumber: "INV-9",
          amount: 30,
          statusBefore: "PAID",
          statusAfter: "SENT",
        },
      ],
    };
  });

  it("shows what the void un-applies and posts void-with-reversal with the trimmed reason", async () => {
    const user = userEvent.setup();
    openDialog();
    const dialog = within(await screen.findByRole("dialog"));
    expect(dialog.getByTestId("void-confirm-text")).toHaveTextContent(
      /un-applies \$30\.00 from INV-9, which reopens that invoice/,
    );

    await user.type(dialog.getByTestId("void-reason"), "  duplicate of CN-0042  ");
    await user.click(dialog.getByRole("button", { name: "Void credit note" }));

    expect(voidMutate).toHaveBeenCalledWith(
      { id: "cn-1", reason: "duplicate of CN-0042" },
      expect.anything(),
    );
  });

  it("the void button is disabled, with a fixed-copy notice, when the preview failed to load", async () => {
    previewData = undefined;
    previewError = true;
    openDialog();
    expect(await screen.findByTestId("void-preview-error")).toHaveAttribute("role", "alert");
    expect(screen.getByRole("button", { name: "Void credit note" })).toBeDisabled();
    previewError = false;
  });

  it("sends no reason when the field is empty", async () => {
    const user = userEvent.setup();
    openDialog();
    const dialog = within(await screen.findByRole("dialog"));
    await user.click(dialog.getByRole("button", { name: "Void credit note" }));
    expect(voidMutate).toHaveBeenCalledWith({ id: "cn-1" }, expect.anything());
  });

  it("a preview refusal shows FIXED copy by code (never the server text) and blocks the void", async () => {
    previewData = {
      refusal: SECRET,
      refusalCode: API_ERROR_CODES.CREDIT_NOTE_CREDIT_CONSUMED,
      restoresTotal: 0,
      invoices: [],
    };
    openDialog();
    expect(await screen.findByTestId("void-refusal")).toHaveTextContent(
      CREDIT_NOTE_ERROR_COPY[API_ERROR_CODES.CREDIT_NOTE_CREDIT_CONSUMED],
    );
    expect(screen.queryByText(/RAW SERVER TEXT/)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Void credit note" })).toBeDisabled();
  });

  it.each([[API_ERROR_CODES.CREDIT_NOTE_RETURN_BACKED], [undefined]])(
    "a failed void (code %s) shows fixed copy and never the server message",
    async (code) => {
      seedSession("OPERATOR");
      voidMutate.mockImplementation((_v: unknown, opts: any) => {
        // B1660: the note turned out to back a return (it did not when the preview was read): a fresh preview names it.
        if (code)
          previewData = {
            ...previewData,
            refusalCode: code,
            backingReturn: {
              id: "ret-7",
              returnNumber: "RET-7",
              kind: "INLINE",
              status: "REFUNDED",
            },
          };
        opts.onError({ response: { data: { code, message: SECRET } } });
      });
      const user = userEvent.setup();
      openDialog();
      const dialog = within(await screen.findByRole("dialog"));
      await user.click(dialog.getByRole("button", { name: "Void credit note" }));

      if (code) {
        // B1660: the return-backed notice and its real exit, not the bare "change it from the return" toast.
        expect(await screen.findByText(/This credit came from return/)).toBeInTheDocument();
        expect(await screen.findByRole("button", { name: "Undo" })).toBeEnabled();
        expect(
          screen.queryByText(CREDIT_NOTE_ERROR_COPY[API_ERROR_CODES.CREDIT_NOTE_RETURN_BACKED]),
        ).not.toBeInTheDocument();
      } else {
        expect(
          await screen.findByText("Nothing was changed. Please try again."),
        ).toBeInTheDocument();
      }
      expect(screen.queryByText(/RAW SERVER TEXT/)).not.toBeInTheDocument();
      seedSession(null);
    },
  );
  it("SA-839 §3: a void whose reversal sat in a filed month adds the amended-month line to the toast", async () => {
    voidMutate.mockImplementation((_v: unknown, opts: any) =>
      opts.onSuccess({
        creditNote: { id: "cn-1" },
        reopened: [],
        amendedPeriod: { periodKey: "2026-09", status: "GENERATED", trackedCategoryId: "cat-1" },
      }),
    );
    const user = userEvent.setup();
    openDialog();
    const dialog = within(await screen.findByRole("dialog"));
    await user.click(dialog.getByRole("button", { name: "Void credit note" }));
    expect(
      await screen.findByText(
        /CN-2026-0007 has been voided\. This credit note was in the September 2026 filing/,
      ),
    ).toBeInTheDocument();
  });

  it("SA-839 §3: no amended-month line when nothing filed was corrected", async () => {
    voidMutate.mockImplementation((_v: unknown, opts: any) =>
      opts.onSuccess({ creditNote: { id: "cn-1" }, reopened: [], amendedPeriod: null }),
    );
    const user = userEvent.setup();
    openDialog();
    const dialog = within(await screen.findByRole("dialog"));
    await user.click(dialog.getByRole("button", { name: "Void credit note" }));
    expect(await screen.findByText("CN-2026-0007 has been voided.")).toBeInTheDocument();
  });

  describe("B1660: a credit memo that came from a return", () => {
    const backed = (kind: "INLINE" | "STANDARD") => ({
      refusal: SECRET,
      refusalCode: API_ERROR_CODES.CREDIT_NOTE_RETURN_BACKED,
      restoresTotal: 0,
      invoices: [],
      backingReturn: { id: "ret-7", returnNumber: "RET-7", kind, status: "REFUNDED" },
    });
    beforeEach(() => {
      seedSession("OPERATOR");
      mockHasAddon = true;
      mockDenied = [];
    });
    afterEach(() => seedSession(null));

    it("return-backed INLINE: shows 'This credit came from return RET-7' and an 'Undo this return' button; no Void button, no Reason box", async () => {
      previewData = backed("INLINE");
      openDialog();
      const dialog = within(await screen.findByRole("dialog"));
      expect(await dialog.findByText(/This credit came from return/)).toBeInTheDocument();
      expect(dialog.getByRole("link", { name: "RET-7" })).toHaveAttribute("href", "/returns/ret-7");
      expect(await dialog.findByRole("button", { name: "Undo" })).toBeEnabled();
      expect(dialog.queryByRole("button", { name: "Void credit note" })).not.toBeInTheDocument();
      expect(dialog.queryByTestId("void-reason")).not.toBeInTheDocument();
      expect(dialog.queryByTestId("void-refusal")).not.toBeInTheDocument();
      expect(screen.queryByText(/RAW SERVER TEXT/)).not.toBeInTheDocument();
      // Memo side: the sheet opens from="memo", so it reads "Undo credit memo ...?".
      await userEvent.setup().click(dialog.getByRole("button", { name: "Undo" }));
      expect(await screen.findByRole("heading", { name: /^Undo credit memo/ })).toBeInTheDocument();
    });

    it.each([["ORDERS"], ["FINANCE"]])(
      "return-backed INLINE, user lacks %s: 'Ask your manager to undo this return.' and no button",
      async (group) => {
        mockDenied = [group];
        previewData = backed("INLINE");
        openDialog();
        expect(
          await screen.findByText("Ask your manager to undo this return."),
        ).toBeInTheDocument();
        expect(screen.queryByRole("button", { name: "Undo" })).not.toBeInTheDocument();
      },
    );

    it("return-backed INLINE, addon off: 'Contact support to undo this return.' and no button", async () => {
      mockHasAddon = false;
      previewData = backed("INLINE");
      openDialog();
      expect(await screen.findByText("Contact support to undo this return.")).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Undo" })).not.toBeInTheDocument();
    });

    it("return-backed STANDARD: line plus 'To undo it, contact support.', no Undo button", async () => {
      previewData = backed("STANDARD");
      openDialog();
      const dialog = within(await screen.findByRole("dialog"));
      expect(await dialog.findByText(/This credit came from return/)).toBeInTheDocument();
      expect(dialog.getByText("To undo it, contact support.")).toBeInTheDocument();
      expect(dialog.queryByRole("button", { name: "Undo" })).not.toBeInTheDocument();
      expect(dialog.queryByRole("button", { name: "Void credit note" })).not.toBeInTheDocument();
    });
  });
});
