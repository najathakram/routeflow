/**
 * W-3054, real Postgres: a statement that arrives after its transaction ended is refused.
 * Lock waits are seen in the database (`waitUntilBlockedBy`); the 1 s and 2 s limits and the 200 ms pauses are fixed times.
 */
import { Logger, type ArgumentsHost } from "@nestjs/common";
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { Pool } from "pg";
import { LockConflictFilter } from "../common/lock-conflict.filter";
import { waitUntilBlockedBy } from "../common/testing/blocked-wait";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { retryStockTx, stockTxRetryState } from "../common/tx-retry";
import { setupBillUnitRig, type BillUnitWorld } from "../vendor-bills/testing/bill-unit-db-rig";
import { PrismaService } from "./prisma.service";

const LIMIT = 1_000;
const BILL = `SELECT 1 FROM "VendorBill" WHERE id = $1 FOR UPDATE`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
type Tx = Pick<PrismaClient, "vendorBill" | "vendorBillItem">;

describeDb("W-3054 a finished transaction takes no more statements (real Postgres)", () => {
  let rig: Awaited<ReturnType<typeof setupBillUnitRig>>;
  let pool: Pool;
  let world: BillUnitWorld;

  beforeAll(async () => {
    rig = await setupBillUnitRig((prisma, name, tenantId) =>
      prisma.product.create({ data: { name, tenantId, unit: "ea", pricePerUnit: 10 } }),
    );
    pool = new Pool({ connectionString: requireLocalDatabaseUrl() });
  }, 60_000);
  beforeEach(async () => {
    jest.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    world = await rig.seedWorld("late");
  });
  afterEach(() => jest.restoreAllMocks());
  afterAll(async () => {
    await rig.cleanup();
    await pool.end();
  });

  /** Holds the lock `sql` takes until `free()`; `seen()` resolves once another session waits on it. */
  async function hold(sql: string, param: unknown) {
    const conn = await pool.connect();
    await conn.query("BEGIN");
    await conn.query(sql, [param]);
    const pid = Number((await conn.query("SELECT pg_backend_pid() AS pid")).rows[0].pid);
    return {
      seen: async () =>
        expect(await waitUntilBlockedBy(pool, pid, { timeoutMs: 20_000 })).toBe(true),
      free: async () => {
        await conn.query("ROLLBACK");
        conn.release();
      },
    };
  }
  /** Runs `work` against a held lock that is freed only `after` ms once `work` waits on it. */
  async function whileHeld<T>(sql: string, param: unknown, work: () => Promise<T>, after = LIMIT) {
    const lock = await hold(sql, param);
    const [done] = await Promise.allSettled([
      work(),
      lock
        .seen()
        .then(() => sleep(after))
        .finally(lock.free),
    ]).then(([w, l]) => {
      if (l.status === "rejected") throw l.reason;
      return [w];
    });
    return done.status === "fulfilled" ? { value: done.value } : { error: done.reason };
  }

  const newBill = async () => (await rig.createBill(world, [rig.line(world)])).id as string;
  /** One call that changes the bill and writes three lines. */
  const save = (tx: Tx, id: string) =>
    tx.vendorBill.update({
      where: { id },
      data: {
        notes: "saved",
        items: { create: [1, 2, 3].map((qty) => ({ description: "new", qty, unitCost: 1 })) },
      },
    });
  const state = async (id: string) => {
    const { rows } = await pool.query(
      `SELECT notes, (SELECT count(*)::int FROM "VendorBillItem" i
         WHERE i."vendorBillId" = b.id AND i.description = 'new') AS lines
       FROM "VendorBill" b WHERE id = $1`,
      [id],
    );
    return rows[0];
  };
  const NOTHING = { notes: null, lines: 0 };
  const ONCE = { notes: "saved", lines: 3 };

  it.each([1, 5])(
    "a statement that arrives after its transaction ended is refused (pool of %i)",
    async (max) => {
      const prisma = new PrismaService();
      (prisma as unknown as { pgPool: Pool }).pgPool.options.max = max;
      const id = await newBill();
      const out = await whileHeld(BILL, id, () =>
        prisma.$transaction((tx) => save(tx, id), { timeout: LIMIT }),
      );
      expect(out.error).toMatchObject({ code: "P2028" });
      expect(await state(id)).toEqual(NOTHING);
      // The connection went back clean: the same save goes through on it.
      await prisma.$transaction((tx) => save(tx, id));
      expect(await state(id)).toEqual(ONCE);
      await prisma.$disconnect();
    },
  );

  it("the same when the transaction ended by a throw", async () => {
    const id = await newBill();
    const lock = await hold(BILL, id);
    let write: Promise<unknown> | undefined;
    const failed = rig.prisma.$transaction(
      (tx) => {
        write = save(tx, id).then((r) => r);
        return Promise.all([
          write,
          lock.seen().then(() => {
            throw new Error("the other part failed");
          }),
        ]);
      },
      { timeout: 20_000 },
    );
    const outcome = expect(failed).rejects.toThrow("the other part failed");
    await lock.seen();
    await sleep(200); // the rollback is now queued behind the waiting statement
    await lock.free();
    await outcome;
    await Promise.allSettled([write]);
    expect(await state(id)).toEqual(NOTHING);
  });

  it("retryStockTx and the 503 filter know the refusal", async () => {
    const id = await newBill();
    const refusals: any[] = [];
    let attempt = 0;
    const out = await whileHeld(BILL, id, () =>
      retryStockTx("w3054", () => {
        attempt += 1;
        return rig.prisma.$transaction(
          (tx) =>
            save(tx, id).catch((e: unknown) => {
              refusals.push(e);
              throw e;
            }),
          { timeout: attempt === 1 ? LIMIT : 20_000 },
        );
      }),
    );
    expect(out.error).toBeUndefined();
    expect(attempt).toBe(2);
    expect(await state(id)).toEqual(ONCE);

    expect(refusals).toHaveLength(1);
    expect(refusals[0].code).toBe("P2028");
    expect(stockTxRetryState(refusals[0])).toBe("P2028");
    const res = { status: jest.fn(), header: jest.fn(), json: jest.fn() };
    res.status.mockReturnValue(res);
    res.header.mockReturnValue(res);
    const next = { catch: jest.fn() };
    new LockConflictFilter(next).catch(refusals[0], {
      getType: () => "http",
      switchToHttp: () => ({
        getRequest: () => ({ method: "POST", url: "/x" }),
        getResponse: () => res,
      }),
    } as unknown as ArgumentsHost);
    expect(res.status).toHaveBeenCalledWith(503);
    expect(next.catch).not.toHaveBeenCalled();
  });

  it("a statement refused after a COMMIT is never repeated by retryStockTx", async () => {
    const id = await newBill();
    let attempts = 0;
    await whileHeld(
      BILL,
      id,
      () =>
        retryStockTx("w3054", async () => {
          attempts += 1;
          let late!: Promise<unknown>;
          await rig.prisma.$transaction(
            async (tx) => {
              late = save(tx, id).then((r) => r);
              late.catch(() => undefined);
              if (attempts === 1) await sleep(200); // its first statement is out before the COMMIT
            },
            { timeout: 20_000 },
          );
          await late;
        }),
      200,
    );
    expect(attempts).toBe(1);
    expect((await state(id)).notes).toBe("saved");
    expect((await state(id)).lines).toBeLessThanOrEqual(3);
  });

  it("a limit during COMMIT refuses nothing and repeats nothing", async () => {
    const id = await newBill();
    const drop = `DROP TRIGGER IF EXISTS w3054_slow_commit ON "VendorBillItem"; DROP FUNCTION IF EXISTS w3054_slow_commit()`;
    await pool.query(drop);
    // Runs at COMMIT and waits there for the lock the second connection holds.
    await pool.query(`CREATE FUNCTION w3054_slow_commit() RETURNS trigger LANGUAGE plpgsql AS
      $$ BEGIN PERFORM pg_advisory_xact_lock(3054); RETURN NULL; END $$`);
    await pool.query(`CREATE CONSTRAINT TRIGGER w3054_slow_commit AFTER INSERT ON "VendorBillItem"
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.description = 'new') EXECUTE FUNCTION w3054_slow_commit()`);
    try {
      let attempts = 0;
      const out = await whileHeld("SELECT pg_advisory_xact_lock($1)", 3054, () =>
        retryStockTx("w3054", () => {
          attempts += 1;
          return rig.prisma.$transaction((tx) => save(tx, id), { timeout: LIMIT });
        }),
      );
      expect(out.error).toBeUndefined();
      expect(attempts).toBe(1);
      expect(await state(id)).toEqual(ONCE);
    } finally {
      await pool.query(drop);
    }
  });

  // Red after a Prisma update means Prisma refuses the late statement itself: drop the guard, keep the other cases.
  it("reminder: Prisma alone does not refuse it yet", async () => {
    const plain = new PrismaClient({ adapter: new PrismaPg(pool) });
    const id = await newBill();
    const out = await whileHeld(BILL, id, () =>
      plain.$transaction((tx) => save(tx, id), { timeout: LIMIT }),
    );
    expect(out.error).toMatchObject({ code: "P2028" });
    expect(await state(id)).toEqual({ notes: null, lines: 3 });
    await plain.$disconnect();
  });

  describe("supplier bills", () => {
    const BILL_LIMIT = 2_000; // under the 5 s lock timeout
    /** The next transaction of the bill service gets this limit. */
    const shortOnce = () => {
      const real = rig.prisma.tenantTransaction.bind(rig.prisma);
      return jest
        .spyOn(rig.prisma, "tenantTransaction")
        .mockImplementationOnce((fn) => real(fn, { timeout: BILL_LIMIT }));
    };
    const twoLines = () => [1, 2].map((n) => rig.line(world, { qty: 5, description: `line ${n}` }));

    it("bill receive: refused, then repeated in full", async () => {
      const bill = await rig.createBill(world, twoLines());
      const first = bill.items.find((i: any) => i.description === "line 1").id;
      // The first try gets the short limit; its two retries are answered as over the limit too.
      const spy = shortOnce().mockRejectedValue(
        Object.assign(new Error("over the limit"), { code: "P2028" }),
      );
      const out = await whileHeld(
        `SELECT 1 FROM "VendorBillItem" WHERE id = $1 FOR UPDATE`,
        first,
        () => rig.receive(world, bill.id),
        BILL_LIMIT,
      );
      spy.mockRestore();
      expect(out.error).toMatchObject({ status: 503 });
      const receivedAfterFailure = await rig.prisma.vendorBillItem.count({
        where: { vendorBillId: bill.id, qtyReceived: { gt: 0 } },
      });

      await rig.receive(world, bill.id);
      const { stock } = await rig.product(world);
      expect({ receivedAfterFailure, stock }).toEqual({ receivedAfterFailure: 0, stock: 10 });
    }, 60_000);

    it("bill edit: refused, then repeated in full", async () => {
      const bill = await rig.createBill(world, twoLines());
      const other = await rig.prisma.supplier.create({
        data: { name: "Other supplier", tenantId: world.tenantId },
      });
      const edit = () =>
        rig.inTenant(world, () =>
          rig.bills.update(
            bill.id,
            { supplierId: other.id, items: [rig.line(world, { qty: 1, description: "edited" })] },
            world.userId,
          ),
        );
      const read = async () => {
        const b = await rig.prisma.vendorBill.findUniqueOrThrow({
          where: { id: bill.id },
          include: { items: { orderBy: { description: "asc" } } },
        });
        return { total: Number(b.totalOwed), lines: b.items.map((i) => i.description) };
      };
      const spy = shortOnce();
      // The changed supplier's row is held, so the wait is inside the last call.
      const out = await whileHeld(
        `SELECT 1 FROM "Supplier" WHERE id = $1 FOR UPDATE`,
        other.id,
        edit,
        BILL_LIMIT,
      );
      spy.mockRestore();
      expect(out.error).toMatchObject({ code: "P2028" });
      expect(await read()).toEqual({ total: 500, lines: ["line 1", "line 2"] });

      await edit();
      expect(await read()).toEqual({ total: 50, lines: ["edited"] });
    }, 60_000);
  });
});
