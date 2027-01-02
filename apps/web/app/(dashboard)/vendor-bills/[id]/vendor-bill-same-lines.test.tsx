import { renderWithProviders, screen } from "@/test-utils/render";
import { CostDisplayContext } from "@/components/cost/CostDisplay";
import VendorBillDetailPage from "./page";

/** W-3053: a draft names the scanned bill whose paper has the same numbers: number as a link, date, amount. */
jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "bill-1" }),
  useRouter: () => ({ push: jest.fn(), back: jest.fn(), replace: jest.fn() }),
}));
const bill = {
  id: "bill-1",
  billNumber: "BILL-0031",
  supplierId: "sup-1",
  supplier: { id: "sup-1", name: "Acme Supply" },
  status: "DRAFT",
  billDate: "2026-12-20",
  dueDate: "2026-12-31",
  totalOwed: 30,
  totalPaid: 0,
  items: [{ id: "i1", productId: "p1", description: "Acme Cola", qty: 3, unitCost: 10 }],
  payments: [],
  createdAt: "2026-12-20T10:00:00.000Z",
  updatedAt: "2026-12-20T10:00:00.000Z",
};
// 32.00, not this bill's 30.00: the earlier bill was corrected after its scan.
const looksLike = { id: "b0", billNumber: "BILL-0012", billDate: "2026-12-03", totalOwed: 32 };
const DAY = new Date().getFullYear() === 2026 ? "Dec 3" : "Dec 3, 2026";
let mockBill: object;
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: (url: string) => Promise.resolve({ data: url === "/vendor-bills/bill-1" ? mockBill : [] }),
    post: jest.fn(),
    patch: jest.fn(),
    delete: jest.fn(),
  },
}));

const note = async (shown: boolean) => {
  renderWithProviders(
    <CostDisplayContext.Provider value={{ shown, canToggle: false, toggle: () => {} }}>
      <VendorBillDetailPage />
    </CostDisplayContext.Provider>,
  );
  await screen.findAllByText(/BILL-0031/);
  return screen.queryByText(/This bill has the same quantities, prices and total as/);
};

it.each([
  ["corrected since", looksLike, "$32.00 now"],
  ["as scanned", { ...looksLike, totalOwed: 30 }, "$30.00"],
])("names the earlier bill, %s, with a link", async (_, earlier, amount) => {
  mockBill = { ...bill, looksLike: earlier };
  expect(await note(true)).toHaveTextContent(
    `This bill has the same quantities, prices and total as the paper scanned for BILL-0012 (${DAY}, ${amount}). If it is the same paper, void this one. If it is a new delivery, leave it.`,
  );
  expect(screen.getByRole("button", { name: "Void" })).toBeInTheDocument();
  expect(screen.getByRole("link", { name: "BILL-0012" })).toHaveAttribute(
    "href",
    "/vendor-bills/b0",
  );
});

it("costs hidden: the amount is not in the page", async () => {
  mockBill = { ...bill, looksLike };
  expect(await note(false)).toHaveTextContent("Cost hidden");
  expect(document.body).not.toHaveTextContent("32.00");
});

it("no bill like it: no note", async () => {
  mockBill = bill;
  expect(await note(true)).toBeNull();
});
