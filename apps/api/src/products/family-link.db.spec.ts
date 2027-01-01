/**
 * W-3743 (N3b) on a real Postgres, throwaway `qa-*` tenants: a bulk link that finds or makes its heading, and the one Undo
 * of a whole press. Run by the DB lane (`npm run local:test:db`).
 */
import { Test, TestingModule } from "@nestjs/testing";
import { randomUUID } from "crypto";
import { plainToInstance } from "class-transformer";
import { validateSync } from "class-validator";
import { ProductsService } from "./products.service";
import { FamilyJoinService } from "./family-join.service";
import { ProductFamilyLinksService } from "./product-family-links.service";
import { ProductFamiliesService } from "./product-families.service";
import { BulkAssignParentDto } from "./dto/bulk-assign-parent.dto";
import { AuditService } from "../audit/audit.service";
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
  return assertTestTenant(`qa-w3743-${RUN_SUFFIX}-${tenantSeq}-${label}`, "family-link.db.spec.ts");
};

describeDb("W-3743: families in bulk, and one Undo (real Postgres)", () => {
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let products: ProductsService;
  let links: ProductFamilyLinksService;
  let join: FamilyJoinService;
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
        ProductFamilyLinksService,
        FamilyJoinService,
        AuditService,
        { provide: PrismaService, useValue: prisma },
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
    links = module.get(ProductFamilyLinksService);
    join = module.get(FamilyJoinService);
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
    await prisma.invoiceItem.deleteMany({ where: { tenantId } });
    await prisma.invoice.deleteMany({ where: { tenantId } });
    await prisma.customer.deleteMany({ where: { tenantId } });
    await prisma.stockMovement.deleteMany({ where: { tenantId } });
    await prisma.stockLot.deleteMany({ where: { tenantId } });
    await prisma.auditLog.deleteMany({ where: { tenantId } });
    await prisma.productCategoryLabel.deleteMany({ where: { tenantId } });
    await prisma.productCategory.deleteMany({ where: { tenantId } });
    await prisma.product.deleteMany({ where: { tenantId, parentProductId: { not: null } } });
    await prisma.product.deleteMany({ where: { tenantId } });
    await prisma.user.deleteMany({ where: { tenantId } });
    await prisma.tenant.delete({ where: { id: tenantId } });
  }

  async function seedTenant(label: string): Promise<string> {
    const slug = freshTenantSlug(label);
    const tenant = await prisma.tenant.create({ data: { slug, name: `w3743 ${slug}` } });
    createdTenantIds.push(tenant.id);
    return tenant.id;
  }

  const FAMILY = "Acme Bar 15K 5CT";
  const actor = { actorId: null, actorName: null };
  const mk = (tenantId: string, name: string, extra: Record<string, unknown> = {}) =>
    prisma.product.create({
      data: { tenantId, name, unit: "each", pricePerUnit: "40.00", ...extra },
    });
  const flavors = (tenantId: string, ...names: string[]) =>
    Promise.all(names.map((f) => mk(tenantId, `${FAMILY} - ${f}`)));
  type Row = { id: string; name: string };
  const row = ({ id, name }: Row) => ({ id, variantName: name.split(" - ").pop() as string });
  /** The body as the route reads it: validated, then handed to the service. */
  const press = (tenantId: string, body: object) =>
    tenantCtx.run(tenantId, async () => {
      const dto = plainToInstance(BulkAssignParentDto, body);
      expect(validateSync(dto, { whitelist: true })).toEqual([]);
      return (await links.link(dto, actor)) as Awaited<ReturnType<typeof links.link>> & {
        family: Row;
        linkId: string;
      };
    });
  const link = (tenantId: string, rows: Row[], linkId: string, more: object = {}) =>
    press(tenantId, { familyName: FAMILY, linkId, assignments: rows.map(row), ...more });
  const undo = (tenantId: string, linkId: string, after?: string) =>
    tenantCtx.run(tenantId, () => links.undo({ linkId, after }, actor));
  const last = (tenantId: string) => tenantCtx.run(tenantId, () => links.last());
  const now = (rows: Row[]) =>
    Promise.all(rows.map(({ id }) => prisma.product.findUniqueOrThrow({ where: { id } })));
  const held = (p: Awaited<ReturnType<typeof now>>[number]) =>
    [p.name, p.variantName, p.nameIsWhole, p.kind, p.parentProductId] as const;
  const history = (tenantId: string) =>
    prisma.auditLog.count({ where: { tenantId, action: "product.family_assigned" } });

  it("links 3 under a new name: 1 heading at the usual price, whole names, prices the same", async () => {
    const t = await seedTenant("new");
    const rows = [
      ...(await flavors(t, "Mint", "Lime")),
      await mk(t, `${FAMILY} - Kiwi`, { pricePerUnit: "45.00" }),
    ];
    const out = await link(t, rows, randomUUID());
    expect(out.failed).toEqual([]);
    expect(out.succeeded).toHaveLength(3);
    const [heading, ...more] = await prisma.product.findMany({
      where: { tenantId: t, kind: "FAMILY" },
    });
    expect(more).toEqual([]);
    expect([heading.id, heading.name, heading.category, `${heading.pricePerUnit}`]).toEqual([
      out.family.id,
      FAMILY,
      null,
      "40",
    ]);
    const after = await now(rows);
    expect(after.map(held)).toEqual(
      ["Mint", "Lime", "Kiwi"].map((f) => [`${FAMILY} - ${f}`, f, true, "VARIANT", heading.id]),
    );
    expect(after.map((p) => `${p.pricePerUnit}`)).toEqual(["40", "40", "45"]);
  });

  it("Undo puts 2 back as they were and lists the one a person renamed", async () => {
    const t = await seedTenant("undo");
    const rows = await flavors(t, "Mint", "Lime", "Kiwi");
    const linkId = randomUUID();
    const { family } = await link(t, rows, linkId);
    await tenantCtx.run(t, () =>
      products.update(rows[2].id, { name: "Acme Kiwi Special" } as never, {
        packPrecondition: "internal",
      }),
    );
    expect((await last(t)).last).toMatchObject({ linkId, products: 2, families: 1 });
    const out = await undo(t, linkId);
    expect(out.done.sort()).toEqual([rows[0].id, rows[1].id].sort());
    expect(out.kept).toEqual([
      {
        id: rows[2].id,
        name: "Acme Kiwi Special",
        reason: expect.stringContaining("changed after"),
      },
    ]);
    expect([out.left, out.next]).toEqual([0, null]);
    expect((await now(rows)).map(held)).toEqual([
      [`${FAMILY} - Mint`, null, false, "STANDARD", null],
      [`${FAMILY} - Lime`, null, false, "STANDARD", null],
      ["Acme Kiwi Special", "Kiwi", true, "VARIANT", family.id],
    ]);
    expect((await now([family]))[0].isActive).toBe(true); // one is still in it
    // pressed again: the same answer, nothing written
    const written = await history(t);
    expect((await undo(t, linkId)).done).toHaveLength(2);
    expect(await history(t)).toBe(written);
    expect(await last(t)).toEqual({ last: null });
  });

  it("two requests with one name at once make 1 heading, and a press sent twice writes no second history row", async () => {
    const t = await seedTenant("twice");
    const rows = await flavors(t, "Mint", "Lime", "Kiwi", "Plum");
    const linkId = randomUUID();
    const [a, b] = await Promise.all([
      link(t, rows.slice(0, 3), linkId),
      link(t, rows.slice(1), linkId, { familyName: FAMILY.toLowerCase() }),
    ]);
    expect([a.failed, b.failed]).toEqual([[], []]);
    expect(a.family.id).toBe(b.family.id);
    expect(await prisma.product.count({ where: { tenantId: t, kind: "FAMILY" } })).toBe(1);
    expect(await history(t)).toBe(4);
    const again = await link(t, rows, linkId);
    expect([again.succeeded.length, again.failed]).toEqual([4, []]);
    expect(await history(t)).toBe(4);
    // in parts: `after` goes on behind a product, whatever became of it, and the empty heading goes at the end
    const [first] = rows.map((r) => r.id).sort();
    expect((await undo(t, linkId, first)).done).toHaveLength(3);
    expect((await now([a.family]))[0].isActive).toBe(true);
    expect((await undo(t, linkId)).done).toHaveLength(4);
    expect((await now([a.family]))[0].isActive).toBe(false);
  });

  it("Undo takes the family's labels of the link along, and leaves a later one on the product", async () => {
    const t = await seedTenant("labels");
    const [mint] = await flavors(t, "Mint");
    const heading = await mk(t, FAMILY, { kind: "FAMILY" });
    const label = async (name: string) => {
      const category = await prisma.productCategory.create({
        data: { tenantId: t, name } as never,
      });
      await prisma.productCategoryLabel.create({
        data: { tenantId: t, productId: heading.id, categoryId: category.id, mode: "INCLUDE" },
      });
      return category.id;
    };
    await label("Acme before");
    const linkId = randomUUID();
    expect((await link(t, [mint], linkId)).family.id).toBe(heading.id); // found, not made twice
    const later = await label("Acme later");
    expect((await undo(t, linkId)).done).toEqual([mint.id]);
    const own = await prisma.productCategoryLabel.findMany({ where: { productId: mint.id } });
    expect(own.map((l) => l.categoryId)).toEqual([later]);
    expect((await now([heading]))[0].isActive).toBe(true); // this press didn't make it
  });

  it("a product whose old name is taken now stays linked and is listed; a move goes back to its old family", async () => {
    const t = await seedTenant("taken");
    const [mint] = await flavors(t, "Mint");
    const old = await mk(t, "Acme Old", { kind: "FAMILY" });
    const lime = await mk(t, "Lime", {
      variantName: "Lime",
      kind: "VARIANT",
      parentProductId: old.id,
    });
    const linkId = randomUUID();
    const { family } = await link(t, [mint, lime], linkId);
    await mk(t, `${FAMILY} - Mint`);
    const out = await undo(t, linkId);
    expect(out.done).toEqual([lime.id]);
    expect(out.kept).toEqual([
      { id: mint.id, name: mint.name, reason: `A product named "${FAMILY} - Mint" already exists` },
    ]);
    expect((await now([mint, lime])).map(held)).toEqual([
      [`${FAMILY} - Mint`, "Mint", true, "VARIANT", family.id],
      ["Lime", "Lime", false, "VARIANT", old.id],
    ]);
  });

  it("names the family of a product somebody else moved, and the others go on", async () => {
    const t = await seedTenant("moved");
    const rows = await flavors(t, "Mint", "Lime");
    const other = await mk(t, "Acme Other", { kind: "FAMILY" });
    await prisma.product.update({ where: { id: rows[0].id }, data: { parentProductId: other.id } });
    const out = await press(t, {
      familyName: FAMILY,
      assignments: rows.map((r) => ({ ...row(r), seenParentId: null })),
    });
    expect(out.succeeded).toEqual([rows[1].id]);
    expect(out.failed).toEqual([
      { id: rows[0].id, reason: 'It is already in the family "Acme Other".' },
    ]);
    // the same when the move lands after the first look, before the write
    const [kiwi] = await flavors(t, "Kiwi");
    const assign = products.assignToParent.bind(products);
    const spy = jest.spyOn(products, "assignToParent").mockImplementationOnce(async (...args) => {
      await prisma.product.update({ where: { id: kiwi.id }, data: { parentProductId: other.id } });
      return assign(...args);
    });
    const late = await press(t, {
      familyName: FAMILY,
      assignments: [{ ...row(kiwi), seenParentId: null }],
    });
    spy.mockRestore();
    expect(late.failed).toEqual([
      { id: kiwi.id, reason: 'It is already in the family "Acme Other".' },
    ]);
  });

  it("a product that is sold itself is no heading: that family is refused, another name works", async () => {
    const t = await seedTenant("sold");
    const rows = await flavors(t, "Mint", "Lime");
    const sold = await mk(t, FAMILY, { sku: `S-${RUN_SUFFIX}` });
    const refused = `There is already a product called "${FAMILY}". Give the family another name.`;
    const two = await Promise.allSettled([
      link(t, [rows[0]], randomUUID()),
      link(t, [rows[1]], randomUUID(), { familyName: undefined, parentProductId: sold.id }),
    ]);
    expect(two.map((r) => r.status === "rejected" && r.reason.message)).toEqual([refused, refused]);
    expect((await now([...rows, sold])).map((p) => p.parentProductId)).toEqual([null, null, null]);
    expect((await last(t)).last).toBeNull();
    const out = await link(t, [...rows, sold], randomUUID(), { familyName: `${FAMILY} All` });
    expect([out.failed, out.succeeded.length]).toEqual([[], 3]);
  });

  it("only archived flavors: a product that is sold itself stays no heading, a family still gets more", async () => {
    const t = await seedTenant("old-flavors");
    const rows = await flavors(t, "Mint", "Lime");
    const sold = await mk(t, FAMILY);
    const family = await mk(t, "Acme Old", { kind: "FAMILY" });
    for (const { id } of [sold, family]) {
      await mk(t, `Gone ${id}`, { parentProductId: id, kind: "VARIANT", isActive: false });
    }
    const before = await now([...rows, sold]);
    const two = await Promise.allSettled([
      link(t, [rows[0]], randomUUID()),
      link(t, [rows[1]], randomUUID(), { familyName: undefined, parentProductId: sold.id }),
    ]);
    const refused = `There is already a product called "${FAMILY}". Give the family another name.`;
    expect(two.map((r) => r.status === "rejected" && r.reason.message)).toEqual([refused, refused]);
    expect(await now([...rows, sold])).toEqual(before);
    expect(await prisma.auditLog.count({ where: { tenantId: t } })).toBe(0);
    const out = await link(t, rows, randomUUID(), { familyName: family.name });
    expect([out.family.id, out.succeeded.length, out.failed]).toEqual([family.id, 2, []]);
  });

  it("a parent that has flavors, sold or not, still gets more; a press nobody could join leaves no heading", async () => {
    const t = await seedTenant("parent");
    const [mint] = await flavors(t, "Mint");
    const parent = await mk(t, FAMILY);
    await mk(t, "Lime", { parentProductId: parent.id });
    const out = await link(t, [mint], randomUUID());
    expect([out.family.id, out.failed]).toEqual([parent.id, []]);
    const none = await link(t, [parent], randomUUID(), { familyName: "Acme None" });
    expect([none.succeeded, none.failed.length]).toEqual([[], 1]);
    expect((await now([none.family]))[0].isActive).toBe(false);
  });

  it("a product archived since the page read it is listed, and the others are linked", async () => {
    const t = await seedTenant("archived");
    const [mint, lime] = await flavors(t, "Mint", "Lime");
    await prisma.product.update({ where: { id: lime.id }, data: { isActive: false } });
    const out = await link(t, [mint, lime], randomUUID());
    expect(out.failed).toEqual([{ id: lime.id, reason: "It is archived." }]);
    expect((await now([lime]))[0].parentProductId).toBeNull();
    expect(out.succeeded).toEqual([mint.id]);
  });

  it("Undo pressed twice at once: both say all 4 are back, and each is written once", async () => {
    const t = await seedTenant("both");
    const rows = await flavors(t, "Mint", "Lime", "Kiwi", "Plum");
    const linkId = randomUUID();
    await link(t, rows, linkId);
    const both = await Promise.all([undo(t, linkId), undo(t, linkId)]);
    expect(both.map((o) => [o.done.length, o.kept])).toEqual([
      [4, []],
      [4, []],
    ]);
    expect(await history(t)).toBe(8); // 4 links, 4 undone
  });

  it("Undo of more than 200 goes on from next until none is left", async () => {
    const t = await seedTenant("parts");
    const linkId = randomUUID();
    const productIds = Array.from({ length: 201 }, () => randomUUID());
    const press = { familyId: randomUUID(), made: false, productIds };
    const undone = (meta: object) =>
      productIds.map((entityId) => ({
        tenantId: t,
        action: "product.family_assigned",
        entityType: "Product",
        entityId,
        meta,
      }));
    await prisma.auditLog.create({
      data: { tenantId: t, action: "x", entityType: "ProductLink", entityId: linkId, meta: press },
    });
    await prisma.auditLog.createMany({ data: undone({ linkId }) });
    await prisma.auditLog.createMany({ data: undone({ undoOf: linkId }) });
    const first = await undo(t, linkId);
    expect([first.done.length, first.left]).toEqual([200, 1]);
    const second = await undo(t, linkId, first.next as string);
    expect([second.done.length, second.left, second.next]).toEqual([1, 0, null]);
    expect(new Set([...first.done, ...second.done]).size).toBe(201);
  });

  it("two spaces in the name are one, and no name at all is refused before anything runs", async () => {
    const t = await seedTenant("name");
    const [mint, lime] = await flavors(t, "Mint", "Lime");
    const { family } = await link(t, [mint], randomUUID());
    const more = { familyName: " Acme  Bar\u00a015K 5CT " };
    expect((await link(t, [lime], randomUUID(), more)).family).toEqual(family);
    const body = { familyName: null, linkId: randomUUID(), assignments: [row(mint)] };
    const refused = validateSync(plainToInstance(BulkAssignParentDto, body) as object);
    expect(refused.map((e) => e.property)).toEqual(["parentProductId"]);
  });

  it("a recipe is a recipe again after Undo", async () => {
    const t = await seedTenant("recipe");
    const mix = await mk(t, `${FAMILY} - Mix`, { kind: "RECIPE" });
    const linkId = randomUUID();
    expect((await link(t, [mix], linkId)).failed).toEqual([]);
    expect((await now([mix]))[0].kind).toBe("VARIANT");
    expect((await undo(t, linkId)).done).toEqual([mix.id]);
    expect((await now([mix]))[0].kind).toBe("RECIPE");
  });

  it("N6: a new flavor joins with its own price, cost and box, as `auto`; its Undo leaves the product, and the card keeps the person's own press", async () => {
    const t = await seedTenant("auto");
    const rows = await flavors(t, "Mint", "Lime", "Kiwi");
    const own = randomUUID();
    const { family } = await link(t, rows, own);
    const grape = await tenantCtx.run(t, () =>
      products.create({
        name: `${FAMILY} - Grape`,
        unit: "each",
        pricePerUnit: "41.00",
        standardCost: "7.25",
      } as never),
    );
    const out = await tenantCtx.run(t, () => join.join([grape.id], actor, "auto"));
    const read = async () => (await now([grape]))[0];
    const money = (p: Awaited<ReturnType<typeof read>>) =>
      [p.pricePerUnit, p.priceTier2, p.standardCost, p.unitsPerBox].map(String);
    const linked = await read();
    expect(held(linked)).toEqual([`${FAMILY} - Grape`, "Grape", true, "VARIANT", family.id]);
    expect(out).toMatchObject({ joined: [{ id: grape.id, family }], unsure: [] });
    expect(Number(linked.pricePerUnit)).toBe(41);
    expect(money(linked)).toEqual(money(grape as never));
    const audit = await prisma.auditLog.findFirstOrThrow({
      where: { tenantId: t, entityId: grape.id, action: "product.family_assigned" },
    });
    expect(audit.meta).toMatchObject({ via: "auto", linkId: out!.linkId });
    expect((await last(t)).last).toMatchObject({ linkId: own, products: 3 });
    expect((await undo(t, out!.linkId)).done).toEqual([grape.id]);
    const alone = await read();
    expect(held(alone)).toEqual([`${FAMILY} - Grape`, null, false, "STANDARD", null]);
    expect([alone.isActive, Number(alone.pricePerUnit)]).toEqual([true, 41]);
  });

  it("N6: the name of a flavor that joined by itself is refused; one a person put in a family is free, as before", async () => {
    const t = await seedTenant("double");
    await link(t, await flavors(t, "Mint", "Lime", "Kiwi"), randomUUID());
    const make = (name: string) =>
      tenantCtx.run(t, () =>
        products.create({ name, unit: "each", pricePerUnit: "41.00" } as never),
      );
    const grape = await make(`${FAMILY} - Grape`);
    const out = await tenantCtx.run(t, () => join.join([grape.id], actor, "auto"));
    expect(out?.joined).toHaveLength(1);
    const again = `${FAMILY} - GRAPE`;
    await expect(make(again)).rejects.toMatchObject({
      status: 409,
      message: `A product named "${again}" already exists`,
    });
    expect((await make("Grape")).parentProductId).toBeNull();
    expect((await make(`${FAMILY} - Mint`)).parentProductId).toBeNull(); // a person linked that one
    // a rename gives it a name it never had alone: free
    const heading = out!.joined[0].family.id;
    const { familyRename } = (await tenantCtx.run(t, () =>
      products.update(heading, { name: "Acme Bar 20K 5CT" } as never, {
        packPrecondition: "internal",
      }),
    )) as { familyRename?: { linkId: string } };
    expect((await now([grape]))[0].name).toBe("Acme Bar 20K 5CT - Grape");
    expect((await make("Acme Bar 20K 5CT - Grape")).parentProductId).toBeNull();
    await undo(t, familyRename!.linkId);
    // out again, and back in by a person: now it is their choice
    await undo(t, out!.linkId);
    expect((await link(t, [grape], randomUUID())).failed).toEqual([]);
    expect((await make(again)).parentProductId).toBeNull();
  });

  // The product page's own write: PATCH { parentProductId }, null for out and the family's id for its Undo.
  it.each([
    [
      "a whole name",
      "FAMILY",
      { name: `${FAMILY} - Mint`, variantName: "Mint", nameIsWhole: true },
    ],
    ["an old short name", "FAMILY", { name: "Mint", variantName: "Mint", nameIsWhole: false }],
    ["no flavor", "FAMILY", { name: "Acme Pod - Mint", variantName: null, nameIsWhole: true }],
    [
      "a family that is sold itself, its last flavor",
      "STANDARD",
      { name: `${FAMILY} - Mint`, variantName: "Mint", nameIsWhole: true },
    ],
    [
      "a product that is switched off",
      "FAMILY",
      { name: `${FAMILY} - Mint`, variantName: "Mint", nameIsWhole: true, isActive: false },
    ],
  ])(
    "W-3607: out of its family and back changes no price, stock, code or invoice line: %s",
    async (_case, kind, names) => {
      const t = await seedTenant("out");
      const family = await mk(t, FAMILY, { kind });
      const { id } = await prisma.product.create({
        data: {
          ...names,
          tenantId: t,
          unit: "box",
          pricePerUnit: "41.00",
          priceTier2: "39.00",
          standardCost: "30.0000",
          unitsPerBox: 5,
          currentStock: 7,
          sku: "ACME-1",
          barcode: "00012345678905",
          unitSku: "ACME-1-EA",
          kind: kind === "FAMILY" ? "VARIANT" : "STANDARD",
          parentProductId: family.id,
        } as never,
      });
      const user = await prisma.user.create({
        data: {
          tenantId: t,
          username: `acme-${RUN_SUFFIX}-${tenantSeq}`,
          email: `acme-${RUN_SUFFIX}-${tenantSeq}@example.test`,
          password: "x",
          role: "CUSTOMER",
        } as never,
      });
      const customer = await prisma.customer.create({
        data: {
          tenantId: t,
          userId: user.id,
          businessName: "Acme Shop",
          contactName: "A",
        } as never,
      });
      const invoice = await prisma.invoice.create({
        data: {
          tenantId: t,
          customerId: customer.id,
          invoiceNumber: `INV-${RUN_SUFFIX}-${tenantSeq}`,
          status: "SENT",
          issueDate: new Date("2026-12-01T00:00:00.000Z"),
          subtotal: 82,
          taxAmount: 0,
          total: 82,
        } as never,
      });
      await prisma.invoiceItem.create({
        data: {
          tenantId: t,
          invoiceId: invoice.id,
          productId: id,
          description: `${FAMILY} - Mint`,
          qty: 2,
          unitPrice: 41,
          subtotal: 82,
        } as never,
      });
      const read = async () => {
        const p = await prisma.product.findUniqueOrThrow({ where: { id } });
        const { name, variantName, nameIsWhole, kind: k, parentProductId, updatedAt, ...rest } = p;
        const line = await prisma.invoiceItem.findFirstOrThrow({ where: { productId: id } });
        const shown = nameIsWhole ? name : `${FAMILY} - ${name}`;
        return {
          at: { shown, variantName, kind: k, parentProductId },
          rest: JSON.stringify([rest, line]),
        };
      };
      const move = (parentProductId: string | null) =>
        tenantCtx.run(t, () =>
          products.update(id, { parentProductId } as never, {
            packPrecondition: "client",
            reparentVia: "editor",
          }),
        );
      const before = await read();
      await move(null);
      const out = await read();
      expect(out.at).toMatchObject({ shown: before.at.shown, parentProductId: null });
      expect(out.rest).toBe(before.rest);
      await move(family.id);
      expect(await read()).toEqual(before);
    },
  );

  it("another business sees nothing of it: not the products, not the Undo", async () => {
    const [t, stranger] = [await seedTenant("mine"), await seedTenant("theirs")];
    const rows = await flavors(t, "Mint");
    const linkId = randomUUID();
    await link(t, rows, linkId);
    await expect(undo(stranger, linkId)).rejects.toMatchObject({ status: 404 });
    expect(await last(stranger)).toEqual({ last: null });
    await expect(link(stranger, rows, randomUUID())).rejects.toMatchObject({ status: 404 });
    expect(await prisma.product.count({ where: { tenantId: stranger } })).toBe(0);
  });
});
