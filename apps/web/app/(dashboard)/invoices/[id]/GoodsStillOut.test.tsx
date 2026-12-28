import type { GoodsStillOut } from "@routeflow/types";
import { renderWithProviders, screen } from "@/test-utils/render";
import { GoodsStillOutSign } from "./GoodsStillOut";
import { VoidConfirmModal } from "./_components/VoidReasonModals";

/** W-3319: the sign on a voided delivered sale's page. */
let mockDenied: string[] = [];
jest.mock("@/lib/api/my-permissions", () => ({
  ...jest.requireActual("@/lib/api/my-permissions"),
  useDeniedGroups: () => mockDenied,
}));
beforeEach(() => {
  mockDenied = [];
});

const row = (name: string, over = {}): GoodsStillOut["products"][number] => ({
  id: `p-${name}`,
  name: `Acme ${name}`,
  unit: "pcs",
  unitsPerBox: null,
  pieces: 10,
  ...over,
});
const show = (over: Partial<GoodsStillOut> = {}) =>
  renderWithProviders(
    <GoodsStillOutSign
      goods={{
        orderId: "o1",
        orderNumber: "ORD-00001",
        products: [row("Widget"), row("Gadget", { pieces: 5 })],
        ...over,
      }}
    />,
  );
/** The sign, line by line. */
const lines = () =>
  [...screen.getByRole("status").querySelectorAll("p, li")].map((e) => e.textContent);
const TITLE = [
  "Voiding this invoice didn't put these goods back in stock:",
  "Acme Widget: 10 pcs",
  "Acme Gadget: 5 pcs",
];
const DELIVERED = [
  ...TITLE,
  "If any came back, add only those to stock. Check each one's history first: somebody may have added them already.",
  "Goods you bill again with order ORD-00001 stay out of stock: don't add them.",
];
describe("GoodsStillOutSign", () => {
  it("the exact words, a link per product and to the order, no button", () => {
    show();
    expect(lines()).toEqual(DELIVERED);
    expect(screen.getAllByRole("link").map((a) => [a.textContent, a.getAttribute("href")])).toEqual(
      [
        ["Acme Widget", "/products/p-Widget"],
        ["Acme Gadget", "/products/p-Gadget"],
        ["Open order ORD-00001", "/orders/o1"],
      ],
    );
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("goods whose figure isn't known: one more sentence, right after the list", () => {
    show({ othersUnknown: true });
    expect(lines()).toEqual([
      ...TITLE,
      "Other goods of this order may be out too.",
      ...DELIVERED.slice(TITLE.length),
    ]);
  });

  it("an order without a number reads as a sentence", () => {
    show({ orderNumber: null, othersUnknown: false });
    expect(lines().at(-1)).toBe(
      "Goods you bill again with the order stay out of stock: don't add them.",
    );
  });

  it("no right to stock: plain names, and who can check", () => {
    mockDenied = ["CATALOG"];
    show();
    expect(lines()).toEqual([...DELIVERED, "Someone who can change stock can check this."]);
    expect(screen.getAllByRole("link")).toHaveLength(1); // the order's
  });

  it("no right to orders: no link to the order", () => {
    mockDenied = ["ORDERS"];
    show();
    expect(lines()).toEqual(DELIVERED);
    expect(screen.queryByRole("link", { name: /order/i })).toBeNull();
  });

  it("a boxed product in pieces and boxes", () => {
    show({ products: [row("Juice", { unit: "Case", unitsPerBox: 12, pieces: 30 })] });
    expect(lines()[1]).toMatch(/^Acme Juice: 30 pcs \(2 .*6/);
  });

  it("P-6 12 products: 12 rows, each link at least 44 px", () => {
    show({ products: Array.from({ length: 12 }, (_, i) => row(`Item ${i}`)) });
    expect(screen.getAllByRole("listitem")).toHaveLength(12);
    screen.getAllByRole("link").forEach((a) => expect(a).toHaveClass("min-h-11"));
  });
});

describe("W-7 the void box", () => {
  const SENTENCE = /Voiding the invoice doesn't put the goods back in stock\./;
  it.each([
    ["a delivered order", { order: { status: "DELIVERED" } }, true],
    ["an undelivered order", { order: { status: "CONFIRMED" } }, false],
    ["no order", {}, false],
    [
      "a void that cancels the sale",
      { voidCancelsSale: true, order: { status: "DELIVERED" } },
      false,
    ],
  ])("%s", (_name, sale, shown) => {
    renderWithProviders(
      <VoidConfirmModal
        isOpen
        onClose={jest.fn()}
        onConfirm={jest.fn()}
        invoiceNumber="INV-1"
        isPending={false}
        sale={sale}
      />,
    );
    expect(screen.queryAllByText(SENTENCE)).toHaveLength(shown ? 1 : 0);
  });
});
