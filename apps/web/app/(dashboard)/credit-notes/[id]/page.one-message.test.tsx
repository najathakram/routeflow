import * as React from "react";
import { act, fireEvent, renderWithProviders, screen, waitFor, within } from "@/test-utils/render";
import { queryClientWithGlobalErrorToast, refusal } from "@/test-utils/global-error-toast";
import { pressAgainCopy } from "@/lib/create-key";
import { genericToastCopy } from "@/lib/generic-toast-copy";
import { API_ERROR_CODES } from "@routeflow/types";
import { CREDIT_NOTE_ERROR_COPY } from "@/lib/credit-note-error-copy";
import type { CreditNote } from "@/lib/api/credit-notes";
import CreditNoteDetailPage from "./page";
import { EditCreditNoteModal } from "./_components/EditCreditNoteModal";
import { VoidCreditNoteDialog } from "./_components/VoidCreditNoteDialog";

/**
 * W-1104: one refused credit save raised two messages, the page's own sentence and the app-wide one with its retry line.
 * One failure is one message in the page's words, also when staff leave the page before the answer comes. The REAL hooks
 * and the REAL app-wide handler run here, each with a spy of its own.
 */
const mockToast = jest.fn(); // the page's own message
const mockGlobalToast = jest.fn(); // the app-wide one
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: mockToast }),
}));
jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "cn-1" }),
  useRouter: () => ({ push: jest.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));
const mockNote: CreditNote = {
  id: "cn-1",
  creditNoteNumber: "CN-0001",
  customerId: "c1",
  status: "ISSUED",
  amount: 30,
  amountUsed: 0,
  reason: "Damaged case",
  items: [],
  createdAt: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-01T00:00:00.000Z",
};
const mockSave = jest.fn();
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: jest.fn().mockResolvedValue({ data: {} }),
    post: (...a: unknown[]) => mockSave(...a),
    patch: (...a: unknown[]) => mockSave(...a),
  },
}));
jest.mock("@/lib/api/credit-notes", () => ({
  ...jest.requireActual("@/lib/api/credit-notes"),
  useCreditNote: () => ({ data: mockNote, isLoading: false, isError: false }),
  useVoidPreview: () => ({
    data: { refusal: null, refusalCode: null, restoresTotal: 0, invoices: [] },
    isLoading: false,
    isError: false,
  }),
}));
jest.mock("@/lib/api/invoices", () => ({
  ...jest.requireActual("@/lib/api/invoices"),
  useInvoices: () => ({
    data: { data: [{ id: "inv-1", invoiceNumber: "INV-1", status: "SENT", balanceDue: 30 }] },
    isLoading: false,
  }),
}));
jest.mock("@/lib/api/audit", () => ({
  ...jest.requireActual("@/lib/api/audit"),
  useAuditHistory: () => ({ isPending: true, isError: false }),
}));

const show = (ui: React.ReactElement) =>
  renderWithProviders(ui, { queryClient: queryClientWithGlobalErrorToast(mockGlobalToast) });
const dialog = async () => within(await screen.findByRole("dialog"));

const SAVES: [string, string, () => Promise<() => void>][] = [
  [
    "Apply to an invoice",
    "Failed to apply credit memo",
    async () => {
      const { unmount } = show(<CreditNoteDetailPage />);
      fireEvent.click((await screen.findAllByRole("button", { name: "Apply to invoice" }))[0]);
      const d = await dialog();
      fireEvent.change(d.getByRole("combobox"), { target: { value: "inv-1" } });
      fireEvent.click(d.getByRole("button", { name: "Apply credit memo" }));
      return unmount;
    },
  ],
  [
    "Edit the reason",
    "Couldn't save the credit memo",
    async () => {
      const { unmount } = show(<EditCreditNoteModal open onClose={jest.fn()} note={mockNote} />);
      const d = await dialog();
      fireEvent.change(d.getByLabelText("Reason (optional)"), { target: { value: "Wrong item" } });
      fireEvent.click(d.getByRole("button", { name: "Save" }));
      return unmount;
    },
  ],
  [
    "Change the amount",
    "Couldn't change the amount",
    async () => {
      const { unmount } = show(<EditCreditNoteModal open onClose={jest.fn()} note={mockNote} />);
      const d = await dialog();
      fireEvent.change(d.getByLabelText("Credit amount"), { target: { value: "10" } });
      fireEvent.blur(d.getByLabelText("Credit amount"));
      fireEvent.click(d.getByRole("button", { name: "Continue" }));
      fireEvent.click(await screen.findByRole("button", { name: "Void and issue new" }));
      return unmount;
    },
  ],
  [
    "Void",
    "Couldn't void the credit memo",
    async () => {
      const { unmount } = show(
        <VoidCreditNoteDialog open onClose={jest.fn()} noteId="cn-1" noteNumber="CN-0001" />,
      );
      const d = await dialog();
      fireEvent.change(d.getByRole("textbox"), { target: { value: "duplicate" } });
      fireEvent.click(d.getByRole("button", { name: "Void credit memo" }));
      return unmount;
    },
  ],
];

describe("credit memo: one refused save is one message (W-1104)", () => {
  let refuse: (err: unknown) => void;
  beforeEach(() => {
    jest.clearAllMocks();
    mockSave.mockImplementation(() => new Promise((_ok, no) => (refuse = no)));
  });

  const titles = () =>
    [...mockGlobalToast.mock.calls, ...mockToast.mock.calls].map(([t]) => t.title as string);
  const answer = async (err: unknown) => {
    await waitFor(() => expect(mockSave).toHaveBeenCalledTimes(1));
    await act(async () => refuse(err));
  };
  const CHANGED = refusal(409, {
    code: API_ERROR_CODES.CREDIT_NOTE_CHANGED_CONCURRENTLY,
    message: "RAW server sentence",
  });

  it.each(SAVES)("%s: the page's words, once", async (_name, title, save) => {
    await save();
    await answer(CHANGED);
    expect(titles()).toEqual([title]);
    expect(mockToast.mock.calls[0][0].description).toBe(
      CREDIT_NOTE_ERROR_COPY[API_ERROR_CODES.CREDIT_NOTE_CHANGED_CONCURRENTLY],
    );
  });

  it.each(SAVES)(
    "%s: a broken answer or a missing right is never worded as nothing changed",
    async (name, _t, save) => {
      await save();
      const broken = refusal(502, {});
      await answer(broken);
      // W-3715: applying sends a one-time key, so only there is pressing again safe
      const said =
        name === "Apply to an invoice"
          ? pressAgainCopy("Apply credit memo")
          : genericToastCopy(broken);
      expect(mockToast.mock.calls[0][0].description).toBe(said);
    },
  );

  it.each(SAVES)(
    "%s: staff left the page first, still the same one message",
    async (_n, title, save) => {
      const leave = await save();
      await waitFor(() => expect(mockSave).toHaveBeenCalledTimes(1));
      leave();
      await answer(CHANGED);
      expect(titles()).toEqual([title]);
    },
  );

  it.each(SAVES)(
    "%s: a read-only workspace is told once, by the app-wide line",
    async (_n, _t, save) => {
      await save();
      await answer(refusal(403, { code: API_ERROR_CODES.READ_ONLY }));
      expect(mockGlobalToast).toHaveBeenCalledTimes(1);
      expect(mockToast).not.toHaveBeenCalled();
    },
  );
});
