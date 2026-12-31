import * as React from "react";
import { fireEvent, renderWithProviders, screen } from "@/test-utils/render";
import { StandingOrderModal } from "@/app/(dashboard)/customers/[id]/StandingOrderModal";
import { RecurringInvoiceForm } from "@/app/(dashboard)/invoices/recurring/_components/RecurringInvoiceForm";
import type { RecurringInvoice } from "@/lib/api/invoices";
import type { OrderTemplate } from "@/lib/api/order-templates";
import type { BuyerOrderTemplate } from "@/lib/api/buyer";
import { ReorderReviewSheet } from "@/app/buyer/portal/[seller]/_components/ReorderReviewSheet";
import { liveTemplateItems, priceReorderReview } from "@/lib/buyer-reorder-review";

/**
 * W-3898 PR 1: a standing order or recurring invoice line that counts PIECES (stored mark "Piece") of a product that now
 * has a box of 24 at 12.00. Every screen that shows the line says "10 pieces", and the buyer's review prices it at 5.00.
 */
const SODA = {
  id: "p-soda",
  name: "Acme Soda",
  unit: "bottle",
  pricePerUnit: "12.00",
  unitsPerBox: 24,
  isActive: true,
};
jest.mock("@/lib/api/products", () => ({
  ...jest.requireActual("@/lib/api/products"),
  useProducts: () => ({ data: { data: [SODA] } }),
  useProduct: () => ({ data: SODA }),
}));
jest.mock("@/lib/api/order-templates", () => ({
  useCreateOrderTemplate: () => ({ mutate: jest.fn(), isPending: false, reset: jest.fn() }),
  useUpdateOrderTemplate: () => ({ mutate: jest.fn(), isPending: false, reset: jest.fn() }),
}));
jest.mock("@/lib/api/customers", () => ({
  ...jest.requireActual("@/lib/api/customers"),
  useCustomers: () => ({ data: { data: [] } }),
  useCustomer: () => ({ data: { id: "c1", pricingTier: 1 }, isLoading: false }),
  useCustomerPrices: () => ({ data: [], isLoading: false }),
}));
jest.mock("@/lib/api/useCustomerPriceLayer", () => ({
  ...jest.requireActual("@/lib/api/useCustomerPriceLayer"),
  useCustomerPriceLayer: () => ({
    enabled: false,
    ready: true,
    pending: false,
    failed: false,
    complete: true,
    lineReady: () => true,
    layerOf: () => undefined,
    refetch: jest.fn(),
  }),
}));

const mockQuoted = jest.fn();
jest.mock("@/lib/buyer-auth-context", () => ({
  ...jest.requireActual("@/lib/buyer-auth-context"),
  useBuyerAuth: () => ({ activeSeller: { tenant: { slug: "acme" } } }),
}));
jest.mock("@/lib/api/buyer", () => {
  const products = {
    data: { data: [{ id: "p-soda", buyerPrice: 12, category: null, unitsPerBox: 24 }] },
  };
  const none = { data: [] };
  return {
    ...jest.requireActual("@/lib/api/buyer"),
    useBuyerProducts: () => products,
    useBuyerPromotions: () => none,
    useBuyerActiveOrder: () => ({ isSuccess: true, data: null }),
    useBuyerCartQuote: (_slug: string, items: unknown) => {
      mockQuoted(items);
      return { quote: undefined, busy: false };
    },
  };
});

const line = (unitLabel: string | null, qty = 10) => ({
  id: "i1",
  productId: SODA.id,
  qty,
  notes: null,
  unitLabel,
  product: { id: SODA.id, name: SODA.name, unit: SODA.unit },
});

describe("the buyer's reorder review", () => {
  const review = (unitLabel: string | null, qty = 10) =>
    priceReorderReview(
      { items: [line(unitLabel, qty)] } as unknown as BuyerOrderTemplate,
      [{ id: SODA.id, buyerPrice: 12, category: null, unitsPerBox: 24 }],
      [],
    );

  it("10 marked: 10 pieces for 5.00 (it said 120.00)", () => {
    expect(review("Piece").subtotal).toBe(5);
    expect(review("Piece").lines[0]).toMatchObject({ qty: 10, unit: "pieces", lineSubtotal: 5 });
    expect(review("Piece", 1).lines[0]).toMatchObject({ unit: "piece", lineSubtotal: 0.5 });
  });

  it("no mark: 10 boxes for 120.00, as before", () => {
    expect(review(null).lines[0]).toMatchObject({ qty: 10, unit: "bottle", lineSubtotal: 120 });
    expect(liveTemplateItems({ items: [line(null)] } as never)).toHaveLength(1);
  });
});

describe("the buyer's review window", () => {
  const open = (unitLabel: string | null) =>
    renderWithProviders(
      <ReorderReviewSheet
        template={
          { id: "t1", name: "Weekly", items: [line(unitLabel)] } as unknown as BuyerOrderTemplate
        }
        onConfirm={jest.fn()}
        onClose={jest.fn()}
        placing={false}
      />,
    );

  it("says 10 pieces and asks the server for the price of 10 pieces, not 10 boxes", () => {
    open("Piece");
    expect(screen.getByText("10 pieces")).toBeInTheDocument();
    expect(screen.getAllByText("$5.00").length).toBeGreaterThan(0);
    expect(mockQuoted).toHaveBeenLastCalledWith([
      { productId: SODA.id, qty: 10, boxes: 0, pieces: 10 },
    ]);
  });

  it("asks for a line without the mark exactly as before", () => {
    open(null);
    expect(screen.getByText("10 bottle")).toBeInTheDocument();
    expect(mockQuoted).toHaveBeenLastCalledWith([{ productId: SODA.id, qty: 10 }]);
  });
});

describe("the standing order window", () => {
  const open = (unitLabel: string | null) =>
    renderWithProviders(
      <StandingOrderModal
        isOpen
        onClose={jest.fn()}
        customerId="c1"
        template={
          {
            id: "t1",
            name: "Weekly",
            daysOfWeek: [1],
            items: [line(unitLabel)],
          } as unknown as OrderTemplate
        }
      />,
    );

  it("says 10 pieces, follows + and still says pieces when the product is taken off and added again", async () => {
    open("Piece");
    expect(screen.getByText("10 pieces")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "+" }));
    expect(screen.getByText("11 pieces")).toBeInTheDocument();
    fireEvent.click(screen.getByTitle("Remove"));
    fireEvent.change(screen.getByPlaceholderText("Search products to add…"), {
      target: { value: "soda" },
    });
    fireEvent.click(await screen.findByRole("button", { name: /Acme Soda/ }));
    expect(screen.getByText("1 piece")).toBeInTheDocument(); // the server keeps the mark by product
  });

  it("a line without the mark reads as before", () => {
    open(null);
    expect(screen.getByText("bottle")).toBeInTheDocument();
    expect(screen.queryByText(/pieces/)).not.toBeInTheDocument();
  });
});

describe("the recurring invoice form", () => {
  const open = (unitLabel: string | null) =>
    renderWithProviders(
      <RecurringInvoiceForm
        mode="edit"
        initial={
          {
            id: "ri-1",
            customerId: "c1",
            customer: { id: "c1", businessName: "Acme Cafe" },
            frequency: "MONTHLY",
            dayOfMonth: 1,
            nextRunAt: "2027-02-01T00:00:00.000Z",
            items: [{ ...line(unitLabel), description: SODA.name, unitPrice: "12.00" }],
          } as unknown as RecurringInvoice
        }
        onSubmit={jest.fn()}
        isPending={false}
        submitLabel="Save"
      />,
    );

  it("says 10 pieces on a marked line, and nothing new on another", () => {
    const { unmount } = open("Piece");
    expect(screen.getByText("10 pieces, not boxes")).toBeInTheDocument();
    unmount();
    open(null);
    expect(screen.queryByText(/10 pieces/)).not.toBeInTheDocument();
  });
});
