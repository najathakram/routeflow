import * as React from "react";
import { renderWithProviders, screen } from "@/test-utils/render";
import { fireEvent } from "@testing-library/react";
import { CostPage } from "@/test-utils/cost-page";
import { CostDisplayProvider } from "@/components/cost/CostDisplay";
import VendorBillDetailPage from "./page";

/** W-3689: on a supplier bill, line costs, totals, payments and the history's amounts stay out of the page until the eye. */
jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "bill-1" }),
  useRouter: () => ({ push: jest.fn(), back: jest.fn(), replace: jest.fn() }),
  usePathname: () => "/vendor-bills/bill-1",
}));
let mockMode = "standard";
jest.mock("@/lib/tenant-features", () => ({
  ...jest.requireActual("@/lib/tenant-features"),
  useTenantFeatures: () => ({ data: { modes: { "pricing.costDisplay": mockMode } } }),
}));
jest.mock("@/lib/api/my-permissions", () => ({
  ...jest.requireActual("@/lib/api/my-permissions"),
  useDeniedGroupsState: () => ({ denied: ["PRICING"], pending: false }),
}));

const bill = {
  id: "bill-1",
  billNumber: "BILL-000001",
  supplierId: "sup-1",
  supplier: { id: "sup-1", name: "Acme Supply" },
  status: "RECEIVED",
  billDate: "2026-12-01",
  dueDate: "2026-12-31",
  totalOwed: 126.42,
  totalPaid: 40.17,
  items: [{ id: "i1", description: "Acme Cola", qty: 2, unitCost: 63.21, productId: null }],
  payments: [
    {
      id: "pay1",
      amount: 40.17,
      method: "CASH",
      paidAt: "2026-12-02T10:00:00.000Z",
      createdAt: "2026-12-02T10:00:00.000Z",
    },
  ],
  createdAt: "2026-12-01T10:00:00.000Z",
  updatedAt: "2026-12-01T10:00:00.000Z",
};

const history = {
  id: "e1",
  at: "2026-12-02T15:04:00.000Z",
  action: "vendor-bill.updated",
  label: "Bill changed",
  area: "SUPPLIER_BILLS",
  actor: { id: "u1", name: "Pat Admin" },
  bySupport: false,
  via: null,
  before: { total: 119.55 },
  after: { total: 126.42 },
  reason: null,
  refs: [],
  source: "AUDIT",
  legacy: false,
};
const mockGet = jest.fn((url: string) =>
  Promise.resolve({
    data:
      url === "/vendor-bills/bill-1"
        ? bill
        : url === "/audit/history"
          ? { entries: [history], nextCursor: null }
          : [],
  }),
);
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: (url: string) => mockGet(url),
    post: jest.fn(),
    patch: jest.fn(),
    delete: jest.fn(),
  },
}));
// unit cost, line and bill total, paid, balance, the total before the change
const FIGURES = ["63.21", "126.42", "40.17", "86.25"];

it("hidden until the eye; one press shows every amount", async () => {
  const { container } = renderWithProviders(
    <CostPage>
      <VendorBillDetailPage />
    </CostPage>,
  );
  await screen.findByText("Bill changed");
  expect(screen.getAllByText("Acme Cola").length).toBeGreaterThan(0);
  for (const f of [...FIGURES, "119.55"]) expect(container.innerHTML).not.toContain(f);
  fireEvent.click(screen.getByRole("button", { name: "Show cost" }));
  for (const f of [...FIGURES, "119.55"]) expect(container.innerHTML).toContain(f);
});

it("editing a draft: a saved line's cost is hidden too, and the edit total", async () => {
  bill.status = "DRAFT";
  const { container } = renderWithProviders(
    <CostPage>
      <VendorBillDetailPage />
    </CostPage>,
  );
  await screen.findByText("Bill changed");
  fireEvent.click(screen.getByRole("button", { name: /^edit( bill)?$/i }));
  expect(screen.getByRole("button", { name: /^Cost, line 1: hidden/ })).toBeInTheDocument();
  expect(container.innerHTML).not.toMatch(/63\.21|126\.42/);
});

/** The real provider (the setting and the rights read included), not the stand-in page the tests above use. */
describe("staff with Invoices & payments and without Pricing", () => {
  const asBookkeeper = (mode: string) => {
    mockMode = mode;
    return renderWithProviders(
      <CostDisplayProvider>
        <VendorBillDetailPage />
      </CostDisplayProvider>,
    );
  };

  it("nothing chosen: every amount shows, as before", async () => {
    bill.status = "RECEIVED";
    const { container } = asBookkeeper("standard");
    await screen.findByText("Bill changed");
    for (const f of [...FIGURES, "119.55"]) expect(container.innerHTML).toContain(f);
  });

  it("nothing chosen: a wrong cost on a draft can be corrected", async () => {
    bill.status = "DRAFT";
    asBookkeeper("standard");
    await screen.findByText("Bill changed");
    fireEvent.click(screen.getByRole("button", { name: /^edit( bill)?$/i }));
    const field = screen.getByDisplayValue("63.21");
    fireEvent.change(field, { target: { value: "64.5" } });
    expect(screen.getByDisplayValue("64.5")).toBeInTheDocument();
  });

  it("the business starts hidden: the eye brings the amounts back", async () => {
    bill.status = "RECEIVED";
    const { container } = asBookkeeper("hidden");
    await screen.findByText("Bill changed");
    for (const f of FIGURES) expect(container.innerHTML).not.toContain(f);
    fireEvent.click(screen.getByRole("button", { name: "Show cost" }));
    for (const f of FIGURES) expect(container.innerHTML).toContain(f);
  });
});
