/**
 * W-2614: a returned-check fee line stored with an old tax rate. The edit page always sends 0 for it (the fee is never
 * taxed), so that is the line as it stands, not a change to it.
 */
jest.mock("../../orders/orders.service", () => ({ OrdersService: class {} }));
jest.mock("../invoices.service", () => ({ InvoicesService: class {} }));
jest.mock("../../billing/feature-config.service", () => ({ FeatureConfigService: class {} }));

import { NSF_FEE_DESCRIPTION_PREFIX } from "@routeflow/pricing";
import { toOrderEdit } from "./invoice-line-to-order-edit";

const NOT_ON_SALE = "This line is not part of the sale and can't change here.";
const goods = { id: "r1", orderItemId: "l1", productId: "pA", qty: 10, unitPrice: 5 };
const fee = {
  id: "f1",
  orderItemId: null,
  productId: null,
  qty: 1,
  unitPrice: 25,
  taxRate: 0.07,
  description: `${NSF_FEE_DESCRIPTION_PREFIX} check 1001`,
  notes: null,
  systemKind: "NSF_FEE" as "NSF_FEE" | null,
};
const lines = [{ id: "l1", productId: "pA", qty: 10, deliveredQty: 0 }];
/** One product quantity changes, 10 to 8, and the fee line goes back as `sent` says. */
const edit = (stored: typeof fee, sent: object) =>
  toOrderEdit(
    [goods, stored],
    lines,
    [
      { id: "r1", productId: "pA", qty: 8, unitPrice: 5 },
      { id: "f1", qty: 1, unitPrice: 25, description: stored.description, ...sent },
    ] as any,
    new Map(),
  );

describe("W-2614: a returned-check fee line with an old tax rate", () => {
  it.each([
    ["stamped", fee],
    ["an old row with no systemKind", { ...fee, systemKind: null }],
    ["already at 0", { ...fee, taxRate: 0 }],
  ])("%s: sent with rate 0, only the product changes", (_what, stored) => {
    expect(edit(stored, { taxRate: 0 })).toEqual([expect.objectContaining({ id: "l1", qty: 8 })]);
  });

  it.each([
    ["another rate", fee, { taxRate: 0.05 }],
    ["a changed note", fee, { taxRate: 0, notes: "Waived" }],
    ["changed words", fee, { taxRate: 0, description: "Late charge" }],
    ["a changed amount", fee, { taxRate: 0, unitPrice: 20 }],
    [
      "a hand-added fee whose rate changes",
      { ...fee, systemKind: null, description: "Delivery" },
      { taxRate: 0 },
    ],
  ])("%s is still refused", (_what, stored, sent) => {
    expect(() => edit(stored, sent)).toThrow(NOT_ON_SALE);
  });
});
