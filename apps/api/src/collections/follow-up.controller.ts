import {
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  HttpCode,
  Param,
  Post,
  Put,
  Query,
  UseGuards,
} from "@nestjs/common";
import { UserRole } from "@prisma/client";
import { CurrentUser } from "../auth/decorators/current-user.decorator";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { tenantTodayDay } from "../common/calendar-date";
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard";
import { RolesGuard } from "../auth/guards/roles.guard";
import { Roles } from "../auth/decorators/roles.decorator";
import { RequirePermission } from "../auth/permissions/permission.decorators";
import { tenantTimeZone } from "../common/tenant-time-zone";
import { PolicyService } from "../policy/policy.service";
import { PrismaService } from "../prisma/prisma.service";
import { AnswerDto } from "./dto/answer.dto";
import { FollowUpListDto } from "./dto/follow-up-list.dto";
import { OpenDisputeDto, ResolveDisputeDto } from "./dto/dispute.dto";
import { SetCollectorDto } from "./dto/collector.dto";
import { RecordPromiseDto } from "./dto/promise.dto";
import { FollowUpService } from "./follow-up.service";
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
    private readonly followUp: FollowUpService,
  ) {}

  @Get("follow-up")
  async list(
    @Query() query: FollowUpListDto,
    @CurrentUser() user: JwtPayload,
  ): Promise<FollowUpPage> {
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
        promised: query.promised,
        disputed: query.disputed,
        snoozed: query.snoozed,
        collector: query.collector === "me" ? user.sub : query.collector,
      },
    );
  }

  /** W-1983: record a promise to pay (a second one replaces the first); moves no money. */
  @Post("promises")
  @HttpCode(201)
  async recordPromise(@Body() dto: RecordPromiseDto, @CurrentUser() user: JwtPayload) {
    if (!this.prisma.getTenantId()) throw new ForbiddenException("promises need a tenant context");
    const today = tenantTodayDay(await tenantTimeZone(this.prisma));
    return this.followUp.recordPromise(user.sub, dto, today);
  }

  /** W-1983: clear the live promise; nothing live is a no-op. */
  @Delete("promises/:invoiceId")
  @HttpCode(200)
  async clearPromise(@Param("invoiceId") invoiceId: string, @CurrentUser() user: JwtPayload) {
    if (!this.prisma.getTenantId()) throw new ForbiddenException("promises need a tenant context");
    return this.followUp.clearPromise(user.sub, invoiceId);
  }

  /** W-1984: open a dispute (a flag only, moves no money); one open dispute per invoice. */
  @Post("disputes")
  @HttpCode(201)
  async openDispute(@Body() dto: OpenDisputeDto, @CurrentUser() user: JwtPayload) {
    if (!this.prisma.getTenantId()) throw new ForbiddenException("disputes need a tenant context");
    return this.followUp.openDispute(user.sub, dto);
  }

  /** W-1984: resolve the open dispute with a note; none open is a no-op. */
  @Post("disputes/:invoiceId/resolve")
  @HttpCode(200)
  async resolveDispute(
    @Param("invoiceId") invoiceId: string,
    @Body() dto: ResolveDisputeDto,
    @CurrentUser() user: JwtPayload,
  ) {
    if (!this.prisma.getTenantId()) throw new ForbiddenException("disputes need a tenant context");
    return this.followUp.resolveDispute(user.sub, invoiceId, dto.note);
  }

  /** The tenant's calendar day for an answer's date rules; a request with no tenant is refused. */
  private async answerDay(): Promise<string> {
    if (!this.prisma.getTenantId()) throw new ForbiddenException("answers need a tenant context");
    return tenantTodayDay(await tenantTimeZone(this.prisma));
  }

  /** W-2355: a stored answer (Not received or Review later); the later answer wins; moves no money. */
  @Post("answers")
  @HttpCode(201)
  async answer(@Body() dto: AnswerDto, @CurrentUser() user: JwtPayload) {
    return this.followUp.answer(user.sub, dto, await this.answerDay());
  }

  /** W-2355: end a live Review later hold now; none live (or a second click) is a no-op. */
  @Post("answers/:invoiceId/bring-back")
  @HttpCode(200)
  async bringBack(@Param("invoiceId") invoiceId: string, @CurrentUser() user: JwtPayload) {
    return this.followUp.bringBack(user.sub, invoiceId, await this.answerDay());
  }

  /** W-1985: assign, change or clear (null) a customer's collector; the same one again is a no-op. */
  @Put("customers/:customerId/collector")
  @HttpCode(200)
  async setCollector(
    @Param("customerId") customerId: string,
    @Body() dto: SetCollectorDto,
    @CurrentUser() user: JwtPayload,
  ) {
    if (!this.prisma.getTenantId())
      throw new ForbiddenException("collectors need a tenant context");
    return this.followUp.setCollector(user.sub, customerId, dto.collectorUserId);
  }
}
