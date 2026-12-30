import * as React from "react";
import { screen, renderWithProviders } from "@/test-utils/render";
import { seedSession } from "@/test-utils/session";
import InvoiceDetailPage from "./page";

/**
 * Row 345 + SA-1066 M3/M4: a pending-mirror draft names the moment it becomes sendable, from the ORDER's own path first
 * (a PICKUP order is picked up at a mixed business too) and the business's fulfilment capability otherwise. While neither is
 * known the page names NEITHER delivery nor pickup. There is no pill: the one reason sits beside the locked Send ("Sends
 * after pickup" / "Sends after delivery"), and the note under the header keeps the long form. The API still refuses to send
 * a mirror before hand-over (the owner rule: a draft until handed over, final at hand-over), so no copy says "now".
 */
let mockInvoice: Record<string, unknown>;
let mockCapability: unknown;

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
  useCounterSaleGate: () => ({ capability: mockCapability, loading: false }),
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

jest.mock("@/lib/api/invoice-cc", () => ({
  ...jest.requireActual("@/lib/api/invoice-cc"),
  useInvoiceCc: () => ({ data: { recipients: [], automaticSends: false }, isLoading: false }),
}));

const draftMirror = () => ({
  id: "inv-1",
  invoiceNumber: "INV-0015",
  status: "DRAFT",
  pendingMirror: true,
  total: "35.00",
  paidAmount: "0.00",
  balanceDue: "35.00",
  issueDate: "2026-09-01T00:00:00.000Z",
  customer: { id: "c1", businessName: "Acme Foods" },
  items: [],
  payments: [],
  orderId: "o1",
  sendLocked: { reason: "SENDS_AFTER_DELIVERY" },
  order: { status: "CONFIRMED", orderNumber: "ORD-9", fulfillPath: "PICKUP" },
});

beforeEach(() => {
  seedSession("OPERATOR");
  mockInvoice = draftMirror();
});
afterEach(() => seedSession(null));

const STORE_ONLY = { methods: ["PICKUP"], staffDefault: "PICKUP", counter: "always" };
const MIXED = { methods: ["PICKUP", "ROUTE"], staffDefault: "ROUTE", counter: "optional" };
const show = (fulfillPath: string, capability: unknown) => {
  mockCapability = capability;
  mockInvoice = { ...draftMirror(), order: { ...draftMirror().order, fulfillPath } };
  renderWithProviders(<InvoiceDetailPage />);
  return document.body.textContent ?? "";
};

describe("invoice page: the pending-mirror wording follows the order, then the capability", () => {
  it("R3: a PICKUP order at a mixed business says pickup and handed over, never delivery", () => {
    const text = show("PICKUP", MIXED);
    expect(text).toContain("This invoice follows order #ORD-9 until it's handed over.");
    expect(text).toContain("choose Update from order.");
    expect(text).not.toMatch(/automatic/i);
    expect(screen.getByText("Sends after pickup")).toBeInTheDocument();
    expect(text).not.toMatch(/deliver/i);
  });

  it("W-2593: where the lines can be changed, the banner's Edit is a link to the edit page", () => {
    mockInvoice = { ...draftMirror(), linesEditableBeforeDelivery: true, editAction: "EDIT_ORDER" };
    renderWithProviders(<InvoiceDetailPage />);
    expect(document.body.textContent).toContain("To change what's billed, choose Edit. If");
    const banner = screen.getByRole("link", { name: "Edit this invoice" });
    expect(banner).toHaveAttribute("href", "/invoices/inv-1/edit");
    expect(banner).toHaveClass("min-h-11");
  });

  it("R3a: a ROUTE order at the same business says delivery", () => {
    const text = show("ROUTE", MIXED);
    expect(text).toContain("until it's delivered.");
    expect(text).not.toMatch(/automatic/i);
    expect(screen.getByText("Sends after delivery")).toBeInTheDocument();
  });

  it("R3b: capability not known: a PICKUP order still says pickup", () => {
    const text = show("PICKUP", undefined);
    expect(text).not.toMatch(/automatic/i);
    expect(screen.getByText("Sends after pickup")).toBeInTheDocument();
  });

  it("R3b: capability not known: any other order is neutral, naming neither moment", () => {
    const text = show("ROUTE", undefined);
    expect(text).toContain("until it's handed over or delivered.");
    expect(text).not.toMatch(/after delivery|after pickup/);
    expect(screen.getByText("Sends once handed over or delivered")).toBeInTheDocument();
  });

  it("a store-only business with a ROUTE-less order still reads pickup", () => {
    const text = show("SHIP", STORE_ONLY);
    expect(text).toContain("until it's handed over.");
  });

  it("R4: no pill repeats the reason", () => {
    const text = show("PICKUP", MIXED);
    expect(text).not.toContain("Mirrors the order");
    expect(text).not.toContain("Ready to send after pickup.");
    expect(text).not.toMatch(/ready to send after delivery/i);
  });

  it("R4a: the email button is disabled and the reason beside it is what describes it", () => {
    show("ROUTE", MIXED);
    const send = screen.getByRole("button", { name: "Issue and email" });
    expect(send).toBeDisabled();
    expect(screen.queryByRole("button", { name: "Issue invoice" })).toBeNull(); // W-3600: nor issued early
    expect(send).toHaveAccessibleDescription("Sends after delivery");
  });
});

/** W-3620: an invoice that was already out, back in draft after "Change customer", with its order still not delivered. */
describe("invoice page: issued before, its order not delivered", () => {
  it.each([
    [false, []],
    [true, ["Mark delivered"]],
  ])("issue and email are open again (a saved sale: %s)", (issueSaleOffered, also) => {
    mockInvoice = {
      ...draftMirror(),
      sendLocked: null,
      customer: { ...draftMirror().customer, email: "ap@acme.test" },
      deliverLater: issueSaleOffered,
      issueSaleOffered,
    };
    renderWithProviders(<InvoiceDetailPage />);
    for (const name of ["Issue invoice", "Issue and email", ...also])
      expect(screen.getByRole("button", { name })).toBeEnabled();
    expect(document.body.textContent).not.toMatch(/sends after|sends once/i);
  });
});

describe("invoice page: a saved draft (W-2672)", () => {
  const saved = (linesEditableBeforeDelivery: boolean) => {
    mockCapability = STORE_ONLY;
    mockInvoice = {
      ...draftMirror(),
      editAction: "EDIT_ORDER",
      linesEditableBeforeDelivery,
      issueSaleOffered: linesEditableBeforeDelivery, // the server offers both to the same people
      order: { ...draftMirror().order, status: "DRAFT" },
    };
    renderWithProviders(<InvoiceDetailPage />);
    return document.body.textContent ?? "";
  };

  it("lines open: no note, no locked email button, no Update from order, no Edit on order; Edit stays", () => {
    const text = saved(true);
    expect(text).not.toContain("This invoice follows order");
    expect(screen.queryByRole("button", { name: "Issue and email" })).toBeNull();
    expect(screen.queryByText("Update from order")).toBeNull();
    expect(screen.queryByText("Edit on order")).toBeNull();
    expect(screen.getAllByRole("link", { name: "Edit" }).length).toBeGreaterThan(0);
  });

  it("lines shut (switch off, or not theirs to issue): as before", () => {
    expect(saved(false)).toContain("This invoice follows order");
    expect(screen.getByRole("button", { name: "Issue and email" })).toBeDisabled();
  });
});
