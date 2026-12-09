import * as React from "react";

import { renderWithProviders, screen } from "@/test-utils/render";
import EditInvoicePage from "./page";

const updateMutate = jest.fn();
let mockInvoice: Record<string, unknown> | undefined;
let mockPending = false;
let mockLoading = false;
const mockSetTitle = jest.fn();
const setTitleMock = mockSetTitle;

jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "inv-1" }),
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), back: jest.fn() }),
}));
let mockDrafts: unknown[] = [];
jest.mock("@/lib/api/drafts", () => ({ useDrafts: () => ({ data: mockDrafts }) }));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: mockSetTitle }) }));
jest.mock("@/lib/api/invoices", () => ({
  useInvoice: () => ({ data: mockInvoice, isLoading: mockLoading, isError: false }),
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
  mockLoading = false;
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

  it("row 1: the parked-drafts pill lives in the Save bar's slot, so the page reserves no pill room", () => {
    Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
      configurable: true,
      get: () => 80,
    });
    mockDrafts = [{ id: "d1" }];
    const main = document.createElement("div");
    main.id = "main-content";
    document.body.appendChild(main);
    renderWithProviders(<EditInvoicePage />);
    expect(main.style.getPropertyValue("scroll-padding-bottom")).toBe("96px");
    expect(screen.getByTestId("edit-page-root").style.paddingBottom).toBe("104px");
    const slot = screen.getByTestId("draft-dock-slot");
    expect(screen.getByTestId("edit-save-bar")).toContainElement(slot);
  });

  it("row 2: the md row aligns its cells to the top, so Unit price aids do not drag the input off the row", () => {
    renderWithProviders(<EditInvoicePage />);
    const row = screen.getByRole("button", { name: "Remove line" }).closest(".grid")!;
    const c = row.className.split(/\s+/);
    expect(c).toContain("md:items-start");
    expect(c).not.toContain("md:items-center");
    // the Amount cell and Remove button top-align with the 36px inputs: no self-center at md
    const amount = screen.getByTestId("line-amount").className.split(/\s+/);
    expect(amount).not.toContain("self-center");
    expect(amount).toEqual(expect.arrayContaining(["md:self-start", "md:pt-2"]));
    const rm = screen.getByRole("button", { name: "Remove line" }).className.split(/\s+/);
    expect(rm).toEqual(expect.arrayContaining(["md:self-start", "md:mt-1.5"]));
  });

  it("row 3: at 768 the Description keeps at least 156px (fixed tracks + gaps leave it >= 156 of the 672px card) and the header uses the same template", () => {
    renderWithProviders(<EditInvoicePage />);
    const row = screen.getByRole("button", { name: "Remove line" }).closest(".grid")!;
    const tpl = row.className.split(/\s+/).find((c) => c.startsWith("md:grid-cols-["))!;
    expect(tpl).toBe("md:grid-cols-[minmax(140px,1fr)_68px_140px_70px_60px_80px_28px]");
    expect(fixedTrackPx(tpl) + 36).toBeLessThanOrEqual(672 - 156);
    // money cells never shrink below what "$12,345.67" and a 4-decimal tax need
    const tracks = tpl
      .replace(/^md:grid-cols-\[/, "")
      .replace(/\]$/, "")
      .split("_");
    expect(Number(tracks[2].replace("px", ""))).toBeGreaterThanOrEqual(140); // Unit price: 128px of text for "Dec 18", "/ dozen", "/ bottle"
    expect(Number(tracks[5].replace("px", ""))).toBeGreaterThanOrEqual(80); // Amount
    expect(row.className).toContain("md:gap-1.5");
    const header = screen.getByText("Description").parentElement!;
    expect(header.className).toContain(tpl);
  });

  it("row 4: the page renders no second back control (header Go back and the bar's Cancel cover it); the H1 stays", () => {
    renderWithProviders(<EditInvoicePage />);
    expect(screen.queryByRole("link", { name: /INV-0001/ })).toBeNull();
    expect(
      screen.getAllByRole("link").filter((l) => l.getAttribute("href") === "/invoices/inv-1"),
    ).toHaveLength(1);
    expect(screen.getByRole("link", { name: "Cancel" })).toHaveAttribute("href", "/invoices/inv-1");
    expect(
      screen.getByRole("heading", { level: 1, name: "Edit invoice INV-0001" }),
    ).toBeInTheDocument();
    expect(mockSetTitle).toHaveBeenCalledWith("INV-0001", { pageHasH1: true });
  });

  it("row 5: the Summary rail card is sticky from xl, so the Total cannot scroll away; the bar total hides at xl", () => {
    renderWithProviders(<EditInvoicePage />);
    const barTotal = screen.getByTestId("edit-save-bar").querySelector("[data-bar-total]")!;
    expect(barTotal.className.split(/\s+/)).toContain("xl:hidden");
    const card = screen.getByTestId("invoice-summary-card").className.split(/\s+/);
    expect(card).toEqual(expect.arrayContaining(["xl:sticky", "xl:self-start", "xl:top-4"]));
    expect(screen.getByTestId("invoice-summary-card")).toHaveTextContent("Total");
  });

  it("row 6: a boxed line's box/pcs labels fit the 68px Qty cell (input min 36 + gap 4 + label)", () => {
    mockInvoice = {
      ...draft(),
      items: [{ ...(draft().items[0] as object), qty: 50, boxes: 2, pieces: 2, unitsPerBox: 24 }],
    };
    renderWithProviders(<EditInvoicePage />);
    const boxes = screen.getByLabelText("Boxes");
    const cls = boxes.className.split(/\s+/);
    expect(cls).toContain("min-w-[36px]");
    expect(cls).not.toContain("min-w-[44px]");
  });

  it("row 7: Disc. $ keeps its last digit in the 70px track (md:px-1.5)", () => {
    renderWithProviders(<EditInvoicePage />);
    const cls = screen.getByLabelText("Disc. $").className.split(/\s+/);
    expect(cls).toContain("md:px-1.5");
  });

  it("row 8: the Save bar's button group stays at the right edge when the bar wraps (ml-auto)", () => {
    renderWithProviders(<EditInvoicePage />);
    const group = screen.getByRole("button", { name: "Save changes" }).parentElement!;
    expect(group.className.split(/\s+/)).toContain("ml-auto");
  });

  it("row 9: the Adjustments labels sit 12px (mb-1.5, as every other card) above their inputs", () => {
    renderWithProviders(<EditInvoicePage />);
    const label = screen.getByText("Invoice discount ($)");
    expect(label.className.split(/\s+/)).toContain("mb-1.5");
    expect(screen.getByText("Shipping fee ($)").className.split(/\s+/)).toContain("mb-1.5");
  });

  it("row 10: while the invoice loads the drafts slot is already mounted (hidden), so the dock never floats then jumps", () => {
    mockLoading = true;
    mockInvoice = undefined;
    renderWithProviders(<EditInvoicePage />);
    const slot = screen.getByTestId("draft-dock-slot");
    expect(slot.parentElement!.className.split(/\s+/)).toContain("hidden");
  });
});
