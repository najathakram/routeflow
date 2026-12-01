import * as React from "react";
import userEvent from "@testing-library/user-event";
import { roundMoney, sumInvoiceTotals } from "@routeflow/pricing";
import { renderWithProviders, screen } from "@/test-utils/render";
import { fmt } from "@/lib/formatting";
import { newDocumentDiscountBase } from "@/lib/discount-tax-base";
import type { CreateSaleDto } from "@/lib/api/orders";
import NewInvoicePage from "./page";

/**
 * C-7: on the "New sale" path the composer showed a line Discount, a line Tax checkbox and a footer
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
const TAX_PERCENT = 10;
const UNIT_PRICE = 10;
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: jest.fn((url: string) =>
      Promise.resolve({
        data: url.startsWith("/products/barcode/")
          ? { id: "prod-1", name: "Widget", pricePerUnit: "10.00" }
          : url === "/settings"
            ? { taxRate: 10 }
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

/**
 * The total the server saves for this request: `orderTotalsOf` in apps/api/src/orders/order-totals.ts
 * stamps the tenant rate on every line and calls this same pricing function with the request's
 * `discountAmount` and `shippingFee`. Every line here is the $10.00 Widget.
 */
function savedTotal(body: CreateSaleDto, isTaxExempt: boolean): number {
  return sumInvoiceTotals(
    body.items.map((i) => ({
      subtotal: roundMoney(UNIT_PRICE * i.qty),
      taxRate: TAX_PERCENT / 100,
    })),
    {
      discount: body.discountAmount ?? 0,
      shipping: body.shippingFee ?? 0,
      isTaxExempt,
      discountBase: newDocumentDiscountBase(),
    },
  ).total;
}

/** Every "Total" figure the composer shows (the line-items footer and the summary card). */
function totalsOnScreen(): string[] {
  return screen.getAllByText(/^Total$/).map((el) => el.nextElementSibling?.textContent ?? "");
}

async function openForm(basis: RegExp) {
  const user = userEvent.setup();
  renderWithProviders(<NewInvoicePage />);
  await user.click(screen.getByRole("button", { name: basis }));
  await user.click(screen.getByPlaceholderText(/search customers/i));
  await user.click(await screen.findByText("Acme Co"));
  capturedOnScan!("012345678905");
  await screen.findByDisplayValue("Widget");
  return user;
}

async function typeAdjustment(user: ReturnType<typeof userEvent.setup>, value: string) {
  const input = screen.getByText("Adjustment").parentElement!.querySelector("input")!;
  await user.clear(input);
  await user.type(input, value);
  await user.tab();
}

async function submitSale(user: ReturnType<typeof userEvent.setup>): Promise<CreateSaleDto> {
  await user.click(screen.getAllByRole("button", { name: /create sale/i })[0]);
  expect(saleMutate).toHaveBeenCalledTimes(1);
  return saleMutate.mock.calls[0][0] as CreateSaleDto;
}

beforeEach(() => {
  jest.clearAllMocks();
  capturedOnScan = undefined;
  mockCustomer = { id: "cust-1", businessName: "Acme Co" };
});

describe("C-7: New sale, the total on screen is the total the server saves", () => {
  it("a surcharge Adjustment is sent as shippingFee, and every line is taxed on screen", async () => {
    const user = await openForm(/new sale/i);
    await typeAdjustment(user, "5");
    // $10.00 + 10% tax $1.00 + $5.00 surcharge (never taxed).
    expect(new Set(totalsOnScreen())).toEqual(new Set([fmt(16)]));
    const body = await submitSale(user);
    expect(body.shippingFee).toBe(5);
    expect(body.discountAmount).toBeUndefined();
    expect(savedTotal(body, false)).toBe(16);
  });

  it("a discount Adjustment is still sent as discountAmount, and the screen matches the save", async () => {
    const user = await openForm(/new sale/i);
    await typeAdjustment(user, "-2");
    const body = await submitSale(user);
    expect(body.discountAmount).toBe(2);
    expect(body.shippingFee).toBeUndefined();
    const saved = savedTotal(body, false);
    expect(saved).toBeGreaterThan(8); // the server taxes the line; $8.00 would be the untaxed preview
    expect(new Set(totalsOnScreen())).toEqual(new Set([fmt(saved)]));
  });

  it("a tax-exempt customer's sale shows no tax, like the server", async () => {
    mockCustomer = { id: "cust-1", businessName: "Acme Co", isTaxExempt: true };
    const user = await openForm(/new sale/i);
    await typeAdjustment(user, "5");
    expect(new Set(totalsOnScreen())).toEqual(new Set([fmt(15)]));
    const body = await submitSale(user);
    expect(savedTotal(body, true)).toBe(15);
  });

  it("offers no line Discount and no line Tax checkbox, which a sale cannot carry", async () => {
    await openForm(/new sale/i);
    expect(screen.queryByLabelText("Line discount")).not.toBeInTheDocument();
    expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
    expect(screen.queryByText("Discount", { selector: "span.text-right" })).not.toBeInTheDocument();
  });

  it("Other charge keeps its line Discount and Tax checkbox (an invoice line carries both)", async () => {
    await openForm(/other charge/i);
    expect(screen.getByLabelText("Line discount")).toBeInTheDocument();
    expect(screen.getByRole("checkbox")).toBeInTheDocument();
  });
});
