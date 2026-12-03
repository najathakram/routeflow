/**
 * B1613 (W-1473 C5 follow-up, behaviour-neutral). Pins of TODAY's values come first (V*), then the shape (S*):
 *  S1 one live-use predicate (ADVANCE, not VOID) and one reversed where, both in advance-balance-write.ts;
 *  S2 available-credit.ts and check-bounce.ts read those, never their own copies;
 *  S3 isFrozenByBouncedCheck compares the Prisma CheckStatus enum, not a string literal (L-072);
 *  S4 the buyer paths make no frozen-candidate read (the field is staff-only and stripped anyway).
 */
import * as fs from "fs";
import * as path from "path";
import { toBuyerStatement } from "../buyer/buyer-statement-view";
import { createMockPrisma } from "../testing/prisma-mock";
import * as abw from "./advance-balance-write";
import { loadAvailableCredit } from "./available-credit";
import { buildOperatorStatement } from "./customer-statement";

const NOW = new Date("2026-11-30T12:00:00.000Z");
const CUSTOMER = "cust-1";

type Adv = {
  id: string;
  customerId: string;
  amount: number;
  balance: number;
  reference: string | null;
  sourcePaymentId: string | null;
  receivedAt: Date;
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
});
const ADVANCES = [
  adv("live", 40, 40, null, null),
  adv("bounced", 300, 0, "CHK 2001:REVERSED", "p-bounced"),
  adv("run", 60, 0, "RUN:r1:STOP:s1:REVERSED", "p-run"),
];
const PAYMENTS = [
  { id: "p-bounced", status: "VOID", checkStatus: "BOUNCED", paymentGroupId: null },
  { id: "p-run", status: "PAID", checkStatus: null, paymentGroupId: null },
];
const USES = [
  { advancePaymentId: "bounced", amount: 100, status: "VOID", method: "ADVANCE" },
  { advancePaymentId: "bounced", amount: 50, status: "PAID", method: "ADVANCE" },
];

/** Honours the where clauses the loader sends; records every advance read so S4 can see a candidate read. */
function db() {
  const advanceReads: any[] = [];
  const t = {
    advanceReads,
    creditNote: { findMany: jest.fn(async () => []) },
    advancePayment: {
      findMany: jest.fn(async (args: any) => {
        const w = args?.where ?? {};
        advanceReads.push(w);
        return ADVANCES.filter((a) => a.customerId === w.customerId)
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
        if (w.advancePaymentId?.in)
          return USES.filter(
            (u) =>
              w.advancePaymentId.in.includes(u.advancePaymentId) &&
              u.method === w.method &&
              u.status !== w.status?.not,
          );
        if (w.paymentGroupId) return [];
        return [];
      }),
      findFirst: jest.fn(
        async (args: any) => PAYMENTS.find((p) => p.id === args?.where?.id) ?? null,
      ),
    },
  };
  return t;
}
const isCandidateRead = (w: any) => w?.sourcePaymentId !== undefined || w?.reference !== undefined;

function arrange() {
  const prisma: any = createMockPrisma();
  const t = db();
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
  return { prisma, t };
}

const src = (rel: string) =>
  fs
    .readFileSync(path.join(__dirname, rel), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|\s)\/\/.*$/gm, "$1");

describe("B1613 pins: today's values stay", () => {
  beforeEach(() => {
    jest.useFakeTimers({ now: NOW, doNotFake: ["nextTick", "setImmediate", "queueMicrotask"] });
  });
  afterEach(() => jest.useRealTimers());

  it("V1 the staff route (includeExposure) carries frozen 250 beside a total of 40", async () => {
    const { prisma } = arrange();
    const op: any = await buildOperatorStatement(prisma, CUSTOMER, { includeExposure: true });
    expect([op.frozenByBouncedCheck, op.creditTotal, op.advancesPrepaid]).toEqual([250, 40, 40]);
  });

  it("V2 the buyer route never carries the field; its total is 40", async () => {
    const { prisma } = arrange();
    const view: any = toBuyerStatement(await buildOperatorStatement(prisma, CUSTOMER));
    expect(view).not.toHaveProperty("frozenByBouncedCheck");
    expect(view.availableCredit).toBe(40);
  });

  it("V3 loadAvailableCredit by default derives frozen 250 (300 less the live 50 use)", async () => {
    const c = await loadAvailableCredit(db() as any, CUSTOMER, NOW);
    expect([c.frozenByBouncedCheck, c.total]).toEqual([250, 40]);
  });
});

describe("B1613 shape", () => {
  beforeEach(() => {
    jest.useFakeTimers({ now: NOW, doNotFake: ["nextTick", "setImmediate", "queueMicrotask"] });
  });
  afterEach(() => jest.useRealTimers());

  it("S1 one live-use predicate and one reversed where, next to isReversedAdvance", () => {
    expect((abw as any).LIVE_ADVANCE_USE_WHERE).toEqual({
      method: "ADVANCE",
      status: { not: "VOID" },
    });
    expect((abw as any).REVERSED_ADVANCE_WHERE).toEqual({ reference: { endsWith: ":REVERSED" } });
  });

  it("S2 available-credit.ts and check-bounce.ts read the shared predicates, never their own", () => {
    for (const file of ["available-credit.ts", "../invoices/check-bounce.ts"]) {
      const s = src(file);
      expect(s).toMatch(/\bLIVE_ADVANCE_USE_WHERE\b/);
      expect(s).not.toMatch(/method:\s*"ADVANCE"/);
      expect(s).not.toMatch(/endsWith/);
    }
    expect(src("available-credit.ts")).toMatch(/\bREVERSED_ADVANCE_WHERE\b/);
    expect(src("available-credit.ts")).toMatch(/\bisReversedAdvance\b/);
  });

  it("S3 isFrozenByBouncedCheck compares CheckStatus.BOUNCED, not a string literal", () => {
    const s = src("advance-balance-write.ts");
    expect(s).toMatch(/CheckStatus\.BOUNCED/);
    expect(s).not.toMatch(/"BOUNCED"/);
  });

  it("S4 the buyer route makes no frozen-candidate read", async () => {
    const { prisma, t } = arrange();
    await buildOperatorStatement(prisma, CUSTOMER);
    expect(t.advanceReads.filter(isCandidateRead)).toEqual([]);
  });

  it("S4 loadAvailableCredit({ frozen: false }) makes no candidate read and reports 0", async () => {
    const t = db();
    const c = await loadAvailableCredit(t as any, CUSTOMER, NOW, { frozen: false });
    expect(t.advanceReads.filter(isCandidateRead)).toEqual([]);
    expect([c.frozenByBouncedCheck, c.total]).toEqual([0, 40]);
  });

  it("S4 the buyer's own statements ask for no frozen read", () => {
    const mine = src("customer-statement.ts");
    const myBody = mine.slice(
      mine.indexOf("export async function buildMyStatement"),
      mine.indexOf("export async function buildOperatorStatement"),
    );
    expect(myBody).toMatch(/loadAvailableCredit\(.*\{\s*frozen:\s*false\s*\}\)/);
    expect(src("../buyer/statement.service.ts")).toMatch(
      /loadAvailableCredit\(.*\{\s*frozen:\s*false\s*\}\)/,
    );
  });
});
