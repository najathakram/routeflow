import { Injectable, Optional, UnauthorizedException } from "@nestjs/common";
import { PassportStrategy } from "@nestjs/passport";
import { ExtractJwt, Strategy } from "passport-jwt";
import { ConfigService } from "@nestjs/config";
import { JwtPayload } from "../jwt-payload.interface";
import { AppConfig } from "../../config/configuration";
import { PrismaService } from "../../prisma/prisma.service";
import { LiveAccount } from "../live-account";
import { hasForeignAudience, isStaffSessionPayload, STAFF_ACCESS_AUDIENCE } from "../session-token";

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy) {
  private readonly account?: LiveAccount;

  // @Optional() for the specs that build the strategy by hand; `jwt.strategy.account.spec.ts` pins that the app injects it.
  constructor(configService: ConfigService<AppConfig>, @Optional() prisma?: PrismaService) {
    const jwtConfig = configService.get<AppConfig["jwt"]>("jwt");
    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      ignoreExpiration: false,
      secretOrKey: jwtConfig?.secret ?? "",
    });
    if (prisma) this.account = new LiveAccount(prisma);
  }

  async validate(payload: JwtPayload) {
    if (!payload?.sub) throw new UnauthorizedException();
    // Reject buyer tokens — they must use the buyer-jwt strategy
    if ((payload as any).type === "BUYER")
      throw new UnauthorizedException("Use buyer auth endpoint");
    if (!isStaffSessionPayload(payload)) throw new UnauthorizedException();
    if (hasForeignAudience(payload, STAFF_ACCESS_AUDIENCE)) throw new UnauthorizedException();
    // W-3901: a 401, so the page refreshes quietly (new rights) or shows its sign-in sheet.
    if (this.account && !(await this.account.fits(payload))) throw new UnauthorizedException();
    return {
      sub: payload.sub,
      id: payload.sub,
      username: payload.username,
      role: payload.role,
      status: payload.status,
      forcePasswordChange: payload.forcePasswordChange,
      tenantId: payload.tenantId ?? null,
      tenantSlug: payload.tenantSlug ?? null,
      // B165 / B138: present only on platform-admin impersonation tokens
      // (platform-admin.service.ts mints it). NOT an authorization input —
      // RolesGuard ignores it; AuditInterceptor stamps it and AuthController.logout
      // reads it. Absent stays absent (never a fabricated value).
      impersonatedBy: payload.impersonatedBy ?? undefined,
      // Capability claim minted at login — RolesGuard's dual-role branch reads it
      // (operators/tenant-admins with canActAsDriver also satisfy DRIVER). A driver-permit
      // change refuses the old token (LiveAccount), and the refresh mints this claim anew.
      // `isAdmin` is deliberately NOT propagated: it is not a role-hierarchy input but the
      // gate on PATCH /users/:id/admin (users.controller.ts — `user.isAdmin ||
      // role === TENANT_ADMIN`), which today only TENANT_ADMINs pass. Surfacing it here would
      // silently let any admin-flagged OPERATOR assign admin rights — an authorization change
      // that needs its own decision, not a side effect of a claims fix.
      canActAsDriver: payload.canActAsDriver ?? false,
      // Plans & Billing entitlement claims (client renders gates now; the
      // PlanFlagGuard re-resolves server-side once plan-gating ships).
      plan: payload.plan ?? null,
      flags: payload.flags ?? [],
      addons: payload.addons ?? [],
      seats: payload.seats ?? null,
      trialEnds: payload.trialEnds ?? null,
    };
  }
}
