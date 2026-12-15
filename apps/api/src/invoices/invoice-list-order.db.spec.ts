import { describeDb } from "../common/testing/db-spec";
import { issuedEditDbHarness } from "./testing/issued-edit-db-harness";

jest.mock("./invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({
    getOrGenerate: jest.fn().mockResolvedValue("https://example.com/invoice.pdf"),
  })),
}));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));

/**
 * W-2143, real Postgres: invoices made on one day share a start-of-day issueDate, so the list must order them by when they were made, not by their random uuid. Throwaway `qa-w2143-*` tenant, dummy data.
 */
describeDb("W-2143: same-day invoices list newest made first - real Postgres", () => {
  const h = issuedEditDbHarness("w2143", "invoice-list-order.db.spec.ts");

  it("same-day invoices of mixed numbering styles list newest made first", async () => {
    const { prisma } = h.ctx;
    const s = await h.seed("o1", { status: "SENT" });
    const day = new Date("2026-12-10T00:00:00.000Z");
    // In the order they were made. The numbers mix two styles and cross 9999 / 10000, so text order is wrong on purpose;
    // the uuids run the opposite way to creation, so an id tiebreak is wrong too.
    const made = ["INV-2026-0050", "INV-0073", "INV-2026-0051", "INV-9999", "INV-10000"];
    for (const [i, n] of made.entries()) {
      await prisma.invoice.create({
        data: {
          id: `00000000-0000-4000-8000-00000000000${made.length - i}`,
          tenantId: s.tenantId,
          customerId: s.customerId,
          invoiceNumber: n,
          status: "SENT",
          issueDate: day,
          createdAt: new Date(Date.UTC(2026, 11, 10, 8, i)),
          subtotal: 10,
          total: 10,
        },
      });
    }
    const list = async (q: Record<string, string>) =>
      (
        (await h.run(s.tenantId, () =>
          h.ctx.invoicesService.findAll(
            q as never,
            {
              sub: "u",
              role: "TENANT_ADMIN",
              tenantId: s.tenantId,
            } as never,
          ),
        )) as { data: Array<{ invoiceNumber: string }> }
      ).data
        .map((r) => r.invoiceNumber)
        .filter((n) => made.includes(n));
    const newestFirst = [...made].reverse();
    expect(await list({})).toEqual(newestFirst);
    expect(await list({ sortBy: "issueDate", sortOrder: "desc" })).toEqual(newestFirst);
    expect(await list({ sortBy: "issueDate", sortOrder: "asc" })).toEqual(made);
  });
});
