/**
 * W-1901 (real Postgres): the never-issued-void predicate and the list exclusion run their REAL Prisma where.
 *
 * One tenant, one customer, five invoices: a DRAFT voided from DRAFT (hidden), an imported-style invoice voided from
 * SENT, a legacy void with no audit row, a sent-then-voided one, and a plain DRAFT. The list is the buyer's own call
 * (`listInvoices` with the helper's ids as `excludeIds`, every non-DRAFT status), so it shows what the buyer sees.
 *
 * Runs only under the DB lane. The tenant is a throwaway `qa-w1901-<run>` slug approved by `assertTestTenant`.
 */
import { randomUUID } from "crypto";
import { InvoiceStatus } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { listInvoices } from "../invoices/invoice-list";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { neverIssuedVoidIds } from "./buyer-invoice-visibility";
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);

describeDb(
  "W-1901: a draft voided before it was issued is hidden from the buyer (real Postgres)",
  () => {
    let prisma: PrismaService;
    let tenantCtx: TenantContextService;
    let tenantId: string;
    let customerId: string;
    const ids: Record<string, string> = {};

    beforeAll(async () => {
      requireLocalDatabaseUrl();
      tenantCtx = new TenantContextService();
      prisma = new PrismaService(tenantCtx);
      await prisma.$connect();
      const slug = assertTestTenant(`qa-w1901-${RUN}`, "buyer-invoice-unissued-void.db.spec.ts");
      const tenant = await prisma.tenant.create({ data: { slug, name: `w1901 ${slug}` } });
      tenantId = tenant.id;
      const user = await prisma.user.create({
        data: { email: `${slug}@example.invalid`, username: slug, role: "CUSTOMER", tenantId },
      });
      const customer = await prisma.customer.create({
        data: { userId: user.id, businessName: "Acme Buyer", contactName: "Acme", tenantId },
      });
      customerId = customer.id;
      const make = async (
        key: string,
        status: InvoiceStatus,
        extra: { sentAt?: Date; voidedFrom?: string } = {},
      ) => {
        const inv = await prisma.invoice.create({
          data: {
            tenantId,
            customerId,
            invoiceNumber: `INV-W1901-${RUN}-${key}`,
            status,
            subtotal: 10,
            taxAmount: 0,
            total: 10,
            sentAt: extra.sentAt ?? null,
          },
        });
        ids[key] = inv.id;
        if (extra.voidedFrom) {
          await prisma.auditLog.create({
            data: {
              tenantId,
              action: "invoice.voided",
              entityType: "invoice",
              entityId: inv.id,
              meta: { v: 1, before: { status: extra.voidedFrom }, after: { status: "VOID" } },
            },
          });
        }
      };
      await make("draftVoided", InvoiceStatus.VOID, { voidedFrom: "DRAFT" });
      await make("importedVoided", InvoiceStatus.VOID, { voidedFrom: "SENT" });
      await make("legacyVoided", InvoiceStatus.VOID); // no audit row
      await make("sentVoided", InvoiceStatus.VOID, { sentAt: new Date(), voidedFrom: "SENT" });
      await make("plainDraft", InvoiceStatus.DRAFT);
    });

    afterAll(async () => {
      const swallow = () => undefined;
      const where = { where: { tenantId } };
      await prisma.auditLog.deleteMany(where).catch(swallow);
      await prisma.invoice.deleteMany(where).catch(swallow);
      await prisma.customer.deleteMany(where).catch(swallow);
      await prisma.user.deleteMany(where).catch(swallow);
      await prisma.tenant.delete({ where: { id: tenantId } }).catch(swallow);
      await prisma?.$disconnect();
    });

    it("the helper names only the draft-then-voided invoice", async () => {
      const hidden = await tenantCtx.run(tenantId, () =>
        neverIssuedVoidIds(prisma.forTenant() as any, { customerId }),
      );
      expect([...hidden]).toEqual([ids.draftVoided]);
      const one = await tenantCtx.run(tenantId, () =>
        neverIssuedVoidIds(prisma.forTenant() as any, { id: ids.importedVoided }),
      );
      expect(one.size).toBe(0);
    });

    it("the buyer list hides the draft-then-voided invoice and keeps imported, legacy and sent voids", async () => {
      const listed = await tenantCtx.run(tenantId, async () => {
        const excludeIds = [
          ...(await neverIssuedVoidIds(prisma.forTenant() as any, { customerId })),
        ];
        const res: any = await listInvoices(
          { prisma, resolveTenantInvoiceDefaults: async () => ({ timezone: "UTC" }) } as any,
          {
            customerId,
            statuses: Object.values(InvoiceStatus).filter((s) => s !== InvoiceStatus.DRAFT),
          } as any,
          undefined,
          { excludeIds },
        );
        return res.data.map((i: any) => i.id).sort();
      });
      expect(listed).toEqual([ids.importedVoided, ids.legacyVoided, ids.sentVoided].sort());
    });

    it("the exclusion survives the due-soon balance stage (statuses=VOID&dueWithinDays)", async () => {
      const today = new Date(`${new Date().toISOString().slice(0, 10)}T00:00:00.000Z`);
      await prisma.invoice.updateMany({
        where: { tenantId, status: InvoiceStatus.VOID },
        data: { dueDate: today },
      });
      const listed = await tenantCtx.run(tenantId, async () => {
        const excludeIds = [
          ...(await neverIssuedVoidIds(prisma.forTenant() as any, { customerId })),
        ];
        const res: any = await listInvoices(
          { prisma, resolveTenantInvoiceDefaults: async () => ({ timezone: "UTC" }) } as any,
          { customerId, statuses: [InvoiceStatus.VOID], dueWithinDays: 7 } as any,
          undefined,
          { excludeIds },
        );
        return res.data.map((i: any) => i.id).sort();
      });
      expect(listed).toEqual([ids.importedVoided, ids.legacyVoided, ids.sentVoided].sort());
    });
  },
);
