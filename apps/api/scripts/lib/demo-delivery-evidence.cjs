/**
 * B828 / #1771: a COMPLETED run's stop only shows orders that carry delivery-EVIDENCE rows
 * (DeliveryMutation, a delivery type, quantityDelivered set; see DELIVERY_EVIDENCE_WHERE in
 * apps/api/src/invoices/delivery-evidence.ts). Pure planner for the demo seed: no DB, no RNG,
 * so a re-run writes the same ids. Each delivered order is evidence at ONE stop only (its first
 * match), never at two.
 *
 * routes: [{ key, stops: [{ stopNumber, customerId }] }]
 * orders: [{ orderId, status, customerId?, customer?: { customerId }, items: [{ id, deliveredQty, line: { productId } }] }]
 * Returns rows without tenantId; the caller scopes them.
 */
function planPastRunEvidence({ routes, orders, pastRunKeys, stableId }) {
  const used = new Set();
  const rows = [];
  for (const runKey of pastRunKeys) {
    for (const route of routes) {
      for (const stop of route.stops) {
        const order = orders.find(
          (o) =>
            !used.has(o.orderId) &&
            (o.status === "DELIVERED" || o.status === "PARTIALLY_DELIVERED") &&
            (o.customerId ?? o.customer?.customerId) === stop.customerId,
        );
        if (!order) continue;
        used.add(order.orderId);
        const routeRunStopId = stableId(
          "route-run-stop",
          `${route.key}:${runKey}:${stop.stopNumber}`,
        );
        for (const item of order.items) {
          if (!(item.deliveredQty > 0)) continue;
          rows.push({
            id: stableId("delivery-mutation", `${routeRunStopId}:${item.id}`),
            orderId: order.orderId,
            orderItemId: item.id,
            productId: item.line.productId,
            routeRunStopId,
            type: item.deliveredQty < item.line.qty ? "PARTIAL" : "DELIVERED",
            qty: item.deliveredQty,
            quantityDelivered: item.deliveredQty,
          });
        }
      }
    }
  }
  return rows;
}

module.exports = { planPastRunEvidence };
