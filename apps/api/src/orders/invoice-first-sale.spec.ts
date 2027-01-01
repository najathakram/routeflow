jest.mock("../common/db-locks", () => ({
  ...jest.requireActual("../common/db-locks"),
  withAdvisoryLock: jest.fn(async (_o: unknown, fn: () => Promise<unknown>) => ({
    acquired: true,
    value: await fn(),
  })),
}));
jest.mock("../common/tenant-time-zone", () => ({ tenantTimeZone: jest.fn(async () => "UTC") }));
jest.mock("./delivered-stamp", () => ({
  ...jest.requireActual("./delivered-stamp"),
  markSaleDelivered: jest.fn(async () => undefined),
}));

import { ConflictException } from "@nestjs/common";
import { withAdvisoryLock } from "../common/db-locks";
import { tenantTimeZone } from "../common/tenant-time-zone";
import { markSaleDelivered } from "./delivered-stamp";
import { draftInvoiceFirstSale, finalizeInvoiceFirstSale } from "./invoice-first-sale";

/**
 * IF-1S.7 7a: the call order and the lock of the invoice-first sale, with no database. The real behaviour (one order, one
 * invoice, stock only at finalize, resume) is invoice-first-sale.db.spec.ts.
 */
const user = { sub: "u1", role: "OPERATOR", tenantId: "t1" } as never;
const calls: string[] = [];

/** What the stored rows say about how the order began: "marked" (default) = an invoice-first draft (create() wrote its marker row); "unmarked" = any other keyed order, even a DRAFT with an invoice. */
type Origin = "marked" | "unmarked";

function fake(
  opts: {
    led?: boolean;
    status?: string;
    invoiceStatus?: string;
    own?: Array<Record<string, unknown>>;
    orderDate?: Date;
    origin?: Origin;
    /** invoice id -> soldAt of its regulated SALE ledger row (W-1806: an invoice holding one is not restamped) */
    saleRows?: Record<string, Date>;
  } = {},
) {
  const order =
    opts.status === "NONE"
      ? null
      : { id: "o1", status: opts.status ?? "DRAFT", orderDate: opts.orderDate ?? null };
  const send = jest.fn(async (id: string) => {
    calls.push("send");
    return { id, status: "SENT" };
  });
  // honours the where's `status: { notIn }` like the database does: a dead row is dropped only by the query
  const invoiceFindMany = jest.fn(async (args?: { where?: { status?: { notIn?: string[] } } }) =>
    (opts.own ?? []).filter(
      (r) => !args?.where?.status?.notIn?.includes(String(r.status ?? "DRAFT")),
    ),
  );
  // honours the where like the database does: the SALE rows of the invoices asked about
  const ledgerFindMany = jest.fn(
    async (args?: { where?: { invoiceId?: { in?: string[] }; entryType?: string } }) =>
      Object.entries(opts.saleRows ?? {})
        .filter(
          ([id]) => args?.where?.invoiceId?.in?.includes(id) && args.where.entryType === "SALE",
        )
        .map(([invoiceId, soldAt]) => ({ invoiceId, soldAt })),
  );
  const orders = {
    invoiceFindMany,
    ledgerFindMany,
    featureConfig: { getEffectiveMode: async () => (opts.led === false ? "off" : "on") },
    prisma: {
      getTenantId: () => "t1",
      forTenant: () => ({
        order: { findFirst: jest.fn(async () => order) },
        invoice: { findMany: invoiceFindMany },
        regulatedSalesLedger: { findMany: ledgerFindMany },
        auditLog: {
          count: jest.fn(async () => (opts.origin === "unmarked" ? 0 : 1)),
          findMany: jest.fn(async () => []),
        },
      }),
    },
    createSale: jest.fn(async (dto: unknown, _user?: unknown, _sale?: unknown) => {
      calls.push("createSale");
      return { id: "inv-1", dto };
    }),
    changeStatus: jest.fn(async () => {
      calls.push("promote");
    }),
    invoicesService: {
      update: jest.fn(async (_id: string, _dto: unknown, _user?: unknown) => {
        calls.push("restamp");
      }),
      createInvoiceFromOrder: jest.fn(async () => {
        calls.push("invoice");
        return [{ id: "inv-1", status: opts.invoiceStatus ?? "DRAFT", createdAt: new Date(1) }];
      }),
      send,
    },
  };
  (markSaleDelivered as jest.Mock).mockImplementation(async () => void calls.push("deliver"));
  return orders;
}

beforeEach(() => {
  calls.length = 0;
  jest.clearAllMocks();
});

describe("draftInvoiceFirstSale", () => {
  const dto = (extra = {}) =>
    ({
      customerId: "c1",
      items: [],
      deliveredNow: true,
      send: true,
      idempotencyKey: "k1",
      ...extra,
    }) as never;

  it("invoice-led + asDraft: createSale as a draft (never sent), under the keyed lock; a delivery asked for is createSale's to refuse", async () => {
    const o = fake();
    await draftInvoiceFirstSale(
      o as never,
      dto({ asDraft: true, deliveredNow: true, deliveredOn: "2026-01-01" }),
      user,
    );
    // 7b fix 4: the draft is no longer made quietly "not delivered"; createSale answers asDraft + a delivery with its 400.
    expect(o.createSale.mock.calls[0][0]).toMatchObject({
      asDraft: true,
      deliveredNow: true,
      deliveredOn: "2026-01-01",
      send: false,
    });
    // 7b fix 1: the draft asks create() for its origin marker
    // W-1855: and says its invoice never prints "Order #N" (the business default notes or none)
    expect(o.createSale.mock.calls[0][2]).toEqual({ invoiceFirstDraft: true, invoiceNotes: null });
    expect(withAdvisoryLock).toHaveBeenCalledWith(
      expect.objectContaining({ family: "invoice-first-sale", key: "t1:k1", mode: "wait" }),
      expect.any(Function),
    );
  });

  it.each([
    ["typed", "Leave at the back door", {}, "Leave at the back door"],
    ["cleared", "", {}, ""],
    [
      "typed, with a repeating run's own",
      "x",
      { invoiceNotes: "From the template" },
      "From the template",
    ],
  ])("W-2627: a %s customer note reaches the draft", async (_case, notes, internal, stored) => {
    const o = fake();
    await draftInvoiceFirstSale(o as never, dto({ asDraft: true, notes }), user, internal);
    expect(o.createSale.mock.calls[0][2]).toMatchObject({ invoiceNotes: stored });
  });

  it("W-2627: asDraft without an Idempotency-Key is 400 and nothing is created (it could never be issued)", async () => {
    const o = fake();
    await expect(
      draftInvoiceFirstSale(o as never, dto({ asDraft: true, idempotencyKey: undefined }), user),
    ).rejects.toMatchObject({ status: 400 });
    expect(withAdvisoryLock).not.toHaveBeenCalled();
    expect(o.createSale).not.toHaveBeenCalled();
  });

  it("not invoice-led: asDraft is refused with 400 FEATURE_MODE, before anything is written (never a silent stock-moving sale)", async () => {
    const o = fake({ led: false });
    await expect(
      draftInvoiceFirstSale(o as never, dto({ asDraft: true }), user),
    ).rejects.toMatchObject({
      status: 400,
      response: {
        code: "FEATURE_MODE",
        key: "invoice_edit_moves_stock",
        mode: "off",
        allowed: ["on"],
      },
    });
    expect(o.createSale).not.toHaveBeenCalled();
    expect(withAdvisoryLock).not.toHaveBeenCalled();
  });
});

describe("finalizeInvoiceFirstSale", () => {
  it("promotes (carrying the ack, silent), delivers, invoices, then sends, all under the keyed lock", async () => {
    const o = fake();
    const ack = {
      warningHash: "h",
      restrictionOverrides: [{ lineKey: "l:1", reason: "Licensed buyer" }],
    };
    const sent: any = await finalizeInvoiceFirstSale(o as never, user, "k1", ack);
    expect(calls).toEqual(["promote", "deliver", "invoice", "send"]);
    expect(o.changeStatus).toHaveBeenCalledWith(
      "o1",
      expect.objectContaining({ status: "PENDING", ...ack }),
      user,
      { silent: true },
    );
    expect(sent.status).toBe("SENT");
    expect(withAdvisoryLock).toHaveBeenCalledWith(
      expect.objectContaining({ family: "invoice-first-sale", key: "t1:k1" }),
      expect.any(Function),
    );
  });

  it("delivers only from PENDING (the compare-and-set status), so a cancel that landed after the promote wins", async () => {
    await finalizeInvoiceFirstSale(fake() as never, user, "k1");
    expect(markSaleDelivered).toHaveBeenCalledWith(
      expect.anything(),
      "o1",
      expect.any(Date),
      "PENDING",
      undefined, // no page showed a revision
    );
  });

  it.each(["DRAFT", "PENDING", "DELIVERED"])(
    "W-2706: a %s order hands the revision the page showed to the send",
    async (status) => {
      const o = fake({ status });
      await finalizeInvoiceFirstSale(o as never, user, "k1", {}, { expectedRevision: 3 });
      expect((o.invoicesService.send as jest.Mock).mock.calls[0][1]).toEqual({
        expectedRevision: 3,
      });
    },
  );

  it("W-2706: a PENDING sale is delivered only at the order revision the page showed", async () => {
    await finalizeInvoiceFirstSale(
      fake({ status: "PENDING" }) as never,
      user,
      "k1",
      {},
      {
        expectedRevision: 3,
      },
    );
    expect((markSaleDelivered as jest.Mock).mock.calls[0].slice(3)).toEqual(["PENDING", 3]);
  });

  it("resumes: a PENDING order is not promoted again; a DELIVERED one is not delivered again; a sent invoice is not re-sent", async () => {
    const pending = fake({ status: "PENDING" });
    await finalizeInvoiceFirstSale(pending as never, user, "k1");
    expect(calls).toEqual(["deliver", "invoice", "send"]);

    calls.length = 0;
    const done = fake({ status: "DELIVERED", invoiceStatus: "SENT" });
    await finalizeInvoiceFirstSale(done as never, user, "k1");
    expect(calls).toEqual(["invoice"]);
    expect(done.changeStatus).not.toHaveBeenCalled();
  });

  describe("an invoice built at finalize (a sibling the first run left out)", () => {
    // the caller's TERMS only: the notes rule (invoiceNotes: null) is asserted on its own below (W-1855)
    const termsOf = (o: ReturnType<typeof fake>) => {
      const { invoiceNotes: _n, ...terms } =
        ((o.invoicesService.createInvoiceFromOrder.mock.calls[0] as unknown[] | undefined)?.[2] as
          Record<string, unknown> | undefined) ?? {};
      return Object.keys(terms).length ? terms : undefined;
    };
    it("W-1855: the invoice it builds never prints Order #N (invoiceNotes: null = the business default or none)", async () => {
      const o = fake({ own: [] });
      await finalizeInvoiceFirstSale(o as never, user, "k1");
      expect((o.invoicesService.createInvoiceFromOrder.mock.calls[0] as unknown[])[2]).toEqual(
        expect.objectContaining({ invoiceNotes: null }),
      );
    });
    afterEach(() => jest.useRealTimers());

    it("an undated draft: Net 15 is due 15 days after the tenant's today (its issue day) IN THE TENANT'S ZONE (21:00 in New York is already the next UTC day), with the draft's own T&C", async () => {
      jest.useFakeTimers({
        now: new Date("2026-12-07T02:00:00Z"), // 6 Dec 21:00 in New York, 7 Dec in UTC
        doNotFake: ["nextTick", "setImmediate", "setTimeout", "clearTimeout", "queueMicrotask"],
      });
      (tenantTimeZone as jest.Mock).mockResolvedValueOnce("America/New_York");
      const o = fake({
        own: [
          {
            status: "DRAFT",
            paymentTermsLabel: "Net 15",
            terms: "Draft T&C",
            dueDate: new Date("2026-12-01T00:00:00Z"), // counted from the day the draft was saved
            createdAt: new Date(1),
          },
        ],
      });
      await finalizeInvoiceFirstSale(o as never, user, "k1");
      expect(termsOf(o)).toEqual({
        terms: "Draft T&C",
        paymentTermsLabel: "Net 15",
        dueDate: "2026-12-21", // 6 Dec + 15; the UTC day would give 22 Dec
      });
    });

    it("a backdated draft counts Net 15 from its order date, the day createInvoiceFromOrder issues on (not the send day)", async () => {
      jest.useFakeTimers({
        now: new Date("2026-12-06T15:00:00Z"),
        doNotFake: ["nextTick", "setImmediate", "setTimeout", "clearTimeout", "queueMicrotask"],
      });
      const o = fake({
        orderDate: new Date("2026-11-20T00:00:00Z"),
        own: [{ status: "DRAFT", paymentTermsLabel: "Net 15", createdAt: new Date(1) }],
      });
      await finalizeInvoiceFirstSale(o as never, user, "k1");
      expect(termsOf(o)).toEqual({ paymentTermsLabel: "Net 15", dueDate: "2026-12-05" }); // 20 Nov + 15
    });

    it("a due date the clerk typed (no label) is kept as typed", async () => {
      jest.useFakeTimers({
        now: new Date("2026-12-06T15:00:00Z"), // before the typed date: one before the issue day moves to it
        doNotFake: ["nextTick", "setImmediate", "setTimeout", "clearTimeout", "queueMicrotask"],
      });
      const o = fake({
        own: [
          { status: "DRAFT", dueDate: new Date("2026-12-30T00:00:00Z"), createdAt: new Date(1) },
        ],
      });
      await finalizeInvoiceFirstSale(o as never, user, "k1");
      expect(termsOf(o)).toEqual({ dueDate: "2026-12-30" });
    });

    it("nothing stored yet: no terms are passed (the tenant default applies)", async () => {
      const o = fake();
      await finalizeInvoiceFirstSale(o as never, user, "k1");
      expect(termsOf(o)).toBeUndefined();
    });
  });

  describe("the draft's own invoices at finalize (W-1806: one clock, restamped before the send)", () => {
    const clockAt = (iso: string) =>
      jest.useFakeTimers({
        now: new Date(iso),
        doNotFake: ["nextTick", "setImmediate", "setTimeout", "clearTimeout", "queueMicrotask"],
      });
    const saved = new Date("2026-12-07T00:00:00Z"); // the day the draft was saved: its invoice was issued on it
    const draft = (extra: Record<string, unknown> = {}) => ({
      id: "inv-1",
      status: "DRAFT",
      issueDate: saved,
      dueDate: new Date("2026-12-22T00:00:00Z"), // Net 15 from the saved day
      paymentTermsLabel: "Net 15",
      createdAt: new Date(1),
      updatedAt: new Date("2026-12-07T10:00:00Z"),
      ...extra,
    });
    afterEach(() => jest.useRealTimers());

    it("saved on D, finalized on D+20, Net 15: issued D+20 and due D+35, restamped BEFORE the send", async () => {
      clockAt("2026-12-27T15:00:00Z");
      const o = fake({ own: [draft()] });
      await finalizeInvoiceFirstSale(o as never, user, "k1");
      expect(o.invoicesService.update).toHaveBeenCalledTimes(1);
      expect(o.invoicesService.update).toHaveBeenCalledWith(
        "inv-1",
        {
          issueDate: "2026-12-27",
          dueDate: "2027-01-11",
          expectedUpdatedAt: "2026-12-07T10:00:00.000Z",
        },
        user,
      );
      expect(calls).toEqual(["promote", "deliver", "restamp", "invoice", "send"]);
    });

    it("a backdated draft counts from its order date, whatever day it is finalized", async () => {
      clockAt("2026-12-07T15:00:00Z");
      const o = fake({
        orderDate: new Date("2026-11-20T00:00:00Z"),
        own: [draft({ issueDate: new Date("2026-12-01T00:00:00Z") })],
      });
      await finalizeInvoiceFirstSale(o as never, user, "k1");
      expect(o.invoicesService.update).toHaveBeenCalledWith(
        "inv-1",
        expect.objectContaining({ issueDate: "2026-11-20", dueDate: "2026-12-05" }),
        user,
      );
    });

    it("an invoice already on the right dates is not written again", async () => {
      clockAt("2026-12-07T15:00:00Z");
      const o = fake({ own: [draft()] });
      await finalizeInvoiceFirstSale(o as never, user, "k1");
      expect(o.invoicesService.update).not.toHaveBeenCalled();
    });

    it("a due date the clerk typed (no label) keeps its typed gap from the issue day (R-2514 item 2)", async () => {
      clockAt("2026-12-27T15:00:00Z");
      // typed due 8 days after the day the draft was saved: finalized 20 days later it must still be 8 days after the issue
      const o = fake({
        own: [draft({ paymentTermsLabel: null, dueDate: new Date("2026-12-15T00:00:00Z") })],
      });
      await finalizeInvoiceFirstSale(o as never, user, "k1");
      expect(o.invoicesService.update).toHaveBeenCalledWith(
        "inv-1",
        expect.objectContaining({ issueDate: "2026-12-27", dueDate: "2027-01-04" }),
        user,
      );
    });

    it.each(["Due on receipt", "Net 0", "NET 7"])(
      "R-2543: a label no rule reads (%p) with a stored due date keeps the typed gap at finalize, not Net 30 (2027-01-26)",
      async (label) => {
        clockAt("2026-12-27T15:00:00Z");
        const o = fake({
          own: [draft({ paymentTermsLabel: label, dueDate: new Date("2026-12-15T00:00:00Z") })], // 8 days after the saved day
        });
        await finalizeInvoiceFirstSale(o as never, user, "k1");
        expect(o.invoicesService.update).toHaveBeenCalledWith(
          "inv-1",
          expect.objectContaining({ issueDate: "2026-12-27", dueDate: "2027-01-04" }),
          user,
        );
      },
    );

    it("a typed deposit due date keeps its gap too (R-2513 minor 5)", async () => {
      clockAt("2026-12-27T15:00:00Z");
      const o = fake({
        own: [draft({ depositDueDate: new Date("2026-12-10T00:00:00Z") })], // 3 days after the saved day
      });
      await finalizeInvoiceFirstSale(o as never, user, "k1");
      expect(o.invoicesService.update).toHaveBeenCalledWith(
        "inv-1",
        expect.objectContaining({ depositDueDate: "2026-12-30" }),
        user,
      );
    });

    it("W-1806 item 1: a draft holding regulated SALE rows is not restamped (issue date == ledger soldAt); its non-regulated sibling is", async () => {
      clockAt("2026-12-27T15:00:00Z");
      const o = fake({
        own: [
          draft({ id: "reg", createdAt: new Date(1) }),
          draft({ id: "std", createdAt: new Date(2) }),
        ],
        saleRows: { reg: saved }, // the excise row was booked on the draft day (invoices.service.ts:1227)
      });
      await finalizeInvoiceFirstSale(o as never, user, "k1");
      const patches = new Map(
        (o.invoicesService.update as jest.Mock).mock.calls.map((c) => [c[0], c[1]]),
      );
      const issueDayOf = (id: string) => patches.get(id)?.issueDate ?? "2026-12-07"; // no patch: still the saved day
      expect(issueDayOf("reg")).toBe("2026-12-07"); // = the ledger's soldAt day
      expect(issueDayOf("std")).toBe("2026-12-27");
      expect([...patches.keys()]).toEqual(["std"]);
      expect(o.ledgerFindMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ invoiceId: { in: ["reg", "std"] }, entryType: "SALE" }),
        }),
      );
    });

    it("W-1806 item 4: a failure of the restamp carries the order (R-2513 minor 3)", async () => {
      clockAt("2026-12-27T15:00:00Z");
      const o = fake({ own: [draft()] });
      (o.invoicesService.update as jest.Mock).mockRejectedValueOnce(
        new ConflictException({ code: "INVOICE_CHANGED", message: "stale" }),
      );
      await expect(finalizeInvoiceFirstSale(o as never, user, "k1")).rejects.toMatchObject({
        status: 409,
        response: { code: "INVOICE_CHANGED", orderId: "o1" },
      });
      expect(o.invoicesService.createInvoiceFromOrder).not.toHaveBeenCalled();
    });

    it("a deposit due on the old issue day moves with it", async () => {
      clockAt("2026-12-27T15:00:00Z");
      const o = fake({ own: [draft({ depositDueDate: saved })] });
      await finalizeInvoiceFirstSale(o as never, user, "k1");
      expect(o.invoicesService.update).toHaveBeenCalledWith(
        "inv-1",
        expect.objectContaining({ depositDueDate: "2026-12-27" }),
        user,
      );
    });

    it("only a DRAFT is restamped: a sent invoice keeps the dates it went out with", async () => {
      clockAt("2026-12-27T15:00:00Z");
      const o = fake({ own: [draft({ status: "SENT" })], invoiceStatus: "SENT" });
      await finalizeInvoiceFirstSale(o as never, user, "k1");
      expect(o.invoicesService.update).not.toHaveBeenCalled();
    });

    it("a VOID or WRITTEN_OFF invoice is neither restamped nor the terms source (the query drops it)", async () => {
      clockAt("2026-12-27T15:00:00Z");
      const o = fake({
        own: [
          draft({
            id: "dead",
            status: "VOID",
            paymentTermsLabel: "Net 60",
            createdAt: new Date(1),
          }),
          draft({ id: "gone", status: "WRITTEN_OFF", paymentTermsLabel: "Net 7" }),
          draft({ id: "live", createdAt: new Date(2) }),
        ],
      });
      await finalizeInvoiceFirstSale(o as never, user, "k1");
      // the replay guard reads every row first (it must see an all-void sale); the terms read is the last call
      const reads = o.invoiceFindMany.mock.calls;
      const where = reads[reads.length - 1]?.[0]?.where;
      expect(where).toEqual({ orderId: "o1", status: { notIn: ["VOID", "WRITTEN_OFF"] } });
      expect((o.invoicesService.update as jest.Mock).mock.calls.map((c) => c[0])).toEqual(["live"]);
      expect((o.invoicesService.createInvoiceFromOrder.mock.calls[0] as unknown[])[2]).toEqual(
        expect.objectContaining({ paymentTermsLabel: "Net 15", dueDate: "2027-01-11" }),
      );
    });

    it("equal createdAt: the lower invoice NUMBER is the terms source, whatever the (random) ids say", async () => {
      clockAt("2026-12-27T15:00:00Z");
      const same = new Date(5);
      const o = fake({
        own: [
          draft({
            id: "a",
            invoiceNumber: "INV-9-R1",
            paymentTermsLabel: "Net 60",
            createdAt: same,
          }),
          draft({ id: "b", invoiceNumber: "INV-9", paymentTermsLabel: "Net 7", createdAt: same }),
        ],
      });
      await finalizeInvoiceFirstSale(o as never, user, "k1");
      expect((o.invoicesService.createInvoiceFromOrder.mock.calls[0] as unknown[])[2]).toEqual(
        expect.objectContaining({ paymentTermsLabel: "Net 7", dueDate: "2027-01-03" }),
      );
    });

    it("a cancelled draft is 409 COUNTER_SALE_VOIDED and nothing is written", async () => {
      const o = fake({ status: "CANCELLED", own: [draft()] });
      await expect(finalizeInvoiceFirstSale(o as never, user, "k1")).rejects.toMatchObject({
        status: 409,
        response: { code: "COUNTER_SALE_VOIDED" },
      });
      expect(calls).toEqual([]);
      expect(o.invoicesService.update).not.toHaveBeenCalled();
    });

    it("one clock: finalize reads the time once; the stamp, the invoice build and the issue day all use that instant even when the promote runs past midnight", async () => {
      // 23:59:59.9 in New York on 7 Dec (04:59:59.9Z on the 8th); the promote takes 200 ms, so a second read is already 8 Dec
      clockAt("2026-12-08T04:59:59.900Z");
      (tenantTimeZone as jest.Mock).mockResolvedValueOnce("America/New_York");
      const o = fake({ own: [draft({ issueDate: new Date("2026-12-01T00:00:00Z") })] });
      o.changeStatus.mockImplementation(async () => {
        calls.push("promote");
        jest.setSystemTime(new Date("2026-12-08T05:00:00.100Z"));
      });
      await finalizeInvoiceFirstSale(o as never, user, "k1");
      const t0 = new Date("2026-12-08T04:59:59.900Z");
      expect((markSaleDelivered as jest.Mock).mock.calls[0][2]).toEqual(t0);
      expect((o.invoicesService.createInvoiceFromOrder.mock.calls[0] as unknown[])[3]).toEqual(t0);
      expect(o.invoicesService.update).toHaveBeenCalledWith(
        "inv-1",
        expect.objectContaining({ issueDate: "2026-12-07", dueDate: "2026-12-22" }),
        user,
      );
    });
  });

  it.each(["PENDING", "DELIVERED", "DRAFT"])(
    "refuses a keyed %s order with no invoice-first-draft marker (a DRAFT with an invoice included): 409, and no promote, delivery, invoice or send",
    async (status) => {
      const o = fake({
        status,
        origin: "unmarked",
        own: [{ status: "DRAFT", createdAt: new Date(1) }],
      });
      await expect(finalizeInvoiceFirstSale(o as never, user, "k1")).rejects.toMatchObject({
        status: 409,
        response: { code: "COUNTER_SALE_KEY_CONFLICT" },
      });
      expect(calls).toEqual([]);
      expect(o.changeStatus).not.toHaveBeenCalled();
      expect(o.invoicesService.send).not.toHaveBeenCalled();
    },
  );

  it("reads the marker for THIS order only (action order.invoice-first-draft, entity Order, its id)", async () => {
    const find = jest.fn(async () => 1);
    const o = fake();
    const real = o.prisma.forTenant;
    o.prisma.forTenant = () => ({ ...real(), auditLog: { count: find } }) as never;
    await finalizeInvoiceFirstSale(o as never, user, "k1");
    expect(find).toHaveBeenCalledWith({
      where: { action: "order.invoice-first-draft", entityType: "Order", entityId: "o1" },
    });
  });

  it("an unknown key is a 404, before anything runs", async () => {
    await expect(
      finalizeInvoiceFirstSale(fake({ status: "NONE" }) as never, user, "k1"),
    ).rejects.toMatchObject({ status: 404 });
    expect(calls).toEqual([]);
  });

  it("a marked draft finalizes after the switch went off", async () => {
    // W-1805: delivered and sent once; an unmarked keyed order and a NEW draft stay refused
    const o = fake({ led: false });
    await expect(finalizeInvoiceFirstSale(o as never, user, "k1")).resolves.toMatchObject({
      status: "SENT",
    });
    expect(calls).toEqual(["promote", "deliver", "invoice", "send"]);

    calls.length = 0;
    const plain = fake({ led: false, status: "PENDING", origin: "unmarked" });
    await expect(finalizeInvoiceFirstSale(plain as never, user, "k1")).rejects.toMatchObject({
      status: 409,
      response: { code: "COUNTER_SALE_KEY_CONFLICT" },
    });
    await expect(
      draftInvoiceFirstSale(o as never, { asDraft: true, idempotencyKey: "k2" } as never, user),
    ).rejects.toMatchObject({ status: 400, response: { code: "FEATURE_MODE" } });
    expect(calls).toEqual([]);
  });
});
