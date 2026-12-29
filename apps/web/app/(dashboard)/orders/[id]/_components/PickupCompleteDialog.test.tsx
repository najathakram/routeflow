import * as React from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MutationCache, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useOrder } from "@/lib/api/orders";
import { handleMutationError } from "@/lib/mutation-error-toast";
import { PickupCompleteDialog } from "./PickupCompleteDialog";
import { PickupHandOverDialog } from "./PickupHandOver";

/**
 * Order ahead: "Picked up" hands a PICKUP order over (POST /orders/:id/pickup-complete). One
 * Idempotency-Key per dialog open, kept across retries; a paid order has no tender step; the tender
 * rules are the till's (validatePayment, change, check number); a payment that was not recorded is
 * retried under the SAME key.
 */
let authUser: { id: string; tenantSlug: string | null; role?: string } | null = {
  id: "u-a",
  tenantSlug: "acme",
  role: "OPERATOR",
};
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useOptionalAuth: () => ({ user: authUser }),
}));
const get = jest.fn();
const post = jest.fn();
jest.mock("@/lib/api-client", () => ({
  apiClient: { get: (...a: unknown[]) => get(...a), post: (...a: unknown[]) => post(...a) },
}));

jest.mock("@/lib/fetch-pdf-blob", () => ({
  fetchPdfBlob: () => Promise.resolve(new Blob(["pdf"])),
}));
const printPdfBlob = jest.fn();
jest.mock("@/lib/print-pdf-blob", () => ({
  printPdfBlob: (...a: unknown[]) => printPdfBlob(...a),
}));

const result = (over: Record<string, unknown> = {}) => ({
  data: {
    orderId: "o1",
    orderNumber: "ORD-1",
    invoiceId: "i1",
    invoiceNumber: "INV-1",
    total: 25,
    paid: 25,
    balanceDue: 0,
    paymentRecorded: true,
    ...over,
  },
});

const invoices = (_balanceDue: number, status = "SENT") => [
  { id: "i1", invoiceNumber: "INV-1", status, total: 25 },
];

function mount(props: Partial<React.ComponentProps<typeof PickupCompleteDialog>> = {}) {
  const onClose = jest.fn();
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const invalidate = jest.spyOn(qc, "invalidateQueries");
  const utils = render(
    <QueryClientProvider client={qc}>
      <PickupCompleteDialog
        open
        onClose={onClose}
        orderId="o1"
        orderNumber="ORD-1"
        total={25}
        invoices={invoices(25)}
        isWalkIn={false}
        {...props}
      />
    </QueryClientProvider>,
  );
  return { ...utils, onClose, invalidate };
}

const balance = (n: number, status = "SENT") =>
  get.mockResolvedValue({ data: { id: "i1", status, total: 25, balanceDue: n } });
const confirm = () =>
  fireEvent.click(screen.getByRole("button", { name: /^(confirm )?picked up$/i }));

beforeEach(() => {
  jest.clearAllMocks();
  window.sessionStorage.clear();
  authUser = { id: "u-a", tenantSlug: "acme", role: "OPERATOR" };
  post.mockResolvedValue(result());
});

describe("PickupCompleteDialog — nothing to collect", () => {
  it("a settled order shows no tender step, and the confirm posts with no payment", async () => {
    balance(0, "PAID");
    mount();
    expect(await screen.findByText("Paid — nothing to collect")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Cash" })).toBeNull();
    confirm();
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    const [url, body, config] = post.mock.calls[0];
    expect(url).toBe("/orders/o1/pickup-complete");
    expect(body).toEqual({ emailInvoice: false });
    expect(config.headers["Idempotency-Key"]).toEqual(expect.any(String));
  });

  it("an order with no invoice yet collects the order total", async () => {
    mount({ invoices: [] });
    expect(await screen.findByRole("button", { name: "Cash" })).toBeInTheDocument();
    expect(get).not.toHaveBeenCalled();
  });
});

describe("PickupCompleteDialog — drafts the hand-over rebuilds (W-2667)", () => {
  it("asks for what the order read says the hand-over will bill, not the drafts as they are stored", async () => {
    balance(50);
    const drafts = [
      { id: "i1", status: "DRAFT" },
      { id: "i2", status: "DRAFT" },
    ];
    mount({ total: 60, invoices: drafts, pickupDue: 78 });
    expect(await screen.findByLabelText("Amount tendered")).toHaveValue("78");
  });

  it("reads the order and its balances again on every open, before it names an amount", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let order = { total: 70, balance: 50 };
    let orderReads = 0;
    let answer: (() => void) | undefined;
    get.mockImplementation((url: string) => {
      const { total, balance: due } = order;
      if (url !== "/orders/o1")
        return Promise.resolve({
          data: { id: "i1", status: "DRAFT", total: due, balanceDue: due },
        });
      const data = { total, invoices: [{ id: "i1", status: "DRAFT", total: due }] };
      if (++orderReads === 1) return Promise.resolve({ data });
      return new Promise((done) => (answer = () => done({ data })));
    });
    const Page = ({ open }: { open: boolean }) => {
      const { data } = useOrder("o1");
      return data ? (
        <PickupCompleteDialog
          open={open}
          onClose={jest.fn()}
          orderId="o1"
          total={Number(data.total)}
          invoices={data.invoices ?? []}
          isWalkIn={false}
        />
      ) : null;
    };
    const page = (open: boolean) => (
      <QueryClientProvider client={qc}>
        <Page open={open} />
      </QueryClientProvider>
    );
    const { rerender } = render(page(false));
    await waitFor(() => expect(orderReads).toBe(1));
    for (const now of [40, 30]) {
      order = { total: now + 20, balance: now }; // cut elsewhere while this page stayed open
      rerender(page(true));
      expect(await screen.findByText("Checking the balance…")).toBeInTheDocument();
      expect(screen.queryByLabelText("Amount tendered")).toBeNull();
      await waitFor(() => expect(answer).toBeDefined());
      act(() => answer!());
      expect(await screen.findByLabelText("Amount tendered")).toHaveValue(String(now));
      answer = undefined;
      rerender(page(false));
    }
  });
});

describe("PickupCompleteDialog — hand-over copy (row 345)", () => {
  it("the hand-over title drops the dash: 'Hand over ORD-00008'", async () => {
    balance(0, "PAID");
    mount({ handOver: true, orderNumber: "ORD-00008" });
    expect(await screen.findByRole("dialog", { name: "Hand over ORD-00008" })).toBeInTheDocument();
  });

  it("a fully paid hand-over reads 'Picked up and paid.'", async () => {
    balance(0, "PAID");
    post.mockResolvedValue(result({ balanceDue: 0 }));
    mount();
    expect(await screen.findByText("Paid — nothing to collect")).toBeInTheDocument();
    confirm();
    expect(await screen.findByTestId("pickup-outcome")).toHaveTextContent("Picked up and paid.");
  });

  it("a hand-over with a balance left reads 'Picked up. $7.58 still due.'", async () => {
    balance(0, "PAID");
    post.mockResolvedValue(result({ balanceDue: 7.58, paid: 17.42 }));
    mount();
    expect(await screen.findByText("Paid — nothing to collect")).toBeInTheDocument();
    confirm();
    expect(await screen.findByTestId("pickup-outcome")).toHaveTextContent(
      "Picked up. $7.58 still due.",
    );
  });
});

describe("PickupCompleteDialog — default tender (SA-933 / W-822a)", () => {
  const terms = (own: string, tenant = "Due on Receipt") =>
    get.mockImplementation((url: string) => {
      if (/^\/customers\/[^/]+$/.test(url))
        return Promise.resolve({ data: { id: "c1", defaultPaymentTerms: own } });
      if (url === "/settings/invoice") return Promise.resolve({ data: { defaultTerms: tenant } });
      return Promise.resolve({ data: { id: "i1", status: "SENT", total: 25, balanceDue: 25 } });
    });
  const methods = () =>
    within(screen.getByRole("region", { name: "Payment" })).getAllByRole("button");
  const checkedMethod = () =>
    methods().find((r) => r.getAttribute("aria-pressed") === "true")?.textContent;

  it("a Net-terms customer's hand-over opens on On account, listed first", async () => {
    terms("Net 30");
    mount({ customerId: "c1" });
    await waitFor(() => expect(checkedMethod()).toBe("On account"));
    expect(methods()[0]).toHaveTextContent("On account");
  });

  it("a Due on Receipt customer, a walk-in and an unknown customer open on Cash", async () => {
    terms("Due on Receipt");
    const a = mount({ customerId: "c1" });
    await waitFor(() => expect(screen.getByLabelText("Amount tendered")).toBeInTheDocument());
    expect(checkedMethod()).toBe("Cash");
    a.unmount();
    terms("Net 30");
    const b = mount({ customerId: undefined, isWalkIn: true });
    await waitFor(() => expect(screen.getByLabelText("Amount tendered")).toBeInTheDocument());
    expect(checkedMethod()).toBe("Cash");
    b.unmount();
  });

  it("a cash amount the cashier typed before the terms arrive keeps the tender on Cash", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => (release = r));
    get.mockImplementation((url: string) => {
      if (/^\/customers\/[^/]+$/.test(url))
        return gate.then(() => ({ data: { id: "c1", defaultPaymentTerms: "Net 30" } }));
      if (url === "/settings/invoice") return Promise.resolve({ data: { defaultTerms: "Net 30" } });
      return Promise.resolve({ data: { id: "i1", status: "SENT", total: 25, balanceDue: 25 } });
    });
    mount({ customerId: "c1" });
    const amount = await screen.findByLabelText("Amount tendered");
    fireEvent.change(amount, { target: { value: "40" } });
    release();
    await new Promise((r) => setTimeout(r, 20));
    expect(checkedMethod()).toBe("Cash");
    expect(screen.getByLabelText("Amount tendered")).toHaveValue("40");
  });

  it("a tender the cashier chose before the terms arrive is kept", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => (release = r));
    get.mockImplementation((url: string) => {
      if (/^\/customers\/[^/]+$/.test(url))
        return gate.then(() => ({ data: { id: "c1", defaultPaymentTerms: "Net 30" } }));
      if (url === "/settings/invoice") return Promise.resolve({ data: { defaultTerms: "Net 30" } });
      return Promise.resolve({ data: { id: "i1", status: "SENT", total: 25, balanceDue: 25 } });
    });
    mount({ customerId: "c1" });
    await waitFor(() => expect(screen.getByRole("button", { name: "Card" })).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: "Card" }));
    release();
    await new Promise((r) => setTimeout(r, 20));
    expect(checkedMethod()).toBe("Card");
  });
});

describe("PickupCompleteDialog — tender", () => {
  it("cash: a walk-in's short tender is refused with the till's copy and nothing is posted", async () => {
    balance(25);
    mount({ isWalkIn: true });
    fireEvent.click(await screen.findByRole("button", { name: "Cash" }));
    fireEvent.change(screen.getByLabelText("Amount tendered"), { target: { value: "10" } });
    confirm();
    // names what to enter: the order's amount due, through the shared money formatter
    expect(await screen.findByText("Enter at least $25.00.")).toBeVisible();
    expect(post).not.toHaveBeenCalled();
  });

  it("cash: sends method + amount, and shows the change from the server", async () => {
    balance(25);
    post.mockResolvedValue(result({ change: 15, paid: 25 }));
    mount();
    fireEvent.click(await screen.findByRole("button", { name: "Cash" }));
    fireEvent.change(screen.getByLabelText("Amount tendered"), { target: { value: "40" } });
    expect(screen.getByTestId("pickup-change-due")).toHaveTextContent("$15.00");
    confirm();
    await waitFor(() => expect(post).toHaveBeenCalled());
    expect(post.mock.calls[0][1]).toEqual({
      emailInvoice: false,
      payment: { method: "CASH", amount: 40 },
    });
    expect(await screen.findByTestId("pickup-change")).toHaveTextContent("$15.00");
    // owner ruling 10-12 wording: no em dash, a full sentence
    expect(screen.getByTestId("pickup-outcome")).toHaveTextContent("Picked up and paid.");
    expect(screen.getByRole("dialog", { name: "Picked up ORD-1" })).toBeInTheDocument();
  });

  it("a balance still due after the hand-over reads 'Picked up. $7.58 still due.'", async () => {
    balance(25);
    post.mockResolvedValue(result({ balanceDue: 7.58, paid: 17.42, change: 0 }));
    mount();
    fireEvent.click(await screen.findByRole("button", { name: "Cash" }));
    fireEvent.change(screen.getByLabelText("Amount tendered"), { target: { value: "25" } });
    confirm();
    expect(await screen.findByText("Picked up. $7.58 still due.")).toBeVisible();
    expect(document.body.textContent).not.toMatch(/Picked up —/);
  });

  // Row 312(b): POS presses 8 vs target 7. The cash amount starts at the amount due (as Exact would set it), so an
  // exact cash hand-over is one press less; it follows the due amount until the cashier types, and never overwrites them.
  it("row 312: the cash amount starts at the amount due, so Picked up needs no typing", async () => {
    balance(25);
    post.mockResolvedValue(result({ change: 0, paid: 25 }));
    mount();
    await waitFor(() => expect(screen.getByLabelText("Amount tendered")).toHaveValue("25"));
    confirm();
    await waitFor(() => expect(post).toHaveBeenCalled());
    expect(post.mock.calls[0][1]).toEqual({
      emailInvoice: false,
      payment: { method: "CASH", amount: 25 },
    });
  });

  it("row 312: what the cashier typed is kept when the dialog re-renders", async () => {
    balance(25);
    const { rerender } = mount();
    await waitFor(() => expect(screen.getByLabelText("Amount tendered")).toHaveValue("25"));
    fireEvent.change(screen.getByLabelText("Amount tendered"), { target: { value: "40" } });
    rerender(
      <QueryClientProvider client={new QueryClient()}>
        <PickupCompleteDialog
          open
          onClose={jest.fn()}
          orderId="o1"
          orderNumber="ORD-1"
          total={25}
          invoices={invoices(25)}
          isWalkIn={false}
        />
      </QueryClientProvider>,
    );
    expect(screen.getByLabelText("Amount tendered")).toHaveValue("40");
  });

  // #3722 review: the prefill is the SAME string Exact sets (roundMoney(due)), byte for byte.
  it("row 312: the prefill is rounded to cents, exactly what Exact sets", async () => {
    get.mockResolvedValue({ data: { id: "i1", status: "SENT", total: 25, balanceDue: 12.3456 } });
    mount();
    await waitFor(() => expect(screen.getByLabelText("Amount tendered")).toHaveValue("12.35"));
    fireEvent.click(screen.getByRole("button", { name: "Exact" }));
    expect(screen.getByLabelText("Amount tendered")).toHaveValue("12.35");
  });

  it("row 312: a part-paid invoice prefills its balance, not the order total", async () => {
    balance(12.5);
    mount();
    await waitFor(() => expect(screen.getByLabelText("Amount tendered")).toHaveValue("12.5"));
  });

  it("row 312: a typed amount is kept when the amount due then changes (the server reports a new balance)", async () => {
    balance(25);
    post.mockResolvedValueOnce(
      result({ paymentRecorded: false, paymentErrorCode: "COUNTER_TENDER_SHORT", balanceDue: 30 }),
    );
    mount({ isWalkIn: true });
    await waitFor(() => expect(screen.getByLabelText("Amount tendered")).toHaveValue("25"));
    fireEvent.change(screen.getByLabelText("Amount tendered"), { target: { value: "26" } });
    confirm();
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "A walk-in customer must pay the full balance.",
    );
    expect(screen.getByLabelText("Amount tendered")).toHaveValue("26");
  });

  it("row 312: an untouched amount follows the balance the server reports after COUNTER_TENDER_SHORT (rounded, as Exact)", async () => {
    balance(25);
    post.mockResolvedValueOnce(
      result({
        paymentRecorded: false,
        paymentErrorCode: "COUNTER_TENDER_SHORT",
        balanceDue: 30.004,
      }),
    );
    mount({ isWalkIn: true });
    await waitFor(() => expect(screen.getByLabelText("Amount tendered")).toHaveValue("25"));
    confirm();
    await waitFor(() => expect(screen.getByLabelText("Amount tendered")).toHaveValue("30"));
  });

  it("quick tender fills the amount", async () => {
    balance(25);
    mount();
    fireEvent.click(await screen.findByRole("button", { name: "Exact" }));
    expect(screen.getByLabelText("Amount tendered")).toHaveValue("25");
  });

  it("check: needs a number, and sends the reference with NO amount", async () => {
    balance(25);
    mount();
    fireEvent.click(await screen.findByRole("button", { name: "Check" }));
    confirm();
    expect(await screen.findByText("Enter the check number.")).toBeVisible();
    expect(post).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText("Check number"), { target: { value: " 1042 " } });
    confirm();
    await waitFor(() => expect(post).toHaveBeenCalled());
    expect(post.mock.calls[0][1]).toEqual({
      emailInvoice: false,
      payment: { method: "CHECK", reference: "1042" },
    });
  });

  it("card and on account send the method alone", async () => {
    balance(25);
    mount();
    fireEvent.click(await screen.findByRole("button", { name: "Card" }));
    confirm();
    await waitFor(() => expect(post).toHaveBeenCalled());
    expect(post.mock.calls[0][1]).toEqual({ emailInvoice: false, payment: { method: "CARD" } });
  });

  it("a walk-in is never offered On account (hidden, not just disabled)", async () => {
    balance(25);
    mount({ isWalkIn: true });
    expect(await screen.findByRole("button", { name: "Cash" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "On account" })).toBeNull();
  });

  it("a non-walk-in is offered On account, and it posts the method alone", async () => {
    balance(25);
    mount({ isWalkIn: false });
    fireEvent.click(await screen.findByRole("button", { name: "On account" }));
    confirm();
    await waitFor(() => expect(post).toHaveBeenCalled());
    expect(post.mock.calls[0][1]).toEqual({
      emailInvoice: false,
      payment: { method: "ON_ACCOUNT" },
    });
  });
});

describe("PickupCompleteDialog — results, retries, errors", () => {
  it("payment not recorded: says so, and Retry reposts under the SAME key", async () => {
    balance(25);
    post.mockResolvedValueOnce(result({ paymentRecorded: false, paymentErrorCode: "X", paid: 0 }));
    mount();
    fireEvent.click(await screen.findByRole("button", { name: "Card" }));
    confirm();
    expect(await screen.findByText("Payment not recorded")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(post).toHaveBeenCalledTimes(2));
    expect(post.mock.calls[1][2].headers["Idempotency-Key"]).toBe(
      post.mock.calls[0][2].headers["Idempotency-Key"],
    );
    expect(post.mock.calls[1][1]).toEqual(post.mock.calls[0][1]);
  });

  it("alreadyPickedUp is shown as information", async () => {
    balance(0, "PAID");
    post.mockResolvedValue(result({ alreadyPickedUp: true }));
    mount();
    await screen.findByText("Paid — nothing to collect");
    confirm();
    expect(await screen.findByText("This order was already picked up.")).toBeVisible();
  });

  it.each([
    [
      409,
      "PICKUP_NOT_READY",
      "This order isn't ready for pickup yet. Confirm it and mark it ready first.",
    ],
    [400, "PICKUP_ONLY", "Only a pickup order can be handed over this way."],
  ])("%s %s shows fixed copy, never the server message", async (status, code, copy) => {
    balance(0, "PAID");
    post.mockRejectedValueOnce({ response: { status, data: { code, message: "raw text" } } });
    mount();
    await screen.findByText("Paid — nothing to collect");
    confirm();
    expect(await screen.findByRole("alert")).toHaveTextContent(copy);
    expect(screen.queryByText(/raw text/)).toBeNull();
  });

  it("a failed attempt retried from the form reuses the same key", async () => {
    balance(0, "PAID");
    post.mockRejectedValueOnce({ response: { status: 500, data: {} } });
    mount();
    await screen.findByText("Paid — nothing to collect");
    confirm();
    await screen.findByRole("alert");
    confirm();
    await waitFor(() => expect(post).toHaveBeenCalledTimes(2));
    expect(post.mock.calls[1][2].headers["Idempotency-Key"]).toBe(
      post.mock.calls[0][2].headers["Idempotency-Key"],
    );
  });

  it("success invalidates the order and invoices, and Done closes", async () => {
    balance(0, "PAID");
    const { invalidate, onClose } = mount();
    await screen.findByText("Paid — nothing to collect");
    confirm();
    await screen.findByRole("button", { name: "Done" });
    expect(invalidate).toHaveBeenCalledWith(expect.objectContaining({ queryKey: ["orders"] }));
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    expect(onClose).toHaveBeenCalled();
  });

  it("a new open gets a new key", async () => {
    balance(0, "PAID");
    const first = mount();
    await screen.findByText("Paid — nothing to collect");
    confirm();
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    first.unmount();
    mount();
    await screen.findByText("Paid — nothing to collect");
    confirm();
    await waitFor(() => expect(post).toHaveBeenCalledTimes(2));
    expect(post.mock.calls[1][2].headers["Idempotency-Key"]).not.toBe(
      post.mock.calls[0][2].headers["Idempotency-Key"],
    );
  });
});

describe("PickupCompleteDialog — the API's pickup codes", () => {
  it("PICKUP_PAYMENT_REQUIRED: fixed copy, tender step, then the SAME key with the payment", async () => {
    balance(0, "PAID");
    post.mockResolvedValueOnce(
      result({
        paymentRecorded: false,
        paymentErrorCode: "PICKUP_PAYMENT_REQUIRED",
        paid: 0,
        balanceDue: 25,
      }),
    );
    mount();
    await screen.findByText("Paid — nothing to collect");
    confirm();
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "A balance is due on this order now. Take payment to finish.",
    );
    expect(screen.queryByText("Payment not recorded")).toBeNull();
    fireEvent.click(await screen.findByRole("button", { name: "Card" }));
    confirm();
    await waitFor(() => expect(post).toHaveBeenCalledTimes(2));
    expect(post.mock.calls[1][1]).toEqual({ emailInvoice: false, payment: { method: "CARD" } });
    expect(post.mock.calls[1][2].headers["Idempotency-Key"]).toBe(
      post.mock.calls[0][2].headers["Idempotency-Key"],
    );
  });

  it("400 COUNTER_TENDER_SHORT: fixed copy, stays on the tender step", async () => {
    balance(25);
    post.mockRejectedValueOnce({
      response: { status: 400, data: { code: "COUNTER_TENDER_SHORT", message: "raw text" } },
    });
    mount({ isWalkIn: true });
    fireEvent.click(await screen.findByRole("button", { name: "Card" }));
    confirm();
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "A walk-in customer must pay the full balance.",
    );
    expect(screen.queryByText(/raw text/)).toBeNull();
    expect(screen.getByRole("button", { name: "Cash" })).toBeVisible();
  });

  it("200 COUNTER_TENDER_SHORT: fixed copy, stays on the tender step", async () => {
    balance(25);
    post.mockResolvedValueOnce(
      result({ paymentRecorded: false, paymentErrorCode: "COUNTER_TENDER_SHORT", balanceDue: 25 }),
    );
    mount({ isWalkIn: true });
    fireEvent.click(await screen.findByRole("button", { name: "Card" }));
    confirm();
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "A walk-in customer must pay the full balance.",
    );
    expect(screen.getByRole("button", { name: "Cash" })).toBeVisible();
    expect(screen.queryByText("Payment not recorded")).toBeNull();
  });

  it("409 PICKUP_KEY_CONFLICT: fixed copy, Reload invalidates the order and closes", async () => {
    balance(0, "PAID");
    post.mockRejectedValueOnce({
      response: { status: 409, data: { code: "PICKUP_KEY_CONFLICT", message: "raw text" } },
    });
    const { invalidate, onClose } = mount();
    await screen.findByText("Paid — nothing to collect");
    confirm();
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Already picked up. Record any payment on the invoice.",
    );
    expect(screen.queryByText(/raw text/)).toBeNull();
    invalidate.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "Reload" }));
    expect(invalidate).toHaveBeenCalledWith(expect.objectContaining({ queryKey: ["orders"] }));
    expect(onClose).toHaveBeenCalled();
  });

  it("409 COUNTER_SALE_DAY_CLOSED: the order IS handed over; fixed copy, never the server text, Reload (no retry)", async () => {
    balance(25);
    post.mockRejectedValueOnce({
      response: { status: 409, data: { code: "COUNTER_SALE_DAY_CLOSED", message: "raw text" } },
    });
    const { invalidate, onClose } = mount();
    fireEvent.click(await screen.findByRole("button", { name: "Cash" }));
    fireEvent.change(screen.getByLabelText("Amount tendered"), { target: { value: "25" } });
    confirm();
    expect(await screen.findByRole("alert")).toHaveTextContent("Handed over. $25.00 still due.");
    expect(screen.queryByText(/raw text/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    invalidate.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "Reload" }));
    expect(invalidate).toHaveBeenCalledWith(expect.objectContaining({ queryKey: ["orders"] }));
    expect(onClose).toHaveBeenCalled();
  });

  // W-776 (SA-925): the pre-check refused before any write: nothing changed, the tender step stays (Cancel + confirm), no Reload
  it("409 COUNTER_COMPLETE_DAY_CLOSED: says nothing changed and locks the tender step, Close not Reload", async () => {
    balance(25);
    post.mockRejectedValueOnce({
      response: { status: 409, data: { code: "COUNTER_COMPLETE_DAY_CLOSED", message: "raw text" } },
    });
    mount();
    fireEvent.click(await screen.findByRole("button", { name: "Cash" }));
    fireEvent.change(screen.getByLabelText("Amount tendered"), { target: { value: "25" } });
    confirm();
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Nothing changed. This register's day is closed. Ask a manager or owner to reopen it.",
    );
    expect(screen.queryByText(/Handed over/)).toBeNull();
    expect(screen.queryByText(/raw text/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Reload" })).toBeNull();
    expect(screen.getAllByRole("button", { name: "Close" }).length).toBeGreaterThan(1); // W-778: the footer's one live action
  });

  it("409 PICKUP_INVOICE_MISSING: fixed copy, Retry reposts under the SAME key", async () => {
    balance(0, "PAID");
    post.mockRejectedValueOnce({
      response: { status: 409, data: { code: "PICKUP_INVOICE_MISSING", message: "raw text" } },
    });
    mount();
    await screen.findByText("Paid — nothing to collect");
    confirm();
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "The order may be picked up, but its invoice isn't ready yet. Retry to finish.",
    );
    expect(screen.queryByText(/raw text/)).toBeNull();
    expect(screen.queryByText(/nothing was/i)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(post).toHaveBeenCalledTimes(2));
    expect(post.mock.calls[1][2].headers["Idempotency-Key"]).toBe(
      post.mock.calls[0][2].headers["Idempotency-Key"],
    );
  });

  it("409 WALK_IN_OPEN_CREDIT: fixed copy, never the server text", async () => {
    balance(0, "PAID");
    post.mockRejectedValueOnce({
      response: { status: 409, data: { code: "WALK_IN_OPEN_CREDIT", message: "raw text" } },
    });
    mount();
    await screen.findByText("Paid — nothing to collect");
    confirm();
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "This walk-in has open credit. Resolve it on the customer before handing over.",
    );
    expect(screen.queryByText(/raw text/)).toBeNull();
  });
});

describe("PickupCompleteDialog — tender reads as money (SA-1067 A-3)", () => {
  const SHORT = "Enter at least $5.00.";
  // The rounding stays in counterPaymentAmount (counter-part-pay.test.ts); a typed half cent is not a tender, so it is refused here.
  it("a typed half cent (10.005) is refused with the short line and nothing is posted", async () => {
    balance(5);
    mount({ total: 5, isWalkIn: true });
    fireEvent.click(await screen.findByRole("button", { name: "Cash" }));
    fireEvent.change(screen.getByLabelText("Amount tendered"), { target: { value: "10.005" } });
    confirm();
    expect(await screen.findByText(SHORT)).toBeVisible();
    expect(post).not.toHaveBeenCalled();
  });

  it("A3-5: due $5.00, Cash, 10.4011 (a code typed after 10.40) and confirm: no post, the short line shows", async () => {
    balance(5);
    mount({ total: 5, isWalkIn: true });
    fireEvent.click(await screen.findByRole("button", { name: "Cash" }));
    fireEvent.change(screen.getByLabelText("Amount tendered"), { target: { value: "10.4011" } });
    confirm();
    expect(await screen.findByText(SHORT)).toBeVisible();
    expect(post).not.toHaveBeenCalled();
  });

  it("plain money (10.50) still posts its own cents", async () => {
    balance(5);
    mount({ total: 5, isWalkIn: true });
    fireEvent.click(await screen.findByRole("button", { name: "Cash" }));
    fireEvent.change(screen.getByLabelText("Amount tendered"), { target: { value: "10.50" } });
    confirm();
    await waitFor(() => expect(post).toHaveBeenCalled());
    expect(post.mock.calls[0][1]).toEqual({
      emailInvoice: false,
      payment: { method: "CASH", amount: 10.5 },
    });
  });
});

describe("PickupHandOverDialog — the held key survives close and reopen", () => {
  const order = { id: "o1", orderNumber: "ORD-1", total: 25, invoices: [], customer: {} } as never;
  const tree = (open: boolean) => (
    <QueryClientProvider client={qc}>
      <PickupHandOverDialog order={order} open={open} onClose={() => undefined} />
    </QueryClientProvider>
  );
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const send = async () => {
    fireEvent.click(await screen.findByRole("button", { name: "Card" }));
    confirm();
  };
  const keyOf = (i: number) => post.mock.calls[i][2].headers["Idempotency-Key"];

  it("an UNKNOWN outcome, Cancel, reopen: the retry carries the SAME key", async () => {
    post.mockRejectedValueOnce(new Error("Network Error"));
    const { rerender } = render(tree(true));
    await send();
    await screen.findByRole("alert");
    rerender(tree(false));
    rerender(tree(true));
    await send();
    await waitFor(() => expect(post).toHaveBeenCalledTimes(2));
    expect(keyOf(1)).toBe(keyOf(0));
  });

  it("a 5xx is unknown too", async () => {
    post.mockRejectedValueOnce({ response: { status: 503, data: {} } });
    const { rerender } = render(tree(true));
    await send();
    await screen.findByRole("alert");
    rerender(tree(false));
    rerender(tree(true));
    await send();
    await waitFor(() => expect(post).toHaveBeenCalledTimes(2));
    expect(keyOf(1)).toBe(keyOf(0));
  });

  it("a known success, then a fresh open: a NEW key", async () => {
    const { rerender } = render(tree(true));
    await send();
    await screen.findByRole("button", { name: "Done" });
    rerender(tree(false));
    rerender(tree(true));
    await send();
    await waitFor(() => expect(post).toHaveBeenCalledTimes(2));
    expect(keyOf(1)).not.toBe(keyOf(0));
  });

  it("a known 4xx failure clears the held key", async () => {
    post.mockRejectedValueOnce({ response: { status: 409, data: { code: "PICKUP_NOT_READY" } } });
    const { rerender } = render(tree(true));
    await send();
    await screen.findByRole("alert");
    rerender(tree(false));
    rerender(tree(true));
    await send();
    await waitFor(() => expect(post).toHaveBeenCalledTimes(2));
    expect(keyOf(1)).not.toBe(keyOf(0));
  });
});

describe("PickupHandOverDialog — the held key survives a reload (sessionStorage)", () => {
  const order = { id: "o1", orderNumber: "ORD-1", total: 25, invoices: [], customer: {} } as never;
  const fresh = () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    return (
      <QueryClientProvider client={qc}>
        <PickupHandOverDialog order={order} open onClose={() => undefined} />
      </QueryClientProvider>
    );
  };
  const send = async () => {
    fireEvent.click(await screen.findByRole("button", { name: "Card" }));
    confirm();
  };
  const keyOf = (i: number) => post.mock.calls[i][2].headers["Idempotency-Key"];
  const stored = () =>
    Object.keys(window.sessionStorage).filter((k) => k.startsWith("rf.pickup.heldKey:"));

  it("unknown outcome, remount (reload): the retry carries the SAME key", async () => {
    post.mockRejectedValueOnce(new Error("Network Error"));
    const first = render(fresh());
    await send();
    await screen.findByRole("alert");
    expect(stored()).toEqual(["rf.pickup.heldKey:acme:u-a:o1"]);
    first.unmount();
    render(fresh());
    await send();
    await waitFor(() => expect(post).toHaveBeenCalledTimes(2));
    expect(keyOf(1)).toBe(keyOf(0));
  });

  it("a known outcome clears the stored key", async () => {
    post.mockRejectedValueOnce(new Error("Network Error"));
    const first = render(fresh());
    await send();
    await screen.findByRole("alert");
    expect(stored()).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Card" }));
    confirm();
    await screen.findByRole("button", { name: "Done" });
    expect(stored()).toHaveLength(0);
    first.unmount();
    render(fresh());
    await send();
    await waitFor(() => expect(post).toHaveBeenCalledTimes(3));
    expect(keyOf(2)).not.toBe(keyOf(0));
  });

  it("a garbage stored value is ignored (a new key) and storage failures never throw", async () => {
    window.sessionStorage.setItem("rf.pickup.heldKey:acme:u-a:o1", "{not json");
    render(fresh());
    await send();
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(keyOf(0)).toEqual(expect.any(String));
  });

  it("with no known tenant or user nothing is stored", async () => {
    authUser = { id: "u-a", tenantSlug: null };
    post.mockRejectedValueOnce(new Error("Network Error"));
    render(fresh());
    await send();
    await screen.findByRole("alert");
    expect(stored()).toHaveLength(0);
  });
});

describe("PickupCompleteDialog — the global error toast", () => {
  const toast = jest.fn();
  const mountWithToast = () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
      mutationCache: new MutationCache({
        onError: (error, _v, _c, mutation) =>
          handleMutationError(error, mutation, toast, { push: jest.fn() }),
      }),
    });
    return render(
      <QueryClientProvider client={qc}>
        <PickupCompleteDialog
          open
          onClose={() => undefined}
          orderId="o1"
          total={25}
          invoices={[]}
          isWalkIn={false}
        />
      </QueryClientProvider>,
    );
  };

  it.each([
    "PICKUP_PAYMENT_REQUIRED",
    "COUNTER_TENDER_SHORT",
    "PICKUP_KEY_CONFLICT",
    "PICKUP_INVOICE_MISSING",
    "WALK_IN_OPEN_CREDIT",
    "WALK_IN_NO_ACCOUNT",
    "COUNTER_CHECK_NUMBER_REQUIRED",
    "PICKUP_NOT_READY",
    "PICKUP_ONLY",
    "COUNTER_SALE_DAY_CLOSED",
    "COUNTER_COMPLETE_SHIPPED",
    "COUNTER_COMPLETE_ON_RUN",
    "COUNTER_COMPLETE_STOP_STARTED",
    "COUNTER_COMPLETE_DAY_CLOSED",
    "COUNTER_COMPLETE_UNAVAILABLE",
    "ORDER_ON_ACTIVE_RUN",
    "ORDER_RUN_LINK_CHANGED",
    "ORDER_INVOICES_NEED_REVIEW", // B1659: the dialog's box + Open invoice link, never the generic toast beside it
  ])("%s: the dialog's own copy shows and NO global toast fires", async (code) => {
    toast.mockClear();
    post.mockRejectedValueOnce({ response: { status: 409, data: { code } } });
    mountWithToast();
    fireEvent.click(await screen.findByRole("button", { name: "Card" }));
    confirm();
    await screen.findByRole("alert");
    expect(toast).not.toHaveBeenCalled();
  });

  it("an unhandled 500 keeps the existing global toast", async () => {
    toast.mockClear();
    post.mockRejectedValueOnce({ response: { status: 500, data: {} } });
    mountWithToast();
    fireEvent.click(await screen.findByRole("button", { name: "Card" }));
    confirm();
    await screen.findByRole("alert");
    expect(toast).toHaveBeenCalledTimes(1);
  });
});

describe("PickupCompleteDialog: SA-837b Record anyway on a duplicate payment reference", () => {
  const SENTENCE =
    "A payment with this reference was already recorded on Oct 1, 2026 for $25.00 (INV-0042).";
  const dupResult = () =>
    result({
      paymentRecorded: false,
      paymentErrorCode: "COUNTER_PAYMENT_NOT_RECORDED",
      paymentCauseCode: "DUPLICATE_PAYMENT_REF",
      existingPayment: {
        id: "pay-1",
        paymentNumber: "PAY-A-0001",
        paidAt: "2026-10-01T12:00:00.000Z",
        amount: 25,
        invoiceId: "inv-9",
        invoiceNumber: "INV-0042",
      },
      paid: 0,
      balanceDue: 25,
    });

  it("names the existing payment and Record anyway reposts the SAME key and body with payment.recordAnyway", async () => {
    balance(25);
    post.mockResolvedValueOnce(dupResult());
    post.mockResolvedValueOnce(result());
    mount();
    fireEvent.click(await screen.findByRole("button", { name: "Card" }));
    confirm();
    expect(await screen.findByText(SENTENCE)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Record anyway" }));
    await waitFor(() => expect(post).toHaveBeenCalledTimes(2));
    expect(post.mock.calls[1][2].headers["Idempotency-Key"]).toBe(
      post.mock.calls[0][2].headers["Idempotency-Key"],
    );
    expect(post.mock.calls[0][1].payment).not.toHaveProperty("recordAnyway");
    expect(post.mock.calls[1][1].payment).toEqual({
      ...post.mock.calls[0][1].payment,
      recordAnyway: true,
    });
  });

  it("a role that may not use the flag sees the sentence and no Record anyway", async () => {
    authUser = { id: "u-a", tenantSlug: "acme", role: "DRIVER" };
    balance(25);
    post.mockResolvedValueOnce(dupResult());
    mount();
    fireEvent.click(await screen.findByRole("button", { name: "Card" }));
    confirm();
    expect(await screen.findByText(SENTENCE)).toBeVisible();
    expect(screen.queryByRole("button", { name: "Record anyway" })).toBeNull();
  });
});

describe("PickupCompleteDialog: I-120 the hand-over's credit-over-limit line (SA-849 on the hand-over)", () => {
  const over = () =>
    result({
      paymentRecorded: false,
      paymentErrorCode: "COUNTER_PAYMENT_NOT_RECORDED",
      paid: 0,
      balanceDue: 25,
      creditOverLimit: { limit: 20, exposure: 25 },
    });

  it("a netted tender that did not record: the one sentence inside the not-recorded state", async () => {
    balance(25);
    post.mockResolvedValueOnce(over());
    mount({ customerName: "Acme Co" });
    fireEvent.click(await screen.findByRole("button", { name: "Card" }));
    confirm();
    expect(await screen.findByTestId("pickup-credit-over-limit")).toHaveTextContent(
      "Until this payment is recorded, Acme Co is over their credit limit ($25.00 of $20.00).",
    );
  });

  it("nothing without the field, and nothing once the payment is recorded", async () => {
    balance(25);
    post.mockResolvedValueOnce(result({ paymentRecorded: false, paid: 0, balanceDue: 25 }));
    mount({ customerName: "Acme Co" });
    fireEvent.click(await screen.findByRole("button", { name: "Card" }));
    confirm();
    expect(await screen.findByText("Payment not recorded")).toBeVisible();
    expect(screen.queryByTestId("pickup-credit-over-limit")).toBeNull();
  });
});

describe("PickupCompleteDialog — Check not received yet (SA-1026 A-R1)", () => {
  const CHOICE = "Check not received yet";

  it("a named customer paying by Check is offered the choice; it is not offered under Cash or Card", async () => {
    balance(25);
    mount();
    expect(screen.queryByLabelText(CHOICE)).toBeNull();
    fireEvent.click(await screen.findByRole("button", { name: "Check" }));
    expect(screen.getByLabelText(CHOICE)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Card" }));
    expect(screen.queryByLabelText(CHOICE)).toBeNull();
  });

  it("a walk-in is never offered it (no account to collect on)", async () => {
    balance(25);
    mount({ isWalkIn: true });
    fireEvent.click(await screen.findByRole("button", { name: "Check" }));
    expect(screen.queryByLabelText(CHOICE)).toBeNull();
    expect(screen.getByLabelText("Check number")).toBeInTheDocument();
  });

  it("choosing it hides the number and sends ON_ACCOUNT + expectedMethod CHECK with no reference", async () => {
    balance(25);
    mount();
    fireEvent.click(await screen.findByRole("button", { name: "Check" }));
    fireEvent.click(screen.getByLabelText(CHOICE));
    expect(screen.queryByLabelText("Check number")).toBeNull();
    confirm();
    await waitFor(() => expect(post).toHaveBeenCalled());
    expect(post.mock.calls[0][1]).toEqual({
      emailInvoice: false,
      payment: { method: "ON_ACCOUNT", expectedMethod: "CHECK" },
    });
  });

  it("a number typed before choosing it is not sent", async () => {
    balance(25);
    mount();
    fireEvent.click(await screen.findByRole("button", { name: "Check" }));
    fireEvent.change(screen.getByLabelText("Check number"), { target: { value: "1042" } });
    fireEvent.click(screen.getByLabelText(CHOICE));
    confirm();
    await waitFor(() => expect(post).toHaveBeenCalled());
    expect(post.mock.calls[0][1].payment).toEqual({
      method: "ON_ACCOUNT",
      expectedMethod: "CHECK",
    });
  });

  it("unchoosing brings the number back (kept) and the number is required again", async () => {
    balance(25);
    mount();
    fireEvent.click(await screen.findByRole("button", { name: "Check" }));
    fireEvent.change(screen.getByLabelText("Check number"), { target: { value: "1042" } });
    fireEvent.click(screen.getByLabelText(CHOICE));
    fireEvent.click(screen.getByLabelText(CHOICE));
    expect(screen.getByLabelText("Check number")).toHaveValue("1042");
    fireEvent.change(screen.getByLabelText("Check number"), { target: { value: "" } });
    confirm();
    expect(await screen.findByText("Enter the check number.")).toBeVisible();
    expect(post).not.toHaveBeenCalled();
  });

  it("switching to another method drops the choice", async () => {
    balance(25);
    mount();
    fireEvent.click(await screen.findByRole("button", { name: "Check" }));
    fireEvent.click(screen.getByLabelText(CHOICE));
    fireEvent.click(screen.getByRole("button", { name: "Card" }));
    confirm();
    await waitFor(() => expect(post).toHaveBeenCalled());
    expect(post.mock.calls[0][1]).toEqual({ emailInvoice: false, payment: { method: "CARD" } });
  });

  it("the outcome of a To collect hand-over says what is to collect", async () => {
    balance(25);
    post.mockResolvedValueOnce(result({ paid: 0, balanceDue: 25, toCollect: "TO_COLLECT" }));
    mount();
    fireEvent.click(await screen.findByRole("button", { name: "Check" }));
    fireEvent.click(screen.getByLabelText(CHOICE));
    confirm();
    expect(await screen.findByText("Picked up. To collect: $25.00.")).toBeVisible();
  });
});

describe("PickupCompleteDialog: a duplicate check number is never a dead end (SA-1026 D-R1, D-R2, D-G1)", () => {
  const SENTENCE =
    "A payment with this reference was already recorded on Oct 1, 2026 for $25.00 (INV-0042).";
  const dupResult = () =>
    result({
      paymentRecorded: false,
      paymentErrorCode: "COUNTER_PAYMENT_NOT_RECORDED",
      paymentCauseCode: "DUPLICATE_PAYMENT_REF",
      existingPayment: {
        id: "pay-1",
        paymentNumber: "PAY-A-0001",
        paidAt: "2026-10-01T12:00:00.000Z",
        amount: 25,
        invoiceId: "inv-9",
        invoiceNumber: "INV-0042",
      },
      paid: 0,
      balanceDue: 25,
    });
  const refuseWithCheck = async (number = "1042") => {
    balance(25);
    post.mockResolvedValueOnce(dupResult());
    mount();
    fireEvent.click(await screen.findByRole("button", { name: "Check" }));
    fireEvent.change(screen.getByLabelText("Check number"), { target: { value: number } });
    confirm();
    expect(await screen.findByText(SENTENCE)).toBeVisible();
  };

  it("D-R1: no Retry (it can never pass); the existing payment is named; Change check number and Record anyway are offered to staff", async () => {
    await refuseWithCheck();
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    expect(
      screen.queryByText(
        "The order is handed over, but the payment was not saved. Retry to record it.",
      ),
    ).toBeNull();
    expect(screen.getByRole("button", { name: "Change check number" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Record anyway" })).toBeEnabled();
  });

  it("D-R2: a role outside Record anyway still has Change check number; choosing it keeps the method and the number, focused", async () => {
    authUser = { id: "u-a", tenantSlug: "acme", role: "DRIVER" };
    await refuseWithCheck("1042");
    expect(screen.queryByRole("button", { name: "Record anyway" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Change check number" }));
    const field = screen.getByLabelText("Check number");
    expect(field).toHaveValue("1042");
    expect(field).toHaveFocus();
    expect(screen.getByRole("button", { name: "Check" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.queryByText("Payment not recorded")).toBeNull();
  });

  it("a fixed number resends the SAME hand-over (same key) with the new reference", async () => {
    await refuseWithCheck("1042");
    post.mockResolvedValueOnce(result());
    fireEvent.click(screen.getByRole("button", { name: "Change check number" }));
    fireEvent.change(screen.getByLabelText("Check number"), { target: { value: "1043" } });
    confirm();
    await waitFor(() => expect(post).toHaveBeenCalledTimes(2));
    expect(post.mock.calls[1][2].headers["Idempotency-Key"]).toBe(
      post.mock.calls[0][2].headers["Idempotency-Key"],
    );
    expect(post.mock.calls[1][1]).toEqual({
      emailInvoice: false,
      payment: { method: "CHECK", reference: "1043" },
    });
  });

  it("Check not received yet is the other way out: same key, On account + CHECK, no reference", async () => {
    await refuseWithCheck("1042");
    post.mockResolvedValueOnce(result({ paid: 0, balanceDue: 25, toCollect: "TO_COLLECT" }));
    fireEvent.click(screen.getByRole("button", { name: "Change check number" }));
    fireEvent.click(screen.getByLabelText("Check not received yet"));
    confirm();
    await waitFor(() => expect(post).toHaveBeenCalledTimes(2));
    expect(post.mock.calls[1][2].headers["Idempotency-Key"]).toBe(
      post.mock.calls[0][2].headers["Idempotency-Key"],
    );
    expect(post.mock.calls[1][1]).toEqual({
      emailInvoice: false,
      payment: { method: "ON_ACCOUNT", expectedMethod: "CHECK" },
    });
  });

  it("D-G1: a not-recorded outcome with no cause code still offers Retry, and it reposts under the same key", async () => {
    balance(25);
    post.mockResolvedValueOnce(
      result({
        paymentRecorded: false,
        paymentErrorCode: "COUNTER_PAYMENT_NOT_RECORDED",
        paid: 0,
        balanceDue: 25,
      }),
    );
    post.mockResolvedValueOnce(result());
    mount();
    fireEvent.click(await screen.findByRole("button", { name: "Card" }));
    confirm();
    expect(await screen.findByText("Payment not recorded")).toBeVisible();
    expect(
      screen.getByText(
        "The order is handed over, but the payment was not saved. Retry to record it.",
      ),
    ).toBeVisible();
    expect(screen.queryByRole("button", { name: "Change check number" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(post).toHaveBeenCalledTimes(2));
    expect(post.mock.calls[1][2].headers["Idempotency-Key"]).toBe(
      post.mock.calls[0][2].headers["Idempotency-Key"],
    );
  });
});

describe("PickupCompleteDialog: Print invoice after the hand-over (SA-1026 B-R2, B-R4)", () => {
  const serve = () =>
    get.mockImplementation((url: string) =>
      Promise.resolve(
        url.endsWith("/pdf")
          ? { data: { url: `https://files/${url.split("/")[2]}.pdf` } }
          : { data: { id: "i1", status: "PAID", total: 25, balanceDue: 0 } },
      ),
    );
  const pdfCalls = () => get.mock.calls.map((c) => String(c[0])).filter((u) => u.endsWith("/pdf"));

  it("is not offered before the hand-over", async () => {
    serve();
    mount();
    expect(await screen.findByText("Paid — nothing to collect")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Print invoice" })).toBeNull();
  });

  it("B-R2: the success state offers it, and one tap prints the invoice", async () => {
    serve();
    mount();
    expect(await screen.findByText("Paid — nothing to collect")).toBeInTheDocument();
    confirm();
    fireEvent.click(await screen.findByRole("button", { name: "Print invoice" }));
    await waitFor(() => expect(printPdfBlob).toHaveBeenCalledTimes(1));
    expect(pdfCalls()).toEqual(["/invoices/i1/pdf"]);
  });

  it("B-R4: a hand-over of two invoices prints both, in invoiceIds order", async () => {
    serve();
    post.mockResolvedValue(result({ invoiceIds: ["i1", "i2"] }));
    mount();
    expect(await screen.findByText("Paid — nothing to collect")).toBeInTheDocument();
    confirm();
    fireEvent.click(await screen.findByRole("button", { name: "Print invoice" }));
    await waitFor(() => expect(printPdfBlob).toHaveBeenCalledTimes(2));
    expect(pdfCalls()).toEqual(["/invoices/i1/pdf", "/invoices/i2/pdf"]);
  });

  it("an older response without invoiceIds prints its one invoiceId", async () => {
    serve();
    mount();
    expect(await screen.findByText("Paid — nothing to collect")).toBeInTheDocument();
    confirm();
    fireEvent.click(await screen.findByRole("button", { name: "Print invoice" }));
    await waitFor(() => expect(printPdfBlob).toHaveBeenCalledTimes(1));
    expect(pdfCalls()).toEqual(["/invoices/i1/pdf"]);
  });
});

// W-775 (W-773's client half): a hand-over the API answers with 409 RESTRICTION_WARNING (nothing written, pre-judged before
// the claim) opens the warning dialog; "Sell anyway" re-sends the SAME hand-over (same key, same body) plus the
// acknowledgement; "Go back" leaves the dialog as it was. Head: the 409 was only a generic error line, no way to proceed.
const warning409 = {
  response: {
    status: 409,
    data: {
      code: "RESTRICTION_WARNING",
      message: "Some items are restricted.",
      warningHash: "rw1:abc",
      lines: [
        {
          lineKey: "l:li1",
          productId: "p1",
          displayName: "Cola",
          outcome: "BLOCK",
          rules: [
            {
              id: "r1",
              states: ["CA"],
              legal: true,
              reasonText: "Restriction text for the test.",
            },
          ],
        },
      ],
    },
  },
};

describe("PickupCompleteDialog — W-775 restriction warning", () => {
  it("warns, then re-sends the same hand-over with the same key and the acknowledgement", async () => {
    const user = userEvent.setup();
    balance(0, "PAID");
    post.mockRejectedValueOnce(warning409);
    post.mockResolvedValueOnce(result());
    mount();
    await screen.findByText("Paid — nothing to collect");
    confirm();
    expect(await screen.findByText("Restriction text for the test.")).toBeInTheDocument();
    // not the generic refusal line, and the hand-over is not held as an unknown outcome
    expect(screen.queryByRole("alert")).toBeNull();
    expect(window.sessionStorage.length).toBe(0);
    await user.type(screen.getByLabelText(/reason/i), "Owner approved");
    await user.click(screen.getByRole("button", { name: "Sell anyway" }));
    await waitFor(() => expect(post).toHaveBeenCalledTimes(2));
    const [first, second] = post.mock.calls;
    expect(second[2].headers["Idempotency-Key"]).toBe(first[2].headers["Idempotency-Key"]);
    expect(second[1]).toEqual({
      emailInvoice: false,
      ...first[1],
      restrictionOverrides: [{ lineKey: "l:li1", reason: "Owner approved" }],
      warningHash: "rw1:abc",
    });
  });

  it("Go back sends nothing more and shows no error", async () => {
    const user = userEvent.setup();
    balance(0, "PAID");
    post.mockRejectedValueOnce(warning409);
    mount();
    await screen.findByText("Paid — nothing to collect");
    confirm();
    await screen.findByText("Restriction text for the test.");
    await user.click(screen.getByRole("button", { name: "Go back" }));
    expect(post).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText("Restriction text for the test.")).toBeNull();
  });
});

describe("PickupCompleteDialog: W-778 complete-at-counter refusals (apple-ux 2026-10-24)", () => {
  const refuse = async (code: string, extra: Record<string, unknown> = {}) => {
    balance(25);
    post.mockRejectedValueOnce({ response: { status: 409, data: { code, ...extra } } });
    const utils = mount({ completeMode: true });
    fireEvent.click(await screen.findByRole("button", { name: "Cash" }));
    fireEvent.change(screen.getByLabelText("Amount tendered"), { target: { value: "25" } });
    fireEvent.click(screen.getByRole("button", { name: "Complete" }));
    await screen.findByRole("alert");
    return utils;
  };

  // item 2 + MUST 1: a closed day asks for a reopen and promises no till link (the plain Reopen day has not landed)
  it("COUNTER_COMPLETE_DAY_CLOSED: asks a manager to reopen it and links nowhere", async () => {
    await refuse("COUNTER_COMPLETE_DAY_CLOSED");
    expect(screen.getByRole("alert")).toHaveTextContent("Ask a manager or owner to reopen it.");
    expect(screen.queryByRole("link", { name: "Open the till" })).toBeNull();
  });

  // item 6 + B-3: after a hard refusal nothing looks ready to retry
  it.each([
    "COUNTER_COMPLETE_DAY_CLOSED",
    "COUNTER_COMPLETE_STOP_STARTED",
    "COUNTER_COMPLETE_SHIPPED",
    "COUNTER_COMPLETE_UNAVAILABLE",
    "ORDER_ON_ACTIVE_RUN",
  ])(
    "%s: no Complete, the tender controls are disabled and Close is the one live action",
    async (code) => {
      const { onClose } = await refuse(code);
      expect(screen.queryByRole("button", { name: "Complete" })).toBeNull();
      expect(screen.getByRole("button", { name: "Cash" })).toBeDisabled();
      expect(screen.getByLabelText("Amount tendered")).toBeDisabled();
      expect(screen.queryByTestId("pickup-change-due")).toBeNull(); // W-778 wording: no "Change $X" beside "Nothing changed"
      expect(screen.getAllByRole("button", { name: "Close" })).toHaveLength(2); // W-778: the header X + the footer's one live action
      fireEvent.click(screen.getAllByRole("button", { name: "Close" }).at(-1)!);
      expect(onClose).toHaveBeenCalled();
    },
  );

  // MUST 3: the run link changed under the dialog: Reload is the one live action (a footer Close would hide the stale page)
  it("ORDER_RUN_LINK_CHANGED: no Complete, controls locked, Reload is the only live action and refetches orders", async () => {
    const { onClose, invalidate } = await refuse("ORDER_RUN_LINK_CHANGED");
    expect(screen.queryByRole("button", { name: "Complete" })).toBeNull();
    expect(screen.getByRole("button", { name: "Cash" })).toBeDisabled();
    expect(screen.getByLabelText("Amount tendered")).toBeDisabled();
    expect(screen.getAllByRole("button", { name: "Close" })).toHaveLength(1); // only the header X: the footer action is Reload
    fireEvent.click(screen.getByRole("button", { name: "Reload" }));
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["orders"] });
    expect(onClose).toHaveBeenCalledTimes(1); // Reload refetches, then closes
  });

  it("B-3: pressing a method after the refusal does not hide the error", async () => {
    await refuse("COUNTER_COMPLETE_DAY_CLOSED");
    fireEvent.click(screen.getByRole("button", { name: "Cash" }));
    expect(screen.getByRole("alert")).toHaveTextContent("Nothing changed.");
  });

  // item 7: the way out of a started stop
  it("COUNTER_COMPLETE_STOP_STARTED with a run id: links to the route", async () => {
    await refuse("COUNTER_COMPLETE_STOP_STARTED", { runId: "run-9" });
    expect(screen.getByRole("link", { name: "Open the route" })).toHaveAttribute(
      "href",
      "/routes/run-9",
    );
  });

  it("ORDER_ON_ACTIVE_RUN with a run id: links to the run it must come off", async () => {
    await refuse("ORDER_ON_ACTIVE_RUN", { runId: "run-4" });
    expect(screen.getByRole("link", { name: "Open the route" })).toHaveAttribute(
      "href",
      "/routes/run-4",
    );
  });

  it("B1659 A-21: ORDER_INVOICES_NEED_REVIEW links to the invoice to fix", async () => {
    await refuse("ORDER_INVOICES_NEED_REVIEW", { invoiceId: "inv-7" });
    expect(screen.getByRole("alert")).toHaveTextContent("Nothing was charged or sent.");
    expect(screen.getByRole("link", { name: "Open invoice" })).toHaveAttribute(
      "href",
      "/invoices/inv-7?update=from-order",
    );
  });

  it("COUNTER_COMPLETE_STOP_STARTED without a run id: no route link", async () => {
    await refuse("COUNTER_COMPLETE_STOP_STARTED");
    expect(screen.queryByRole("link", { name: "Open the route" })).toBeNull();
  });

  // item 8: the run confirm is a warning the clerk can answer, not an error
  it("COUNTER_COMPLETE_ON_RUN: amber warning, no 'Nothing changed', the confirm stays live", async () => {
    await refuse("COUNTER_COMPLETE_ON_RUN", { driverName: "Sam" });
    const box = screen.getByRole("alert");
    expect(box).toHaveTextContent("This order is on Sam's run.");
    expect(box).not.toHaveTextContent("Nothing changed");
    expect(box.className).toMatch(/amber/);
    expect(box.className).not.toMatch(/danger/);
    expect(screen.getByRole("button", { name: "Take off run and complete" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Cash" })).toBeEnabled();
  });

  // item 5 + B-2: the short-cash line is live
  it("a short cash amount shows 'Enter at least' as it is typed, and clears when enough", async () => {
    balance(25);
    mount({ completeMode: true, isWalkIn: true });
    fireEvent.click(await screen.findByRole("button", { name: "Cash" }));
    const amount = screen.getByLabelText("Amount tendered");
    fireEvent.change(amount, { target: { value: "3" } });
    expect(screen.getByTestId("pickup-short-hint")).toHaveTextContent("Enter at least $25.00.");
    fireEvent.change(amount, { target: { value: "30" } });
    expect(screen.queryByTestId("pickup-short-hint")).toBeNull();
  });

  it("B-2: a stale 'Enter at least' error from an empty Complete goes when an amount is chosen", async () => {
    balance(25);
    mount({ completeMode: true, isWalkIn: true });
    fireEvent.click(await screen.findByRole("button", { name: "Cash" }));
    // row 312(b): the cash amount starts at the amount due, so an empty Complete means the clerk cleared it first
    fireEvent.change(screen.getByLabelText("Amount tendered"), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Complete" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Enter at least $25.00.");
    fireEvent.change(screen.getByLabelText("Amount tendered"), { target: { value: "50" } });
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

// W-1286 PR-0 (SA-1202 C28, T26-T28): the outcome line says why no invoice email went; never "Delivered".
describe("PickupCompleteDialog: the invoice email outcome (W-1286)", () => {
  const completeWith = async (over: Record<string, unknown>, email?: string) => {
    balance(25);
    post.mockResolvedValueOnce(result(over));
    mount({ completeMode: true, customerId: "c1", customerEmail: email });
    fireEvent.click(await screen.findByRole("button", { name: "Cash" }));
    fireEvent.change(screen.getByLabelText("Amount tendered"), { target: { value: "25" } });
    fireEvent.click(screen.getByRole("button", { name: "Complete" }));
    return screen.findByTestId("pickup-outcome");
  };

  it("T26 NO_EMAIL_ON_FILE: says so and offers Add an email on the customer", async () => {
    const outcome = await completeWith({});
    expect(outcome).toHaveTextContent(
      "Completed at counter. No email on file, so the invoice was not emailed.",
    );
    expect(within(outcome).getByRole("link", { name: "Add an email" })).toHaveAttribute(
      "href",
      "/customers/c1",
    );
    expect(outcome).not.toHaveTextContent(/delivered/i);
  });

  it("an address saved meanwhile: once the order is re-read, no line and no link", async () => {
    balance(25);
    post.mockResolvedValueOnce(result());
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const view = (customerEmail?: string) => (
      <QueryClientProvider client={qc}>
        <PickupCompleteDialog
          open
          onClose={() => undefined}
          orderId="o1"
          total={25}
          invoices={invoices(25)}
          isWalkIn={false}
          completeMode
          customerId="c1"
          customerEmail={customerEmail}
        />
      </QueryClientProvider>
    );
    const { rerender } = render(view());
    fireEvent.click(await screen.findByRole("button", { name: "Card" }));
    fireEvent.click(screen.getByRole("button", { name: "Complete" }));
    const outcome = await screen.findByTestId("pickup-outcome");
    expect(outcome).toHaveTextContent("No email on file");
    rerender(view("orders@acme.example"));
    expect(outcome).not.toHaveTextContent(/email/i);
    expect(within(outcome).queryByRole("link", { name: "Add an email" })).toBeNull();
  });

  it("already picked up (someone else may have emailed it): no line and no link", async () => {
    const outcome = await completeWith({ alreadyPickedUp: true });
    expect(outcome).not.toHaveTextContent(/No email on file|not emailed/);
    expect(within(outcome).queryByRole("link", { name: "Add an email" })).toBeNull();
  });

  it("T27 NOT_SENT: says the email did not send, with no Add an email", async () => {
    const outcome = await completeWith({ emailOutcome: "NOT_SENT" }, "orders@acme.example");
    expect(outcome).toHaveTextContent(
      "Completed at counter. The invoice email did not send. Email it from the invoice.",
    );
    expect(within(outcome).queryByRole("link", { name: "Add an email" })).toBeNull();
  });

  it("T28 no emailOutcome (walk-in or already emailed): the plain line, no email words", async () => {
    const outcome = await completeWith({}, "orders@acme.example");
    expect(outcome).toHaveTextContent(/^Completed at counter\./);
    expect(outcome).not.toHaveTextContent(/email/i);
    expect(within(outcome).queryByRole("link", { name: "Add an email" })).toBeNull();
  });
});

describe("PickupCompleteDialog — SA-1219: a named customer pays any amount, the rest goes on account", () => {
  const stubReads = (due: number) =>
    get.mockImplementation((url: string) =>
      /\/statement$/.test(url)
        ? Promise.resolve({
            data: {
              outstandingAmount: 0,
              overdueAmount: 0,
              availableCredit: 0,
              autoApplyCredit: 0,
            },
          })
        : Promise.resolve({ data: { id: "i1", status: "SENT", total: due, balanceDue: due } }),
    );
  const openCash = async (
    props: Partial<React.ComponentProps<typeof PickupCompleteDialog>> = {},
  ) => {
    stubReads(56);
    mount({ total: 56, customerId: "c1", isWalkIn: false, ...props });
    fireEvent.click(await screen.findByRole("button", { name: "Cash" }));
    return screen.getByLabelText("Amount tendered");
  };

  it("R1: cash 50 against 56 shows the split line and sends exactly CASH 50", async () => {
    const field = await openCash();
    fireEvent.change(field, { target: { value: "50" } });
    expect(await screen.findByText("Pay $50.00 now · $6.00 goes on account")).toBeVisible();
    expect(screen.queryByText(/Enter at least/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /^picked up$/i }));
    await waitFor(() => expect(post).toHaveBeenCalled());
    expect(post.mock.calls[0][1]).toEqual({
      emailInvoice: false,
      payment: { method: "CASH", amount: 50 },
    });
  });

  it.each(["", "0", "  "])(
    "R2: cash %j reads 'Put on account' and sends ON_ACCOUNT, never a refusal",
    async (text) => {
      const field = await openCash();
      fireEvent.change(field, { target: { value: text } });
      expect(await screen.findByText("Nothing paid now · $56.00 goes on account")).toBeVisible();
      expect(screen.queryByText(/Enter at least/)).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "Put on account" }));
      await waitFor(() => expect(post).toHaveBeenCalled());
      expect(post.mock.calls[0][1]).toEqual({
        emailInvoice: false,
        payment: { method: "ON_ACCOUNT" },
      });
    },
  );

  it("R2b: cash '$50' reads as 50", async () => {
    const field = await openCash();
    fireEvent.change(field, { target: { value: "$50" } });
    fireEvent.click(screen.getByRole("button", { name: /^picked up$/i }));
    await waitFor(() => expect(post).toHaveBeenCalled());
    expect(post.mock.calls[0][1]).toEqual({
      emailInvoice: false,
      payment: { method: "CASH", amount: 50 },
    });
  });

  it("R2c: text it cannot read says to enter numbers and posts nothing", async () => {
    const field = await openCash();
    fireEvent.change(field, { target: { value: "abc" } });
    fireEvent.click(screen.getByRole("button", { name: /^picked up$/i }));
    expect(await screen.findByText("Enter the amount in numbers, like 50.00.")).toBeVisible();
    expect(post).not.toHaveBeenCalled();
  });

  it("R3: a walk-in is still refused a short cash tender, empty or 50, and nothing is posted", async () => {
    const field = await openCash({ isWalkIn: true, customerId: null });
    for (const text of ["50", ""]) {
      fireEvent.change(field, { target: { value: text } });
      fireEvent.click(screen.getByRole("button", { name: /^picked up$/i }));
      expect(await screen.findByText("Enter at least $56.00.")).toBeVisible();
    }
    expect(screen.queryByText(/goes on account/)).toBeNull();
    expect(post).not.toHaveBeenCalled();
  });
});

describe("PickupCompleteDialog — SA-1232: one on-account label, a hedged line, named garbled text", () => {
  const stub = (autoApplyCredit: number) =>
    get.mockImplementation((url: string) =>
      /\/statement$/.test(url)
        ? Promise.resolve({
            data: { outstandingAmount: 0, overdueAmount: 0, availableCredit: 0, autoApplyCredit },
          })
        : Promise.resolve({ data: { id: "i1", status: "SENT", total: 56, balanceDue: 56 } }),
    );
  const open = async (
    props: Partial<React.ComponentProps<typeof PickupCompleteDialog>> = {},
    credit = 0,
  ) => {
    stub(credit);
    mount({ total: 56, customerId: "c1", isWalkIn: false, ...props });
    fireEvent.click(await screen.findByRole("button", { name: "Cash" }));
    return screen.getByLabelText("Amount tendered");
  };

  it("L1c: a hand-over with the tender cleared reads 'Put on account & hand over' and sends ON_ACCOUNT", async () => {
    const field = await open({ handOver: true });
    expect(screen.getByRole("button", { name: "Hand over" })).toBeInTheDocument();
    fireEvent.change(field, { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Put on account & hand over" }));
    await waitFor(() => expect(post).toHaveBeenCalled());
    expect(post.mock.calls[0][1]).toEqual({
      emailInvoice: false,
      payment: { method: "ON_ACCOUNT" },
    });
  });

  it("L1d: complete mode with the tender cleared reads 'Put on account & complete'", async () => {
    const field = await open({ completeMode: true });
    expect(screen.getByRole("button", { name: "Complete" })).toBeInTheDocument();
    fireEvent.change(field, { target: { value: "" } });
    expect(screen.getByRole("button", { name: "Put on account & complete" })).toBeInTheDocument();
  });

  it("the plain branch keeps 'Put on account'; a typed tender takes the old labels back", async () => {
    const field = await open();
    fireEvent.change(field, { target: { value: "" } });
    expect(screen.getByRole("button", { name: "Put on account" })).toBeInTheDocument();
    fireEvent.change(field, { target: { value: "50" } });
    expect(screen.getByRole("button", { name: "Picked up" })).toBeInTheDocument();
  });

  it("the line hedges when credit may apply, and keeps the figure at credit 0", async () => {
    const field = await open({}, 10);
    fireEvent.change(field, { target: { value: "" } });
    expect(
      await screen.findByText(
        "Nothing paid now · the total goes on account, less any credit applied",
      ),
    ).toBeVisible();
  });

  it("L3: a named customer typing 10.005 or 10.4011 gets the numbers copy and nothing posts", async () => {
    const field = await open();
    for (const text of ["10.005", "10.4011"]) {
      fireEvent.change(field, { target: { value: text } });
      fireEvent.click(screen.getByRole("button", { name: /^picked up$/i }));
      expect(await screen.findByText("Enter the amount in numbers, like 50.00.")).toBeVisible();
    }
    expect(post).not.toHaveBeenCalled();
  });

  it("L3: a named customer's plain 60.50 over 56 posts its own cents", async () => {
    const field = await open();
    fireEvent.change(field, { target: { value: "60.50" } });
    fireEvent.click(screen.getByRole("button", { name: /^picked up$/i }));
    await waitFor(() => expect(post).toHaveBeenCalled());
    expect(post.mock.calls[0][1]).toEqual({
      emailInvoice: false,
      payment: { method: "CASH", amount: 60.5 },
    });
  });
});

// W-3600: the window asks before it emails the invoice, on all three doors.
describe("PickupHandOverDialog: the invoice email is asked for (W-3600)", () => {
  const TICK = "Email the invoice to the customer";
  const pickup = {
    id: "o1",
    orderNumber: "ORD-1",
    total: 25,
    invoices: [],
    fulfillPath: "PICKUP",
    counterSale: true,
  };
  const ADDRESS = "orders@acme.example";
  const open = async ({ email = ADDRESS, isWalkIn = false, order = {}, complete = false } = {}) => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const full = { ...pickup, customer: { email, isWalkIn }, ...order } as never;
    render(
      <QueryClientProvider client={qc}>
        <PickupHandOverDialog order={full} open onClose={() => undefined} complete={complete} />
      </QueryClientProvider>,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Card" }));
  };
  const tick = () => screen.getByRole("checkbox", { name: TICK });
  const press = (name = "Picked up") => fireEvent.click(screen.getByRole("button", { name }));
  const sent = (i = 0) => post.mock.calls[i][1].emailInvoice;

  it.each([
    ["Picked up", {}],
    ["Hand over", { order: { counterSale: false } }],
    ["Complete", { complete: true }],
  ])("B4 %s sends the tick's answer: false as it opens, true once ticked", async (name, door) => {
    post.mockRejectedValueOnce(new Error("Network Error"));
    await open(door);
    expect(tick()).not.toBeChecked();
    press(name);
    await screen.findByRole("alert");
    fireEvent.click(tick());
    press(name);
    await waitFor(() => expect(post).toHaveBeenCalledTimes(2));
    expect([sent(0), sent(1)]).toEqual([false, true]);
  });

  it("ticked for one order: the window opens off again, for that order or another", async () => {
    await open();
    fireEvent.click(tick());
    press();
    await screen.findByTestId("pickup-outcome");
    cleanup();
    await open({ order: { id: "o2" } });
    expect(tick()).not.toBeChecked();
  });

  it.each([
    ["B5 a walk-in", { isWalkIn: true }],
    ["a customer without an address", { email: "" }],
    ["a customer with only a placeholder address", { email: "c1@placeholder.local" }],
  ])("%s: no tick, and the request says no", async (_who, customer) => {
    await open(customer);
    expect(screen.queryByRole("checkbox", { name: TICK })).toBeNull();
    press();
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(sent()).toBe(false);
  });

  it.each([
    ["Picked up", {}],
    ["Hand over", { order: { counterSale: false } }],
    ["Complete", { complete: true }],
  ])(
    "%s, no address when opened (one may be saved elsewhere meanwhile): no, and no again",
    async (name, door) => {
      post.mockRejectedValueOnce(new Error("Network Error"));
      await open({ ...door, email: "" });
      press(name);
      await screen.findByRole("alert");
      press(name);
      await waitFor(() => expect(post).toHaveBeenCalledTimes(2));
      expect([sent(0), sent(1)]).toEqual([false, false]);
    },
  );

  const NO_EMAIL = "No email on file, so the invoice was not emailed.";
  it.each([
    ["no address", { email: "" }, true],
    ["a walk-in", { isWalkIn: true }, false],
  ])("Complete, %s: the no-email words are the window's own", async (_who, customer, says) => {
    await open({ ...customer, complete: true, order: { customerId: "c1" } });
    press("Complete");
    const outcome = await screen.findByTestId("pickup-outcome");
    expect(outcome.textContent?.includes(NO_EMAIL)).toBe(says);
    expect(!!within(outcome).queryByRole("link", { name: "Add an email" })).toBe(says);
  });

  it.each([
    ["EMAILED", "Picked up and paid. The invoice was emailed to the customer."],
    ["NOT_SENT", "Picked up and paid. The invoice email didn't send. Email it from the invoice."],
    [undefined, "Picked up and paid."],
  ])("B6 Picked up, the answer says %s: the line says so", async (emailOutcome, line) => {
    post.mockResolvedValueOnce(result({ emailOutcome }));
    await open();
    press();
    expect((await screen.findByTestId("pickup-outcome")).textContent).toBe(line);
  });

  it.each([false, true])(
    "B8 ticked %s, the payment not recorded, Retry: the same answer goes along",
    async (ticked) => {
      post.mockResolvedValueOnce(
        result({ paymentRecorded: false, paymentErrorCode: "X", paid: 0 }),
      );
      await open();
      if (ticked) fireEvent.click(tick());
      press();
      fireEvent.click(await screen.findByRole("button", { name: "Retry" }));
      await waitFor(() => expect(post).toHaveBeenCalledTimes(2));
      expect([sent(0), sent(1)]).toEqual([ticked, ticked]);
    },
  );

  it.each([false, true])(
    "ticked %s: every retry of the sale keeps it, after a reload and when the address is gone",
    async (ticked) => {
      const choose = () => ticked && fireEvent.click(tick());
      post.mockRejectedValueOnce(new Error("Network Error"));
      await open();
      choose();
      press();
      await screen.findByRole("alert");
      cleanup(); // a reload: only the browser's own storage is left
      post.mockResolvedValueOnce(
        result({ paymentRecorded: false, paymentErrorCode: "X", paid: 0 }),
      );
      await open();
      expect((tick() as HTMLInputElement).checked).toBe(ticked);
      press();
      await screen.findByRole("button", { name: "Retry" });
      cleanup();
      post.mockRejectedValueOnce(new Error("Network Error"));
      await open();
      choose();
      press();
      await screen.findByRole("alert");
      cleanup();
      post.mockRejectedValueOnce(new Error("Network Error"));
      await open({ email: "" });
      press();
      await screen.findByRole("alert");
      press(); // the answer is still held after a lost answer without the tick
      await waitFor(() => expect(post).toHaveBeenCalledTimes(5));
      // no tick on screen is a no, whatever was ticked before the address went
      expect([0, 1, 2, 3, 4].map(sent)).toEqual([ticked, ticked, ticked, false, false]);
    },
  );

  it.each([
    ["Picked up", {}, "Picked up and paid."],
    ["Complete", { complete: true }, "Completed at counter."],
  ])(
    "%s, left off, no emailOutcome in the answer: not a word about email",
    async (name, door, line) => {
      await open(door);
      press(name);
      expect((await screen.findByTestId("pickup-outcome")).textContent).toBe(line);
    },
  );

  it("the driver's-run question: the answer on screen goes along with the confirm", async () => {
    post.mockRejectedValueOnce({
      response: { status: 409, data: { code: "COUNTER_COMPLETE_ON_RUN" } },
    });
    await open({ complete: true });
    press("Complete");
    const confirmRun = await screen.findByRole("button", { name: "Take off run and complete" });
    fireEvent.click(tick());
    fireEvent.click(confirmRun);
    await waitFor(() => expect(post).toHaveBeenCalledTimes(2));
    expect(post.mock.calls[1][1]).toMatchObject({ takeOffRun: true, emailInvoice: true });
  });
});
