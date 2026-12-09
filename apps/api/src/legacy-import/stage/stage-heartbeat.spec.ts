import { Readable } from "stream";
import { hashJobToken } from "./stage-job";
import { StageRunner } from "./stage-runner";
import { BatchNotParsingError } from "./stage-types";
import { acmeRow } from "../testing/stage-fixtures";
import { salesCsv } from "../testing/synthetic-sales-file";

/** SA-1343 (g): the runner marks every writer call as a heartbeat, and stops quietly when the batch was removed under it. */
function harness(stageFile: jest.Mock) {
  const token = "tok";
  const batch = {
    id: "b-1",
    status: "PARSING",
    jobTokenHash: hashJobToken(token),
    cutoverDate: null,
  };
  const tx = {
    legacyImportFile: { updateMany: jest.fn(async () => ({ count: 1 })) },
    legacyImportBatch: { updateMany: jest.fn(async () => ({ count: 1 })) },
    legacySalesDocument: {
      deleteMany: jest.fn(async () => ({ count: 0 })),
      updateMany: jest.fn(async () => ({ count: 0 })),
      findMany: jest.fn(async () => []),
    },
    legacySalesLine: {
      findMany: jest.fn(async () => []),
      deleteMany: jest.fn(async () => ({ count: 0 })),
    },
    $executeRaw: jest.fn(async () => 0),
  };
  const prisma = {
    getTenantId: () => "t-a",
    forTenant: () => ({
      legacyImportBatch: { findFirst: async () => batch },
      legacyImportFile: { findMany: async () => [{ id: "f-1", storageKey: "k-1" }] },
    }),
    tenantTransaction: jest.fn(async (fn: any) => fn(tx)),
  };
  const bytes = salesCsv([
    acmeRow("hb-1", "Acme Foods", "1/5/2025", "Widget", "1", "5.00", "5.00"),
  ]);
  const storage = { downloadStream: async () => Readable.from([bytes]) };
  const runner = new StageRunner(prisma as any, storage as any, { stageFile } as any);
  return { run: () => runner.run({ tenantId: "t-a", batchId: "b-1", token }), tx };
}

describe("SA-1343 (g): the job's heartbeat", () => {
  it("every writer call is made with heartbeat true", async () => {
    const stageFile = jest.fn(async (_input: any) => ({
      stored: 1,
      lines: 1,
      duplicates: 0,
      held: 0,
      matched: 0,
    }));
    await harness(stageFile).run();
    expect(stageFile).toHaveBeenCalled();
    for (const c of stageFile.mock.calls) expect((c[0] as any).heartbeat).toBe(true);
  });

  it("a removed batch (the writer says it is no longer PARSING): the job stops quietly, writes no terminal status, does not throw", async () => {
    const stageFile = jest.fn(async () => {
      throw new BatchNotParsingError("b-1");
    });
    const h = harness(stageFile);
    await expect(h.run()).resolves.toMatchObject({ stored: 0 });
    const statusWrites = h.tx.legacyImportBatch.updateMany.mock.calls.filter(
      (c: any) => c[0]?.data?.status,
    );
    expect(statusWrites).toEqual([]);
  });

  it("any other writer error still fails the batch and is rethrown", async () => {
    const boom = new Error("db down");
    const h = harness(
      jest.fn(async () => {
        throw boom;
      }),
    );
    await expect(h.run()).rejects.toBe(boom);
    expect(h.tx.legacyImportBatch.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: "FAILED" }) }),
    );
  });
});
