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
import { ConfigService } from "@nestjs/config";
import { randomUUID } from "crypto";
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
        where: { tenantId, entityType: "ProductLink" },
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

    it("a selling rule on a label of the family: who may buy before the import, after it, and after Undo", async () => {
      const F = fresh();
      const family = await fam(F);
      const { rows, lines } = await two(F);
      const name = `Snacks ${F}`;
      const { id: categoryId } = await prisma.productCategory.create({ data: { tenantId, name } });
      await prisma.productCategoryLabel.create({
        data: { tenantId, productId: family.id, categoryId, mode: "INCLUDE" },
      });
      await prisma.systemConfig.create({
        data: { tenantId, key: "selling_restrictions.enabled", value: "true" },
      });
      await prisma.sellingRestriction.create({
        data: {
          tenantId,
          categoryId,
          jurisdiction: "STATE",
          states: ["CA"],
          reason: "Acme",
          effectiveFrom: new Date("2026-01-01T00:00:00Z"),
        },
      });
      const buyers: string[] = [];
      for (const state of ["CA", "TX"]) {
        const email = `${randomUUID()}@acme.test`;
        // eslint-disable-next-line no-await-in-loop
        const user = await prisma.user.create({
          data: { tenantId, email, username: email, password: "x", role: "CUSTOMER" },
        });
        // eslint-disable-next-line no-await-in-loop
        const customer = await prisma.customer.create({
          data: { tenantId, userId: user.id, businessName: `Acme ${state}`, contactName: "A" },
        });
        const at = { line1: "1 Test St", city: "Testville", state, stateCode: state, zip: "00000" };
        // eslint-disable-next-line no-await-in-loop
        await prisma.customerAddress.create({
          data: {
            tenantId,
            customerId: customer.id,
            ...at,
            isDefault: true,
            addressType: "BILLING",
          },
        });
        buyers.push(customer.id);
      }
      const engine = new SellingRestrictionsService(prisma, new ProductLabelsService(prisma));
      /** [to CA, to TX] */
      const mayBuy = (productId: string) =>
        tenantCtx.run(tenantId, () =>
          Promise.all(
            buyers.map(async (customerId) => {
              const lines = [{ productId, qtyDelta: 1 }];
              const sale = { channel: "STAFF", fulfilmentKind: "DELIVERY" } as const;
              return (await engine.checkLinesSellable({ tenantId, customerId, lines, ...sale }))
                .outcome;
            }),
          ),
        );
      const before = await mayBuy(rows[0].id);
      const out = await run(HEAD + lines);
      const after = await mayBuy(rows[0].id);
      await undo(out);
      const undone = await mayBuy(rows[0].id);
      expect({ before, after, undone }).toEqual({
        before: ["ALLOW", "ALLOW"],
        after: ["BLOCK", "ALLOW"],
        undone: ["ALLOW", "ALLOW"],
      });
    });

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

    // PROPOSED, waits for the lead's word: a product the import itself made in a family.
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

    // PROPOSED, waits for the lead's word: the file's new name came in the same write as the family.
    it("a row with a new name and a family: Undo gives the name before the import", async () => {
      const F = fresh();
      const { rows } = await two(F);
      const out = await run(`${HEAD}${F} Can 12oz,${F}-1,6,${F},12oz\n`);
      expect((await place(rows[0].id))[0]).toBe(`${F} Can 12oz`);
      expect((await undo(out)).done).toEqual([rows[0].id]);
      expect(await place(rows[0].id)).toEqual([`${F} 12oz`, null, false, "STANDARD", null]);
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
