import * as React from "react";
import { act, fireEvent, renderWithProviders, screen, waitFor } from "@/test-utils/render";
import { seedSession } from "@/test-utils/session";
import { StaffAccessValue } from "@/lib/staff-access";
import InvoicesPage from "./page";

/**
 * W-3665: the list names drafts older than a week. The fake server below filters like the real one (status, `dateTo` on the
 * invoice date to the end of that day, search, customer, due date), so the number named and the rows after "Show them" are both read from it.
 */
type Row = { id: string; status: string; issueDate: string; customerId?: string };
let mockRows: Row[] = [];
let mockZone: string | null = "America/Chicago";
let mockCount: "answers" | "waits" | "fails" = "answers";
const mockGet = jest.fn();
const mockDelete = jest.fn();

let mockQuery = "";
const mockListeners = new Set<() => void>();
const goTo = (url: string) => {
  mockQuery = url.split("?")[1] ?? "";
  mockListeners.forEach((l) => l());
};
const mockReplace = jest.fn((url: string) => goTo(url));

jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: mockReplace }),
  usePathname: () => "/invoices",
  useSearchParams: () => {
    const q = jest.requireActual<typeof React>("react").useSyncExternalStore(
      (l) => {
        mockListeners.add(l);
        return () => mockListeners.delete(l);
      },
      () => mockQuery,
    );
    return new URLSearchParams(q);
  },
}));
jest.mock("@/lib/hooks/useBusinessColumns", () => ({
  useBusinessColumns: () => ({ show: () => true, loading: false, picker: null }),
}));
jest.mock("@/lib/api-client", () => ({
  ...jest.requireActual("@/lib/api-client"),
  apiClient: {
    get: (...a: unknown[]) => mockGet(...a),
    delete: (...a: unknown[]) => mockDelete(...a),
    patch: () => Promise.resolve({ data: {} }),
  },
}));

type Params = Record<string, string | number | undefined>;
const isCount = (p?: Params) => p?.limit === 1;
const answer = (p: Params) => {
  const rows = mockRows.filter(
    (r) =>
      (!p.status || r.status === p.status) &&
      (!p.dateTo || r.issueDate <= p.dateTo) &&
      (!p.dateFrom || r.issueDate >= p.dateFrom) &&
      (!p.customerId || r.customerId === p.customerId) &&
      (!p.search || r.id.includes(String(p.search))) &&
      !p.dueFrom &&
      !p.toCollect,
  );
  const limit = Number(p.limit);
  const data = rows.slice(0, limit).map((r) => ({
    ...r,
    invoiceNumber: `INV-${r.id}`,
    total: 10,
    balanceDue: 10,
    createdAt: `${r.issueDate}T00:00:00.000Z`,
    dueDate: "2027-02-01T00:00:00.000Z",
    customer: { id: "c1", businessName: "Acme Co" },
  }));
  return { data, meta: { total: rows.length, page: 1, limit, totalPages: 1 } };
};

const draft = (id: string, issueDate: string): Row => ({ id, status: "DRAFT", issueDate });
// It is 12-31 03:00 in UTC and still 12-30 in Chicago, so 12-22 is the newest day older than a week.
const NOW = new Date("2026-12-31T03:00:00.000Z");
const EIGHT = "2026-12-22";
const SEVEN = "2026-12-23";

beforeEach(() => {
  jest.useFakeTimers({ now: NOW, advanceTimers: true });
  mockRows = [];
  mockZone = "America/Chicago";
  mockCount = "answers";
  mockQuery = "";
  mockReplace.mockClear();
  mockDelete.mockReset().mockImplementation((url: string) => {
    mockRows = mockRows.filter((r) => !url.endsWith(`/${r.id}`));
    return Promise.resolve({ data: {} });
  });
  mockGet.mockReset().mockImplementation((url: string, o?: { params?: Params }) => {
    if (url === "/settings") return Promise.resolve({ data: { timezone: mockZone } });
    if (url !== "/invoices") return Promise.resolve({ data: {} });
    if (isCount(o?.params) && mockCount === "waits") return new Promise(() => {});
    if (isCount(o?.params) && mockCount === "fails") return Promise.reject(new Error("down"));
    return Promise.resolve({ data: answer(o!.params!) });
  });
  seedSession("TENANT_ADMIN");
});
afterEach(() => {
  seedSession(null);
  jest.useRealTimers();
});

const open = (limited = false) =>
  renderWithProviders(
    <StaffAccessValue value={{ limited, mayRecordPayments: false }}>
      <InvoicesPage />
    </StaffAccessValue>,
  );
const line = () => screen.queryByText(/older than a week/)?.textContent ?? null;
const countReads = () => mockGet.mock.calls.filter(([, o]) => isCount(o?.params));
const listed = () => screen.queryAllByRole("button", { name: /^View invoice/ }).length;
/** Lets the settings, count and list reads all answer. */
const settle = () => act(() => jest.advanceTimersByTimeAsync(50));

const many = (n: number) => Array.from({ length: n }, (_, i) => draft(`d${i}`, EIGHT));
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
    name: "an old invoice already sent is not a draft",
    rows: [{ id: "a", status: "SENT", issueDate: EIGHT }],
    want: null,
    reads: 1,
  },
  {
    name: "office staff",
    before: () => seedSession("OPERATOR"),
    want: "2 drafts older than a week",
    reads: 1,
  },
  { name: "limited staff", limited: true, want: null, reads: 0 },
  { name: "customer", before: () => seedSession("CUSTOMER"), want: null, reads: 0 },
  {
    name: "other filters set",
    before: () => (mockQuery = "status=PAID&search=zzz"),
    want: "2 drafts older than a week",
    reads: 1,
  },
  {
    name: "already on these drafts",
    before: () => (mockQuery = `status=DRAFT&dateTo=${EIGHT}`),
    want: null,
    reads: 0,
  },
  { name: "Follow up view", before: () => (mockQuery = "view=follow-up"), want: null, reads: 0 },
  { name: "count loading", before: () => (mockCount = "waits"), want: null, reads: 1 },
  { name: "count failed", before: () => (mockCount = "fails"), want: null, reads: 1 },
  { name: "business day unknown", before: () => (mockZone = null), want: null, reads: 0 },
];

describe("W-3665 invoice list: drafts older than a week", () => {
  it.each(CASES)("$name", async ({ rows = many(2), want, reads, before, limited }) => {
    mockRows = rows;
    before?.();
    open(limited);
    await settle();
    expect({ line: line(), reads: countReads().length }).toEqual({ line: want, reads });
  });

  it("Show them clears every other filter, lists exactly the number named, and clearing brings the line back", async () => {
    mockRows = [...many(2), draft("new", SEVEN), { id: "p", status: "PAID", issueDate: EIGHT }];
    mockQuery =
      "status=PAID&search=zzz&dateFrom=2026-12-01&dueFrom=2026-12-01&dueTo=2026-12-02&toCollect=true&customerId=c9&page=3&sortBy=total&sortOrder=asc";
    open();
    await settle();
    expect(line()).toBe("2 drafts older than a week");
    // A word still being typed must not come back on top of the drafts.
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "zzz9" } });
    fireEvent.click(screen.getByRole("button", { name: "Show them" }));
    await act(() => jest.advanceTimersByTimeAsync(400)); // the search box's 300 ms
    await settle();
    expect(Object.fromEntries(new URLSearchParams(mockQuery))).toEqual({
      status: "DRAFT",
      dateTo: EIGHT,
      sortBy: "total",
      sortOrder: "asc",
    });
    expect(screen.getByRole("searchbox")).toHaveValue("");
    expect({ line: line(), listed: listed() }).toEqual({ line: null, listed: 2 });

    fireEvent.click(screen.getByTitle("Clear dates"));
    await settle();
    expect(line()).toBe("2 drafts older than a week");
  });

  it("a draft deleted from the list lowers the number", async () => {
    mockRows = many(2);
    open();
    await settle();
    expect(line()).toBe("2 drafts older than a week");
    fireEvent.click(screen.getAllByRole("button", { name: "Delete invoice INV-d0" })[0]);
    fireEvent.click(screen.getAllByTitle("Confirm delete")[0]);
    await waitFor(() => expect(line()).toBe("1 draft older than a week"));
  });
});
