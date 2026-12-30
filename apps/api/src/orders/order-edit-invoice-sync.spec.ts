import { syncInvoicesAfterEdit, withEditNotices } from "./order-edit-invoice-sync";

/**
 * B1659 A-10 (decision, post-commit race): a post-delivery edit whose in-place restatement returns null on an order
 * that HAS a live invoice is never silent. It returns the typed `invoiceOutOfStep` marker and logs ERROR once; it never
 * throws (the edit already committed).
 */
function deps(resync: unknown, live: { id: string } | null) {
  const invoices = {
    resyncOrderInvoicesForEdit: jest.fn().mockResolvedValue(resync),
    reconcileOrderDraftInvoice: jest.fn(),
    followPartialPrices: jest.fn().mockResolvedValue({ issuedPartialsUnchanged: [] }),
  };
  const logger = { error: jest.fn() };
  const db = {
    invoice: {
      findFirst: jest.fn().mockResolvedValue(live),
      findMany: jest.fn().mockResolvedValue(live ? [live] : []),
    },
  };
  return { invoices, logger, db };
}
const postDelivery = { postDeliveryEdit: true, skipInPlaceResync: false };

describe("syncInvoicesAfterEdit: a null resync on a post-delivery edit is reported (B1659 A-10)", () => {
  it("returns invoiceOutOfStep with the invoice id and reason, and logs ERROR once", async () => {
    const d = deps(null, { id: "inv-1" });
    const res = await syncInvoicesAfterEdit(
      d.invoices as never,
      "ord-1",
      postDelivery,
      "u-1",
      true,
      {
        db: d.db,
        logger: d.logger,
      },
    );
    expect(res.invoiceOutOfStep).toEqual({ invoiceId: "inv-1", reason: "RESYNC_BAILED" });
    expect(d.logger.error).toHaveBeenCalledTimes(1);
    expect(d.logger.error.mock.calls[0][0]).toContain("inv-1");
    // the edit response carries it beside the order
    expect(withEditNotices({ id: "ord-1" }, res)).toEqual({
      id: "ord-1",
      invoiceOutOfStep: { invoiceId: "inv-1", reason: "RESYNC_BAILED" },
    });
  });

  it("no live invoice: nothing to update, no marker, no log (guard)", async () => {
    const d = deps(null, null);
    const res = await syncInvoicesAfterEdit(
      d.invoices as never,
      "ord-1",
      postDelivery,
      null,
      false,
      {
        db: d.db,
        logger: d.logger,
      },
    );
    expect(res.invoiceOutOfStep).toBeUndefined();
    expect(d.logger.error).not.toHaveBeenCalled();
  });

  it("a rebuilt restatement: no marker (guard)", async () => {
    const d = deps([{ id: "inv-1" }], { id: "inv-1" });
    const res = await syncInvoicesAfterEdit(
      d.invoices as never,
      "ord-1",
      postDelivery,
      null,
      true,
      {
        db: d.db,
        logger: d.logger,
      },
    );
    expect(res).toEqual({ issuedPartialsUnchanged: [] });
    expect(withEditNotices({ id: "ord-1" }, res)).toEqual({ id: "ord-1" });
    expect(d.logger.error).not.toHaveBeenCalled();
  });

  it("a part-in-step order (skip true) is not a bail: no marker (guard)", async () => {
    const d = deps(null, { id: "inv-1" });
    const res = await syncInvoicesAfterEdit(
      d.invoices as never,
      "ord-1",
      { postDeliveryEdit: true, skipInPlaceResync: true },
      null,
      false,
      { db: d.db, logger: d.logger },
    );
    expect(res.invoiceOutOfStep).toBeUndefined();
    expect(d.invoices.resyncOrderInvoicesForEdit).not.toHaveBeenCalled();
  });
});

describe("W-3591: shipping saved on a part-billed order", () => {
  const bill = { id: "inv-1", shippingFee: 0, total: 56, payments: [] };
  const li = { id: "a", qty: 10, invoicedQty: 6 };
  const order = { shippingFee: 7, invoices: [bill], lineItems: [li] };
  it.each<[string, unknown, number, number]>([
    ["only the shipping moves: rebuilt with each line at what is billed", order, 63, 1],
    ["something else moves too: nothing is written", order, 83, 0],
    ["the read fails: the order stays saved", new Error("down"), 63, 0],
  ])("%s", async (_n, read, projectedTotal, writes) => {
    const d = deps([], null);
    const findUnique = jest.fn(async () => {
      if (read instanceof Error) throw read;
      return read;
    });
    const plan = jest.fn().mockResolvedValue([{ invoiceId: "inv-1", projectedTotal }]);
    const invoices = { ...d.invoices, projectEditedInvoiceTotals: plan };
    const res = await syncInvoicesAfterEdit(
      invoices as never,
      "ord-1",
      { postDeliveryEdit: true, skipInPlaceResync: true, feeSent: true },
      null,
      true,
      { db: { ...d.db, order: { findUnique } }, logger: d.logger },
    );
    const resync = d.invoices.resyncOrderInvoicesForEdit;
    expect(resync).toHaveBeenCalledTimes(writes);
    if (writes) expect(resync.mock.calls[0][7]).toEqual(new Map([["a", 6]]));
    expect(res.invoiceOutOfStep?.invoiceId).toBe(projectedTotal === 83 ? "inv-1" : undefined);
    expect(d.logger.error).toHaveBeenCalledTimes(read instanceof Error ? 1 : 0);
  });
});

/**
 * W-1763: an order edit that restates a SENT or PAID invoice says so in its response (`invoicesRestated`), so staff can
 * tell the customer and resend. Read from the rebuilt rows' non-persisted `restatedFrom` tag; stored numbers only.
 */
describe("W-1763: an edit that restates an issued invoice reports it", () => {
  const row = (over: Record<string, unknown>) => ({
    id: "inv-1",
    invoiceNumber: "INV-1",
    status: "SENT",
    total: 44.5,
    restatedFrom: { status: "SENT", total: 41.5 },
    ...over,
  });

  it("(a) a post-delivery resync of a SENT invoice 41.5 -> 44.5 returns invoicesRestated", async () => {
    const d = deps([row({})], { id: "inv-1" });
    const res = await syncInvoicesAfterEdit(
      d.invoices as never,
      "ord-1",
      postDelivery,
      null,
      false,
      {
        db: d.db,
        logger: d.logger,
      },
    );
    const restated = [
      {
        invoiceId: "inv-1",
        invoiceNumber: "INV-1",
        fromStatus: "SENT",
        toStatus: "SENT",
        totalBefore: 41.5,
        totalAfter: 44.5,
      },
    ];
    expect(res.invoicesRestated).toEqual(restated);
    expect(withEditNotices({ id: "ord-1" }, res)).toEqual({
      id: "ord-1",
      invoicesRestated: restated,
    });
  });

  it("(b) a PAID invoice that becomes PARTIAL reports toStatus PARTIAL", async () => {
    const d = deps([row({ status: "PARTIAL", restatedFrom: { status: "PAID", total: 41.5 } })], {
      id: "inv-1",
    });
    const res = await syncInvoicesAfterEdit(
      d.invoices as never,
      "ord-1",
      postDelivery,
      null,
      false,
    );
    expect(res.invoicesRestated).toEqual([
      {
        invoiceId: "inv-1",
        invoiceNumber: "INV-1",
        fromStatus: "PAID",
        toStatus: "PARTIAL",
        totalBefore: 41.5,
        totalAfter: 44.5,
      },
    ]);
  });

  it("(c) the in-tx restatement (restatedInTx + restatedRows) reports the same notice", async () => {
    const d = deps(null, null);
    const res = await syncInvoicesAfterEdit(
      d.invoices as never,
      "ord-1",
      {
        postDeliveryEdit: true,
        skipInPlaceResync: false,
        restatedInTx: true,
        restatedRows: [row({})],
      },
      null,
      false,
    );
    expect(d.invoices.resyncOrderInvoicesForEdit).not.toHaveBeenCalled();
    expect(res.invoicesRestated).toEqual([
      {
        invoiceId: "inv-1",
        invoiceNumber: "INV-1",
        fromStatus: "SENT",
        toStatus: "SENT",
        totalBefore: 41.5,
        totalAfter: 44.5,
      },
    ]);
  });

  it("(d) a row whose total and status did not change adds no field", async () => {
    const d = deps([row({ total: 41.5 })], { id: "inv-1" });
    const res = await syncInvoicesAfterEdit(
      d.invoices as never,
      "ord-1",
      postDelivery,
      null,
      false,
    );
    expect(res).toEqual({ issuedPartialsUnchanged: [] });
    expect(withEditNotices({ id: "ord-1" }, res)).toEqual({ id: "ord-1" });
  });

  it("(f) a status-only change (SENT -> OVERDUE, total unchanged) adds no field: the customer's total is the same", async () => {
    const d = deps([row({ status: "OVERDUE", total: 41.5 })], { id: "inv-1" });
    const res = await syncInvoicesAfterEdit(
      d.invoices as never,
      "ord-1",
      postDelivery,
      null,
      false,
    );
    expect(res.invoicesRestated).toBeUndefined();
    expect(withEditNotices({ id: "ord-1" }, res)).toEqual({ id: "ord-1" });
  });

  it("(e) a row with no restatedFrom tag (an open draft) adds no field", async () => {
    const d = deps([{ id: "inv-1", invoiceNumber: null, status: "DRAFT", total: 44.5 }], {
      id: "inv-1",
    });
    const res = await syncInvoicesAfterEdit(
      d.invoices as never,
      "ord-1",
      postDelivery,
      null,
      false,
    );
    expect(res.invoicesRestated).toBeUndefined();
  });
});

describe("W-3650: a restated invoice says it was emailed only with proof", () => {
  const row = (id: string, status = "SENT") => ({
    id,
    invoiceNumber: id,
    status,
    total: 20.75,
    restatedFrom: { status, total: 16.25 },
  });
  const run = async (staff: boolean, rows: unknown[], found: unknown[] | Error) => {
    const d = deps(rows, null);
    const $queryRaw = jest.fn(async () => {
      if (found instanceof Error) throw found;
      return found;
    });
    const report = { db: { ...d.db, $queryRaw }, logger: d.logger, tenantId: "t1" };
    const res = await syncInvoicesAfterEdit(
      d.invoices as never,
      "ord-1",
      postDelivery,
      "u-1",
      staff,
      report,
    );
    return {
      said: res.invoicesRestated?.map((r) => r.emailed),
      reads: $queryRaw.mock.calls.length,
    };
  };
  const at = (id: string, sentAt: string, hasRow: boolean) => ({
    id,
    sentAt: new Date(sentAt),
    hasRow,
  });

  it.each([
    ["never emailed", at("a", "2026-12-28", false), undefined],
    ["emailed, or only reminded", at("a", "2026-12-28", true), true],
    ["sent before emails were recorded", at("a", "2026-10-01", false), true],
  ])("%s", async (_n, found, said) => {
    expect(await run(true, [row("a")], [found])).toEqual({ said: [said], reads: 1 });
  });

  it("a failed read claims nothing and the save still answers", async () => {
    expect((await run(true, [row("a")], new Error("down"))).said).toEqual([undefined]);
  });

  it("a customer's own edit gets no new field and asks nothing", async () => {
    expect(await run(false, [row("a")], [at("a", "2026-12-28", true)])).toEqual({
      said: [undefined],
      reads: 0,
    });
  });
});
