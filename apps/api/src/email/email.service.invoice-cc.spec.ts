import { EmailService } from "./email.service";

jest.mock("nodemailer", () => ({ createTransport: jest.fn() }));
// Never reach the real Resend client (B909).
jest.mock("resend", () => ({
  Resend: jest.fn().mockImplementation(() => ({ emails: { send: jest.fn() } })),
}));

/**
 * IF-8b (PR 27): `sendInvoice` hands the business CC list to `send` for the customer's INVOICE email only; a reminder and
 * the private copy never carry it. Mocked at the module boundary: `send()` is spied, nothing is delivered.
 */
function makeService(
  record: jest.Mock = jest.fn(),
  wall: { klass: string; allowed?: string[] } = { klass: "PRODUCTION" },
): EmailService {
  const prisma = {
    // Since the mail wall (#4551) every send reads the business class; PRODUCTION is never walled.
    tenant: { findUnique: jest.fn().mockResolvedValue({ class: wall.klass }) },
    $queryRaw: jest
      .fn()
      .mockResolvedValue(wall.allowed ? [{ value: JSON.stringify(wall.allowed) }] : []),
    getTenantId: () => "t1",
    forTenant: () => ({
      systemConfig: {
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn().mockResolvedValue(null),
      },
    }),
    tenantConfig: { findFirst: jest.fn().mockResolvedValue(null) },
    user: { findFirst: jest.fn().mockResolvedValue(null) },
  } as any;
  const config = { get: () => undefined } as any;
  return new EmailService(
    config,
    prisma,
    { decrypt: (v: string) => v } as any,
    { trySend: jest.fn() } as any,
    { record } as any,
    {} as any,
  );
}

const base = {
  to: "owner@acme.test",
  customerName: "Acme Buyer",
  invoiceNumber: "INV-1",
  invoiceId: "inv-1",
  issueDate: "Jan 1, 2026",
  dueDate: "Jan 31, 2026",
  total: 100,
  items: [],
} as any;

describe("EmailService.sendInvoice - cc (IF-8b)", () => {
  const sendSpyOf = (svc: EmailService) =>
    jest.spyOn(svc, "send").mockResolvedValue({ delivered: true, transport: "smtp" } as any);

  it("the customer's invoice email passes cc to send as given, with its own INVOICE_SENT row kind", async () => {
    const svc = makeService();
    const sendSpy = sendSpyOf(svc);
    await svc.sendInvoice({ ...base, cc: ["a@shop.test", "b@shop.test"] });
    const call = sendSpy.mock.calls[0][0] as any;
    expect(call.cc).toEqual(["a@shop.test", "b@shop.test"]);
    expect(call.to).toBe("owner@acme.test");
    expect(call.delivery.kind).toBe("INVOICE_SENT");
  });

  it("no cc, or an empty one: send gets no cc key (today's email, byte for byte)", async () => {
    const svc = makeService();
    const sendSpy = sendSpyOf(svc);
    await svc.sendInvoice(base);
    await svc.sendInvoice({ ...base, cc: [] });
    expect(sendSpy.mock.calls[0][0]).not.toHaveProperty("cc");
    expect(sendSpy.mock.calls[1][0]).not.toHaveProperty("cc");
  });

  it("a reminder never carries cc, even when a caller passes one", async () => {
    const svc = makeService();
    const sendSpy = sendSpyOf(svc);
    await svc.sendInvoice({ ...base, isReminder: true, cc: ["a@shop.test"] });
    expect(sendSpy.mock.calls[0][0]).not.toHaveProperty("cc");
    expect((sendSpy.mock.calls[0][0] as any).delivery.kind).toBe("INVOICE_REMINDER");
  });

  it("the sender's private copy never carries cc, even when a caller passes one", async () => {
    const svc = makeService();
    const sendSpy = sendSpyOf(svc);
    await svc.sendInvoice({
      ...base,
      staffCopy: { sentTo: "buyer@acme.test" },
      cc: ["a@shop.test"],
    });
    expect(sendSpy.mock.calls[0][0]).not.toHaveProperty("cc");
    expect((sendSpy.mock.calls[0][0] as any).delivery.kind).toBe("INVOICE_STAFF_COPY");
  });
});
