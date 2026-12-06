jest.mock("../common/db-locks", () => ({
  ...jest.requireActual("../common/db-locks"),
  withAdvisoryLock: jest.fn(async (_o: unknown, fn: () => Promise<unknown>) => ({
    acquired: true,
    value: await fn(),
  })),
}));
jest.mock("./delivered-stamp", () => ({
  ...jest.requireActual("./delivered-stamp"),
  markSaleDelivered: jest.fn(async () => undefined),
}));

import { withAdvisoryLock } from "../common/db-locks";
import { markSaleDelivered } from "./delivered-stamp";
import { draftInvoiceFirstSale, finalizeInvoiceFirstSale } from "./invoice-first-sale";

/**
 * IF-1S.7 7a: the call order and the lock of the invoice-first sale, with no database. The real behaviour (one order, one
 * invoice, stock only at finalize, resume) is invoice-first-sale.db.spec.ts.
 */
const user = { sub: "u1", role: "OPERATOR", tenantId: "t1" } as never;
const calls: string[] = [];

function fake(opts: { led?: boolean; status?: string; invoiceStatus?: string } = {}) {
  const order = opts.status === "NONE" ? null : { id: "o1", status: opts.status ?? "DRAFT" };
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
        invoice: { findMany: jest.fn(async () => []) },
      }),
    },
    createSale: jest.fn(async (dto: unknown) => {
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

  it("invoice-led + asDraft: createSale as a draft (never delivered or sent), under the keyed lock", async () => {
    const o = fake();
    await draftInvoiceFirstSale(
      o as never,
      dto({ asDraft: true, deliveredOn: "2026-01-01" }),
      user,
    );
    expect(o.createSale.mock.calls[0][0]).toMatchObject({
      asDraft: true,
      deliveredNow: false,
      send: false,
      deliveredOn: undefined,
    });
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
