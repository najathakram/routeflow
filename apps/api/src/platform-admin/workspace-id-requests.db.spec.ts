/**
 * W-2916, real Postgres over HTTP, the real AppModule (only the Bull queues are stubbed): after an ID change, a
 * session opened before it keeps working with its own business, whatever Workspace ID its requests still name.
 * Throwaway `qa-wsr-<run>-*` tenants (`assertTestTenant`); afterAll deletes what it made.
 */
import { randomUUID } from "crypto";
import * as bcrypt from "bcrypt";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import sharp from "sharp";
import request from "supertest";
import { INestApplication, ValidationPipe } from "@nestjs/common";
import { getQueueToken } from "@nestjs/bull";
import { Test } from "@nestjs/testing";
import { OperatorPermissionGroup } from "@prisma/client";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { listenOnLoopback } from "../common/testing/listen-loopback";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const SPEC = "workspace-id-requests.db.spec.ts";
const RUN = randomUUID().slice(0, 8);
const PASSWORD = "Acme-pass-1";

describeDb("requests after an ID change", () => {
  const env = process.env;
  let app: INestApplication;
  let prisma: any;
  let uploads: string;
  const made: string[] = [];
  const oldId = assertTestTenant(`qa-wsr-${RUN}-first`, SPEC) as string;
  const newId = assertTestTenant(`qa-wsr-${RUN}-moved`, SPEC) as string;
  let own: Awaited<ReturnType<typeof business>>;
  let other: Awaited<ReturnType<typeof business>>;
  let token: string;
  const staff: Record<string, string> = {};

  async function signIn(username: string) {
    const res = await request(app.getHttpServer())
      .post("/auth/login")
      .set("X-Tenant-Slug", oldId)
      .send({ username, password: PASSWORD });
    expect(res.body.accessToken).toBeTruthy();
    return res.body.accessToken as string;
  }

  async function business(slug: string, label: string) {
    const tenant = await prisma.tenant.create({
      data: { slug, name: `Acme ${label}`, status: "ACTIVE" },
    });
    made.push(tenant.id);
    await prisma.tenantConfig.create({
      data: { tenantId: tenant.id, businessName: `Acme ${label}` },
    });
    const admin = await prisma.user.create({
      data: {
        tenantId: tenant.id,
        username: `wsr-${RUN}-${label}`,
        email: `wsr-${RUN}-${label}@example.invalid`,
        role: "TENANT_ADMIN",
        status: "ACTIVE",
        password: await bcrypt.hash(PASSWORD, 4),
      },
    });
    return { id: tenant.id as string, username: admin.username as string };
  }

  async function invoiceFor(tenantId: string, label: string) {
    const user = await prisma.user.create({
      data: {
        tenantId,
        username: `wsr-${RUN}-buyer-${label}`,
        email: `wsr-${RUN}-buyer-${label}@example.invalid`,
        role: "CUSTOMER",
      },
    });
    const customer = await prisma.customer.create({
      data: { tenantId, userId: user.id, businessName: `Acme buyer ${label}`, contactName: "Jo" },
    });
    const invoice = await prisma.invoice.create({
      data: {
        tenantId,
        customerId: customer.id,
        invoiceNumber: `T-${RUN}-${label}`,
        subtotal: 1,
        total: 1,
      },
    });
    return invoice.id as string;
  }

  /** A request as the old page sends it: the old session's token and the old Workspace ID. */
  const send = (method: "get" | "post" | "patch", url: string) =>
    request(app.getHttpServer())
      [method](url)
      .set("Authorization", `Bearer ${token}`)
      .set("X-Tenant-Slug", oldId);

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    uploads = fs.mkdtempSync(path.join(os.tmpdir(), "wsr-"));
    process.env = {
      ...env,
      JWT_SECRET: "test-only-workspace-id-requests-secret",
      JWT_REFRESH_SECRET: "test-only-workspace-id-requests-refresh",
      UPLOAD_DIR: uploads,
    };
    // Required here so the environment above is read when the module is built.
    const { AppModule } = require("../app.module");
    const { PrismaService } = require("../prisma/prisma.service");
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
    app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true }));
    await listenOnLoopback(app);
    prisma = app.get(PrismaService);

    own = await business(oldId, "own");
    token = await signIn(own.username);
    for (const [who, role, extra] of [
      ["driver", "DRIVER", {}],
      [
        "one-permission",
        "OPERATOR",
        {
          deniedPermissionGroups: Object.values(OperatorPermissionGroup).filter(
            (g) => g !== "CUSTOMERS",
          ),
        },
      ],
    ] as const) {
      const username = `wsr-${RUN}-${who}`;
      await prisma.user.create({
        data: {
          tenantId: own.id,
          username,
          email: `${username}@example.invalid`,
          role,
          status: "ACTIVE",
          password: await bcrypt.hash(PASSWORD, 4),
          ...extra,
        },
      });
      staff[who] = await signIn(username);
    }

    // The ID is changed, and the old one is given out again.
    await prisma.tenant.update({ where: { id: own.id }, data: { slug: newId } });
    other = await business(oldId, "other");
  }, 120000);

  afterAll(async () => {
    const where = { tenantId: { in: made } };
    if (prisma) {
      await prisma.invoice.deleteMany({ where });
      await prisma.customer.deleteMany({ where });
      await prisma.systemConfig.deleteMany({ where });
      await prisma.auditLog.deleteMany({ where });
      await prisma.user.deleteMany({ where });
      await prisma.tenantConfig.deleteMany({ where });
      await prisma.tenant.deleteMany({ where: { id: { in: made } } });
    }
    await app?.close();
    if (uploads) fs.rmSync(uploads, { recursive: true, force: true });
    process.env = env;
  }, 60000);

  it.each(["driver", "one-permission"])(
    "shows a %s person their own business, and no other settings route",
    async (who) => {
      const as = (url: string) =>
        request(app.getHttpServer())
          .get(url)
          .set("Authorization", `Bearer ${staff[who]}`)
          .set("X-Tenant-Slug", oldId);

      const res = await as("/tenants/me/config/branding");

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ businessName: "Acme own", slug: newId });
      // Nothing the public branding answer does not already give.
      const open = await request(app.getHttpServer()).get(`/public/tenants/${newId}/branding`);
      expect(Object.keys(open.body)).toEqual(expect.arrayContaining(Object.keys(res.body)));
      expect((await as("/tenants/me/config/email")).status).toBe(403);
      expect((await as("/tenants/me/config/google-oauth")).status).toBe(403);
    },
  );

  it("lists and creates in the signed-in business", async () => {
    await invoiceFor(own.id, "own");
    await invoiceFor(other.id, "other");

    const list = await send("get", "/customers");
    expect(list.status).toBe(200);
    const text = JSON.stringify(list.body);
    expect(text).toContain("Acme buyer own");
    expect(text).not.toContain("Acme buyer other");

    const created = await send("post", "/customers").send({
      username: `wsr-${RUN}-new`,
      businessName: "Acme buyer new",
      contactName: "Jo",
    });
    expect(created.status).toBe(201);
    const rows = await prisma.customer.findMany({ where: { businessName: "Acme buyer new" } });
    expect(rows.filter((r: any) => made.includes(r.tenantId)).map((r: any) => r.tenantId)).toEqual([
      own.id,
    ]);
  });

  it("reads and writes its own settings and branding", async () => {
    const read = await send("get", "/settings");
    expect(read.status).toBe(200);
    expect(read.body.businessName).toBe("Acme own");

    const branding = await send("get", "/tenants/me/config/branding");
    expect(branding.body).toMatchObject({ businessName: "Acme own", slug: newId });

    const saved = await send("patch", "/settings").send({ ownerName: `Jo ${RUN}` });
    expect(saved.status).toBe(200);
    const rows = await prisma.tenantConfig.findMany({ where: { ownerName: `Jo ${RUN}` } });
    expect(rows.map((r: any) => r.tenantId)).toEqual([own.id]);
  });

  it("stores an uploaded logo on its own business", async () => {
    const png = await sharp({
      create: { width: 8, height: 8, channels: 3, background: "#14a39f" },
    })
      .png()
      .toBuffer();

    const res = await send("post", "/tenants/me/config/branding/logo").attach("logo", png, {
      filename: "logo.png",
      contentType: "image/png",
    });

    expect(res.status).toBe(200);
    const config = (id: string) => prisma.tenantConfig.findUnique({ where: { tenantId: id } });
    expect((await config(own.id)).logoKey).toContain(own.id);
    expect((await config(other.id)).logoKey).toBeNull();
  });

  it("makes a PDF of its own invoice and finds no other one", async () => {
    const mine = await prisma.invoice.findFirst({ where: { tenantId: own.id } });
    const theirs = await prisma.invoice.findFirst({ where: { tenantId: other.id } });

    const ok = await send("get", `/invoices/${mine.id}/pdf`);
    expect(ok.status).toBe(200);
    expect(ok.body.url).toContain(mine.id);
    expect((await send("get", `/invoices/${theirs.id}/pdf`)).status).toBe(404);
  }, 60000);

  const signInTo = (tenantId: string | undefined, username: string, password = PASSWORD) =>
    request(app.getHttpServer())
      .post("/auth/login")
      .set("X-Tenant-Slug", oldId)
      .send({ username, password, tenantId });

  it("signs in to the business named by its id", async () => {
    const username = `wsr-${RUN}-twin`;
    const twin = (tenantId: string, password: string) =>
      prisma.user.create({
        data: {
          tenantId,
          username,
          email: `${username}-${tenantId.slice(0, 8)}@example.invalid`,
          role: "OPERATOR",
          status: "ACTIVE",
          password: bcrypt.hashSync(password, 4),
        },
      });
    const mine = await twin(own.id, PASSWORD);
    const theirs = await twin(other.id, "Acme-other-2");

    const res = await signInTo(own.id, username);
    expect(res.status).toBe(200);
    expect(res.body.user.id).toBe(mine.id);
    const after = await prisma.user.findUnique({ where: { id: theirs.id } });
    expect(after.failedLoginAttempts).toBe(0);

    expect((await signInTo(own.id, username, "Acme-other-2")).status).toBe(401);
  });

  it("refuses when the business named has no such person", async () => {
    expect((await signInTo(own.id, other.username)).status).toBe(401);
    expect((await signInTo(randomUUID(), own.username)).status).toBe(401);
  });

  it("refuses a suspended business by id as it does by ID text", async () => {
    await prisma.tenant.update({ where: { id: own.id }, data: { status: "SUSPENDED" } });
    expect((await signInTo(own.id, own.username)).status).toBe(401);
    await prisma.tenant.update({ where: { id: own.id }, data: { status: "ACTIVE" } });
    expect((await signInTo(own.id, own.username)).status).toBe(200);
  });
});
