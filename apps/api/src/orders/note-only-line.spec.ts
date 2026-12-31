/**
 * W-3832, the server half: each body the order edit page sends (one table, proved there by
 * note-only-line.test.tsx) goes through the real `updateOrderItems`, and the line must hold the money the table says. A row
 * without `stores` changes no money: the server may write the note and nothing else.
 */
import { buildOrdersService, operatorPayload } from "./testing/orders-service-harness";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { operatorWithRights } from "../common/testing/operator-with-rights";

type Fields = Record<string, unknown>;
type Row = {
  name: string;
  line: string;
  over?: Fields;
  sends: Fields | null;
  stores?: Fields;
  /** what the server says to the unit the page leaves out */
  refuses?: { sends: Fields; says: string };
};
type Table = { products: Record<string, Fields>; lines: Record<string, Fields>; rows: Row[] };
const table: Table = JSON.parse(readFileSync(join(__dirname, "note-only-line.table.json"), "utf8"));

const PRODUCT = {
  ...{ id: "p-1", name: "Widget", unit: "ea", unitsPerBox: null, pricePerUnit: 2 },
  ...{ category: null, trackedCategoryId: null, trackedSubcategoryId: null },
};
const OTHERS = Object.entries(table.products).map(([id, own]) => ({ ...PRODUCT, id, ...own }));
const level = (label: string, factorToBase: number, price: string) => ({
  ...{ id: `u-${label}`, productId: "p-1", label, factorToBase, price, sortOrder: 0 },
  ...{ priceTier2: null, priceTier3: null, priceTier4: null, priceTier5: null },
});

async function store(r: Row, sends: Fields) {
  // a delivered unit line may be corrected by an admin, where the invoice moves stock
  const correct = r.over?.lineEditMode === "CORRECT";
  const role = correct ? "TENANT_ADMIN" : operatorPayload.role;
  const user = { ...operatorPayload, role };
  const { service, prisma } = await buildOrdersService();
  if (correct) Object.assign(service, { featureConfig: { getEffectiveMode: async () => "on" } });
  operatorWithRights(prisma, user as never);
  const line: Fields = {
    ...{ id: "li-1", orderId: "ord-1", productId: "p-1", name: null, status: "PENDING" },
    ...{ deliveredQty: 0, invoicedQty: 0, priceType: "STANDARD", originalPrice: null },
    ...{ overrideReason: null, overriddenBy: null, promoFreeUnits: null, trackedCategoryId: null },
    ...{ position: 0, createdAt: new Date("2026-01-01"), ...table.lines[r.line], ...r.over },
  };
  prisma.order.findUnique.mockResolvedValue({
    ...{ id: "ord-1", customerId: "cust-1", orderNumber: "ORD-1", status: line.status },
    ...{ source: "APP", urgent: false, subtotal: line.subtotal, tax: 0, total: line.subtotal },
    ...{ customer: { businessName: "Acme Retail" }, routeRun: null, lineItems: [line] },
  });
  // the floor's own two reads: is the order delivered, and off a route; no delivery record
  const { status, routeRunStopId = null } = line;
  prisma.order.findFirst.mockResolvedValue({ id: "ord-1", status, routeRunStopId });
  prisma.customer.findFirst.mockResolvedValue({ id: "cust-1", pricingTier: 1 });
  prisma.customerPrice.findMany.mockResolvedValue([]);
  prisma.product.findFirst.mockResolvedValue(PRODUCT);
  prisma.product.findUnique.mockResolvedValue(PRODUCT);
  prisma.product.findMany.mockResolvedValue([PRODUCT, ...OTHERS]);
  const other = OTHERS.find((p) => p.id === sends.substituteProductId);
  prisma.product.findUniqueOrThrow.mockResolvedValue(other); // read for a swap only
  prisma.productUnit.findMany.mockResolvedValue([
    level("Case", 12, "24.00"),
    level("Pack", 6, "12.00"),
    level("Crate", 24, "12.00"),
  ]);
  prisma.orderItem.findMany.mockResolvedValue([line]);
  await service.updateOrderItems(
    "ord-1",
    { items: [{ id: "li-1", ...sends }], replaceAll: false } as never,
    user as never,
  );
  const written = prisma.orderItem.update.mock.calls
    .map((c) => c[0])
    .filter((c) => c.where.id === "li-1")
    .reduce((all, c) => ({ ...all, ...c.data }), {} as Fields);
  return { line, written };
}

describe("what the server stores for each body the order edit page sends (W-3832)", () => {
  it.each(table.rows.flatMap((r) => (r.sends ? [[r.name, r, r.sends] as const] : [])))(
    "%s",
    async (_name, r, sends) => {
      if (r.refuses) await expect(store(r, r.refuses.sends)).rejects.toThrow(r.refuses.says);
      const { line, written } = await store(r, sends);
      if (!r.stores) return expect(written).toEqual({ notes: sends.notes });
      const after = { ...line, ...written };
      expect(after).toMatchObject({ ...r.stores, ...(sends.notes ? { notes: sends.notes } : {}) });
    },
  );
});
