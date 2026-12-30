import { assertReasonGiven } from "../audit/audit-event";
import { CreditNoteSummaryDto } from "./dto/credit-note-summary.dto";
import {
  Body,
  Controller,
  Get,
  Headers,
  Param,
  Patch,
  Post,
  Query,
  StreamableFile,
  UseGuards,
} from "@nestjs/common";
import { UserRole } from "@prisma/client";
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard";
import { RolesGuard } from "../auth/guards/roles.guard";
import { Roles } from "../auth/decorators/roles.decorator";
import { ApiOperation } from "@nestjs/swagger";
import { CurrentUser } from "../auth/decorators/current-user.decorator";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { PlanFlagGuard } from "../billing/plan-flag.guard";
import { RequirePlanFlag } from "../billing/require-plan-flag.decorator";
import { CreditNotesService } from "./credit-notes.service";
import { CreditMemoPaperService } from "./credit-memo-paper.service";
import { SYSTEM_RECORDER, recorderOf } from "../invoices/payment-row-writer";
import { CreditNoteReissueService } from "./credit-note-reissue.service";
import { ReissueCreditNoteDto } from "./dto/reissue-credit-note.dto";
import { CreateCreditNoteDto } from "./dto/create-credit-note.dto";
import { VoidCreditNoteDto } from "./dto/void-credit-note.dto";
import { UpdateCreditNoteDto } from "./dto/update-credit-note.dto";
import { SetAutoApplyExclusionDto } from "./dto/set-auto-apply-exclusion.dto";
import { ApplyCreditNoteDto, UnapplyCreditNoteDto } from "./dto/apply-credit-note.dto";

import { RequirePermission } from "../auth/permissions/permission.decorators";
// WP5b (R3b.3, R3b.5): flag.credit_notes ships dark (PREPIN_DARK_FLAGS in
// plan-flag-policy.ts) — this class-level guard is a courtesy allow until the
// PLAN_FLAG_ENFORCEMENT switch flips on. Per-handler RolesGuard/@Roles stays as-is —
// not moved to the class level.
@RequirePermission("FINANCE")
@Controller("credit-notes")
@UseGuards(JwtAuthGuard, PlanFlagGuard)
@RequirePlanFlag("flag.credit_notes")
export class CreditNotesController {
  constructor(
    private readonly creditNotesService: CreditNotesService,
    private readonly reissueService: CreditNoteReissueService,
    private readonly paper: CreditMemoPaperService,
  ) {}

  @Post()
  @UseGuards(RolesGuard)
  @Roles(UserRole.OPERATOR)
  async create(
    @Body() dto: CreateCreditNoteDto,
    // IF-2c0: optional; a replay returns the first note and writes nothing.
    @Headers("idempotency-key") idempotencyKey: string | undefined,
  ) {
    // B1660 PR-3d (R-1616): the memo saved; with "Automatically apply credits" ON a second pass uses it oldest-first.
    const cn = await this.creditNotesService.create(dto, {}, { idempotencyKey });
    return {
      ...cn,
      autoApplyResult: await this.creditNotesService.autoApplyMemoAcrossInvoices(
        cn.id,
        SYSTEM_RECORDER,
      ),
    };
  }

  @Get()
  findAll(
    @CurrentUser() user: JwtPayload,
    @Query("customerId") customerId?: string,
    @Query("status") status?: string,
    @Query("search") search?: string,
    @Query("dateFrom") dateFrom?: string,
    @Query("dateTo") dateTo?: string,
    @Query("page") page?: string,
    @Query("limit") limit?: string,
  ) {
    return this.creditNotesService.findAllForUser(
      user,
      customerId,
      status,
      search,
      dateFrom,
      dateTo,
      page ? +page : 1,
      limit ? +limit : 20,
    );
  }

  // B238: registered before `:id` so "summary" is never swallowed as an id value.
  @Get("summary")
  getSummary(@Query() query: CreditNoteSummaryDto, @CurrentUser() user: JwtPayload) {
    return this.creditNotesService.getSummary(query.today, user);
  }

  @Get(":id")
  findOne(@Param("id") id: string, @CurrentUser() user: JwtPayload) {
    return this.creditNotesService.findOneForUser(id, user);
  }

  // W-3658: the memo on paper and by email, under the same rules as GET /invoices/:id/pdf and POST /invoices/:id/send-email.
  @RequirePermission("FINANCE", "ORDERS")
  @Get(":id/pdf")
  @UseGuards(RolesGuard)
  @Roles(UserRole.OPERATOR)
  async getPdf(@Param("id") id: string, @CurrentUser() user: JwtPayload) {
    const { file, filename } = await this.paper.pdf(id, user);
    return new StreamableFile(file, {
      type: "application/pdf",
      disposition: `attachment; filename="${filename}"`,
    });
  }

  @Post(":id/send-email")
  @UseGuards(RolesGuard)
  @Roles(UserRole.OPERATOR)
  sendEmail(@Param("id") id: string, @CurrentUser() user: JwtPayload) {
    return this.paper.sendEmail(id, user);
  }

  @Post(":id/apply")
  @UseGuards(RolesGuard)
  @Roles(UserRole.OPERATOR)
  apply(
    @Param("id") id: string,
    @Body() body: ApplyCreditNoteDto,
    // IF-2c0: optional, keyed per credit note; a replay returns the invoice and applies nothing.
    @Headers("idempotency-key") idempotencyKey: string | undefined,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.creditNotesService.applyToInvoice(
      id,
      body.invoiceId,
      recorderOf(user, "STAFF"),
      body.amount,
      {
        idempotencyKey,
        expectedInvoiceUpdatedAt: body.expectedInvoiceUpdatedAt,
      },
    );
  }

  @Post(":id/void")
  @ApiOperation({
    deprecated: true,
    summary:
      "Void a credit note (use POST :id/void-with-reversal, which also returns the reopened invoices)",
  })
  @UseGuards(RolesGuard)
  // #2403 / SA-436 PR-3: a staff action; TENANT_ADMIN named explicitly (RolesGuard already
  // lets it satisfy OPERATOR).
  @Roles(UserRole.OPERATOR, UserRole.TENANT_ADMIN)
  // B957: the same door as :id/void-with-reversal (the URL is kept for old clients): the RETURN_BACKED refusal and the
  // reason/actor audit apply, and a note in use is reversed then voided, exactly like the main path.
  voidNote(
    @Param("id") id: string,
    @CurrentUser() user: JwtPayload,
    @Body() dto?: VoidCreditNoteDto,
  ) {
    assertReasonGiven(dto?.reason); // W-1504 Flip (a note voided with its invoice goes through the service, no reason)
    // the kept URL's response is still the voided credit-note row (old clients read `.status`); the reopened invoices are
    // what :id/void-with-reversal adds.
    return (
      this.creditNotesService
        .voidWithReversal(id, user?.sub ?? null, dto?.reason)
        // SA-839 §3: plus the filed month the void's ledger correction answers (additive, null when none).
        .then((r) =>
          r.creditNote ? { ...r.creditNote, amendedPeriod: r.amendedPeriod } : r.creditNote,
        )
    );
  }

  // SA-436 PR-2 (#2402): the invoices a void-with-reversal reopens, and any refusal. Read-only.
  @Get(":id/void-preview")
  @UseGuards(RolesGuard)
  @Roles(UserRole.OPERATOR, UserRole.TENANT_ADMIN)
  voidPreview(@Param("id") id: string) {
    return this.creditNotesService.voidPreview(id);
  }

  // SA-436 PR-2 (#2402): un-apply everywhere, remember each pair, then void.
  @Post(":id/void-with-reversal")
  @UseGuards(RolesGuard)
  @Roles(UserRole.OPERATOR, UserRole.TENANT_ADMIN)
  voidWithReversal(
    @Param("id") id: string,
    @CurrentUser() user: JwtPayload,
    @Body() dto?: VoidCreditNoteDto,
  ) {
    assertReasonGiven(dto?.reason);
    return this.creditNotesService.voidWithReversal(id, user?.sub ?? null, dto?.reason);
  }

  // #2648 / SA-535(b): an amount/line edit = void-with-reversal + an unapplied replacement, in ONE
  // transaction. The Idempotency-Key is required; a replay returns the same new note.
  @Post(":id/reissue")
  @UseGuards(RolesGuard)
  @Roles(UserRole.OPERATOR, UserRole.TENANT_ADMIN)
  reissue(
    @Param("id") id: string,
    @Body() dto: ReissueCreditNoteDto,
    @Headers("idempotency-key") idempotencyKey: string | undefined,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.reissueService.reissue(id, dto, idempotencyKey, user?.sub ?? null);
  }

  @Post(":id/unapply")
  @UseGuards(RolesGuard)
  // #2403 / SA-436 PR-3: a staff action; TENANT_ADMIN named explicitly (RolesGuard already
  // lets it satisfy OPERATOR).
  @Roles(UserRole.OPERATOR, UserRole.TENANT_ADMIN)
  unapply(
    @Param("id") id: string,
    @Body() body: UnapplyCreditNoteDto,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.creditNotesService.unapplyFromInvoice(id, body.invoiceId, user?.sub ?? null);
  }

  // SA-436 (#2401): OPERATOR and TENANT_ADMIN only; a DRIVER or CUSTOMER gets 403.
  @Patch(":id/auto-apply-exclusion")
  @UseGuards(RolesGuard)
  @Roles(UserRole.OPERATOR, UserRole.TENANT_ADMIN)
  setAutoApplyExclusion(
    @Param("id") id: string,
    @Body() dto: SetAutoApplyExclusionDto,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.creditNotesService.setAutoApplyExcluded(id, dto.excluded, user?.sub ?? null);
  }

  @Patch(":id")
  @UseGuards(RolesGuard)
  @Roles(UserRole.OPERATOR)
  update(
    @Param("id") id: string,
    @Body() body: UpdateCreditNoteDto,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.creditNotesService.updateCreditNote(id, body, user?.sub ?? null);
  }
}
