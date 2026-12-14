/**
 * SA-1552 PR5 (R-3328 MUST 1): the emailed statement carries the refund lines. The customer row the email reads must
 * select `tenantId` (the refund reader is tenant-scoped); the stub answers a column only when it is selected, like the DB.
 */
jest.mock("../common/tenant-time-zone", () => ({
  tenantTimeZone: jest.fn().mockResolvedValue(null),
}));

import { sendCustomerStatementEmail } from "./customer-statement-email";
import { buildAccountStatementPdfModel } from "./account-statement-pdf-model";
import { createMockPrisma } from "../testing/prisma-mock";

const ROW: Record<string, unknown> = {
  id: "cust-1",
  businessName: "Acme Corp",
  email: "ap@acme.example",
  deletedAt: null,
  tenantId: "t-acme",
};

it("a refund paid today reaches the statement the emailed PDF is rendered from", async () => {
  const prisma: any = createMockPrisma();
  prisma.getTenantId = () => "t-acme";
  prisma.customer.findFirst.mockImplementation(({ select }: any) =>
    Promise.resolve(Object.fromEntries(Object.keys(select).map((k) => [k, ROW[k]]))),
  );
  prisma.invoice.findMany.mockResolvedValue([]);
  prisma.creditNote.findMany.mockResolvedValue([]);
  prisma.advancePayment.findMany.mockResolvedValue([]);
  prisma.invoicePayment.findMany.mockResolvedValue([]);
  const now = new Date("2026-12-14T18:00:00Z");
  prisma.customerRefund.findMany.mockResolvedValue([
    {
      amount: 40,
      tender: "CHECK",
      reference: "1042",
      refundedAt: new Date("2026-12-14T15:00:00Z"),
      customer: { id: "cust-1", businessName: "Acme Corp" },
    },
  ]);
  const renderCurrent = jest.fn().mockResolvedValue(Buffer.from("%PDF"));
  await sendCustomerStatementEmail(
    {
      prisma,
      emailService: {
        isEmailConfigured: jest.fn().mockResolvedValue(true),
        send: jest.fn().mockResolvedValue({ delivered: true }),
      },
      statementPdf: {
        loadTenant: jest.fn().mockResolvedValue({ businessName: "Test" }),
        renderCurrent,
      },
      statementView: {
        forCustomer: jest.fn().mockResolvedValue({
          kind: "OPEN",
          asOf: "2026-12-14",
          grouping: "status",
          sections: [],
          totalDue: 0,
          overdue: 0,
          overpaid: 0,
        }),
      },
      now,
    } as any,
    "cust-1",
  );
  expect(prisma.customer.findFirst.mock.calls[0][0].select.tenantId).toBe(true);
  const statement = renderCurrent.mock.calls[0][0];
  expect(statement.recentRefunds).toEqual([
    { date: "2026-12-14", amount: 40, tender: "CHECK", reference: "1042" },
  ]);
  expect(prisma.customerRefund.findMany.mock.calls[0][0].where).toMatchObject({
    tenantId: "t-acme",
    customerId: "cust-1",
  });
  // the PDF's row says it in the web's words
  const model = buildAccountStatementPdfModel(statement);
  expect(model.refunds.map((r: any) => r.what)).toEqual(["Refunded by check 1042"]);
});
