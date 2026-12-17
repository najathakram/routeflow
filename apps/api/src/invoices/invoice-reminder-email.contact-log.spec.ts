import { ConflictException } from "@nestjs/common";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { InvoiceReminderEmailService } from "./invoice-reminder-email";

jest.mock("./invoice-email-payload", () => ({
  buildReminderEmailPayload: jest.fn((_inv: unknown, opts: { recipientEmail: string }) => ({
    to: opts.recipientEmail,
  })),
}));

/**
 * W-1493 PR-1 (+ W-1110 reminder half): a delivered reminder is one EMAIL contact for its invoice; a log failure after
 * delivery is a flag on a success (the email cannot be called back); a removed customer's invoice is refused first.
 * Dummy data: Acme Corp on tenant `test`.
 */
function arrange(over: { deletedAt?: Date | null; delivered?: boolean; logFails?: boolean } = {}) {
  const sendInvoice = jest
    .fn()
    .mockResolvedValue(
      over.delivered === false ? { delivered: false, error: "550" } : { delivered: true },
    );
  const getOrGenerate = jest.fn().mockResolvedValue(undefined);
  const logContact = over.logFails
    ? jest.fn().mockRejectedValue(new Error("db down"))
    : jest.fn().mockResolvedValue({});
  const prisma = {
    forTenant: () => ({
      invoice: {
        findUnique: jest.fn().mockResolvedValue({
          id: "inv-1",
          customerId: "c1",
          status: "SENT",
          total: 100,
          invoiceNumber: "INV-1",
          customer: { id: "c1", email: "acme@example.com", deletedAt: over.deletedAt ?? null },
          items: [],
          payments: [],
        }),
      },
    }),
  };
  const svc = new InvoiceReminderEmailService(
    prisma as never,
    { isEmailConfigured: jest.fn().mockResolvedValue(true), sendInvoice } as never,
    { getOrGenerate } as never,
    { download: jest.fn() } as never,
    { get: jest.fn().mockResolvedValue(null), getAll: jest.fn().mockResolvedValue({}) } as never,
    { logContact } as never,
  );
  return { svc, sendInvoice, getOrGenerate, logContact };
}

describe("W-1493: the reminder is a contact", () => {
  it("a delivered reminder logs one EMAIL contact Reminder emailed for its invoice as the sender", async () => {
    const a = arrange();
    await a.svc.send("inv-1", undefined, "u1");
    expect(a.logContact).toHaveBeenCalledTimes(1);
    expect(a.logContact).toHaveBeenCalledWith("u1", {
      customerId: "c1",
      invoiceId: "inv-1",
      channel: "EMAIL",
      note: "Reminder emailed",
    });
  });

  it("a contact-log failure after delivery still resolves success with contactLogFailed: true", async () => {
    const a = arrange({ logFails: true });
    await expect(a.svc.send("inv-1", undefined, "u1")).resolves.toMatchObject({
      success: true,
      contactLogFailed: true,
    });
    expect(a.sendInvoice).toHaveBeenCalledTimes(1);
  });

  it("a reminder for a removed customer's invoice is refused 409 before any email (W-1110)", async () => {
    const a = arrange({ deletedAt: new Date("2026-12-01") });
    await expect(a.svc.send("inv-1", undefined, "u1")).rejects.toBeInstanceOf(ConflictException);
    expect(a.sendInvoice).not.toHaveBeenCalled();
    expect(a.getOrGenerate).not.toHaveBeenCalled();
    expect(a.logContact).not.toHaveBeenCalled();
  });

  it("an undelivered reminder logs nothing", async () => {
    const a = arrange({ delivered: false });
    await expect(a.svc.send("inv-1", undefined, "u1")).rejects.toMatchObject({
      response: { code: API_ERROR_CODES.EMAIL_SEND_FAILED },
    });
    expect(a.logContact).not.toHaveBeenCalled();
  });

  it("a logged reminder returns no contactLogFailed field", async () => {
    const a = arrange();
    expect(await a.svc.send("inv-1", undefined, "u1")).not.toHaveProperty("contactLogFailed");
  });

  it("a send inside a support session logs the contact with no staff sender", async () => {
    const a = arrange();
    await a.svc.send("inv-1", undefined, null);
    expect(a.logContact).toHaveBeenCalledWith(null, expect.objectContaining({ customerId: "c1" }));
  });
});
