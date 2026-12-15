import { describeDb } from "../common/testing/db-spec";
import { issuedEditDbHarness } from "./testing/issued-edit-db-harness";

jest.mock("./invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({
    getOrGenerate: jest.fn().mockResolvedValue("https://example.com/invoice.pdf"),
  })),
}));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));

/**
 * W-2143, real Postgres: invoices made on one day share a start-of-day issueDate, so the list must order them by
 * invoice number, not by their random uuid. Throwaway `qa-w2143-*` tenant, dummy data.
 */
describeDb("W-2143: same-day invoices list in number order - real Postgres", () => {
  const h = issuedEditDbHarness("w2143", "invoice-list-order.db.spec.ts");

  it("default, issueDate and invoiceNumber sorts all follow the number within one day", async () => {
    const { prisma } = h.ctx;
    const s = await h.seed("o1", { status: "SENT" });
    const day = new Date("2026-12-10T00:00:00.000Z");
    // Number 1..5, but uuid order is the reverse of number order, so an id tiebreak would list them 5..1 ascending.
    const nums = ["0001", "0002", "0003", "0004", "0005"];
    for (const [i, n] of nums.entries()) {
      await prisma.invoice.create({
        data: {
          id: `00000000-0000-4000-8000-00000000000${nums.length - i}`,
          tenantId: s.tenantId,
          customerId: s.customerId,
          invoiceNumber: `INV-2026-${n}`,
          status: "SENT",
          issueDate: day,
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
        .filter((n) => n.startsWith("INV-2026-"));
    const desc = [...nums].reverse().map((n) => `INV-2026-${n}`);
    const asc = nums.map((n) => `INV-2026-${n}`);
    expect(await list({})).toEqual(desc);
    expect(await list({ sortBy: "issueDate", sortOrder: "desc" })).toEqual(desc);
    expect(await list({ sortBy: "issueDate", sortOrder: "asc" })).toEqual(asc);
    expect(await list({ sortBy: "invoiceNumber", sortOrder: "asc" })).toEqual(asc);
  });
});
