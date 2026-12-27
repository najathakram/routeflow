/**
 * W-3162: one Setup question writes both invoice switches. Fast fake of the database: a transaction that rolls back
 * on throw and an advisory lock that is really waited on. The real-Postgres rows are in invoice-switch-pair.db.spec.ts.
 */
import { FeatureConfigService } from "./feature-config.service";

const A = "invoice_edit_moves_stock";
const B = "invoice_edit_before_delivery";
const tick = () => new Promise<void>((r) => setImmediate(r));

function world(
  init: Record<string, string> = {},
  opts: { orders?: number; returns?: number } = {},
) {
  const rows = new Map<string, string>(Object.entries(init).map(([k, v]) => [`t-1|${k}`, v]));
  const audits: any[] = [];
  // `lock`: one entry per coming lock wait, run (and expected to throw) instead of taking the lock
  const fail: { write?: string; audit?: boolean; startMode?: boolean; lock?: (() => void)[] } = {};
  const events: string[] = [];
  const statements: string[] = [];
  const deletes: string[] = [];
  const txOptions: unknown[] = [];
  let startMode: string | null = null;
  const locks = new Map<string, Promise<void>>();
  const orderCount = jest.fn(async () => opts.orders ?? 0);

  const client = (undo: (() => void)[], release: (() => void)[]) => {
    const put = (k: string, v: string | undefined) => {
      const was = rows.get(k);
      undo.push(() => (was === undefined ? rows.delete(k) : rows.set(k, was)));
      if (v === undefined) rows.delete(k);
      else rows.set(k, v);
    };
    const write = async (tenantId: string, key: string, mode: string) => {
      await tick();
      if (fail.write === key) throw new Error("write failed");
      put(`${tenantId}|${key}`, mode);
    };
    return {
      tenant: { findUnique: async () => ({ id: "t-1" }) },
      tenantFeatureConfig: {
        findUnique: async ({ where }: any) => {
          await tick();
          const k = where.tenantId_featureKey;
          const mode = rows.get(`${k.tenantId}|${k.featureKey}`);
          return mode === undefined ? null : { mode };
        },
        upsert: async ({ where, create }: any) =>
          write(where.tenantId_featureKey.tenantId, create.featureKey, create.mode),
        create: async ({ data }: any) => {
          if (rows.has(`${data.tenantId}|${data.featureKey}`)) throw { code: "P2002" };
          await write(data.tenantId, data.featureKey, data.mode);
        },
        updateMany: async ({ where, data }: any) => {
          if (rows.get(`${where.tenantId}|${where.featureKey}`) !== where.mode) return { count: 0 };
          await write(where.tenantId, where.featureKey, data.mode);
          return { count: 1 };
        },
        deleteMany: async ({ where }: any) => {
          const keys = where.featureKey.in ?? [where.featureKey];
          for (const key of keys) {
            deletes.push(key);
            await tick();
            if (fail.write === key) throw new Error("write failed");
            put(`${where.tenantId}|${key}`, undefined);
          }
          return { count: keys.length };
        },
      },
      auditLog: {
        create: async ({ data }: any) => {
          await tick();
          events.push("entry");
          if (fail.audit) throw new Error("audit down");
          audits.push(data);
          undo.push(() => audits.splice(audits.indexOf(data), 1));
        },
      },
      systemConfig: {
        findUnique: async () => {
          if (fail.startMode) throw new Error("read failed");
          return startMode === null ? null : { value: startMode };
        },
      },
      order: { count: orderCount },
      recurringInvoice: { count: jest.fn(async () => 0) },
      return: { count: jest.fn(async () => opts.returns ?? 0) },
      $executeRaw: async (sql: TemplateStringsArray, ...values: unknown[]) => {
        statements.push([sql.join("?"), ...values].join(" | "));
        if (!sql.join("").includes("pg_advisory_xact_lock")) return 0;
        const failed = fail.lock?.shift();
        if (failed) failed();
        const name = values.join(":");
        const before = locks.get(name) ?? Promise.resolve();
        let free!: () => void;
        locks.set(
          name,
          before.then(() => new Promise<void>((r) => (free = r))),
        );
        await before;
        await tick();
        release.push(() => free());
        return 0;
      },
    };
  };

  const root = client([], []);
  const prisma = {
    ...root,
    $transaction: async (fn: (tx: unknown) => Promise<unknown>, options?: unknown) => {
      const undo: (() => void)[] = [];
      const release: (() => void)[] = [];
      txOptions.push(options);
      try {
        const done = await fn(client(undo, release));
        events.push("commit");
        return done;
      } catch (e) {
        for (const u of undo.reverse()) u();
        throw e;
      } finally {
        for (const r of release) r();
      }
    },
  };
  const audit = {
    log: jest.fn(async (row: any) => {
      audits.push(row);
    }),
  };
  const store = {
    invalidate: jest.fn((_tenantId: string, key: string) => {
      events.push(`drop:${key}`);
    }),
    getMode: jest.fn(),
  };
  const service = new FeatureConfigService(
    prisma as never,
    store as never,
    audit as never,
    {} as never,
    {} as never,
    {} as never,
  );
  const state = () => ({
    a: rows.get(`t-1|${A}`) ?? null,
    b: rows.get(`t-1|${B}`) ?? null,
  });
  const set = (mode: string, ack?: boolean, expected?: string | null, reason = "r") =>
    service.set("t-1", A, mode, reason, "admin-1", expected, ack);
  store.getMode.mockImplementation(async (_t: string, key: string) => {
    const mode = rows.get(`t-1|${key}`);
    return mode ? { value: mode, source: "TENANT" } : { value: "off", source: "REGISTRY_DEFAULT" };
  });
  return {
    service,
    set,
    state,
    rows,
    audits,
    events,
    statements,
    deletes,
    txOptions,
    locks,
    fail,
    store,
    audit,
    orderCount,
    startMode: (v: string) => (startMode = v),
  };
}

describe("the invoice switch pair (W-3162)", () => {
  it("one save writes both rows the same, in one audit row, and drops both cached modes", async () => {
    const w = world();
    await w.set("on");
    expect(w.state()).toEqual({ a: "on", b: "on" });
    expect([...w.locks.keys()]).toEqual(["fulfilment-settings:invoice-switches:t-1"]);
    expect(w.audits).toEqual([
      expect.objectContaining({
        tenantId: "t-1",
        userId: "admin-1",
        action: "FEATURE_CONFIG_SET",
        entityType: "TenantFeatureConfig",
        entityId: A,
        meta: {
          key: A,
          mode: "on",
          reason: "r",
          openOrders: 0,
          repeatingInvoices: 0,
          acknowledged: false,
          before: { [A]: null, [B]: null },
          after: { [A]: "on", [B]: "on" },
        },
      }),
    ]);
    expect(w.store.invalidate.mock.calls).toEqual([
      ["t-1", A],
      ["t-1", B],
    ]);
  });

  it("(a) the second write failing leaves neither row and no audit row", async () => {
    const w = world({ [A]: "off" });
    w.fail.write = A;
    await expect(w.set("on")).rejects.toThrow("write failed");
    expect(w.state()).toEqual({ a: "off", b: null });
    expect(w.audits).toEqual([]);
    expect(w.store.invalidate).not.toHaveBeenCalled();
  });

  it("(b) the history entry failing keeps both rows and says so, on a set and on a clear", async () => {
    const w = world({ [A]: "off", [B]: "off" });
    w.fail.audit = true;
    await expect(w.set("on")).resolves.toBe(false);
    expect(w.state()).toEqual({ a: "on", b: "on" });
    await expect(w.service.clear("t-1", A, "r", "admin-1")).resolves.toBe(false);
    expect(w.state()).toEqual({ a: null, b: null });
  });

  const lockTimeout = () => {
    throw Object.assign(new Error("lock timeout"), { code: "55P03" });
  };

  it("commit, then both cached modes dropped, then the entry", async () => {
    const w = world();
    await w.set("on");
    expect(w.events).toEqual(["commit", `drop:${A}`, `drop:${B}`, "entry"]);
  });

  it("waits 10 s per lock on its own lock name", async () => {
    const w = world();
    await w.set("on");
    expect(w.statements[0]).toBe("SELECT set_config('lock_timeout', '10s', true)");
    expect([...w.locks.keys()]).toEqual(["fulfilment-settings:invoice-switches:t-1"]);
    expect(w.txOptions).toEqual([{ timeout: 15_000, maxWait: 10_000 }]);
  });

  it("a clear removes the second switch, then the first", async () => {
    const w = world({ [A]: "on", [B]: "on" });
    await w.service.clear("t-1", A, "r", "admin-1");
    expect(w.deletes).toEqual([B, A]);
  });

  it("three failed waits answer 503 LOCK_UNAVAILABLE with the busy sentence, nothing saved", async () => {
    const w = world({ [A]: "off" });
    w.fail.lock = [lockTimeout, lockTimeout, lockTimeout];
    await expect(w.set("on")).rejects.toMatchObject({
      status: 503,
      response: {
        code: "LOCK_UNAVAILABLE",
        message: "This setting is busy right now. Nothing was saved. Try again in a moment.",
      },
    });
    expect(w.txOptions).toHaveLength(3);
    expect(w.state()).toEqual({ a: "off", b: null });
    expect(w.audits).toEqual([]);
  });

  it("first try waits in vain, another admin saves, the retry with expectedValue is 409 CHANGED, no entry", async () => {
    const w = world({ [A]: "off", [B]: "off" });
    w.fail.lock = [
      () => {
        w.rows.set(`t-1|${A}`, "on");
        w.rows.set(`t-1|${B}`, "on");
        lockTimeout();
      },
    ];
    await expect(w.set("off", false, "off")).rejects.toMatchObject({
      response: { code: "FEATURE_INPUTS_CHANGED", cause: "CHANGED" },
    });
    expect(w.state()).toEqual({ a: "on", b: "on" });
    expect(w.audits).toEqual([]);
  });

  it("a lost connection (P1017) is not tried again", async () => {
    const w = world();
    w.fail.lock = [
      () => {
        throw Object.assign(new Error("server closed the connection"), { code: "P1017" });
      },
    ];
    await expect(w.set("on")).rejects.toMatchObject({ code: "P1017" });
    expect(w.txOptions).toHaveLength(1);
  });

  it("(c) two admins at once, on against off and set against clear: the rows always agree", async () => {
    const w = world();
    for (let i = 0; i < 25; i += 1) {
      await Promise.all([w.set("on"), w.set("off")]);
      expect(w.state().a).toBe(w.state().b);
      await Promise.all([w.set("on"), w.service.clear("t-1", A, "r", "admin-2")]);
      expect(w.state().a).toBe(w.state().b);
    }
  });

  it.each([
    ["stored off", { [A]: "off", [B]: "off" }, "off"],
    ["no rows", {}, null],
  ] as const)(
    "(d) same expectedValue (%s): one wins, the other is 409 CHANGED; rows and audit are the winner's",
    async (_, init, expected) => {
      const w = world(init as Record<string, string>);
      const res = await Promise.allSettled([
        w.set("on", false, expected, "one"),
        w.set("off", false, expected, "two"),
      ]);
      expect(res.map((r) => r.status)).toEqual(["fulfilled", "rejected"]);
      expect((res[1] as PromiseRejectedResult).reason).toMatchObject({
        response: { code: "FEATURE_INPUTS_CHANGED", cause: "CHANGED" },
      });
      expect(w.state()).toEqual({ a: "on", b: "on" });
      expect(w.audits.map((a) => a.meta.reason)).toEqual(["one"]);
    },
  );

  it("(d) a row changed outside the lock after the check still loses, and nothing is written", async () => {
    const w = world({ [A]: "off" });
    // a set-up restore takes no lock: it moves A between the check and the write
    w.orderCount.mockImplementation(async () => {
      w.rows.set(`t-1|${A}`, "elsewhere");
      return 0;
    });
    await expect(w.set("on", false, "off")).rejects.toMatchObject({
      response: { cause: "CHANGED" },
    });
    expect(w.state()).toEqual({ a: "elsewhere", b: null });
    expect(w.audits).toEqual([]);
  });

  it("(e) half state, only A on: both on asks nothing although orders are open; then both off", async () => {
    const w = world({ [A]: "on" }, { orders: 3 });
    await w.set("on");
    expect(w.state()).toEqual({ a: "on", b: "on" });
    await w.set("off");
    expect(w.state()).toEqual({ a: "off", b: "off" });
  });

  it("(f) half state, only B on: both on asks, acknowledged saves; then both off", async () => {
    const w = world({ [B]: "on" }, { orders: 3 });
    await expect(w.set("on")).rejects.toMatchObject({
      status: 409,
      response: { code: "INVOICE_SWITCH_OPEN_WORK", openOrders: 3, waitingReturns: 0 },
    });
    expect(w.state()).toEqual({ a: null, b: "on" });
    await w.set("on", true);
    expect(w.state()).toEqual({ a: "on", b: "on" });
    await w.set("off");
    expect(w.state()).toEqual({ a: "off", b: "off" });
  });

  it("(g) off leaves two rows and clear leaves none, each audited with before and after", async () => {
    const w = world({ [A]: "on" });
    await w.set("off");
    expect(w.state()).toEqual({ a: "off", b: "off" });
    await w.service.clear("t-1", A, "back", "admin-1");
    expect(w.state()).toEqual({ a: null, b: null });
    expect(w.audits[0].meta).toEqual({
      key: A,
      mode: "off",
      reason: "r",
      before: { [A]: "on", [B]: null },
      after: { [A]: "off", [B]: "off" },
    });
    expect(w.audits[1]).toMatchObject({ action: "FEATURE_CONFIG_CLEARED", entityId: A });
    expect(w.audits[1].meta).toEqual({
      key: A,
      reason: "back",
      before: { [A]: "off", [B]: "off" },
      after: { [A]: null, [B]: null },
    });
  });

  it("(h) another business's rows are untouched", async () => {
    const w = world();
    w.rows.set(`t-2|${A}`, "on");
    await w.set("off");
    await w.service.clear("t-1", A, "r", "admin-1");
    expect(w.rows.get(`t-2|${A}`)).toBe("on");
    expect(w.rows.has(`t-2|${B}`)).toBe(false);
  });

  it("(i) a direct set and clear of B alone keep today's writer and audit", async () => {
    const w = world({ [A]: "off" });
    await w.service.set("t-1", B, "on", "r", "admin-1");
    expect(w.state()).toEqual({ a: "off", b: "on" });
    await w.service.clear("t-1", B, "back", "admin-1");
    expect(w.state()).toEqual({ a: "off", b: null });
    expect(w.audit.log.mock.calls.map((c) => c[0].meta)).toEqual([
      { key: B, mode: "on", reason: "r" },
      { key: B, reason: "back" },
    ]);
  });

  it("(k) a waiting return alone asks nothing; off never counts anything", async () => {
    const w = world({}, { returns: 2 });
    await w.set("on");
    expect(w.state()).toEqual({ a: "on", b: "on" });
    await w.set("off");
    await w.service.clear("t-1", A, "r", "admin-1");
  });

  it("the preview covers the pair: unchanged only when both already hold the mode", async () => {
    const half = world({ [A]: "on" });
    await expect(half.service.previewMode("t-1", A, "on")).resolves.toMatchObject({
      before: "on",
      unchanged: false,
      lines: [
        { key: A, from: "on", to: "on" },
        { key: B, from: null, to: "on" },
      ],
    });
    const same = world({ [A]: "on", [B]: "on" });
    await expect(same.service.previewMode("t-1", A, "on")).resolves.toMatchObject({
      unchanged: true,
    });
    await expect(world().service.previewMode("t-1", A, "off")).resolves.toMatchObject({
      unchanged: true,
    });
    // another key is unchanged: one line
    await expect(same.service.previewMode("t-1", B, "off")).resolves.toMatchObject({
      lines: [{ key: B, from: "on", to: "off" }],
    });
  });

  it("the read of A says how New invoice starts; a failed read leaves it out; B never has it", async () => {
    const w = world();
    await expect(w.service.getState("t-1", A)).resolves.toMatchObject({
      invoiceStartMode: "chooser",
    });
    w.startMode("sale");
    await expect(w.service.getState("t-1", A)).resolves.toMatchObject({ invoiceStartMode: "sale" });
    expect(await w.service.getState("t-1", B)).not.toHaveProperty("invoiceStartMode");
    w.fail.startMode = true;
    const state = await w.service.getState("t-1", A);
    expect(state).toMatchObject({ value: "off" });
    expect(state).not.toHaveProperty("invoiceStartMode");
  });
});
