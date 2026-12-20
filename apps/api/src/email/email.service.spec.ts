import { EmailService } from "./email.service";

jest.mock("nodemailer", () => ({ createTransport: jest.fn() }));
// B909: never let a unit test reach the real Resend client — a spec that goes
// red (e.g. a guard regression) must fail on its assertions, not attempt the
// network. The mocked client REFUSES by default (SDK {data, error} shape);
// tests that need a delivery result override `(svc as any).resend.emails.send`.
jest.mock("resend", () => ({
  Resend: jest.fn().mockImplementation(() => ({
    emails: {
      send: jest.fn().mockResolvedValue({
        data: null,
        error: { message: "resend is mocked in unit tests (B909)" },
      }),
    },
  })),
}));
import * as nodemailer from "nodemailer";
import { BRAND } from "../common/brand";

/**
 * R5 — the email layer must be HONEST: `send()` returns `{delivered:false}` (never a
 * silent mock "success") when nothing is configured or a send fails, and it reads the
 * SMTP config from the same SystemConfig `email.*` store the Settings → Email tab
 * writes (the wiring fix). These tests exercise the no-network paths (unconfigured /
 * config-read); real SMTP/Resend delivery is covered by the invoice send-honesty specs.
 */
function makeService(
  opts: {
    resendKey?: string;
    emailFrom?: string;
    systemConfigRows?: any[];
    sendingDomainRow?: any;
    tenantConfig?: any;
    smtpHost?: string;
    smtpPort?: string;
    smtpSecure?: string;
    smtpUser?: string;
    smtpPass?: string;
    adminUser?: any;
    /** email-connect-google PR-3 — defaults to "no mailbox connected", so every pre-existing
     *  test in this file exercises the unchanged tenant-SMTP/platform chain unless a test
     *  explicitly overrides this to exercise the new leading mailbox branch. */
    mailboxSend?: { trySend: jest.Mock };
  } = {},
): EmailService {
  const envMap: Record<string, string | undefined> = {
    RESEND_API_KEY: opts.resendKey,
    EMAIL_FROM: opts.emailFrom,
    SMTP_HOST: opts.smtpHost,
    SMTP_PORT: opts.smtpPort,
    SMTP_SECURE: opts.smtpSecure,
    SMTP_USER: opts.smtpUser,
    SMTP_PASS: opts.smtpPass,
  };
  const config = { get: (k: string) => envMap[k] } as any;
  const prisma = {
    getTenantId: () => "t1",
    // W-1464: the mail wall reads the business class; these specs are not about a test business.
    tenant: { findUnique: jest.fn().mockResolvedValue({ class: "PRODUCTION" }) },
    forTenant: () => ({
      systemConfig: {
        findMany: jest.fn().mockResolvedValue(opts.systemConfigRows ?? []),
        // email.sendingDomain (verified own-domain from-address), Phase 2.
        findFirst: jest.fn().mockResolvedValue(opts.sendingDomainRow ?? null),
      },
    }),
    tenantConfig: { findFirst: jest.fn().mockResolvedValue(opts.tenantConfig ?? null) },
    user: { findFirst: jest.fn().mockResolvedValue(opts.adminUser ?? null) },
  } as any;
  const encryption = { decrypt: (v: string) => v } as any;
  const mailboxSend =
    opts.mailboxSend ??
    ({
      trySend: jest.fn().mockResolvedValue({
        delivered: false,
        transport: "mailbox",
        error: "not_connected",
      }),
    } as any);
  return new EmailService(
    config,
    prisma,
    encryption,
    mailboxSend,
    { record: jest.fn() } as any,
    {} as any,
  );
}

describe("EmailService — honest send (R5)", () => {
  it("send() returns {delivered:false, transport:'none'} when nothing is configured", async () => {
    const svc = makeService();
    const res = await svc.send({ tenantId: null, to: "a@b.com", subject: "x", html: "<p>x</p>" });
    expect(res).toMatchObject({ delivered: false, transport: "none" });
  });

  it("isEmailConfigured() is false with no Resend key and no SMTP config", async () => {
    expect(await makeService().isEmailConfigured()).toBe(false);
  });

  it("isEmailConfigured() is true when the platform Resend key is set", async () => {
    expect(await makeService({ resendKey: "re_test_key" }).isEmailConfigured()).toBe(true);
  });

  it("reads SMTP from the SystemConfig email.* store (Settings → Email wiring fix)", async () => {
    const svc = makeService({
      systemConfigRows: [
        { key: "email.smtpHost", value: "smtp.example.com" },
        { key: "email.smtpUser", value: "user@example.com" },
        { key: "email.smtpPassword", value: "plaintext-legacy-pw" }, // not enc format → passthrough
        { key: "email.smtpPort", value: "587" },
      ],
    });
    expect(await svc.isEmailConfigured()).toBe(true);
  });

  it("tenant-SMTP send transport is created with fail-fast timeouts (invoice-send hang fix)", async () => {
    const sendMail = jest.fn().mockResolvedValue({ messageId: "m1" });
    (nodemailer.createTransport as jest.Mock).mockReturnValue({ sendMail });
    const svc = makeService({
      systemConfigRows: [
        { key: "email.smtpHost", value: "smtp.example.com" },
        { key: "email.smtpUser", value: "user@example.com" },
        { key: "email.smtpPassword", value: "pw" },
        { key: "email.smtpPort", value: "587" },
      ],
    });
    const res = await svc.send({ tenantId: null, to: "a@b.com", subject: "x", html: "<p>x</p>" });
    expect(res).toMatchObject({ delivered: true, transport: "smtp" });
    // Without these, nodemailer waits 2 minutes on an unreachable SMTP host and
    // every invoice send/email request hangs before the Resend fallback.
    expect(nodemailer.createTransport).toHaveBeenCalledWith(
      expect.objectContaining({
        connectionTimeout: 10_000,
        greetingTimeout: 10_000,
        socketTimeout: 15_000,
        dnsTimeout: 10_000,
      }),
    );
  });

  it("ignores a PARTIAL SystemConfig email.* config (no password) and reports unconfigured", async () => {
    const svc = makeService({
      systemConfigRows: [
        { key: "email.smtpHost", value: "smtp.example.com" },
        { key: "email.smtpUser", value: "user@example.com" },
        // no smtpPassword → not usable
      ],
    });
    expect(await svc.isEmailConfigured()).toBe(false);
  });

  // B452 (c) — fail-closed is a promise this codebase makes to every fire-and-forget
  // caller (password reset, account-merge): a misconfigured/absent provider must
  // resolve to a structured result, never reject the promise into the caller.
  it("send() never throws when no provider is configured — resolves to a not-sent result", async () => {
    const svc = makeService();
    await expect(
      svc.send({ tenantId: null, to: "a@b.com", subject: "x", html: "<p>x</p>" }),
    ).resolves.toMatchObject({ delivered: false, transport: "none", error: undefined });
  });

  it("sendTestEmail() never throws when no provider is configured", async () => {
    const svc = makeService();
    await expect(svc.sendTestEmail("a@b.com")).resolves.toMatchObject({ success: false });
  });
});

/**
 * feat/email-invoice-pdf-attachment — `send()`'s `attachments` param is threaded to
 * every transport it can reach (mailbox, tenant SMTP, Resend); `sendPlatform`
 * (security/account mail only) is deliberately untouched — invoice sends never use
 * `senderClass:"platform"`.
 */
describe("EmailService — sentinel recipients refused at the choke point (#2854 B4)", () => {
  // Import sentinels (@imported.local / @placeholder.local) are non-routable. ONE
  // guard at the top of send() covers every caller — the new-device login notice,
  // resetPassword's set-password invite, and future sends — with a configured
  // transport present, proving the refusal is the guard, not "nothing configured".
  it.each(["acme_store@imported.local", "no-email+x@placeholder.local"])(
    "send() to %s is refused before any transport: delivered:false, transport:'none'",
    async (sentinel) => {
      const svc = makeService({ resendKey: "re_test_key" });
      const res = await svc.send({ tenantId: null, to: sentinel, subject: "x", html: "<p>x</p>" });
      expect(res).toMatchObject({ delivered: false, transport: "none" });
      expect(res.error).toMatch(/placeholder address/i);
    },
  );

  it("platform-class sends are refused too — the guard sits before the sendPlatform delegation", async () => {
    const svc = makeService({ resendKey: "re_test_key" });
    const res = await svc.send({
      tenantId: null,
      to: "acme_store@imported.local",
      subject: "x",
      html: "<p>x</p>",
      senderClass: "platform",
    });
    expect(res).toMatchObject({ delivered: false, transport: "none" });
    expect(res.error).toMatch(/placeholder address/i);
  });

  it("sendSetPasswordEmail to a sentinel is refused too — sendPlatform carries its own guard (Opus r2: admin resetPassword of an imported user)", async () => {
    const svc = makeService({ resendKey: "re_test_key" });
    const res = await svc.sendSetPasswordEmail({
      tenantId: null,
      to: "acme_store@imported.local",
      username: "acme_store",
      setPasswordUrl: "https://app.routeflow.info/reset-password?token=abc123",
      expiryHours: 72,
    });
    expect(res).toMatchObject({ delivered: false, transport: "none" });
  });

  it("a real recipient still flows past the guard (unconfigured here → honest R5 refusal, not the placeholder error)", async () => {
    const res = await makeService().send({
      tenantId: null,
      to: "owner@acme.example",
      subject: "x",
      html: "<p>x</p>",
    });
    expect(res.delivered).toBe(false);
    expect(res.error ?? "").not.toMatch(/placeholder address/i);
  });

  it("B911: platform-send logs carry the recipient DOMAIN only, never the full address", async () => {
    const svc = makeService();
    const warnSpy = jest.spyOn((svc as any).logger, "warn");
    await svc.sendPlatform({
      tenantId: null,
      to: "owner@acme.example",
      subject: "x",
      html: "<p>x</p>",
    });
    const logged = warnSpy.mock.calls.map((c) => String(c[0])).join("\n");
    expect(logged).toContain("@acme.example");
    expect(logged).not.toContain("owner@");
  });
});

describe("EmailService — attachments threaded to every transport", () => {
  const smtpRows = () => [
    { key: "email.smtpHost", value: "smtp.example.com" },
    { key: "email.smtpUser", value: "user@example.com" },
    { key: "email.smtpPassword", value: "pw" },
    { key: "email.smtpPort", value: "587" },
  ];
  const attachment = {
    filename: "Invoice-INV-1.pdf",
    content: Buffer.from("pdf"),
    contentType: "application/pdf",
  };

  it("tenant SMTP sendMail receives the attachments array", async () => {
    const sendMail = jest.fn().mockResolvedValue({ messageId: "m1" });
    (nodemailer.createTransport as jest.Mock).mockReturnValue({ sendMail });
    const svc = makeService({ systemConfigRows: smtpRows() });

    await svc.send({
      tenantId: null,
      to: "a@b.com",
      subject: "x",
      html: "<p>x</p>",
      attachments: [attachment],
    });

    expect(sendMail).toHaveBeenCalledWith(expect.objectContaining({ attachments: [attachment] }));
  });

  it("Resend receives a filename/content-only attachment (its SDK shape)", async () => {
    const svc = makeService({ resendKey: "re_test" });
    const sendSpy = jest.fn().mockResolvedValue({ data: { id: "eml_1" }, error: null });
    (svc as any).resend.emails.send = sendSpy;

    await svc.send({
      tenantId: null,
      to: "a@b.com",
      subject: "x",
      html: "<p>x</p>",
      attachments: [attachment],
    });

    expect(sendSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        attachments: [{ filename: attachment.filename, content: attachment.content }],
      }),
    );
  });

  it("the connected-mailbox transport receives the attachments array", async () => {
    const trySend = jest.fn().mockResolvedValue({ delivered: false, transport: "mailbox" });
    const svc = makeService({ mailboxSend: { trySend } });

    await svc.send({
      tenantId: null,
      to: "a@b.com",
      subject: "x",
      html: "<p>x</p>",
      attachments: [attachment],
    });

    expect(trySend).toHaveBeenCalledWith(
      "t1",
      expect.objectContaining({ attachments: [attachment] }),
    );
  });

  it("sendInvoice wraps its single `attachment` param into send()'s `attachments` array", async () => {
    const svc = makeService();
    const sendSpy = jest
      .spyOn(svc, "send")
      .mockResolvedValue({ delivered: true, transport: "smtp" } as any);

    await svc.sendInvoice({
      to: "buyer@example.com",
      customerName: "Acme Buyer",
      invoiceNumber: "INV-1",
      invoiceId: "inv-1",
      issueDate: "Jan 1, 2026",
      dueDate: "Jan 31, 2026",
      total: 100,
      items: [],
      attachment,
    } as any);

    expect(sendSpy).toHaveBeenCalledWith(expect.objectContaining({ attachments: [attachment] }));
  });

  it("sendInvoice omits `attachments` when no attachment was built (link-only fallback)", async () => {
    const svc = makeService();
    const sendSpy = jest
      .spyOn(svc, "send")
      .mockResolvedValue({ delivered: true, transport: "smtp" } as any);

    await svc.sendInvoice({
      to: "buyer@example.com",
      customerName: "Acme Buyer",
      invoiceNumber: "INV-1",
      invoiceId: "inv-1",
      issueDate: "Jan 1, 2026",
      dueDate: "Jan 31, 2026",
      total: 100,
      items: [],
    } as any);

    expect(sendSpy).toHaveBeenCalledWith(expect.objectContaining({ attachments: undefined }));
  });

  // I-120 (SA-861 rule 8): the ONE completion email of "Complete at counter".
  it("sendInvoice with `completion`: the order-complete subject + intro, and every invoice of the order attached", async () => {
    const svc = makeService();
    const sendSpy = jest
      .spyOn(svc, "send")
      .mockResolvedValue({ delivered: true, transport: "smtp" } as any);
    const second = { ...attachment, filename: "Invoice-INV-2.pdf" };

    await svc.sendInvoice({
      to: "buyer@example.com",
      customerName: "Acme Buyer",
      invoiceNumber: "INV-1",
      invoiceId: "inv-1",
      issueDate: "Jan 1, 2026",
      dueDate: "Jan 31, 2026",
      total: 100,
      items: [],
      attachment,
      completion: { orderNumber: "ORD-7" },
      extraAttachments: [second],
    } as any);

    const sent = sendSpy.mock.calls[0][0] as any;
    expect(sent.subject).toBe("Your order ORD-7 is complete — invoice attached");
    expect(sent.attachments).toEqual([attachment, second]);
    expect(sent.html).toContain("Your order is complete");
    expect(sent.text).toContain("Your order is complete");
  });

  it("sendInvoice without `completion` keeps today's subject (guard)", async () => {
    const svc = makeService();
    const sendSpy = jest
      .spyOn(svc, "send")
      .mockResolvedValue({ delivered: true, transport: "smtp" } as any);
    await svc.sendInvoice({
      to: "buyer@example.com",
      customerName: "Acme Buyer",
      invoiceNumber: "INV-1",
      invoiceId: "inv-1",
      issueDate: "Jan 1, 2026",
      dueDate: "Jan 31, 2026",
      total: 100,
      items: [],
    } as any);
    expect((sendSpy.mock.calls[0][0] as any).subject).toBe("Invoice INV-1");
  });

  // B1372 (SA-1177 K2): a sent invoice an edit turned back into a draft is re-issued as the updated copy, never silently.
  const changedLine = (n: string) =>
    `Invoice ${n} changed since we last sent it. This is the updated copy.`;
  const base = {
    to: "buyer@example.com",
    customerName: "Acme Buyer",
    invoiceNumber: "INV-1",
    invoiceId: "inv-1",
    issueDate: "Jan 1, 2026",
    dueDate: "Jan 31, 2026",
    total: 100,
    items: [],
  };

  it("B1372 K2: the completion email names each invoice that changed since it was last sent (html and text)", async () => {
    const svc = makeService();
    const sendSpy = jest
      .spyOn(svc, "send")
      .mockResolvedValue({ delivered: true, transport: "smtp" } as any);
    await svc.sendInvoice({
      ...base,
      completion: { orderNumber: "ORD-7" },
      changedSinceSent: ["INV-1", "INV-1-R1"],
    } as any);
    const sent = sendSpy.mock.calls[0][0] as any;
    for (const n of ["INV-1", "INV-1-R1"]) {
      expect(sent.html).toContain(changedLine(n));
      expect(sent.text).toContain(changedLine(n));
    }
  });

  it("B1372 K2: nothing changed since the last send (or a reminder): no changed line", async () => {
    const svc = makeService();
    const sendSpy = jest
      .spyOn(svc, "send")
      .mockResolvedValue({ delivered: true, transport: "smtp" } as any);
    await svc.sendInvoice({ ...base, changedSinceSent: [] } as any);
    await svc.sendInvoice({ ...base, isReminder: true, changedSinceSent: ["INV-1"] } as any);
    for (const [sent] of sendSpy.mock.calls as any[]) {
      expect(sent.html).not.toContain("changed since we last sent it");
      expect(sent.text).not.toContain("changed since we last sent it");
    }
  });
});

/**
 * B452 (a) — the tenant-branded sender fallback must never hard-code a domain
 * RouteFlow doesn't own. Previously `getTenantFromAddress()` fell back to a literal
 * "noreply@routeflow.app" (the real domain is routeflow.info) whenever a tenant had
 * a businessName but no From-email configured under Settings → Email.
 *
 * B452 followups (c) — 9b's review of #789 caught that the fix above went too far:
 * it rode the PLATFORM's own verified EMAIL_FROM address, but this fallback fires
 * on the TENANT-OWN-SMTP send path — the message is physically transmitted through
 * the tenant's mail server (`emailCfg.user`), not the platform's, so a platform
 * From address there is exactly the SPF/DKIM/DMARC misalignment those checks exist
 * to catch. It must use the tenant's own authenticated SMTP user instead.
 */
describe("EmailService — sender resolver never hard-codes a domain (B452)", () => {
  it("tenant SMTP send with no fromEmail configured uses the tenant's OWN authenticated SMTP user, never the platform address (B452 followups c)", async () => {
    const sendMail = jest.fn().mockResolvedValue({ messageId: "m1" });
    (nodemailer.createTransport as jest.Mock).mockReturnValue({ sendMail });
    const svc = makeService({
      emailFrom: "RouteFlow <noreply@routeflow.info>",
      systemConfigRows: [
        { key: "email.smtpHost", value: "smtp.example.com" },
        { key: "email.smtpUser", value: "user@example.com" },
        { key: "email.smtpPassword", value: "pw" },
        { key: "email.smtpPort", value: "587" },
      ],
      // No smtpFromEmail on TenantConfig — only a businessName — is exactly the
      // fallback branch that used to hard-code routeflow.app, then the platform address.
      tenantConfig: { businessName: "Acme Co" },
    });

    const res = await svc.send({ tenantId: null, to: "a@b.com", subject: "x", html: "<p>x</p>" });

    expect(res).toMatchObject({ delivered: true, transport: "smtp" });
    // The tenant's own authenticated mailbox (email.smtpUser), not the platform's
    // EMAIL_FROM — the SMTP transport authenticated as user@example.com, so that's
    // the only address that won't SPF/DKIM/DMARC-fail.
    expect(sendMail).toHaveBeenCalledWith(
      expect.objectContaining({ from: "Acme Co <user@example.com>" }),
    );
    const sentFrom = sendMail.mock.calls[0][0].from as string;
    expect(sentFrom).not.toMatch(/routeflow\.app/);
    expect(sentFrom).not.toMatch(/routeflow\.info/);
  });

  it("falls back to the bare tenant SMTP user when the tenant has no businessName either (B452 followups c)", async () => {
    const sendMail = jest.fn().mockResolvedValue({ messageId: "m1" });
    (nodemailer.createTransport as jest.Mock).mockReturnValue({ sendMail });
    const svc = makeService({
      emailFrom: "RouteFlow <noreply@routeflow.info>",
      systemConfigRows: [
        { key: "email.smtpHost", value: "smtp.example.com" },
        { key: "email.smtpUser", value: "user@example.com" },
        { key: "email.smtpPassword", value: "pw" },
        { key: "email.smtpPort", value: "587" },
      ],
      tenantConfig: null,
    });

    await svc.send({ tenantId: null, to: "a@b.com", subject: "x", html: "<p>x</p>" });

    expect(sendMail).toHaveBeenCalledWith(expect.objectContaining({ from: "user@example.com" }));
  });
});

/**
 * B468 — `getTenantFromAddress`'s smtpUser fallback used the tenant's SMTP
 * AUTH username raw. That username is not guaranteed to be an email address
 * at all (SendGrid's literal "apikey", an AWS SES access-key id), and even
 * when it looks address-shaped it's operator/DB-sourced input that reached
 * a From header with no CRLF sanitization. Both are now gated the same way
 * businessName already was.
 */
describe("EmailService — B468: tenant SMTP From only uses smtpUser when it's a valid address", () => {
  it("an SMTP auth username that isn't an email address (SendGrid's 'apikey') never becomes the From — delivered:false with Settings guidance, no send attempted", async () => {
    const sendMail = jest.fn();
    (nodemailer.createTransport as jest.Mock).mockReturnValue({ sendMail });
    const svc = makeService({
      systemConfigRows: [
        { key: "email.smtpHost", value: "smtp.sendgrid.net" },
        { key: "email.smtpUser", value: "apikey" },
        { key: "email.smtpPassword", value: "SG.xxxxxxxxxxxx" },
        { key: "email.smtpPort", value: "587" },
      ],
    });

    const res = await svc.send({ tenantId: null, to: "a@b.com", subject: "x", html: "<p>x</p>" });

    expect(res).toMatchObject({
      delivered: false,
      transport: "smtp",
      error: "Set a From email in Settings → Email",
    });
    expect(sendMail).not.toHaveBeenCalled();
  });

  it("an AWS SES access-key id ('AKIA...', no @) is rejected the same way", async () => {
    const sendMail = jest.fn();
    (nodemailer.createTransport as jest.Mock).mockReturnValue({ sendMail });
    const svc = makeService({
      systemConfigRows: [
        { key: "email.smtpHost", value: "email-smtp.us-east-1.amazonaws.com" },
        { key: "email.smtpUser", value: "AKIAIOSFODNN7EXAMPLE" },
        { key: "email.smtpPassword", value: "secret-key" },
        { key: "email.smtpPort", value: "587" },
      ],
    });

    const res = await svc.send({ tenantId: null, to: "a@b.com", subject: "x", html: "<p>x</p>" });

    expect(res).toMatchObject({ delivered: false, transport: "smtp" });
    expect(sendMail).not.toHaveBeenCalled();
  });

  it("a CRLF-injected smtpUser is rejected outright, never smuggled into the From header", async () => {
    const sendMail = jest.fn();
    (nodemailer.createTransport as jest.Mock).mockReturnValue({ sendMail });
    const svc = makeService({
      systemConfigRows: [
        { key: "email.smtpHost", value: "smtp.example.com" },
        { key: "email.smtpUser", value: "user@example.com\r\nBcc: attacker@evil.com" },
        { key: "email.smtpPassword", value: "pw" },
        { key: "email.smtpPort", value: "587" },
      ],
    });

    const res = await svc.send({ tenantId: null, to: "a@b.com", subject: "x", html: "<p>x</p>" });

    expect(res).toMatchObject({
      delivered: false,
      error: "Set a From email in Settings → Email",
    });
    expect(sendMail).not.toHaveBeenCalled();
  });

  it("a genuinely valid smtpUser address is unaffected — still becomes the From, exactly as before", async () => {
    const sendMail = jest.fn().mockResolvedValue({ messageId: "m1" });
    (nodemailer.createTransport as jest.Mock).mockReturnValue({ sendMail });
    const svc = makeService({
      systemConfigRows: [
        { key: "email.smtpHost", value: "smtp.example.com" },
        { key: "email.smtpUser", value: "billing@tenant.com" },
        { key: "email.smtpPassword", value: "pw" },
        { key: "email.smtpPort", value: "587" },
      ],
    });

    const res = await svc.send({ tenantId: null, to: "a@b.com", subject: "x", html: "<p>x</p>" });

    expect(res).toMatchObject({ delivered: true, transport: "smtp" });
    expect(sendMail).toHaveBeenCalledWith(expect.objectContaining({ from: "billing@tenant.com" }));
  });
});

/**
 * B452 (d) — owner ruling 2026-09-16: the PLATFORM sender is Google Workspace SMTP,
 * not Resend. SMTP_HOST/PORT/SECURE/USER/PASS configure the platform transport;
 * it is selected over Resend whenever set, and the two are never both attempted for
 * the same send.
 */
describe("EmailService — platform SMTP transport (B452 owner ruling 2026-09-16)", () => {
  it("isEmailConfigured() is true when platform SMTP is set and no Resend key exists", async () => {
    const svc = makeService({
      smtpHost: "smtp.gmail.com",
      smtpUser: "noreply@routeflow.info",
      smtpPass: "app-pw",
    });
    expect(await svc.isEmailConfigured()).toBe(true);
  });

  it("sends via platform SMTP (not Resend) when SMTP_HOST is set, even if RESEND_API_KEY is also set", async () => {
    const sendMail = jest.fn().mockResolvedValue({ messageId: "plat-1" });
    (nodemailer.createTransport as jest.Mock).mockReturnValue({ sendMail });
    const svc = makeService({
      emailFrom: "RouteFlow <noreply@routeflow.info>",
      smtpHost: "smtp.gmail.com",
      smtpPort: "587",
      smtpSecure: "false",
      smtpUser: "noreply@routeflow.info",
      smtpPass: "app-pw",
      resendKey: "re_should_be_ignored",
    });
    // No Resend client should even exist — never both transports active.
    expect((svc as any).resend).toBeNull();

    const res = await svc.send({ tenantId: null, to: "a@b.com", subject: "x", html: "<p>x</p>" });

    expect(res).toMatchObject({ delivered: true, transport: "smtp", id: "plat-1" });
    expect(nodemailer.createTransport).toHaveBeenCalledWith(
      expect.objectContaining({
        host: "smtp.gmail.com",
        port: 587,
        secure: false,
        requireTLS: true,
      }),
    );
    expect(sendMail).toHaveBeenCalledWith(
      expect.objectContaining({ from: "RouteFlow <noreply@routeflow.info>", to: "a@b.com" }),
    );
  });

  it("platform SMTP failure is honest (delivered:false) and never throws, with no Resend to rescue it", async () => {
    const gmailAuthError = Object.assign(new Error("Invalid login: 535-5.7.8"), {
      code: "EAUTH",
      responseCode: 535,
    });
    (nodemailer.createTransport as jest.Mock).mockReturnValue({
      sendMail: jest.fn().mockRejectedValue(gmailAuthError),
    });
    const svc = makeService({
      smtpHost: "smtp.gmail.com",
      smtpUser: "noreply@routeflow.info",
      smtpPass: "wrong-pw",
    });

    const res = await svc.send({ tenantId: null, to: "a@b.com", subject: "x", html: "<p>x</p>" });

    expect(res.delivered).toBe(false);
    expect(res.transport).toBe("smtp");
    expect(res.smtpFallbackReason).toMatch(/App Password|password/i);
  });

  it("falls back to Resend when SMTP_HOST is not set but RESEND_API_KEY is", async () => {
    const svc = makeService({ resendKey: "re_test" });
    expect((svc as any).platformSmtp).toBeNull();
    expect((svc as any).resend).not.toBeNull();
  });
});

/**
 * Opus review of B452 (2026-09-16) — MAJOR findings, fixed here with failing-first tests.
 */
describe("EmailService — B452 review fixes: partial SMTP config never disables Resend", () => {
  it("ignores a partial platform SMTP config (host set, user/pass missing) and falls through to Resend", async () => {
    const svc = makeService({ smtpHost: "smtp.gmail.com", resendKey: "re_test" });
    expect((svc as any).platformSmtp).toBeNull();
    expect((svc as any).resend).not.toBeNull();
    expect(await svc.isEmailConfigured()).toBe(true);
  });

  it("ignores a partial platform SMTP config (user set, pass missing) even with no Resend key", async () => {
    const svc = makeService({ smtpHost: "smtp.gmail.com", smtpUser: "noreply@routeflow.info" });
    expect((svc as any).platformSmtp).toBeNull();
    expect(await svc.isEmailConfigured()).toBe(false);
  });

  it("only selects platform SMTP when host, user, AND pass are all present", async () => {
    const svc = makeService({
      smtpHost: "smtp.gmail.com",
      smtpUser: "noreply@routeflow.info",
      smtpPass: "app-pw",
      resendKey: "re_should_be_ignored",
    });
    expect((svc as any).platformSmtp).not.toBeNull();
    expect((svc as any).resend).toBeNull();
  });
});

describe("EmailService — B452 review fixes: EMAIL_FROM derivation + tenant branding on platform SMTP", () => {
  it("derives the sender from SMTP_USER when EMAIL_FROM is unset but platform SMTP is fully configured", async () => {
    const svc = makeService({
      smtpHost: "smtp.gmail.com",
      smtpUser: "noreply@routeflow.info",
      smtpPass: "app-pw",
    });
    expect((svc as any).platformFrom).toBe("RouteFlow <noreply@routeflow.info>");
  });

  it("keeps the built-in Resend-style default when platform SMTP is not configured at all", async () => {
    const svc = makeService({ resendKey: "re_test" });
    expect((svc as any).platformFrom).toBe("RouteFlow <invoices@send.routeflow.info>");
  });

  it("platform SMTP sends carry the tenant's brand, not just the bare platform address", async () => {
    const sendMail = jest.fn().mockResolvedValue({ messageId: "m1" });
    (nodemailer.createTransport as jest.Mock).mockReturnValue({ sendMail });
    const svc = makeService({
      emailFrom: "RouteFlow <noreply@routeflow.info>",
      smtpHost: "smtp.gmail.com",
      smtpUser: "noreply@routeflow.info",
      smtpPass: "app-pw",
      tenantConfig: { businessName: "Acme Co" },
    });

    await svc.send({ tenantId: null, to: "buyer@x.com", subject: "x", html: "<p>x</p>" });

    expect(sendMail).toHaveBeenCalledWith(
      expect.objectContaining({ from: "Acme Co via RouteFlow <noreply@routeflow.info>" }),
    );
  });

  it("platform SMTP falls back to the bare platform address with no tenant context", async () => {
    const sendMail = jest.fn().mockResolvedValue({ messageId: "m1" });
    (nodemailer.createTransport as jest.Mock).mockReturnValue({ sendMail });
    const svc = makeService({
      emailFrom: "RouteFlow <noreply@routeflow.info>",
      smtpHost: "smtp.gmail.com",
      smtpUser: "noreply@routeflow.info",
      smtpPass: "app-pw",
    });
    (svc as any).prisma.getTenantId = () => null;

    await svc.send({ tenantId: null, to: "buyer@x.com", subject: "x", html: "<p>x</p>" });

    expect(sendMail).toHaveBeenCalledWith(
      expect.objectContaining({ from: "RouteFlow <noreply@routeflow.info>" }),
    );
  });
});

describe("EmailService — B452 review fixes: From-header injection via businessName", () => {
  // The sanitizer strips the STRUCTURAL `< > "` characters (matching the pre-existing
  // getResendFrom() convention) — that's what prevents header injection: a mail parser
  // can only ever find ONE addr-spec (the platform's own, at the end), no matter what
  // the tenant puts in businessName. It does not scrub email-shaped text from the
  // display name entirely — that's cosmetic, not a security property.

  // B452 followups (a) — 9b's review: `< > "` alone don't stop CRLF injection. A
  // businessName carrying a raw `\r\n` could smuggle a second header (e.g. a forged
  // `Bcc:` or `Subject:` line) into the raw SMTP message once nodemailer folds the
  // From string into headers.
  it("strips \\r\\n from businessName — no smuggled header line survives into From (B452 followups a)", async () => {
    const sendMail = jest.fn().mockResolvedValue({ messageId: "m1" });
    (nodemailer.createTransport as jest.Mock).mockReturnValue({ sendMail });
    const svc = makeService({
      emailFrom: "RouteFlow <noreply@routeflow.info>",
      smtpHost: "smtp.gmail.com",
      smtpUser: "noreply@routeflow.info",
      smtpPass: "app-pw",
      tenantConfig: { businessName: "Acme\r\nBcc: attacker@evil.com" },
    });

    await svc.send({ tenantId: null, to: "buyer@x.com", subject: "x", html: "<p>x</p>" });

    const from = (sendMail.mock.calls[0][0] as any).from as string;
    expect(from).not.toMatch(/[\r\n]/);
    expect(from).toBe("Acme Bcc: attacker@evil.com via RouteFlow <noreply@routeflow.info>");
  });

  it("sanitizes businessName on the platform-SMTP branded From — exactly one address survives", async () => {
    const sendMail = jest.fn().mockResolvedValue({ messageId: "m1" });
    (nodemailer.createTransport as jest.Mock).mockReturnValue({ sendMail });
    const svc = makeService({
      emailFrom: "RouteFlow <noreply@routeflow.info>",
      smtpHost: "smtp.gmail.com",
      smtpUser: "noreply@routeflow.info",
      smtpPass: "app-pw",
      tenantConfig: { businessName: "Acme <evil@attacker.com>" },
    });

    await svc.send({ tenantId: null, to: "buyer@x.com", subject: "x", html: "<p>x</p>" });

    const from = (sendMail.mock.calls[0][0] as any).from as string;
    expect(from).toBe("Acme evil@attacker.com via RouteFlow <noreply@routeflow.info>");
    expect(from.match(/</g)).toHaveLength(1);
    expect(from.match(/>/g)).toHaveLength(1);
    // The one surviving address is the platform's own — not the injected one.
    expect(from.match(/<([^>]+)>/)?.[1]).toBe("noreply@routeflow.info");
  });

  it("sanitizes businessName on the tenant-SMTP fallback From too — exactly one address survives, and it's the tenant's own SMTP user (B452 followups c)", async () => {
    const sendMail = jest.fn().mockResolvedValue({ messageId: "m1" });
    (nodemailer.createTransport as jest.Mock).mockReturnValue({ sendMail });
    const svc = makeService({
      emailFrom: "RouteFlow <noreply@routeflow.info>",
      systemConfigRows: [
        { key: "email.smtpHost", value: "smtp.example.com" },
        { key: "email.smtpUser", value: "user@example.com" },
        { key: "email.smtpPassword", value: "pw" },
        { key: "email.smtpPort", value: "587" },
      ],
      tenantConfig: { businessName: "Acme <evil@attacker.com>" },
    });

    await svc.send({ tenantId: null, to: "a@b.com", subject: "x", html: "<p>x</p>" });

    const from = (sendMail.mock.calls[0][0] as any).from as string;
    expect(from).toBe("Acme evil@attacker.com <user@example.com>");
    expect(from.match(/</g)).toHaveLength(1);
    expect(from.match(/>/g)).toHaveLength(1);
    // The one surviving address is the tenant's OWN authenticated SMTP user —
    // never the platform's — the mail is physically sent through it.
    expect(from.match(/<([^>]+)>/)?.[1]).toBe("user@example.com");
  });
});

describe("EmailService — B452 review fixes: replyTo falls back to the tenant admin", () => {
  it("uses the tenant admin's email when no customerEmail/smtpFromEmail is configured", async () => {
    const sendMail = jest.fn().mockResolvedValue({ messageId: "m1" });
    (nodemailer.createTransport as jest.Mock).mockReturnValue({ sendMail });
    const svc = makeService({
      systemConfigRows: [
        { key: "email.smtpHost", value: "smtp.example.com" },
        { key: "email.smtpUser", value: "user@example.com" },
        { key: "email.smtpPassword", value: "pw" },
        { key: "email.smtpPort", value: "587" },
      ],
      tenantConfig: { businessName: "Acme Co" },
      adminUser: { email: "admin@acme.com" },
    });

    await svc.send({ tenantId: null, to: "a@b.com", subject: "x", html: "<p>x</p>" });

    expect(sendMail).toHaveBeenCalledWith(expect.objectContaining({ replyTo: "admin@acme.com" }));
  });

  it("stays undefined when no admin user exists either", async () => {
    const sendMail = jest.fn().mockResolvedValue({ messageId: "m1" });
    (nodemailer.createTransport as jest.Mock).mockReturnValue({ sendMail });
    const svc = makeService({
      systemConfigRows: [
        { key: "email.smtpHost", value: "smtp.example.com" },
        { key: "email.smtpUser", value: "user@example.com" },
        { key: "email.smtpPassword", value: "pw" },
        { key: "email.smtpPort", value: "587" },
      ],
      tenantConfig: { businessName: "Acme Co" },
    });

    await svc.send({ tenantId: null, to: "a@b.com", subject: "x", html: "<p>x</p>" });

    expect(sendMail).toHaveBeenCalledWith(expect.objectContaining({ replyTo: undefined }));
  });

  // B452 followups (b) — 9b's review: the tenant-admin fallback query had no
  // status filter (could pick a deactivated admin's stale email) and no
  // orderBy (arbitrary pick among multiple ACTIVE admins).
  it("filters the tenant-admin fallback to status: ACTIVE, ordered by createdAt asc (B452 followups b)", async () => {
    const sendMail = jest.fn().mockResolvedValue({ messageId: "m1" });
    (nodemailer.createTransport as jest.Mock).mockReturnValue({ sendMail });
    const svc = makeService({
      systemConfigRows: [
        { key: "email.smtpHost", value: "smtp.example.com" },
        { key: "email.smtpUser", value: "user@example.com" },
        { key: "email.smtpPassword", value: "pw" },
        { key: "email.smtpPort", value: "587" },
      ],
      tenantConfig: { businessName: "Acme Co" },
      adminUser: { email: "admin@acme.com" },
    });

    await svc.send({ tenantId: null, to: "a@b.com", subject: "x", html: "<p>x</p>" });

    expect((svc as any).prisma.user.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          role: "TENANT_ADMIN",
          deletedAt: null,
          status: "ACTIVE",
        }),
        orderBy: { createdAt: "asc" },
      }),
    );
  });
});

describe("EmailService — B452 review fixes: SMTP_SECURE/SMTP_PORT parsing", () => {
  it("accepts '1' and 'yes' as truthy for SMTP_SECURE, not only the literal 'true'", async () => {
    const svc1 = makeService({ smtpHost: "h", smtpUser: "u", smtpPass: "p", smtpSecure: "1" });
    const svc2 = makeService({ smtpHost: "h", smtpUser: "u", smtpPass: "p", smtpSecure: "yes" });
    expect((svc1 as any).platformSmtp.secure).toBe(true);
    expect((svc2 as any).platformSmtp.secure).toBe(true);
  });

  it("falls back to port 587 for a non-positive-integer SMTP_PORT", async () => {
    const svc = makeService({
      smtpHost: "h",
      smtpUser: "u",
      smtpPass: "p",
      smtpPort: "not-a-number",
    });
    expect((svc as any).platformSmtp.port).toBe(587);
  });

  it("falls back to port 587 for a negative or zero SMTP_PORT", async () => {
    const svc = makeService({ smtpHost: "h", smtpUser: "u", smtpPass: "p", smtpPort: "-1" });
    expect((svc as any).platformSmtp.port).toBe(587);
  });
});

describe("EmailService — B452 review fixes: addSendingDomain / getSendingDomainStatus with platform SMTP", () => {
  it("getSendingDomainStatus reports platformConfigured true when platform SMTP is active (no Resend)", async () => {
    const svc = makeService({ smtpHost: "h", smtpUser: "u", smtpPass: "p" });
    expect((await svc.getSendingDomainStatus()).platformConfigured).toBe(true);
  });

  it("addSendingDomain says own-domain sending is Resend-only when platform SMTP is active", async () => {
    const svc = makeService({ smtpHost: "h", smtpUser: "u", smtpPass: "p" });
    await expect(svc.addSendingDomain("mail.acme.com")).rejects.toThrow(/Resend-only/i);
  });

  it("addSendingDomain keeps the generic message when neither transport is configured", async () => {
    const svc = makeService();
    await expect(svc.addSendingDomain("mail.acme.com")).rejects.toThrow(/isn't set up yet/i);
  });
});

/**
 * WP4 — fail-securely on STARTTLS-less 587: a 587 server that won't offer STARTTLS is
 * accepting the tenant's password in cleartext, so `requireTLS: port===587 && !secure`
 * is set on both transports (mirrors the pre-save verify transport tested separately in
 * `email-smtp-verify.spec.ts`).
 */
describe("EmailService — requireTLS (fail-secure on 587 without SSL)", () => {
  const smtpRows = (port: string, secure: string) => [
    { key: "email.smtpHost", value: "smtp.example.com" },
    { key: "email.smtpUser", value: "user@example.com" },
    { key: "email.smtpPassword", value: "pw" },
    { key: "email.smtpPort", value: port },
    { key: "email.smtpSecure", value: secure },
  ];

  it("sets requireTLS on the SEND transport for 587 with secure off", async () => {
    const sendMail = jest.fn().mockResolvedValue({ messageId: "m1" });
    (nodemailer.createTransport as jest.Mock).mockReturnValue({ sendMail });
    const svc = makeService({ systemConfigRows: smtpRows("587", "false") });

    await svc.send({ tenantId: null, to: "a@b.com", subject: "x", html: "<p>x</p>" });

    expect(nodemailer.createTransport).toHaveBeenCalledWith(
      expect.objectContaining({ port: 587, secure: false, requireTLS: true }),
    );
  });

  it("does NOT set requireTLS on the SEND transport for 465 with secure on", async () => {
    const sendMail = jest.fn().mockResolvedValue({ messageId: "m1" });
    (nodemailer.createTransport as jest.Mock).mockReturnValue({ sendMail });
    const svc = makeService({ systemConfigRows: smtpRows("465", "true") });

    await svc.send({ tenantId: null, to: "a@b.com", subject: "x", html: "<p>x</p>" });

    expect(nodemailer.createTransport).toHaveBeenCalledWith(
      expect.objectContaining({ port: 465, secure: true, requireTLS: false }),
    );
  });
});

/**
 * WP4 — `smtpFallbackReason`: mapSmtpError(...) is captured at the SMTP catch and must
 * ride along on EVERY branch that follows it (Resend rescue, both-fail, no-Resend) — the
 * Resend-rescue case is exactly the one where, before this, nobody learned their own
 * tenant SMTP was broken because `delivered:true` looked like nothing was wrong.
 */
describe("EmailService — smtpFallbackReason (mapped SMTP diagnostic on every branch)", () => {
  const smtpRows = () => [
    { key: "email.smtpHost", value: "smtp.office365.com" },
    { key: "email.smtpUser", value: "user@example.com" },
    { key: "email.smtpPassword", value: "pw" },
    { key: "email.smtpPort", value: "587" },
    { key: "email.smtpSecure", value: "false" },
  ];
  // The M365 disabled-Authenticated-SMTP fixture (5.7.139) — the exact failure the
  // BYO-SMTP-first direction is meant to catch and explain.
  const m365AuthError = () =>
    Object.assign(
      new Error(
        "535 5.7.139 Authentication unsuccessful, SmtpClientAuthentication is disabled for the Tenant.",
      ),
      { code: "EAUTH", responseCode: 535 },
    );

  it("SMTP fails + Resend rescues ⇒ delivered:true WITH the mapped smtpFallbackReason", async () => {
    const sendMail = jest.fn().mockRejectedValue(m365AuthError());
    (nodemailer.createTransport as jest.Mock).mockReturnValue({ sendMail });
    const svc = makeService({ resendKey: "re_test", systemConfigRows: smtpRows() });
    (svc as any).resend.emails.send = jest
      .fn()
      .mockResolvedValue({ data: { id: "eml_1" }, error: null });

    const res = await svc.send({ tenantId: null, to: "a@b.com", subject: "x", html: "<p>x</p>" });

    expect(res).toMatchObject({ delivered: true, transport: "resend" });
    expect(res.smtpFallbackReason).toMatch(/Authenticated SMTP/);
    // The From identity silently changed too (tenant mailbox → platform address) —
    // that must ride along so the operator-facing toast can disclose it, not bury it.
    expect(res.fromAddress).toBe("invoices@send.routeflow.info");
  });

  it("both SMTP and Resend fail ⇒ delivered:false, but the mapped smtpFallbackReason is still present", async () => {
    const sendMail = jest.fn().mockRejectedValue(m365AuthError());
    (nodemailer.createTransport as jest.Mock).mockReturnValue({ sendMail });
    const svc = makeService({ resendKey: "re_test", systemConfigRows: smtpRows() });
    (svc as any).resend.emails.send = jest
      .fn()
      .mockResolvedValue({ data: null, error: { message: "domain not verified" } });

    const res = await svc.send({ tenantId: null, to: "a@b.com", subject: "x", html: "<p>x</p>" });

    expect(res).toMatchObject({
      delivered: false,
      transport: "resend",
      error: "domain not verified",
    });
    expect(res.smtpFallbackReason).toMatch(/Authenticated SMTP/);
  });

  it("SMTP fails with no Resend configured ⇒ delivered:false, transport:'smtp', mapped smtpFallbackReason", async () => {
    const sendMail = jest.fn().mockRejectedValue(m365AuthError());
    (nodemailer.createTransport as jest.Mock).mockReturnValue({ sendMail });
    const svc = makeService({ systemConfigRows: smtpRows() }); // no resendKey → no rescue

    const res = await svc.send({ tenantId: null, to: "a@b.com", subject: "x", html: "<p>x</p>" });

    expect(res).toMatchObject({ delivered: false, transport: "smtp" });
    expect(res.smtpFallbackReason).toMatch(/Authenticated SMTP/);
  });
});

/**
 * WP4 — `sendTestEmail` must never fall back to the generic message when a mapped
 * reason exists: a mapped failure is more actionable, and a Resend-rescued delivery
 * must say BOTH "it arrived" and "your own SMTP is broken", not just the former.
 */
describe("EmailService.sendTestEmail — mapped reason over generic text", () => {
  const smtpRows = () => [
    { key: "email.smtpHost", value: "smtp.office365.com" },
    { key: "email.smtpUser", value: "user@example.com" },
    { key: "email.smtpPassword", value: "pw" },
    { key: "email.smtpPort", value: "587" },
    { key: "email.smtpSecure", value: "false" },
  ];
  const m365AuthError = () =>
    Object.assign(
      new Error(
        "535 5.7.139 Authentication unsuccessful, SmtpClientAuthentication is disabled for the Tenant.",
      ),
      { code: "EAUTH", responseCode: 535 },
    );

  it("SMTP fails + no Resend ⇒ success:false with the MAPPED message, not the generic one", async () => {
    const sendMail = jest.fn().mockRejectedValue(m365AuthError());
    (nodemailer.createTransport as jest.Mock).mockReturnValue({ sendMail });
    const svc = makeService({ systemConfigRows: smtpRows() });

    const res = await svc.sendTestEmail("a@b.com");

    expect(res.success).toBe(false);
    expect(res.message).toMatch(/Authenticated SMTP/);
    expect(res.message).not.toMatch(/Failed to send test email/);
  });

  it("SMTP fails + Resend delivers ⇒ success:true with the mapped SMTP reason APPENDED", async () => {
    const sendMail = jest.fn().mockRejectedValue(m365AuthError());
    (nodemailer.createTransport as jest.Mock).mockReturnValue({ sendMail });
    const svc = makeService({ resendKey: "re_test", systemConfigRows: smtpRows() });
    (svc as any).resend.emails.send = jest
      .fn()
      .mockResolvedValue({ data: { id: "eml_1" }, error: null });

    const res = await svc.sendTestEmail("a@b.com");

    // Honest about delivery AND about the underlying tenant-SMTP problem.
    expect(res.success).toBe(true);
    expect(res.message).toMatch(/delivered/i);
    expect(res.message).toMatch(/Authenticated SMTP/);
  });

  it("nothing configured at all ⇒ keeps the generic 'not set up' guidance", async () => {
    const svc = makeService(); // no resend key, no SMTP config
    const res = await svc.sendTestEmail("a@b.com");
    expect(res.success).toBe(false);
    expect(res.message).toMatch(/isn't set up yet/i);
  });
});

describe("EmailService — transactional From identity + reply-to (Phase 1)", () => {
  it("Resend sends from '<Business name> <platform address>' with the tenant Reply-To", async () => {
    const svc = makeService({
      resendKey: "re_test",
      tenantConfig: { businessName: "Acme Co", customerEmail: "hello@acme.com" },
    });
    const sendSpy = jest.fn().mockResolvedValue({ data: { id: "eml_1" }, error: null });
    (svc as any).resend.emails.send = sendSpy;

    const res = await svc.send({
      tenantId: null,
      to: "buyer@x.com",
      subject: "Hi",
      html: "<p>x</p>",
    });

    expect(res).toMatchObject({ delivered: true, transport: "resend" });
    expect(sendSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        from: "Acme Co <invoices@send.routeflow.info>",
        replyTo: "hello@acme.com",
        to: "buyer@x.com",
      }),
    );
  });

  it("uses a VERIFIED own-domain from-address when the tenant has set one up", async () => {
    const svc = makeService({
      resendKey: "re_test",
      tenantConfig: { businessName: "Acme Co", customerEmail: "hello@acme.com" },
      sendingDomainRow: {
        value: JSON.stringify({ status: "verified", fromAddress: "invoices@acme.com" }),
      },
    });
    const sendSpy = jest.fn().mockResolvedValue({ data: { id: "eml_2" }, error: null });
    (svc as any).resend.emails.send = sendSpy;

    await svc.send({ tenantId: null, to: "buyer@x.com", subject: "Hi", html: "<p>x</p>" });

    expect(sendSpy).toHaveBeenCalledWith(
      expect.objectContaining({ from: "Acme Co <invoices@acme.com>" }),
    );
  });

  it("does NOT use an own-domain address that isn't verified yet", async () => {
    const svc = makeService({
      resendKey: "re_test",
      tenantConfig: { businessName: "Acme Co" },
      sendingDomainRow: {
        value: JSON.stringify({ status: "pending", fromAddress: "invoices@acme.com" }),
      },
    });
    const sendSpy = jest.fn().mockResolvedValue({ data: { id: "eml_3" }, error: null });
    (svc as any).resend.emails.send = sendSpy;

    await svc.send({ tenantId: null, to: "buyer@x.com", subject: "Hi", html: "<p>x</p>" });

    // Pending → falls back to the platform verified address.
    expect(sendSpy).toHaveBeenCalledWith(
      expect.objectContaining({ from: "Acme Co <invoices@send.routeflow.info>" }),
    );
  });
});

describe("EmailService — sending-domain management (Phase 2)", () => {
  const verified = (fromAddress: string | null = null) => ({
    value: JSON.stringify({
      domain: "mail.acme.com",
      resendId: "d1",
      status: "verified",
      records: [],
      fromAddress,
    }),
  });

  it("addSendingDomain refuses when platform email (Resend) isn't configured", async () => {
    await expect(makeService().addSendingDomain("mail.acme.com")).rejects.toThrow(
      /platform email/i,
    );
  });

  it("addSendingDomain rejects an invalid domain", async () => {
    await expect(
      makeService({ resendKey: "re_test" }).addSendingDomain("not a domain"),
    ).rejects.toThrow(/valid domain/i);
  });

  it("getSendingDomainStatus reflects the stored verified config", async () => {
    const svc = makeService({
      resendKey: "re_test",
      sendingDomainRow: verified("invoices@mail.acme.com"),
    });
    expect(await svc.getSendingDomainStatus()).toMatchObject({
      platformConfigured: true,
      domain: "mail.acme.com",
      status: "verified",
      fromAddress: "invoices@mail.acme.com",
    });
  });

  it("setSendingFromAddress rejects an address not on the verified domain", async () => {
    const svc = makeService({ resendKey: "re_test", sendingDomainRow: verified() });
    await expect(svc.setSendingFromAddress("invoices@wrong.com")).rejects.toThrow(
      /must be on mail\.acme\.com/i,
    );
  });

  it("setSendingFromAddress requires the domain to be verified first", async () => {
    const svc = makeService({
      resendKey: "re_test",
      sendingDomainRow: {
        value: JSON.stringify({ domain: "mail.acme.com", resendId: "d1", status: "pending" }),
      },
    });
    await expect(svc.setSendingFromAddress("invoices@mail.acme.com")).rejects.toThrow(/verify/i);
  });
});

/**
 * T-B102 / R8 / REG-B102 — send/reminder emails must carry the CONFIRMED-basis
 * `totalPaid`/`balanceDue` (not just the never-changes `total`) and render them in
 * the tfoot the same way the PDF's totals box shows Amount Paid / Balance Due. A
 * reminder must demand the outstanding BALANCE, never the stale total — dunning a
 * customer for the full $500 after they've already paid $300 is exactly the
 * "payment status lies" bug this campaign exists to kill.
 *
 * `sendInvoice`'s params type doesn't declare `totalPaid`/`balanceDue` yet, so the
 * calls below are cast `as any` — the assertions on the RENDERED html (not a TS
 * compile error) are what must go red.
 */
describe("EmailService.sendInvoice — payment truth (T-B102, R8, REG-B102)", () => {
  const baseParams = {
    to: "buyer@example.com",
    customerName: "Acme Buyer",
    invoiceNumber: "INV-2001",
    invoiceId: "inv-2001",
    issueDate: "Jan 1, 2026",
    dueDate: "Jan 31, 2026",
    total: 500,
    totalPaid: 300,
    balanceDue: 200,
    items: [{ description: "Widget", qty: 10, unitPrice: 50, subtotal: 500 }],
  };

  function tfootOf(html: string): string {
    return (html.match(/<tfoot>[\s\S]*?<\/tfoot>/) ?? [""])[0];
  }

  it("REG-B102: a non-reminder send's tfoot shows Amount Paid $300.00 AND Balance Due $200.00 on a $500 invoice with $300 confirmed", async () => {
    const svc = makeService();
    const sendSpy = jest
      .spyOn(svc, "send")
      .mockResolvedValue({ delivered: true, transport: "smtp" } as any);

    await svc.sendInvoice({ ...baseParams, isReminder: false } as any);

    expect(sendSpy).toHaveBeenCalledTimes(1);
    const html = sendSpy.mock.calls[0][0].html;
    const tfoot = tfootOf(html);
    expect(tfoot).toContain("Amount Paid");
    expect(tfoot).toContain("$300.00");
    expect(tfoot).toContain("Balance Due");
    expect(tfoot).toContain("$200.00");
  });

  it("REG-B102: sendReminder (isReminder:true) demands the $200 balance in its tfoot, never the stale $500 total (mutation: total-as-balance)", async () => {
    const svc = makeService();
    const sendSpy = jest
      .spyOn(svc, "send")
      .mockResolvedValue({ delivered: true, transport: "smtp" } as any);

    await svc.sendInvoice({ ...baseParams, isReminder: true } as any);

    expect(sendSpy).toHaveBeenCalledTimes(1);
    const html = sendSpy.mock.calls[0][0].html;
    const tfoot = tfootOf(html);
    expect(tfoot).toContain("$200.00");
    // Scoped to the DEMANDED-amount row, not the whole tfoot: R8 wants this footer
    // to mirror the PDF's totals box, and a correct one may legitimately also carry
    // a "Total $500.00" line. A bare `expect(tfoot).not.toContain("$500.00")` would
    // fail that correct build for the wrong reason. What must never happen is the
    // Balance Due row itself demanding the stale total.
    const balanceRow = (tfoot.match(/<tr[^>]*>(?:(?!<\/tr>)[\s\S])*Balance Due[\s\S]*?<\/tr>/i) ?? [
      "",
    ])[0];
    expect(balanceRow).toContain("$200.00");
    expect(balanceRow).not.toContain("$500.00");
  });
});

/**
 * B421 — a CREDIT_NOTE/ADVANCE application must never render as "Amount
 * Paid" in an email sent to the customer. This is the client's exact
 * original complaint ("Paid $638.00" although they never paid anything),
 * reaching an email their own customer reads.
 */
describe("EmailService.sendInvoice — credit/advance never render as Amount Paid (REG-B421)", () => {
  const baseParams = {
    to: "buyer@example.com",
    customerName: "Acme Buyer",
    invoiceNumber: "INV-3001",
    invoiceId: "inv-3001",
    issueDate: "Jan 1, 2026",
    dueDate: "Jan 31, 2026",
    total: 870,
    items: [{ description: "Widget", qty: 1, unitPrice: 870, subtotal: 870 }],
  };

  function tfootOf(html: string): string {
    return (html.match(/<tfoot>[\s\S]*?<\/tfoot>/) ?? [""])[0];
  }

  it("REG-B421: a credit-only invoice's tfoot never contains a non-zero Amount Paid row, but does show Credit issued", async () => {
    const svc = makeService();
    const sendSpy = jest
      .spyOn(svc, "send")
      .mockResolvedValue({ delivered: true, transport: "smtp" } as any);

    await svc.sendInvoice({
      ...baseParams,
      totalPaid: 0,
      creditApplied: 638,
      advanceApplied: 0,
      creditNoteNumbers: ["CN-1042"],
      balanceDue: 232,
      isReminder: false,
    } as any);

    const html = sendSpy.mock.calls[0][0].html;
    const tfoot = tfootOf(html);
    // The exact pre-fix bug: "Amount Paid" next to the credit's own figure.
    // $638.00 legitimately appears in the tfoot — under "Credit issued", not
    // "Amount Paid" — so the real assertion is that no "Amount Paid" ROW
    // exists at all, never that the figure itself is absent.
    expect(tfoot).not.toContain("Amount Paid");
    expect(tfoot).toContain("Credit issued");
    expect(tfoot).toContain("CN-1042");
    expect(tfoot).toContain("$638.00");
    expect(tfoot).toContain("Balance Due");
    expect(tfoot).toContain("$232.00");
  });

  it("REG-B421: a cash + credit invoice shows BOTH an Amount Paid row and a separate Credit issued row", async () => {
    const svc = makeService();
    const sendSpy = jest
      .spyOn(svc, "send")
      .mockResolvedValue({ delivered: true, transport: "smtp" } as any);

    await svc.sendInvoice({
      ...baseParams,
      totalPaid: 232,
      creditApplied: 638,
      advanceApplied: 0,
      creditNoteNumbers: ["CN-1042"],
      balanceDue: 0,
      isReminder: false,
    } as any);

    const html = sendSpy.mock.calls[0][0].html;
    const tfoot = tfootOf(html);
    expect(tfoot).toContain("Amount Paid");
    expect(tfoot).toContain("$232.00");
    expect(tfoot).toContain("Credit issued");
    expect(tfoot).toContain("$638.00");
  });

  it("REG-B421: same as the credit-only case, for a reminder send", async () => {
    const svc = makeService();
    const sendSpy = jest
      .spyOn(svc, "send")
      .mockResolvedValue({ delivered: true, transport: "smtp" } as any);

    await svc.sendInvoice({
      ...baseParams,
      totalPaid: 0,
      creditApplied: 638,
      advanceApplied: 0,
      creditNoteNumbers: ["CN-1042"],
      balanceDue: 232,
      isReminder: true,
    } as any);

    const html = sendSpy.mock.calls[0][0].html;
    const tfoot = tfootOf(html);
    expect(tfoot).not.toContain("Amount Paid");
    expect(tfoot).toContain("Credit issued");
  });

  it("REG-B421: an advance-only invoice shows Advance applied, never Amount Paid", async () => {
    const svc = makeService();
    const sendSpy = jest
      .spyOn(svc, "send")
      .mockResolvedValue({ delivered: true, transport: "smtp" } as any);

    await svc.sendInvoice({
      ...baseParams,
      totalPaid: 0,
      creditApplied: 0,
      advanceApplied: 100,
      balanceDue: 770,
      isReminder: false,
    } as any);

    const html = sendSpy.mock.calls[0][0].html;
    const tfoot = tfootOf(html);
    expect(tfoot).not.toContain("Amount Paid");
    expect(tfoot).toContain("Advance applied");
    expect(tfoot).toContain("$100.00");
  });
});

/**
 * T-B103 / R9 / REG-B103 — PDF + email item payloads gain `originalPrice`,
 * `priceType`, `promoFreeUnits`; the email item row must show the struck-through
 * original price and an "N free" note on a BOGO line, mirroring the web invoice
 * detail renderer (apps/web/app/(dashboard)/invoices/[id]/page.tsx's
 * `{Number(item.promoFreeUnits)} free` text + `.strike` original-price markup —
 * email HTML has no external stylesheet, so the strike must be an inline
 * `text-decoration:line-through` or a semantic `<s>`/`<del>` tag instead of a CSS
 * class).
 *
 * Fixture: qty 6, 1 free unit, $10/unit, $12 original (pre-promo) — qty×unit−free
 * reconciles to the $50 stored subtotal: 10*(6-1) = 50, never the naive 10*6 = 60
 * a re-derive-from-qty bug would show.
 */
describe("EmailService.sendInvoice — BOGO/promo item display (T-B103, R9, REG-B103)", () => {
  const bogoItem = {
    description: "Widget (BOGO)",
    qty: 6,
    unitPrice: 10,
    subtotal: 50,
    originalPrice: 12,
    priceType: "PROMO",
    promoFreeUnits: 1,
  };

  function itemRowsOf(html: string): string {
    return (html.match(/<tbody>([\s\S]*?)<\/tbody>/) ?? ["", ""])[1];
  }

  it("REG-B103: the item row notes the free unit, strikes the original price, and keeps the $50 (not $60) subtotal", async () => {
    const svc = makeService();
    const sendSpy = jest
      .spyOn(svc, "send")
      .mockResolvedValue({ delivered: true, transport: "smtp" } as any);

    await svc.sendInvoice({
      to: "buyer@example.com",
      customerName: "Acme Buyer",
      invoiceNumber: "INV-2002",
      invoiceId: "inv-2002",
      issueDate: "Jan 1, 2026",
      dueDate: "Jan 31, 2026",
      total: 50,
      totalPaid: 0,
      balanceDue: 50,
      items: [bogoItem],
    } as any);

    const html = sendSpy.mock.calls[0][0].html;
    const row = itemRowsOf(html);

    // BUY_N_GET_M note — same wording as the web reference ("1 free").
    expect(row).toContain("1 free");
    // Struck-through original per-unit price ($12), via either a semantic <s>
    // tag or an inline text-decoration:line-through — checked as two independent
    // acceptable shapes rather than one brittle combined regex.
    const hasSTag = /<s[^>]*>[^<]*\$12\.00/i.test(row);
    const hasInlineStrike = /text-decoration:\s*line-through/i.test(row) && row.includes("$12.00");
    expect(hasSTag || hasInlineStrike).toBe(true);
    // Reconciliation: qty×unit − free = 10*(6-1) = $50, the stored subtotal —
    // never the naive qty×unit = $60 a re-derive-from-qty bug would show.
    expect(row).toContain("$50.00");
    expect(row).not.toContain("$60.00");
  });

  it("REG-B103: hideOriginalPrice suppresses the strike — the tenant's hidden pre-promo price never reaches the buyer", async () => {
    const svc = makeService();
    const sendSpy = jest
      .spyOn(svc, "send")
      .mockResolvedValue({ delivered: true, transport: "smtp" } as any);

    await svc.sendInvoice({
      to: "buyer@example.com",
      customerName: "Acme Buyer",
      invoiceNumber: "INV-2003",
      invoiceId: "inv-2003",
      issueDate: "Jan 1, 2026",
      dueDate: "Jan 31, 2026",
      total: 50,
      totalPaid: 0,
      balanceDue: 50,
      items: [bogoItem],
      // The tenant set invoice.hideOriginalPrice — the PDF attached to this very
      // message and the web detail page both show $10 only. The body must agree.
      hideOriginalPrice: true,
    } as any);

    const row = itemRowsOf(sendSpy.mock.calls[0][0].html);

    // The $12 pre-promo price is gone in every shape it could take.
    expect(row).not.toContain("$12.00");
    expect(row).not.toMatch(/text-decoration:\s*line-through/i);
    // …but the line is otherwise unchanged: the free-unit note and the charged
    // price/subtotal still render (hiding the base price is not hiding the promo).
    expect(row).toContain("1 free");
    expect(row).toContain("$10.00");
    expect(row).toContain("$50.00");
  });
});

/**
 * B653 — a units_v1 line (sold by its own unit, e.g. "Case", not loose pieces) read
 * "qty 36 @ $40.00 = $120.00" in the invoice email: `qty` is the BASE PIECE count
 * (`buildInvoiceUnitLine`: `qty = count x unitsPerBox`), so a customer doing the
 * arithmetic gets $1,440, not the real $120 subtotal. The email is the only
 * customer-facing document that never read boxes/pieces/unitLabel at all — the PDF
 * (this same PR) and web invoice detail already show "3 Cases"; the mobile piece
 * (fix/b653-mobile-invoice-detail-unit, PR #1275) is not yet merged to master.
 * Fixture: 3 Cases of 12 ($40/Case) — qty 36, boxes 3, pieces 0.
 */
describe("EmailService.sendInvoice — units_v1 qty text (B653)", () => {
  const unitLine = {
    description: "Widget (Case)",
    qty: 36,
    boxes: 3,
    pieces: 0,
    unitLabel: "Case",
    unitPrice: 40,
    subtotal: 120,
  };

  function itemRowsOf(html: string): string {
    return (html.match(/<tbody>([\s\S]*?)<\/tbody>/) ?? ["", ""])[1];
  }

  it('REG-B653-email: the HTML item row reads "3 Cases", never the bare base-piece qty (36)', async () => {
    const svc = makeService();
    const sendSpy = jest
      .spyOn(svc, "send")
      .mockResolvedValue({ delivered: true, transport: "smtp" } as any);

    await svc.sendInvoice({
      to: "buyer@example.com",
      customerName: "Acme Buyer",
      invoiceNumber: "INV-4001",
      invoiceId: "inv-4001",
      issueDate: "Jan 1, 2026",
      dueDate: "Jan 31, 2026",
      total: 120,
      totalPaid: 0,
      balanceDue: 120,
      items: [unitLine],
    } as any);

    const row = itemRowsOf(sendSpy.mock.calls[0][0].html);
    expect(row).toContain("3 Cases");
    expect(row).not.toMatch(/>36</);
  });

  it('REG-B653-email: the plaintext body reads "qty 3 Cases", never "qty 36"', async () => {
    const svc = makeService();
    const sendSpy = jest
      .spyOn(svc, "send")
      .mockResolvedValue({ delivered: true, transport: "smtp" } as any);

    await svc.sendInvoice({
      to: "buyer@example.com",
      customerName: "Acme Buyer",
      invoiceNumber: "INV-4002",
      invoiceId: "inv-4002",
      issueDate: "Jan 1, 2026",
      dueDate: "Jan 31, 2026",
      total: 120,
      totalPaid: 0,
      balanceDue: 120,
      items: [unitLine],
    } as any);

    const text = sendSpy.mock.calls[0][0].text as string;
    expect(text).toContain("qty 3 Cases");
    expect(text).not.toContain("qty 36");
  });

  it('REG-B653-email: an ordinary boxed line (no unitLabel) reads "2 boxes + 3 pcs" @ the box price, never the pre-fix bare piece-qty (27) — master rendered this exact fixture wrong too', async () => {
    const svc = makeService();
    const sendSpy = jest
      .spyOn(svc, "send")
      .mockResolvedValue({ delivered: true, transport: "smtp" } as any);

    // unitsPerBox 12: 2 boxes + 3 pcs = 27 pieces (qty). unitPrice is the BOX
    // price ($40, not a per-piece figure) — subtotal is the stored box-prorated
    // total (2 + 3/12) * 40 = $90, read verbatim, never re-derived from qty.
    await svc.sendInvoice({
      to: "buyer@example.com",
      customerName: "Acme Buyer",
      invoiceNumber: "INV-4003",
      invoiceId: "inv-4003",
      issueDate: "Jan 1, 2026",
      dueDate: "Jan 31, 2026",
      total: 90,
      totalPaid: 0,
      balanceDue: 90,
      items: [{ description: "Widget", qty: 27, boxes: 2, pieces: 3, unitPrice: 40, subtotal: 90 }],
    } as any);

    const row = itemRowsOf(sendSpy.mock.calls[0][0].html);
    expect(row).toContain("2 boxes + 3 pcs");
    expect(row).not.toMatch(/>27</);
    expect(row).toContain("$40.00");
    expect(row).toContain("$90.00");
  });

  it("PIN-B653-email: a plain non-boxed line is unaffected — still the bare qty", async () => {
    const svc = makeService();
    const sendSpy = jest
      .spyOn(svc, "send")
      .mockResolvedValue({ delivered: true, transport: "smtp" } as any);

    await svc.sendInvoice({
      to: "buyer@example.com",
      customerName: "Acme Buyer",
      invoiceNumber: "INV-4004",
      invoiceId: "inv-4004",
      issueDate: "Jan 1, 2026",
      dueDate: "Jan 31, 2026",
      total: 50,
      totalPaid: 0,
      balanceDue: 50,
      items: [{ description: "Widget", qty: 5, unitPrice: 10, subtotal: 50 }],
    } as any);

    const row = itemRowsOf(sendSpy.mock.calls[0][0].html);
    expect(row).toMatch(/>5</);
  });

  it("REG-B653-email-xss: a tenant-set unitLabel containing HTML is escaped in the HTML row, never injected raw", async () => {
    const svc = makeService();
    const sendSpy = jest
      .spyOn(svc, "send")
      .mockResolvedValue({ delivered: true, transport: "smtp" } as any);

    await svc.sendInvoice({
      to: "buyer@example.com",
      customerName: "Acme Buyer",
      invoiceNumber: "INV-4005",
      invoiceId: "inv-4005",
      issueDate: "Jan 1, 2026",
      dueDate: "Jan 31, 2026",
      total: 40,
      totalPaid: 0,
      balanceDue: 40,
      items: [
        {
          description: "Widget",
          qty: 1,
          boxes: 1,
          pieces: 0,
          unitLabel: "<img src=x onerror=alert(1)>",
          unitPrice: 40,
          subtotal: 40,
        },
      ],
    } as any);

    const row = itemRowsOf(sendSpy.mock.calls[0][0].html);
    expect(row).not.toContain("<img src=x onerror=alert(1)>");
    expect(row).toContain("&lt;img src=x onerror=alert(1)&gt;");
  });
});

// ─── N2: account + invite email templates ──────────────────────────────────────

describe("EmailService — N2 account/invite templates", () => {
  // #2439: the new-workspace welcome email.
  const WELCOME = {
    tenantId: null,
    to: "owner@acme.example.com",
    username: "acme_owner",
    businessName: "Acme Wholesale",
    workspace: "acme",
    setPasswordUrl: "https://app.routeflow.info/reset-password?token=abc123",
    expiryHours: 72,
    loginUrl: "https://app.routeflow.info/login",
    payUrl: "https://app.routeflow.info/login?redirect=%2Fsettings%2Fbilling",
    trialDays: 14,
  };

  it("sendTenantWelcomeEmail (#2439): workspace, username, set-password, sign-in and Pay-now links; never a password", async () => {
    const svc = makeService();
    const sendSpy = jest
      .spyOn(svc, "sendPlatform")
      .mockResolvedValue({ delivered: true, transport: "smtp" } as any);

    const r = await svc.sendTenantWelcomeEmail(WELCOME);

    expect(r).toEqual({ delivered: true, transport: "smtp" });
    const { subject, html, text } = sendSpy.mock.calls[0][0];
    expect(subject).toBe("Welcome to RouteFlow — your Acme Wholesale workspace is ready");
    expect(html).toContain('href="https://app.routeflow.info/reset-password?token=abc123"');
    expect(html).toContain('href="https://app.routeflow.info/login"');
    expect(html).toContain(
      'href="https://app.routeflow.info/login?redirect=%2Fsettings%2Fbilling"',
    );
    expect(html).toContain("Workspace:</strong> acme");
    expect(html).toContain("Username:</strong> acme_owner");
    expect(html).toContain("expires in 72 hours");
    expect(text).toContain("Pay now");
    // No credential value anywhere — only the set-password link.
    expect(`${html}\n${text}`).not.toMatch(
      /temporary password|<strong>password|password:\s*[A-Z0-9]{6}-/i,
    );
  });

  it("sendTenantWelcomeEmail (#2439): no Pay-now section when checkout isn't offered; 0-day trial says 'activate'", async () => {
    const svc = makeService();
    const sendSpy = jest
      .spyOn(svc, "sendPlatform")
      .mockResolvedValue({ delivered: true, transport: "smtp" } as any);

    await svc.sendTenantWelcomeEmail({ ...WELCOME, payUrl: null });
    expect(sendSpy.mock.calls[0][0].html).not.toContain("Pay now");
    expect(sendSpy.mock.calls[0][0].text).not.toContain("Pay now");

    await svc.sendTenantWelcomeEmail({ ...WELCOME, trialDays: 0 });
    expect(sendSpy.mock.calls[1][0].html).toContain("Complete payment to activate your workspace");
  });

  it("sendTenantWelcomeEmail (#2439): escapes the business name and username", async () => {
    const svc = makeService();
    const sendSpy = jest
      .spyOn(svc, "sendPlatform")
      .mockResolvedValue({ delivered: true, transport: "smtp" } as any);
    await svc.sendTenantWelcomeEmail({
      ...WELCOME,
      businessName: "<b>A&B</b>",
      username: '<i>"x"</i>',
    });
    const html = sendSpy.mock.calls[0][0].html;
    expect(html).not.toContain("<b>A&B</b>");
    expect(html).toContain("&lt;b&gt;A&amp;B&lt;/b&gt;");
    expect(html).not.toContain('<i>"x"</i>');
  });

  it("sendSetPasswordEmail: subject, link, and expiry hours all land in the html", async () => {
    const svc = makeService();
    const sendSpy = jest
      .spyOn(svc, "sendPlatform")
      .mockResolvedValue({ delivered: true, transport: "smtp" } as any);

    await svc.sendSetPasswordEmail({
      tenantId: null,
      to: "acme_owner@example.com",
      username: "acme_owner",
      setPasswordUrl: "https://app.routeflow.info/reset-password?token=abc123",
      expiryHours: 72,
    });

    expect(sendSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        to: "acme_owner@example.com",
        subject: "Set your RouteFlow password",
      }),
    );
    const html = sendSpy.mock.calls[0][0].html;
    expect(html).toContain('href="https://app.routeflow.info/reset-password?token=abc123"');
    expect(html).toContain("expires in 72 hours");
  });

  it("sendSetPasswordEmail: escapes a username containing HTML-special characters", async () => {
    const svc = makeService();
    const sendSpy = jest
      .spyOn(svc, "sendPlatform")
      .mockResolvedValue({ delivered: true, transport: "smtp" } as any);

    await svc.sendSetPasswordEmail({
      tenantId: null,
      to: "a@b.com",
      username: '<script>alert("x")</script>',
      setPasswordUrl: "https://app.routeflow.info/reset-password?token=t",
      expiryHours: 72,
    });

    const html = sendSpy.mock.calls[0][0].html;
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;");
  });

  describe("sendSetPasswordEmail: reset wording", () => {
    const base = {
      tenantId: null,
      to: "ada@acme.test",
      username: "acme_admin",
      setPasswordUrl: "https://app.routeflow.info/reset-password?token=t1",
      expiryHours: 72,
    };
    const run = async (extra: Record<string, unknown>) => {
      const svc = makeService();
      const sendSpy = jest
        .spyOn(svc, "sendPlatform")
        .mockResolvedValue({ delivered: true, transport: "smtp" } as any);
      await svc.sendSetPasswordEmail({ ...base, ...extra } as any);
      return sendSpy.mock.calls[0][0];
    };

    const flat = (v: string) => v.replace(/\s+/g, " ").replace(/&#39;|&#x27;/g, "'");
    const URL1 = "https://app.routeflow.info/reset-password?token=t1";

    it("reset (platform): subject, full html sentence and full text", async () => {
      const sent = await run({ kind: "reset", businessName: "Acme Foods" });
      expect(sent.subject).toBe("Reset your RouteFlow password");
      const html = flat(sent.html);
      expect(html).toContain("Hi acme_admin,");
      expect(html).toContain(
        "A RouteFlow administrator reset the password for your Acme Foods account. Choose a new password with the button below.",
      );
      expect(html).toContain(
        "This link works for 72 hours. If you didn't ask for this, contact RouteFlow support.",
      );
      expect(sent.html).toContain(`href="${URL1}"`);
      expect(sent.text).toContain(
        "Hi acme_admin, a RouteFlow administrator reset the password for your Acme Foods account. Choose a new password with the link below. This link works for 72 hours. If you didn't ask for this, contact RouteFlow support.",
      );
      expect(sent.text).toContain(URL1);
      expect(sent.text).not.toContain("the button below");
      expect(`${sent.html} ${sent.text}`).not.toMatch(/reply to this email/i);
    });

    it("team-reset (the business's own admin): same subject, heading and button, its own sentence", async () => {
      const sent = await run({ kind: "team-reset", businessName: "Acme Foods" });
      expect(sent.subject).toBe("Reset your RouteFlow password");
      const html = flat(sent.html);
      expect(html).toContain("Reset your password");
      expect(html).toContain("Choose a new password");
      expect(html).toContain(
        "An administrator of Acme Foods reset the password for your account. Choose a new password with the button below.",
      );
      expect(html).toContain(
        "This link works for 72 hours. If you didn't ask for this, contact RouteFlow support.",
      );
      expect(html).not.toContain("RouteFlow administrator");
      expect(sent.text).toContain(
        "Hi acme_admin, an administrator of Acme Foods reset the password for your account. Choose a new password with the link below. This link works for 72 hours. If you didn't ask for this, contact RouteFlow support.",
      );
      expect(sent.text).toContain(URL1);
      expect(`${sent.html} ${sent.text}`).not.toMatch(/reply to this email/i);
    });

    it("team-reset: escapes the user name and the business name", async () => {
      const sent = await run({
        kind: "team-reset",
        username: "<b>x</b>",
        businessName: '<i>"Acme"</i>',
      });
      expect(sent.html).not.toContain("<b>x</b>");
      expect(sent.html).not.toContain("<i>");
      expect(sent.html).toContain("&lt;i&gt;");
    });

    it("reset: escapes the user name and the business name", async () => {
      const sent = await run({
        kind: "reset",
        username: "<b>x</b>",
        businessName: '<i>"Acme"</i>',
      });
      expect(sent.html).not.toContain("<b>x</b>");
      expect(sent.html).not.toContain("<i>");
      expect(sent.html).toContain("&lt;b&gt;x&lt;/b&gt;");
    });

    it("invite (no kind, or kind invite): subject and text are the text it always sent", async () => {
      for (const extra of [{}, { kind: "invite" }]) {
        const sent = await run(extra);
        expect(sent.subject).toBe("Set your RouteFlow password");
        expect(sent.text).toContain("Hi acme_admin,");
        expect(sent.text).toContain(
          "Your RouteFlow account is ready. Set your password here to finish signing in:",
        );
        expect(sent.text).toContain(
          "This link expires in 72 hours. If you weren't expecting this, contact your administrator.",
        );
        expect(sent.html).toContain("Click below to set your password and finish signing in.");
        expect(sent.html).not.toContain("administrator reset the password");
        expect(`${sent.html} ${sent.text}`).not.toMatch(/reply to this email/i);
      }
    });
  });

  it("sendEmailChangedNotice: names the new email to the OLD address", async () => {
    const svc = makeService();
    const sendSpy = jest
      .spyOn(svc, "sendPlatform")
      .mockResolvedValue({ delivered: true, transport: "smtp" } as any);

    await svc.sendEmailChangedNotice({
      tenantId: null,
      to: "old@example.com",
      username: "acme_owner",
      newEmail: "new@example.com",
    });

    expect(sendSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        to: "old@example.com",
        subject: "Your RouteFlow login email was changed",
      }),
    );
    expect(sendSpy.mock.calls[0][0].html).toContain("new@example.com");
  });

  it("sendEmailChangeConfirmation: goes to the NEW address", async () => {
    const svc = makeService();
    const sendSpy = jest
      .spyOn(svc, "sendPlatform")
      .mockResolvedValue({ delivered: true, transport: "smtp" } as any);

    await svc.sendEmailChangeConfirmation({
      tenantId: null,
      to: "new@example.com",
      username: "acme_owner",
    });

    expect(sendSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        to: "new@example.com",
        subject: "This is now your RouteFlow login email",
      }),
    );
  });

  it("sendRoleChangedNotice: names old role, new role, and who changed it", async () => {
    const svc = makeService();
    const sendSpy = jest
      .spyOn(svc, "sendPlatform")
      .mockResolvedValue({ delivered: true, transport: "smtp" } as any);

    await svc.sendRoleChangedNotice({
      tenantId: null,
      to: "acme_owner@example.com",
      username: "acme_owner",
      oldRole: "DRIVER",
      newRole: "OPERATOR",
      changedBy: "tenant_admin",
    });

    const html = sendSpy.mock.calls[0][0].html;
    expect(html).toContain("DRIVER");
    expect(html).toContain("OPERATOR");
    expect(html).toContain("tenant_admin");
  });
});

/**
 * N3 fix round (Opus review of 1dba2bca, finding 4): `sendPlatform()` must NEVER resolve
 * tenant SMTP or tenant branding, even though `makeService()`'s mocked `prisma.getTenantId()`
 * always returns "t1" here — exactly the in-request condition (a tenant admin's own
 * authenticated action, e.g. upgrade()/downgrade()) where `send()` WOULD pick up the
 * tenant's own mailbox. `sendPlatform` must be immune to that.
 */
describe("EmailService.sendPlatform — platform-only send, never tenant SMTP/branding", () => {
  const smtpRows = () => [
    { key: "email.smtpHost", value: "smtp.office365.com" },
    { key: "email.smtpUser", value: "user@example.com" },
    { key: "email.smtpPassword", value: "pw" },
    { key: "email.smtpPort", value: "587" },
    { key: "email.smtpSecure", value: "false" },
  ];

  it("with the tenant's own SMTP configured AND Resend configured, sendPlatform uses Resend with the PLATFORM from-address — nodemailer is never even invoked", async () => {
    const svc = makeService({
      resendKey: "re_test",
      emailFrom: "RouteFlow <invoices@send.routeflow.info>",
      systemConfigRows: smtpRows(), // the tenant's own SMTP IS configured
      tenantConfig: { businessName: "Acme Retail" }, // and tenant branding IS available
    });
    (svc as any).resend.emails.send = jest
      .fn()
      .mockResolvedValue({ data: { id: "eml_1" }, error: null });
    // `nodemailer` is one jest.mock() shared across this whole file, so its call count
    // accumulates across tests — snapshot-and-diff instead of `.not.toHaveBeenCalled()`.
    const nodemailerCallsBefore = (nodemailer.createTransport as jest.Mock).mock.calls.length;

    const res = await svc.sendPlatform({
      tenantId: null,
      to: "admin@acme.test",
      subject: "x",
      html: "<p>x</p>",
    });

    expect(res).toMatchObject({ delivered: true, transport: "resend", id: "eml_1" });
    expect((nodemailer.createTransport as jest.Mock).mock.calls.length).toBe(nodemailerCallsBefore); // tenant SMTP never touched
    expect((svc as any).resend.emails.send).toHaveBeenCalledWith(
      expect.objectContaining({ from: "RouteFlow <invoices@send.routeflow.info>" }), // platform from, not Acme Retail's
    );
  });

  it("Resend rejecting the message returns delivered:false, transport:'resend'", async () => {
    const svc = makeService({
      resendKey: "re_test",
      emailFrom: "RouteFlow <invoices@send.routeflow.info>",
    });
    (svc as any).resend.emails.send = jest
      .fn()
      .mockResolvedValue({ data: null, error: { message: "domain not verified" } });

    const res = await svc.sendPlatform({
      tenantId: null,
      to: "admin@acme.test",
      subject: "x",
      html: "<p>x</p>",
    });

    expect(res).toMatchObject({
      delivered: false,
      transport: "resend",
      error: "domain not verified",
    });
  });

  it("no Resend configured ⇒ delivered:false, transport:'none' — never falls back to tenant SMTP even if one is configured", async () => {
    const svc = makeService({ systemConfigRows: smtpRows() }); // no resendKey, but tenant SMTP IS configured
    const nodemailerCallsBefore = (nodemailer.createTransport as jest.Mock).mock.calls.length;

    const res = await svc.sendPlatform({
      tenantId: null,
      to: "admin@acme.test",
      subject: "x",
      html: "<p>x</p>",
    });

    expect(res).toMatchObject({ delivered: false, transport: "none" });
    expect((nodemailer.createTransport as jest.Mock).mock.calls.length).toBe(nodemailerCallsBefore);
  });

  it("threads the optional text param through to Resend", async () => {
    const svc = makeService({
      resendKey: "re_test",
      emailFrom: "RouteFlow <invoices@send.routeflow.info>",
    });
    const sendSpy = jest.fn().mockResolvedValue({ data: { id: "eml_1" }, error: null });
    (svc as any).resend.emails.send = sendSpy;

    await svc.sendPlatform({
      tenantId: null,
      to: "admin@acme.test",
      subject: "x",
      html: "<p>x</p>",
      text: "plain text body",
    });

    expect(sendSpy).toHaveBeenCalledWith(expect.objectContaining({ text: "plain text body" }));
  });

  // email-connect-google PR-3: security/platform mail (this is exactly that class — invites,
  // password, verification callers all route through sendPlatform) must NEVER reach a
  // tenant's connected mailbox, even when one exists and is CONNECTED.
  it("never calls MailboxSendService — a connected tenant mailbox is never used for platform mail", async () => {
    const mailboxSend = { trySend: jest.fn() };
    const svc = makeService({
      resendKey: "re_test",
      emailFrom: "RouteFlow <invoices@send.routeflow.info>",
      mailboxSend: mailboxSend as any,
    });
    (svc as any).resend.emails.send = jest
      .fn()
      .mockResolvedValue({ data: { id: "eml_1" }, error: null });

    await svc.sendPlatform({
      tenantId: null,
      to: "admin@acme.test",
      subject: "x",
      html: "<p>x</p>",
    });

    expect(mailboxSend.trySend).not.toHaveBeenCalled();
  });

  it("tries platform SMTP before Resend when both are configured (N2's original capability, folded back in during merge)", async () => {
    const sendMail = jest.fn().mockResolvedValue({ messageId: "plat-smtp-1" });
    (nodemailer.createTransport as jest.Mock).mockReturnValue({ sendMail });
    const svc = makeService({
      resendKey: "re_test",
      smtpHost: "smtp.google.com",
      smtpUser: "noreply@routeflow.info",
      smtpPass: "app-password",
      smtpPort: "465",
      smtpSecure: "true",
    });

    const res = await svc.sendPlatform({
      tenantId: null,
      to: "admin@acme.test",
      subject: "x",
      html: "<p>x</p>",
    });

    expect(res).toMatchObject({ delivered: true, transport: "smtp", id: "plat-smtp-1" });
    expect(sendMail).toHaveBeenCalledWith(expect.objectContaining({ to: "admin@acme.test" }));
  });
});

// Security review Phase 2 pinning: an account-merge verification link is security mail —
// platform sender only, never a tenant's connected mailbox/SMTP.
describe("EmailService.sendMergeVerificationEmail (security review pinning)", () => {
  it("sends via the platform sender (senderClass: 'platform')", async () => {
    const svc = makeService({ resendKey: "re_test" });
    const sendSpy = jest
      .spyOn(svc, "send")
      .mockResolvedValue({ delivered: true, transport: "resend" } as any);

    await svc.sendMergeVerificationEmail({
      to: "secondary@example.com",
      primaryEmail: "primary@example.com",
      verifyUrl: "https://web.test/merge/verify?token=abc",
    });

    expect(sendSpy).toHaveBeenCalledWith(
      expect.objectContaining({ to: "secondary@example.com", senderClass: "platform" }),
    );
  });
});

/**
 * N4 — low-stock digest template. Deliberately built with `getTenantId: () => null` (no
 * ALS tenant context), matching how `LowStockDigestService`'s cron actually calls this —
 * that null tenantId is what routes `send()` to the platform sender (EMAIL_FROM) instead
 * of resolving tenant SMTP, per the N4 ground rule ("platform emails via EMAIL_FROM").
 */
describe("EmailService.sendLowStockDigest (N4)", () => {
  function makePlatformService(): EmailService {
    const config = {
      get: (k: string) =>
        k === "EMAIL_FROM" ? "RouteFlow <invoices@send.routeflow.info>" : undefined,
    } as any;
    const prisma = { getTenantId: () => null } as any;
    const encryption = { decrypt: (v: string) => v } as any;
    const mailboxSend = {
      trySend: jest.fn().mockResolvedValue({ delivered: false, transport: "mailbox" }),
    } as any;
    return new EmailService(
      config,
      prisma,
      encryption,
      mailboxSend,
      { record: jest.fn() } as any,
      {} as any,
    );
  }

  const items = [
    { name: "Acme Widget", sku: "WID-001", currentStock: 3, reorderPoint: 10 },
    { name: "Acme Gadget", sku: null, currentStock: 0, reorderPoint: 5 },
  ];

  it("REG-N4: subject names the item count, recipient and body carry the digest's key lines", async () => {
    const svc = makePlatformService();
    const sendSpy = jest
      .spyOn(svc, "send")
      .mockResolvedValue({ delivered: true, transport: "resend" } as any);

    await svc.sendLowStockDigest({
      tenantId: "t-acme",
      to: "admin@acme.example",
      businessName: "Acme Wholesale",
      items,
    });

    expect(sendSpy).toHaveBeenCalledTimes(1);
    const call = sendSpy.mock.calls[0][0];
    expect(call.to).toBe("admin@acme.example");
    expect(call.subject).toBe("Low stock alert — 2 items below threshold");
    expect(call.html).toContain("Acme Wholesale");
    expect(call.html).toContain("Low Stock Alert");
    expect(call.html).toContain("Acme Widget");
    expect(call.html).toContain("WID-001");
    expect(call.html).toContain("Acme Gadget");
    // no SKU on file renders an em dash, never a blank/undefined cell
    expect(call.html).toContain("—");
  });

  it("REG-N4: a single item gets singular subject/body wording", async () => {
    const svc = makePlatformService();
    const sendSpy = jest
      .spyOn(svc, "send")
      .mockResolvedValue({ delivered: true, transport: "resend" } as any);

    await svc.sendLowStockDigest({
      tenantId: "t-acme",
      to: "admin@acme.example",
      businessName: "Acme Wholesale",
      items: [items[0]],
    });

    expect(sendSpy.mock.calls[0][0].subject).toBe("Low stock alert — 1 item below threshold");
    expect(sendSpy.mock.calls[0][0].html).toContain("1 item is below its reorder point");
  });

  it("REG-N4: a product name containing HTML is escaped, never injected raw", async () => {
    const svc = makePlatformService();
    const sendSpy = jest
      .spyOn(svc, "send")
      .mockResolvedValue({ delivered: true, transport: "resend" } as any);

    await svc.sendLowStockDigest({
      tenantId: "t-acme",
      to: "admin@acme.example",
      businessName: "Acme Wholesale",
      items: [
        { name: "<img src=x onerror=alert(1)>", sku: null, currentStock: 1, reorderPoint: 2 },
      ],
    });

    const html = sendSpy.mock.calls[0][0].html;
    expect(html).not.toContain("<img src=x onerror=alert(1)>");
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
  });

  it("REG-N4: never resolves tenant SMTP — routes via the platform sender (no tenant ALS context)", async () => {
    const svc = makePlatformService();
    const res = await svc.sendLowStockDigest({
      tenantId: "t-acme",
      to: "admin@acme.example",
      businessName: "Acme Wholesale",
      items,
    });
    // No RESEND_API_KEY and no tenant SMTP configured (getTenantId → null short-circuits
    // getTenantEmailConfig) → honest "not delivered, no transport", never a silent mock
    // success and never an attempt to read tenant-scoped config.
    expect(res).toMatchObject({ delivered: false, transport: "none" });
  });

  it("REG-N4: a large item list is capped at 100 rendered rows with an '…and N more' row, but the subject stays truthful about the real total", async () => {
    const svc = makePlatformService();
    const sendSpy = jest
      .spyOn(svc, "send")
      .mockResolvedValue({ delivered: true, transport: "resend" } as any);
    const many = Array.from({ length: 137 }, (_, i) => ({
      name: `SKU ${i}`,
      sku: `S-${i}`,
      currentStock: 1,
      reorderPoint: 10,
    }));

    await svc.sendLowStockDigest({
      tenantId: "t-acme",
      to: "admin@acme.example",
      businessName: "Acme Wholesale",
      items: many,
    });

    const call = sendSpy.mock.calls[0][0];
    expect(call.subject).toBe("Low stock alert — 137 items below threshold");
    expect(call.html).toContain("SKU 99");
    expect(call.html).not.toContain("SKU 100");
    expect(call.html).toContain("…and 37 more items");
  });
});

/**
 * Brand restyle (2026-09-17) — every template routes through the ONE shared
 * `renderBrandedEmail` shell now. These pin the shell's own invariants (never a
 * per-template concern to re-prove): the logo is an absolute https URL with alt text, Route
 * Navy/Teal actually appear, the email-safe Arial stack replaced the old system-font stack,
 * and every send carries a non-empty plain-text alternative alongside the HTML.
 */
describe("EmailService — brand restyle (2026-09-17): shared layout invariants", () => {
  const BRAND_LOGO_URL = `${BRAND.origin}${BRAND.emailLogo}`;

  it("sendSetPasswordEmail (platform-branded): logo is an absolute https URL with alt text, brand colors present, Arial stack, non-empty text part", async () => {
    const svc = makeService();
    const sendSpy = jest
      .spyOn(svc, "sendPlatform")
      .mockResolvedValue({ delivered: true, transport: "smtp" } as any);

    await svc.sendSetPasswordEmail({
      tenantId: null,
      to: "a@b.com",
      username: "acme_owner",
      setPasswordUrl: "https://app.routeflow.info/reset-password?token=abc123",
      expiryHours: 72,
    });

    const call = sendSpy.mock.calls[0][0];
    expect(call.html).toContain(`src="${BRAND_LOGO_URL}"`);
    expect(call.html).toContain('alt="RouteFlow"');
    expect(call.html).toContain("#1D2A3D"); // Route Navy header
    expect(call.html).toContain("#087D76"); // Route Teal button
    expect(call.html).toContain("Arial,Helvetica,sans-serif");
    expect(call.html).not.toContain("-apple-system");
    // Only the DARK mark asset exists (no reversed/light version) — it must sit on a white
    // chip on the navy header, or it renders dark-on-dark and is effectively invisible (caught
    // visually via the proof screenshots before this assertion was added).
    const imgIndex = call.html.indexOf(`src="${BRAND_LOGO_URL}"`);
    const surroundingMarkup = call.html.slice(Math.max(0, imgIndex - 200), imgIndex);
    expect(surroundingMarkup).toContain(`background:${"#FFFFFF"}`);
    expect(call.text).toBeTruthy();
    expect(call.text).toContain("https://app.routeflow.info/reset-password?token=abc123");
    expect(call.text).toContain("72 hours");
  });

  it("sendMergeVerificationEmail: branded header + button, text alternative carries the verify URL", async () => {
    const svc = makeService({ resendKey: "re_test" });
    const sendSpy = jest
      .spyOn(svc, "send")
      .mockResolvedValue({ delivered: true, transport: "resend" } as any);

    await svc.sendMergeVerificationEmail({
      to: "secondary@example.com",
      primaryEmail: "primary@example.com",
      verifyUrl: "https://web.test/merge/verify?token=abc",
    });

    const call = sendSpy.mock.calls[0][0];
    expect(call.html).toContain(`src="${BRAND_LOGO_URL}"`);
    expect(call.html).toContain("#087D76");
    expect(call.text).toContain("https://web.test/merge/verify?token=abc");
    expect(call.text).toContain("primary@example.com");
  });

  it("sendInvoice (tenant-branded): header shows the tenant's business name, not the RouteFlow mark; text alternative carries the totals", async () => {
    const svc = makeService();
    const sendSpy = jest
      .spyOn(svc, "send")
      .mockResolvedValue({ delivered: true, transport: "smtp" } as any);

    await svc.sendInvoice({
      to: "buyer@example.com",
      customerName: "Acme Buyer",
      invoiceNumber: "INV-3001",
      invoiceId: "inv-3001",
      issueDate: "Feb 1, 2026",
      dueDate: "Mar 1, 2026",
      total: 100,
      items: [{ description: "Widget", qty: 2, unitPrice: 50, subtotal: 100 }],
    } as any);

    const call = sendSpy.mock.calls[0][0];
    // Tenant mail is the tenant's own correspondence — the header names THEM, not RouteFlow.
    expect(call.html).not.toContain(`src="${BRAND_LOGO_URL}"`);
    expect(call.html).toContain("#1D2A3D");
    expect(call.text).toBeTruthy();
    expect(call.text).toContain("Widget");
    expect(call.text).toContain("$100.00");
    expect(call.text).toContain("INV-3001");
  });

  it("sendLowStockDigest: branded shell + a non-empty text alternative naming the low-stock items", async () => {
    const config = {
      get: (k: string) =>
        k === "EMAIL_FROM" ? "RouteFlow <invoices@send.routeflow.info>" : undefined,
    } as any;
    const prisma = { getTenantId: () => null } as any;
    const encryption = { decrypt: (v: string) => v } as any;
    const mailboxSend = {
      trySend: jest.fn().mockResolvedValue({ delivered: false, transport: "mailbox" }),
    } as any;
    const svc = new EmailService(
      config,
      prisma,
      encryption,
      mailboxSend,
      {
        record: jest.fn(),
      } as any,
      {} as any,
    );
    const sendSpy = jest
      .spyOn(svc, "send")
      .mockResolvedValue({ delivered: true, transport: "resend" } as any);

    await svc.sendLowStockDigest({
      tenantId: "t-acme",
      to: "admin@acme.example",
      businessName: "Acme Wholesale",
      items: [{ name: "Acme Widget", sku: "WID-001", currentStock: 3, reorderPoint: 10 }],
    });

    const call = sendSpy.mock.calls[0][0];
    expect(call.html).toContain("#1D2A3D");
    expect(call.text).toBeTruthy();
    expect(call.text).toContain("Acme Widget");
    expect(call.text).toContain("WID-001");
  });
});

describe("EmailService — mailbox add-on gate fall-through", () => {
  it("an `addon_required` mailbox result is a plain skip: the next transport (tenant SMTP) is attempted", async () => {
    const sendMail = jest.fn().mockResolvedValue({ messageId: "m-smtp" });
    (nodemailer.createTransport as jest.Mock).mockReturnValue({ sendMail });
    const trySend = jest
      .fn()
      .mockResolvedValue({ delivered: false, transport: "mailbox", error: "addon_required" });
    const svc = makeService({
      mailboxSend: { trySend },
      systemConfigRows: [
        { key: "email.smtpHost", value: "smtp.example.com" },
        { key: "email.smtpUser", value: "user@example.com" },
        { key: "email.smtpPassword", value: "pw" },
        { key: "email.smtpPort", value: "587" },
      ],
    });

    const res = await svc.send({ tenantId: null, to: "a@b.com", subject: "x", html: "<p>x</p>" });

    expect(trySend).toHaveBeenCalledTimes(1);
    expect(sendMail).toHaveBeenCalledTimes(1);
    expect(res).toMatchObject({ delivered: true, transport: "smtp" });
  });
});

describe("EmailService — send() logs never carry a full recipient address; Resend messages are redacted (B927, #2873)", () => {
  const TO = "owner@acme.example";
  const smtpRows = () => [
    { key: "email.smtpHost", value: "smtp.example.com" },
    { key: "email.smtpUser", value: "user@example.com" },
    { key: "email.smtpPassword", value: "pw" },
    { key: "email.smtpPort", value: "587" },
  ];
  const logged = (svc: EmailService) => {
    const logger = (svc as any).logger;
    const spies = (["log", "warn", "error"] as const).map((l) => jest.spyOn(logger, l));
    return () => spies.flatMap((s) => s.mock.calls.map((c) => String(c[0]))).join("\n");
  };
  const noFullAddress = (text: string) => {
    expect(text).toContain("@acme.example");
    expect(text).not.toContain("owner@");
  };

  it("tenant SMTP success log is domain-only", async () => {
    const sendMail = jest.fn().mockResolvedValue({ messageId: "m1" });
    (nodemailer.createTransport as jest.Mock).mockReturnValue({ sendMail });
    const svc = makeService({ systemConfigRows: smtpRows() });
    const read = logged(svc);
    await svc.send({ tenantId: null, to: TO, subject: "x", html: "<p>x</p>" });
    noFullAddress(read());
  });

  it("platform SMTP success log inside send() is domain-only", async () => {
    const sendMail = jest.fn().mockResolvedValue({ messageId: "m2" });
    (nodemailer.createTransport as jest.Mock).mockReturnValue({ sendMail });
    const svc = makeService({
      smtpHost: "smtp.platform.example",
      smtpUser: "noreply@platform.example",
      smtpPass: "pw",
    });
    const read = logged(svc);
    await svc.send({ tenantId: null, to: TO, subject: "x", html: "<p>x</p>" });
    noFullAddress(read());
  });

  it("Resend rejection and throw logs in send() are domain-only", async () => {
    const svc = makeService({ resendKey: "re_test" });
    const read = logged(svc);
    (svc as any).resend.emails.send = jest
      .fn()
      .mockResolvedValueOnce({ data: null, error: { message: "rejected" } })
      .mockRejectedValueOnce(new Error("boom"));
    await svc.send({ tenantId: null, to: TO, subject: "x", html: "<p>x</p>" });
    await svc.send({ tenantId: null, to: TO, subject: "x", html: "<p>x</p>" });
    noFullAddress(read());
  });

  it("Resend success log in send() is domain-only", async () => {
    const svc = makeService({ resendKey: "re_test" });
    const read = logged(svc);
    (svc as any).resend.emails.send = jest
      .fn()
      .mockResolvedValue({ data: { id: "e1" }, error: null });
    await svc.send({ tenantId: null, to: TO, subject: "x", html: "<p>x</p>" });
    noFullAddress(read());
  });

  it("the no-transport 'EMAIL NOT SENT' warning is domain-only", async () => {
    const svc = makeService();
    const read = logged(svc);
    await svc.send({ tenantId: null, to: TO, subject: "x", html: "<p>x</p>" });
    noFullAddress(read());
  });

  it("the error RETURNED to callers on a Resend rejection/throw is redacted too", async () => {
    const leaky = "connect ECONNREFUSED 10.0.1.4:443 for owner@acme.example";
    const svc = makeService({ resendKey: "re_test" });
    (svc as any).resend.emails.send = jest
      .fn()
      .mockResolvedValueOnce({ data: null, error: { message: leaky } })
      .mockResolvedValueOnce({ data: null, error: { message: leaky } })
      .mockRejectedValueOnce(new Error(leaky))
      .mockRejectedValueOnce(new Error(leaky));
    const results = [
      await svc.send({ tenantId: null, to: TO, subject: "x", html: "<p>x</p>" }),
      await svc.sendPlatform({ tenantId: null, to: TO, subject: "x", html: "<p>x</p>" }),
      await svc.send({ tenantId: null, to: TO, subject: "x", html: "<p>x</p>" }),
      await svc.sendPlatform({ tenantId: null, to: TO, subject: "x", html: "<p>x</p>" }),
    ];
    for (const r of results) {
      expect(r.delivered).toBe(false);
      expect(r.error ?? "").not.toContain("10.0.1.4");
      expect(r.error ?? "").not.toContain("owner@");
      expect(r.error ?? "").toContain("[address]");
    }
  });

  it("Resend error text is redacted of address literals in both send() and sendPlatform() logs", async () => {
    const leaky = "connect ECONNREFUSED 10.0.1.4:443 via ::1:587";
    const svc = makeService({ resendKey: "re_test" });
    const read = logged(svc);
    (svc as any).resend.emails.send = jest
      .fn()
      .mockResolvedValue({ data: null, error: { message: leaky } });
    await svc.send({ tenantId: null, to: TO, subject: "x", html: "<p>x</p>" });
    await svc.sendPlatform({ tenantId: null, to: TO, subject: "x", html: "<p>x</p>" });
    (svc as any).resend.emails.send = jest.fn().mockRejectedValue(new Error(leaky));
    await svc.send({ tenantId: null, to: TO, subject: "x", html: "<p>x</p>" });
    await svc.sendPlatform({ tenantId: null, to: TO, subject: "x", html: "<p>x</p>" });
    const text = read();
    expect(text).not.toContain("10.0.1.4");
    expect(text).not.toContain("::1:587");
    expect(text).toContain("[address]");
  });
});

describe("redactAddresses — masks IP literals AND email addresses (keeps the domain)", () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { redactAddresses } = require("./email.service") as {
    redactAddresses: (s: string) => string;
  };

  it("masks a plain address, keeping the domain", () => {
    expect(redactAddresses("rejected owner@acme.example today")).toBe(
      "rejected ***@acme.example today",
    );
  });

  it("masks the address inside a display-name form", () => {
    expect(redactAddresses('bad recipient "Acme Store <owner@acme.example>"')).toBe(
      'bad recipient "Acme Store <***@acme.example>"',
    );
  });

  it("masks every address in one string, including plus-tags and subdomains", () => {
    expect(redactAddresses("to a.b+tag@mail.acme.example, cc c@other.org and d@x.co.uk")).toBe(
      "to ***@mail.acme.example, cc ***@other.org and ***@x.co.uk",
    );
  });

  it("leaves IP masking unchanged", () => {
    expect(redactAddresses("connect EHOSTUNREACH 10.0.1.4:587")).toBe(
      "connect EHOSTUNREACH [address]:587",
    );
    expect(redactAddresses("connect ECONNREFUSED ::1:587")).toContain("[address]");
  });

  // Linear-time proof WITHOUT a wall-clock bound (a loaded host stretches wall time by the scheduler's whim,
  // not by the work done). The CPU time of the redactor itself (process.cpuUsage, as db-lane-script.spec #20)
  // is measured for a SMALL input run GROWTH x M times against a GROWTH x LARGER input run M times, so both
  // batches process the same total characters. A linear redactor costs ~the same for both (ratio ~1); a
  // quadratic one costs ~GROWTH x more on the large input. M is calibrated so a batch burns >= MIN_BATCH_MS of
  // CPU (the OS CPU clock ticks at ~15 ms on Windows), and the MIN of REPS repetitions drops scheduler/GC noise.
  const SMALL = 1_000;
  const LARGE = 16_000; // GROWTH x SMALL, well under the 65_536 pre-cap so the cap cannot mask a regression
  const GROWTH = LARGE / SMALL;
  const REPS = 3;
  const MIN_BATCH_MS = 60;
  const cpuMs = (fn: () => void): number => {
    const t0 = process.cpuUsage();
    fn();
    const t = process.cpuUsage(t0);
    return (t.user + t.system) / 1000;
  };
  /**
   * cost(LARGE x M) / cost(SMALL x GROWTH x M): ~1 when linear, ~GROWTH when quadratic. The small and large
   * batches are measured in turns (small, large, small, large ...) and the MIN of each is kept, so a load swing
   * on a busy host lands on both sides instead of biasing one (I-187: all-large-then-all-small flaked at 100% CPU).
   */
  const scalingRatio = (shape: (n: number) => string, fn: (s: string) => unknown): number => {
    const small = shape(SMALL);
    const large = shape(LARGE);
    const runSmall = (m: number) => () => {
      for (let i = 0; i < GROWTH * m; i++) fn(small);
    };
    const runLarge = (m: number) => () => {
      for (let i = 0; i < m; i++) fn(large);
    };
    runSmall(1)(); // warm up the regex JIT before measuring
    runLarge(1)();
    let m = 1;
    while (cpuMs(runSmall(m)) < MIN_BATCH_MS && m < 1 << 20) m *= 2;
    let bestSmall = Infinity;
    let bestLarge = Infinity;
    for (let i = 0; i < REPS; i++) {
      bestSmall = Math.min(bestSmall, cpuMs(runSmall(m)));
      bestLarge = Math.min(bestLarge, cpuMs(runLarge(m)));
    }
    return bestLarge / Math.max(bestSmall, 1);
  };
  /**
   * A ratio over the bound is measured once more before it fails: a quadratic redactor is ~GROWTH every time,
   * a load spike is not. The lower of the two is asserted.
   */
  const confirmedRatio = (shape: (n: number) => string, fn: (s: string) => unknown): number => {
    const first = scalingRatio(shape, fn);
    return first < MAX_LINEAR_RATIO ? first : Math.min(first, scalingRatio(shape, fn));
  };
  // Linear => ~1 (measured 0.6-1.6); a quadratic redactor => ~GROWTH (measured 16-19 with the unbounded
  // `[...]+@` form this function replaced). 6 sits well clear of both.
  const MAX_LINEAR_RATIO = 6;

  const HOSTILE_SHAPES: Array<[string, (n: number) => string]> = [
    ["no '@' (letters)", (n) => "a".repeat(n)],
    ["dots", (n) => "a.".repeat(n / 2)],
    ["dashes", (n) => "a-".repeat(n / 2)],
    ["colons", (n) => "1:".repeat(n / 2)],
    ["many '@'", (n) => "x@".repeat(n / 2)],
    ["one trailing '@'", (n) => `${"a".repeat(n - 1)}@`],
  ];

  it("the ratio still catches a quadratic cost (control: interleaving and the re-measure mask nothing)", () => {
    // ~n^2 / 256 steps: measured 10-13x the small input's CPU per character (bound MAX_LINEAR_RATIO), cheap enough
    // for a unit test; it always takes the re-measure path, so it is the slowest case here (~5 s)
    const quadratic = (s: string) => {
      let x = 0;
      for (let i = 0; i < s.length; i++) for (let j = 0; j < i >> 7; j++) x++;
      return x;
    };
    expect(confirmedRatio((n) => "a".repeat(n), quadratic)).toBeGreaterThan(MAX_LINEAR_RATIO);
  });

  it("a hostile 50k string with no @ is capped and linear (no quadratic backtracking)", () => {
    const out = redactAddresses("a".repeat(50_000));
    expect(out.length).toBeLessThanOrEqual(4096);
    expect(confirmedRatio((n) => "a".repeat(n), redactAddresses)).toBeLessThan(MAX_LINEAR_RATIO);
  });

  it.each(HOSTILE_SHAPES)(
    "stays linear on the pathological shape: %s (CPU cost does not grow faster than input)",
    (_name, shape) => {
      expect(redactAddresses(shape(50_000)).length).toBeLessThanOrEqual(4096);
      expect(confirmedRatio(shape, redactAddresses)).toBeLessThan(MAX_LINEAR_RATIO);
    },
  );

  it("handles an address and an IP together, and text with neither", () => {
    expect(redactAddresses("x@acme.example failed at 10.0.1.4")).toBe(
      "***@acme.example failed at [address]",
    );
    expect(redactAddresses("plain message")).toBe("plain message");
  });
});

/** SA-1029 E-R1: the invoice email carries the per-piece price beside a pack line (display only). */
describe("EmailService.sendInvoice — per-piece price (SA-1029 E-R1)", () => {
  const packLine = {
    description: "Acme Pack",
    qty: 48,
    boxes: 2,
    pieces: 0,
    unitPrice: 48,
    subtotal: 96,
    perBaseUnit: { price: 2, unit: "pc" },
  };
  const base = {
    to: "buyer@example.com",
    customerName: "Acme Buyer",
    invoiceNumber: "INV-5001",
    invoiceId: "inv-5001",
    issueDate: "Jan 1, 2026",
    dueDate: "Jan 31, 2026",
    total: 96,
    totalPaid: 0,
    balanceDue: 96,
  };

  it("E-R1: the HTML table has a Per piece header and $2.00/pc", async () => {
    const svc = makeService();
    const sendSpy = jest
      .spyOn(svc, "send")
      .mockResolvedValue({ delivered: true, transport: "smtp" } as any);
    await svc.sendInvoice({ ...base, items: [packLine] } as any);
    const html = sendSpy.mock.calls[0][0].html as string;
    expect(html).toContain("Per piece");
    expect(html).toContain("$2.00/pc");
  });

  it("E-R1: the text line reads qty 2 boxes @ $48.00 ($2.00/pc) = $96.00", async () => {
    const svc = makeService();
    const sendSpy = jest
      .spyOn(svc, "send")
      .mockResolvedValue({ delivered: true, transport: "smtp" } as any);
    await svc.sendInvoice({ ...base, items: [packLine] } as any);
    expect(sendSpy.mock.calls[0][0].text as string).toContain(
      "qty 2 boxes @ $48.00 ($2.00/pc) = $96.00",
    );
  });

  it("G-1: a loose-only email has no Per piece header", async () => {
    const svc = makeService();
    const sendSpy = jest
      .spyOn(svc, "send")
      .mockResolvedValue({ delivered: true, transport: "smtp" } as any);
    await svc.sendInvoice({
      ...base,
      items: [{ description: "Loose", qty: 3, unitPrice: 5, subtotal: 15, perBaseUnit: null }],
    } as any);
    expect(sendSpy.mock.calls[0][0].html as string).not.toContain("Per piece");
  });

  // Owner ruling 2026-11-04: the tenant's `invoice.hidePerPiece` (passed in as `hidePerPiece`) turns the column off.
  it("S-1: with hidePerPiece the HTML has no Per piece header or cell, and the Price cell stays", async () => {
    const svc = makeService();
    const sendSpy = jest
      .spyOn(svc, "send")
      .mockResolvedValue({ delivered: true, transport: "smtp" } as any);
    await svc.sendInvoice({ ...base, hidePerPiece: true, items: [packLine] } as any);
    const html = sendSpy.mock.calls[0][0].html as string;
    expect(html).not.toContain("Per piece");
    expect(html).not.toContain("$2.00/pc");
    expect(html).toContain("$48.00");
  });

  it("S-2: with hidePerPiece the text line drops the per-piece figure", async () => {
    const svc = makeService();
    const sendSpy = jest
      .spyOn(svc, "send")
      .mockResolvedValue({ delivered: true, transport: "smtp" } as any);
    await svc.sendInvoice({ ...base, hidePerPiece: true, items: [packLine] } as any);
    const text = sendSpy.mock.calls[0][0].text as string;
    expect(text).toContain("qty 2 boxes @ $48.00 = $96.00");
    expect(text).not.toContain("$2.00/pc");
  });

  it("S-3: hidePerPiece false (or absent) keeps today's column", async () => {
    const svc = makeService();
    const sendSpy = jest
      .spyOn(svc, "send")
      .mockResolvedValue({ delivered: true, transport: "smtp" } as any);
    await svc.sendInvoice({ ...base, hidePerPiece: false, items: [packLine] } as any);
    expect(sendSpy.mock.calls[0][0].html as string).toContain("Per piece");
  });
});

// R6a (T10c): the invoice email's Amount Paid / Balance Due lines follow invoice.hideAmountPaid / hideBalanceDue.
describe("EmailService.sendInvoice - Amount Paid / Balance Due switches (R6a, T10c)", () => {
  const base = {
    to: "buyer@example.com",
    customerName: "Acme Buyer",
    invoiceNumber: "INV-6001",
    invoiceId: "inv-6001",
    issueDate: "Jan 1, 2026",
    dueDate: "Jan 31, 2026",
    total: 200,
    totalPaid: 50,
    creditApplied: 40,
    advanceApplied: 20,
    creditNoteNumbers: ["CN-7"],
    balanceDue: 90,
    items: [{ description: "Sample Cola 12pk", qty: 2, unitPrice: 100, subtotal: 200 }],
  };
  const send = async (over: Record<string, unknown>) => {
    const svc = makeService();
    const sendSpy = jest
      .spyOn(svc, "send")
      .mockResolvedValue({ delivered: true, transport: "smtp" } as any);
    await svc.sendInvoice({ ...base, ...over } as any);
    return sendSpy.mock.calls[0][0] as { html: string; text: string };
  };

  // Master's Balance Due row and line, pinned literally so a change to the shared template can't pass both sides.
  const BALANCE_TR = '<tr style="background:#f9fafb;">';
  const BALANCE_LABEL =
    'font-size:14px;font-weight:700;color:#1D2A3D;text-align:right;">Balance Due</td>';
  const BALANCE_VALUE =
    'font-size:16px;font-weight:700;color:#dc2626;text-align:right;">$90.00</td>';
  const totalRowAfter = (html: string) => {
    const at = html.indexOf('text-align:right;">Total</td>');
    return at < 0 ? "" : html.slice(at, at + 220);
  };

  it("both on (absent or false) = today's body exactly", async () => {
    const today = await send({});
    const off = await send({ hideAmountPaid: false, hideBalanceDue: false });
    expect(off.html).toBe(today.html);
    expect(off.text).toBe(today.text);
    expect(today.html).toContain("Amount Paid");
    expect(today.html).toContain(BALANCE_TR);
    expect(today.html).toContain(BALANCE_LABEL);
    expect(today.html).toContain(BALANCE_VALUE);
    expect(today.text).toContain("Amount Paid: $50.00");
    expect(today.text).toContain("Advance applied: $20.00\nBalance Due: $90.00");
  });

  it("paid off drops only the Amount Paid line (HTML and text)", async () => {
    const { html, text } = await send({ hideAmountPaid: true });
    expect(html).not.toContain("Amount Paid");
    expect(text).not.toContain("Amount Paid");
    expect(html).toContain("Balance Due");
    expect(text).toContain("Balance Due: $90.00");
    expect(html).toContain("Credit issued");
    expect(html).toContain("Advance applied");
    expect(text).toContain("Credit issued");
    expect(text).toContain("Advance applied");
  });

  it("balance off drops only the Balance Due line (HTML and text)", async () => {
    const { html, text } = await send({ hideBalanceDue: true });
    expect(html).not.toContain("Balance Due");
    expect(text).not.toContain("Balance Due");
    expect(html).toContain("Amount Paid");
    expect(text).toContain("Amount Paid: $50.00");
    expect(html).toContain("Credit issued");
    expect(html).toContain("Advance applied");
  });

  // Owner 2026-11-18 22:28Z "Keep Total in place": Total sits above the Paid / credit / advance lines, never at the bottom.
  it("balance off prints Total above the Paid / credit lines (text and HTML); both on adds none", async () => {
    const off = await send({ hideBalanceDue: true });
    expect(off.text).toContain(
      "Total: $200.00\nAmount Paid: $50.00\nCredit issued — CN-7: $40.00\nAdvance applied: $20.00\n",
    );
    expect(totalRowAfter(off.html)).toContain("$200.00</td>");
    const at = (label: string) => off.html.indexOf(`text-align:right;">${label}</td>`);
    expect(at("Total")).toBeGreaterThan(at("Items"));
    expect(at("Total")).toBeLessThan(at("Amount Paid"));
    expect(at("Amount Paid")).toBeLessThan(at("Advance applied"));
    for (const over of [
      {},
      { hideAmountPaid: true },
      { hideAmountPaid: false, hideBalanceDue: false },
    ]) {
      const on = await send(over);
      expect(on.text).not.toContain("Total: ");
      expect(totalRowAfter(on.html)).toBe("");
    }
  });

  it("balance off: the last money line is not Total (pin, owner 22:28Z)", async () => {
    const off = await send({ hideBalanceDue: true });
    const moneyLines = off.text.split("\n").filter((l) => /\$\d/.test(l) && !/ = \$/.test(l));
    expect(moneyLines[moneyLines.length - 1]).toBe("Advance applied: $20.00");
    // label cells only (they carry the colspan); value cells are skipped
    const labels = [...off.html.matchAll(/colspan="\d+" style="[^"]*">([^<]+)<\/td>/g)].map(
      (m) => m[1],
    );
    expect(labels[labels.length - 1]).toBe("Advance applied");
    expect(off.text).not.toContain("Advance applied: $20.00\nTotal");
  });

  it("with both off the totals paragraph still carries the Total line, and no empty paragraph", async () => {
    const { text } = await send({
      hideAmountPaid: true,
      hideBalanceDue: true,
      creditApplied: 0,
      advanceApplied: 0,
      totalPaid: 0,
    });
    expect(text).toContain("Total: $200.00");
    expect(text).not.toContain("\n\n\n");
  });

  it("a reminder keeps showing the balance whatever the switches say", async () => {
    const plain = await send({ isReminder: true });
    const flagged = await send({ isReminder: true, hideAmountPaid: true, hideBalanceDue: true });
    expect(flagged.html).toBe(plain.html);
    expect(flagged.text).toBe(plain.text);
    expect(flagged.html).toContain("Balance Due");
  });
});

// B460 (SA-1167 R2): the subject is made header-safe at the send seam, once, for every template. The seam
// is two entries: the public send() (tenant mail) and sendPlatform() (the billing and account mail).
describe("EmailService — one-line subject at the send seam (B460)", () => {
  const HOSTILE = "Trial ended — Acme & Co\r\nBcc: x@acme.test";
  const SAFE = "Trial ended — Acme & Co Bcc: x@acme.test";

  it("sendPlatform hands the transport a one-line subject", async () => {
    const sendMail = jest.fn().mockResolvedValue({ messageId: "m1" });
    (nodemailer.createTransport as jest.Mock).mockReturnValue({ sendMail });
    const svc = makeService({ smtpHost: "smtp.example.com", smtpUser: "u", smtpPass: "p" });
    const res = await svc.sendPlatform({
      tenantId: null,
      to: "a@acme.test",
      subject: HOSTILE,
      html: "<p>x</p>",
    });
    expect(res.delivered).toBe(true);
    expect(sendMail).toHaveBeenCalledTimes(1);
    expect(sendMail.mock.calls[0][0].subject).toBe(SAFE);
  });

  it("send() passes a one-line subject down the transport chain", async () => {
    const svc = makeService();
    const chain = jest
      .spyOn(svc as any, "sendUnrecorded")
      .mockResolvedValue({ delivered: true, transport: "smtp" });
    await svc.send({ tenantId: null, to: "a@acme.test", subject: HOSTILE, html: "<p>x</p>" });
    expect(chain).toHaveBeenCalledTimes(1);
    expect((chain.mock.calls[0][0] as any).subject).toBe(SAFE);
  });

  it("a recorded send (delivery context) gets the same one-line subject", async () => {
    const svc = makeService();
    const chain = jest
      .spyOn(svc as any, "sendUnrecorded")
      .mockResolvedValue({ delivered: true, transport: "smtp" });
    await svc.send({
      tenantId: null,
      to: "a@acme.test",
      subject: HOSTILE,
      html: "<p>x</p>",
      delivery: { tenantId: "t1", kind: "INVOICE", entityType: "Invoice", entityId: "i1" } as any,
    });
    expect((chain.mock.calls[0][0] as any).subject).toBe(SAFE);
  });
});

// SA-1197 (T21, T11, T22-tone): the invoice email prints the server's account rows under Balance Due, HTML and text alike.
describe("EmailService.sendInvoice - the account block (SA-1197)", () => {
  const base = {
    to: "buyer@example.com",
    customerName: "Acme Buyer",
    invoiceNumber: "INV-6101",
    invoiceId: "inv-6101",
    issueDate: "Nov 1, 2026",
    dueDate: "Dec 1, 2026",
    total: 50,
    totalPaid: 0,
    balanceDue: 50,
    items: [{ description: "Sample Cola 12pk", qty: 1, unitPrice: 50, subtotal: 50 }],
  };
  const FULL = [
    {
      kind: "heading",
      label: "Customer account balance as of Nov 21, 2026, 4:46 PM CST",
      amount: null,
    },
    { kind: "others", label: "Other unpaid invoices", amount: 30 },
    { kind: "thisInvoice", label: "This invoice", amount: 50 },
    { kind: "openBalance", label: "Open balance", amount: 80 },
  ];
  const ONE = [
    { kind: "openBalanceOn", label: "Open balance on Nov 21, 2026, 4:46 PM CST", amount: 80 },
  ];
  const send = async (over: Record<string, unknown>) => {
    const svc = makeService();
    const sendSpy = jest
      .spyOn(svc, "send")
      .mockResolvedValue({ delivered: true, transport: "smtp" } as any);
    await svc.sendInvoice({ ...base, ...over } as any);
    return sendSpy.mock.calls[0][0] as { html: string; text: string };
  };

  it("T18 guard: no rows (absent or empty) = today's body exactly", async () => {
    const today = await send({});
    const empty = await send({ accountRows: [] });
    expect(empty.html).toBe(today.html);
    expect(empty.text).toBe(today.text);
  });

  it("the full block prints under Balance Due, in HTML and text, with the same rows", async () => {
    const { html, text } = await send({ accountRows: FULL });
    const balanceAt = html.indexOf(">Balance Due</td>");
    expect(balanceAt).toBeGreaterThan(0);
    for (const row of FULL) {
      const at = html.indexOf(`>${row.label}</td>`);
      expect(at).toBeGreaterThan(balanceAt);
    }
    expect(html).toContain(">$30.00</td>");
    expect(html).toContain(">$80.00</td>");
    expect(text).toContain(
      "Balance Due: $50.00\nCustomer account balance as of Nov 21, 2026, 4:46 PM CST\nOther unpaid invoices: $30.00\nThis invoice: $50.00\nOpen balance: $80.00",
    );
  });

  it("T22 tone: the block is neutral, never the danger red or the success green", async () => {
    const { html } = await send({ accountRows: FULL });
    const start = html.lastIndexOf(
      "<tr>",
      html.indexOf(">Customer account balance as of Nov 21, 2026, 4:46 PM CST</td>"),
    );
    const end = html.indexOf("</tr>", html.indexOf(">Open balance</td>")) + 5;
    const blockRows = html.slice(start, end);
    expect(blockRows).toContain("Other unpaid invoices");
    expect(blockRows).not.toMatch(/#dc2626|#16a34a/);
  });

  it("T11: Balance Due hidden -> the one 'Open balance on' line, and no Balance Due", async () => {
    const { html, text } = await send({ hideBalanceDue: true, accountRows: ONE });
    expect(html).not.toContain("Balance Due");
    expect(html).toContain(">Open balance on Nov 21, 2026, 4:46 PM CST</td>");
    expect(html).not.toContain("This invoice");
    expect(text).toContain("Open balance on Nov 21, 2026, 4:46 PM CST: $80.00");
    expect(text).not.toContain("This invoice");
  });

  it("T21 guard: a reminder never prints the block, even if rows are passed", async () => {
    const { html, text } = await send({ isReminder: true, accountRows: FULL });
    expect(html).not.toContain("Other unpaid invoices");
    expect(text).not.toContain("Other unpaid invoices");
  });

  it("C12: a label is escaped like any text (the block prints constants, but the renderer never trusts them)", async () => {
    const { html } = await send({
      accountRows: [{ kind: "openBalanceOn", label: "Open <b> on", amount: 1 }],
    });
    expect(html).toContain("Open &lt;b&gt; on");
  });
});
