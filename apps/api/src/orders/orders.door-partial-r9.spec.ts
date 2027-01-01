// The harness FIRST: it jest.mock()s modules that orders.service also imports.
import { buildOrdersService, operatorPayload } from "./testing/orders-service-harness";
import { InvoicesService } from "../invoices/invoices.service";

/**
 * B1659 R9 (lens-0840): the door change request tells the reconcile whether a short DRAFT is a
 * PARTIAL (the order is partly invoiced) or a MIRROR the door just made short (rebuilt). The
 * DB twin is change-request-door.b1659.db.spec.ts (A-17b). It lives apart from orders.service.spec.ts,
 * which sits at its size-ratchet cap.
 */
describe("approveChangeRequestAtStop: reconcile call after commit (B1659 R9)", () => {
  const run = async (invoicedQty: number) => {
    const h = await buildOrdersService();
    const { prisma } = h;
    const line = {
      id: "li-1",
      orderId: "ord-1",
      productId: "prod-1",
      qty: 2,
      boxes: null,
      pieces: null,
      unitsPerBox: null,
      unitPrice: 10,
      subtotal: 20,
      status: "PENDING",
      deliveredQty: 0,
      invoicedQty,
    };
    prisma.changeRequest.updateMany.mockResolvedValue({ count: 1 });
    prisma.customer.findUnique.mockResolvedValue({ creditLimit: null, pricingTier: 1 });
    prisma.orderRevision.aggregate.mockResolvedValue({ _max: { revisionNumber: null } });
    prisma.changeRequest.findUnique.mockResolvedValue({
      id: "cr-1",
      tenantId: "test-tenant",
      orderId: "ord-1",
      orderItemId: "li-1",
      productId: null,
      routeRunStopId: "stop-1",
      type: "CHANGE_QTY",
      status: "PENDING",
      payload: { orderItemId: "li-1", newQty: 5 },
      note: "please add more",
      requestedById: "user-cust",
      requestedByName: "Buyer Co",
      requestedByRole: "CUSTOMER",
    });
    prisma.order.findUnique.mockResolvedValue({
      id: "ord-1",
      customerId: "cust-1",
      orderNumber: "ORD-123",
      status: "OUT_FOR_DELIVERY",
      subtotal: 24,
      tax: 0,
      total: 24,
      routeRunId: "run-1",
      routeRunStopId: "stop-1",
      lineItems: [line],
      routeRun: { id: "run-1", status: "IN_PROGRESS", driverId: "drv-1" },
      routeRunStop: { id: "stop-1", status: "PENDING" },
    });
    prisma.orderItem.findUnique.mockResolvedValue(line); // B135 locked re-read
    prisma.orderItem.findMany.mockResolvedValue([
      {
        id: "li-1",
        productId: "prod-1",
        qty: 5,
        unitPrice: 10,
        subtotal: 50,
        status: "PENDING",
        trackedCategoryId: null,
      },
    ]);
    await h.service.approveChangeRequestAtStop("cr-1", operatorPayload as never, null);
    return h.module.get(InvoicesService) as unknown as { reconcileOrderDraftInvoice: jest.Mock };
  };

  it("nothing invoiced yet: a mirror the door made short is rebuilt (shortDraftIsPartial unset)", async () => {
    const invoices = await run(0);
    expect(invoices.reconcileOrderDraftInvoice).toHaveBeenCalledWith("ord-1", {
      basis: "order",
      shortDraftIsPartial: undefined, // W-2667: hand-split drafts stay as they are
      owed: true, // W-2846
      paidDeposit: true, // W-3647
      unbilled: 0, // W-3086
    });
  });

  it("a partly invoiced order keeps its lone partial DRAFT a partial (shortDraftIsPartial true)", async () => {
    const invoices = await run(1);
    expect(invoices.reconcileOrderDraftInvoice).toHaveBeenCalledWith("ord-1", {
      basis: "order",
      shortDraftIsPartial: true,
      owed: true, // W-2846
      paidDeposit: true, // W-3647
      unbilled: 0,
    });
  });
});
