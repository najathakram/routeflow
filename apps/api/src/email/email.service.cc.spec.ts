import { EmailService } from "./email.service";
import { CC_REFUSAL_TEXT, EMAIL_CC_MAX } from "./email-cc";

jest.mock("nodemailer", () => ({ createTransport: jest.fn() }));
// B909: the mocked Resend client refuses by default; a test that needs a delivery overrides it.
jest.mock("resend", () => ({
  Resend: jest.fn().mockImplementation(() => ({
    emails: {
      send: jest.fn().mockResolvedValue({ data: null, error: { message: "resend is mocked" } }),
    },
  })),
}));
import * as nodemailer from "nodemailer";

/**
 * IF-8a (invoice-first decision 2026-12-01, section 11.4, PR 6): the transport carries up to three
 * CC addresses and records the outcome per recipient, so a bad CC address never marks the
 * customer's delivery as failed. No caller in this PR: these tests call `send()` directly.
 * Mocked at the module boundary (nodemailer, Resend, the mailbox service, the delivery recorder).
 */
const CUSTOMER = "buyer@acme.test";
const A = "office@acme-supply.test";
const B = "books@acme-supply.test";

const smtpRows = [
  { key: "email.smtpHost", value: "smtp.example.com" },
  { key: "email.smtpUser", value: "user@example.com" },
  { key: "email.smtpPassword", value: "pw" },
  { key: "email.smtpPort", value: "587" },
];

function makeService(
  opts: {
    tenantSmtp?: boolean;
    platformSmtp?: boolean;
    resendKey?: string;
    mailboxSend?: { trySend: jest.Mock };
    record?: jest.Mock;
    wall?: { klass: string; allowed?: string[] };
  } = {},
) {
  const env: Record<string, string | undefined> = {
    RESEND_API_KEY: opts.resendKey,
    ...(opts.platformSmtp
      ? { SMTP_HOST: "smtp.platform.test", SMTP_USER: "mail@platform.test", SMTP_PASS: "pw" }
      : {}),
  };
  const queryRaw = jest
    .fn()
    .mockResolvedValue(opts.wall?.allowed ? [{ value: JSON.stringify(opts.wall.allowed) }] : []);
  const prisma = {
    getTenantId: () => "t1",
    tenant: {
      findUnique: jest.fn().mockResolvedValue({ class: opts.wall?.klass ?? "PRODUCTION" }),
    },
    $queryRaw: queryRaw,
    forTenant: () => ({
      systemConfig: {
        findMany: jest.fn().mockResolvedValue(opts.tenantSmtp ? smtpRows : []),
        findFirst: jest.fn().mockResolvedValue(null),
      },
    }),
    tenantConfig: { findFirst: jest.fn().mockResolvedValue(null) },
    user: { findFirst: jest.fn().mockResolvedValue(null) },
  } as any;
  const mailboxSend =
    opts.mailboxSend ??
    ({ trySend: jest.fn().mockResolvedValue({ delivered: false, transport: "mailbox" }) } as any);
  const record = opts.record ?? jest.fn();
  const svc = new EmailService(
    { get: (k: string) => env[k] } as any,
    prisma,
    { decrypt: (v: string) => v } as any,
    mailboxSend,
    { record } as any,
    {} as any,
  );
  return { svc, record, mailboxSend, queryRaw };
}

const delivery = {
  tenantId: "t1",
  kind: "INVOICE_SENT" as const,
  entityType: "Invoice",
  entityId: "inv-1",
};
const mail = { tenantId: "t1", to: CUSTOMER, subject: "Invoice INV-1", html: "<p>x</p>" };

function smtpTransport(...results: Array<{ messageId: string; rejected?: string[] } | Error>) {
  const sendMail = jest.fn();
  for (const r of results) {
    if (r instanceof Error) sendMail.mockRejectedValueOnce(r);
    else sendMail.mockResolvedValueOnce({ accepted: [], rejected: [], ...r });
  }
  (nodemailer.createTransport as jest.Mock).mockReturnValue({ sendMail });
  return sendMail;
}

beforeEach(() => jest.clearAllMocks());

describe("IF-8a: cc on every route", () => {
  it("send with cc [a, b] over tenant SMTP: To is the customer, Cc is a and b", async () => {
    const sendMail = smtpTransport({ messageId: "m1" });
    const { svc } = makeService({ tenantSmtp: true });
    const res = await svc.send({ ...mail, cc: [A, B] });
    expect(res.delivered).toBe(true);
    expect(sendMail).toHaveBeenCalledTimes(1);
    expect(sendMail.mock.calls[0][0]).toMatchObject({ to: CUSTOMER, cc: [A, B] });
  });

  it("each route passes cc: connected mailbox", async () => {
    const trySend = jest
      .fn()
      .mockResolvedValue({ delivered: true, transport: "mailbox", id: "g1" });
    const { svc } = makeService({ mailboxSend: { trySend } });
    await svc.send({ ...mail, cc: [A, B] });
    expect(trySend).toHaveBeenCalledWith(
      "t1",
      expect.objectContaining({ to: CUSTOMER, cc: [A, B] }),
    );
  });

  it("each route passes cc: tenant SMTP", async () => {
    const sendMail = smtpTransport({ messageId: "m1" });
    const { svc } = makeService({ tenantSmtp: true });
    await svc.send({ ...mail, cc: [A] });
    expect(sendMail.mock.calls[0][0].cc).toEqual([A]);
  });

  it("each route passes cc: platform SMTP", async () => {
    const sendMail = smtpTransport({ messageId: "p1" });
    const { svc } = makeService({ platformSmtp: true });
    const res = await svc.send({ ...mail, cc: [A] });
    expect(res.route).toBe("platform-smtp");
    expect(sendMail.mock.calls[0][0]).toMatchObject({ to: CUSTOMER, cc: [A] });
  });

  it("each route passes cc: Resend", async () => {
    const { svc } = makeService({ resendKey: "re_test" });
    const resendSend = jest.fn().mockResolvedValue({ data: { id: "r1" }, error: null });
    (svc as any).resend.emails.send = resendSend;
    const res = await svc.send({ ...mail, cc: [A] });
    expect(res.route).toBe("resend");
    expect(resendSend.mock.calls[0][0]).toMatchObject({ to: CUSTOMER, cc: [A] });
  });

  it("GUARD send without cc: no cc key on the transport, one delivery row with the token, as today", async () => {
    const sendMail = smtpTransport({ messageId: "m1" });
    const { svc, record } = makeService({ tenantSmtp: true });
    await svc.send({ ...mail, delivery });
    expect("cc" in sendMail.mock.calls[0][0]).toBe(false);
    expect(record).toHaveBeenCalledTimes(1);
    expect(record.mock.calls[0][0]).toMatchObject({
      kind: "INVOICE_SENT",
      toAddress: CUSTOMER,
      status: "SENT",
      attempts: 1,
    });
    expect(record.mock.calls[0][0].refToken).toEqual(expect.any(String));
  });

  it("GUARD an empty cc list is a send without cc", async () => {
    const sendMail = smtpTransport({ messageId: "m1" });
    const { svc, record } = makeService({ tenantSmtp: true });
    await svc.send({ ...mail, delivery, cc: [] });
    expect("cc" in sendMail.mock.calls[0][0]).toBe(false);
    expect(record).toHaveBeenCalledTimes(1);
  });
});

describe("IF-8a: every cc address gets the checks To gets, before any transport", () => {
  it("a cc value with a line break and a second header is dropped; the customer send proceeds", async () => {
    const sendMail = smtpTransport({ messageId: "m1" });
    const { svc, record } = makeService({ tenantSmtp: true });
    const res = await svc.send({ ...mail, delivery, cc: [`${A}\r\nBcc: spy@elsewhere.test`, B] });
    expect(res.delivered).toBe(true);
    expect(sendMail.mock.calls[0][0].cc).toEqual([B]);
    const failed = record.mock.calls.map((c) => c[0]).filter((r) => r.status === "FAILED");
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({ kind: "INVOICE_CC", attempts: 0, refToken: null });
    expect(failed[0].toAddress).not.toMatch(/[\r\n]/);
    expect(failed[0].toAddress).not.toContain("office@");
  });

  it("a cc address at an internal sentinel domain is dropped, never sent", async () => {
    const sendMail = smtpTransport({ messageId: "m1" });
    const { svc } = makeService({ tenantSmtp: true });
    const res = await svc.send({ ...mail, cc: ["acme_store@imported.local"] });
    expect(res.delivered).toBe(true);
    expect(res.ccDelivered).toEqual([]); // IF-8b: a refused address is not reported as copied
    expect("cc" in sendMail.mock.calls[0][0]).toBe(false);
  });

  it(`four cc addresses are refused at the boundary (cap ${EMAIL_CC_MAX}): none is sent, the customer still is`, async () => {
    expect(EMAIL_CC_MAX).toBe(3);
    const sendMail = smtpTransport({ messageId: "m1" });
    const { svc, record } = makeService({ tenantSmtp: true });
    const four = [A, B, "c@acme-supply.test", "d@acme-supply.test"];
    const res = await svc.send({ ...mail, delivery, cc: four });
    expect(res.delivered).toBe(true);
    expect("cc" in sendMail.mock.calls[0][0]).toBe(false);
    const rows = record.mock.calls.map((c) => c[0]);
    expect(rows.find((r) => r.kind === "INVOICE_SENT")).toMatchObject({ status: "SENT" });
    const cc = rows.filter((r) => r.kind === "INVOICE_CC");
    expect(cc).toHaveLength(4);
    expect(cc.every((r) => r.status === "FAILED" && r.attempts === 0)).toBe(true);
  });

  it("the customer's own address and a repeat are not sent twice", async () => {
    const sendMail = smtpTransport({ messageId: "m1" });
    const { svc } = makeService({ tenantSmtp: true });
    await svc.send({ ...mail, cc: [CUSTOMER.toUpperCase(), A, A] });
    expect(sendMail.mock.calls[0][0].cc).toEqual([A]);
  });
});

describe("IF-8a: outcome per recipient", () => {
  it("customer accepted, cc b rejected by the server: customer SENT, a SENT, b FAILED; delivered", async () => {
    smtpTransport({ messageId: "<m1@smtp.example.com>", rejected: [B] });
    const { svc, record } = makeService({ tenantSmtp: true });
    const res = await svc.send({ ...mail, delivery, cc: [A, B] });
    expect(res.delivered).toBe(true);
    expect(res.ccDelivered).toEqual([A]); // IF-8b: only the address a server took
    const rows = record.mock.calls.map((c) => c[0]);
    expect(rows).toHaveLength(3);
    const [customer, ...cc] = rows;
    expect(customer).toMatchObject({ kind: "INVOICE_SENT", toAddress: CUSTOMER, status: "SENT" });
    expect(customer.refToken).toEqual(expect.any(String));
    const byAddr = Object.fromEntries(cc.map((r) => [r.toAddress, r]));
    expect(byAddr[A]).toMatchObject({
      kind: "INVOICE_CC",
      status: "SENT",
      refToken: null,
      providerMessageId: "<m1@smtp.example.com>",
      entityType: "Invoice",
      entityId: "inv-1",
    });
    expect(byAddr[B]).toMatchObject({ kind: "INVOICE_CC", status: "FAILED", refToken: null });
  });

  it("R-1481 m1: the server takes cc a but refuses the customer: a is SENT on that message, never sent again", async () => {
    const sendMail = smtpTransport({ messageId: "m1", rejected: [CUSTOMER] });
    const { svc, record } = makeService({ tenantSmtp: true });
    const res = await svc.send({ ...mail, delivery, cc: [A] });
    expect(res.delivered).toBe(false);
    expect(sendMail).toHaveBeenCalledTimes(1);
    const rows = record.mock.calls.map((c) => c[0]);
    expect(rows.find((r) => r.kind === "INVOICE_SENT")).toMatchObject({
      status: "FAILED",
      attempts: 1,
    });
    expect(rows.find((r) => r.kind === "INVOICE_CC")).toMatchObject({
      toAddress: A,
      status: "SENT",
      providerMessageId: "m1",
      route: "tenant-smtp",
    });
  });

  it("R-1481 m1: after the tenant server took cc a and refused the customer, the fallback carries no cc", async () => {
    const sendMail = smtpTransport({ messageId: "m1", rejected: [CUSTOMER] }, { messageId: "p2" });
    const { svc, record } = makeService({ tenantSmtp: true, platformSmtp: true });
    const res = await svc.send({ ...mail, delivery, cc: [A] });
    expect(res).toMatchObject({ delivered: true, route: "platform-smtp" });
    expect(sendMail).toHaveBeenCalledTimes(2);
    expect("cc" in sendMail.mock.calls[1][0]).toBe(false);
    const rows = record.mock.calls.map((c) => c[0]);
    expect(rows.find((r) => r.kind === "INVOICE_SENT")).toMatchObject({
      status: "SENT",
      attempts: 1,
    });
    expect(rows.filter((r) => r.kind === "INVOICE_CC")).toEqual([
      expect.objectContaining({ toAddress: A, status: "SENT", providerMessageId: "m1" }),
    ]);
  });

  it("R-1481 m2: a timeout is not a refusal: no retry without cc, so no second copy to the customer", async () => {
    const sendMail = smtpTransport(Object.assign(new Error("Timeout"), { code: "ETIMEDOUT" }), {
      messageId: "m2",
    });
    const { svc, record } = makeService({ tenantSmtp: true });
    const res = await svc.send({ ...mail, delivery, cc: [A] });
    expect(res.delivered).toBe(false);
    expect(sendMail).toHaveBeenCalledTimes(1);
    const rows = record.mock.calls.map((c) => c[0]);
    expect(rows.find((r) => r.kind === "INVOICE_SENT")).toMatchObject({ attempts: 1 });
    expect(rows.find((r) => r.kind === "INVOICE_CC")).toMatchObject({
      status: "FAILED",
      error: CC_REFUSAL_TEXT.unsent,
    });
  });

  it("the server rejects the whole message because of cc b: one retry without cc; customer SENT attempts 2, both cc FAILED", async () => {
    const sendMail = smtpTransport(
      Object.assign(new Error("553 5.1.3 bad recipient address syntax"), { responseCode: 553 }),
      { messageId: "m2" },
    );
    const { svc, record } = makeService({ tenantSmtp: true });
    const res = await svc.send({ ...mail, delivery, cc: [A, B] });
    expect(res.delivered).toBe(true);
    expect(res.ccDelivered).toEqual([]); // IF-8b: a retry without cc copied nobody
    expect(sendMail).toHaveBeenCalledTimes(2);
    expect(sendMail.mock.calls[0][0].cc).toEqual([A, B]);
    expect("cc" in sendMail.mock.calls[1][0]).toBe(false);
    const rows = record.mock.calls.map((c) => c[0]);
    expect(rows.find((r) => r.kind === "INVOICE_SENT")).toMatchObject({
      status: "SENT",
      attempts: 2,
    });
    const cc = rows.filter((r) => r.kind === "INVOICE_CC");
    expect(cc.map((r) => r.status)).toEqual(["FAILED", "FAILED"]);
  });

  it("a whole-message failure with no cc is not retried (as today)", async () => {
    const sendMail = smtpTransport(new Error("535 auth failed"));
    const { svc, record } = makeService({ tenantSmtp: true });
    const res = await svc.send({ ...mail, delivery });
    expect(res.delivered).toBe(false);
    expect(sendMail).toHaveBeenCalledTimes(1);
    expect(record.mock.calls[0][0]).toMatchObject({ status: "FAILED", attempts: 1 });
  });

  it("a retry that fails too leaves the customer FAILED with attempts 2", async () => {
    const refused = () => Object.assign(new Error("550 5.1.1 no such user"), { responseCode: 550 });
    smtpTransport(refused(), refused());
    const { svc, record } = makeService({ tenantSmtp: true });
    const res = await svc.send({ ...mail, delivery, cc: [A] });
    expect(res.delivered).toBe(false);
    const rows = record.mock.calls.map((c) => c[0]);
    expect(rows.find((r) => r.kind === "INVOICE_SENT")).toMatchObject({
      status: "FAILED",
      attempts: 2,
    });
    expect(rows.find((r) => r.kind === "INVOICE_CC")).toMatchObject({ status: "FAILED" });
  });
});

describe("IF-8a: the recipient wall with cc", () => {
  it("test-business hold: a held customer send reaches no cc address", async () => {
    const sendMail = smtpTransport({ messageId: "m1" });
    const { svc } = makeService({ tenantSmtp: true, wall: { klass: "TEST", allowed: [A] } });
    const res = await svc.send({ ...mail, cc: [A] });
    expect(res.delivered).toBe(false);
    expect(sendMail).not.toHaveBeenCalled();
  });

  it("test-business hold: a cc not on the allowed list is dropped; the listed customer is sent", async () => {
    const sendMail = smtpTransport({ messageId: "m1" });
    const { svc } = makeService({
      tenantSmtp: true,
      wall: { klass: "TEST", allowed: [CUSTOMER, A] },
    });
    const res = await svc.send({ ...mail, cc: [A, B] });
    expect(res.delivered).toBe(true);
    expect(sendMail.mock.calls[0][0].cc).toEqual([A]);
  });

  it("the wall reads only the sending business's list for its cc addresses", async () => {
    smtpTransport({ messageId: "m1" });
    const { svc, queryRaw } = makeService({
      tenantSmtp: true,
      wall: { klass: "TEST", allowed: [CUSTOMER, A] },
    });
    await svc.send({ ...mail, cc: [A, B] });
    const keys = queryRaw.mock.calls.map((c) => c.slice(1).join("|"));
    expect(keys.length).toBeGreaterThan(0);
    expect(keys.every((k) => k === "mail.wall.t1")).toBe(true);
  });

  it("a platform-class send carries no cc", async () => {
    const sendMail = smtpTransport({ messageId: "p1" });
    const { svc } = makeService({ platformSmtp: true });
    await svc.send({ ...mail, senderClass: "platform", cc: [A] });
    expect("cc" in sendMail.mock.calls[0][0]).toBe(false);
  });
});
