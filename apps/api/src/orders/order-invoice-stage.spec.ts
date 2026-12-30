/**
 * Fold 4: the order read stamps each invoice with the server's default PDF stage (`pdfVariant`), so the
 * web can ask for a confirm before "Unmark shipped" turns a FINAL invoice back into a draft. Same
 * predicate as the invoice detail (`resolveInvoiceVariant`); nothing is derived in a client.
 */
import { FulfillPath, InvoiceStatus, OrderStatus } from "@prisma/client";
import { attachInvoiceStages } from "./order-invoice-stage";

type Inv = {
  id: string;
  status: InvoiceStatus;
  deliveryBatchId: string | null;
  pdfVariant?: string;
};
const invoices = (): Inv[] => [
  { id: "i1", status: InvoiceStatus.DRAFT, deliveryBatchId: null },
  { id: "i2", status: InvoiceStatus.SENT, deliveryBatchId: null },
  { id: "i3", status: InvoiceStatus.VOID, deliveryBatchId: null },
];

const history = (row: object | null) => ({ auditLog: { findFirst: async () => row } });
const never = history(null); // no invoice was issued before
const cfg = (mode: string) => ({ getEffectiveMode: jest.fn().mockResolvedValue(mode) });
const order = (over: { invoices?: Inv[] | undefined } = { invoices: invoices() }) => ({
  id: "ord-1",
  tenantId: "t1",
  status: OrderStatus.OUT_FOR_DELIVERY,
  fulfillPath: FulfillPath.SHIP,
  shippedAt: new Date("2026-06-20T00:00:00.000Z"),
  invoices: invoices(),
  ...over,
});

describe("attachInvoiceStages", () => {
  it("a shipped SHIP order of a shipping business: its draft shipment invoice and its issued invoice are final", async () => {
    const o = order();
    await attachInvoiceStages(cfg("ship"), o, never);
    expect((o.invoices ?? []).map((i) => i.pdfVariant)).toEqual(["final", "final", "final"]);
  });

  it("unchanged: an unset-mode business keeps the draft a draft (issued stays final)", async () => {
    const o = order();
    await attachInvoiceStages(cfg("unset"), o, never);
    expect((o.invoices ?? []).map((i) => i.pdfVariant)).toEqual(["draft", "final", "final"]);
  });

  it("W-3620: a draft that was issued before and came back is final: it may go out again", async () => {
    const o = order();
    await attachInvoiceStages(cfg("unset"), o, history({ id: "h1" }));
    expect((o.invoices ?? []).map((i) => i.pdfVariant)).toEqual(["final", "final", "final"]);
  });

  it("an order with no invoices is untouched", async () => {
    const o = order({ invoices: undefined });
    await expect(attachInvoiceStages(cfg("ship"), o, never)).resolves.toBeUndefined();
  });
});
