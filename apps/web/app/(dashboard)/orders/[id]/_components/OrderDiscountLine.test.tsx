import * as React from "react";
import { MutationCache, QueryClient } from "@tanstack/react-query";
import { act, fireEvent, renderWithProviders, screen, waitFor } from "@/test-utils/render";
import { useOrder, type Order } from "@/lib/api/orders";
import { UNCONFIRMED_COPY } from "@/lib/credit-note-error-copy";
import { handleMutationError } from "@/lib/mutation-error-toast";
import { OrderDiscountLine } from "./OrderDiscountLine";

// W-3627, row 17: the Summary's discount, its dialog, and the links where the invoices bill all the goods.
const patch = jest.fn();
const post = jest.fn();
const get = jest.fn();
let mockMayPrice = true;
jest.mock("@/lib/api/my-permissions", () => ({
  ...jest.requireActual("@/lib/api/my-permissions"),
  usePriceEditAllowed: () => mockMayPrice,
}));
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: (...a: unknown[]) => get(...a),
    patch: (...a: unknown[]) => patch(...a),
    post: (...a: unknown[]) => post(...a),
  },
}));

beforeEach(() => {
  jest.clearAllMocks();
  mockMayPrice = true;
  get.mockImplementation(async () => ({ data: {} }));
  post.mockResolvedValue({ data: { total: 97.2, lines: [] } });
});

const line = (qty: number, invoicedQty = 0, status = "PENDING") => ({ qty, invoicedQty, status });
/** An invoice as the order reads it, and with `own` what its own page gets from the server (a sent one: Edit). */
const inv = (k: number, status = "SENT", own = {}) => ({
  ...{ id: `i${k}`, invoiceNumber: `INV-${k}`, status },
  ...(status === "DRAFT"
    ? { editAction: "EDIT_ORDER" }
    : { issuedEditOn: true, editAction: "EDIT" }),
  ...own,
});
const served = (invoices: ReturnType<typeof inv>[]) =>
  get.mockImplementation(async (url: string) => {
    const data = invoices.find((i) => url === `/invoices/${i.id}`);
    if (!data) throw new Error(url);
    return { data };
  });
const order = (over = {}) =>
  ({
    id: "o1",
    status: "CONFIRMED",
    total: 108,
    revisionNumber: 3,
    lineItems: [line(10), line(5)],
    invoices: [],
    ...over,
  }) as unknown as Order;
const show = (over = {}, staff = true) =>
  renderWithProviders(
    <dl>
      <OrderDiscountLine order={order(over)} staff={staff} />
    </dl>,
  );
const edit = () => screen.queryByRole("button", { name: "Edit discount" });
const field = () => screen.getByLabelText("Discount in dollars") as HTMLInputElement;
const saveButton = () => screen.getByRole("button", { name: "Save" });
const openAndType = async (value: string) => {
  fireEvent.click(edit()!);
  await screen.findByRole("dialog", { name: "Order discount" });
  fireEvent.change(field(), { target: { value } });
};
const WHY = "Part of this order is billed, so the discount can't be changed here yet.";
const WHOLE = "This order is billed, so the discount can't be changed here yet.";
const DRAFT = "Its invoice is a draft, so the discount can't be changed here yet.";
const BILLED = [line(10, 10), line(5, 5)];

it("without a discount: Discount, None, and Edit; with one, the amount", () => {
  const { unmount } = show();
  expect(screen.getByText("Discount").parentElement).toHaveTextContent("DiscountNoneEdit");
  unmount();
  show({ discountAmount: "10.00" });
  expect(screen.getByText("-$10.00")).toBeInTheDocument();
});

it("the dialog asks the server for the new total and saves the discount alone", async () => {
  patch.mockResolvedValue({ data: { id: "o1" } });
  show();
  await openAndType("10");
  expect(await screen.findByText("$97.20")).toBeInTheDocument();
  const sent = { items: [], replaceAll: false, discountAmount: 10 };
  expect(post.mock.calls[0].slice(0, 2)).toEqual([
    "/orders/o1/items/total",
    { ...sent, ackSentRevert: true, expectedRevisionNumber: undefined },
  ]);
  fireEvent.click(saveButton());
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(patch.mock.calls).toEqual([["/orders/o1/items", { ...sent, expectedRevisionNumber: 3 }]]);
  expect(await screen.findByText("Discount saved")).toBeInTheDocument();
  await waitFor(() => expect(edit()).toHaveFocus());
});

it("emptied, it takes the discount off; unchanged, there is nothing to save", async () => {
  patch.mockResolvedValue({ data: { id: "o1" } });
  show({ discountAmount: 10 });
  await openAndType("10.00");
  expect(saveButton()).toBeDisabled();
  fireEvent.change(field(), { target: { value: "" } });
  fireEvent.click(saveButton());
  await waitFor(() => expect(patch.mock.calls[0]?.[1]).toMatchObject({ discountAmount: 0 }));
});

it("billed in part: no Edit or link, and a line that says why", () => {
  show({ lineItems: [line(10, 10), line(5)], invoices: [inv(1), inv(2, "VOID")] });
  expect(screen.getByText("None")).toBeInTheDocument();
  expect(screen.getByText(WHY)).toBeInTheDocument();
  expect(edit()).toBeNull();
  expect(screen.queryByRole("link")).toBeNull();
});

const group = { invoiceGroupId: "g1" };
const open = { pendingMirror: true, linesEditableBeforeDelivery: true };
it.each([
  ["a delivered order's draft", [inv(1, "DRAFT")], DRAFT],
  ["a draft whose lines don't open", [inv(1, "DRAFT", { pendingMirror: true })], DRAFT],
  ["a draft beside a sent one", [inv(1, "SENT", group), inv(2, "DRAFT", group)], WHOLE],
  ["two without a group", [inv(1), inv(2)], WHOLE],
  ["two of two groups", [inv(1, "SENT", group), inv(2, "SENT", { invoiceGroupId: "g2" })], WHOLE],
  [
    "two deliveries",
    [inv(1, "SENT", group), inv(2, "SENT", { ...group, deliveryBatchId: "b" })],
    WHOLE,
  ],
  ["a written-off one", [inv(1, "WRITTEN_OFF", { editAction: null })], WHOLE],
  ["one this person can't change", [inv(1, "SENT", { editAction: null })], WHOLE],
  ["sent invoices don't change", [inv(1, "SENT", { issuedEditOn: false })], WHOLE],
])("billed whole, %s: no link, and a line that says why", async (_what, invoices, why) => {
  served(invoices);
  show({ lineItems: BILLED, invoices });
  expect(await screen.findByText(why)).toBeInTheDocument();
  expect(screen.queryByRole("link")).toBeNull();
  expect(edit()).toBeNull();
});

it("an invoice that can't be read: no link, and a line that says why", async () => {
  get.mockRejectedValue({ response: { status: 403, data: {} } });
  show({ lineItems: BILLED, invoices: [inv(1)] });
  expect(await screen.findByText(WHOLE)).toBeInTheDocument();
  expect(screen.queryByRole("link")).toBeNull();
});

it.each([
  ["one invoice", [inv(1, "PAID")], ["Edit on INV-1"]],
  ["the draft of an order not delivered yet", [inv(1, "DRAFT", open)], ["Edit on INV-1"]],
  [
    "two of one group",
    [inv(1, "SENT", group), inv(2, "SENT", group)],
    ["Edit on INV-1", "Edit on INV-2"],
  ],
  ["one void beside it", [inv(1), inv(2, "VOID")], ["Edit on INV-1"]],
])("billed whole, %s: a link for each live invoice, no dialog", async (_what, invoices, names) => {
  served(invoices);
  show({ lineItems: [...BILLED, line(3, 0, "CANCELLED")], invoices });
  const links = await screen.findAllByRole("link");
  expect(links.map((l) => l.textContent)).toEqual(names);
  expect(links[0]).toHaveAttribute("href", "/invoices/i1/edit");
  expect(screen.queryByText(/can't be changed here/)).toBeNull();
  expect(edit()).toBeNull();
});

it.each([
  ["a cancelled order", { status: "CANCELLED" }, true],
  ["someone who isn't staff", {}, false],
  ["a billed order, someone who isn't staff", { lineItems: BILLED, invoices: [inv(1)] }, false],
])("%s: the row without Edit", (_what, over, staff) => {
  show(over, staff);
  expect(screen.getByText("None")).toBeInTheDocument();
  expect(edit()).toBeNull();
  expect(screen.queryByRole("link")).toBeNull();
  expect(screen.queryByText(/can't be changed here/)).toBeNull();
  expect(get).not.toHaveBeenCalled();
});

it("staff who may not change a line's price or discount on this page: the row without Edit", () => {
  mockMayPrice = false;
  show({ discountAmount: 10 });
  expect(screen.getByText("-$10.00")).toBeInTheDocument();
  expect(edit()).toBeNull();
});

it.each([
  [
    {
      status: 400,
      data: { code: "ORDER_DISCOUNT_REFUSED", message: "This order is billed on INV-1." },
    },
    "This order is billed on INV-1.",
  ],
  [
    { status: 400, data: { code: "MONEY_INVARIANT", message: "discount (120) cannot" } },
    "The discount can't be more than the order's goods.",
  ],
  [
    { status: 409, data: { code: "ORDER_REVISION_STALE" } },
    "This order changed since you opened it. Check the new total, then save again.",
  ],
  [{ status: 500, data: {} }, UNCONFIRMED_COPY],
])("a refusal stands beside the field, and what was typed stays (%j)", async (response, words) => {
  patch.mockRejectedValue({ response });
  show();
  await openAndType("120");
  fireEvent.click(saveButton());
  expect(await screen.findByText(words)).toHaveAttribute("role", "alert");
  expect(field()).toHaveAccessibleDescription(words);
  expect(field().value).toMatch(/^120/);
  fireEvent.change(field(), { target: { value: "12" } });
  expect(screen.queryByText(words)).toBeNull();
});

/** The line as the page shows it: from the order read, which a refused save reads again. */
const Page = () => {
  const { data } = useOrder("o1");
  return data ? (
    <dl>
      <OrderDiscountLine order={data} staff />
    </dl>
  ) : null;
};
const onPage = (...reads: Order[]) => {
  const toast = jest.fn();
  get.mockImplementation(async () => ({ data: reads.length > 1 ? reads.shift() : reads[0] }));
  const mutationCache = new MutationCache({
    onError: (e, _vars, _ctx, mutation) =>
      handleMutationError(e, mutation as never, toast, { push: jest.fn() }),
  });
  const queryClient = new QueryClient({
    mutationCache,
    defaultOptions: { queries: { retry: false } },
  });
  return { toast, ...renderWithProviders(<Page />, { queryClient }) };
};
const refuse = (data: object, status = 409) =>
  patch.mockRejectedValueOnce({ response: { status, data } });
const STALE = { code: "ORDER_REVISION_STALE" };
const BILLED_ON = "This order is billed on INV-1, so its discount can't change here.";

it.each([
  ["someone else saved first", STALE, /^This order changed since you opened it\. Check/],
  ["it was billed meanwhile", { code: "ORDER_DISCOUNT_REFUSED", message: BILLED_ON }, BILLED_ON],
])("409, %s: the order is read again, 12 stays, the next save goes", async (_w, data, words) => {
  refuse(data);
  patch.mockResolvedValue({ data: { id: "o1" } });
  const { toast } = onPage(order(), order({ revisionNumber: 4, total: 97.2, discountAmount: 10 }));
  await waitFor(() => expect(edit()).not.toBeNull());
  await openAndType("12");
  fireEvent.click(saveButton());
  expect(await screen.findByText(words)).toHaveAttribute("role", "alert");
  await waitFor(() => expect(screen.getByText("-$10.00")).toBeInTheDocument());
  expect(field().value).toMatch(/^12/);
  fireEvent.click(saveButton());
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(patch.mock.calls.map(([, b]) => [b.discountAmount, b.expectedRevisionNumber])).toEqual([
    [12, 3],
    [12, 4],
  ]);
  expect(toast).not.toHaveBeenCalled();
});

it("cancelled meanwhile: the sentence says so", async () => {
  refuse({ message: "Items can't be edited on a cancelled order" }, 400);
  onPage(order(), order({ status: "CANCELLED" }));
  await waitFor(() => expect(edit()).not.toBeNull());
  await openAndType("12");
  fireEvent.click(saveButton());
  const said = "This order was cancelled, so its discount can't change.";
  expect(await screen.findByText(said)).toHaveAttribute("role", "alert");
});

it.each([
  ["closed", () => fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" }), 1],
  ["open", () => undefined, 0],
])("the dialog %s while saving: a refused save says so once", async (_what, then, toasts) => {
  let fail = (_e: unknown) => {};
  patch.mockReturnValueOnce(new Promise((_ok, no) => (fail = no)));
  const { toast } = onPage(order());
  await waitFor(() => expect(edit()).not.toBeNull());
  await openAndType("12");
  fireEvent.click(saveButton());
  await waitFor(() => expect(patch).toHaveBeenCalled());
  then();
  if (toasts) await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  await act(async () => fail({ response: { status: 409, data: STALE } }));
  expect(toast).toHaveBeenCalledTimes(toasts);
  expect(screen.queryAllByText(/^This order changed since/)).toHaveLength(1 - toasts);
});

it("the page left while saving: a refused save still says so", async () => {
  let fail = (_e: unknown) => {};
  patch.mockReturnValueOnce(new Promise((_ok, no) => (fail = no)));
  const { toast, unmount } = onPage(order());
  await waitFor(() => expect(edit()).not.toBeNull());
  await openAndType("12");
  fireEvent.click(saveButton());
  await waitFor(() => expect(patch).toHaveBeenCalled());
  unmount();
  await act(async () => fail({ response: { status: 409, data: STALE } }));
  expect(toast).toHaveBeenCalledTimes(1);
});
