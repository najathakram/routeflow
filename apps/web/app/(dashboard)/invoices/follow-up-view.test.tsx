import * as React from "react";
import fs from "node:fs";
import path from "node:path";
import { renderWithProviders, screen, fireEvent, within, cleanup } from "@/test-utils/render";
import { act, waitFor } from "@testing-library/react";
import { seedSession } from "@/test-utils/session";
import { ReadOnlyGateProvider } from "@/lib/read-only-gate";
import { readOnlyRefusalCopy } from "@/lib/read-only-refusal";
import { API_ERROR_CODES } from "@routeflow/types";
import { apiClient } from "@/lib/api-client";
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
      isLoading: false,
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
    return { data: mockWorklist, isLoading: false };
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
  // W-1493 PR-4: the real fresh read, so the GET params and the fallback are what runs.
  useFreshLastContact: jest.requireActual("@/lib/api/follow-up").useFreshLastContact,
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

const row = (id: string, customerId: string, extra: Record<string, unknown> = {}) => ({
  id,
  invoiceNumber: `INV-${id}`,
  status: "SENT",
  total: 100,
  balanceDue: 100,
  pendingAmount: 0,
  dueDate: "2026-11-23T00:00:00.000Z",
  createdAt: "2026-10-01T00:00:00.000Z",
  customer: { id: customerId, businessName: `Customer ${customerId}` },
  ...extra,
});
const lastParams = () => mockUseInvoices.mock.calls.at(-1)?.[0];

beforeEach(() => {
  mockUseInvoices.mockClear();
  mockToast.mockClear();
  modalProps.mockClear();
  localStorage.clear();
  seedSession("OPERATOR");
  mockQuery = "";
  mockRows = [];
  mockTotal = 0;
  mockUseWorklist.mockClear();
  mockRecord.mockClear();
  mockClearPromise.mockClear();
  mockWorklist = { rows: [], batch: 10, hasMore: false };
  mockAdvances = [];
  mockDrafts = [];
  mockUsePayments.mockClear();
  mockDeniedGroups = [];
  mockAnswer.mockClear();
  mockBring.mockClear();
});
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
afterEach(() => seedSession(null));

describe("FollowUpView lenses", () => {
  it.each([
    ["due-soon", { dueWithinDays: 7 }],
    ["to-collect", { toCollect: true }],
  ])("the %s lens asks the list API for %j, oldest due first", (lens, expected) => {
    mockQuery = `lens=${lens}`;
    renderWithProviders(<FollowUpView onExit={jest.fn()} />);
    expect(lastParams()).toEqual(
      expect.objectContaining({ ...expected, sortBy: "dueDate", sortOrder: "asc", page: 1 }),
    );
  });

  it("the overdue lens reads the worklist, not the list API (its rows are in chase order)", () => {
    mockWorklist = { rows: [wl("a", "c1")], batch: 10, hasMore: false };
    renderWithProviders(<FollowUpView onExit={jest.fn()} />);
    expect(screen.getAllByText("INV-a").length).toBeGreaterThan(0);
  });

  it("tapping a lens writes it to the URL", () => {
    renderWithProviders(<FollowUpView onExit={jest.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Due soon" }));
    expect(mockReplace).toHaveBeenCalledWith(expect.stringContaining("lens=due-soon"), {
      scroll: false,
    });
  });
});

describe("FollowUpView daily batch (per-device, as on master)", () => {
  it("defaults to 10 and sends it as the worklist limit: Today's 10 · Show all", () => {
    mockWorklist = { rows: [wl("a", "c1")], batch: 99, hasMore: true };
    renderWithProviders(<FollowUpView onExit={jest.fn()} />);
    expect(mockUseWorklist).toHaveBeenLastCalledWith({ limit: 10 }, true);
    expect(screen.getByText("Today's 10")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Show all" })).toBeTruthy();
  });

  it("the chooser offers 5, 10, 20 and 50 and keeps the pick per user on this device", () => {
    renderWithProviders(<FollowUpView onExit={jest.fn()} />);
    const chooser = screen.getByRole("combobox", { name: "Daily batch" }) as HTMLSelectElement;
    expect(Array.from(chooser.options).map((o) => o.value)).toEqual(["5", "10", "20", "50"]);
    fireEvent.change(chooser, { target: { value: "20" } });
    expect(mockUseWorklist).toHaveBeenLastCalledWith({ limit: 20 }, true);
    expect(localStorage.getItem(`${FOLLOW_UP_BATCH_KEY}.user-operator`)).toBe("20");
  });

  it("reads a kept pick back, and ignores a value outside 5/10/20/50", () => {
    localStorage.setItem(`${FOLLOW_UP_BATCH_KEY}.user-operator`, "50");
    renderWithProviders(<FollowUpView onExit={jest.fn()} />);
    expect(mockUseWorklist).toHaveBeenLastCalledWith({ limit: 50 }, true);
    localStorage.setItem(`${FOLLOW_UP_BATCH_KEY}.user-operator`, "7");
    renderWithProviders(<FollowUpView onExit={jest.fn()} />);
    expect(mockUseWorklist).toHaveBeenLastCalledWith({ limit: 10 }, true);
  });

  it("other lenses size their list from the chosen batch", () => {
    mockQuery = "lens=due-soon";
    localStorage.setItem(`${FOLLOW_UP_BATCH_KEY}.user-operator`, "5");
    renderWithProviders(<FollowUpView onExit={jest.fn()} />);
    expect(lastParams().limit).toBe(5);
  });

  it("Show all pages the worklist 50 at a time", () => {
    mockWorklist = { rows: [wl("a", "c1")], batch: 10, hasMore: true };
    renderWithProviders(<FollowUpView onExit={jest.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Show all" }));
    expect(mockUseWorklist).toHaveBeenLastCalledWith({ limit: 50, offset: 0 }, true);
    fireEvent.click(screen.getByRole("button", { name: "Next 50" }));
    expect(mockUseWorklist).toHaveBeenLastCalledWith({ limit: 50, offset: 50 }, true);
  });
});

describe("FollowUpView counts on the list lenses", () => {
  it("Due soon reads 'Today's 10' with 'Show all (12)', then 'All 12'", () => {
    mockQuery = "lens=due-soon";
    mockRows = [row("a", "c1")];
    mockTotal = 12;
    renderWithProviders(<FollowUpView onExit={jest.fn()} />);
    expect(screen.getByText("Today's 10")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Show all (12)" }));
    expect(screen.getByText("All 12")).toBeTruthy();
    expect(lastParams().limit).toBe(1000);
  });

  it("To collect shows the same count", () => {
    mockQuery = "lens=to-collect";
    mockRows = [row("a", "c1")];
    mockTotal = 7;
    renderWithProviders(<FollowUpView onExit={jest.fn()} />);
    expect(screen.getByRole("button", { name: "Show all (7)" })).toBeTruthy();
  });
});

describe("FollowUpView pending hint on the Overdue lens", () => {
  it("shows $25.50 pending beside the balance, from the worklist row", () => {
    mockWorklist = { rows: [wl("a", "c1", { pendingAmount: 25.5 })], batch: 10, hasMore: false };
    renderWithProviders(<FollowUpView onExit={jest.fn()} />);
    const r = screen.getByRole("row", { name: /INV-a/ });
    expect(within(r).getByText("$60.00")).toBeTruthy();
    expect(within(r).getByText("$25.50 pending")).toBeTruthy();
  });
});

describe("FollowUpView promise to pay (W-1983)", () => {
  const missed = { amount: 40, date: "2026-12-04", missed: true };
  const open = (id = "a") => {
    renderWithProviders(<FollowUpView onExit={jest.fn()} />);
    const r = screen.getByRole("row", { name: new RegExp(`INV-${id}`) });
    fireEvent.click(within(r).getByRole("button", { name: `Promise to pay for INV-${id}` }));
    return r;
  };

  it("shows the missed promise on the row with a way to clear it", () => {
    mockWorklist = { rows: [wl("a", "c1", { promise: missed })], batch: 10, hasMore: false };
    renderWithProviders(<FollowUpView onExit={jest.fn()} />);
    const r = screen.getByRole("row", { name: /INV-a/ });
    expect(within(r).getByText("Promise missed: $40.00 for Dec 4, 2026")).toBeTruthy();
    fireEvent.click(within(r).getByRole("button", { name: "Clear promise for INV-a" }));
    expect(mockClearPromise).toHaveBeenCalledWith("a", expect.anything());
  });

  it("opens with Amount focused, saves the body, and Cancel closes", () => {
    mockWorklist = { rows: [wl("a", "c1")], batch: 10, hasMore: false };
    const r = open();
    const toggle = within(r).getByRole("button", { name: "Promise to pay for INV-a" });
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(document.activeElement).toBe(within(r).getByLabelText("Amount"));
    const date = within(r).getByLabelText("Pays by") as HTMLInputElement;
    expect(date.min).toBe("2026-12-05");
    expect(date.max).toBe("2027-12-05");
    fireEvent.change(within(r).getByLabelText("Amount"), { target: { value: "25.5" } });
    fireEvent.change(date, { target: { value: "2026-12-20" } });
    fireEvent.click(within(r).getByRole("button", { name: "Save promise" }));
    expect(mockRecord).toHaveBeenCalledWith(
      { invoiceId: "a", amount: 25.5, date: "2026-12-20" },
      expect.anything(),
    );
    fireEvent.click(within(r).getByRole("button", { name: "Cancel" }));
    expect(within(r).queryByRole("button", { name: "Save promise" })).toBeNull();
  });

  it("a past day is refused at the field in plain words, nothing is sent", () => {
    mockWorklist = { rows: [wl("a", "c1")], batch: 10, hasMore: false };
    const r = open();
    const field = within(r).getByLabelText("Pays by");
    fireEvent.change(field, { target: { value: "2026-12-01" } });
    fireEvent.submit(within(r).getByRole("button", { name: "Save promise" }).closest("form")!);
    expect(within(r).getByRole("alert").textContent).toBe("Pick today or a later day.");
    expect(field.getAttribute("aria-describedby")).toBe(within(r).getByRole("alert").id);
    expect(mockRecord).not.toHaveBeenCalled();
  });

  it("warns, but does not refuse, an amount above what is owed", () => {
    mockWorklist = { rows: [wl("a", "c1")], batch: 10, hasMore: false };
    const r = open();
    fireEvent.change(within(r).getByLabelText("Amount"), { target: { value: "6000" } });
    expect(within(r).getByText("More than the $60.00 owed.")).toBeTruthy();
  });

  it("the Promised lens lists live promises from the worklist, with Change and Clear", () => {
    mockQuery = "lens=promised";
    mockWorklist = {
      rows: [wl("a", "c1", { promise: { amount: 40, date: "2026-12-10", missed: false } })],
      batch: 10,
      hasMore: false,
    };
    renderWithProviders(<FollowUpView onExit={jest.fn()} />);
    expect(mockUseWorklist).toHaveBeenLastCalledWith({ limit: 10, promised: true }, true);
    const r = screen.getByRole("row", { name: /INV-a/ });
    expect(within(r).getByText("Promised $40.00 for Dec 10, 2026")).toBeTruthy();
    expect(within(r).getByRole("button", { name: "Clear promise for INV-a" })).toBeTruthy();
    expect(within(r).getByRole("button", { name: "Promise to pay for INV-a" }).textContent).toBe(
      "Change",
    );
  });
});

describe("FollowUpView Later lens and Checked line (W-2355)", () => {
  it("the Later lens lists snoozed rows with Back on and Bring back now", async () => {
    mockQuery = "lens=later";
    mockWorklist = {
      rows: [wl("a", "c1", { snooze: { backOn: "2026-12-22" } })],
      batch: 10,
      hasMore: false,
    };
    renderWithProviders(<FollowUpView onExit={jest.fn()} />);
    expect(mockUseWorklist).toHaveBeenLastCalledWith({ limit: 10, snoozed: true }, true);
    const r = screen.getByRole("row", { name: /INV-a/ });
    expect(within(r).getByText(/^Back on /)).toBeTruthy();
    fireEvent.click(within(r).getByRole("button", { name: "Bring back INV-a now" }));
    expect(mockBring).toHaveBeenCalledWith("a");
    expect(within(r).queryByRole("button", { name: "Answer for INV-a" })).toBeNull();
  });

  it("Checked line names day, person and answer", () => {
    mockWorklist = {
      rows: [
        wl("a", "c1", {
          lastReview: { on: "2026-12-12", kind: "ANSWER", outcome: "NOT_RECEIVED", by: "Sam" },
        }),
        wl("b", "c1", {
          backToday: true,
          lastReview: { on: "2026-12-01", kind: "CONTACT", outcome: null, by: "Sam" },
        }),
        wl("c", "c1"),
      ],
      batch: 10,
      hasMore: false,
    };
    renderWithProviders(<FollowUpView onExit={jest.fn()} />);
    const table = screen.getByRole("table");
    expect(within(table).getByText("Checked 12 Dec by Sam · Not received")).toBeTruthy();
    expect(within(table).getByText("Back for review")).toBeTruthy();
    expect(within(table).getAllByText(/^Checked /)).toHaveLength(1);
    expect(within(table).queryByText(/Back today|Back since/)).toBeNull();
  });
});

describe("FollowUpView disputes (W-1984)", () => {
  const dispute = { reason: "Short shipped", openedAt: "2026-12-01T10:00:00.000Z", by: "pat" };

  it("Dispute on an Overdue row asks for a reason and sends it", () => {
    mockWorklist = { rows: [wl("a", "c1")], batch: 10, hasMore: false };
    renderWithProviders(<FollowUpView onExit={jest.fn()} />);
    const r = screen.getByRole("row", { name: /INV-a/ });
    fireEvent.click(within(r).getByRole("button", { name: "Dispute INV-a" }));
    expect(within(r).getByRole("button", { name: "Save dispute" }).hasAttribute("disabled")).toBe(
      true,
    );
    fireEvent.change(within(r).getByLabelText("Reason"), { target: { value: " Short shipped " } });
    fireEvent.click(within(r).getByRole("button", { name: "Save dispute" }));
    expect(mockOpenDispute).toHaveBeenCalledWith(
      { invoiceId: "a", reason: "Short shipped" },
      expect.anything(),
    );
  });

  it("a long reason is capped at a fixed width so the table does not widen", () => {
    mockQuery = "lens=disputed";
    mockWorklist = {
      rows: [wl("a", "c1", { dispute: { ...dispute, reason: "x".repeat(100) } })],
      batch: 10,
      hasMore: false,
    };
    renderWithProviders(<FollowUpView onExit={jest.fn()} />);
    const line = within(screen.getByRole("row", { name: /INV-a/ })).getByText(/^Disputed: x+/);
    expect(line.className).toContain("max-w-[16rem]");
    expect(line.className).toContain("truncate");
    expect(line.getAttribute("title")).toContain("x".repeat(100));
  });

  it("the Disputed lens says so when it is empty", () => {
    mockQuery = "lens=disputed";
    renderWithProviders(<FollowUpView onExit={jest.fn()} />);
    expect(screen.getByText("No open disputes.")).toBeTruthy();
  });

  it("the To collect lens shows a disputed invoice's line and offers no reminder for it", () => {
    mockQuery = "lens=to-collect";
    mockRows = [row("a", "c1", { dispute }), row("b", "c1")];
    renderWithProviders(<FollowUpView onExit={jest.fn()} />);
    const a = screen.getByRole("row", { name: /INV-a/ });
    expect(within(a).getByText("Disputed: Short shipped (pat, Dec 1, 2026)")).toBeTruthy();
    expect(within(a).queryByRole("button", { name: /Send reminder/ })).toBeNull();
    const b = screen.getByRole("row", { name: /INV-b/ });
    expect(within(b).getByRole("button", { name: /Send reminder/ })).toBeTruthy();
  });

  it("Resolve says so plainly when it was already resolved", () => {
    mockQuery = "lens=disputed";
    mockWorklist = { rows: [wl("a", "c1", { dispute })], batch: 10, hasMore: false };
    mockResolveDispute.mockImplementation((_v, opts) => opts.onSuccess({ resolved: false }));
    renderWithProviders(<FollowUpView onExit={jest.fn()} />);
    const r = screen.getByRole("row", { name: /INV-a/ });
    fireEvent.click(within(r).getByRole("button", { name: "Resolve dispute for INV-a" }));
    fireEvent.change(within(r).getByLabelText("Resolution note"), { target: { value: "ok" } });
    fireEvent.click(within(r).getByRole("button", { name: "Save resolution" }));
    expect(mockToast).toHaveBeenCalledWith({
      title: "This dispute was already resolved. Nothing changed.",
    });
    mockResolveDispute.mockReset();
  });

  it("the Disputed lens asks for disputed rows, shows the line and Resolve, and no reminder or chase", () => {
    mockQuery = "lens=disputed";
    mockWorklist = { rows: [wl("a", "c1", { dispute })], batch: 10, hasMore: false };
    renderWithProviders(<FollowUpView onExit={jest.fn()} />);
    expect(mockUseWorklist).toHaveBeenLastCalledWith({ limit: 10, disputed: true }, true);
    const r = screen.getByRole("row", { name: /INV-a/ });
    expect(within(r).getByText("Disputed: Short shipped (pat, Dec 1, 2026)")).toBeTruthy();
    expect(within(r).queryByRole("button", { name: /Send reminder/ })).toBeNull();
    expect(within(r).queryByRole("button", { name: "Dispute INV-a" })).toBeNull();
    fireEvent.click(within(r).getByRole("button", { name: "Resolve dispute for INV-a" }));
    fireEvent.change(within(r).getByLabelText("Resolution note"), {
      target: { value: "Credit sent" },
    });
    fireEvent.click(within(r).getByRole("button", { name: "Save resolution" }));
    expect(mockResolveDispute).toHaveBeenCalledWith(
      { invoiceId: "a", note: "Credit sent" },
      expect.anything(),
    );
  });
});

describe("FollowUpView overdue days (B1681)", () => {
  it("reads the one overdue label from the server's days: Overdue by 10 days", () => {
    mockWorklist = {
      rows: [wl("a", "c1"), wl("b", "c1", { daysOverdue: 1 })],
      batch: 10,
      hasMore: false,
    };
    renderWithProviders(<FollowUpView onExit={jest.fn()} />);
    const table = screen.getByRole("table");
    expect(within(table).getByText("Overdue by 10 days")).toBeTruthy();
    expect(within(table).getByText("Overdue by 1 day")).toBeTruthy();
  });
});

describe("FollowUpView Answer menu (W-1490 PR-A2)", () => {
  const open = (id: string) => {
    renderWithProviders(<FollowUpView onExit={jest.fn()} />);
    fireEvent.click(screen.getAllByRole("button", { name: `Answer for INV-${id}` })[0]);
  };

  // W-2355: supersedes "offers the three money answers" (Not received was asserted absent until it was built).
  it("offers the five answers in order", () => {
    mockWorklist = { rows: [wl("a", "c1")], batch: 10, hasMore: false };
    open("a");
    expect(screen.getAllByRole("menuitem").map((m) => m.textContent)).toEqual([
      "Received",
      "Partially received",
      "Not received",
      "Already recorded",
      "Review later",
    ]);
  });

  it("Review later posts backOn for Tomorrow and hides the row", () => {
    mockWorklist = { rows: [wl("a", "c1")], batch: 10, hasMore: false };
    open("a");
    fireEvent.click(screen.getByRole("menuitem", { name: "Review later" }));
    expect(screen.getByText(/Review this again on/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Hide until then" }));
    expect(mockAnswer).toHaveBeenCalledWith(
      { invoiceId: "a", outcome: "REVIEW_LATER", backOn: "2026-12-06" },
      expect.anything(),
    );
    expect(mockToast).toHaveBeenCalledWith(
      expect.objectContaining({
        title: expect.stringContaining("Hidden until"),
        action: expect.objectContaining({ label: "Undo" }),
      }),
    );
  });

  it("Undo brings the row back", async () => {
    mockWorklist = { rows: [wl("a", "c1")], batch: 10, hasMore: false };
    open("a");
    fireEvent.click(screen.getByRole("menuitem", { name: "Review later" }));
    fireEvent.click(screen.getByRole("button", { name: "Hide until then" }));
    await act(async () => mockToast.mock.calls.at(-1)?.[0].action.onClick());
    expect(mockBring).toHaveBeenCalledWith("a");
  });

  it("Not received offers No date first", () => {
    mockWorklist = { rows: [wl("a", "c1")], batch: 10, hasMore: false };
    open("a");
    fireEvent.click(screen.getByRole("menuitem", { name: "Not received" }));
    expect(screen.getByText(/Check again on/)).toBeTruthy();
    expect(screen.getAllByRole("radio")[0].parentElement?.textContent).toBe(
      "No date, keep it on the list",
    );
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(mockAnswer).toHaveBeenCalledWith(
      { invoiceId: "a", outcome: "NOT_RECEIVED" },
      expect.anything(),
    );
  });

  it("Received opens the payment window focused on that invoice", () => {
    mockWorklist = { rows: [wl("a", "c1")], batch: 10, hasMore: false };
    open("a");
    fireEvent.click(screen.getByRole("menuitem", { name: "Received" }));
    expect(modalProps).toHaveBeenLastCalledWith(
      expect.objectContaining({ customerId: "c1", focusInvoiceId: "a" }),
    );
  });

  it("Partially received opens the same window", () => {
    mockWorklist = { rows: [wl("a", "c1")], batch: 10, hasMore: false };
    open("a");
    fireEvent.click(screen.getByRole("menuitem", { name: "Partially received" }));
    expect(modalProps).toHaveBeenLastCalledWith(expect.objectContaining({ focusInvoiceId: "a" }));
  });

  const advance = (n: number, day: string) => ({
    id: `p${n}`,
    amount: 10 + n,
    method: "CASH",
    createdAt: `2026-11-${day}T00:00:00.000Z`,
    available: true,
    unavailableReason: null,
  });
  const draft = (n: number, day: string) => ({
    id: `d${n}`,
    amount: 40 + n,
    method: "CHECK",
    createdAt: `2026-11-${day}T00:00:00.000Z`,
    paidAt: `2026-11-${day}T00:00:00.000Z`,
    invoice: { id: "x", invoiceNumber: `INV-D${n}`, customerId: "c1" },
  });

  it("Already recorded shows the customer's DRAFT payment and advance in their own groups", () => {
    mockWorklist = { rows: [wl("a", "c1")], batch: 10, hasMore: false };
    mockAdvances = [advance(1, "20")];
    mockDrafts = [draft(1, "21")];
    open("a");
    fireEvent.click(screen.getByRole("menuitem", { name: "Already recorded" }));
    const panel = screen.getByRole("dialog", { name: /Payments on file/ });
    expect(mockUsePayments).toHaveBeenLastCalledWith({
      customerId: "c1",
      status: "DRAFT",
      limit: 20,
    });
    expect(within(panel).getByText("Payments not yet confirmed")).toBeTruthy();
    expect(within(panel).getByText("Advances")).toBeTruthy();
    expect(within(panel).getAllByRole("listitem")).toHaveLength(2);
    expect(modalProps).not.toHaveBeenCalled();
  });

  it("W-2539: Already recorded names the method in words, never the stored code", () => {
    mockWorklist = { rows: [wl("a", "c1")], batch: 10, hasMore: false };
    mockAdvances = [{ ...advance(1, "20"), method: "CREDIT_CARD" }];
    mockDrafts = [{ ...draft(1, "21"), method: "LEGACY_CODE" }, draft(2, "22")];
    open("a");
    fireEvent.click(screen.getByRole("menuitem", { name: "Already recorded" }));
    const panel = screen.getByRole("dialog", { name: /Payments on file/ });
    expect(panel).toHaveTextContent("INV-D2 · Check");
    expect(panel).toHaveTextContent("INV-D1 · Payment");
    expect(panel).toHaveTextContent("Credit card");
    expect(panel).not.toHaveTextContent(/CHECK|CREDIT_CARD|LEGACY_CODE/);
  });

  it("caps the combined list at 20 and counts both: 25 rows show the latest 20 of 25", () => {
    mockWorklist = { rows: [wl("a", "c1")], batch: 10, hasMore: false };
    mockAdvances = Array.from({ length: 15 }, (_, n) => advance(n, "10"));
    mockDrafts = Array.from({ length: 10 }, (_, n) => draft(n, "15"));
    open("a");
    fireEvent.click(screen.getByRole("menuitem", { name: "Already recorded" }));
    const panel = screen.getByRole("dialog", { name: /Payments on file/ });
    expect(within(panel).getAllByRole("listitem")).toHaveLength(20);
    expect(within(panel).getByText("Showing the latest 20 of 25.")).toBeTruthy();
  });
});

describe("FollowUpView money", () => {
  it("F-P4: owed is the server balance (60.00) with 60.00 pending beside it", () => {
    mockQuery = "lens=to-collect";
    mockRows = [row("a", "c1", { total: 100, balanceDue: 60, pendingAmount: 60 })];
    renderWithProviders(<FollowUpView onExit={jest.fn()} />);
    const r = screen.getByRole("row", { name: /INV-a/ });
    expect(within(r).getByText("$60.00")).toBeTruthy();
    expect(within(r).getByText("$60.00 pending")).toBeTruthy();
  });

  it("F-P8: 100.00 with 33.33 paid reads the server's 66.67 and shows no pending", () => {
    mockQuery = "lens=to-collect";
    mockRows = [row("a", "c1", { total: 100, balanceDue: 66.67, pendingAmount: 0 })];
    renderWithProviders(<FollowUpView onExit={jest.fn()} />);
    const r = screen.getByRole("row", { name: /INV-a/ });
    expect(within(r).getByText("$66.67")).toBeTruthy();
    expect(within(r).queryByText(/pending/)).toBeNull();
  });
});

describe("FollowUpView Record payment (F-R4)", () => {
  const pick = (id: string) =>
    fireEvent.click(screen.getByRole("checkbox", { name: `Select INV-${id}` }));

  it("refuses a second customer's invoice with 'Select one customer's invoices.'", () => {
    mockQuery = "lens=to-collect";
    mockRows = [row("a", "c1"), row("b", "c2")];
    renderWithProviders(<FollowUpView onExit={jest.fn()} />);
    pick("a");
    pick("b");
    expect(mockToast).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Select one customer's invoices." }),
    );
    expect(
      (screen.getByRole("checkbox", { name: "Select INV-b" }) as HTMLInputElement).checked,
    ).toBe(false);
  });

  it("one customer's three invoices open ONE payment dialog for those three", () => {
    mockQuery = "lens=to-collect";
    mockRows = [row("a", "c1"), row("b", "c1"), row("c", "c1"), row("d", "c2")];
    renderWithProviders(<FollowUpView onExit={jest.fn()} />);
    pick("a");
    pick("b");
    pick("c");
    fireEvent.click(screen.getByRole("button", { name: "Record payment" }));
    expect(modalProps).toHaveBeenLastCalledWith(
      expect.objectContaining({ customerId: "c1", invoiceIds: ["a", "b", "c"] }),
    );
  });

  it("a read-only tenant gets Record payment disabled even with invoices ticked", () => {
    mockQuery = "lens=to-collect";
    mockRows = [row("a", "c1")];
    renderWithProviders(
      <ReadOnlyGateProvider view={{ status: "READ_ONLY" } as never}>
        <FollowUpView onExit={jest.fn()} />
      </ReadOnlyGateProvider>,
    );
    pick("a");
    const button = screen.getByRole("button", { name: "Record payment" }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    fireEvent.click(button);
    expect(modalProps).not.toHaveBeenCalled();
  });
});

describe("FollowUpView phone reach (W-2355)", () => {
  const open = () => {
    mockWorklist = { rows: [wl("a", "c1")], batch: 10, hasMore: false };
    renderWithProviders(<FollowUpView onExit={jest.fn()} />);
    fireEvent.click(screen.getAllByRole("button", { name: "Answer for INV-a" })[0]);
  };

  it("the filter row wraps at every width, never scrolls sideways, and holds all six filters", () => {
    renderWithProviders(<FollowUpView onExit={jest.fn()} />);
    const row = screen.getByRole("button", { name: "Disputed" }).parentElement as HTMLElement;
    expect(row.className).toContain("flex-wrap");
    expect(row.className).not.toMatch(/overflow-x|sm:flex-wrap/);
    expect(
      within(row)
        .getAllByRole("button")
        .map((b) => b.textContent),
    ).toEqual(["Due soon", "Overdue", "To collect", "Promised", "Later", "Disputed"]);
  });

  it("the open Answer menu sits on the popover layer, above the parked-drafts pill", () => {
    open();
    expect(screen.getByRole("menu").className).toContain("z-[300]");
  });

  it.each(["Review later", "Not received"])("the %s sheet sits on the dialog layer", (name) => {
    open();
    fireEvent.click(screen.getByRole("menuitem", { name }));
    expect(screen.getByRole("dialog").className).toContain("z-[300]");
  });
});

describe("FollowUpView collector (W-1985)", () => {
  it("the filter lists All, Mine, Unassigned and eligible staff only, and writes the URL", () => {
    renderWithProviders(<FollowUpView onExit={jest.fn()} />);
    const filter = screen.getByLabelText("Collector:") as HTMLSelectElement;
    expect([...filter.options].map((o) => o.text)).toEqual([
      "All collectors",
      "Mine",
      "Unassigned",
      "pat",
      "lee",
    ]);
    fireEvent.change(filter, { target: { value: "me" } });
    expect(mockReplace).toHaveBeenLastCalledWith(
      expect.stringContaining("collector=me"),
      expect.anything(),
    );
  });

  it("collector=me in the URL asks the worklist for me; All sends nothing", () => {
    mockQuery = "collector=me";
    renderWithProviders(<FollowUpView onExit={jest.fn()} />);
    expect(mockUseWorklist).toHaveBeenLastCalledWith({ limit: 10, collector: "me" }, true);
  });

  it("the list lenses send it too", () => {
    mockQuery = "lens=to-collect&collector=unassigned";
    renderWithProviders(<FollowUpView onExit={jest.fn()} />);
    expect(lastParams()).toEqual(
      expect.objectContaining({ toCollect: true, collector: "unassigned" }),
    );
  });

  it("each row shows its collector; picking another or Unassigned writes it", () => {
    mockWorklist = {
      rows: [wl("a", "c1", { collectorUserId: "s1" }), wl("b", "c2")],
      batch: 10,
      hasMore: false,
    };
    renderWithProviders(<FollowUpView onExit={jest.fn()} />);
    const [first] = screen.getAllByLabelText("Collector for Customer c1") as HTMLSelectElement[];
    expect(first.value).toBe("s1");
    fireEvent.change(first, { target: { value: "s2" } });
    expect(mockSetCollector.mock.calls.at(-1)?.[0]).toEqual({
      customerId: "c1",
      collectorUserId: "s2",
    });
    fireEvent.change(first, { target: { value: "" } });
    expect(mockSetCollector.mock.calls.at(-1)?.[0]).toEqual({
      customerId: "c1",
      collectorUserId: null,
    });
    expect(
      (screen.getAllByLabelText("Collector for Customer c2")[0] as HTMLSelectElement).value,
    ).toBe("");
  });

  it("the row picker offers eligible staff only (no driver, no inactive) and a toast confirms a change", () => {
    mockWorklist = { rows: [wl("a", "c1")], batch: 10, hasMore: false };
    renderWithProviders(<FollowUpView onExit={jest.fn()} />);
    const sel = screen.getAllByLabelText("Collector for Customer c1")[0] as HTMLSelectElement;
    expect([...sel.options].map((o) => o.text)).toEqual(["Unassigned", "pat", "lee"]);
    fireEvent.change(sel, { target: { value: "s2" } });
    mockSetCollector.mock.calls.at(-1)?.[1].onSuccess();
    expect(mockToast).toHaveBeenLastCalledWith({
      title: "Collector set to lee.",
      variant: "success",
    });
    fireEvent.change(sel, { target: { value: "" } });
    mockSetCollector.mock.calls.at(-1)?.[1].onSuccess();
    expect(mockToast).toHaveBeenLastCalledWith({ title: "Collector removed.", variant: "success" });
  });

  it("a lost race (409) shows the screen sentence, not the generic conflict text", () => {
    mockWorklist = { rows: [wl("a", "c1")], batch: 10, hasMore: false };
    renderWithProviders(<FollowUpView onExit={jest.fn()} />);
    fireEvent.change(screen.getAllByLabelText("Collector for Customer c1")[0], {
      target: { value: "s2" },
    });
    mockSetCollector.mock.calls
      .at(-1)?.[1]
      .onError(Object.assign(new Error("x"), { response: { status: 409, data: {} } }));
    expect(mockToast).toHaveBeenLastCalledWith({
      title: "Someone else just changed this collector. The list is updated: pick again.",
      variant: "error",
    });
  });

  it("a collector no longer on the staff list reads Former staff", () => {
    mockWorklist = {
      rows: [wl("a", "c1", { collectorUserId: "gone" })],
      batch: 10,
      hasMore: false,
    };
    renderWithProviders(<FollowUpView onExit={jest.fn()} />);
    const sel = screen.getAllByLabelText("Collector for Customer c1")[0] as HTMLSelectElement;
    expect(sel.selectedOptions[0].text).toBe("Former staff");
  });

  it("a deactivated collector stays shown with (inactive)", () => {
    mockWorklist = { rows: [wl("a", "c1", { collectorUserId: "s3" })], batch: 10, hasMore: false };
    renderWithProviders(<FollowUpView onExit={jest.fn()} />);
    const sel = screen.getAllByLabelText("Collector for Customer c1")[0] as HTMLSelectElement;
    expect(sel.selectedOptions[0].text).toBe("old (inactive)");
  });

  describe("W-1986 duplicate outreach warning", () => {
    // The clock reads 2026-12-05 09:00Z, which is the mocked tenant day.
    const at = (iso: string) => `${iso}Z`;
    beforeEach(() => {
      jest.spyOn(Date, "now").mockReturnValue(Date.parse("2026-12-05T09:00:00Z"));
    });
    afterEach(() => jest.restoreAllMocks());
    const sendBtn = () =>
      within(screen.getByRole("row", { name: /INV-a/ })).getByRole("button", {
        name: "Send reminder for INV-a",
      });
    // The fresh read answers with the same contact the list carries (the "read fails" fallback is its own test below).
    const open = async (lastContact: unknown, fresh: unknown = lastContact) => {
      mockSendReminder.mockClear();
      jest
        .spyOn(apiClient, "get")
        .mockResolvedValue({ data: { rows: [], hasMore: false, lastContact: fresh } });
      mockWorklist = { rows: [wl("a", "c1", { lastContact })], batch: 10, hasMore: false };
      renderWithProviders(<FollowUpView onExit={jest.fn()} />);
      fireEvent.click(sendBtn());
      await act(async () => {});
    };
    const line = () => screen.queryByRole("alert")?.textContent ?? null;

    it("inside 3 days names who, when and the channel, and Contact anyway sends once", async () => {
      await open({ at: at("2026-12-03T08:00:00"), by: "pat", byId: "s9", channel: "EMAIL" });
      expect(screen.getByText("pat contacted this customer 2 days ago (email).")).toBeTruthy();
      expect(mockSendReminder).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("button", { name: "Contact anyway for INV-a" }));
      expect(mockSendReminder).toHaveBeenCalledTimes(1);
    });

    it("focus goes to Cancel when the warning opens; Cancel sends nothing and returns focus to Send reminder", async () => {
      await open({ at: at("2026-12-05T02:00:00"), by: "pat", byId: "s9", channel: "CALL" });
      const cancel = screen.getByRole("button", { name: "Cancel reminder for INV-a" });
      expect(document.activeElement).toBe(cancel);
      fireEvent.click(cancel);
      expect(mockSendReminder).not.toHaveBeenCalled();
      expect(screen.queryByText(/contacted this customer/)).toBeNull();
      expect(document.activeElement).toBe(sendBtn());
    });

    it("Escape acts as Cancel and returns focus to Send reminder", async () => {
      await open({ at: at("2026-12-05T02:00:00"), by: "pat", byId: "s9", channel: "CALL" });
      fireEvent.keyDown(screen.getByRole("button", { name: "Cancel reminder for INV-a" }), {
        key: "Escape",
      });
      expect(mockSendReminder).not.toHaveBeenCalled();
      expect(screen.queryByText(/contacted this customer/)).toBeNull();
      expect(document.activeElement).toBe(sendBtn());
    });

    it("the words count tenant calendar days: 17:00 yesterday seen at 09:00 is 1 day ago, not today", async () => {
      await open({ at: at("2026-12-04T17:00:00"), by: "pat", byId: "s9", channel: "EMAIL" });
      expect(line()).toBe("pat contacted this customer 1 day ago (email).");
    });

    it("the same day reads today, with a non-email channel", async () => {
      await open({ at: at("2026-12-05T02:00:00"), by: "pat", byId: "s9", channel: "SMS" });
      expect(line()).toBe("pat contacted this customer today (text).");
    });

    it("your own contact reads You", async () => {
      await open({
        at: at("2026-12-05T02:00:00"),
        by: "operator1",
        byId: "user-operator",
        channel: "VISIT",
      });
      expect(line()).toBe("You contacted this customer today (visit).");
    });

    it("your own email contact today on another invoice of this customer sends at once and shows no confirm (W-1493)", async () => {
      await open({
        at: at("2026-12-05T02:00:00"),
        by: "operator1",
        byId: "user-operator",
        invoiceId: "inv-other",
        channel: "EMAIL",
      });
      expect(mockSendReminder).toHaveBeenCalledTimes(1);
      expect(line()).toBeNull();
    });

    it.each([
      ["the same invoice", { byId: "user-operator", channel: "EMAIL", invoiceId: "a" }],
      [
        "a statement email (no invoice)",
        { byId: "user-operator", channel: "EMAIL", invoiceId: null },
      ],
      ["your own call", { byId: "user-operator", channel: "CALL", invoiceId: "inv-other" }],
      ["someone else's email", { byId: "s9", channel: "EMAIL", invoiceId: "inv-other" }],
    ])("%s today still asks first (W-1493)", async (_name, c) => {
      await open({ at: at("2026-12-05T02:00:00"), by: "pat", ...c });
      expect(mockSendReminder).not.toHaveBeenCalled();
      expect(line()).toMatch(/contacted this customer today/);
    });

    it("your own email from yesterday still asks first (W-1493)", async () => {
      await open({
        at: at("2026-12-04T17:00:00"),
        by: "operator1",
        byId: "user-operator",
        channel: "EMAIL",
      });
      expect(mockSendReminder).not.toHaveBeenCalled();
      expect(line()).toBe("You contacted this customer 1 day ago (email).");
    });

    it("a contact whose user is gone reads Former staff", async () => {
      await open({ at: at("2026-12-05T02:00:00"), by: null, byId: "s-gone", channel: "EMAIL" });
      expect(line()).toBe("Former staff contacted this customer today (email).");
    });

    it("a contact with no sender (sent inside a support session) reads RouteFlow support", async () => {
      await open({ at: at("2026-12-05T02:00:00"), by: null, byId: null, channel: "EMAIL" });
      expect(line()).toBe("RouteFlow support contacted this customer today (email).");
    });

    it("a contact with no channel names none", async () => {
      await open({ at: at("2026-12-05T02:00:00"), by: "pat", byId: "s9", channel: null });
      expect(line()).toBe("pat contacted this customer today.");
    });

    it("Send reminder re-reads the last contact: a colleague's contact logged after the list loaded opens the warning", async () => {
      // The list was loaded with no contact; the fresh read finds pat's call from an hour ago.
      await open(null, { at: at("2026-12-05T08:00:00"), by: "pat", byId: "s9", channel: "EMAIL" });
      expect(apiClient.get).toHaveBeenCalledWith("/collections/contacts", {
        params: { customerId: "c1", limit: 1 },
      });
      expect(mockSendReminder).not.toHaveBeenCalled();
      expect(line()).toBe("pat contacted this customer today (email).");
    });

    it("a double click reads and sends once", async () => {
      mockSendReminder.mockClear();
      const get = jest
        .spyOn(apiClient, "get")
        .mockResolvedValue({ data: { rows: [], hasMore: false, lastContact: null } });
      mockWorklist = { rows: [wl("a", "c1")], batch: 10, hasMore: false };
      renderWithProviders(<FollowUpView onExit={jest.fn()} />);
      fireEvent.click(sendBtn());
      fireEvent.click(sendBtn());
      await act(async () => {});
      expect(get.mock.calls.filter((c) => c[0] === "/collections/contacts")).toHaveLength(1);
      expect(mockSendReminder).toHaveBeenCalledTimes(1);
    });

    it("Send reminder shows busy while the fresh read runs", async () => {
      jest.spyOn(apiClient, "get").mockReturnValue(new Promise(() => {}));
      mockWorklist = { rows: [wl("a", "c1")], batch: 10, hasMore: false };
      renderWithProviders(<FollowUpView onExit={jest.fn()} />);
      fireEvent.click(sendBtn());
      await act(async () => {});
      expect(sendBtn()).toBeDisabled();
    });

    it("a failed fresh read decides from the loaded contact, never blocks silently", async () => {
      mockSendReminder.mockClear();
      jest.spyOn(apiClient, "get").mockRejectedValue(new Error("offline"));
      mockWorklist = {
        rows: [
          wl("a", "c1", {
            lastContact: { at: at("2026-12-05T08:00:00"), by: "pat", byId: "s9", channel: "CALL" },
          }),
        ],
        batch: 10,
        hasMore: false,
      };
      renderWithProviders(<FollowUpView onExit={jest.fn()} />);
      fireEvent.click(sendBtn());
      await act(async () => {});
      expect(line()).toBe("pat contacted this customer today (call).");
      expect(mockSendReminder).not.toHaveBeenCalled();
    });

    it("the warning surfaces are Follow up Send reminder, Log contact and the statement sheet; the invoice page and mobile have none", () => {
      // L-305: enumerate by search and pin the list; a new surface is a decision, not an accident.
      const root = path.resolve(__dirname, "../../../../..");
      const found: string[] = [];
      const walk = (dir: string) => {
        for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
          if (["node_modules", ".next", "dist", "coverage", ".expo"].includes(e.name)) continue;
          const p = path.join(dir, e.name);
          if (e.isDirectory()) walk(p);
          else if (/.tsx?$/.test(e.name) && !/.test.tsx?$/.test(e.name)) {
            if (/recentContactLine|useRecentContactCtx/.test(fs.readFileSync(p, "utf8")))
              found.push(path.relative(root, p).split(path.sep).join("/"));
          }
        }
      };
      walk(path.join(root, "apps/web"));
      walk(path.join(root, "apps/mobile"));
      expect(found.sort()).toEqual([
        "apps/web/app/(dashboard)/invoices/follow-up-log-contact.tsx",
        "apps/web/app/(dashboard)/invoices/follow-up-view.tsx",
        "apps/web/components/account-statement/StatementEmailButton.tsx",
        "apps/web/lib/recent-contact.ts",
      ]);
    });

    it("72 hours or more, or never contacted, sends at once with no warning", async () => {
      await open({ at: at("2026-12-02T08:00:00"), by: "pat", byId: "s9", channel: "EMAIL" });
      expect(mockSendReminder).toHaveBeenCalledTimes(1);
      expect(screen.queryByText(/contacted this customer/)).toBeNull();
      cleanup();
      await open(null);
      expect(mockSendReminder).toHaveBeenCalledTimes(1);
    });
  });
});

describe("FollowUpView Last contact (W-1493 PR-5)", () => {
  beforeEach(() => {
    jest.spyOn(Date, "now").mockReturnValue(Date.parse("2026-12-05T09:00:00Z"));
  });
  afterEach(() => jest.restoreAllMocks());
  const show = (lastContact: unknown) => {
    mockWorklist = { rows: [wl("a", "c1", { lastContact })], batch: 10, hasMore: false };
    renderWithProviders(<FollowUpView onExit={jest.fn()} />);
  };

  it("a row with a contact shows Last contact: pat, 2 days ago (email) and it opens History", async () => {
    const get = jest.spyOn(apiClient, "get").mockResolvedValue({
      data: { rows: [], hasMore: false },
    });
    show({ at: "2026-12-03T08:00:00Z", by: "pat", byId: "s9", channel: "EMAIL" });
    const toggle = screen.getAllByRole("button", {
      name: "Last contact: pat, 2 days ago (email)",
    })[0];
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(await screen.findByText("Nothing logged yet.")).toBeInTheDocument();
    expect(get).toHaveBeenCalledWith("/collections/contacts", {
      params: { customerId: "c1", limit: 25, offset: 0 },
    });
  });

  it("without FINANCE a row with a contact shows no Last contact line and reads nothing", () => {
    mockDeniedGroups = ["FINANCE"];
    const get = jest
      .spyOn(apiClient, "get")
      .mockResolvedValue({ data: { rows: [], hasMore: false } });
    show({ at: "2026-12-03T08:00:00Z", by: "pat", byId: "s9", channel: "EMAIL" });
    expect(screen.queryByText(/Last contact/)).toBeNull();
    expect(get.mock.calls.filter((c) => c[0] === "/collections/contacts")).toHaveLength(0);
  });

  it("a row with no contact shows no line", () => {
    show(null);
    expect(screen.queryByText(/Last contact/)).toBeNull();
  });
});

describe("FollowUpView Log contact (W-1493 PR-2)", () => {
  const NOT_RECORDED = "It wasn't recorded as a contact. No need to send it again.";
  let post: jest.SpyInstance;
  beforeEach(() => {
    jest.spyOn(Date, "now").mockReturnValue(Date.parse("2026-12-05T09:00:00Z"));
    post = jest.spyOn(apiClient, "post").mockResolvedValue({ data: { id: "e1" } });
    mockWorklist = { rows: [wl("a", "c1")], batch: 10, hasMore: false };
  });
  afterEach(() => jest.restoreAllMocks());
  const inRow = () => within(screen.getByRole("row", { name: /INV-a/ }));
  const openForm = () => {
    const view = renderWithProviders(<FollowUpView onExit={jest.fn()} />);
    fireEvent.click(inRow().getByRole("button", { name: "Log contact for INV-a" }));
    return view;
  };
  const save = () => fireEvent.click(inRow().getByRole("button", { name: "Save contact" }));

  it("Log contact saves Call with No answer and a note once", async () => {
    const { queryClient } = openForm();
    const refresh = jest.spyOn(queryClient, "invalidateQueries");
    fireEvent.change(inRow().getByLabelText("Result (optional)"), {
      target: { value: "NO_ANSWER" },
    });
    fireEvent.change(inRow().getByLabelText("Note (optional)"), { target: { value: "Rings out" } });
    save();
    await waitFor(() => expect(mockToast).toHaveBeenCalled());
    expect(post).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledWith("/collections/contacts", {
      customerId: "c1",
      invoiceId: "a",
      channel: "CALL",
      outcome: "NO_ANSWER",
      note: "Rings out",
    });
    expect(mockToast).toHaveBeenCalledWith({ title: "Contact saved.", variant: "success" });
    expect(refresh).toHaveBeenCalledWith({ queryKey: ["collections", "follow-up"] });
    expect(inRow().queryByRole("button", { name: "Save contact" })).toBeNull();
  });

  it("Log contact double click posts once", async () => {
    post.mockReturnValue(new Promise(() => {})); // never settles: the first save stays pending
    openForm();
    save();
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    save();
    await act(async () => {});
    expect(post).toHaveBeenCalledTimes(1);
  });

  it("Log contact offers only No answer and Left a message as results", () => {
    openForm();
    const result = inRow().getByLabelText("Result (optional)") as HTMLSelectElement;
    expect(
      Array.from(result.options)
        .filter((o) => o.value)
        .map((o) => o.text),
    ).toEqual(["No answer", "Left a message"]);
    const how = inRow().getByLabelText("How") as HTMLSelectElement;
    expect(Array.from(how.options).map((o) => o.text)).toEqual(["Call", "Email", "Text", "Visit"]);
  });

  it("Log contact shows a recent contact as information with no confirm", async () => {
    mockWorklist = {
      rows: [
        wl("a", "c1", {
          lastContact: { at: "2026-12-05T02:00:00Z", by: "pat", byId: "s9", channel: "CALL" },
        }),
      ],
      batch: 10,
      hasMore: false,
    };
    openForm();
    expect(inRow().getByText("pat contacted this customer today (call).")).toBeTruthy();
    save();
    expect(screen.queryByRole("alert")).toBeNull();
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
  });

  it("a failed save says so and keeps the form open", async () => {
    post.mockRejectedValue(new Error("boom"));
    openForm();
    save();
    expect(await inRow().findByText("Couldn't save the contact. Try again.")).toBeTruthy();
    expect(inRow().getByRole("button", { name: "Save contact" })).toBeTruthy();
  });

  it("two saves in one tick post once", async () => {
    openForm();
    const form = inRow().getByRole("button", { name: "Save contact" }).closest("form")!;
    act(() => {
      // one batch: no render in between, so the pending state has not reached the component yet
      fireEvent.submit(form);
      fireEvent.submit(form);
    });
    await act(async () => {});
    expect(post).toHaveBeenCalledTimes(1);
  });

  it("a read-only workspace gets Log contact disabled", () => {
    renderWithProviders(
      <ReadOnlyGateProvider view={{ status: "READ_ONLY" } as never}>
        <FollowUpView onExit={jest.fn()} />
      </ReadOnlyGateProvider>,
    );
    const opener = inRow().getByRole("button", { name: "Log contact for INV-a" });
    expect((opener as HTMLButtonElement).disabled).toBe(true);
  });

  it("a read-only refusal says the read-only line, not Try again", async () => {
    post.mockRejectedValue({ response: { data: { code: API_ERROR_CODES.READ_ONLY } } });
    openForm();
    save();
    const line = await inRow().findByRole("alert");
    expect(line.textContent).toBe(readOnlyRefusalCopy());
    expect(inRow().queryByText(/Couldn't save the contact/)).toBeNull();
  });

  it("opening the form focuses How; Cancel and Escape close it and return focus to Log contact", () => {
    openForm();
    const opener = () => inRow().getByRole("button", { name: "Log contact for INV-a" });
    expect(document.activeElement).toBe(inRow().getByLabelText("How"));
    fireEvent.click(inRow().getByRole("button", { name: "Cancel" }));
    expect(inRow().queryByRole("button", { name: "Save contact" })).toBeNull();
    expect(document.activeElement).toBe(opener());
    fireEvent.click(opener());
    fireEvent.keyDown(inRow().getByLabelText("Note (optional)"), { key: "Escape" });
    expect(inRow().queryByRole("button", { name: "Save contact" })).toBeNull();
    expect(document.activeElement).toBe(opener());
  });

  it("a failed line does not come back when the form is reopened", async () => {
    post.mockRejectedValue(new Error("boom"));
    openForm();
    save();
    await inRow().findByText("Couldn't save the contact. Try again.");
    fireEvent.click(inRow().getByRole("button", { name: "Cancel" }));
    fireEvent.click(inRow().getByRole("button", { name: "Log contact for INV-a" }));
    expect(inRow().queryByText("Couldn't save the contact. Try again.")).toBeNull();
  });

  it("Send reminder and Log contact are hidden when FINANCE is denied (W-1351)", () => {
    mockDeniedGroups = ["FINANCE"];
    renderWithProviders(<FollowUpView onExit={jest.fn()} />);
    expect(screen.queryAllByRole("button", { name: /Send reminder for/ })).toHaveLength(0);
    expect(screen.queryAllByRole("button", { name: /Log contact for/ })).toHaveLength(0);
    expect(screen.getAllByRole("button", { name: "Answer for INV-a" }).length).toBeGreaterThan(0);
  });

  it("a reminder with contactLogFailed says it was sent and not recorded", async () => {
    jest
      .spyOn(apiClient, "get")
      .mockResolvedValue({ data: { rows: [], hasMore: false, lastContact: null } });
    renderWithProviders(<FollowUpView onExit={jest.fn()} />);
    mockSendReminder.mockClear();
    fireEvent.click(inRow().getByRole("button", { name: "Send reminder for INV-a" }));
    await act(async () => {});
    mockSendReminder.mock.calls[0][1].onSuccess({
      success: true,
      sentTo: "a@acme.test",
      contactLogFailed: true,
    });
    expect(mockToast).toHaveBeenCalledWith({
      title: "Reminder sent.",
      description: NOT_RECORDED,
      variant: "success",
    });
  });
});
