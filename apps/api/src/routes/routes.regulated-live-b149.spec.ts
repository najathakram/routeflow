/**
 * B149 / B186 (SA-1418, PR-1): the age/ID requirement a driver SEES on an open stop is the one the
 * server will ENFORCE at completion. It used to be stamped once at dispatch (applyStopRegulatedFlags),
 * so an order linked after dispatch, or a category flag switched mid-run, left the stop showing
 * "not regulated" while completeStop refused it (REGULATED_POD_REQUIRED on a screen with no field to
 * satisfy it). Every read of an open stop now goes through stopRegulatedRequirements.
 * Bootstrap copied from routes.pod-key-traversal-2542.spec.ts.
 */
import { Test, TestingModule } from "@nestjs/testing";
import { ConfigService } from "@nestjs/config";
import { RoutesService } from "./routes.service";
import { PrismaService } from "../prisma/prisma.service";
import { RouteFlowGateway } from "../gateways/routeflow.gateway";
import { NotificationsService } from "../notifications/notifications.service";
import { MessagingService } from "../messaging/messaging.service";
import { InvoicesService } from "../invoices/invoices.service";
import { StorageService } from "../storage/storage.service";
import { FeatureConfigService } from "../billing/feature-config.service";
import { createMockPrisma } from "../testing/prisma-mock";

jest.mock("../common/geocode.util", () => ({ geocodeAddress: jest.fn() }));
// Real sharp is exercised by compress.util.spec.ts; here it's mocked so POD
// unit tests need no real image fixtures.
jest.mock("../storage/compress.util", () => ({
  compressImage: jest.fn().mockResolvedValue({
    buffer: Buffer.from("compressed"),
    mimeType: "image/jpeg",
    ext: "jpg",
  }),
}));

const driverPayload = { sub: "user-drv", role: "DRIVER", tenantId: "t1" } as any;

describe("RoutesService — live regulated flags on open stops (B149 / B186, SA-1418)", () => {
  let service: RoutesService;
  let prisma: ReturnType<typeof createMockPrisma>;
  let gateway: jest.Mocked<
    Pick<
      RouteFlowGateway,
      "emitStopCompleted" | "emitOrderCreated" | "emitOrderStatusChanged" | "emitToDriver"
    >
  >;
  let notifications: jest.Mocked<Pick<NotificationsService, "sendToDriver">>;
  let messaging: { notify: jest.Mock; notifyEvent: jest.Mock };
  let invoicesService: {
    recordDeliveryPaymentInTx: jest.Mock;
    reconcileDeliveredOrdersInTx: jest.Mock;
    reverseRunAdvancesInTx: jest.Mock;
  };
  let storage: { upload: jest.Mock; presignedUrl: jest.Mock; delete: jest.Mock };

  beforeEach(async () => {
    prisma = createMockPrisma();

    invoicesService = {
      recordDeliveryPaymentInTx: jest
        .fn()
        .mockResolvedValue({ applied: 0, invoiceIds: [], paymentIds: [] }),
      reconcileDeliveredOrdersInTx: jest.fn().mockResolvedValue(undefined),
      reverseRunAdvancesInTx: jest.fn().mockResolvedValue(0),
    };

    gateway = {
      emitStopCompleted: jest.fn(),
      emitOrderCreated: jest.fn(),
      emitOrderStatusChanged: jest.fn(),
      emitToDriver: jest.fn(),
    };

    notifications = {
      sendToDriver: jest.fn().mockResolvedValue(undefined),
    };

    messaging = {
      notify: jest.fn().mockResolvedValue([]),
      notifyEvent: jest.fn().mockResolvedValue(undefined),
    };

    storage = {
      upload: jest.fn().mockImplementation((key: string) => Promise.resolve(key)),
      presignedUrl: jest.fn().mockImplementation((key: string) => Promise.resolve(`signed:${key}`)),
      delete: jest.fn().mockResolvedValue(undefined),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        RoutesService,
        { provide: PrismaService, useValue: prisma },
        { provide: RouteFlowGateway, useValue: gateway },
        { provide: NotificationsService, useValue: notifications },
        { provide: MessagingService, useValue: messaging },
        { provide: InvoicesService, useValue: invoicesService },
        { provide: ConfigService, useValue: { get: jest.fn().mockReturnValue("test-key") } },
        { provide: StorageService, useValue: storage },
        // Feature grants v2 brief C (PR-5): resolves "unset" so every existing test in this
        // file keeps exercising today's (every-kind-allowed) dispatch behavior unchanged.
        {
          provide: FeatureConfigService,
          useValue: { getEffectiveMode: jest.fn().mockResolvedValue("unset") },
        },
      ],
    }).compile();

    service = module.get<RoutesService>(RoutesService);
  });

  const T = "t1";
  const openStop = (over: Record<string, unknown> = {}) => ({
    id: "stop-1",
    routeRunId: "run-1",
    status: "PENDING",
    signatureUrl: null,
    podPhotoUrls: [],
    driverNote: null,
    completedAt: null,
    ageCheckRequired: false,
    ageVerified: false,
    identityCheckRequired: false,
    identityVerified: false,
    identityType: null,
    ...over,
  });
  const asAssignedDriver = () => {
    (prisma.getTenantId as jest.Mock).mockReturnValue(T);
    prisma.routeRun.findFirst.mockResolvedValue({ driverId: "drv-1" });
    prisma.driver.findFirst.mockResolvedValue({ id: "drv-1" });
  };

  describe("REG-B186 getStopPod reads the live requirement of an OPEN stop", () => {
    it("REG-B186: an order linked after dispatch makes the stop regulated (stored pair is false)", async () => {
      asAssignedDriver();
      prisma.routeRunStop.findFirst.mockResolvedValue(openStop());
      prisma.trackedCategory.findMany.mockResolvedValue([
        { id: "cat-age", requiresAgeCheck: true, requiresIdCheck: false },
      ]);
      prisma.orderItem.findMany.mockResolvedValue([
        {
          id: "oi-1",
          trackedCategoryId: "cat-age",
          product: null,
          order: { routeRunStopId: "stop-1" },
        },
      ]);

      const pod = await (service as any).getStopPod("run-1", "stop-1", driverPayload);

      expect(pod.ageCheckRequired).toBe(true);
      expect(pod.identityCheckRequired).toBe(false);
    });

    it("REG-B186: a category switched OFF mid-run clears a stale stored requirement", async () => {
      asAssignedDriver();
      prisma.routeRunStop.findFirst.mockResolvedValue(
        openStop({ status: "IN_PROGRESS", ageCheckRequired: true, identityCheckRequired: true }),
      );
      prisma.trackedCategory.findMany.mockResolvedValue([]);

      const pod = await (service as any).getStopPod("run-1", "stop-1", driverPayload);

      expect(pod.ageCheckRequired).toBe(false);
      expect(pod.identityCheckRequired).toBe(false);
    });

    it("REG-B149: a tenant with no gated category costs ONE category query and no item query", async () => {
      asAssignedDriver();
      prisma.routeRunStop.findFirst.mockResolvedValue(openStop());
      prisma.trackedCategory.findMany.mockResolvedValue([]);

      await (service as any).getStopPod("run-1", "stop-1", driverPayload);

      expect(prisma.trackedCategory.findMany).toHaveBeenCalledTimes(1);
      expect(prisma.orderItem.findMany).not.toHaveBeenCalled();
    });

    it("pin: a COMPLETED stop keeps the pair recorded at completion and is never re-derived", async () => {
      asAssignedDriver();
      prisma.routeRunStop.findFirst.mockResolvedValue(
        openStop({ status: "COMPLETED", ageCheckRequired: true, identityCheckRequired: false }),
      );

      const pod = await (service as any).getStopPod("run-1", "stop-1", driverPayload);

      expect(pod.ageCheckRequired).toBe(true);
      expect(pod.identityCheckRequired).toBe(false);
      expect(prisma.trackedCategory.findMany).not.toHaveBeenCalled();
    });
  });
});
