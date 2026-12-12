import * as React from "react";
import { screen, within, renderWithProviders } from "@/test-utils/render";
import ExpensesPage from "./page";

/**
 * W-2005 PR-0. The bills tiles and the Overdue badge judge a bill's due day on the business's
 * own day (2026-12-12, set by the mock), not the browser's clock or zone: a void bill is never
 * "open", a bill due today is not overdue, and Due This Week runs today through day seven.
 * The clock is pinned to 2026-12-13T03:00:00Z (still the 12th in Chicago, already the 13th in UTC).
 */

jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  usePathname: () => "/vendor-bills",
  useSearchParams: () => new URLSearchParams(""),
}));
jest.mock("@/lib/page-title-context", () => ({
  usePageTitle: () => ({ setTitle: jest.fn() }),
}));
jest.mock("@/lib/api-client", () => ({
  apiClient: { get: jest.fn().mockResolvedValue({ data: {} }), post: jest.fn() },
}));
jest.mock("@/components/ScanInvoiceModal", () => ({ ScanInvoiceModal: () => null }));
jest.mock("@/lib/tenant-timezone", () => ({
  ...jest.requireActual("@/lib/tenant-timezone"),
  useTenantToday: () => "2026-12-12",
}));

const mockUseBills = jest.fn();
jest.mock("@/lib/api/vendor-bills", () => ({
  ...jest.requireActual("@/lib/api/vendor-bills"),
  useVendorBills: (...a: unknown[]) => mockUseBills(...a),
  useCreateVendorBill: () => ({ mutateAsync: jest.fn(), isPending: false }),
  useBulkDeleteVendorBills: () => ({ mutateAsync: jest.fn(), isPending: false }),
}));
jest.mock("@/lib/api/inventory", () => ({
  ...jest.requireActual("@/lib/api/inventory"),
  useSuppliers: () => ({ data: { data: [] } }),
  usePurchaseOrders: () => ({ data: { data: [] } }),
}));

function bill(n: string, dueDay: string, total: number, status = "RECEIVED") {
  return {
    id: `id-${n}`,
    billNumber: n,
    supplierId: "sup-1",
    supplier: { id: "sup-1", name: "Acme Supply" },
    status,
    billDate: "2026-11-01T00:00:00.000Z",
    dueDate: `${dueDay}T00:00:00.000Z`,
    totalOwed: total,
    totalPaid: 0,
    items: [{ id: "i1", productId: "p1" }],
    createdAt: "2026-11-01T00:00:00.000Z",
    updatedAt: "2026-11-01T00:00:00.000Z",
  };
}

function show(bills: ReturnType<typeof bill>[]) {
  mockUseBills.mockImplementation(() => ({
    data: { data: bills, meta: { total: bills.length, page: 1, limit: 999, totalPages: 1 } },
    isLoading: false,
    isError: false,
  }));
  return renderWithProviders(<ExpensesPage />);
}

const tile = (label: string) => screen.getByText(label).parentElement as HTMLElement;

describe("Supplier bills: tiles and Overdue on the business's day", () => {
  beforeEach(() => {
    mockUseBills.mockReset();
    jest.useFakeTimers({
      now: new Date("2026-12-13T03:00:00Z"),
      doNotFake: [
        "setTimeout",
        "clearTimeout",
        "setInterval",
        "clearInterval",
        "setImmediate",
        "nextTick",
        "queueMicrotask",
      ],
    });
  });
  afterEach(() => jest.useRealTimers());

  it("Open bills leaves out a void bill", () => {
    show([bill("B-OPEN", "2026-12-20", 110), bill("B-VOID", "2026-08-01", 999, "VOID")]);
    expect(within(tile("Open bills")).getByText("$110.00")).toBeInTheDocument();
    expect(within(tile("Open bills")).getByText("1 bill unpaid")).toBeInTheDocument();
  });

  it("a bill due today is not overdue; a bill due yesterday is", () => {
    const { container } = show([
      bill("B-TODAY", "2026-12-12", 10),
      bill("B-YDAY", "2026-12-11", 20),
    ]);
    const cards = within(container.querySelector("ul.md\\:hidden") as HTMLElement).getAllByRole(
      "listitem",
    );
    const rows = within(screen.getByRole("table")).getAllByRole("row");
    for (const group of [cards, rows]) {
      const of = (n: string) => group.find((el) => within(el).queryByText(n)) as HTMLElement;
      expect(within(of("B-TODAY")).queryByText("Overdue")).toBeNull();
      expect(within(of("B-YDAY")).getByText("Overdue")).toBeInTheDocument();
    }
  });

  it("Due This Week counts today through the seventh day", () => {
    show([
      bill("B-D0", "2026-12-12", 64.2),
      bill("B-D7", "2026-12-19", 31.75),
      bill("B-D8", "2026-12-20", 18.6),
    ]);
    expect(within(tile("Due This Week")).getByText("$95.95")).toBeInTheDocument();
    expect(within(tile("Due This Week")).getByText("2 bills due in 7 days")).toBeInTheDocument();
  });
});
