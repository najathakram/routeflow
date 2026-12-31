/**
 * W-3827: customer numbers on real Postgres.
 *   - the migration's fill: from 1001 per business in the order added, removed customers too, none for the walk-in account
 *     or a supplier-only contact; a second run changes nothing and never overwrites;
 *   - a new customer takes the next number inside its own insert, two saves at once take two;
 *   - a typed number that is taken is refused by name, in this business only.
 *
 * SAFETY: throwaway `qa-w3827-<run>-*` tenants (`assertTestTenant`); `afterAll` deletes exactly their rows. The fill runs
 * with the migration's own text and touches every row without a number, so this spec needs a database of its own.
 */
import { readFileSync } from "fs";
import { join } from "path";
import { randomUUID } from "crypto";
import { Logger } from "@nestjs/common";
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { plainToInstance } from "class-transformer";
import { validateSync } from "class-validator";
import { Pool } from "pg";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { ImportService } from "../import/import.service";
import { CustomersService } from "./customers.service";
import { UpdateCustomerDto } from "./dto/update-customer.dto";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const FILL = readFileSync(
  join(__dirname, "../../prisma/migrations/20261231120000_customer_number/migration.sql"),
  "utf8",
)
  .split("-- fill:start")[1]
  .split("-- fill:end")[0]
  .replace(/^.*\n/, "");

describeDb("W-3827 — customer numbers on real Postgres", () => {
  let pool: Pool;
  let raw: PrismaClient;
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let customers: CustomersService;
  const run = randomUUID().slice(0, 8);
  const tenantIds: string[] = [];
  let n = 0;

  /** A business of its own per case, so no case sees another's numbers. */
  async function business() {
    const slug = assertTestTenant(
      `qa-w3827-${run}-${tenantIds.length}`,
      "customer-number.db.spec.ts",
    );
    const { id } = await raw.tenant.create({ data: { slug, name: slug } });
    tenantIds.push(id);
    return id;
  }
  async function row(tenantId: string, businessName: string, extra: Record<string, unknown> = {}) {
    n += 1;
    const u = await raw.user.create({
      data: {
        email: `c${n}-${run}@example.test`,
        username: `w3827-${n}-${run}`,
        role: "CUSTOMER",
        tenantId,
      },
    });
    return raw.customer.create({
      data: { userId: u.id, tenantId, businessName, contactName: "Acme Buyer", ...extra },
    });
  }
  /** The body today's page sends: it knows nothing of the number. */
  const create = (tenantId: string, businessName: string) =>
    tenantCtx.run(tenantId, () =>
      customers.create({
        username: `w3827-new-${(n += 1)}-${run}`,
        businessName,
        contactName: "Acme Buyer",
      } as never),
    );
  const type = (tenantId: string, id: string, customerNumber: string | null) => {
    const dto = plainToInstance(UpdateCustomerDto, { customerNumber });
    expect(validateSync(dto)).toEqual([]);
    return tenantCtx.run(tenantId, () => customers.update(id, dto));
  };
  const numbers = async (tenantId: string) =>
    Object.fromEntries(
      (await raw.customer.findMany({ where: { tenantId } })).map((c) => [
        c.businessName,
        c.customerNumber,
      ]),
    );
  const found = async (tenantId: string, search: string) =>
    (
      (await tenantCtx.run(tenantId, () => customers.findAll({ search } as never))).data as {
        businessName: string;
      }[]
    )
      .map((c) => c.businessName)
      .sort();

  beforeAll(async () => {
    pool = new Pool({ connectionString: requireLocalDatabaseUrl() });
    raw = new PrismaClient({ adapter: new PrismaPg(pool) });
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
    customers = Object.assign(Object.create(CustomersService.prototype), {
      prisma,
      logger: new Logger("w3827-customers"),
      assertCustomerCapNotExceeded: jest.fn(),
      maybeStartCustomerGrace: jest.fn(),
    });
  }, 120_000);

  afterAll(async () => {
    const tenantId = { in: tenantIds };
    await raw.customer.deleteMany({ where: { tenantId } });
    await raw.supplier.deleteMany({ where: { tenantId } });
    await raw.user.deleteMany({ where: { tenantId } });
    await raw.tenant.deleteMany({ where: { id: tenantId } });
    await prisma.$disconnect();
    await raw.$disconnect();
    await pool.end();
  }, 120_000);

  it("fills each business from 1001 in the order added, and a second run changes nothing", async () => {
    const a = await business();
    const b = await business();
    const day = (d: number) => new Date(Date.UTC(2026, 0, d));
    await row(a, "Third", { createdAt: day(3) });
    await row(a, "First", { createdAt: day(1) });
    await row(a, "Removed second", { createdAt: day(2), deletedAt: day(9) });
    await row(a, "Walk-in", { createdAt: day(1), isWalkIn: true });
    await row(a, "Supplier", { createdAt: day(1), supplierOnly: true });
    // the same moment: the id decides, the same way every time
    await row(a, "Tie b", { id: `b-${run}`, createdAt: day(4) });
    await row(a, "Tie a", { id: `a-${run}`, createdAt: day(4) });
    await row(b, "Other first", { createdAt: day(5) });

    await pool.query(FILL);
    const filled = {
      First: "1001",
      "Removed second": "1002",
      Third: "1003",
      "Tie a": "1004",
      "Tie b": "1005",
      "Walk-in": null,
      Supplier: null,
    };
    expect(await numbers(a)).toEqual(filled);
    expect(await numbers(b)).toEqual({ "Other first": "1001" });

    // a number staff changed, and a customer added without one in between
    await raw.customer.update({ where: { id: `a-${run}` }, data: { customerNumber: "A-104" } });
    await row(a, "Added between", { createdAt: day(1) });
    await pool.query(FILL);
    expect(await numbers(a)).toEqual({ ...filled, "Tie a": "A-104", "Added between": "1006" });
    expect(await numbers(b)).toEqual({ "Other first": "1001" });
    expect((await create(a, "New")).customer.customerNumber).toBe("1007");
  }, 60_000);

  it("gives a new customer the next number, and two saved at once two numbers", async () => {
    const a = await business();
    expect((await create(a, "Acme 1")).customer.customerNumber).toBe("1001");
    const made = await Promise.all([2, 3, 4, 5].map((i) => create(a, `Acme ${i}`)));
    expect(made.map((m) => m.customer.customerNumber).sort()).toEqual([
      "1002",
      "1003",
      "1004",
      "1005",
    ]);
  }, 60_000);

  it("a typed phone number does not carry later customers with it, and no typed number blocks a save", async () => {
    const a = await business();
    const typed = ["5551234567", "999999999", "1000000000", "0001000"];
    for (const customerNumber of typed) await row(a, customerNumber, { customerNumber });
    // 999999999 is the highest that counts; the longer one after it is stepped over
    expect((await create(a, "Next")).customer.customerNumber).toBe("1000000001");
    const b = await business();
    await row(b, "Phone", { customerNumber: "5551234567" });
    expect((await create(b, "Next")).customer.customerNumber).toBe("1001");
  }, 60_000);

  it("refuses a taken number by name, in any case, and only inside the business", async () => {
    const a = await business();
    const b = await business();
    const market = await row(a, "Acme Market", { customerNumber: "1001" });
    const deli = await row(a, "Acme Deli", { customerNumber: "1002" });
    const other = await row(b, "Acme Elsewhere");

    const refused = await type(a, deli.id, " #1001 ").catch((e) => e);
    expect(refused.getStatus()).toBe(409);
    expect(refused.getResponse()).toEqual({
      code: "CUSTOMER_NUMBER_TAKEN",
      message: "Customer number 1001 belongs to Acme Market.",
      customerNumber: "1001",
      businessName: "Acme Market",
      removed: false,
    });
    expect(await numbers(a)).toEqual({ "Acme Market": "1001", "Acme Deli": "1002" });

    expect((await type(b, other.id, "1001")).customerNumber).toBe("1001");
    expect((await type(a, market.id, "a-104")).customerNumber).toBe("A-104");
    await expect(type(a, deli.id, "A-104")).rejects.toThrow(
      "Customer number A-104 belongs to Acme Market.",
    );
    expect((await type(a, market.id, "")).customerNumber).toBeNull();
    expect((await type(a, deli.id, "a-104")).customerNumber).toBe("A-104");
  }, 60_000);

  it("a number held by a removed customer says so", async () => {
    const a = await business();
    await row(a, "Acme Market", { customerNumber: "1001", deletedAt: new Date() });
    const deli = await row(a, "Acme Deli");
    const refused = await type(a, deli.id, "1001").catch((e) => e);
    expect(refused.getResponse()).toMatchObject({
      message: "Customer number 1001 belongs to Acme Market (removed).",
      businessName: "Acme Market",
      removed: true,
    });
  }, 60_000);

  it("a super admin with no business chosen types a number: saved, or refused inside that customer's business", async () => {
    const a = await business();
    const b = await business();
    await row(a, "Acme Market", { customerNumber: "1001" });
    await row(b, "Acme Elsewhere", { customerNumber: "1002" });
    const deli = await row(a, "Acme Deli");
    const typed = (customerNumber: string) =>
      customers.update(deli.id, { customerNumber } as never);
    expect((await typed("1002")).customerNumber).toBe("1002");
    await expect(typed("1001")).rejects.toThrow("Customer number 1001 belongs to Acme Market.");
  }, 60_000);

  it("a contact marked supplier-only gives its number back", async () => {
    const a = await business();
    const contact = await row(a, "Acme Supply", { customerNumber: "1001" });
    const deli = await row(a, "Acme Deli", { customerNumber: "1002" });
    await raw.supplier.create({ data: { tenantId: a, name: "Acme Supply" } });
    const importer = Object.assign(Object.create(ImportService.prototype), { prisma });
    await tenantCtx.run(a, () => importer.markSupplierOnlyCustomers());
    expect(await raw.customer.findUnique({ where: { id: contact.id } })).toMatchObject({
      supplierOnly: true,
      customerNumber: null,
    });
    expect((await type(a, deli.id, "1001")).customerNumber).toBe("1001");
  }, 60_000);

  it("two people typing one number at the same moment: one is saved, one is told whose it is", async () => {
    const a = await business();
    const ids = [(await row(a, "Acme One")).id, (await row(a, "Acme Two")).id];
    const done = await Promise.allSettled(ids.map((id) => type(a, id, "77")));
    expect(done.map((d) => d.status).sort()).toEqual(["fulfilled", "rejected"]);
    const lost = done.find((d) => d.status === "rejected") as PromiseRejectedResult;
    expect(lost.reason.message).toMatch(/^Customer number 77 belongs to Acme (One|Two)\.$/);
  }, 60_000);

  it("search finds the number with and without #, the imported ID, and a name holding digits", async () => {
    const a = await business();
    await row(a, "Acme Market", { customerNumber: "1001" });
    await row(a, "Acme Imported", { zohoContactId: `ACME-1001-${run}` });
    await row(a, "Route 1001 Grocery", { customerNumber: "1002" });
    await row(a, "Acme Other", { customerNumber: "1003" });
    expect(await found(a, "1001")).toEqual(["Acme Imported", "Acme Market", "Route 1001 Grocery"]);
    expect(await found(a, "#1001")).toEqual(["Acme Imported", "Acme Market"]);
    expect(await found(a, "#1003")).toEqual(["Acme Other"]);
  }, 60_000);

  it.each([6, 8])(
    "the exact number is first at %i rows, and the pages together hold each customer once",
    async (limit) => {
      const a = await business();
      const added = ["1001", ...Array.from({ length: 10 }, (_, i) => `${10010 + i}`), "11001"];
      for (const [i, customerNumber] of added.entries())
        await row(a, `Acme ${customerNumber}`, {
          customerNumber,
          createdAt: new Date(Date.UTC(2026, 0, i + 1)),
        });
      const page = async (search: string, p: number, extra = {}) => {
        const query = { search, limit, page: p, ...extra } as never;
        const { data, meta } = await tenantCtx.run(a, () => customers.findAll(query));
        return { got: data.map((c) => c.customerNumber), meta };
      };
      const newestFirst = added.slice(1).reverse();
      for (const search of ["1001", "#1001"]) {
        const first = await page(search, 1);
        expect(first.got).toEqual(["1001", ...newestFirst].slice(0, limit));
        expect(first.meta).toEqual({ total: 12, page: 1, limit, totalPages: 2 });
        expect([...first.got, ...(await page(search, 2)).got]).toEqual(["1001", ...newestFirst]);
        expect((await page(search, 3)).got).toEqual([]);
      }
      // a chosen order holds for the rest, and a filter the exact one fails keeps it out
      const byName = await page("1001", 1, { sortBy: "businessName", sortDir: "desc" });
      expect(byName.got.slice(0, 2)).toEqual(["1001", "11001"]);
      expect((await page("1001", 1, { removed: "1" })).got).toEqual([]);
    },
    60_000,
  );
});
