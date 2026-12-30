/**
 * W-3664 part 1: a repeated press is recognised instead of emailed again. The real InvoicesService over a small in-memory
 * invoice and its `invoice.emailed` rows; the transport and the PDF are spies. What only SQL can show (whose email counts,
 * deliveries, a move) is in invoice-send-twice.db.spec.ts.
 */
jest.mock("./invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({ getOrGenerate: jest.fn() })),
}));
jest.mock("../auth/permissions/price-edit", () => ({
  priceEditAllowedFor: jest.fn().mockResolvedValue(true),
}));
jest.mock("../common/db-locks", () => ({
  ...jest.requireActual("../common/db-locks"),
  withAdvisoryLock: jest.fn(),
}));

import { Test } from "@nestjs/testing";
import { InvoiceStatus } from "@prisma/client";
import { RUN_UNFINALIZED_PREFIX } from "@routeflow/types";
import { RecurringInvoicesService } from "../recurring-invoices/recurring-invoices.service";
import { SellingRestrictionsService } from "../selling-restrictions/selling-restrictions.service";
import { NotificationsService } from "../notifications/notifications.service";
import { AuditService } from "../audit/audit.service";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { EntitlementsService } from "../billing/entitlements.service";
import { EntitlementAuthority } from "../billing/entitlement-authority.service";
import { RouteFlowGateway } from "../gateways/routeflow.gateway";
import { EmailService } from "../email/email.service";
import { SystemConfigService } from "../system-config/system-config.service";
import { RegulatedLedgerService } from "../regulated/regulated-ledger.service";
import { AuthorizationGuardService } from "../authorizations/authorization-guard.service";
import { CreditNotesService } from "../credit-notes/credit-notes.service";
import { MessagingService } from "../messaging/messaging.service";
import { StorageService } from "../storage/storage.service";
import { CommissionEngineService } from "../sales-agents/commission-engine.service";
import { NumberingService } from "../import/numbering.service";
import { createMockPrisma } from "../testing/prisma-mock";
import {
  ADVISORY_LOCK_ORDER,
  LOCK_FAMILIES,
  LockTimeoutError,
  LockUnavailableError,
  withAdvisoryLock,
} from "../common/db-locks";
import { InvoicePdfService } from "./invoice-pdf.service";
import { InvoicesService } from "./invoices.service";

const NOT_ISSUED = {
  response: {
    code: "INVOICE_SENT_STATUS_PENDING",
    message: "Emailed to ap@acme.test, but not issued yet.",
  },
};

describe("W-3664 one press, one email", () => {
  const ID = "inv-3664";
  const TO = "ap@acme.test";
  let service: InvoicesService;
  let prisma: ReturnType<typeof createMockPrisma>;
  let sendInvoice: jest.Mock;
  let notifyEvent: jest.Mock;
  let inv: any;
  let rows: any[];
  let clock: number;
  const lock = withAdvisoryLock as unknown as jest.Mock;

  const tick = () => new Date((clock += 1000));
  /** Any write to the invoice moves its version. */
  const change = (data: object) => Object.assign(inv, data, { updatedAt: tick() });

  beforeEach(async () => {
    clock = Date.parse("2026-12-01T10:00:00.000Z");
    rows = [];
    inv = {
      id: ID,
      orderId: null,
      tenantId: "t-1",
      customerId: "cust-a",
      invoiceNumber: "INV-3664",
      status: InvoiceStatus.DRAFT,
      deliveryBatchId: null,
      total: 100,
      sentAt: null,
      issueDate: new Date("2026-12-01T00:00:00.000Z"),
      dueDate: new Date("2026-12-15T00:00:00.000Z"),
      depositPercent: null,
      depositDueDate: null,
      customer: { id: "cust-a", businessName: "acme", contactName: "acme", email: TO },
      items: [],
      payments: [],
      updatedAt: tick(),
    };
    // One lock at a time per key, as Postgres gives it.
    let last: Promise<unknown> = Promise.resolve();
    lock.mockReset().mockImplementation(async (_opts: unknown, fn: () => Promise<unknown>) => {
      const mine = last.then(fn);
      last = mine.catch(() => undefined);
      return { acquired: true, value: await mine };
    });
    prisma = createMockPrisma();
    prisma.invoice.findUnique.mockImplementation(async () => ({ ...inv }));
    prisma.invoice.update.mockImplementation(async ({ data }: any) => ({ ...change(data) }));
    prisma.auditLog.create.mockImplementation(async ({ data }: any) => {
      if (data.action === "invoice.emailed") rows.push({ createdAt: tick(), meta: data.meta });
      return {};
    });
    prisma.auditLog.count.mockImplementation(async () => rows.length);
    // The read of what counts: rows of this customer, newest first, beside the invoice as it stands.
    prisma.$queryRaw.mockImplementation((async (sql: any) =>
      !JSON.stringify(sql).includes("t.skip")
        ? []
        : rows
            .filter((r) => !r.meta.customerId || r.meta.customerId === inv.customerId)
            .map((r) => ({
              status: inv.status,
              updatedAt: inv.updatedAt,
              orderId: inv.orderId,
              customerId: inv.customerId,
              createdAt: r.createdAt,
              tracked: !r.delivery,
              to: r.meta.to,
              fp: r.meta.fp ?? null,
              skip: !!r.meta.note,
            }))
            .reverse()) as never);
    sendInvoice = jest.fn().mockResolvedValue({ delivered: true });
    notifyEvent = jest.fn().mockResolvedValue(undefined);
    const mod = await Test.createTestingModule({
      providers: [
        InvoicesService,
        { provide: SellingRestrictionsService, useValue: {} },
        { provide: PrismaService, useValue: prisma },
        { provide: RouteFlowGateway, useValue: { emitInvoiceUpdated: jest.fn() } },
        {
          provide: EmailService,
          useValue: { isEmailConfigured: jest.fn().mockResolvedValue(true), sendInvoice },
        },
        { provide: InvoicePdfService, useValue: { getOrGenerate: jest.fn() } },
        {
          provide: SystemConfigService,
          useValue: {
            get: jest.fn().mockResolvedValue("false"),
            getAll: jest.fn().mockResolvedValue({}),
          },
        },
        { provide: RegulatedLedgerService, useValue: {} },
        { provide: AuthorizationGuardService, useValue: {} },
        {
          provide: CreditNotesService,
          useValue: {
            settleOrderCreditsInTx: jest.fn(),
            autoApplyOldestCreditsInTx: jest
              .fn()
              .mockResolvedValue({ applied: 0, invoiceStatus: InvoiceStatus.SENT }),
          },
        },
        { provide: MessagingService, useValue: { notifyEvent } },
        { provide: StorageService, useValue: {} },
        { provide: EntitlementAuthority, useValue: { can: jest.fn().mockResolvedValue(false) } },
        { provide: EntitlementsService, useValue: { hasFlag: jest.fn().mockResolvedValue(false) } },
        {
          provide: CommissionEngineService,
          useValue: { syncInvoiceCommissionSafe: jest.fn().mockResolvedValue(undefined) },
        },
        { provide: NumberingService, useValue: {} },
      ],
    }).compile();
    service = mod.get(InvoicesService);
    jest.spyOn((service as any).logger, "warn").mockImplementation(() => undefined);
  });

  type Page = { expectedUpdatedAt?: string; shownLastSentAt?: string | null };
  /** What a freshly opened page holds: the version and the last email it shows. */
  const page = (): Page => ({
    expectedUpdatedAt: inv.updatedAt.toISOString(),
    shownLastSentAt: rows.length ? rows[rows.length - 1].createdAt.toISOString() : null,
  });
  const press = (shown?: Page, to?: string, variant: "draft" | "final" = "final") =>
    service.sendEmail(ID, to, variant, "u-1", shown);
  const mails = () => sendInvoice.mock.calls.length;
  /** The email goes out and the flip to SENT throws. */
  const mailedNotIssued = async (shown?: Page) => {
    prisma.invoice.update.mockRejectedValueOnce(new Error("db down"));
    return press(shown).then(
      () => {
        throw new Error("the press should have failed");
      },
      (e) => e,
    );
  };
  const ALREADY = { success: true, sentTo: TO, alreadyEmailed: true };

  it("the failed press says the email went and the invoice is not issued", async () => {
    const e = await mailedNotIssued(page());
    expect(e.response).toEqual({
      code: "INVOICE_SENT_STATUS_PENDING",
      message: `Emailed to ${TO}, but not issued yet. Refresh the page, then issue the invoice.`,
    });
    expect(e.getStatus()).toBe(503);
    expect(inv.status).toBe("DRAFT");
  });

  it("(a) the same press again: 1 email, SENT, and the customer's notice goes once", async () => {
    const shown = page();
    await mailedNotIssued(shown);
    expect(notifyEvent).not.toHaveBeenCalled();
    await expect(press(shown)).resolves.toEqual(ALREADY);
    expect([mails(), inv.status]).toEqual([1, "SENT"]);
    expect(notifyEvent).toHaveBeenCalledTimes(1);
  });

  it("(b) a freshly read page: 1 email and SENT", async () => {
    await mailedNotIssued(page());
    await expect(press(page())).resolves.toEqual(ALREADY);
    expect([mails(), inv.status]).toEqual([1, "SENT"]);
  });

  it("(b2) a caller that sends neither field finishes the draft too", async () => {
    await mailedNotIssued();
    await expect(press()).resolves.toEqual(ALREADY);
    expect([mails(), inv.status]).toEqual([1, "SENT"]);
  });

  it("(c) two presses at once: 1 email and two good answers", async () => {
    const shown = page();
    const answers = await Promise.all([press(shown), press(shown)]);
    expect(answers.map((a) => a.success)).toEqual([true, true]);
    expect(answers[1]).toEqual(ALREADY);
    expect(mails()).toBe(1);
    expect(lock.mock.calls[0][0]).toMatchObject({
      family: "invoice-send",
      key: `test-tenant:${ID}`,
      mode: "wait",
    });
  });

  it.each([
    [new LockTimeoutError("invoice-send", "k", 1), 429, "EMAIL_SEND_THROTTLED"],
    [new LockUnavailableError(new Error("pool")), 503, "LOCK_UNAVAILABLE"],
  ])(
    "a lock that cannot be had is a coded refusal and no email (%s)",
    async (error, status, code) => {
      lock.mockRejectedValueOnce(error);
      await expect(press(page())).rejects.toMatchObject({ status, response: { code } });
      expect(mails()).toBe(0);
    },
  );

  it("the answer was lost: the old page gets 'already emailed', a fresh page emails again", async () => {
    const shown = page();
    await press(shown);
    await expect(press(shown)).resolves.toEqual(ALREADY);
    expect(mails()).toBe(1);
    await press(page());
    expect(mails()).toBe(2);
  });

  it("a repeat never gets the five-in-15-minutes 429; a wanted sixth does", async () => {
    let shown = page();
    for (let i = 0; i < 5; i++) await press((shown = page()));
    await expect(press(shown)).resolves.toEqual(ALREADY);
    await expect(press(page())).rejects.toMatchObject({ status: 429 });
    expect(mails()).toBe(5);
  });

  it("100 emailed, 120 emailed, back to 100: only the last email to that address counts, so it is emailed", async () => {
    change({ status: InvoiceStatus.SENT });
    const { shownLastSentAt } = page();
    await press(page());
    change({ total: 120 });
    await press(page());
    change({ total: 100 });
    // the web's repeat after a stale answer: the newest version, still the last email the person saw
    const now = { expectedUpdatedAt: page().expectedUpdatedAt, shownLastSentAt };
    await press(now);
    expect(mails()).toBe(3);
  });

  it("an email to someone else in between: a repeat to the first address is still answered", async () => {
    change({ status: InvoiceStatus.SENT });
    const old = page();
    await press(old);
    await press(page(), "ops@acme.test");
    const now = { ...old, expectedUpdatedAt: page().expectedUpdatedAt };
    await expect(press(now)).resolves.toEqual(ALREADY);
    expect(mails()).toBe(2);
  });

  it("a door that shows no last email: an old version is answered, the current one emails", async () => {
    const old = { expectedUpdatedAt: page().expectedUpdatedAt };
    await press(old);
    await expect(press(old)).resolves.toEqual(ALREADY);
    expect(mails()).toBe(1);
    await press({ expectedUpdatedAt: page().expectedUpdatedAt });
    expect(mails()).toBe(2);
  });

  it("(d) a hand-over's delivery the old page did not show: answered; from a fresh page it emails", async () => {
    change({ status: InvoiceStatus.SENT });
    const old = page();
    rows.push({ createdAt: tick(), delivery: true, meta: { to: TO } });
    await expect(press(old)).resolves.toEqual(ALREADY);
    expect(mails()).toBe(0);
    await press(page());
    expect(mails()).toBe(1);
  });

  it("(f) taken back to draft: the old page is refused as changed, nothing is emailed or issued", async () => {
    const old = page();
    await press(old);
    change({ status: InvoiceStatus.DRAFT, sentAt: null });
    await expect(press(old)).rejects.toMatchObject({ response: { code: "INVOICE_STALE" } });
    expect([mails(), inv.status]).toEqual([1, "DRAFT"]);
  });

  it("a draft edited after the unfinished email: a fresh page emails the new amount", async () => {
    await mailedNotIssued(page());
    change({ total: 120 });
    await press(page());
    expect([mails(), inv.status]).toEqual([2, "SENT"]);
  });

  it("edited, then emailed by someone else: a page from before the edit never issues it", async () => {
    const old = page();
    change({ total: 120 });
    await mailedNotIssued(page());
    await expect(press(old)).rejects.toMatchObject({ response: { code: "INVOICE_STALE" } });
    expect([mails(), inv.status]).toEqual([1, "DRAFT"]);
  });

  it("the draft changes between the look and the issue: refused as changed, still a draft", async () => {
    await mailedNotIssued(page());
    const read = prisma.invoice.findUnique.getMockImplementation()!;
    let reads = 0;
    prisma.invoice.findUnique.mockImplementation(async (...a: any[]) => {
      // reads: the fast guards, then the look's lock and copy; the edit lands before the issue locks the row
      if ((reads += 1) === 4) change({ total: 120 });
      return read(...a);
    });
    await expect(press(page())).rejects.toMatchObject({ response: { code: "INVOICE_STALE" } });
    expect([mails(), inv.status]).toEqual([1, "DRAFT"]);
  });

  it("(g) a correction row never stops an email", async () => {
    inv.status = InvoiceStatus.SENT;
    const old = page();
    rows.push({ createdAt: tick(), meta: { to: TO, fp: null, note: "may not match" } });
    await press(old);
    expect(mails()).toBe(1);
  });

  it("the same address typed in capitals is still the same address", async () => {
    await mailedNotIssued(page());
    await expect(press(page(), "AP@Acme.test")).resolves.toMatchObject({ alreadyEmailed: true });
    expect(mails()).toBe(1);
  });

  it("(h) another address right after the unfinished email: its email goes", async () => {
    await mailedNotIssued(page());
    await press(page(), "other@acme.test");
    expect(sendInvoice.mock.calls.map((c) => c[0].to)).toEqual([TO, "other@acme.test"]);
  });

  it("a draft copy and then the final are two emails", async () => {
    prisma.invoice.update.mockRejectedValueOnce(new Error("db down"));
    await press(page(), undefined, "draft").catch(() => undefined);
    await press(page(), undefined, "final");
    expect(mails()).toBe(2);
  });

  it("(k) moved to another customer while the email went out: not issued, and the row names the first", async () => {
    sendInvoice.mockImplementationOnce(async () => {
      change({ customerId: "cust-b", customer: { ...inv.customer, id: "cust-b" } });
      return { delivered: true };
    });
    await expect(press(page())).rejects.toMatchObject({
      response: {
        code: "INVOICE_SENT_STATUS_PENDING",
        message: expect.stringMatching(/moved to another customer.*was not issued/),
      },
    });
    expect([inv.status, rows[0].meta.customerId]).toEqual(["DRAFT", "cust-a"]);
    await press(page()); // same address, but the first email was not theirs
    expect([mails(), inv.status]).toEqual([2, "SENT"]);
  });

  it("an issued invoice whose record fails: says it went, and asks for no second press", async () => {
    inv.status = InvoiceStatus.SENT;
    const e = await mailedNotIssued(page());
    expect(e.response.code).toBe("INVOICE_SENT_STATUS_PENDING");
    expect(e.response.message).toMatch(/^Emailed to .*You don't need to send it again\.$/);
  });

  it("an unreadable history is an error, never an email", async () => {
    prisma.$queryRaw.mockRejectedValue(new Error("db down"));
    await expect(press(page())).rejects.toThrow("db down");
    expect(mails()).toBe(0);
  });
});

describe("W-3664 repeating invoice: the link and the run text", () => {
  let service: RecurringInvoicesService;
  let prisma: ReturnType<typeof createMockPrisma>;
  let invoices: { create: jest.Mock; send: jest.Mock; sendEmail: jest.Mock };

  const template = {
    id: "ri-1",
    customerId: "c1",
    discount: 0,
    shippingFee: 0,
    notes: null,
    terms: null,
    autoSend: true,
    frequency: "MONTHLY",
    dayOfWeek: null,
    dayOfMonth: 15,
    nextRunAt: new Date(2026, 6, 15),
    items: [{ description: "x", productId: null, qty: 1, unitPrice: 10, discount: 0, taxRate: 0 }],
  };

  beforeEach(async () => {
    prisma = createMockPrisma();
    invoices = {
      create: jest.fn().mockResolvedValue({ id: "inv-1" }),
      send: jest.fn(),
      sendEmail: jest.fn().mockResolvedValue({ success: true }),
    };
    const mod = await Test.createTestingModule({
      providers: [
        RecurringInvoicesService,
        { provide: EntitlementsService, useValue: {} },
        { provide: PrismaService, useValue: prisma },
        { provide: TenantContextService, useValue: {} },
        { provide: InvoicesService, useValue: invoices },
        {
          provide: SellingRestrictionsService,
          useValue: {
            assertLinesSellable: jest.fn().mockResolvedValue(undefined),
            checkLinesSellable: jest.fn().mockResolvedValue({ outcome: "ALLOW", reasons: [] }),
          },
        },
        { provide: NotificationsService, useValue: { sendToUser: jest.fn() } },
        { provide: AuditService, useValue: { log: jest.fn().mockResolvedValue(undefined) } },
      ],
    }).compile();
    service = mod.get(RecurringInvoicesService);
    prisma.invoice.update.mockResolvedValue({ id: "inv-1" });
    prisma.recurringInvoice.update.mockResolvedValue({ id: "ri-1" });
    prisma.recurringInvoice.updateMany.mockResolvedValue({ count: 1 });
  });

  const run = () => (service as any).generateInvoiceFromTemplate(template);

  it("writes recurringInvoiceId before the mail", async () => {
    await run();

    expect(prisma.invoice.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: { recurringInvoiceId: "ri-1" } }),
    );
    expect(prisma.invoice.update.mock.invocationCallOrder[0]).toBeLessThan(
      invoices.sendEmail.mock.invocationCallOrder[0],
    );
  });

  it("mailed but not issued: the run's words say it was emailed", async () => {
    invoices.sendEmail.mockRejectedValueOnce(NOT_ISSUED);

    await run();

    const failed = prisma.recurringInvoice.update.mock.calls
      .map((c: any) => c[0].data)
      .find((d: any) => d.lastRunStatus === "FAILED");
    expect(failed.lastError).not.toMatch(/could not be emailed|not emailed/);
    expect(failed.lastError).toMatch(/emailed/i);
    // the shared "already billed" prefix, then the code the screens tell this case by
    expect(failed.lastError).toBe(
      `${RUN_UNFINALIZED_PREFIX} (invoice inv-1): INVOICE_SENT_STATUS_PENDING: Emailed to ap@acme.test, but not issued yet.`,
    );
  });
});

describe("W-3664 the invoice-send lock family", () => {
  it("is a lock family", () => {
    expect(LOCK_FAMILIES as readonly string[]).toContain("invoice-send");
  });

  it("is ordered after invoice-first-sale and before customer-credit", () => {
    const order = ADVISORY_LOCK_ORDER as readonly string[];
    const at = order.indexOf("invoice-send");

    expect(at).toBeGreaterThan(order.indexOf("invoice-first-sale"));
    expect(at).toBeLessThan(order.indexOf("customer-credit"));
  });
});
