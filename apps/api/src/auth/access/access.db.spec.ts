/**
 * W-3531 on real Postgres (throwaway `qa-*` businesses): the limit belongs to one login in one business. Run through
 * `npm run local:test:db`.
 */
import { randomUUID } from "crypto";
import { Controller, Get, Query, type INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { UserRole } from "@prisma/client";
import request from "supertest";
import { describeDb, requireLocalDatabaseUrl } from "../../common/testing/db-spec";
import { listenOnLoopback } from "../../common/testing/listen-loopback";
import { digestRecipientWhere } from "../../inventory/low-stock-digest-rules";
import { PrismaModule } from "../../prisma/prisma.module";
import { PrismaService } from "../../prisma/prisma.service";
import { TenantModule } from "../../tenant/tenant.module";
import { INVOICES_AND_PAYMENTS, INVOICES_ONLY } from "./invoices-only";
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);
const EMAIL = `same-${RUN}@example.test`;

/** Both answer with every user row the signed-in business may see; only the second is an open handler's name. */
@Controller("closed")
class VendorBillsController {
  constructor(private readonly prisma: PrismaService) {}
  @Get()
  findAll() {
    return this.prisma.forTenant().user.findMany({ select: { id: true, tenantId: true } });
  }
}
@Controller("open")
class CustomersController {
  constructor(private readonly prisma: PrismaService) {}
  @Get("one")
  findOne() {
    return this.prisma.forTenant().user.findMany({ select: { id: true, tenantId: true } });
  }
  @Get()
  findAll(@Query() query: Record<string, string>) {
    return { data: [], meta: { page: query.page, limit: query.sortBy ?? "no sort" } };
  }
}

describeDb("W-3531: one email in two businesses, the access given in the first only", () => {
  let app: INestApplication;
  let prisma: PrismaService;
  const tenants: string[] = [];
  const people: { id: string; tenantId: string }[] = [];

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    const mod = await Test.createTestingModule({
      imports: [PrismaModule, TenantModule],
      controllers: [VendorBillsController, CustomersController],
    }).compile();
    app = mod.createNestApplication();
    app.use((req: any, _res: unknown, next: () => void) => {
      req.user = JSON.parse(req.headers["x-user"]); // stands in for the verified token
      next();
    });
    await listenOnLoopback(app);
    prisma = mod.get(PrismaService);
    for (const deniedCapabilities of [[INVOICES_ONLY], []]) {
      const slug = assertTestTenant(`qa-access-${RUN}-${tenants.length}`, "access.db.spec.ts");
      const { id: tenantId } = await prisma.tenant.create({ data: { slug, name: slug } });
      tenants.push(tenantId);
      const data = { tenantId, role: UserRole.OPERATOR, username: "sam", email: EMAIL };
      const { id } = await prisma.user.create({ data: { ...data, deniedCapabilities } });
      people.push({ id, tenantId });
    }
  });

  afterAll(async () => {
    await prisma?.user.deleteMany({ where: { tenantId: { in: tenants } } });
    await prisma?.tenant.deleteMany({ where: { id: { in: tenants } } });
    await app?.close();
  });

  const get = (path: string, person: { id: string; tenantId: string }) =>
    request(app.getHttpServer())
      .get(path)
      .set(
        "x-user",
        JSON.stringify({ sub: person.id, tenantId: person.tenantId, role: "OPERATOR" }),
      );

  it("limits the first login and not the second; neither reads a row of the other business", async () => {
    const [first, second] = people as [(typeof people)[0], (typeof people)[0]];
    const refused = await get("/closed", first).expect(403);
    expect(refused.body.code).toBe("ACCESS_NOT_INCLUDED");
    // the handler still runs inside its business after the reads (the answer carries the listed fields only)
    expect((await get("/open/one", first).expect(200)).body).toEqual([{ id: first.id }]);
    expect((await get("/closed", second).expect(200)).body).toEqual([second]);
    // the first login's id under the other business is nobody
    await get("/closed", { ...first, tenantId: second.tenantId }).expect(403);
  });

  it("a saved sort on a field he may not see is left out before the handler reads it (Express builds the query anew)", async () => {
    const [first, second] = people as [(typeof people)[0], (typeof people)[0]];
    const sortOf = async (person: typeof first) =>
      (await get("/open?page=2&sortBy=openBalance", person).expect(200)).body.meta;
    expect(await sortOf(first)).toEqual({ page: "2", limit: "no sort" });
    expect(await sortOf(second)).toEqual({ page: "2", limit: "openBalance" });
  });

  it("a mistyped value limits like Invoices only: 403, not 200", async () => {
    const [first] = people as [(typeof people)[0]];
    const set = (deniedCapabilities: string[]) =>
      prisma.user.update({ where: { id: first.id }, data: { deniedCapabilities } });
    await set(["ALL_EXCEPT_INVOICE"]);
    await get("/closed", first).expect(403);
    await set([INVOICES_ONLY]);
  });

  it("a removed login keeps its limit", async () => {
    const [first] = people as [(typeof people)[0]];
    await prisma.user.update({ where: { id: first.id }, data: { deletedAt: new Date() } });
    await get("/closed", first).expect(403);
    await prisma.user.update({ where: { id: first.id }, data: { deletedAt: null } });
  });

  it("the all-staff condition leaves out the limited operator only, an admin with the value included", async () => {
    const staff = (i: number) =>
      prisma.user.findMany({ where: digestRecipientWhere(tenants[i]!), select: { id: true } });
    expect(await staff(0)).toEqual([]);
    expect(await staff(1)).toEqual([{ id: people[1]!.id }]);
    const change = (data: { role?: UserRole; deniedCapabilities?: string[] }) =>
      prisma.user.update({ where: { id: people[0]!.id }, data });
    await change({ deniedCapabilities: [INVOICES_AND_PAYMENTS] });
    expect(await staff(0)).toEqual([]);
    await change({ role: UserRole.TENANT_ADMIN });
    expect(await staff(0)).toEqual([{ id: people[0]!.id }]);
    await change({ role: UserRole.OPERATOR, deniedCapabilities: [INVOICES_ONLY] });
  });
});
