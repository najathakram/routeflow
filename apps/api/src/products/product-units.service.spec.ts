import { lockCalls } from "../testing/lock-calls";
import "reflect-metadata";
import { BadRequestException, ConflictException, NotFoundException } from "@nestjs/common";
import { plainToInstance } from "class-transformer";
import { validate } from "class-validator";
import { UserRole } from "@prisma/client";
import { ProductUnitsService } from "./product-units.service";
import { ProductUnitsController } from "./product-units.controller";
import { CreateProductUnitDto, UpdateProductUnitDto } from "./dto/product-unit.dto";
import { REQUIRE_PLAN_FLAG_KEY } from "../billing/require-plan-flag.decorator";
import { ROLES_KEY } from "../auth/decorators/roles.decorator";
import { FEATURE_REGISTRY } from "../billing/feature-registry";

type Row = {
  id: string;
  label: string;
  factorToBase: number;
  parentUnitId?: string | null;
  perParent?: number | null;
};

function build(opts: {
  product?: Record<string, unknown> | null;
  rows?: Row[];
  orderLineHit?: boolean;
  invoiceLineHit?: boolean;
  createError?: unknown;
  noTenant?: boolean;
  mode?: "on" | "off";
  recipeFamilyId?: string | null;
}) {
  // W-930 slice 6: the pack columns too, a stable pack-anchored ladder at 0% (re-materializing it writes nothing).
  const PACK = {
    pricePerUnit: "10",
    priceTier2: "0",
    priceTier3: "0",
    priceTier4: "0",
    priceTier5: "0",
    packAuto: 30,
    orderUnitRef: null,
  };
  const product =
    opts.product === undefined
      ? { unit: "Box", unitsPerBox: 24, trackedCategoryId: null, ...PACK }
      : opts.product && { ...PACK, ...opts.product };
  // One object serves as both `forTenant()` and the transaction client.
  const db = {
    $executeRaw: jest.fn().mockResolvedValue(1),
    // The tenant's unit NAMES: a level is linked to its unit by name so a rename reaches it.
    tenantUnit: {
      findFirst: jest.fn().mockResolvedValue({ id: "tu-1" }),
      createMany: jest.fn().mockResolvedValue({ count: 1 }),
      // Active units of the tenant (SA-810 cap of 200): well under it unless a test says otherwise.
      count: jest.fn().mockResolvedValue(3),
    },
    auditLog: { create: jest.fn().mockResolvedValue({}) },
    product: {
      findFirst: jest.fn().mockResolvedValue(product),
      update: jest.fn().mockResolvedValue({}),
    },
    productTierUnit: { findMany: jest.fn().mockResolvedValue([]) },
    recipe: {
      findFirst: jest
        .fn()
        .mockResolvedValue(opts.recipeFamilyId ? { familyProductId: opts.recipeFamilyId } : null),
    },
    productUnit: {
      findMany: jest.fn().mockResolvedValue(opts.rows ?? []),
      findFirst: jest
        .fn()
        .mockImplementation(
          async ({ where }) => (opts.rows ?? []).find((r) => r.id === where.id) ?? null,
        ),
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      create: jest.fn().mockImplementation(async ({ data }) => {
        if (opts.createError) throw opts.createError;
        return { id: "new", ...data };
      }),
      update: jest.fn().mockImplementation(async ({ where, data }) => ({ id: where.id, ...data })),
      delete: jest.fn().mockResolvedValue({}),
    },
    // The line-size check is ONE raw query over OrderItem and InvoiceItem (through their parent
    // order / invoice), keyed by the same NFC SQL key the rename uses.
    $queryRaw: jest
      .fn()
      .mockResolvedValue(opts.orderLineHit || opts.invoiceLineHit ? [{ hit: 1 }] : []),
  };
  const prisma = {
    getTenantId: jest.fn().mockReturnValue(opts.noTenant ? null : "t1"),
    forTenant: () => db,
    tenantTransaction: jest.fn().mockImplementation(async (fn) => fn(db)),
  };
  const featureConfig = { getEffectiveMode: jest.fn().mockResolvedValue(opts.mode ?? "off") };
  const service = new ProductUnitsService(prisma as never, featureConfig as never);
  return { service, db, tx: db, prisma };
}

const caseRow: Row = { id: "u-case", label: "Case", factorToBase: 288 };

describe("ProductUnitsService price guard (row 749)", () => {
  const variantProduct = {
    unit: "Box",
    unitsPerBox: 24,
    trackedCategoryId: null,
    parentProductId: "fam1",
    kind: "VARIANT",
  };

  it("mode off: a variant's Case price is written on create and on update (SA-1041)", async () => {
    const c = build({ product: variantProduct, mode: "off" });
    await c.service.create("p1", { label: "Case", factorToBase: 288, price: 480 });
    expect(c.tx.productUnit.create).toHaveBeenCalled();
    const u = build({ product: variantProduct, rows: [caseRow], mode: "off" });
    await u.service.update("p1", "u-case", { price: 9 });
    expect(u.tx.productUnit.update).toHaveBeenCalled();
  });

  it("mode on: a variant's factor-288 Case price is written (owner Q1)", async () => {
    const { service, tx } = build({ product: variantProduct, mode: "on" });
    await service.create("p1", { label: "Case", factorToBase: 288, price: 480 });
    expect(tx.productUnit.create).toHaveBeenCalled();
  });

  it("mode on: a variant's factor-1 price is its own too, and is written (SA-1082 A-1 ruling 8)", async () => {
    const { service, tx } = build({ product: variantProduct, mode: "on" });
    await service.create("p1", { label: "Piece", factorToBase: 1, price: 4 });
    expect(tx.productUnit.create).toHaveBeenCalled();
  });

  it("a recipe is refused only with a family link and no override in mode on", async () => {
    const recipe = { ...variantProduct, parentProductId: null, kind: "RECIPE" };
    const one: Row = { id: "u-one", label: "Piece", factorToBase: 1 };
    const linked = build({ product: recipe, rows: [one], mode: "on", recipeFamilyId: "f1" });
    await expect(linked.service.update("p1", "u-one", { price: 9 })).rejects.toThrow(
      ConflictException,
    );
    expect(linked.tx.productUnit.update).not.toHaveBeenCalled();
    const unlinked = build({ product: recipe, rows: [one], mode: "on", recipeFamilyId: null });
    await unlinked.service.update("p1", "u-one", { price: 9 });
    expect(unlinked.tx.productUnit.update).toHaveBeenCalled();
    const off = build({ product: recipe, rows: [one], mode: "off", recipeFamilyId: "f1" });
    await off.service.update("p1", "u-one", { price: 9 });
    expect(off.tx.productUnit.update).toHaveBeenCalled();
  });

  it("R-a8: a family-linked recipe's factor-1 price 409 names the recipe's family, not the recipe (SA-1041 A-2)", async () => {
    const recipe = { ...variantProduct, id: "p1", parentProductId: null, kind: "RECIPE" };
    const one: Row = { id: "u-one", label: "Piece", factorToBase: 1 };
    const linked = build({ product: recipe, rows: [one], mode: "on", recipeFamilyId: "f1" });
    const err = await linked.service.update("p1", "u-one", { price: 9 }).catch((e) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.getResponse()).toMatchObject({ code: "FAMILY_PRICE_AUTHORITY", familyId: "f1" });
  });

  it("a structure-only create on a variant still succeeds", async () => {
    const { service, tx } = build({ product: variantProduct });
    await service.create("p1", { label: "Case", factorToBase: 288 });
    expect(tx.productUnit.create).toHaveBeenCalled();
  });
});

describe("ProductUnitsService.create", () => {
  it("creates a level, storing null for every unset price and the trimmed label", async () => {
    const { service, tx } = build({});
    await service.create("p1", { label: "  Case ", factorToBase: 288, price: 480 });
    expect(tx.productUnit.create).toHaveBeenCalledWith({
      select: expect.objectContaining({ id: true, label: true }),
      data: expect.objectContaining({
        productId: "p1",
        label: "Case",
        factorToBase: 288,
        price: 480,
        priceTier2: null,
        priceTier5: null,
        isDefaultSelling: false,
        sortOrder: 0,
      }),
    });
    expect(tx.productUnit.updateMany).not.toHaveBeenCalled();
  });

  it("404s for a product that is not in the tenant", async () => {
    const { service } = build({ product: null });
    await expect(service.create("nope", { label: "Case", factorToBase: 288 })).rejects.toThrow(
      NotFoundException,
    );
  });

  it("making a level the default clears every other default in the same transaction", async () => {
    const { service, tx, prisma } = build({});
    await service.create("p1", { label: "Case", factorToBase: 288, isDefaultSelling: true });
    expect(prisma.tenantTransaction).toHaveBeenCalledTimes(1);
    expect(tx.productUnit.updateMany).toHaveBeenCalledWith({
      where: { productId: "p1", isDefaultSelling: true },
      data: { isDefaultSelling: false },
    });
  });

  it("rejects the pack's own size (its price lives on the product)", async () => {
    const { service, tx } = build({});
    await expect(service.create("p1", { label: "Carton", factorToBase: 24 })).rejects.toThrow(
      BadRequestException,
    );
    expect(tx.productUnit.create).not.toHaveBeenCalled();
  });

  it("rejects a piece row on a product with no pack size (the piece IS the product)", async () => {
    const { service } = build({
      product: { unit: "Each", unitsPerBox: null, trackedCategoryId: null },
    });
    await expect(service.create("p1", { label: "Piece", factorToBase: 1 })).rejects.toThrow(
      BadRequestException,
    );
  });

  it("factor 1 is always named Piece (canonical casing); the name Piece is always factor 1", async () => {
    const { service, tx } = build({});
    await service.create("p1", { label: "piece", factorToBase: 1, price: 2 });
    expect(tx.productUnit.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ label: "Piece", factorToBase: 1 }),
      }),
    );
    await expect(service.create("p1", { label: "each one", factorToBase: 1 })).rejects.toThrow(
      BadRequestException,
    );
    await expect(service.create("p1", { label: "piece", factorToBase: 6 })).rejects.toThrow(
      BadRequestException,
    );
  });

  it("PATCHing a factor-1 row's name, or a row to factor 1 without naming it Piece, is a 400 (never a silent rename)", async () => {
    const pieceRow: Row = { id: "u-piece", label: "Piece", factorToBase: 1 };
    const a = build({ rows: [pieceRow] });
    await expect(a.service.update("p1", "u-piece", { label: "Each" })).rejects.toThrow(
      BadRequestException,
    );
    const b = build({ rows: [caseRow] });
    await expect(b.service.update("p1", "u-case", { factorToBase: 1 })).rejects.toThrow(
      BadRequestException,
    );
  });

  it("rejects a label equal to the pack's name (case-insensitive)", async () => {
    const { service } = build({});
    await expect(service.create("p1", { label: "BOX", factorToBase: 6 })).rejects.toThrow(
      BadRequestException,
    );
  });

  it("rejects a duplicate label or a duplicate factor (409)", async () => {
    const { service } = build({ rows: [caseRow] });
    await expect(service.create("p1", { label: "case", factorToBase: 100 })).rejects.toThrow(
      ConflictException,
    );
    await expect(service.create("p1", { label: "Crate", factorToBase: 288 })).rejects.toThrow(
      ConflictException,
    );
  });

  it("guard (c): a regulated product cannot get a level above its pack, but may get one below", async () => {
    const regulated = { unit: "Box", unitsPerBox: 24, trackedCategoryId: "cat1" };
    const above = build({ product: regulated });
    await expect(above.service.create("p1", { label: "Case", factorToBase: 288 })).rejects.toThrow(
      BadRequestException,
    );
    const below = build({ product: regulated });
    await expect(
      below.service.create("p1", { label: "Piece", factorToBase: 1 }),
    ).resolves.toBeDefined();
  });

  it("factors immutable: refuses a label an existing order/invoice line carries at a different size", async () => {
    const order = build({ orderLineHit: true });
    await expect(order.service.create("p1", { label: "Case", factorToBase: 300 })).rejects.toThrow(
      ConflictException,
    );
    const invoice = build({ invoiceLineHit: true });
    await expect(
      invoice.service.create("p1", { label: "Case", factorToBase: 300 }),
    ).rejects.toThrow(ConflictException);
    // A coded refusal (UNIT_SIZE_IN_USE), never a raw English sentence.
    const coded = await order.service
      .create("p1", { label: "Case", factorToBase: 300 })
      .catch((e) => e);
    expect(coded.getResponse()).toEqual(expect.objectContaining({ code: "UNIT_SIZE_IN_USE" }));
    const q = order.db.$queryRaw.mock.calls[0][0] as { sql: string; values: unknown[] };
    // Through the PARENT order / invoice of this tenant (a top-level item read misses a NULL-tenant line).
    expect(q.sql).toContain('JOIN "Order"');
    expect(q.sql).toContain('JOIN "Invoice"');
    expect(q.sql).toContain("normalize(");
    expect(q.values).toEqual(expect.arrayContaining(["t1", "p1", "case", 300]));
  });

  it("looks lines up by the NFC key: Café at size 12 is checked against lines carrying the NFD spelling", async () => {
    const { service, db } = build({});
    await service.create("p1", { label: "Cafe\u0301", factorToBase: 12 });
    const q = db.$queryRaw.mock.calls[0][0] as { values: unknown[] };
    expect(q.values).toContain("caf\u00e9");
    expect(q.values).not.toContain("Cafe\u0301");
  });
});

describe("ProductUnitsService: levels are linked to the tenant's unit by name (tenantUnitId)", () => {
  it("create links the level to the existing TenantUnit of that name (by nameKey, tenant-scoped)", async () => {
    const { service, db, tx } = build({});
    await service.create("p1", { label: "  Case ", factorToBase: 288 });
    expect(db.tenantUnit.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { tenantId: "t1", nameKey: "case" } }),
    );
    expect(db.tenantUnit.createMany).not.toHaveBeenCalled();
    expect(tx.productUnit.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ label: "Case", tenantUnitId: "tu-1" }),
      }),
    );
  });

  it("create adds the unit name when the tenant has none (skipDuplicates: a racing add cannot abort the tx)", async () => {
    const { service, db, tx } = build({});
    db.tenantUnit.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: "tu-new" });
    await service.create("p1", { label: "Case", factorToBase: 288 });
    expect(db.tenantUnit.createMany).toHaveBeenCalledWith({
      data: [{ tenantId: "t1", name: "Case", nameKey: "case" }],
      skipDuplicates: true,
    });
    expect(tx.productUnit.create.mock.calls[0][0].data.tenantUnitId).toBe("tu-new");
  });

  it("a unit added implicitly by a level write is audited by its creator (tenant_unit.created, in the tx)", async () => {
    const { service, db, prisma } = build({});
    db.tenantUnit.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: "tu-new" });
    await service.create("p1", { label: "Case", factorToBase: 288 }, "user-7");
    expect(db.auditLog.create).toHaveBeenCalledTimes(1);
    expect(db.auditLog.create).toHaveBeenCalledWith({
      data: {
        tenantId: "t1",
        userId: "user-7",
        action: "tenant_unit.created",
        entityType: "TenantUnit",
        entityId: "tu-new",
        meta: { name: "Case", via: "level" },
      },
    });
    expect(prisma.tenantTransaction).toHaveBeenCalledTimes(1);
  });

  it("the skipDuplicates LOSER of a racing add (createMany count 0) writes no audit row", async () => {
    const { service, db } = build({});
    db.tenantUnit.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: "tu-won" });
    db.tenantUnit.createMany.mockResolvedValue({ count: 0 });
    await service.create("p1", { label: "Case", factorToBase: 288 }, "user-7");
    expect(db.auditLog.create).not.toHaveBeenCalled();
  });

  it("linking to an EXISTING unit writes no audit row", async () => {
    const { service, db } = build({});
    await service.create("p1", { label: "Case", factorToBase: 288 }, "user-7");
    expect(db.auditLog.create).not.toHaveBeenCalled();
  });

  it.each([
    ["Piece (factor 1) is never a unit name", "Piece", 1],
    ["a name past 30 characters cannot be a unit name", "x".repeat(31), 288],
    ["a piece synonym cannot be a unit name", "Pcs", 288],
  ])("%s: the level is left unlinked and no unit is created", async (_t, label, factorToBase) => {
    const { service, db, tx } = build({});
    await service.create("p1", { label, factorToBase });
    expect(db.tenantUnit.findFirst).not.toHaveBeenCalled();
    expect(db.tenantUnit.createMany).not.toHaveBeenCalled();
    expect(tx.productUnit.create.mock.calls[0][0].data.tenantUnitId).toBeNull();
  });

  it("an NFD and an NFC spelling of one word look up ONE unit (the NFC nameKey) and create it once", async () => {
    const { service, db } = build({});
    db.tenantUnit.findFirst.mockResolvedValue(null);
    await service.create("p1", { label: "Cafe\u0301", factorToBase: 6 });
    expect(db.tenantUnit.findFirst.mock.calls[0][0].where).toEqual({
      tenantId: "t1",
      nameKey: "caf\u00e9",
    });
    expect(db.tenantUnit.createMany.mock.calls[0][0].data).toEqual([
      { tenantId: "t1", name: "Caf\u00e9", nameKey: "caf\u00e9" },
    ]);
  });

  it("a pack named with the NFC spelling refuses a level typed NFD (same word)", async () => {
    const { service } = build({
      product: { unit: "Caf\u00e9", unitsPerBox: 24, trackedCategoryId: null },
    });
    await expect(service.create("p1", { label: "Cafe\u0301", factorToBase: 6 })).rejects.toThrow(
      BadRequestException,
    );
  });

  it("a label edit re-links the level to the NEW name's unit (else a later rename of the old unit would relabel it)", async () => {
    const { service, db, tx } = build({ rows: [caseRow] });
    db.tenantUnit.findFirst.mockResolvedValue({ id: "tu-crate" });
    await service.update("p1", "u-case", { label: "Crate" });
    expect(db.tenantUnit.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { tenantId: "t1", nameKey: "crate" } }),
    );
    expect(tx.productUnit.update.mock.calls[0][0].data.tenantUnitId).toBe("tu-crate");
  });

  it("an edit that sends no label never touches the link", async () => {
    const { service, db, tx } = build({ rows: [caseRow] });
    await service.update("p1", "u-case", { price: 5 });
    expect(db.tenantUnit.findFirst).not.toHaveBeenCalled();
    expect(tx.productUnit.update.mock.calls[0][0].data).not.toHaveProperty("tenantUnitId");
  });
});

describe("SA-810 G6b: a level write at the 200-unit cap skips the list link (never refuses, never adds #201)", () => {
  it("a NEW name at the cap: no unit is added, the level saves unlinked, and the result says unitNotListed", async () => {
    const { service, db, tx } = build({});
    db.tenantUnit.count.mockResolvedValue(200);
    db.tenantUnit.findFirst.mockResolvedValue(null);
    const out = await service.create("p1", { label: "Crate", factorToBase: 48 }, "user-7");
    expect(db.tenantUnit.count).toHaveBeenCalledWith({
      where: { tenantId: "t1", archivedAt: null },
    });
    expect(db.tenantUnit.createMany).not.toHaveBeenCalled();
    expect(db.auditLog.create).not.toHaveBeenCalled();
    expect(tx.productUnit.create).toHaveBeenCalledTimes(1);
    expect(tx.productUnit.create.mock.calls[0][0].data).toMatchObject({
      label: "Crate",
      tenantUnitId: null,
    });
    expect(out).toMatchObject({ label: "Crate", unitNotListed: ["Crate"] });
  });

  it("a grandfathered tenant over the cap (230) skips the add the same way", async () => {
    const { service, db } = build({});
    db.tenantUnit.count.mockResolvedValue(230);
    db.tenantUnit.findFirst.mockResolvedValue(null);
    const out = await service.create("p1", { label: "Crate", factorToBase: 48 });
    expect(db.tenantUnit.createMany).not.toHaveBeenCalled();
    expect(out).toMatchObject({ unitNotListed: ["Crate"] });
  });

  it("an EXISTING name at the cap links normally (guard): no count, no unitNotListed", async () => {
    const { service, db, tx } = build({});
    db.tenantUnit.count.mockResolvedValue(200);
    db.tenantUnit.findFirst.mockResolvedValue({ id: "tu-1", archivedAt: null });
    const out = await service.create("p1", { label: "Case", factorToBase: 288 });
    expect(tx.productUnit.create.mock.calls[0][0].data.tenantUnitId).toBe("tu-1");
    expect(db.tenantUnit.createMany).not.toHaveBeenCalled();
    expect(out).not.toHaveProperty("unitNotListed");
  });

  it("below the cap a new name is added as today, with no unitNotListed", async () => {
    const { service, db } = build({});
    db.tenantUnit.count.mockResolvedValue(199);
    db.tenantUnit.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: "tu-new" });
    const out = await service.create("p1", { label: "Crate", factorToBase: 48 });
    expect(db.tenantUnit.createMany).toHaveBeenCalledTimes(1);
    expect(out).not.toHaveProperty("unitNotListed");
  });

  it("a relabel to a new name at the cap saves unlinked with unitNotListed too", async () => {
    const { service, db, tx } = build({ rows: [caseRow] });
    db.tenantUnit.count.mockResolvedValue(200);
    db.tenantUnit.findFirst.mockResolvedValue(null);
    const out = await service.update("p1", "u-case", { label: "Crate" });
    expect(db.tenantUnit.createMany).not.toHaveBeenCalled();
    expect(tx.productUnit.update.mock.calls[0][0].data.tenantUnitId).toBeNull();
    expect(out).toMatchObject({ unitNotListed: ["Crate"] });
  });
});

describe("ProductUnitsService: an ARCHIVED tenant unit (UNIT_ARCHIVED)", () => {
  const archived = { id: "tu-old", archivedAt: new Date("2026-10-01") };
  const usesIt = (db: ReturnType<typeof build>["db"], used: boolean) =>
    db.productUnit.findFirst.mockImplementation(async ({ where }) => {
      if (where.tenantUnitId === "tu-old") return used ? { id: "pu-1" } : null;
      return where.id === caseRow.id ? caseRow : null;
    });

  it("create refuses a unit archived in Settings when this product does not already use it", async () => {
    const { service, db, tx } = build({});
    db.tenantUnit.findFirst.mockResolvedValue(archived);
    usesIt(db, false);
    const err = await service.create("p1", { label: "Case", factorToBase: 288 }).catch((e) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.getResponse()).toEqual(expect.objectContaining({ code: "UNIT_ARCHIVED" }));
    expect(tx.productUnit.create).not.toHaveBeenCalled();
  });

  it("the check is tenant- and product-scoped (the product's own levels, by tenantUnitId)", async () => {
    const { service, db } = build({});
    db.tenantUnit.findFirst.mockResolvedValue(archived);
    usesIt(db, false);
    await service.create("p1", { label: "Case", factorToBase: 288 }).catch(() => undefined);
    expect(db.productUnit.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { productId: "p1", tenantUnitId: "tu-old" } }),
    );
  });

  it("update refuses a retype onto an archived unit the product does not use", async () => {
    const { service, db, tx } = build({ rows: [caseRow] });
    db.tenantUnit.findFirst.mockResolvedValue(archived);
    usesIt(db, false);
    await expect(service.update("p1", "u-case", { label: "Crate" })).rejects.toMatchObject({
      response: expect.objectContaining({ code: "UNIT_ARCHIVED" }),
    });
    expect(tx.productUnit.update).not.toHaveBeenCalled();
  });

  it("allows an archived unit the product ALREADY uses (the level keeps its meaning)", async () => {
    const { service, db, tx } = build({ rows: [caseRow] });
    db.tenantUnit.findFirst.mockResolvedValue(archived);
    usesIt(db, true);
    await service.update("p1", "u-case", { label: "Crate" });
    expect(tx.productUnit.update.mock.calls[0][0].data.tenantUnitId).toBe("tu-old");
  });

  it("an active unit never triggers the product lookup", async () => {
    const { service, db } = build({});
    db.tenantUnit.findFirst.mockResolvedValue({ id: "tu-1", archivedAt: null });
    await service.create("p1", { label: "Case", factorToBase: 288 });
    expect(db.productUnit.findFirst).not.toHaveBeenCalled();
  });
});

describe("ProductUnitsService.update", () => {
  it("a price-only edit never consults the lines (prices are not immutable)", async () => {
    const { service, db, tx } = build({ rows: [caseRow], orderLineHit: true });
    await service.update("p1", "u-case", { price: 500 });
    expect(db.$queryRaw).not.toHaveBeenCalled();
    expect(tx.productUnit.update).toHaveBeenCalledWith({
      select: expect.objectContaining({ id: true }),
      where: { id: "u-case" },
      data: expect.objectContaining({ price: 500, label: "Case", factorToBase: 288 }),
    });
  });

  it("a factor edit is refused (409) once a line carries the level — mint a new level instead", async () => {
    const { service, tx } = build({ rows: [caseRow], orderLineHit: true });
    await expect(service.update("p1", "u-case", { factorToBase: 300 })).rejects.toThrow(
      ConflictException,
    );
    expect(tx.productUnit.update).not.toHaveBeenCalled();
  });

  it("a factor edit is allowed while no line uses the level, with ONE line check (one query over both tables)", async () => {
    const { service, db, tx } = build({ rows: [caseRow] });
    await service.update("p1", "u-case", { factorToBase: 300 });
    expect(db.$queryRaw).toHaveBeenCalledTimes(1);
    expect(tx.productUnit.update).toHaveBeenCalled();
  });

  it("a rename + factor change also checks the OLD label's lines", async () => {
    const { service, db } = build({ rows: [caseRow] });
    await service.update("p1", "u-case", { label: "Crate", factorToBase: 300 });
    const keys = db.$queryRaw.mock.calls.map((c) => (c[0] as { values: unknown[] }).values[2]);
    expect(keys).toEqual(["case", "crate"]);
  });

  it("does not collide with itself when re-saving the same label/factor", async () => {
    const { service } = build({ rows: [caseRow] });
    await expect(
      service.update("p1", "u-case", { label: "Case", factorToBase: 288, price: 1 }),
    ).resolves.toBeDefined();
  });

  it("switching the default keeps the edited row and clears the rest", async () => {
    const { service, tx } = build({ rows: [caseRow] });
    await service.update("p1", "u-case", { isDefaultSelling: true });
    expect(tx.productUnit.updateMany).toHaveBeenCalledWith({
      where: { productId: "p1", isDefaultSelling: true, NOT: { id: "u-case" } },
      data: { isDefaultSelling: false },
    });
  });

  it("unsetting the default does not touch other rows", async () => {
    const { service, tx } = build({ rows: [caseRow] });
    await service.update("p1", "u-case", { isDefaultSelling: false });
    expect(tx.productUnit.updateMany).not.toHaveBeenCalled();
  });

  it("404s for a unit that belongs to another product/tenant", async () => {
    const { service } = build({ rows: [] });
    await expect(service.update("p1", "ghost", { price: 1 })).rejects.toThrow(NotFoundException);
  });
});

describe("ProductUnitsService.remove / list", () => {
  it("deletes a level without consulting lines (lines snapshot their own factor)", async () => {
    const { service, db } = build({ rows: [caseRow] });
    await expect(service.remove("p1", "u-case")).resolves.toEqual({ deleted: true });
    expect(db.productUnit.delete).toHaveBeenCalledWith({ where: { id: "u-case" } });
    expect(db.$queryRaw).not.toHaveBeenCalled();
  });

  it("lists in sortOrder then factor order", async () => {
    const { service, db } = build({ rows: [caseRow] });
    await service.list("p1");
    expect(db.productUnit.findMany).toHaveBeenCalledWith({
      where: { productId: "p1" },
      select: expect.not.objectContaining({ tenantId: true }),
      orderBy: [{ sortOrder: "asc" }, { factorToBase: "asc" }],
    });
  });
});

describe("delete-then-recreate cannot smuggle a factor change", () => {
  it("re-creating a used label at a new factor is refused even though the old row is gone", async () => {
    const { service } = build({ rows: [], orderLineHit: true });
    await expect(service.create("p1", { label: "Case", factorToBase: 300 })).rejects.toThrow(
      ConflictException,
    );
  });
});

describe("ProductUnit DTOs", () => {
  const ok = async (cls: new () => object, body: object) =>
    (await validate(plainToInstance(cls, body))).length === 0;

  it("accepts a minimal level and a fully priced one (null = derived)", async () => {
    expect(await ok(CreateProductUnitDto, { label: "Case", factorToBase: 12 })).toBe(true);
    expect(
      await ok(CreateProductUnitDto, {
        label: "Case",
        factorToBase: 12,
        price: 40.5,
        priceTier2: null,
        isDefaultSelling: true,
      }),
    ).toBe(true);
  });

  it.each([
    ["zero factor", { label: "x", factorToBase: 0 }],
    ["negative factor", { label: "x", factorToBase: -3 }],
    ["fractional factor", { label: "x", factorToBase: 1.5 }],
    ["3-dp price", { label: "x", factorToBase: 2, price: 1.005 }],
    ["negative price", { label: "x", factorToBase: 2, price: -1 }],
    ["price over Decimal(10,2)", { label: "x", factorToBase: 2, price: 100_000_000 }],
    ["label over 40 chars", { label: "x".repeat(41), factorToBase: 2 }],
    ["non-string label", { label: 5, factorToBase: 2 }],
  ])("rejects %s", async (_n, body) => {
    expect(await ok(CreateProductUnitDto, body)).toBe(false);
  });

  it("the update DTO is all-optional but still validates what is sent", async () => {
    expect(await ok(UpdateProductUnitDto, {})).toBe(true);
    expect(await ok(UpdateProductUnitDto, { price: null })).toBe(true);
    expect(await ok(UpdateProductUnitDto, { factorToBase: 0 })).toBe(false);
  });
});

describe("ProductUnitsController — gate wiring", () => {
  it("sits behind Jwt + Roles + PlanFlag guards and requires flag.units_v1 at the class level", () => {
    const guards = (Reflect.getMetadata("__guards__", ProductUnitsController) ?? []) as Array<{
      name: string;
    }>;
    expect(guards.map((g) => g.name)).toEqual(["JwtAuthGuard", "RolesGuard", "PlanFlagGuard"]);
    expect(Reflect.getMetadata(REQUIRE_PLAN_FLAG_KEY, ProductUnitsController)).toBe(
      "flag.units_v1",
    );
  });

  it("every handler declares its roles: reads OPERATOR+DRIVER, writes OPERATOR only", () => {
    const proto = ProductUnitsController.prototype as unknown as Record<string, object>;
    expect(Reflect.getMetadata(ROLES_KEY, proto.list)).toEqual([
      UserRole.OPERATOR,
      UserRole.DRIVER,
    ]);
    for (const h of ["create", "update", "remove"]) {
      expect(Reflect.getMetadata(ROLES_KEY, proto[h])).toEqual([UserRole.OPERATOR]);
    }
  });

  it("flag.units_v1 is registered enforced, ungranted by default, with a grant path", () => {
    const row = FEATURE_REGISTRY.find((f) => f.key === "flag.units_v1");
    expect(row).toBeDefined();
    expect(row?.gate.via).toBe("RequirePlanFlag");
    expect(row?.gate.state).toBe("enforced");
    expect(row?.defaultGranted).toBe(false);
    expect(row?.gate.grantPath.length).toBeGreaterThan(0);
  });
});

describe("concurrency + isolation (Opus review of step 2a)", () => {
  it("every mutation runs in ONE transaction that takes the tenant's SHARED units lock, then the per-product advisory lock, before any read", async () => {
    const { service, prisma, db } = build({ rows: [caseRow] });
    await service.create("p1", { label: "Pallet", factorToBase: 5760 });
    await service.update("p1", "u-case", { price: 1 });
    await service.remove("p1", "u-case");
    expect(prisma.tenantTransaction).toHaveBeenCalledTimes(3);
    const locks = lockCalls(db.$executeRaw);
    expect(locks.calls).toHaveLength(6);
    // A unit rename holds the EXCLUSIVE tenant lock: a level write must wait for it, never interleave.
    for (const i of [0, 2, 4]) {
      const [strings, ...values] = locks.calls[i];
      expect(strings.join("?")).toContain("pg_advisory_xact_lock_shared(");
      expect(values).toEqual(["tenant-units", "t1"]);
    }
    expect(locks.calls[1][0].join("?")).toContain("product-units");
    expect(locks.order[1]).toBeLessThan(db.product.findFirst.mock.invocationCallOrder[0]);
  });

  it("reads the pack with findFirst({where:{id}}) so a foreign tenant product 404s", async () => {
    const { service, db } = build({ product: null });
    await expect(service.list("foreign")).rejects.toThrow(NotFoundException);
    expect(db.product.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "foreign" } }),
    );
    expect((db.product as Record<string, unknown>).findUnique).toBeUndefined();
  });

  it("a racing unique-index violation surfaces as 409, not a 500", async () => {
    const { service } = build({ createError: Object.assign(new Error("dup"), { code: "P2002" }) });
    await expect(service.create("p1", { label: "Case", factorToBase: 288 })).rejects.toThrow(
      ConflictException,
    );
  });

  it("other errors pass through untouched", async () => {
    const boom = new Error("db down");
    const { service } = build({ createError: boom });
    await expect(service.create("p1", { label: "Case", factorToBase: 288 })).rejects.toBe(boom);
  });
});

describe("DTO nulls on NOT NULL columns (Opus review of step 2a)", () => {
  it.each([
    ["sortOrder", { sortOrder: null }],
    ["isDefaultSelling", { isDefaultSelling: null }],
    ["label", { label: null }],
    ["factorToBase", { factorToBase: null }],
  ])("PATCH rejects an explicit null %s (would 500 on the column)", async (_n, body) => {
    const errs = await validate(plainToInstance(UpdateProductUnitDto, body));
    expect(errs.length).toBeGreaterThan(0);
  });

  it("PATCH still allows null prices (derived) and omitted fields", async () => {
    const errs = await validate(
      plainToInstance(UpdateProductUnitDto, { price: null, priceTier3: null }),
    );
    expect(errs).toHaveLength(0);
  });
});

describe("no-tenant callers and factor-1 aliases (fleet-lead carry items)", () => {
  it("a write with no tenant context (SUPER_ADMIN) is a 400, never a 500, and touches nothing", async () => {
    const { service, prisma, db } = build({ noTenant: true });
    await expect(service.create("p1", { label: "Case", factorToBase: 288 })).rejects.toThrow(
      BadRequestException,
    );
    await expect(service.update("p1", "u", { price: 1 })).rejects.toThrow(BadRequestException);
    await expect(service.remove("p1", "u")).rejects.toThrow(BadRequestException);
    expect(prisma.tenantTransaction).not.toHaveBeenCalled();
    expect(db.productUnit.create).not.toHaveBeenCalled();
  });

  it("one physical piece never gets two prices: 'Each' is refused as a factor-1 name, and a second factor-1 row is a 409", async () => {
    const pieceRow: Row = { id: "u-piece", label: "Piece", factorToBase: 1 };
    const a = build({ rows: [pieceRow] });
    await expect(a.service.create("p1", { label: "Each", factorToBase: 1 })).rejects.toThrow(
      BadRequestException,
    );
    await expect(a.service.create("p1", { label: "Piece", factorToBase: 1 })).rejects.toThrow(
      ConflictException,
    );
  });

  it("an unboxed product whose pack is named Each cannot also get a Piece row (the piece IS the pack)", async () => {
    const { service } = build({
      product: { unit: "Each", unitsPerBox: null, trackedCategoryId: null },
    });
    await expect(service.create("p1", { label: "Piece", factorToBase: 1 })).rejects.toThrow(
      BadRequestException,
    );
  });
});

describe("units P0b: tenant labels (baseLabelOf / packLabelOf)", () => {
  const eachProduct = {
    unit: "Case",
    baseUnitLabel: "Each",
    packLabel: "Carton",
    unitsPerBox: 24,
    trackedCategoryId: null,
  };
  it("a factor-1 row on a product with base label Each is stored as Each; legacy Piece is accepted and canonicalised", async () => {
    const a = build({ product: eachProduct });
    await a.service.create("p1", { label: "Each", factorToBase: 1, price: 2.5 });
    expect(a.tx.productUnit.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ label: "Each", factorToBase: 1 }),
      }),
    );
    const b = build({ product: eachProduct });
    await b.service.create("p1", { label: "piece", factorToBase: 1 });
    expect(b.tx.productUnit.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ label: "Each" }) }),
    );
  });
  it("the base label (or Piece) is never a larger level, and factor 1 can't take another name", async () => {
    const { service } = build({ product: eachProduct });
    await expect(service.create("p1", { label: "Each", factorToBase: 12 })).rejects.toThrow(
      BadRequestException,
    );
    await expect(service.create("p1", { label: "Piece", factorToBase: 12 })).rejects.toThrow(
      BadRequestException,
    );
    await expect(service.create("p1", { label: "Unit", factorToBase: 1 })).rejects.toThrow(
      BadRequestException,
    );
  });
  it("a label equal to the packLabel OR the legacy unit text is the pack's name", async () => {
    const { service } = build({ product: eachProduct });
    await expect(service.create("p1", { label: "carton", factorToBase: 48 })).rejects.toThrow(
      BadRequestException,
    );
    await expect(service.create("p1", { label: "Case", factorToBase: 48 })).rejects.toThrow(
      BadRequestException,
    );
  });
});

describe("units P0b: chain validator on every write", () => {
  const rowB: Row = { id: "u-b", label: "Inner", factorToBase: 5 };
  const rowC: Row = {
    id: "u-c",
    label: "Tray",
    factorToBase: 50,
    parentUnitId: "u-b",
    perParent: 10,
  };

  it("accepts a child whose factor is perParent x parent factor and stores perParent + parent", async () => {
    const { service, tx } = build({ rows: [rowB] });
    await service.create("p1", {
      label: "Tray",
      factorToBase: 50,
      parentUnitId: "u-b",
      perParent: 10,
    } as never);
    expect(tx.productUnit.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ parentUnitId: "u-b", perParent: 10, factorToBase: 50 }),
      }),
    );
  });
  it("refuses a factor that is not perParent x parent (400), perParent 1 (400), an unknown parent (400)", async () => {
    const { service, tx } = build({ rows: [rowB] });
    for (const bad of [
      { factorToBase: 49, parentUnitId: "u-b", perParent: 10 },
      { factorToBase: 7, parentUnitId: "u-b", perParent: 1 },
      { factorToBase: 50, parentUnitId: "u-zzz", perParent: 10 },
    ]) {
      await expect(service.create("p1", { label: "Tray", ...bad } as never)).rejects.toThrow(
        BadRequestException,
      );
    }
    expect(tx.productUnit.create).not.toHaveBeenCalled();
  });
  it("editing a parent's factor recomputes its descendants in the same transaction", async () => {
    const { service, tx, prisma } = build({ rows: [rowB, rowC] });
    await service.update("p1", "u-b", { factorToBase: 6 });
    expect(prisma.tenantTransaction).toHaveBeenCalledTimes(1);
    expect(tx.productUnit.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "u-c" }, data: { factorToBase: 60 } }),
    );
  });
  it("a recompute that pushes a descendant over 1,000,000 is a 409 and writes nothing", async () => {
    const big: Row = { id: "u-big", label: "Big", factorToBase: 5, parentUnitId: null };
    const kid: Row = {
      id: "u-kid",
      label: "Kid",
      factorToBase: 500_000,
      parentUnitId: "u-big",
      perParent: 100_000,
    };
    const { service, tx } = build({ rows: [big, kid] });
    await expect(service.update("p1", "u-big", { factorToBase: 50 })).rejects.toThrow(
      ConflictException,
    );
    expect(tx.productUnit.update).not.toHaveBeenCalled();
  });
  it("a recomputed descendant that an order line already carries blocks the edit (409)", async () => {
    const { service, tx } = build({ rows: [rowB, rowC], orderLineHit: true });
    await expect(service.update("p1", "u-b", { factorToBase: 6 })).rejects.toThrow(
      ConflictException,
    );
    expect(tx.productUnit.update).not.toHaveBeenCalled();
  });
  it("a unit that still has sub-units cannot be deleted (409)", async () => {
    const { service, tx } = build({ rows: [rowB, rowC] });
    await expect(service.remove("p1", "u-b")).rejects.toThrow(ConflictException);
    expect(tx.productUnit.delete).not.toHaveBeenCalled();
  });
  it("the DTOs accept perParent >= 2 and reject 1", async () => {
    const ok = await validate(
      plainToInstance(CreateProductUnitDto, {
        label: "Tray",
        factorToBase: 50,
        perParent: 10,
        parentUnitId: "u-b",
      }),
    );
    expect(ok).toHaveLength(0);
    const bad = await validate(
      plainToInstance(CreateProductUnitDto, { label: "Tray", factorToBase: 50, perParent: 1 }),
    );
    expect(bad.length).toBeGreaterThan(0);
  });
});
