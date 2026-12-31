import userEvent from "@testing-library/user-event";
import { renderWithProviders, screen, waitFor, within } from "@/test-utils/render";
import CreditNotesPage from "./page";

/** W-2863: a TENANT_ADMIN chooses what the credit memos list shows, on today's list and on the kit list. */

let mockKit = false;
jest.mock("@/components/list-kit/switch", () => ({
  useListKitEnabled: () => ({ enabled: mockKit, loading: false }),
}));
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  usePathname: () => "/credit-notes",
  useSearchParams: () => new URLSearchParams(),
}));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
let mockRole = "TENANT_ADMIN";
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useAuth: () => ({ user: { role: mockRole } }),
}));
const mockGet = jest.fn();
const mockPatch = jest.fn();
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: (...a: unknown[]) => mockGet(...a),
    patch: (...a: unknown[]) => mockPatch(...a),
  },
}));
jest.mock("./_components/CreditMemoForm", () => ({
  useCreditMemoModes: () => ({ products: false, amount: false }),
  CreditMemoForm: () => null,
}));
const NOTE = {
  creditNoteNumber: "CN-0001",
  customer: { id: "c-1", businessName: "Acme Foods" },
  status: "ISSUED",
  amount: 100,
  amountUsed: 40,
  reason: "Damaged",
  invoiceId: "inv-1",
  invoice: { id: "inv-1", invoiceNumber: "INV-0009" },
};
const NOTES = [
  { ...NOTE, id: "cn-1" },
  { ...NOTE, id: "cn-2", creditNoteNumber: "CN-0002", status: "VOID", amountUsed: 0 },
];
jest.mock("@/lib/api/credit-notes", () => ({
  ...jest.requireActual("@/lib/api/credit-notes"),
  useCreditNotes: () => ({
    data: { data: NOTES, meta: { total: 2, totalPages: 1, page: 1, limit: 20 } },
    isLoading: false,
    isError: false,
  }),
  useCreditNoteSummary: () => ({ data: undefined }),
}));

const ALL = ["Credit memo", "Customer", "Source", "Amount", "Issued against", "Status"];
const HIDEABLE = ["customer", "source", "amount", "invoice", "status"];
let stored: string[] = [];
beforeEach(() => {
  mockRole = "TENANT_ADMIN";
  stored = [];
  mockGet.mockReset().mockImplementation((url: string) =>
    Promise.resolve({
      data: url === "/settings" ? { listColumns: { creditNotes: stored } } : {},
    }),
  );
  mockPatch.mockReset().mockImplementation((_url: string, body: { hidden: string[] }) => {
    stored = body.hidden;
    return Promise.resolve({ data: body });
  });
});
const ready = () => screen.findByText("CN-0001");
const row = (no: string) => screen.getByText(no).closest("tr") as HTMLTableRowElement;
const headers = () =>
  screen
    .getAllByRole("columnheader")
    .map((th) => th.textContent?.trim() ?? "")
    .filter((t) => t && t !== "View");

describe.each([
  ["today's list", false],
  ["the kit list", true],
])("credit memos, %s: the business's columns", (_name, kit) => {
  beforeEach(() => {
    mockKit = kit;
  });

  it.each([
    ["customer", "Customer", /Acme Foods/],
    ["source", "Source", /Damaged/],
    ["amount", "Amount", /\$100\.00|\$60\.00 left/],
    ["invoice", "Issued against", /INV-0009/],
    ["status", "Status", /Issued/],
  ])("hiding %s takes it away and nothing else", async (id, label, text) => {
    const first = renderWithProviders(<CreditNotesPage />);
    await ready();
    expect(headers()).toEqual(ALL);
    expect(row("CN-0001")).toHaveTextContent(text);
    first.unmount();
    stored = [id];
    renderWithProviders(<CreditNotesPage />);
    await ready();
    expect(headers()).toEqual(ALL.filter((x) => x !== label));
    expect(row("CN-0001")).not.toHaveTextContent(text);
  });

  it("all hidden, and an unknown stored name: number and View stay, a void memo still says Void", async () => {
    stored = [...HIDEABLE, "number", "nope"];
    renderWithProviders(<CreditNotesPage />);
    await ready();
    expect(headers()).toEqual(["Credit memo"]);
    expect(within(row("CN-0001")).getByTitle("View credit memo")).toBeInTheDocument();
    expect(row("CN-0001").cells).toHaveLength(screen.getAllByRole("columnheader").length);
    expect(row("CN-0001")).not.toHaveTextContent("Void");
    expect(row("CN-0002").cells[0]).toHaveTextContent("Void");
  });

  it("no row shows before the choice has arrived", () => {
    mockGet.mockImplementation(() => new Promise(() => {}));
    renderWithProviders(<CreditNotesPage />);
    expect(screen.queryByText("CN-0001")).toBeNull();
    expect(screen.queryByText("Acme Foods")).toBeNull();
  });

  it("a failed settings read shows everything and offers no button", async () => {
    mockGet.mockImplementation((url: string) =>
      url === "/settings" ? Promise.reject(new Error("x")) : Promise.resolve({ data: {} }),
    );
    renderWithProviders(<CreditNotesPage />);
    await ready();
    expect(headers()).toEqual(ALL);
    expect(screen.queryByRole("button", { name: "Columns" })).toBeNull();
  });

  it("an admin's tick saves for the business; staff see it and get no button", async () => {
    const user = userEvent.setup();
    const first = renderWithProviders(<CreditNotesPage />);
    await ready();
    await user.click(screen.getByRole("button", { name: "Columns" }));
    expect(screen.getAllByText(/Credit memo always shows\./).length).toBeGreaterThan(0);
    await user.click(screen.getByRole("checkbox", { name: "Source" }));
    await waitFor(() =>
      expect(mockPatch).toHaveBeenCalledWith("/settings/list-columns", {
        list: "creditNotes",
        hidden: ["source"],
      }),
    );
    first.unmount();
    mockRole = "OPERATOR";
    renderWithProviders(<CreditNotesPage />);
    await ready();
    expect(headers()).not.toContain("Source");
    expect(screen.queryByRole("button", { name: "Columns" })).toBeNull();
  });
});
