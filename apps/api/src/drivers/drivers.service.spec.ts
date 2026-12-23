import { Test, TestingModule } from "@nestjs/testing";
import { NotFoundException, ForbiddenException, BadRequestException } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { UserRole } from "@prisma/client";
import { DriversService } from "./drivers.service";
import { PrismaService } from "../prisma/prisma.service";
import { createMockPrisma } from "../testing/prisma-mock";

const MOCK_DRIVER = {
  id: "drv-1",
  userId: "user-drv",
  contactName: "Jane Smith",
  phone: "555-0200",
  status: "ACTIVE" as const,
  vehicleMake: "Toyota",
  vehicleModel: "HiAce",
  vehicleColour: "White",
  vehiclePlate: "ABC-123",
  createdAt: new Date(),
  updatedAt: new Date(),
};

const operatorPayload = {
  sub: "user-op",
  username: "operator",
  role: "OPERATOR" as const,
  status: "ACTIVE" as const,
  forcePasswordChange: false,
};

const driverPayload = {
  sub: "user-drv",
  username: "driver1",
  role: "DRIVER" as const,
  status: "ACTIVE" as const,
  forcePasswordChange: false,
};

describe("DriversService", () => {
  let service: DriversService;
  let prisma: ReturnType<typeof createMockPrisma>;

  let configGet: jest.Mock;
  const originalFetch = global.fetch;

  beforeEach(async () => {
    prisma = createMockPrisma();
    // Defaults to "no key configured" so geocoding is a no-op for every pre-existing
    // test — narrow it per-test to exercise the geocode-on-update paths below.
    configGet = jest.fn().mockReturnValue(null);

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        DriversService,
        { provide: PrismaService, useValue: prisma },
        { provide: ConfigService, useValue: { get: configGet } },
      ],
    }).compile();

    service = module.get<DriversService>(DriversService);
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  // ─── findAll ──────────────────────────────────────────────────────────────

  describe("findAll", () => {
    it("should return paginated drivers", async () => {
      prisma.driver.findMany.mockResolvedValue([MOCK_DRIVER]);
      prisma.driver.count.mockResolvedValue(1);

      const result = await service.findAll({ page: 1, limit: 20 });

      expect(result.data).toHaveLength(1);
      expect(result.meta.total).toBe(1);
    });

    it("should filter by status", async () => {
      prisma.driver.findMany.mockResolvedValue([]);
      prisma.driver.count.mockResolvedValue(0);

      await service.findAll({ status: "ACTIVE" as any, page: 1, limit: 20 });

      expect(prisma.driver.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ status: "ACTIVE" }),
        }),
      );
    });

    it("should search by contactName, username, and phone", async () => {
      prisma.driver.findMany.mockResolvedValue([]);
      prisma.driver.count.mockResolvedValue(0);

      await service.findAll({ search: "jane", page: 1, limit: 20 });

      expect(prisma.driver.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            OR: expect.arrayContaining([{ contactName: expect.any(Object) }]),
          }),
        }),
      );
    });
  });

  // ─── findOne ──────────────────────────────────────────────────────────────

  describe("findOne", () => {
    it("should return driver for operators", async () => {
      prisma.driver.findUnique.mockResolvedValue(MOCK_DRIVER);
      const result = await service.findOne("drv-1", operatorPayload);
      expect(result).toEqual(MOCK_DRIVER);
    });

    it("should return driver when authenticated driver matches", async () => {
      prisma.driver.findUnique.mockResolvedValue(MOCK_DRIVER);
      const result = await service.findOne("drv-1", driverPayload);
      expect(result).toEqual(MOCK_DRIVER);
    });

    it("should throw ForbiddenException when a different driver tries to access", async () => {
      prisma.driver.findUnique.mockResolvedValue(MOCK_DRIVER);

      const otherDriver = { ...driverPayload, sub: "user-other" };
      await expect(service.findOne("drv-1", otherDriver)).rejects.toThrow(ForbiddenException);
    });

    it("should throw NotFoundException when driver does not exist", async () => {
      prisma.driver.findUnique.mockResolvedValue(null);
      await expect(service.findOne("nonexistent", operatorPayload)).rejects.toThrow(
        NotFoundException,
      );
    });
  });

  // ─── changeStatus ─────────────────────────────────────────────────────────

  it("W-2918b create: stores the address in small letters, and checks that same spelling", async () => {
    prisma.user.findFirst.mockResolvedValue(null);
    prisma.user.create.mockResolvedValue({ id: "u-1" } as any);
    prisma.driver.upsert?.mockResolvedValue({ id: "d-1" } as any);
    await service.create({ email: "Dana@Acme.example", username: "dana" } as any);
    expect(prisma.user.create.mock.calls[0][0].data.email).toBe("dana@acme.example");
    const checks = prisma.user.findFirst.mock.calls.map((c: any) => c[0].where);
    expect(checks).toContainEqual({ email: "dana@acme.example" });
  });

  describe("changeStatus", () => {
    it("should update driver status", async () => {
      prisma.driver.findUnique.mockResolvedValue(MOCK_DRIVER);
      prisma.driver.update.mockResolvedValue({});

      const result = await service.changeStatus(
        "drv-1",
        { status: "INACTIVE" as any },
        UserRole.OPERATOR,
      );

      expect(result).toEqual({ success: true });
      expect(prisma.driver.update).toHaveBeenCalledWith({
        where: { id: "drv-1" },
        data: { status: "INACTIVE" },
      });
    });

    it("should throw NotFoundException for non-existent driver", async () => {
      prisma.driver.findUnique.mockResolvedValue(null);
      await expect(
        service.changeStatus("nonexistent", { status: "INACTIVE" as any }, UserRole.OPERATOR),
      ).rejects.toThrow(NotFoundException);
    });
  });

  // ─── findMetrics ──────────────────────────────────────────────────────────

  describe("findMetrics", () => {
    it("should return completed and total runs", async () => {
      prisma.driver.findUnique.mockResolvedValue(MOCK_DRIVER);
      prisma.routeRun.count
        .mockResolvedValueOnce(5) // completed
        .mockResolvedValueOnce(10); // total

      const result = await service.findMetrics("drv-1");

      expect(result).toEqual({ completedRuns: 5, totalRuns: 10 });
    });
  });

  // ─── update: home base geocoding ───────────────────────────────────────────

  describe("update", () => {
    it("composes homeAddress and writes coords when the geocoder succeeds", async () => {
      prisma.driver.findUnique.mockResolvedValue(MOCK_DRIVER);
      prisma.driver.update.mockResolvedValue(MOCK_DRIVER);
      configGet.mockImplementation((key: string) =>
        key === "googleMaps.apiKey" ? "test-key" : null,
      );
      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          results: [{ geometry: { location: { lat: 40.7128, lng: -74.006 } } }],
        }),
      }) as any;

      await service.update(
        "drv-1",
        {
          homeLine1: "123 Main St",
          homeCity: "Springfield",
          homeState: "IL",
          homeZip: "62701",
        },
        UserRole.OPERATOR,
      );

      expect(prisma.driver.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: "drv-1" },
          data: expect.objectContaining({
            homeAddress: "123 Main St, Springfield, IL, 62701",
            homeLat: 40.7128,
            homeLng: -74.006,
          }),
        }),
      );
    });

    it("writes null coords without throwing when the geocoder fails", async () => {
      prisma.driver.findUnique.mockResolvedValue(MOCK_DRIVER);
      prisma.driver.update.mockResolvedValue(MOCK_DRIVER);
      configGet.mockImplementation((key: string) =>
        key === "googleMaps.apiKey" ? "test-key" : null,
      );
      global.fetch = jest.fn().mockRejectedValue(new Error("network down")) as any;

      await expect(
        service.update(
          "drv-1",
          {
            homeLine1: "123 Main St",
            homeCity: "Springfield",
            homeState: "IL",
            homeZip: "62701",
          },
          UserRole.OPERATOR,
        ),
      ).resolves.toEqual(MOCK_DRIVER);

      expect(prisma.driver.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            homeAddress: "123 Main St, Springfield, IL, 62701",
            homeLat: null,
            homeLng: null,
          }),
        }),
      );
    });

    it("never calls geocodeAddress when the update carries no home fields", async () => {
      prisma.driver.findUnique.mockResolvedValue(MOCK_DRIVER);
      prisma.driver.update.mockResolvedValue(MOCK_DRIVER);
      configGet.mockImplementation((key: string) =>
        key === "googleMaps.apiKey" ? "test-key" : null,
      );
      global.fetch = jest.fn();

      await service.update("drv-1", { contactName: "New Name" }, UserRole.OPERATOR);

      expect(global.fetch).not.toHaveBeenCalled();
      expect(prisma.driver.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: { contactName: "New Name" },
        }),
      );
      const data = prisma.driver.update.mock.calls[0][0].data;
      expect(data).not.toHaveProperty("homeAddress");
      expect(data).not.toHaveProperty("homeLat");
      expect(data).not.toHaveProperty("homeLng");
    });
  });

  // ─── recordLocation ───────────────────────────────────────────────────────

  describe("recordLocation", () => {
    // A stationary/indoor ping: the mobile tracker maps the platform's -1 sentinels
    // to null before POSTing (B185), so heading/speedKph arrive absent-but-present.
    const baseDto = {
      lat: 34.05,
      lng: -118.24,
      recordedAt: "2026-09-04T00:00:00.000Z",
      heading: null,
      speedKph: null,
    } as any;

    beforeEach(() => {
      prisma.driver.findFirst.mockResolvedValue({ id: "driver-1", tenantId: "tenant-1" } as any);
      prisma.driverLocation.create.mockResolvedValue({} as any);
    });

    it("persists accuracy on the created DriverLocation row when the ping carries it", async () => {
      const result = await service.recordLocation("user-drv", { ...baseDto, accuracy: 4.5 });

      expect(result).toEqual({ ok: true });
      expect(prisma.driverLocation.create).toHaveBeenCalledTimes(1);
      const data = prisma.driverLocation.create.mock.calls[0][0].data;
      expect(data.accuracy).toBe(4.5);
      expect(data.driverId).toBe("driver-1");
      expect(data.runId).toBeNull();
      expect(data.recordedAt).toEqual(new Date(baseDto.recordedAt));
    });

    it("writes no accuracy when the ping does not carry one", async () => {
      await service.recordLocation("user-drv", { ...baseDto });

      expect(prisma.driverLocation.create).toHaveBeenCalledTimes(1);
      const data = prisma.driverLocation.create.mock.calls[0][0].data;
      expect(data.accuracy).toBeUndefined();
    });

    it("throws NotFoundException and writes nothing when the user has no driver profile", async () => {
      prisma.driver.findFirst.mockResolvedValue(null);

      await expect(service.recordLocation("user-nobody", { ...baseDto })).rejects.toThrow(
        NotFoundException,
      );

      expect(prisma.driverLocation.create).not.toHaveBeenCalled();
    });

    // B1106 / SA-1105 PR B: the runId is caller-supplied and an FK is no tenant proof, so a run of another business
    // must be the same 404 as a missing one, with nothing written.
    it("a runId outside the caller's tenant is a 404 'Run not found' and writes no location row", async () => {
      prisma.routeRun.findMany.mockResolvedValue([]); // the tenant-scoped read finds nothing

      const err = await service
        .recordLocation("user-drv", { ...baseDto, runId: "run-of-another-tenant" })
        .catch((e) => e);

      expect(err).toBeInstanceOf(NotFoundException);
      expect(err.message).toBe("Run not found");
      expect(prisma.driverLocation.create).not.toHaveBeenCalled();
    });

    it("a runId inside the caller's tenant is stored as before", async () => {
      prisma.routeRun.findMany.mockResolvedValue([{ id: "run-1" }]);

      await service.recordLocation("user-drv", { ...baseDto, runId: "run-1" });

      expect(prisma.driverLocation.create.mock.calls[0][0].data.runId).toBe("run-1");
    });
  });

  // ─── admin-target check on edits (B1061, same rule as remove and the users module) ─────

  describe("edits of an admin account's driver record", () => {
    const noWrites = () => {
      expect(prisma.driver.update).not.toHaveBeenCalled();
      expect(prisma.user.update).not.toHaveBeenCalled();
    };
    const arrange = (linkedRole: string) => {
      prisma.driver.findUnique.mockResolvedValue(MOCK_DRIVER);
      prisma.driver.update.mockResolvedValue(MOCK_DRIVER);
      prisma.user.findUnique.mockResolvedValue({ role: linkedRole } as any);
    };
    const edits: [string, (role: UserRole | undefined) => Promise<unknown>][] = [
      ["update", (role) => service.update("drv-1", { contactName: "New" }, role)],
      [
        "changeStatus",
        (role) => service.changeStatus("drv-1", { status: "INACTIVE" } as any, role),
      ],
    ];

    it.each(edits)(
      "%s: an OPERATOR is refused for an admin target, before any write",
      async (_n, run) => {
        arrange("TENANT_ADMIN");
        await expect(run(UserRole.OPERATOR)).rejects.toThrow(ForbiddenException);
        noWrites();
      },
    );

    it.each(edits)("%s: fail-closed when the caller role is missing", async (_n, run) => {
      arrange("TENANT_ADMIN");
      await expect(run(undefined)).rejects.toThrow(ForbiddenException);
      noWrites();
    });

    it.each(edits)("%s: a TENANT_ADMIN may edit an admin's driver record", async (_n, run) => {
      arrange("TENANT_ADMIN");
      await expect(run(UserRole.TENANT_ADMIN)).resolves.toBeDefined();
      expect(prisma.driver.update).toHaveBeenCalledTimes(1);
    });

    it.each(edits)(
      "%s: an OPERATOR may still edit a driver or operator target",
      async (_n, run) => {
        arrange("DRIVER");
        await expect(run(UserRole.OPERATOR)).resolves.toBeDefined();
        arrange("OPERATOR");
        await expect(run(UserRole.OPERATOR)).resolves.toBeDefined();
        expect(prisma.driver.update).toHaveBeenCalledTimes(2);
      },
    );

    describe("update: only identity / account-linking fields are guarded", () => {
      const run = (dto: Record<string, unknown>, role: UserRole | undefined) =>
        service.update("drv-1", dto as any, role);

      it.each([
        ["vehicle", { vehicleMake: "Ford", vehicleModel: "Transit", vehiclePlate: "XYZ-9" }],
        ["phone", { phone: "555-0300" }],
        ["home address", { homeLine1: "1 Main St", homeCity: "Springfield" }],
        ["an unchanged name echoed back", { contactName: "Jane Smith", phone: "555-0301" }],
      ])("an OPERATOR may edit %s of an admin-linked driver", async (_n, dto) => {
        arrange("TENANT_ADMIN");
        await expect(run(dto, UserRole.OPERATOR)).resolves.toBeDefined();
        expect(prisma.driver.update).toHaveBeenCalledTimes(1);
      });

      it("an operational edit does not need a caller role (the DTO decides whether the check applies)", async () => {
        arrange("TENANT_ADMIN");
        await expect(run({ phone: "555-0302" }, undefined)).resolves.toBeDefined();
      });

      it.each([
        ["the user link", { userId: "other-user" }],
        ["the login email", { email: "x@example.com" }],
        ["the login username", { username: "someone" }],
        ["the name", { contactName: "Renamed" }],
        ["the name alongside an operational field", { contactName: "Renamed", phone: "1" }],
      ])("an OPERATOR changing %s of an admin-linked driver is refused", async (_n, dto) => {
        arrange("TENANT_ADMIN");
        await expect(run(dto, UserRole.OPERATOR)).rejects.toThrow(ForbiddenException);
        await expect(run(dto, undefined)).rejects.toThrow(ForbiddenException);
        noWrites();
      });

      it.each([
        ["the user link", { userId: "other-user" }],
        ["the login email", { email: "x@example.com" }],
        ["the name", { contactName: "Renamed" }],
      ])("a TENANT_ADMIN may change %s of an admin-linked driver", async (_n, dto) => {
        arrange("TENANT_ADMIN");
        await expect(run(dto, UserRole.TENANT_ADMIN)).resolves.toBeDefined();
      });

      it("an identity change on a non-admin-linked driver is allowed for an OPERATOR", async () => {
        arrange("DRIVER");
        await expect(run({ contactName: "Renamed" }, UserRole.OPERATOR)).resolves.toBeDefined();
      });

      it("the self-edit path (updateByUserId) is unaffected", async () => {
        arrange("TENANT_ADMIN");
        prisma.driver.findFirst.mockResolvedValue(MOCK_DRIVER);
        await expect(
          service.updateByUserId("user-drv", { phone: "555-0303" }, UserRole.TENANT_ADMIN),
        ).resolves.toBeDefined();
        await expect(
          service.updateByUserId("user-drv", { contactName: "Renamed" }, UserRole.TENANT_ADMIN),
        ).resolves.toBeDefined();
      });
    });

    it("update refuses an identity change before the geocoder is called", async () => {
      arrange("TENANT_ADMIN");
      configGet.mockImplementation((key: string) =>
        key === "googleMaps.apiKey" ? "test-key" : null,
      );
      global.fetch = jest.fn() as any;
      await expect(
        service.update(
          "drv-1",
          { homeLine1: "1 Main St", contactName: "Renamed" },
          UserRole.OPERATOR,
        ),
      ).rejects.toThrow(ForbiddenException);
      expect(global.fetch).not.toHaveBeenCalled();
    });
  });

  // ─── remove ───────────────────────────────────────────────────────────────

  describe("remove", () => {
    it("deletes the driver and the linked user when the login is a pure DRIVER account", async () => {
      prisma.driver.findUnique.mockResolvedValue(MOCK_DRIVER);
      prisma.routeRun.count.mockResolvedValue(0);
      prisma.user.findUnique.mockResolvedValue({ role: "DRIVER" } as any);

      const result = await service.remove("drv-1", UserRole.OPERATOR);

      expect(result).toEqual({ success: true });
      expect(prisma.driver.delete).toHaveBeenCalledWith({ where: { id: "drv-1" } });
      expect(prisma.user.delete).toHaveBeenCalledWith({ where: { id: "user-drv" } });
      expect(prisma.user.update).not.toHaveBeenCalled();
    });

    it("keeps the login and clears canActAsDriver when the linked user is not a pure DRIVER account", async () => {
      prisma.driver.findUnique.mockResolvedValue(MOCK_DRIVER);
      prisma.routeRun.count.mockResolvedValue(0);
      prisma.user.findUnique.mockResolvedValue({ role: "TENANT_ADMIN" } as any);

      const result = await service.remove("drv-1", UserRole.TENANT_ADMIN);

      expect(result).toEqual({ success: true });
      expect(prisma.driver.delete).toHaveBeenCalledWith({ where: { id: "drv-1" } });
      expect(prisma.user.delete).not.toHaveBeenCalled();
      expect(prisma.user.update).toHaveBeenCalledWith({
        where: { id: "user-drv" },
        data: { canActAsDriver: false },
      });
    });

    it("throws BadRequestException and deletes nothing when the driver has a scheduled or in-progress run", async () => {
      prisma.driver.findUnique.mockResolvedValue(MOCK_DRIVER);
      prisma.routeRun.count.mockResolvedValue(1);

      await expect(service.remove("drv-1", UserRole.OPERATOR)).rejects.toThrow(BadRequestException);

      expect(prisma.driver.delete).not.toHaveBeenCalled();
      expect(prisma.user.delete).not.toHaveBeenCalled();
      expect(prisma.user.update).not.toHaveBeenCalled();
    });

    // B1578: every Driver writer locks the User row first (B1557's order), so remove cannot deadlock against a
    // change off DRIVER or a permit enable on the same user. The lock is the transaction's first statement.
    it.each([
      ["a pure DRIVER login (deleted)", "DRIVER", UserRole.OPERATOR],
      ["a dual-role login (kept, flag cleared)", "TENANT_ADMIN", UserRole.TENANT_ADMIN],
    ])("REG-B1578 locks the User row before any write, for %s", async (_label, role, caller) => {
      prisma.driver.findUnique.mockResolvedValue(MOCK_DRIVER);
      prisma.routeRun.count.mockResolvedValue(0);
      prisma.user.findUnique.mockResolvedValue({ role } as any);

      await service.remove("drv-1", caller);

      const lock = prisma.txExecuteRaw.mock.calls.findIndex(
        ([sql]: [TemplateStringsArray]) =>
          sql.join("?") === 'SELECT 1 FROM "User" WHERE id = ? FOR UPDATE',
      );
      expect(lock).toBeGreaterThanOrEqual(0);
      expect(prisma.txExecuteRaw.mock.calls[lock].slice(1)).toEqual(["user-drv"]);
      const lockAt = prisma.txExecuteRaw.mock.invocationCallOrder[lock];
      const lastCall = (fn: jest.Mock) => {
        const order = fn.mock.invocationCallOrder;
        return order.length > 0 ? order[order.length - 1] : Infinity;
      };
      // the in-transaction re-read of the user, every write, and the user write all come after the lock
      for (const fn of [
        prisma.user.findUnique,
        prisma.route.updateMany,
        prisma.routeRun.updateMany,
        prisma.deliveryMutation.updateMany,
        prisma.driver.delete,
      ]) {
        expect(lockAt).toBeLessThan(lastCall(fn));
      }
      const userWrite = role === "DRIVER" ? prisma.user.delete : prisma.user.update;
      expect(lockAt).toBeLessThan(lastCall(userWrite));
    });

    // B1061 (the DELETE /drivers/:id residual of B1056): the users module's admin-account rule applies here too.
    describe("admin-target check (same rule as the users module)", () => {
      const noWrites = () => {
        expect(prisma.tenantTransaction).not.toHaveBeenCalled();
        expect(prisma.route.updateMany).not.toHaveBeenCalled();
        expect(prisma.driver.delete).not.toHaveBeenCalled();
        expect(prisma.user.delete).not.toHaveBeenCalled();
        expect(prisma.user.update).not.toHaveBeenCalled();
      };
      const arrange = (linkedRole: string) => {
        prisma.driver.findUnique.mockResolvedValue(MOCK_DRIVER);
        prisma.routeRun.count.mockResolvedValue(0);
        prisma.user.findUnique.mockResolvedValue({ role: linkedRole } as any);
      };

      it("refuses an OPERATOR deleting the driver record of an admin account, before any write", async () => {
        arrange("TENANT_ADMIN");
        await expect(service.remove("drv-1", UserRole.OPERATOR)).rejects.toThrow(
          ForbiddenException,
        );
        noWrites();
      });

      it("is fail-closed: an admin target with no caller role is refused", async () => {
        arrange("TENANT_ADMIN");
        await expect(service.remove("drv-1", undefined)).rejects.toThrow(ForbiddenException);
        noWrites();
      });

      it("re-checks the linked user inside the transaction: a role change between the two reads is refused", async () => {
        prisma.driver.findUnique.mockResolvedValue(MOCK_DRIVER);
        prisma.routeRun.count.mockResolvedValue(0);
        prisma.user.findUnique
          .mockResolvedValueOnce({ role: "DRIVER" } as any)
          .mockResolvedValueOnce({ role: "TENANT_ADMIN" } as any);
        await expect(service.remove("drv-1", UserRole.OPERATOR)).rejects.toThrow(
          ForbiddenException,
        );
        expect(prisma.driver.delete).not.toHaveBeenCalled();
        expect(prisma.user.delete).not.toHaveBeenCalled();
        expect(prisma.user.update).not.toHaveBeenCalled();
      });

      it("lets a TENANT_ADMIN remove an admin's driver record (login kept, flag cleared)", async () => {
        arrange("TENANT_ADMIN");
        await expect(service.remove("drv-1", UserRole.TENANT_ADMIN)).resolves.toEqual({
          success: true,
        });
        expect(prisma.user.delete).not.toHaveBeenCalled();
        expect(prisma.user.update).toHaveBeenCalledWith({
          where: { id: "user-drv" },
          data: { canActAsDriver: false },
        });
      });

      it("an OPERATOR can still delete a pure DRIVER record and an operator's driver record", async () => {
        arrange("DRIVER");
        await expect(service.remove("drv-1", UserRole.OPERATOR)).resolves.toEqual({
          success: true,
        });
        expect(prisma.user.delete).toHaveBeenCalledWith({ where: { id: "user-drv" } });
        prisma.user.delete.mockClear();
        arrange("OPERATOR");
        await expect(service.remove("drv-1", UserRole.OPERATOR)).resolves.toEqual({
          success: true,
        });
        expect(prisma.user.delete).not.toHaveBeenCalled();
      });
    });
  });
});
