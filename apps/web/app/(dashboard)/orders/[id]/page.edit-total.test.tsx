import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import { Providers } from "@/app/providers";
import { apiClient } from "@/lib/api-client";
import { seedSession } from "@/test-utils/session";
import OrderDetailPage from "./page";

/** W-3683: the box under the lines, the credits and the bar beside Save show the one total that is saved. */
const get = jest.fn();
jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "o1" }),
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  usePathname: () => "/orders/o1",
  useSearchParams: () => new URLSearchParams(),
}));
jest.mock("@/components/ReAuthProvider", () => ({
  ReAuthProvider: ({ children }: any) => children,
}));
jest.mock("@/components/PlanGateNotice", () => ({ PlanGateNotice: () => null }));
jest.mock("@/lib/api-client", () => ({
  ...jest.requireActual("@/lib/api-client"),
  apiClient: { get: (...a: unknown[]) => get(...a), patch: jest.fn(), post: jest.fn() },
}));

const credit = {
  ...{ id: "cn1", creditNoteNumber: "CN-1", customerId: "c1", status: "ISSUED" },
  ...{ amount: 5, total: 5, amountUsed: 0, remaining: 5, reason: "Acme", createdAt: "2026-12-01" },
};
const order = {
  ...{ id: "o1", orderNumber: "ORD-1", customerId: "c1", status: "PENDING", fulfillPath: "ROUTE" },
  customer: { id: "c1", businessName: "Acme Retail" },
  // stored at 8 %, before the rate became 8.25
  ...{ subtotal: 100, discountAmount: 10, discountTaxBase: "PRE_TAX", tax: 7.2, total: 97.2 },
  orderCreditNotes: [{ creditNoteId: "cn1" }],
  lineItems: [
    {
      ...{ id: "li-1", productId: "p1", qty: 10, unitPrice: 10, subtotal: 100, status: "PENDING" },
      product: { id: "p1", name: "Widget", unit: "each", unitsPerBox: null },
    },
  ],
};

async function openEdit(settings: () => Promise<unknown>) {
  get.mockImplementation((url: string) => {
    if (url === "/orders/o1") return Promise.resolve({ data: order });
    if (url === "/settings") return settings();
    if (url === "/credit-notes") return Promise.resolve({ data: { data: [credit] } });
    return Promise.resolve({ data: [] });
  });
  render(
    <Providers>
      <OrderDetailPage />
    </Providers>,
  );
  fireEvent.click(await screen.findByRole("button", { name: /edit items/i }));
  await screen.findByTestId("edit-bar-total");
}
const box = () => screen.getByTestId("edit-tax-label").closest("div.rounded-lg")! as HTMLElement;
const beside = (el: HTMLElement) => el.parentElement!.textContent;
const total = () => beside(within(box()).getByText("New total"));
const twenty = () =>
  fireEvent.change(screen.getByRole("spinbutton", { name: /^Qty/ }), { target: { value: "20" } });

beforeEach(() => seedSession("OPERATOR"));

it("opens on the stored total, then all three show 205.68, the discount named", async () => {
  await openEdit(() => Promise.resolve({ data: { taxRate: 8.25 } }));
  expect(total()).toBe("New total$97.20");
  expect(screen.getAllByText("Discount").map(beside)).toEqual([
    "Discount-$10.00",
    "Discount-$10.00",
  ]);

  twenty();
  await waitFor(() => expect(total()).toBe("New total$205.68"));
  expect(screen.getByTestId("edit-bar-total")).toHaveTextContent("$205.68");
  expect(beside(await screen.findByText("Estimated balance due"))).toBe(
    "Estimated balance due$200.68",
  );
});

it("a tax rate that cannot be read: a dash, no balance guessed, and Save stays free", async () => {
  await openEdit(() => Promise.reject(new Error("down")));
  twenty();
  await waitFor(() => expect(total()).toBe("New total—"));
  expect(screen.getByTestId("edit-tax-label").parentElement).toHaveTextContent("—");
  expect(screen.getByTestId("edit-bar-total")).toHaveTextContent("—");
  expect(screen.queryByText("Estimated balance due")).toBeNull();
  expect(screen.getByRole("button", { name: /^save changes$/i })).toBeEnabled();
});

/** The same page over an order without a discount: 100.00 and 8.00 tax, stored when the rate was 8. */
async function openPlain(replies: Record<string, () => Promise<unknown>>, over: object = {}) {
  const plain = { ...order, discountAmount: 0, tax: 8, total: 108, orderCreditNotes: [], ...over };
  get.mockImplementation((url: string) => {
    if (url === "/orders/o1") return Promise.resolve({ data: plain });
    return replies[url]?.() ?? Promise.resolve({ data: [] });
  });
  render(
    <Providers>
      <OrderDetailPage />
    </Providers>,
  );
  fireEvent.click(await screen.findByRole("button", { name: /edit items/i }));
  await screen.findByTestId("edit-bar-total");
}

it("a return alone is saved at today's rate, and thrown away it is no change", async () => {
  jest.mocked(apiClient.post).mockResolvedValue({
    data: {
      ...{ chunks: [], subtotal: 0, taxAmount: 0, categoryTax: 0, total: 0 },
      productBreakdown: {},
    },
  });
  await openPlain({
    "/settings": () => Promise.resolve({ data: { taxRate: 9 } }),
    "/tenants/me/addons": () => Promise.resolve({ data: { addons: ["orders_inline_returns"] } }),
  });
  expect(total()).toBe("New total$108.00");

  const returns = await screen.findByRole("button", { name: /^returns$/i });
  fireEvent.click(returns);
  const pieces = await screen.findByLabelText(/^pieces$/i);
  expect(total()).toBe("New total$108.00");
  fireEvent.change(pieces, { target: { value: "3" } });
  await waitFor(() => expect(total()).toBe("New total$109.00"));
  expect(screen.getByTestId("edit-bar-total")).toHaveTextContent("$109.00");

  fireEvent.click(returns);
  fireEvent.click(await screen.findByRole("button", { name: /discard return/i }));
  await waitFor(() => expect(total()).toBe("New total$108.00"));
});

it("a customer, whose /settings is refused, sees the total at the rate on the order", async () => {
  seedSession("CUSTOMER");
  const refused = () => Promise.reject({ response: { status: 403 } });
  await openPlain(
    { "/settings": refused, "/tracked-categories": refused, "/products": refused },
    { tax: 8.25, total: 108.25, taxRatePercent: 8.25, discountTaxBase: undefined },
  );
  twenty();
  await waitFor(() => expect(total()).toBe("New total$216.50"));
  expect(screen.getByTestId("edit-bar-total")).toHaveTextContent("$216.50");
});

it("a customer's order discount is taxed as the save taxes it", async () => {
  seedSession("CUSTOMER");
  const refused = () => Promise.reject({ response: { status: 403 } });
  await openPlain(
    { "/settings": refused },
    { ...{ discountAmount: 10, tax: 7.43, total: 97.43 }, taxRatePercent: 8.25 },
  );
  twenty();
  await waitFor(() => expect(total()).toBe("New total$205.68"));
});

it("says why the new total is a dash, and only then", async () => {
  await openPlain({ "/settings": () => Promise.reject(new Error("down")) });
  const why = "The new total needs figures that haven't loaded. You can still save.";
  expect(screen.queryByText(why)).toBeNull();
  twenty();
  expect(await screen.findByText(why)).toBeInTheDocument();
  expect(total()).toBe("New total—");
});

/** 6 at 10.00 with 1 free. The customer is on tier 2 (9.50), and on tier 3 (9.00) for this product. */
const freeLine = {
  ...{ subtotal: 50, tax: 4.13, total: 54.13 },
  lineItems: [{ ...order.lineItems[0], qty: 6, subtotal: 50, promoFreeUnits: 1 }],
};
const reply = (data: unknown) => () => Promise.resolve({ data });
const prices = {
  "/settings": reply({ taxRate: 8.25 }),
  "/customers/c1": reply({ id: "c1", pricingTier: 2 }),
  "/customers/c1/prices": reply([{ productId: "p1", pricingTier: 3 }]),
  "/products": reply({
    data: [{ id: "p1", name: "Widget", pricePerUnit: "10", priceTier2: "9.5", priceTier3: "9" }],
  }),
};
const down = () => Promise.reject(new Error("down"));
const typePrice = (value: string) => {
  const input = screen.getByRole("textbox", { name: /^Price/ });
  fireEvent.focus(input);
  fireEvent.change(input, { target: { value } });
};
const subtotal = () => beside(within(box()).getByText("Subtotal"));
const rowAmount = () => document.querySelector("span.money.w-20")!.textContent;

it("a free unit stays at the customer's own price for the product, in the row and the total", async () => {
  await openPlain(prices, freeLine);
  typePrice("9");
  await waitFor(() => expect(total()).toBe("New total$48.71"));
  expect(screen.getByText("1 free")).toBeInTheDocument();
  expect(rowAmount()).toBe("$45.00");

  // the tier price beside it is not this customer's price here
  typePrice("9.5");
  await waitFor(() => expect(total()).toBe("New total$61.70"));
  expect(screen.queryByText("1 free")).toBeNull();
  expect(rowAmount()).toBe("$57.00");

  typePrice("10");
  await waitFor(() => expect(total()).toBe("New total$54.13"));
});

it("a price typed for this customer goes before both tiers", async () => {
  const pack = { ref: "pack", label: null, price: 8.75, listPrice: 10, source: "customer" };
  await openPlain(
    {
      ...prices,
      "/billing/subscription": reply({ flags: ["flag.units_prices_v2"] }),
      "/customers/c1/price-layer": reply({ complete: true, products: { p1: [pack] } }),
    },
    freeLine,
  );
  typePrice("8.75");
  await waitFor(() => expect(total()).toBe("New total$47.36"));
  typePrice("9");
  await waitFor(() => expect(total()).toBe("New total$58.46"));
});

it.each(["/products", "/customers/c1/prices", "/billing/subscription"])(
  "%s cannot be read: a dash in the row and the total, and Save stays free",
  async (url) => {
    await openPlain({ ...prices, [url]: down }, freeLine);
    typePrice("9");
    await waitFor(() => expect(total()).toBe("New total—"));
    expect(rowAmount()).toBe("—");
    expect(subtotal()).toBe("Subtotal—");
    expect(screen.queryByText("1 free")).toBeNull();
    expect(screen.getByRole("button", { name: /^save changes$/i })).toBeEnabled();
  },
);

it("a customer changing the count of that line asks for no product and sees the figure", async () => {
  get.mockClear();
  seedSession("CUSTOMER");
  const refused = () => Promise.reject({ response: { status: 403 } });
  await openPlain(
    { "/settings": refused, "/products": refused, "/customers/c1/prices": refused },
    { ...freeLine, taxRatePercent: 8.25 },
  );
  fireEvent.change(screen.getByRole("spinbutton", { name: /^Qty/ }), { target: { value: "7" } });
  await waitFor(() => expect(total()).toBe("New total$64.95"));
  expect(rowAmount()).toBe("$60.00");
  expect(get.mock.calls.filter(([, o]) => o?.params?.ids)).toEqual([]);

  // a price typed there can't be compared: nothing is guessed
  typePrice("9");
  await waitFor(() => expect(total()).toBe("New total—"));
});
