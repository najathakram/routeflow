import * as React from "react";
import userEvent from "@testing-library/user-event";
import { computeInvoiceTotals, saleTotals } from "@routeflow/pricing";
import { act, renderWithProviders, screen, waitFor } from "@/test-utils/render";
import { fmt } from "@/lib/formatting";
import { newDocumentDiscountBase } from "@/lib/discount-tax-base";
import type { CreateSaleDto } from "@/lib/api/orders";
import NewInvoicePage from "./page";

/**
 * C-7 / W-1755: on the "New sale" path the composer showed a line Discount, a line Tax checkbox and a footer
 * Adjustment, but the sale request carried only a negative Adjustment (as `discountAmount`). The total
 * on screen could then differ from the total the server saves. A sale is an order: its line has no
 * discount or per-line tax slot, and the server taxes every line at the tenant rate unless the
 * customer is exempt, then adds `shippingFee` untaxed. So the sale path sends a surcharge as
 * `shippingFee`, hides the two line fields, and previews tax the way the server computes it.
 */
jest.mock("next/navigation", () => ({ useRouter: () => ({ push: jest.fn() }) }));
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: jest.fn() }),
}));
let mockCustomer: { id: string; businessName: string; isTaxExempt?: boolean };
jest.mock("@/lib/api/customers", () => ({
  useCustomers: () => ({ data: { data: [mockCustomer] } }),
  useCustomerPrices: () => ({ data: [] }),
}));
const TAX_PERCENT = 8;
const UNIT_PRICE = 10;
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: jest.fn((url: string) =>
      Promise.resolve({
        data: url.startsWith("/products/barcode/")
          ? url.endsWith("036000291452")
            ? { id: "prod-2", name: "Gadget", pricePerUnit: "10.00" }
            : { id: "prod-1", name: "Widget", pricePerUnit: "10.00" }
          : url === "/settings"
            ? { taxRate: 8 }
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
const invoiceMutate = jest.fn();
jest.mock("@/lib/api/invoices", () => ({
  ...jest.requireActual("@/lib/api/invoices"),
  useCreateInvoice: () => ({ mutate: invoiceMutate, mutateAsync: jest.fn(), isPending: false }),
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
// Every line has its own scanner and `capturedOnScan` is whichever rendered last. Keyed by the line's input, so in
// mount order: the last entry is the newest line's.
const lineScanners = new Map<unknown, (code: string) => void>();
jest.mock("@/components/BarcodeScannerButton", () => ({
  BarcodeScannerButton: (props: { onScan: (code: string) => void; inputRef?: unknown }) => {
    capturedOnScan = props.onScan;
    lineScanners.set(props.inputRef, props.onScan);
    return null;
  },
}));
jest.mock("@/components/InlineCreateProductModal", () => ({
  InlineCreateProductModal: () => null,
}));

/**
 * The total the server saves for this request: `orderTotalsOf` (apps/api/src/orders/order-totals.ts) stamps the tenant
 * rate on every line and runs the `sumInvoiceTotals` formula `saleTotals` shares, with the request's `discountAmount`
 * and `shippingFee`. Every line here is the $10.00 Widget (a plain, non-regulated product).
 */
function saved(body: CreateSaleDto, isTaxExempt: boolean) {
  return saleTotals(
    body.items.map((i) => ({ unitPrice: UNIT_PRICE, qty: i.qty })),
    {
      taxRate: TAX_PERCENT / 100,
      isTaxExempt,
      discount: body.discountAmount ?? 0,
      shipping: body.shippingFee ?? 0,
      discountBase: newDocumentDiscountBase(),
    },
  );
}

/** The Total the composer shows: the action bar's (below xl) and the summary card's (from xl, PR-9); both must be the saved one. */
function totalsOnScreen(): string[] {
  const card = screen.getByText("Total", { selector: "dt" });
  expect(screen.queryAllByText(/^Total$/)).toHaveLength(1);
  return [
    screen.getByText("Total amount").nextElementSibling?.textContent ?? "",
    card.nextElementSibling?.textContent ?? "",
  ];
}

/** The summary card's tax figure; a zero-tax footer shows no tax row at all. */
function taxOnScreen(): string {
  const dl = screen.getByText("Subtotal", { selector: "dt" }).closest("dl")!;
  const label = Array.from(dl.querySelectorAll("dt")).find((dt) =>
    /^Tax/.test(dt.textContent ?? ""),
  );
  return label?.nextElementSibling?.textContent ?? fmt(0);
}

async function openForm(basis: RegExp) {
  const user = userEvent.setup();
  renderWithProviders(<NewInvoicePage />);
  await user.click(await screen.findByRole("button", { name: basis }));
  await user.click(screen.getByPlaceholderText(/search customers/i));
  await user.click(await screen.findByText("Acme Co"));
  capturedOnScan!("012345678905");
  await screen.findByDisplayValue("Widget");
  return user;
}

/** A line's Tax box starts unticked; an operator who ticks it expects the 8% on screen (it only exists off the sale basis). */
async function tickLineTax(user: ReturnType<typeof userEvent.setup>) {
  const box = screen.queryByRole("checkbox") as HTMLInputElement | null;
  if (box && !box.checked) await user.click(box);
}

async function typeAdjustment(user: ReturnType<typeof userEvent.setup>, value: string) {
  const input = screen.getByText("Adjustment").parentElement!.querySelector("input")!;
  await user.clear(input);
  await user.type(input, value);
  await user.tab();
}

async function submitSale(user: ReturnType<typeof userEvent.setup>): Promise<CreateSaleDto> {
  await user.click(screen.getAllByRole("button", { name: /issue invoice/i })[0]);
  expect(saleMutate).toHaveBeenCalledTimes(1);
  return saleMutate.mock.calls[0][0] as CreateSaleDto;
}

/** The footer figures must be the ones the server saves for the body the screen posts. */
function expectFooterIsSaved(body: CreateSaleDto, isTaxExempt: boolean) {
  const s = saved(body, isTaxExempt);
  expect(new Set(totalsOnScreen())).toEqual(new Set([fmt(s.total)]));
  expect(taxOnScreen()).toBe(fmt(s.tax));
}

beforeEach(() => {
  jest.clearAllMocks();
  capturedOnScan = undefined;
  lineScanners.clear();
  mockCustomer = { id: "cust-1", businessName: "Acme Co" };
});

describe("W-1755: New sale, the total on screen is the total the server saves", () => {
  it("REG-W-1755-SURCHARGE: a +5.00 Adjustment is posted as shippingFee, footer 15.80 = saved 15.80", async () => {
    const user = await openForm(/^new invoice/i);
    await tickLineTax(user);
    await typeAdjustment(user, "5");
    const body = await submitSale(user);
    expectFooterIsSaved(body, false);
    expect(body.shippingFee).toBe(5);
    expect(saved(body, false).total).toBe(15.8);
  });

  it("REG-W-1755-TAX-UNTICK: a sale line has no Tax checkbox, so tax can not be unticked off the footer", async () => {
    const user = await openForm(/^new invoice/i);
    const box = screen.queryByRole("checkbox") as HTMLInputElement | null;
    if (box?.checked) await user.click(box); // the operator unticks Tax on the line
    const body = await submitSale(user);
    expectFooterIsSaved(body, false); // tax 0.80, total 10.80
    expect(saved(body, false).total).toBe(10.8);
    expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
  });

  it("REG-W-1755-LINE-DISCOUNT: a $2.00 line discount typed on Other charge never reaches the sale footer", async () => {
    const user = await openForm(/fee or correction/i);
    await tickLineTax(user);
    await user.type(screen.getByLabelText("Line discount"), "2");
    await user.click(screen.getByRole("button", { name: "Change" }));
    await user.click(await screen.findByRole("button", { name: /^new invoice/i }));
    const body = await submitSale(user);
    expectFooterIsSaved(body, false); // 10.80, not the discounted 8.64
    // and the hidden value is gone, so Save draft / Create invoice can never post it
    await user.click(screen.getByRole("button", { name: "Change" }));
    await user.click(
      await screen.findByRole("button", { name: /^fee or correction \(no products\)$/i }),
    );
    expect((screen.getByLabelText("Line discount") as HTMLInputElement).value).toBe("");
  });

  it("REG-W-1755-EXEMPT: a tax-exempt customer's footer shows no tax, like the server", async () => {
    mockCustomer = { id: "cust-1", businessName: "Acme Co", isTaxExempt: true };
    const user = await openForm(/^new invoice/i);
    await tickLineTax(user);
    const body = await submitSale(user);
    expectFooterIsSaved(body, true); // tax 0.00, total 10.00
    expect(saved(body, true).total).toBe(10);
  });

  it("a line added AFTER choosing New sale is taxed on screen like the server, with no Tax box to untick", async () => {
    const user = await openForm(/^new invoice/i);
    await user.click(screen.getAllByRole("button", { name: /add line item/i })[0]);
    Array.from(lineScanners.values()).pop()!("036000291452");
    await screen.findByDisplayValue("Gadget");
    expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
    const body = await submitSale(user);
    expect(body.items).toHaveLength(2);
    expectFooterIsSaved(body, false); // 2 x $10.00 + 8% = $21.60
    expect(saved(body, false).total).toBe(21.6);
  });

  it("a discount Adjustment (-3.00) is posted as discountAmount only, and the footer matches the save", async () => {
    const user = await openForm(/^new invoice/i);
    await tickLineTax(user);
    await typeAdjustment(user, "-3");
    const body = await submitSale(user);
    expect(body.discountAmount).toBe(3);
    expect(body).not.toHaveProperty("shippingFee");
    expectFooterIsSaved(body, false);
  });

  it("no Adjustment posts neither discountAmount nor shippingFee", async () => {
    const user = await openForm(/^new invoice/i);
    await tickLineTax(user);
    const body = await submitSale(user);
    expect(body).not.toHaveProperty("shippingFee");
    expect(body).not.toHaveProperty("discountAmount");
    expectFooterIsSaved(body, false);
  });

  it("offers no line Discount cell and no Tax checkbox, which a sale cannot carry", async () => {
    await openForm(/^new invoice/i);
    expect(screen.queryByLabelText("Line discount")).not.toBeInTheDocument();
    expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
    expect(screen.queryByText("Discount", { selector: "span.text-right" })).not.toBeInTheDocument();
  });

  it("Other charge keeps its Discount and Tax cells, which count in its footer, and posts a surcharge", async () => {
    const user = await openForm(/fee or correction/i);
    expect(screen.getByRole("checkbox")).toBeInTheDocument();
    const taxable = (screen.getByRole("checkbox") as HTMLInputElement).checked;
    await user.type(screen.getByLabelText("Line discount"), "2");
    await typeAdjustment(user, "5");
    const want = computeInvoiceTotals([{ unitPrice: UNIT_PRICE, qty: 1, discount: 2, taxable }], {
      discount: 0,
      shipping: 5,
      taxRate: TAX_PERCENT / 100,
      discountBase: newDocumentDiscountBase(),
    });
    expect(new Set(totalsOnScreen())).toEqual(new Set([fmt(want.total)]));
    await user.click(screen.getByRole("button", { name: /save as draft/i }));
    await waitFor(() => expect(invoiceMutate).toHaveBeenCalled());
    expect(invoiceMutate.mock.calls[0][0]).toMatchObject({ shippingFee: 5 });
  });

  it("Other charge posts a discount Adjustment as `discount` and a surcharge as `shippingFee`, same values as before", async () => {
    const user = await openForm(/fee or correction/i);
    await typeAdjustment(user, "-3");
    await user.click(screen.getByRole("button", { name: /save as draft/i }));
    await waitFor(() => expect(invoiceMutate).toHaveBeenCalledTimes(1));
    const body = invoiceMutate.mock.calls[0][0] as Record<string, unknown>;
    expect(body.discount).toBe(3);
    expect(body).not.toHaveProperty("shippingFee");
    expect(body).not.toHaveProperty("discountAmount");
  });

  it("Try again after an unknown outcome resends a body identical to the first, shippingFee included", async () => {
    const user = await openForm(/^new invoice/i);
    await typeAdjustment(user, "5");
    const first = await submitSale(user);
    act(() =>
      (saleMutate.mock.calls[0][1] as { onError: (e: unknown) => void }).onError({
        response: { status: 500, data: { statusCode: 500 } },
      }),
    );
    await user.click(await screen.findByRole("button", { name: /try again/i }));
    await waitFor(() => expect(saleMutate).toHaveBeenCalledTimes(2));
    expect(saleMutate.mock.calls[1][0]).toEqual(saleMutate.mock.calls[0][0]);
    expect(saleMutate.mock.calls[1][0]).toMatchObject({ shippingFee: 5 });
    expect(first.shippingFee).toBe(5);
  });
});
