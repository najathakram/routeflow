import * as React from "react";
import { fireEvent } from "@testing-library/react";
import { renderWithProviders, screen } from "@/test-utils/render";
import { toSplitInvoiceLine } from "@/lib/split-invoice-line";
import { SplitInvoiceModal } from "./SplitInvoiceModal";

// B1668: the split invoice's default due date is today plus the terms in the BUSINESS's day, not the
// device's local date cut to a UTC day. The clock is fixed to Thursday 2026-12-03 20:00 in New York
// (2026-12-04T01:00Z): the business is still on Dec 3 while UTC has already rolled to Dec 4. The zone is
// the business's (mocked), so the answer does not depend on the machine's own TZ. The device is pinned
// to UTC so the old device-day code fails here on every machine, not only on a UTC one.
process.env.TZ = "UTC";

const mockCreate = jest.fn();
let mockZone: string | undefined = "America/New_York";

jest.mock("@/lib/tenant-timezone", () => ({
  useTenantTimeZone: () => mockZone,
}));
jest.mock("@/lib/api/invoices", () => ({
  ...jest.requireActual("@/lib/api/invoices"),
  useCreatePartialInvoiceFromOrder: () => ({ mutate: mockCreate, isPending: false }),
}));

const EVENING_NY = new Date("2026-12-04T01:00:00Z");

function renderModal(defaultTerms?: string) {
  return renderWithProviders(
    <SplitInvoiceModal
      isOpen
      onClose={jest.fn()}
      orderId="ord-1"
      orderNumber="ORD-1"
      defaultTerms={defaultTerms}
      items={[
        toSplitInvoiceLine(
          { id: "li-1", invoicedQty: 0, qty: 2, unitPrice: 5, name: "Widget" } as any,
          "Widget",
        ),
      ]}
    />,
  );
}

const dueInput = (): HTMLInputElement =>
  document.querySelector('input[type="date"]') as HTMLInputElement;

describe("SplitInvoiceModal - default due date is the business's day plus the terms", () => {
  beforeEach(() => {
    mockZone = "America/New_York";
    mockCreate.mockClear();
    jest.useFakeTimers({ now: EVENING_NY });
  });
  afterEach(() => jest.useRealTimers());

  it("Net 30 at 20:00 New York is 2027-01-02 (Dec 3 + 30), not 2027-01-03", () => {
    renderModal("Net 30");
    expect(dueInput().value).toBe("2027-01-02");
  });

  it("Due on Receipt is the business's own day, 2026-12-03, not the UTC day", () => {
    renderModal("Due on Receipt");
    expect(dueInput().value).toBe("2026-12-03");
  });

  it("changing the terms recomputes from the business's day", () => {
    renderModal("Net 30");
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "Net 7" } });
    expect(dueInput().value).toBe("2026-12-10");
  });

  it("a hand-typed due date is kept and is what Create sends", () => {
    renderModal("Net 30");
    fireEvent.change(dueInput(), { target: { value: "2027-02-01" } });
    expect(dueInput().value).toBe("2027-02-01");
    fireEvent.click(screen.getByRole("button", { name: /create/i }));
    expect(mockCreate.mock.calls[0]![0]).toMatchObject({ dueDate: "2027-02-01" });
  });

  it("a business on the other side of the date line gets its own day (Auckland is already Dec 4)", () => {
    mockZone = "Pacific/Auckland";
    renderModal("Net 30");
    expect(dueInput().value).toBe("2027-01-03");
  });
});
