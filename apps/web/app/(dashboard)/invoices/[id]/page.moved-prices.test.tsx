import * as React from "react";
import userEvent from "@testing-library/user-event";
import { screen, renderWithProviders } from "@/test-utils/render";
import { seedSession } from "@/test-utils/session";
import InvoiceDetailPage from "./page";

/** W-3621 T12: a draft that changed customer says its prices are the earlier ones, and opens where to change them. */
let mockInvoice: Record<string, unknown>;
let mockRight = true;

jest.mock("@/lib/api/my-permissions", () => ({
  ...jest.requireActual("@/lib/api/my-permissions"),
  usePriceEditAllowed: () => mockRight,
}));
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  useParams: () => ({ id: "inv-1" }),
  usePathname: () => "/invoices/inv-1",
  useSearchParams: () => new URLSearchParams(),
}));
jest.mock("@/lib/api/invoices", () => {
  const actual = jest.requireActual("@/lib/api/invoices");
  const idle = () => ({
    data: undefined,
    isLoading: false,
    isError: false,
    isPending: false,
    mutate: jest.fn(),
    mutateAsync: jest.fn(),
  });
  const hooks: Record<string, unknown> = {};
  for (const key of Object.keys(actual)) {
    if (/^use[A-Z]/.test(key)) hooks[key] = idle;
  }
  return {
    ...actual,
    ...hooks,
    useInvoice: () => ({ data: mockInvoice, isLoading: false, isError: false }),
  };
});
jest.mock("@/lib/api/counter-sale", () => ({
  ...jest.requireActual("@/lib/api/counter-sale"),
  useCounterSaleGate: () => ({ capability: undefined, loading: false }),
}));
jest.mock("@/lib/api/tracked-categories", () => ({
  useTrackedCategories: () => ({ data: [] }),
}));
jest.mock("@/lib/api/credit-notes", () => ({
  ...jest.requireActual("@/lib/api/credit-notes"),
  useUnapplyCreditNote: () => ({ mutate: jest.fn(), isPending: false }),
}));
jest.mock("@/lib/api/customers", () => ({
  ...jest.requireActual("@/lib/api/customers"),
  useCustomerAdvancePayments: () => ({ data: [], isLoading: false }),
}));
jest.mock("@/lib/use-duplicate-invoice-action", () => ({
  useDuplicateInvoiceAction: () => ({ duplicate: jest.fn() }),
}));

const line = (name: string, unitPrice: number, over: Record<string, unknown> = {}) => ({
  id: `li-${name}`,
  productId: `p-${name}`,
  description: name,
  qty: 5,
  unitPrice,
  subtotal: 5 * unitPrice,
  ...over,
});
const show = (over: Record<string, unknown> = {}, items = [line("Cola", 20), line("Gum", 24)]) => {
  mockInvoice = {
    id: "inv-1",
    invoiceNumber: "INV-0015",
    status: "DRAFT",
    total: "220.00",
    paidAmount: "0.00",
    balanceDue: "220.00",
    issueDate: "2026-12-20T00:00:00.000Z",
    customerId: "c2",
    customer: { id: "c2", businessName: "acme-b" },
    items,
    payments: [],
    movedPrices: [
      { id: "li-Cola", was: 20, price: 18 },
      { id: "li-Gum", was: 24, price: 22.8 },
      { id: "li-Water", was: 120, price: 114 },
    ],
    ...over,
  };
  renderWithProviders(<InvoiceDetailPage />);
};
const check = () => screen.queryByRole("link", { name: "Check prices" });

beforeEach(() => {
  Element.prototype.scrollIntoView = jest.fn();
  mockRight = true;
  seedSession("OPERATOR");
});
afterEach(() => seedSession(null));

it("a draft: how many are different, and Check prices opens Edit", () => {
  show();
  expect(screen.getByText("2 prices are different for acme-b.")).toBeInTheDocument();
  expect(check()).toHaveAttribute("href", "/invoices/inv-1/edit");
});

it("a draft with a Case line: the prices by name, and Adjust prices opens the panel", async () => {
  show({}, [
    line("Cola", 20),
    line("Gum", 24),
    line("Water", 120, { unitLabel: "Case", qty: 72, boxes: 3, unitsPerBox: 24 }),
  ]);
  const note = screen.getByText("acme-b's prices: Cola $18.00, Gum $22.80, Water $114.00.");
  expect(check()).not.toBeInTheDocument();
  await userEvent.click(note.parentElement!.querySelector("button")!);
  expect(screen.getByText(/^Override unit prices on this invoice/)).toBeInTheDocument();
});

it("back at a former customer, the price it had there is not called today's", () => {
  show({ movedPrices: [{ id: "li-Cola", was: 20, price: 18, back: true }] }, [
    line("Cola", 20),
    line("Water", 120, { unitLabel: "Case", qty: 72, boxes: 3, unitsPerBox: 24 }),
  ]);
  expect(
    screen.getByText("When this invoice was last with acme-b: Cola $18.00."),
  ).toBeInTheDocument();
});

it("the draft of an open order with a Case line opens Edit, which takes it", () => {
  show(
    {
      orderId: "o1",
      order: { status: "CONFIRMED", orderNumber: "1042" },
      pendingMirror: true,
      editAction: "EDIT_ORDER",
      linesEditableBeforeDelivery: true,
    },
    [line("Water", 120, { unitLabel: "Case", qty: 72, boxes: 3, unitsPerBox: 24 })],
  );
  expect(screen.getByText("1 price is different for acme-b.")).toBeInTheDocument();
  expect(check()).toBeInTheDocument();
});

it.each([
  ["a paid sale", () => show({ status: "PAID", balanceDue: "0.00" })],
  ["no price right", () => ((mockRight = false), show())],
  ["prices already updated", () => show({}, [line("Cola", 18), line("Gum", 22.8)])],
  ["never moved", () => show({ movedPrices: undefined })],
])("%s: nothing", (_name, open) => {
  open();
  expect(screen.queryByText(/different for acme-b|acme-b's price/)).not.toBeInTheDocument();
  expect(check()).not.toBeInTheDocument();
});
