/**
 * SA-823 PR-2 (row 655), NEED-DB: the Family / Variant name columns of POST /import/products against real Postgres.
 * Proves what the mocked import-family-columns.spec.ts cannot: the real update() reparent branch (label kept, stock and
 * price columns untouched), the REAL `product.family_assigned` audit rows in the same transaction, ONE FAMILY container
 * for N rows, an idempotent rerun, and the per-row APPLY TIME that decides whether apply moves to the background job
 * (SA-823 section 5: > 60 s at the 2,500-row cap, i.e. > 24 ms per row).
 *
 * UNRUN by the builder (needs a Docker host); the lead routes it: `npm run local:test:db -- product-family-import`.
 * Throwaway `qa-*` tenant, every collaborator not under test stubbed to "permitted" like import-commercial-columns.db.spec.ts.
 */
import { Test, TestingModule } from "@nestjs/testing";
import { ForbiddenException } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { randomUUID } from "crypto";
import { Client } from "pg";
import { ImportService } from "./import.service";
import {
  ProductFamilyImportService,
  IMPORT_FAMILY_MAX_ROWS,
} from "./product-family-import.service";
import { VariantResolutionService } from "./variant-resolution.service";
import { InventoryService } from "../inventory/inventory.service";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { VendorBillsService } from "../vendor-bills/vendor-bills.service";
import { CustomersService } from "../customers/customers.service";
import { NumberingService } from "./numbering.service";
import { ExternalRefService } from "./external-ref.service";
import { ProductsService } from "../products/products.service";
import { FamilyJoinService } from "../products/family-join.service";
import { ProductFamilyLinksService } from "../products/product-family-links.service";
import { ProductFamiliesService } from "../products/product-families.service";
import { ProductLabelsAdminService } from "../product-categories/product-labels-admin.service";
import { ProductLabelsService } from "../product-labels/product-labels.service";
import { SellingRestrictionsService } from "../selling-restrictions/selling-restrictions.service";
import { EntitlementAuthority } from "../billing/entitlement-authority.service";
import { FeatureOverrideService } from "../billing/feature-override.service";
import { FeatureConfigService } from "../billing/feature-config.service";
import { AuditService } from "../audit/audit.service";
import { StorageService } from "../storage/storage.service";
import { AddonService } from "../billing/addon.service";
import { SystemConfigService } from "../system-config/system-config.service";
import { EntitlementsService } from "../billing/entitlements.service";
import { PlanCatalogService } from "../billing/plan-catalog.service";
import { RouteFlowGateway } from "../gateways/routeflow.gateway";
import { MeterService } from "../billing/meter.service";
import { CommissionEngineService } from "../sales-agents/commission-engine.service";
import { RegulatedLedgerService } from "../regulated/regulated-ledger.service";
import { EmailService } from "../email/email.service";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = `FAM${randomUUID().slice(0, 8)}`;

describeDb("SA-823 PR-2: family import columns (real Postgres)", () => {
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let importService: ImportService;
  let links: ProductFamilyLinksService;
  let products: ProductsService;
  let families: ProductFamiliesService;
  let tenantId: string;
  let pricingMode = "off";

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    const slug = assertTestTenant(`qa-${RUN.toLowerCase()}`, "product-family-import.db.spec.ts");
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
    tenantId = (await prisma.tenant.create({ data: { slug, name: `SA-823 ${slug}` } })).id;

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ImportService,
        ProductFamilyImportService,
        ProductFamiliesService,
        ProductFamilyLinksService,
        FamilyJoinService,
        NumberingService,
        ExternalRefService,
        ProductsService,
        CustomersService,
        AuditService,
        { provide: PrismaService, useValue: prisma },
        {
          provide: FeatureConfigService,
          useValue: { getEffectiveMode: jest.fn(async () => pricingMode) },
        },
        { provide: EntitlementAuthority, useValue: { can: jest.fn().mockResolvedValue(true) } },
        { provide: FeatureOverrideService, useValue: { get: jest.fn().mockResolvedValue(null) } },
        { provide: VendorBillsService, useValue: { create: jest.fn(), receive: jest.fn() } },
        {
          provide: SellingRestrictionsService,
          useValue: {
            checkLinesSellable: jest.fn().mockResolvedValue({ outcome: "ALLOW", reasons: [] }),
          },
        },
        { provide: StorageService, useValue: {} },
        { provide: AddonService, useValue: { hasAddon: jest.fn().mockResolvedValue(true) } },
        {
          provide: SystemConfigService,
          useValue: {
            get: jest.fn().mockResolvedValue(null),
            getAll: jest.fn().mockResolvedValue({}),
          },
        },
        {
          provide: EntitlementsService,
          useValue: {
            hasFlag: jest.fn(async (_t: string, k: string) => k !== "flag.units_prices_v2"),
          },
        },
        { provide: PlanCatalogService, useValue: { upgradeTargetForFlag: jest.fn() } },
        {
          provide: RouteFlowGateway,
          useValue: { emitProductUpdated: jest.fn(), emitCatalogChanged: jest.fn() },
        },
        { provide: ConfigService, useValue: { get: jest.fn().mockReturnValue(null) } },
        { provide: MeterService, useValue: { read: jest.fn().mockResolvedValue(0) } },
        { provide: CommissionEngineService, useValue: {} },
        { provide: RegulatedLedgerService, useValue: { reverseInvoiceEntries: jest.fn() } },
        { provide: EmailService, useValue: { send: jest.fn().mockResolvedValue(undefined) } },
      ],
    }).compile();
    importService = module.get(ImportService);
    links = module.get(ProductFamilyLinksService);
    products = module.get(ProductsService);
    families = module.get(ProductFamiliesService);
  });

  afterAll(async () => {
    if (tenantId) {
      await prisma.auditLog.deleteMany({ where: { tenantId } }).catch(() => {});
      await prisma.sellingRestriction.deleteMany({ where: { tenantId } }).catch(() => {});
      await prisma.productCategoryLabel.deleteMany({ where: { tenantId } }).catch(() => {});
      await prisma.systemConfig.deleteMany({ where: { tenantId } }).catch(() => {});
      await prisma.customerAddress.deleteMany({ where: { tenantId } }).catch(() => {});
      await prisma.customer.deleteMany({ where: { tenantId } }).catch(() => {});
      await prisma.user.deleteMany({ where: { tenantId } }).catch(() => {});
      // variants first (parent FK), then everything else of the throwaway tenant
      await prisma.product
        .deleteMany({ where: { tenantId, parentProductId: { not: null } } })
        .catch(() => {});
      await prisma.product.deleteMany({ where: { tenantId } }).catch(() => {});
      await prisma.tenant.delete({ where: { id: tenantId } }).catch(() => {});
    }
    await prisma?.$disconnect();
  });

  const seed = (sku: string, name: string, over: Record<string, unknown> = {}) =>
    prisma.product.create({
      data: {
        tenantId,
        name,
        sku,
        unit: "each",
        pricePerUnit: "5.00",
        currentStock: 40,
        ...over,
      } as never,
    });
  const run = (csv: string, dryRun = false) =>
    tenantCtx.run(tenantId, () =>
      importService.importProducts(Buffer.from(csv), "user-1", { dryRun, fileName: "fam.csv" }),
    );

  it("R1/R2/R7/R9: regroup by SKU, one FAMILY container, real audit rows, history untouched, idempotent rerun", async () => {
    const p1 = await seed(`${RUN}-A1`, `${RUN} Cola 12oz`);
    const p2 = await seed(`${RUN}-A2`, `${RUN} Cola 1L`, { pricePerUnit: "7.00" });
    const file =
      "Item Name,SKU,Rate,Family,Variant Name\n" +
      `,${RUN}-A1,,${RUN} Cola,12oz\n` +
      `,${RUN}-A2,,${RUN} Cola,1L\n` +
      `${RUN} Cola Zero,${RUN}-A3,4,${RUN} Cola,Zero\n`;

    const preview = await run(file, true);
    expect(preview.families?.familiesToCreate).toEqual([{ name: `${RUN} Cola`, rows: 3 }]);
    expect(await prisma.product.count({ where: { tenantId, kind: "FAMILY" } })).toBe(0);

    const applied = await run(file);
    expect(applied.skipped).toBe(0);
    expect([applied.created, applied.updated]).toEqual([1, 2]);
    expect(applied.rows.map((r) => [r.row, r.action])).toEqual(
      preview.rows.map((r) => [r.row, r.action]),
    );

    const families = await prisma.product.findMany({ where: { tenantId, kind: "FAMILY" } });
    expect(families).toHaveLength(1);
    expect(families[0].name).toBe(`${RUN} Cola`);
    expect(Number(families[0].pricePerUnit)).toBe(4);
    expect(Number(families[0].currentStock)).toBe(0);

    const after = await prisma.product.findMany({ where: { id: { in: [p1.id, p2.id] } } });
    for (const row of after) {
      expect(row.kind).toBe("VARIANT");
      expect(row.parentProductId).toBe(families[0].id);
      expect(Number(row.currentStock)).toBe(40);
    }
    expect(Number(after.find((r) => r.id === p1.id)!.pricePerUnit)).toBe(5);
    // W-3743: the product keeps its complete name; the cell is its flavor
    expect(after.find((r) => r.id === p1.id)).toMatchObject({
      name: p1.name,
      variantName: "12oz",
      nameIsWhole: true,
    });

    const audits = await prisma.auditLog.findMany({
      where: { tenantId, action: "product.family_assigned" },
    });
    expect(audits).toHaveLength(3);
    expect(audits.every((a) => (a.meta as { via?: string }).via === "import")).toBe(true);
    expect(
      await prisma.auditLog.count({ where: { tenantId, action: "import.products.applied" } }),
    ).toBe(1);

    const again = await run(file);
    expect([again.created, again.updated, again.unchanged]).toEqual([0, 0, 3]);
    expect(await prisma.product.count({ where: { tenantId, kind: "FAMILY" } })).toBe(1);

    // R7: a move to another family carries from / to in the audit row
    const moveFile = `Item Name,SKU,Family,Variant Name\n,${RUN}-A1,${RUN} Cola Max,12oz\n`;
    const moved = await run(moveFile);
    expect(moved.families?.moves).toBe(1); // lead ruling: a move = the product leaves a previous family, new target or not
    const move = await prisma.auditLog.findFirst({
      where: { tenantId, action: "product.family_assigned", entityId: p1.id },
      orderBy: { createdAt: "desc" },
    });
    expect((move!.meta as { fromParentId: string }).fromParentId).toBe(families[0].id);
  });

  describe("W-3743: whatever imported before imports", () => {
    let n = 0;
    /** A family of its own, with old short rows. */
    const family = async (...labels: string[]) => familyOf(`${RUN} Soda ${(n += 1)}`, ...labels);
    const familyOf = async (F: string, ...labels: string[]) => {
      const fam = await seed(`${F}-F`, F, { kind: "FAMILY" });
      const rows: Awaited<ReturnType<typeof seed>>[] = [];
      for (const l of labels) {
        const over = { parentProductId: fam.id, kind: "VARIANT", variantName: l };
        // eslint-disable-next-line no-await-in-loop
        rows.push(await seed(`${F}-${l}`, l, over));
      }
      return { F, fam, rows };
    };
    /** Preview, then the real run: the same answer row by row. */
    const both = async (csv: string) => {
      const answer = (r: { rows: Array<{ action: string; reason?: string }> }) =>
        r.rows.map((x) => [x.action, x.reason]);
      const preview = answer(await run(csv, true));
      const real = await run(csv);
      expect(answer(real)).toEqual(preview);
      return real;
    };
    const shown = async (parentProductId: string) =>
      (
        await prisma.product.findMany({
          where: { parentProductId, isActive: true },
          orderBy: { createdAt: "asc" },
        })
      ).map((p) => [p.name, p.variantName, p.nameIsWhole]);

    const named = (name: string) => prisma.product.findFirstOrThrow({ where: { tenantId, name } });

    it.each(["Soda", "12 pack", "Cola"])(
      "one item name (%s) on two flavors of a new family makes two flavors",
      async (w) => {
        const F = `${RUN} New ${w}`;
        const item = w === "Soda" ? F : w === "Cola" ? w : `${F} 12 pack`;
        const csv = `Item Name,Rate,Family,Variant Name\n${item},5,${F},Cola\n${item},5,${F},Lime\n`;
        expect((await both(csv)).skippedRows).toEqual([]);
        expect(await shown((await named(F)).id)).toEqual([
          [`${F} - Cola`, "Cola", true],
          [`${F} - Lime`, "Lime", true],
        ]);
      },
    );

    it("N6: 5 new rows without a Family cell, 3 fit a family: 3 join under one Undo, the box size of one is asked", async () => {
      const F = "Acme Join 15K 5CT";
      const { fam } = await familyOf(F);
      for (const l of ["Mint", "Lime"]) {
        const over = {
          parentProductId: fam.id,
          kind: "VARIANT",
          variantName: l,
          nameIsWhole: true,
        };
        // eslint-disable-next-line no-await-in-loop
        await seed(`${F}-${l}`, `${F} - ${l}`, { ...over, unitsPerBox: 5 });
      }
      const csv =
        "Item Name,Rate,Units per box\n" +
        `${F} - Grape,41,5\n${F} - Plum,42,5\n${F} China - Melon,43,5\n` +
        `${F} - Date,44,10\nAcme Broom,9,5\n`;
      expect((await run(csv, true)).familyJoin).toBeUndefined();
      const gte = new Date();
      const out = await run(csv);
      expect([out.created, out.skippedRows]).toEqual([5, []]);
      expect((await shown(fam.id)).slice(2).sort()).toEqual([
        [`${F} - Grape`, "Grape", true],
        [`${F} - Plum`, "Plum", true],
        [`${F} China - Melon`, "Melon", true],
      ]);
      expect(Number((await named(`${F} - Plum`)).pricePerUnit)).toBe(42);
      expect(out.familyJoin?.joined).toHaveLength(3);
      expect(out.familyJoin?.unsure).toMatchObject([{ name: `${F} - Date`, why: "pack" }]);
      const presses = await prisma.auditLog.findMany({
        where: { tenantId, entityType: "ProductLink", createdAt: { gte } },
      });
      expect(presses.map((p) => p.entityId)).toEqual([out.familyJoin!.linkId]);
      // the page was left: the settings card offers the same Undo
      const { linkId } = out.familyJoin!;
      const { last } = await tenantCtx.run(tenantId, () => links.last());
      expect(last).toMatchObject({ linkId, products: 3, families: 1 });
      const back = await tenantCtx.run(tenantId, () =>
        links.undo({ linkId }, { actorId: null, actorName: null }),
      );
      expect([back.done.length, back.kept]).toEqual([3, []]);
      expect(await shown(fam.id)).toHaveLength(2);
    });

    it("one row named as its family keeps its flavor in the name", async () => {
      const F = `${RUN} New One`;
      await both(`Item Name,Rate,Family,Variant Name\n${F},5,${F},Cola\n`);
      expect(await shown((await named(F)).id)).toEqual([[`${F} - Cola`, "Cola", true]]);
    });

    it("a flavor of its own beside an old short namesake: a new row and a linked product", async () => {
      const { F, fam } = await family("Mint", "Ice");
      await seed(`${F}-P`, `${F} - Ice`);
      const csv =
        "Item Name,SKU,Rate,Family,Variant Name\n" +
        `${F} - Mint,${F}-N,5,${F},Mint plain\n${F} - Ice,${F}-P,5,${F},Ice plain\n`;
      expect((await both(csv)).skippedRows).toEqual([]);
      expect((await shown(fam.id)).slice(2).sort()).toEqual([
        [`${F} - Ice plain`, "Ice plain", true],
        [`${F} - Mint plain`, "Mint plain", true],
      ]);
    });

    it.each([
      ["an archived product", { isActive: false }, "Fig", false],
      ["the row's own bare flavor", null, "${F} - Plum", true],
    ])("a price row without a code finds its product: %s", async (_c, outside, stored, whole) => {
      const x = whole ? "Plum" : "Fig";
      const { F, rows } = await family(x);
      const name = stored.replace("${F}", F);
      await prisma.product.update({
        where: { id: rows[0].id },
        data: { name, nameIsWhole: whole },
      });
      if (outside) await seed(`${F}-O`, `${F} - ${x}`, outside);
      const item = outside ? `${F} - ${x}` : x;
      expect((await both(`Item Name,Rate,Family\n${item},9,${F}\n`)).skippedRows).toEqual([]);
      const after = await prisma.product.findUniqueOrThrow({ where: { id: rows[0].id } });
      expect(after).toMatchObject({ name, variantName: x, nameIsWhole: whole });
      expect(Number(after.pricePerUnit)).toBe(9);
    });

    it("a new row beside a turned-off flavor of that name is created", async () => {
      const { F, fam } = await family();
      const over = { parentProductId: fam.id, kind: "VARIANT", variantName: "Mint" };
      await seed(`${F}-X`, `${F} - Mint`, { ...over, nameIsWhole: true, isActive: false });
      const csv = `Item Name,Rate,Family,Variant Name\n${F} - Mint,5,${F},Mint\n`;
      expect((await both(csv)).created).toBe(1);
      expect(await shown(fam.id)).toEqual([[`${F} - Mint`, "Mint", true]]);
    });

    it("a plain rename: the preview answers as the real run", async () => {
      const { F, fam, rows } = await family("Mint");
      const over = { parentProductId: fam.id, kind: "VARIANT", variantName: "Berry" };
      await seed(`${F}-B`, `${F} - Berry`, { ...over, nameIsWhole: true });
      const r = await both(`Item Name,SKU\nBerry,${rows[0].sku}\n`);
      expect(r.skippedRows).toEqual([
        expect.objectContaining({
          reason: 'A variant named "Berry" already exists for this product',
        }),
      ]);
    });

    it.each([
      ["another name in front", "China - Mint", "Mint", ""],
      ["a name without its flavor", "12 pack", "Cola", ""],
      ["a new SKU", "China - Mint", "Mint", "-N2"],
    ])("the same file twice makes one product: %s", async (_c, item, flavor, sku) => {
      const { F, fam } = await family();
      const csv = (code: string) =>
        `Item Name,SKU,Rate,Family,Variant Name\n${F} ${item},${code},5,${F},${flavor}\n`;
      expect((await both(csv(""))).created).toBe(1);
      const again = await both(csv(sku && `${F}${sku}`));
      expect(again.skippedRows).toEqual([
        expect.objectContaining({ reason: expect.stringMatching(/id, SKU or barcode/) }),
      ]);
      expect(await shown(fam.id)).toEqual([[`${F} ${item}`, flavor, true]]);
    });

    it("one item name in three files: each flavor gets its own name, the first one again is skipped", async () => {
      const { F, fam } = await family();
      const csv = (flavor: string) =>
        `Item Name,Rate,Family,Variant Name\n${F} - 12 pack,5,${F},${flavor}\n`;
      expect((await both(csv("Cola"))).created).toBe(1);
      expect((await both(csv("Lime"))).created).toBe(1);
      expect((await both(csv("Cola"))).skippedRows).toEqual([
        expect.objectContaining({ reason: expect.stringMatching(/id, SKU or barcode/) }),
      ]);
      expect(await shown(fam.id)).toEqual([
        [`${F} - Cola`, "Cola", true],
        [`${F} - Lime`, "Lime", true],
      ]);
    });

    it("the same line again without its flavor cell makes no second product", async () => {
      const { F, fam } = await family();
      await family("Mint 5ct");
      const first = `Item Name,Rate,Family,Variant Name\n${F} - Mint 5ct,5,${F},Mint\n`;
      expect((await both(first)).created).toBe(1);
      expect((await both(`Item Name,Rate,Family\n${F} - Mint 5ct,5,${F}\n`)).skipped).toBe(1);
      expect(await shown(fam.id)).toEqual([[`${F} - Mint 5ct`, "Mint", true]]);
    });

    it("no variant cell: a name that is complete already is stored as it is", async () => {
      const { F, fam } = await familyOf("Acme Bar 20K");
      const csv = `Item Name,SKU,Rate,Family\n${F} 12oz,${F}-A,5,${F}\nAcme Bar Mint 15K,${F}-B,5,${F}\nZest,${F}-C,5,${F}\n`;
      expect((await both(csv)).created).toBe(3);
      expect(await shown(fam.id)).toEqual([
        [`${F} 12oz`, "12oz", true],
        ["Acme Bar Mint 15K", null, true],
        [`${F} - Zest`, "Zest", true],
      ]);
      expect((await run(csv)).unchanged).toBe(3);
    });
  });

  describe("W-4027: one Undo takes back the families of one import", () => {
    let n = 0;
    const HEAD = "Item Name,SKU,Rate,Family,Variant Name\n";
    const actor = { actorId: null, actorName: null };
    const heading = (F: string) =>
      prisma.product.findFirst({ where: { tenantId, name: F, kind: "FAMILY" } });
    const fam = (F: string) => seed(`${F}-F`, F, { kind: "FAMILY" });
    /** What a family decides of a product; the rest is asked where it matters. */
    const place = async (id: string) => {
      const p = await prisma.product.findUniqueOrThrow({ where: { id } });
      return [p.name, p.variantName, p.nameIsWhole, p.kind, p.parentProductId];
    };
    const presses = () => prisma.auditLog.count({ where: { tenantId, entityType: "ProductLink" } });
    const moves = () =>
      prisma.auditLog.count({ where: { tenantId, action: "product.family_assigned" } });
    const last = () => tenantCtx.run(tenantId, () => links.last());
    /** The Undo of this import, as the note on its page sends it: to the end, whatever stays. */
    const undo = async (out: Awaited<ReturnType<typeof run>>) => {
      const linkId = out.familyJoin?.linkId;
      const all = { done: [] as string[], kept: [] as Array<{ id: string; reason: string }> };
      let after: string | undefined;
      while (linkId) {
        // eslint-disable-next-line no-await-in-loop
        const part = await tenantCtx.run(tenantId, () => links.undo({ linkId, after }, actor));
        all.done.push(...part.done);
        all.kept.push(...part.kept);
        if (!part.next) break;
        after = part.next;
      }
      return all;
    };
    const fresh = () => `Acme Undo ${(n += 1)} ${RUN}`;
    /** Two products on their own, and the file that puts them into the family F. */
    const two = async (F: string) => {
      const rows = [await seed(`${F}-1`, `${F} 12oz`), await seed(`${F}-2`, `${F} 1L`)];
      return { rows, lines: `,${F}-1,6,${F},12oz\n,${F}-2,7,${F},1L\n` };
    };

    it.each([
      ["a new family, which goes", false],
      ["a family that was there, which stays", true],
    ])("no family to %s: names back, the new prices stay", async (_c, was) => {
      const F = fresh();
      if (was) await fam(F);
      const { rows, lines } = await two(F);
      const before = await Promise.all(rows.map((r) => place(r.id)));
      const out = await run(HEAD + lines);
      expect(out.skippedRows).toEqual([]);
      const { done, kept } = await undo(out);
      expect([done.length, kept]).toEqual([2, []]);
      expect(await Promise.all(rows.map((r) => place(r.id)))).toEqual(before);
      const now = await prisma.product.findMany({
        where: { id: { in: rows.map((r) => r.id) } },
        orderBy: { sku: "asc" },
      });
      expect(now.map((p) => [p.sku, Number(p.pricePerUnit), Number(p.currentStock)])).toEqual([
        [`${F}-1`, 6, 40],
        [`${F}-2`, 7, 40],
      ]);
      expect((await heading(F))?.isActive).toBe(was);
    });

    it("from family A to B: back in A with its flavor, and B goes", async () => {
      const [A, B] = [fresh(), fresh()];
      const a = await fam(A);
      const inA = {
        parentProductId: a.id,
        kind: "VARIANT",
        variantName: "Mint",
        nameIsWhole: true,
      };
      const p = await seed(`${A}-1`, `${A} - Mint`, inA);
      const before = await place(p.id);
      const out = await run(`${HEAD},${A}-1,,${B},Mint\n`);
      expect((await place(p.id))[4]).toBe((await heading(B))!.id);
      expect((await undo(out)).done).toEqual([p.id]);
      expect(await place(p.id)).toEqual(before);
      expect((await heading(B))?.isActive).toBe(false);
    });

    it("two families and a plain new row in one file: one link id, and the same file again moves nothing", async () => {
      const [A, B, C] = [fresh(), fresh(), "Acme Ring 20K 5CT"];
      const [a, b] = [await two(A), await two(B)];
      const c = await fam(C);
      const inC = { parentProductId: c.id, kind: "VARIANT", nameIsWhole: true, unitsPerBox: 5 };
      await seed("RING-1", `${C} - Mint`, { ...inC, variantName: "Mint" });
      await seed("RING-2", `${C} - Lime`, { ...inC, variantName: "Lime" });
      const file =
        "Item Name,SKU,Rate,Units per box,Family,Variant Name\n" +
        (a.lines + b.lines).replace(/,(\d),/g, ",$1,,") +
        `${C} - Grape,RING-3,5,5,,\n`;
      const out = await run(file);
      expect(out.skippedRows).toEqual([]);
      expect(out.familyJoin?.joined).toHaveLength(5);
      const linkId = out.familyJoin!.linkId;
      expect((await last()).last).toMatchObject({ linkId, products: 5, families: 3 });
      const was = [await presses(), await moves()];
      await run(file);
      expect([await presses(), await moves()]).toEqual(was);
      expect((await last()).last).toMatchObject({ linkId, products: 5 });
      expect((await undo(out)).done).toHaveLength(5);
      expect([(await heading(A))?.isActive, (await heading(B))?.isActive]).toEqual([false, false]);
      expect((await heading(C))?.isActive).toBe(true);
    });

    it("Undo pressed twice: the same answer, nothing written", async () => {
      const F = fresh();
      const out = await run(HEAD + (await two(F)).lines);
      expect((await undo(out)).done).toHaveLength(2);
      const was = await moves();
      expect((await undo(out)).done).toHaveLength(2);
      expect(await moves()).toBe(was);
    });

    it("moved by hand since: it stays and is listed; the heading stays for a product somebody added", async () => {
      const [F, other] = [fresh(), fresh()];
      const { rows, lines } = await two(F);
      const to = await fam(other);
      const guest = await seed(`${F}-3`, `${F} Guest`);
      const out = await run(HEAD + lines);
      const made = (await heading(F))!;
      await tenantCtx.run(tenantId, async () => {
        const assign = (id: string, parentProductId: string, variantName: string) =>
          links.link({ parentProductId, assignments: [{ id, variantName }] } as never, actor);
        await assign(rows[0].id, to.id, "12oz");
        await assign(guest.id, made.id, "Guest");
      });
      const { done, kept } = await undo(out);
      expect(done).toEqual([rows[1].id]);
      expect(kept).toEqual([
        expect.objectContaining({
          id: rows[0].id,
          reason: expect.stringContaining("changed after"),
        }),
      ]);
      expect((await place(rows[0].id))[4]).toBe(to.id);
      expect((await heading(F))?.isActive).toBe(true);
    });

    it("switched off or sold since: both go back, off stays off, the order line stays", async () => {
      const F = fresh();
      const { rows, lines } = await two(F);
      const out = await run(HEAD + lines);
      await prisma.product.update({ where: { id: rows[0].id }, data: { isActive: false } });
      const email = `${randomUUID()}@acme.test`;
      const user = await prisma.user.create({
        data: { tenantId, email, username: email, password: "x", role: "CUSTOMER" } as never,
      });
      const customer = await prisma.customer.create({
        data: { tenantId, userId: user.id, businessName: "Acme", contactName: "A" },
      });
      const order = await prisma.order.create({
        data: {
          tenantId,
          customerId: customer.id,
          orderNumber: F,
          subtotal: 7,
          tax: 0,
          total: 7,
        } as never,
      });
      const line = await prisma.orderItem.create({
        data: { tenantId, orderId: order.id, productId: rows[1].id, qty: 1, unitPrice: 7 } as never,
      });
      try {
        expect((await undo(out)).done).toHaveLength(2);
        expect((await place(rows[0].id))[4]).toBeNull();
        expect((await place(rows[1].id))[4]).toBeNull();
        const off = await prisma.product.findUniqueOrThrow({ where: { id: rows[0].id } });
        expect(off.isActive).toBe(false);
        const now = await prisma.orderItem.findUniqueOrThrow({ where: { id: line.id } });
        expect([now.productId, Number(now.unitPrice)]).toEqual([rows[1].id, 7]);
      } finally {
        await prisma.orderItem.delete({ where: { id: line.id } });
        await prisma.order.delete({ where: { id: order.id } });
        await prisma.customer.delete({ where: { id: customer.id } });
        await prisma.user.delete({ where: { id: user.id } });
      }
    });

    it("the category cell and its label stay as the import left them", async () => {
      const F = fresh();
      const category = `Snacks ${F}`;
      const { id: categoryId } = await prisma.productCategory.create({
        data: { tenantId, name: category } as never,
      });
      const { rows } = await two(F);
      const file = `Item Name,SKU,Category,Family,Variant Name\n,${F}-1,${category},${F},12oz\n`;
      const out = await run(file);
      expect((await undo(out)).done).toEqual([rows[0].id]);
      const p = await prisma.product.findUniqueOrThrow({ where: { id: rows[0].id } });
      const labels = await prisma.productCategoryLabel.findMany({ where: { productId: p.id } });
      expect([p.parentProductId, p.category, labels.map((l) => l.categoryId)]).toEqual([
        null,
        category,
        [categoryId],
      ]);
    });

    describe("labels with a selling rule (no sale to CA)", () => {
      const buyers: Record<string, string> = {};
      let engine: SellingRestrictionsService;
      let admin: ProductLabelsAdminService;
      beforeAll(async () => {
        const labels = new ProductLabelsService(prisma);
        engine = new SellingRestrictionsService(prisma, labels);
        admin = new ProductLabelsAdminService(prisma, new AuditService(prisma), labels);
        await prisma.systemConfig.create({
          data: { tenantId, key: "selling_restrictions.enabled", value: "true" },
        });
        for (const state of ["CA", "TX"]) {
          const email = `${randomUUID()}@acme.test`;
          // eslint-disable-next-line no-await-in-loop
          const user = await prisma.user.create({
            data: { tenantId, email, username: email, password: "x", role: "CUSTOMER" },
          });
          // eslint-disable-next-line no-await-in-loop
          const { id: customerId } = await prisma.customer.create({
            data: { tenantId, userId: user.id, businessName: `Acme ${state}`, contactName: "A" },
          });
          const at = { line1: "1 Test St", city: "Testville", state, zip: "00000" };
          const kind = { stateCode: state, isDefault: true, addressType: "BILLING" as const };
          // eslint-disable-next-line no-await-in-loop
          await prisma.customerAddress.create({ data: { tenantId, customerId, ...at, ...kind } });
          buyers[state] = customerId;
        }
      });

      /** A label with a rule on it. */
      const ruled = async (name: string) => {
        const { id: categoryId } = await prisma.productCategory.create({
          data: { tenantId, name },
        });
        const effectiveFrom = new Date("2026-01-01T00:00:00Z");
        const rule = { jurisdiction: "STATE" as const, states: ["CA"], reason: name };
        await prisma.sellingRestriction.create({
          data: { tenantId, categoryId, ...rule, effectiveFrom },
        });
        return categoryId;
      };
      const put = (productId: string, categoryId: string) =>
        prisma.productCategoryLabel.create({
          data: { tenantId, productId, categoryId, mode: "INCLUDE" },
        });
      const mayBuy = async (productId: string, state = "CA") => {
        const { outcome } = await tenantCtx.run(tenantId, () =>
          engine.checkLinesSellable({
            tenantId,
            customerId: buyers[state],
            lines: [{ productId, qtyDelta: 1 }],
            channel: "STAFF",
            fulfilmentKind: "DELIVERY",
          }),
        );
        return outcome;
      };
      /** One product on its own, a family that carries the label, and the file that moves it there. */
      const world = async (category?: string) => {
        const F = fresh();
        const name = `Snacks ${F}`;
        const categoryId = await ruled(name);
        const family = await fam(F);
        await put(family.id, categoryId);
        const p = await seed(`${F}-1`, `${F} 12oz`, category ? { category: name } : {});
        const file = `${HEAD},${F}-1,,${F},12oz\n`;
        return { F, name, categoryId, family, p, file };
      };

      it("a. the label comes only from the family: it goes with it", async () => {
        const { p, file } = await world();
        const both = async () => [await mayBuy(p.id), await mayBuy(p.id, "TX")];
        const before = await both();
        const out = await run(file);
        const after = await both();
        await undo(out);
        expect({ before, after, undone: await both() }).toEqual({
          before: ["ALLOW", "ALLOW"],
          after: ["BLOCK", "ALLOW"],
          undone: ["ALLOW", "ALLOW"],
        });
      });

      it("b. the product has the label itself as well: it stays", async () => {
        const { p, file, categoryId } = await world();
        await put(p.id, categoryId);
        const before = await mayBuy(p.id);
        const out = await run(file);
        const after = await mayBuy(p.id);
        expect((await undo(out)).done).toEqual([p.id]);
        expect([before, after, await mayBuy(p.id)]).toEqual(["BLOCK", "BLOCK", "BLOCK"]);
      });

      it("c. the file changes the category to the one the label names: that label stays", async () => {
        const { F, name, p } = await world();
        const before = await mayBuy(p.id);
        const out = await run(
          `Item Name,SKU,Category,Family,Variant Name\n,${F}-1,${name},${F},12oz\n`,
        );
        const after = await mayBuy(p.id);
        expect((await undo(out)).done).toEqual([p.id]);
        expect([before, after, await mayBuy(p.id)]).toEqual(["ALLOW", "BLOCK", "BLOCK"]);
      });

      it("d. the cell says the category it had, without its label: none again", async () => {
        const { F, name, p } = await world("same");
        const before = await mayBuy(p.id);
        const out = await run(
          `Item Name,SKU,Category,Family,Variant Name\n,${F}-1,${name},${F},12oz\n`,
        );
        const after = await mayBuy(p.id);
        expect((await undo(out)).done).toEqual([p.id]);
        expect([before, after, await mayBuy(p.id)]).toEqual(["ALLOW", "BLOCK", "ALLOW"]);
      });

      /** The labels that reach a product, its own and its family's. */
      const reach = async (id: string) => {
        const { parentProductId } = await prisma.product.findUniqueOrThrow({ where: { id } });
        const on = [id, ...(parentProductId ? [parentProductId] : [])];
        const rows = await prisma.productCategoryLabel.findMany({
          where: { productId: { in: on }, mode: "INCLUDE" },
        });
        return [...new Set(rows.map((l) => l.categoryId))].sort();
      };

      it("e. from A to B, each with a label: back in A with A's, without B's", async () => {
        const [a, b] = [await world(), await world()];
        const inA = { parentProductId: a.family.id, kind: "VARIANT", variantName: "Mint" };
        const p = await seed(`${a.F}-2`, `${a.F} - Mint`, { ...inA, nameIsWhole: true });
        const before = [await reach(p.id), await mayBuy(p.id)];
        const out = await run(`${HEAD},${a.F}-2,,${b.F},Mint\n`);
        const after = [await reach(p.id), await mayBuy(p.id)];
        expect((await undo(out)).done).toEqual([p.id]);
        expect({ before, after, undone: [await reach(p.id), await mayBuy(p.id)] }).toEqual({
          before: [[a.categoryId], "BLOCK"],
          after: [[a.categoryId, b.categoryId].sort(), "BLOCK"],
          undone: [[a.categoryId], "BLOCK"],
        });
        expect((await place(p.id))[4]).toBe(a.family.id);
      });

      it("f. made by the import in the family: it keeps the label on its own", async () => {
        const { F } = await world();
        const out = await run(`${HEAD}${F} Zero,${F}-N,4,${F},Zero\n`);
        const p = await prisma.product.findFirstOrThrow({ where: { tenantId, sku: `${F}-N` } });
        const after = await mayBuy(p.id);
        expect((await undo(out)).done).toEqual([p.id]);
        expect([after, await mayBuy(p.id), (await place(p.id))[4]]).toEqual([
          "BLOCK",
          "BLOCK",
          null,
        ]);
      });

      it("g. a person puts the same label on it after the import: it stays", async () => {
        const { p, file, categoryId } = await world();
        const before = await mayBuy(p.id);
        const out = await run(file);
        const user = { sub: "user-1", username: "acme", role: "TENANT_ADMIN", tenantId };
        await tenantCtx.run(tenantId, () =>
          admin.setLabel(p.id, categoryId, { mode: "INCLUDE" }, user as never),
        );
        const after = await mayBuy(p.id);
        expect((await undo(out)).done).toEqual([p.id]);
        expect([before, after, await mayBuy(p.id)]).toEqual(["ALLOW", "BLOCK", "BLOCK"]);
      });

      it("h. a person gives it another regulated type after the import: the type's label stays", async () => {
        const { name, p, file } = await world();
        const before = await mayBuy(p.id);
        const out = await run(file);
        const type = await prisma.trackedCategory.create({
          data: { tenantId, name: `Type ${name}` },
        });
        const sub = await prisma.trackedSubcategory.create({
          data: { tenantId, trackedCategoryId: type.id, name },
        });
        const change = { trackedCategoryId: type.id, trackedSubcategoryId: sub.id };
        await tenantCtx.run(tenantId, () =>
          products.update(p.id, change as never, { packPrecondition: "internal" }),
        );
        const after = await mayBuy(p.id);
        expect((await undo(out)).done).toEqual([p.id]);
        expect([before, after, await mayBuy(p.id)]).toEqual(["ALLOW", "BLOCK", "BLOCK"]);
      });

      it("i. Undo twice: the second changes no label", async () => {
        const { p, file } = await world();
        const out = await run(file);
        await undo(out);
        const rows = () => prisma.auditLog.count({ where: { tenantId, entityId: p.id } });
        const was = [await rows(), await reach(p.id)];
        expect((await undo(out)).done).toEqual([p.id]);
        expect([await rows(), await reach(p.id)]).toEqual(was);
        expect(was[1]).toEqual([]);
      });

      describe("j. a second import moves it again", () => {
        const twice = async () => {
          const [a, b] = [await world(), await world()];
          const before = await place(a.p.id);
          const first = await run(a.file);
          const inA = await place(a.p.id);
          const second = await run(`${HEAD},${a.F}-1,,${b.F},12oz\n`);
          return { a, b, p: a.p, before, inA, first, second };
        };

        it("the second back, then the first: as it was, but the label the second move kept stays", async () => {
          const { a, p, before, inA, first, second } = await twice();
          expect((await undo(second)).done).toEqual([p.id]);
          expect(await place(p.id)).toEqual(inA);
          expect(await reach(p.id)).toEqual([a.categoryId]);
          expect((await undo(first)).done).toEqual([p.id]);
          expect(await place(p.id)).toEqual(before);
          // The move from A to B made A's label the product's own (a ban survives a move). That row looks the same as one a
          // person set, so no Undo takes it off.
          expect([await reach(p.id), await mayBuy(p.id)]).toEqual([[a.categoryId], "BLOCK"]);
        });

        it("only the first: it stays where the second put it, and is listed", async () => {
          const { b, p, first } = await twice();
          const was = [await place(p.id), await reach(p.id)];
          const { done, kept } = await undo(first);
          expect([done, kept]).toEqual([
            [],
            [expect.objectContaining({ id: p.id, reason: expect.stringContaining("changed") })],
          ]);
          expect([await place(p.id), await reach(p.id)]).toEqual(was);
          expect((await place(p.id))[4]).toBe(b.family.id);
        });
      });
    });

    it("the history row can't be written: the import stands, and no Undo is offered", async () => {
      const F = fresh();
      const { rows, lines } = await two(F);
      const broken = jest.spyOn(prisma.auditLog, "create").mockRejectedValue(new Error("down"));
      try {
        const out = await run(HEAD + lines);
        expect([out.updated, out.skippedRows, out.familyJoin]).toEqual([2, [], undefined]);
      } finally {
        broken.mockRestore();
      }
      expect((await place(rows[0].id))[4]).toBe((await heading(F))!.id);
    });

    it("MEASURE: time and queries of an import and its Undo (1,000 rows: RF_MEASURE_ROWS=1000)", async () => {
      const N = Number(process.env.RF_MEASURE_ROWS ?? 100);
      const F = fresh();
      const lines: string[] = [];
      for (let i = 0; i < N; i++) {
        // eslint-disable-next-line no-await-in-loop
        await seed(`${F}-${i}`, `${F} Item ${i}`);
        lines.push(`,${F}-${i},,${F} ${i % 10},V${i}`);
      }
      const sent = jest.spyOn(Client.prototype, "query");
      const timed = async <T>(what: string, work: () => Promise<T>) => {
        sent.mockClear();
        const t0 = Date.now();
        const answer = await work();
        const took = `${Date.now() - t0} ms, ${sent.mock.calls.length} queries`;
        // eslint-disable-next-line no-console
        console.log(`W-4027 ${what}, ${N} rows in 10 families: ${took}`);
        return answer;
      };
      try {
        const out = await timed("import", () => run(`${HEAD}${lines.join("\n")}\n`));
        expect(out.updated).toBe(N);
        expect((await timed("Undo", () => undo(out))).done).toHaveLength(N);
      } finally {
        sent.mockRestore();
      }
    }, 300_000);

    it("the preview writes nothing, and a row that fails has no link row", async () => {
      const F = fresh();
      const { rows, lines } = await two(F);
      const all = () => prisma.auditLog.count({ where: { tenantId } });
      const was = await all();
      await run(HEAD + lines, true);
      expect([await all(), await heading(F)]).toEqual([was, null]);
      await seed(`${F}-9`, `${F} Other`, { barcode: `${F}-B` });
      const file =
        "Item Name,SKU,Barcode,Family,Variant Name\n" +
        `,${F}-1,${F}-B,${F},12oz\n,${F}-2,,${F},1L\n`;
      const out = await run(file);
      expect(out.skippedRows.map((r) => r.row)).toEqual([1]);
      const linked = await prisma.auditLog.findMany({
        where: {
          tenantId,
          action: "product.family_assigned",
          entityId: { in: rows.map((r) => r.id) },
        },
      });
      expect(linked.map((l) => [l.entityId, !!(l.meta as { linkId?: string }).linkId])).toEqual([
        [rows[1].id, true],
      ]);
    });

    it("a product the import made in a family stays, on its own, under its whole name", async () => {
      const F = fresh();
      const out = await run(`${HEAD}${F} Zero,${F}-N,4,${F},Zero\n`);
      const p = await prisma.product.findFirstOrThrow({ where: { tenantId, sku: `${F}-N` } });
      expect((await undo(out)).done).toEqual([p.id]);
      expect(await place(p.id)).toEqual([`${F} Zero`, null, false, "STANDARD", null]);
      const now = await prisma.product.findUniqueOrThrow({ where: { id: p.id } });
      expect([now.isActive, Number(now.pricePerUnit)]).toEqual([true, 4]);
      expect((await heading(F))?.isActive).toBe(false);
    });

    it("a row with a new name and a family: Undo gives the name before the import", async () => {
      const F = fresh();
      const { rows } = await two(F);
      const out = await run(`${HEAD}${F} Can 12oz,${F}-1,6,${F},12oz\n`);
      expect((await place(rows[0].id))[0]).toBe(`${F} Can 12oz`);
      expect((await undo(out)).done).toEqual([rows[0].id]);
      expect(await place(rows[0].id)).toEqual([`${F} 12oz`, null, false, "STANDARD", null]);
    });

    describe("two imports, undone in either order", () => {
      /** X makes the family A for two products, Y moves both on to the new family B. */
      const both = async () => {
        const [A, B] = [fresh(), fresh()];
        const { rows, lines } = await two(A);
        const ids = rows.map((r) => r.id);
        const alone = await Promise.all(ids.map(place));
        const x = await run(HEAD + lines);
        const inA = await Promise.all(ids.map(place));
        const y = await run(`${HEAD},${A}-1,8,${B},12oz\n,${A}-2,9,${B},1L\n`);
        expect((await place(ids[0]))[4]).toBe((await heading(B))!.id);
        return { A, B, ids, alone, inA, x, y };
      };
      const places = (ids: string[]) => Promise.all(ids.map(place));
      const isOn = async (F: string) => (await heading(F))?.isActive;
      const history = () => prisma.auditLog.count({ where: { tenantId } });
      const remove = (id: string) => tenantCtx.run(tenantId, () => products.remove(id));

      it("the first, then the second: back in A, which is on again; then the first once more", async () => {
        const { A, B, ids, alone, inA, x, y } = await both();
        const worth = async () =>
          (
            await prisma.product.findMany({ where: { id: { in: ids } }, orderBy: { id: "asc" } })
          ).map((p) => [
            p.pricePerUnit,
            p.priceTier2,
            p.standardCost,
            p.currentStock,
            p.unitsPerBox,
          ]);
        const was = await worth();
        expect((await undo(x)).kept).toHaveLength(2);
        expect(await isOn(A)).toBe(false);
        expect((await last()).last).toMatchObject({ linkId: y.familyJoin!.linkId, products: 2 });
        const { done, kept } = await undo(y);
        expect([done.length, kept]).toEqual([2, []]);
        expect(await places(ids)).toEqual(inA);
        expect([await isOn(A), await isOn(B)]).toEqual([true, false]);

        // the same press again writes nothing
        const rows = [await history(), await heading(A)];
        expect((await undo(y)).done).toHaveLength(2);
        expect([await history(), await heading(A)]).toEqual(rows);

        // and the older one behind it is in reach again
        expect((await last()).last).toMatchObject({ linkId: x.familyJoin!.linkId, products: 2 });
        expect((await undo(x)).done).toHaveLength(2);
        expect(await places(ids)).toEqual(alone);
        expect(await isOn(A)).toBe(false);
        expect(await worth()).toEqual(was);
      });

      it("the second, then the first, as before: no heading is switched on", async () => {
        const { A, B, ids, alone, inA, x, y } = await both();
        const on = () =>
          prisma.auditLog.count({ where: { tenantId, action: "product.family.reactivated" } });
        const was = await on();
        expect((await undo(y)).done).toHaveLength(2);
        expect([await places(ids), await isOn(A)]).toEqual([inA, true]);
        expect((await undo(x)).done).toHaveLength(2);
        expect(await places(ids)).toEqual(alone);
        expect([await isOn(A), await isOn(B), await on()]).toEqual([false, false, was]);
      });

      it.each([
        ["before the first Undo", false],
        ["after it, when a person had switched it on again", true],
      ])("a heading a person archived %s stays archived", async (_c, isAfter) => {
        const { A, ids, x, y } = await both();
        const { id } = (await heading(A))!;
        if (isAfter) {
          await undo(x);
          await tenantCtx.run(tenantId, () =>
            products.update(id, { isActive: true } as never, { packPrecondition: "internal" }),
          );
        }
        expect(await isOn(A)).toBe(true);
        await remove(id);
        if (!isAfter) await undo(x);
        const was = await places(ids);
        const { done, kept } = await undo(y);
        expect([done, kept.map((k) => k.reason)]).toEqual([
          [],
          Array(2).fill("The parent product is inactive"),
        ]);
        expect([await places(ids), await isOn(A)]).toEqual([was, false]);
      });

      it("its name is another product's now: it stays archived, and the reason names it", async () => {
        const { A, ids, x, y } = await both();
        await undo(x);
        await seed(`${A}-T`, A);
        const was = await places(ids);
        const { done, kept } = await undo(y);
        expect(done).toEqual([]);
        for (const k of kept) expect(k.reason).toContain("already");
        expect([await places(ids), await isOn(A)]).toEqual([was, false]);
      });

      it("another tab's Undo of the same press switches it on first: already on, and nothing stays behind", async () => {
        const { A, B, ids, inA, x, y } = await both();
        await undo(x);
        const real = families.reactivateFamilyContainer.bind(families);
        const spy = jest
          .spyOn(families, "reactivateFamilyContainer")
          .mockImplementationOnce(async (...args) => {
            await real(...args); // the other tab, between this one's look and its switch
            return real(...args);
          });
        try {
          const { done, kept } = await undo(y);
          expect([done.length, kept]).toEqual([2, []]);
        } finally {
          spy.mockRestore();
        }
        expect(await places(ids)).toEqual(inA);
        expect([await isOn(A), await isOn(B)]).toEqual([true, false]);
      });

      it("nothing came back to it: archived again", async () => {
        const { A, ids, x, y } = await both();
        await undo(x);
        const other = await fam(fresh());
        const assignments = ids.map((id, i) => ({ id, variantName: `V${i}` }));
        await tenantCtx.run(tenantId, () =>
          links.link({ parentProductId: other.id, assignments } as never, actor),
        );
        expect((await undo(y)).kept).toHaveLength(2);
        expect(await isOn(A)).toBe(false);
      });
    });
  });

  describe("W-4043: a new variant takes the main product's own mark, else the one all active variants share", () => {
    const H = "Item Name,SKU,Rate,Tobacco,Family,Variant Name\n";
    const PLAIN = { isTobacco: false, trackedCategoryId: null as string | null };
    const CLASS = "A family's items must share their regulated category.";
    const ADDON = "This is a tobacco family. Adding to it needs the Regulated items add-on.";
    const NOTE = "takes its family's mark";
    /** T tobacco, V another type, L / L0 a renamed Tobacco type with and without the flag, O the flag without a type. */
    let M: Record<"P" | "T" | "V" | "L" | "L0" | "O", typeof PLAIN>;
    beforeAll(async () => {
      const type = async (name: string) =>
        (await prisma.trackedCategory.create({ data: { tenantId, name } })).id;
      const leaf = await type("Acme Leaf");
      M = {
        P: PLAIN,
        T: { isTobacco: true, trackedCategoryId: await type("Tobacco") },
        V: { isTobacco: false, trackedCategoryId: await type("Acme Vape") },
        L: { isTobacco: true, trackedCategoryId: leaf },
        L0: { isTobacco: false, trackedCategoryId: leaf },
        O: { isTobacco: true, trackedCategoryId: null },
      };
    });
    type Mark = keyof typeof M;

    let seq = 0;
    const fresh = () => `${RUN} M${++seq}`;
    /** Its own SKU: two invented ones (three letters and four hex digits) can be the same. */
    const ownSku = () => `${RUN}-S${++seq}`;
    const actor = { actorId: "user-1", actorName: null };
    const as = <R>(fn: () => Promise<R>) => tenantCtx.run(tenantId, fn);
    const mark = async (where: Record<string, unknown>) => {
      const p = await prisma.product.findFirstOrThrow({ where: { tenantId, ...where } });
      const isIt = (m: typeof PLAIN) =>
        m.isTobacco === p.isTobacco && m.trackedCategoryId === p.trackedCategoryId;
      return Object.entries(M).find(([, m]) => isIt(m))?.[0] ?? "?";
    };
    const product = (F: string, n: number | string, m: Mark = "T") =>
      seed(`${F}-${n}`, `${F} ${n}`, M[m]);
    const main = (name: string) =>
      prisma.product.findFirstOrThrow({ where: { tenantId, name, kind: "FAMILY" } });
    /** A family that is there: its own mark, and its active variants' marks. */
    const family = async (own: Mark, variants: Mark[]) => {
      const F = fresh();
      const { id } = await seed(`${F}-FAM`, F, { kind: "FAMILY", sku: null, ...M[own] });
      for (const [i, m] of variants.entries()) {
        const at = { parentProductId: id, kind: "VARIANT", variantName: `V${i}` };
        await seed(`${F}-${i}`, `${F} V${i}`, { ...at, ...M[m] });
      }
      return { F, id };
    };
    const line = (F: string, n: string, cell = "", f = F) =>
      `${F} ${n},${F}-${n},4,${cell},${f},${n}\n`;
    const move = (F: string, ...ns: number[]) =>
      H + ns.map((n) => `,${F}-${n},,,${F},V${n}\n`).join("");
    const row = (out: Awaited<ReturnType<typeof run>>, n: number) =>
      out.rows.find((r) => r.row === n)!;
    /** Preview and save, which must say the same. */
    const both = async (csv: string) => {
      const plan = await run(csv, true);
      const out = await run(csv);
      expect(JSON.stringify(out.rows)).toBe(JSON.stringify(plan.rows));
      return out;
    };

    const page = (parentProductId: string, over: Record<string, unknown> = {}) => {
      const dto = { name: "New", variantName: "New", unit: "each", pricePerUnit: "4.00" };
      return as(() =>
        products.create({ ...dto, sku: ownSku(), ...over, parentProductId } as never, {
          reparentVia: "editor",
        }),
      );
    };
    const byFile = async (F: string, cell: string) => {
      const out = await both(H + line(F, "New", cell));
      return out.skippedRows[0]?.reason;
    };
    const DOORS: Record<string, (F: string, id: string) => Promise<unknown>> = {
      page: (_F, id) => page(id),
      table: (_F, id) =>
        as(() =>
          families.updateVariants(
            id,
            { add: [{ name: "New", pricePerUnit: "4.00" }] } as never,
            "user-1",
          ),
        ),
      split: async (_F, id) => {
        const parent = await prisma.product.findUniqueOrThrow({ where: { id } });
        const stock = new InventoryService(prisma as never, {} as never) as any;
        stock.generateVariantSku = ownSku;
        return as(() =>
          prisma.tenantTransaction((tx) => stock.createVariantRowInTx(tx, parent, "New")),
        );
      },
      scan: (_F, id) =>
        as(() =>
          new VariantResolutionService(prisma, products, {} as never).createVariant({
            parentProductId: id,
            variantName: "New",
            sku: ownSku(),
          }),
        ),
      blank: (F) => byFile(F, ""),
      yes: (F) => byFile(F, "Yes"),
    };
    /** What a new variant gets by each door, each in a family of its own; no door changes the main or the others. */
    const byDoor = async (own: Mark, variants: Mark[], doors = Object.keys(DOORS)) => {
      const got: Record<string, string> = {};
      for (const door of doors) {
        const { F, id } = await family(own, variants);
        const res = await DOORS[door](F, id).catch((e) => String(e.status ?? e));
        got[door] =
          typeof res === "string" ? res : await mark({ parentProductId: id, variantName: "New" });
        expect([door, await mark({ id })]).toEqual([door, own]);
        for (const [i, m] of variants.entries()) expect(await mark({ sku: `${F}-${i}` })).toBe(m);
      }
      return got;
    };
    const roads = (all: string, file: Partial<Record<"blank" | "yes", string>> = {}) => ({
      ...{ page: all, table: all, split: all, scan: all, blank: all, yes: all },
      ...file,
    });
    const allFile = (v: string) => ({ blank: v, yes: v });

    const ROWS: [Mark, Mark[], ReturnType<typeof roads>][] = [
      // the main's own mark comes first; a file's row still has to match the variants, as on master
      ["T", [], roads("T")],
      ["T", ["T"], roads("T")],
      ["T", ["P"], roads("T", allFile(CLASS))],
      ["T", ["T", "P"], roads("T")],
      ["V", ["V"], roads("V")],
      ["L", [], roads("L")],
      ["L", ["L"], roads("L")],
      ["L", ["L0"], roads("L")],
      // no mark on the main: what the variants share
      ["P", ["T"], roads("T")],
      ["P", ["V"], roads("V", { yes: CLASS })],
      ["P", ["L"], roads("L", { yes: CLASS })],
      ["P", ["L", "L0"], roads("L", { yes: "T" })],
      ["P", ["O"], roads("O", { yes: CLASS })],
      // they share none: as on master
      ["P", [], roads("P", { yes: "T" })],
      ["P", ["P"], roads("P", { yes: CLASS })],
      ["P", ["T", "P"], roads("P", { yes: "T" })],
      ["P", ["T", "V"], roads("P", { yes: "T" })],
    ];

    it.each(ROWS)("main %s, variants %j", async (own, variants, want) => {
      expect(await byDoor(own, variants)).toEqual(want);
    });

    // on master's code these give the same: a No is skipped where it is skipped there, else saved as it is there
    const HINT = "Set Tobacco to Yes to add this to a tobacco family.";
    const NO: [Mark, Mark[], string][] = [
      ["T", [], "T"],
      ["T", ["T"], "T"],
      ["T", ["P"], CLASS],
      ["T", ["T", "P"], "T"],
      ["V", ["V"], "V"],
      ["L", [], "L0"],
      ["L", ["L"], HINT],
      ["L", ["L0"], "L0"],
      ["P", ["T"], HINT],
      ["P", ["V"], CLASS],
      ["P", ["L"], HINT],
      ["P", ["L", "L0"], "P"],
      ["P", ["O"], HINT],
      ["P", [], "P"],
      ["P", ["P"], "P"],
      ["P", ["T", "P"], "P"],
      ["P", ["T", "V"], "P"],
    ];
    it.each(NO)("a No goes as on master: main %s, variants %j: %s", async (own, variants, want) => {
      const { F } = await family(own, variants);
      const out = await both(H + line(F, "New", "No"));
      const isSaved = want.length < 3;
      expect(out.skippedRows.map((r) => r.reason)).toEqual(isSaved ? [] : [want]);
      if (!isSaved) return;
      expect(await mark({ sku: `${F}-New` })).toBe(want);
      expect(row(out, 1).changes).toMatchObject({ isTobacco: { from: null, to: false } });
      expect(row(out, 1).notes).toBeUndefined();
    });

    it("a No goes as on master, also beside other rows", async () => {
      const plain = await family("P", ["P"]);
      await run(`${H},${plain.F}-0,,Yes,,\n${line(plain.F, "New", "No")}`);
      expect(await mark({ sku: `${plain.F}-New` })).toBe("P");

      // all set to No: the plan judges by the marks from before the file
      const { F } = await family("P", ["T"]);
      const all = `${H},${F}-0,,No,,\n${line(F, "New", "No")}`;
      expect((await run(all)).skippedRows.map((r) => r.reason)).toEqual([HINT]);
      const main = await family("T", ["T"]);
      await prisma.product.update({ where: { id: main.id }, data: { sku: `${main.F}-MAIN` } });
      const rows = `,${main.F}-MAIN,,No,,\n,${main.F}-0,,No,,\n${line(main.F, "New", "No")}`;
      expect((await run(H + rows)).skippedRows).toEqual([]);
      expect(await mark({ sku: `${main.F}-New` })).toBe("P");

      // the same file twice, one more row the second time
      const twice = await family("P", ["T"]);
      const csv = H + line(twice.F, "New", "No");
      expect((await run(csv)).skippedRows).toHaveLength(1);
      const again = await run(csv + line(twice.F, "Next", "No"));
      expect(again.skippedRows.map((r) => r.reason)).toEqual([HINT, HINT]);

      // after a product that leaves the type named Tobacco, and after a blank row under a renamed type
      const G = fresh();
      await product(G, 1);
      const left = await both(`${H},${G}-1,,No,${G},V1\n${line(G, "New", "No")}`);
      expect(left.skippedRows.map((r) => r.reason)).toEqual([CLASS]);
      const leaf = await family("L", []);
      const two = await both(H + line(leaf.F, "One") + line(leaf.F, "New", "No"));
      expect(two.skippedRows).toEqual([]);
      expect(await mark({ sku: `${leaf.F}-New` })).toBe("L0");
    });

    it.each<[Mark, string, Mark]>([
      ["P", "Yes", "T"],
      ["T", "No", "P"],
      ["P", "", "P"],
      ["T", "", "T"],
    ])(
      "an empty family the file switches on again, main %s, its cell %j: a blank new row gets %s",
      async (own, cell, want) => {
        const F = fresh();
        await product(F, 1, "P");
        const made = await run(move(F, 1));
        await as(() => links.undo({ linkId: made.familyJoin!.linkId }, actor));
        const { id } = await main(F);
        await prisma.product.update({ where: { id }, data: { sku: `${F}-MAIN`, ...M[own] } });
        const out = await run(H + (cell && `,${F}-MAIN,,${cell},,\n`) + line(F, "New"));
        expect(out.skippedRows).toEqual([]);
        expect(await main(F)).toMatchObject({ id, isActive: true });
        expect(await mark({ sku: `${F}-New` })).toBe(want);
      },
    );

    describe("without the tobacco add-on", () => {
      let addon: jest.SpyInstance;
      beforeAll(() => {
        Object.assign(importService, {
          requirementLabels: { labels: async () => ({ TOBACCO_DEALER: "Regulated items" }) },
        });
        addon = jest.spyOn(products as any, "assertCanFlagTobacco");
        addon.mockImplementation(async (on: unknown) => {
          if (on === true) throw new ForbiddenException({ code: "ADDON_REQUIRED", message: "no" });
        });
      });
      afterAll(() => {
        addon.mockRestore();
        Object.assign(importService, { requirementLabels: undefined });
      });
      // as above, but a file's row under an unmarked main of marked variants does what it does on master
      it.each<[Mark, Mark[], string, string]>([
        ["T", [], "T", "T"],
        ["T", ["T"], "T", "T"],
        ["T", ["P"], "T", CLASS],
        ["P", ["T"], "T", ADDON],
        ["P", ["V"], "V", CLASS],
        ["P", ["L", "L0"], "L", "L"],
        ["P", [], "P", "P"],
        ["P", ["P"], "P", "P"],
        ["P", ["T", "P"], "P", "P"],
      ])("main %s, variants %j: others %s, file %s", async (own, variants, all, blank) => {
        const doors = ["page", "table", "split", "scan", "blank"];
        expect(await byDoor(own, variants, doors)).toEqual({
          ...{ page: all, table: all, split: all, scan: all },
          blank,
        });
      });

      it("a file's Yes isn't read, so it doesn't count for a blank new row", async () => {
        const { F } = await family("P", ["P"]);
        const csv = H + of(`${F}-0`, "Yes") + line(F, "New");
        expect(JSON.stringify(await both(csv))).not.toContain(NOTE);
        expect([await mark({ sku: `${F}-0` }), await mark({ sku: `${F}-New` })]).toEqual([
          "P",
          "P",
        ]);
      });
    });

    it("archived variants don't count, and a cleared one is plain", async () => {
      for (const isArchived of [true, false]) {
        const { id } = await family("P", ["T", "T"]);
        await prisma.product.updateMany({
          where: { tenantId, parentProductId: id },
          data: isArchived ? { isActive: false } : M.P,
        });
        await page(id);
        expect(await mark({ parentProductId: id, variantName: "New" })).toBe("P");
      }
    });

    it("the product page's own choice wins, as on master: a Yes, and a type left empty on purpose", async () => {
      const [a, b] = [await family("P", ["V"]), await family("P", ["T"])];
      await page(a.id, { isTobacco: true });
      await page(b.id, { trackedCategoryId: null });
      expect(await mark({ parentProductId: a.id, variantName: "New" })).toBe("T");
      expect(await mark({ parentProductId: b.id, variantName: "New" })).toBe("P");
    });

    it("a client that sends isTobacco false gets the siblings' mark: only a file's No gives none", async () => {
      const { id } = await family("P", ["T"]);
      await page(id, { isTobacco: false });
      expect(await mark({ parentProductId: id, variantName: "New" })).toBe("T");
    });

    it("the table gives a new variant all its main has: type, subcategory and the report fields", async () => {
      const { F, id } = await family("T", []);
      const { trackedCategoryId } = M.T;
      const sub = await prisma.trackedSubcategory.create({
        data: { tenantId, trackedCategoryId: trackedCategoryId!, name: `${F} Mint` },
      });
      const report = { regItemType: "1", regUomCase: "CS", regUomUnit: "CP" };
      const all = { ...M.T, trackedSubcategoryId: sub.id, ...report };
      await prisma.product.update({ where: { id }, data: { ...all, category: sub.name } });
      await DOORS.table(F, id);
      const v = await prisma.product.findFirst({ where: { tenantId, parentProductId: id } });
      expect(v).toMatchObject(all);
    });

    it("the file's note: on a blank row that is saved with a mark, and its advice holds", async () => {
      const next =
        "If that is wrong, fill in Tobacco and give the row another Family, then import again.";
      for (const isImported of [false, true]) {
        const { F } = await family("P", ["T"]);
        const G = fresh();
        const plan = JSON.stringify(row(await run(H + line(F, "New"), !isImported), 1));
        for (const s of [NOTE, next, '"isTobacco":{"from":null,"to":true}'])
          expect(plan).toContain(s);
        await run(H + line(F, "New", "No", G));
        expect([await mark({ sku: `${F}-New` }), await mark({ name: G })]).toEqual(["P", "P"]);
      }
      const { F } = await family("P", ["P"]);
      expect(JSON.stringify(await run(H + line(F, "New")))).not.toContain(NOTE);
    });

    const of = (sku: string, cell: string) => (cell ? `,${sku},,${cell},,\n` : "");
    /** The mark and the note of a blank new row, which the preview, the result and the saved product must share. */
    const blankGets = async (csv: string, F: string, n: number, want: Mark) => {
      const out = await both(csv);
      const { changes, notes } = row(out, n);
      expect([out.skippedRows, await mark({ sku: `${F}-New` })]).toEqual([[], want]);
      const yes = M[want].isTobacco ? { from: null, to: true } : undefined;
      expect([changes?.isTobacco, JSON.stringify(notes ?? "").includes(NOTE)]).toEqual([
        yes,
        !!yes,
      ]);
    };

    // the family as the file leaves it, wherever the new row stands; when it is mixed then, the mark it had before
    it.each<[Mark, Mark[], string, string[], Mark]>([
      ["P", ["T", "T"], "", ["No", ""], "T"],
      ["P", ["T", "T"], "", ["No", "No"], "P"],
      ["P", ["P", "P"], "", ["Yes", "Yes"], "T"],
      ["P", ["P", "P"], "", ["Yes", ""], "P"],
      ["P", ["P", "P"], "Yes", ["", ""], "T"],
      ["P", ["V", "V"], "", ["Yes", "Yes"], "T"],
      ["P", ["T", "V"], "", ["", "Yes"], "T"],
      ["P", ["L", "L"], "", ["No", "No"], "L0"],
      ["P", ["L", "L0"], "", ["No", ""], "L0"],
      ["T", ["T", "T"], "No", ["", ""], "T"],
      ["T", ["T", "T"], "No", ["No", "No"], "P"],
      ["T", ["T", "P"], "No", ["", ""], "T"],
      ["V", ["V", "V"], "No", ["", ""], "V"],
    ])(
      "a file changes the marks of a saved family, main %s, variants %j (cells %j, %j): a blank new row, below or above, gets %s",
      async (own, variants, mainCell, cells, want) => {
        for (const isBelow of [true, false]) {
          const { F } = await family(own, variants);
          const main = mainCell && `${F},,,${mainCell},,\n`; // found by its name
          const rows = main + cells.map((c, i) => of(`${F}-${i}`, c)).join("");
          const at = isBelow ? rows.split("\n").length : 1;
          const csv = H + (isBelow ? rows + line(F, "New") : line(F, "New") + rows);
          await blankGets(csv, F, at, want);
        }
      },
    );

    it("a main with a subcategory set to No: a blank new row above it is saved, without the subcategory", async () => {
      const { F, id } = await family("T", ["T"]);
      const { trackedCategoryId } = M.T;
      const sub = await prisma.trackedSubcategory.create({
        data: { tenantId, trackedCategoryId: trackedCategoryId!, name: `${F} Mint` },
      });
      await prisma.product.update({ where: { id }, data: { trackedSubcategoryId: sub.id } });
      const csv = `${H}${line(F, "New")}${F},,,No,,\n${of(`${F}-0`, "No")}`;
      await blankGets(csv, F, 1, "P");
      const made = await prisma.product.findFirst({ where: { tenantId, sku: `${F}-New` } });
      expect(made?.trackedSubcategoryId).toBeNull();
    });

    it.each<[Mark, string, Mark]>([
      ["L0", "", "L"],
      ["T", "No", "P"],
      ["T", "No", "T"],
    ])(
      "a saved product is judged as on master: %s, cell %j, into a family of %s is skipped",
      async (m, cell, other) => {
        const { F } = await family("P", [other]);
        await product(F, 9, m);
        const out = await both(`${H},${F}-9,,${cell},${F},V9\n`);
        expect(out.skippedRows.map((r) => r.reason)).toEqual([CLASS]);
      },
    );

    it.each(["the main", "its variant"])(
      "a percent sign and an underscore are literal: the file's Yes finds %s by its name, not one that looks like it",
      async (whose) => {
        // first what a wildcard would also find: another family, and another product
        const G = fresh();
        await seed(`${G}-0`, `${G} 50`, { ...M.P, kind: "FAMILY" });
        await seed(`${G}-1`, `${G} axb`, M.P);
        const { F, id } = await family("P", ["P"]);
        const [name, flavor] = [`${G} 5%`, `${G} a_b`];
        await prisma.product.update({ where: { id }, data: { name } });
        const v = await prisma.product.findFirstOrThrow({ where: { parentProductId: id } });
        await prisma.product.update({ where: { id: v.id }, data: { name: flavor } });
        const yes = `${whose === "the main" ? name : flavor},,,Yes,,\n`;
        await blankGets(H + line(F, "New", "", name) + yes, F, 1, "T");
        for (const n of [0, 1]) expect(await mark({ sku: `${G}-${n}` })).toBe("P");
        // a family that isn't there yet is made, not taken for one that looks like it
        await run(H + line(F, "Next", "", `${G} 5_`));
        expect(await main(`${G} 5_`)).toMatchObject(M.P);
      },
    );

    it("a Yes row gets what the preview said too, above or below the main's own Yes", async () => {
      for (const isBelow of [true, false]) {
        const { F } = await family("V", []);
        const rows = [`${F},,,Yes,,\n`, line(F, "New", "Yes")];
        const out = await both(H + (isBelow ? rows : rows.reverse()).join(""));
        expect(JSON.stringify(out.rows)).not.toContain(NOTE);
        expect(await mark({ sku: `${F}-New` })).toBe("T");
      }
    });

    it("a saved variant's row that is skipped doesn't count", async () => {
      const { F } = await family("P", ["P", "P"]);
      const rows = `,${F}-0,,Yes,${F},Other\n${of(`${F}-1`, "Yes")}`;
      const out = await both(H + rows + line(F, "New"));
      expect(out.skippedRows.map((r) => r.row)).toEqual([1]);
      expect([await mark({ sku: `${F}-1` }), await mark({ sku: `${F}-New` })]).toEqual(["T", "P"]);
    });

    describe("a type that is called Tobacco from now on", () => {
      const rename = (id: string | null, name: string) =>
        prisma.trackedCategory.update({ where: { id: id! }, data: { name } });
      beforeAll(() => rename(M.T.trackedCategoryId, "Acme Was"));
      afterAll(() => rename(M.T.trackedCategoryId, "Tobacco"));

      it("none is there yet: the file's Yes makes it, also for a blank new row above", async () => {
        const { F } = await family("P", ["P"]);
        const made = { tenantId, name: "Tobacco" };
        try {
          const out = await both(H + line(F, "New") + of(`${F}-0`, "Yes"));
          expect(JSON.stringify(row(out, 1))).toContain(NOTE);
          const { id } = await prisma.trackedCategory.findFirstOrThrow({ where: made });
          const got = { isTobacco: true, trackedCategoryId: id };
          const skus = { in: [`${F}-New`, `${F}-0`] };
          expect(await prisma.product.count({ where: { tenantId, sku: skus, ...got } })).toBe(2);
        } finally {
          const where = { tenantId, trackedCategory: { name: "Tobacco" } };
          await prisma.product.updateMany({ where, data: M.P });
          await prisma.trackedCategory.deleteMany({ where: made });
        }
      });

      it("its products have no flag: a No leaves one in the type, as on master, and a blank new row is tobacco", async () => {
        await rename(M.L.trackedCategoryId, "Tobacco");
        try {
          const { F } = await family("P", ["L0"]);
          await product(F, 9, "L0");
          const out = await both(`${H},${F}-9,,No,${F},V9\n`);
          expect([out.skippedRows, out.updated]).toEqual([[], 1]);
          expect(await mark({ sku: `${F}-9` })).toBe("L0");
          await blankGets(H + line(F, "New"), F, 1, "L");
        } finally {
          await rename(M.L.trackedCategoryId, "Acme Leaf");
        }
      });
    });

    it("a new family whose first row says Yes: its blank rows are tobacco too, a No is skipped, the main has no mark", async () => {
      const F = fresh();
      const out = await both(H + line(F, "One", "Yes") + line(F, "Two") + line(F, "Three", "No"));
      expect([out.created, out.skippedRows.map((r) => r.row)]).toEqual([2, [3]]);
      expect(JSON.stringify(row(out, 1))).not.toContain(NOTE);
      expect(JSON.stringify(row(out, 2))).toContain(NOTE);
      expect([await mark({ sku: `${F}-One` }), await mark({ sku: `${F}-Two` })]).toEqual([
        "T",
        "T",
      ]);
      expect(await mark({ name: F })).toBe("P");
    });

    it.each<[string, Mark, string]>([
      ["a new one that says Yes", "T", "create"],
      ["a tobacco product that is there", "T", "assignToParent"],
      ["one of a renamed Tobacco type", "L", "assignToParent"],
    ])(
      "a new family's first row, %s, can't be saved: its blank row still gets what the preview said",
      async (_c, m, door) => {
        const F = fresh();
        if (door !== "create") await product(F, 1, m);
        const first = door === "create" ? line(F, "One", "Yes") : `,${F}-1,,,${F},V1\n`;
        const fails = jest.spyOn(products as any, door).mockRejectedValueOnce(new Error("down"));
        try {
          const out = await run(H + first + line(F, "Two"));
          expect([out.created, out.skippedRows.map((r) => r.row)]).toEqual([1, [1]]);
        } finally {
          fails.mockRestore();
        }
        expect(await mark({ sku: `${F}-Two` })).toBe(m);
      },
    );

    it("a No cell on a product of the type named Tobacco takes it out of the type: a blank row after it is plain", async () => {
      const F = fresh();
      await product(F, 1);
      const out = await both(`${H},${F}-1,,No,${F},V1\n${line(F, "Two")}`);
      expect([out.updated, out.created, out.skippedRows]).toEqual([1, 1, []]);
      expect(JSON.stringify(out.rows)).not.toContain(NOTE);
      expect([await mark({ sku: `${F}-1` }), await mark({ sku: `${F}-Two` })]).toEqual(["P", "P"]);
    });

    it("a plain product moved by file into a family of tobacco variants is skipped, as on master", async () => {
      const { F } = await family("P", ["T"]);
      await product(F, 9, "P");
      const out = await both(move(F, 9));
      expect(out.skippedRows.map((r) => r.reason)).toEqual([CLASS]);
    });

    it("a new row without a Family cell, joined by its name, stays plain as on master, and so does the next new variant", async () => {
      const F = `Acme Mark ${++seq} 15K 5CT`;
      const { id } = await seed(`${F}-FAM`, F, { kind: "FAMILY", sku: null });
      const at = { parentProductId: id, kind: "VARIANT", variantName: "Mint", nameIsWhole: true };
      await seed(`${F}-1`, `${F} - Mint`, { ...at, ...M.T, unitsPerBox: 5 });
      const out = await run(`Item Name,SKU,Rate,Units per box\n${F} - Grape,${F}-2,4,5\n`);
      expect(out.familyJoin?.joined).toHaveLength(1);
      expect(await mark({ parentProductId: id, sku: `${F}-2` })).toBe("P");
      await page(id);
      expect(await mark({ parentProductId: id, variantName: "New" })).toBe("P");
      // what helps: the Family and the Tobacco cell, or a mark on the main
      await run(H + line(F, "Filled", "Yes"));
      expect(await mark({ sku: `${F}-Filled` })).toBe("T");
      await prisma.product.update({ where: { id }, data: M.T });
      await page(id, { name: "Last", variantName: "Last" });
      expect(await mark({ parentProductId: id, variantName: "Last" })).toBe("T");
    });

    it("no main gets or loses a mark: import, Find product families, a new group, both Undos", async () => {
      const [F, G, K] = [fresh(), fresh(), fresh()];
      for (const f of [F, K]) for (const n of [1, 2]) await product(f, n);
      const undo = (linkId: string) => as(() => links.undo({ linkId }, actor));
      const mains = () => Promise.all([F, G].map((name) => mark({ name })));
      const x = await run(move(F, 1, 2));
      const y = await run(`${H},${F}-1,,,${G},V1\n,${F}-2,,,${G},V2\n`);
      expect(await mains()).toEqual(["P", "P"]);
      const { id } = await main(F);
      await prisma.product.update({ where: { id }, data: M.T }); // by a person
      await undo(x.familyJoin!.linkId);
      expect((await main(F)).isActive).toBe(false);
      expect(await mains()).toEqual(["T", "P"]);
      await undo(y.familyJoin!.linkId);
      expect(await mains()).toEqual(["T", "P"]);
      expect([await mark({ sku: `${F}-1` }), await mark({ sku: `${F}-2` })]).toEqual(["T", "T"]);

      const assignments = (
        await prisma.product.findMany({ where: { tenantId, sku: { startsWith: `${K}-` } } })
      ).map(({ id: one }, i) => ({ id: one, variantName: `V${i}` }));
      const press = { familyName: K, assignments };
      const { linkId } = (await as(() => links.link(press as never, actor))) as { linkId: string };
      expect(await mark({ name: K })).toBe("P");
      await undo(linkId);
      expect(await mark({ name: K })).toBe("P");

      const made = await as(() =>
        families.createFamily(
          {
            family: { name: fresh(), pricePerUnit: "4.00" },
            variants: [{ name: "One", pricePerUnit: "4.00" }],
          } as never,
          "user-1",
        ),
      );
      expect(await mark({ id: made.family.id })).toBe("P");
      expect(await mark({ parentProductId: made.family.id })).toBe("P");
    });

    it("the same file again changes nothing, and an import again after an Undo leaves the main without a mark", async () => {
      const F = fresh();
      await product(F, 1);
      const out = await both(move(F, 1));
      const was = await main(F);
      expect((await run(move(F, 1))).unchanged).toBe(1);
      expect(await main(F)).toEqual(was);
      await as(() => links.undo({ linkId: out.familyJoin!.linkId }, actor));
      await run(move(F, 1) + line(F, "New"));
      expect(await main(F)).toMatchObject({ id: was.id, isActive: true, ...M.P });
      expect(await mark({ sku: `${F}-New` })).toBe("T");
    });
  });

  it("R6: family pricing (mixed_packs) ON refuses the whole file and writes nothing", async () => {
    pricingMode = "on";
    try {
      const before = await prisma.product.count({ where: { tenantId } });
      await expect(run(`Item Name,SKU,Family\n,${RUN}-A1,${RUN} Other\n`)).rejects.toMatchObject({
        status: 409,
      });
      expect(await prisma.product.count({ where: { tenantId } })).toBe(before);
    } finally {
      pricingMode = "off";
    }
  });

  it("MEASURE: apply time per regrouped row (decides the 60 s background-job question at the 2,500-row cap)", async () => {
    const N = 200;
    const lines: string[] = [];
    for (let i = 0; i < N; i++) {
      await seed(`${RUN}-B${i}`, `${RUN} Bulk ${i}`);
      lines.push(`,${RUN}-B${i},,${RUN} Bulk,V${i}`);
    }
    const file = `Item Name,SKU,Rate,Family,Variant Name\n${lines.join("\n")}\n`;
    const t0 = Date.now();
    const r = await run(file);
    const ms = Date.now() - t0;
    const perRow = ms / N;
    // eslint-disable-next-line no-console
    console.log(
      `family import apply: ${N} rows in ${ms} ms = ${perRow.toFixed(1)} ms/row -> ${IMPORT_FAMILY_MAX_ROWS} rows ~ ${((perRow * IMPORT_FAMILY_MAX_ROWS) / 1000).toFixed(0)} s (limit 60 s)`,
    );
    expect(r.skipped).toBe(0);
    expect(r.updated).toBe(N);
  }, 300_000);
});
