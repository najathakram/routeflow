/**
 * W-1757 (commit 3) - DB-lane proof that a save naming the issue date the row already has is not an edit of it.
 * A sent invoice made from an estimate stores its issue date as the INSTANT it was made (the column default), while
 * the edit page sends the calendar DAY (`2026-12-06`). `sameHeaderValue` compares by instant, so every in-place save
 * of such a row was refused ISSUE_DATE, a date nobody changed. `editedIssueDate` compares the sent day with the
 * stored row's own UTC day and passes no date when they match; a real date change still refuses.
 * Collected only by `jest.db.config.js`. Every tenant is a throwaway `qa-w1757-...` slug; literal dates, no clock.
 */
jest.mock("./invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({
    getOrGenerate: jest.fn().mockResolvedValue("https://example.com/invoice.pdf"),
  })),
}));
jest.mock("../storage/compress.util", () => ({
  compressDocument: jest.fn(),
}));

import { describeDb } from "../common/testing/db-spec";
import {
  issuedEditDbHarness,
  type IssuedEditDbContext,
  type IssuedEditSeed as S,
} from "./testing/issued-edit-db-harness";

describeDb("an unchanged issue date is not an edit - real Postgres (W-1757)", () => {
  const h = issuedEditDbHarness("w1757", "issued-edit-issue-date.db.spec.ts");
  const { seed, screen, save, refusedUntouched } = h;
  let prisma: IssuedEditDbContext["prisma"];
  beforeAll(() => {
    ({ prisma } = h.ctx);
  });

  const LINES = [{ qty: 2, unitPrice: 12, subtotal: 24 }];
  const storeIssueDate = (s: S, iso: string) =>
    prisma.invoice.update({ where: { id: s.inv.id }, data: { issueDate: new Date(iso) } });
  const issueTime = async (s: S) =>
    (await prisma.invoice.findUnique({ where: { id: s.inv.id } }))!.issueDate!.getTime();

  it("a sent plain invoice stored at 2026-12-06T14:32:10Z saves a tax change with issueDate 2026-12-06", async () => {
    const s = await seed("instant", { lines: LINES });
    await storeIssueDate(s, "2026-12-06T14:32:10.000Z");
    const out: any = await save(s, {
      issueDate: "2026-12-06",
      items: screen(s, { taxRate: 0.035 }),
    });
    expect(out.status).toBe("SENT");
    const after = await prisma.invoice.findUnique({ where: { id: s.inv.id } });
    expect(Number(after!.taxAmount)).toBe(0.84);
    expect(Number(after!.total)).toBe(24.84);
    expect(after!.issueDate!.getTime()).toBe(new Date("2026-12-06T14:32:10.000Z").getTime());
  });

  it("2026-12-07 still refuses ISSUE_DATE (guard)", async () => {
    const s = await seed("moved", { lines: LINES });
    await storeIssueDate(s, "2026-12-06T14:32:10.000Z");
    await refusedUntouched(
      s,
      { issueDate: "2026-12-07", items: screen(s, { taxRate: 0.035 }) },
      { code: "INVOICE_EDIT_REFUSED", reason: "ISSUE_DATE" },
    );
  });

  it("stored 03:00Z under a Chicago tenant with the same UTC day sent passes", async () => {
    const s = await seed("chicago", { lines: LINES });
    await prisma.tenantConfig.create({
      data: { tenantId: s.tenantId, timezone: "America/Chicago" },
    });
    await storeIssueDate(s, "2026-12-06T03:00:00.000Z");
    const out: any = await save(s, {
      issueDate: "2026-12-06",
      items: screen(s, { taxRate: 0.035 }),
    });
    expect(out.status).toBe("SENT");
    expect(await issueTime(s)).toBe(new Date("2026-12-06T03:00:00.000Z").getTime());
  });

  it("the same unchanged-day rule holds for a DRAFT: the stored instant is not rewritten", async () => {
    const s = await seed("draft", { status: "DRAFT", lines: LINES });
    await storeIssueDate(s, "2026-12-06T14:32:10.000Z");
    await save(s, { issueDate: "2026-12-06", items: screen(s, { taxRate: 0.035 }) });
    expect(await issueTime(s)).toBe(new Date("2026-12-06T14:32:10.000Z").getTime());
  });

  it("a stored UTC-midnight stamp is unchanged by the same day (guard)", async () => {
    const s = await seed("stamp", { lines: LINES });
    await storeIssueDate(s, "2026-12-06T00:00:00.000Z");
    await save(s, { issueDate: "2026-12-06", items: screen(s, { taxRate: 0.035 }) });
    expect(await issueTime(s)).toBe(new Date("2026-12-06T00:00:00.000Z").getTime());
  });
});
