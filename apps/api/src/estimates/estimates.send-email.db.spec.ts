/**
 * W-2474: DB-lane pins for emailing an estimate. The real `EstimatesService` over a real `PrismaService` (compose
 * Postgres), the real sender; only the mail transport and the PDF render are fakes, so a mocked `updateMany` can never
 * stand in for the guarded claim. Collected only by `jest.db.config.js` (`.db.spec.ts$`).
 *
 * SAFETY: every tenant is a throwaway `qa-w2474-<run>-<n>` slug, approved by `assertTestTenant`; `afterAll` deletes
 * exactly the rows this run created, in FK order.
 */
import { Test, TestingModule } from "@nestjs/testing";
import { randomUUID } from "crypto";
import { UserRole } from "@prisma/client";
import { EstimatesService } from "./estimates.service";
import { RegulatedLedgerService } from "../regulated/regulated-ledger.service";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { EntitlementsService } from "../billing/entitlements.service";
import { EntitlementAuthority } from "../billing/entitlement-authority.service";
import { NumberingService } from "../import/numbering.service";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { SellingRestrictionsService } from "../selling-restrictions/selling-restrictions.service";
import { NO_PRICE_RIGHTS } from "../common/testing/no-rights-actor";
import { sendEstimateEmail, type EstimateSendEmailDeps } from "./estimate-send-email";

const ADMIN_ACTOR = { ...NO_PRICE_RIGHTS, role: UserRole.TENANT_ADMIN };

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN_SUFFIX = randomUUID().slice(0, 8);

describeDb("W-2474 estimate email — real Postgres", () => {
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let service: EstimatesService;
  const createdTenantIds: string[] = [];

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        EstimatesService,
        {
          provide: SellingRestrictionsService,
          useValue: { assertLinesSellable: jest.fn().mockResolvedValue(undefined) },
        },
        NumberingService,
        { provide: PrismaService, useValue: prisma },
        { provide: EntitlementAuthority, useValue: { can: () => Promise.resolve(false) } },
        { provide: EntitlementsService, useValue: { hasFlag: jest.fn().mockResolvedValue(false) } },
        { provide: RegulatedLedgerService, useValue: {} },
      ],
    }).compile();
    service = module.get(EstimatesService);
  });

  afterAll(async () => {
    for (const tenantId of createdTenantIds) {
      // eslint-disable-next-line no-await-in-loop
      await cleanupTenant(tenantId).catch(() => undefined);
    }
    await prisma?.$disconnect();
  });

  async function cleanupTenant(tenantId: string): Promise<void> {
    await prisma.emailDelivery.deleteMany({ where: { tenantId } });
    await prisma.estimate.deleteMany({ where: { tenantId } });
    await prisma.numberingSequence.deleteMany({ where: { tenantId } });
    await prisma.customer.deleteMany({ where: { tenantId } });
    await prisma.user.deleteMany({ where: { tenantId } });
    await prisma.tenant.delete({ where: { id: tenantId } });
  }

  const inTenant = <T>(tenantId: string, fn: () => Promise<T>) => tenantCtx.run(tenantId, fn);

  /** One test tenant, one customer with an address on file and one DRAFT one-line quote. */
  async function seedQuote(): Promise<{
    tenantId: string;
    customerId: string;
    estimateId: string;
  }> {
    const slug = assertTestTenant(
      `qa-w2474-${RUN_SUFFIX}-${createdTenantIds.length + 1}`,
      "estimates.send-email.db.spec.ts",
    );
    const tenant = await prisma.tenant.create({ data: { slug, name: `W2474 ${slug}` } });
    createdTenantIds.push(tenant.id);
    const idBase = `${tenant.id}-cust`;
    const user = await prisma.user.create({
      data: {
        email: `${idBase}@example.invalid`,
        username: idBase,
        role: "CUSTOMER",
        tenantId: tenant.id,
      },
    });
    const customer = await prisma.customer.create({
      data: {
        userId: user.id,
        businessName: "Acme W2474 customer",
        contactName: "Acme contact",
        email: "orders@acme.test",
        tenantId: tenant.id,
      },
    });
    const created = await inTenant(tenant.id, () =>
      service.create(
        {
          customerId: customer.id,
          items: [{ description: "widget", qty: 2, unitPrice: 10 }],
        } as any,
        ADMIN_ACTOR,
      ),
    );
    return { tenantId: tenant.id, customerId: customer.id, estimateId: created.id };
  }

  /** The sender over the real service; `duringSend` runs after the read and before the claim (the email is "in flight"). */
  function rig(duringSend?: () => Promise<unknown>) {
    const send = jest.fn(async () => {
      await duringSend?.();
      return { delivered: true, transport: "smtp" };
    });
    const render = jest.fn(async () => Buffer.from("%PDF-1.4 acme"));
    const deps = {
      prisma,
      estimates: service,
      emailService: { isEmailConfigured: async () => true, send },
      pdf: { loadTenant: async () => ({ businessName: "Acme Supply" }), render },
      canTypeRecipient: async () => false,
    } as unknown as EstimateSendEmailDeps;
    return { deps, send, render };
  }

  const opened = async (id: string) =>
    (await prisma.estimate.findUniqueOrThrow({ where: { id } })).updatedAt.toISOString();
  const statusOf = async (id: string) =>
    (await prisma.estimate.findUniqueOrThrow({ where: { id } })).status;
  const refusal = (p: Promise<unknown>): Promise<any> =>
    p.then(
      () => null,
      (e) => e,
    );

  it("21 two concurrent email sends email the customer once, flip the estimate once, and the loser gets a 409", async () => {
    const { tenantId, estimateId } = await seedQuote();
    const { deps, send } = rig();
    const at = await opened(estimateId);
    const settled = await Promise.allSettled([
      inTenant(tenantId, () => sendEstimateEmail(deps, estimateId, { expectedUpdatedAt: at })),
      inTenant(tenantId, () => sendEstimateEmail(deps, estimateId, { expectedUpdatedAt: at })),
    ]);
    expect(send).toHaveBeenCalledTimes(1);
    expect(settled.map((s) => s.status).sort()).toEqual(["fulfilled", "rejected"]);
    const lost = settled.find((s): s is PromiseRejectedResult => s.status === "rejected");
    expect(lost?.reason.getStatus()).toBe(409);
    expect(await statusOf(estimateId)).toBe("SENT");
  }, 60_000);

  it("22 a draft edit between the read and the claim returns 409 and the estimate stays DRAFT", async () => {
    const { tenantId, estimateId } = await seedQuote();
    const { deps } = rig(() =>
      inTenant(tenantId, () => service.update(estimateId, { notes: "edited" } as any, ADMIN_ACTOR)),
    );
    const at = await opened(estimateId);
    const e = await refusal(
      inTenant(tenantId, () => sendEstimateEmail(deps, estimateId, { expectedUpdatedAt: at })),
    );
    expect(e.getResponse()).toEqual(
      expect.objectContaining({ code: "ESTIMATE_CHANGED_WHILE_EMAILING" }),
    );
    expect(await statusOf(estimateId)).toBe("DRAFT");
  }, 60_000);

  it("23 a void between the read and the claim leaves DECLINED and the refusal names Declined", async () => {
    const { tenantId, estimateId } = await seedQuote();
    const { deps } = rig(() => inTenant(tenantId, () => service.voidEstimate(estimateId)));
    const e = await refusal(
      inTenant(tenantId, async () =>
        sendEstimateEmail(deps, estimateId, { expectedUpdatedAt: await opened(estimateId) }),
      ),
    );
    expect(e.getResponse()).toEqual(
      expect.objectContaining({
        code: "ESTIMATE_CLOSED_WHILE_EMAILING",
        message: expect.stringContaining("Declined"),
      }),
    );
    expect(await statusOf(estimateId)).toBe("DECLINED");
  }, 60_000);

  it("24 an accept between the read and the claim stays ACCEPTED", async () => {
    const { tenantId, estimateId } = await seedQuote();
    const { deps } = rig(() => inTenant(tenantId, () => service.accept(estimateId)));
    const e = await refusal(
      inTenant(tenantId, async () =>
        sendEstimateEmail(deps, estimateId, { expectedUpdatedAt: await opened(estimateId) }),
      ),
    );
    expect(e.getResponse()).toEqual(
      expect.objectContaining({ code: "ESTIMATE_CLOSED_WHILE_EMAILING" }),
    );
    expect(await statusOf(estimateId)).toBe("ACCEPTED");
  }, 60_000);

  it("25 an estimate id from another tenant is a 404 with no render, no send and no EmailDelivery row", async () => {
    const a = await seedQuote();
    const b = await seedQuote();
    const { deps, send, render } = rig();
    const e = await refusal(
      inTenant(b.tenantId, () =>
        sendEstimateEmail(deps, a.estimateId, { expectedUpdatedAt: new Date().toISOString() }),
      ),
    );
    expect(e.getStatus()).toBe(404);
    expect(send).not.toHaveBeenCalled();
    expect(render).not.toHaveBeenCalled();
    expect(await prisma.emailDelivery.count({ where: { entityId: a.estimateId } })).toBe(0);
    expect(await statusOf(a.estimateId)).toBe("DRAFT");
  }, 60_000);

  it("26 the estimate read returns the customer's email", async () => {
    const { tenantId, estimateId } = await seedQuote();
    const est = await inTenant(tenantId, () => service.findOne(estimateId));
    expect(est.customer?.email).toBe("orders@acme.test");
  }, 60_000);

  it("27 a pre-cutoff draft is refused until it is re-saved through update, then it can be emailed", async () => {
    const { tenantId, estimateId } = await seedQuote();
    const old = new Date("2026-09-10T09:00:00.000Z");
    const then = { createdAt: old, updatedAt: old };
    await prisma.estimateItem.updateMany({ where: { estimateId }, data: then });
    await prisma.estimate.update({ where: { id: estimateId }, data: { createdAt: old } });
    // the page names the stored line, whose price keeps its age (W-3965)
    const { id } = await prisma.estimateItem.findFirstOrThrow({ where: { estimateId } });
    const { deps, send } = rig();
    const first = await refusal(
      inTenant(tenantId, async () =>
        sendEstimateEmail(deps, estimateId, { expectedUpdatedAt: await opened(estimateId) }),
      ),
    );
    expect(first.getResponse()).toEqual(
      expect.objectContaining({ code: "ESTIMATE_NEEDS_REPRICE" }),
    );
    expect(send).not.toHaveBeenCalled();

    await inTenant(tenantId, () =>
      service.update(
        estimateId,
        { items: [{ id, description: "widget", qty: 2, unitPrice: 10 }] } as any,
        ADMIN_ACTOR,
      ),
    );
    const res = await inTenant(tenantId, async () =>
      sendEstimateEmail(deps, estimateId, { expectedUpdatedAt: await opened(estimateId) }),
    );
    expect(res.status).toBe("SENT");
    expect(send).toHaveBeenCalledTimes(1);
  }, 60_000);

  /** `n` ESTIMATE_SENT delivery rows made just now for `entityId` under `tenantId`. */
  const seedDeliveries = (tenantId: string, entityId: string, n: number) =>
    prisma.emailDelivery.createMany({
      data: Array.from({ length: n }, () => ({
        tenantId,
        kind: "ESTIMATE_SENT",
        toAddress: "orders@acme.test",
        entityType: "Estimate",
        entityId,
        status: "SENT" as const,
      })),
    });

  it("28 five emails of this estimate in the window are a 429 with nothing rendered or sent", async () => {
    const { tenantId, estimateId } = await seedQuote();
    await seedDeliveries(tenantId, estimateId, 5);
    const { deps, send, render } = rig();
    const e = await refusal(
      inTenant(tenantId, async () =>
        sendEstimateEmail(deps, estimateId, { expectedUpdatedAt: await opened(estimateId) }),
      ),
    );
    expect(e.getStatus()).toBe(429);
    expect(e.getResponse()).toEqual(expect.objectContaining({ code: "EMAIL_SEND_THROTTLED" }));
    expect(send).not.toHaveBeenCalled();
    expect(render).not.toHaveBeenCalled();
    expect(await statusOf(estimateId)).toBe("DRAFT");
  }, 60_000);

  it("29 rows of another estimate or another tenant are not counted toward the cap", async () => {
    const a = await seedQuote();
    const other = await seedQuote();
    await seedDeliveries(a.tenantId, a.estimateId, 4);
    await seedDeliveries(a.tenantId, other.estimateId, 5); // same tenant id column, another estimate
    await seedDeliveries(other.tenantId, a.estimateId, 5); // another tenant, this estimate's id
    const { deps, send } = rig();
    const res = await inTenant(a.tenantId, async () =>
      sendEstimateEmail(deps, a.estimateId, { expectedUpdatedAt: await opened(a.estimateId) }),
    );
    expect(res.status).toBe("SENT");
    expect(send).toHaveBeenCalledTimes(1);
  }, 60_000);
});
