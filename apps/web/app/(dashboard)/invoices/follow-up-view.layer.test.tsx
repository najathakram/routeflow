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
let mockError = false;
const mockRefetch = jest.fn();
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
      isError: mockError,
      refetch: mockRefetch,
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
    return { data: mockWorklist, isLoading: mockLoading, isError: mockError, refetch: mockRefetch };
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
  mockError = false;
  mockRefetch.mockClear();
  mockWorklist = { rows: [wl("a", "c1")], batch: 10, hasMore: false };
  mockRows = [];
  mockTotal = 0;
  mockDeniedGroups = [];
  mockAdvances = [];
  mockDrafts = [];
});
afterEach(() => seedSession(null));

/**
 * W-2355 round 2: the loading state and the Answer menu / sheet layers. jsdom has no layout: the position tests mock rects and
 * sizes, so they prove the placement arithmetic of the shared popover, not the rendering (a browser still has to).
 * They also prove the loading skeleton, the error line, closing on outside tap and Escape, focus handoff to the sheet, and that write gating is unchanged.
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

describe("FollowUpView load error", () => {
  it.each([
    ["overdue (worklist)", ""],
    ["to collect (list)", "lens=to-collect"],
  ])("%s: shows an error line with Retry, not the empty message", async (_n, query) => {
    mockQuery = query;
    mockError = true;
    mockWorklist = { rows: [], batch: 10, hasMore: false };
    renderWithProviders(<FollowUpView onExit={jest.fn()} />);
    expect(screen.queryByText("Nothing to follow up here.")).toBeNull();
    expect(screen.getByText("Couldn't load the follow up list.")).toBeTruthy();
    await userEvent.setup().click(screen.getByRole("button", { name: "Retry" }));
    expect(mockRefetch).toHaveBeenCalledTimes(1);
  });

  it("keeps the rows when a background refetch fails", () => {
    mockError = true;
    renderWithProviders(<FollowUpView onExit={jest.fn()} />);
    expect(screen.getAllByText("INV-a").length).toBeGreaterThan(0);
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  });
});

describe("FollowUpView sheet from md up (shared popover) and on a phone", () => {
  const answer = () => screen.getAllByRole("button", { name: "Answer for INV-a" })[0];

  it("an outside tap leaves the sheet open with the typed note kept; Escape closes it and focuses Answer", async () => {
    const user = userEvent.setup();
    renderWithProviders(<FollowUpView onExit={jest.fn()} />);
    await user.click(answer());
    await user.click(screen.getByRole("menuitem", { name: "Review later" }));
    await user.type(screen.getByLabelText("Note"), "call back");
    await user.click(document.body);
    expect((screen.getByLabelText("Note") as HTMLTextAreaElement).value).toBe("call back");
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    expect(screen.getByRole("dialog", { name: "Review later · INV-a" })).toBeTruthy();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(answer());
  });

  it("on a phone the sheet is the one pinned dialog on the dialog layer", async () => {
    const mm = jest.fn().mockImplementation((q: string) => ({
      matches: q === "(max-width: 767px)",
      addEventListener: jest.fn(),
      removeEventListener: jest.fn(),
    }));
    Object.defineProperty(window, "matchMedia", { value: mm, configurable: true, writable: true });
    try {
      const user = userEvent.setup();
      renderWithProviders(<FollowUpView onExit={jest.fn()} />);
      await user.click(answer());
      await user.click(screen.getByRole("menuitem", { name: "Not received" }));
      const dialogs = screen.getAllByRole("dialog");
      expect(dialogs).toHaveLength(1);
      expect(dialogs[0].className).toContain("z-[200]");
      expect(dialogs[0].className).toContain("max-h-[calc(100dvh-1.5rem)]");
      expect(screen.getByRole("heading", { name: "Not received · INV-a" })).toBeTruthy();
    } finally {
      // @ts-expect-error jsdom has no matchMedia by default
      delete window.matchMedia;
    }
  });
});

describe("FollowUpView Answer menu and sheet placement (mocked rects)", () => {
  const set = (k: "innerWidth" | "innerHeight", v: number) =>
    Object.defineProperty(window, k, { value: v, configurable: true, writable: true });
  const w0 = window.innerWidth;
  const h0 = window.innerHeight;
  afterEach(() => {
    jest.restoreAllMocks();
    set("innerWidth", w0);
    set("innerHeight", h0);
  });
  const mockLayout = (
    vw: number,
    vh: number,
    a: { top: number; bottom: number; right: number },
    h: number,
  ) => {
    set("innerWidth", vw);
    set("innerHeight", vh);
    jest.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
      () =>
        ({
          ...a,
          left: a.right - 66,
          width: 66,
          height: a.bottom - a.top,
          x: 0,
          y: a.top,
        }) as DOMRect,
    );
    jest.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(h);
  };
  const box = (name: string) => screen.getByRole(name === "menu" ? "menu" : "dialog");

  it("390 wide, button right edge at 91: the menu's left edge is on screen and so is its right", async () => {
    mockLayout(390, 900, { top: 100, bottom: 130, right: 91 }, 250);
    renderWithProviders(<FollowUpView onExit={jest.fn()} />);
    await userEvent.setup().click(screen.getAllByRole("button", { name: "Answer for INV-a" })[0]);
    const left = parseFloat(box("menu").style.left);
    expect(left).toBeGreaterThanOrEqual(8);
    expect(left + 192).toBeLessThanOrEqual(390 - 8);
  });

  it.each([
    ["menu", 250],
    ["Review later", 420],
  ])(
    "last row near the bottom of a 900 px screen: the %s opens upward, fully on screen",
    async (what, h) => {
      mockLayout(1440, 900, { top: 850, bottom: 880, right: 700 }, h);
      renderWithProviders(<FollowUpView onExit={jest.fn()} />);
      const user = userEvent.setup();
      await user.click(screen.getAllByRole("button", { name: "Answer for INV-a" })[0]);
      if (what !== "menu") await user.click(screen.getByRole("menuitem", { name: what }));
      const top = parseFloat(box(what === "menu" ? "menu" : "dialog").style.top);
      expect(top).toBeGreaterThanOrEqual(8);
      expect(top + h).toBeLessThanOrEqual(900 - 8);
    },
  );
});
