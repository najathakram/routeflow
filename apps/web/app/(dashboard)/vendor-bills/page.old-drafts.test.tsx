import * as React from "react";
import { allPermissionGroups } from "@routeflow/types";
import { act, fireEvent, renderWithProviders, screen, waitFor } from "@/test-utils/render";
import { seedSession } from "@/test-utils/session";
import { StaffAccessPages } from "../_components/staff-access/StaffAccessPages";
import ExpensesPage from "./page";

/**
 * W-3665: the bills list names draft bills older than a week. The fake server filters like `VendorBillsService.findAll`
 * (`dateTo` on the bill date to the end of that day; "needs mapping" overrides the status), so the number named and the
 * rows after "Show them" are both read from it.
 */
type Row = { id: string; status: string; billDate: string; supplierId?: string; mapped?: boolean };
type Params = Record<string, string | number | boolean | undefined>;
let mockRows: Row[] = [];
let mockZone: string | null = "America/Chicago";
let mockCount: "answers" | "waits" | "fails" = "answers";
let mockGroups: string[] = [];
const mockGet = jest.fn();
const mockDelete = jest.fn();

// Like Next 15: a `pushState` shows at once; on a slow connection `push` lands late, and a `replace` in between drops it.
const mockListeners = new Set<() => void>();
const mockTell = () => mockListeners.forEach((l) => l());
const mockGo = (url: string) => window.history.pushState(null, "", url);
let mockSlow = false;
let mockPending: ReturnType<typeof setTimeout> | undefined;
const mockPush = (url: string) => {
  if (!mockSlow) return mockGo(url);
  clearTimeout(mockPending);
  mockPending = setTimeout(() => mockGo(url), 1000);
};
const mockReplace = (url: string) => {
  clearTimeout(mockPending);
  window.history.replaceState(null, "", url);
  mockTell();
};
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: mockPush, replace: mockReplace }),
  usePathname: () => "/vendor-bills",
  useSearchParams: () => {
    const q = jest.requireActual<typeof React>("react").useSyncExternalStore(
      (l) => {
        mockListeners.add(l);
        window.addEventListener("popstate", l); // Back
        return () => {
          mockListeners.delete(l);
          window.removeEventListener("popstate", l);
        };
      },
      () => window.location.search,
    );
    return new URLSearchParams(q);
  },
}));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
jest.mock("@/lib/hooks/useBusinessColumns", () => ({
  useBusinessColumns: () => ({ show: () => true, loading: false, picker: null }),
}));
jest.mock("@/components/ScanInvoiceModal", () => ({ ScanInvoiceModal: () => null }));
jest.mock("@/lib/api-client", () => ({
  ...jest.requireActual("@/lib/api-client"),
  apiClient: {
    get: (...a: unknown[]) => mockGet(...a),
    delete: (...a: unknown[]) => mockDelete(...a),
  },
}));

const isCount = (p?: Params) => p?.limit === 1;
const answer = (p: Params) => {
  const rows = mockRows.filter(
    (r) =>
      (p.needsMapping ? r.status === "DRAFT" && !r.mapped : !p.status || r.status === p.status) &&
      (!p.dateFrom || r.billDate >= p.dateFrom) &&
      (!p.dateTo || r.billDate <= p.dateTo) &&
      (!p.supplierId || r.supplierId === p.supplierId) &&
      (!p.search || r.id.includes(String(p.search))),
  );
  const limit = Number(p.limit);
  const page = Number(p.page ?? 1);
  const data = rows.slice((page - 1) * limit, page * limit).map((r) => ({
    ...r,
    billNumber: `BILL-${r.id}`,
    supplier: { id: r.supplierId ?? "s1", name: "Acme Supply" },
    totalOwed: 10,
    totalPaid: 0,
    billDate: `${r.billDate}T00:00:00.000Z`,
    createdAt: `${r.billDate}T00:00:00.000Z`,
    items: [{ id: "i1", productId: r.mapped ? "p1" : null }],
  }));
  const totalPages = Math.ceil(rows.length / limit);
  const meta = { total: rows.length, page, limit, totalPages, needsMappingCount: 1 };
  return { data, meta };
};

const draft = (id: string, billDate: string, more: Partial<Row> = {}): Row => ({
  id,
  status: "DRAFT",
  billDate,
  mapped: true,
  ...more,
});
// It is 12-31 03:00 in UTC and still 12-30 in Chicago, so 12-22 is the newest day older than a week.
const NOW = new Date("2026-12-31T03:00:00.000Z");
const EIGHT = "2026-12-22";
const SEVEN = "2026-12-23";
const many = (n: number) => Array.from({ length: n }, (_, i) => draft(`d${i}`, EIGHT));

beforeEach(() => {
  jest.useFakeTimers({ now: NOW, advanceTimers: true });
  mockRows = [];
  mockZone = "America/Chicago";
  mockCount = "answers";
  mockGroups = [...allPermissionGroups()];
  mockSlow = false;
  window.history.replaceState({}, "", "/vendor-bills");
  const pushState = window.history.pushState.bind(window.history);
  jest.spyOn(window.history, "pushState").mockImplementation((...a) => {
    pushState(...a);
    mockTell();
  });
  window.confirm = () => true;
  mockDelete.mockReset().mockImplementation((_url: string, o: { data: { ids: string[] } }) => {
    mockRows = mockRows.filter((r) => !o.data.ids.includes(r.id));
    return Promise.resolve({ data: { deleted: o.data.ids.length, skipped: [] } });
  });
  mockGet.mockReset().mockImplementation((url: string, o?: { params?: Params }) => {
    if (url === "/settings") return Promise.resolve({ data: { timezone: mockZone } });
    if (url === "/users/me/permissions") return Promise.resolve({ data: { groups: mockGroups } });
    if (url !== "/vendor-bills") return Promise.resolve({ data: {} });
    if (isCount(o?.params) && mockCount === "waits") return new Promise(() => {});
    if (isCount(o?.params) && mockCount === "fails") return Promise.reject(new Error("down"));
    return Promise.resolve({ data: answer(o!.params!) });
  });
  seedSession("TENANT_ADMIN");
});
afterEach(() => {
  seedSession(null);
  jest.restoreAllMocks();
  clearTimeout(mockPending);
  jest.useRealTimers();
});

const open = (limited = false) =>
  renderWithProviders(
    <StaffAccessPages limited={limited}>
      <ExpensesPage />
    </StaffAccessPages>,
  );
const line = () => screen.queryByText(/older than a week/)?.textContent ?? null;
const countReads = () => mockGet.mock.calls.filter(([, o]) => isCount(o?.params));
/** The bill numbers in the table (the phone cards draw them a second time). */
const listed = () =>
  Array.from(
    new Set(screen.queryAllByText(/^BILL-/).map((el) => el.firstChild?.textContent)),
  ).sort();
/** Lets the settings, count and list reads all answer. */
const settle = () => act(() => jest.advanceTimersByTimeAsync(50));

type Case = {
  name: string;
  rows?: Row[];
  want: string | null;
  reads: number;
  before?: () => void;
  limited?: boolean;
};
const CASES: Case[] = [
  { name: "no drafts", rows: [], want: null, reads: 1 },
  { name: "1 old draft", rows: many(1), want: "1 draft older than a week", reads: 1 },
  { name: "2 old drafts", want: "2 drafts older than a week", reads: 1 },
  { name: "more than a page", rows: many(45), want: "45 drafts older than a week", reads: 1 },
  { name: "7 days ago is not old", rows: [draft("a", SEVEN)], want: null, reads: 1 },
  { name: "a future date is not old", rows: [draft("a", "2027-01-15")], want: null, reads: 1 },
  {
    name: "an old bill already received is not a draft",
    rows: [draft("a", EIGHT, { status: "RECEIVED" })],
    want: null,
    reads: 1,
  },
  {
    name: "office staff",
    before: () => seedSession("OPERATOR"),
    want: "2 drafts older than a week",
    reads: 1,
  },
  {
    name: "office staff who may not see bills",
    before: () => {
      seedSession("OPERATOR");
      mockGroups = mockGroups.filter((g) => g !== "FINANCE");
    },
    want: null,
    reads: 0,
  },
  { name: "limited staff", limited: true, want: null, reads: 0 },
  { name: "customer", before: () => seedSession("CUSTOMER"), want: null, reads: 0 },
  { name: "driver", before: () => seedSession("DRIVER"), want: null, reads: 0 },
  {
    name: "a supplier and a search set: still every old draft",
    before: () => mockGo("/vendor-bills?supplier=s9&search=zzz"),
    want: "2 drafts older than a week",
    reads: 1,
  },
  {
    name: "another tab",
    before: () => mockGo("/vendor-bills?tab=pos"),
    want: null,
    reads: 0,
  },
  { name: "count loading", before: () => (mockCount = "waits"), want: null, reads: 1 },
  { name: "count failed", before: () => (mockCount = "fails"), want: null, reads: 1 },
  { name: "business day unknown", before: () => (mockZone = null), want: null, reads: 0 },
];

describe("W-3665 bills list: drafts older than a week", () => {
  it.each(CASES)("$name", async ({ rows = many(2), want, reads, before, limited }) => {
    mockRows = rows;
    before?.();
    open(limited);
    await settle();
    expect({ line: line(), reads: countReads().length }).toEqual({ line: want, reads });
  });

  it("Show them clears every other filter, lists exactly the number named, and clearing brings the line back", async () => {
    mockRows = [
      draft("old1", EIGHT, { supplierId: "s1" }),
      draft("old2", "2026-11-02", { supplierId: "s2", mapped: false }),
      draft("new", SEVEN),
      draft("paid", EIGHT, { status: "PAID" }),
    ];
    mockGo("/vendor-bills?supplier=s1&search=zzz&page=3");
    open();
    await settle();
    fireEvent.click(screen.getByText("bills awaiting item mapping"));
    fireEvent.change(screen.getByLabelText("Status"), { target: { value: "PAID" } });
    fireEvent.change(screen.getByLabelText("From"), { target: { value: "2026-12-01" } });
    fireEvent.change(screen.getByLabelText("To"), { target: { value: "2026-12-02" } });
    await settle();
    expect(line()).toBe("2 drafts older than a week");
    // A word still being typed must not come back on top of the drafts.
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "zzz9" } });
    fireEvent.click(screen.getByRole("button", { name: "Show them" }));
    expect(window.location.search).toBe(""); // one step, not a second one after the search box's delay
    await act(() => jest.advanceTimersByTimeAsync(400)); // the search box's 300 ms
    await settle();
    expect(window.location.search).toBe("");
    expect(screen.getByRole("searchbox")).toHaveValue("");
    expect(screen.getByLabelText("Status")).toHaveValue("DRAFT");
    expect(screen.getByLabelText("From")).toHaveValue("");
    expect(screen.getByLabelText("To")).toHaveValue(EIGHT);
    expect({ line: line(), listed: listed() }).toEqual({
      line: null,
      listed: ["BILL-old1", "BILL-old2"],
    });

    fireEvent.click(screen.getByTitle("Clear dates"));
    await settle();
    expect(line()).toBe("2 drafts older than a week");
  });

  it("page 2 of one supplier on a slow connection: Show them lists the number named, Back brings the supplier back", async () => {
    const paid = Array.from({ length: 25 }, (_, i) =>
      draft(`p${i}`, EIGHT, { status: "PAID", supplierId: "s1" }),
    );
    const old1 = draft("old1", EIGHT, { supplierId: "s1" });
    mockRows = [...paid, old1, draft("old2", EIGHT, { supplierId: "s2" })];
    mockGo("/vendor-bills?supplier=s1&page=2");
    open();
    await settle();
    expect(line()).toBe("2 drafts older than a week");
    mockSlow = true;
    fireEvent.click(screen.getByRole("button", { name: "Show them" }));
    await act(() => jest.advanceTimersByTimeAsync(1500));
    const chip = () => screen.queryByRole("button", { name: "Remove supplier filter" });
    expect({ listed: listed(), url: window.location.search, chip: chip() }).toEqual({
      listed: ["BILL-old1", "BILL-old2"],
      url: "",
      chip: null,
    });

    act(() => window.history.back());
    await act(() => jest.advanceTimersByTimeAsync(1500));
    expect(chip()).toBeInTheDocument();
    expect(listed()).toEqual(["BILL-old1"]);
  });

  // jsdom has no layout: this pins the classes that hold the height; the pixels are measured in a browser.
  it.each([
    ["waits", 2, ""],
    ["answers", 2, "2 drafts older than a weekShow them"],
    ["answers", 0, ""],
    ["fails", 2, ""],
  ] as const)("the rows stay put: count %s, %i old", async (count, n, want) => {
    mockRows = [...many(n), draft("new", SEVEN)];
    mockCount = count;
    open();
    await settle();
    const row = screen.getByRole("group", { name: "Old drafts" });
    // `space-y-5` on the parent puts 20 px above the row and above the list; these two take both away.
    expect(row.parentElement).toHaveClass("space-y-5");
    expect(row).toHaveClass("min-h-[44px]", "md:min-h-7", "!mt-0", "!-mb-5");
    expect(row).not.toHaveClass("flex-wrap");
    expect(row.textContent).toBe(want);
    const first = screen.getAllByText(/^BILL-/)[0];
    expect(row.compareDocumentPosition(first)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  });

  it("after Show them the row stays and has the focus, without a scroll", async () => {
    mockRows = many(2);
    open();
    await settle();
    const row = screen.getByRole("group", { name: "Old drafts" });
    const focus = jest.spyOn(row, "focus");
    const show = screen.getByRole("button", { name: "Show them" });
    show.focus();
    fireEvent.click(show);
    await settle();
    expect(line()).toBeNull();
    expect(row).toHaveFocus();
    expect(focus).toHaveBeenCalledWith({ preventScroll: true });
  });

  it("a draft deleted from the list lowers the number", async () => {
    mockRows = many(2);
    open();
    await settle();
    expect(line()).toBe("2 drafts older than a week");
    fireEvent.click(screen.getAllByRole("checkbox", { name: /BILL-d0/ })[0]);
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(line()).toBe("1 draft older than a week"));
  });
});
