/**
 * W-1473 U1: what a credit's use lines say after the real writers ran, against real Postgres (`npm run local:test:db`).
 * Fixture: invoices/testing/kept-credit-db-fixture.ts (a $150 cash receipt keeps $50 as an advance). Throwaway
 * `qa-w1899-*` test tenants only, removed in afterAll. Dummy data.
 */
import { randomUUID } from "crypto";
import { Logger } from "@nestjs/common";
import { TEST_RECORDER } from "../common/testing/test-recorder";
import { TILL_ADMIN } from "../testing/till-user";
import { TenantContextService } from "../tenant/tenant-context.service";
import { PrismaService } from "../prisma/prisma.service";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { _resetLockPoolForTests } from "../common/db-locks";
import { recordRefund } from "../refunds/refund-writer";
import {
  buildInvoicesService,
  cleanupTenant,
  n,
  seedKeptCredit,
} from "../invoices/testing/kept-credit-db-fixture";
// After the fixture: it loads InvoicesService first, and the Nest DI tokens resolve only in that order.
import { CreditNotesService } from "../credit-notes/credit-notes.service";
import { InvoicesService } from "../invoices/invoices.service";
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

  it("advance: apply, payout and staff void each read right", async () => {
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

  // The memo legs use the real memo writers: insertCreditNoteInTx (mint), applyToInvoice (apply) and the real
  // InvoicesService.voidInvoice with the real CreditNotesService releasing the memo's use (the pattern of
  // credit-notes/credit-note-audit-rows.db.spec.ts). Every other collaborator is a no-op.
  describe("a credit memo", () => {
    let creditNotes: CreditNotesService;
    let realInvoices: InvoicesService;
    beforeAll(() => {
      const anyMethod = new Proxy(
        {},
        {
          get: (_t, prop) => (prop === "then" || typeof prop === "symbol" ? undefined : jest.fn()),
        },
      );
      creditNotes = new CreditNotesService(
        prisma,
        anyMethod as any,
        anyMethod as any,
        { syncInvoiceCommissionSafe: async () => undefined } as any,
        anyMethod as any,
      );
      realInvoices = Object.assign(Object.create(InvoicesService.prototype), {
        prisma,
        creditNotes,
        ledger: anyMethod,
        gateway: anyMethod,
        commissionEngine: anyMethod,
        sellingRestrictions: anyMethod,
        logger: new Logger("w1473-invoices"),
      });
    });

    /** A $50 memo minted and $25 of it applied to the seed's SENT $50 invoice B. */
    const memoUsed = async (s: Seed) => {
      const note = (await s.asTenant(() =>
        prisma.tenantTransaction((tx) =>
          creditNotes.insertCreditNoteInTx(
            tx,
            {
              creditNoteNumber: `CN-W1473-${randomUUID().slice(0, 8)}`,
              customerId: s.customer.id,
              invoiceId: null,
              amount: 50,
              expiresAt: null,
            },
            [],
            s.tenantId,
            null,
            [],
          ),
        ),
      )) as { id: string };
      await s.asTenant(() => creditNotes.applyToInvoice(note.id, s.invB.id, TEST_RECORDER, 25));
      return note.id;
    };

    it("apply: one LIVE $25 line on the memo, and the advance's list stays empty", async () => {
      const s = await seed("memo");
      const noteId = await memoUsed(s);
      const read = await linesOf(s, { creditNoteIds: [noteId], advanceIds: [s.advance!.id] });
      expect(read(noteId).lines).toEqual([
        expect.objectContaining({
          invoiceNumber: s.invB.invoiceNumber,
          amount: 25,
          status: "LIVE",
        }),
      ]);
      expect(read(s.advance!.id).lines).toEqual([]);
    }, 120_000);

    it("invoice void: the use row goes with the invoice and nothing reads it", async () => {
      const s = await seed("memovoid");
      const noteId = await memoUsed(s);
      await s.asTenant(() => realInvoices.voidInvoice(s.invB.id, TILL_ADMIN as any));
      const read = await linesOf(s, { creditNoteIds: [noteId] });
      expect(read(noteId).lines).toEqual([]);
      expect(await prisma.invoicePayment.count({ where: { creditNoteId: noteId } })).toBe(0);
    }, 120_000);

    it("payout: $10 paid out of the memo is a refund line, never a use line", async () => {
      const s = await seed("memopay");
      const noteId = await memoUsed(s);
      await s.asTenant(() =>
        recordRefund(prisma, {
          tenantId: s.tenantId,
          customerId: s.customer.id,
          sourceKind: "CREDIT_NOTE",
          sourceId: noteId,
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
      const read = await linesOf(s, { creditNoteIds: [noteId] });
      expect(read(noteId).lines).toHaveLength(1);
      expect(read(noteId).lines[0]).toMatchObject({ amount: 25, status: "LIVE" });
    }, 120_000);
  });
});
