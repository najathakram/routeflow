import { AuditService } from "../audit/audit.service";
import { listenOnLoopback } from "../common/testing/listen-loopback";
import "reflect-metadata";
import { INestApplication, ValidationPipe } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { Test } from "@nestjs/testing";
import request from "supertest";
import { UsersController } from "./users.controller";
import { UsersService } from "./users.service";
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard";
import { PrismaService } from "../prisma/prisma.service";
import { EmailService } from "../email/email.service";
import { OperatorPermissionsService } from "../auth/permissions/operator-permissions.service";
import { OperatorPermissionsWriter } from "../auth/permissions/operator-permissions-write";
import { createMockPrisma } from "../testing/prisma-mock";
import {
  LIST_PAGE_SIZES as SHARED_LIST_PAGE_SIZES,
  PRODUCT_LIST_PAGE_SIZES as SHARED_PRODUCT_LIST_PAGE_SIZES,
  PREF,
  PREFERENCE_KEYS as SHARED_KEYS,
  LIST_SCREEN_IDS as SHARED_LIST_SCREEN_IDS,
  LIST_PREF_MAX_BYTES as SHARED_LIST_PREF_MAX_BYTES,
  checkListPrefWrite as sharedCheckListPrefWrite,
  type PreferenceKey,
} from "@routeflow/types";
import { getMetadataStorage } from "class-validator";
import { PREFERENCE_KEYS, UpdatePreferencesDto } from "./dto/update-preferences.dto";
import {
  LIST_PAGE_SIZES as API_LIST_PAGE_SIZES,
  PRODUCT_LIST_PAGE_SIZES as API_PRODUCT_LIST_PAGE_SIZES,
} from "../system-config/list-page-size";
import {
  LIST_SCREEN_IDS as API_LIST_SCREEN_IDS,
  LIST_PREF_MAX_BYTES as API_LIST_PREF_MAX_BYTES,
  checkListPrefValue,
} from "./list-pref";
import { LOW_STOCK_DIGEST_PREF_KEY } from "../inventory/low-stock-digest.service";

const VIEW = {
  id: "a",
  name: "Mine",
  hidden: ["email"],
  sort: { key: "amount", dir: "desc" },
  search: "acme",
  params: { status: "OPEN" },
};

const manyParams = (n: number) =>
  Object.fromEntries(Array.from({ length: n }, (_, i) => [`p${i}`, "x"]));
// One rule each, at its edge and just over it, so a change to either copy alone breaks parity.
const PARITY_VIEW_SAMPLES: object[] = [
  { params: manyParams(12) },
  { params: manyParams(13) },
  { search: "s".repeat(200) },
  { search: "s".repeat(201) },
  { params: { a: "v".repeat(200) } },
  { params: { a: "v".repeat(201) } },
  { hidden: [""] },
  { hidden: ["x".repeat(65)] },
  { hidden: Array.from({ length: 40 }, (_, i) => `c${i}`) },
  { hidden: Array.from({ length: 41 }, (_, i) => `c${i}`) },
  { sort: { key: "", dir: "asc" } },
  { sort: { key: "k".repeat(64), dir: "asc" } },
  { sort: { key: "k".repeat(65), dir: "asc" } },
  { sort: { key: "k", dir: "asc", x: 1 } },
  { params: [] },
  { params: { ["k".repeat(65)]: "x" } },
  { params: { "a b": "x" } },
  { params: { "a/b": "x" } },
  { params: { "a.b_c-1": "x" } },
  { id: "" },
  { id: "i".repeat(65) },
];

describe("PATCH/GET users/me/preferences — typed lowStockDigestEnabled", () => {
  let app: INestApplication;
  let prisma: ReturnType<typeof createMockPrisma>;
  const store = new Map<string, string>();

  beforeEach(async () => {
    store.clear();
    prisma = createMockPrisma();
    const pref = prisma.forTenant().userPreference as any;
    pref.upsert.mockImplementation(async ({ where, create, update }: any) => {
      const k = `${where.userId_key.userId}|${where.userId_key.key}`;
      store.set(k, store.has(k) ? update.value : create.value);
    });
    pref.findMany.mockImplementation(async ({ where }: any) =>
      [...store.entries()]
        .filter(([k]) => k.startsWith(`${where.userId}|`))
        .map(([k, value]) => ({ key: k.split("|")[1], value })),
    );
    const mod = await Test.createTestingModule({
      controllers: [UsersController],
      providers: [
        UsersService,
        { provide: PrismaService, useValue: prisma },
        { provide: EmailService, useValue: {} },
        { provide: OperatorPermissionsService, useValue: {} },
        { provide: OperatorPermissionsWriter, useValue: {} },
        { provide: AuditService, useValue: { log: jest.fn() } }, // NoImpersonationGuard (SA-778)
        { provide: ConfigService, useValue: { get: () => ({}) } },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({
        canActivate: (ctx: any) => {
          ctx.switchToHttp().getRequest().user = { sub: "caller-1", role: "TENANT_ADMIN" };
          return true;
        },
      })
      .compile();
    app = mod.createNestApplication();
    // Same global pipe as main.ts.
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: true }),
    );
    await app.init();
    await listenOnLoopback(app); // #2267
  });

  afterEach(() => app.close());

  it("uses the stored key name unchanged", () => {
    expect(LOW_STOCK_DIGEST_PREF_KEY).toBe("lowStockDigestEnabled");
  });

  it.each(["true", "false"])("accepts %s, persists for the caller, GET returns it", async (v) => {
    const res = await request(app.getHttpServer())
      .patch("/users/me/preferences")
      .send({ [LOW_STOCK_DIGEST_PREF_KEY]: v })
      .expect(200);
    expect(res.body[LOW_STOCK_DIGEST_PREF_KEY]).toBe(v);
    expect(store.get(`caller-1|${LOW_STOCK_DIGEST_PREF_KEY}`)).toBe(v);
    const got = await request(app.getHttpServer()).get("/users/me/preferences").expect(200);
    expect(got.body[LOW_STOCK_DIGEST_PREF_KEY]).toBe(v);
  });

  it.each([["yes"], [""], [true], [false], [null], ["FALSE"], ["True"], [1]])(
    "rejects %p with 400 and writes nothing",
    async (v) => {
      await request(app.getHttpServer())
        .patch("/users/me/preferences")
        .send({ [LOW_STOCK_DIGEST_PREF_KEY]: v })
        .expect(400);
      expect(store.size).toBe(0);
    },
  );

  // One valid sample per shared key. `Record<PreferenceKey, string>` makes a key added to
  // `@routeflow/types` without a sample here a compile error; clients write through `PREF.*`
  // and `PreferencePatch`, so the shared list IS the real client key set.
  const CLIENT_KEYS: Record<PreferenceKey, string> = {
    lowStockDigestEnabled: "false",
    invoiceDueDigestEnabled: "false", // W-2349
    pushEnabled: "false",
    staffOrderEmail: "false",
    staffBuyerChangeEmail: "false",
    locale: "es",
    "bill.lastSupplierId": "sup-123",
    "payment.lastMethod": "ACH",
    "orders.posMode": "true",
    invoiceEmailCopy: "true", // W-1443 (SA-1516 T16/T17): opt-in, absent = off
    "list.customers.pageSize": "100", // IF-9b
    "list.invoices.pageSize": "10",
    "list.invoices.sort": "invoiceNumber:desc", // W-2143
    "list.products.view": "table", // W-2344
    "list.suppliers.view": "grid", // W-2344
    "list.products.pageSize": "200", // IF-9b PR 2: Products alone offers 200
    "list.customerInvoices.pageSize": "50",
    "list.customerInvoices.sort": "total:asc", // W-3824
    "list.creditNotes": '{"v":1,"hidden":["email"],"views":[]}', // W-1374 P-61c
    "list.invoices": '{"v":1,"hidden":[],"views":[]}',
    "list.customers": '{"v":1,"hidden":["phone","city"],"views":[]}',
  };

  it("the api allow-list is the shared client key list", () => {
    expect([...PREFERENCE_KEYS].sort()).toEqual([...SHARED_KEYS].sort());
    expect([...PREFERENCE_KEYS].sort()).toEqual(Object.keys(CLIENT_KEYS).sort());
    expect([...PREFERENCE_KEYS].sort()).toEqual(
      [...Object.values(PREF), ...SHARED_LIST_SCREEN_IDS.map((id) => `list.${id}`)].sort(),
    );
  });

  // W-1374 P-61c: the api's runtime copy of the stored-shape rule is pinned to the shared one.
  it("the api's list-pref copy has the shared screen ids, byte cap and verdicts", () => {
    expect([...API_LIST_SCREEN_IDS]).toEqual([...SHARED_LIST_SCREEN_IDS]);
    expect(API_LIST_PREF_MAX_BYTES).toBe(SHARED_LIST_PREF_MAX_BYTES);
    const samples: unknown[] = [
      { v: 1, hidden: [], views: [] },
      { v: 1, hidden: ["a", "b"], views: [] },
      { v: 2, hidden: [], views: [] },
      { v: 1, hidden: "a", views: [] },
      { v: 1, hidden: [""], views: [] },
      { v: 1, hidden: ["x".repeat(65)], views: [] },
      { v: 1, hidden: Array.from({ length: 41 }, (_, i) => `c${i}`), views: [] },
      { v: 1, hidden: [], views: [{}] },
      { v: 1, hidden: [], views: [VIEW] },
      { v: 1, hidden: [], views: [VIEW, { ...VIEW, id: "b", name: "mine" }] },
      { v: 1, hidden: [], views: [VIEW, { ...VIEW, id: "c" }] },
      { v: 1, hidden: [], views: [{ ...VIEW, name: "Default" }] },
      { v: 1, hidden: [], views: [{ ...VIEW, name: "" }] },
      { v: 1, hidden: [], views: [{ ...VIEW, name: "x".repeat(41) }] },
      { v: 1, hidden: [], views: [{ ...VIEW, name: " Mine" }] },
      { v: 1, hidden: [], views: [{ ...VIEW, sort: { key: "a", dir: "up" } }] },
      { v: 1, hidden: [], views: [{ ...VIEW, params: { status: 3 } }] },
      { v: 1, hidden: [], views: [{ ...VIEW, extra: 1 }] },
      ...PARITY_VIEW_SAMPLES.map((over) => ({ v: 1, hidden: [], views: [{ ...VIEW, ...over }] })),
      { v: 1, hidden: [], views: [VIEW, { ...VIEW, name: "Other" }] },
      {
        v: 1,
        hidden: [],
        views: Array.from({ length: 20 }, (_, i) => ({ ...VIEW, id: `i${i}`, name: `v${i}` })),
      },
      {
        v: 1,
        hidden: [],
        views: Array.from({ length: 21 }, (_, i) => ({ ...VIEW, id: `i${i}`, name: `v${i}` })),
      },
      { v: 1, hidden: [], views: [], extra: 1 },
      { v: 1, hidden: ["é".repeat(60)], views: [], pad: "x".repeat(9000) },
      [],
      null,
    ];
    // Boundary: a value of exactly the cap in bytes is kept, one more byte is refused.
    const atCap = (n: number) =>
      JSON.stringify({ v: 1, hidden: [], views: [] }).slice(0, -1) + " ".repeat(n) + "}";
    const base = JSON.stringify({ v: 1, hidden: [], views: [] }).length;
    for (const raw of [
      atCap(SHARED_LIST_PREF_MAX_BYTES - base),
      atCap(SHARED_LIST_PREF_MAX_BYTES - base + 1),
    ]) {
      const shared = sharedCheckListPrefWrite("invoices", JSON.parse(raw));
      expect(shared).toBeNull(); // the shared rule sees the parsed object only
      expect(checkListPrefValue("invoices", raw)).toBe(
        Buffer.byteLength(raw) > SHARED_LIST_PREF_MAX_BYTES ? "too-large" : null,
      );
    }
    for (const s of samples) {
      expect(checkListPrefValue("invoices", JSON.stringify(s))).toBe(
        sharedCheckListPrefWrite("invoices", s),
      );
    }
    expect(checkListPrefValue("invoices", "not json")).toBe("not-object");
    expect(checkListPrefValue("nope", '{"v":1,"hidden":[],"views":[]}')).toBe("unknown-screen");
  });

  it("list.<screen>: whitespace padding past the byte cap is refused with no write", async () => {
    const padded = '{"v":1,"hidden":[],"views":[]}' + " ".repeat(9000);
    await request(app.getHttpServer())
      .patch("/users/me/preferences")
      .send({ "list.invoices": padded })
      .expect(400);
    expect(store.size).toBe(0);
  });

  it("list.<screen>: stores the JSON string per user, reads it back, refuses a bad shape", async () => {
    const good = JSON.stringify({ v: 1, hidden: ["email"], views: [VIEW] });
    const res = await request(app.getHttpServer())
      .patch("/users/me/preferences")
      .send({ "list.creditNotes": good })
      .expect(200);
    expect(res.body["list.creditNotes"]).toBe(good);
    expect(store.get("caller-1|list.creditNotes")).toBe(good);
    for (const bad of [
      "not json",
      '{"v":2,"hidden":[],"views":[]}',
      '{"v":1,"hidden":[],"views":[{"name":"x"}]}',
      JSON.stringify({ v: 1, hidden: [], views: [{ ...VIEW, name: "default" }] }),
      '{"v":1,"hidden":[],"views":[],"x":1}',
      JSON.stringify({ v: 1, hidden: [], views: [], pad: "x".repeat(9000) }),
      5,
      null,
    ]) {
      await request(app.getHttpServer())
        .patch("/users/me/preferences")
        .send({ "list.invoices": bad })
        .expect(400);
    }
    expect(store.has("caller-1|list.invoices")).toBe(false);
  });

  it("IF-9b: the api's page sizes are the shared LIST_PAGE_SIZES", () => {
    expect([...API_LIST_PAGE_SIZES]).toEqual([...SHARED_LIST_PAGE_SIZES]);
    expect([...API_PRODUCT_LIST_PAGE_SIZES]).toEqual([...SHARED_PRODUCT_LIST_PAGE_SIZES]);
  });

  it("apps/mobile's jest stub of @routeflow/types carries the same PREF (it is hand-copied)", () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const stub = require("../../../mobile/__tests__/__mocks__/@routeflow/types.js") as Record<
      string,
      unknown
    >;
    expect(stub.PREF).toEqual(PREF);
  });

  it("every shared client key has a validator in the DTO (none falls through unvalidated)", () => {
    const validated = new Set(
      getMetadataStorage()
        .getTargetValidationMetadatas(UpdatePreferencesDto, "", false, false)
        .map((m) => m.propertyName),
    );
    for (const k of PREFERENCE_KEYS) expect(validated.has(k)).toBe(true);
  });

  it.each(Object.entries(CLIENT_KEYS))("accepts client key %s=%s and stores it", async (k, v) => {
    const res = await request(app.getHttpServer())
      .patch("/users/me/preferences")
      .send({ [k]: v })
      .expect(200);
    expect(res.body[k]).toBe(v);
    expect(store.get(`caller-1|${k}`)).toBe(v);
  });

  it.each([
    ["staffBuyerChangeEmail", "yes"],
    ["staffBuyerChangeEmail", null],
    ["staffOrderEmail", "yes"],
    ["staffOrderEmail", null],
    ["pushEnabled", "yes"],
    ["pushEnabled", true],
    ["pushEnabled", null],
    ["locale", "fr"],
    ["locale", 5],
    ["bill.lastSupplierId", "x".repeat(65)],
    ["bill.lastSupplierId", 7],
    ["bill.lastSupplierId", null],
    ["payment.lastMethod", "BITCOIN"],
    ["payment.lastMethod", null],
    ["orders.posMode", "yes"],
    ["orders.posMode", true],
    ["orders.posMode", null],
    ["orders.posMode", "TRUE"],
    ["invoiceEmailCopy", "yes"],
    ["invoiceEmailCopy", true],
    ["invoiceEmailCopy", null],
    ["list.customers.pageSize", "37"],
    ["list.customers.pageSize", 100],
    ["list.customers.pageSize", "100.0"],
    ["list.customers.pageSize", null],
    ["list.invoices.sort", "foo:bar"], // W-2143
    ["list.invoices.sort", "invoiceNumber"],
    ["list.invoices.sort", "invoiceNumber:up"],
    ["list.invoices.pageSize", "0"],
    ["list.invoices.pageSize", "1000"],
    ["list.invoices.pageSize", "200"], // 200 is Products' only
    ["list.customerInvoices.sort", "status:asc"], // W-3824: the tab has no Status sort
    ["list.customerInvoices.sort", "total"],
    ["list.customerInvoices.pageSize", "200"],
    ["list.customerInvoices.pageSize", "25"],
    ["list.products.pageSize", "0"], // "Show all" is never a saved choice
    ["list.products.pageSize", "37"],
  ])("rejects %s=%p with 400 and writes nothing", async (k, v) => {
    await request(app.getHttpServer())
      .patch("/users/me/preferences")
      .send({ [k]: v })
      .expect(400);
    expect(store.size).toBe(0);
  });

  it("W-2344: accepts both views of each screen and rejects a view the screen lacks, naming the values", async () => {
    for (const [k, v] of [
      ["list.products.view", "grid"],
      ["list.products.view", "table"],
      ["list.suppliers.view", "list"],
      ["list.suppliers.view", "grid"],
    ]) {
      await request(app.getHttpServer())
        .patch("/users/me/preferences")
        .send({ [k]: v })
        .expect(200);
      expect(store.get(`caller-1|${k}`)).toBe(v);
    }
    for (const [k, v, names] of [
      ["list.products.view", "tiles", "grid, table"],
      ["list.suppliers.view", "table", "list, grid"],
    ]) {
      const res = await request(app.getHttpServer())
        .patch("/users/me/preferences")
        .send({ [k]: v })
        .expect(400);
      expect(JSON.stringify(res.body)).toContain(`${k} must be one of ${names}`);
    }
  });

  it("rejects an unknown key with 400 and writes nothing (even beside valid keys)", async () => {
    await request(app.getHttpServer())
      .patch("/users/me/preferences")
      .send({ pushEnabled: "false", someFutureKey: "anything" })
      .expect(400);
    expect(store.size).toBe(0);
  });

  it("rejects a __proto__ key and array/non-object bodies", async () => {
    await request(app.getHttpServer())
      .patch("/users/me/preferences")
      .set("Content-Type", "application/json")
      .send('{"__proto__":{"x":"y"}}')
      .expect(400);
    await request(app.getHttpServer()).patch("/users/me/preferences").send(["a"]).expect(400);
    expect(store.size).toBe(0);
  });

  it("empty body is a no-op 200", async () => {
    await request(app.getHttpServer()).patch("/users/me/preferences").send({}).expect(200);
    expect(store.size).toBe(0);
  });

  it("keys the write to the JWT user; a userId in the body is an unknown key (400, no write)", async () => {
    await request(app.getHttpServer())
      .patch("/users/me/preferences")
      .send({ [LOW_STOCK_DIGEST_PREF_KEY]: "false", userId: "victim-9" })
      .expect(400);
    expect(store.size).toBe(0);
    await request(app.getHttpServer())
      .patch("/users/me/preferences")
      .send({ [LOW_STOCK_DIGEST_PREF_KEY]: "false" })
      .expect(200);
    expect([...store.keys()].every((k) => k.startsWith("caller-1|"))).toBe(true);
  });

  // SA-763r P-1a red row (3): the POS mode preference is a sticky per-user switch.
  it("orders.posMode: PATCH true -> 200, GET reads it back; unset reads as absent (= off)", async () => {
    const before = await request(app.getHttpServer()).get("/users/me/preferences").expect(200);
    expect(before.body).not.toHaveProperty("orders.posMode");
    const res = await request(app.getHttpServer())
      .patch("/users/me/preferences")
      .send({ "orders.posMode": "true" })
      .expect(200);
    expect(res.body["orders.posMode"]).toBe("true");
    const got = await request(app.getHttpServer()).get("/users/me/preferences").expect(200);
    expect(got.body["orders.posMode"]).toBe("true");
    await request(app.getHttpServer())
      .patch("/users/me/preferences")
      .send({ "orders.posMode": "false" })
      .expect(200);
    const off = await request(app.getHttpServer()).get("/users/me/preferences").expect(200);
    expect(off.body["orders.posMode"]).toBe("false");
    expect([...store.keys()].every((k) => k.startsWith("caller-1|"))).toBe(true);
  });
});
