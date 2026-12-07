import * as React from "react";
import { fireEvent } from "@testing-library/react";
import { PAYMENT_TERM_PRESETS, termDays } from "@routeflow/types/payment-terms";
import { renderWithProviders, screen } from "@/test-utils/render";
import { toSplitInvoiceLine } from "@/lib/split-invoice-line";
import { SplitInvoiceModal } from "./SplitInvoiceModal";

// W-1790 (lead ruling): the web computes NO default terms and NO due date. "Customer's default terms" is preselected and
// posts nothing (the server's createPartialFromOrder applies its own rule from the order's date); picked terms post the
// label only (the server counts the date from them); a typed date posts the date only. The modal reads nothing to do it.

const mockCreate = jest.fn();
const mockGet = jest.fn((_url: string) => Promise.resolve({ data: {} }));

jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: (url: string) => mockGet(url),
    post: jest.fn().mockResolvedValue({ data: {} }),
    patch: jest.fn(),
    delete: jest.fn(),
  },
}));
jest.mock("@/lib/api/invoices", () => ({
  ...jest.requireActual("@/lib/api/invoices"),
  useCreatePartialInvoiceFromOrder: () => ({ mutate: mockCreate, isPending: false }),
}));

function renderModal() {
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
const pick = (v: string) => fireEvent.change(termsSelect(), { target: { value: v } });
const create = () => fireEvent.click(screen.getByRole("button", { name: /create/i }));
const posted = () => mockCreate.mock.calls[0]![0] as Record<string, unknown>;

describe("SplitInvoiceModal - the server owns the default terms and due date (W-1790)", () => {
  beforeEach(() => {
    mockCreate.mockClear();
    mockGet.mockClear();
  });

  it("untouched: Customer's default terms, no computed date, and Create posts neither field", () => {
    renderModal();
    expect(termsSelect().value).toBe("");
    expect(termsSelect().selectedOptions[0]!.textContent).toBe("Customer's default terms");
    expect(dueInput().value).toBe("");
    create();
    expect(posted()).not.toHaveProperty("paymentTermsLabel");
    expect(posted()).not.toHaveProperty("dueDate");
  });

  it("changing the terms and back to the customer's default posts neither field", () => {
    renderModal();
    pick("Net 15");
    pick("");
    create();
    expect(posted()).not.toHaveProperty("paymentTermsLabel");
    expect(posted()).not.toHaveProperty("dueDate");
  });

  it("picking Net 15 posts the terms only (the server counts the date) and shows no date", () => {
    renderModal();
    pick("Net 15");
    expect(dueInput().value).toBe("");
    create();
    expect(posted().paymentTermsLabel).toBe("Net 15");
    expect(posted()).not.toHaveProperty("dueDate");
  });

  it("a typed due date posts the date only, and the terms box says it is set by the due date", () => {
    renderModal();
    pick("Net 15");
    fireEvent.change(dueInput(), { target: { value: "2027-02-01" } });
    expect(termsSelect().value).toBe("");
    // Round 4 (R-2395/R-2396): not "Customer's default terms", which a typed date does not save.
    expect(termsSelect().selectedOptions[0]!.textContent).toBe("Set by due date");
    create();
    expect(posted().dueDate).toBe("2027-02-01");
    expect(posted()).not.toHaveProperty("paymentTermsLabel");
  });

  it("typing a date and then clearing it posts nothing, and the box reads Customer's default terms again", () => {
    renderModal();
    fireEvent.change(dueInput(), { target: { value: "2027-02-01" } });
    fireEvent.change(dueInput(), { target: { value: "" } });
    expect(termsSelect().value).toBe("");
    expect(termsSelect().selectedOptions[0]!.textContent).toBe("Customer's default terms");
    create();
    expect(posted()).not.toHaveProperty("paymentTermsLabel");
    expect(posted()).not.toHaveProperty("dueDate");
  });

  it("opening it reads nothing: no /customers and no /settings/invoice request", () => {
    renderModal();
    const urls = mockGet.mock.calls.map(([u]) => u);
    expect(urls.filter((u) => /\/customers|\/settings\/invoice/.test(u))).toEqual([]);
  });

  it("every term the select offers is one the server's termDays reads (no label the API would refuse)", () => {
    renderModal();
    const offered = Array.from(termsSelect().options)
      .map((o) => o.value)
      .filter((v) => v !== "" && !v.startsWith("__"));
    expect(offered).toEqual([...PAYMENT_TERM_PRESETS]);
    for (const v of offered) expect(termDays(v)).not.toBeNull();
  });
});
