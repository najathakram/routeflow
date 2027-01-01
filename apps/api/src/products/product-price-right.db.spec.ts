/**
 * W-3980: price changes follow the price right ("Pricing, costs & margins"), on real Postgres over HTTP (the real
 * AppModule; only the Bull queues are stubs). Every door that writes a product's price, cost or MSRP is one row of the
 * table, walked by five people. Run through `npm run local:test:db`.
 */
import { randomUUID } from "crypto";
import * as bcrypt from "bcrypt";
import { sign } from "jsonwebtoken";
import request from "supertest";
import type { INestApplication } from "@nestjs/common";
import { getQueueToken } from "@nestjs/bull";
import { Test } from "@nestjs/testing";
import { buildGlobalValidationPipe } from "../common/global-validation-pipe";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { listenOnLoopback } from "../common/testing/listen-loopback";
import { deleteTestTenants } from "../invoices/correction/testing/invoice-led-db-harness";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);
const PASSWORD = "Acme-pass-1";
const SENTENCE = {
  code: "PRICE_EDIT_NOT_PERMITTED",
  message: "You can't change prices. Ask your account admin.",
};

type Person = "admin" | "support" | "right" | "noRight" | "linesOnly" | "invoicesOnly";
type Answer = { status: number; body: any };
type Body = Record<string, unknown>;
/** What one test works on: a product of its own (10 / 9, cost 4, twelve to a box), three levels, and a family of two. */
type Seed = Record<"product" | "crate" | "bare" | "family" | "red" | "blue", string>;
type Call = (
  method: "get" | "post" | "patch" | "put" | "delete",
  url: string,
  body?: Body,
) => Promise<Answer>;
type Row = {
  door: string;
  send: (s: Seed, call: Call) => Promise<Answer>;
  /** The row whose figures are read (default: the product). */
  of?: keyof Seed;
  /** [price, tier 2, tier 3, MSRP, cost] once the save went through. */
  after: Array<number | null>;
  /** The save leaves every price alone, so the right isn't asked. */
  same?: true;
  family?: "on" | "off";
  check?: (s: Seed, answer: Answer) => Promise<void>;
};

describeDb("W-3980: price changes follow the price right", () => {
  const env = process.env;
  const slug = assertTestTenant(`qa-w3980-${RUN}`, "product-price-right.db.spec.ts") as string;
  const tokens = {} as Record<Person, string>;
  const planOff = new Set<string>();
  let familyPricing: "on" | "off" = "off";
  let app: INestApplication;
  let prisma: any;
  let tenantId: string;
  let customerId: string;
  let noRightId: string;
  let buyerAccountId: string;
  let buyerToken: string;
  let seq = 0;

  const as =
    (who: Person): Call =>
    async (method, url, body) => {
      const req = request(app.getHttpServer())
        [method](url)
        .set("X-Tenant-Slug", slug)
        .set("Authorization", `Bearer ${tokens[who]}`);
      if (method === "post") req.set("Idempotency-Key", randomUUID());
      const res = await (body ? req.send(body) : req);
      return { status: res.status, body: res.body };
    };

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    process.env = {
      ...env,
      JWT_SECRET: randomUUID() + randomUUID(),
      JWT_REFRESH_SECRET: randomUUID() + randomUUID(),
      DEFAULT_THROTTLE_LIMIT: "10000",
    };
    // Required here so the environment above is read when the module is built.
    const { AppModule } = require("../app.module");
    const { PrismaService } = require("../prisma/prisma.service");
    const { EntitlementAuthority } = require("../billing/entitlement-authority.service");
    const { FeatureConfigService } = require("../billing/feature-config.service");
    const { PlatformAdminService } = require("../platform-admin/platform-admin.service");
    const { StaffAccountMailProcessor } = require("../auth/staff-account-mail.processor");
    const { BuyerAccountMailProcessor } = require("../buyer/buyer-account-mail.processor");
    const { SignupMailProcessor } = require("../tenants/signup-mail.processor");
    const queue = { add: jest.fn(), process: jest.fn(), on: jest.fn(), close: jest.fn() };
    const names = [
      "product-import",
      "legacy-import-stage",
      ...[StaffAccountMailProcessor, BuyerAccountMailProcessor, SignupMailProcessor].map(
        (p) => Reflect.getMetadata("bull:module_queue", p).name as string,
      ),
    ];
    let builder = Test.createTestingModule({ imports: [AppModule] });
    for (const n of names) builder = builder.overrideProvider(getQueueToken(n)).useValue(queue);
    app = (await builder.compile()).createNestApplication();
    app.useGlobalPipes(buildGlobalValidationPipe());
    // The plan holds every feature, but for the ones a test takes away.
    jest
      .spyOn(app.get(EntitlementAuthority, { strict: false }), "can")
      .mockImplementation((async (_tenant: string, key: string) => !planOff.has(key)) as never);
    const config = app.get(FeatureConfigService, { strict: false }) as any;
    const mode = config.getEffectiveMode.bind(config);
    jest
      .spyOn(config, "getEffectiveMode")
      .mockImplementation((async (tenant: string, key: string) =>
        key === "mixed_packs" ? familyPricing : mode(tenant, key)) as never);
    await listenOnLoopback(app);
    prisma = app.get(PrismaService);

    tenantId = (await prisma.tenant.create({ data: { slug, name: "Acme", status: "ACTIVE" } })).id;
    await prisma.tenantConfig.create({ data: { tenantId, businessName: "Acme" } });
    const password = await bcrypt.hash(PASSWORD, 4);
    const user = async (name: string, role: string, more: object = {}) =>
      prisma.user.create({
        data: {
          ...{ tenantId, username: `${name}-${RUN}`, email: `${name}-${RUN}@example.invalid` },
          ...{ role, status: "ACTIVE", password, ...more },
        },
      });
    await user("admin", "TENANT_ADMIN");
    await user("right", "OPERATOR");
    noRightId = (await user("noright", "OPERATOR", { deniedPermissionGroups: ["PRICING"] })).id;
    await user("linesonly", "OPERATOR", {
      deniedPermissionGroups: ["PRICING"],
      grantedCapabilities: ["EDIT_LINE_PRICE"],
    });
    // "Invoices only", with the line price switch: a ready-made access, closed but for the routes it lists.
    await user("invoicesonly", "OPERATOR", {
      deniedCapabilities: ["ALL_EXCEPT_INVOICING"],
      grantedCapabilities: ["EDIT_LINE_PRICE"],
    });
    for (const who of ["admin", "right", "noRight", "linesOnly", "invoicesOnly"] as const) {
      const username = `${who.toLowerCase()}-${RUN}`;
      const res = await request(app.getHttpServer())
        .post("/auth/login")
        .set("X-Tenant-Slug", slug)
        .send({ username, password: PASSWORD });
      expect(res.body.accessToken).toEqual(expect.any(String));
      tokens[who] = res.body.accessToken;
    }
    const platform = app.get(PlatformAdminService, { strict: false }) as any;
    tokens.support = (await platform.impersonate(tenantId, randomUUID())).accessToken;
    const buyer = await user("buyer", "CUSTOMER");
    customerId = (
      await prisma.customer.create({
        data: { tenantId, userId: buyer.id, businessName: "Acme Retail", contactName: "Pat" },
      })
    ).id;
    const email = `portal-${RUN}@example.invalid`;
    const account = { email, name: "Pat", passwordHash: password, emailVerified: true };
    buyerAccountId = (await prisma.buyerAccount.create({ data: account })).id;
    const link = { buyerAccountId, customerId, tenantId, status: "ACTIVE" };
    await prisma.customerLink.create({ data: link });
    const claims = { sub: buyerAccountId, email, type: "BUYER" };
    buyerToken = sign(claims, process.env.JWT_SECRET!, { expiresIn: "1h" });
  }, 180_000);

  beforeEach(() => {
    familyPricing = "off";
    planOff.clear();
  });

  afterAll(async () => {
    if (tenantId) {
      const of = { where: { tenantId } };
      for (const model of ["customerUnitPrice", "customerPrice", "priceHistory", "tenantConfig"])
        // eslint-disable-next-line no-await-in-loop
        await prisma[model]?.deleteMany(of);
      await prisma.customerLink.deleteMany(of);
      await deleteTestTenants(prisma, [tenantId]);
      if (buyerAccountId) await prisma.buyerAccount.delete({ where: { id: buyerAccountId } });
    }
    await app?.close();
    process.env = env;
  }, 120_000);

  const PRICES = {
    ...{ pricePerUnit: 10, priceTier2: 9, priceTier3: 10, priceTier4: 10, priceTier5: 10 },
    ...{ standardCost: 4, unitsPerBox: 12, unit: "Box" },
  };
  async function seed(): Promise<Seed> {
    const n = ++seq;
    const product = async (name: string, more: object = {}) =>
      (await prisma.product.create({ data: { tenantId, name, ...PRICES, ...more } })).id as string;
    const level = async (productId: string, label: string, factorToBase: number, price?: number) =>
      (
        await prisma.productUnit.create({
          data: { tenantId, productId, label, factorToBase, price: price ?? null },
        })
      ).id as string;
    const id = await product(`Widget ${n}`);
    const family = await product(`Acme family ${n}`, { kind: "FAMILY" });
    const flavor = (name: string) =>
      product(name, { kind: "VARIANT", parentProductId: family, variantName: name });
    return {
      product: id,
      crate: await level(id, "Crate", 48, 18),
      bare: await level(id, "Skid", 144),
      family,
      red: await flavor("Red"),
      blue: await flavor("Blue"),
    };
  }

  const stored = (id: string) => prisma.product.findUniqueOrThrow({ where: { id } });
  const num = (v: unknown) => (v == null ? null : Number(v));
  const figures = async (id: string) => {
    const p = await stored(id);
    return [p.pricePerUnit, p.priceTier2, p.priceTier3, p.msrp, p.standardCost].map(num);
  };
  /** Everything the business has on file about products: a refused save leaves all of it as it was. */
  const onFile = async () => {
    const of = { where: { tenantId }, orderBy: { id: "asc" } };
    return JSON.stringify([
      await prisma.product.findMany(of),
      await prisma.productUnit.findMany(of),
      await prisma.customerPrice.findMany(of),
      await prisma.auditLog.count({ where: { tenantId, action: { startsWith: "product" } } }),
    ]);
  };
  const ok = (a: Answer) => {
    if (a.status >= 300) throw new Error(`${a.status} ${JSON.stringify(a.body)}`);
    return a.body;
  };
  const priceLines = (entityId: string) =>
    prisma.auditLog.count({
      where: {
        tenantId,
        entityId,
        action: { in: ["product.price-changed", "product.cost-changed"] },
      },
    });
  const inCatalog = async (id: string) => {
    const { BuyerCatalogService } = require("../buyer/buyer-catalog.service");
    const { TenantContextService } = require("../tenant/tenant-context.service");
    const catalog = await app
      .get(TenantContextService, { strict: false })
      .run(tenantId, () =>
        (app.get(BuyerCatalogService, { strict: false }) as any).getCatalog(
          { ids: [id] },
          customerId,
        ),
      );
    return catalog.data.some((p: { id: string }) => p.id === id);
  };
  /** The price table's save, from the grid as it is now. */
  const saveGrid = async (id: string, call: Call, tier: number, to: number) => {
    const grid = ok(await as("admin")("get", `/products/${id}/price-grid`));
    return call("post", `/products/${id}/prices`, {
      expectedRevision: grid.revision,
      expectedPriceState: grid.priceState,
      patches: [{ ref: "pack", tier, to }],
    });
  };
  const patch = (body: Body | ((s: Seed) => Body), of: keyof Seed = "product") =>
    ((s, call) =>
      call(
        "patch",
        `/products/${s[of]}`,
        typeof body === "function" ? body(s) : body,
      )) as Row["send"];
  const grid = (body: (s: Seed) => Body) =>
    ((s, call) => call("patch", `/products/${s.family}/variants`, body(s))) as Row["send"];
  const added = (a: Answer) => a.body.added[0] as string;

  const KEPT = [10, 9, 10, null, 4];
  const ROWS: Row[] = [
    // the product's own save: form, list pencil, Quick Edit, flavor window, box size
    { door: "product: price 11", send: patch({ pricePerUnit: "11.00" }), after: [11, 9, 10, null, 4] },
    { door: "product: tier 2 at 8", send: patch({ priceTier2: "8.00" }), after: [10, 8, 10, null, 4] },
    { door: "product: MSRP 15", send: patch({ msrp: "15.00" }), after: [10, 9, 10, 15, 4] },
    { door: "product: cost 5", send: patch({ standardCost: "5" }), after: [10, 9, 10, null, 5] },
    { door: "product: a new name and price 11", send: patch((s) => ({ name: `Renamed ${s.product}`, pricePerUnit: "11.00" })), after: [11, 9, 10, null, 4] },
    { door: "flavor: its own price 11", send: patch({ pricePerUnit: "11.00" }, "red"), of: "red", after: [11, 11, 11, null, 4] },
    { door: "family: price 11 and its flavors with it", send: patch((s) => ({ pricePerUnit: "11.00", moveVariantIds: [s.red] }), "family"), of: "red", after: [11, 9, 10, null, 4] },
    { door: "product: a new name, prices sent as shown", send: patch((s) => ({ name: `Renamed ${s.product}`, pricePerUnit: "10", priceTier2: "9.00", standardCost: null })), after: KEPT, same: true,
      check: async (s) => {
        expect((await stored(s.product)).name).toBe(`Renamed ${s.product}`);
        expect(await priceLines(s.product)).toBe(0);
      } },
    { door: "product: no MSRP sent for no MSRP", send: patch({ description: "Acme", msrp: "" }), after: KEPT, same: true },
    { door: "family: a new name, prices and flavors sent as shown", send: patch((s) => ({ description: "Acme", pricePerUnit: "10", moveVariantIds: [s.red] }), "family"), of: "red", after: KEPT, same: true },
    { door: "product: box of 24", send: patch({ unitsPerBox: 24, expectedUnit: "Box", expectedUnitsPerBox: 12 }), after: KEPT, same: true },
    // the levels
    { door: "level: add one with a price", send: (s, call) => call("post", `/products/${s.product}/units`, { label: "Tray", factorToBase: 6, price: 7 }), after: KEPT },
    { door: "level: change its price", send: (s, call) => call("patch", `/products/${s.product}/units/${s.crate}`, { price: 19 }), after: KEPT },
    { door: "level: clear its price", send: (s, call) => call("patch", `/products/${s.product}/units/${s.crate}`, { price: null }), after: KEPT },
    { door: "level: delete one that has a price", send: (s, call) => call("delete", `/products/${s.product}/units/${s.crate}`), after: KEPT },
    { door: "level: add one without a price", send: (s, call) => call("post", `/products/${s.product}/units`, { label: "Tray", factorToBase: 6, price: null }), after: KEPT, same: true },
    { door: "level: a new name, price sent as shown", send: (s, call) => call("patch", `/products/${s.product}/units/${s.crate}`, { label: "Big crate", price: 18, priceTier2: null }), after: KEPT, same: true,
      check: async (s) => {
        const crate = await prisma.productUnit.findUniqueOrThrow({ where: { id: s.crate } });
        expect([crate.label, Number(crate.price), crate.priceTier2]).toEqual(["Big crate", 18, null]);
      } },
    { door: "level: sell by it", send: (s, call) => call("patch", `/products/${s.product}/units/${s.crate}`, { isDefaultSelling: true }), after: KEPT, same: true },
    { door: "level: delete one without a price", send: (s, call) => call("delete", `/products/${s.product}/units/${s.bare}`), after: KEPT, same: true },
    // the family's table, family pricing on and off
    ...(["off", "on"] as const).flatMap((family): Row[] => [
      { family, door: "family table: price 11", send: grid((s) => ({ update: [{ id: s.red, pricePerUnit: "11.00" }] })), of: "red", after: [11, 11, 11, null, 4] },
      { family, door: "family table: cost 5", send: grid((s) => ({ update: [{ id: s.red, standardCost: "5" }] })), of: "red", after: [10, 9, 10, null, 5] },
      { family, door: "family table: a new flavor at another price", send: grid(() => ({ add: [{ name: "Green", pricePerUnit: "12.00" }] })), of: "red", after: KEPT,
        check: async (_s, a) => expect((await figures(added(a)))[0]).toBe(family === "on" ? 10 : 12) },
      { family, door: "family table: a new flavor at another cost", send: grid(() => ({ add: [{ name: "Green", pricePerUnit: "10.00", standardCost: "6" }] })), of: "red", after: KEPT,
        check: async (_s, a) => expect((await figures(added(a)))[4]).toBe(6) },
      { family, door: "family table: a new name, price and cost sent as shown", send: grid((s) => ({ update: [{ id: s.red, name: "Ruby", pricePerUnit: "10.00", standardCost: "4" }] })), of: "red", after: KEPT, same: true,
        check: async (s) => {
          expect((await stored(s.red)).variantName).toBe("Ruby");
          expect(await priceLines(s.red)).toBe(0);
        } },
      { family, door: "family table: a new flavor at the family's price", send: grid(() => ({ add: [{ name: "Green", pricePerUnit: "10.00" }] })), of: "red", after: KEPT, same: true,
        check: async (_s, a) => {
          const row = await stored(added(a));
          expect([num(row.pricePerUnit), num(row.standardCost), row.detailsIncomplete, row.portalVisible]).toEqual([10, 4, false, true]);
        } },
      { family, door: "new flavor, the family's price sent", send: (s, call) => call("post", "/products", { name: "Green", variantName: "Green", unit: "Box", pricePerUnit: "10.00", parentProductId: s.family }), of: "red", after: KEPT, same: true,
        check: async (_s, a) => {
          const row = await stored(a.body.id);
          expect(await figures(row.id)).toEqual(KEPT);
          expect([row.detailsIncomplete, row.portalVisible]).toEqual([false, true]);
        } },
      { family, door: "new flavor at another price", send: (s, call) => call("post", "/products", { name: "Green", variantName: "Green", unit: "Box", pricePerUnit: "12.00", parentProductId: s.family }), of: "red", after: KEPT },
    ]),
    // new products
    ...([["a price", { pricePerUnit: "12.00" }], ["a tier", { pricePerUnit: "0", priceTier2: "8" }], ["an MSRP", { pricePerUnit: "0", msrp: "15" }], ["a cost", { pricePerUnit: "0", standardCost: "5" }]] as const).map(
      ([what, body]): Row => ({ door: `new product with ${what}`, send: (_s, call) => call("post", "/products", { name: `New ${what} ${++seq}`, unit: "ea", ...body }), after: KEPT }),
    ),
    // whole-price doors
    { door: "price table: save", send: (s, call) => saveGrid(s.product, call, 1, 11), after: [11, 9, 10, null, 4] },
    { door: "price table: undo", after: KEPT,
      send: async (s, call) => {
        const saved = ok(await saveGrid(s.product, as("admin"), 1, 11));
        before = await onFile();
        return call("post", `/products/${s.product}/prices/undo`, {
          auditId: saved.auditId,
          expectedRevision: saved.grid.revision,
          expectedPriceState: saved.grid.priceState,
        });
      } },
    { door: "MSRP for many", send: (s, call) => call("post", "/products/msrp/bulk", { items: [{ productId: s.product, msrp: 15 }] }), after: [10, 9, 10, 15, 4] },
    { door: "customer's special price: add", send: (s, call) => call("post", `/customers/${customerId}/prices`, { productId: s.product, pricingTier: 2 }), after: KEPT },
    { door: "customer's special price: delete", after: KEPT,
      send: async (s, call) => {
        const made = await prisma.customerPrice.create({ data: { tenantId, customerId, productId: s.product, pricingTier: 2 } });
        before = await onFile();
        return call("delete", `/customers/${customerId}/prices/${made.id}`);
      } },
    { door: "set cost", send: (s, call) => call("patch", `/inventory/products/${s.product}/cost-basis`, { unitCost: 5 }), after: KEPT },
    { door: "set cost for many", send: (s, call) => call("post", "/inventory/cost-basis/bulk", { items: [{ productId: s.product, unitCost: 5 }] }), after: KEPT },
    { door: "new family", send: (_s, call) => call("post", "/products/families", { family: { name: `Acme new ${++seq}`, pricePerUnit: "10.00" }, variants: [{ name: "Red", pricePerUnit: "10.00" }] }), after: KEPT },
    { door: "finish setup", send: (s, call) => call("patch", `/import/resolution/${s.product}/complete`, { pricePerUnit: 12 }), after: [12, 9, 10, null, 4] },
    // doors where RouteFlow works the price out, and nobody types one
    { door: "scanned line: a new variant", send: (s, call) => call("post", "/import/resolution/variant", { parentProductId: s.family, variantName: "Green" }), after: KEPT, same: true,
      check: async (_s, a) => expect(await figures(a.body.id)).toEqual(KEPT) },
    { door: "scanned line: a brand-new product", send: (_s, call) => call("post", "/import/resolution/brand-new", { name: `Scanned ${++seq}`, cost: 4 }), after: KEPT, same: true,
      check: async (_s, a) => {
        const row = await stored(a.body.id);
        expect([Number(row.pricePerUnit) > 4, num(row.standardCost), row.detailsIncomplete]).toEqual([true, 4, true]);
      } },
    { door: "link to a family", send: (s, call) => call("post", "/products/bulk-assign-parent", { parentProductId: s.family, assignments: [{ id: s.product, variantName: "Green" }] }), after: KEPT, same: true },
  ]; // prettier-ignore

  let before = "";
  const title = (r: Row) => `${r.door}${r.family ? `, family pricing ${r.family}` : ""}`;
  const run = async (row: Row, who: Person) => {
    familyPricing = row.family ?? "off";
    const s = await seed();
    before = await onFile();
    return { s, answer: await row.send(s, as(who)) };
  };

  describe.each<Person>(["noRight", "linesOnly"])("%s: refused when a price moves", (who) => {
    it.each(ROWS.filter((r) => !r.same).map((r) => [title(r), r] as const))(
      "%s",
      async (_t, row) => {
        const { answer } = await run(row, who);
        expect([answer.status, answer.body]).toEqual([403, expect.objectContaining(SENTENCE)]);
        expect(await onFile()).toBe(before);
      },
    );
  });

  const saves = async (row: Row, who: Person) => {
    const { s, answer } = await run(row, who);
    ok(answer);
    expect(await figures(s[row.of ?? "product"])).toEqual(row.after);
    await row.check?.(s, answer);
  };
  describe.each<Person>(["noRight", "linesOnly"])("%s: saves that leave the price alone", (who) => {
    it.each(ROWS.filter((r) => r.same).map((r) => [title(r), r] as const))("%s", (_t, row) =>
      saves(row, who),
    );
  });
  describe.each<Person>(["admin", "support", "right"])("%s: saves", (who) => {
    it.each(ROWS.map((r) => [title(r), r] as const))("%s", (_t, row) => saves(row, who));
  });

  it("an unpriced family's flavors wait too, and go on the portal with their first price", async () => {
    const family = await unpriced();
    await prisma.product.update({ where: { id: family }, data: { kind: "FAMILY" } });
    const body = { add: [{ name: "Red", pricePerUnit: "0" }] };
    const red = added(
      await as("noRight")("patch", `/products/${family}/variants`, body).then((a) => (ok(a), a)),
    );
    expect(await marks(red)).toEqual([0, true, false]);
    ok(await as("admin")("patch", `/products/${red}`, { pricePerUnit: "12.00" }));
    expect(await marks(red)).toEqual([12, false, true]);
  });

  it("an unpriced flavor priced in the family table goes on the portal", async () => {
    const s = await seed();
    await prisma.product.update({
      where: { id: s.red },
      data: { pricePerUnit: 0, detailsIncomplete: true, portalVisible: false },
    });
    const body = { update: [{ id: s.red, pricePerUnit: "12.00" }] };
    ok(await as("admin")("patch", `/products/${s.family}/variants`, body));
    expect(await marks(s.red)).toEqual([12, false, true]);
  });

  it.each<[string, Person]>([
    ["its own price", "noRight"],
    ["the family's price", "noRight"],
    ["its own price", "admin"],
    ["the family's price", "admin"],
  ])(
    "a flavor at %s, renamed with its price sent as shown by %s: its five prices and their source stay",
    async (what, who) => {
      familyPricing = "on";
      const s = await seed();
      const own = what === "its own price";
      if (own) ok(await as("admin")("patch", `/products/${s.red}`, { pricePerUnit: "13.00" }));
      // the price table: the five prices, and for each whether it is the family's
      const table = async () => ok(await as("admin")("get", `/products/${s.red}/price-grid`));
      const was = await table();
      expect(was.rows.find((r: Body) => r.ref === "pack").cells[0].family).toBeDefined();
      expect((await figures(s.red)).slice(0, 3)).toEqual(own ? [13, 13, 13] : [10, 9, 10]);
      const update = [{ id: s.red, name: "Ruby", pricePerUnit: own ? "13.00" : "10.00" }];
      ok(await as(who)("patch", `/products/${s.family}/variants`, { update }));
      expect((await stored(s.red)).variantName).toBe("Ruby");
      expect(await table()).toEqual(was);
    },
  );

  it("hidden by hand, without a price: its first price in the family table leaves it hidden", async () => {
    const s = await seed();
    const data = { pricePerUnit: 0, detailsIncomplete: true };
    await prisma.product.update({ where: { id: s.red }, data });
    const hide = { portalVisible: false };
    ok(await as("admin")("patch", `/products/${s.red}/portal-visibility`, hide));
    const update = [{ id: s.red, pricePerUnit: "12.00" }];
    ok(await as("admin")("patch", `/products/${s.family}/variants`, { update }));
    const [price, , visible] = await marks(s.red);
    expect([price, visible]).toEqual([12, false]);
  });

  it("the same save twice, prices sent as shown: nothing moves", async () => {
    const s = await seed();
    const body = {
      name: `Twice ${seq}`,
      pricePerUnit: "10",
      priceTier2: "9.00",
      standardCost: null,
    };
    ok(await as("noRight")("patch", `/products/${s.product}`, body));
    ok(await as("noRight")("patch", `/products/${s.product}`, body));
    expect(await figures(s.product)).toEqual(KEPT);
    expect(await priceLines(s.product)).toBe(0);
  });

  const unpriced = async (who: Person = "noRight", more: Body = {}) =>
    ok(
      await as(who)("post", "/products", {
        ...{ name: `Acme new ${++seq}`, unit: "ea", pricePerUnit: "0", ...more },
      }),
    ).id as string;
  const marks = async (id: string) => {
    const p = await stored(id);
    return [Number(p.pricePerUnit), p.detailsIncomplete, p.portalVisible];
  };

  it("a product made without the right has no price and stays off the buyer portal", async () => {
    const id = await unpriced();
    expect(await marks(id)).toEqual([0, true, false]);
    expect(await figures(id)).toEqual([0, 0, 0, null, null]);
    expect(await inCatalog(id)).toBe(false);
  });

  it.each<Person>(["admin", "support", "right"])(
    "%s: a product made at 0 has no marks",
    async (who) => {
      const id = await unpriced(who);
      expect(await marks(id)).toEqual([0, false, true]);
      expect(await inCatalog(id)).toBe(true);
    },
  );

  it("a flavor of a product without a price waits for its price too", async () => {
    const parent = await unpriced();
    const id = await unpriced("noRight", {
      name: "Green",
      variantName: "Green",
      parentProductId: parent,
    });
    expect(await marks(id)).toEqual([0, true, false]);
  });

  const FIRST: Array<[string, (id: string, call: Call) => Promise<Answer>]> = [
    ["the product's save", (id, call) => call("patch", `/products/${id}`, { pricePerUnit: "12.00" })],
    ["the price table", (id, call) => saveGrid(id, call, 1, 12)],
    ["Finish setup", (id, call) => call("patch", `/import/resolution/${id}/complete`, { pricePerUnit: 12 })],
  ]; // prettier-ignore
  it.each(FIRST)("its first price through %s puts it on the portal", async (_door, send) => {
    const id = await unpriced();
    ok(await send(id, as("admin")));
    expect(await marks(id)).toEqual([12, false, true]);
    expect(await inCatalog(id)).toBe(true);
  });

  it.each(FIRST)(
    "hidden by hand, without a price: its first price through %s leaves it hidden",
    async (_door, send) => {
      const scanned = await as("right")("post", "/import/resolution/brand-new", {
        name: `Scanned ${++seq}`,
      });
      const id = ok(scanned).id as string;
      expect(await marks(id)).toEqual([0, true, true]);
      ok(await as("admin")("patch", `/products/${id}/portal-visibility`, { portalVisible: false }));
      ok(await send(id, as("admin")));
      const [price, , visible] = await marks(id);
      expect([price, visible]).toEqual([12, false]);
      expect(await inCatalog(id)).toBe(false);
    },
  );

  it("its name saves and it still waits for its price", async () => {
    const id = await unpriced();
    ok(await as("admin")("patch", `/products/${id}`, { description: "Acme", pricePerUnit: "0" }));
    expect(await marks(id)).toEqual([0, true, false]);
  });

  it("a hidden product that isn't waiting for its price stays hidden when it gets one", async () => {
    const id = await unpriced("admin");
    await prisma.product.update({ where: { id }, data: { portalVisible: false } });
    ok(await as("admin")("patch", `/products/${id}`, { pricePerUnit: "12.00" }));
    expect(await marks(id)).toEqual([12, false, false]);
  });

  it.each<[string, string, (s: Seed, call: Call) => Promise<Answer>]>([
    ["MSRP for many", "flag.msrp", (s, call) => call("post", "/products/msrp/bulk", { items: [{ productId: s.product, msrp: 15 }] })],
    ["the product's MSRP", "flag.msrp", (s, call) => call("patch", `/products/${s.product}`, { msrp: "15" })],
    ["the price table", "flag.units_prices_v2", (s, call) => call("post", `/products/${s.product}/prices`, { expectedRevision: 0, expectedPriceState: "x", patches: [] })],
    ["a level", "flag.units_v1", (s, call) => call("post", `/products/${s.product}/units`, { label: "Tray", factorToBase: 6, price: 7 })],
    ["a special price", "flag.pricing_tiers", (s, call) => call("post", `/customers/${customerId}/prices`, { productId: s.product, pricingTier: 2 })],
  ])("%s without the plan: the plan answers first", async (_door, flag, send) => {
    const s = await seed();
    planOff.add(flag);
    const answer = await send(s, as("noRight"));
    expect([answer.status, answer.body.code]).toEqual([403, expect.stringMatching(/^PLAN_GATE/)]);
  }); // prettier-ignore

  it("the right switched on, then off again, works on the next save of the same sign-in", async () => {
    const s = await seed();
    const price = (to: string) =>
      as("noRight")("patch", `/products/${s.product}`, { pricePerUnit: to });
    const set = async (on: boolean) => {
      const url = `/users/${noRightId}/permissions`;
      const now = ok(await as("admin")("get", url));
      const body = {
        granted: on ? ["PRICING"] : [],
        drawn: ["PRICING"],
        expectedVersion: now.version,
      };
      ok(await as("admin")("put", url, body));
    };
    await set(true);
    try {
      ok(await price("11.00"));
      expect((await figures(s.product))[0]).toBe(11);
    } finally {
      await set(false);
    }
    expect((await price("12.00")).body).toMatchObject(SENTENCE);
    expect((await figures(s.product))[0]).toBe(11);
  });

  describe("an invoice's price adjustment answers as the same price typed on the line", () => {
    // Two at 11.00 each, where the customer's own price is 10.00.
    const invoice = async (product: string | null) => {
      const line = { description: "Widget", qty: 2, unitPrice: 11 };
      const items = [product ? { ...line, productId: product } : line];
      const made = ok(await as("admin")("post", "/invoices", { customerId, items }));
      return { id: made.id as string, line: made.items[0].id as string };
    };
    const money = async (id: string) => {
      const inv = ok(await as("admin")("get", `/invoices/${id}`));
      return [inv.items[0].unitPrice, inv.total, inv.balanceDue].map(Number);
    };
    const PRICES_TYPED = [
      ["as shown", 11, true],
      ["up", 12, false],
      ["down", 9, false],
      ["to the customer's own price", 10, true],
    ] as const;
    const PEOPLE = ["admin", "support", "right", "linesOnly", "noRight"] as const;
    const CASES = PEOPLE.flatMap((who) =>
      (["product", "charge"] as const).flatMap((kind) =>
        PRICES_TYPED.flatMap(([move, price, free]) =>
          (["SINGLE", "ALL_CUSTOMER_SINCE"] as const).map((scope) => {
            const right = who !== "noRight" && who !== "linesOnly";
            const allowed = right || (kind === "product" ? free : move === "as shown");
            return { who, kind, move, price, scope, allowed };
          }),
        ),
      ),
    );

    it.each(CASES)("$who, a $kind, $move, $scope", async (c) => {
      const { who, kind, price, scope, allowed } = c;
      const product = kind === "product" ? (await seed()).product : null;
      const [one, other, twin] = [
        await invoice(product),
        await invoice(product),
        await invoice(product),
      ];
      const row = { id: twin.line, description: "Widget", qty: 2, unitPrice: price };
      const items = [product ? { ...row, productId: product } : row];
      const typed = await as(who)("patch", `/invoices/${twin.id}`, { items });
      const sinceDate = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
      const adjusted = await as(who)("post", `/invoices/${one.id}/price-adjustment`, {
        items: [{ itemId: one.line, newUnitPrice: price }],
        ...{ scope, ...(scope === "SINGLE" ? {} : { sinceDate }) },
      });
      if (allowed) ok(typed);
      else expect([typed.status, typed.body]).toEqual([403, expect.objectContaining(SENTENCE)]);
      if (scope !== "SINGLE" && price === 11) {
        expect([adjusted.status, adjusted.body.message]).toEqual([
          400,
          expect.stringMatching(/^No price was changed/),
        ]);
      } else if (allowed) ok(adjusted);
      else expect([adjusted.status, adjusted.body]).toEqual([403, typed.body]);
      const moved = [price, price * 2, price * 2];
      const kept = [11, 22, 22];
      expect(await money(one.id)).toEqual(allowed ? moved : kept);
      // "since a date" follows the product onto the customer's other invoice; a charge has none to follow.
      const follows = allowed && scope !== "SINGLE" && kind === "product";
      expect(await money(other.id)).toEqual(follows ? moved : kept);
    });

    it("Invoices only with the line price switch: lines yes, the adjustment stays with its access", async () => {
      const { product } = await seed();
      const { id, line } = await invoice(product);
      const row = { id: line, description: "Widget", productId: product, qty: 2, unitPrice: 12 };
      ok(await as("invoicesOnly")("patch", `/invoices/${id}`, { items: [row] }));
      const answer = await as("invoicesOnly")("post", `/invoices/${id}/price-adjustment`, {
        items: [{ itemId: line, newUnitPrice: 13 }],
        scope: "SINGLE",
      });
      expect(answer.status).toBe(403);
      expect(answer.body.code).not.toBe(SENTENCE.code);
      expect(await money(id)).toEqual([12, 24, 24]);
    });

    it("a level's line: its own price goes through, another one is refused", async () => {
      const { EntitlementsService } = require("../billing/entitlements.service");
      const plan = app.get(EntitlementsService, { strict: false });
      const holds = { flags: ["flag.units_v1"], addons: [] };
      const levels = jest.spyOn(plan, "resolve").mockResolvedValue(holds as never);
      const s = await seed();
      const line = { description: "Widget", productId: s.product, unitLabel: "Crate", qty: 1 };
      const made = ok(
        await as("admin")("post", "/invoices", { customerId, items: [{ ...line, unitPrice: 20 }] }),
      );
      const to = (newUnitPrice: number) =>
        as("noRight")("post", `/invoices/${made.id}/price-adjustment`, {
          ...{ items: [{ itemId: made.items[0].id, newUnitPrice }], scope: "SINGLE" },
        });
      expect((await to(19)).body).toMatchObject(SENTENCE);
      ok(await to(18));
      expect(await money(made.id)).toEqual([18, 18, 18]);
      levels.mockRestore();
    });
  });

  describe("a new product from a scanned line", () => {
    const portal = async (id: string) => {
      const res = await request(app.getHttpServer())
        .get(`/buyer/products?ids=${id}`)
        .set("X-Tenant-Slug", slug)
        .set("Authorization", `Bearer ${buyerToken}`);
      expect(res.status).toBe(200);
      return res.body.data.some((p: { id: string }) => p.id === id);
    };
    const scan = async (who: Person) => {
      const body = { name: `Scanned ${++seq}`, cost: 4 };
      return ok(await as(who)("post", "/import/resolution/brand-new", body)).id as string;
    };
    const finish = async (who: Person, id: string, body: Body) =>
      ok(await as(who)("patch", `/import/resolution/${id}/complete`, body));

    it.each(["noRight", "linesOnly"] as const)(
      "%s: priced from its cost, and on the portal once its setup is finished",
      async (who) => {
        const id = await scan(who);
        expect(await marks(id)).toEqual([5.2, true, false]);
        expect(await portal(id)).toBe(false);
        await finish("admin", id, { pricePerUnit: 12 });
        expect(await marks(id)).toEqual([12, false, true]);
        expect(await portal(id)).toBe(true);
      },
    );
    it("setup finished at the price it has puts it on the portal", async () => {
      const id = await scan("noRight");
      await finish("right", id, { unit: "Box" });
      expect(await marks(id)).toEqual([5.2, false, true]);
      expect(await portal(id)).toBe(true);
    });
    it.each(["admin", "support", "right"] as const)("%s: on the portal at once", async (who) => {
      const id = await scan(who);
      expect(await marks(id)).toEqual([5.2, true, true]);
      expect(await portal(id)).toBe(true);
    });
    it("hidden by hand: finished setup leaves it hidden", async () => {
      const id = await scan("right");
      const url = `/products/${id}/portal-visibility`;
      ok(await as("admin")("patch", url, { portalVisible: false }));
      await finish("admin", id, { pricePerUnit: 12 });
      expect(await marks(id)).toEqual([12, false, false]);
      expect(await portal(id)).toBe(false);
    });
    it("a line matched to a product already there leaves that product as it is", async () => {
      const { product } = await seed();
      const was = await stored(product);
      const body = { rawText: `Widget ${++seq}`, productId: product };
      ok(await as("noRight")("post", "/import/resolution/match", body));
      expect(await stored(product)).toEqual(was);
      expect(await portal(product)).toBe(true);
    });
  });
});
