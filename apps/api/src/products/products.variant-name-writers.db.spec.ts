/**
 * B1 (SA ruling) DB-lane proof: EVERY writer of a variant's name / variantName strips the family's name off the label, and
 * (W-3743) stores a complete name with that label as the flavor beside it (real Postgres, throwaway `qa-*` tenants). Writers: create, update (web save / make-variant / link-existing), bulk assign-parent,
 * the stock split's new variant, the import variant resolver, and the family create / add / rename paths.
 * Matching is case-insensitive and whitespace-tolerant; make-variant and link-existing leave the PARENT's name alone.
 *
 * Run by the DB lane (`npm run local:test:db`); collected only by `jest.db.config.js`. `requireLocalDatabaseUrl()`
 * refuses any non-local host; every tenant is a `qa-*` slug approved by `assertTestTenant`.
 */
import { Test, TestingModule } from "@nestjs/testing";
import { randomUUID } from "crypto";
import { ProductsService } from "./products.service";
import { ProductFamiliesService } from "./product-families.service";
import { productDisplayName } from "./product-display-name";
import { InventoryService } from "../inventory/inventory.service";
import { VariantResolutionService } from "../import/variant-resolution.service";
import { ProductAliasService } from "../import/product-alias.service";
import { AuditService } from "../audit/audit.service";
import { StockAlertService } from "../stock-alerts/stock-alert.service";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { StorageService } from "../storage/storage.service";
import { AddonService } from "../billing/addon.service";
import { SystemConfigService } from "../system-config/system-config.service";
import { EntitlementsService } from "../billing/entitlements.service";
import { FeatureOverrideService } from "../billing/feature-override.service";
import { entitlementAuthorityFromEntitlements } from "../testing/entitlement-authority-provider";
import { PlanCatalogService } from "../billing/plan-catalog.service";
import { RouteFlowGateway } from "../gateways/routeflow.gateway";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN_SUFFIX = randomUUID().slice(0, 8);
let tenantSeq = 0;
const freshTenantSlug = (label: string): string => {
  tenantSeq += 1;
  return assertTestTenant(
    `qa-b1w-${RUN_SUFFIX}-${tenantSeq}-${label}`,
    "products.variant-name-writers.db.spec.ts",
  );
};

describeDb("B1 / W-3743 every variant-name writer: whole name, bare flavor (real Postgres)", () => {
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let products: ProductsService;
  let families: ProductFamiliesService;
  let inventory: InventoryService;
  let resolver: VariantResolutionService;
  const createdTenantIds: string[] = [];

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ProductsService,
        ProductFamiliesService,
        InventoryService,
        VariantResolutionService,
        ProductAliasService,
        AuditService,
        { provide: PrismaService, useValue: prisma },
        {
          provide: StockAlertService,
          useValue: { fireForProducts: jest.fn().mockResolvedValue({ notified: 0 }) },
        },
        {
          provide: StorageService,
          useValue: {
            presignedUrl: jest.fn().mockResolvedValue("http://mock-url"),
            presignedUrls: jest
              .fn()
              .mockImplementation((keys: string[]) =>
                Promise.resolve(keys.map(() => "http://mock-url")),
              ),
            upload: jest.fn().mockResolvedValue(undefined),
            delete: jest.fn().mockResolvedValue(undefined),
          },
        },
        { provide: AddonService, useValue: { hasAddon: jest.fn().mockResolvedValue(false) } },
        {
          provide: SystemConfigService,
          useValue: {
            get: jest.fn().mockResolvedValue(null),
            getAll: jest.fn().mockResolvedValue({}),
          },
        },
        {
          provide: EntitlementsService,
          useValue: { hasFlag: jest.fn().mockResolvedValue(false) },
        },
        { provide: FeatureOverrideService, useValue: { get: jest.fn().mockResolvedValue(null) } },
        entitlementAuthorityFromEntitlements,
        {
          provide: PlanCatalogService,
          useValue: { upgradeTargetForFlag: jest.fn().mockResolvedValue(null) },
        },
        { provide: RouteFlowGateway, useValue: { emitProductUpdated: jest.fn() } },
      ],
    }).compile();
    products = module.get(ProductsService);
    families = module.get(ProductFamiliesService);
    inventory = module.get(InventoryService);
    resolver = module.get(VariantResolutionService);
  });

  afterAll(async () => {
    for (const tenantId of createdTenantIds) {
      // eslint-disable-next-line no-await-in-loop
      await cleanupTenant(tenantId).catch(() => {
        // Best-effort: a failed cleanup must never mask a test's own pass/fail result.
      });
    }
    await prisma?.$disconnect();
  });

  async function cleanupTenant(tenantId: string): Promise<void> {
    await prisma.stockMovement.deleteMany({ where: { tenantId } });
    await prisma.stockLot.deleteMany({ where: { tenantId } });
    await prisma.auditLog.deleteMany({ where: { tenantId } });
    await prisma.product.deleteMany({ where: { tenantId, parentProductId: { not: null } } });
    await prisma.product.deleteMany({ where: { tenantId } });
    await prisma.user.deleteMany({ where: { tenantId } });
    await prisma.tenant.delete({ where: { id: tenantId } });
  }

  async function seedTenant(label: string): Promise<string> {
    const slug = freshTenantSlug(label);
    const tenant = await prisma.tenant.create({ data: { slug, name: `b1w ${slug}` } });
    createdTenantIds.push(tenant.id);
    return tenant.id;
  }

  const inTenant = <T>(tenantId: string, fn: () => Promise<T>) => tenantCtx.run(tenantId, fn);
  const mk = (tenantId: string, name: string, extra: Record<string, unknown> = {}) =>
    inTenant(tenantId, () =>
      products.create({ name, unit: "each", pricePerUnit: "1.00", ...extra } as never, {
        actorId: null,
        reparentVia: "editor",
      }),
    );
  const patch = (tenantId: string, id: string, dto: Record<string, unknown>) =>
    inTenant(tenantId, () =>
      products.update(id, dto as never, {
        packPrecondition: "internal",
        reparentVia: "editor",
        actorId: null,
      }),
    );
  const fresh = (id: string) => prisma.product.findUniqueOrThrow({ where: { id } });
  const labels = async (id: string) => {
    const r = await fresh(id);
    return { name: r.name, variantName: r.variantName };
  };
  /** An old short row, as every writer stored it before W-3743. */
  const short = async (tenantId: string, parentId: string, label: string) => {
    const row = await mk(tenantId, label, { parentProductId: parentId, variantName: label });
    await prisma.product.update({
      where: { id: row.id },
      data: { name: label, nameIsWhole: false },
    });
    return row;
  };

  it("W-3743: a family's names are compared as people see them, old short rows included", async () => {
    const t = await seedTenant("shown");
    const family = await mk(t, "Acme Bar 15K 5CT");
    const link = (id: string, variantName: string) =>
      inTenant(t, () => products.assignToParent(id, family.id, variantName, { via: "editor" }));
    await short(t, family.id, "Mint");
    const china = await mk(t, "Acme Bar 15K 5CT China - Mint");
    await link(china.id, "Mint"); // one flavor, two names: both fit
    expect(await fresh(china.id)).toMatchObject({
      name: "Acme Bar 15K 5CT China - Mint",
      variantName: "Mint",
      nameIsWhole: true,
      parentProductId: family.id,
    });
    const plain = await mk(t, "acme bar 15k 5ct - MINT");
    await expect(link(plain.id, "Mint")).rejects.toThrow(
      'A variant named "Mint" already exists for this product',
    );
    expect((await fresh(plain.id)).parentProductId).toBeNull();
  });

  it("W-3743: the China and the plain product of one flavor both link into one family", async () => {
    const t = await seedTenant("china");
    const family = await mk(t, "Acme Bar 15K 5CT");
    const china = await mk(t, "Acme Bar 15K 5CT China - Mint");
    const plain = await mk(t, "Acme Bar 15K 5CT - Mint");
    const out = await inTenant(t, () =>
      products.bulkAssignParent({
        parentProductId: family.id,
        assignments: [china, plain].map(({ id }) => ({ id, variantName: "Mint" })),
      } as never),
    );
    expect(out).toMatchObject({ succeeded: [china.id, plain.id], failed: [] });
    expect((await labels(china.id)).name).toBe("Acme Bar 15K 5CT China - Mint");
    expect((await labels(plain.id)).name).toBe("Acme Bar 15K 5CT - Mint");
  });

  describe("W-3743: whatever saved before saves", () => {
    const setUp = async (label: string, ...labels: string[]) => {
      const t = await seedTenant(label);
      const family = await inTenant(t, () =>
        families.createFamily(
          {
            family: { name: "Acme Bar", pricePerUnit: "1" },
            variants: [{ name: "Seed", pricePerUnit: "1" }],
          } as never,
          null,
        ),
      );
      const fam = await prisma.product.findFirstOrThrow({
        where: { tenantId: t, name: "Acme Bar" },
      });
      expect(family).toBeTruthy();
      const rows: Awaited<ReturnType<typeof mk>>[] = [];
      // eslint-disable-next-line no-await-in-loop
      for (const l of labels) rows.push(await short(t, fam.id, l));
      const bulk = (id: string, variantName: string) =>
        inTenant(t, () =>
          products.bulkAssignParent({
            parentProductId: fam.id,
            assignments: [{ id, variantName }],
          } as never),
        );
      return { t, fam, rows, bulk };
    };

    it.each(["the group window", "the product page"])(
      "%s links a product with a flavor of its own beside an old short namesake",
      async (door) => {
        const { t, fam, bulk } = await setUp("own", "Mint");
        const p = await mk(t, "Acme Bar - Mint");
        if (door === "the group window") {
          expect((await bulk(p.id, "Mint plain")).failed).toEqual([]);
        } else {
          const dto = { parentProductId: fam.id, name: "Mint plain", variantName: "Mint plain" };
          await patch(t, p.id, dto);
        }
        expect(await fresh(p.id)).toMatchObject({
          name: "Acme Bar - Mint plain",
          variantName: "Mint plain",
          nameIsWhole: true,
          parentProductId: fam.id,
        });
      },
    );

    it("a flavor-only save on an old short row writes the flavor and checks nothing", async () => {
      const { t, rows } = await setUp("flavor", "Berry", "Mint");
      const [berry, mint] = rows;
      await patch(t, berry.id, { variantName: "Blueberry" });
      expect(await labels(berry.id)).toEqual({ name: "Berry", variantName: "Blueberry" });
      await patch(t, mint.id, { variantName: "Berry" });
      expect(await labels(mint.id)).toEqual({ name: "Mint", variantName: "Berry" });
    });

    it("a new flavor saves beside an old row that only shows that name", async () => {
      const { t, fam, rows } = await setUp("beside", "Berry");
      await patch(t, rows[0].id, { variantName: "Blueberry" });
      const added = await mk(t, "Blueberry", {
        parentProductId: fam.id,
        variantName: "Blueberry",
      });
      expect((await fresh(added.id)).name).toBe("Acme Bar - Blueberry");
    });

    it("a flavor whose name in front is taken is saved; the name stays", async () => {
      const { t, fam } = await setUp("taken", "Ice");
      const mint = await mk(t, "Mint", { parentProductId: fam.id, variantName: "Mint" });
      await patch(t, mint.id, { variantName: "Ice" });
      expect(await labels(mint.id)).toEqual({ name: "Acme Bar - Mint", variantName: "Ice" });
    });

    it("the name of a turned-off flavor is free on every write", async () => {
      const { t, fam, bulk } = await setUp("off");
      const off = await mk(t, "Mint", { parentProductId: fam.id, variantName: "Mint" });
      const turnOff = (id: string) =>
        prisma.product.update({ where: { id }, data: { isActive: false } });
      await turnOff(off.id);
      const made = await mk(t, "Mint", { parentProductId: fam.id, variantName: "Mint" });
      await turnOff(made.id);
      const linked = await mk(t, "Acme Bar - Mint");
      expect((await bulk(linked.id, "Mint")).failed).toEqual([]);
      await turnOff(linked.id);
      const add = [{ name: "Mint", pricePerUnit: "1" }];
      await inTenant(t, () => families.updateVariants(fam.id, { add } as never, null));
      const names = await prisma.product.findMany({
        where: { tenantId: t, name: "Acme Bar - Mint" },
      });
      expect(names.map((n) => n.isActive).sort()).toEqual([false, false, false, true]);
    });

    it("a blank flavor: the product links, keeps its whole name, and a price save goes through", async () => {
      const { t, fam, bulk } = await setUp("blank");
      const p = await mk(t, "Acme Mint 15K");
      expect((await bulk(p.id, "")).failed).toEqual([]);
      const whole = { name: "Acme Mint 15K", variantName: null, nameIsWhole: true };
      expect(await fresh(p.id)).toMatchObject({ ...whole, parentProductId: fam.id });
      const q = await mk(t, "Acme Ice 15K");
      await patch(t, q.id, { parentProductId: fam.id, name: "Acme Ice 15K", variantName: "" });
      expect(await fresh(q.id)).toMatchObject({ ...whole, name: "Acme Ice 15K" });
      await patch(t, p.id, { name: "Acme Mint 15K", variantName: "", pricePerUnit: "2.00" });
      const grid = (row: Record<string, unknown>) =>
        inTenant(t, () =>
          families.updateVariants(fam.id, { update: [{ id: p.id, ...row }] } as never, null),
        );
      await grid({ pricePerUnit: "3.00" });
      await grid({ name: "Acme Mint 15K", pricePerUnit: "4.00" });
      const after = await fresh(p.id);
      expect(after).toMatchObject(whole);
      expect(Number(after.pricePerUnit)).toBe(4);
    });

    it("a complete name that says its flavor stays, and holds itself", async () => {
      const { t, fam, bulk } = await setUp("holds");
      const p = await mk(t, "Acme Bar - Mint 5ct");
      expect(await bulk(p.id, "Mint")).toMatchObject({ failed: [], keptShortNames: [] });
      const add = (name: string) => mk(t, name, { parentProductId: fam.id, variantName: name });
      await expect(add("Mint 5ct")).rejects.toMatchObject({ status: 409 });
      await add("Mint");
      expect(await fresh(p.id)).toMatchObject({ name: "Acme Bar - Mint 5ct", variantName: "Mint" });
    });

    describe("a product linked with another flavor settles its own name; no later save touches it", () => {
      /** "Acme Bar - Mint" linked with the flavor "Mint plain". */
      const withKept = async (label: string, ...labels: string[]) => {
        const s = await setUp(label, ...labels);
        const kept = await mk(s.t, "Acme Bar - Mint");
        expect(await s.bulk(kept.id, "Mint plain")).toMatchObject({
          failed: [],
          keptShortNames: [kept.id],
        });
        expect((await fresh(kept.id)).name).toBe("Acme Bar - Mint plain");
        const grid = (dto: Record<string, unknown>) =>
          inTenant(s.t, () => families.updateVariants(s.fam.id, dto as never, null));
        const split = (name: string) => splitInto(s.t, s.fam.id, name);
        const seen = async () =>
          (
            await prisma.product.findMany({
              where: { tenantId: s.t, parentProductId: s.fam.id, isActive: true },
            })
          )
            .map((p) => productDisplayName(p, "Acme Bar"))
            .filter((n) => n !== "Acme Bar - Seed")
            .sort();
        return { ...s, kept, grid, split, seen };
      };
      const splitInto = async (t: string, parentProductId: string, name: string) => {
        const user = await prisma.user.create({
          data: {
            email: `${t}@example.invalid`,
            username: `u-${t}`,
            role: "OPERATOR",
            tenantId: t,
          },
        });
        await prisma.product.update({
          where: { id: parentProductId },
          data: { currentStock: 20, averageCost: 4 },
        });
        const assignments = [{ newVariant: { name }, qty: 5 }];
        return inTenant(t, () =>
          inventory.assignToVariants({ parentProductId, assignments } as never, user.id),
        );
      };
      const BOTH = ["Acme Bar - Mint", "Acme Bar - Mint plain"];

      it.each(["create", "grid", "split", "link", "page rename", "grid rename", "variant window"])(
        "%s: the new Mint is saved, each product reads its own name",
        async (door) => {
          const { t, fam, rows, bulk, kept, grid, split, seen } = await withKept("way", "Ice");
          const linked = await fresh(kept.id);
          const mint = { name: "Mint", variantName: "Mint" };
          const before = ["Acme Bar - Ice"];
          if (door === "create") await mk(t, "Mint", { ...mint, parentProductId: fam.id });
          else if (door === "grid") await grid({ add: [{ name: "Mint", pricePerUnit: "1" }] });
          else if (door === "split") await split("Mint");
          else if (door === "link") {
            const p = await mk(t, "Mint");
            expect((await bulk(p.id, "Mint")).failed).toEqual([]);
          } else {
            before.pop();
            if (door === "page rename") await patch(t, rows[0].id, mint);
            else if (door === "grid rename") {
              await grid({ update: [{ id: rows[0].id, name: "Mint" }] });
            } else await patch(t, rows[0].id, { variantName: "Mint" });
          }
          expect(await seen()).toEqual([...before, ...BOTH]);
          expect(await fresh(kept.id)).toMatchObject({
            name: "Acme Bar - Mint plain",
            variantName: "Mint plain",
            nameIsWhole: true,
            updatedAt: linked.updatedAt,
          });
          if (door === "variant window") return; // an old short row only shows its flavor: it holds "Ice"
          // once more: now it is taken
          await expect(mk(t, "Mint", { ...mint, parentProductId: fam.id })).rejects.toMatchObject({
            status: 409,
          });
        },
      );

      it.each([
        ["its flavor changes too", { name: "Zest" }, ["Acme Bar - Mint", "Acme Bar - Zest"]],
        ["its flavor is sent back", { name: "Mint plain", pricePerUnit: "3" }, BOTH],
        ["only its price changes", { pricePerUnit: "3" }, BOTH],
      ])("one grid save changes both products: %s", async (_c, own, names) => {
        for (const keptFirst of [true, false]) {
          // eslint-disable-next-line no-await-in-loop
          const { rows, kept, grid, seen } = await withKept("two", "Ice");
          const update = [
            { id: rows[0].id, name: "Mint" },
            { id: kept.id, ...own },
          ];
          // eslint-disable-next-line no-await-in-loop
          await grid({ update: keptFirst ? update.reverse() : update });
          // eslint-disable-next-line no-await-in-loop
          expect(await seen()).toEqual(names);
          // eslint-disable-next-line no-await-in-loop
          expect((await fresh(kept.id)).name).toBe(names[1]);
        }
      });

      it("a grid save that turns the kept product off leaves its name", async () => {
        const { kept, grid, seen } = await withKept("gone");
        await grid({ add: [{ name: "Mint", pricePerUnit: "1" }], deactivate: [kept.id] });
        expect(await seen()).toEqual(["Acme Bar - Mint"]);
        expect(await labels(kept.id)).toEqual({
          name: "Acme Bar - Mint plain",
          variantName: "Mint plain",
        });
      });

      it.each([
        ["Mint plain", "Mint"],
        ["Mint", "Mint plain"],
      ])("adding %s and %s in one save: refused in words, nothing is written", async (a, b) => {
        const { t, fam, kept, grid } = await withKept("pair");
        const add = [a, b].map((name) => ({ name, pricePerUnit: "1" }));
        await expect(grid({ add })).rejects.toMatchObject({ status: 409 });
        await prisma.product.update({ where: { id: fam.id }, data: { currentStock: 20 } });
        const user = await prisma.user.create({
          data: {
            email: `${t}@example.invalid`,
            username: `u-${t}`,
            role: "OPERATOR",
            tenantId: t,
          },
        });
        const assignments = [a, b].map((name) => ({ newVariant: { name }, qty: 5 }));
        const dto = { parentProductId: fam.id, assignments };
        await expect(
          inTenant(t, () => inventory.assignToVariants(dto as never, user.id)),
        ).rejects.toMatchObject({ status: 400 });
        expect((await fresh(kept.id)).name).toBe("Acme Bar - Mint plain");
      });

      it("a check before a save answers the same and writes nothing", async () => {
        const { t, kept, fam } = await withKept("check");
        const linked = await fresh(kept.id);
        const check = (name: string) =>
          inTenant(t, () =>
            products.assertIdentityAvailable({ name, family: "Acme Bar", parentProductId: fam.id }),
          );
        await check("Acme Bar - Mint");
        await expect(check("Acme Bar - Mint plain")).rejects.toMatchObject({ status: 409 });
        expect(await fresh(kept.id)).toEqual(linked);
      });

      it("stock split: a flavor an old row only shows stays refused", async () => {
        const { t, rows, split } = await withKept("shown", "Berry");
        await patch(t, rows[0].id, { variantName: "Blueberry" });
        await expect(split("Blueberry")).rejects.toMatchObject({ status: 400 });
      });
    });

    it("a name shortened at linking is said, on the page and in the group window", async () => {
      const { t, fam, bulk } = await setUp("said", "Mint", "Ice");
      const p = await mk(t, "Acme Bar - Mint");
      expect(await bulk(p.id, "Mint plain")).toMatchObject({ keptShortNames: [p.id] });
      const q = await mk(t, "Acme Bar - Ice");
      const dto = { parentProductId: fam.id, name: "Ice plain", variantName: "Ice plain" };
      expect(await patch(t, q.id, dto)).toMatchObject({ keptShortName: true });
      const r = await mk(t, "Acme Zest 15K");
      expect(await bulk(r.id, "Zest")).toMatchObject({ keptShortNames: [] });
    });
  });

  it("W-3743: unlinking a short row stores the name people saw; when it is taken, the short name stays", async () => {
    const t = await seedTenant("unlink");
    const family = await mk(t, "Acme Bar");
    const unlink = (id: string) =>
      inTenant(t, () => products.unlinkFromParent(id, { via: "editor" }));
    const mint = await short(t, family.id, "Mint");
    await unlink(mint.id);
    expect(await labels(mint.id)).toEqual({ name: "Acme Bar - Mint", variantName: "Mint" });
    const again = await short(t, family.id, "Mint");
    expect(await unlink(again.id)).toMatchObject({ keptShortName: true });
    expect(await labels(again.id)).toEqual({ name: "Mint", variantName: "Mint" });
  });

  it("create(): a composed name is stripped, case- and whitespace-insensitively", async () => {
    const t = await seedTenant("create");
    const parent = await mk(t, "Acme");
    const a = await mk(t, "ACME  -  acme - Classic", { parentProductId: parent.id });
    expect(await labels(a.id)).toEqual({ name: "Acme - Classic", variantName: "Classic" });
    const b = await mk(t, "Mint", { parentProductId: parent.id, variantName: "Acme - Mint" });
    expect(await labels(b.id)).toEqual({ name: "Acme - Mint", variantName: "Mint" });
    const partial = await mk(t, "Acmeberry - X", { parentProductId: parent.id });
    expect((await fresh(partial.id)).variantName).toBe("Acmeberry - X");
  });

  it("update(): case/whitespace variants and repeats are stripped; a partial word is not", async () => {
    const t = await seedTenant("update");
    const parent = await mk(t, "Big Acme");
    const v = await mk(t, "Classic", { parentProductId: parent.id, variantName: "Classic" });
    await patch(t, v.id, { name: "  BIG   ACME - big acme  -  Spicy  " });
    expect(await labels(v.id)).toEqual({ name: "Big Acme - Spicy", variantName: "Spicy" });
    await patch(t, v.id, { name: "Big - Hot" });
    expect(await labels(v.id)).toEqual({ name: "Big - Hot", variantName: "Spicy" });
  });

  it("make-variant / link-existing leave the PARENT's name untouched", async () => {
    const t = await seedTenant("parent");
    const parent = await mk(t, "Acme");
    const alone = await mk(t, "Old Standalone");
    // the page's two PATCHes, in order: the parent's own variant name (no `name`), then the child link
    await patch(t, parent.id, { variantName: "Original" });
    await patch(t, alone.id, {
      parentProductId: parent.id,
      variantName: "Berry",
      name: "Berry",
    });
    expect(await labels(parent.id)).toEqual({ name: "Acme", variantName: "Original" });
    expect(await labels(alone.id)).toEqual({ name: "Old Standalone", variantName: "Berry" });
  });

  it("bulkAssignParent: a composed flavor is stored bare, the product's name stays", async () => {
    const t = await seedTenant("bulk");
    const parent = await mk(t, "Acme");
    const x = await mk(t, "Standalone X");
    const res = await inTenant(t, () =>
      products.bulkAssignParent({
        parentProductId: parent.id,
        assignments: [{ id: x.id, variantName: "acme - Cherry" }],
      } as never),
    );
    expect(res.succeeded).toEqual([x.id]);
    expect(await labels(x.id)).toEqual({ name: "Standalone X", variantName: "Cherry" });
  });

  it("stock split: a NEW variant gets its complete name and a bare flavor", async () => {
    const t = await seedTenant("split");
    const user = await prisma.user.create({
      data: { email: `${t}@example.invalid`, username: `u-${t}`, role: "OPERATOR", tenantId: t },
    });
    const parent = await prisma.product.create({
      data: {
        tenantId: t,
        name: "Acme",
        unit: "each",
        pricePerUnit: "10.00",
        priceTier2: "10.00",
        priceTier3: "10.00",
        priceTier4: "10.00",
        priceTier5: "10.00",
        currentStock: 20,
        averageCost: 4,
      },
    });
    await inTenant(t, () =>
      inventory.assignToVariants(
        {
          parentProductId: parent.id,
          assignments: [{ newVariant: { name: "ACME - Grape" }, qty: 5 }],
        } as never,
        user.id,
      ),
    );
    const grape = await prisma.product.findFirstOrThrow({
      where: { tenantId: t, parentProductId: parent.id },
    });
    expect(await labels(grape.id)).toEqual({ name: "Acme - Grape", variantName: "Grape" });
  });

  it("import resolver: a new variant gets its complete name and a bare flavor", async () => {
    const t = await seedTenant("import");
    const parent = await mk(t, "Acme");
    const created = await inTenant(t, () =>
      resolver.createVariant({ parentProductId: parent.id, variantName: "Acme - Plum" }),
    );
    expect(await labels(created.id)).toEqual({ name: "Acme - Plum", variantName: "Plum" });
  });

  it("import resolver: without the tobacco add-on a variant of a marked family is saved with its mark; flagging one stays refused (W-4043)", async () => {
    const t = await seedTenant("import-mark");
    const { id: type } = await prisma.trackedCategory.create({
      data: { tenantId: t, name: "Tobacco" },
    });
    const parent = await mk(t, "Acme");
    await prisma.product.update({
      where: { id: parent.id },
      data: { isTobacco: true, trackedCategoryId: type },
    });
    const made = await inTenant(t, () =>
      resolver.createVariant({ parentProductId: parent.id, variantName: "Plum" }),
    );
    const saved = await prisma.product.findUniqueOrThrow({ where: { id: made.id } });
    expect([saved.isTobacco, saved.trackedCategoryId]).toEqual([true, type]);
    const dto = { name: "Acme Leaf", unit: "each", pricePerUnit: "1.00", isTobacco: true };
    await expect(inTenant(t, () => products.create(dto as never))).rejects.toMatchObject({
      status: 403,
    });
  });

  it("family create: variants named under the family get complete names and bare flavors", async () => {
    const t = await seedTenant("fam-create");
    const res = await inTenant(t, () =>
      families.createFamily(
        {
          family: { name: "Acme", pricePerUnit: "1.00" },
          variants: [
            { name: "ACME - Kid", pricePerUnit: "1.00" },
            { name: "Acme - acme - Teen", pricePerUnit: "1.00" },
          ],
        } as never,
        null,
      ),
    );
    const rows = await prisma.product.findMany({
      where: { tenantId: t, parentProductId: res.family.id },
      orderBy: { name: "asc" },
    });
    expect(rows.map((r) => [r.name, r.variantName])).toEqual([
      ["Acme - Kid", "Kid"],
      ["Acme - Teen", "Teen"],
    ]);
  });

  it("family grid: the cell of an added and a renamed variant is the flavor; the name's ending follows", async () => {
    const t = await seedTenant("fam-grid");
    const res = await inTenant(t, () =>
      families.createFamily(
        {
          family: { name: "Acme", pricePerUnit: "1.00" },
          variants: [{ name: "Kid", pricePerUnit: "1.00" }],
        } as never,
        null,
      ),
    );
    const kid = res.variants[0].id;
    const out = await inTenant(t, () =>
      families.updateVariants(
        res.family.id,
        {
          add: [{ name: "acme - Mint", pricePerUnit: "1.00" }],
          update: [{ id: kid, name: "ACME - Kiddo" }],
        } as never,
        null,
      ),
    );
    expect(await labels(kid)).toEqual({ name: "Acme - Kiddo", variantName: "Kiddo" });
    expect(await labels(out.added[0])).toEqual({ name: "Acme - Mint", variantName: "Mint" });
  });

  // B1 R3: a name that is only the parent's prefix is a coded 400 on every writer and nothing is stored.
  const PREFIX_ONLY = { response: { code: "VARIANT_NAME_PREFIX_ONLY" } };

  it("create(): a prefix-only name or variantName is a coded 400; no row is stored", async () => {
    const t = await seedTenant("pfx-create");
    const parent = await mk(t, "Acme");
    await expect(mk(t, "ACME  - ", { parentProductId: parent.id })).rejects.toMatchObject(
      PREFIX_ONLY,
    );
    await expect(
      mk(t, "Mint", { parentProductId: parent.id, variantName: "Acme -" }),
    ).rejects.toMatchObject(PREFIX_ONLY);
    expect(await prisma.product.count({ where: { tenantId: t, parentProductId: parent.id } })).toBe(
      0,
    );
  });

  it("update(): a prefix-only name keeps the stored label (and a bare name is never emptied)", async () => {
    const t = await seedTenant("pfx-update");
    const parent = await mk(t, "Acme");
    const v = await mk(t, "Classic", { parentProductId: parent.id, variantName: "Classic" });
    await expect(patch(t, v.id, { name: "Acme - " })).rejects.toMatchObject(PREFIX_ONLY);
    await expect(patch(t, v.id, { variantName: "acme -" })).rejects.toMatchObject(PREFIX_ONLY);
    expect(await labels(v.id)).toEqual({ name: "Acme - Classic", variantName: "Classic" });
  });

  it("bulkAssignParent: a prefix-only assignment is a failed row, stored nothing", async () => {
    const t = await seedTenant("pfx-bulk");
    const parent = await mk(t, "Acme");
    const x = await mk(t, "Standalone X");
    const res = await inTenant(t, () =>
      products.bulkAssignParent({
        parentProductId: parent.id,
        assignments: [{ id: x.id, variantName: "Acme - " }],
      } as never),
    );
    expect(res.succeeded).toEqual([]);
    expect(res.failed.map((f) => f.id)).toEqual([x.id]);
    expect((await fresh(x.id)).parentProductId).toBeNull();
  });

  it("family create / grid refuse a prefix-only variant; nothing is written", async () => {
    const t = await seedTenant("pfx-family");
    await expect(
      inTenant(t, () =>
        families.createFamily(
          {
            family: { name: "Acme", pricePerUnit: "1.00" },
            variants: [{ name: "Acme - ", pricePerUnit: "1.00" }],
          } as never,
          null,
        ),
      ),
    ).rejects.toMatchObject(PREFIX_ONLY);
    expect(await prisma.product.count({ where: { tenantId: t } })).toBe(0);

    const res = await inTenant(t, () =>
      families.createFamily(
        {
          family: { name: "Acme", pricePerUnit: "1.00" },
          variants: [{ name: "Kid", pricePerUnit: "1.00" }],
        } as never,
        null,
      ),
    );
    const kid = res.variants[0].id;
    await expect(
      inTenant(t, () =>
        families.updateVariants(
          res.family.id,
          { update: [{ id: kid, name: "ACME -" }] } as never,
          null,
        ),
      ),
    ).rejects.toMatchObject(PREFIX_ONLY);
    await expect(
      inTenant(t, () =>
        families.updateVariants(
          res.family.id,
          { add: [{ name: "acme - ", pricePerUnit: "1.00" }] } as never,
          null,
        ),
      ),
    ).rejects.toMatchObject(PREFIX_ONLY);
    expect(await labels(kid)).toEqual({ name: "Acme - Kid", variantName: "Kid" });
    expect(
      await prisma.product.count({ where: { tenantId: t, parentProductId: res.family.id } }),
    ).toBe(1);
  });

  it("stock split: a prefix-only new variant is a coded 400 and no variant is created", async () => {
    const t = await seedTenant("pfx-split");
    const user = await prisma.user.create({
      data: { email: `${t}@example.invalid`, username: `u-${t}`, role: "OPERATOR", tenantId: t },
    });
    const parent = await prisma.product.create({
      data: {
        tenantId: t,
        name: "Acme",
        unit: "each",
        pricePerUnit: "10.00",
        priceTier2: "10.00",
        priceTier3: "10.00",
        priceTier4: "10.00",
        priceTier5: "10.00",
        currentStock: 20,
        averageCost: 4,
      },
    });
    await expect(
      inTenant(t, () =>
        inventory.assignToVariants(
          {
            parentProductId: parent.id,
            assignments: [{ newVariant: { name: "ACME - " }, qty: 5 }],
          } as never,
          user.id,
        ),
      ),
    ).rejects.toMatchObject(PREFIX_ONLY);
    expect(await prisma.product.count({ where: { tenantId: t, parentProductId: parent.id } })).toBe(
      0,
    );
  });
});
