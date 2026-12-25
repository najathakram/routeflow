/**
 * W-3095: a bulk price change some invoices can't take lists them and offers "Change the other N", which sends the same
 * request plus exactly the ids shown. Without the new body fields, and for "This invoice only", nothing changed.
 */
import * as React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider, MutationCache } from "@tanstack/react-query";
import { handleMutationError } from "@/lib/mutation-error-toast";
import { useCreditLimitGuard } from "@/components/CreditLimitGuardDialog";
import { AdjustPricesPanel } from "./AdjustPricesPanel";

const toast = jest.fn();
const post = jest.fn();
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast }),
}));
jest.mock("@/lib/api-client", () => ({
  ...jest.requireActual("@/lib/api-client"),
  apiClient: { post: (...a: unknown[]) => post(...a) },
}));
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
}));

const invoice: any = {
  id: "inv-1",
  customer: { id: "cust-1", businessName: "Acme Foods" },
  items: [{ id: "l1", description: "Widget", qty: 1, unitPrice: 100 }],
};
const reject = (status: number, data: object) =>
  post.mockRejectedValueOnce(
    Object.assign(new Error("Request failed"), { response: { status, data } }),
  );
const succeed = (over: object = {}) =>
  post.mockResolvedValueOnce({ data: { id: "inv-1", ...over } });
const row = (id: string, code: string, over: object = {}) => ({
  invoiceId: id,
  invoiceNumber: id.toUpperCase(),
  code,
  ...over,
});
const refusal = (cannotChange: object[], canChange: number, over: object = {}) => ({
  code: "MONEY_INVARIANT",
  message: "raw server text",
  cannotChange,
  canChange,
  ...over,
});

function Page() {
  const credit = useCreditLimitGuard(invoice.customer.id);
  return (
    <>
      <AdjustPricesPanel invoice={invoice} onClose={jest.fn()} onCreditRefused={credit.caught} />
      {credit.dialog}
    </>
  );
}
function setup({ scope = "bulk" } = {}) {
  const client = new QueryClient({
    mutationCache: new MutationCache({
      onError: (error, _v, _c, mutation) =>
        handleMutationError(error, mutation as any, toast, { push: jest.fn() }),
    }),
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <Page />
    </QueryClientProvider>,
  );
  price("90");
  if (scope === "bulk") fireEvent.click(screen.getByLabelText(/All invoices for/));
}
const price = (value: string) =>
  fireEvent.change(screen.getByRole("spinbutton"), { target: { value } });
const apply = () => fireEvent.click(screen.getByRole("button", { name: /Apply price changes/ }));
const offer = (name: string | RegExp = /Change the other/) => screen.findByRole("button", { name });
const sent = (n: number) => post.mock.calls[n][1];

beforeEach(() => jest.resetAllMocks());

it("lists each invoice with its reason and sends the same request plus every listed id", async () => {
  reject(
    400,
    refusal(
      [
        row("inv-2", "PRICE_ADJUSTMENT_OVERPAYS", { overpaidBy: 20 }),
        row("inv-3", "FILED_PERIOD_LOCKED"),
        row("inv-4", "INVOICE_TAX_STATE_STALE"),
        row("inv-5", "MONEY_INVARIANT"),
        row("inv-6", "PRICE_ADJUSTMENT_REFUSED", { invoiceNumber: "<b>no</b>" }),
      ],
      4,
    ),
  );
  setup();
  apply();
  const button = await offer("Change the other 4");
  expect(screen.getByRole("alert")).toHaveTextContent(
    "Nothing was changed. 5 invoices can't take the new price.",
  );
  for (const text of [
    "INV-2 would be overpaid by $20.00",
    "INV-3 is in a filed period",
    "INV-4 has tax that can't be safely recalculated",
    "INV-5 has an amount, here or on its order, that doesn't work with this change",
    "An invoice could not be updated",
    "For an overpaid invoice, issue a credit memo instead.",
    "For a filed period, record a return or a credit memo instead.",
    "For the tax, issue a credit memo or contact support.",
    "If this doesn't say what to do, open the invoice and change its price there.",
  ])
    expect(screen.getByText(text)).toBeInTheDocument();
  expect(screen.queryByText(/raw server text/)).not.toBeInTheDocument();
  expect(screen.queryByRole("link", { name: "Collect payment" })).not.toBeInTheDocument();
  expect(toast).toHaveBeenCalledTimes(1);

  succeed();
  fireEvent.click(button);
  await waitFor(() => expect(post).toHaveBeenCalledTimes(2));
  expect(sent(1)).toEqual({
    ...sent(0),
    leaveOutInvoiceIds: ["inv-2", "inv-3", "inv-4", "inv-5", "inv-6"],
  });
  await waitFor(() =>
    expect(toast).toHaveBeenLastCalledWith(
      expect.objectContaining({ description: "Prices updated on the other invoices." }),
    ),
  );
});

it("sends the ids behind 'and N more' too, and says one invoice in the singular", async () => {
  const many = Array.from({ length: 25 }, (_, i) => row(`inv-${i + 2}`, "MONEY_INVARIANT"));
  reject(400, refusal(many, 1));
  setup();
  apply();
  const button = await offer("Change the other invoice");
  expect(screen.getByText("and 5 more")).toBeInTheDocument();
  succeed();
  fireEvent.click(button);
  await waitFor(() => expect(post).toHaveBeenCalledTimes(2));
  expect(sent(1).leaveOutInvoiceIds).toHaveLength(25);
});

it("a second refusal shows the new list, keeps focus on the button and sends the new set", async () => {
  reject(400, refusal([row("inv-2", "MONEY_INVARIANT")], 3));
  setup();
  apply();
  const first = await offer("Change the other 3");
  let fail!: (e: unknown) => void;
  post.mockReturnValueOnce(new Promise((_res, rej) => (fail = rej)));
  fireEvent.click(first);
  await waitFor(() => expect(first).toBeDisabled()); // no double submit while saving
  fireEvent.click(first);
  const data = refusal([row("inv-2", "MONEY_INVARIANT"), row("inv-3", "FILED_PERIOD_LOCKED")], 2, {
    code: "FILED_PERIOD_LOCKED",
  });
  fail(Object.assign(new Error("x"), { response: { status: 409, data } }));
  const second = await offer("Change the other 2");
  expect(post).toHaveBeenCalledTimes(2);
  expect(screen.getByText("INV-3 is in a filed period")).toBeInTheDocument();
  expect(second).toHaveFocus();
  succeed();
  fireEvent.click(second);
  await waitFor(() => expect(post).toHaveBeenCalledTimes(3));
  expect(sent(2).leaveOutInvoiceIds).toEqual(["inv-2", "inv-3"]);
});

it("credit with figures: limit, would-be and Collect payment in the list, no dialog", async () => {
  reject(
    409,
    refusal([row("inv-2", "CREDIT_LIMIT_EXCEEDED")], 3, {
      code: "CREDIT_LIMIT_EXCEEDED",
      limit: 1000,
      exposure: 1030,
    }),
  );
  setup();
  apply();
  await offer("Change the other 3");
  expect(screen.getByText(/1 invoice can't take the new price/)).toBeInTheDocument();
  expect(screen.queryByText(/If this doesn.t say/)).not.toBeInTheDocument();
  expect(
    screen.getByText("INV-2 would take the customer over their credit limit"),
  ).toBeInTheDocument();
  expect(
    screen.getByText(
      "The customer's credit limit is $1,000.00. With the whole change they would be at $1,030.00.",
    ),
  ).toBeInTheDocument();
  expect(screen.getByRole("link", { name: "Collect payment" })).toHaveAttribute(
    "href",
    "/customers/cust-1",
  );
  expect(screen.queryByText("Credit limit exceeded")).not.toBeInTheDocument();
  expect(toast).toHaveBeenCalledTimes(1);
});

it("credit beside another reason: no figures were sent, Collect payment is still there", async () => {
  reject(400, refusal([row("inv-2", "MONEY_INVARIANT"), row("inv-3", "CREDIT_LIMIT_EXCEEDED")], 2));
  setup();
  apply();
  await offer("Change the other 2");
  expect(screen.queryByText(/would be at/)).not.toBeInTheDocument();
  expect(screen.getByRole("link", { name: "Collect payment" })).toBeInTheDocument();
});

it("says the open invoice was left out, not that the date did it", async () => {
  reject(400, refusal([row("inv-1", "MONEY_INVARIANT")], 2));
  setup();
  apply();
  const button = await offer();
  succeed({ bulkSourceNotChanged: true });
  fireEvent.click(button);
  await waitFor(() =>
    expect(toast).toHaveBeenLastCalledWith(
      expect.objectContaining({
        description:
          "Prices updated on the other invoices. This invoice was not changed because it can't take the new price.",
      }),
    ),
  );
});

it.each([
  ["the price", () => price("80")],
  ["the scope", () => fireEvent.click(screen.getByLabelText("This invoice only"))],
  [
    "the date",
    () =>
      fireEvent.change(document.querySelector('input[type="date"]')!, {
        target: { value: "2026-01-01" },
      }),
  ],
])("changing %s clears the list and the button", async (_what, change) => {
  reject(400, refusal([row("inv-2", "MONEY_INVARIANT")], 2));
  setup();
  apply();
  await offer();
  change();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /Change the other/ })).not.toBeInTheDocument();
});

it("a price typed while saving: the answer to the old price offers no button", async () => {
  let fail!: (e: unknown) => void;
  post.mockReturnValueOnce(new Promise((_res, rej) => (fail = rej)));
  setup();
  apply();
  await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
  price("80");
  fail(
    Object.assign(new Error("x"), {
      response: { status: 400, data: refusal([row("inv-2", "MONEY_INVARIANT")], 2) },
    }),
  );
  await waitFor(() => expect(toast).toHaveBeenCalled());
  expect(screen.queryByRole("button", { name: /Change the other/ })).not.toBeInTheDocument();
});

it("nothing can change (canChange 0): today's credit dialog, no list", async () => {
  reject(
    409,
    refusal([row("inv-1", "CREDIT_LIMIT_EXCEEDED")], 0, {
      code: "CREDIT_LIMIT_EXCEEDED",
      limit: 1000,
      exposure: 1030,
    }),
  );
  setup();
  apply();
  expect(await screen.findByText("Credit limit exceeded")).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /Change the other/ })).not.toBeInTheDocument();
  expect(toast).not.toHaveBeenCalled();
});

it.each(["bulk", "single"])(
  "%s: a body without the new fields reads as before, with no button",
  async (scope) => {
    reject(400, {
      code: "PRICE_ADJUSTMENT_OVERPAYS",
      message: "raw",
      overpaid: [{ invoiceId: "a", invoiceNumber: "INV-2", overpaidBy: 5 }],
    });
    setup({ scope });
    apply();
    expect(
      await screen.findByText("Invoice INV-2 would be overpaid by $5.00, so nothing was updated."),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Change the other/ })).not.toBeInTheDocument();
  },
);
