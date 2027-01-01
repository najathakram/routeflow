import * as React from "react";
import { act, fireEvent, render as rtlRender, screen, within } from "@testing-library/react";
import { ToastProvider } from "@routeflow/ui/web";
import { ReadOnlyGateProvider } from "@/lib/read-only-gate";
import CreditNotesKitList, {
  type CreateCreditNoteModalProps,
  type StatTileProps,
} from "./CreditNotesKitList";

// SA-1300 parity test, credit notes (switch on): search, status filter, date range, pager, summary
// tiles, the create button and modal, and the row link all work in the kit list.

const push = jest.fn();
// A router.replace moves the URL and tells every useSearchParams reader, as Next does.
const mockListeners = new Set<() => void>();
let mockLag = false; // true: the URL has not caught up with a router.replace yet (as in Next)
const mockReplace = jest.fn((url: string) => {
  if (mockLag) return;
  window.history.replaceState(null, "", url);
  mockListeners.forEach((f) => f());
});
jest.mock("@/lib/hooks/useBusinessColumns", () => ({
  useBusinessColumns: () => ({ show: () => true, loading: false, picker: null }),
}));
jest.mock("next/navigation", () => {
  const R = jest.requireActual<typeof import("react")>("react");
  return {
    usePathname: () => "/credit-notes",
    useSearchParams: () => {
      const q = R.useSyncExternalStore(
        (cb) => {
          mockListeners.add(cb);
          return () => void mockListeners.delete(cb);
        },
        () => window.location.search,
      );
      return R.useMemo(() => new URLSearchParams(q), [q]);
    },
    useRouter: () => ({ push, replace: mockReplace }),
  };
});
let mockPrefs: { data?: Record<string, string>; isPending: boolean } = {
  data: {},
  isPending: false,
};
jest.mock("@/lib/api/users", () => ({
  usePreferences: () => mockPrefs,
  useSavePreferences: () => ({ mutate: jest.fn() }),
}));
const render = (ui: React.ReactElement) => rtlRender(<ToastProvider>{ui}</ToastProvider>);
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));

let mockDenied: string[] = [];
jest.mock("@/lib/api/my-permissions", () => ({ useDeniedGroups: () => mockDenied }));

const useCreditNotes = jest.fn();
jest.mock("@/lib/api/credit-notes", () => ({
  ...jest.requireActual("@/lib/api/credit-notes"),
  useCreditNotes: (params: unknown) => useCreditNotes(params),
  useCreditNoteSummary: () => ({
    data: {
      counts: { total: 45, issued: 12, applied: 30, void: 3 },
      openCredit: 250,
      openCount: 12,
      issued30Value: 900,
      issued30Count: 7,
      topReason: "Damaged",
      topReasonPct: 40,
    },
  }),
}));

const NOTES = [
  {
    id: "cn-1",
    creditNoteNumber: "CN-0001",
    customerId: "c-1",
    customer: { id: "c-1", businessName: "Acme Foods" },
    status: "ISSUED",
    amount: 100,
    amountUsed: 40,
    reason: "Damaged",
    invoiceId: "inv-1",
    invoice: { id: "inv-1", invoiceNumber: "INV-0009" },
  },
];

function StatTile({ label, value }: StatTileProps) {
  return (
    <div data-testid="tile">
      {label}: {value}
    </div>
  );
}

const modalProps: CreateCreditNoteModalProps[] = [];
function CreateCreditNoteModal(props: CreateCreditNoteModalProps) {
  modalProps.push(props);
  return props.isOpen ? <div role="dialog">create</div> : null;
}

function renderList() {
  return render(
    <CreditNotesKitList StatTile={StatTile} CreateCreditNoteModal={CreateCreditNoteModal} />,
  );
}

const lastParams = () => useCreditNotes.mock.calls.at(-1)![0] as Record<string, unknown>;

beforeEach(() => {
  jest.useFakeTimers();
  window.history.replaceState(null, "", "/credit-notes");
  push.mockClear();
  mockReplace.mockClear();
  mockLag = false;
  mockPrefs = { data: {}, isPending: false };
  modalProps.length = 0;
  mockDenied = [];
  useCreditNotes.mockReset();
  useCreditNotes.mockReturnValue({
    data: { data: NOTES, meta: { total: 45, totalPages: 3, page: 1, limit: 20 } },
    isLoading: false,
    isError: false,
  });
});
afterEach(() => jest.useRealTimers());

describe("credit notes kit list parity", () => {
  it("shows the three summary tiles from the server summary", () => {
    renderList();
    const tiles = screen.getAllByTestId("tile").map((t) => t.textContent);
    expect(tiles[0]).toMatch(/^Open credit: /);
    expect(tiles[1]).toMatch(/^Issued, 30d: /);
    expect(tiles[2]).toBe("Top reason: Damaged");
  });

  it("renders the row and opens the note on a row click", () => {
    renderList();
    const row = screen.getByText("CN-0001").closest("tr")!;
    expect(within(row).getByText("Acme Foods")).toBeInTheDocument();
    expect(within(row).getByText("INV-0009")).toBeInTheDocument();
    expect(within(row).getByText(/left$/)).toBeInTheDocument();
    fireEvent.click(row);
    expect(push).toHaveBeenCalledWith("/credit-notes/cn-1");
  });

  it("searches through the URL search hook", () => {
    renderList();
    fireEvent.change(screen.getByPlaceholderText("CN #, customer or invoice…"), {
      target: { value: "acme" },
    });
    act(() => {
      jest.advanceTimersByTime(300);
    });
    expect(lastParams().search).toBe("acme");
  });

  it("filters by status with the chip counts from the summary", () => {
    renderList();
    const issued = screen.getByRole("button", { name: /^Issued/ });
    expect(issued).toHaveTextContent("12");
    fireEvent.click(issued);
    expect(lastParams().status).toBe("ISSUED");
  });

  it("filters by an issue date range", () => {
    renderList();
    fireEvent.change(screen.getByLabelText("Issue date from"), { target: { value: "2026-11-01" } });
    fireEvent.change(screen.getByLabelText("Issue date to"), { target: { value: "2026-11-30" } });
    expect(lastParams()).toMatchObject({ dateFrom: "2026-11-01", dateTo: "2026-11-30" });
  });

  it("pages through the list", () => {
    renderList();
    expect(screen.getByText("Showing 1–20 of 45 credit memos")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(new URLSearchParams(window.location.search).get("page")).toBe("2");
  });

  it("opens the handed-in create modal from the header button", () => {
    renderList();
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(screen.getAllByRole("button", { name: /New credit memo/ })[0]!);
    expect(screen.getByRole("dialog")).toHaveTextContent("create");
  });

  it("offers no sort on any header, because the endpoint orders by date only", () => {
    renderList();
    for (const header of screen.getAllByRole("columnheader")) {
      expect(header).not.toHaveAttribute("aria-sort");
    }
  });

  // B1659/B1660 beta F1-F3 (legacy parity: the create button is gated and worded as on the legacy page).
  it("words the create button 'New credit memo', as the legacy page and the modal do", () => {
    renderList();
    expect(screen.getAllByRole("button", { name: "New credit memo" }).length).toBeGreaterThan(0);
    expect(screen.queryByRole("button", { name: /New credit note/ })).toBeNull();
  });

  it("hides the create button from a user denied both memo modes (header and empty state)", () => {
    mockDenied = ["FINANCE"];
    renderList();
    expect(screen.queryByRole("button", { name: /New credit memo/ })).toBeNull();
    useCreditNotes.mockReturnValue({
      data: { data: [], meta: { total: 0, totalPages: 1, page: 1, limit: 20 } },
      isLoading: false,
      isError: false,
    });
    renderList();
    expect(screen.queryByRole("button", { name: /New credit memo/ })).toBeNull();
  });

  it("disables the create button in a read-only workspace", () => {
    render(
      <ReadOnlyGateProvider view={{ status: "READ_ONLY" } as never}>
        <CreditNotesKitList StatTile={StatTile} CreateCreditNoteModal={CreateCreditNoteModal} />
      </ReadOnlyGateProvider>,
    );
    for (const b of screen.getAllByRole("button", { name: "New credit memo" })) {
      expect(b).toBeDisabled();
    }
  });

  it("pins the empty and error text to the viewport width, not the scrolling table", () => {
    useCreditNotes.mockReturnValue({ data: undefined, isLoading: false, isError: true });
    renderList();
    const pin = screen.getByTestId("kit-empty-pin");
    expect(pin).toHaveTextContent("Failed to load credit memos");
    expect(pin.className).toContain("sticky");
    expect(pin.className).toContain("left-0");
    expect(pin.className).toContain("100vw");
    expect(pin.className).not.toContain("mx-auto"); // centring inside the wide cell clips it at 390
  });
});

const query = () => new URLSearchParams(window.location.search);
const EMPTY = {
  data: { data: [], meta: { total: 0, totalPages: 1, page: 1, limit: 20 } },
  isLoading: false,
  isError: false,
};

describe("credit notes kit list: filters in the URL (W-1993 c2)", () => {
  it.each([
    [
      "a status chip",
      () => fireEvent.click(screen.getByRole("button", { name: /^Issued/ })),
      { status: "ISSUED" },
    ],
    [
      "the from date",
      () =>
        fireEvent.change(screen.getByLabelText("Issue date from"), {
          target: { value: "2026-11-01" },
        }),
      { dateFrom: "2026-11-01" },
    ],
    [
      "the to date",
      () =>
        fireEvent.change(screen.getByLabelText("Issue date to"), {
          target: { value: "2026-11-30" },
        }),
      { dateTo: "2026-11-30" },
    ],
  ])("%s is one URL write and starts again at page 1", (_n, act1, expected) => {
    window.history.replaceState(null, "", "/credit-notes?page=3");
    renderList();
    act1();
    expect(mockReplace).toHaveBeenCalledTimes(1);
    expect(query().get("page")).toBeNull();
    for (const [k, v] of Object.entries(expected)) expect(query().get(k)).toBe(v);
  });

  it("the clear-dates button clears both dates in one write and goes back to page 1", () => {
    window.history.replaceState(
      null,
      "",
      "/credit-notes?dateFrom=2026-11-01&dateTo=2026-11-30&page=2",
    );
    renderList();
    fireEvent.click(screen.getByRole("button", { name: "Clear dates" }));
    expect(mockReplace).toHaveBeenCalledTimes(1);
    expect(query().toString()).toBe("");
  });

  it("Clear filters clears search, status and both dates in one write, and the box empties", () => {
    window.history.replaceState(
      null,
      "",
      "/credit-notes?search=acme&status=ISSUED&dateFrom=2026-11-01&dateTo=2026-11-30&page=2&sort=amount",
    );
    useCreditNotes.mockReturnValue(EMPTY);
    renderList();
    mockReplace.mockClear(); // the empty page 1 of 1 already trimmed ?page=2 on mount
    fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
    expect(mockReplace).toHaveBeenCalledTimes(1);
    expect(query().toString()).toBe("sort=amount");
    expect(
      (screen.getByPlaceholderText("CN #, customer or invoice…") as HTMLInputElement).value,
    ).toBe("");
  });

  it("never sends an unknown ?status= to the API", () => {
    window.history.replaceState(null, "", "/credit-notes?status=BOGUS");
    renderList();
    expect(lastParams().status).toBeUndefined();
    expect(screen.getByRole("button", { name: /^All/ })).toHaveAttribute("aria-pressed", "true");
  });

  it("sends a known ?status= and the dates from the URL", () => {
    window.history.replaceState(
      null,
      "",
      "/credit-notes?status=VOID&dateFrom=2026-11-01&dateTo=2026-11-30",
    );
    renderList();
    expect(lastParams()).toMatchObject({
      status: "VOID",
      dateFrom: "2026-11-01",
      dateTo: "2026-11-30",
    });
  });
});

describe("credit notes kit list: saved views (W-1993 c2)", () => {
  const VIEW = {
    id: "v1",
    name: "Open acme",
    hidden: ["customer"],
    sort: { key: "createdAt", dir: "desc" },
    search: "acme",
    params: { status: "ISSUED", dateFrom: "2026-11-01", dateTo: "2026-11-30" },
  };
  const stored = (views: unknown[], hidden: string[] = []) => ({
    data: { "list.creditNotes": JSON.stringify({ v: 1, hidden, views }) },
    isPending: false,
  });

  it("applying a view restores status, dates, search and hidden columns in ONE router.replace", () => {
    mockPrefs = stored([VIEW]);
    renderList();
    expect(screen.getByRole("columnheader", { name: "Customer" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Views" }));
    fireEvent.click(screen.getByRole("button", { name: "Open acme" }));
    expect(mockReplace).toHaveBeenCalledTimes(1);
    expect(Object.fromEntries(query())).toEqual({
      status: "ISSUED",
      dateFrom: "2026-11-01",
      dateTo: "2026-11-30",
      search: "acme",
    });
    expect(screen.queryByRole("columnheader", { name: "Customer" })).toBeNull();
    act(() => {
      jest.advanceTimersByTime(300); // the search reaches the API once it has settled
    });
    expect(lastParams()).toMatchObject({
      status: "ISSUED",
      dateFrom: "2026-11-01",
      dateTo: "2026-11-30",
      search: "acme",
    });
  });

  it("a view applied and a chip clicked before the URL has caught up both reach the URL", () => {
    mockPrefs = stored([VIEW]);
    mockLag = true;
    renderList();
    fireEvent.click(screen.getByRole("button", { name: "Views" }));
    fireEvent.click(screen.getByRole("button", { name: "Open acme" }));
    fireEvent.click(screen.getByRole("button", { name: /^Void/ }));
    const last = mockReplace.mock.calls.at(-1)![0] as string;
    expect(Object.fromEntries(new URLSearchParams(last.split("?")[1]))).toEqual({
      status: "VOID",
      dateFrom: "2026-11-01",
      dateTo: "2026-11-30",
      search: "acme",
    });
  });

  it("Default clears all of them", () => {
    mockPrefs = stored([VIEW], ["customer"]);
    window.history.replaceState(
      null,
      "",
      "/credit-notes?status=ISSUED&dateFrom=2026-11-01&dateTo=2026-11-30&search=acme",
    );
    renderList();
    fireEvent.click(screen.getByRole("button", { name: "Views" }));
    fireEvent.click(screen.getByRole("button", { name: "Default" }));
    expect(mockReplace).toHaveBeenCalledTimes(1);
    expect(query().toString()).toBe("");
    expect(screen.getByRole("columnheader", { name: "Customer" })).toBeInTheDocument();
  });

  it("saves what is on screen: the status and dates in the URL go into the view", () => {
    window.history.replaceState(null, "", "/credit-notes?status=VOID&dateFrom=2026-11-01");
    renderList();
    fireEvent.click(screen.getByRole("button", { name: "Views" }));
    fireEvent.change(screen.getByLabelText("View name"), { target: { value: "Voids" } });
    fireEvent.click(screen.getByRole("button", { name: "Save view" }));
    expect(screen.getByRole("button", { name: "Voids" })).toBeInTheDocument();
    mockReplace.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "Default" }));
    fireEvent.click(screen.getByRole("button", { name: "Views" }));
    fireEvent.click(screen.getByRole("button", { name: "Voids" }));
    expect(Object.fromEntries(query())).toEqual({ status: "VOID", dateFrom: "2026-11-01" });
  });
});
