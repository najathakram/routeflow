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

  describe("W-4043: a new main product takes the regulated mark its variants share", () => {
    const H = "Item Name,SKU,Rate,Tobacco,Family,Variant Name\n";
    const MARK = { isTobacco: true, trackedCategoryId: true } as const;
    let tobacco: string;
    let vape: string;
    beforeAll(async () => {
      const type = async (name: string) =>
        (await prisma.trackedCategory.create({ data: { tenantId, name } })).id;
      tobacco = await type("Tobacco");
      vape = await type("Acme Vape");
    });

    let seq = 0;
    const fresh = () => `${RUN} M${++seq}`;
    const marked = (F: string, n: number, over: Record<string, unknown> = {}) =>
      seed(`${F}-${n}`, `${F} ${n}`, { isTobacco: true, trackedCategoryId: tobacco, ...over });
    const move = (F: string, ...ns: number[]) =>
      H + ns.map((n) => `,${F}-${n},,,${F},V${n}\n`).join("");
    const main = (name: string) =>
      prisma.product.findFirstOrThrow({ where: { tenantId, name, kind: "FAMILY" } });
    const mark = async (where: Record<string, unknown>) => {
      const p = await prisma.product.findFirstOrThrow({
        where: { tenantId, ...where },
        select: MARK,
      });
      return [p.isTobacco, p.trackedCategoryId];
    };
    const add = (familyId: string, name: string) =>
      tenantCtx.run(tenantId, () =>
        families.updateVariants(
          familyId,
          { add: [{ name, pricePerUnit: "4.00" }] } as never,
          "user-1",
        ),
      );

    it("products with the mark move in: the main has it, and so has a variant added by page, table or file", async () => {
      const F = fresh();
      await marked(F, 1);
      await marked(F, 2);
      expect((await run(move(F, 1, 2))).skipped).toBe(0);
      const { id } = await main(F);
      expect(await mark({ id })).toEqual([true, tobacco]);
      const dto = { name: "Page", variantName: "Page", unit: "each", pricePerUnit: "4.00" };
      await tenantCtx.run(tenantId, () =>
        products.create({ ...dto, sku: `${F}-P`, parentProductId: id } as never, {
          reparentVia: "editor",
        }),
      );
      await add(id, "Table");
      const again = await run(`${H}${F} File,${F}-F,4,,${F},File\n`);
      expect([again.created, again.skippedRows]).toEqual([1, []]);
      const kids = await prisma.product.findMany({
        where: { tenantId, parentProductId: id },
        select: { variantName: true, ...MARK },
        orderBy: { variantName: "asc" },
      });
      expect(kids.map((k) => [k.variantName, k.isTobacco, k.trackedCategoryId])).toEqual(
        ["File", "Page", "Table", "V1", "V2"].map((name) => [name, true, tobacco]),
      );
    });

    it("new products of the file with Tobacco = Yes, alone and beside ones that move in", async () => {
      const [F, G] = [fresh(), fresh()];
      await marked(G, 1);
      const line = (f: string) => `${f} New,${f}-N,4,Yes,${f},New\n`;
      const out = await run(move(G, 1) + line(G) + line(F));
      expect([out.created, out.updated, out.skipped]).toEqual([2, 1, 0]);
      for (const name of [F, G]) expect(await mark({ name })).toEqual([true, tobacco]);
    });

    it("another regulated type, and a product marked before the types came, pass theirs on", async () => {
      const [F, G] = [fresh(), fresh()];
      await marked(F, 1, { isTobacco: false, trackedCategoryId: vape });
      await marked(G, 1, { trackedCategoryId: null });
      await run(move(F, 1));
      await run(move(G, 1));
      expect(await mark({ name: F })).toEqual([false, vape]);
      expect(await mark({ name: G })).toEqual([true, null]);
    });

    it("the Tobacco cell changes a product while it moves in: the main gets what the product has after it", async () => {
      const [F, G] = [fresh(), fresh()];
      await marked(F, 1);
      await marked(G, 1, { isTobacco: false, trackedCategoryId: vape });
      await run(`${H},${F}-1,,No,${F},V1\n,${G}-1,,Yes,${G},V1\n`);
      for (const f of [F, G])
        expect([f, await mark({ name: f })]).toEqual([f, await mark({ sku: `${f}-1` })]);
      expect(await mark({ name: F })).toEqual([false, null]);
      expect(await mark({ name: G })).toEqual([true, tobacco]);
    });

    it("two types, or some with and some without: the first row's goes on, the others are skipped as today", async () => {
      const F = fresh();
      await marked(F, 1);
      await marked(F, 2, { isTobacco: false, trackedCategoryId: vape });
      await seed(`${F}-3`, `${F} 3`);
      const out = await run(move(F, 1, 2, 3));
      expect([out.updated, out.skippedRows.map((r) => r.row)]).toEqual([1, [2, 3]]);
      expect(await mark({ name: F })).toEqual([true, tobacco]);
      expect(await mark({ sku: `${F}-2` })).toEqual([false, vape]);
      expect(await mark({ sku: `${F}-3` })).toEqual([false, null]);
    });

    it("no mark: the main has none, nor has a variant added to it by the table", async () => {
      const F = fresh();
      await seed(`${F}-1`, `${F} 1`);
      await run(move(F, 1));
      const { id } = await main(F);
      await add(id, "Table");
      expect(await mark({ id })).toEqual([false, null]);
      expect(await mark({ parentProductId: id, variantName: "Table" })).toEqual([false, null]);
    });

    it("a main that was there without the mark stays without it", async () => {
      const F = fresh();
      const { id } = await seed(`${F}-FAM`, F, { kind: "FAMILY", sku: null });
      await marked(F, 1);
      expect((await run(move(F, 1))).updated).toBe(1);
      expect(await mark({ id })).toEqual([false, null]);
    });

    it("the preview writes nothing, and the same file again changes nothing", async () => {
      const F = fresh();
      await marked(F, 1);
      await run(move(F, 1), true);
      expect(await prisma.product.count({ where: { tenantId, name: F } })).toBe(0);
      await run(move(F, 1));
      const was = await main(F);
      expect((await run(move(F, 1))).unchanged).toBe(1);
      expect(await main(F)).toEqual(was);
    });

    it("Undo turns the empty main off, and the next import switches it on with the mark its rows have then", async () => {
      const F = fresh();
      await marked(F, 1);
      const undo = (linkId: string) =>
        tenantCtx.run(tenantId, () =>
          links.undo({ linkId }, { actorId: "user-1", actorName: null }),
        );
      const first = await run(move(F, 1));
      await undo(first.familyJoin!.linkId);
      const { id, isActive } = await main(F);
      expect(isActive).toBe(false);
      // the same product without the mark now, and a new one: the main's old mark refuses neither
      await prisma.product.updateMany({
        where: { tenantId, sku: `${F}-1` },
        data: { isTobacco: false, trackedCategoryId: null },
      });
      const second = await run(`${move(F, 1)}${F} New,${F}-N,4,,${F},New\n`);
      expect([second.created, second.updated, second.skippedRows]).toEqual([1, 1, []]);
      expect([(await main(F)).id, (await main(F)).isActive]).toEqual([id, true]);
      expect(await mark({ id })).toEqual([false, null]);
      expect(await mark({ sku: `${F}-N` })).toEqual([false, null]);
    });

    it("a main made before, without the mark, is switched on again with it", async () => {
      const F = fresh();
      const old = await seed(`${F}-FAM`, F, { kind: "FAMILY", sku: null, isActive: false });
      await prisma.auditLog.create({
        data: {
          tenantId,
          action: "import.family.created",
          entityType: "Product",
          entityId: old.id,
          meta: { name: F },
        },
      });
      await marked(F, 1);
      expect((await run(move(F, 1))).updated).toBe(1);
      expect(await mark({ id: old.id })).toEqual([true, tobacco]);
    });

    it("the business renamed its Tobacco type: the main gets the type its products keep, and no second type appears", async () => {
      const types = () => prisma.trackedCategory.count({ where: { tenantId } });
      const renamed = await prisma.trackedCategory.create({
        data: { tenantId, name: `${RUN} Leaf` },
      });
      // no type is called Tobacco for the length of this test
      const rename = (name: string) =>
        prisma.trackedCategory.update({ where: { id: tobacco }, data: { name } });
      await rename(`${RUN} Old`);
      try {
        const was = await types();
        const own = { trackedCategoryId: renamed.id };
        const [F, G, K] = [fresh(), fresh(), fresh()];
        for (const f of [F, G, K]) await marked(f, 1, own);
        await run(move(F, 1));
        await run(`${H},${G}-1,,Yes,${G},V1\n`);
        await run(`Item Name,SKU,Rate,Family,Variant Name\n,${K}-1,,${K},V1\n`); // no Tobacco column
        const got: unknown[] = [];
        for (const f of [F, G, K]) got.push(await mark({ sku: `${f}-1` }), await mark({ name: f }));
        expect(got).toEqual(got.map(() => [true, renamed.id]));
        await add((await main(K)).id, "Table");
        const next = await mark({ parentProductId: (await main(K)).id, variantName: "Table" });
        expect(next[1]).toBe(renamed.id);
        expect(await types()).toBe(was);
      } finally {
        // a second Tobacco type, if one appeared, must not fail the tests after this one
        await prisma.trackedCategory.updateMany({
          where: { tenantId, name: "Tobacco" },
          data: { name: `${RUN} Second` },
        });
        await rename("Tobacco");
      }
    });

    it("a new row that says another Tobacco than its marked main: the preview shows what is saved, with a note", async () => {
      const [F, G] = [fresh(), fresh()];
      await marked(F, 1);
      await marked(G, 1, { isTobacco: false, trackedCategoryId: vape });
      await run(move(G, 1));
      const file = `${move(F, 1)}${F} New,${F}-N,4,No,${F},New\n`;
      expect((await run(file)).skippedRows.map((r) => r.row)).toEqual([2]);
      const line = (f: string, n: string, cell: string) =>
        `${H}${f} ${n},${f}-${n},4,${cell},${f},${n}\n`;
      for (const [csv, sku, saved] of [
        [line(F, "Second", "No"), `${F}-Second`, true], // another file under that main
        [file, `${F}-N`, true], // the same file again
        [line(G, "New", "Yes"), `${G}-New`, false],
      ] as const) {
        const plan = (await run(csv, true)).rows.find((r) => r.action === "create")!;
        expect(plan.changes!.isTobacco).toEqual({ from: null, to: saved });
        expect(JSON.stringify(plan)).toContain("takes its family's mark");
        const out = await run(csv);
        expect([out.created, out.skippedRows]).toEqual([1, []]);
        expect(out.rows.find((r) => r.action === "create")).toEqual(plan);
        expect((await mark({ sku }))[0]).toBe(saved);
      }
    });

    it("import, undo, import with the mark, undo, import without it: the main follows each time", async () => {
      const F = fresh();
      await seed(`${F}-1`, `${F} 1`);
      const undo = (linkId: string) =>
        tenantCtx.run(tenantId, () =>
          links.undo({ linkId }, { actorId: "user-1", actorName: null }),
        );
      const give = (isTobacco: boolean, trackedCategoryId: string | null) =>
        prisma.product.updateMany({
          where: { tenantId, sku: `${F}-1` },
          data: { isTobacco, trackedCategoryId },
        });
      await undo((await run(move(F, 1))).familyJoin!.linkId);
      await give(true, tobacco);
      await undo((await run(move(F, 1))).familyJoin!.linkId);
      expect(await mark({ name: F })).toEqual([true, tobacco]);
      await give(false, null);
      const last = await run(`${move(F, 1)}${F} New,${F}-N,4,,${F},New\n`);
      expect([last.created, last.updated, last.skippedRows]).toEqual([1, 1, []]);
      expect(await mark({ name: F })).toEqual([false, null]);
      expect(await mark({ sku: `${F}-N` })).toEqual([false, null]);
    });

    describe("a new product takes the mark the family's active variants share", () => {
      const page = (parentProductId: string, name: string) => {
        const dto = { name, variantName: name, unit: "each", pricePerUnit: "4.00" };
        return tenantCtx.run(tenantId, () =>
          products.create({ ...dto, parentProductId } as never, { reparentVia: "editor" }),
        );
      };
      const line = (F: string, n: string, cell = "") => `${F} ${n},${F}-${n},4,${cell},${F},${n}\n`;
      const row = (out: Awaited<ReturnType<typeof run>>, n: number) =>
        out.rows.find((r) => r.row === n)!;
      const NOTE = "takes its family's mark";
      /** What one new product gets by file (no cell), page and table. */
      const doors = async (F: string, id: string) => {
        const file = `Item Name,SKU,Rate,Family,Variant Name\n${F} File,${F}-File,4,${F},File\n`;
        const plan = await run(file, true);
        const out = await run(file);
        expect([out.created, out.skippedRows]).toEqual([1, []]);
        expect(row(out, 1)).toEqual(row(plan, 1));
        await page(id, "Page");
        await add(id, "Table");
        const got: unknown[] = [];
        for (const variantName of ["File", "Page", "Table"]) {
          got.push(await mark({ parentProductId: id, variantName }));
        }
        return { got, text: JSON.stringify(row(plan, 1)) };
      };
      const clear = (F: string) =>
        prisma.product.updateMany({
          where: { tenantId, parent: { name: F } },
          data: { isTobacco: false, trackedCategoryId: null },
        });

      it("the import marked the main, a person cleared the variants: new ones are plain by every door", async () => {
        const F = fresh();
        await marked(F, 1);
        await run(move(F, 1));
        await clear(F);
        const { id } = await main(F);
        expect(await mark({ id })).toEqual([true, tobacco]);
        const { got, text } = await doors(F, id);
        expect(got).toEqual([1, 2, 3].map(() => [false, null]));
        expect(text).not.toContain(NOTE);
      });

      it("a main made before, without the mark, and tobacco variants: new ones are tobacco by every door", async () => {
        const F = fresh();
        const { id } = await seed(`${F}-FAM`, F, { kind: "FAMILY", sku: null });
        await marked(F, 1, { parentProductId: id, kind: "VARIANT", variantName: "V1" });
        const { got, text } = await doors(F, id);
        expect(got).toEqual([1, 2, 3].map(() => [true, tobacco]));
        expect(text).toContain(NOTE);
        expect(text).toContain('"isTobacco":{"from":null,"to":true}');
      });

      describe("the business has no tobacco add-on any more", () => {
        const file = (F: string, n = "New") =>
          `Item Name,SKU,Rate,Family,Variant Name\n${F} ${n},${F}-${n},4,${F},${n}\n`;
        const REASON = "This is a tobacco family. Adding to it needs the Regulated items add-on.";
        let addon: jest.SpyInstance;
        beforeAll(() => {
          Object.assign(importService, {
            requirementLabels: { labels: async () => ({ TOBACCO_DEALER: "Regulated items" }) },
          });
        });
        afterAll(() => Object.assign(importService, { requirementLabels: undefined }));
        const end = () => {
          addon = jest.spyOn(products as any, "assertCanFlagTobacco");
          addon.mockImplementation(async (on: unknown) => {
            if (on === true)
              throw new ForbiddenException({ code: "ADDON_REQUIRED", message: "no" });
          });
        };
        afterEach(() => addon.mockRestore());

        it("main without the mark, or marked by an import: the file's row is refused as on master; page and table save it", async () => {
          const [F, G] = [fresh(), fresh()];
          const { id } = await seed(`${F}-FAM`, F, { kind: "FAMILY", sku: null });
          await marked(F, 1, { parentProductId: id, kind: "VARIANT", variantName: "V1" });
          await marked(G, 1);
          await run(move(G, 1));
          end();
          for (const f of [F, G]) {
            for (const isDry of [true, false]) {
              expect((await run(file(f), isDry)).skippedRows.map((r) => r.reason)).toEqual([
                REASON,
              ]);
            }
            const main = await prisma.product.findFirstOrThrow({
              where: { tenantId, name: f, kind: "FAMILY" },
            });
            await page(main.id, "Page");
            await add(main.id, "Table");
            for (const variantName of ["Page", "Table"]) {
              expect(await mark({ parentProductId: main.id, variantName })).toEqual([
                true,
                tobacco,
              ]);
            }
          }
        });

        it("main marked by an import, no active variants: the file's row is saved plain, as on master", async () => {
          const F = fresh();
          await marked(F, 1);
          await run(move(F, 1));
          await prisma.product.updateMany({
            where: { tenantId, parent: { name: F } },
            data: { isActive: false },
          });
          end();
          const plan = await run(file(F), true);
          const out = await run(file(F));
          expect([out.created, out.skippedRows]).toEqual([1, []]);
          expect(row(out, 1)).toEqual(row(plan, 1));
          expect(JSON.stringify(row(out, 1))).not.toContain(NOTE);
          expect(await mark({ sku: `${F}-New` })).toEqual([false, null]);
        });

        it("main marked by Find product families: as one marked by an import, until a person changes the mark", async () => {
          const [F, G, K] = [fresh(), fresh(), fresh()];
          for (const familyName of [F, G, K]) {
            const { id } = await marked(familyName, 1);
            const dto = { familyName, assignments: [{ id, variantName: "V1" }] };
            await tenantCtx.run(tenantId, () =>
              links.link(dto as never, { actorId: "user-1", actorName: null }),
            );
            expect(await mark({ name: familyName })).toEqual([true, tobacco]);
          }
          await prisma.product.updateMany({
            where: { tenantId, parent: { name: G } },
            data: { isActive: false },
          });
          await prisma.product.updateMany({
            where: { tenantId, OR: [{ name: K }, { parent: { name: K } }] },
            data: { isTobacco: false, trackedCategoryId: vape },
          });
          end();
          for (const isDry of [true, false]) {
            const { skippedRows } = await run(file(F), isDry);
            expect(skippedRows.map((r) => r.reason)).toEqual([REASON]);
            for (const f of [G, K]) expect((await run(file(f), isDry)).skippedRows).toEqual([]);
          }
          expect(await mark({ sku: `${G}-New` })).toEqual([false, null]);
          expect(await mark({ sku: `${K}-New` })).toEqual([false, vape]);
        });

        it("main marked by an import, off and on again by an Undo: it keeps the mark, and it is still the import's", async () => {
          const [F, G] = [fresh(), fresh()];
          await marked(F, 1);
          await marked(F, 2);
          const undoOf = (out: Awaited<ReturnType<typeof run>>) =>
            tenantCtx.run(tenantId, () =>
              links.undo(
                { linkId: out.familyJoin!.linkId },
                { actorId: "user-1", actorName: null },
              ),
            );
          const first = await run(move(F, 1, 2));
          const second = await run(`${H},${F}-1,,,${G},V1\n,${F}-2,,,${G},V2\n`);
          const { id } = await main(F);
          await undoOf(first);
          expect((await main(F)).isActive).toBe(false);
          expect((await undoOf(second)).kept).toEqual([]);
          expect([(await main(F)).isActive, await mark({ id })]).toEqual([true, [true, tobacco]]);
          const row = { tenantId, entityId: id, action: "product.family.reactivated" };
          const rows = await prisma.auditLog.findMany({ where: row, select: { meta: true } });
          expect(rows).toEqual([{ meta: { reason: "undo" } }]);
          end();
          for (const isDry of [true, false]) {
            const { skippedRows } = await run(file(F), isDry);
            expect(skippedRows.map((r) => r.reason)).toEqual([REASON]);
          }
        });

        it("main marked by a person: the file's row is saved with the mark, as on master", async () => {
          const F = fresh();
          const { id } = await seed(`${F}-FAM`, F, {
            kind: "FAMILY",
            sku: null,
            isTobacco: true,
            trackedCategoryId: tobacco,
          });
          await marked(F, 1, { parentProductId: id, kind: "VARIANT", variantName: "V1" });
          end();
          expect((await run(file(F))).skippedRows).toEqual([]);
          expect(await mark({ sku: `${F}-New` })).toEqual([true, tobacco]);
        });
      });

      it("marked main without active variants: a plain product goes in before or after a new row, and stays plain", async () => {
        for (const isNewFirst of [true, false]) {
          const F = fresh();
          await marked(F, 1);
          await run(move(F, 1));
          await prisma.product.updateMany({
            where: { tenantId, parent: { name: F } },
            data: { isActive: false },
          });
          await seed(`${F}-2`, `${F} 2`);
          const lines = [line(F, "New"), `,${F}-2,,,${F},V2\n`];
          const file = H + (isNewFirst ? lines : lines.reverse()).join("");
          const plan = await run(file, true);
          const out = await run(file);
          expect([out.created, out.updated, out.skippedRows]).toEqual([1, 1, []]);
          expect(JSON.stringify(out.rows)).toBe(JSON.stringify(plan.rows));
          expect(await mark({ sku: `${F}-2` })).toEqual([false, null]);
          // the new row takes the main's mark, or that of the plain variant that is there before it
          expect(await mark({ sku: `${F}-New` })).toEqual(
            isNewFirst ? [true, tobacco] : [false, null],
          );
          if (!isNewFirst) continue;
          await run(H + line(F, "Later")); // a mix now: the main's mark
          expect(await mark({ sku: `${F}-Later` })).toEqual([true, tobacco]);
        }
      });

      it("marked by mistake, both unmarked on their pages: blank, No, page and table are plain", async () => {
        const F = fresh();
        for (const n of [1, 2]) await marked(F, n);
        await run(move(F, 1) + `,${F}-2,,,${F},V2\n`);
        const { id } = await main(F);
        const variants = await prisma.product.findMany({
          where: { tenantId, parentProductId: id },
        });
        expect(variants).toHaveLength(2);
        for (const v of variants) {
          await tenantCtx.run(tenantId, () =>
            products.update(v.id, { isTobacco: false } as never, {} as never),
          );
        }
        const { got } = await doors(F, id);
        expect(got).toEqual([1, 2, 3].map(() => [false, null]));
        const out = await run(H + line(F, "No", "No"));
        expect([out.created, out.skippedRows]).toEqual([1, []]);
        expect(JSON.stringify(row(out, 1))).not.toContain(NOTE);
        expect(await mark({ sku: `${F}-No` })).toEqual([false, null]);
      });

      it("the note's advice holds before and after the import: another Family with the Tobacco cell filled in", async () => {
        const next =
          "If that is wrong, fill in Tobacco and give the row another Family, then import again.";
        for (const isImported of [false, true]) {
          const [F, G] = [fresh(), fresh()];
          const { id } = await seed(`${F}-FAM`, F, { kind: "FAMILY", sku: null });
          await marked(F, 1, { parentProductId: id, kind: "VARIANT", variantName: "V1" });
          const file = line(F, "New", "No");
          expect(JSON.stringify(await run(H + file, !isImported))).toContain(next);
          const out = await run(H + file.replace(`,${F},New`, `,${G},New`));
          expect(out.skippedRows).toEqual([]);
          expect(await mark({ sku: `${F}-New` })).toEqual([false, null]);
          expect(await mark({ name: G })).toEqual([false, null]);
          expect(await mark({ sku: `${F}-1` })).toEqual([true, tobacco]);
        }
      });

      it("a No cell on a product of a renamed Tobacco type: product and main keep the type, flag off", async () => {
        const F = fresh();
        const name = `Acme Leaf ${F}`;
        const { id: leaf } = await prisma.trackedCategory.create({ data: { tenantId, name } });
        await seed(`${F}-1`, `${F} 1`, { isTobacco: true, trackedCategoryId: leaf });
        const out = await run(H + `,${F}-1,,No,${F},V1\n`);
        expect(out.skippedRows).toEqual([]);
        expect(await mark({ sku: `${F}-1` })).toEqual([false, leaf]);
        expect(await mark({ name: F })).toEqual([false, leaf]);
        // a family whose variants still have the flag: saved with the type, and the preview says what is saved
        const G = fresh();
        await seed(`${G}-1`, `${G} 1`, { isTobacco: true, trackedCategoryId: leaf });
        await run(move(G, 1));
        for (const isDry of [true, false]) {
          const next = await run(H + line(G, "New", "Yes"), isDry);
          expect(next.skippedRows).toEqual([]);
          expect(JSON.stringify(row(next, 1))).toContain('"isTobacco":{"from":null,"to":false}');
        }
        expect(await mark({ sku: `${G}-New` })).toEqual([false, leaf]);
      });

      it("only archived variants: the main's own mark, unless a product that moves in first says otherwise", async () => {
        const [F, G] = [fresh(), fresh()];
        for (const f of [F, G]) {
          await marked(f, 1);
          await run(move(f, 1));
          await prisma.product.updateMany({
            where: { tenantId, parent: { name: f } },
            data: { isActive: false, isTobacco: false, trackedCategoryId: null },
          });
        }
        const { got } = await doors(F, (await main(F)).id);
        expect(got).toEqual([1, 2, 3].map(() => [true, tobacco]));
        await seed(`${G}-2`, `${G} 2`);
        const out = await run(move(G, 2) + line(G, "New"));
        expect([out.created, out.updated, out.skippedRows]).toEqual([1, 1, []]);
        expect(await mark({ sku: `${G}-New` })).toEqual([false, null]);
      });

      it("variants that differ: the main's own mark by every door, and the file's row is taken", async () => {
        const F = fresh();
        await marked(F, 1);
        await run(move(F, 1));
        const { id } = await main(F);
        await seed(`${F}-2`, `${F} 2`, { parentProductId: id, kind: "VARIANT", variantName: "V2" });
        const { got } = await doors(F, id);
        expect(got).toEqual([1, 2, 3].map(() => [true, tobacco]));
      });

      it("the cell says Yes under plain variants: skipped, as on master; without active variants it is tobacco", async () => {
        const F = fresh();
        await seed(`${F}-1`, `${F} 1`);
        await run(move(F, 1));
        const { id } = await main(F);
        const plain = { isTobacco: false, trackedCategoryId: null };
        for (const own of [plain, { isTobacco: true, trackedCategoryId: tobacco }]) {
          await prisma.product.update({ where: { id }, data: own });
          for (const isDry of [true, false]) {
            const { skippedRows } = await run(H + line(F, "New", "Yes"), isDry);
            expect(skippedRows.map((r) => r.reason)).toEqual([
              "A family's items must share their regulated category.",
            ]);
          }
        }
        await prisma.product.update({ where: { id }, data: plain });
        await prisma.product.updateMany({
          where: { tenantId, parentProductId: id },
          data: { isActive: false },
        });
        const out = await run(H + line(F, "New", "Yes"));
        expect([out.created, out.skippedRows]).toEqual([1, []]);
        expect(JSON.stringify(row(out, 1))).not.toContain(NOTE);
        expect(await mark({ sku: `${F}-New` })).toEqual([true, tobacco]);
        expect(await mark({ id })).toEqual([false, null]);
      });

      it("a new family whose first row says Yes: its blank rows are tobacco too, with the note", async () => {
        const F = fresh();
        const out = await run(H + line(F, "One", "Yes") + line(F, "Two") + line(F, "Three", "No"));
        expect([out.created, out.skippedRows.map((r) => r.row)]).toEqual([2, [3]]);
        expect(JSON.stringify(row(out, 1))).not.toContain(NOTE);
        expect(JSON.stringify(row(out, 2))).toContain(NOTE);
        for (const sku of [`${F}-One`, `${F}-Two`]) {
          expect(await mark({ sku })).toEqual([true, tobacco]);
        }
      });

      it("no Tobacco column, tobacco products found by SKU under new mains: mains marked, products as they were, Undo gives all back", async () => {
        const [F, G] = [fresh(), fresh()];
        const skus = [`${F}-1`, `${F}-2`, `${G}-1`];
        await marked(F, 1);
        await marked(F, 2);
        await marked(G, 1);
        const read = () =>
          prisma.product.findMany({
            where: { tenantId, sku: { in: skus } },
            omit: { updatedAt: true },
            orderBy: { sku: "asc" },
          });
        const was = await read();
        const out = await run(
          `SKU,Family,Variant Name\n${F}-1,${F},One\n${F}-2,${F},Two\n${G}-1,${G},One\n`,
        );
        expect([out.updated, out.skippedRows]).toEqual([3, []]);
        for (const name of [F, G]) expect(await mark({ name })).toEqual([true, tobacco]);
        for (const sku of skus) expect(await mark({ sku })).toEqual([true, tobacco]);
        await tenantCtx.run(tenantId, () =>
          links.undo({ linkId: out.familyJoin!.linkId }, { actorId: "user-1", actorName: null }),
        );
        expect(await read()).toEqual(was);
      });
    });

    it("a mark a person gave a switched-off main stays, and goes on to a new variant", async () => {
      const F = fresh();
      await seed(`${F}-1`, `${F} 1`);
      const out = await run(move(F, 1));
      await tenantCtx.run(tenantId, () =>
        links.undo({ linkId: out.familyJoin!.linkId }, { actorId: "user-1", actorName: null }),
      );
      const { id } = await main(F);
      await prisma.product.update({
        where: { id },
        data: { isTobacco: true, trackedCategoryId: tobacco },
      });
      const second = await run(`${H}${F} New,${F}-N,4,,${F},New\n`);
      expect(second.created).toBe(1);
      expect(await mark({ id })).toEqual([true, tobacco]);
      expect(await mark({ sku: `${F}-N` })).toEqual([true, tobacco]);
    });

    it("Find product families: products that share the mark give it to their new main, mixed ones don't", async () => {
      const link = (F: string, ids: string[]) =>
        tenantCtx.run(tenantId, () =>
          links.link(
            {
              familyName: F,
              assignments: ids.map((id, i) => ({ id, variantName: `V${i}` })),
            } as never,
            { actorId: "user-1", actorName: null },
          ),
        );
      const [F, G] = [fresh(), fresh()];
      await link(F, [(await marked(F, 1)).id, (await marked(F, 2)).id]);
      await link(G, [(await marked(G, 1)).id, (await seed(`${G}-2`, `${G} 2`)).id]);
      expect(await mark({ name: F })).toEqual([true, tobacco]);
      expect(await mark({ name: G })).toEqual([false, null]);
    });

    it("the table gives a new variant all its main has: type, subcategory and the report fields", async () => {
      const F = fresh();
      const sub = await prisma.trackedSubcategory.create({
        data: { tenantId, trackedCategoryId: tobacco, name: `${F} Mint` },
      });
      const all = {
        isTobacco: true,
        trackedCategoryId: tobacco,
        trackedSubcategoryId: sub.id,
        regItemType: "1",
        regUomCase: "CS",
        regUomUnit: "CP",
      };
      const { id } = await seed(`${F}-FAM`, F, {
        ...{ kind: "FAMILY", sku: null, category: sub.name },
        ...all,
      });
      await add(id, "Table");
      const v = await prisma.product.findFirst({ where: { tenantId, parentProductId: id } });
      expect(v).toMatchObject(all);
    });

    it("create a family sends no mark: main and variants have none, as today", async () => {
      const F = fresh();
      const made = await tenantCtx.run(tenantId, () =>
        families.createFamily(
          {
            family: { name: F, pricePerUnit: "4.00" },
            variants: [{ name: "One", pricePerUnit: "4.00" }],
          } as never,
          "user-1",
        ),
      );
      expect(await mark({ id: made.family.id })).toEqual([false, null]);
      expect(await mark({ parentProductId: made.family.id })).toEqual([false, null]);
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
