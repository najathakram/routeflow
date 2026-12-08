import * as React from "react";
import userEvent from "@testing-library/user-event";
import { renderWithProviders, screen, within } from "@/test-utils/render";
import type { CreateSaleDto } from "@/lib/api/orders";
import NewInvoicePage from "./page";

/**
 * W-1870 PR-0 V1 (money): a New sale line at quantity 0 was dropped without a word (`soldLinesOf` filtered it out),
 * so a two-line sale issued SENT for the one remaining line. Now Create stays disabled and the row says why.
 */
jest.mock("next/navigation", () => ({ useRouter: () => ({ push: jest.fn() }) }));
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: jest.fn() }),
}));
jest.mock("@/lib/api/customers", () => ({
  useCustomers: () => ({ data: { data: [{ id: "cust-1", businessName: "Acme Co" }] } }),
  useCustomerPrices: () => ({ data: [] }),
}));
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: jest.fn((url: string) =>
      Promise.resolve({
        data: url.startsWith("/products/barcode/")
          ? url.endsWith("049000028911")
            ? { id: "prod-6", name: "Sixpack", pricePerUnit: "10.00", unitsPerBox: 6 }
            : url.endsWith("036000291452")
              ? { id: "prod-2", name: "Gadget", pricePerUnit: "10.00" }
              : { id: "prod-1", name: "Widget", pricePerUnit: "10.00" }
          : url === "/settings"
            ? { taxRate: 0 }
            : {},
      }),
    ),
    post: jest.fn(),
    patch: jest.fn(),
    delete: jest.fn(),
  },
}));
jest.mock("@/lib/api/products", () => ({
  ...jest.requireActual("@/lib/api/products"),
  useProducts: () => ({ data: { data: [] } }),
  useCreateProduct: () => ({ mutate: jest.fn(), mutateAsync: jest.fn(), isPending: false }),
}));
jest.mock("@/lib/api/invoices", () => ({
  ...jest.requireActual("@/lib/api/invoices"),
  useCreateInvoice: () => ({ mutate: jest.fn(), mutateAsync: jest.fn(), isPending: false }),
  useUpdateInvoice: () => ({ mutate: jest.fn(), mutateAsync: jest.fn(), isPending: false }),
  useCreateInvoiceFromOrder: () => ({ mutate: jest.fn(), isPending: false }),
  useInvoiceSettings: () => ({ data: undefined }),
}));
const saleMutate = jest.fn();
jest.mock("@/lib/api/orders", () => ({
  ...jest.requireActual("@/lib/api/orders"),
  useCreateSale: () => ({ mutate: saleMutate, isPending: false }),
  useUninvoicedOrders: () => ({ orders: [], isLoading: false }),
}));
jest.mock("@/lib/api/margin", () => ({
  useMarginConfig: () => ({ data: undefined }),
  floorForCategory: () => null,
}));
jest.mock("@/lib/api/tracked-categories", () => ({ useTrackedCategories: () => ({ data: [] }) }));
let capturedOnScan: ((code: string) => void) | undefined;
jest.mock("@/components/BarcodeScannerButton", () => ({
  BarcodeScannerButton: (props: { onScan: (code: string) => void }) => {
    capturedOnScan = props.onScan;
    return null;
  },
}));
jest.mock("@/components/InlineCreateProductModal", () => ({
  InlineCreateProductModal: () => null,
}));

const PICK_SENTENCE = "Pick a product from the list, or remove this line.";
const WHOLE_SENTENCE = "Enter a whole number of 1 or more.";
const BAR_SENTENCE = "Fix the marked line to create the sale.";
const SENTENCE = "Enter a quantity of 1 or more, or remove this line.";

/** Two lines (Widget, Gadget) at $10.00 each on a New sale for Acme Co; the second line's Qty is then typed. */
async function twoLineSale(secondQty: string) {
  const user = userEvent.setup();
  renderWithProviders(<NewInvoicePage />);
  await user.click(screen.getByRole("button", { name: /new sale/i }));
  await user.click(screen.getByPlaceholderText(/search customers/i));
  await user.click(await screen.findByText("Acme Co"));
  capturedOnScan!("012345678905");
  await screen.findByDisplayValue("Widget");
  await user.click(screen.getByRole("button", { name: /add line item/i }));
  const lastBox = screen.getAllByPlaceholderText(/description \/ product/i).pop()!;
  await user.click(lastBox);
  capturedOnScan!("036000291452");
  await screen.findByDisplayValue("Gadget");
  const qty = screen.getAllByLabelText("Qty")[1];
  await user.clear(qty);
  if (secondQty !== "") await user.type(qty, secondQty);
  await user.tab();
  return user;
}

const createButton = () => screen.getAllByRole("button", { name: /create sale/i })[0];

beforeEach(() => {
  jest.clearAllMocks();
  capturedOnScan = undefined;
});

describe("W-1870 PR-0 V1: a zero-quantity line is never dropped from a sale", () => {
  it("quantity 0: Create is disabled, the row says why, and nothing is posted", async () => {
    const user = await twoLineSale("0");
    expect(screen.getByText(SENTENCE)).toBeInTheDocument();
    expect(createButton()).toBeDisabled();
    await user.click(createButton());
    expect(saleMutate).not.toHaveBeenCalled();
  });

  it("the sentence sits in the zero line's own row, not the first line's", async () => {
    await twoLineSale("0");
    const note = screen.getByText(SENTENCE);
    const rows = screen.getAllByLabelText("Qty").map((q) => q.closest('[class*="grid-cols"]'));
    expect(rows[1]).toContainElement(note);
    expect(rows[0]).not.toContainElement(note);
  });

  it("an emptied quantity is the same as 0", async () => {
    await twoLineSale("");
    expect(screen.getByText(SENTENCE)).toBeInTheDocument();
    expect(createButton()).toBeDisabled();
  });

  it("a negative quantity never reaches the request: the box drops the minus sign or the line is refused", async () => {
    const user = await twoLineSale("-2");
    if (!createButton().hasAttribute("disabled")) await user.click(createButton());
    for (const [body] of saleMutate.mock.calls as [CreateSaleDto][]) {
      for (const item of body.items) expect(item.qty).toBeGreaterThan(0);
    }
  });

  it("a positive quantity still posts both lines, nothing marked", async () => {
    const user = await twoLineSale("3");
    expect(screen.queryByText(SENTENCE)).not.toBeInTheDocument();
    await user.click(createButton());
    const body = saleMutate.mock.calls[0][0] as CreateSaleDto;
    expect(body.items.map((i) => i.qty)).toEqual([1, 3]);
  });

  it("a typed line with no product blocks Create and is never left out of the sale", async () => {
    const user = userEvent.setup();
    renderWithProviders(<NewInvoicePage />);
    await user.click(screen.getByRole("button", { name: /new sale/i }));
    await user.click(screen.getByPlaceholderText(/search customers/i));
    await user.click(await screen.findByText("Acme Co"));
    capturedOnScan!("012345678905");
    await screen.findByDisplayValue("Widget");
    await user.click(screen.getByRole("button", { name: /add line item/i }));
    await user.type(screen.getAllByPlaceholderText(/description \/ product/i)[1], "Gizmo");
    const rate = screen.getAllByLabelText("Unit price")[1];
    await user.clear(rate);
    await user.type(rate, "7");
    await user.tab();
    const create = createButton();
    if (!create.hasAttribute("disabled")) await user.click(create);
    // eslint-disable-next-line no-console
    console.log(
      "OBSERVED_ITEMS",
      JSON.stringify((saleMutate.mock.calls[0]?.[0] as CreateSaleDto)?.items),
    );
    expect(saleMutate).not.toHaveBeenCalled();
    expect(create).toBeDisabled();
    expect(screen.getByText(PICK_SENTENCE)).toBeInTheDocument();
  });

  it("a quantity of 0.5 is refused on the row before Create", async () => {
    const user = await twoLineSale("0.5");
    expect(screen.getByText(WHOLE_SENTENCE)).toBeInTheDocument();
    expect(createButton()).toBeDisabled();
    await user.click(createButton());
    expect(saleMutate).not.toHaveBeenCalled();
  });

  it("a reason sits beside the disabled Create button, and goes when every line is valid", async () => {
    const user = await twoLineSale("0");
    const bar = screen.getByTestId("invoice-action-bar");
    expect(within(bar).getByText(BAR_SENTENCE)).toBeInTheDocument();
    await user.click(within(bar).getByRole("button", { name: /go to the marked line/i }));
    expect(screen.getAllByLabelText("Qty")[1]).toHaveFocus();
    const qty = screen.getAllByLabelText("Qty")[1];
    await user.clear(qty);
    await user.type(qty, "2");
    await user.tab();
    expect(within(bar).queryByText(BAR_SENTENCE)).not.toBeInTheDocument();
    expect(createButton()).toBeEnabled();
  });

  it("Go to the marked line focuses a boxed line's count", async () => {
    const user = userEvent.setup();
    renderWithProviders(<NewInvoicePage />);
    await user.click(screen.getByRole("button", { name: /new sale/i }));
    await user.click(screen.getByPlaceholderText(/search customers/i));
    await user.click(await screen.findByText("Acme Co"));
    capturedOnScan!("049000028911");
    await screen.findByDisplayValue("Sixpack");
    for (const title of ["Boxes", "Extra pieces"]) {
      const box = screen.getByTitle(title);
      await user.clear(box);
      await user.type(box, "0");
    }
    await user.tab();
    const bar = screen.getByTestId("invoice-action-bar");
    await user.click(within(bar).getByRole("button", { name: /go to the marked line/i }));
    const el = document.activeElement as HTMLElement;
    // eslint-disable-next-line no-console
    console.log("OBSERVED_FOCUS", el.tagName, el.getAttribute("title") ?? el.textContent);
    expect(el).toBe(screen.getByTitle("Boxes"));
  });
});
