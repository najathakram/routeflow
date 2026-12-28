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
        reopened: false,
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
  "If they came back, check the stock and history of each one. Somebody may have put them back already.",
  "If the customer kept them, do nothing.",
  "If you bill order ORD-00001 again, leave the stock as it is.",
];
const SET_BACK = [
  ...TITLE,
  "Order ORD-00001 is open again and its goods are already off your stock, so leave the stock as it is.",
  "If it won't go out, set it to Delivered and void the invoice that makes. Then check the stock of each one.",
];

describe("GoodsStillOutSign", () => {
  it.each([
    ["a delivered sale", false, DELIVERED],
    ["an order set back", true, SET_BACK],
  ])(
    "%s: the exact words, a link per product and to the order, no button",
    (_name, reopened, text) => {
      show({ reopened });
      expect(lines()).toEqual(text);
      expect(
        screen.getAllByRole("link").map((a) => [a.textContent, a.getAttribute("href")]),
      ).toEqual([
        ["Acme Widget", "/products/p-Widget"],
        ["Acme Gadget", "/products/p-Gadget"],
        ["Open order ORD-00001", "/orders/o1"],
      ]);
      expect(screen.queryByRole("button")).toBeNull();
    },
  );

  it.each([
    ["a delivered sale", false, DELIVERED],
    ["an order set back", true, SET_BACK],
  ])("%s, no right to stock: plain names, and who can check", (_name, reopened, text) => {
    mockDenied = ["CATALOG"];
    show({ reopened });
    expect(lines()).toEqual([...text, "Someone who can change stock can check this."]);
    expect(screen.getAllByRole("link")).toHaveLength(1); // the order's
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
