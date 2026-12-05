/**
 * B1659 PR-D (D-4) and link guard P1 (R-1649 D-1..D-7): the daily out-of-step check keeps ONE platform audit row per run
 * (its memory), alarms only on NEW link/counter findings, counts billing completeness apart and test businesses in a
 * footnote, and logs one summary line with totals only. The client double has only the reads and the one audit write the
 * job may make, so any other write would throw and count as a failed tenant.
 */
import { readFileSync } from "fs";
import { join } from "path";
import { Logger } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { EmailService } from "../email/email.service";
import { AdminAuditAction } from "../platform-admin/audit-actions.constant";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { OutOfStepReportJob, outOfStepReportMode } from "./out-of-step-report.job";

const T_A = "11111111-1111-4111-8111-111111111111";
const T_B = "22222222-2222-4222-8222-222222222222";
const T_QA = "33333333-3333-4333-8333-333333333333";

const line = (invoicedQty: number, invoiceItems: unknown[] = []) => ({
  id: "li-1",
  name: null,
  productId: "p1",
  qty: 2,
  deliveredQty: 2,
  invoicedQty,
  subtotal: 20,
  invoiceItems,
});
const billedItem = { orderItemId: "li-1", qty: 2, subtotal: 20 };
const invItem = {
  id: "ii-1",
  orderItemId: "li-1",
  productId: "p1",
  systemKind: null,
  description: "x",
  qty: 2,
  subtotal: 20,
};

/** A link gone: the invoice line points at a line the order no longer has. Nothing else is off. */
const brokenLink = (id: string) => ({
  id,
  status: "CONFIRMED",
  lineItems: [line(0)],
  invoices: [{ id: `inv-${id}`, status: "DRAFT", items: [{ ...invItem, orderItemId: "gone" }] }],
});
/** The invoice bills 2, the counter says 3. */
const counterDrift = (id: string) => ({
  id,
  status: "CONFIRMED",
  lineItems: [line(3, [billedItem])],
  invoices: [{ id: `inv-${id}`, status: "DRAFT", items: [invItem] }],
});
/** Delivered, the draft bills nothing: billing completeness, not the alarm. */
const deliveredUnbilled = (id: string) => ({
  id,
  status: "DELIVERED",
  lineItems: [line(0)],
  invoices: [{ id: `inv-${id}`, status: "DRAFT", items: [] }],
});
/** No live invoice at all, but the counter still says 3 (OPEN-3). */
const orphanCounter = (id: string) => ({
  id,
  status: "CONFIRMED",
  lineItems: [line(3)],
  invoices: [],
});

describe("OutOfStepReportJob (B1659 P1)", () => {
  const env = { ...process.env };
  let job: OutOfStepReportJob;
  let sendPlatform: jest.Mock;
  let orderFindMany: jest.Mock;
  let auditCreate: jest.Mock;
  let auditRows: Array<{ meta: unknown }>;
  let tenantRows: Array<{ id: string; slug: string }>;
  let ordersByTenant: Record<string, unknown[]>;
  let warn: jest.SpyInstance;
  let log: jest.SpyInstance;
  let error: jest.SpyInstance;

  beforeEach(async () => {
    delete process.env.OUT_OF_STEP_REPORT_EMAIL;
    delete process.env.PLATFORM_ALERT_EMAILS;
    sendPlatform = jest.fn().mockResolvedValue({ delivered: true });
    tenantRows = [
      { id: T_A, slug: "acme" },
      { id: T_B, slug: "bravo" },
    ];
    ordersByTenant = {};
    auditRows = [];
    orderFindMany = jest.fn(
      async (args: { where: { tenantId: string } }) => ordersByTenant[args.where.tenantId] ?? [],
    );
    auditCreate = jest.fn(async (args: { data: { meta: unknown } }) => {
      auditRows.push({ meta: JSON.parse(JSON.stringify(args.data.meta)) });
      return {};
    });
    const prisma = {
      tenant: { findMany: jest.fn(async () => tenantRows) },
      auditLog: {
        findFirst: jest.fn(async () => auditRows[auditRows.length - 1] ?? null),
        create: auditCreate,
      },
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
    log = jest.spyOn(Logger.prototype, "log").mockImplementation(() => undefined);
    error = jest.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
  });

  afterEach(() => {
    process.env = { ...env };
    jest.restoreAllMocks();
  });

  const summaryLines = () =>
    [...warn.mock.calls, ...log.mock.calls]
      .map((c) => String(c[0]))
      .filter((l) => l.startsWith("[b1659-check]"));

  it("D-1: link/counter findings are the alarm; delivered-but-unbilled is counted apart", async () => {
    ordersByTenant[T_A] = [brokenLink("o-1"), counterDrift("o-2"), deliveredUnbilled("o-3")];
    const r = await job.reportOutOfStep();
    expect(r.current).toEqual({
      BROKEN_LINK: 1,
      COUNTER_DRIFT: 1,
      OVER_BILLED: 0,
      DELIVERED_UNBILLED: 1,
    });
    expect(r.fresh).toBe(2); // o-3 is not in the alarm
    expect(summaryLines()[0]).toContain("1 delivered but not billed");
  });

  it("D-2: the run remembers the last one: new, still open and fixed", async () => {
    ordersByTenant[T_A] = [brokenLink("o-a"), counterDrift("o-b")];
    const first = await job.reportOutOfStep();
    expect(first).toMatchObject({ fresh: 2, open: 0, fixed: 0 }); // nothing before it: all new
    ordersByTenant[T_A] = [counterDrift("o-b"), brokenLink("o-c")]; // A fixed, C broken
    const second = await job.reportOutOfStep();
    expect(second).toMatchObject({ fresh: 1, open: 1, fixed: 1 });
    expect(auditCreate).toHaveBeenCalledTimes(2);
  });

  it("D-3: known findings only send no mail and log the line; a new one sends one mail led by the new count", async () => {
    process.env.PLATFORM_ALERT_EMAILS = "alerts@example.invalid";
    expect(outOfStepReportMode()).toBe("email");
    ordersByTenant[T_A] = [brokenLink("o-a")];
    await job.reportOutOfStep();
    expect(sendPlatform).toHaveBeenCalledTimes(1); // the first run has no memory: it is all new
    sendPlatform.mockClear();
    await job.reportOutOfStep(); // the same findings again
    expect(sendPlatform).not.toHaveBeenCalled();
    expect(summaryLines()).toHaveLength(2);
    ordersByTenant[T_A] = [brokenLink("o-a"), counterDrift("o-d")];
    await job.reportOutOfStep();
    expect(sendPlatform).toHaveBeenCalledTimes(1);
    const mail = sendPlatform.mock.calls[0][0];
    expect(mail.subject).toBe(
      "RouteFlow: 1 order(s) went out of step with their invoices since yesterday",
    );
    expect(mail).toMatchObject({ tenantId: null, to: "alerts@example.invalid" });
    expect(mail.text).toContain("billed count off (COUNTER_DRIFT)");
    const lines = String(mail.text).split("\n");
    const iNew = lines.findIndex((l) => l.startsWith("New:") && l.includes("o-d"));
    const iKnown = lines.findIndex((l) => l.startsWith("Known:") && l.includes("o-a"));
    expect(iNew).toBeGreaterThan(-1);
    expect(iKnown).toBeGreaterThan(iNew); // new orders first
    expect(mail.text).toContain("DRAFT=2");
  });

  it("D-4: one platform audit row per run: tenantId null, its own action, ids and counts only", async () => {
    ordersByTenant[T_A] = [brokenLink("o-a"), deliveredUnbilled("o-z")];
    await job.reportOutOfStep();
    expect(auditCreate).toHaveBeenCalledTimes(1);
    expect(auditCreate.mock.calls[0][0].data).toMatchObject({
      tenantId: null,
      action: AdminAuditAction.OUT_OF_STEP_REPORT_RUN,
    });
    const meta = auditRows[0].meta as { tenants: Record<string, Record<string, string[]>> };
    expect(meta.tenants[T_A]).toEqual({ BROKEN_LINK: ["o-a"], DELIVERED_UNBILLED: ["o-z"] });
    // every key is a known count field or an id the run saw; every leaf is a number, a boolean or such an id
    const ids = new Set([T_A, "o-a", "o-z"]);
    const fields =
      /^(platformAdmin|version|tenants|unreadable|counts|fresh|open|fixed|testOrders|BROKEN_LINK|COUNTER_DRIFT|OVER_BILLED|DELIVERED_UNBILLED)$/;
    const walk = (v: unknown): void => {
      if (v && typeof v === "object") {
        for (const [k, x] of Object.entries(v)) {
          if (!Array.isArray(v)) expect(fields.test(k) || ids.has(k)).toBe(true);
          walk(x);
        }
      } else if (typeof v === "string") expect(ids.has(v)).toBe(true);
      else expect(["number", "boolean"]).toContain(typeof v);
    };
    walk(auditRows[0].meta);
  });

  it("D-4 source pin: the job names no name or amount field", () => {
    const src = readFileSync(join(__dirname, "out-of-step-report.job.ts"), "utf8");
    expect(src).not.toMatch(
      /\b(?:name|names|amount|total|subtotal|price|balance|customerName|address)\s*:/,
    );
  });

  it("D-5 (OPEN-3): an order whose only invoice is gone, with a line still counted as invoiced, is COUNTER_DRIFT", async () => {
    ordersByTenant[T_A] = [orphanCounter("o-orphan")];
    const r = await job.reportOutOfStep();
    expect(r.current.COUNTER_DRIFT).toBe(1);
    expect(r.fresh).toBe(1);
    // the sweep asks for the no-live-invoice orders too; the finder's one query carries it
    expect(JSON.stringify(orderFindMany.mock.calls[0][0].where)).toContain('"invoices":{"none"');
  });

  it("D-6: the summary line has the fixed prefix and no UUID; a calm day reads all in step", async () => {
    ordersByTenant[T_A] = [brokenLink("o-a")];
    await job.reportOutOfStep();
    const first = summaryLines()[0];
    expect(first).toMatch(
      /^\[b1659-check\] \d{1,2} [A-Z][a-z]{2}: 1 \(1 missing links\) new in 1 business;/,
    );
    expect(first).toContain("2 read, 0 unreadable");
    expect(first).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-/i);
    ordersByTenant[T_A] = [];
    await job.reportOutOfStep(); // the finding is gone: fixed
    await job.reportOutOfStep(); // nothing at all
    expect(summaryLines()[2]).toMatch(
      /^\[b1659-check\] \d{1,2} [A-Z][a-z]{2}: all in step, 0 new, 0 open; 2 read, 0 unreadable$/,
    );
  });

  it("D-7: a qa-* business appears only in the footnote count", async () => {
    process.env.PLATFORM_ALERT_EMAILS = "alerts@example.invalid";
    tenantRows = [...tenantRows, { id: T_QA, slug: "qa-widgets" }];
    ordersByTenant[T_QA] = [brokenLink("o-qa")];
    const r = await job.reportOutOfStep();
    expect(r).toMatchObject({ fresh: 0, open: 0, testOrders: 1 });
    expect(r.current.BROKEN_LINK).toBe(0);
    expect(sendPlatform).not.toHaveBeenCalled();
    expect(summaryLines()[0]).toContain("1 in test businesses");
    expect(JSON.stringify(auditRows[0].meta)).not.toContain(T_QA);
    // with a real finding too, the mail carries the footnote and never lists the test order
    ordersByTenant[T_A] = [brokenLink("o-a")];
    await job.reportOutOfStep();
    const text = String(sendPlatform.mock.calls[0][0].text);
    expect(text).toContain("1 in test businesses");
    expect(text).not.toContain("o-qa");
  });

  it("Guard: one tenant failing never stops the others, and what it held is not called fixed", async () => {
    ordersByTenant[T_A] = [brokenLink("o-a")];
    ordersByTenant[T_B] = [counterDrift("o-b")];
    await job.reportOutOfStep();
    orderFindMany.mockImplementationOnce(async () => {
      throw new Error("boom");
    }); // T_A is read first, and fails
    const r = await job.reportOutOfStep();
    expect(r).toMatchObject({ tenants: 2, failed: 1, fresh: 0, fixed: 0, open: 2 });
    expect(error).toHaveBeenCalledWith(expect.stringContaining(`tenant ${T_A}`));
    const meta = auditRows[1].meta as { unreadable: string[]; tenants: Record<string, unknown> };
    expect(meta.unreadable).toEqual([T_A]);
    expect(meta.tenants[T_A]).toEqual({ BROKEN_LINK: ["o-a"] }); // carried forward
  });

  it("a business that cannot be read, on its own, still sends the mail, led by that fact", async () => {
    process.env.PLATFORM_ALERT_EMAILS = "alerts@example.invalid";
    await job.reportOutOfStep(); // a calm first run sends nothing
    expect(sendPlatform).not.toHaveBeenCalled();
    orderFindMany.mockImplementationOnce(async () => {
      throw new Error("boom");
    });
    await job.reportOutOfStep();
    expect(sendPlatform).toHaveBeenCalledTimes(1);
    expect(sendPlatform.mock.calls[0][0].subject).toBe(
      "RouteFlow: the daily order check could not read 1 business(es)",
    );
  });

  it("switch on with no recipients logs one error and sends nothing", async () => {
    process.env.OUT_OF_STEP_REPORT_EMAIL = "email";
    ordersByTenant[T_A] = [brokenLink("o-a")];
    await job.reportOutOfStep();
    expect(sendPlatform).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledTimes(1);
  });

  it("log mode sends nothing but still logs the summary line", async () => {
    process.env.PLATFORM_ALERT_EMAILS = "alerts@example.invalid";
    process.env.OUT_OF_STEP_REPORT_EMAIL = "log";
    ordersByTenant[T_A] = [brokenLink("o-a")];
    await job.reportOutOfStep();
    expect(sendPlatform).not.toHaveBeenCalled();
    expect(summaryLines()).toHaveLength(1);
  });

  it("a run row that cannot be written never stops the run", async () => {
    auditCreate.mockRejectedValueOnce(new Error("db down"));
    ordersByTenant[T_A] = [brokenLink("o-a")];
    await expect(job.reportOutOfStep()).resolves.toMatchObject({ fresh: 1 });
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining("could not be written"),
      expect.anything(),
    );
  });
});
