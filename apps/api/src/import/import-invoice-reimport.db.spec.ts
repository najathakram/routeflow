/**
 * #2468 / SA-468 — real Postgres. A Zoho invoice RE-import never resurrects an invoice the app VOIDed
 * or WROTE OFF: both re-import branches of `importInvoices` sync status inside one tx that locks the
 * invoice row and re-reads it, and a VOID / WRITTEN_OFF prior is SKIPPED with a row error — no status
 * write, no synthetic payment.
 *   - source-numbered branch ("Invoice Number" column): the prior is found by its number;
 *   - numberless branch ("Invoice ID" column): the prior is found through the import's external ref,
 *     so these cases import the row once (creating the invoice and its ref), void it in-app, then
 *     re-import the same file with Balance Due 0.
 * Plus healthy controls (a SENT prior still syncs) and one cheap race: a void committed while the
 * re-import waits on the Invoice lock. Throwaway `qa-*` tenants (assertTestTenant); afterAll deletes
 * what it made. Runs on the DB lane (F2); not run by the authoring lane.
 */
import { Test, TestingModule } from "@nestjs/testing";
import { TEST_RECORDER } from "../common/testing/test-recorder";
import { randomUUID } from "crypto";
import { Client } from "pg";
import { InvoiceStatus } from "@prisma/client";
import { ImportService } from "./import.service";
import { ProductsService } from "../products/products.service";
import { SellingRestrictionsService } from "../selling-restrictions/selling-restrictions.service";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { VendorBillsService } from "../vendor-bills/vendor-bills.service";
import { CustomersService } from "../customers/customers.service";
import { NumberingService } from "./numbering.service";
import { ExternalRefService } from "./external-ref.service";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { waitUntilBlockedBy } from "../common/testing/blocked-wait";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);
let seq = 0;
const YEAR = new Date().getFullYear();

describeDb(
  "#2468 invoice re-import never resurrects a VOID / WRITTEN_OFF invoice (real Postgres)",
  () => {
    let url: string;
    let prisma: PrismaService;
    let tenantCtx: TenantContextService;
    let importService: ImportService;
    const tenantIds: string[] = [];

    beforeAll(async () => {
      url = requireLocalDatabaseUrl();
      tenantCtx = new TenantContextService();
      prisma = new PrismaService(tenantCtx);
      await prisma.$connect();
      const module: TestingModule = await Test.createTestingModule({
        providers: [
          ImportService,
          NumberingService,
          ExternalRefService,
          // #2185 (B858/B859): ImportService routes product writes through ProductsService; this
          // suite never reaches a product write, so the stub only satisfies DI.
          {
            provide: ProductsService,
            useValue: {
              create: jest.fn().mockResolvedValue({ id: "prod-1" }),
              update: jest.fn().mockResolvedValue({ id: "prod-1" }),
              emitCatalogBulkChanged: jest.fn(),
              assertCanFlagTobacco: jest.fn().mockResolvedValue(undefined),
              assertMsrpAllowed: jest.fn().mockResolvedValue(undefined),
            },
          },
          // #2093: importInvoices flags banned lines (never blocks); ALLOW keeps this suite's rows unflagged.
          {
            provide: SellingRestrictionsService,
            useValue: {
              judgeStaffWrite: jest.fn().mockResolvedValue({
                outcome: "ALLOW",
                reasons: [],
                breaches: [],
                basis: "CUSTOMER",
              }),
            },
          },
          { provide: PrismaService, useValue: prisma },
          { provide: VendorBillsService, useValue: { create: jest.fn(), receive: jest.fn() } },
          {
            provide: CustomersService,
            useValue: {
              assertCustomerCapNotExceeded: jest.fn().mockResolvedValue(undefined),
              maybeStartCustomerGrace: jest.fn().mockResolvedValue(undefined),
            },
          },
        ],
      }).compile();
      importService = module.get(ImportService);
    });

    afterAll(async () => {
      for (const tenantId of tenantIds) {
        await prisma.importExternalRef.deleteMany({ where: { tenantId } }).catch(() => {});
        await prisma.invoicePayment
          .deleteMany({ where: { invoice: { tenantId } } })
          .catch(() => {});
        await prisma.invoiceItem.deleteMany({ where: { invoice: { tenantId } } }).catch(() => {});
        await prisma.invoice.deleteMany({ where: { tenantId } }).catch(() => {});
        await prisma.numberingSequence.deleteMany({ where: { tenantId } }).catch(() => {});
        await prisma.customer.deleteMany({ where: { tenantId } }).catch(() => {});
        await prisma.user.deleteMany({ where: { tenantId } }).catch(() => {});
        await prisma.tenant.delete({ where: { id: tenantId } }).catch(() => {});
      }
      await prisma?.$disconnect();
    });

    async function seed(label: string) {
      seq += 1;
      const slug = assertTestTenant(
        `qa-i2468-${RUN}-${seq}-${label}`,
        "import-invoice-reimport.db.spec.ts",
      );
      const tenant = await prisma.tenant.create({ data: { slug, name: `qa ${slug}` } });
      tenantIds.push(tenant.id);
      const idBase = `${tenant.id}-cust`.replace(/[^a-z0-9]+/gi, "_");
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
          businessName: "QA Import Co",
          contactName: "QA",
          tenantId: tenant.id,
        },
      });
      return { tenantId: tenant.id, customerId: customer.id };
    }

    /** An invoice the app holds under its ORIGINAL source number, in `status`. */
    async function seedNumbered(
      tenantId: string,
      customerId: string,
      number: string,
      status: InvoiceStatus,
    ) {
      return prisma.invoice.create({
        data: {
          tenantId,
          customerId,
          invoiceNumber: number,
          status,
          subtotal: 100,
          taxAmount: 0,
          total: 100,
          issueDate: new Date(),
        } as any,
      });
    }

    const numberedCsv = (number: string, status = "Paid") =>
      `Invoice Number,Customer Name,Invoice Date,Total,Balance Due,Invoice Status\n${number},QA Import Co,2026-09-15,100,0,${status}\n`;
    const numberlessCsv = (ref: string, balance: string, status: string) =>
      `Invoice ID,Customer Name,Invoice Date,Total,Balance Due,Invoice Status\n${ref},QA Import Co,2026-09-15,100,${balance},${status}\n`;

    const importInvoices = (tenantId: string, csv: string) =>
      tenantCtx.run(tenantId, () =>
        importService.importInvoices(Buffer.from(csv), "user-1", TEST_RECORDER),
      );

    const state = async (invoiceId: string) => {
      const inv = await prisma.invoice.findUniqueOrThrow({ where: { id: invoiceId } });
      return {
        status: inv.status,
        payments: await prisma.invoicePayment.count({ where: { invoiceId } }),
      };
    };

    /** Numberless path, run 1: import the row open (Sent, balance 100) — creates the invoice + its ref. */
    async function importOpen(tenantId: string, ref: string) {
      const r1 = await importInvoices(tenantId, numberlessCsv(ref, "100", "Sent"));
      expect(r1.imported).toBe(1);
      const invs = await prisma.invoice.findMany({ where: { tenantId } });
      expect(invs).toHaveLength(1);
      return invs[0];
    }

    describe("source-numbered branch (Invoice Number)", () => {
      it.each([
        [InvoiceStatus.VOID, "invoice is voided"],
        [InvoiceStatus.WRITTEN_OFF, "invoice is written off"],
      ])(
        "an in-app %s invoice re-imported as Paid (balance 0) ⇒ row error; status unchanged, no payment",
        async (st, why) => {
          const { tenantId, customerId } = await seed(`num-${st}`);
          const number = `INV-${YEAR}-8101`;
          const inv = await seedNumbered(tenantId, customerId, number, st);
          const r = await importInvoices(tenantId, numberedCsv(number));
          expect(r.errors).toEqual([expect.stringContaining(why)]);
          expect(r.updated).toBe(0);
          expect(await state(inv.id)).toEqual({ status: st, payments: 0 });
        },
        30_000,
      );

      // #2478: the same file re-run against an invoice already in that terminal state changes
      // nothing, so it is a silent skip on every run, never a permanent row error.
      it.each([
        [InvoiceStatus.VOID, "Void"],
        [InvoiceStatus.WRITTEN_OFF, "Written Off"],
      ])(
        "#2478: a %s invoice re-imported unchanged ⇒ a silent skip on every run; nothing written",
        async (st, csvStatus) => {
          const { tenantId, customerId } = await seed(`num-same-${st}`);
          const number = `INV-${YEAR}-8401`;
          const inv = await seedNumbered(tenantId, customerId, number, st);
          for (let run = 0; run < 2; run++) {
            const r = await importInvoices(tenantId, numberedCsv(number, csvStatus));
            expect(r.errors).toEqual([]);
            expect({ updated: r.updated, skipped: r.skipped }).toEqual({ updated: 0, skipped: 1 });
          }
          expect(await state(inv.id)).toEqual({ status: st, payments: 0 });
        },
        30_000,
      );

      it("control: a SENT invoice re-imported as Paid still syncs to PAID", async () => {
        const { tenantId, customerId } = await seed("num-ctl");
        const number = `INV-${YEAR}-8201`;
        const inv = await seedNumbered(tenantId, customerId, number, InvoiceStatus.SENT);
        const r = await importInvoices(tenantId, numberedCsv(number));
        expect(r.errors).toEqual([]);
        expect(r.updated).toBe(1);
        expect((await state(inv.id)).status).toBe(InvoiceStatus.PAID);
      }, 30_000);

      it("race: a void committed while the re-import waits on the Invoice lock ⇒ row error, stays VOID", async () => {
        const { tenantId, customerId } = await seed("num-race");
        const number = `INV-${YEAR}-8301`;
        const inv = await seedNumbered(tenantId, customerId, number, InvoiceStatus.SENT);
        const t2 = new Client({ connectionString: url });
        await t2.connect();
        let result: Awaited<ReturnType<ImportService["importInvoices"]>>;
        let sawBlocked = false;
        try {
          await t2.query("BEGIN");
          await t2.query(`SELECT id FROM "Invoice" WHERE id = $1 FOR UPDATE`, [inv.id]);
          const pid = (await t2.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
          const t1 = importInvoices(tenantId, numberedCsv(number));
          sawBlocked = await waitUntilBlockedBy(t2, pid, { timeoutMs: 20_000 });
          await t2.query(
            `UPDATE "Invoice" SET status = 'VOID', "updatedAt" = now() WHERE id = $1`,
            [inv.id],
          );
          await t2.query("COMMIT");
          result = await t1;
        } finally {
          await t2.end();
        }
        expect(sawBlocked).toBe(true); // the entry condition held
        expect(result!.errors).toEqual([expect.stringContaining("invoice is voided")]);
        expect(await state(inv.id)).toEqual({ status: InvoiceStatus.VOID, payments: 0 });
      }, 30_000);
    });

    describe("numberless branch (Invoice ID, via the import's external ref)", () => {
      it.each([
        [InvoiceStatus.VOID, "invoice is voided"],
        [InvoiceStatus.WRITTEN_OFF, "invoice is written off"],
      ])(
        "imported open, %s in-app, re-imported with balance 0 ⇒ row error; no status write, no synthetic payment",
        async (st, why) => {
          const { tenantId } = await seed(`ref-${st}`);
          const ref = `zoho-${RUN}-${st}`;
          const inv = await importOpen(tenantId, ref);
          await prisma.invoice.update({ where: { id: inv.id }, data: { status: st } });

          const r = await importInvoices(tenantId, numberlessCsv(ref, "0", "Paid"));

          expect(r.errors).toEqual([expect.stringContaining(why)]);
          expect({ imported: r.imported, updated: r.updated }).toEqual({ imported: 0, updated: 0 });
          expect(await state(inv.id)).toEqual({ status: st, payments: 0 });
          expect(await prisma.invoice.count({ where: { tenantId } })).toBe(1); // never re-minted
        },
        30_000,
      );

      it.each([
        [InvoiceStatus.VOID, "Void"],
        [InvoiceStatus.WRITTEN_OFF, "Written Off"],
      ])(
        "#2478: imported open, %s in-app, re-imported as that same status ⇒ a silent skip on every run",
        async (st, csvStatus) => {
          const { tenantId } = await seed(`ref-same-${st}`);
          const ref = `zoho-${RUN}-same-${st}`;
          const inv = await importOpen(tenantId, ref);
          await prisma.invoice.update({ where: { id: inv.id }, data: { status: st } });
          for (let run = 0; run < 2; run++) {
            const r = await importInvoices(tenantId, numberlessCsv(ref, "100", csvStatus));
            expect(r.errors).toEqual([]);
            expect({ imported: r.imported, updated: r.updated }).toEqual({
              imported: 0,
              updated: 0,
            });
          }
          expect(await state(inv.id)).toEqual({ status: st, payments: 0 });
          expect(await prisma.invoice.count({ where: { tenantId } })).toBe(1); // never re-minted
        },
        30_000,
      );

      it("control: imported open, re-imported with balance 0 ⇒ PAID with exactly one synthetic payment", async () => {
        const { tenantId } = await seed("ref-ctl");
        const ref = `zoho-${RUN}-ctl`;
        const inv = await importOpen(tenantId, ref);

        const r = await importInvoices(tenantId, numberlessCsv(ref, "0", "Paid"));

        expect(r.errors).toEqual([]);
        expect(r.updated).toBe(1);
        expect(await state(inv.id)).toEqual({ status: InvoiceStatus.PAID, payments: 1 });
      }, 30_000);

      // W-1469 H-1: a VOID prior (a bounced check, a voided typo) must not stop the synthetic payment,
      // or the invoice reads PAID with nothing confirmed. An in-flight DRAFT/PENDING prior still does
      // (row 498 DEDUPE_STATUSES: a non-VOID payment is money already on file).
      it("REG-W1469-H1 a VOID prior payment does not count: the re-import still writes the synthetic payment", async () => {
        const { tenantId } = await seed("ref-void");
        const ref = `zoho-${RUN}-void`;
        const inv = await importOpen(tenantId, ref);
        await prisma.invoicePayment.create({
          data: { tenantId, invoiceId: inv.id, amount: 500, method: "CHECK", status: "VOID" },
        });

        const r = await importInvoices(tenantId, numberlessCsv(ref, "0", "Paid"));

        expect(r.errors).toEqual([]);
        expect(r.updated).toBe(1);
        // Before the fix: 0 confirmed (the VOID row was taken for an existing payment).
        expect(
          await prisma.invoicePayment.count({ where: { invoiceId: inv.id, status: "PAID" } }),
        ).toBe(1);
        expect(await state(inv.id)).toEqual({ status: InvoiceStatus.PAID, payments: 2 });
      }, 30_000);

      it("W-1469-H1 pin: a PENDING prior payment still counts: no second, synthetic payment", async () => {
        const { tenantId } = await seed("ref-pending");
        const ref = `zoho-${RUN}-pending`;
        const inv = await importOpen(tenantId, ref);
        await prisma.invoicePayment.create({
          data: { tenantId, invoiceId: inv.id, amount: 500, method: "CHECK", status: "PENDING" },
        });

        const r = await importInvoices(tenantId, numberlessCsv(ref, "0", "Paid"));

        expect(r.errors).toEqual([]);
        expect(r.updated).toBe(1);
        expect(
          await prisma.invoicePayment.count({ where: { invoiceId: inv.id, status: "PAID" } }),
        ).toBe(0);
        expect((await state(inv.id)).payments).toBe(1);
      }, 30_000);

      it("race: a void committed while the numberless re-import waits on the Invoice lock ⇒ row error, VOID, no synthetic payment", async () => {
        const { tenantId } = await seed("ref-race");
        const ref = `zoho-${RUN}-race`;
        const inv = await importOpen(tenantId, ref);
        const t2 = new Client({ connectionString: url });
        await t2.connect();
        let result: Awaited<ReturnType<ImportService["importInvoices"]>>;
        let sawBlocked = false;
        try {
          await t2.query("BEGIN");
          await t2.query(`SELECT id FROM "Invoice" WHERE id = $1 FOR UPDATE`, [inv.id]);
          const pid = (await t2.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
          // The re-import pre-reads the prior (SENT) through its ref, then blocks on the row lock.
          const t1 = importInvoices(tenantId, numberlessCsv(ref, "0", "Paid"));
          sawBlocked = await waitUntilBlockedBy(t2, pid, { timeoutMs: 20_000 });
          await t2.query(
            `UPDATE "Invoice" SET status = 'VOID', "updatedAt" = now() WHERE id = $1`,
            [inv.id],
          );
          await t2.query("COMMIT");
          result = await t1;
        } finally {
          await t2.end();
        }
        expect(sawBlocked).toBe(true); // the entry condition held
        expect(result!.errors).toEqual([expect.stringContaining("invoice is voided")]);
        expect(await state(inv.id)).toEqual({ status: InvoiceStatus.VOID, payments: 0 });
      }, 30_000);
    });

    // W-3479: a file's row never lands on, or settles, another customer's invoice.
    describe("W-3479 the right customer", () => {
      const DAY = new Date("2026-09-15T00:00:00Z");
      const addCustomer = async (
        tenantId: string,
        businessName: string,
        deletedAt?: Date,
        contactName = "QA",
      ) => {
        const username = `c_${randomUUID().slice(0, 12)}`;
        const user = await prisma.user.create({
          data: { email: `${username}@example.invalid`, username, role: "CUSTOMER", tenantId },
        });
        return prisma.customer.create({
          data: { userId: user.id, businessName, contactName, tenantId, deletedAt },
        });
      };
      /** A stored, sent invoice dated 2026-09-15. */
      const stored = (
        tenantId: string,
        customerId: string,
        invoiceNumber: string,
        total: number,
        issueDate = DAY,
      ) =>
        prisma.invoice.create({
          data: {
            tenantId,
            customerId,
            invoiceNumber,
            status: InvoiceStatus.SENT,
            subtotal: total,
            taxAmount: 0,
            total,
            issueDate,
          },
        });
      /** The key an earlier file without invoice numbers left for its invoice. */
      const keyOf = (tenantId: string, externalId: string, entityId: string) =>
        prisma.importExternalRef.create({
          data: { tenantId, entityType: "INVOICE", entityId, externalSource: "import", externalId },
        });
      const file = (number: string, name: string, total: string, status = "Paid", key = "Number") =>
        `Invoice ${key},Customer Name,Invoice Date,Total,Invoice Status\n${number},${name},2026-09-15,${total},${status}\n`;
      const payments = (tenantId: string, csv: string) =>
        tenantCtx.run(tenantId, () =>
          importService.importPayments(Buffer.from(csv), "user-1", TEST_RECORDER),
        );
      const invoicesOf = async (tenantId: string) =>
        (
          await prisma.invoice.findMany({
            where: { tenantId },
            include: { customer: true },
            orderBy: { invoiceNumber: "asc" },
          })
        ).map((i) => `${i.invoiceNumber} ${i.customer.businessName} ${i.total} ${i.status}`);
      const customerCount = (tenantId: string) => prisma.customer.count({ where: { tenantId } });

      it("a name that is only part of another customer's name makes its own customer, once", async () => {
        const { tenantId } = await seed("short-new");
        await addCustomer(tenantId, "Acme Deli Downtown");
        const csv = file("INV-1", "Acme Deli", "1200.00", "Sent");
        const first = await importInvoices(tenantId, csv);
        expect(await invoicesOf(tenantId)).toEqual(["INV-1 Acme Deli 1200 SENT"]);
        expect(first.errors).toEqual([]);
        expect(first.customersCreated).toEqual(["Acme Deli"]);

        const again = await importInvoices(tenantId, csv);
        expect(again).toMatchObject({ imported: 0, updated: 0, errors: [] });
        expect(await customerCount(tenantId)).toBe(3);
      }, 30_000);

      it("a number that is another customer's invoice is reported and left alone; no customer is made", async () => {
        const { tenantId } = await seed("number-taken");
        const deli = await addCustomer(tenantId, "Acme Deli");
        await stored(tenantId, deli.id, "INV-1201", 640);
        const r = await importInvoices(tenantId, file("INV-1201", "Acme Market", "80.00"));
        expect(await invoicesOf(tenantId)).toEqual(["INV-1201 Acme Deli 640 SENT"]);
        expect(r).toMatchObject({ imported: 0, updated: 0, skipped: 1, customersCreated: [] });
        expect(r.errors).toEqual([
          "INV-1201 skipped: this number is already on an invoice for Acme Deli, not Acme Market. If this is the same customer, use the name shown in RouteFlow. If not, give this invoice another number. Then import the file again.",
        ]);
        expect(await customerCount(tenantId)).toBe(2);
      }, 30_000);

      it.each([
        ["renamed in RouteFlow, same total and date", "Acme Old Name", "640.00", DAY],
        ["same name in another case with extra blanks, other total", "ACME   deli", "600.00", DAY],
        ["short name, same total, other day", "Acme", "640.00", new Date("2026-08-01")],
      ])(
        "still updated: %s",
        async (_why, name, total, day) => {
          const { tenantId } = await seed("same-paper");
          const deli = await addCustomer(tenantId, "Acme Deli");
          await stored(tenantId, deli.id, "INV-1201", 640, day);
          const r = await importInvoices(tenantId, file("INV-1201", name, total));
          expect(r).toMatchObject({ updated: 1, errors: [] });
          expect(await invoicesOf(tenantId)).toEqual(["INV-1201 Acme Deli 640 PAID"]);
          expect(await customerCount(tenantId)).toBe(2);
        },
        30_000,
      );

      it.each(["Number", "ID"])(
        "an old file with a short name, imported again by Invoice %s: no new customer or invoice",
        async (key) => {
          const { tenantId } = await seed(`short-old-${key}`);
          const downtown = await addCustomer(tenantId, "Acme Deli Downtown");
          const inv = await stored(tenantId, downtown.id, "INV-7", 1200);
          // with a number the short name may be another customer's whole name; without one see "this can be"
          if (key === "ID") await keyOf(tenantId, "INV-7", inv.id);
          else await addCustomer(tenantId, "Acme Deli");
          const customers = await customerCount(tenantId);
          const r = await importInvoices(
            tenantId,
            file("INV-7", "Acme Deli", "1200.00", "Paid", key),
          );
          expect(r).toMatchObject({ imported: 0, updated: 1, errors: [] });
          expect(await invoicesOf(tenantId)).toEqual(["INV-7 Acme Deli Downtown 1200 PAID"]);
          expect(await customerCount(tenantId)).toBe(customers);
        },
        30_000,
      );

      it.each(["Number", "ID"])(
        "the same Paid file twice by Invoice %s: the second run adds nothing and changes no amount",
        async (key) => {
          const { tenantId } = await seed(`twice-${key}`);
          await addCustomer(tenantId, "Acme Deli Downtown");
          const csv = file("INV-9", "Acme Deli", "75.50", "Paid", key);
          const state = async () => ({
            invoices: await invoicesOf(tenantId),
            customers: await customerCount(tenantId),
            payments: (await prisma.invoicePayment.findMany({ where: { tenantId } })).map((p) =>
              Number(p.amount),
            ),
          });
          expect((await importInvoices(tenantId, csv)).imported).toBe(1);
          const before = await state();
          expect(before).toMatchObject({ customers: 3, payments: [75.5] });
          expect(await importInvoices(tenantId, csv)).toMatchObject({
            imported: 0,
            updated: 0,
            errors: [],
          });
          expect(await state()).toEqual(before);
        },
        30_000,
      );

      it("a deleted customer of the same name is not used", async () => {
        const { tenantId } = await seed("deleted");
        const gone = await addCustomer(tenantId, "Acme Deli", new Date());
        const r = await importInvoices(tenantId, file("INV-1", "Acme Deli", "50.00", "Sent"));
        expect(await prisma.invoice.count({ where: { customerId: gone.id } })).toBe(0);
        expect(r).toMatchObject({ imported: 1, errors: [], customersCreated: ["Acme Deli"] });
      }, 30_000);

      it("a stored name with odd blanks is found; of two such names the one spelled as in the file, else the row is reported", async () => {
        const { tenantId } = await seed("two-equal");
        await addCustomer(tenantId, " acme  DELI ");
        const one = await importInvoices(tenantId, file("INV-1", "Acme Deli", "50.00", "Sent"));
        expect(one).toMatchObject({ imported: 1, errors: [] });

        await addCustomer(tenantId, "Acme Deli");
        const two = await importInvoices(tenantId, file("INV-2", "Acme Deli", "60.00", "Sent"));
        expect(two).toMatchObject({ imported: 1, errors: [], customersCreated: [] });

        const three = await importInvoices(tenantId, file("INV-3", "ACME DELI", "70.00", "Sent"));
        expect(three).toMatchObject({ imported: 0, skipped: 1, customersCreated: [] });
        expect(three.errors).toEqual([
          "INV-3 skipped: 2 customers are named ACME DELI. Rename one of them in RouteFlow, then import the file again.",
        ]);
        expect(await invoicesOf(tenantId)).toEqual([
          "INV-1  acme  DELI  50 SENT",
          "INV-2 Acme Deli 60 SENT",
        ]);
      }, 30_000);

      it("no invoice number, the Invoice ID was used before: a short name is found under its own key", async () => {
        const { tenantId } = await seed("own-key");
        const market = await addCustomer(tenantId, "Acme Market");
        const downtown = await addCustomer(tenantId, "Acme Deli Downtown");
        await keyOf(tenantId, "1", (await stored(tenantId, market.id, "INV-1", 80)).id);
        const inv = await stored(tenantId, downtown.id, "INV-2", 50);
        await keyOf(tenantId, `1|${downtown.id}|50.00`, inv.id);
        const r = await importInvoices(tenantId, file("1", "Acme Deli", "50.00", "Paid", "ID"));
        expect(await invoicesOf(tenantId)).toEqual([
          "INV-1 Acme Market 80 SENT",
          "INV-2 Acme Deli Downtown 50 PAID",
        ]);
        expect(r).toMatchObject({ imported: 0, updated: 1, errors: [], customersCreated: [] });
        expect(await customerCount(tenantId)).toBe(3);
      }, 30_000);

      it.each([
        ["the plain Invoice ID", false],
        ["its own key", true],
      ])(
        "no invoice number, the file's name is a customer, the invoice under %s is a longer name's: reported, and both ways out work",
        async (_why, ownKey) => {
          const { tenantId } = await seed("both-stored");
          const downtown = await addCustomer(tenantId, "Acme Deli Downtown");
          await addCustomer(tenantId, "Acme Deli");
          if (ownKey) {
            const market = await addCustomer(tenantId, "Acme Market");
            await keyOf(tenantId, "1", (await stored(tenantId, market.id, "INV-1", 80)).id);
          }
          const inv = await stored(tenantId, downtown.id, "INV-7", 50);
          await keyOf(tenantId, ownKey ? `1|${downtown.id}|50.00` : "1", inv.id);
          const invoices = async () =>
            (await invoicesOf(tenantId)).filter((i) => !i.includes("Acme Market"));
          const payments = () => prisma.invoicePayment.count({ where: { tenantId } });

          const csv = file("1", "Acme Deli", "50.00", "Paid", "ID");
          for (let run = 0; run < 2; run++) {
            const r = await importInvoices(tenantId, csv);
            expect(await invoices()).toEqual(["INV-7 Acme Deli Downtown 50 SENT"]);
            expect(await payments()).toBe(0);
            expect(r).toMatchObject({ imported: 0, updated: 0, skipped: 1, customersCreated: [] });
            expect(r.errors).toEqual([
              "Invoice ID 1 skipped: this can be INV-7 of Acme Deli Downtown. If it is, use that customer's name in the file. If not, give this invoice a number. Then import the file again.",
            ]);
          }

          const longName = file("1", "Acme Deli Downtown", "50.00", "Paid", "ID");
          for (const updated of [1, 0]) {
            const r = await importInvoices(tenantId, longName);
            expect(r).toMatchObject({ imported: 0, updated, errors: [] });
            expect(await invoices()).toEqual(["INV-7 Acme Deli Downtown 50 PAID"]);
            expect(await payments()).toBe(1);
          }
          for (const imported of [1, 0]) {
            const r = await importInvoices(tenantId, file("INV-9", "Acme Deli", "50.00"));
            expect(r).toMatchObject({ imported, updated: 0, errors: [], customersCreated: [] });
            expect(await invoices()).toEqual([
              "INV-7 Acme Deli Downtown 50 PAID",
              "INV-9 Acme Deli 50 PAID",
            ]);
            expect(await payments()).toBe(2);
          }
        },
        30_000,
      );

      it("no invoice number, both names have an invoice of the same total and day: the file's own customer's is updated", async () => {
        const { tenantId } = await seed("both-own");
        const downtown = await addCustomer(tenantId, "Acme Deli Downtown");
        const deli = await addCustomer(tenantId, "Acme Deli");
        await keyOf(tenantId, "1", (await stored(tenantId, downtown.id, "INV-7", 50)).id);
        const own = await stored(tenantId, deli.id, "INV-8", 50);
        await keyOf(tenantId, `1|${deli.id}|50.00`, own.id);
        const r = await importInvoices(tenantId, file("1", "Acme Deli", "50.00", "Paid", "ID"));
        expect(await invoicesOf(tenantId)).toEqual([
          "INV-7 Acme Deli Downtown 50 SENT",
          "INV-8 Acme Deli 50 PAID",
        ]);
        expect(r).toMatchObject({ imported: 0, updated: 1, errors: [] });
      }, 30_000);

      it("no invoice number, another day: a name that is only part of the stored name gets its own invoice, once", async () => {
        const { tenantId } = await seed("other-day");
        const downtown = await addCustomer(tenantId, "Acme Deli Downtown");
        const deli = await addCustomer(tenantId, "Acme Deli");
        const january = await stored(tenantId, downtown.id, "A-1", 50, new Date("2026-01-15"));
        await keyOf(tenantId, "1", january.id);
        const csv = file("1", "Acme Deli", "50.00", "Paid", "ID");
        const first = await importInvoices(tenantId, csv);
        expect(await invoicesOf(tenantId)).toEqual([
          "A-1 Acme Deli Downtown 50 SENT",
          expect.stringMatching(/ Acme Deli 50 PAID$/),
        ]);
        expect(first).toMatchObject({ imported: 1, updated: 0 });
        expect(first.errors).toEqual([
          'import-ref 1: Invoice ID "1" is already used by a different invoice, A-1 of Acme Deli Downtown (customer or total mismatch) — imported as a new invoice instead of updating it. If it is the same invoice, void the new one',
        ]);

        const again = await importInvoices(tenantId, csv);
        expect(again).toMatchObject({ imported: 0, updated: 0, errors: [] });
        expect(await prisma.invoicePayment.count({ where: { tenantId } })).toBe(1);
        expect(await prisma.invoice.count({ where: { customerId: deli.id } })).toBe(1);
      }, 30_000);

      it("no invoice number, two invoices fit a short name: the one of the same day, else the row is reported", async () => {
        const { tenantId } = await seed("two-fit");
        for (const [i, name] of ["Acme Deli Downtown", "Acme Deli Uptown"].entries()) {
          const c = await addCustomer(tenantId, name);
          const inv = await stored(tenantId, c.id, `INV-${i}`, 50);
          await keyOf(tenantId, i ? `1|${c.id}|50.00` : "1", inv.id);
        }
        const setDay = (invoiceNumber: string, issueDate: Date) =>
          prisma.invoice.updateMany({ where: { tenantId, invoiceNumber }, data: { issueDate } });
        await setDay("INV-0", new Date("2026-01-15"));
        const open = file("1", "Acme Deli", "50.00", "Overdue", "ID");
        expect(await importInvoices(tenantId, open)).toMatchObject({ updated: 1, errors: [] });
        expect(await invoicesOf(tenantId)).toEqual([
          "INV-0 Acme Deli Downtown 50 SENT",
          "INV-1 Acme Deli Uptown 50 OVERDUE",
        ]);

        await setDay("INV-0", DAY);
        const r = await importInvoices(tenantId, file("1", "Acme Deli", "50.00", "Paid", "ID"));
        expect(await invoicesOf(tenantId)).toEqual([
          "INV-0 Acme Deli Downtown 50 SENT",
          "INV-1 Acme Deli Uptown 50 OVERDUE",
        ]);
        expect(r).toMatchObject({ imported: 0, updated: 0, skipped: 1, customersCreated: [] });
        expect(r.errors).toEqual([
          "Invoice ID 1 skipped: this can be INV-0 of Acme Deli Downtown or INV-1 of Acme Deli Uptown. If it is, use that customer's name in the file. If not, give this invoice a number. Then import the file again.",
        ]);
      }, 30_000);

      it("two invoices fit a short name and the invoice is neither: with a number it lands on its own customer", async () => {
        const { tenantId } = await seed("give-number");
        for (const [i, name] of ["Acme Deli Downtown", "Acme Deli Uptown"].entries()) {
          const c = await addCustomer(tenantId, name);
          const inv = await stored(tenantId, c.id, `INV-${i}`, 50);
          await keyOf(tenantId, i ? `1|${c.id}|50.00` : "1", inv.id);
        }
        await addCustomer(tenantId, "Acme Deli");
        const r = await importInvoices(tenantId, file("1", "Acme Deli", "50.00", "Paid", "ID"));
        expect(r.errors).toEqual([expect.stringMatching(/If not, give this invoice a number\./)]);
        const numbered = await importInvoices(tenantId, file("INV-9", "Acme Deli", "50.00"));
        expect(numbered).toMatchObject({ imported: 1, errors: [], customersCreated: [] });
        expect(await invoicesOf(tenantId)).toEqual([
          "INV-0 Acme Deli Downtown 50 SENT",
          "INV-1 Acme Deli Uptown 50 SENT",
          "INV-9 Acme Deli 50 PAID",
        ]);
      }, 30_000);

      it("no invoice number, a short name nobody has, another day: reported; with the name shown in RouteFlow it is updated", async () => {
        const { tenantId } = await seed("day-changed");
        const market = await addCustomer(tenantId, "Acme Market");
        const downtown = await addCustomer(tenantId, "Acme Deli Downtown");
        await keyOf(tenantId, "1", (await stored(tenantId, market.id, "INV-1", 80)).id);
        const inv = await stored(tenantId, downtown.id, "INV-2", 70, new Date("2026-08-01"));
        await keyOf(tenantId, `1|${downtown.id}|70.00`, inv.id);
        const r = await importInvoices(tenantId, file("1", "Acme Deli", "70.00", "Paid", "ID"));
        expect(await invoicesOf(tenantId)).toEqual([
          "INV-1 Acme Market 80 SENT",
          "INV-2 Acme Deli Downtown 70 SENT",
        ]);
        expect(r).toMatchObject({ imported: 0, updated: 0, skipped: 1, customersCreated: [] });
        expect(r.errors).toEqual([
          "Invoice ID 1 skipped: this can be INV-2 of Acme Deli Downtown. If it is, use that customer's name in the file. If not, add Acme Deli as a customer first. Then import the file again.",
        ]);
        expect(await customerCount(tenantId)).toBe(3);

        const own = file("1", "Acme Deli Downtown", "70.00", "Paid", "ID");
        expect(await importInvoices(tenantId, own)).toMatchObject({ updated: 1, errors: [] });
        expect(await invoicesOf(tenantId)).toEqual([
          "INV-1 Acme Market 80 SENT",
          "INV-2 Acme Deli Downtown 70 PAID",
        ]);
      }, 30_000);

      it("no invoice number, a renamed customer whose first name the import kept: updated, still one invoice", async () => {
        const { tenantId } = await seed("renamed-id");
        const deli = await addCustomer(tenantId, "Acme Deli", undefined, "Acme Old Name");
        await keyOf(tenantId, "1", (await stored(tenantId, deli.id, "INV-1", 50)).id);
        const csv = file("1", "Acme Old Name", "50.00", "Paid", "ID");
        const r = await importInvoices(tenantId, csv);
        expect(await invoicesOf(tenantId)).toEqual(["INV-1 Acme Deli 50 PAID"]);
        expect(r).toMatchObject({ updated: 1, errors: [], customersCreated: [] });
      }, 30_000);

      it.each([
        ["a name RouteFlow doesn't know", "Customer Name", "Acme Market", "80.00", 0],
        ["another customer, a part", "Customer Name", "Acme Bakery", "80.00", 0],
        ["another customer, the whole total", "Customer Name", "ACME  bakery", "640.00", 0],
        [
          "an unknown name, the whole total, other invoice date",
          "Customer Name,Invoice Date",
          "Acme Market,2026-08-01",
          "640.00",
          0,
        ],
        ["a former name, a part", "Customer Name", "Acme Old Name", "80.00", 0],
        ["a former name the import kept, a part", "Customer Name", "ACME  first name", "80.00", 1],
        ["the renamed customer's whole invoice", "Customer Name", "Acme Old Name", "640.00", 1],
        ["the same name in another case", "Customer Name", "ACME  deli", "80.00", 1],
        ["no customer column", "Notes", "x", "80.00", 1],
      ])(
        "payments file: %s",
        async (_why, column, cell, amount, written) => {
          const { tenantId } = await seed("pay");
          const deli = await addCustomer(tenantId, "Acme Deli", undefined, "Acme First Name");
          await addCustomer(tenantId, "Acme Bakery");
          const inv = await stored(tenantId, deli.id, "INV-1201", 640);
          const r = await payments(
            tenantId,
            `Invoice Number,Amount,Mode,Date,${column}\nINV-1201,${amount},Cash,2026-09-20,${cell}\n`,
          );
          expect(await prisma.invoicePayment.count({ where: { invoiceId: inv.id } })).toBe(written);
          expect({ imported: r.imported, skipped: r.skipped }).toEqual({
            imported: written,
            skipped: 1 - written,
          });
          expect(r.errors).toEqual(
            written
              ? []
              : [
                  `Payment for INV-1201 skipped: this invoice is for Acme Deli, and the file says ${cell.split(",")[0]}. If the payment is for this invoice, use the name shown in RouteFlow and import the file again. If not, correct the invoice number.`,
                ],
          );
        },
        30_000,
      );

      it.each([
        ["Acme Deli", "2026-09-15", "640.00", 1],
        ["Acme Deli", "2026-09-15", "80.00", 1],
        ["Acme Deli Downtown LLC", "2026-09-15", "80.00", 1],
        ["Acme Deli", "", "80.00", 0],
        ["Acme Deli", "2026-09-14", "640.00", 0],
        ["Acme Deli", "", "640.00", 0],
        ["Acme Bakery", "2026-09-15", "640.00", 0],
        ["Acme Bakery", "2026-09-15", "80.00", 0],
      ])(
        "payments file: another name, %s, invoice date '%s', %s, on Acme Deli Downtown's 640.00: %i saved",
        async (payer, day, amount, written) => {
          const { tenantId } = await seed("pay-known");
          // the contact name is another customer's name: that never makes the other customer the payer
          const downtown = await addCustomer(
            tenantId,
            "Acme Deli Downtown",
            undefined,
            "Acme Bakery",
          );
          await addCustomer(tenantId, "Acme Deli");
          await addCustomer(tenantId, "Acme Bakery");
          const inv = await stored(tenantId, downtown.id, "INV-7", 640);
          const r = await payments(
            tenantId,
            `Invoice Number,Amount,Mode,Date,Customer Name,Invoice Date\nINV-7,${amount},Cash,2026-09-20,${payer},${day}\n`,
          );
          expect(await prisma.invoicePayment.count({ where: { invoiceId: inv.id } })).toBe(written);
          expect(r).toMatchObject({ imported: written, skipped: 1 - written });
          expect(r.errors).toHaveLength(1 - written);
        },
        30_000,
      );

      it.each(["", "ZP-1"])(
        "payments file: money already saved under a former name is a duplicate, not reported (payment id '%s')",
        async (id) => {
          const { tenantId } = await seed("pay-again");
          const deli = await addCustomer(tenantId, "Acme Deli");
          await stored(tenantId, deli.id, "INV-1201", 640);
          const csv = (name: string, rows: number) =>
            "Invoice Number,Amount,Mode,Date,Customer Name,InvoicePayment ID\n" +
            `INV-1201,200.00,Cash,2026-09-20,${name},${id}\n`.repeat(rows);
          expect(await payments(tenantId, csv("Acme Deli", 1))).toMatchObject({ imported: 1 });
          const again = await payments(tenantId, csv("Acme Old Name", 1));
          expect(again).toMatchObject({ imported: 0, errors: [] });

          // without a payment id one saved payment answers for one row only
          const two = await payments(tenantId, csv("Acme Old Name", 2));
          expect(two.errors).toHaveLength(id ? 0 : 1);
          expect(await prisma.invoicePayment.count({ where: { tenantId } })).toBe(1);
        },
        30_000,
      );

      it("payments file: another customer's row never takes the place of the invoice's own saved payment", async () => {
        const { tenantId } = await seed("pay-order");
        const deli = await addCustomer(tenantId, "Acme Deli");
        await addCustomer(tenantId, "Acme Bakery");
        await stored(tenantId, deli.id, "INV-1201", 640);
        const csv =
          "Invoice Number,Amount,Mode,Date,Customer Name\n" +
          "INV-1201,80.00,Cash,2026-09-20,Acme Bakery\nINV-1201,80.00,Cash,2026-09-20,Acme Deli\n";
        const reported = [expect.stringMatching(/for Acme Deli, and the file says Acme Bakery/)];
        expect(await payments(tenantId, csv)).toMatchObject({ imported: 1, errors: reported });
        const again = await payments(tenantId, csv);
        expect(await prisma.invoicePayment.count({ where: { tenantId } })).toBe(1);
        expect(again).toMatchObject({ imported: 0, duplicates: 1, skipped: 1, errors: reported });
      }, 30_000);
    });
  },
);
