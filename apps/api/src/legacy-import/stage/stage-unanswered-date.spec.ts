import { Readable } from "stream";
import { StageRunner } from "./stage-runner";
import { hashJobToken } from "./stage-job";
import { acmeRow } from "../testing/stage-fixtures";
import { SAMPLE_HEADERS, csvCell } from "../testing/synthetic-sales-file";

/**
 * W-1938 (#3.3) proof: a history file whose dates the data cannot settle (all 12 or less) and that has no chosen order
 * is asked about, and NOTHING of it is handed to the writer as a document. Only then may the staff sentence
 * "Nothing was saved from this file yet." be shown on the history path.
 */
const csvText = (rows: string[][]) =>
  [SAMPLE_HEADERS.map(csvCell).join(","), ...rows.map((r) => r.map(csvCell).join(","))].join(
    "\r\n",
  ) + "\r\n";
const rows = [
  acmeRow("amb-1", "Acme Foods", "1/2/2025", "Widget", "2", "5.00", "10.00"),
  acmeRow("amb-2", "Acme Foods", "3/4/2025", "Widget", "1", "5.00", "5.00"),
];

function harness(bytes: Buffer) {
  const stageFile = jest.fn(async (input: any) => ({
    stored: input.documents.length,
    lines: 1,
    duplicates: 0,
    held: 0,
    matched: 0,
  }));
  const downloadStream = jest.fn(async () => Readable.from([bytes]));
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
  const runner = new StageRunner(prisma as any, { downloadStream } as any, { stageFile } as any);
  return {
    run: () => runner.run({ tenantId: "t-a", batchId: "b-1", token }),
    stageFile,
    downloadStream,
    tx,
  };
}

describe("W-1938: an unanswered date question stores nothing (history path)", () => {
  it("hands the writer zero documents and one DATE_ORDER issue", async () => {
    const h = harness(Buffer.from(csvText(rows), "utf8"));
    await h.run();
    const calls = h.stageFile.mock.calls.map((c) => c[0] as any);
    expect(calls).toHaveLength(1);
    expect(calls[0].issues.some((i: any) => i.code === "DATE_ORDER")).toBe(true);
    expect(calls[0].documents).toEqual([]);
  });

  it("a self-contradicting file (day first and month first) also hands the writer zero documents", async () => {
    const mixed = [
      acmeRow("mix-1", "Acme Foods", "25/03/2025", "Widget", "2", "5.00", "10.00"),
      acmeRow("mix-2", "Acme Foods", "03/25/2025", "Widget", "1", "5.00", "5.00"),
    ];
    const h = harness(Buffer.from(csvText(mixed), "utf8"));
    await h.run();
    const calls = h.stageFile.mock.calls.map((c) => c[0] as any);
    expect(calls).toHaveLength(1);
    expect(calls[0].issues.some((i: any) => i.code === "DATE_ORDER_CONFLICT")).toBe(true);
    expect(calls[0].documents).toEqual([]);
  });
});
