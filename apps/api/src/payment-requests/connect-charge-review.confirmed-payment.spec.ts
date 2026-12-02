/**
 * W-1573: the refund/dispute review reads its InvoicePayment rows through CONFIRMED_PAYMENT, the
 * one confirmed-payment filter, never a hand-typed "PAID". The predicate is swapped for a sentinel
 * here, so a reader that types its own status fails this spec even while both spell "PAID".
 */
import { Test } from "@nestjs/testing";
import { Logger } from "@nestjs/common";

jest.mock("../invoices/payment-predicates", () => ({
  ...jest.requireActual("../invoices/payment-predicates"),
  CONFIRMED_PAYMENT: { status: "__CONFIRMED_SENTINEL__" },
}));

import { ConnectChargeReviewService } from "./connect-charge-review.service";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { NotificationsService } from "../notifications/notifications.service";
import { AuditService } from "../audit/audit.service";
import { createMockPrisma } from "../testing/prisma-mock";

describe("ConnectChargeReviewService — confirmed-payment filter (W-1573)", () => {
  it("REG-W1573 the InvoicePayment read spreads CONFIRMED_PAYMENT (no typed status)", async () => {
    const prisma = createMockPrisma();
    (prisma as any).invoicePayment.findMany = jest.fn().mockResolvedValue([]);
    (prisma as any).advancePayment.findMany = jest.fn().mockResolvedValue([]);
    const module = await Test.createTestingModule({
      providers: [
        ConnectChargeReviewService,
        { provide: PrismaService, useValue: prisma },
        {
          provide: TenantContextService,
          useValue: { run: jest.fn((_id: string, fn: () => unknown) => fn()) },
        },
        { provide: NotificationsService, useValue: { sendToUser: jest.fn() } },
        { provide: AuditService, useValue: { log: jest.fn() } },
      ],
    }).compile();
    jest.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);

    await module.get(ConnectChargeReviewService).flagForReview({
      tenantId: "tenant-1",
      kind: "refund",
      eventId: "evt_1",
      paymentIntentId: "pi_1",
      chargeId: "ch_1",
    });

    expect((prisma as any).invoicePayment.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          reference: "pi_1",
          status: "__CONFIRMED_SENTINEL__",
          method: { in: ["CREDIT_CARD", "ACH"] },
        },
      }),
    );
  });
});
