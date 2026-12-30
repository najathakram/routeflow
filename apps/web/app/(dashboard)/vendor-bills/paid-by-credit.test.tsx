import * as React from "react";
import { renderWithProviders, screen } from "@/test-utils/render";
import type { VendorBill } from "@/lib/api/vendor-bills";
import VendorBillDetailPage from "./[id]/page";
import SupplierDetailPage from "../suppliers/[id]/page";
import { BillsList } from "./_components/BillsList";
import { dueThisWeek, isOverdue } from "./bill-due";

/** W-3323: supplier credit pays a bill without moving its stored status; the screens read the amounts. */
jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "bill-1" }),
  useRouter: () => ({ push: jest.fn(), back: jest.fn(), replace: jest.fn() }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => "/",
}));
const TODAY = "2026-12-27";
jest.mock("@/lib/tenant-timezone", () => ({
  ...jest.requireActual("@/lib/tenant-timezone"),
  useTenantToday: () => "2026-12-27",
}));

const base = {
  id: "bill-1",
  billNumber: "BILL-1",
  supplierId: "sup-1",
  supplier: { id: "sup-1", name: "Acme Supply" },
  status: "RECEIVED",
  receivedDate: "2026-12-02",
  billDate: "2026-12-01",
  dueDate: "2026-12-10",
  totalOwed: "100.00",
  totalPaid: "100.00",
  items: [{ id: "i1", productId: "p1", description: "Acme Bag", qty: 50, unitCost: 2 }],
  payments: [],
  createdAt: "2026-12-01T10:00:00.000Z",
  updatedAt: "2026-12-01T10:00:00.000Z",
};
let bill: Record<string, unknown> = base;
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: (url: string) =>
      Promise.resolve({
        data:
          url === "/vendor-bills/bill-1"
            ? bill
            : url === "/vendor-bills"
              ? { data: [bill], meta: { total: 1, page: 1, limit: 50, totalPages: 1 } }
              : url === "/suppliers/bill-1"
                ? { id: "bill-1", name: "Acme Supply", isActive: true }
                : url === "/vendor-bills/suppliers/bill-1/statement"
                  ? {
                      timeline: [],
                      totalOwed: 100,
                      totalPaid: 100,
                      outstanding: 0,
                      creditBalance: 0,
                    }
                  : [],
      }),
    post: jest.fn(),
    patch: jest.fn(),
    delete: jest.fn(),
  },
}));

const WORDS = ["Draft", "Received", "Partial", "Paid", "Void"];
/** [situation, change, the word, overdue] */
const ROWS: Array<[string, Record<string, unknown>, string, boolean]> = [
  ["credit covers all", {}, "Paid", false],
  ["part received, credit covers all", { status: "PARTIAL" }, "Paid", false],
  ["credit covers a part", { totalPaid: "99.99" }, "Received", true],
  ["the credit was taken back", { totalPaid: "0.00" }, "Received", true],
  ["part paid", { status: "PARTIAL", totalPaid: "40.00" }, "Partial", true],
  ["a draft paid by credit", { status: "DRAFT", receivedDate: null }, "Draft", false],
  ["a bill of 0.00", { totalOwed: "0.00", totalPaid: "0.00" }, "Received", false],
  ["paid by check", { status: "PAID" }, "Paid", false],
  ["void", { status: "VOID", totalPaid: "0.00" }, "Void", false],
];

/** The status words shown as a badge. */
const badges = () =>
  WORDS.flatMap((w) =>
    screen
      .queryAllByText(w)
      .filter((el) => el.tagName === "SPAN" && el.className.includes("rounded"))
      .map(() => w),
  );

beforeEach(() => {
  bill = base;
});

describe.each(ROWS)("W-3323 %s", (_name, change, word, overdue) => {
  beforeEach(() => {
    bill = { ...base, ...change };
  });

  it("the list, on the table and the phone card", () => {
    const row = bill as unknown as VendorBill;
    const { container } = renderWithProviders(
      <BillsList
        show={() => true}
        bills={[row]}
        sortedBills={[row]}
        isLoading={false}
        isError={false}
        today={TODAY}
        selectedBills={new Map()}
        allOnPageSelected={false}
        toggleSelect={jest.fn()}
        toggleSelectAll={jest.fn()}
        sortCol=""
        sortDir="asc"
        toggleSort={jest.fn()}
        hasFilters={false}
        onClearFilters={jest.fn()}
        onNewBill={jest.fn()}
      />,
    );
    expect(badges()).toEqual([word, word]);
    expect(container.querySelectorAll(".text-red-600").length > 0).toBe(overdue);
  });

  it("the bill's own page", async () => {
    const { container } = renderWithProviders(<VendorBillDetailPage />);
    await screen.findAllByText("BILL-1");
    expect(badges()).toEqual([word]);
    expect(/Overdue/.test(container.textContent ?? "")).toBe(overdue);
    const pay = screen.queryAllByRole("button", { name: "Record payment" });
    expect(pay).toHaveLength(["Received", "Partial"].includes(word) ? 2 : 0);
  });

  it("the supplier's page", async () => {
    renderWithProviders(<SupplierDetailPage />);
    await screen.findByRole("link", { name: "BILL-1" });
    expect(badges()).toEqual([word]);
  });

  it("due this week follows it too", () => {
    const row = { ...bill, dueDate: "2026-12-30" } as unknown as VendorBill;
    expect(isOverdue(row, TODAY)).toBe(false);
    expect(dueThisWeek(row, TODAY)).toBe(overdue);
  });
});

it("W-3323 the buttons keep the stored status: Receive on a part received bill, Revert on a received one", async () => {
  bill = { ...base, status: "PARTIAL", receivedDate: null };
  const first = renderWithProviders(<VendorBillDetailPage />);
  expect(await screen.findByRole("button", { name: /receive/i })).toBeInTheDocument();
  first.unmount();
  bill = base;
  renderWithProviders(<VendorBillDetailPage />);
  expect(await screen.findByRole("button", { name: "Revert to draft" })).toBeInTheDocument();
});
