import userEvent from "@testing-library/user-event";
import { renderWithProviders, screen, waitFor, within } from "@/test-utils/render";
import SuppliersPage from "./page";

/** W-2863: a TENANT_ADMIN chooses what the suppliers list shows; everyone at the business sees it. */

jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  usePathname: () => "/suppliers",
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
const ROWS = [
  {
    id: "s1",
    name: "Acme Foods",
    contactName: "Sam Acme",
    isActive: false,
    phone: "555-0100",
    email: "orders@acme.example",
    website: "https://acme.example",
    addressLine1: "1 Acme Way",
    city: "Dallas",
    state: "TX",
    leadTimeDays: 9,
    outstandingBalance: 1234.5,
    billCount: 2,
  },
];
jest.mock("@/lib/api/suppliers", () => ({
  useSuppliers: () => ({
    data: { data: ROWS, meta: { total: 1 } },
    isLoading: false,
    isError: false,
  }),
  useCreateSupplier: () => ({ mutateAsync: jest.fn(), isPending: false }),
  useUpdateSupplier: () => ({ mutateAsync: jest.fn(), isPending: false }),
  useDeactivateSupplier: () => ({ mutateAsync: jest.fn(), isPending: false }),
  useDeleteSupplier: () => ({ mutateAsync: jest.fn(), isPending: false }),
}));

const HIDEABLE = ["contact", "location", "leadTime", "outstandingBalance", "status"];
const ALL = ["Supplier", "Contact", "Location", "Lead time", "Outstanding balance", "Status"];
let stored: string[] = [];
let view = "list";
beforeEach(() => {
  mockRole = "TENANT_ADMIN";
  stored = [];
  view = "list";
  mockGet.mockReset().mockImplementation((url: string) =>
    Promise.resolve({
      data:
        url === "/settings"
          ? { listColumns: { suppliers: stored } }
          : url === "/users/me/preferences"
            ? { "list.suppliers.view": view }
            : {},
    }),
  );
  mockPatch.mockReset().mockImplementation((_url: string, body: { hidden: string[] }) => {
    stored = body.hidden;
    return Promise.resolve({ data: body });
  });
});
const ready = () => screen.findByText("Acme Foods");
const headers = () =>
  screen
    .getAllByRole("columnheader")
    .map((th) => th.textContent?.trim() ?? "")
    .filter(Boolean);

describe.each(["list", "grid"])("suppliers %s: the business's columns", (v) => {
  beforeEach(() => {
    view = v;
  });

  it.each([
    ["contact", /555-0100|orders@acme|https?:|^acme\.example/],
    ["location", /Dallas/],
    ["leadTime", /9d|9 day/],
    ["outstandingBalance", /1,234\.50|outstanding across/i],
    ["status", /Inactive/],
  ])("hiding %s takes it away and nothing else", async (id, text) => {
    const { container, unmount } = renderWithProviders(<SuppliersPage />);
    await ready();
    expect(container).toHaveTextContent(text);
    unmount();
    stored = [id];
    const second = renderWithProviders(<SuppliersPage />);
    await ready();
    expect(second.container).not.toHaveTextContent(text);
    if (v === "list") expect(headers()).toHaveLength(ALL.length - 1);
  });

  it("all hidden, and an unknown stored name: the supplier and its actions stay", async () => {
    stored = [...HIDEABLE, "supplier", "nope"];
    renderWithProviders(<SuppliersPage />);
    await ready();
    expect(screen.getByText("Sam Acme")).toBeInTheDocument();
    expect(screen.getByTitle(v === "list" ? "Edit" : "Edit supplier")).toBeInTheDocument();
    if (v === "list") {
      expect(headers()).toEqual(["Supplier"]);
      expect(
        within(screen.getByText("Acme Foods").closest("tr")!).getAllByRole("cell"),
      ).toHaveLength(screen.getAllByRole("columnheader").length);
    }
  });
});

it("nothing about the choice shows before it has arrived", async () => {
  mockGet.mockImplementation((url: string) =>
    url === "/settings" ? new Promise(() => {}) : Promise.resolve({ data: {} }),
  );
  const { container } = renderWithProviders(<SuppliersPage />);
  await waitFor(() => expect(mockGet).toHaveBeenCalledWith("/users/me/preferences"));
  expect(container).not.toHaveTextContent("1,234.50");
  expect(screen.queryByRole("table")).toBeNull();
});

it("a failed settings read shows everything and offers no button", async () => {
  mockGet.mockImplementation((url: string) =>
    url === "/settings" ? Promise.reject(new Error("x")) : Promise.resolve({ data: {} }),
  );
  renderWithProviders(<SuppliersPage />);
  await ready();
  expect(headers()).toEqual(ALL);
  expect(screen.queryByRole("button", { name: "Columns" })).toBeNull();
});

it("an admin's tick saves for the business and the next visit keeps it", async () => {
  const user = userEvent.setup();
  const first = renderWithProviders(<SuppliersPage />);
  await ready();
  expect(headers()).toEqual(ALL);
  await user.click(screen.getByRole("button", { name: "Columns" }));
  expect(screen.getAllByText(/Supplier always shows\./).length).toBeGreaterThan(0);
  await user.click(screen.getByRole("checkbox", { name: "Outstanding balance" }));
  await waitFor(() =>
    expect(mockPatch).toHaveBeenCalledWith("/settings/list-columns", {
      list: "suppliers",
      hidden: ["outstandingBalance"],
    }),
  );
  first.unmount();
  mockRole = "OPERATOR";
  renderWithProviders(<SuppliersPage />);
  await ready();
  expect(headers()).not.toContain("Outstanding balance");
  expect(screen.queryByRole("button", { name: "Columns" })).toBeNull();
});
