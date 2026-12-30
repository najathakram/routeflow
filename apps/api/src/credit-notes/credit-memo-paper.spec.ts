/**
 * W-3658: download and email a credit memo. Only a person's press sends; "emailed" is written only after a delivered
 * email; another business's memo is a 404; no address is a coded refusal.
 */
const mockRender = jest.fn(async (_el: any) => Buffer.from("%PDF-1.4 acme"));
jest.mock("@react-pdf/renderer", () => ({
  renderToBuffer: (el: unknown) => mockRender(el),
  StyleSheet: { create: (s: unknown) => s },
}));

// Stands in for the cross-replica lock: a key that is held refuses a `try`, as Postgres does.
const mockHeld = new Set<string>();
const mockLockOpts: { family: string; key: string; mode: string }[] = [];
let mockLockFailure: Error | null = null;
jest.mock("../common/db-locks", () => ({
  ...jest.requireActual("../common/db-locks"),
  withAdvisoryLock: async (
    opts: { family: string; key: string; mode: string },
    fn: () => Promise<unknown>,
  ) => {
    mockLockOpts.push(opts);
    if (mockLockFailure) throw mockLockFailure;
    const held = `${opts.family}|${opts.key}`;
    if (mockHeld.has(held)) return { acquired: false };
    mockHeld.add(held);
    try {
      return { acquired: true, value: await fn() };
    } finally {
      mockHeld.delete(held);
    }
  },
}));

import { ExecutionContext, Logger, NotFoundException } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { UserRole } from "@prisma/client";
import { ROLES_KEY } from "../auth/decorators/roles.decorator";
import { RolesGuard } from "../auth/guards/roles.guard";
import { PERMISSION_KEY } from "../auth/permissions/permission.decorators";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { LockTimeoutError, LockUnavailableError } from "../common/db-locks";
import { SEND_THROTTLE_MAX } from "../invoices/invoice-send-state";
import { strictFake, strictMisses } from "../testing/strict-fake";
import { CreditMemoPaperService } from "./credit-memo-paper.service";
import { CreditNotesController } from "./credit-notes.controller";
import { CreditNotesService } from "./credit-notes.service";

const USER = { sub: "u-1", role: "OPERATOR", tenantId: "tenant-acme" } as never;
const NOW = new Date("2026-12-20T12:00:00.000Z");

type Over = {
  status?: string;
  email?: string | null;
  delivered?: boolean;
  configured?: boolean;
  recent?: number;
  tenantId?: string | null;
  auditFails?: boolean;
  amount?: string;
  items?: Array<{ invoiceItemId: string | null; amount: string; qty: string }>;
  soldLines?: Array<{ id: string } & Record<string, unknown>>;
  invoiceLine?: Record<string, unknown>;
  ret?: Record<string, unknown> | null;
};

const COLA = {
  name: "Cola 12oz",
  variantName: null,
  parentProductId: null,
  tenantId: "tenant-acme",
  parent: null,
};
const CLASSIC = {
  name: "Classic",
  variantName: "Classic",
  parentProductId: "p-family",
  tenantId: "tenant-acme",
  parent: { name: "Acme Soda", tenantId: "tenant-acme" },
};
const CASE_OF_12 = { boxes: 2, pieces: 0, unitsPerBox: 12, unitLabel: "Case" };

function makeSetup(over: Over = {}, misses: string[] = []) {
  const memo = {
    id: "cn-1",
    creditNoteNumber: "CN-0001",
    customerId: "c-1",
    status: over.status ?? "ISSUED",
    createdAt: new Date("2026-12-01T15:00:00.000Z"),
    expiresAt: null,
    amount: over.amount ?? "100.00",
    amountUsed: "70.00",
    amountApplied: 30,
    paidOut: 40,
    reason: "Damaged case",
    customer: { id: "c-1", businessName: "Acme Market" },
    invoice: null,
  };
  const audit: any[] = [];
  const db = {
    creditNoteItem: {
      findMany: jest.fn(
        async () => over.items ?? [{ invoiceItemId: "ii-1", amount: "100.00", qty: "24.000" }],
      ),
    },
    return: { findFirst: jest.fn(async (_a: any) => over.ret ?? null) },
    orderItem: {
      findMany: jest.fn(async ({ where }: any) =>
        (over.soldLines ?? []).filter((l) => where.id.in.includes(l.id)),
      ),
    },
    invoiceItem: {
      findMany: jest.fn(async () => [
        {
          id: "ii-1",
          description: "Cola 12oz",
          productId: "p-1",
          qty: "24.000",
          ...CASE_OF_12,
          product: COLA,
          ...over.invoiceLine,
        },
      ]),
    },
    invoicePayment: {
      findMany: jest.fn(async () => [
        {
          id: "p-1",
          creditNoteId: "cn-1",
          invoiceId: "inv-9",
          invoice: { invoiceNumber: "INV-9" },
          amount: "30.00",
          status: "COMPLETED",
          paidAt: new Date("2026-12-05T00:00:00.000Z"),
        },
      ]),
    },
    customer: {
      findUnique: jest.fn(async () => ({
        email: over.email === undefined ? "orders@acme.test" : over.email,
      })),
    },
  };
  const emailDelivery = { count: jest.fn(async (_a: any) => over.recent ?? 0) };
  const prisma = {
    getTenantId: () => (over.tenantId === undefined ? "tenant-acme" : over.tenantId),
    forTenant: () => db,
    emailDelivery,
    tenantConfig: {
      findUnique: jest.fn(async () => ({
        businessName: "Acme Supply",
        timezone: "UTC",
        logoKey: null,
      })),
    },
    tenantTransaction: jest.fn(async (fn: (tx: unknown) => unknown) =>
      fn({
        auditLog: {
          create: jest.fn(async (a: any) => {
            if (over.auditFails) throw new Error("db down");
            audit.push(a.data);
          }),
        },
      }),
    ),
  };
  const creditNotes = { findOneForUser: jest.fn(async () => memo) };
  const storage = { download: jest.fn() };
  const emailService = {
    isEmailConfigured: jest.fn(async () => over.configured ?? true),
    send: jest.fn(async (_m: any) =>
      over.delivered === false
        ? { delivered: false, transport: "none", error: "smtp said no" }
        : { delivered: true, transport: "smtp" },
    ),
  };
  const service = new CreditMemoPaperService(
    strictFake(prisma, "prisma", misses) as never,
    strictFake(creditNotes, "creditNotes", misses) as never,
    storage as never,
    strictFake(emailService, "email", misses) as never,
  );
  return { service, prisma, db, creditNotes, emailService, emailDelivery, audit };
}

describe("credit memo paper: PDF and email (W-3658)", () => {
  const misses = strictMisses();
  beforeEach(() => mockRender.mockClear());

  const setup = (over: Over = {}) => makeSetup(over, misses);

  const refusal = async (p: Promise<unknown>) => {
    const err = (await p.then(
      () => null,
      (e) => e,
    )) as { getStatus(): number; getResponse(): { code?: string; message: string } } | null;
    expect(err).not.toBeNull();
    return { status: err!.getStatus(), ...err!.getResponse() };
  };

  it("renders the PDF from the page's own read, under a file name from the number", async () => {
    const t = setup();
    const out = await t.service.pdf("cn-1", USER);
    expect(t.creditNotes.findOneForUser).toHaveBeenCalledWith("cn-1", USER);
    expect(out.filename).toBe("Credit-memo-CN-0001.pdf");
    expect(out.file.toString()).toContain("%PDF");
    const model = mockRender.mock.calls[0]![0].props.model;
    expect(model.amount).toBe("$100.00");
    expect(model.uses).toEqual(["Used $30.00 on INV-9"]);
    expect(model.remaining).toBe("$30.00");
    expect(model.rows[0].description).toBe("Cola 12oz");
  });

  it("refuses another business's memo with 404 and renders, sends and records nothing", async () => {
    const t = setup();
    t.creditNotes.findOneForUser.mockRejectedValue(new NotFoundException("Credit memo not found"));
    await expect(t.service.pdf("cn-other", USER)).rejects.toThrow(NotFoundException);
    await expect(t.service.sendEmail("cn-other", USER, NOW)).rejects.toThrow(NotFoundException);
    expect(mockRender).not.toHaveBeenCalled();
    expect(t.emailService.send).not.toHaveBeenCalled();
    expect(t.audit).toEqual([]);
  });

  it("reads the memo through the tenant's own client (a row it does not hold is a 404)", async () => {
    const findUnique = jest.fn(async () => null);
    const real = Object.create(CreditNotesService.prototype);
    real.prisma = { forTenant: () => ({ creditNote: { findUnique } }) };
    const t = setup();
    t.creditNotes.findOneForUser.mockImplementation(((id: string, user: never) =>
      real.findOneForUser(id, user)) as never);
    await expect(t.service.pdf("cn-other", USER)).rejects.toThrow("Credit memo not found");
    expect(findUnique).toHaveBeenCalled();
    expect(mockRender).not.toHaveBeenCalled();
  });

  it("refuses without a tenant, before any read", async () => {
    const t = setup({ tenantId: null });
    const r = await refusal(t.service.pdf("cn-1", USER));
    expect(r).toMatchObject({ status: 403, code: API_ERROR_CODES.TENANT_CONTEXT_REQUIRED });
    expect(t.creditNotes.findOneForUser).not.toHaveBeenCalled();
  });

  it("emails the address on file once, with the PDF attached, then writes the history line", async () => {
    const t = setup();
    await expect(t.service.sendEmail("cn-1", USER, NOW)).resolves.toEqual({
      success: true,
      sentTo: "orders@acme.test",
    });
    expect(t.emailService.send).toHaveBeenCalledTimes(1);
    const mail = t.emailService.send.mock.calls[0]![0];
    expect(mail.to).toBe("orders@acme.test");
    expect(mail.subject).toBe("Credit memo CN-0001 from Acme Supply");
    expect(mail.attachments).toEqual([
      expect.objectContaining({
        filename: "Credit-memo-CN-0001.pdf",
        contentType: "application/pdf",
      }),
    ]);
    expect(mail.delivery).toEqual({
      tenantId: "tenant-acme",
      kind: "CREDIT_MEMO_SENT",
      entityType: "CreditNote",
      entityId: "cn-1",
    });
    expect(`${mail.text} ${mail.html}`).not.toMatch(/pay now|remit|due|how to pay/i);
    expect(t.audit).toEqual([
      expect.objectContaining({
        tenantId: "tenant-acme",
        action: "credit-note.emailed",
        entityType: "CreditNote",
        entityId: "cn-1",
      }),
    ]);
  });

  it("a failed send is a coded error and writes no emailed line", async () => {
    const t = setup({ delivered: false });
    const r = await refusal(t.service.sendEmail("cn-1", USER, NOW));
    expect(r).toMatchObject({ status: 400, code: API_ERROR_CODES.EMAIL_SEND_FAILED });
    expect(r.message).not.toContain("smtp said no");
    expect(t.audit).toEqual([]);
  });

  it.each([null, "", "no-email+x@placeholder.local"])(
    "no usable email address (%p) is a coded, plain refusal; nothing is rendered or sent",
    async (email) => {
      const t = setup({ email });
      const r = await refusal(t.service.sendEmail("cn-1", USER, NOW));
      expect(r).toMatchObject({ status: 400, code: API_ERROR_CODES.INVOICE_RECIPIENT_MISSING });
      expect(r.message).toMatch(/no email address on file/i);
      expect(mockRender).not.toHaveBeenCalled();
      expect(t.emailService.send).not.toHaveBeenCalled();
      expect(t.audit).toEqual([]);
    },
  );

  it("says email is not set up instead of claiming a send", async () => {
    const t = setup({ configured: false });
    const r = await refusal(t.service.sendEmail("cn-1", USER, NOW));
    expect(r).toMatchObject({ status: 400, code: API_ERROR_CODES.EMAIL_NOT_CONFIGURED });
    expect(t.emailService.send).not.toHaveBeenCalled();
    expect(t.audit).toEqual([]);
  });

  it("does not email a void memo (its PDF still downloads)", async () => {
    const t = setup({ status: "VOID" });
    const r = await refusal(t.service.sendEmail("cn-1", USER, NOW));
    expect(r).toMatchObject({ status: 400, code: API_ERROR_CODES.CREDIT_NOTE_VOID_NOT_EDITABLE });
    expect(t.emailService.send).not.toHaveBeenCalled();
    await expect(t.service.pdf("cn-1", USER)).resolves.toBeDefined();
  });

  it("caps repeat sends of one memo", async () => {
    const t = setup({ recent: SEND_THROTTLE_MAX });
    const r = await refusal(t.service.sendEmail("cn-1", USER, NOW));
    expect(r).toMatchObject({ status: 429, code: API_ERROR_CODES.EMAIL_SEND_THROTTLED });
    expect(r.message).toMatch(/^This credit memo was just emailed several times/);
    expect(t.emailService.send).not.toHaveBeenCalled();
    expect(t.emailDelivery.count.mock.calls[0]![0].where).toMatchObject({
      tenantId: "tenant-acme",
      kind: "CREDIT_MEMO_SENT",
      entityType: "CreditNote",
      entityId: "cn-1",
    });
  });

  it("two presses at once send one email; the other is a coded 409", async () => {
    mockLockOpts.length = 0;
    const t = setup();
    const both = await Promise.allSettled([
      t.service.sendEmail("cn-1", USER, NOW),
      t.service.sendEmail("cn-1", USER, NOW),
    ]);
    expect(t.emailService.send).toHaveBeenCalledTimes(1);
    expect(t.audit).toHaveLength(1);
    expect(both.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    const lost = both.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(lost.reason.getStatus()).toBe(409);
    expect(lost.reason.getResponse().code).toBe("CREDIT_MEMO_SEND_IN_PROGRESS");
    expect(mockLockOpts[0]).toEqual({
      family: "credit-memo-send",
      key: "tenant-acme:cn-1",
      mode: "try",
      waitMs: 20_000,
    });
  });

  it.each([
    ["a timed-out lock", new LockTimeoutError("f", "k", 1), 409, "CREDIT_MEMO_SEND_IN_PROGRESS"],
    ["a lost lock connection", new LockUnavailableError("pool full"), 503, "LOCK_UNAVAILABLE"],
  ])("%s is a coded refusal with nothing sent", async (_n, failure, status, code) => {
    const t = setup();
    mockLockFailure = failure;
    try {
      expect(await refusal(t.service.sendEmail("cn-1", USER, NOW))).toMatchObject({ status, code });
    } finally {
      mockLockFailure = null;
    }
    expect(t.emailService.send).not.toHaveBeenCalled();
  });

  it("a failed render is logged with the memo's id, and nothing is sent", async () => {
    const t = setup();
    const log = jest.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
    mockRender.mockRejectedValueOnce(new Error("font missing"));
    await expect(t.service.sendEmail("cn-1", USER, NOW)).rejects.toThrow("font missing");
    expect(log).toHaveBeenCalledWith(expect.stringContaining("cn-1"), expect.any(String));
    log.mockRestore();
    expect(t.emailService.send).not.toHaveBeenCalled();
  });

  it("a delivered email stays a success when the history line cannot be written", async () => {
    const t = setup({ auditFails: true });
    await expect(t.service.sendEmail("cn-1", USER, NOW)).resolves.toMatchObject({ success: true });
  });
});

describe("credit memo paper: the lines of each kind of memo (W-3658)", () => {
  const misses = strictMisses();
  beforeEach(() => mockRender.mockClear());

  const paper = async (over: Over) => {
    const t = makeSetup(over, misses);
    await t.service.pdf("cn-1", USER);
    return { ...t, model: mockRender.mock.calls[0]![0].props.model };
  };
  const item = (over: Record<string, unknown> = {}) => ({
    productId: "p-1",
    qty: "24.000",
    subtotal: "24.00",
    sourceOrderItemId: null,
    product: COLA,
    ...over,
  });
  const inline = (...items: unknown[]) => ({ kind: "INLINE", items });

  it("a return refunded on invoice lines: the line's name, its quantity in the line's own unit, its amount", async () => {
    const { model, db } = await paper({ ret: inline() });
    expect(model.rows).toEqual([
      { description: "Cola 12oz", quantity: "24 pcs (2 Cases)", amount: "$100.00" },
    ]);
    expect(model.linesAreBeforeTax).toBe(false);
    expect(db.return.findFirst.mock.calls[0]![0].where).toEqual({ creditNoteId: "cn-1" });
  });

  it.each(["24.000", "2.400"])(
    "staff credited an amount, no return: product and amount, never the worked-out count (%s)",
    async (qty) => {
      const { model } = await paper({
        items: [{ invoiceItemId: "ii-1", amount: "100.00", qty }],
      });
      expect(model.rows).toEqual([{ description: "Cola 12oz", quantity: null, amount: "$100.00" }]);
    },
  );

  it("an old family line stored as its flavor shows the family name, as the invoice paper does", async () => {
    const { model } = await paper({ invoiceLine: { description: "Classic", product: CLASSIC } });
    expect(model.rows[0].description).toBe("Acme Soda - Classic");
  });

  it("made from products (INLINE): each product, pieces and stored subtotal, read by this memo's return", async () => {
    const { model, db } = await paper({
      amount: "24.00",
      items: [],
      ret: inline(
        item({ subtotal: "18.00" }),
        item({ qty: "3.000", subtotal: "6.00", product: CLASSIC }),
      ),
    });
    expect(model.rows).toEqual([
      { description: "Cola 12oz", quantity: "24 pcs", amount: "$18.00" },
      { description: "Acme Soda - Classic", quantity: "3 pcs", amount: "$6.00" },
    ]);
    expect(model.linesAreBeforeTax).toBe(false);
    expect(db.return.findFirst.mock.calls[0]![0].where).toEqual({ creditNoteId: "cn-1" });
  });

  it("INLINE, boxed and taxed: the stored pieces with the sold line's cases, and the tax words", async () => {
    const { model } = await paper({
      amount: "25.98",
      items: [],
      // the sold line is found by its own id, whichever order it was on
      ret: { ...inline(item({ sourceOrderItemId: "ol-1" })), creditTax: "1.98" },
      soldLines: [{ id: "ol-1", productId: "p-1", qty: "24.000", ...CASE_OF_12 }],
    });
    expect(model.rows).toEqual([
      { description: "Cola 12oz", quantity: "24 pcs (2 Cases)", amount: "$24.00" },
    ]);
    expect(model.linesAreBeforeTax).toBe(true);
  });

  it("a legacy line with no split: INLINE counts pieces, a standard return the line's own bare count", async () => {
    const legacy = { items: [item({ sourceOrderItemId: "ol-1" })] };
    const soldLines = [{ id: "ol-1", productId: "p-1", qty: "24.000", unitsPerBox: 12 }];
    const one = await paper({ items: [], soldLines, ret: { kind: "INLINE", ...legacy } });
    expect(one.model.rows[0].quantity).toBe("24 pcs");
    mockRender.mockClear();
    const two = await paper({ items: [], soldLines, ret: { kind: "STANDARD", ...legacy } });
    expect(two.model.rows[0].quantity).toBe("24");
  });

  it("a standard return refunded as one sum (no stored subtotals): names and quantities, no amounts", async () => {
    const { model } = await paper({
      items: [],
      ret: { ...inline(item({ qty: "2.000", subtotal: null })), kind: "STANDARD" },
    });
    expect(model.rows).toEqual([{ description: "Cola 12oz", quantity: "2", amount: null }]);
    expect(model.linesAreBeforeTax).toBe(false);
  });

  it.each([
    ["cut down by an invoice void", { amount: "40.00", ret: inline() }],
    [
      "a hold approved for less",
      { amount: "10.00", items: [], ret: inline(item({ sourceOrderItemId: null })) },
    ],
  ])("%s: name and quantity, no line amount", async (_n, over: Over) => {
    const { model } = await paper(over);
    expect(model.rows).toEqual([
      { description: "Cola 12oz", quantity: expect.stringMatching(/^24 pcs/), amount: null },
    ]);
    expect(model.amount).toBe(`$${over.amount}`);
  });

  it("a stored quantity of 0 prints none", async () => {
    const none = [{ invoiceItemId: "ii-1", amount: "10.00", qty: "0.000" }];
    expect((await paper({ items: none, ret: inline() })).model.rows[0].quantity).toBeNull();
  });

  it("a lump sum, with neither lines nor a return, keeps the one Credit row", async () => {
    const { model } = await paper({ items: [] });
    expect(model.rows).toEqual([{ description: "Credit", quantity: null, amount: "$100.00" }]);
  });
});

describe("credit memo paper: who may ask (W-3658, the invoice's own rules)", () => {
  const guard = new RolesGuard(new Reflector());
  const ctx = (handler: "getPdf" | "sendEmail", role: UserRole) =>
    ({
      getHandler: () => CreditNotesController.prototype[handler],
      getClass: () => CreditNotesController,
      switchToHttp: () => ({ getRequest: () => ({ user: { role } }) }),
    }) as unknown as ExecutionContext;

  it.each(["getPdf", "sendEmail"] as const)("%s: staff pass, driver and customer do not", (h) => {
    const fn = CreditNotesController.prototype[h];
    expect(Reflect.getMetadata(ROLES_KEY, fn)).toEqual([UserRole.OPERATOR]);
    expect((Reflect.getMetadata("__guards__", fn) ?? []).map((g: any) => g.name)).toContain(
      "RolesGuard",
    );
    for (const role of [UserRole.OPERATOR, UserRole.TENANT_ADMIN, UserRole.SUPER_ADMIN]) {
      expect(guard.canActivate(ctx(h, role))).toBe(true);
    }
    for (const role of [UserRole.DRIVER, UserRole.CUSTOMER]) {
      expect(guard.canActivate(ctx(h, role))).toBe(false);
    }
  });

  it("the PDF needs Finance or Orders and the email needs Finance, as the invoice's do", () => {
    expect(Reflect.getMetadata(PERMISSION_KEY, CreditNotesController.prototype.getPdf)).toEqual([
      "FINANCE",
      "ORDERS",
    ]);
    expect(
      Reflect.getMetadata(PERMISSION_KEY, CreditNotesController.prototype.sendEmail),
    ).toBeUndefined();
    expect(Reflect.getMetadata(PERMISSION_KEY, CreditNotesController)).toEqual(["FINANCE"]);
  });
});
