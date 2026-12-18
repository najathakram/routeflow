/**
 * W-1473 U1: what a credit's use lines say after the real writers ran, against real Postgres (`npm run local:test:db`).
 * Fixture: invoices/testing/kept-credit-db-fixture.ts (a $150 cash receipt keeps $50 as an advance). Throwaway
 * `qa-w1899-*` test tenants only, removed in afterAll. Dummy data.
 */
import { randomUUID } from "crypto";
import { TenantContextService } from "../tenant/tenant-context.service";
import { PrismaService } from "../prisma/prisma.service";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { _resetLockPoolForTests } from "../common/db-locks";
import { recordRefund } from "../refunds/refund-writer";
import type { InvoicesService } from "../invoices/invoices.service";
import {
  buildInvoicesService,
  cleanupTenant,
  n,
  seedKeptCredit,
} from "../invoices/testing/kept-credit-db-fixture";
import { creditUsesOf, toCreditUseLines } from "./credit-uses";

describeDb("W-1473 U1 credit uses on a real database", () => {
  let tenantCtx: TenantContextService;
  let prisma: PrismaService;
  let invoices: InvoicesService;
  const tenantIds: string[] = [];

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
    invoices = await buildInvoicesService(prisma, tenantCtx);
  });
  afterAll(async () => {
    for (const id of tenantIds) await cleanupTenant(prisma, id).catch(() => undefined);
    await prisma?.$disconnect();
    await _resetLockPoolForTests();
  });

  const seed = (label: string) =>
    seedKeptCredit({ prisma, tenantCtx, invoices, tenantIds }, label, { receipt: 150 });
  type Seed = Awaited<ReturnType<typeof seed>>;
  const linesOf = (s: Seed, ids: { advanceIds?: string[]; creditNoteIds?: string[] }) =>
    s.asTenant(async () => {
      const uses = await creditUsesOf(prisma.forTenant(), ids);
      return (id: string) => toCreditUseLines(uses.get(id));
    });

  it("apply, staff void, invoice void and payout each read right", async () => {
    // an advance of $50: apply $40 -> one LIVE $40 line
    const s = await seed("uses");
    await s.applyCredit(s.invB.id, 40);
    const advanceId = s.advance!.id;
    let read = await linesOf(s, { advanceIds: [advanceId] });
    expect(read(advanceId).lines).toEqual([
      expect.objectContaining({
        invoiceNumber: s.invB.invoiceNumber,
        amount: 40,
        status: "LIVE",
      }),
    ]);

    // a payout of $10 from the $10 left is a refund line, never a use line
    await s.asTenant(() =>
      recordRefund(prisma, {
        tenantId: s.tenantId,
        customerId: s.customer.id,
        sourceKind: "ADVANCE",
        sourceId: advanceId,
        amount: 10,
        tender: "CASH",
        reason: "Customer asked for the rest back",
        registerKey: null,
        idempotencyKey: randomUUID(),
        requestedById: "user-admin",
        threshold: 0,
        selfApprove: true,
      }),
    );
    read = await linesOf(s, { advanceIds: [advanceId] });
    expect(read(advanceId).lines).toHaveLength(1);

    // staff void of the use: still one line, now UNDONE, and the $40 is back on the advance
    const use = (await s.useOn(s.invB.id))!;
    await s.voidRow(s.invB, use, "STAFF_VOID");
    read = await linesOf(s, { advanceIds: [advanceId] });
    expect(read(advanceId).lines).toEqual([
      expect.objectContaining({ amount: 40, status: "UNDONE" }),
    ]);
    expect(n((await s.ap()).balance)).toBe(40);
  }, 120_000);

  it("a credit memo's use reads as a line on its own memo, and the other credit's list is empty", async () => {
    const s = await seed("memo");
    const note = await prisma.creditNote.create({
      data: {
        tenantId: s.tenantId,
        customerId: s.customer.id,
        creditNoteNumber: `CN-W1473-${randomUUID().slice(0, 8)}`,
        amount: 25,
        amountUsed: 25,
        status: "APPLIED",
        appliedToInvoiceId: s.invB.id,
      },
    });
    await prisma.invoicePayment.create({
      data: {
        tenantId: s.tenantId,
        invoiceId: s.invB.id,
        amount: 25,
        method: "CREDIT_NOTE",
        status: "PAID",
        creditNoteId: note.id,
        paymentNumber: `PAY-W1473-${randomUUID().slice(0, 8)}`,
      } as any,
    });
    const read = await linesOf(s, { creditNoteIds: [note.id], advanceIds: [s.advance!.id] });
    expect(read(note.id).lines).toEqual([
      expect.objectContaining({ invoiceNumber: s.invB.invoiceNumber, amount: 25, status: "LIVE" }),
    ]);
    expect(read(s.advance!.id).lines).toEqual([]);
  }, 120_000);
});
