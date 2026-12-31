import * as React from "react";
import { render, screen } from "@testing-library/react";
import { Providers } from "@/app/providers";
import { seedSession } from "@/test-utils/session";
import OrderDetailPage from "./page";

/** F03 / F19: Total quantity per unit, never one unitless sum. */
const get = jest.fn();
const patch = jest.fn();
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
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: jest.fn() }),
}));
jest.mock("@/lib/api-client", () => ({
  ...jest.requireActual("@/lib/api-client"),
  apiClient: {
    get: (...a: unknown[]) => get(...a),
    patch: (...a: unknown[]) => patch(...a),
    post: jest.fn(),
    delete: jest.fn(),
  },
}));

const baseOrder = {
  id: "o1",
  orderNumber: "ORD-1",
  customerId: "c1",
  customer: { id: "c1", businessName: "Acme Retail" },
  status: "PENDING",
  fulfillPath: "ROUTE",
  urgent: false,
  subtotal: 20,
  tax: 0,
  total: 20,
  lineItems: [
    {
      id: "li-1",
      productId: "p1",
      product: { id: "p1", name: "Widget", unit: "each", unitsPerBox: null },
      qty: 10,
      unitPrice: 2,
      status: "CONFIRMED",
    },
  ],
};

const order = {
  ...baseOrder,
  lineItems: [
    {
      id: "li-1",
      productId: "p1",
      product: { id: "p1", name: "Chips", unit: "case", unitsPerBox: 12 },
      qty: 36,
      boxes: 3,
      pieces: 0,
      unitsPerBox: 12,
      unitPrice: 18,
      subtotal: 54,
      status: "CONFIRMED",
    },
    {
      id: "li-2",
      productId: "p2",
      product: { id: "p2", name: "Cola", unit: "bottle", unitsPerBox: null },
      qty: 6,
      unitPrice: 2,
      subtotal: 12,
      status: "CONFIRMED",
    },
  ],
};

beforeEach(() => seedSession("OPERATOR"));

it("Total quantity names each unit and is not the unitless sum 42", async () => {
  get.mockImplementation((url: string) => {
    if (url === "/orders/o1") return Promise.resolve({ data: order });
    if (url === "/tenants/me/addons") return Promise.resolve({ data: { addons: [] } });
    return Promise.resolve({ data: [] });
  });
  render(
    <Providers>
      <OrderDetailPage />
    </Providers>,
  );
  const dt = await screen.findByText("Total quantity");
  const text = dt.parentElement!.textContent ?? "";
  expect(text).toContain("3 boxes · 6 bottles");
  expect(text).not.toMatch(/\b42\b/);
});

// W-1185 fix 1 (F6): "Line items" is the number of rows in the table, a zero-quantity row included.
it("Line items counts every non-cancelled row, not only the rows with a quantity", async () => {
  const withZero = {
    ...order,
    lineItems: [
      ...order.lineItems,
      {
        id: "li-3",
        productId: "p3",
        product: { id: "p3", name: "Gum", unit: "each", unitsPerBox: null },
        qty: 0,
        unitPrice: 1,
        subtotal: 0,
        status: "CONFIRMED",
      },
      {
        id: "li-4",
        productId: "p4",
        product: { id: "p4", name: "Mints", unit: "each", unitsPerBox: null },
        qty: 4,
        unitPrice: 1,
        subtotal: 4,
        status: "CANCELLED",
      },
    ],
  };
  get.mockImplementation((url: string) => {
    if (url === "/orders/o1") return Promise.resolve({ data: withZero });
    if (url === "/tenants/me/addons") return Promise.resolve({ data: { addons: [] } });
    return Promise.resolve({ data: [] });
  });
  render(
    <Providers>
      <OrderDetailPage />
    </Providers>,
  );
  const dt = (await screen.findAllByText("Line items")).find((el) => el.tagName === "DT");
  expect(dt!.parentElement!.textContent).toBe("Line items3");
});

// W-2776: a box added by tap before the fix is stored with no split: 1 box, never "1 pc".
it("Total quantity reads a bare line of a boxed product as boxes", async () => {
  const product = { id: "p1", name: "Acme Pod", unit: "each", unitsPerBox: 10 };
  const line = { productId: "p1", product, unitPrice: 24, subtotal: 24, status: "CONFIRMED" };
  get.mockImplementation((url: string) => {
    if (url === "/orders/o1")
      return Promise.resolve({
        data: {
          ...order,
          lineItems: [
            { ...line, id: "li-1", qty: 10, boxes: 1, pieces: 0, unitsPerBox: 10 },
            { ...line, id: "li-2", qty: 1 },
          ],
        },
      });
    if (url === "/tenants/me/addons") return Promise.resolve({ data: { addons: [] } });
    return Promise.resolve({ data: [] });
  });
  render(
    <Providers>
      <OrderDetailPage />
    </Providers>,
  );
  const dt = await screen.findByText("Total quantity");
  expect(dt.parentElement!.textContent).toBe("Total quantity2 boxes");
});

// W-3683: a cancel marks every line CANCELLED and keeps the total, so the tax row stays; a line taken off earlier has qty 0.
it("a cancelled order's rows add up to its total, without the line taken off before", async () => {
  const gone = { ...order.lineItems[1], id: "li-3", qty: 0, subtotal: 0, categoryTaxAmount: 3 };
  const lineItems = [
    { ...order.lineItems[0], subtotal: 60, categoryTaxAmount: 7 },
    { ...order.lineItems[1], subtotal: 40 },
    gone,
  ].map((l) => ({ ...l, status: "CANCELLED" }));
  const figures = { subtotal: 100, discountAmount: 10, tax: 7.43, total: 104.43 };
  const data = { ...order, ...figures, status: "CANCELLED", lineItems };
  get.mockImplementation((url: string) => {
    if (url === "/orders/o1") return Promise.resolve({ data });
    if (url === "/tenants/me/addons") return Promise.resolve({ data: { addons: [] } });
    return Promise.resolve({ data: [] });
  });
  render(
    <Providers>
      <OrderDetailPage />
    </Providers>,
  );
  const card = (await screen.findByText("Order total", { selector: "dt" })).closest("dl")!;
  const row = (label: string) => {
    const dt = [...card.querySelectorAll("dt")].find((el) => el.textContent === label);
    return Number((dt?.nextElementSibling?.textContent ?? "0").replace(/[$,]/g, ""));
  };
  const rows = ["Subtotal", "Discount", "Tax", "Regulated tax", "Shipping"].map(row);
  expect(rows).toEqual([100, -10, 7.43, 7, 0]);
  expect(rows.reduce((n, r) => n + r, 0)).toBeCloseTo(row("Order total"), 2);
});
