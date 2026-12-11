import { InvoiceStatus } from "@prisma/client";
import { adminReasonOf, invoiceEditDecision, type InvoiceEditInputs } from "./invoice-edit-policy";

jest.mock("./invoice-send-state", () => ({
  sendFieldsFor: jest.fn().mockResolvedValue({ sendState: "unchanged", sendLocked: null }),
}));

/**
 * W-1924: a viewer who may not edit is told NOT_ADMIN; `adminReasonOf` says what an admin would get from the SAME
 * decision, so the screen can name the real reason (or "ask an admin" only when an admin could edit).
 */
const paid = (over: Partial<InvoiceEditInputs> = {}): InvoiceEditInputs => ({
  admin: false,
  status: InvoiceStatus.PAID,
  orderId: null,
  payments: { live: 1, confirmed: 1 },
  openRequests: { cash: false, online: false },
  creditAgainst: false,
  hasUnitLine: false,
  correctIssued: true,
  ...over,
});

describe("W-1924: adminReasonOf", () => {
  it("the viewer's own decision stays NOT_ADMIN", () => {
    expect(invoiceEditDecision(paid()).blocked?.reason).toBe("NOT_ADMIN");
    expect(invoiceEditDecision(paid({ correctIssued: false })).blocked?.reason).toBe("NOT_ADMIN");
  });
  it("PAID with correctIssued off: an admin is refused PAID too", () => {
    expect(adminReasonOf(paid({ correctIssued: false }))).toBe("PAID");
  });
  it("a filed month: an admin is refused FILED too", () => {
    expect(adminReasonOf(paid({ filedBlocked: true }), { money: true })).toBe("FILED");
  });
  it("a default tenant, PAID: an admin could edit, so null", () => {
    expect(adminReasonOf(paid())).toBeNull();
  });
});
