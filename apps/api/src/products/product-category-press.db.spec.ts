/**
 * W-4027 on a real Postgres, throwaway `qa-*` tenants: the "No category" filter, and one category for many products with
 * its one Undo. Run by the DB lane (`npm run local:test:db`).
 */
import { Test, TestingModule } from "@nestjs/testing";
import { randomUUID } from "crypto";
import { ProductsService } from "./products.service";
import { ProductCategoryPressService } from "./product-category-press.service";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { StorageService } from "../storage/storage.service";
import { AddonService } from "../billing/addon.service";
import { SystemConfigService } from "../system-config/system-config.service";
import { EntitlementsService } from "../billing/entitlements.service";
import { FeatureOverrideService } from "../billing/feature-override.service";
import { entitlementAuthorityFromEntitlements } from "../testing/entitlement-authority-provider";
import { FeatureConfigService } from "../billing/feature-config.service";
import { PromotionsService } from "../promotions/promotions.service";
import { PlanCatalogService } from "../billing/plan-catalog.service";
import { RouteFlowGateway } from "../gateways/routeflow.gateway";
import { AuditService } from "../audit/audit.service";
import { ProductLabelsAdminService } from "../product-categories/product-labels-admin.service";
import { ProductLabelsService } from "../product-labels/product-labels.service";
import { SellingRestrictionsService } from "../selling-restrictions/selling-restrictions.service";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN_SUFFIX = randomUUID().slice(0, 8);
let tenantSeq = 0;
const freshTenantSlug = (label: string): string => {
  tenantSeq += 1;
  return assertTestTenant(
    `qa-w4027c-${RUN_SUFFIX}-${tenantSeq}-${label}`,
    "product-category-press.db.spec.ts",
  );
};

describeDb("W-4027: no category, and one category for many products (real Postgres)", () => {
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let products: ProductsService;
  let press: ProductCategoryPressService;
  const emit = jest.fn();
  const createdTenantIds: string[] = [];

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ProductsService,
        ProductCategoryPressService,
        PromotionsService,
        { provide: FeatureConfigService, useValue: { getEffectiveMode: jest.fn() } },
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
        { provide: RouteFlowGateway, useValue: { emitProductUpdated: emit } },
      ],
    }).compile();
    products = module.get(ProductsService);
    press = module.get(ProductCategoryPressService);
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
    await prisma.sellingRestriction.deleteMany({ where: { tenantId } });
    await prisma.customerAddress.deleteMany({ where: { tenantId } });
    await prisma.customer.deleteMany({ where: { tenantId } });
    await prisma.systemConfig.deleteMany({ where: { tenantId } });
    await prisma.productCategoryLabel.deleteMany({ where: { tenantId } });
    await prisma.productCategory.deleteMany({ where: { tenantId } });
    await prisma.product.deleteMany({ where: { tenantId, parentProductId: { not: null } } });
    await prisma.product.deleteMany({ where: { tenantId } });
    await prisma.user.deleteMany({ where: { tenantId } });
    await prisma.tenant.delete({ where: { id: tenantId } });
  }

  async function seedTenant(label: string): Promise<string> {
    const slug = freshTenantSlug(label);
    const tenant = await prisma.tenant.create({ data: { slug, name: `w4027 ${slug}` } });
    createdTenantIds.push(tenant.id);
    return tenant.id;
  }

  const mk = (tenantId: string, name: string, extra: Record<string, unknown> = {}) =>
    prisma.product.create({
      data: { tenantId, name, unit: "each", pricePerUnit: "1.00", ...extra },
    });
  const variant = (t: string, parentProductId: string, name: string, extra: object = {}) =>
    mk(t, name, { parentProductId, variantName: name, kind: "VARIANT", ...extra });
  const categories = async (...rows: { id: string }[]) =>
    Promise.all(
      rows.map(
        async ({ id }) => (await prisma.product.findUniqueOrThrow({ where: { id } })).category,
      ),
    );
  const quickEdit = (t: string, id: string, category: string | null) =>
    tenantCtx.run(t, () =>
      products.update(id, { category } as never, { packPrecondition: "client" }),
    );

  describe("the filter", () => {
    const list = (t: string, query: object) =>
      tenantCtx.run(t, () => products.findAll({ limit: 50, ...query } as never));
    const names = async (t: string, query: object) =>
      (await list(t, query)).data.map((p: { name: string }) => p.name);

    it("lists what has no category of its own and none from its main product, with the other filters", async () => {
      const t = await seedTenant("filter");
      const set = await mk(t, "Acme Cola", { kind: "FAMILY", category: "Snacks" });
      const blank = await mk(t, "Acme Wrap", { kind: "FAMILY" });
      await variant(t, set.id, "Mint"); // takes Snacks from its main product
      await variant(t, blank.id, "Grape");
      await variant(t, blank.id, "Peach", { category: "Vape" });
      await mk(t, "Widget A");
      await mk(t, "Widget B", { category: "" });
      await mk(t, "Widget C", { category: "Snacks" });
      await mk(t, "Widget D", { isActive: false });
      const none = { uncategorized: true };
      expect(await names(t, none)).toEqual([
        "Acme Wrap",
        "Grape",
        "Widget A",
        "Widget B",
        "Widget D",
      ]);
      expect(await names(t, { ...none, isActive: true, search: "widget" })).toEqual([
        "Widget A",
        "Widget B",
      ]);
      const page = await list(t, { ...none, limit: 2, page: 2 });
      expect(page.data.map((p: { name: string }) => p.name)).toEqual(["Widget A", "Widget B"]);
      expect(page.meta).toMatchObject({ total: 5, totalPages: 3 });
      const ids = await tenantCtx.run(t, () => products.findIds(none as never));
      expect(ids.total).toBe(5);
    });
  });

  it("as today: a category on a main product leaves its variants' own rows alone", async () => {
    const t = await seedTenant("main");
    const main = await mk(t, "Acme Cola", { kind: "FAMILY" });
    const own = await variant(t, main.id, "Mint", { category: "Vape" });
    const blank = await variant(t, main.id, "Grape");
    await quickEdit(t, main.id, "Snacks");
    expect(await categories(main, own, blank)).toEqual(["Snacks", "Vape", null]);
  });

  describe("one press, and its Undo", () => {
    const user = { sub: null, username: "Acme Staff", role: "OPERATOR" } as never;
    const set = (t: string, pressId: string, rows: { id: string }[], category = "Snacks") =>
      tenantCtx.run(t, () => press.set({ pressId, category, ids: rows.map((r) => r.id) }, user));
    const undo = (t: string, pressId: string, who = user) =>
      tenantCtx.run(t, () => press.undo(pressId, who));
    const label = (t: string, name: string) =>
      prisma.productCategory.create({ data: { tenantId: t, name } });
    const labelled = (t: string) => prisma.productCategoryLabel.count({ where: { tenantId: t } });
    const NEW = { category: "Snacks", isNew: true };
    const ALL = { ...NEW, regulated: [], gone: 0 };

    it("all three end in it, the count is the real one, and Undo gives each what it had", async () => {
      const t = await seedTenant("three");
      const rows = [
        await mk(t, "Widget A"),
        await mk(t, "Widget B", { category: "" }),
        await mk(t, "Widget C", { category: "Mint" }),
        await mk(t, "Widget D", { category: "Snacks" }),
      ];
      const other = await mk(t, "Widget E", { category: "Mint" });
      await label(t, "snacks");
      const id = randomUUID();
      expect(await set(t, id, rows)).toEqual({ changed: 3, unchanged: 1, ...ALL, isNew: false });
      expect(await categories(...rows, other)).toEqual([...Array(4).fill("Snacks"), "Mint"]);
      expect(await labelled(t)).toBe(3);
      const log = await prisma.auditLog.findMany({
        where: { tenantId: t, entityId: rows[2].id, action: { startsWith: "product.category" } },
      });
      expect(log.map((l) => [l.action, l.meta])).toEqual([
        ["product.category-set", { pressId: id, from: "Mint", to: "Snacks" }],
      ]);

      expect(await undo(t, id)).toEqual({ changed: 3, kept: [] });
      expect(await categories(...rows, other)).toEqual([null, "", "Mint", "Snacks", "Mint"]);
      expect(await labelled(t)).toBe(0); // the labels the press added go too

      // a second Undo answers the same and moves nothing, also what a person set again since
      await quickEdit(t, rows[0].id, "Snacks");
      expect(await undo(t, id)).toEqual({ changed: 3, kept: [] });
      expect(await categories(rows[0])).toEqual(["Snacks"]);
    });

    it("Undo leaves what somebody changed since, and names it", async () => {
      const t = await seedTenant("between");
      const main = await mk(t, "Acme Cola", { kind: "FAMILY" });
      const rows = [await mk(t, "Widget A"), await variant(t, main.id, "Mint")];
      const id = randomUUID();
      await set(t, id, rows);
      await quickEdit(t, rows[1].id, "Vape");
      expect(await undo(t, id)).toEqual({ changed: 1, kept: ["Acme Cola - Mint"] });
      expect(await categories(...rows)).toEqual([null, "Vape"]);
    });

    it("the same press sent twice, at once and later, is one change with one Undo", async () => {
      const t = await seedTenant("twice");
      const rows = [await mk(t, "Widget A"), await mk(t, "Widget B", { category: "Mint" })];
      const id = randomUUID();
      const both = await Promise.all([set(t, id, rows), set(t, id, rows)]);
      expect([...both, await set(t, id, rows)]).toEqual(
        Array(3).fill({ changed: 2, unchanged: 0, ...ALL }),
      );
      expect(
        await prisma.auditLog.count({
          where: { tenantId: t, entityId: id, action: "product.category-set" },
        }),
      ).toBe(1);
      await undo(t, id);
      expect(await categories(...rows)).toEqual([null, "Mint"]);
    });

    it("a main product: only its own row, as today", async () => {
      const t = await seedTenant("press-main");
      const main = await mk(t, "Acme Cola", { kind: "FAMILY" });
      const own = await variant(t, main.id, "Mint", { category: "Vape" });
      const blank = await variant(t, main.id, "Grape");
      await set(t, randomUUID(), [main]);
      expect(await categories(main, own, blank)).toEqual(["Snacks", "Vape", null]);
    });

    describe("what can't take it", () => {
      let t: string;
      let reg: { id: string };
      let same: { id: string };
      const USED = { category: "Snacks", isNew: false };
      beforeAll(async () => {
        t = await seedTenant("mixed");
        const type = await prisma.trackedCategory.create({ data: { tenantId: t, name: "Type" } });
        const sub = await prisma.trackedSubcategory.create({
          data: { tenantId: t, trackedCategoryId: type.id, name: "Mint" },
        });
        const tracked = { trackedCategoryId: type.id, trackedSubcategoryId: sub.id };
        reg = await mk(t, "Widget R", { ...tracked, category: "Mint" });
        same = await mk(t, "Widget S", { ...tracked, category: "Snacks" });
      });
      beforeEach(() => emit.mockClear());
      afterAll(async () => {
        const data = { trackedCategoryId: null, trackedSubcategoryId: null };
        await prisma.product.updateMany({ where: { tenantId: t }, data });
        await prisma.trackedSubcategory.deleteMany({ where: { tenantId: t } });
        await prisma.trackedCategory.deleteMany({ where: { tenantId: t } });
      });

      it("all regulated: nothing is written or sent, and a repeat says the same", async () => {
        const none = { ...USED, changed: 0, unchanged: 0, regulated: ["Widget R"], gone: 0 };
        const id = randomUUID();
        expect([await set(t, id, [reg]), await set(t, id, [reg])]).toEqual([none, none]);
        expect(await undo(t, id)).toEqual({ changed: 0, kept: [] });
        expect(await categories(reg)).toEqual(["Mint"]);
        expect(await prisma.auditLog.count({ where: { tenantId: t } })).toBe(0);
        expect(emit).not.toHaveBeenCalled();
      });

      it("a mixed press sets the rest, names the regulated and counts the gone; Undo takes back only its own", async () => {
        const a = await mk(t, "Widget A", { category: "Vape" });
        const theirs = await mk(await seedTenant("other"), "Widget X");
        const id = randomUUID();
        const mixed = { ...USED, changed: 1, unchanged: 1, regulated: ["Widget R"], gone: 2 };
        expect(await set(t, id, [a, reg, same, { id: randomUUID() }, theirs])).toEqual(mixed);
        expect(await categories(a, reg, same, theirs)).toEqual(["Snacks", "Mint", "Snacks", null]);
        // the press id decides: a repeat gets the first answer, also with another list, and writes nothing
        const b = await mk(t, "Widget B");
        expect(await set(t, id, [b])).toEqual(mixed);
        expect(await categories(b)).toEqual([null]);
        expect(emit).toHaveBeenCalledTimes(1);
        expect(await undo(t, id)).toEqual({ changed: 1, kept: [] });
        expect(await categories(a, reg, same)).toEqual(["Vape", "Mint", "Snacks"]);
      });
    });

    describe("the label the press adds, with a rule on it (no sale to CA)", () => {
      let t: string;
      let customerId: string;
      let categoryId: string;
      let engine: SellingRestrictionsService;
      let admin: ProductLabelsAdminService;
      const rule = (jurisdiction: "STATE" | "FEDERAL", states: string[]) =>
        prisma.sellingRestriction.create({
          data: {
            tenantId: t,
            categoryId,
            jurisdiction,
            states,
            reason: "Acme",
            effectiveFrom: new Date("2026-01-01T00:00:00Z"),
          },
        });
      beforeAll(() => {
        const read = new ProductLabelsService(prisma);
        engine = new SellingRestrictionsService(prisma, read);
        admin = new ProductLabelsAdminService(prisma, new AuditService(prisma), read);
      });
      beforeEach(async () => {
        t = await seedTenant("rule");
        await prisma.systemConfig.create({
          data: { tenantId: t, key: "selling_restrictions.enabled", value: "true" },
        });
        const email = `${randomUUID()}@acme.test`;
        const { id: userId } = await prisma.user.create({
          data: { tenantId: t, email, username: email, role: "CUSTOMER" },
        });
        const names = { businessName: "Acme", contactName: "A" };
        customerId = (await prisma.customer.create({ data: { tenantId: t, userId, ...names } })).id;
        const at = { line1: "1 Test St", city: "Testville", state: "CA", zip: "00000" };
        const kind = { stateCode: "CA", isDefault: true, addressType: "BILLING" as const };
        await prisma.customerAddress.create({
          data: { tenantId: t, customerId, ...at, ...kind },
        });
        categoryId = (await label(t, "Snacks")).id;
      });
      const mayBuy = async ({ id: productId }: { id: string }) =>
        (
          await tenantCtx.run(t, () =>
            engine.checkLinesSellable({
              tenantId: t,
              customerId,
              lines: [{ productId, qtyDelta: 1 }],
              channel: "STAFF",
              fulfilmentKind: "DELIVERY",
            }),
          )
        ).outcome;
      const byHand = (p: { id: string }, mode: "INCLUDE" | "EXCLUDE" = "INCLUDE") =>
        tenantCtx.run(t, () =>
          admin.setLabel(p.id, categoryId, { mode, reason: "ok" } as never, user),
        );

      it("goes with Undo, so the product can be ordered again, and a later category brings it back", async () => {
        await rule("STATE", ["CA"]);
        const main = await mk(t, "Acme Cola", { kind: "FAMILY" });
        const rows = [await mk(t, "Widget A"), main, await variant(t, main.id, "Mint")];
        const all = () => Promise.all(rows.map(mayBuy));
        const id = randomUUID();
        expect(await all()).toEqual(Array(3).fill("ALLOW"));
        await set(t, id, rows);
        expect(await all()).toEqual(Array(3).fill("BLOCK"));
        await undo(t, id);
        expect(await all()).toEqual(Array(3).fill("ALLOW"));
        expect(
          await prisma.auditLog.count({ where: { tenantId: t, action: "product_label.removed" } }),
        ).toBe(0);
        await quickEdit(t, rows[2].id, "Snacks"); // no removal on record for the family stands in its way
        expect(await mayBuy(rows[2])).toBe("BLOCK");
      });

      /** What the answer says of a label that is still there; `admin`: that is who can take it off. */
      const stays = (on: number, admin = false) => ({ name: "Snacks", on, admin });
      it("one that was there before stays, and so does one set by hand since", async () => {
        await rule("STATE", ["CA"]);
        const [before, since] = [await mk(t, "Widget A"), await mk(t, "Widget B")];
        await byHand(before);
        const id = randomUUID();
        await set(t, id, [before, since]);
        await byHand(since);
        expect(await undo(t, id)).toEqual({ changed: 2, kept: [], label: stays(1) });
        expect([await mayBuy(before), await mayBuy(since)]).toEqual(["BLOCK", "BLOCK"]);
      });

      it("one taken off and brought back by somebody since is not the press's own any more", async () => {
        const p = await mk(t, "Widget A");
        const id = randomUUID();
        await set(t, id, [p]);
        await tenantCtx.run(t, () => admin.removeLabel(p.id, categoryId, user));
        await quickEdit(t, p.id, "Mint");
        await quickEdit(t, p.id, "Snacks");
        await undo(t, id);
        expect(await labelled(t)).toBe(1);
      });

      it("stays while a variant leans on it: an opt-out, or a category that follows it", async () => {
        const mains = [
          await mk(t, "Acme Cola", { kind: "FAMILY" }),
          await mk(t, "Acme Tea", { kind: "FAMILY" }),
          await mk(t, "Acme Gum", { kind: "FAMILY" }),
        ];
        const [out, same] = [
          await variant(t, mains[0].id, "Mint"),
          await variant(t, mains[1].id, "Mint"),
        ];
        const id = randomUUID();
        await set(t, id, mains);
        await byHand(out, "EXCLUDE");
        await quickEdit(t, same.id, "snacks");
        expect(await undo(t, id)).toEqual({ changed: 3, kept: [], label: stays(2) });
        const own = await prisma.productCategoryLabel.findMany({
          where: { tenantId: t, mode: "INCLUDE" },
        });
        expect(own.map((l) => l.productId).sort()).toEqual([mains[0].id, mains[1].id].sort());
      });

      it.each([
        ["has the category already, without the label", false],
        ["gets it in a press of its own, undone second", true],
      ])(
        "the answer says the label stays on a main product whose variant %s",
        async (_, second) => {
          await rule("STATE", ["CA"]);
          const main = await mk(t, "Acme Cola", { kind: "FAMILY" });
          const mint = await variant(t, main.id, "Mint", second ? {} : { category: "Snacks" });
          const ids = [randomUUID(), randomUUID()];
          await set(t, ids[0], [main]);
          if (second) await set(t, ids[1], [mint]);
          const admin = { role: "TENANT_ADMIN" } as never; // it isn't about who presses
          const left = { changed: 1, kept: [], label: stays(1) };
          expect(await undo(t, ids[0], admin)).toEqual(left);
          expect(await mayBuy(mint)).toBe("BLOCK");
          if (second) expect(await undo(t, ids[1], admin)).toEqual({ changed: 1, kept: [] });
        },
      );

      it("under an all-customer rule only an account admin's Undo takes it off, and the answer says so", async () => {
        const rows = [await mk(t, "Widget A"), await mk(t, "Widget B")];
        const had = await mk(t, "Widget C");
        await byHand(had);
        const ids = [randomUUID(), randomUUID()];
        await set(t, ids[0], [rows[0], had]);
        await set(t, ids[1], [rows[1]]);
        const before = randomUUID();
        await set(t, before, [await mk(t, "Widget D", { category: "SNACKS" })]); // adds no label
        await rule("FEDERAL", []);
        const left = { changed: 2, kept: [], label: stays(1, true) };
        expect(await undo(t, ids[0])).toEqual(left);
        expect(await undo(t, ids[0])).toEqual(left); // a repeat says the same
        expect(await labelled(t)).toBe(3);
        expect(await undo(t, before)).toEqual({ changed: 1, kept: [] });
        const admin = { role: "TENANT_ADMIN" } as never;
        expect(await undo(t, ids[1], admin)).toEqual({ changed: 1, kept: [] });
        expect(await labelled(t)).toBe(2);
      });
    });

    it("another spelling moves the text and brings no removed label back", async () => {
      const t = await seedTenant("spelling");
      const p = await mk(t, "Widget A", { category: "SNACKS" });
      await label(t, "Snacks");
      // the one spelling there is stays, whatever capitals are typed
      const same = { changed: 0, unchanged: 1, ...ALL, category: "SNACKS", isNew: false };
      expect(await set(t, randomUUID(), [p])).toEqual(same);
      await mk(t, "Widget B", { category: "Snacks" });
      const id = randomUUID();
      await set(t, id, [p]);
      expect(await categories(p)).toEqual(["Snacks"]);
      expect(await labelled(t)).toBe(0);
      await undo(t, id);
      expect(await categories(p)).toEqual(["SNACKS"]);
    });

    describe("which spelling is saved", () => {
      const day = 86_400_000;
      /** A category deal that runs from `from` to `to` days from now. */
      const deal = (t: string, category: string, from = -1, to = 9, isActive = true) =>
        prisma.promotion.create({
          data: {
            tenantId: t,
            name: "Acme deal",
            scope: "CATEGORY",
            category,
            isActive,
            startsAt: new Date(Date.now() + from * day),
            endsAt: new Date(Date.now() + to * day),
          },
        });
      type Deal = [string, number?, number?, boolean?];
      it.each<[string, string, string[], Deal[], string]>([
        ["a running deal's", "snacks", ["snacks"], [["Snacks"]], "Snacks"],
        ["the one of a deal that starts tomorrow", "snacks", ["snacks"], [["Snacks", 1]], "Snacks"],
        ["a deal's, before any product has it", "snacks", [], [["Snacks"]], "Snacks"],
        [
          "the typed one, when a product has it",
          "Snacks",
          ["snacks", "snacks", "Snacks"],
          [],
          "Snacks",
        ],
        [
          "the typed one: the deal is paused",
          "snacks",
          ["snacks"],
          [["Snacks", -1, 9, false]],
          "snacks",
        ],
        ["the typed one: the deal has ended", "snacks", ["snacks"], [["Snacks", -9, -1]], "snacks"],
        [
          "the typed one of two with a deal",
          "SNACKS",
          ["snacks"],
          [["Snacks"], ["SNACKS"]],
          "SNACKS",
        ],
        [
          "the one in use, of two others with a deal",
          "snacks",
          ["sNacks"],
          [["Snacks"], ["SNACKS"]],
          "sNacks",
        ],
        [
          "the running deal's, not one in use that a later deal would else allow",
          "snacks",
          ["Snacks", "snacks"],
          [["Snacks"], ["SNACKS", 1]],
          "Snacks",
        ],
        [
          "the typed one of a deal that starts tomorrow, also while another runs",
          "SNACKS",
          ["Snacks", "snacks"],
          [["Snacks"], ["SNACKS", 1]],
          "SNACKS",
        ],
        [
          "the typed one of a paused deal that can be resumed, also while another runs",
          "SNACKS",
          ["Snacks"],
          [["Snacks"], ["SNACKS", -1, 9, false]],
          "SNACKS",
        ],
        [
          "the typed one of a running deal, also while another runs",
          "SNACKS",
          ["Snacks", "snacks"],
          [["Snacks"], ["SNACKS"]],
          "SNACKS",
        ],
        [
          "the one most products have: two deals run, and a coming one doesn't decide",
          "sNacks",
          ["Snacks", "snacks", "snacks"],
          [["Snacks"], ["snacks"], ["SNACKS", 1]],
          "snacks",
        ],
        ["the one in use", "SNACKS", ["Snacks"], [], "Snacks"],
        ["the one most products have", "SNACKS", ["Snacks", "snacks", "snacks"], [], "snacks"],
        ["the typed one, as nobody has it", "Snacks", ["Iced Snacks"], [["Iced Snacks"]], "Snacks"],
      ])("%s", async (_, typed, used, deals, saved) => {
        const t = await seedTenant("spelling");
        await Promise.all(used.map((category, i) => mk(t, `Gadget ${i}`, { category })));
        await Promise.all(deals.map((d) => deal(t, ...d)));
        const rows = [await mk(t, "Widget A"), await mk(t, "Widget B", { category: "Mint" })];
        const id = randomUUID();
        const isNew = !used.some((c) => /^snacks$/i.test(c));
        const out = { category: saved, isNew, changed: 2, unchanged: 0, regulated: [], gone: 0 };
        const answer = await set(t, id, rows, typed);
        expect(await categories(...rows)).toEqual([saved, saved]);
        expect(answer).toEqual(out);
        await deal(t, typed.toUpperCase()); // what comes later changes nothing for the same press
        expect(await set(t, id, rows, typed)).toEqual(out);
        expect(await undo(t, id)).toEqual({ changed: 2, kept: [] });
        expect(await categories(...rows)).toEqual([null, "Mint"]);
      });

      it("a name no product has is new, and a product sent twice counts once", async () => {
        const t = await seedTenant("new");
        const a = await mk(t, "Widget A");
        expect(await set(t, randomUUID(), [a, a])).toEqual({ changed: 1, unchanged: 0, ...ALL });
      });
    });

    it("500 products, 100 of them in 50 families, in one press and one Undo", async () => {
      const t = await seedTenant("many");
      const mains = await Promise.all(
        Array.from({ length: 50 }, (_, i) => mk(t, `Main ${i}`, { kind: "FAMILY" })),
      );
      await prisma.product.createMany({
        data: Array.from({ length: 500 }, (_, i) => ({
          tenantId: t,
          name: `Widget ${i}`,
          unit: "each",
          pricePerUnit: "1.00",
          category: i % 5 ? null : `Mint ${i % 20}`,
          ...(i < 100 && { parentProductId: mains[i % 50].id, kind: "VARIANT" as const }),
        })),
      });
      await label(t, "Snacks");
      const where = { tenantId: t, name: { startsWith: "Widget" } };
      const rows = await prisma.product.findMany({ where, select: { id: true } });
      const tx = async () =>
        Number(
          (
            await prisma.$queryRaw<
              { n: bigint }[]
            >`SELECT sum(calls) AS n FROM pg_stat_statements WHERE dbid = (SELECT oid FROM pg_database WHERE datname = current_database())`
          )[0].n,
        );
      const counted = await tx().catch(() => null);
      const id = randomUUID();
      const start = Date.now();
      expect(await set(t, id, rows)).toEqual({ changed: 500, unchanged: 0, ...ALL });
      const pressed = Date.now() - start;
      const after = counted === null ? null : (await tx()) - counted;
      expect(await undo(t, id)).toEqual({ changed: 500, kept: [] });
      console.log(
        `500 products: press ${pressed} ms, ${after} statements; with Undo ${Date.now() - start} ms`,
      );
      expect(await prisma.product.count({ where: { ...where, category: null } })).toBe(400);
      expect(pressed).toBeLessThan(20_000);
    }, 60_000);
  });
});
