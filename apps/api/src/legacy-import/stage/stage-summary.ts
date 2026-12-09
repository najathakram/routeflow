import { roundMoney } from "@routeflow/pricing";
import type { PrismaService } from "../../prisma/prisma.service";
import type { FileSummary } from "./stage-types";

/**
 * One row per file of the batch (SA-1295 T18/many-year-files): the years its documents are dated in, how many documents
 * were stored from it, and the sum of their own line totals. Per file, never one aggregate: a batch of several year files
 * must show each year's count and total so the owner can check them against the report they exported.
 * Reads only the batch's rows through the tenant-scoped client; the grouping is two small `groupBy`s, never a row scan.
 */
export async function summarizeBatchFiles(
  db: PrismaService,
  batchId: string,
): Promise<FileSummary[]> {
  const t = db.forTenant();
  const [files, perDate, merged] = await Promise.all([
    t.legacyImportFile.findMany({
      where: { batchId },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      select: { id: true, fileName: true, parseStatus: true, rowCount: true },
    }),
    t.legacySalesDocument.groupBy({
      by: ["fileId", "docDate"],
      where: { batchId },
      _count: { _all: true },
      _sum: { linesTotal: true },
    }),
    // documents of another batch's row that carry this batch's lines (PR-9): they count in the batch's own first file
    t.legacySalesDocument.groupBy({
      by: ["docDate"],
      where: { batchId: { not: batchId }, lines: { some: { batchId } } },
      _count: { _all: true },
      _sum: { linesTotal: true },
    }),
  ]);
  const byFile = new Map<string, { years: Set<number>; documents: number; cents: number }>();
  const home = files[0]?.id;
  const groups = [...perDate, ...(home ? merged.map((g) => ({ ...g, fileId: home })) : [])];
  for (const g of groups) {
    const acc = byFile.get(g.fileId) ?? { years: new Set<number>(), documents: 0, cents: 0 };
    acc.years.add(g.docDate.getUTCFullYear());
    acc.documents += g._count._all;
    acc.cents += Math.round(roundMoney(Number(g._sum.linesTotal ?? 0)) * 100);
    byFile.set(g.fileId, acc);
  }
  return files.map((f) => {
    const acc = byFile.get(f.id);
    return {
      fileId: f.id,
      fileName: f.fileName,
      parseStatus: f.parseStatus,
      years: acc ? [...acc.years].sort((a, b) => a - b) : [],
      documents: acc?.documents ?? 0,
      total: roundMoney((acc?.cents ?? 0) / 100),
      recordCount: f.rowCount,
    };
  });
}
