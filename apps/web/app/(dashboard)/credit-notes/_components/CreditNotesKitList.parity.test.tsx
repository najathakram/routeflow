import * as React from "react";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { ReadOnlyGateProvider } from "@/lib/read-only-gate";
import CreditNotesKitList, {
  type CreateCreditNoteModalProps,
  type StatTileProps,
} from "./CreditNotesKitList";

// SA-1300 parity test, credit notes (switch on): search, status filter, date range, pager, summary
// tiles, the create button and modal, and the row link all work in the kit list.

const push = jest.fn();
jest.mock("next/navigation", () => ({
  usePathname: () => "/credit-notes",
  useSearchParams: () => new URLSearchParams(window.location.search),
  useRouter: () => ({ push, replace: (url: string) => window.history.replaceState(null, "", url) }),
}));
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
    expect(screen.getByText("Showing 1–20 of 45 credit notes")).toBeInTheDocument();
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
    expect(pin).toHaveTextContent("Failed to load credit notes");
    expect(pin.className).toContain("sticky");
    expect(pin.className).toContain("left-0");
    expect(pin.className).toContain("100vw");
    expect(pin.className).not.toContain("mx-auto"); // centring inside the wide cell clips it at 390
  });
});
