import { Test } from "@nestjs/testing";
import { ConfigService } from "@nestjs/config";
import { ForbiddenException, Logger, NotFoundException } from "@nestjs/common";
import { BuyerService } from "./buyer.service";
import { PrismaService } from "../prisma/prisma.service";
import { EmailService } from "../email/email.service";
import { RouteFlowGateway } from "../gateways/routeflow.gateway";
import { createMockPrisma } from "../testing/prisma-mock";

/**
 * SA-776 GAP-2: the buyer's account-level routes (accept an invite, request a seller) follow the seller's workspace
 * status through the SAME rule the seller-scoped routes use (buyer/seller-status-gate.ts). A refusal writes
 * nothing (the invite token stays on the row). Leaving a seller (DELETE sellers/:sellerSlug) is not gated.
 */
describe("buyer account-level link writes follow the seller's workspace status", () => {
  const saved = process.env.SELLER_READ_ONLY_BUYER_GATE;
  let prisma: ReturnType<typeof createMockPrisma>;
  let service: BuyerService;
  let warn: jest.SpyInstance;

  beforeEach(async () => {
    delete process.env.SELLER_READ_ONLY_BUYER_GATE;
    warn = jest.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    prisma = createMockPrisma();
    prisma.tenantConfig.findFirst.mockResolvedValue({ businessName: "Acme Foods" } as any);
    prisma.user.findMany.mockResolvedValue([{ email: "ops@acme-foods.example" }] as any);
    const mod = await Test.createTestingModule({
      providers: [
        BuyerService,
        { provide: PrismaService, useValue: prisma },
        { provide: EmailService, useValue: { send: jest.fn().mockResolvedValue({}) } },
        { provide: ConfigService, useValue: { get: jest.fn() } },
        {
          provide: RouteFlowGateway,
          useValue: { emitBuyerAutoLinked: jest.fn(), emitBuyerConnectRequest: jest.fn() },
        },
      ],
    }).compile();
    service = mod.get(BuyerService);
  });
  afterEach(() => {
    jest.restoreAllMocks();
    if (saved === undefined) delete process.env.SELLER_READ_ONLY_BUYER_GATE;
    else process.env.SELLER_READ_ONLY_BUYER_GATE = saved;
  });

  const wouldDeny = () =>
    warn.mock.calls.map((c: any[]) => String(c[0])).filter((l: string) => /would_deny/.test(l));

  describe("POST invites/:token/accept (acceptInvite)", () => {
    const setup = (sellerStatus: string) => {
      prisma.customerLink.findUnique.mockResolvedValue({
        id: "link-1",
        tenantId: "tn-1",
        status: "INVITED",
        inviteToken: "tok",
        inviteExpiresAt: null,
        tenant: { name: "Acme Foods", slug: "acme-foods", status: sellerStatus },
      } as any);
      prisma.customerLink.findFirst.mockResolvedValue(null);
      prisma.customerLink.updateMany.mockResolvedValue({ count: 1 } as any);
    };

    it.each(["SUSPENDED", "CANCELLED"])(
      "%s seller: 403 SELLER_UNAVAILABLE and no link write (the invite stays)",
      async (status) => {
        setup(status);
        const err: any = await service.acceptInvite("tok", "buyer-1").catch((e) => e);
        expect(err).toBeInstanceOf(ForbiddenException);
        expect(err.getResponse()).toMatchObject({ code: "SELLER_UNAVAILABLE" });
        expect(prisma.customerLink.updateMany).not.toHaveBeenCalled();
      },
    );

    it("READ_ONLY seller + gate enforced: 403 SELLER_UNAVAILABLE and no link write", async () => {
      process.env.SELLER_READ_ONLY_BUYER_GATE = "enforced";
      setup("READ_ONLY");
      const err: any = await service.acceptInvite("tok", "buyer-1").catch((e) => e);
      expect(err).toBeInstanceOf(ForbiddenException);
      expect(err.getResponse()).toMatchObject({ code: "SELLER_UNAVAILABLE" });
      expect(prisma.customerLink.updateMany).not.toHaveBeenCalled();
    });

    it("READ_ONLY seller + gate dark (the explicit rollback): accepted, and one would-deny line is logged", async () => {
      process.env.SELLER_READ_ONLY_BUYER_GATE = "dark"; // the explicit rollback (default is enforced)
      setup("READ_ONLY");
      await expect(service.acceptInvite("tok", "buyer-1")).resolves.toMatchObject({
        tenantSlug: "acme-foods",
      });
      expect(prisma.customerLink.updateMany).toHaveBeenCalledTimes(1);
      expect(wouldDeny()).toHaveLength(1);
      expect(wouldDeny()[0]).toContain("seller=tn-1");
    });

    it.each(["ACTIVE", "TRIAL"])("%s seller: accepted as before", async (status) => {
      process.env.SELLER_READ_ONLY_BUYER_GATE = "enforced";
      setup(status);
      await service.acceptInvite("tok", "buyer-1");
      expect(prisma.customerLink.updateMany).toHaveBeenCalledTimes(1);
      expect(wouldDeny()).toHaveLength(0);
    });
  });

  describe("GET invites/:token/details (getInviteDetails, row 397)", () => {
    // The preview says it UP FRONT: the same rule, the same 403 SELLER_UNAVAILABLE, as the accept it leads to.
    const setup = (sellerStatus: string) => {
      prisma.customerLink.findUnique.mockResolvedValue({
        id: "link-1",
        tenantId: "tn-1",
        status: "INVITED",
        inviteToken: "tok",
        inviteExpiresAt: null,
        inviteMethod: "EMAIL",
        tenant: {
          id: "tn-1",
          name: "acme-legal-name-llc",
          slug: "acme-foods",
          status: sellerStatus,
        },
      } as any);
    };

    it.each(["SUSPENDED", "CANCELLED"])(
      "%s seller: the preview is 403 SELLER_UNAVAILABLE, not a valid-looking invite",
      async (status) => {
        setup(status);
        const err: any = await service.getInviteDetails("tok").catch((e) => e);
        expect(err).toBeInstanceOf(ForbiddenException);
        expect(err.getResponse()).toMatchObject({ code: "SELLER_UNAVAILABLE" });
      },
    );

    it("SA-973: the preview's 403 names the seller (businessName, else the tenant name), and nothing about its status", async () => {
      setup("SUSPENDED");
      prisma.tenantConfig.findFirst.mockResolvedValue({ businessName: "Acme Foods" } as any);
      let err: any = await service.getInviteDetails("tok").catch((e) => e);
      expect(err.getResponse()).toEqual({
        code: "SELLER_UNAVAILABLE",
        message: "This seller isn't taking online orders right now. Please check back soon.",
        sellerName: "Acme Foods",
      });
      prisma.tenantConfig.findFirst.mockResolvedValue(null);
      err = await service.getInviteDetails("tok").catch((e) => e);
      expect(err.getResponse().sellerName).toBe("acme-legal-name-llc"); // no business name: the tenant's own name
      prisma.tenantConfig.findFirst.mockResolvedValue({ businessName: "   " });
      err = await service.getInviteDetails("tok").catch((e) => e);
      expect(err.getResponse().sellerName).toBe("acme-legal-name-llc"); // blank is not a name
      expect(JSON.stringify(err.getResponse())).not.toMatch(/suspend|cancel|billing|read.?only/i);
    });

    it("the guarded accept refusal stays nameless", async () => {
      prisma.customerLink.findUnique.mockResolvedValue({
        id: "link-1",
        tenantId: "tn-1",
        status: "INVITED",
        inviteToken: "tok",
        inviteExpiresAt: null,
        tenant: { name: "Acme Foods", slug: "acme-foods", status: "SUSPENDED" },
      } as any);
      const err: any = await service.acceptInvite("tok", "buyer-1").catch((e) => e);
      expect(err.getResponse()).not.toHaveProperty("sellerName");
    });

    it("READ_ONLY seller + gate enforced: 403 SELLER_UNAVAILABLE", async () => {
      process.env.SELLER_READ_ONLY_BUYER_GATE = "enforced";
      setup("READ_ONLY");
      const err: any = await service.getInviteDetails("tok").catch((e) => e);
      expect(err).toBeInstanceOf(ForbiddenException);
      expect(err.getResponse()).toMatchObject({ code: "SELLER_UNAVAILABLE" });
    });

    it("READ_ONLY seller + gate dark (the explicit rollback): the preview is shown, one would-deny line is logged", async () => {
      process.env.SELLER_READ_ONLY_BUYER_GATE = "dark";
      setup("READ_ONLY");
      await expect(service.getInviteDetails("tok")).resolves.toMatchObject({
        sellerSlug: "acme-foods",
      });
      expect(wouldDeny()).toHaveLength(1);
    });

    it.each(["ACTIVE", "TRIAL"])("%s seller: the preview is shown as before", async (status) => {
      process.env.SELLER_READ_ONLY_BUYER_GATE = "enforced";
      setup(status);
      await expect(service.getInviteDetails("tok")).resolves.toMatchObject({
        sellerName: "Acme Foods",
        sellerSlug: "acme-foods",
      }); // businessName "Acme Foods" (the file's config mock), not the tenant's "acme-legal-name-llc"
      expect(wouldDeny()).toHaveLength(0);
    });
  });

  describe("POST sellers/request (requestSeller)", () => {
    const setup = (sellerStatus: string) => {
      prisma.buyerAccount.findUnique.mockResolvedValue({
        email: "buyer@example.com",
        name: "Buyer",
        emailVerified: true,
      } as any);
      prisma.tenant.findUnique.mockResolvedValue({
        id: "tn-1",
        slug: "acme-foods",
        name: "Acme Foods",
        status: sellerStatus,
      } as any);
      prisma.customer.findFirst.mockResolvedValue({
        id: "cust-1",
        businessName: "Retail Corner",
        email: "buyer@example.com",
        user: null,
      } as any);
      prisma.customerLink.findFirst.mockResolvedValue(null);
      prisma.customerLink.upsert.mockResolvedValue({ id: "link-1" } as any);
    };
    const dto = { sellerSlug: "acme-foods", emailAtSeller: "buyer@example.com" };

    it.each(["SUSPENDED", "CANCELLED"])("%s seller: refused and no link write", async (status) => {
      setup(status);
      await expect(service.requestSeller("buyer-1", dto)).rejects.toThrow(NotFoundException);
      expect(prisma.customerLink.upsert).not.toHaveBeenCalled();
      expect(prisma.customerLink.update).not.toHaveBeenCalled();
    });

    it("READ_ONLY seller + gate enforced: 403 SELLER_UNAVAILABLE and no link write", async () => {
      process.env.SELLER_READ_ONLY_BUYER_GATE = "enforced";
      setup("READ_ONLY");
      const err: any = await service.requestSeller("buyer-1", dto).catch((e) => e);
      expect(err).toBeInstanceOf(ForbiddenException);
      expect(err.getResponse()).toMatchObject({ code: "SELLER_UNAVAILABLE" });
      expect(prisma.customerLink.upsert).not.toHaveBeenCalled();
      expect(prisma.customerLink.update).not.toHaveBeenCalled();
    });

    it("READ_ONLY seller + gate dark (the explicit rollback): proceeds, and one would-deny line is logged", async () => {
      process.env.SELLER_READ_ONLY_BUYER_GATE = "dark"; // the explicit rollback (default is enforced)
      setup("READ_ONLY");
      await expect(service.requestSeller("buyer-1", dto)).resolves.toMatchObject({
        linkId: "link-1",
      });
      expect(prisma.customerLink.upsert).toHaveBeenCalledTimes(1);
      expect(wouldDeny()).toHaveLength(1);
    });

    it.each(["ACTIVE", "TRIAL"])("%s seller: proceeds as before", async (status) => {
      process.env.SELLER_READ_ONLY_BUYER_GATE = "enforced";
      setup(status);
      await expect(service.requestSeller("buyer-1", dto)).resolves.toMatchObject({
        linkId: "link-1",
      });
      expect(wouldDeny()).toHaveLength(0);
    });
  });

  describe("DELETE sellers/:sellerSlug (disconnectSelf) stays allowed whatever the seller's state", () => {
    it.each(["READ_ONLY", "SUSPENDED", "CANCELLED"])(
      "%s seller: the link is removed",
      async (s) => {
        process.env.SELLER_READ_ONLY_BUYER_GATE = "enforced";
        prisma.tenant.findUnique.mockResolvedValue({ id: "tn-1", slug: "acme", status: s } as any);
        prisma.customerLink.findFirst.mockResolvedValue({ id: "link-1", status: "ACTIVE" } as any);
        prisma.customerLink.updateMany.mockResolvedValue({ count: 1 } as any);
        await service.disconnectSelf("buyer-1", "acme");
        expect(prisma.customerLink.updateMany).toHaveBeenCalledWith(
          expect.objectContaining({
            where: expect.objectContaining({ id: "link-1", status: "ACTIVE" }),
            data: expect.objectContaining({ status: "DISCONNECTED" }),
          }),
        );
      },
    );
  });
});
