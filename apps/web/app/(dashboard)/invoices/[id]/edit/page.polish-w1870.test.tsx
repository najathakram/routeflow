import * as React from "react";

import { renderWithProviders, screen } from "@/test-utils/render";
import EditInvoicePage from "./page";

const updateMutate = jest.fn();
let mockInvoice: Record<string, unknown> | undefined;
let mockPending = false;

jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "inv-1" }),
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), back: jest.fn() }),
}));
let mockDrafts: unknown[] = [];
jest.mock("@/lib/api/drafts", () => ({ useDrafts: () => ({ data: mockDrafts }) }));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
jest.mock("@/lib/api/invoices", () => ({
  useInvoice: () => ({ data: mockInvoice, isLoading: false, isError: false }),
  useUpdateInvoice: () => ({
    mutate: updateMutate,
    mutateAsync: jest.fn(),
    isPending: mockPending,
  }),
}));
jest.mock("@/lib/api/customers", () => ({
  useCustomers: () => ({ data: undefined }),
  useCustomer: () => ({ data: undefined, isLoading: false }),
  useCustomerPrices: () => ({ data: undefined, isLoading: false }),
}));
jest.mock("@/lib/api/products", () => ({
  useProductsByIds: () => ({ data: [] }),
  useProducts: () => ({ data: undefined }),
}));
jest.mock("@/lib/api-client", () => ({ apiClient: { get: jest.fn(), post: jest.fn() } }));
jest.mock("@/components/InlineCreateProductModal", () => ({
  InlineCreateProductModal: () => null,
}));
jest.mock("@/components/BarcodeScannerButton", () => ({ BarcodeScannerButton: () => null }));

const draft = () => ({
  id: "inv-1",
  invoiceNumber: "INV-0001",
  customerId: "c1",
  status: "DRAFT",
  issueDate: "2026-09-20T00:00:00.000Z",
  dueDate: "2026-10-20T00:00:00.000Z",
  discount: 0,
  shippingFee: 0,
  items: [
    {
      id: "li-1",
      productId: "p1",
      description: "Item",
      qty: 4,
      boxes: null,
      pieces: null,
      unitsPerBox: null,
      unitPrice: 24,
      discount: 0,
      taxRate: 0,
      subtotal: 96,
    },
  ],
});

beforeEach(() => {
  jest.clearAllMocks();
  mockPending = false;
  mockDrafts = [];
  mockInvoice = draft();
});

/** The fixed tracks of the md line template, summed with its gaps (6 gaps of gap-1.5 = 36px). */
function fixedTrackPx(template: string): number {
  const inner = template.replace(/^md:grid-cols-\[/, "").replace(/\]$/, "");
  return inner
    .split("_")
    .map((t) => (t.endsWith("px") ? Number(t.slice(0, -2)) : 0))
    .reduce((a, b) => a + b, 0);
}

describe("W-1870 r2 edit polish (apple-ux recheck 22.2/28)", () => {
  const original = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight");
  afterEach(() => {
    if (original) Object.defineProperty(HTMLElement.prototype, "offsetHeight", original);
    document.getElementById("main-content")?.remove();
  });

  it("row 1: parked drafts reserve room beside the Save bar (scroll-padding and page padding grow by the pill)", () => {
    Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
      configurable: true,
      get: () => 80,
    });
    mockDrafts = [{ id: "d1" }];
    const main = document.createElement("div");
    main.id = "main-content";
    document.body.appendChild(main);
    renderWithProviders(<EditInvoicePage />);
    expect(main.style.getPropertyValue("scroll-padding-bottom")).toBe("160px"); // 80 + 16 + 64
    const pad = screen.getByTestId("edit-page-root").style.paddingBottom;
    expect(pad).toBe("168px"); // 80 + 24 + 64
  });

  it("row 1: no drafts, no extra room", () => {
    Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
      configurable: true,
      get: () => 80,
    });
    const main = document.createElement("div");
    main.id = "main-content";
    document.body.appendChild(main);
    renderWithProviders(<EditInvoicePage />);
    expect(main.style.getPropertyValue("scroll-padding-bottom")).toBe("96px");
    expect(screen.getByTestId("edit-page-root").style.paddingBottom).toBe("104px");
  });

  it("row 2: the md row aligns its cells to the top, so Unit price aids do not drag the input off the row", () => {
    renderWithProviders(<EditInvoicePage />);
    const row = screen.getByRole("button", { name: "Remove line" }).closest(".grid")!;
    const c = row.className.split(/\s+/);
    expect(c).toContain("md:items-start");
    expect(c).not.toContain("md:items-center");
  });

  it("row 3: at 768 the Description keeps at least 200px (fixed tracks + gaps leave it >= 200 of the ~638px card) and the header uses the same template", () => {
    renderWithProviders(<EditInvoicePage />);
    const row = screen.getByRole("button", { name: "Remove line" }).closest(".grid")!;
    const tpl = row.className.split(/\s+/).find((c) => c.startsWith("md:grid-cols-["))!;
    expect(fixedTrackPx(tpl) + 36).toBeLessThanOrEqual(638 - 200);
    // money cells never shrink below what "$12,345.67" and a 4-decimal tax need
    const tracks = tpl
      .replace(/^md:grid-cols-\[/, "")
      .replace(/\]$/, "")
      .split("_");
    expect(Number(tracks[2].replace("px", ""))).toBeGreaterThanOrEqual(104); // Unit price
    expect(Number(tracks[5].replace("px", ""))).toBeGreaterThanOrEqual(80); // Amount
    expect(row.className).toContain("md:gap-1.5");
    const header = screen.getByText("Description").parentElement!;
    expect(header.className).toContain(tpl);
  });

  it("row 4: the back link names the destination and does not repeat Edit invoice; the H1 stays", () => {
    renderWithProviders(<EditInvoicePage />);
    const back = screen.getByRole("link", { name: /INV-0001/ });
    expect(back).toHaveTextContent("Invoice INV-0001");
    expect(back.textContent).not.toMatch(/edit invoice/i);
    expect(screen.getByRole("heading", { level: 1, name: "Edit invoice" })).toBeInTheDocument();
  });

  it("row 5: the bar's Total hides at xl, where the summary rail shows it", () => {
    renderWithProviders(<EditInvoicePage />);
    const barTotal = screen.getByTestId("edit-save-bar").querySelector("[data-bar-total]")!;
    expect(barTotal.className.split(/\s+/)).toContain("xl:hidden");
    expect(screen.getByText("Invoice summary").closest(".space-y-4, div")).not.toBeNull();
  });
});
