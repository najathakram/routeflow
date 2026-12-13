import { Test } from "@nestjs/testing";
import { ConflictException, UnauthorizedException } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { BuyerService } from "./buyer.service";
import { PrismaService } from "../prisma/prisma.service";
import { EmailService } from "../email/email.service";
import { RouteFlowGateway } from "../gateways/routeflow.gateway";
import { createMockPrisma } from "../testing/prisma-mock";

// The seller's decision on a portal link is kept: a link the seller severed is reviewed again.

type Row = Record<string, any> | null;

describe("BuyerService: the seller's decision on a portal link is kept", () => {
  let service: BuyerService;
  let prisma: ReturnType<typeof createMockPrisma>;
  let gateway: { emitBuyerAutoLinked: jest.Mock; emitBuyerConnectRequest: jest.Mock };
  let row: Row;
  const dto = { sellerSlug: "acme-foods", emailAtSeller: "buyer@example.com" };

  const seed = (status: string, disconnectedBy: string | null) => {
    row = {
      id: "link-1",
      customerId: "cust-1",
      tenantId: "tenant-1",
      buyerAccountId: status === "INVITED" ? null : "buyer-1",
      status,
      inviteToken: null,
      inviteExpiresAt: null,
      disconnectedBy,
    };
  };

  beforeEach(async () => {
    prisma = createMockPrisma();
    gateway = { emitBuyerAutoLinked: jest.fn(), emitBuyerConnectRequest: jest.fn() };
    row = null;
    prisma.tenant.findUnique.mockResolvedValue({
      id: "tenant-1",
      slug: "acme-foods",
      name: "Acme Foods",
      status: "ACTIVE",
    } as any);
    prisma.tenantConfig.findFirst.mockResolvedValue({ businessName: "Acme Foods" } as any);
    prisma.user.findMany.mockResolvedValue([] as any);
    prisma.buyerAccount.findUnique.mockResolvedValue({
      email: "buyer@example.com",
      name: "Buyer One",
      emailVerified: true,
    } as any);
    prisma.customer.findFirst.mockResolvedValue({
      id: "cust-1",
      businessName: "Retail Corner",
      email: "buyer@example.com",
      user: null,
    } as any);
    prisma.customerLink.findFirst.mockImplementation((async () =>
      row ? { ...row } : null) as any);
    prisma.customerLink.update.mockImplementation((async ({ data }: any) => {
      row = { ...row, ...data };
      return row;
    }) as any);
    prisma.customerLink.updateMany.mockImplementation((async ({ where, data }: any) => {
      const hit =
        row !== null &&
        ["id", "status", "disconnectedBy", "buyerAccountId"].every(
          (k) => where[k] === undefined || row![k] === where[k],
        );
      if (hit) row = { ...row, ...data };
      return { count: hit ? 1 : 0 };
    }) as any);
    prisma.customerLink.upsert.mockImplementation((async ({ create, update }: any) => {
      row = row ? { ...row, ...update } : { id: "link-1", ...create };
      return row;
    }) as any);

    const mod = await Test.createTestingModule({
      providers: [
        BuyerService,
        { provide: PrismaService, useValue: prisma },
        { provide: EmailService, useValue: { send: jest.fn().mockResolvedValue({}) } },
        { provide: ConfigService, useValue: { get: jest.fn() } },
        { provide: RouteFlowGateway, useValue: gateway },
      ],
    }).compile();
    service = mod.get(BuyerService);
  });

  it("severed by the seller + proven email -> pending, never active, no auto-linked event", async () => {
    seed("DISCONNECTED", "SELLER");
    const res: any = await service.requestSeller("buyer-1", dto);
    expect(row!.status).toBe("PENDING_SELLER_APPROVAL");
    expect(res.pending).toBe(true);
    expect(res.needsEmailVerification).toBeUndefined();
    expect(gateway.emitBuyerAutoLinked).not.toHaveBeenCalled();
    expect(gateway.emitBuyerConnectRequest).toHaveBeenCalledTimes(1);
  });

  it("the same request twice stays pending and does not notify again", async () => {
    seed("DISCONNECTED", "SELLER");
    await service.requestSeller("buyer-1", dto);
    const again: any = await service.requestSeller("buyer-1", dto);
    expect(again.pending).toBe(true);
    expect(row!.status).toBe("PENDING_SELLER_APPROVAL");
    expect(gateway.emitBuyerAutoLinked).not.toHaveBeenCalled();
    expect(gateway.emitBuyerConnectRequest).toHaveBeenCalledTimes(1);
  });

  it("request, buyer leaves, request: never active", async () => {
    seed("DISCONNECTED", "SELLER");
    await service.requestSeller("buyer-1", dto);
    await service.disconnectSelf("buyer-1", "acme-foods");
    expect(row).toMatchObject({ status: "DISCONNECTED", disconnectedBy: "SELLER" });
    await service.requestSeller("buyer-1", dto);
    expect(row!.status).toBe("PENDING_SELLER_APPROVAL");
    expect(gateway.emitBuyerAutoLinked).not.toHaveBeenCalled();
  });

  it("request, declined (back to severed), request: never active", async () => {
    seed("DISCONNECTED", "SELLER");
    await service.requestSeller("buyer-1", dto);
    row = { ...row, status: "DISCONNECTED", buyerAccountId: null }; // what a decline writes
    await service.requestSeller("buyer-1", dto);
    expect(row!.status).toBe("PENDING_SELLER_APPROVAL");
    expect(gateway.emitBuyerAutoLinked).not.toHaveBeenCalled();
  });

  it("severed by the buyer + proven email -> active", async () => {
    seed("DISCONNECTED", "BUYER");
    await service.requestSeller("buyer-1", dto);
    expect(row!.status).toBe("ACTIVE");
    expect(gateway.emitBuyerAutoLinked).toHaveBeenCalledTimes(1);
  });

  it("invited + proven email -> active", async () => {
    seed("INVITED", "SELLER");
    await service.requestSeller("buyer-1", dto);
    expect(row!.status).toBe("ACTIVE");
  });

  it("approve clears the marker, so a later self-disconnect reconnects at once", async () => {
    seed("DISCONNECTED", "SELLER");
    await service.requestSeller("buyer-1", dto);
    prisma.customerLink.findFirst.mockImplementationOnce((async () => ({ ...row })) as any);
    await service.approveBuyerRequest("cust-1", "tenant-1");
    expect(row).toMatchObject({ status: "ACTIVE", disconnectedBy: null, disconnectedAt: null });
    await service.disconnectSelf("buyer-1", "acme-foods");
    expect(row!.disconnectedBy).toBe("BUYER");
    await service.requestSeller("buyer-1", dto);
    expect(row!.status).toBe("ACTIVE");
  });

  it("an active link with an old marker: leaving writes the buyer, and the next request connects", async () => {
    seed("ACTIVE", "SELLER");
    await service.disconnectSelf("buyer-1", "acme-foods");
    expect(row!.disconnectedBy).toBe("BUYER");
    await service.requestSeller("buyer-1", dto);
    expect(row!.status).toBe("ACTIVE");
  });

  it("a deleted account is refused", async () => {
    prisma.buyerAccount.findUnique.mockResolvedValue({
      email: "buyer@example.com",
      name: "Buyer One",
      emailVerified: true,
      status: "DELETED",
    } as any);
    await expect(service.requestSeller("buyer-1", dto)).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    expect(prisma.customerLink.upsert).not.toHaveBeenCalled();
  });

  it("each status change is conditional on the state it read: leaving re-reads after a lost write", async () => {
    seed("ACTIVE", null);
    const real = prisma.customerLink.updateMany.getMockImplementation()!;
    prisma.customerLink.updateMany.mockImplementationOnce((async () => {
      row = { ...row, status: "DISCONNECTED", disconnectedBy: "SELLER" };
      return { count: 0 };
    }) as any);
    prisma.customerLink.updateMany.mockImplementation(real);
    const res = await service.disconnectSelf("buyer-1", "acme-foods");
    expect(res.message).toBe("Not connected to this seller");
    expect(row).toMatchObject({ status: "DISCONNECTED", disconnectedBy: "SELLER" });
  });

  it("approve answers 409 when the link changed after it was read, and clears nothing", async () => {
    seed("PENDING_SELLER_APPROVAL", "SELLER");
    prisma.customerLink.findFirst.mockImplementationOnce((async () => {
      const read = { ...row };
      row = { ...row, status: "DISCONNECTED" };
      return read;
    }) as any);
    await expect(service.approveBuyerRequest("cust-1", "tenant-1")).rejects.toBeInstanceOf(
      ConflictException,
    );
    expect(row).toMatchObject({ status: "DISCONNECTED", disconnectedBy: "SELLER" });
  });

  it("approve answers 409 when the link now belongs to another buyer", async () => {
    seed("PENDING_SELLER_APPROVAL", "SELLER");
    prisma.customerLink.findFirst.mockImplementationOnce((async () => {
      const read = { ...row };
      row = { ...row, buyerAccountId: "buyer-2" };
      return read;
    }) as any);
    await expect(service.approveBuyerRequest("cust-1", "tenant-1")).rejects.toBeInstanceOf(
      ConflictException,
    );
    expect(row).toMatchObject({ status: "PENDING_SELLER_APPROVAL", buyerAccountId: "buyer-2" });
  });

  it("an auto-connect whose write is lost twice answers 409 and emits nothing", async () => {
    seed("DISCONNECTED", "BUYER");
    prisma.customerLink.updateMany.mockResolvedValue({ count: 0 } as any);
    await expect(service.requestSeller("buyer-1", dto)).rejects.toBeInstanceOf(ConflictException);
    expect(gateway.emitBuyerAutoLinked).not.toHaveBeenCalled();
  });
});
