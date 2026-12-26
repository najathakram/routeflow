import { Body, Controller, Param, Patch, UseGuards } from "@nestjs/common";
import { ApiBearerAuth, ApiOperation, ApiTags } from "@nestjs/swagger";
import { CurrentUser } from "../auth/decorators/current-user.decorator";
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard";
import { SuperAdminGuard } from "../tenant/super-admin.guard";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { PlatformScoped } from "../tenant/platform-scoped.decorator";
import { ChangeWorkspaceIdDto } from "./dto/change-workspace-id.dto";
import { WorkspaceIdService } from "./workspace-id.service";

@ApiTags("platform-admin")
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, SuperAdminGuard)
@PlatformScoped()
@Controller("platform-admin")
export class WorkspaceIdController {
  constructor(private readonly workspaceIds: WorkspaceIdService) {}

  @Patch("tenants/:id/workspace-id")
  @ApiOperation({ summary: "Change a business's Workspace ID while the business is unused" })
  change(
    @Param("id") id: string,
    @Body() dto: ChangeWorkspaceIdDto,
    @CurrentUser() admin: JwtPayload,
  ) {
    return this.workspaceIds.change(id, dto.slug, admin.sub, dto.dryRun);
  }
}
