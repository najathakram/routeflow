import * as React from "react";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Providers } from "@/app/providers";
import { seedSession } from "@/test-utils/session";
import { POS_COPY } from "@/lib/pos-copy";
import OrderDetailPage from "./page";

/**
 * SA-763r P-2, the order page of a POS-mode order (PICKUP and not a counter sale): a 3-step progress
 * (Confirmed, Invoice (draft), Handed over), no Out-for-delivery and no DELIVERED status action, one
 * primary per state (Create invoice, Hand over, Record payment / Print), Edit order always there and
 * Switch to delivery until delivered. Counter sales (counterSale true) are unaffected.
 */
const get = jest.fn();
const post = jest.fn();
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
jest.mock("@/app/(dashboard)/returns/_components/RecordReturnAction", () => ({
  RecordReturnAction: () => <button type="button">Record return</button>,
}));
jest.mock("@/lib/api-client", () => ({
  ...jest.requireActual("@/lib/api-client"),
  apiClient: {
    get: (...a: unknown[]) => get(...a),
    patch: (...a: unknown[]) => patch(...a),
    post: (...a: unknown[]) => post(...a),
  },
}));

const INV = (status: string) => [
  { id: "i1", invoiceNumber: "INV-1", status, total: 10, payments: [] },
];
const order = (status: string, extra: Record<string, unknown> = {}) => ({
  id: "o1",
  orderNumber: "ORD-1",
  customerId: "cust-9",
  customer: { id: "cust-9", businessName: "Acme Retail" },
  status,
  fulfillPath: "PICKUP",
  counterSale: false,
  cancelBlockedReason: null,
  editWindow: { editable: status !== "CANCELLED" },
  urgent: false,
  subtotal: 10,
  tax: 0,
  total: 10,
  lineItems: [],
  invoices: [],
  ...extra,
});

const open = async (status: string, extra: Record<string, unknown> = {}) => {
  seedSession("OPERATOR");
  get.mockImplementation((url: string) =>
    Promise.resolve({
      data:
        url === "/orders/o1"
          ? order(status, extra)
          : // The till-only Hand over button reads the operator's permissions; this one holds every group.
            url === "/users/me/permissions"
            ? {
                role: "OPERATOR",
                isAccountAdmin: false,
                groups: ["PRICING", "ORDERS", "COUNTER", "FINANCE"],
                version: 1,
                mode: "shadow",
              }
            : [],
    }),
  );
  render(
    <Providers>
      <OrderDetailPage />
    </Providers>,
  );
  await screen.findByText(/ORD-1/);
};
const has = (re: RegExp) => !!screen.queryByRole("button", { name: re });
const hasLink = (re: RegExp) => !!screen.queryByRole("link", { name: re });
const steps = () =>
  within(screen.getByRole("list", { name: "Order progress" })).getAllByRole("listitem");

beforeEach(() => jest.clearAllMocks());
afterEach(() => seedSession(null));

describe("POS order page: progress", () => {
  it("CONFIRMED with no invoice: Confirmed done, Invoice (no draft yet) is the current step", async () => {
    await open("CONFIRMED");
    const [a, b, c] = steps();
    expect(a).toHaveTextContent("Confirmed");
    expect(a).toHaveAttribute("data-done", "true");
    expect(b).toHaveTextContent(/^Invoice/);
    expect(b).not.toHaveTextContent("(draft)");
    expect(b).toHaveAttribute("aria-current", "step");
    expect(c).toHaveTextContent("Handed over");
    expect(c).toHaveAttribute("data-done", "false");
  });

  it("DELIVERED with a final invoice: all three steps done and the invoice step is no longer a draft", async () => {
    await open("DELIVERED", { invoices: INV("SENT") });
    const items = steps();
    expect(items.map((i) => i.getAttribute("data-done"))).toEqual(["true", "true", "true"]);
    // SA-1071 V1: the step now names the invoice (a link to it) once one exists
    expect(items[1]).toHaveTextContent(/^Invoice INV-1 \(completed\)$/);
  });

  it("a counter sale and a ROUTE order get no POS progress", async () => {
    await open("CONFIRMED", { counterSale: true });
    expect(screen.queryByRole("list", { name: "Order progress" })).toBeNull();
  });
});

describe("POS order page: one primary per state", () => {
  it("CONFIRMED, no invoice: Create invoice is the primary; no Out for delivery, no Mark delivered", async () => {
    await open("CONFIRMED");
    expect(has(/^Create invoice$/)).toBe(true);
    expect(has(/^Out for delivery$/)).toBe(false);
    expect(has(/^Mark delivered$/)).toBe(false);
    expect(has(/^Mark delivered$/)).toBe(false);
  });

  it("Create invoice POSTs from-order (the retry after a failed 2nd step of Confirm and invoice)", async () => {
    post.mockResolvedValue({ data: [] });
    await open("CONFIRMED");
    fireEvent.click(screen.getByRole("button", { name: /^Create invoice$/ }));
    await waitFor(() => expect(post).toHaveBeenCalledWith("/invoices/from-order/o1"));
  });

  it("CONFIRMED with an invoice: Hand over replaces Create invoice and opens the pickup dialog", async () => {
    await open("CONFIRMED", { invoices: INV("DRAFT") });
    expect(has(/^Create invoice$/)).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: /^Hand over$/ }));
    expect(await screen.findByRole("dialog")).toBeInTheDocument();
  });

  it("R2: Ready, no invoice: Create invoice is a secondary beside Hand over, the one filled primary", async () => {
    await open("OUT_FOR_DELIVERY");
    const hand = await screen.findByRole("button", { name: /^Hand over$/ });
    expect(hand).toHaveClass("bg-accent-strong");
    const create = screen.getByRole("button", { name: /^Create invoice$/ });
    expect(create).not.toHaveClass("bg-accent-strong");
    const panel = screen.getByRole("button", { name: /^Generate Invoice \(full order\)$/ });
    expect(panel).not.toHaveClass("bg-accent-strong");
  });

  it("R2b: Ready, no invoice: Hand over still opens the pickup dialog", async () => {
    await open("OUT_FOR_DELIVERY");
    fireEvent.click(await screen.findByRole("button", { name: /^Hand over$/ }));
    expect(await screen.findByRole("dialog")).toBeInTheDocument();
  });

  it("R2a: Ready with an invoice: no Create invoice", async () => {
    await open("OUT_FOR_DELIVERY", { invoices: INV("DRAFT") });
    await screen.findByRole("button", { name: /^Hand over$/ });
    expect(has(/^Create invoice$/)).toBe(false);
  });

  it("R2c: a delivery order out for delivery: no row Create invoice, the panel button stays the filled primary", async () => {
    await open("OUT_FOR_DELIVERY", { fulfillPath: "ROUTE" });
    expect(has(/^Create invoice$/)).toBe(false);
    const panel = screen.getByRole("button", { name: /^Generate Invoice \(full order\)$/ });
    expect(panel).toHaveClass("bg-accent-strong");
  });

  it("DELIVERED, unpaid invoice: Record payment is the primary and links to the invoice", async () => {
    await open("DELIVERED", { invoices: INV("SENT") });
    expect(has(/^Hand over$/)).toBe(false);
    expect(has(/^Mark delivered$/)).toBe(false);
    expect(screen.getByRole("link", { name: /^Record payment$/ })).toHaveAttribute(
      "href",
      "/invoices/i1",
    );
  });

  it("DELIVERED, paid invoice: Print invoice instead of Record payment", async () => {
    await open("DELIVERED", { invoices: INV("PAID") });
    expect(hasLink(/^Record payment$/)).toBe(false);
    // SA-1026 B: Print invoice is a one-tap print now (it used to link to the invoice page)
    expect(screen.getByRole("button", { name: /^Print invoice$/ })).toBeInTheDocument();
  });
});

describe("POS order page: edit and switch", () => {
  it("Edit order is available, and Switch to delivery is offered until delivered", async () => {
    await open("CONFIRMED", { invoices: INV("DRAFT") });
    expect(has(/^Edit order$/)).toBe(true);
    expect(has(/^Switch to delivery$/)).toBe(true);
  });

  it("Switch to delivery asks first, then PATCHes fulfill-path ROUTE", async () => {
    patch.mockResolvedValue({ data: {} });
    await open("CONFIRMED", { invoices: INV("DRAFT") });
    fireEvent.click(screen.getByRole("button", { name: /^Switch to delivery$/ }));
    await screen.findByText(/Move this order off store pickup\?/);
    expect(patch).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Move order" }));
    await waitFor(() =>
      expect(patch).toHaveBeenCalledWith("/orders/o1/fulfill-path", { fulfillPath: "ROUTE" }),
    );
  });

  it("DELIVERED: Edit order stays, Switch to delivery is gone", async () => {
    await open("DELIVERED", { invoices: INV("SENT") });
    expect(has(/^Edit order$/)).toBe(true);
    expect(has(/^Switch to delivery$/)).toBe(false);
  });

  const line = { id: "li-1", productId: "p-1", qty: 5, unitPrice: 10, subtotal: 50 };
  // W-3175: an admin's cut puts the goods back, so the note would have them booked twice.
  it.each([
    ["LOCKED", true],
    ["CORRECT", false],
  ])("editing a handed-over order, line %s: no-restock note %s", async (lineEditMode, shown) => {
    await open("DELIVERED", {
      invoices: INV("SENT"),
      lineItems: [{ ...line, status: "DELIVERED", deliveredQty: 5, lineEditMode }],
    });
    fireEvent.click(screen.getByRole("button", { name: /^Edit order$/ }));
    await screen.findByRole("button", { name: /^save changes$/i });
    expect(!!screen.queryByText(POS_COPY.cutAfterHandOver)).toBe(shown);
  });

  it.each([
    ["Edit order", {}],
    ["Edit Items", { counterSale: true }],
  ])("Reopen order names the button on the screen: %s", async (name, extra) => {
    await open("DELIVERED", {
      invoices: INV("SENT"),
      lineItems: [{ ...line, status: "DELIVERED", deliveredQty: 5, lineEditMode: "CORRECT" }],
      ...extra,
    });
    expect(screen.getByRole("button", { name })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Reopen order" }));
    expect(screen.getAllByText(new RegExp(`use ${name}: the order stays delivered`))).toHaveLength(
      2,
    );
  });

  it("a counter sale keeps 'Edit Items' and gets no POS actions", async () => {
    await open("CONFIRMED", { counterSale: true });
    expect(has(/^Edit Items$/)).toBe(true);
    expect(has(/^Create invoice$/)).toBe(false);
    expect(has(/^Switch to delivery$/)).toBe(false);
  });
});

describe("POS order page: Ready for pickup, VOID invoices, a11y, hand-over label, refresh", () => {
  it("every PICKUP order (portal or POS, not counterSale) offers Ready for pickup until handed over; Hand over is the primary once invoiced", async () => {
    await open("CONFIRMED", { invoices: INV("DRAFT") });
    expect(has(/^Ready for pickup$/)).toBe(true);
    expect(has(/^Hand over$/)).toBe(true);
    expect(has(/^Create invoice$/)).toBe(false);
  });

  it("Ready for pickup posts the one server step (POST ready-for-pickup, never a bare status PATCH)", async () => {
    post.mockResolvedValue({ data: { notice: "SENT", email: "buyer@acme.test" } });
    await open("CONFIRMED", { invoices: INV("DRAFT") });
    fireEvent.click(screen.getByRole("button", { name: /^Ready for pickup$/ }));
    await waitFor(() => expect(post).toHaveBeenCalledWith("/orders/o1/ready-for-pickup"));
    expect(patch).not.toHaveBeenCalled();
  });

  it("a PENDING order offers Ready for pickup as well as Confirm order, and Ready posts straight away", async () => {
    post.mockResolvedValue({ data: { notice: "NO_EMAIL" } });
    await open("PENDING");
    expect(has(/^Confirm order$/)).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: /^Ready for pickup$/ }));
    await waitFor(() => expect(post).toHaveBeenCalledWith("/orders/o1/ready-for-pickup"));
    expect(patch).not.toHaveBeenCalled();
  });

  it("no Ready for pickup once handed over", async () => {
    await open("DELIVERED", { invoices: INV("SENT") });
    expect(has(/^Ready for pickup$/)).toBe(false);
  });

  it("a VOID invoice is not an invoice: Create invoice is still offered and the step is not done", async () => {
    await open("CONFIRMED", { invoices: INV("VOID") });
    expect(has(/^Create invoice$/)).toBe(true);
    expect(steps()[1]).toHaveAttribute("data-done", "false");
  });

  it("DELIVERED with a VOID and a PAID invoice: Print, not Record payment", async () => {
    await open("DELIVERED", {
      invoices: [
        { id: "i0", invoiceNumber: "INV-0", status: "VOID", total: 10, payments: [] },
        { id: "i1", invoiceNumber: "INV-1", status: "PAID", total: 10, payments: [] },
      ],
    });
    expect(hasLink(/^Record payment$/)).toBe(false);
    expect(screen.getByRole("button", { name: /^Print invoice$/ })).toBeInTheDocument();
  });

  it("completed steps carry screen-reader text", async () => {
    await open("CONFIRMED");
    expect(steps()[0]).toHaveTextContent("Confirmed (completed)");
    expect(steps()[2]).not.toHaveTextContent("completed");
  });

  it("the hand-over dialog's confirm button reads Hand over for a POS order", async () => {
    await open("CONFIRMED", { invoices: INV("DRAFT") });
    fireEvent.click(screen.getByRole("button", { name: /^Hand over$/ }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByRole("button", { name: /^Hand over$/ })).toBeInTheDocument();
    expect(within(dialog).queryByRole("button", { name: /^Picked up$/ })).toBeNull();
  });

  it("Create invoice refreshes the order: the Create invoice button gives way to Hand over without a reload", async () => {
    post.mockImplementation(() => {
      get.mockImplementation((url: string) =>
        Promise.resolve({
          data: url === "/orders/o1" ? order("CONFIRMED", { invoices: INV("DRAFT") }) : [],
        }),
      );
      return Promise.resolve({ data: [] });
    });
    await open("CONFIRMED");
    fireEvent.click(screen.getByRole("button", { name: /^Create invoice$/ }));
    await waitFor(() => expect(has(/^Create invoice$/)).toBe(false));
    expect(has(/^Hand over$/)).toBe(true);
    expect(steps()[1]).toHaveTextContent("Invoice (draft) INV-1 (completed)"); // SA-1071 V1: names the invoice
  });
});
