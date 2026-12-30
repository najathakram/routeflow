import * as React from "react";
import { act, fireEvent, renderWithProviders, screen, waitFor } from "@/test-utils/render";
import { queryClientWithGlobalErrorToast, refusal } from "@/test-utils/global-error-toast";
import { API_ERROR_CODES } from "@routeflow/types";
import { genericToastCopy } from "@/lib/generic-toast-copy";
import ExpensesPage from "./page";

/**
 * 353: a refused action on the Other expenses list raised two messages, the page's and the app-wide one. One failure is one
 * message in the page's words, also when staff leave first. The REAL hooks and the REAL app-wide handler run here.
 */
const mockToast = jest.fn(); // the page's own message
const mockGlobalToast = jest.fn(); // the app-wide one
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: mockToast }),
}));
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  usePathname: () => "/vendor-bills",
  useSearchParams: () => new URLSearchParams("tab=other"),
}));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
jest.mock("@/components/ScanInvoiceModal", () => ({ ScanInvoiceModal: () => null }));

const mockSave = jest.fn();
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: (url: string) =>
      url.endsWith("/receipt") ? mockSave(url) : Promise.resolve({ data: {} }),
    post: (...a: unknown[]) => mockSave(...a),
    delete: (...a: unknown[]) => mockSave(...a),
  },
}));
jest.mock("@/lib/api/finance", () => ({
  ...jest.requireActual("@/lib/api/finance"),
  useExpenseCategories: () => ({ data: [] }),
  useExpenses: () => ({
    data: {
      data: [{ id: "e1", amount: 10, date: "2026-03-10", receiptKey: "k1" }],
      meta: { page: 1, limit: 25, total: 1, totalPages: 1 },
    },
    isLoading: false,
  }),
}));

const press = (name: string | RegExp) => fireEvent.click(screen.getByRole("button", { name }));
const ACTIONS: [string, string, (box: HTMLElement) => void][] = [
  [
    "Mark paid",
    "Failed to update expenses",
    () => {
      press("Select");
      fireEvent.click(screen.getAllByRole("checkbox")[1]);
      press("Mark paid");
    },
  ],
  [
    "Delete",
    "Failed to delete expense",
    (box) => {
      fireEvent.click(box.querySelector("tbody td:last-child button")!);
      press("Delete");
    },
  ],
  [
    "Replace receipt",
    "Failed to upload receipt",
    (box) => {
      press("Replace receipt");
      fireEvent.change(box.querySelector('input[type="file"]')!, {
        target: { files: [new File(["x"], "r.png", { type: "image/png" })] },
      });
    },
  ],
  ["View receipt", "Failed to fetch receipt URL", () => press("View receipt")],
  ["Remove receipt", "Failed to remove receipt", () => press("Remove receipt")],
  ["Extract items", "Extraction failed", () => press("Extract line items from receipt")],
];

describe("Other expenses: one refused action is one message (353)", () => {
  let refuse: (err: unknown) => void;
  beforeEach(() => {
    jest.clearAllMocks();
    mockSave.mockImplementation(() => new Promise((_ok, no) => (refuse = no)));
  });

  const show = () =>
    renderWithProviders(<ExpensesPage />, {
      queryClient: queryClientWithGlobalErrorToast(mockGlobalToast),
    });
  const titles = () =>
    [...mockGlobalToast.mock.calls, ...mockToast.mock.calls].map(([t]) => t.title as string);
  const sent = () => waitFor(() => expect(mockSave).toHaveBeenCalledTimes(1));

  it.each(ACTIONS)("%s: the page's words, once", async (_name, title, run) => {
    run(show().container);
    await sent();
    await act(async () => refuse(refusal(500, {})));
    expect(titles()).toEqual([title]);
    expect(mockToast.mock.calls[0][0].description).toBe(genericToastCopy(refusal(500, {})));
  });

  it.each([
    [
      "the monthly AI limit",
      refusal(403, { code: "AI_MONTHLY_CAP_REACHED", resetsAt: "2026-12-01T00:00:00.000Z" }),
      "AI scans are paused until December 1. You can still enter the bill by hand.",
    ],
    [
      "AI not available",
      refusal(503, { code: "AI_UNAVAILABLE", message: "RAW server sentence" }),
      "Scanning isn't available right now. You can still enter the bill by hand.",
    ],
    [
      "an unreadable receipt",
      refusal(400, { message: "RAW server sentence" }),
      "We couldn't read this page. Try a clearer photo.",
    ],
    [
      "offline",
      Object.assign(new Error("Network Error"), { code: "ERR_NETWORK", request: {} }),
      "We couldn't confirm whether this went through. Refresh and check before trying again.",
    ],
  ])("Extract items, %s: the true reason", async (_name, err, words) => {
    show();
    press("Extract line items from receipt");
    await sent();
    await act(async () => refuse(err));
    expect(mockToast.mock.calls.map(([t]) => t.description)).toEqual([words]);
    expect(mockGlobalToast).not.toHaveBeenCalled();
  });

  it.each(ACTIONS)(
    "%s: staff left the page first, still the same one message",
    async (_n, title, run) => {
      const { container, unmount } = show();
      run(container);
      await sent();
      unmount();
      await act(async () => refuse(refusal(500, {})));
      expect(titles()).toEqual([title]);
    },
  );

  it.each(ACTIONS)(
    "%s: a read-only workspace is told once, by the app-wide line",
    async (_n, _t, run) => {
      run(show().container);
      await sent();
      await act(async () => refuse(refusal(403, { code: API_ERROR_CODES.READ_ONLY })));
      expect(mockGlobalToast).toHaveBeenCalledTimes(1);
      expect(mockToast).not.toHaveBeenCalled();
    },
  );
});
