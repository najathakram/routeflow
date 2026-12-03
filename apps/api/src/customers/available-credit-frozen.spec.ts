/**
 * W-1473 C5 (ruling B, panel veto): "Frozen: check returned" is ONE staff-only figure, `frozenByBouncedCheck`.
 *  - It is the original amount of each reversed advance that `isFrozenByBouncedCheck` accepts (data only, never the
 *    note), summed with roundMoney in the buckets module.
 *  - It is NOT a spendable bucket: it is outside `total`, and notes + fromOverpayment + prepaid === total holds.
 *  - A run reversal (RUN:...:REVERSED) and a plain reversal with no BOUNCED row in its group are 0.
 *  - The buyer wire never carries it.
 */
import { toBuyerStatement } from "../buyer/buyer-statement-view";
import { createMockPrisma } from "../testing/prisma-mock";
import { loadAvailableCredit, sumAvailableCredit } from "./available-credit";
import { buildOperatorStatement } from "./customer-statement";

const NOW = new Date("2026-11-30T12:00:00.000Z");
const CUSTOMER = "cust-1";
const cents = (n: number) => Math.round(n * 100);

type Adv = {
  id: string;
  customerId: string;
  amount: number;
  balance: number;
  reference: string | null;
  sourcePaymentId: string | null;
  receivedAt: Date;
  method: string;
};
type Pay = {
  id: string;
  status: string;
  checkStatus: string | null;
  paymentGroupId: string | null;
};

const adv = (
  id: string,
  amount: number,
  balance: number,
  reference: string | null,
  src: string | null,
): Adv => ({
  id,
  customerId: CUSTOMER,
  amount,
  balance,
  reference,
  sourcePaymentId: src,
  receivedAt: new Date("2026-11-20T00:00:00.000Z"),
  method: "CHECK",
});

const LIVE = adv("live", 40, 40, null, null);
const BOUNCED = adv("bounced", 300, 0, "CHK 2001:REVERSED", "p-bounced");
const RUN = adv("run", 60, 0, "RUN:r1:STOP:s1:REVERSED", "p-run");
const PLAIN = adv("plain", 75, 0, "CHK 3001:REVERSED", "p-plain");
const PAYMENTS: Pay[] = [
  { id: "p-bounced", status: "VOID", checkStatus: "BOUNCED", paymentGroupId: null },
  { id: "p-run", status: "PAID", checkStatus: null, paymentGroupId: null },
  { id: "p-plain", status: "PAID", checkStatus: "CLEARED", paymentGroupId: "g3" },
  { id: "p-sib", status: "PAID", checkStatus: "DEPOSITED", paymentGroupId: "g3" },
];

/** A tenant client that honours the where clauses the loader sends (balance gt, reference endsWith, id in, group). */
function db(advances: Adv[]) {
  return {
    creditNote: { findMany: jest.fn(async () => []) },
    advancePayment: {
      findMany: jest.fn(async (args: any) => {
        const w = args?.where ?? {};
        return advances
          .filter((a) => a.customerId === w.customerId)
          .filter((a) => w.balance?.gt === undefined || a.balance > w.balance.gt)
          .filter(
            (a) => !w.reference?.endsWith || (a.reference ?? "").endsWith(w.reference.endsWith),
          )
          .filter((a) => !w.sourcePaymentId || a.sourcePaymentId !== null);
      }),
    },
    invoicePayment: {
      findMany: jest.fn(async (args: any) => {
        const w = args?.where ?? {};
        if (w.id?.in) return PAYMENTS.filter((p) => w.id.in.includes(p.id));
        if (w.paymentGroupId) return PAYMENTS.filter((p) => p.paymentGroupId === w.paymentGroupId);
        return [];
      }),
      findFirst: jest.fn(
        async (args: any) => PAYMENTS.find((p) => p.id === args?.where?.id) ?? null,
      ),
    },
  };
}

describe("W-1473 C5 frozenByBouncedCheck (sumAvailableCredit)", () => {
  it("a frozen amount is reported apart and never enters total or a bucket", () => {
    const base = sumAvailableCredit({ notes: [], advances: [LIVE], now: NOW });
    const c = sumAvailableCredit({
      notes: [],
      advances: [LIVE],
      frozen: [{ amount: 300.005 }],
      now: NOW,
    });
    expect(c.frozenByBouncedCheck).toBe(300.01);
    expect(c.total).toBe(base.total);
    expect(cents(c.notes) + cents(c.advancesFromOverpayment) + cents(c.advancesPrepaid)).toBe(
      cents(c.total),
    );
    expect(base.frozenByBouncedCheck).toBe(0);
  });
});

describe("W-1473 C5 frozenByBouncedCheck (loadAvailableCredit, data only)", () => {
  it("F-B: a bounced-check advance gives frozen = its amount; the total is unchanged", async () => {
    const c = await loadAvailableCredit(db([LIVE, BOUNCED]) as any, CUSTOMER, NOW);
    expect(c.frozenByBouncedCheck).toBe(300);
    expect([c.total, c.advancesPrepaid, c.advancesFromOverpayment]).toEqual([40, 40, 0]);
  });

  it("F-R: a RUN: reversal gives frozen = 0", async () => {
    const c = await loadAvailableCredit(db([LIVE, RUN]) as any, CUSTOMER, NOW);
    expect(c.frozenByBouncedCheck).toBe(0);
    expect(c.total).toBe(40);
  });

  it("F-P: a plain reversal with no BOUNCED row in its group gives frozen = 0", async () => {
    const c = await loadAvailableCredit(db([LIVE, PLAIN]) as any, CUSTOMER, NOW);
    expect(c.frozenByBouncedCheck).toBe(0);
  });

  it("all three together: only the bounced one counts", async () => {
    const c = await loadAvailableCredit(db([LIVE, BOUNCED, RUN, PLAIN]) as any, CUSTOMER, NOW);
    expect(c.frozenByBouncedCheck).toBe(300);
    expect(c.total).toBe(40);
  });
});

describe("W-1473 C5 frozenByBouncedCheck on the wire", () => {
  beforeEach(() => {
    jest.useFakeTimers({ now: NOW, doNotFake: ["nextTick", "setImmediate", "queueMicrotask"] });
  });
  afterEach(() => jest.useRealTimers());

  function arrange() {
    const prisma: any = createMockPrisma();
    const t = db([LIVE, BOUNCED, RUN]);
    const tenantDb: any = {
      ...prisma.forTenant(),
      creditNote: t.creditNote,
      advancePayment: t.advancePayment,
      invoicePayment: new Proxy(t.invoicePayment as any, {
        get: (o, k) => (k in o ? o[k] : (prisma.invoicePayment as any)[k]),
      }),
    };
    prisma.forTenant = jest.fn().mockReturnValue(tenantDb);
    prisma.customer.findFirst.mockResolvedValue({ id: CUSTOMER, businessName: "Acme Corp" });
    prisma.invoice.findMany.mockResolvedValue([]);
    prisma.invoice.aggregate.mockResolvedValue({ _sum: {} });
    prisma.invoicePayment.findMany.mockResolvedValue([]);
    prisma.invoicePayment.aggregate.mockResolvedValue({ _sum: {} });
    prisma.order.findMany.mockResolvedValue([]);
    prisma.tenantConfig.findUnique.mockResolvedValue({ timezone: null });
    return prisma;
  }

  it("the staff statement carries frozenByBouncedCheck beside an unchanged creditTotal", async () => {
    const op: any = await buildOperatorStatement(arrange(), CUSTOMER);
    expect(op.frozenByBouncedCheck).toBe(300);
    expect(op.creditTotal).toBe(40);
  });

  it("the buyer view strips it", async () => {
    const op: any = await buildOperatorStatement(arrange(), CUSTOMER);
    const view: any = toBuyerStatement(op);
    expect(view).not.toHaveProperty("frozenByBouncedCheck");
    expect(view.availableCredit).toBe(40);
  });
});
