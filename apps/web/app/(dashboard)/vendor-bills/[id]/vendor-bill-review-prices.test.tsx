import * as React from "react";
import { cleanup } from "@testing-library/react";
import { renderWithProviders, screen } from "@/test-utils/render";
import VendorBillDetailPage from "./page";

/** W-3739: a received bill leads to its products' selling prices; only a link, only with the pricing right. */
let mockDenied: string[] = [];
jest.mock("@/lib/api/my-permissions", () => ({
  ...jest.requireActual("@/lib/api/my-permissions"),
  useDeniedGroups: () => mockDenied,
  useDeniedGroupsState: () => ({ denied: mockDenied, pending: false }),
  usePermissionsReadFailed: () => false,
  useMaySeeCost: () => !mockDenied.includes("PRICING"),
}));
jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "bill-1" }),
  useRouter: () => ({ push: jest.fn(), back: jest.fn(), replace: jest.fn() }),
}));

let bill: Record<string, unknown> = {
  id: "bill-1",
  billNumber: "BILL-000001",
  supplierId: "sup-1",
  supplier: { id: "sup-1", name: "Acme Supply" },
  status: "RECEIVED",
  receivedDate: "2026-12-02",
  billDate: "2026-12-01",
  dueDate: "2026-12-31",
  totalOwed: 100,
  totalPaid: 0,
  items: [],
  payments: [],
  createdAt: "2026-12-01T10:00:00.000Z",
  updatedAt: "2026-12-01T10:00:00.000Z",
};

jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: (url: string) => Promise.resolve({ data: url === "/vendor-bills/bill-1" ? bill : [] }),
    post: jest.fn(),
    patch: jest.fn(),
    delete: jest.fn(),
  },
}));

const base = bill;
const line = (id: string, name: string) => ({
  id: `line-${id}`,
  productId: id,
  description: name,
  product: { id, name },
  qty: 1,
  unitCost: 1,
  total: 1,
});
const ONE = [line("p1", "Acme Cola")];
const TWO = [...ONE, line("p2", "Acme Tea")];

async function open(over: Record<string, unknown>) {
  bill = { ...base, ...over };
  renderWithProviders(<VendorBillDetailPage />);
  await screen.findAllByText("Acme Cola");
}
const header = () => screen.queryByRole("link", { name: "Review selling prices" });
const named = (name: string) => screen.queryByRole("link", { name })?.getAttribute("href") ?? null;

it("links received, part paid and paid bills; never a draft, a void one or without the right", async () => {
  for (const status of ["RECEIVED", "PARTIAL", "PAID"]) {
    await open({ status, items: ONE });
    expect(header()).toHaveAttribute("href", "/products/p1");
    expect(named("Acme Cola")).toBe("/products/p1");
    cleanup();
  }
  await open({ items: TWO });
  expect(header()).toBeNull();
  expect([named("Acme Cola"), named("Acme Tea")]).toEqual(["/products/p1", "/products/p2"]);
  cleanup();
  for (const over of [{ status: "DRAFT" }, { status: "VOID" }, { denied: ["PRICING"] }]) {
    mockDenied = (over as { denied?: string[] }).denied ?? [];
    await open({ ...over, items: ONE });
    expect(header()).toBeNull();
    expect(named("Acme Cola")).toBeNull();
    cleanup();
  }
});
