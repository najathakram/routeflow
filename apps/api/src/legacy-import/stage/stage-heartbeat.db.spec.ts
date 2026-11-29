/**
 * SA-1343 (g), real Postgres: a PARSING batch is removable only when its job has stopped heartbeating, and a removal can
 * never be raced by the job. The job touches the batch (`updatedAt`) in every writer transaction and, in the same
 * statement, checks the batch is still PARSING; the removal is a compare-and-set on PARSING with a stale `updatedAt`.
 * Both take the batch row lock, so they serialise: whichever commits first wins and the other sees the result.
 * Synthetic `acme` data; throwaway `qa-a3-*` tenants.
 */
import { ConflictException } from "@nestjs/common";
import { describeDb } from "../../common/testing/db-spec";
import { makeStageHarness, type StageHarness } from "../testing/stage-db-harness";
import { acmeRow, readRows, stageInput } from "../testing/stage-fixtures";
import { LegacyBatchService } from "./legacy-batch.service";
import { STAGE_DOCUMENT_CHUNK } from "./stage-constants";
import { BatchNotParsingError } from "./stage-types";
import { StageWriter } from "./stage-writer";

describeDb("SA-1343 g: the job heartbeat and the removal compare-and-set (real Postgres)", () => {
  let h: StageHarness;
  let writer: StageWriter;
  let batches: LegacyBatchService;
  let T: string;
  const deleted: string[] = [];

  beforeAll(async () => {
    h = await makeStageHarness("hb");
    writer = new StageWriter(h.svc);
    batches = new LegacyBatchService(
      h.svc,
      { delete: async (k: string) => void deleted.push(k) } as any,
      {} as any,
    );
    T = await h.tenant("a");
  }, 120_000);
  afterAll(() => h?.dispose(), 120_000);

  const age = (batchId: string) =>
    h.as(T, () =>
      h.svc.tenantTransaction(
        (tx: any) =>
          tx.$executeRaw`UPDATE "LegacyImportBatch" SET "updatedAt" = now() - interval '2 hours' WHERE id = ${batchId}`,
      ),
    );
  const statusOf = async (batchId: string) =>
    (await h.prisma.legacyImportBatch.findFirstOrThrow({ where: { id: batchId } })).status;
  const docsIn = (batchId: string) =>
    h.count(`SELECT count(*)::int AS n FROM "LegacySalesDocument" WHERE "batchId" = $1`, batchId);
  const parsingBatch = async () => {
    const batchId = await h.seedBatch(T, { status: "PARSING", token: "x" });
    const fileId = await h.seedFile(T, batchId);
    return { batchId, fileId };
  };
  const manyRows = (n: number) =>
    Array.from({ length: n }, (_, i) =>
      acmeRow(`hb-${i}`, "Acme Foods", "1/5/2025", "Widget", "1", "5.00", "5.00"),
    );

  it("a job that is still heartbeating is not removable, though the batch is 2 hours old", async () => {
    const { batchId, fileId } = await parsingBatch();
    await age(batchId);
    const read = await readRows(manyRows(1));
    await h.as(T, () =>
      writer.stageFile({ ...stageInput({ tenantId: T, batchId, fileId }, read), heartbeat: true }),
    );
    const removal = h.as(T, () => batches.remove(batchId));
    await expect(removal).rejects.toBeInstanceOf(ConflictException);
    expect(await statusOf(batchId)).toBe("PARSING");
    expect(await docsIn(batchId)).toBe(1);
  });

  it("a job that stopped heartbeating (stale) is removable", async () => {
    const { batchId } = await parsingBatch();
    await age(batchId);
    await expect(h.as(T, () => batches.remove(batchId))).resolves.toMatchObject({
      status: "DISCARDED",
    });
  });

  it("a removed batch's late chunk writes nothing and stops the job with BatchNotParsingError", async () => {
    const { batchId, fileId } = await parsingBatch();
    const read = await readRows(manyRows(STAGE_DOCUMENT_CHUNK + 50)); // two chunks
    // Between the first chunk and the second, the job goes stale and the batch is removed (as a lost job's batch would be).
    const real = h.svc.tenantTransaction.bind(h.svc);
    let calls = 0;
    const spy = jest.spyOn(h.svc, "tenantTransaction").mockImplementation(((fn: any) => {
      calls += 1;
      if (calls !== 3) return real(fn);
      return (async () => {
        spy.mockImplementation(((f: any) => real(f)) as any);
        await age(batchId);
        await batches.remove(batchId);
        return real(fn);
      })();
    }) as any);
    try {
      const run = h.as(T, () =>
        writer.stageFile({
          ...stageInput({ tenantId: T, batchId, fileId }, read),
          heartbeat: true,
        }),
      );
      await expect(run).rejects.toBeInstanceOf(BatchNotParsingError);
    } finally {
      spy.mockRestore();
    }
    expect(await statusOf(batchId)).toBe("DISCARDED");
    expect(await docsIn(batchId)).toBe(0);
  });

  it("a heartbeat that lands between the removal's read and its write defeats the removal (compare-and-set)", async () => {
    const { batchId } = await parsingBatch();
    await age(batchId);
    const real = h.svc.tenantTransaction.bind(h.svc);
    const spy = jest.spyOn(h.svc, "tenantTransaction").mockImplementation(((fn: any) => {
      spy.mockImplementation(((f: any) => real(f)) as any); // only the removal's own transaction is raced
      return (async () => {
        await real((tx: any) =>
          tx.legacyImportBatch.updateMany({
            where: { id: batchId },
            data: { updatedAt: new Date() },
          }),
        );
        return real(fn);
      })();
    }) as any);
    try {
      const removal = h.as(T, () => batches.remove(batchId));
      await expect(removal).rejects.toBeInstanceOf(ConflictException);
    } finally {
      spy.mockRestore();
    }
    expect(await statusOf(batchId)).toBe("PARSING");
  });

  it("without the heartbeat flag the writer does not touch the batch (the direct-call specs and tools)", async () => {
    const batchId = await h.seedBatch(T, { status: "UPLOADED" });
    const fileId = await h.seedFile(T, batchId);
    await h.as(T, () =>
      writer.stageFile(stageInput({ tenantId: T, batchId, fileId }, { documents: [], issues: [] })),
    );
    expect(await statusOf(batchId)).toBe("UPLOADED");
  });
});
