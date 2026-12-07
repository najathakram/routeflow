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
  const orders = {
    featureConfig: { getEffectiveMode: async () => (opts.led === false ? "off" : "on") },
    prisma: {
      getTenantId: () => "t1",
      forTenant: () => ({
        order: { findFirst: jest.fn(async () => order) },
        invoice: { findMany: jest.fn(async () => opts.own ?? []) },
        auditLog: { count: jest.fn(async () => (opts.origin === "unmarked" ? 0 : 1)) },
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
    expect(o.createSale.mock.calls[0][2]).toEqual({ invoiceFirstDraft: true });
    expect(withAdvisoryLock).toHaveBeenCalledWith(
      expect.objectContaining({ family: "invoice-first-sale", key: "t1:k1", mode: "wait" }),
      expect.any(Function),
    );
  });

  it("no key: no lock (nothing to replay)", async () => {
    const o = fake();
    await draftInvoiceFirstSale(
      o as never,
      dto({ asDraft: true, idempotencyKey: undefined }),
      user,
    );
    expect(withAdvisoryLock).not.toHaveBeenCalled();
    expect(o.createSale).toHaveBeenCalledTimes(1);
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
    );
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
    const termsOf = (o: ReturnType<typeof fake>) =>
      (o.invoicesService.createInvoiceFromOrder.mock.calls[0] as unknown[] | undefined)?.[2];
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

  it("an unknown key is a 404 and a business that is not invoice-led is a 400, before anything runs", async () => {
    await expect(
      finalizeInvoiceFirstSale(fake({ status: "NONE" }) as never, user, "k1"),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      finalizeInvoiceFirstSale(fake({ led: false }) as never, user, "k1"),
    ).rejects.toMatchObject({ status: 400, response: { code: "FEATURE_MODE" } });
    expect(calls).toEqual([]);
  });
});
