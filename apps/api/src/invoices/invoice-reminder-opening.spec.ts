/** IF-3c PR 23b: a reminder is refused for an opening-balance invoice by default; an ordinary one is not. */
import { BadRequestException } from "@nestjs/common";
import { assertReminderNotOpening } from "./invoice-balance-sql";
import { sendReminder } from "./invoice-reminder-email";

describe("IF-3c reminders skip opening-balance invoices", () => {
  it("assertReminderNotOpening refuses a marked invoice and passes an unmarked one", () => {
    expect(() => assertReminderNotOpening({ legacyDocumentId: "CSV:acme-open-1" })).toThrow(
      BadRequestException,
    );
    expect(() => assertReminderNotOpening({ legacyDocumentId: null })).not.toThrow();
  });

  it("the refusal has its own wire code, not the not-issued one (the web shows fixed copy per code)", () => {
    let err: any;
    try {
      assertReminderNotOpening({ legacyDocumentId: "CSV:acme-open-1" });
    } catch (e) {
      err = e;
    }
    expect(err.getResponse()).toMatchObject({ code: "REMINDER_OPENING_INVOICE" });
  });

  it("sendReminder stops before any email or PDF work for a marked, issued, unpaid invoice", async () => {
    const deps: any = {
      prisma: {
        forTenant: () => ({
          invoice: {
            findUnique: jest.fn().mockResolvedValue({
              id: "inv-1",
              status: "SENT",
              total: 100,
              payments: [],
              orderId: null,
              customer: { email: "ap@acme.test" },
              legacyDocumentId: "CSV:acme-open-1",
            }),
          },
        }),
      },
      emailService: { isEmailConfigured: jest.fn(), sendInvoice: jest.fn() },
    };
    await expect(sendReminder(deps, "inv-1")).rejects.toThrow(/opening balance/);
    expect(deps.emailService.isEmailConfigured).not.toHaveBeenCalled();
    expect(deps.emailService.sendInvoice).not.toHaveBeenCalled();
  });
});
