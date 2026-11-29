/**
 * R-402 B1 and M1, real Postgres. RED on purpose until the SA-B ruling's fix lands; each case states the invariant the
 * fix must keep, not one particular fix.
 *
 *  - B1: a retry after a FAILED batch must not confirm with documents silently missing. A FAILED batch keeps its rows,
 *    the writer dedups against every batch (dead ones too) and the confirm guard ignores dead batches, so the retry
 *    stages only the documents the dead batch did not have, reads STAGED, and confirms as if it were whole.
 *  - M1: two batches parsing overlapping documents at the same moment must not end in a raw P2002. Both read "not staged"
 *    before either inserts; the second insert hits the unique key, the error escapes the writer (the job then marks the
 *    batch FAILED with no issue row explaining why).
 *
 * Synthetic `acme` data; throwaway `qa-a3-*` tenants.
 */
import { describeDb } from "../../common/testing/db-spec";
import { makeStageHarness, type StageHarness } from "../testing/stage-db-harness";
import { acmeRow, readRows, stageInput } from "../testing/stage-fixtures";
import { LegacyBatchService } from "./legacy-batch.service";
import { StageWriter } from "./stage-writer";

describeDb("R-402 B1 / M1: documents shared between batches (real Postgres)", () => {
  let h: StageHarness;
  let writer: StageWriter;
  let batches: LegacyBatchService;

  beforeAll(async () => {
    h = await makeStageHarness("xb");
    writer = new StageWriter(h.svc);
    batches = new LegacyBatchService(h.svc, { delete: async () => undefined } as any, {} as any);
  }, 120_000);
  afterAll(() => h?.dispose(), 120_000);

  const rowsFor = (...numbers: string[]) =>
    numbers.map((n) => acmeRow(n, "Acme Foods", "1/5/2025", "Widget", "1", "5.00", "5.00"));
  const docsIn = (batchId: string) =>
    h.count(`SELECT count(*)::int AS n FROM "LegacySalesDocument" WHERE "batchId" = $1`, batchId);
  const issuesIn = (batchId: string) =>
    h.count(`SELECT count(*)::int AS n FROM "LegacyImportIssue" WHERE "batchId" = $1`, batchId);
  const setStatus = (tenantId: string, batchId: string, status: string) =>
    h.as(tenantId, () =>
      h.svc.tenantTransaction((tx: any) =>
        tx.legacyImportBatch.updateMany({ where: { id: batchId }, data: { status } }),
      ),
    );

  it("B1: a retry after a FAILED batch does not confirm with documents missing", async () => {
    const T = await h.tenant("b1");
    const all = rowsFor("5001", "5002", "5003");

    // The first run stored two of the three documents, then the job died: the batch is FAILED and keeps its rows.
    const first = await h.seedBatch(T, { status: "PARSING", token: "x" });
    const firstFile = await h.seedFile(T, first);
    const partial = await readRows(rowsFor("5001", "5002"));
    await h.as(T, () =>
      writer.stageFile(stageInput({ tenantId: T, batchId: first, fileId: firstFile }, partial)),
    );
    await setStatus(T, first, "FAILED");
    expect(await docsIn(first)).toBe(2);

    // The retry: a new batch with the same file, staged to the end.
    const retry = await h.seedBatch(T, { status: "PARSING", token: "y" });
    const retryFile = await h.seedFile(T, retry);
    const whole = await readRows(all);
    await h.as(T, () =>
      writer.stageFile(stageInput({ tenantId: T, batchId: retry, fileId: retryFile }, whole)),
    );
    await setStatus(T, retry, "STAGED");

    const confirmed = await h
      .as(T, () => batches.confirm(retry))
      .then(
        () => true,
        () => false,
      );
    const held = await docsIn(retry);
    // Either the retry holds every document of the file, or the confirm refuses. Confirming with a part is the bug.
    const outcome = confirmed && held < 3 ? `CONFIRMED_WITH_${3 - held}_DOCUMENT(S)_MISSING` : "OK";
    expect(outcome).toBe("OK");
  });

  it("M1: two batches parsing the same documents at once never end in a raw unique-key error", async () => {
    const T = await h.tenant("m1");
    const read = await readRows(rowsFor("6001", "6002"));
    const a = await h.seedBatch(T, { status: "PARSING", token: "a" });
    const b = await h.seedBatch(T, { status: "PARSING", token: "b" });
    const fileA = await h.seedFile(T, a);
    const fileB = await h.seedFile(T, b);

    // Hold both writers at their first document insert until both have read "nothing staged yet".
    let arrived = 0;
    let release!: () => void;
    const open = new Promise<void>((r) => (release = r));
    const barrier = async () => {
      arrived += 1;
      if (arrived >= 2) release();
      await Promise.race([open, new Promise((r) => setTimeout(r, 5000))]);
    };
    const real = h.svc.tenantTransaction.bind(h.svc);
    const wrapDelegate = (d: any) =>
      new Proxy(d, {
        get(t, p) {
          if (p === "createMany") {
            return async (...args: any[]) => {
              await barrier();
              return t.createMany(...args);
            };
          }
          const v = t[p];
          return typeof v === "function" ? v.bind(t) : v;
        },
      });
    const spy = jest.spyOn(h.svc, "tenantTransaction").mockImplementation(((fn: any) =>
      real((tx: any) =>
        fn(
          new Proxy(tx, {
            get(t, p) {
              if (p === "legacySalesDocument") return wrapDelegate(t.legacySalesDocument);
              const v = t[p];
              return typeof v === "function" ? v.bind(t) : v;
            },
          }),
        ),
      )) as any);

    let settled: PromiseSettledResult<unknown>[];
    try {
      settled = await Promise.allSettled([
        h.as(T, () =>
          writer.stageFile(stageInput({ tenantId: T, batchId: a, fileId: fileA }, read)),
        ),
        h.as(T, () =>
          writer.stageFile(stageInput({ tenantId: T, batchId: b, fileId: fileB }, read)),
        ),
      ]);
    } finally {
      spy.mockRestore();
    }

    const raw = settled
      .filter((s): s is PromiseRejectedResult => s.status === "rejected")
      .map((s) => (s.reason as { code?: string; name?: string }) ?? {})
      .filter((e) => e.code === "P2002" || e.name === "PrismaClientKnownRequestError");
    expect(raw).toEqual([]);

    // Every document is stored once, in one of the two batches; the batch that did not get one says why.
    expect((await docsIn(a)) + (await docsIn(b))).toBe(2);
    const loser = (await docsIn(a)) < 2 ? a : b;
    if ((await docsIn(loser)) < 2) expect(await issuesIn(loser)).toBeGreaterThan(0);
  });
});
