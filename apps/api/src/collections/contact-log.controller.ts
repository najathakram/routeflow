import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  HttpCode,
  Post,
  Query,
  UseGuards,
} from "@nestjs/common";
import { UserRole } from "@prisma/client";
import { CurrentUser } from "../auth/decorators/current-user.decorator";
import { Roles } from "../auth/decorators/roles.decorator";
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard";
import { RolesGuard } from "../auth/guards/roles.guard";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { RequirePermission } from "../auth/permissions/permission.decorators";
import { PrismaService } from "../prisma/prisma.service";
import { ContactListDto, LogContactDto } from "./dto/contact-log.dto";
import { FollowUpService } from "./follow-up.service";

/** W-1982: log a contact and read the history. Same guards as the follow-up worklist (FINANCE, staff only). */
@RequirePermission("FINANCE")
@Controller("collections/contacts")
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(UserRole.OPERATOR)
export class ContactLogController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly followUp: FollowUpService,
  ) {}

  @Post()
  @HttpCode(201)
  async log(@Body() dto: LogContactDto, @CurrentUser() user: JwtPayload) {
    this.requireTenant();
    return this.followUp.logContact(user.sub, dto);
  }

  @Get()
  async list(@Query() query: ContactListDto) {
    this.requireTenant();
    return this.followUp.list(query);
  }

  private requireTenant(): void {
    if (!this.prisma.getTenantId())
      throw new ForbiddenException("the contact log needs a tenant context");
  }
}
