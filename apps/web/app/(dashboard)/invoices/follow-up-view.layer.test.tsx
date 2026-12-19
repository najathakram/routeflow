import * as React from "react";
import { renderWithProviders, screen, fireEvent, within } from "@/test-utils/render";
import userEvent from "@testing-library/user-event";
import { seedSession } from "@/test-utils/session";
import { ReadOnlyGateProvider } from "@/lib/read-only-gate";
import { FollowUpView, FOLLOW_UP_BATCH_KEY } from "./follow-up-view";

/**
 * P-30 / SA-1264 PR-1: the Follow up view on the Invoices list. Three lenses over the list API (Due soon, Overdue, To
 * collect), a daily batch of 10 sent as `limit` with a 5/10/20/50 chooser kept per user on this device, the owed amount
 * read from the server's `balanceDue` with `pendingAmount` beside it (never total minus paid here), and Record payment
 * for ONE customer's invoices only (F-R4).
 */
const mockUseInvoices = jest.fn();
const mockToast = jest.fn();
const mockSendReminder = jest.fn();
const mockReplace = jest.fn();
let mockQuery = "";
let mockLoading = false;
let mockRows: unknown[] = [];
let mockTotal = 0;
const modalProps = jest.fn();
const mockUseWorklist = jest.fn();
const mockRecord = jest.fn();
const mockClearPromise = jest.fn();
const mockOpenDispute = jest.fn();
const mockResolveDispute = jest.fn();
const mockSetCollector = jest.fn();
const mockAnswer = jest.fn((_body: unknown, opts?: { onSuccess?: () => void }) =>
  opts?.onSuccess?.(),
);
const mockBring = jest.fn().mockResolvedValue({ broughtBack: true });
let mockDeniedGroups: string[] = [];
let mockWorklist: { rows: unknown[]; batch: number; hasMore: boolean } = {
  rows: [],
  batch: 10,
  hasMore: false,
};
let mockAdvances: unknown[] = [];
let mockDrafts: unknown[] = [];
const mockUsePayments = jest.fn();

jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: mockReplace }),
  usePathname: () => "/invoices",
  useSearchParams: () => new URLSearchParams(mockQuery),
}));
jest.mock("@/lib/api/invoices", () => ({
  ...jest.requireActual("@/lib/api/invoices"),
  useInvoices: (...args: unknown[]) => {
    mockUseInvoices(...args);
    return {
      data: { data: mockRows, meta: { total: mockTotal, page: 1, limit: 10, totalPages: 1 } },
      isLoading: mockLoading,
      isError: false,
    };
  },
  useInvoicePayments: (...args: unknown[]) => {
    mockUsePayments(...args);
    return { data: { data: mockDrafts, meta: { total: mockDrafts.length } }, isLoading: false };
  },
  useSendInvoiceReminder: () => ({ mutate: mockSendReminder, isPending: false }),
}));
jest.mock("@/lib/api/follow-up", () => ({
  useFollowUpWorklist: (...args: unknown[]) => {
    mockUseWorklist(...args);
    return { data: mockWorklist, isLoading: mockLoading };
  },
  useRecordPromise: () => ({ mutate: mockRecord, isPending: false }),
  useClearPromise: () => ({ mutate: mockClearPromise, isPending: false }),
  useOpenDispute: () => ({ mutate: mockOpenDispute, isPending: false }),
  useResolveDispute: () => ({ mutate: mockResolveDispute, isPending: false }),
  useSetCollector: () => ({ mutate: mockSetCollector, isPending: false }),
  useFollowUpAnswer: () => ({ mutate: mockAnswer, isPending: false }),
  useBringBack: () => ({ mutateAsync: mockBring }),
  // W-1493 PR-2: the real hook, so the POST body, the double-click guard and the refresh are what runs.
  useLogContact: jest.requireActual("@/lib/api/follow-up").useLogContact,
  useContactHistory: jest.requireActual("@/lib/api/follow-up").useContactHistory,
}));
jest.mock("@/lib/api/my-permissions", () => ({
  ...jest.requireActual("@/lib/api/my-permissions"),
  useDeniedGroups: () => mockDeniedGroups,
}));
jest.mock("@/lib/api/users", () => ({
  ...jest.requireActual("@/lib/api/users"),
  useAllUsers: () => ({
    data: [
      { id: "s1", username: "pat", role: "OPERATOR", status: "ACTIVE" },
      { id: "s2", username: "lee", role: "TENANT_ADMIN", status: "ACTIVE" },
      { id: "s3", username: "old", role: "OPERATOR", status: "INACTIVE" },
      { id: "d1", username: "dan", role: "DRIVER", status: "ACTIVE" },
    ],
  }),
}));
jest.mock("@/lib/api/customers", () => ({
  ...jest.requireActual("@/lib/api/customers"),
  useCustomerAdvanceHistory: () => ({ data: mockAdvances, isLoading: false }),
}));
jest.mock("@/lib/tenant-timezone", () => ({
  ...jest.requireActual("@/lib/tenant-timezone"),
  useTenantToday: () => "2026-12-05",
  useTenantTimeZone: () => "UTC",
}));
jest.mock("@/components/CustomerRecordPaymentModal", () => ({
  CustomerRecordPaymentModal: (props: unknown) => {
    modalProps(props);
    return <div role="dialog">Record payment dialog</div>;
  },
}));
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: mockToast }),
}));

const wl = (id: string, customerId: string, extra: Record<string, unknown> = {}) => ({
  invoiceId: id,
  invoiceNumber: `INV-${id}`,
  customerId,
  customerName: `Customer ${customerId}`,
  dueDate: "2026-11-25",
  balanceDue: 60,
  pendingAmount: 0,
  daysOverdue: 10,
  promise: null,
  dispute: null,
  ...extra,
});

beforeEach(() => {
  mockToast.mockClear();
  mockAnswer.mockClear();
  localStorage.clear();
  seedSession("OPERATOR");
  mockQuery = "";
  mockLoading = false;
  mockWorklist = { rows: [wl("a", "c1")], batch: 10, hasMore: false };
  mockRows = [];
  mockTotal = 0;
  mockDeniedGroups = [];
  mockAdvances = [];
  mockDrafts = [];
});
afterEach(() => seedSession(null));

/**
 * W-2355 round 2: the loading state and the Answer menu / sheet layers. jsdom has no layout, so these tests do NOT
 * prove the menu or sheet is on screen at 390, 768 or 1440 px: that is a browser check. They prove the loading
 * skeleton, closing on outside tap and Escape, focus handoff to the sheet, and that write gating is unchanged.
 */
describe("FollowUpView loading", () => {
  it("shows a skeleton list while loading and the empty message only after", () => {
    mockLoading = true;
    mockWorklist = { rows: [], batch: 10, hasMore: false };
    const { rerender } = renderWithProviders(<FollowUpView onExit={jest.fn()} />);
    expect(screen.getByRole("list", { name: "Loading follow up" })).toBeTruthy();
    expect(screen.getAllByTestId("follow-up-skeleton-row")).toHaveLength(5);
    expect(screen.queryByText("Nothing to follow up here.")).toBeNull();
    expect(screen.queryByRole("columnheader", { name: "Customer" })).toBeNull();
    mockLoading = false;
    rerender(<FollowUpView onExit={jest.fn()} />);
    expect(screen.queryByRole("list", { name: "Loading follow up" })).toBeNull();
    expect(screen.getByText("Nothing to follow up here.")).toBeTruthy();
  });
});

describe("FollowUpView Answer menu closing and focus", () => {
  const answerButton = () => screen.getAllByRole("button", { name: "Answer for INV-a" })[0];

  it("Escape closes the menu and puts focus back on the Answer button", async () => {
    const user = userEvent.setup();
    renderWithProviders(<FollowUpView onExit={jest.fn()} />);
    await user.click(answerButton());
    expect(screen.getByRole("menu")).toBeTruthy();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(answerButton());
  });

  it("a tap outside closes the menu; a tap inside it does not", async () => {
    const user = userEvent.setup();
    renderWithProviders(<FollowUpView onExit={jest.fn()} />);
    await user.click(answerButton());
    fireEvent.pointerDown(screen.getByRole("menu"));
    expect(screen.getByRole("menu")).toBeTruthy();
    await user.click(document.body);
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it.each([
    ["Review later", "Review this again on"],
    ["Not received", "Check again on"],
  ])(
    "opening the %s sheet from the menu keeps it open with focus inside it",
    async (name, title) => {
      const user = userEvent.setup();
      renderWithProviders(<FollowUpView onExit={jest.fn()} />);
      await user.click(answerButton());
      await user.click(screen.getByRole("menuitem", { name }));
      expect(screen.queryByRole("menu")).toBeNull();
      const sheet = screen.getByRole("dialog");
      expect(within(sheet).getByText(new RegExp(title))).toBeTruthy();
      expect(sheet.contains(document.activeElement)).toBe(true);
      // The sheet stays open after a tick (nothing steals focus or closes it).
      await new Promise((r) => setTimeout(r, 50));
      expect(screen.getByRole("dialog")).toBe(sheet);
      expect(sheet.contains(document.activeElement)).toBe(true);
      await user.click(within(sheet).getByRole("button", { name: "Cancel" }));
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(document.activeElement).toBe(answerButton());
    },
  );
});

describe("FollowUpView Answer menu write gating", () => {
  it("while read-only the write items are disabled and Already recorded still works", async () => {
    const user = userEvent.setup();
    renderWithProviders(
      <ReadOnlyGateProvider view={{ status: "READ_ONLY" } as never}>
        <FollowUpView onExit={jest.fn()} />
      </ReadOnlyGateProvider>,
    );
    await user.click(screen.getAllByRole("button", { name: "Answer for INV-a" })[0]);
    const enabled = (n: string) =>
      (screen.getByRole("menuitem", { name: n }) as HTMLButtonElement).disabled === false;
    for (const n of ["Received", "Partially received", "Not received", "Review later"]) {
      expect(enabled(n)).toBe(false);
    }
    expect(enabled("Already recorded")).toBe(true);
    expect(screen.getAllByRole("menuitem")).toHaveLength(5);
  });
});
