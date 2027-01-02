/** W-4004: the invoice's answer names the lines whose discount a new price or count can end, real Postgres. */
jest.mock("../invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({
    getOrGenerate: jest.fn().mockResolvedValue("https://example.com/invoice.pdf"),
  })),
}));
jest.mock("../../storage/compress.util", () => ({ compressDocument: jest.fn() }));
jest.mock("../../notifications/notifications.service", () => ({
  NotificationsService: jest.fn().mockImplementation(() => ({})),
}));
import { describeDb } from "../../common/testing/db-spec";
import {
  lineDiscountWorlds,
  type Line,
  type State,
  type World,
} from "../../../test/line-discount-worlds";

const T = 90_000;
const PLAIN: Line = { qty: 10, price: 5, less: 0 };
/** 10 Cases of 12 at 5.00. */
const CASES: Line = {
  qty: 120,
  price: 5,
  less: 0,
  line: { boxes: 10, pieces: 0, unitsPerBox: 12 },
  product: { unitsPerBox: 12 },
};
type Behind = "a void bill" | "no void bill" | "only on the invoice";
interface Row {
  kind: "plain" | "Case";
  behind: Behind;
  /** Lines given away in full, and all lines. */
  given: number;
  of: number;
  off: number;
  change: Record<string, { unitPrice?: number; qty?: number; discount?: number }>;
  total: number;
  state?: State;
  tax?: string;
  header?: { discount?: number };
}

describeDb("W-4004: which lines of a sale's invoice can lose their discount, real Postgres", () => {
  let all: Awaited<ReturnType<typeof lineDiscountWorlds>>;
  beforeAll(async () => {
    all = await lineDiscountWorlds();
  }, T);
  afterAll(async () => all?.close(), T);

  const voidBehind = async (w: World) => {
    const { items, payments: _p, id: _id, ...head } = (await w.inv()) as any;
    (void _p, _id);
    const rows = items.map(({ id: _row, invoiceId: _i, ...row }: any) => (void _row, _i, row));
    const gone = { ...head, invoiceNumber: `${head.invoiceNumber}-V`, status: "VOID" };
    await w.p.invoice.create({ data: { ...gone, items: { create: rows } } });
  };
  const start = async ({ kind, behind, given, of, off, state = "SENT", tax }: Row) => {
    const line = kind === "Case" ? CASES : PLAIN;
    const w = await all.world(state, { lines: Array(of).fill(line), off, taxRate: tax });
    const own = { tenantId: w.tenantId };
    if (kind === "Case") {
      const unitLabel = "Case";
      for (const { id: productId } of w.products)
        await w.p.productUnit.create({
          data: { ...own, productId, label: unitLabel, factorToBase: 12, price: "5.00" },
        });
      await w.p.orderItem.updateMany({ where: own, data: { unitLabel } });
      await w.p.invoiceItem.updateMany({ where: { invoice: own }, data: { unitLabel } });
    }
    if (behind === "a void bill") await voidBehind(w);
    for (const name of ["A", "B", "C"].slice(0, given)) await w.save({ [name]: { discount: 50 } });
    if (behind === "only on the invoice")
      await w.p.orderItem.updateMany({ where: own, data: { subtotal: 50, lineDiscount: null } });
    return w;
  };
  const read = async (w: World) => {
    const { id } = await w.inv();
    return w.run(() => all.h.invoicesService.findOne(id, w.users.TENANT_ADMIN));
  };
  const total = async (w: World) => Number((await w.inv()).total);

  const three = { behind: "a void bill", given: 3, of: 3, off: 50 } as const;
  const cheap = { A: { unitPrice: 6 } };
  const rows: Row[] = (["Case", "plain"] as const).flatMap((kind): Row[] => [
    { kind, ...three, change: cheap, total: 10 },
    { kind, ...three, change: { A: { unitPrice: 9 } }, total: 40 },
    { kind, ...three, change: { A: { qty: 12 } }, total: 10 },
    { kind, ...three, given: 2, of: 2, off: 10, change: cheap, total: 50 },
    { kind, ...three, given: 2, change: { A: { unitPrice: 4 } }, total: 40 },
    { kind, ...three, state: "UNDELIVERED", change: cheap, total: 10 },
    { kind, ...three, change: cheap, header: { discount: 30 }, total: 30 },
    { kind, ...three, tax: "8", change: cheap, total: 10.8 },
    { kind, ...three, change: { A: { unitPrice: 6 }, B: { discount: 45 } }, total: 0 },
    { kind, ...three, change: { A: { unitPrice: 12 } }, total: 20 },
    { kind, ...three, behind: "no void bill", change: cheap, total: 0 },
  ]);
  // the first line has taken its discount back beside the 50.00 off, so its bill takes nothing off: only the others can lose theirs
  const second = { B: { unitPrice: 6 } };
  rows.push({ kind: "plain", ...three, behind: "only on the invoice", change: second, total: 10 });

  it.each(rows)(
    "$kind lines, $behind, $given of $of given away, $off off, $state $tax $change: $total",
    async (row) => {
      const w = await start(row);
      const answer: any = await read(w);
      await w.save(row.change, row.header);
      const saved = await total(w);
      expect(saved).toBe(row.total);
      await w.save();
      expect(await total(w)).toBe(saved);
      const ends = answer.items.filter((r: any) => answer.discountEnds?.includes(r.id));
      const due = { "a void bill": row.given, "no void bill": 0, "only on the invoice": 2 };
      expect(ends).toHaveLength(due[row.behind]);
    },
    T,
  );

  it("no line discount: none; a customer's answer doesn't have it", async () => {
    const w = await all.world("SENT", { lines: [PLAIN] });
    expect(((await read(w)) as any).discountEnds).toEqual([]);
    const { id } = await w.inv();
    const theirs = await w.run(() => all.h.invoicesService.findOne(id, w.users.CUSTOMER));
    expect(theirs).not.toHaveProperty("discountEnds");
  }, 90_000);
});
