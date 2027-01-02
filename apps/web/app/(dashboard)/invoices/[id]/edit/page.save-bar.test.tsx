import * as React from "react";
import { fireEvent, renderWithProviders, screen } from "@/test-utils/render";
import userEvent from "@testing-library/user-event";
import EditInvoicePage from "./page";

const updateMutate = jest.fn();
let mockInvoice: Record<string, unknown> | undefined;
const useProductsMock = jest.fn((_args?: unknown) => ({ data: undefined }));

jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "inv-1" }),
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), back: jest.fn() }),
}));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
jest.mock("@/lib/api/invoices", () => ({
  useInvoice: () => ({ data: mockInvoice, isLoading: false, isError: false }),
  useUpdateInvoice: () => ({ mutate: updateMutate, mutateAsync: jest.fn(), isPending: false }),
}));
jest.mock("@/lib/api/invoice-issued-edit", () => ({
  useInvoiceEditPreview: () => ({ mutate: jest.fn(), isPending: false }),
}));
jest.mock("@/lib/api/customers", () => ({
  useCustomers: () => ({ data: undefined }),
  useCustomer: () => ({ data: undefined, isLoading: false }),
  useCustomerPrices: () => ({ data: undefined, isLoading: false }),
}));
jest.mock("@/lib/api/products", () => ({
  useProductsByIds: () => ({ data: [] }),
  useProducts: (a: unknown) => useProductsMock(a),
}));
jest.mock("@/lib/api-client", () => ({ apiClient: { get: jest.fn(), post: jest.fn() } }));
jest.mock("@/components/InlineCreateProductModal", () => ({
  InlineCreateProductModal: () => null,
}));
jest.mock("@/components/BarcodeScannerButton", () => ({ BarcodeScannerButton: () => null }));

const line = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  productId: "p1",
  description: `Item ${id}`,
  qty: 4,
  boxes: null,
  pieces: null,
  unitsPerBox: null,
  unitPrice: 24,
  discount: 0,
  taxRate: 0,
  subtotal: 96,
  ...over,
});
const draft = (items: unknown[], over: Record<string, unknown> = {}) => ({
  id: "inv-1",
  invoiceNumber: "INV-0001",
  customerId: "c1",
  status: "DRAFT",
  issueDate: "2026-09-20T00:00:00.000Z",
  dueDate: "2026-10-20T00:00:00.000Z",
  discount: 0,
  shippingFee: 0,
  items,
  ...over,
});

beforeEach(() => {
  jest.clearAllMocks();
  mockInvoice = draft([line("li-1"), line("li-2")]);
});

describe("W-1870 r2 invoice edit: Save stays in reach", () => {
  it("Save changes and Cancel live in a fixed bar, not the summary card", () => {
    renderWithProviders(<EditInvoicePage />);
    const bar = screen.getByTestId("edit-save-bar");
    expect(bar.className.split(/\s+/)).toContain("fixed");
    expect(bar).toContainElement(screen.getByRole("button", { name: "Save changes" }));
    const cancel = screen.getByRole("link", { name: "Cancel" });
    expect(bar).toContainElement(cancel);
    expect(cancel).toHaveAttribute("href", "/invoices/inv-1");
  });

  it("the bar shows the running Total", () => {
    renderWithProviders(<EditInvoicePage />);
    expect(screen.getByTestId("edit-save-bar")).toHaveTextContent("$192.00");
  });

  it("the bar follows the Line items card and precedes Notes in DOM order", () => {
    renderWithProviders(<EditInvoicePage />);
    const bar = screen.getByTestId("edit-save-bar");
    const add = screen.getByRole("button", { name: /add line item/i });
    const notes = screen.getByText("Notes and terms");
    expect(add.compareDocumentPosition(bar) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(bar.compareDocumentPosition(notes) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("Tab from the last line's Tax % reaches Save in 3 presses or fewer", async () => {
    const user = userEvent.setup();
    renderWithProviders(<EditInvoicePage />);
    const taxes = screen.getAllByLabelText("Tax %");
    taxes[taxes.length - 1].focus();
    const save = screen.getByRole("button", { name: "Save changes" });
    let presses = 0;
    while (document.activeElement !== save && presses < 10) {
      await user.tab();
      presses += 1;
    }
    expect(presses).toBeLessThanOrEqual(3);
  });

  it("Save still sends the update (handler moved, not changed)", async () => {
    const user = userEvent.setup();
    renderWithProviders(<EditInvoicePage />);
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    expect(updateMutate).toHaveBeenCalledTimes(1);
  });

  it("an issued invoice with no order: the primary is Review changes, in the same bar", () => {
    mockInvoice = draft([line("li-1")], { status: "PAID", issuedEditOn: true, editAction: "EDIT" });
    renderWithProviders(<EditInvoicePage />);
    expect(screen.getByTestId("edit-save-bar")).toContainElement(
      screen.getByRole("button", { name: "Review changes" }),
    );
  });

  it("on a sent sale the press can store, so the primary says Save changes", () => {
    mockInvoice = draft([line("li-1")], {
      status: "SENT",
      orderId: "o1",
      issuedEditOn: true,
      editAction: "EDIT",
    });
    renderWithProviders(<EditInvoicePage />);
    expect(screen.getByTestId("edit-save-bar")).toContainElement(
      screen.getByRole("button", { name: "Save changes" }),
    );
    expect(screen.queryByRole("button", { name: "Review changes" })).toBeNull();
  });

  it("the heading carries the invoice number once", () => {
    renderWithProviders(<EditInvoicePage />);
    const h1s = screen.getAllByRole("heading", { level: 1 });
    expect(h1s).toHaveLength(1);
    expect(h1s[0]).toHaveTextContent("Edit invoice INV-0001");
  });

  it.each([
    [240, "sidebar open"],
    [64, "sidebar collapsed"],
  ])("the bar starts at the shell's left edge (%i px, %s)", (left) => {
    const main = document.createElement("main");
    main.id = "main-content";
    main.getBoundingClientRect = () => ({ left, x: left }) as DOMRect;
    document.body.appendChild(main);
    try {
      renderWithProviders(<EditInvoicePage />);
      const bar = screen.getByTestId("edit-save-bar");
      expect(bar.style.left).toBe(`${left}px`);
      expect(bar.className.split(/\s+/)).not.toContain("inset-x-0");
    } finally {
      main.remove();
    }
  });
});

describe("W-4026: the add row stays on screen on Edit invoice", () => {
  const sentSale = () =>
    draft([line("li-1")], {
      status: "SENT",
      orderId: "o1",
      issuedEditOn: true,
      editAction: "EDIT",
    });

  it("Add line item puts the cursor in the new row: typing goes into its search", async () => {
    const user = userEvent.setup();
    renderWithProviders(<EditInvoicePage />);
    await user.click(screen.getByRole("button", { name: "Add line item" }));
    await user.keyboard("Gum");
    const [row, ...more] = screen.getAllByPlaceholderText("Description / product…");
    expect(more).toHaveLength(0); // the two stored lines only search
    expect(row).toHaveValue("Gum");
  });

  it("Add line item twice: two rows, the cursor in the last one", async () => {
    const user = userEvent.setup();
    renderWithProviders(<EditInvoicePage />);
    await user.dblClick(screen.getByRole("button", { name: "Add line item" }));
    const rows = screen.getAllByPlaceholderText("Description / product…");
    expect(rows).toHaveLength(2);
    expect(rows[1]).toHaveFocus();
  });

  it("the second press of a double click that lands elsewhere leaves the cursor in the new row", async () => {
    const user = userEvent.setup();
    renderWithProviders(<EditInvoicePage />);
    await user.click(screen.getByRole("button", { name: "Add line item" }));
    expect(fireEvent.mouseDown(document.body, { detail: 2 })).toBe(false); // stopped
    await user.click(screen.getByRole("button", { name: "Add line item" }));
    expect(fireEvent.mouseDown(document.body, { detail: 1 })).toBe(true); // an ordinary press is not
    expect(fireEvent.mouseDown(document.body, { detail: 2 })).toBe(true);
  });

  it("on a sent sale, Add a charge puts the cursor in the charge's name", async () => {
    mockInvoice = sentSale();
    const user = userEvent.setup();
    renderWithProviders(<EditInvoicePage />);
    await user.click(screen.getByRole("button", { name: "Add a charge" }));
    await user.keyboard("Delivery");
    expect(screen.getByLabelText("Charge name")).toHaveValue("Delivery");
  });

  it("the add row sticks above the Save bar, and not when the lines are locked", () => {
    renderWithProviders(<EditInvoicePage />);
    const classes = screen
      .getByRole("button", { name: "Add line item" })
      .parentElement!.className.split(/\s+/);
    expect(classes).toEqual(
      expect.arrayContaining([
        "sticky",
        "bottom-[calc(var(--rf-bottom-bar-h,0px)-6rem)]",
        "[fieldset:disabled_&]:static",
      ]),
    );
  });
});
