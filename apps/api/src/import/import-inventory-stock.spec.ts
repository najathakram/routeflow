import { Test } from "@nestjs/testing";
import { Prisma } from "@prisma/client";
import { ImportService } from "./import.service";
import { PrismaService } from "../prisma/prisma.service";
import { VendorBillsService } from "../vendor-bills/vendor-bills.service";
import { CustomersService } from "../customers/customers.service";
import { createMockPrisma } from "../testing/prisma-mock";
import { NumberingService } from "./numbering.service";
import { ExternalRefService } from "./external-ref.service";
import { ProductsService } from "../products/products.service";
import { AuditService } from "../audit/audit.service";
import { SellingRestrictionsService } from "../selling-restrictions/selling-restrictions.service";
import { wireStockHelper } from "../inventory/testing/stock-helper-mock";

let stock!: ReturnType<typeof wireStockHelper>;

/**
 * B568: the Zoho stock sync (`ImportService.importInventory`), existing-product branch, moves the
 * counter and writes its ADJUSTMENT row in ONE stock transaction, under the Product row lock, from
 * the LOCKED stock (L-301: the guard value is read after the lock, in the tx that writes).
 */
describe("ImportService.importInventory — existing product stock sync is atomic and locked (B568)", () => {
  const D = (v: number | string) => new Prisma.Decimal(v);
  let service: ImportService;
  let prisma: ReturnType<typeof createMockPrisma>;
  let order: string[];
  let tx: {
    $executeRaw: jest.Mock;
    product: { update: jest.Mock };
    stockMovement: { create: jest.Mock };
    auditLog: { create: jest.Mock };
  };
  let txRejection: unknown;
  // SA-927: the locked read is the stock helper's own tenant-scoped read (a $queryRaw), served by this spy
  let lockedRead: jest.Mock;

  const CSV = "Item Name,SKU,Closing Stock\nWidget A,SKU-A,80\n";
  /** The tenant's one product as the prefetch reads it (stock 100 at read time; the locked row says 90). */
  const widgetA = (over: Record<string, unknown> = {}) => ({
    id: "prod-1",
    name: "Widget A",
    sku: "SKU-A",
    barcode: null,
    kind: "STANDARD",
    isActive: true,
    parentProductId: null,
    parent: null,
    unitsPerBox: null,
    unit: "each",
    packLabel: null,
    baseUnitLabel: null,
    currentStock: D(100),
    ...over,
  });
  /** Typed loosely so the same test runs (and goes red on behaviour) against master's two-argument import. */
  const run = (opts?: Record<string, unknown>): Promise<any> =>
    (service as any).importInventory(Buffer.from(CSV), "user-1", opts);

  beforeEach(async () => {
    prisma = createMockPrisma();
    stock = wireStockHelper(prisma, { ample: true });
    order = [];
    txRejection = undefined;
    tx = {
      // W-1504 PR2: the stock.adjusted row is written through the same tx
      auditLog: { create: jest.fn().mockResolvedValue({}) },
      $executeRaw: jest.fn(async () => {
        order.push("lock");
        return 0;
      }),
      product: {
        update: jest.fn(async () => {
          order.push("update");
          return { currentStock: D(80) };
        }),
      },
      stockMovement: {
        create: jest.fn(async () => {
          order.push("movement");
          return { id: "mv-1" };
        }),
      },
    };
    // the LOCKED read: another writer committed a sale of 10 after the pre-read saw 100
    lockedRead = jest.fn(async () => {
      order.push("read");
      return [{ id: "prod-1", currentStock: D(90), averageCost: D("2.5") }];
    });
    stock.setState(lockedRead);
    (prisma as any).tenantTransaction = jest.fn(async (fn: any) => {
      try {
        return await fn(stock.wrapTx(tx));
      } catch (e) {
        txRejection = e;
        throw e;
      }
    });
    // the pre-tx read only resolves the id; its stock value (100) is stale on purpose. B1562 PR-1: the row resolves
    // through one prefetch (findMany) and the shared resolver; findFirst stays for the pre-resolver read.
    prisma.product.findFirst.mockResolvedValue({ id: "prod-1", currentStock: 100 });
    prisma.product.findMany.mockResolvedValue([widgetA()]);

    const mod = await Test.createTestingModule({
      providers: [
        ImportService,
        { provide: PrismaService, useValue: prisma },
        { provide: VendorBillsService, useValue: { create: jest.fn(), receive: jest.fn() } },
        {
          provide: CustomersService,
          useValue: {
            assertCustomerCapNotExceeded: jest.fn().mockResolvedValue(undefined),
            maybeStartCustomerGrace: jest.fn().mockResolvedValue(undefined),
          },
        },
        { provide: NumberingService, useValue: { reserveNext: jest.fn() } },
        {
          provide: ExternalRefService,
          useValue: { findLocalId: jest.fn().mockResolvedValue(null), record: jest.fn() },
        },
        { provide: ProductsService, useValue: { create: jest.fn(), update: jest.fn() } },
        { provide: AuditService, useValue: { log: jest.fn().mockResolvedValue(undefined) } },
        {
          provide: SellingRestrictionsService,
          useValue: {
            checkLinesSellable: jest.fn().mockResolvedValue({ outcome: "ALLOW", reasons: [] }),
          },
        },
      ],
    }).compile();
    service = mod.get(ImportService);
  });

  it("U1: the counter update and the ADJUSTMENT both go through the tx, never the ambient client, on the stock tx budget", async () => {
    const res = await service.importInventory(Buffer.from(CSV), "user-1");

    expect(res).toMatchObject({ updated: 1, created: 0, skipped: 0 });
    expect(tx.product.update).toHaveBeenCalledTimes(1);
    expect(tx.stockMovement.create).toHaveBeenCalledTimes(1);
    expect(prisma.product.update).not.toHaveBeenCalled();
    expect(prisma.stockMovement.create).not.toHaveBeenCalled();
    expect((prisma as any).tenantTransaction).toHaveBeenCalledWith(
      expect.any(Function),
      expect.objectContaining({ timeout: 15_000 }),
    );
  });

  it("U1b: a movement rejection propagates out of the tx callback that already ran the update, and the row is booked skipped", async () => {
    tx.stockMovement.create.mockRejectedValueOnce(new Error("movement boom"));

    const res = await service.importInventory(Buffer.from(CSV), "user-1");

    // SA-927: the helper inserts the rows before it writes the counter, so the rejected movement leaves
    // no counter write behind at all
    expect(tx.product.update).not.toHaveBeenCalled();
    expect(txRejection).toEqual(expect.objectContaining({ message: "movement boom" }));
    expect(res.updated).toBe(0);
    expect(res.skipped).toBe(1);
    expect(res.errors).toEqual(["Widget A: import failed"]); // pushRowError redacts the cause
  });

  it("U1c: after a rolled-back failure a re-import of the same CSV writes the ADJUSTMENT", async () => {
    tx.stockMovement.create.mockRejectedValueOnce(new Error("movement boom"));
    await service.importInventory(Buffer.from(CSV), "user-1");
    expect(tx.stockMovement.create).toHaveBeenCalledTimes(1);

    const res = await service.importInventory(Buffer.from(CSV), "user-1");

    expect(res.updated).toBe(1);
    expect(tx.stockMovement.create).toHaveBeenCalledTimes(2);
    const data = tx.stockMovement.create.mock.calls[1][0].data;
    expect(data.type).toBe("ADJUSTMENT");
    expect(Number(data.quantity)).toBe(-10);
  });

  it("U2: the call order is lock, then the locked read, then the movement, then the counter write (SA-927: rows first)", async () => {
    await service.importInventory(Buffer.from(CSV), "user-1");

    // lockProductsForStock issues several $executeRaw statements; collapse the run
    const collapsed = order.filter((e, i) => i === 0 || e !== order[i - 1]);
    expect(collapsed).toEqual(["lock", "read", "movement", "update"]);
  });

  it("U3: the delta is the CSV closing minus the LOCKED stock (pre-read 100, locked 90, closing 80 -> -10, not -20)", async () => {
    await service.importInventory(Buffer.from(CSV), "user-1");

    const upd = tx.product.update.mock.calls[0][0];
    expect(upd.where).toEqual({ id: "prod-1" });
    expect(Number(upd.data.currentStock)).toBe(80); // locked 90 + delta -10, written absolute
    const mv = tx.stockMovement.create.mock.calls[0][0].data;
    expect(Number(mv.quantity)).toBe(-10);
    expect(mv.type).toBe("ADJUSTMENT");
    expect(mv.notes).toBe("Zoho stock sync");
    expect(mv.performedById).toBe("user-1");
  });

  it("U4: stockAfter is the locked counter plus the delta; avgCostAfter is the locked average", async () => {
    await service.importInventory(Buffer.from(CSV), "user-1");

    const mv = tx.stockMovement.create.mock.calls[0][0].data;
    expect(Number(mv.stockAfter)).toBe(80);
    expect(Number(mv.avgCostAfter)).toBe(2.5);
  });

  it("R-1127: a SKU that matches nothing never falls through to a name hit with another SKU", async () => {
    const res = await service.importInventory(
      Buffer.from("Item Name,SKU,Closing Stock\nWidget A,SKU-B,80\n"),
      "user-1",
    );

    expect(lockedRead).not.toHaveBeenCalled();
    expect(tx.product.update).not.toHaveBeenCalled();
    expect(tx.stockMovement.create).not.toHaveBeenCalled();
    expect(res.updated).toBe(0);
    expect(res.skipped).toBe(1);
    expect(res.unmatched).toEqual([
      expect.objectContaining({
        reason: "SKU SKU-B not found; name matches a product with SKU SKU-A",
      }),
    ]);
  });

  it("R-914 (2): a barcode hit whose product carries another SKU is a miss: nothing is written", async () => {
    prisma.product.findMany.mockResolvedValue([widgetA({ barcode: "BC-A" })]);
    const res = await service.importInventory(
      Buffer.from("Item Name,SKU,Barcode,Closing Stock\nOther Widget,SKU-B,BC-A,80\n"),
      "user-1",
    );

    expect(lockedRead).not.toHaveBeenCalled();
    expect(tx.product.update).not.toHaveBeenCalled();
    expect(tx.stockMovement.create).not.toHaveBeenCalled();
    expect(res.updated).toBe(0);
    expect(res.skipped).toBe(1);
    expect(res.unmatched).toEqual([
      expect.objectContaining({
        reason: "SKU SKU-B not found; barcode BC-A matches a product with SKU SKU-A",
      }),
    ]);
  });

  it("R-914 (2): a barcode hit on a product with no SKU still writes (guard)", async () => {
    prisma.product.findMany.mockResolvedValue([widgetA({ barcode: "BC-A", sku: null })]);
    const res = await service.importInventory(
      Buffer.from("Item Name,SKU,Barcode,Closing Stock\nWidget A,SKU-B,BC-A,80\n"),
      "user-1",
    );

    expect(res.updated).toBe(1);
    expect(res.unmatched).toEqual([]);
  });

  it("R-1127: the name still matches when the product has no SKU", async () => {
    prisma.product.findMany.mockResolvedValue([widgetA({ sku: null })]);
    const res = await service.importInventory(
      Buffer.from("Item Name,SKU,Closing Stock\nWidget A,SKU-B,80\n"),
      "user-1",
    );

    expect(res.updated).toBe(1);
    expect(res.unmatched).toEqual([]);
  });

  it("U5: a closing stock equal to the locked stock writes nothing", async () => {
    lockedRead.mockImplementationOnce(async () => {
      order.push("read");
      return [{ id: "prod-1", currentStock: D(80), averageCost: D("2.5") }];
    });

    const res = await service.importInventory(Buffer.from(CSV), "user-1");

    expect(lockedRead).toHaveBeenCalledTimes(1); // the locked read did run
    expect(tx.product.update).not.toHaveBeenCalled();
    expect(tx.stockMovement.create).not.toHaveBeenCalled();
    expect(prisma.product.update).not.toHaveBeenCalled();
    expect(res.updated).toBe(1);
    expect(res.skipped).toBe(0);
  });

  it("dryRun: writes nothing and returns the plan the commit then runs", async () => {
    const preview = await run({ dryRun: true });

    expect((prisma as any).tenantTransaction).not.toHaveBeenCalled();
    expect(tx.stockMovement.create).not.toHaveBeenCalled();
    expect(preview.dryRun).toBe(true);
    expect(preview.importId).toBeNull();
    expect(preview.rows).toEqual([
      expect.objectContaining({
        row: 2,
        status: "set",
        productId: "prod-1",
        kind: "STANDARD",
        factor: 1,
        fromPieces: 100,
        toPieces: 80,
        cases: null,
        drift: null,
      }),
    ]);

    const commit = await run();

    expect(commit.rows[0]).toEqual(
      expect.objectContaining({ row: 2, status: "set", productId: "prod-1", toPieces: 80 }),
    );
    expect(tx.stockMovement.create.mock.calls[0][0].data.reference).toBe(
      `stock-import:${commit.importId}`,
    );
  });

  it("U6 preview, sale, commit: the delta is closing - locked, and the drift is reported", async () => {
    const preview = await run({ dryRun: true });
    const r = preview.rows[0];
    // a sale of 10 commits between the preview (100) and the commit (the locked row reads 90)

    const commit = await run({
      expect: [
        {
          row: r.row,
          productId: r.productId,
          kind: r.kind,
          factor: r.factor,
          fromPieces: r.fromPieces,
        },
      ],
    });

    expect(Number(tx.stockMovement.create.mock.calls[0][0].data.quantity)).toBe(-10);
    expect(commit.rows[0].fromPieces).toBe(90);
    expect(commit.rows[0].drift).toBe("was 100 at preview, 90 at commit, set to 80");
    expect(commit.updated).toBe(1);
  });

  it("U7 pack changed between preview and commit: the row is refused, nothing written", async () => {
    const preview = await run({ dryRun: true });
    const r = preview.rows[0];
    // the product gets a 24-pack after the preview
    prisma.product.findMany.mockResolvedValue([widgetA({ unitsPerBox: 24 })]);

    const commit = await run({
      expect: [
        {
          row: r.row,
          productId: r.productId,
          kind: r.kind,
          factor: r.factor,
          fromPieces: r.fromPieces,
        },
      ],
    });

    expect(tx.stockMovement.create).not.toHaveBeenCalled();
    expect(tx.product.update).not.toHaveBeenCalled();
    expect(commit.rows[0].status).toBe("refused");
    expect(commit.updated).toBe(0);
    expect(commit.skipped).toBe(1);
  });
});
