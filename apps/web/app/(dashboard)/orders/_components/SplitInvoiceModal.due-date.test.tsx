import * as React from "react";
import { fireEvent } from "@testing-library/react";
import { renderWithProviders, screen } from "@/test-utils/render";
import { toSplitInvoiceLine } from "@/lib/split-invoice-line";
import { SplitInvoiceModal } from "./SplitInvoiceModal";

// W-1790: the split invoice's terms and due date are the SERVER's (createPartialFromOrder): the customer's default terms,
// else the business default, counted from the order's business date, else the business's today (tenantTodayIso, UTC
// fallback). The modal posts neither unless the operator changes them; it only DISPLAYS the server's default. The clock
// is Thursday 2026-12-03 20:00 in New York (2026-12-04T01:00Z): the business is on Dec 3 while UTC is on Dec 4.

const mockCreate = jest.fn();
let mockZone: string | undefined = "America/New_York";
let mockCustomer: { defaultPaymentTerms?: string } | undefined;
let mockSettings: { defaultTerms?: string } | undefined;
let mockOrder: { customerId: string; orderDate: string | null } | undefined;

jest.mock("@/lib/tenant-timezone", () => ({
  ...jest.requireActual("@/lib/tenant-timezone"),
  useTenantTimeZone: () => mockZone,
}));
jest.mock("@/lib/api/customers", () => ({
  ...jest.requireActual("@/lib/api/customers"),
  useCustomer: (id: string) => ({ data: id === "cust-1" ? mockCustomer : undefined }), // the order's customer only
}));
jest.mock("@/lib/api/orders", () => ({
  ...jest.requireActual("@/lib/api/orders"),
  useOrder: () => ({ data: mockOrder }), // the modal reads the order's customer and business date itself
}));
jest.mock("@/lib/api/invoices", () => ({
  ...jest.requireActual("@/lib/api/invoices"),
  useCreatePartialInvoiceFromOrder: () => ({ mutate: mockCreate, isPending: false }),
  useInvoiceSettings: () => ({ data: mockSettings }),
}));

const EVENING_NY = new Date("2026-12-04T01:00:00Z");
const BACKDATED = "2026-11-20T00:00:00.000Z"; // the order's business date, stored as UTC midnight

function renderModal(orderDate: string | null = null) {
  mockOrder = { customerId: "cust-1", orderDate };
  return renderWithProviders(
    <SplitInvoiceModal
      isOpen
      onClose={jest.fn()}
      orderId="ord-1"
      orderNumber="ORD-1"
      items={[
        toSplitInvoiceLine(
          { id: "li-1", invoicedQty: 0, qty: 2, unitPrice: 5, name: "Widget" } as any,
          "Widget",
        ),
      ]}
    />,
  );
}

const dueInput = () => screen.getByLabelText("Due date") as HTMLInputElement;
const termsSelect = () => screen.getByLabelText("Terms") as HTMLSelectElement;
const create = () => fireEvent.click(screen.getByRole("button", { name: /create/i }));
const posted = () => mockCreate.mock.calls[0]![0] as Record<string, unknown>;

describe("SplitInvoiceModal - the terms and due date are the server's unless the operator changes them", () => {
  beforeEach(() => {
    mockZone = "America/New_York";
    mockCustomer = undefined;
    mockSettings = undefined;
    mockCreate.mockClear();
    jest.useFakeTimers({ now: EVENING_NY });
  });
  afterEach(() => jest.useRealTimers());

  it("untouched: shows Net 30 from the business's day (2027-01-02) and posts neither, so the server decides", () => {
    renderModal();
    expect(termsSelect().value).toBe("Net 30");
    expect(dueInput().value).toBe("2027-01-02");
    create();
    expect(posted()).not.toHaveProperty("dueDate");
    expect(posted()).not.toHaveProperty("paymentTermsLabel");
  });

  it("a Net 15 customer on a backdated order shows Net 15 from the order's date (2026-12-05) and posts neither", () => {
    mockCustomer = { defaultPaymentTerms: "Net 15" };
    renderModal(BACKDATED);
    expect(termsSelect().value).toBe("Net 15");
    expect(dueInput().value).toBe("2026-12-05");
    create();
    expect(posted()).not.toHaveProperty("dueDate");
    expect(posted()).not.toHaveProperty("paymentTermsLabel");
  });

  it("with no customer terms the business default shows (Due on Receipt is the business's own day)", () => {
    mockSettings = { defaultTerms: "Due on Receipt" };
    renderModal();
    expect(termsSelect().value).toBe("Due on Receipt");
    expect(dueInput().value).toBe("2026-12-03");
  });

  it("terms the operator picks count from the order's date and post both the label and that date", () => {
    renderModal(BACKDATED);
    fireEvent.change(termsSelect(), { target: { value: "Net 7" } });
    expect(dueInput().value).toBe("2026-11-27");
    create();
    expect(posted()).toMatchObject({ paymentTermsLabel: "Net 7", dueDate: "2026-11-27" });
  });

  it("a typed due date drops the terms label and is what Create sends", () => {
    renderModal();
    fireEvent.change(dueInput(), { target: { value: "2027-02-01" } });
    expect(dueInput().value).toBe("2027-02-01");
    create();
    expect(posted()).toMatchObject({ dueDate: "2027-02-01" });
    expect(posted().paymentTermsLabel).toBeUndefined();
  });

  it("while the business zone is unknown the day is the UTC day, as on the server (SA-943), never the device's", () => {
    mockZone = undefined;
    renderModal();
    expect(dueInput().value).toBe("2027-01-03"); // UTC Dec 4 + 30
  });

  it("a business on the other side of the date line gets its own day (Auckland is already Dec 4)", () => {
    mockZone = "Pacific/Auckland";
    renderModal();
    expect(dueInput().value).toBe("2027-01-03");
  });
});
