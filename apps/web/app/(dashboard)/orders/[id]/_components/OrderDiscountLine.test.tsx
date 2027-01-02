import * as React from "react";
import { fireEvent, renderWithProviders, screen, waitFor } from "@/test-utils/render";
import type { Order } from "@/lib/api/orders";
import { UNCONFIRMED_COPY } from "@/lib/credit-note-error-copy";
import { OrderDiscountLine } from "./OrderDiscountLine";

// W-3627, row 17: the Summary's discount, its dialog, and the links where the invoices bill all the goods.
const patch = jest.fn();
const post = jest.fn();
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: jest.fn().mockResolvedValue({ data: {} }),
    patch: (...a: unknown[]) => patch(...a),
    post: (...a: unknown[]) => post(...a),
  },
}));

beforeEach(() => {
  jest.clearAllMocks();
  post.mockResolvedValue({ data: { total: 97.2, lines: [] } });
});

const line = (qty: number, invoicedQty = 0, status = "PENDING") => ({ qty, invoicedQty, status });
const inv = (k: number, status = "SENT") => ({ id: `i${k}`, invoiceNumber: `INV-${k}`, status });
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

it.each([
  ["a draft", [inv(1, "DRAFT")]],
  ["a draft beside a sent one", [inv(1), inv(2, "DRAFT")]],
])("billed whole, %s: no link, and a line that says why", (_what, invoices) => {
  show({ lineItems: BILLED, invoices });
  expect(screen.getByText(/^Its invoice is still a draft\. Once it is sent/)).toBeInTheDocument();
  expect(screen.queryByRole("link")).toBeNull();
  expect(edit()).toBeNull();
});

it.each([
  ["one invoice", [inv(1, "PAID")], ["Edit on INV-1"]],
  ["two of one group", [inv(1), inv(2)], ["Edit on INV-1", "Edit on INV-2"]],
  ["one void beside it", [inv(1), inv(2, "VOID")], ["Edit on INV-1"]],
])("billed whole, %s: a link for each live invoice, no dialog", (_what, invoices, names) => {
  show({ lineItems: [...BILLED, line(3, 0, "CANCELLED")], invoices });
  const links = screen.getAllByRole("link");
  expect(links.map((l) => l.textContent)).toEqual(names);
  expect(links[0]).toHaveAttribute("href", "/invoices/i1/edit");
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
  expect(screen.queryByText(WHY)).toBeNull();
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
    "This order changed since you opened it. Close this, check the order and try again.",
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
