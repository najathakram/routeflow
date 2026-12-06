import * as React from "react";
import { screen, renderWithProviders } from "@/test-utils/render";
import { seedSession } from "@/test-utils/session";
import InvoiceDetailPage from "./page";

let mockInvoice: Record<string, unknown>;
let mockTracked: Array<Record<string, unknown>> = [];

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
  useTrackedCategories: () => ({ data: mockTracked }),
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

const line = (id: string, description: string, subtotal: number) => ({
  id,
  description,
  qty: 1,
  unitPrice: subtotal,
  discount: 0,
  subtotal,
  total: subtotal,
});
const invoiceWith = (items: Array<Record<string, unknown>>) => ({
  id: "inv-1",
  invoiceNumber: "INV-0015",
  status: "SENT",
  subtotal: "20.00",
  total: "20.00",
  paidAmount: "0.00",
  balanceDue: "20.00",
  issueDate: "2026-09-01T00:00:00.000Z",
  customer: { id: "c1", businessName: "Acme Foods" },
  items,
  payments: [],
});
/**
 * W-1485 R8 (SA-1308): a grouped invoice (`lineGrouping: "category"`) prints a heading over each section of its stored line
 * order, "Other items" last. An invoice with no grouping renders exactly as before: no headings, lines in the given order.
 */
const labeled = (id: string, description: string, productCategoryLabel: string | null) => ({
  ...line(id, description, 10),
  productCategoryLabel,
});
const lines = () => [
  labeled("a", "Acme Cola", "Beverages"),
  labeled("b", "Acme Chips", "Snacks"),
  labeled("c", "Acme Water", "beverages "),
  labeled("d", "Acme Misc", null),
];
const textRows = () => screen.getAllByRole("row").map((r) => r.textContent ?? "");
const at = (rows: string[], text: string) => rows.findIndex((t) => t.includes(text));

/** A regulated tracked category sectioned on the main invoice (the pre-W-1485 SEPARATE_SECTION path). */
const TOBACCO = { id: "tc-1", name: "Tobacco", invoiceTreatment: "SEPARATE_SECTION", active: true };
const tobaccoLine = (productCategoryLabel: string | null) => ({
  ...labeled("t", "Acme Cigars", productCategoryLabel),
  trackedCategoryId: TOBACCO.id,
});

beforeEach(() => {
  mockTracked = [];
  seedSession("OPERATOR");
});
afterEach(() => seedSession(null));

describe("staff invoice page: category headings (W-1485)", () => {
  it("a grouped invoice prints Beverages, Snacks, Other items in order, each line after its heading", () => {
    mockInvoice = { ...invoiceWith(lines()), lineGrouping: "category" };
    renderWithProviders(<InvoiceDetailPage />);
    const rows = textRows();
    const order = [
      at(rows, "Beverages"),
      at(rows, "Acme Cola"),
      at(rows, "Acme Water"),
      at(rows, "Snacks"),
      at(rows, "Acme Chips"),
      at(rows, "Other items"),
      at(rows, "Acme Misc"),
    ];
    expect(order.every((i) => i > -1)).toBe(true);
    expect([...order].sort((x, y) => x - y)).toEqual(order);
    expect(screen.getAllByText("Acme Cola")).toHaveLength(1);
    expect(screen.queryByText(/regulated/)).toBeNull();
  });

  it("an invoice with no grouping shows no Other items and keeps the given order", () => {
    mockInvoice = invoiceWith(lines());
    renderWithProviders(<InvoiceDetailPage />);
    expect(screen.queryByText("Other items")).toBeNull();
    expect(screen.queryByText("Snacks")).toBeNull();
    const rows = textRows();
    const order = ["Acme Cola", "Acme Chips", "Acme Water", "Acme Misc"].map((t) => at(rows, t));
    expect(order.every((i) => i > -1)).toBe(true);
    expect([...order].sort((x, y) => x - y)).toEqual(order);
  });

  it("an ungrouped invoice keeps the regulated SEPARATE_SECTION heading after the inline lines", () => {
    mockTracked = [TOBACCO];
    mockInvoice = invoiceWith([tobaccoLine(null), ...lines()]);
    renderWithProviders(<InvoiceDetailPage />);
    const rows = textRows();
    const heading = at(rows, "Tobacco · regulated");
    expect(heading).toBeGreaterThan(at(rows, "Acme Misc"));
    expect(at(rows, "Acme Cigars")).toBeGreaterThan(heading);
    expect(screen.getAllByText("Acme Cigars")).toHaveLength(1);
  });

  it("a grouped invoice titles the regulated line by its stamped label, once, with no regulated suffix", () => {
    mockTracked = [TOBACCO];
    mockInvoice = {
      ...invoiceWith([tobaccoLine("Tobacco"), ...lines()]),
      lineGrouping: "category",
    };
    renderWithProviders(<InvoiceDetailPage />);
    const rows = textRows();
    expect(screen.queryByText(/regulated/)).toBeNull();
    expect(at(rows, "Acme Cigars")).toBeGreaterThan(at(rows, "Tobacco"));
    expect(at(rows, "Tobacco")).toBeLessThan(at(rows, "Beverages"));
    expect(screen.getAllByText("Acme Cigars")).toHaveLength(1);
  });

  it("prints a subtotal row per section when they sum to the stored subtotal, none otherwise (W-1485 PR-3)", () => {
    mockInvoice = { ...invoiceWith(lines()), lineGrouping: "category", subtotal: "40.00" };
    const { unmount } = renderWithProviders(<InvoiceDetailPage />);
    const subs = screen.getAllByTestId("section-subtotal-row").map((r) => r.textContent ?? "");
    expect(subs).toHaveLength(3);
    expect(subs[0]).toContain("Beverages subtotal");
    expect(subs[0]).toContain("20.00");
    unmount();
    mockInvoice = { ...invoiceWith(lines()), lineGrouping: "category", subtotal: "39.99" };
    renderWithProviders(<InvoiceDetailPage />);
    expect(screen.queryAllByTestId("section-subtotal-row")).toHaveLength(0);
    expect(screen.getAllByText("Acme Cola")).toHaveLength(1);
  });

  it("a credit-only invoice shows no section subtotal rows", () => {
    mockInvoice = {
      ...invoiceWith(
        [labeled("a", "Acme Return", "Beverages")].map((i) => ({
          ...i,
          subtotal: -10,
          total: -10,
        })),
      ),
      lineGrouping: "category",
      subtotal: "-10.00",
    };
    renderWithProviders(<InvoiceDetailPage />);
    expect(screen.getAllByText("Acme Return")).toHaveLength(1);
    expect(screen.queryAllByTestId("section-subtotal-row")).toHaveLength(0);
  });
});
