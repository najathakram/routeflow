import { randomUUID } from "crypto";
import { ConflictException, UnauthorizedException } from "@nestjs/common";
import { UserRole, UserStatus } from "@prisma/client";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { BuyerAuthService } from "./buyer-auth.service";
import { BuyerService } from "./buyer.service";
import { CustomersService } from "../customers/customers.service";
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

// Portal link state on a real database: the seller's decision is kept, and each status change is
// conditional on the state it read. Test tenants only (qa-*), every row removed afterwards.
const RUN = randomUUID().slice(0, 8);

describeDb("portal link state (real Postgres)", () => {
  let prisma: PrismaService;
  let tenantId: string;
  let slug: string;
  let userId: string;
  let customerId: string;
  let buyer: { id: string; email: string };
  const events = { auto: 0, requested: 0 };
  const mail = new Proxy(
    {},
    { get: () => async () => ({ delivered: true, transport: "test" }) },
  ) as never;
  const none = {} as never;
  const config = { get: () => undefined } as never;
  const gateway = {
    emitBuyerAutoLinked: () => events.auto++,
    emitBuyerConnectRequest: () => events.requested++,
  } as never;
  const apple = { revokeForBuyer: async () => undefined } as never;

  // Runs `before` right before the nth customerLink write named `verb` of the wrapped client.
  let before: undefined | (() => Promise<unknown>);
  const holdAt = (verb: string, nth: number) => {
    let seen = 0;
    return new Proxy(prisma as any, {
      get(target, prop) {
        if (prop === "customerLink") {
          return new Proxy(target.customerLink, {
            get(model, name) {
              const member = model[name];
              if (name !== verb) return typeof member === "function" ? member.bind(model) : member;
              return async (args: unknown) => {
                if (++seen === nth && before) {
                  const run = before;
                  before = undefined;
                  await run();
                }
                return model[verb](args);
              };
            },
          });
        }
        const member = target[prop];
        return typeof member === "function" ? member.bind(target) : member;
      },
    });
  };
  const buyers = (db: any = prisma) => new BuyerService(db, mail, config, gateway);
  const accounts = (db: any = prisma) => new BuyerAuthService(db, none, config, mail, apple);
  const staff = (db: any = prisma) =>
    new CustomersService(db, config, none, none, none, none, none, none, mail);

  const seed = async (
    row: { status: string; by?: string | null; owner?: boolean; token?: boolean } | null,
  ) => {
    await prisma.customerLink.deleteMany({ where: { customerId } });
    await prisma.buyerAccount.update({
      where: { id: buyer.id },
      data: { status: "ACTIVE", deletedAt: null, emailVerified: true },
    });
    if (!row) return;
    await prisma.customerLink.create({
      data: {
        customerId,
        tenantId,
        status: row.status as never,
        disconnectedBy: (row.by ?? null) as never,
        buyerAccountId: row.owner === false ? null : buyer.id,
        inviteToken: row.token ? randomUUID() : null,
        inviteExpiresAt: row.token ? new Date(Date.now() + 3_600_000) : null,
      },
    });
  };
  const state = async () => {
    const l = await prisma.customerLink.findUnique({ where: { customerId } });
    return l
      ? `${l.status}/${l.disconnectedBy ?? "-"}/${l.buyerAccountId ? "owned" : "free"}`
      : "none";
  };
  const request = () =>
    buyers().requestSeller(buyer.id, { sellerSlug: slug, emailAtSeller: buyer.email } as never);

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    prisma = new PrismaService(new TenantContextService());
    await prisma.$connect();
    slug = assertTestTenant(`qa-linkstate-${RUN}`, "link-state");
    tenantId = (await prisma.tenant.create({ data: { slug, name: "QA link state" } })).id;
    buyer = await prisma.buyerAccount.create({
      data: {
        email: `buyer-${RUN}@example.invalid`,
        passwordHash: "x",
        name: "Buyer",
        status: "ACTIVE",
        emailVerified: true,
      } as never,
    });
    userId = (
      await prisma.user.create({
        data: {
          tenantId,
          username: `c-${RUN}`,
          email: buyer.email,
          role: UserRole.CUSTOMER,
          status: UserStatus.ACTIVE,
        },
      })
    ).id;
    customerId = (
      await prisma.customer.create({
        data: {
          tenantId,
          userId,
          businessName: "Acme Shop",
          contactName: "A",
          email: buyer.email,
        },
      })
    ).id;
  }, 120_000);

  afterAll(async () => {
    if (!prisma) return;
    await prisma.customerLink.deleteMany({ where: { customerId } });
    await prisma.customer.deleteMany({ where: { id: customerId } });
    await prisma.user.deleteMany({ where: { id: userId } });
    await prisma.buyerRefreshToken.deleteMany({ where: { buyerAccountId: buyer.id } });
    await prisma.buyerAccount.deleteMany({ where: { id: buyer.id } });
    await prisma.tenant.deleteMany({ where: { id: tenantId } });
    await prisma.$disconnect();
  });

  it("a link the seller ended stays reviewed: request, request, leave, decline, each followed by a request", async () => {
    await seed({ status: "DISCONNECTED", by: "SELLER" });
    events.auto = 0;
    await request();
    expect(await state()).toBe("PENDING_SELLER_APPROVAL/SELLER/owned");
    await request();
    expect(await state()).toBe("PENDING_SELLER_APPROVAL/SELLER/owned");
    await buyers().disconnectSelf(buyer.id, slug);
    expect(await state()).toBe("DISCONNECTED/SELLER/owned");
    await request();
    expect(await state()).toBe("PENDING_SELLER_APPROVAL/SELLER/owned");
    await staff().declineBuyerRequest(customerId, tenantId);
    expect(await state()).toBe("DISCONNECTED/SELLER/free");
    await request();
    expect(await state()).toBe("PENDING_SELLER_APPROVAL/SELLER/owned");
    expect(events.auto).toBe(0);
  });

  it("approving clears the marker; leaving then writes the buyer and the next request connects", async () => {
    await seed({ status: "DISCONNECTED", by: "SELLER" });
    await request();
    await staff().approveBuyerRequest(customerId, tenantId);
    expect(await state()).toBe("ACTIVE/-/owned");
    await buyers().disconnectSelf(buyer.id, slug);
    expect(await state()).toBe("DISCONNECTED/BUYER/owned");
    await request();
    expect(await state()).toBe("ACTIVE/BUYER/owned");
  });

  it("an active link with an old marker: leaving writes the buyer, the next request connects", async () => {
    await seed({ status: "ACTIVE", by: "SELLER" });
    await buyers().disconnectSelf(buyer.id, slug);
    expect(await state()).toBe("DISCONNECTED/BUYER/owned");
    await request();
    expect(await state()).toBe("ACTIVE/BUYER/owned");
  });

  it.each([
    [
      "a pending request on a link the seller ended",
      { status: "PENDING_SELLER_APPROVAL", by: "SELLER" },
      "DISCONNECTED/SELLER/owned",
    ],
    [
      "a pending request with no marker",
      { status: "PENDING_SELLER_APPROVAL", by: null },
      "DISCONNECTED/BUYER/owned",
    ],
    [
      "a pending request the buyer left before",
      { status: "PENDING_SELLER_APPROVAL", by: "BUYER" },
      "DISCONNECTED/BUYER/owned",
    ],
    ["an active link", { status: "ACTIVE", by: null }, "DISCONNECTED/BUYER/owned"],
    [
      "an active link with an old marker",
      { status: "ACTIVE", by: "SELLER" },
      "DISCONNECTED/BUYER/owned",
    ],
  ])("account deletion: %s", async (_name, row, expected) => {
    await seed(row);
    await accounts().deleteAccount(buyer.id);
    expect(await state()).toBe(expected);
    await expect(request()).rejects.toBeInstanceOf(UnauthorizedException);
    expect(await state()).toBe(expected);
  });

  describe("each status change is conditional on the state it read", () => {
    it("auto-connect, the seller disconnects first: the request is reviewed instead", async () => {
      await seed({ status: "PENDING_SELLER_APPROVAL", by: null });
      events.auto = 0;
      before = () => staff().disconnectPortal(customerId, tenantId);
      await buyers(holdAt("updateMany", 1)).requestSeller(buyer.id, {
        sellerSlug: slug,
        emailAtSeller: buyer.email,
      } as never);
      expect(await state()).toBe("PENDING_SELLER_APPROVAL/SELLER/owned");
      expect(events.auto).toBe(0);
    });

    it("the buyer leaves, the seller disconnects first: the seller's disconnect stands", async () => {
      await seed({ status: "ACTIVE" });
      before = () => staff().disconnectPortal(customerId, tenantId);
      await buyers(holdAt("updateMany", 1)).disconnectSelf(buyer.id, slug);
      expect(await state()).toBe("DISCONNECTED/SELLER/owned");
    });

    it("the seller disconnects, the buyer leaves first: one disconnect is recorded", async () => {
      await seed({ status: "ACTIVE" });
      before = () => buyers().disconnectSelf(buyer.id, slug);
      await staff(holdAt("updateMany", 1)).disconnectPortal(customerId, tenantId);
      expect(await state()).toBe("DISCONNECTED/BUYER/owned");
    });

    it.each([
      ["the buyer leaves", () => buyers().disconnectSelf(buyer.id, slug)],
      ["the seller disconnects", () => staff().disconnectPortal(customerId, tenantId)],
    ])("approve, %s first: 409 and the link is not connected", async (_n, first) => {
      await seed({ status: "PENDING_SELLER_APPROVAL", by: "SELLER" });
      before = first;
      await expect(
        staff(holdAt("updateMany", 1)).approveBuyerRequest(customerId, tenantId),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(await state()).not.toMatch(/^ACTIVE/);
    });

    it("approve through the buyer service, the seller disconnects first: 409", async () => {
      await seed({ status: "PENDING_SELLER_APPROVAL", by: "SELLER" });
      before = () => staff().disconnectPortal(customerId, tenantId);
      await expect(
        buyers(holdAt("updateMany", 1)).approveBuyerRequest(customerId, tenantId),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(await state()).not.toMatch(/^ACTIVE/);
    });

    it("decline, the seller disconnects first: 409 and the row stays", async () => {
      await seed({ status: "PENDING_SELLER_APPROVAL", by: null });
      before = () => staff().disconnectPortal(customerId, tenantId);
      await expect(
        staff(holdAt("deleteMany", 1)).declineBuyerRequest(customerId, tenantId),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(await state()).toBe("DISCONNECTED/SELLER/owned");
    });
  });
});
