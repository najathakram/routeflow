/**
 * W-3157 evidence, real Postgres. PINS WHAT MASTER DOES TODAY, not what it should do: 40 pieces handed over at pickup, the
 * draft invoice cut to 6 (12.00), the 34 never-billed pieces returned and refunded: a 12.00 credit is still made. A fix
 * is expected to turn this file red. Only the gateway is a stand-in; the credit, return and undo services are the real ones.
 *
 * Collected only by jest.db.config.js. SAFETY: throwaway `qa-w3157-<run>-<n>` tenants approved by `assertTestTenant`.
 */
jest.mock("../invoices/invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({
    getOrGenerate: jest.fn().mockResolvedValue("https://example.com/invoice.pdf"),
  })),
}));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));
jest.mock("../notifications/notifications.service", () => ({
  NotificationsService: jest.fn().mockImplementation(() => ({})),
}));

import { randomUUID } from "crypto";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { describeDb } from "../common/testing/db-spec";
import { CreditNotesService } from "../credit-notes/credit-notes.service";
import { NumberingService } from "../import/numbering.service";
import { buildInvoiceLedHarness } from "../invoices/correction/testing/invoice-led-db-harness";
import { RegulatedLedgerService } from "../regulated/regulated-ledger.service";
import { CommissionEngineService } from "../sales-agents/commission-engine.service";
import { ReturnUndoService } from "./return-undo";
import { ReturnsService } from "./returns.service";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);

describeDb(
  "W-3157 (what master does today): a return of pieces never billed makes a credit",
  () => {
    let h: Awaited<ReturnType<typeof buildInvoiceLedHarness>>;
    const tenants: string[] = [];

    beforeAll(async () => {
      h = await buildInvoiceLedHarness();
    }, 120_000);

    afterAll(async () => {
      for (const tenantId of tenants) {
        const w = { where: { tenantId } };
        const p = h.prisma;
        for (const table of [
          p.regulatedSalesLedger,
          p.auditLog,
          p.systemConfig,
          p.stockMovement,
          p.invoicePayment,
          p.creditNoteItem,
          p.creditNote,
          p.returnItem,
          p.return,
          p.invoiceItem,
          p.invoice,
          p.orderRevision,
          p.orderItem,
          p.order,
          p.customer,
          p.product,
          p.user,
        ] as any[])
          await table.deleteMany(w).catch(() => undefined);
        await p.tenant.delete({ where: { id: tenantId } }).catch(() => undefined);
      }
      await h?.prisma.$disconnect();
    }, 120_000);

    /** 40 handed over (stamped, no delivery rows) on a DELIVERED order with a draft invoice; shelf 100 - 40 = 60. */
    async function seed() {
      const { prisma } = h;
      const slug = assertTestTenant(
        `qa-w3157-${RUN}-${tenants.length + 1}`,
        "return-unbilled-credit-w3157.db.spec.ts",
      );
      const tenantId = (await prisma.tenant.create({ data: { slug, name: slug } })).id;
      tenants.push(tenantId);
      const user = async (tag: string, role: "CUSTOMER" | "TENANT_ADMIN") =>
        (
          await prisma.user.create({
            data: {
              email: `${tag}-${slug}@example.invalid`,
              username: `${tag}-${slug}`,
              role,
              tenantId,
            },
          })
        ).id;
      const customer = await prisma.customer.create({
        data: {
          userId: await user("c", "CUSTOMER"),
          businessName: "Acme Retail",
          contactName: "Tester",
          tenantId,
        },
      });
      const money = { subtotal: 80, total: 80 };
      const order = await prisma.order.create({
        data: { customerId: customer.id, status: "DELIVERED", tenantId, ...money },
      });
      const product = await prisma.product.create({
        data: { name: `P ${slug}`, unit: "ea", pricePerUnit: 2, currentStock: 100, tenantId },
      });
      const line = await prisma.orderItem.create({
        data: {
          tenantId,
          orderId: order.id,
          productId: product.id,
          position: 0,
          status: "DELIVERED",
          qty: 40,
          deliveredQty: 40,
          invoicedQty: 40,
          unitPrice: 2,
          subtotal: 80,
        },
      });
      await h.bookSale(tenantId, order.id, [{ productId: product.id, qty: 40 }]);
      const invoice = await prisma.invoice.create({
        data: {
          tenantId,
          customerId: customer.id,
          orderId: order.id,
          invoiceNumber: `INV-W3157-${RUN}-${tenants.length}`,
          status: "DRAFT",
          ...money,
          items: {
            create: [
              {
                tenantId,
                orderItemId: line.id,
                productId: product.id,
                description: "P",
                qty: 40,
                unitPrice: 2,
                subtotal: 80,
              },
            ],
          } as any,
        },
        include: { items: true },
      });
      const sub = await user("a", "TENANT_ADMIN");
      const admin = {
        sub,
        username: `a-${slug}`,
        role: "TENANT_ADMIN",
        status: "ACTIVE",
        forcePasswordChange: false,
        tenantId,
        tenantSlug: slug,
      } as JwtPayload;
      return { tenantId, order, product, line, invoice, admin };
    }

    it.each(["DRAFT", "SENT"] as const)(
      "master today, invoice %s at the return: credit 12.00, shelf 60 then 94 then 60 after undo",
      async (kind) => {
        const gateway: any = new Proxy({}, { get: () => () => undefined });
        const credits = new CreditNotesService(
          h.prisma,
          gateway,
          h.module.get(RegulatedLedgerService),
          h.module.get(CommissionEngineService),
          h.module.get(NumberingService),
        );
        const returns: any = h.module.get(ReturnsService);
        returns.creditNotes = credits;
        (h.invoicesService as any).creditNotes = credits;
        const undo = new ReturnUndoService(h.prisma, returns, credits, gateway);
        const s = await seed();
        const as = <T>(fn: () => Promise<T>) => h.tenantCtx.run(s.tenantId, fn);
        const status = async (p: Promise<unknown>) =>
          p.then(
            () => "ok",
            (e: any) => e.getStatus?.() ?? String(e),
          );
        const now = async () => {
          const where = { tenantId: s.tenantId };
          const note = await h.prisma.creditNote.findFirst({ where });
          const inv = await h.prisma.invoice.findFirstOrThrow({ where });
          const ret = await h.prisma.return.findFirst({ where });
          const product = await h.prisma.product.findUniqueOrThrow({ where: { id: s.product.id } });
          return {
            shelf: Number(product.currentStock),
            credit: note
              ? `${note.status} ${Number(note.amount)}/${Number(note.amountUsed)}`
              : "none",
            invoice: `${inv.status} ${Number(inv.total)}`,
            return: ret?.status ?? "none",
          };
        };

        await as(() =>
          h.invoicesService.update(
            s.invoice.id,
            {
              expectedUpdatedAt: s.invoice.updatedAt.toISOString(),
              items: [
                {
                  id: s.invoice.items[0].id,
                  productId: s.product.id,
                  description: "P",
                  qty: 6,
                  unitPrice: 2,
                },
              ],
            } as any,
            s.admin,
          ),
        );
        if (kind === "SENT") await as(() => h.invoicesService.send(s.invoice.id));
        expect(await now()).toMatchObject({ shelf: 60, credit: "none", invoice: `${kind} 12` });

        const r: any = await as(() =>
          returns.create(
            {
              orderId: s.order.id,
              reason: "EXCESS_ORDER",
              items: [{ productId: s.product.id, orderItemId: s.line.id, qty: 34, restock: true }],
            },
            s.admin.sub,
            "TENANT_ADMIN",
          ),
        );
        await as(() => returns.approve(r.id));
        await as(() => returns.receive(r.id, s.admin.sub, { restock: true }));
        await as(() => returns.processRefund(r.id, undefined, s.admin));
        expect(await now()).toEqual(
          kind === "DRAFT"
            ? { shelf: 94, credit: "ISSUED 12/0", invoice: "DRAFT 12", return: "REFUNDED" }
            : { shelf: 94, credit: "APPLIED 12/12", invoice: "PAID 12", return: "REFUNDED" },
        );
        if (kind === "DRAFT") {
          await as(() => h.invoicesService.send(s.invoice.id));
          // Sending does not use the credit: it stays open on the customer's account.
          expect(await now()).toMatchObject({ credit: "ISSUED 12/0", invoice: "SENT 12" });
        }

        const note = await h.prisma.creditNote.findFirstOrThrow({
          where: { tenantId: s.tenantId },
        });
        expect(await status(as(() => credits.voidWithReversal(note.id, s.admin.sub, "x")))).toBe(
          400,
        );
        expect(await status(as(() => returns.cancel(r.id, s.admin)))).toBe(400);
        expect(await status(as(() => h.invoicesService.voidInvoice(s.invoice.id, s.admin)))).toBe(
          409,
        );

        await as(() => undo.undo(r.id, s.admin));
        expect(await now()).toEqual({
          shelf: 60,
          credit: "VOID 12/0",
          invoice: "SENT 12",
          return: "CANCELLED",
        });
      },
      90_000,
    );
  },
);
