/** W-3679: a DB spec's client waits out a stall longer than Prisma's 2 s default before a transaction starts. */
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { Pool } from "pg";
import { describeDb, requireLocalDatabaseUrl } from "./testing/db-spec";

describeDb("W-3679: transaction start wait in the DB lane", () => {
  it("starts a transaction that had to wait 3 s for a connection", async () => {
    const pool = new Pool({ connectionString: requireLocalDatabaseUrl(), max: 1 });
    const prisma = new PrismaClient({ adapter: new PrismaPg(pool) });
    try {
      const busy = pool.query("SELECT pg_sleep(3)");
      await expect(prisma.$transaction(async () => "started")).resolves.toBe("started");
      await busy;
    } finally {
      await prisma.$disconnect();
      await pool.end();
    }
  });
});
