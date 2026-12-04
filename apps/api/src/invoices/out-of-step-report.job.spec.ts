/**
 * B1659 PR-D (decision D-4, SA amendment item 4): the daily job reports and writes nothing. The client double has
 * only the two reads the job may make, so any write would throw and count as a failed tenant.
 */
import { Logger } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { EmailService } from "../email/email.service";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { OutOfStepReportJob, outOfStepReportMode } from "./out-of-step-report.job";

const staleOrder = {
  id: "ord-a",
  status: "OUT_FOR_DELIVERY",
  lineItems: [
    {
      id: "li-1",
      name: null,
      productId: "p1",
      qty: 2,
      deliveredQty: 2,
      invoicedQty: 0,
      subtotal: 20,
      invoiceItems: [],
    },
  ],
  invoices: [{ id: "inv-a", status: "DRAFT", items: [] }],
};

describe("OutOfStepReportJob (B1659 D-4)", () => {
  const env = { ...process.env };
  let job: OutOfStepReportJob;
  let sendPlatform: jest.Mock;
  let orderFindMany: jest.Mock;
  let warn: jest.SpyInstance;
  let error: jest.SpyInstance;

  beforeEach(async () => {
    delete process.env.OUT_OF_STEP_REPORT_EMAIL;
    delete process.env.PLATFORM_ALERT_EMAILS;
    sendPlatform = jest.fn().mockResolvedValue({ delivered: true });
    orderFindMany = jest.fn(async (args: { where: { tenantId: string } }) =>
      args.where.tenantId === "t-a" ? [staleOrder] : [],
    );
    const prisma = {
      tenant: { findMany: jest.fn().mockResolvedValue([{ id: "t-a" }, { id: "t-b" }]) },
      forTenant: () => ({ order: { findMany: orderFindMany } }),
    };
    const mod = await Test.createTestingModule({
      providers: [
        OutOfStepReportJob,
        TenantContextService,
        { provide: PrismaService, useValue: prisma },
        { provide: EmailService, useValue: { sendPlatform } },
      ],
    }).compile();
    job = mod.get(OutOfStepReportJob);
    warn = jest.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    error = jest.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
  });

  afterEach(() => {
    process.env = { ...env };
    jest.restoreAllMocks();
  });

  it("the daily job reports and writes nothing: one digest with counts by status and ids", async () => {
    process.env.PLATFORM_ALERT_EMAILS = "alerts@example.invalid";
    expect(outOfStepReportMode()).toBe("email");
    await expect(job.reportOutOfStep()).resolves.toEqual({ orders: 1, tenants: 2, failed: 0 });
    expect(orderFindMany.mock.calls.map((c) => c[0].where.tenantId)).toEqual(["t-a", "t-b"]);
    expect(sendPlatform).toHaveBeenCalledTimes(1);
    const mail = sendPlatform.mock.calls[0][0];
    expect(mail).toMatchObject({ tenantId: null, to: "alerts@example.invalid" });
    expect(mail.text).toContain("DRAFT=1");
    expect(mail.text).toContain("Tenant t-a, order ord-a (OUT_FOR_DELIVERY): DELIVERED_UNBILLED");
    expect(mail.text).toContain("inv-a DRAFT");
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toMatch(
      /1 order\(s\) out of step in 1 of 2 tenant\(s\), 0 failed/,
    );
    expect(error).not.toHaveBeenCalled();
  });

  it("switch on with no recipients logs one error and sends nothing", async () => {
    process.env.OUT_OF_STEP_REPORT_EMAIL = "email";
    await job.reportOutOfStep();
    expect(sendPlatform).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("log mode sends nothing but still logs the summary line", async () => {
    process.env.PLATFORM_ALERT_EMAILS = "alerts@example.invalid";
    process.env.OUT_OF_STEP_REPORT_EMAIL = "log";
    await job.reportOutOfStep();
    expect(sendPlatform).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("one tenant failing never stops the others", async () => {
    orderFindMany.mockImplementationOnce(async () => {
      throw new Error("boom");
    });
    orderFindMany.mockImplementationOnce(async () => [{ ...staleOrder, id: "ord-b" }]);
    await expect(job.reportOutOfStep()).resolves.toEqual({ orders: 1, tenants: 2, failed: 1 });
    expect(error).toHaveBeenCalledWith(expect.stringContaining("tenant t-a"));
  });
});
