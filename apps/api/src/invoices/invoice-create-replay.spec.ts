/**
 * IF-1a: POST /invoices takes an optional Idempotency-Key. A retry of the same body under the same key returns the
 * first invoice (no second row, no second invoice number, no second send); the same key with a different body is a
 * 409; no key is today's behaviour. Mock-Prisma harness (the concurrent case is invoice-create-replay.db.spec.ts).
 */
jest.mock("./invoice-pdf.service", () => ({ InvoicePdfService: jest.fn() }));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));

import { Test } from "@nestjs/testing";
import { ConflictException, type InjectionToken, type Provider } from "@nestjs/common";
import { InvoicesService } from "./invoices.service";
import { InvoicesController } from "./invoices.controller";
import { InvoicePdfService } from "./invoice-pdf.service";
import { PrismaService } from "../prisma/prisma.service";
import { NumberingService } from "../import/numbering.service";
import { RouteFlowGateway } from "../gateways/routeflow.gateway";
import { EmailService } from "../email/email.service";
import { SystemConfigService } from "../system-config/system-config.service";
import { StorageService } from "../storage/storage.service";
import { RegulatedLedgerService } from "../regulated/regulated-ledger.service";
import { AuthorizationGuardService } from "../authorizations/authorization-guard.service";
import { CreditNotesService } from "../credit-notes/credit-notes.service";
import { MessagingService } from "../messaging/messaging.service";
import { EntitlementsService } from "../billing/entitlements.service";
import { EntitlementAuthority } from "../billing/entitlement-authority.service";
import { CommissionEngineService } from "../sales-agents/commission-engine.service";
import { SellingRestrictionsService } from "../selling-restrictions/selling-restrictions.service";
import { IdempotencyService } from "../common/idempotency.service";
import { createMockPrisma } from "../testing/prisma-mock";
import { invoiceCreateFingerprint } from "./invoice-create-replay";

/** Untyped on purpose: the red run calls the service as it was, before `idempotencyKey` existed. */
const keyed = (idempotencyKey?: string): any => ({ source: "request", idempotencyKey });
const body = (unitPrice = 10, send = false): any => ({
  customerId: "cust-1",
  send,
  items: [{ description: "Widget", qty: 1, unitPrice }],
});

describe("IF-1a: POST /invoices replays on its Idempotency-Key", () => {
  let service: InvoicesService;
  let prisma: ReturnType<typeof createMockPrisma>;
  let rows: Map<string, any>;
  let send: jest.SpyInstance;
  const numbering = { reserveNext: jest.fn() };
  const store = new Map<string, unknown>();
  const idem = {
    hashFor: (k: string, t: string | null, s: string) => `${t}:${s}:${k}`,
    acquireLock: jest.fn().mockResolvedValue(undefined),
    check: jest.fn(
      async (k: string, t: string | null, s: string) => store.get(`${t}:${s}:${k}`) ?? null,
    ),
    save: jest.fn(async (k: string, t: string | null, s: string, r: unknown) => {
      store.set(`${t}:${s}:${k}`, r);
    }),
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    store.clear();
    rows = new Map();
    prisma = createMockPrisma();
    let n = 0;
    numbering.reserveNext.mockImplementation(async () => `INV-2026-000${++n}`);
    prisma.customer.findUnique.mockResolvedValue({ id: "cust-1", isTaxExempt: false });
    prisma.product.findMany.mockResolvedValue([]);
    prisma.invoice.create.mockImplementation(async (args: any) => {
      const row = {
        id: `inv-${rows.size + 1}`,
        ...args.data,
        items: [],
        payments: [],
        customer: {},
      };
      rows.set(row.id, row);
      return row;
    });
    prisma.invoice.findUnique.mockImplementation(
      async (args: any) => rows.get(args.where.id) ?? null,
    );
    const stub = (provide: InjectionToken, useValue: unknown = {}): Provider => ({
      provide,
      useValue,
    });
    const module = await Test.createTestingModule({
      providers: [
        InvoicesService,
        stub(PrismaService, prisma),
        stub(NumberingService, numbering),
        stub(IdempotencyService, idem),
        stub(SellingRestrictionsService, { assertLinesSellable: jest.fn() }),
        stub(SystemConfigService, { get: jest.fn(), getAll: jest.fn().mockResolvedValue({}) }),
        stub(EntitlementsService, { hasFlag: jest.fn().mockResolvedValue(false) }),
        stub(EntitlementAuthority, { can: jest.fn().mockResolvedValue(false) }),
        ...[
          RouteFlowGateway,
          EmailService,
          InvoicePdfService,
          StorageService,
          RegulatedLedgerService,
          AuthorizationGuardService,
          CreditNotesService,
          MessagingService,
          CommissionEngineService,
        ].map((p) => ({ provide: p, useValue: {} })),
      ],
    }).compile();
    service = module.get(InvoicesService);
    jest
      .spyOn(service as any, "resolveTenantInvoiceDefaults")
      .mockResolvedValue({ notes: null, terms: null });
    send = jest.spyOn(service, "send").mockImplementation(async (id: string) => {
      rows.get(id).status = "SENT";
      return { ...rows.get(id) } as any;
    });
  });

  it("1. the same key and body twice: one invoice, one number, one send; the replay returns it", async () => {
    const first: any = await service.create(body(10, true), undefined, keyed("k-1"));
    const again: any = await service.create(body(10, true), undefined, keyed("k-1"));
    expect(again.id).toBe(first.id);
    expect(first).not.toHaveProperty("replayed"); // W-2754: a first create
    expect(again.replayed).toBe(true);
    expect(again.invoiceNumber).toBe("INV-2026-0001");
    expect(prisma.invoice.create).toHaveBeenCalledTimes(1);
    expect(numbering.reserveNext).toHaveBeenCalledTimes(1); // the replay reserves no number
    expect(send).toHaveBeenCalledTimes(1); // and never sends again
    expect(idem.save).toHaveBeenCalledWith(
      "k-1",
      "test-tenant",
      "invoiceCreate",
      { fingerprint: expect.any(String), invoiceId: first.id },
      expect.anything(),
    );
  });

  it("W-3296: the key keeps the time the whole create left on the invoice, not the time of its first write", async () => {
    const [first, last] = [
      new Date("2026-12-01T10:00:00.000Z"),
      new Date("2026-12-01T10:00:00.250Z"),
    ];
    const write = prisma.invoice.create.getMockImplementation()!;
    prisma.invoice.create.mockImplementation(async (args: any) => {
      const row = await write(args);
      rows.set(row.id, { ...row, updatedAt: last }); // a later write in the same create
      return { ...row, updatedAt: first };
    });
    await service.create(body(10), undefined, keyed("k-time"));
    expect(store.get("test-tenant:invoiceCreate:k-time")).toMatchObject({ updatedAt: last });
  });

  it.each([
    ["not saved again", false, false, undefined],
    ["saved again since", true, false, true],
    ["create and send: the send itself moved it", true, true, undefined],
  ])("W-3358: a replay, %s", async (_n, moved, sendIt, flag) => {
    const write = prisma.invoice.create.getMockImplementation()!;
    prisma.invoice.create.mockImplementation(async (args: any) => {
      const row = { ...(await write(args)), updatedAt: new Date("2026-12-28T10:00:00.000Z") };
      rows.set(row.id, row);
      return row;
    });
    await service.create(body(10, sendIt), undefined, keyed("k-again"));
    if (moved) rows.get("inv-1").updatedAt = new Date("2026-12-28T10:05:00.000Z");
    const again: any = await service.create(body(10, sendIt), undefined, keyed("k-again"));
    expect(again.replayed).toBe(true);
    expect(again.changedSince).toBe(flag);
    expect(prisma.invoice.create).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["changed since: nothing is sent, and it says so", true, 1, true],
    ["not changed: sent, as the version the key made", false, 2, undefined],
  ])("W-3358: Save and send whose first send failed, %s", async (_n, moved, sends, flag) => {
    const madeAt = new Date("2026-12-28T10:00:00.000Z");
    const write = prisma.invoice.create.getMockImplementation()!;
    prisma.invoice.create.mockImplementation(async (args: any) => {
      const row = { ...(await write(args)), updatedAt: madeAt };
      rows.set(row.id, row);
      return row;
    });
    send.mockRejectedValueOnce(new Error("smtp down"));
    await expect(service.create(body(10, true), undefined, keyed("k-resend"))).rejects.toThrow();
    if (moved) rows.get("inv-1").updatedAt = new Date("2026-12-28T10:05:00.000Z");
    const again: any = await service.create(body(10, true), undefined, keyed("k-resend"));
    expect(send).toHaveBeenCalledTimes(sends);
    if (!moved) expect(send.mock.calls[1][1]).toMatchObject({ expectedUpdatedAt: madeAt });
    expect(again).toMatchObject({ id: "inv-1", replayed: true, status: moved ? "DRAFT" : "SENT" });
    expect(again.changedSince).toBe(flag);
  });

  it.each([
    ["sent it first: answered as an invoice already sent", "SENT"],
    ["did not send it: the stop is told, with the kept draft", "DRAFT"],
  ])(
    "W-3358: Save and send pressed again while the first one still runs, which %s",
    async (_n, status) => {
      let done!: () => void;
      const slow = new Promise<void>((r) => (done = r));
      send.mockImplementationOnce(async (id: string) => {
        await slow; // the first press is still sending
        return rows.get(id);
      });
      const first = service.create(body(10, true), undefined, keyed("k-twice"));
      await new Promise((r) => setImmediate(r));
      send.mockImplementationOnce(async (id: string) => {
        rows.get(id).status = status; // committed while this one waited for the lock
        throw new ConflictException({ code: "INVOICE_STALE", message: "changed" });
      });
      const again: any = await service
        .create(body(10, true), undefined, keyed("k-twice"))
        .catch((e: any) => e.getResponse());
      done();
      await first;
      expect(send).toHaveBeenCalledTimes(2);
      if (status === "SENT") {
        expect(again).toMatchObject({ id: "inv-1", status: "SENT", replayed: true });
        expect(again).not.toHaveProperty("changedSince");
      } else expect(again).toMatchObject({ code: "INVOICE_STALE", invoiceId: "inv-1" });
    },
  );

  it("1b. the lock and the check run inside the create transaction, before the write", async () => {
    await service.create(body(), undefined, keyed("k-tx"));
    const lock = idem.acquireLock.mock.invocationCallOrder[0];
    expect(lock).toBeLessThan(prisma.invoice.create.mock.invocationCallOrder[0]);
    expect(idem.acquireLock).toHaveBeenCalledWith(
      "test-tenant:invoiceCreate:k-tx",
      expect.anything(),
    );
  });

  it("2. the same key with a different body is a 409 INVOICE_CREATE_KEY_CONFLICT; nothing new is written", async () => {
    const first: any = await service.create(body(10), undefined, keyed("k-2"));
    const err = await service.create(body(12), undefined, keyed("k-2")).then(
      (inv: any) => inv,
      (e) => e,
    );
    expect(err).toBeInstanceOf(ConflictException);
    expect((err as ConflictException).getResponse()).toMatchObject({
      code: "INVOICE_CREATE_KEY_CONFLICT",
      savedInvoiceId: first.id, // W-2762: the page links to it
    });
    expect(prisma.invoice.create).toHaveBeenCalledTimes(1);
    expect(numbering.reserveNext).toHaveBeenCalledTimes(1);
  });

  it("3. no key: two posts are two invoices, and the key table is never touched", async () => {
    const a: any = await service.create(body(), undefined, keyed(undefined));
    const b: any = await service.create(body(), undefined, { source: "request" });
    expect(a.id).not.toBe(b.id);
    expect(prisma.invoice.create).toHaveBeenCalledTimes(2);
    expect(idem.acquireLock).not.toHaveBeenCalled();
    expect(idem.check).not.toHaveBeenCalled();
    expect(idem.save).not.toHaveBeenCalled();
  });

  it("5. R-635 M1: a replay whose invoice was deleted is a 410 INVOICE_REPLAY_TARGET_REMOVED; no number, no write", async () => {
    const first: any = await service.create(body(), undefined, keyed("k-gone"));
    rows.delete(first.id); // the invoice was deleted after the key landed
    const err = await service.create(body(), undefined, keyed("k-gone")).then(
      (inv: any) => inv,
      (e) => e,
    );
    expect(err?.getStatus?.()).toBe(410);
    expect(err?.getResponse?.()).toMatchObject({ code: "INVOICE_REPLAY_TARGET_REMOVED" });
    expect(numbering.reserveNext).toHaveBeenCalledTimes(1); // the replay burned no number
    expect(prisma.invoice.create).toHaveBeenCalledTimes(1); // and wrote nothing
  });

  it("5b. R-633: a replay whose invoice was voided is the same 410; no number, no write, no send", async () => {
    const first: any = await service.create(body(10, true), undefined, keyed("k-void"));
    rows.get(first.id).status = "VOID"; // the invoice was voided after the key landed
    const err = await service.create(body(10, true), undefined, keyed("k-void")).then(
      (inv: any) => inv,
      (e) => e,
    );
    expect(err?.getStatus?.()).toBe(410);
    expect(err?.getResponse?.()).toMatchObject({ code: "INVOICE_REPLAY_TARGET_REMOVED" });
    expect(numbering.reserveNext).toHaveBeenCalledTimes(1);
    expect(prisma.invoice.create).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(1); // only the first create sent it
  });

  it("6. R-635 M2: a create-and-send replay of a still-DRAFT invoice (the first send failed) sends it", async () => {
    // C-2: both replay send paths pass the request's principal, so the replay sends as the caller.
    const actor = { sub: "u-admin", role: "TENANT_ADMIN", tenantId: "t1" } as any;
    send.mockRejectedValueOnce(new Error("smtp down"));
    await expect(service.create(body(10, true), actor, keyed("k-draft"))).rejects.toThrow();
    expect(rows.get("inv-1").status).toBe("DRAFT"); // the draft was kept, unsent
    const again: any = await service.create(body(10, true), actor, keyed("k-draft"));
    expect(again.id).toBe("inv-1");
    expect(again.status).toBe("SENT");
    expect(again.replayed).toBe(true); // the replay that sends the kept draft
    expect(send).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenLastCalledWith("inv-1", { principal: actor });
    expect(prisma.invoice.create).toHaveBeenCalledTimes(1);
  });

  it("6b. a create-and-send replay of an invoice already SENT does not send it again", async () => {
    await service.create(body(10, true), undefined, keyed("k-sent"));
    await service.create(body(10, true), undefined, keyed("k-sent"));
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("7. a twin found only in run() (check misses in before()) is never sent by this request", async () => {
    rows.set("inv-twin", { id: "inv-twin", status: "DRAFT", items: [], payments: [] });
    const twin = { fingerprint: invoiceCreateFingerprint(body(10, true)), invoiceId: "inv-twin" };
    idem.check.mockResolvedValueOnce(null).mockResolvedValueOnce(twin);
    const out: any = await service.create(body(10, true), undefined, keyed("k-twin"));
    expect(out.id).toBe("inv-twin");
    expect(out.replayed).toBe(true);
    expect(idem.check).toHaveBeenCalledTimes(2); // before() missed, run() hit
    expect(prisma.invoice.create).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledTimes(0); // the twin's own request sends it
  });
});

describe("IF-1a: the controller threads the Idempotency-Key header", () => {
  const svc = { create: jest.fn(), send: jest.fn() };
  const controller = new InvoicesController(
    svc as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never, // PrismaService (W-2587)
  );
  const user = { sub: "u-1" } as any;
  const call = (header?: string) => (controller.create as any)({ items: [] }, user, header);

  beforeEach(() => svc.create.mockClear());

  it("3c. a header reaches the service as opts.idempotencyKey; none (or blank) leaves it undefined", async () => {
    await call(" key-9 ");
    expect(svc.create.mock.calls[0][2]).toEqual({
      source: "request",
      warnSite: "invoices.manual",
      idempotencyKey: "key-9",
    });
    await call("  ");
    await call(undefined);
    expect(svc.create.mock.calls[1][2].idempotencyKey).toBeUndefined();
    expect(svc.create.mock.calls[2][2].idempotencyKey).toBeUndefined();
  });

  it("W-3358: POST /invoices/:id/send passes the version the sender was shown; none stays undefined", () => {
    (controller.send as any)("inv-1", user, "2026-12-28T10:00:00.000Z");
    (controller.send as any)("inv-1", user);
    expect(svc.send.mock.calls).toEqual([
      ["inv-1", { principal: user, expectedUpdatedAt: "2026-12-28T10:00:00.000Z" }],
      ["inv-1", { principal: user, expectedUpdatedAt: undefined }],
    ]);
  });

  it("3d. a malformed header is a 400 before the service runs", async () => {
    await expect(call("has space")).rejects.toThrow("Idempotency-Key");
    expect(svc.create).not.toHaveBeenCalled();
  });
});
