import * as React from "react";
import { screen, within, fireEvent, waitFor, renderWithProviders } from "@/test-utils/render";
import { useToast } from "@routeflow/ui/web";
import { CostDisplayContext } from "@/components/cost/CostDisplay";
import VendorBillsPage from "./page";

/** W-3048: after Create bill, say what the save did to stock, and link to the bill. */

const mockPush = jest.fn();
let mockQuery = "tab=inventory";
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: mockPush, replace: jest.fn() }),
  usePathname: () => "/vendor-bills",
  useSearchParams: () => new URLSearchParams(mockQuery),
}));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
const mockPost = jest.fn();
const mockGet = jest.fn(async (..._: unknown[]) => ({ data: {} }));
const mockPatch = jest.fn(async (..._: unknown[]) => ({ data: {} }));
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: (...a: unknown[]) => mockGet(...a),
    post: (...a: unknown[]) => mockPost(...a),
    patch: (...a: unknown[]) => mockPatch(...a),
  },
}));
jest.mock("@/components/ScanInvoiceModal", () => ({ ScanInvoiceModal: () => null }));
jest.mock("@/components/BarcodeScannerButton", () => ({ BarcodeScannerButton: () => null }));
jest.mock("@/lib/api/products", () => ({
  ...jest.requireActual("@/lib/api/products"),
  useProducts: () => ({
    data: {
      data: [{ id: "p1", name: "Acme Bag", unit: "piece", averageCost: "2.5", unitsPerBox: 1 }],
    },
  }),
}));
jest.mock("@/lib/api/vendor-bills", () => ({
  ...jest.requireActual("@/lib/api/vendor-bills"),
  useVendorBills: () => ({
    data: { data: [], meta: { total: 0, page: 1, limit: 20, totalPages: 1, needsMappingCount: 0 } },
    isLoading: false,
    isError: false,
  }),
  useBulkDeleteVendorBills: () => ({ mutateAsync: jest.fn(), isPending: false }),
}));
const mockPo = {
  id: "po1",
  poNumber: "PO-1",
  supplier: { id: "s1", name: "Acme Supply" },
  items: [],
};
jest.mock("@/lib/api/inventory", () => ({
  ...jest.requireActual("@/lib/api/inventory"),
  useSuppliers: () => ({
    data: [
      { id: "s1", name: "Acme Supply" },
      { id: "s2", name: "Acme Wholesale", defaultTerms: "Net 30" },
    ],
  }),
  usePurchaseOrders: () => ({ data: { data: [mockPo] } }),
  usePurchaseOrder: (id: string | null) => ({ data: id ? mockPo : undefined }),
}));

const answer = (bill: object) =>
  mockPost.mockImplementation((url: string) =>
    Promise.resolve({ data: url === "/vendor-bills" ? bill : { duplicate: null } }),
  );

beforeEach(() => {
  jest.clearAllMocks();
  localStorage.clear();
  mockQuery = "tab=inventory";
});

async function create(
  build: (d: HTMLElement) => Promise<void> | void,
  page: React.ReactElement = <VendorBillsPage />,
) {
  const view = renderWithProviders(page);
  fireEvent.click((await screen.findAllByRole("button", { name: "New bill" }))[0]);
  const d = await screen.findByRole("dialog", { name: /New supplier bill/ });
  fireEvent.change(within(d).getAllByRole("combobox")[0], { target: { value: "s2" } });
  await build(d);
  fireEvent.click(within(d).getByRole("button", { name: "Create bill" }));
  await screen.findByText(/^Bill saved/);
  return view;
}

const productLine = async (d: HTMLElement) => {
  fireEvent.focus(within(d).getByPlaceholderText(/Search product/));
  fireEvent.mouseDown(await screen.findByRole("option", { name: /Acme Bag/ }));
};
const typedLine = (d: HTMLElement) => {
  fireEvent.change(within(d).getByPlaceholderText(/Search product/), {
    target: { value: "Freight" },
  });
  fireEvent.change(within(d).getByPlaceholderText("0.00"), { target: { value: "40" } });
};

const STOCK = "Bill saved. Stock goes up when you mark it received.";

describe("After Create bill (W-3048)", () => {
  it("says stock is not in yet, with a way to the bill", async () => {
    answer({ id: "b1", status: "DRAFT" });
    await create(productLine);
    expect(screen.getByText(STOCK)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "View bill" }));
    expect(mockPush).toHaveBeenCalledWith("/vendor-bills/b1");
    // the supplier is still remembered for the next bill
    expect(mockPatch).toHaveBeenCalledWith("/users/me/preferences", {
      "bill.lastSupplierId": "s2",
    });
  });

  // A second press or tab is answered from the bill already saved: the sentence follows that bill.
  it.each([
    ["received now", { status: "RECEIVED", receivedDate: "2027-01-02" }, "Bill saved."],
    ["voided, then replayed", { status: "VOID", replayed: true }, "Bill saved."],
    [
      "saved by another tab, received since",
      { status: "PAID", receivedDate: "2027-01-02", replayed: true },
      "Bill saved.",
    ],
    ["saved by another tab, not received", { status: "DRAFT", replayed: true }, STOCK],
  ])("%s", async (_, bill, said) => {
    answer({ id: "b1", ...bill });
    await create(productLine);
    expect(screen.getByText(said)).toBeInTheDocument();
  });

  it("a bill with no product on any line moves no stock and says none", async () => {
    answer({ id: "b1", status: "DRAFT" });
    await create(typedLine);
    expect(screen.getByText("Bill saved.")).toBeInTheDocument();
  });

  it("a bill on a purchase order says the order moves the stock", async () => {
    answer({ id: "b1", status: "DRAFT" });
    await create(async (d) => {
      await productLine(d);
      fireEvent.change(within(d).getByDisplayValue("No linked PO"), { target: { value: "po1" } });
    });
    expect(
      screen.getByText("Bill saved. Its purchase order moves the stock, not this bill."),
    ).toBeInTheDocument();
  });
});

describe("the same numbers as the paper of a scanned bill (W-3053)", () => {
  const looksLike = {
    id: "b0",
    billNumber: "BILL-0012",
    billDate: "2026-12-03T00:00:00.000Z",
    totalOwed: 30,
  };
  const saved = {
    id: "b1",
    billNumber: "BILL-0031",
    status: "DRAFT",
    totalOwed: "30.00",
    looksLike,
  };
  const text = (amount: string) =>
    `BILL-0031 has the same quantities, prices and total as the paper scanned for BILL-0012 (${DAY}${amount}). If it is the same paper, void BILL-0031. If it is a new delivery, leave it.`;
  // The year is left out only in the year of the bill.
  const DAY = new Date().getFullYear() === 2026 ? "Dec 3" : "Dec 3, 2026";

  it("one press saves, and the message names the earlier bill with date, amount and a way to it", async () => {
    answer(saved);
    await create(productLine);
    expect(mockPost.mock.calls.filter(([url]) => url === "/vendor-bills")).toHaveLength(1);
    expect(screen.queryByRole("dialog", { name: /New supplier bill/ })).not.toBeInTheDocument();
    expect(screen.getByText(STOCK)).toBeInTheDocument();
    expect(screen.getByText(text(", $30.00"))).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "View BILL-0012" }));
    expect(mockPush).toHaveBeenCalledWith("/vendor-bills/b0");
  });

  it.each([
    ["corrected after its scan", { totalOwed: 33 }, `(${DAY}, $33.00 now)`],
    ["without a date", { billDate: null }, "($30.00)"],
  ])("the earlier bill %s", async (_, other, facts) => {
    answer({ ...saved, looksLike: { ...looksLike, ...other } });
    await create(productLine);
    expect(screen.getByText(text("").replace(`(${DAY})`, facts))).toBeInTheDocument();
  });

  it("only the quantities are the same: says no more, and no now", async () => {
    answer({ ...saved, totalOwed: "36.00", looksLike: { ...looksLike, costsDiffer: true } });
    await create(productLine);
    const said = text(", $30.00").replace("quantities, prices and total", "quantities");
    expect(screen.getByText(said)).toBeInTheDocument();
  });

  it.each(["the button", "an order", "a link", "the scan window"])(
    "a window opened from %s closes this message, and no other",
    async (road) => {
      const Other = () => {
        const { toast } = useToast();
        return <button onClick={() => toast({ title: "Other", duration: Infinity })}>Say</button>;
      };
      const page = () => (
        <>
          <Other />
          <VendorBillsPage />
        </>
      );
      answer(saved);
      const { rerender } = await create(productLine, page());
      fireEvent.click(screen.getByText("Say"));
      expect(screen.getByText(text(", $30.00"))).toBeInTheDocument();
      if (road === "the button")
        fireEvent.click((await screen.findAllByRole("button", { name: "New bill" }))[0]);
      else if (road === "the scan window")
        fireEvent.click(screen.getByRole("button", { name: "Scan invoice" }));
      else {
        mockQuery = road === "an order" ? "tab=inventory&fromPo=po1" : "fromPo=po1";
        rerender(page());
      }
      if (road !== "the scan window")
        await screen.findByRole("dialog", { name: /New supplier bill/ });
      await waitFor(() => expect(screen.queryByText(text(", $30.00"))).not.toBeInTheDocument());
      expect(screen.getByText("Other")).toBeInTheDocument();
    },
  );

  it("costs hidden: no amount", async () => {
    answer(saved);
    const hidden = { shown: false, canToggle: false, toggle: () => {} };
    await create(
      productLine,
      <CostDisplayContext.Provider value={hidden}>
        <VendorBillsPage />
      </CostDisplayContext.Provider>,
    );
    expect(screen.getByText(text(""))).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent("30.00");
  });

  it("nothing like it: the message is as before", async () => {
    answer({ ...saved, looksLike: undefined });
    await create(productLine);
    expect(screen.queryByText(/the paper scanned for/)).not.toBeInTheDocument();
  });
});

it("New bill opened from an order reads no last prices (W-3053)", async () => {
  mockQuery = "fromPo=po1";
  renderWithProviders(<VendorBillsPage />);
  const d = await screen.findByRole("dialog", { name: /New supplier bill/ });
  await waitFor(() => expect(within(d).getByLabelText("Supplier")).toHaveValue("s1"));
  expect(mockGet.mock.calls.map(([url]) => url)).not.toContain("/vendor-bills/last-prices");
});
