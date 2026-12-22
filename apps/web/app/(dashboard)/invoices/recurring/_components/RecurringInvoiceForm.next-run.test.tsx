import * as React from "react";
import { fireEvent, renderWithProviders, screen } from "@/test-utils/render";
import type { RecurringInvoice } from "@/lib/api/invoices";
import { RecurringInvoiceForm } from "./RecurringInvoiceForm";

/**
 * W-2622: the edit form sent the next run date it opened with on every save. A period billed while the form was open was
 * handed back by saving a note, and the nightly run billed it again. The date is sent only when the person changed it.
 */
jest.mock("@/lib/api/products", () => ({
  ...jest.requireActual("@/lib/api/products"),
  useProducts: () => ({ data: { data: [] } }),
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

const template = {
  id: "ri-1",
  customerId: "c1",
  frequency: "MONTHLY",
  dayOfMonth: 1,
  autoSend: false,
  nextRunAt: "2026-11-01T00:00:00.000Z",
  items: [{ description: "Delivery fee", qty: 1, unitPrice: 5 }],
} as unknown as RecurringInvoice;

function form(onSubmit: jest.Mock, initial = template) {
  return (
    <RecurringInvoiceForm
      mode="edit"
      initial={initial}
      onSubmit={onSubmit}
      isPending={false}
      submitLabel="Save changes"
    />
  );
}
const save = () => fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
const sent = (onSubmit: jest.Mock) => onSubmit.mock.calls[0][0];

describe("W-2622: editing a template sends the next run date only when it was changed", () => {
  it("a note saved without touching the date sends no nextRunAt, even after the period was billed", () => {
    const onSubmit = jest.fn();
    const view = renderWithProviders(form(onSubmit));
    // the template is re-read after a run moved it on; the open form still shows the old date
    view.rerender(form(onSubmit, { ...template, nextRunAt: "2026-12-01T00:00:00.000Z" }));
    fireEvent.change(screen.getByDisplayValue("2026-11-01"), { target: { value: "2026-11-01" } });
    save();
    expect(sent(onSubmit)).not.toHaveProperty("nextRunAt");
  });

  it("a changed date is sent", () => {
    const onSubmit = jest.fn();
    renderWithProviders(form(onSubmit));
    fireEvent.change(screen.getByDisplayValue("2026-11-01"), { target: { value: "2026-11-15" } });
    save();
    expect(sent(onSubmit).nextRunAt).toBe("2026-11-15T00:00:00.000Z");
  });
});
