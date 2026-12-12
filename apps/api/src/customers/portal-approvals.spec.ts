import { Test, TestingModule } from "@nestjs/testing";
import { CommissionEngineService } from "../sales-agents/commission-engine.service";
import { BadRequestException, ConflictException, NotFoundException } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { CustomersService } from "./customers.service";
import { PrismaService } from "../prisma/prisma.service";
import { StorageService } from "../storage/storage.service";
import { MeterService } from "../billing/meter.service";
import { PlanCatalogService } from "../billing/plan-catalog.service";
import { EntitlementAuthority } from "../billing/entitlement-authority.service";
import { createMockPrisma } from "../testing/prisma-mock";
import { RegulatedLedgerService } from "../regulated/regulated-ledger.service";
import { EmailService } from "../email/email.service";

// Buyer-connect approval flow, WP2: decline endpoint + richer pending payloads.
// Covers `declineBuyerRequest`, the 409-on-non-pending tightening of
// `approveBuyerRequest`, and the enriched shapes returned by
// `listPendingPortalApprovals` / `getPortalStatus`.

const TENANT_ID = "tenant-1";
const CUSTOMER_ID = "cust-1";

const PENDING_LINK = {
  id: "link-1",
  customerId: CUSTOMER_ID,
  tenantId: TENANT_ID,
  buyerAccountId: "buyer-1",
  status: "PENDING_SELLER_APPROVAL" as const,
  inviteToken: null,
  inviteExpiresAt: null,
  inviteMethod: null,
  linkedAt: null,
  disconnectedAt: null,
  disconnectedBy: null,
  createdAt: new Date("2026-08-01T00:00:00.000Z"),
  updatedAt: new Date("2026-08-02T00:00:00.000Z"),
};

const ACTIVE_LINK = {
  ...PENDING_LINK,
  status: "ACTIVE" as const,
  linkedAt: new Date("2026-08-03T00:00:00.000Z"),
};

describe("Portal approvals — decline endpoint + richer pending payloads", () => {
  let service: CustomersService;
  let prisma: ReturnType<typeof createMockPrisma>;

  beforeEach(async () => {
    prisma = createMockPrisma();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        {
          provide: CommissionEngineService,
          useValue: {
            syncInvoiceCommissionSafe: jest.fn(),
            syncOrderInvoices: jest.fn(),
            syncInvoiceCommission: jest.fn(),
          },
        },
        CustomersService,
        // B65-class invariant: CustomersService now reverses a destroyed
        // invoice's regulated-ledger entries, so the collaborator must be provided.
        {
          provide: RegulatedLedgerService,
          useValue: {
            reverseInvoiceEntries: jest.fn().mockResolvedValue(undefined),
            settleRegulatedLedger: jest.fn().mockResolvedValue({ written: 0, amendedPeriod: null }),
          },
        },
        {
          provide: EmailService,
          useValue: { send: jest.fn().mockResolvedValue({ delivered: true, transport: "resend" }) },
        },
        { provide: PrismaService, useValue: prisma },
        { provide: ConfigService, useValue: { get: jest.fn().mockReturnValue(null) } },
        {
          provide: StorageService,
          useValue: {
            upload: jest.fn().mockResolvedValue("mock-key"),
            delete: jest.fn().mockResolvedValue(undefined),
            presignedUrl: jest.fn().mockResolvedValue("https://mock-url"),
          },
        },
        // Customer soft-cap collaborators — unused by the approval tests, but
        // CustomersService now depends on them.
        { provide: MeterService, useValue: { read: jest.fn() } },
        { provide: PlanCatalogService, useValue: { getPublishedVersion: jest.fn() } },
        {
          provide: EntitlementAuthority,
          useValue: { can: jest.fn().mockResolvedValue(false) },
        },
      ],
    }).compile();

    service = module.get<CustomersService>(CustomersService);
  });

  // ─── declineBuyerRequest ────────────────────────────────────────────────

  describe("declineBuyerRequest", () => {
    it("a pending row the seller severed goes back to disconnected and is kept", async () => {
      prisma.customerLink.findFirst.mockResolvedValue({
        ...PENDING_LINK,
        disconnectedBy: "SELLER",
      } as any);
      prisma.customerLink.updateMany.mockResolvedValue({ count: 1 } as any);
      const result = await service.declineBuyerRequest(CUSTOMER_ID, TENANT_ID);
      expect(result).toEqual({ declined: true });
      expect(prisma.customerLink.deleteMany).not.toHaveBeenCalled();
      expect(prisma.customerLink.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ status: "DISCONNECTED", buyerAccountId: null }),
        }),
      );
    });

    it("409s when the link changed after it was read", async () => {
      prisma.customerLink.findFirst.mockResolvedValue(PENDING_LINK);
      prisma.customerLink.deleteMany.mockResolvedValue({ count: 0 } as any);

      await expect(service.declineBuyerRequest(CUSTOMER_ID, TENANT_ID)).rejects.toThrow(
        ConflictException,
      );
    });

    it("404s when no link exists for the customer", async () => {
      prisma.customerLink.findFirst.mockResolvedValue(null);

      await expect(service.declineBuyerRequest(CUSTOMER_ID, TENANT_ID)).rejects.toThrow(
        NotFoundException,
      );
      expect(prisma.customerLink.delete).not.toHaveBeenCalled();
    });

    it("409s when the link exists but is not PENDING_SELLER_APPROVAL", async () => {
      prisma.customerLink.findFirst.mockResolvedValue(ACTIVE_LINK);

      await expect(service.declineBuyerRequest(CUSTOMER_ID, TENANT_ID)).rejects.toThrow(
        ConflictException,
      );
      expect(prisma.customerLink.delete).not.toHaveBeenCalled();
    });

    it("deletes the row and returns { declined: true } for a PENDING link", async () => {
      prisma.customerLink.findFirst.mockResolvedValue(PENDING_LINK);
      prisma.customerLink.deleteMany.mockResolvedValue({ count: 1 } as any);

      const result = await service.declineBuyerRequest(CUSTOMER_ID, TENANT_ID);

      expect(prisma.customerLink.deleteMany).toHaveBeenCalledWith({
        where: expect.objectContaining({ id: PENDING_LINK.id, status: "PENDING_SELLER_APPROVAL" }),
      });
      // customerId is unique on CustomerLink — the row must be gone, not merely
      // status-flipped, so a future legitimate invite/request can reuse the slot.
      expect(prisma.customerLink.update).not.toHaveBeenCalled();
      expect(result).toEqual({ declined: true });
    });

    it("reverts to INVITED instead of deleting when the row still holds a live invite token", async () => {
      // A request against an INVITED link keeps inviteToken/inviteExpiresAt so the true
      // invitee's emailed link keeps working — declining the requester must not destroy it.
      prisma.customerLink.findFirst.mockResolvedValue({
        ...PENDING_LINK,
        inviteToken: "secret-token",
        inviteExpiresAt: new Date("2099-01-01T00:00:00.000Z"),
      });
      prisma.customerLink.updateMany.mockResolvedValue({ count: 1 } as any);

      const result = await service.declineBuyerRequest(CUSTOMER_ID, TENANT_ID);

      expect(prisma.customerLink.deleteMany).not.toHaveBeenCalled();
      expect(prisma.customerLink.updateMany).toHaveBeenCalledWith({
        where: expect.objectContaining({ id: PENDING_LINK.id }),
        data: { status: "INVITED", buyerAccountId: null },
      });
      expect(result).toEqual({ declined: true });
    });

    it("deletes the row when its invite token has already expired", async () => {
      prisma.customerLink.findFirst.mockResolvedValue({
        ...PENDING_LINK,
        inviteToken: "stale-token",
        inviteExpiresAt: new Date("2020-01-01T00:00:00.000Z"),
      });

      prisma.customerLink.deleteMany.mockResolvedValue({ count: 1 } as any);

      await service.declineBuyerRequest(CUSTOMER_ID, TENANT_ID);

      expect(prisma.customerLink.deleteMany).toHaveBeenCalledWith({
        where: expect.objectContaining({ id: PENDING_LINK.id }),
      });
      expect(prisma.customerLink.updateMany).not.toHaveBeenCalled();
    });
  });

  // ─── approveBuyerRequest ────────────────────────────────────────────────

  describe("approveBuyerRequest", () => {
    it("404s when no link exists for the customer", async () => {
      prisma.customerLink.findFirst.mockResolvedValue(null);

      await expect(service.approveBuyerRequest(CUSTOMER_ID, TENANT_ID)).rejects.toThrow(
        NotFoundException,
      );
      expect(prisma.customerLink.update).not.toHaveBeenCalled();
    });

    it("409s when the link exists but is not PENDING_SELLER_APPROVAL", async () => {
      prisma.customerLink.findFirst.mockResolvedValue(ACTIVE_LINK);

      await expect(service.approveBuyerRequest(CUSTOMER_ID, TENANT_ID)).rejects.toThrow(
        ConflictException,
      );
      expect(prisma.customerLink.update).not.toHaveBeenCalled();
    });

    it("refuses a pending link whose customer is the walk-in customer and writes nothing", async () => {
      prisma.customerLink.findFirst.mockResolvedValue({
        ...PENDING_LINK,
        customer: { id: CUSTOMER_ID, isWalkIn: true },
      } as any);

      const e: any = await service.approveBuyerRequest(CUSTOMER_ID, TENANT_ID).then(
        () => null,
        (err) => err,
      );

      expect(e).toBeInstanceOf(BadRequestException);
      expect(e.getResponse()).toMatchObject({ code: "WALK_IN_PROTECTED" });
      expect(prisma.customerLink.update).not.toHaveBeenCalled();
    });

    it("flips a PENDING link to ACTIVE with linkedAt set, consuming any inherited invite token", async () => {
      prisma.customerLink.findFirst.mockResolvedValue(PENDING_LINK);
      prisma.customerLink.updateMany.mockResolvedValue({ count: 1 } as any);

      const result = await service.approveBuyerRequest(CUSTOMER_ID, TENANT_ID);

      expect(prisma.customerLink.updateMany).toHaveBeenCalledWith({
        where: expect.objectContaining({ id: PENDING_LINK.id, status: "PENDING_SELLER_APPROVAL" }),
        data: {
          status: "ACTIVE",
          linkedAt: expect.any(Date),
          inviteToken: null,
          inviteExpiresAt: null,
          disconnectedBy: null,
          disconnectedAt: null,
        },
      });
      expect(result).toEqual({ message: "Buyer connection approved" });
    });

    it("409s when the link changed after it was read", async () => {
      prisma.customerLink.findFirst.mockResolvedValue(PENDING_LINK);
      prisma.customerLink.updateMany.mockResolvedValue({ count: 0 } as any);

      await expect(service.approveBuyerRequest(CUSTOMER_ID, TENANT_ID)).rejects.toThrow(
        ConflictException,
      );
    });
  });

  // ─── listPendingPortalApprovals ─────────────────────────────────────────

  describe("listPendingPortalApprovals", () => {
    it("enriches each row with the requesting buyer's identity", async () => {
      const row = {
        ...PENDING_LINK,
        customer: {
          id: CUSTOMER_ID,
          businessName: "Acme Corp",
          contactName: "Jane Buyer",
          email: "seller-facing@acme.test",
        },
        buyerAccount: {
          id: "buyer-1",
          email: "jane@buyer.test",
          name: "Jane Buyer",
        },
      };
      prisma.customerLink.findMany.mockResolvedValue([row]);

      const result = await service.listPendingPortalApprovals(TENANT_ID);

      expect(prisma.customerLink.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { tenantId: TENANT_ID, status: "PENDING_SELLER_APPROVAL" },
        }),
      );
      expect(result).toHaveLength(1);
      expect(result[0]).toMatchObject({
        customerId: CUSTOMER_ID,
        customerName: "Acme Corp",
        buyerName: "Jane Buyer",
        buyerEmail: "jane@buyer.test",
        requestedAt: PENDING_LINK.updatedAt,
      });
    });

    it("falls back to contactName then a placeholder when businessName is missing", async () => {
      const rowNoBusinessName = {
        ...PENDING_LINK,
        customer: { id: CUSTOMER_ID, businessName: null, contactName: "Jane Buyer", email: null },
        buyerAccount: { id: "buyer-1", email: "jane@buyer.test", name: null },
      };
      prisma.customerLink.findMany.mockResolvedValue([rowNoBusinessName]);

      const [result] = await service.listPendingPortalApprovals(TENANT_ID);

      expect(result.customerName).toBe("Jane Buyer");
      expect(result.buyerName).toBeNull();
    });
  });

  // ─── getPortalStatus — buyer identity on the pending card ──────────────

  describe("getPortalStatus (pending buyer identity)", () => {
    it("surfaces buyerName/buyerEmail while PENDING_SELLER_APPROVAL", async () => {
      prisma.customerLink.findFirst.mockResolvedValue({
        ...PENDING_LINK,
        buyerAccount: { id: "buyer-1", email: "jane@buyer.test", name: "Jane Buyer" },
      });

      const result = await service.getPortalStatus(CUSTOMER_ID, TENANT_ID);

      expect(result.status).toBe("PENDING_SELLER_APPROVAL");
      expect(result.buyerName).toBe("Jane Buyer");
      expect(result.buyerEmail).toBe("jane@buyer.test");
    });

    it("leaves buyerName/buyerEmail null outside the pending state", async () => {
      prisma.customerLink.findFirst.mockResolvedValue({
        ...ACTIVE_LINK,
        buyerAccount: { id: "buyer-1", email: "jane@buyer.test", name: "Jane Buyer" },
      });

      const result = await service.getPortalStatus(CUSTOMER_ID, TENANT_ID);

      expect(result.status).toBe("ACTIVE");
      expect(result.buyerName).toBeNull();
      expect(result.buyerEmail).toBeNull();
      // ACTIVE keeps its existing full buyerAccount object — additive, not replaced.
      expect(result.buyerAccount).toEqual({
        id: "buyer-1",
        email: "jane@buyer.test",
        name: "Jane Buyer",
      });
    });
  });
});
