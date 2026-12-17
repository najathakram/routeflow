/* B828 / #1771: the demo seed writes delivery-evidence rows for its COMPLETED past runs. */
import { DELIVERY_EVIDENCE_TYPES } from "../invoices/delivery-evidence";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { planPastRunEvidence } = require("../../scripts/lib/demo-delivery-evidence.cjs");

const stableId = (k: string, v: string) => `${k}|${v}`;
const routes = [
  {
    key: "r1",
    stops: [
      { stopNumber: 1, customerId: "c1" },
      { stopNumber: 2, customerId: "c2" },
    ],
  },
];
const item = (id: string, qty: number, deliveredQty: number) => ({
  id,
  deliveredQty,
  line: { productId: `p-${id}`, qty },
});
const orders = [
  { orderId: "o1", status: "DELIVERED", customerId: "c1", items: [item("i1", 4, 4)] },
  {
    orderId: "o2",
    status: "PARTIALLY_DELIVERED",
    customer: { customerId: "c2" },
    items: [item("i2", 5, 3)],
  },
  { orderId: "o3", status: "PENDING", customerId: "c1", items: [item("i3", 2, 0)] },
  { orderId: "o4", status: "DELIVERED", customerId: "c1", items: [item("i4", 1, 1)] },
];

describe("planPastRunEvidence", () => {
  const plan = () =>
    planPastRunEvidence({ routes, orders, pastRunKeys: ["past-2", "past-1"], stableId });

  it("writes evidence rows with a delivery type and quantityDelivered set", () => {
    const rows = plan();
    expect(rows.length).toBe(3);
    for (const r of rows) {
      expect(DELIVERY_EVIDENCE_TYPES).toContain(r.type);
      expect(r.quantityDelivered).not.toBeNull();
      expect(r.routeRunStopId).toBeTruthy();
    }
    expect(rows.find((r: { orderItemId: string }) => r.orderItemId === "i2").type).toBe("PARTIAL");
  });

  it("never reuses an order and skips undelivered orders", () => {
    const rows = plan();
    expect(rows.map((r: { orderId: string }) => r.orderId).sort()).toEqual(["o1", "o2", "o4"]);
  });

  it("is deterministic so a re-run is additive-safe", () => {
    expect(plan()).toEqual(plan());
    const ids = plan().map((r: { id: string }) => r.id);
    expect(new Set(ids).size).toBe(ids.length);
  });
});
