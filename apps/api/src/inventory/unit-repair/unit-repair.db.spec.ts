/**
 * W-2135 PR 4 — the unit-repair runner (cost only), against real Postgres, on throwaway test tenants.
 *
 * World: a boxed AVCO product (5 pieces per box, box price 50) whose bill lines were booked at the BOX cost as if it were
 * the piece cost. Per piece the truth is 7.25 (or 8.25 in the hand-set rows); the booked average is far higher.
 * Under test:
 * - 1: the dry run plans the corrected per-piece average; the apply appends one input and the app's replay, gap 0;
 * - 2: a hand-set 41.25 on a 5-per-box product with a real piece cost of 8.25 is listed as a box price, written only
 *   with the confirmation, and ends at 8.25 per piece;
 * - 3: a hand-set cost that is not close is kept;
 * - 4: invoices, invoice lines and payments are byte-identical after the apply;
 * - 5: a changed product (or tampered plan) refuses and writes nothing;
 * - 6: a second apply writes nothing;
 * - 7: reverse (dry run first) removes exactly the appended rows;
 * - STANDARD and LOW-confidence products are listed, never written.
 *
 * Collected only by `jest.db.config.js`. `requireLocalDatabaseUrl()` refuses any non-local host.
 */
import { randomUUID } from "crypto";
import { MovementType, Prisma } from "@prisma/client";
import { PrismaService } from "../../prisma/prisma.service";
import { TenantContextService } from "../../tenant/tenant-context.service";
import { describeDb, requireLocalDatabaseUrl } from "../../common/testing/db-spec";
import { foldLedger } from "../fold-ledger";
import { planUnitRepair, UnitRepairRefusal, type UnitRepairEntry } from "./unit-repair";
import { runUnitRepairApply, runUnitRepairPlan, runUnitRepairReverse } from "./unit-repair-runner";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);
let seq = 0;
const DAY = 86_400_000;
const T0 = new Date("2026-11-01T00:00:00.000Z").getTime();
const n = (v: Prisma.Decimal | number | string | null | undefined) =>
  v == null ? null : Number(v);

interface Row {
  type: MovementType;
  qty: number;
  unitCost?: number;
  reference?: string;
  notes?: string;
}
const PACK_PIN = (cost: number, upb = 5): Row => ({
  type: MovementType.COST_BASIS,
  qty: 0,
  unitCost: cost,
  notes: `Units per box set to ${upb}`,
});
const COUNT: Row = { type: MovementType.ADJUSTMENT, qty: 20 };
const bill = (qty: number, cost: number): Row => ({
  type: MovementType.PURCHASE,
  qty,
  unitCost: cost,
  reference: "BILL-1",
});
const HAND = (cost: number): Row => ({
  type: MovementType.COST_BASIS,
  qty: 0,
  unitCost: cost,
  notes: "Set cost",
});
const SALE = (qty: number): Row => ({ type: MovementType.SALE, qty: -qty });

describeDb("W-2135 unit-repair runner, real Postgres", () => {
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  const tenants: string[] = [];

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
  });

  afterAll(async () => {
    for (const tenantId of tenants) {
      const where = { where: { tenantId } };
      // eslint-disable-next-line no-await-in-loop
      await prisma.auditLog.deleteMany(where).catch(() => undefined);
      await prisma.invoicePayment
        .deleteMany({ where: { invoice: { tenantId } } })
        .catch(() => undefined);
      await prisma.invoiceItem
        .deleteMany({ where: { invoice: { tenantId } } })
        .catch(() => undefined);
      await prisma.invoice.deleteMany(where).catch(() => undefined);
      await prisma.stockMovement.deleteMany(where).catch(() => undefined);
      await prisma.product.deleteMany(where).catch(() => undefined);
      await prisma.customer.deleteMany(where).catch(() => undefined);
      await prisma.user.deleteMany(where).catch(() => undefined);
      await prisma.tenant.delete({ where: { id: tenantId } }).catch(() => undefined);
    }
    await prisma?.$disconnect();
  });

  interface World {
    tenantId: string;
    productId: string;
    customerId: string;
  }

  /** A tenant with ONE boxed product whose ledger is `rows` (a day apart) and whose counter and average are as given. */
  async function seed(
    label: string,
    rows: Row[],
    o: { avg: number; method?: "AVCO" | "STANDARD"; price?: number; upb?: number },
  ): Promise<World> {
    seq += 1;
    const slug = assertTestTenant(`qa-unitrepair-${RUN}-${seq}-${label}`, "unit-repair.db.spec.ts");
    const tenant = await prisma.tenant.create({ data: { slug, name: `UR ${slug}` } });
    tenants.push(tenant.id);
    const user = await prisma.user.create({
      data: {
        email: `${slug}@example.invalid`,
        username: slug,
        role: "CUSTOMER",
        tenantId: tenant.id,
      },
    });
    const customer = await prisma.customer.create({
      data: {
        userId: user.id,
        businessName: `UR ${label}`,
        contactName: "QA",
        tenantId: tenant.id,
      },
    });
    const product = await prisma.product.create({
      data: {
        name: `Boxed ${slug}`,
        unit: "box",
        unitsPerBox: o.upb ?? 5,
        pricePerUnit: o.price ?? 50,
        currentStock: rows.reduce((s, r) => s + r.qty, 0),
        averageCost: o.avg,
        costingMethod: o.method ?? "AVCO",
        tenantId: tenant.id,
      },
    });
    for (const [i, r] of rows.entries()) {
      const at = new Date(T0 + i * DAY);
      // eslint-disable-next-line no-await-in-loop
      await prisma.stockMovement.create({
        data: {
          tenantId: tenant.id,
          productId: product.id,
          type: r.type,
          quantity: r.qty,
          unitCost: r.unitCost ?? null,
          reference: r.reference ?? null,
          notes: r.notes ?? null,
          effectiveAt: at,
          createdAt: at,
        },
      });
    }
    return { tenantId: tenant.id, productId: product.id, customerId: customer.id };
  }

  const product = (w: World) => prisma.product.findUniqueOrThrow({ where: { id: w.productId } });
  const rowsOf = (w: World) =>
    prisma.stockMovement.findMany({
      where: { productId: w.productId },
      orderBy: [{ effectiveAt: "asc" }, { createdAt: "asc" }, { id: "asc" }],
    });
  const gap = async (w: World) =>
    n((await product(w)).currentStock)! -
    (await rowsOf(w)).reduce((s, r) => s + Number(r.quantity), 0);
  const plan = (w: World) => runUnitRepairPlan({ tenantId: w.tenantId });

  /** Booked: 20 pieces at 7.25, then 40 at a BOX cost of 36.25, a sale of 10. Booked average 26.5833; truth 7.25. */
  const boxAsPiece = (label: string) =>
    seed(label, [COUNT, PACK_PIN(7.25), bill(40, 36.25), SALE(10)], { avg: 26.5833 });
  /** Real piece cost 8.25; a person typed the BOX price 41.25 as the cost afterwards. */
  const handSetBox = (label: string, typed = 41.25) =>
    seed(label, [COUNT, PACK_PIN(8.25), bill(40, 41.25), HAND(typed)], { avg: typed });

  it("1: the dry run plans the per-piece average; the apply appends one input and the replay, gap 0 before and after", async () => {
    const w = await boxAsPiece("one");
    expect(await gap(w)).toBe(0);
    const p = await plan(w);
    expect(p.low).toEqual([]);
    expect(p.entries).toHaveLength(1);
    expect(p.entries[0]).toMatchObject({
      productId: w.productId,
      unitsPerBox: 5,
      averageCost: "26.5833",
      newAverageCost: "7.25",
      boxRows: 1,
      handSet: null,
    });
    const before = await rowsOf(w);
    const r = await runUnitRepairApply({
      tenantId: w.tenantId,
      planHash: p.planHash,
      entries: p.entries,
    });
    expect(r.applied).toHaveLength(1);
    expect(n((await product(w)).averageCost)).toBe(7.25);
    expect(await gap(w)).toBe(0);
    const after = await rowsOf(w);
    const added = after.filter((a) => !before.some((b) => b.id === a.id));
    expect(added.map((a) => a.type)).toEqual(["COST_BASIS", "COST_BASIS"]);
    const input = added.find((a) => a.reference === `UNIT-REPAIR:${p.planHash}`)!;
    expect(n(input.unitCost)).toBe(7.25);
    expect(n(input.quantity)).toBe(0);
    expect(added.some((a) => a.reference === `RECOMPUTE:UNIT-REPAIR:${p.planHash}`)).toBe(true);
    // the original rows are untouched
    expect(
      before.every((b) => JSON.stringify(after.find((a) => a.id === b.id)) === JSON.stringify(b)),
    ).toBe(true);
    expect(r.applied[0]).toMatchObject({
      repairId: input.id,
      averageCostBefore: "26.5833",
      averageCostAfter: "7.25",
    });
  }, 120_000);

  it("2: a hand-set 41.25 on a 5-per-box product with a piece cost of 8.25 is listed as a box price and applied only with the confirmation", async () => {
    const w = await handSetBox("two");
    const p = await plan(w);
    expect(p.entries).toHaveLength(1);
    expect(p.entries[0].handSet).toMatchObject({ old: "41.25", perBox: "41.25", perPiece: "8.25" });
    expect(p.entries[0].newAverageCost).toBe("8.25");
    const without = await runUnitRepairApply({
      tenantId: w.tenantId,
      planHash: p.planHash,
      entries: p.entries,
    });
    expect(without).toMatchObject({ applied: [], skippedHandSet: [w.productId] });
    expect(n((await product(w)).averageCost)).toBe(41.25);
    expect((await rowsOf(w)).filter((r) => r.reference?.startsWith("UNIT-REPAIR:"))).toHaveLength(
      0,
    );
    await expect(
      runUnitRepairApply({
        tenantId: w.tenantId,
        planHash: p.planHash,
        entries: p.entries,
        confirmHandSet: ["nope"],
      }),
    ).rejects.toThrow(UnitRepairRefusal);
    const withIt = await runUnitRepairApply({
      tenantId: w.tenantId,
      planHash: p.planHash,
      entries: p.entries,
      confirmHandSet: [w.productId],
    });
    expect(withIt.applied).toHaveLength(1);
    expect(n((await product(w)).averageCost)).toBe(8.25);
    expect(await gap(w)).toBe(0);
  }, 120_000);

  it("3: a hand-set cost that is not close to a box price is kept, nothing is written", async () => {
    const w = await handSetBox("three", 9);
    const p = await plan(w);
    expect(p.entries).toEqual([]);
    expect(p.kept).toEqual([
      expect.objectContaining({ productId: w.productId, value: "9", replayedPieceCost: "8.25" }),
    ]);
    expect(p.skipped).toEqual([{ productId: w.productId, reason: "ALREADY_CORRECT" }]);
    expect(n((await product(w)).averageCost)).toBe(9);
  }, 120_000);

  it("a pack cost-answer pin is kept as hand-set", async () => {
    // W-2159: the pin row's note is not the pack boundary; the repair reads it as the customer's own cost and keeps it.
    const w = await seed(
      "pin",
      [
        COUNT,
        PACK_PIN(8.25),
        bill(40, 41.25),
        {
          type: MovementType.COST_BASIS,
          qty: 0,
          unitCost: 8.25,
          notes: "Cost per box entered at pack of 5",
        },
      ],
      { avg: 8.25 },
    );
    const p = await plan(w);
    expect(p.entries).toEqual([]);
    expect(p.kept).toEqual([expect.objectContaining({ productId: w.productId, value: "8.25" })]);
    expect(n((await product(w)).averageCost)).toBe(8.25);
  }, 120_000);

  it("4: invoices, invoice lines and payments are byte-identical after the apply", async () => {
    const w = await boxAsPiece("four");
    const invoice = await prisma.invoice.create({
      data: {
        tenantId: w.tenantId,
        invoiceNumber: "INV-UR-1",
        customerId: w.customerId,
        status: "SENT",
        subtotal: 100,
        total: 100,
      } as any,
    });
    await prisma.invoiceItem.create({
      data: {
        invoiceId: invoice.id,
        description: "Boxed",
        subtotal: 100,
        productId: w.productId,
        qty: 2,
        unitPrice: 50,
        tenantId: w.tenantId,
      } as any,
    });
    await prisma.invoicePayment.create({
      data: { invoiceId: invoice.id, amount: 40, method: "CASH", tenantId: w.tenantId } as any,
    });
    const snapshot = async () =>
      JSON.stringify(
        await prisma.$queryRaw`
          SELECT * FROM (SELECT 'invoice' AS t, to_jsonb(i) AS r FROM "Invoice" i WHERE i."tenantId" = ${w.tenantId}
          UNION ALL SELECT 'item', to_jsonb(x) FROM "InvoiceItem" x JOIN "Invoice" i ON i.id = x."invoiceId" WHERE i."tenantId" = ${w.tenantId}
          UNION ALL SELECT 'payment', to_jsonb(x) FROM "InvoicePayment" x JOIN "Invoice" i ON i.id = x."invoiceId" WHERE i."tenantId" = ${w.tenantId}
          UNION ALL SELECT 'price', jsonb_build_object('price', "pricePerUnit", 'stock', "currentStock") FROM "Product" WHERE id = ${w.productId}) s
          ORDER BY t, r::text`,
      );
    const before = await snapshot();
    expect(before).toContain("INV-UR-1");
    const p = await plan(w);
    await runUnitRepairApply({ tenantId: w.tenantId, planHash: p.planHash, entries: p.entries });
    expect(n((await product(w)).averageCost)).toBe(7.25);
    expect(await snapshot()).toBe(before);
  }, 120_000);

  it("5: a product that changed since the dry run, or a tampered plan, refuses and writes nothing", async () => {
    const w = await boxAsPiece("five");
    const p = await plan(w);
    const rowsBefore = (await rowsOf(w)).length;
    const tampered: UnitRepairEntry[] = [{ ...p.entries[0], newAverageCost: "1" }];
    await expect(
      runUnitRepairApply({ tenantId: w.tenantId, planHash: p.planHash, entries: tampered }),
    ).rejects.toThrow(/do not match its hash/);
    await prisma.stockMovement.create({
      data: {
        tenantId: w.tenantId,
        productId: w.productId,
        type: MovementType.SALE,
        quantity: -1,
        effectiveAt: new Date(T0 + 30 * DAY),
      },
    });
    await prisma.product.update({ where: { id: w.productId }, data: { currentStock: 49 } });
    await expect(
      runUnitRepairApply({ tenantId: w.tenantId, planHash: p.planHash, entries: p.entries }),
    ).rejects.toThrow(/changed since the dry run/);
    expect((await rowsOf(w)).length).toBe(rowsBefore + 1);
    expect(n((await product(w)).averageCost)).toBe(26.5833);
  }, 120_000);

  it("6: a second apply of the same plan writes nothing", async () => {
    const w = await boxAsPiece("six");
    const p = await plan(w);
    await runUnitRepairApply({ tenantId: w.tenantId, planHash: p.planHash, entries: p.entries });
    const rows = (await rowsOf(w)).length;
    const again = await runUnitRepairApply({
      tenantId: w.tenantId,
      planHash: p.planHash,
      entries: p.entries,
    });
    expect(again).toMatchObject({ applied: [], alreadyApplied: [w.productId] });
    expect((await rowsOf(w)).length).toBe(rows);
    expect(n((await product(w)).averageCost)).toBe(7.25);
    // the replan sees nothing left to repair
    expect((await plan(w)).entries).toEqual([]);
  }, 120_000);

  it("7: reverse (dry run first) appends mirror rows, deletes nothing, and the fold gives the old average", async () => {
    const w = await boxAsPiece("seven");
    const p = await plan(w);
    const r = await runUnitRepairApply({
      tenantId: w.tenantId,
      planHash: p.planHash,
      entries: p.entries,
    });
    const afterApply = await rowsOf(w);
    const args = { tenantId: w.tenantId, planHash: p.planHash, applied: r.applied };
    const dry = await runUnitRepairReverse({ ...args, dryRun: true });
    expect(dry[0]).toMatchObject({ alreadyReversed: false, appendedIds: [] }); // reverseLine: "would append 1 mirror row, ..."
    expect(await rowsOf(w)).toHaveLength(afterApply.length);
    const rev = await runUnitRepairReverse({ ...args, dryRun: false });
    const after = await rowsOf(w);
    // every earlier row is still there, byte for byte; only the mirror input and the replay's correction were added
    expect(
      afterApply.every(
        (b) => JSON.stringify(after.find((a) => a.id === b.id)) === JSON.stringify(b),
      ),
    ).toBe(true);
    const added = after.filter((a) => !afterApply.some((b) => b.id === a.id));
    expect(added.map((a) => a.id).sort()).toEqual([...rev[0].appendedIds].sort());
    expect(rev[0].appendedIds).toHaveLength(2); // reverseLine: "appended 2 row(s)"
    expect(await runUnitRepairReverse({ ...args, dryRun: true })).toMatchObject([
      { alreadyReversed: true }, // reverseLine: "already reversed, nothing to append"
    ]);
    expect(added.map((a) => a.reference).sort()).toEqual(
      [`RECOMPUTE:UNIT-REPAIR:REVERSE:${p.planHash}`, `UNIT-REPAIR:REVERSE:${p.planHash}`].sort(),
    );
    expect(added.every((a) => a.type === "COST_BASIS" && Number(a.quantity) === 0)).toBe(true);
    expect(n((await product(w)).averageCost)).toBe(26.5833);
    expect(await gap(w)).toBe(0);
    // a second reverse writes nothing
    const again = await runUnitRepairReverse({ ...args, dryRun: false });
    expect(again[0]).toMatchObject({ alreadyReversed: true, appendedIds: [] });
    expect(await rowsOf(w)).toHaveLength(after.length);
    // a ledger that moved since the apply refuses the reverse
    const w2 = await boxAsPiece("seven-b");
    const p2 = await plan(w2);
    const r2 = await runUnitRepairApply({
      tenantId: w2.tenantId,
      planHash: p2.planHash,
      entries: p2.entries,
    });
    await prisma.stockMovement.create({
      data: {
        tenantId: w2.tenantId,
        productId: w2.productId,
        type: MovementType.SALE,
        quantity: 0,
        effectiveAt: new Date(),
      },
    });
    await expect(
      runUnitRepairReverse({
        tenantId: w2.tenantId,
        planHash: p2.planHash,
        applied: r2.applied,
        dryRun: false,
      }),
    ).rejects.toThrow(/written after the repair/);
  }, 120_000);

  const unconfirmed = (w: World, detail: string) => [
    expect.objectContaining({
      productId: w.productId,
      reasons: ["HAND_SET_UNCONFIRMED"],
      detail,
    }),
  ];
  const NO_BILL = "no bill after the pack change to check against";

  it("8: no box bill, a Set cost typed at the box price after the pack change is listed and applied only with confirmation", async () => {
    const w = await seed("eight", [COUNT, PACK_PIN(7.5), bill(40, 7.5), HAND(37.5)], { avg: 37.5 });
    const p = await plan(w);
    expect(p.unaffected).toBe(0);
    expect(p.entries).toHaveLength(1);
    expect(p.entries[0]).toMatchObject({
      boxRows: 0,
      newAverageCost: "7.5",
      handSet: { old: "37.5", perBox: "37.5", perPiece: "7.5", replayedPieceCost: "7.5" },
    });
    const args = { tenantId: w.tenantId, planHash: p.planHash, entries: p.entries };
    expect(await runUnitRepairApply(args)).toMatchObject({
      applied: [],
      skippedHandSet: [w.productId],
    });
    expect(n((await product(w)).averageCost)).toBe(37.5);
    await runUnitRepairApply({ ...args, confirmHandSet: [w.productId] });
    expect(n((await product(w)).averageCost)).toBe(7.5);
    expect(await gap(w)).toBe(0);
    expect((await plan(w)).skipped).toEqual([
      { productId: w.productId, reason: "ALREADY_CORRECT" },
    ]);
  }, 120_000);

  it("9: a box-price Set cost before the first box bill is never written without confirmation", async () => {
    const w = await seed("nine", [COUNT, PACK_PIN(7.25), HAND(36.25), bill(40, 36.25), SALE(10)], {
      avg: 36.25,
    });
    const p = await plan(w);
    expect(p.entries).toEqual([]);
    expect(p.low).toEqual(unconfirmed(w, NO_BILL));
    expect(n((await product(w)).averageCost)).toBe(36.25);
  }, 120_000);

  it("10: a box-price Set cost then a later bill, no earlier bill, goes LOW", async () => {
    const w = await seed("ten", [COUNT, PACK_PIN(7.5), HAND(37.5), bill(40, 7.5)], { avg: 17.5 });
    const p = await plan(w);
    expect(p.entries).toEqual([]);
    expect(p.low).toEqual(unconfirmed(w, NO_BILL));
  }, 120_000);

  it("11: the inverse error (bills at piece/upb, correct Set cost) is never written", async () => {
    const w = await seed("eleven", [bill(60, 1.5), HAND(7.5)], { avg: 7.5 });
    const p = await plan(w);
    expect(p.entries).toEqual([]);
    expect(p.low).toEqual(unconfirmed(w, "the selling price does not show a box price"));
  }, 120_000);

  it("12: no selling price goes LOW, and a confirm of that id is refused", async () => {
    const w = await seed("twelve", [COUNT, PACK_PIN(7.5), bill(40, 7.5), HAND(37.5)], {
      avg: 37.5,
      price: 0,
    });
    const p = await plan(w);
    expect(p.entries).toEqual([]);
    expect(p.low).toEqual(unconfirmed(w, "no selling price to check against"));
    await expect(
      runUnitRepairApply({
        tenantId: w.tenantId,
        planHash: p.planHash,
        entries: p.entries,
        confirmHandSet: [w.productId],
      }),
    ).rejects.toThrow(UnitRepairRefusal);
    expect(n((await product(w)).averageCost)).toBe(37.5);
  }, 120_000);

  it("13: a 2-pack box-price Set cost is confirmable (ratio 1, not 2)", async () => {
    const w = await seed("thirteen", [COUNT, PACK_PIN(7.5, 2), bill(40, 7.5), HAND(15), SALE(10)], {
      avg: 15,
      upb: 2,
      price: 18,
    });
    const p = await plan(w);
    expect(p.entries).toHaveLength(1);
    expect(p.entries[0]).toMatchObject({ newAverageCost: "7.5", handSet: { perBox: "15" } });
    await runUnitRepairApply({
      tenantId: w.tenantId,
      planHash: p.planHash,
      entries: p.entries,
      confirmHandSet: [w.productId],
    });
    expect(n((await product(w)).averageCost)).toBe(7.5);
  }, 120_000);

  it("14: a Set cost matching only a pack-pin reference is not read as a box price", async () => {
    const w = await seed("fourteen", [COUNT, PACK_PIN(1.5), HAND(7.5), SALE(5)], {
      avg: 7.5,
      price: 10,
    });
    const p = await plan(w);
    expect(p.entries).toEqual([]);
    expect(p.low).toEqual(unconfirmed(w, NO_BILL));
    expect(n((await product(w)).averageCost)).toBe(7.5);
  }, 120_000);

  it("15: a later genuine Set cost wins; a non-matching Set cost on a clean product is not listed", async () => {
    const a = await seed("fifteen-a", [COUNT, PACK_PIN(7.5), bill(40, 7.5), HAND(37.5), HAND(8)], {
      avg: 8,
    });
    const pa = await plan(a);
    expect(pa.entries).toEqual([]);
    expect(pa.skipped).toEqual([{ productId: a.productId, reason: "ALREADY_CORRECT" }]);
    const b = await seed("fifteen-b", [COUNT, PACK_PIN(7.5), bill(40, 7.5), HAND(9)], { avg: 9 });
    const pb = await plan(b);
    expect(pb).toMatchObject({ entries: [], kept: [], low: [], skipped: [], unaffected: 1 });
  }, 120_000);

  it("16: a high-margin 5-pack (price 100) stays confirmable; a LOW row carries the figures to fix", async () => {
    const w = await seed("sixteen", [COUNT, PACK_PIN(7.5), bill(40, 7.5), HAND(37.5)], {
      avg: 37.5,
      price: 100,
    });
    const p = await plan(w);
    expect(p.low).toEqual([]);
    expect(p.entries[0]).toMatchObject({ newAverageCost: "7.5", handSet: { perBox: "37.5" } });
    const x = await seed("sixteen-b", [COUNT, PACK_PIN(7.25), HAND(36.25), bill(40, 36.25)], {
      avg: 36.25,
      price: 0,
    });
    expect((await plan(x)).low).toEqual([
      expect.objectContaining({
        detail: NO_BILL,
        unitsPerBox: 5,
        typed: "36.25",
        replayedPieceCost: "no bill",
      }),
    ]);
  }, 120_000);

  it("a product carrying another plan's UNIT-REPAIR row refuses before any write", async () => {
    const w = await boxAsPiece("older");
    const p = await plan(w);
    await prisma.stockMovement.create({
      data: {
        tenantId: w.tenantId,
        productId: w.productId,
        type: MovementType.COST_BASIS,
        quantity: 0,
        unitCost: 26.5833,
        reference: "UNIT-REPAIR:someotherplan",
        effectiveAt: new Date(T0 + 40 * DAY),
      },
    });
    const rows = (await rowsOf(w)).length;
    await expect(
      runUnitRepairApply({ tenantId: w.tenantId, planHash: p.planHash, entries: p.entries }),
    ).rejects.toThrow(/another plan/);
    expect((await rowsOf(w)).length).toBe(rows);
  }, 120_000);

  it("guard: voiding the repaired (pre-repair) bill keeps a non-null average (reverse returns null = keep previous)", async () => {
    const w = await boxAsPiece("void");
    const p = await plan(w);
    await runUnitRepairApply({ tenantId: w.tenantId, planHash: p.planHash, entries: p.entries });
    // the void's revert row: the bill's 40 pieces back out at the booked box cost, dated after the repair
    await prisma.stockMovement.create({
      data: {
        tenantId: w.tenantId,
        productId: w.productId,
        type: MovementType.PURCHASE,
        quantity: -40,
        unitCost: 36.25,
        reference: "BILL-1",
        effectiveAt: new Date(Date.now() + 60_000),
      },
    });
    const fold = foldLedger(await rowsOf(w), { isStandard: false, averageCost: null });
    expect(fold.avg).not.toBeNull();
    expect(n(fold.avg)).toBe(7.25);
    expect(n(fold.stock)).toBe(10);
  }, 120_000);

  it("a STANDARD product and a LOW-confidence product are listed, never written", async () => {
    const std = await seed("std", [COUNT, PACK_PIN(7.25), bill(40, 36.25), SALE(10)], {
      avg: 26.5833,
      method: "STANDARD",
    });
    const low = await seed("low", [COUNT, PACK_PIN(7.25), bill(40, 36.25), SALE(10)], { avg: 99 });
    const ps = await tenantCtx.run(std.tenantId, () => planUnitRepair(prisma.forTenant()));
    expect(ps.entries).toEqual([]);
    expect(ps.skipped).toEqual([{ productId: std.productId, reason: "NOT_AVCO" }]);
    const pl = await tenantCtx.run(low.tenantId, () => planUnitRepair(prisma.forTenant()));
    expect(pl.entries).toEqual([]);
    expect(pl.low).toEqual([
      expect.objectContaining({ productId: low.productId, reasons: ["REPLAY_AVG_MISMATCH"] }),
    ]);
  }, 120_000);
});
