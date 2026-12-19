/**
 * W-1504 PR-5b (R11; T23, T24), real Postgres.
 * T23: `SystemConfig.set` writes one `settings.changed` row in the value's own transaction: before and after for a key
 * the settings registry lists, the key alone for any other key or a secret, and nothing for an unchanged re-save.
 * T24: the financial-data wipe writes one `tenant.financial-data-cleared` row with what each delete removed, after the
 * deletes and in the same transaction, and the row survives the wipe.
 * Red on the base: neither writer wrote a row. Throwaway `qa-*` tenants. DB lane (`npm run local:test:db`).
 */
import { Test } from "@nestjs/testing";
import { ConfigService } from "@nestjs/config";
import { randomUUID } from "crypto";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { EncryptionService } from "../common/encryption.service";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { runWithImpersonation } from "../tenant/impersonation-context";
import { EmailService } from "../email/email.service";
import { quickKeysSettingsStubProvider } from "../testing/quick-keys-settings-stub";
import { SettingsController } from "./settings.controller";
import { SystemConfigService } from "./system-config.service";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const SPEC = "settings-audit.db.spec.ts";
const RUN = randomUUID().slice(0, 8);

describeDb(
  "W-1504 PR-5b: settings and the financial-data wipe write their audit rows (real Postgres)",
  () => {
    let prisma: PrismaService;
    let ctx: TenantContextService;
    let svc: SystemConfigService;
    let controller: SettingsController;
    const tenantIds: string[] = [];
    const actorId = randomUUID();

    beforeAll(async () => {
      requireLocalDatabaseUrl();
      ctx = new TenantContextService();
      prisma = new PrismaService(ctx);
      await prisma.$connect();
      svc = new SystemConfigService(prisma, new EncryptionService({ get: () => undefined } as any));
      const mod = await Test.createTestingModule({
        controllers: [SettingsController],
        providers: [
          { provide: SystemConfigService, useValue: svc },
          { provide: ConfigService, useValue: { get: jest.fn() } },
          { provide: PrismaService, useValue: prisma },
          { provide: EmailService, useValue: { send: jest.fn().mockResolvedValue(undefined) } },
          quickKeysSettingsStubProvider,
        ],
      }).compile();
      controller = mod.get(SettingsController);
    }, 120_000);

    afterAll(async () => {
      for (const id of tenantIds) {
        await prisma.auditLog.deleteMany({ where: { tenantId: id } });
        await prisma.invoice.deleteMany({ where: { tenantId: id } });
        await prisma.customer.deleteMany({ where: { tenantId: id } });
        await prisma.user.deleteMany({ where: { tenantId: id } });
        await prisma.systemConfig.deleteMany({ where: { tenantId: id } });
        await prisma.tenant.deleteMany({ where: { id } });
      }
      await prisma?.$disconnect();
    }, 120_000);

    async function tenant(tag: string): Promise<string> {
      const slug = assertTestTenant(`qa-settings-audit-${tag}-${RUN}`, SPEC);
      const t = await prisma.tenant.create({ data: { slug, name: `Settings audit ${slug}` } });
      tenantIds.push(t.id);
      return t.id;
    }

    /** In a request as `actorId`: the interceptor's two contexts. */
    const inRequest = <T>(tenantId: string, fn: () => Promise<T>) =>
      ctx.run(tenantId, () => runWithImpersonation(null, fn, actorId));

    const settingRows = (tenantId: string) =>
      prisma.auditLog.findMany({
        where: { tenantId, action: "settings.changed" },
        orderBy: { createdAt: "asc" },
      });

    it("T23: a registry key records before and after; a re-save of the same value records nothing", async () => {
      const t = await tenant("reg");
      await inRequest(t, () => svc.set("invoice.defaultTerms", "Net 15", "customer"));
      await inRequest(t, () => svc.set("invoice.defaultTerms", "Net 30", "customer"));
      await inRequest(t, () => svc.set("invoice.defaultTerms", "Net 30", "customer"));
      const rows = await settingRows(t);
      expect(rows).toHaveLength(2);
      for (const r of rows)
        expect(r).toMatchObject({
          userId: actorId,
          entityType: "SystemConfig",
          entityId: "invoice.defaultTerms",
        });
      expect(rows.map((r) => r.meta)).toEqual([
        expect.objectContaining({
          v: 1,
          via: "STAFF",
          before: null,
          after: { value: "Net 15" },
          extra: { key: "invoice.defaultTerms", values: true },
        }),
        expect.objectContaining({ before: { value: "Net 15" }, after: { value: "Net 30" } }),
      ]);
      expect(await svc.get("invoice.defaultTerms")).toBe("Net 30");
    });

    it("T23: a key the registry does not list, and a secret, record the key only", async () => {
      const t = await tenant("key");
      await inRequest(t, () => svc.set("qa.unlisted.flag", "on", "customer"));
      await inRequest(t, () => svc.set("email.smtpPassword", "qa-not-a-real-password", "customer"));
      const rows = await settingRows(t);
      expect(rows.map((r) => [r.entityId, r.meta])).toEqual([
        [
          "qa.unlisted.flag",
          expect.objectContaining({
            before: null,
            after: null,
            extra: { key: "qa.unlisted.flag" },
          }),
        ],
        [
          "email.smtpPassword",
          // #4697's writer records a secret setting as { key } -> { key, changed: true }, never a value
          expect.objectContaining({
            before: { key: "email.smtpPassword" },
            after: { key: "email.smtpPassword", changed: true },
            extra: { key: "email.smtpPassword" },
          }),
        ],
      ]);
      expect(JSON.stringify(rows.map((r) => r.meta))).not.toContain("qa-not-a-real-password");
    });

    it('R-597 F1: PATCH /settings/margin with a category an admin named "Game Tokens" saves every setting in the batch', async () => {
      const t = await tenant("margin");
      const body = {
        costingMethod: "LAST_COST",
        defaultMarginFloor: 0.2,
        categoryFloors: { "Game Tokens": 0.25, Produce: 0.1 },
      };
      await expect(
        inRequest(t, () => controller.updateMarginConfig(body as never)),
      ).resolves.not.toThrow();
      expect(await inRequest(t, () => svc.getMarginConfig())).toEqual({
        costingMethod: "LAST_COST",
        defaultMarginFloor: 0.2,
        categoryFloors: { "Game Tokens": 0.25, Produce: 0.1 },
      });
      const rows = await settingRows(t);
      expect(rows.map((r) => r.entityId).sort()).toEqual([
        "costing.method",
        "margin.floor.category.Game Tokens",
        "margin.floor.category.Produce",
        "margin.floor.default",
      ]);
      expect(
        rows.find((r) => r.entityId === "margin.floor.category.Game Tokens")!.meta,
      ).toMatchObject({
        after: { value: "0.25" },
        extra: { key: "margin.floor.category.*", item: "Game Tokens", values: true },
      });
    });

    it("T23: a key whose own writer records it (the sidebar layout) gets no second row", async () => {
      const t = await tenant("nav");
      await inRequest(t, () =>
        svc.set(
          "settings.navLayout",
          JSON.stringify({ pinned: [], order: [], hidden: [] }),
          "customer",
        ),
      );
      expect(await settingRows(t)).toEqual([]);
    });

    it("T24: the wipe writes one tenant.financial-data-cleared row with the delete counts, and the row survives", async () => {
      const t = await tenant("wipe");
      const login = await prisma.user.create({
        data: {
          tenantId: t,
          username: `qa-wipe-${RUN}`,
          email: `qa-wipe-${RUN}@example.invalid`,
          role: "CUSTOMER",
        },
      });
      const customer = await prisma.customer.create({
        data: { tenantId: t, userId: login.id, businessName: `QA wipe ${RUN}`, contactName: "QA" },
      });
      for (const n of [1, 2])
        await prisma.invoice.create({
          data: {
            tenantId: t,
            customerId: customer.id,
            invoiceNumber: `QA-${RUN}-${n}`,
            status: "DRAFT",
            subtotal: 0,
            total: 0,
          },
        });
      await inRequest(t, () => controller.clearFinancialData({ confirmTenantId: t } as any));
      expect(await prisma.invoice.count({ where: { tenantId: t } })).toBe(0);
      const rows = await prisma.auditLog.findMany({
        where: { tenantId: t, action: "tenant.financial-data-cleared" },
      });
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ userId: actorId, entityType: "tenant", entityId: t });
      const meta = rows[0].meta as any;
      expect(meta).toMatchObject({ v: 1, via: "STAFF", after: null, refs: [] });
      expect(meta.before).toMatchObject({
        invoices: 2,
        invoiceItems: 0,
        payments: 0,
        creditNotes: 0,
        vendorBills: 0,
      });
      expect(Object.keys(meta.before)).toHaveLength(19); // SA-1552 PR1 adds customerRefunds; W-2358 adds collectionEntriesDetached and invoiceFollowUpStates
    });

    it("T24: a refused wipe (wrong confirmation) writes no row", async () => {
      const t = await tenant("refused");
      await expect(
        inRequest(t, () => controller.clearFinancialData({ confirmTenantId: randomUUID() } as any)),
      ).rejects.toThrow();
      expect(await prisma.auditLog.count({ where: { tenantId: t } })).toBe(0);
    });
  },
);
