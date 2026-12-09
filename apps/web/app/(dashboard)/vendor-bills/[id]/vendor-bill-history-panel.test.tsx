import * as React from "react";
import { renderWithProviders, screen } from "@/test-utils/render";
import VendorBillDetailPage from "./page";

/**
 * W-1504 PR1: the supplier-bill detail page mounts the shared History panel for THIS bill. `apiClient` is mocked at
 * the module boundary, routed by URL; the page, its hooks and the panel run for real.
 */
jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "bill-1" }),
  useRouter: () => ({ push: jest.fn(), back: jest.fn(), replace: jest.fn() }),
}));

const bill = {
  id: "bill-1",
  billNumber: "BILL-000001",
  supplierId: "sup-1",
  supplier: { id: "sup-1", name: "Acme Supply" },
  status: "RECEIVED",
  billDate: "2026-12-01",
  dueDate: "2026-12-31",
  totalOwed: 100,
  totalPaid: 0,
  items: [],
  payments: [],
  createdAt: "2026-12-01T10:00:00.000Z",
  updatedAt: "2026-12-01T10:00:00.000Z",
};

const historyEntry = {
  id: "e1",
  at: "2026-12-02T15:04:00.000Z",
  action: "vendor-bill.received",
  label: "Bill received",
  area: "SUPPLIER_BILLS",
  actor: { id: "u1", name: "Pat Admin" },
  bySupport: false,
  via: null,
  before: { status: "DRAFT" },
  after: { status: "RECEIVED" },
  reason: null,
  refs: [],
  source: "AUDIT",
  legacy: false,
};

let historyReply: () => Promise<unknown>;
const mockGet = jest.fn((url: string, _opts?: unknown) => {
  if (url === "/vendor-bills/bill-1") return Promise.resolve({ data: bill });
  if (url === "/audit/history") return historyReply();
  return Promise.resolve({ data: [] });
});
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: (url: string, opts?: unknown) => mockGet(url, opts),
    post: jest.fn(),
    patch: jest.fn(),
    delete: jest.fn(),
  },
}));

describe("VendorBillDetailPage: History panel (W-1504 PR1)", () => {
  it("shows this bill's history, asked by the VendorBill entity type and id", async () => {
    historyReply = () => Promise.resolve({ data: { entries: [historyEntry], nextCursor: null } });
    renderWithProviders(<VendorBillDetailPage />);
    expect(await screen.findByText("Bill received")).toBeInTheDocument();
    expect(screen.getByTestId("audit-history")).toBeInTheDocument();
    expect(mockGet).toHaveBeenCalledWith("/audit/history", {
      params: { entityType: "VendorBill", entityId: "bill-1" },
    });
  });

  it("renders no History card for a reader without the FINANCE group (403)", async () => {
    historyReply = () => Promise.reject({ response: { status: 403 } });
    renderWithProviders(<VendorBillDetailPage />);
    expect((await screen.findAllByText("BILL-000001")).length).toBeGreaterThan(0);
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.queryByTestId("audit-history")).not.toBeInTheDocument();
  });
});
