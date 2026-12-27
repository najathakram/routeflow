import * as React from "react";
import userEvent from "@testing-library/user-event";
import { renderWithProviders, screen, waitFor, within } from "@/test-utils/render";
import type { PriceSummaryResponse } from "@/lib/api/price-history";
import NewInvoicePage from "./page";

/**
 * I-214 RF-INV-01 / RF-INV-04: the customer's last prices on the New sale and Other charge form.
 * Harness copied from page.special-override.test.tsx. `price-summary` is answered per customer by
 * `mockSummary`, so a test can hold one customer's answer back.
 */

jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn() }),
}));

let mockCustomers: Array<Record<string, unknown>> = [];
const mockToast = jest.fn();
jest.mock("@/lib/api/customers", () => ({
  useCustomers: () => ({ data: { data: mockCustomers } }),
  useCustomerPrices: () => ({ data: [] }),
}));

let mockSearchProducts: Array<Record<string, unknown>> = [];
jest.mock("@/lib/api/products", () => ({
  ...jest.requireActual("@/lib/api/products"),
  useProducts: () => ({ data: { data: mockSearchProducts } }),
  useCreateProduct: () => ({ mutate: jest.fn(), mutateAsync: jest.fn(), isPending: false }),
}));

jest.mock("@/lib/api/invoices", () => ({
  ...jest.requireActual("@/lib/api/invoices"),
  useCreateInvoice: () => ({ mutate: jest.fn(), isPending: false }),
  useUpdateInvoice: () => ({ mutate: jest.fn(), isPending: false }),
  useCreateInvoiceFromOrder: () => ({ mutate: jest.fn(), isPending: false }),
  useInvoiceSettings: () => ({ data: undefined }),
}));

jest.mock("@/lib/api/orders", () => ({
  ...jest.requireActual("@/lib/api/orders"),
  useCreateSale: () => ({ mutate: jest.fn(), isPending: false }),
  useUninvoicedOrders: () => ({ orders: [], isLoading: false }),
}));

jest.mock("@/lib/api/margin", () => ({
  useMarginConfig: () => ({ data: undefined }),
  floorForCategory: () => null,
}));
jest.mock("@/lib/api/tracked-categories", () => ({
  useTrackedCategories: () => ({ data: [] }),
}));

/** The popover's own rows (PR-9: using a last price is chip, then Use in the popover). */
let mockHistoryRows: Array<Record<string, unknown>> = [];
const mockSummary = jest.fn<Promise<{ data: PriceSummaryResponse }>, [string, string[]]>();
const mockGet = jest.fn((url: string, config?: { params?: Record<string, string> }) => {
  const m = /^\/customers\/([^/]+)\/price-summary$/.exec(url);
  if (m) return mockSummary(m[1], (config?.params?.productIds ?? "").split(",").filter(Boolean));
  if (url.includes("/price-history")) {
    return Promise.resolve({
      data: {
        customerId: "c",
        customerName: "c",
        productId: "p",
        productName: "p",
        costVisible: false,
        rows: mockHistoryRows,
        summaries: [],
        references: { listPrice: null, tierPrice: null, changeSinceLast: null },
      },
    });
  }
  return Promise.resolve({ data: {} });
});
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: (url: string, config?: unknown) =>
      mockGet(url, config as { params?: Record<string, string> }),
    post: jest.fn().mockResolvedValue({ data: {} }),
    patch: jest.fn(),
    delete: jest.fn(),
  },
}));

jest.mock("@/components/BarcodeScannerButton", () => ({ BarcodeScannerButton: () => null }));
jest.mock("@/components/InlineCreateProductModal", () => ({
  InlineCreateProductModal: () => null,
}));
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: mockToast }),
}));

/** list $20 a case of 12; customer tier 3 (special) $15. */
const COLA = {
  id: "prod-1",
  name: "Cola Case",
  pricePerUnit: "20",
  priceTier3: "15",
  unitsPerBox: 12,
};
const CHIPS = { id: "prod-2", name: "Chips Case", pricePerUnit: "9", unitsPerBox: 12 };
const sale = (productId: string, unitPrice: number, date = "2026-09-26T12:00:00.000Z") =>
  ({
    [productId]: {
      last3: [{ date, unitPrice, unitLabel: "Case", unitsPerBox: 12, salePack: 12 }],
      low: unitPrice,
      high: unitPrice,
    },
  }) as unknown as PriceSummaryResponse;

const historyRow = (unitPrice: number, date = "2026-09-26T12:00:00.000Z") => ({
  date,
  source: "INVOICE",
  unitPrice,
  unitLabel: "Case",
  unitsPerBox: 12,
  salePack: 12,
  qty: 1,
  boxes: 1,
  pieces: 0,
  avgCostAtSale: null,
  invoiceId: "i1",
  invoiceNumber: "INV-1",
  orderId: "o1",
  orderNumber: "ORD-1",
  priceType: null,
});
/** The one chip: "Last $18.75 · Sep 26" (its accessible name contains that text). */
const chipRe = (price: string) =>
  new RegExp("^Price history: Last \\$" + price.replace(".", "\\."));

type User = ReturnType<typeof userEvent.setup>;
async function openForm(name: RegExp, customer = "Acme Co") {
  const user = userEvent.setup();
  renderWithProviders(<NewInvoicePage />);
  await user.click(await screen.findByRole("button", { name }));
  await pickCustomer(user, customer);
  return user;
}
async function pickCustomer(user: User, name: string) {
  await user.click(screen.getByPlaceholderText(/search customers/i));
  await user.click(await screen.findByText(name));
}
async function pickProduct(user: User, term: string, index = 0) {
  const input = screen.getAllByPlaceholderText("Description / product…")[index];
  await user.click(input);
  await user.type(input, term);
  await user.click(await screen.findByText(term === "Cola" ? "Cola Case" : "Chips Case"));
}
const NEW_SALE = /^new invoice/i;
const OTHER = /^fee or correction \(no products\)$/i;
const summaryCalls = () => mockGet.mock.calls.filter(([u]) => /\/price-summary$/.test(u as string));

beforeEach(() => {
  jest.clearAllMocks();
  mockCustomers = [
    { id: "cust-1", businessName: "Acme Co", pricingTier: 3 },
    { id: "cust-2", businessName: "Beta Co" },
  ];
  mockSearchProducts = [COLA, CHIPS];
  mockHistoryRows = [];
  mockSummary.mockImplementation(async () => ({ data: {} }));
});

describe("I-214 RF-INV-01: last prices on the New sale form", () => {
  it("W-3138: Use this price asks for the other flavor too", async () => {
    const flavor = (id: string, name: string) => ({
      id,
      name,
      parentProductId: "fam",
      parent: { id: "fam", name: "Soda" },
      unit: "Box",
      unitsPerBox: 12,
      pricePerUnit: "20",
    });
    mockSearchProducts = [flavor("prod-1", "Lime"), flavor("prod-2", "Mango")];
    mockSummary.mockImplementation(async () => ({ data: sale("prod-1", 18.75) }));
    mockHistoryRows = [historyRow(18.75)];
    const user = await openForm(NEW_SALE, "Beta Co");
    for (const [i, name] of ["Lime", "Mango"].entries()) {
      if (i) await user.click(screen.getByRole("button", { name: /add line item/i }));
      const input = screen.getAllByPlaceholderText("Description / product…")[i];
      await user.click(input);
      await user.type(input, name);
      await user.click(await screen.findByRole("button", { name: new RegExp(`Soda - ${name}`) }));
    }
    await user.click(await screen.findByRole("button", { name: chipRe("18.75") }));
    await user.click(await screen.findByRole("button", { name: /^Use/ }));
    expect(await screen.findByRole("button", { name: "Make it $18.75 too" })).toBeInTheDocument();
  });

  it("T1: a New sale line with a customer and a product shows ONE price chip beside Rate, once history is known", async () => {
    mockSummary.mockImplementation(async () => ({ data: sale("prod-1", 18.75) }));
    const user = await openForm(NEW_SALE);
    expect(screen.queryByRole("button", { name: /^Price history/ })).not.toBeInTheDocument();
    await pickProduct(user, "Cola");
    expect(await screen.findByRole("button", { name: chipRe("18.75") })).toBeEnabled();
    expect(screen.getAllByRole("button", { name: /^Price history/ })).toHaveLength(1);
  });

  it("T2: two product lines send ONE price-summary request and show each line's last price as its one chip", async () => {
    mockSummary.mockImplementation(async () => ({
      data: { ...sale("prod-1", 18.75), ...sale("prod-2", 8.5, "2026-08-03T12:00:00.000Z") },
    }));
    const user = await openForm(NEW_SALE);
    await pickProduct(user, "Cola");
    await user.click(screen.getByRole("button", { name: /add line item/i }));
    await pickProduct(user, "Chips", 1);
    expect(await screen.findByRole("button", { name: chipRe("18.75") })).toBeVisible();
    expect(screen.getByRole("button", { name: chipRe("8.50") })).toBeVisible();
    // the last request carries both ids; no request per line, none with an order to exclude
    const calls = summaryCalls();
    const last = calls[calls.length - 1][1] as { params: Record<string, string> };
    expect(last.params.productIds).toBe("prod-1,prod-2");
    expect(last.params).not.toHaveProperty("excludeOrderId");
    expect(calls.every(([u]) => u === "/customers/cust-1/price-summary")).toBe(true);
    expect(calls.length).toBeLessThanOrEqual(2); // one per product-set: [prod-1], then [prod-1, prod-2]
  });

  it("T3 / Rev05-3: a history price reaches Rate only on a tap, and a special price then asks for a reason", async () => {
    mockSummary.mockImplementation(async () => ({ data: sale("prod-1", 18.75) }));
    mockHistoryRows = [historyRow(18.75)];
    const user = await openForm(NEW_SALE);
    await pickProduct(user, "Cola");
    const chip = await screen.findByRole("button", { name: chipRe("18.75") });
    const rate = screen.getByLabelText("Unit price") as HTMLInputElement;
    await new Promise((r) => setTimeout(r, 50)); // let any effect that would write a price run
    expect(rate.value).toContain("15"); // the customer's special price, not the history price
    expect(rate.value).not.toContain("18.75");
    expect(
      screen.queryByRole("button", { name: /^(Add a reason|Reason:)/ }),
    ).not.toBeInTheDocument();
    await user.click(chip);
    // the chip only opens the popover: nothing reaches Rate until Use this price
    expect((screen.getByLabelText("Unit price") as HTMLInputElement).value).not.toContain("18.75");
    const dialog = await screen.findByRole("dialog", { name: "Price history" });
    await within(dialog).findByText("INV-1");
    await user.click(within(dialog).getByRole("button", { name: /Use this price/ }));
    expect((screen.getByLabelText("Unit price") as HTMLInputElement).value).toContain("18.75");
    expect(screen.getByRole("button", { name: /^Add a reason/ })).toBeInTheDocument();
  });

  it("T4: changing the customer removes the first customer's chips while the second loads", async () => {
    let release: (v: { data: PriceSummaryResponse }) => void = () => {};
    mockSummary.mockImplementation((customerId) =>
      customerId === "cust-1"
        ? Promise.resolve({ data: sale("prod-1", 18.75) })
        : new Promise((resolve) => {
            release = resolve;
          }),
    );
    const user = await openForm(NEW_SALE);
    await pickProduct(user, "Cola");
    await screen.findByRole("button", { name: chipRe("18.75") });
    await user.click(screen.getByTitle("Remove customer"));
    await pickCustomer(user, "Beta Co");
    await waitFor(() =>
      expect(summaryCalls().some(([u]) => /cust-2/.test(u as string))).toBe(true),
    );
    // the first customer's price is gone: the chip only says it is checking, and claims no "no sales"
    expect(screen.queryByRole("button", { name: chipRe("18.75") })).not.toBeInTheDocument();
    expect(screen.getByText("Checking prices…")).toBeVisible();
    expect(screen.queryByText("No past sales")).not.toBeInTheDocument();
    release({ data: sale("prod-1", 21) });
    expect(await screen.findByRole("button", { name: chipRe("21.00") })).toBeVisible();
  });

  it("Rev05-2: a slow answer for the earlier customer is discarded when it arrives late", async () => {
    let releaseFirst: (v: { data: PriceSummaryResponse }) => void = () => {};
    mockSummary.mockImplementation((customerId) =>
      customerId === "cust-1"
        ? new Promise((resolve) => {
            releaseFirst = resolve;
          })
        : Promise.resolve({ data: sale("prod-1", 21) }),
    );
    const user = await openForm(NEW_SALE);
    await pickProduct(user, "Cola");
    await waitFor(() => expect(summaryCalls().length).toBe(1));
    await user.click(screen.getByTitle("Remove customer"));
    await pickCustomer(user, "Beta Co");
    expect(await screen.findByRole("button", { name: chipRe("21.00") })).toBeVisible();
    releaseFirst({ data: sale("prod-1", 99) });
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByRole("button", { name: /\$99\.00/ })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: chipRe("21.00") })).toBeVisible();
  });

  it("Rev05-2: a slow answer for the earlier PRODUCT is discarded when the line changes product", async () => {
    let releaseFirst: (v: { data: PriceSummaryResponse }) => void = () => {};
    mockSummary.mockImplementation((_c, ids) =>
      ids.join() === "prod-1"
        ? new Promise((resolve) => {
            releaseFirst = resolve;
          })
        : Promise.resolve({ data: sale("prod-2", 8.5) }),
    );
    const user = await openForm(NEW_SALE);
    await pickProduct(user, "Cola");
    await waitFor(() => expect(summaryCalls().length).toBe(1));
    const desc = screen.getAllByPlaceholderText("Description / product…")[0];
    await user.clear(desc);
    await pickProduct(user, "Chips");
    expect(await screen.findByRole("button", { name: chipRe("8.50") })).toBeVisible();
    releaseFirst({ data: sale("prod-1", 99) });
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByRole("button", { name: /\$99\.00/ })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: chipRe("8.50") })).toBeVisible();
  });

  it("Rev05-1: no history for this customer says so and never shows another customer's price", async () => {
    mockSummary.mockImplementation(async () => ({ data: {} }));
    const user = await openForm(NEW_SALE);
    await pickProduct(user, "Cola");
    expect(await screen.findByText("No past sales")).toBeVisible();
    expect(screen.queryByRole("button", { name: /^Price history/ })).not.toBeInTheDocument();
    // the all-customer comparison is the popover's own, separately labelled; the form never asks for it
    expect(
      mockGet.mock.calls.some(([, c]) => (c as { params?: { compare?: string } })?.params?.compare),
    ).toBe(false);
  });

  it("Rev05-4: the chip names its price and its date, and the popover row names the unit", async () => {
    mockSummary.mockImplementation(async () => ({ data: sale("prod-1", 18.75) }));
    mockHistoryRows = [historyRow(18.75)];
    const user = await openForm(NEW_SALE);
    await pickProduct(user, "Cola");
    const chip = await screen.findByRole("button", { name: chipRe("18.75") });
    expect(chip.textContent).toMatch(/Sep 26/);
    await user.click(chip);
    const dialog = await screen.findByRole("dialog", { name: "Price history" });
    await within(dialog).findByText("INV-1");
    expect(dialog.textContent).toMatch(/case/i);
  });

  it("Rev05-5: the form's own preview draft never counts as history (no draft or order id is sent)", async () => {
    mockSummary.mockImplementation(async () => ({ data: sale("prod-1", 18.75) }));
    const user = await openForm(NEW_SALE);
    await pickProduct(user, "Cola");
    await screen.findByRole("button", { name: /^Price history: Last/ });
    for (const [, config] of summaryCalls()) {
      expect(Object.keys((config as { params: object }).params)).toEqual(["productIds"]);
    }
  });

  it("T5: Other charge: a product line shows it, a free-text line does not", async () => {
    mockSummary.mockImplementation(async () => ({ data: sale("prod-1", 18.75) }));
    const user = await openForm(OTHER);
    await pickProduct(user, "Cola");
    await user.click(screen.getByRole("button", { name: /add line item/i }));
    const second = screen.getAllByPlaceholderText("Description / product…")[1];
    await user.click(second);
    await user.type(second, "Delivery fee");
    await waitFor(() =>
      expect(screen.getAllByRole("button", { name: /^Price history/ })).toHaveLength(1),
    );
    const cell = screen
      .getAllByLabelText("Unit price")[0]
      .closest("[data-rate-cell]") as HTMLElement;
    expect(within(cell).getByRole("button", { name: /^Price history/ })).toBeVisible();
  });

  it("T11: a seven-line form prefetches history for at most AUTO_FETCH_BUDGET lines", async () => {
    const many = Array.from({ length: 7 }, (_, i) => ({
      id: `prod-m${i}`,
      name: `Item ${i}`,
      pricePerUnit: "4",
      unitsPerBox: 12,
    }));
    mockSearchProducts = many;
    const user = await openForm(NEW_SALE);
    for (let i = 0; i < 7; i++) {
      if (i > 0) await user.click(screen.getByRole("button", { name: /add line item/i }));
      const input = screen.getAllByPlaceholderText("Description / product…")[i];
      await user.click(input);
      await user.type(input, "Item");
      await user.click(await screen.findByText(`Item ${i}`));
    }
    await new Promise((r) => setTimeout(r, 100));
    const prefetches = mockGet.mock.calls.filter(([u]) =>
      /^\/customers\/.+\/price-history$/.test(u as string),
    );
    // (the one customer-memory read, /orders/price-history, is the start rule's, not a prefetch)
    // observed value is reported in the PR body; the rule is the existing budget (5)
    expect(prefetches.length).toBeLessThanOrEqual(5);
  });
});

describe("I-214 RF-INV-04: the three entry points are unchanged", () => {
  it("the chooser still offers Bill an order, New invoice and the fee link", async () => {
    renderWithProviders(<NewInvoicePage />);
    expect(await screen.findByRole("button", { name: /^bill an order/i })).toBeVisible();
    expect(screen.getByRole("button", { name: NEW_SALE })).toBeVisible();
    expect(screen.getByRole("button", { name: OTHER })).toBeVisible();
    // choosing one shows no price-history control until a customer and a product exist
    expect(screen.queryByRole("button", { name: /^Price history/ })).not.toBeInTheDocument();
  });
});
