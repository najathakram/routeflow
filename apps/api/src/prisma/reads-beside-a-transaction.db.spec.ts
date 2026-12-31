/**
 * W-3880 on real Postgres: a statement sent on the plain client inside a `tenantTransaction` never waits for the
 * connections that transactions hold. Before, as many open transactions as the pool has connections stood still.
 */
import { Pool } from "pg";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { PrismaService } from "./prisma.service";

const pid = async (db: any): Promise<number> =>
  (await db.$queryRaw`SELECT pg_backend_pid() AS pid`)[0].pid;

describeDb("W-3880: reads beside a transaction", () => {
  let prisma: PrismaService;
  let main: Pool;
  beforeAll(() => {
    requireLocalDatabaseUrl();
    prisma = new PrismaService();
    main = (prisma as unknown as { pgPool: Pool }).pgPool;
  });
  afterAll(() => prisma.$disconnect());

  /** Holds every connection the main pool may open in a transaction, then runs `work` in each. */
  const inEveryTransaction = async <T>(work: (tx: any) => Promise<T>): Promise<T[]> => {
    let waiting = main.options.max;
    let go: () => void;
    const allOpen = new Promise<void>((resolve) => (go = resolve));
    return Promise.all(
      Array.from({ length: main.options.max }, () =>
        prisma.tenantTransaction(
          async (tx) => {
            if (--waiting === 0) go();
            await allOpen;
            return work(tx);
          },
          { maxWait: 10_000, timeout: 5_000 },
        ),
      ),
    );
  };

  it("every connection held by a transaction: one plain read in each is answered in under a second", async () => {
    let from = 0;
    const read = await inEveryTransaction(async () => {
      from ||= Date.now();
      return [await prisma.tenant.count(), await prisma.forTenant().tenant.count()].length;
    });
    expect(read).toEqual(Array(main.options.max).fill(2));
    expect(Date.now() - from).toBeLessThan(1_000);
  }, 30_000);

  it("the transaction's own statements stay on its connection; the plain client sees committed rows only", async () => {
    await prisma.tenantTransaction(async (tx) => {
      const own = await pid(tx);
      expect([await pid(tx), await pid(tx)]).toEqual([own, own]);
      expect(await pid(prisma)).not.toBe(own);
      await tx.$executeRaw`SELECT set_config('acme.w3880', 'inside', true)`;
      const [seen] = await prisma.$queryRaw<{ v: string | null }[]>`
        SELECT current_setting('acme.w3880', true) AS v`;
      expect(seen.v || null).toBeNull();
    });
  });

  it("work left running after its transaction, and every read outside one, use the main pool", async () => {
    const connect = jest.spyOn(Pool.prototype, "connect"); // a pool takes a connection for each statement, too
    const pools = () => connect.mock.contexts.map((p) => (p === main ? "main" : "beside"));
    try {
      let late: Promise<unknown> = Promise.resolve();
      let end: () => void;
      const ended = new Promise<void>((resolve) => (end = resolve));
      await prisma.tenantTransaction(async () => {
        await prisma.tenant.count();
        late = ended.then(() => prisma.tenant.count());
      });
      end!();
      await late;
      await prisma.tenant.count();
      expect(pools()).toEqual(["main", "beside", "main", "main"]); // the first is the transaction itself
      // a transaction that throws ends the mark too
      connect.mockClear();
      await expect(
        prisma.tenantTransaction(() => Promise.reject(new Error("refused"))),
      ).rejects.toThrow("refused");
      await prisma.tenant.count();
      expect(pools()).toEqual(["main", "main"]);
    } finally {
      connect.mockRestore();
    }
  });

  it("both side connections busy: the next read waits for one to be free, then answers", async () => {
    await prisma.tenantTransaction(async () => {
      const from = Date.now();
      const slow = [1, 2].map(() => prisma.$queryRaw`SELECT 1 FROM pg_sleep(0.6)`.then(() => 0));
      await new Promise((resolve) => setTimeout(resolve, 100)); // both are sent
      expect(await prisma.tenant.count()).toEqual(expect.any(Number));
      const waited = Date.now() - from;
      expect(waited).toBeGreaterThanOrEqual(500);
      expect(waited).toBeLessThan(1_500);
      await Promise.all(slow);
    });
  });

  it("the process opens no more connections than before: ten", async () => {
    const ends = jest.spyOn(Pool.prototype, "end");
    const other = new PrismaService();
    await other.$disconnect();
    const pools = ends.mock.contexts as Pool[];
    ends.mockRestore();
    expect(pools.map((p) => p.options.max).reduce((a, b) => a + b, 0)).toBe(10);
    expect(pools).toHaveLength(2);
  });
});
