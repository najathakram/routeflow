import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  ForbiddenException,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import * as crypto from "crypto";
import * as bcrypt from "bcrypt";
import { PrismaService } from "../prisma/prisma.service";
import { JwtPayload } from "../auth/jwt-payload.interface";
import { UserRole } from "@prisma/client";
import { assertMayChangeAccount, touchesDriverIdentity } from "../users/admin-account-protection";
import { ListDriversDto } from "./dto/list-drivers.dto";
import { CreateDriverDto } from "./dto/create-driver.dto";
import { UpdateDriverDto } from "./dto/update-driver.dto";
import { ChangeDriverStatusDto } from "./dto/change-driver-status.dto";
import { PostLocationDto } from "./dto/post-location.dto";
import { geocodeAddress } from "../common/geocode.util";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { emailToStore } from "../common/any-case";
import { assertRefsInTenant } from "../common/assert-refs-in-tenant";

/** The Driver columns a caller may set when it writes the row (the Drivers add flow sends all of them). */
export interface DriverRowProfile {
  contactName?: string;
  phone?: string;
  vehicleMake?: string;
  vehicleModel?: string;
  vehicleColour?: string;
  vehiclePlate?: string;
}

/**
 * B862 / SA-1171 K1: THE one writer of a Driver row. A user who drives has exactly one row, keyed on `userId`
 * (unique), ACTIVE. Called inside the caller's own tenantTransaction, so the user write and the row land together.
 * An existing row (a rehire, a double toggle) is reactivated, never duplicated, and its profile is left as it was.
 * Callers: DriversService.create, UsersService.toggleDriverPermit (enable) and UsersService.updateUser (-> DRIVER).
 * A spec pins that no other file calls driver.create / driver.upsert.
 *
 * B1557: the upsert is Prisma's find-then-create (its `where` carries the tenant and it reads the user back), so two
 * writers for one user both found no row and the second insert failed on the unique userId (P2002); a permit enable
 * racing a change to DRIVER took the rows in opposite orders and deadlocked (P2034). The User row is locked first, for
 * every caller, so writers for one user queue in one order (User, then Driver) and the second one sees the first row.
 */
export async function ensureDriverRow(
  tx: {
    driver: { upsert: (args: any) => Promise<any> };
    customer: { findFirst: (args: any) => Promise<any> };
    $executeRaw: (query: TemplateStringsArray, ...values: unknown[]) => Promise<number>;
  },
  user: { id: string; username: string; tenantId?: string | null },
  profile: DriverRowProfile = {},
) {
  await tx.$executeRaw`SELECT 1 FROM "User" WHERE id = ${user.id} FOR UPDATE`;
  // A buyer's login (a Customer row points at it) never drives: a Driver row would block that customer's delete or merge on
  // Driver_userId_fkey. Judged on the link, not the role, so CUSTOMER -> OPERATOR -> DRIVER and the driver permit cannot get round it.
  // It throws inside the caller's transaction, so the user write rolls back with it.
  const buyer = await tx.customer.findFirst({ where: { userId: user.id }, select: { id: true } });
  if (buyer) throw new BadRequestException("A customer login cannot be made a driver.");
  return tx.driver.upsert({
    // the unique userId plus the tenant (K-10: a tx upsert is keyed on the tenant id; a user belongs to one tenant)
    where: { userId: user.id, tenantId: user.tenantId ?? null },
    create: {
      userId: user.id,
      contactName: profile.contactName ?? user.username,
      phone: profile.phone ?? "",
      vehicleMake: profile.vehicleMake,
      vehicleModel: profile.vehicleModel,
      vehicleColour: profile.vehicleColour,
      vehiclePlate: profile.vehiclePlate,
      status: "ACTIVE",
    },
    update: { status: "ACTIVE" },
    include: { user: { select: { id: true, username: true, email: true, status: true } } },
  });
}

/**
 * B862 / SA-1171 K4: a user stops driving. A driver with an open run is refused (no silent unassign: the Drivers
 * page moves the run first); otherwise the row goes INACTIVE so the picker stops listing someone who no longer drives.
 *
 * B1578: it is a Driver writer too, so it locks the User row first, in the same order as ensureDriverRow (B1557: User,
 * then Driver). updateUser runs it before its User write, which took Driver then User and could deadlock (P2034).
 */
export async function retireDriverRow(
  tx: {
    routeRun: { findFirst: (args: any) => Promise<any> };
    driver: { updateMany: (args: any) => Promise<any> };
    $executeRaw: (query: TemplateStringsArray, ...values: unknown[]) => Promise<number>;
  },
  userId: string,
) {
  await tx.$executeRaw`SELECT 1 FROM "User" WHERE id = ${userId} FOR UPDATE`;
  const open = await tx.routeRun.findFirst({
    where: { driver: { userId }, status: { in: ["SCHEDULED", "IN_PROGRESS"] } },
    select: { id: true },
  });
  if (open) {
    throw new ConflictException({
      code: API_ERROR_CODES.DRIVER_HAS_OPEN_RUN,
      message: "This driver has an open run. Move the run on the Drivers page first.",
    });
  }
  await tx.driver.updateMany({ where: { userId }, data: { status: "INACTIVE" } });
}

@Injectable()
export class DriversService {
  private readonly logger = new Logger(DriversService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
  ) {}

  async findAll(query: ListDriversDto) {
    const { search, status, page = 1, limit = 20 } = query;
    const skip = (page - 1) * limit;

    const where: any = {};
    if (status) where.status = status;
    if (search) {
      where.OR = [
        { contactName: { contains: search, mode: "insensitive" } },
        { user: { username: { contains: search, mode: "insensitive" } } },
        { phone: { contains: search, mode: "insensitive" } },
      ];
    }

    const [data, total] = await Promise.all([
      this.prisma.forTenant().driver.findMany({
        where,
        include: {
          user: {
            select: {
              id: true,
              username: true,
              email: true,
              status: true,
              forcePasswordChange: true,
            },
          },
        },
        skip,
        take: limit,
        orderBy: { createdAt: "desc" },
      }),
      this.prisma.forTenant().driver.count({ where }),
    ]);

    return { data, meta: { total, page, limit, totalPages: Math.ceil(total / limit) } };
  }

  async findByUserId(userId: string) {
    const driver = await this.prisma.forTenant().driver.findFirst({
      where: { userId },
      include: {
        user: {
          select: {
            id: true,
            username: true,
            email: true,
            status: true,
            forcePasswordChange: true,
          },
        },
      },
    });
    if (!driver) throw new NotFoundException("Driver profile not found");
    return driver;
  }

  async updateByUserId(userId: string, dto: UpdateDriverDto, callerRole: UserRole | undefined) {
    const driver = await this.prisma.forTenant().driver.findFirst({ where: { userId } });
    if (!driver) throw new NotFoundException("Driver profile not found");
    return this.update(driver.id, dto, callerRole);
  }

  async recordLocation(userId: string, dto: PostLocationDto) {
    const driver = await this.prisma.forTenant().driver.findFirst({
      where: { userId },
      select: { id: true, tenantId: true },
    });
    if (!driver) throw new NotFoundException("Driver profile not found");

    const recordedAt = new Date(dto.recordedAt);
    if (Number.isNaN(recordedAt.getTime())) {
      throw new BadRequestException("recordedAt must be an ISO date string");
    }

    // B1106: the runId is caller-supplied and an FK is no tenant proof; a run of another business is a 404, nothing written.
    await assertRefsInTenant(this.prisma, { routeRunIds: [dto.runId] });

    await this.prisma.forTenant().driverLocation.create({
      data: {
        driverId: driver.id,
        runId: dto.runId ?? null,
        lat: dto.lat,
        lng: dto.lng,
        heading: dto.heading,
        speedKph: dto.speedKph,
        batteryPct: dto.batteryPct,
        accuracy: dto.accuracy,
        recordedAt,
      },
    });
    return { ok: true };
  }

  async findOne(id: string, user: JwtPayload) {
    const driver = await this.prisma.forTenant().driver.findUnique({
      where: { id },
      include: {
        user: {
          select: {
            id: true,
            username: true,
            email: true,
            status: true,
            forcePasswordChange: true,
          },
        },
      },
    });
    if (!driver) throw new NotFoundException("Driver not found");
    if (
      user.role !== UserRole.OPERATOR &&
      user.role !== UserRole.TENANT_ADMIN &&
      driver.userId !== user.sub
    ) {
      throw new ForbiddenException("Access denied");
    }
    return driver;
  }

  async create(dto: CreateDriverDto) {
    return this.prisma.tenantTransaction(async (tx) => {
      const email = await emailToStore(dto.email, (held) =>
        tx.user.findFirst({ where: { email: held } }),
      );
      const [existingEmail, existingUsername] = await Promise.all([
        tx.user.findFirst({ where: { email } }),
        tx.user.findFirst({ where: { username: dto.username } }),
      ]);
      if (existingEmail) throw new BadRequestException("Email already in use");
      if (existingUsername) throw new BadRequestException("Username already in use");

      const tempPassword = `${crypto.randomBytes(3).toString("hex").toUpperCase()}-${crypto.randomBytes(3).toString("hex").toUpperCase()}`;
      const hashedPassword = await bcrypt.hash(tempPassword, 10);

      const user = await tx.user.create({
        data: {
          email,
          username: dto.username,
          password: hashedPassword,
          role: UserRole.DRIVER,
          forcePasswordChange: true,
        },
      });

      const driver = await ensureDriverRow(tx, user, {
        contactName: dto.contactName,
        phone: dto.phone,
        vehicleMake: dto.vehicleMake,
        vehicleModel: dto.vehicleModel,
        vehicleColour: dto.vehicleColour,
        vehiclePlate: dto.vehiclePlate,
      });

      return { driver, tempPassword };
    });
  }

  async update(id: string, dto: UpdateDriverDto, callerRole: UserRole | undefined) {
    const driver = await this.findOneOrThrow(id);
    // B1061: operators edit operational fields freely; only an identity / account-linking change on an
    // admin-linked driver needs an admin caller (DRIVER_IDENTITY_FIELDS), and before the geocoder call.
    if (touchesDriverIdentity(dto, driver)) {
      await this.assertMayChangeDriver(driver.userId, callerRole);
    }
    const { homeLine1, homeCity, homeState, homeZip, ...rest } = dto;
    const data: Record<string, unknown> = { ...rest };
    const homeFieldPresent =
      homeLine1 !== undefined ||
      homeCity !== undefined ||
      homeState !== undefined ||
      homeZip !== undefined;

    if (homeFieldPresent) {
      const parts = [homeLine1, homeCity, homeState, homeZip].filter(
        (part): part is string => !!part,
      );
      data.homeAddress = parts.length > 0 ? parts.join(", ") : null;

      const key = this.config.get<string>("googleMaps.apiKey") ?? "";
      const coords = await geocodeAddress(
        {
          line1: homeLine1 ?? "",
          city: homeCity ?? "",
          state: homeState ?? "",
          zip: homeZip ?? "",
        },
        key,
        this.logger,
      );
      data.homeLat = coords?.lat ?? null;
      data.homeLng = coords?.lng ?? null;
    }

    return this.prisma.forTenant().driver.update({
      where: { id },
      data,
      include: { user: { select: { id: true, username: true, email: true, status: true } } },
    });
  }

  async changeStatus(id: string, dto: ChangeDriverStatusDto, callerRole: UserRole | undefined) {
    const driver = await this.findOneOrThrow(id);
    await this.assertMayChangeDriver(driver.userId, callerRole);
    await this.prisma.forTenant().driver.update({ where: { id }, data: { status: dto.status } });
    return { success: true };
  }

  async findHistory(id: string, page = 1, limit = 20) {
    await this.findOneOrThrow(id);
    const skip = (page - 1) * limit;
    const [data, total] = await Promise.all([
      this.prisma.forTenant().routeRun.findMany({
        where: { driverId: id },
        include: {
          route: { select: { id: true, name: true } },
          _count: { select: { stops: true } },
        },
        skip,
        take: limit,
        orderBy: { createdAt: "desc" },
      }),
      this.prisma.forTenant().routeRun.count({ where: { driverId: id } }),
    ]);
    return { data, meta: { total, page, limit, totalPages: Math.ceil(total / limit) } };
  }

  async findMetrics(id: string) {
    await this.findOneOrThrow(id);
    const [completedRuns, totalRuns] = await Promise.all([
      this.prisma.forTenant().routeRun.count({ where: { driverId: id, status: "COMPLETED" } }),
      this.prisma.forTenant().routeRun.count({ where: { driverId: id } }),
    ]);
    return { completedRuns, totalRuns };
  }

  async remove(id: string, callerRole: UserRole | undefined) {
    const driver = await this.findOneOrThrow(id);

    // B1061: the admin-account rule, before any write. Re-checked on the row read inside the transaction
    // below, so a role change between the two reads cannot slip past it.
    await this.assertMayChangeDriver(driver.userId, callerRole);

    // Block deletion if the driver has any active or scheduled runs
    const activeRuns = await this.prisma.forTenant().routeRun.count({
      where: { driverId: id, status: { in: ["SCHEDULED", "IN_PROGRESS"] } },
    });
    if (activeRuns > 0) {
      throw new BadRequestException(
        "Cannot delete a driver with scheduled or in-progress route runs. Deactivate them instead.",
      );
    }

    await this.prisma.tenantTransaction(async (tx) => {
      // B1578: lock the User row first, the order every Driver writer takes (B1557). This transaction deletes the
      // Driver row and then writes the User, so without it, it races a change off DRIVER or a permit enable on
      // the same user into a deadlock (P2034).
      await tx.$executeRaw`SELECT 1 FROM "User" WHERE id = ${driver.userId} FOR UPDATE`;
      const linkedUser = await tx.user.findUnique({
        where: { id: driver.userId },
        select: { role: true },
      });
      if (linkedUser) assertMayChangeAccount(linkedUser, callerRole);

      // Nullify driver foreign keys so historical records are preserved
      await tx.route.updateMany({ where: { driverId: id }, data: { driverId: null } });
      await tx.routeRun.updateMany({ where: { driverId: id }, data: { driverId: null } });
      await tx.deliveryMutation.updateMany({ where: { driverId: id }, data: { driverId: null } });

      // Delete the driver profile, then decide what happens to the linked login
      await tx.driver.delete({ where: { id } });

      if (linkedUser?.role === UserRole.DRIVER) {
        // Pure driver accounts exist only to drive — remove the login with the profile.
        await tx.user.delete({ where: { id: driver.userId } });
      } else {
        // Dual-role staff (OPERATOR / TENANT_ADMIN acting as driver): NEVER delete the
        // login (owner decision 2026-08-28 — deleting the admin's driver profile must not
        // nuke the tenant's admin account, and restrict-FKs on User made the whole tx roll
        // back silently, which is why deleted admin drivers "kept coming back"). Clear the
        // capability flag so Settings/nav stop offering driver surfaces and
        // toggleDriverPermit cannot silently resurrect the row.
        await tx.user.update({ where: { id: driver.userId }, data: { canActAsDriver: false } });
      }
    });

    return { success: true };
  }

  /**
   * B1061: editing, re-statusing or removing the driver record of an admin account needs an admin caller:
   * the users module's rule (users/admin-account-protection.ts), on the linked user's role (tenant-scoped
   * read), fail-closed on a missing caller role. Call it before any write or external call.
   */
  private async assertMayChangeDriver(userId: string, callerRole: UserRole | undefined) {
    const linked = await this.prisma
      .forTenant()
      .user.findUnique({ where: { id: userId }, select: { role: true } });
    if (linked) assertMayChangeAccount(linked, callerRole);
  }

  private async findOneOrThrow(id: string) {
    const driver = await this.prisma.forTenant().driver.findUnique({ where: { id } });
    if (!driver) throw new NotFoundException("Driver not found");
    return driver;
  }
}
