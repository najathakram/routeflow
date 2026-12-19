/**
 * W-2376, real Postgres: the constraint name the merge's contact-race catch matches is the one Postgres really reports
 * through the pg driver adapter. A CollectionEntry whose customer is missing trips the real FK; `prismaFkConstraint`
 * must read its name. (The race itself, a contact logged inside the merge's milliseconds, cannot be staged without
 * changing product code; the catch is unit-tested in customers.merge-race.spec.ts with this same error shape.)
 * Throwaway `qa-w2376r-*` tenant (`assertTestTenant`), dummy data; `afterAll` deletes exactly its rows.
 */
import { randomUUID } from "crypto";
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { Pool } from "pg";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { prismaFkConstraint } from "../common/prisma-unique";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

describeDb("W-2376: the collections FK violation names its constraint - real Postgres", () => {
  let pool: Pool;
  let raw: PrismaClient;
  let tenantId = "";
  const run = randomUUID().slice(0, 8);
  const slug = assertTestTenant(`qa-w2376r-${run}`, "customer-merge-race.db.spec.ts");

  beforeAll(async () => {
    pool = new Pool({ connectionString: requireLocalDatabaseUrl() });
    raw = new PrismaClient({ adapter: new PrismaPg(pool) });
    const tenant = await raw.tenant.create({ data: { slug, name: `W2376 ${slug}` } });
    tenantId = tenant.id;
  }, 60_000);

  afterAll(async () => {
    if (tenantId) {
      await raw.collectionEntry.deleteMany({ where: { tenantId } });
      await raw.tenant.deleteMany({ where: { id: tenantId, slug } });
    }
    await raw.$disconnect();
    await pool.end();
  });

  it("a CollectionEntry for a missing customer reports CollectionEntry_customerId_fkey", async () => {
    let caught: unknown;
    try {
      await raw.collectionEntry.create({
        data: {
          tenantId,
          customerId: randomUUID(),
          kind: "CONTACT",
          channel: "CALL",
        },
      });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeDefined();
    expect(prismaFkConstraint(caught)).toBe("CollectionEntry_customerId_fkey");
  });
});
