import { Controller, ForbiddenException, Get, Query, UseGuards } from "@nestjs/common";
import { UserRole } from "@prisma/client";
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard";
import { RolesGuard } from "../auth/guards/roles.guard";
import { Roles } from "../auth/decorators/roles.decorator";
import { RequirePermission } from "../auth/permissions/permission.decorators";
import { tenantTimeZone } from "../common/tenant-time-zone";
import { PolicyService } from "../policy/policy.service";
import { PrismaService } from "../prisma/prisma.service";
import { FollowUpListDto } from "./dto/follow-up-list.dto";
import { followUpWorklist, type FollowUpPage } from "./follow-up-worklist";

/**
 * W-1490 PR-A2: the Follow up worklist, READ ONLY. One GET over `followUpWorklist` (the one receivables read, ordered
 * in a pure function). It writes nothing; the stored answers are PR-B's `FollowUpService`. Same permission as the
 * invoice list it replaces for the Follow up view (FINANCE, staff only). The request's tenant context is passed to the
 * reader, never null (a request that names another tenant throws there).
 */
@RequirePermission("FINANCE")
@Controller("collections")
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(UserRole.OPERATOR)
export class FollowUpController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly policies: PolicyService,
  ) {}

  @Get("follow-up")
  async list(@Query() query: FollowUpListDto): Promise<FollowUpPage> {
    const tenantId = this.prisma.getTenantId();
    if (!tenantId) throw new ForbiddenException("the follow-up list needs a tenant context");
    return followUpWorklist(
      {
        db: this.prisma,
        policies: this.policies,
        tenantContext: { getOrNull: () => this.prisma.getTenantId() ?? null },
      },
      tenantId,
      {
        timeZone: await tenantTimeZone(this.prisma),
        limit: query.limit,
        offset: query.offset,
      },
    );
  }
}
