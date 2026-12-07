import { Readable } from "stream";
import { StageRunner } from "./stage-runner";
import { hashJobToken } from "./stage-job";
import { STAGE_ISSUE_CODES } from "./stage-types";
import { acmeRow } from "../testing/stage-fixtures";
import { SAMPLE_HEADERS, csvCell } from "../testing/synthetic-sales-file";

/**
 * SA-1343 (f): QuickBooks Desktop exports are often in the Windows code page. On INVALID_UTF8 the job re-reads the stored
 * file ONCE as windows-1252 and records a FILE_ENCODING warning; a file with NUL bytes (UTF-16 or binary) is refused,
 * because windows-1252 decodes any byte and would turn it into garbage; a UTF-8 file is read once.
 */
const CP1252: Record<string, number> = {
  "\u2019": 0x92,
  "\u2018": 0x91,
  "\u201c": 0x93,
  "\u201d": 0x94,
};
const cp1252 = (text: string): Buffer =>
  Buffer.from([...text].map((c) => CP1252[c] ?? c.charCodeAt(0)));
const csvText = (rows: string[][]) =>
  [SAMPLE_HEADERS.map(csvCell).join(","), ...rows.map((r) => r.map(csvCell).join(","))].join(
    "\r\n",
  ) + "\r\n";
const rows = [acmeRow("enc-1", "Café Acme’s", "1/5/2025", "Widget", "2", "5.00", "10.00")];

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
    legacySalesDocument: { deleteMany: jest.fn(async () => ({ count: 0 })) },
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

describe("SA-1343 (f): file encodings in the staging job", () => {
  it("a windows-1252 file with e-acute and a right quote stages correctly, read once more, with a FILE_ENCODING warning", async () => {
    const h = harness(cp1252(csvText(rows)));
    const totals = await h.run();
    expect(totals.failedFiles).toBe(0);
    expect(h.downloadStream).toHaveBeenCalledTimes(2);
    const input = h.stageFile.mock.calls[0]![0] as any;
    expect(input.documents).toHaveLength(1);
    expect(input.documents[0].customerKey).toBe("Café Acme’s");
    expect(input.issues).toContainEqual(
      expect.objectContaining({ severity: "WARNING", code: STAGE_ISSUE_CODES.FILE_ENCODING }),
    );
    expect(input.issues.some((i: any) => i.code === STAGE_ISSUE_CODES.FILE_REFUSED)).toBe(false);
  });

  it("a UTF-16 file (with a BOM) is refused as a whole and never staged as garbage", async () => {
    const h = harness(
      Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(csvText(rows), "utf16le")]),
    );
    const totals = await h.run();
    expect(totals.failedFiles).toBe(1);
    const calls = h.stageFile.mock.calls.map((c) => c[0] as any);
    expect(calls).toHaveLength(1);
    expect(calls[0].documents).toEqual([]);
    expect(calls[0].issues).toEqual([
      expect.objectContaining({
        code: STAGE_ISSUE_CODES.FILE_REFUSED,
        message: expect.stringContaining("NUL"),
      }),
    ]);
    expect(h.downloadStream).toHaveBeenCalledTimes(1);
  });

  it("a UTF-16 file without a BOM (valid UTF-8 bytes with NULs) is refused too", async () => {
    const h = harness(Buffer.from(csvText(rows), "utf16le"));
    const totals = await h.run();
    expect(totals.failedFiles).toBe(1);
    const calls = h.stageFile.mock.calls.map((c) => c[0] as any);
    expect(calls[0].documents).toEqual([]);
    expect(calls[0].issues[0]).toMatchObject({ code: STAGE_ISSUE_CODES.FILE_REFUSED });
    expect(calls[0].issues[0].message).toContain("NUL");
  });

  it("a NUL byte after the first bad byte of a windows-1252 file is still refused (the re-read checks the whole file)", async () => {
    const bytes = Buffer.concat([cp1252(csvText(rows)), Buffer.from([0x00])]);
    const h = harness(bytes);
    expect((await h.run()).failedFiles).toBe(1);
    expect((h.stageFile.mock.calls[0]![0] as any).documents).toEqual([]);
  });

  it("a UTF-8 file is read once, with no encoding warning", async () => {
    const h = harness(Buffer.from(csvText(rows), "utf8"));
    expect((await h.run()).failedFiles).toBe(0);
    expect(h.downloadStream).toHaveBeenCalledTimes(1);
    const input = h.stageFile.mock.calls[0]![0] as any;
    expect(input.documents[0].customerKey).toBe("Café Acme’s");
    expect(input.issues.some((i: any) => i.code === STAGE_ISSUE_CODES.FILE_ENCODING)).toBe(false);
  });
});

describe("W-1437 PR-1 (B1577): one stray byte in a UTF-8 file", () => {
  const dash = "—";
  const head = SAMPLE_HEADERS.map(csvCell).join(",") + "\r\n";
  const body = (customer: Buffer) =>
    Buffer.concat([
      Buffer.from(head, "utf8"),
      Buffer.from('enc-2,"', "utf8"),
      customer,
      Buffer.from(`",1/5/2025,"Widget ${dash} large",Acme Widget,2,5.00,10.00,\r\n`, "utf8"),
    ]);
  const withByte = (b: number) =>
    body(Buffer.concat([Buffer.from("Acme"), Buffer.from([b]), Buffer.from("Foods")]));

  it("one stray 0xA0 in a UTF-8 body is repaired per byte", async () => {
    const h = harness(withByte(0xa0));
    expect((await h.run()).failedFiles).toBe(0);
    const input = h.stageFile.mock.calls[0]![0] as any;
    expect(input.documents[0].customerKey).toBe("Acme Foods");
    expect(JSON.stringify(input.documents)).toContain(dash);
    expect(input.issues.some((i: any) => i.code === STAGE_ISSUE_CODES.FILE_ENCODING)).toBe(false);
    expect(input.issues.filter((i: any) => i.code === "STRAY_BYTE_REPAIRED")).toEqual([
      expect.objectContaining({ severity: "WARNING", physicalLine: 2 }),
    ]);
  });

  it("any other stray byte in a UTF-8 multibyte file refuses, naming the line", async () => {
    const h = harness(withByte(0xe9));
    expect((await h.run()).failedFiles).toBe(1);
    const calls = h.stageFile.mock.calls.map((c) => c[0] as any);
    expect(calls[0].documents).toEqual([]);
    expect(calls[0].issues[0]).toMatchObject({
      code: STAGE_ISSUE_CODES.FILE_REFUSED,
      physicalLine: 2,
    });
  });
});
