import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  Param,
  Patch,
  Post,
  Query,
  Res,
  UseGuards,
  UseInterceptors,
  UploadedFiles,
} from "@nestjs/common";
import { FilesInterceptor } from "@nestjs/platform-express";
import { recorderOf } from "../invoices/payment-row-writer";
import { memoryStorage } from "multer";
import { MB, uploadLimits } from "../common/upload-limits";
import { ApiTags, ApiBearerAuth } from "@nestjs/swagger";
import { UserRole } from "@prisma/client";
import type { Response } from "express";
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard";
import { RolesGuard } from "../auth/guards/roles.guard";
import { Roles } from "../auth/decorators/roles.decorator";
import { CostRead, redactCustomerPrices } from "../common/cost-fields";
import { CurrentUser } from "../auth/decorators/current-user.decorator";
import { refDedupeFromRequest } from "../invoices/payment-ref-dedupe";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { PlanFlagGuard } from "../billing/plan-flag.guard";
import { RequirePlanFlag } from "../billing/require-plan-flag.decorator";
import { CustomersService } from "./customers.service";
import { optionalIdempotencyKey } from "../orders/counter-sale/required-idempotency-key";
import { StatementService } from "../buyer/statement.service";
import { StatementPdfService } from "../buyer/statement-pdf.service";
import { CustomerStatementEmailService } from "./customer-statement-email";
import { SendStatementEmailDto } from "./dto/send-statement-email.dto";
import { StatementQueryDto } from "./dto/statement-query.dto";
import { StatementViewService } from "./statement-view";
import { PortalInviteDto } from "../buyer/dto/portal-invite.dto";
import { CreateCustomerDto } from "./dto/create-customer.dto";
import { UpdateCustomerDto } from "./dto/update-customer.dto";
import { UpdateBuyerProfileDto } from "../buyer/dto/update-buyer-profile.dto";
import { ChangeCustomerStatusDto } from "./dto/change-customer-status.dto";
import { CreateAddressDto } from "./dto/create-address.dto";
import { UpdateAddressDto } from "./dto/update-address.dto";
import { ListCustomersDto } from "./dto/list-customers.dto";
import { UpsertCustomerPriceDto } from "./dto/customer-price.dto";
import { CreateContactPersonDto, UpdateContactPersonDto } from "./dto/contact-person.dto";
import { CreateAdvancePaymentDto, ApplyAdvancePaymentDto } from "./dto/advance-payment.dto";

import { RequirePermission, PermissionBase } from "../auth/permissions/permission.decorators";
@RequirePermission("CUSTOMERS")
@ApiTags("customers")
@ApiBearerAuth()
@Controller("customers")
@UseGuards(JwtAuthGuard, RolesGuard)
export class CustomersController {
  constructor(
    private readonly customersService: CustomersService,
    private readonly statementService: StatementService,
    private readonly statementPdfService: StatementPdfService,
    private readonly statementEmail: CustomerStatementEmailService,
    private readonly statementView: StatementViewService,
  ) {}

  @PermissionBase("cross-cutting lookup other areas need (spec-operator-permissions §4.3)")
  @Get()
  @Roles(UserRole.OPERATOR)
  findAll(@Query() query: ListCustomersDto, @CurrentUser() user: JwtPayload) {
    // IF-5a: the balance on each row follows the statement routes' permission (balance-access.ts).
    return this.customersService.findAll(query, user);
  }

  @Post()
  @Roles(UserRole.OPERATOR)
  create(@Body() dto: CreateCustomerDto) {
    return this.customersService.create(dto);
  }

  // ─── Static routes (must come BEFORE ":id" param routes) ──────────────────

  @Get("export")
  @Roles(UserRole.OPERATOR)
  async exportCsv(
    @Query() query: ListCustomersDto,
    @CurrentUser() user: JwtPayload,
    @Res() res: Response,
  ) {
    const csv = await this.customersService.exportCustomers(query, user);
    res.set({
      "Content-Type": "text/csv",
      "Content-Disposition": 'attachment; filename="customers.csv"',
    });
    res.send(csv);
  }

  @PermissionBase("cross-cutting lookup other areas need (spec-operator-permissions §4.3)")
  @Get("tags")
  @Roles(UserRole.OPERATOR)
  listTags() {
    return this.customersService.listTags();
  }

  @Post("tags")
  @Roles(UserRole.OPERATOR)
  createTag(@Body() dto: { name: string; color?: string }) {
    return this.customersService.createTag(dto);
  }

  @Delete("tags/:tagId")
  @Roles(UserRole.OPERATOR)
  deleteTag(@Param("tagId") tagId: string) {
    return this.customersService.deleteTag(tagId);
  }

  @Post("merge")
  @Roles(UserRole.OPERATOR)
  mergeCustomers(@Body() dto: { primaryId: string; secondaryId: string }) {
    return this.customersService.mergeCustomers(dto.primaryId, dto.secondaryId);
  }

  @Post("geocode-all")
  @Roles(UserRole.OPERATOR)
  geocodeAllAddresses() {
    return this.customersService.geocodeAllAddresses();
  }

  @Get("pending-portal-approvals")
  @Roles(UserRole.OPERATOR)
  @UseGuards(PlanFlagGuard)
  @RequirePlanFlag("addon.buyer_portal")
  listPendingPortalApprovals(@CurrentUser() user: JwtPayload) {
    return this.customersService.listPendingPortalApprovals(user.tenantId!);
  }

  @Get("me")
  @Roles(UserRole.CUSTOMER)
  getMyProfile(@CurrentUser() user: JwtPayload) {
    return this.customersService.findMyProfile(user);
  }

  @Get("me/statement")
  @Roles(UserRole.CUSTOMER)
  getMyStatement(@CurrentUser() user: JwtPayload) {
    return this.customersService.getMyStatement(user);
  }

  @Patch("me")
  @Roles(UserRole.CUSTOMER)
  updateMyProfile(@CurrentUser() user: JwtPayload, @Body() dto: UpdateBuyerProfileDto) {
    return this.customersService.updateMyProfile(user, dto);
  }

  @Delete("all")
  @Roles(UserRole.TENANT_ADMIN)
  deleteAll() {
    return this.customersService.deleteAllCustomers();
  }

  @Post("batch-delete")
  @Roles(UserRole.OPERATOR)
  @HttpCode(200)
  batchDelete(@Body() body: { ids: string[] }) {
    return this.customersService.batchDelete(body?.ids ?? []);
  }

  @Get("cleanup-preview")
  @Roles(UserRole.TENANT_ADMIN)
  cleanupPreview() {
    return this.customersService.previewImportedCleanup();
  }

  @Delete("cleanup-imported")
  @Roles(UserRole.TENANT_ADMIN)
  @HttpCode(200)
  cleanupImported() {
    return this.customersService.deleteImportedCustomers();
  }

  // ─── :id param routes ─────────────────────────────────────────────────────

  @PermissionBase("cross-cutting lookup other areas need (spec-operator-permissions §4.3)")
  @Get(":id")
  @Roles(UserRole.OPERATOR, UserRole.CUSTOMER, UserRole.DRIVER)
  findOne(@Param("id") id: string, @CurrentUser() user: JwtPayload) {
    return this.customersService.findOne(id, user);
  }

  @Patch(":id")
  @Roles(UserRole.OPERATOR)
  update(@Param("id") id: string, @Body() dto: UpdateCustomerDto, @CurrentUser() user: JwtPayload) {
    return this.customersService.update(id, dto, undefined, user);
  }

  @Patch(":id/status")
  @Roles(UserRole.OPERATOR)
  changeStatus(@Param("id") id: string, @Body() dto: ChangeCustomerStatusDto) {
    return this.customersService.changeStatus(id, dto);
  }

  @RequirePermission("CUSTOMERS", "DISPATCH")
  @Get(":id/routes")
  @Roles(UserRole.OPERATOR)
  findRoutes(@Param("id") id: string) {
    return this.customersService.findRoutes(id);
  }

  @RequirePermission("CUSTOMERS", "ORDERS")
  @Get(":id/orders")
  @Roles(UserRole.OPERATOR, UserRole.CUSTOMER)
  findOrders(@Param("id") id: string, @CurrentUser() user: JwtPayload) {
    return this.customersService.findOrders(id, user);
  }

  @RequirePermission("FINANCE", "CUSTOMERS")
  @Get(":id/statement")
  @Roles(UserRole.OPERATOR)
  getStatement(@Param("id") id: string) {
    // Operator-only: adds creditExposure/pendingExposure (D6 / B462). The buyer
    // route (buyer.controller.ts) deliberately does NOT pass this flag.
    return this.customersService.getStatementForOperator(id, { includeExposure: true });
  }

  // SA-1078 (W-1096): the open-balance statement. Staff view: adds emailOnFile + toCollect per invoice.
  @RequirePermission("FINANCE", "CUSTOMERS")
  @Get(":id/account-statement")
  @Roles(UserRole.OPERATOR)
  async getAccountStatement(@Param("id") id: string, @Query() query: StatementQueryDto = {}) {
    const now = new Date(); // one clock for the document and the view
    const doc = await this.customersService.getAccountStatement(id, { staff: true, now });
    // W-1475: the document is unchanged; any option adds the grouped `statement` (sections by the business's policy).
    return Object.values(query).some((v) => v !== undefined)
      ? { ...doc, statement: await this.statementView.forCustomer(id, query, now) }
      : doc;
  }

  // SA-1078 PR-3: the same statement as a PDF. Returns a signed URL (no JWT needed to download), like the monthly one.
  @RequirePermission("FINANCE", "CUSTOMERS")
  @Get(":id/account-statement/pdf")
  @Roles(UserRole.OPERATOR)
  async getAccountStatementPdf(@Param("id") id: string, @Query() query: StatementQueryDto = {}) {
    // W-1475 PR-B / W-1989: the PDF prints the open statement (as of a day) or the activity period, with the grouped sections.
    const now = new Date(); // one clock for the view and the page
    const view = await this.statementView.forCustomer(id, query, now);
    const url = await this.statementPdfService.generateCurrent(id, view, now);
    return { url };
  }

  // SA-1078 PR-4: email the same statement (PDF attached). Same people who can read it; a re-send is allowed on purpose.
  @RequirePermission("FINANCE", "CUSTOMERS")
  @Post(":id/account-statement/email")
  @HttpCode(200)
  @Roles(UserRole.OPERATOR)
  sendAccountStatementEmail(
    @Param("id") id: string,
    @Body() dto: SendStatementEmailDto,
    @CurrentUser() user: JwtPayload,
  ) {
    // W-1493: inside a support session the contact carries no staff sender (as the send-email route does).
    return this.statementEmail.send(id, dto?.email, dto, user.impersonatedBy ? null : user.sub);
  }

  // Operator twins of the buyer statement-PDF endpoints (P5-15) — same
  // services, tenant-scoped by customerId. Until now a downloadable customer
  // statement existed ONLY in the buyer portal.
  @RequirePermission("FINANCE", "CUSTOMERS")
  @Get(":id/statements")
  @Roles(UserRole.OPERATOR)
  getStatementMonths(@Param("id") id: string) {
    return this.statementService.listAvailableMonths(id);
  }

  @RequirePermission("FINANCE", "CUSTOMERS")
  @Get(":id/statements/:month")
  @Roles(UserRole.OPERATOR)
  async getStatementPdf(@Param("id") id: string, @Param("month") month: string) {
    // Presigned URL (R2 GET or local HMAC) — downloads WITHOUT a JWT. Month
    // format + customer existence validated inside buildMonthlyStatement.
    const url = await this.statementPdfService.generateAndUpload(id, month);
    return { url };
  }

  @RequirePermission("FINANCE")
  @Post(":id/advance-payments")
  @Roles(UserRole.OPERATOR)
  createAdvancePayment(
    @Param("id") id: string,
    @Body() dto: CreateAdvancePaymentDto,
    @CurrentUser() user: JwtPayload,
    // SA-824: optional (an old client is unchanged); a retry with the same key records once.
    @Headers("idempotency-key") rawIdempotencyKey?: string,
  ) {
    const idempotencyKey = optionalIdempotencyKey(rawIdempotencyKey);
    // Row 498 / SA-837b item 2: staff may resend a flagged duplicate with `recordAnyway`.
    const refDedupe = refDedupeFromRequest(user, dto);
    return this.customersService.createAdvancePayment(id, dto, recorderOf(user, "STAFF"), {
      ...(idempotencyKey ? { idempotencyKey } : {}),
      refDedupe,
    });
  }

  @RequirePermission("FINANCE", "CUSTOMERS")
  @Get(":id/advance-payments")
  @Roles(UserRole.OPERATOR)
  getAdvancePayments(@Param("id") id: string) {
    return this.customersService.getAdvancePayments(id);
  }

  @RequirePermission("FINANCE", "CUSTOMERS")
  @Get(":id/advance-payments/history")
  @Roles(UserRole.OPERATOR)
  getAdvancePaymentHistory(@Param("id") id: string) {
    return this.customersService.getAdvancePaymentHistory(id);
  }

  @RequirePermission("FINANCE")
  @Get(":id/payment-history")
  @Roles(UserRole.OPERATOR)
  getPaymentHistory(@Param("id") id: string) {
    return this.customersService.getPaymentHistory(id);
  }

  @RequirePermission("FINANCE")
  @Post(":id/advance-payments/:apId/apply")
  @Roles(UserRole.OPERATOR)
  applyAdvancePayment(
    @Param("id") id: string,
    @Param("apId") apId: string,
    @Body() dto: ApplyAdvancePaymentDto,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.customersService.applyAdvancePaymentToInvoice(
      apId,
      dto,
      id,
      recorderOf(user, "STAFF"),
      { seenBalance: dto.seenBalance },
    );
  }

  @PermissionBase("cross-cutting lookup other areas need (spec-operator-permissions §4.3)")
  @Get(":id/prices")
  @CostRead(redactCustomerPrices) // W-2210: the Price Memory margin column's averageCost
  @Roles(UserRole.OPERATOR, UserRole.DRIVER)
  @UseGuards(PlanFlagGuard)
  @RequirePlanFlag("flag.pricing_tiers")
  getCustomerPrices(@Param("id") id: string) {
    return this.customersService.getCustomerPrices(id);
  }

  @RequirePermission("PRICING")
  @CostRead("price")
  @Post(":id/prices")
  @Roles(UserRole.OPERATOR)
  @UseGuards(PlanFlagGuard)
  @RequirePlanFlag("flag.pricing_tiers")
  upsertCustomerPrice(
    @Param("id") id: string,
    @Body() dto: UpsertCustomerPriceDto,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.customersService.upsertCustomerPrice(id, dto, user);
  }

  @RequirePermission("PRICING")
  @CostRead("price")
  @Delete(":id/prices/:priceId")
  @Roles(UserRole.OPERATOR)
  @UseGuards(PlanFlagGuard)
  @RequirePlanFlag("flag.pricing_tiers")
  deleteCustomerPrice(@Param("id") id: string, @Param("priceId") priceId: string) {
    return this.customersService.deleteCustomerPrice(id, priceId);
  }

  @Post(":id/addresses")
  @Roles(UserRole.OPERATOR)
  addAddress(@Param("id") id: string, @Body() dto: CreateAddressDto) {
    return this.customersService.addAddress(id, dto);
  }

  @Patch(":id/addresses/:addrId")
  @Roles(UserRole.OPERATOR)
  updateAddress(
    @Param("id") id: string,
    @Param("addrId") addrId: string,
    @Body() dto: UpdateAddressDto,
  ) {
    return this.customersService.updateAddress(id, addrId, dto);
  }

  @Delete(":id/addresses/:addrId")
  @Roles(UserRole.OPERATOR)
  deleteAddress(@Param("id") id: string, @Param("addrId") addrId: string) {
    return this.customersService.deleteAddress(id, addrId);
  }

  // ─── Tags (per customer) ──────────────────────────────────────────────────

  @Post(":id/tags")
  @Roles(UserRole.OPERATOR)
  assignTag(@Param("id") id: string, @Body() dto: { tagId: string }) {
    return this.customersService.assignTag(id, dto.tagId);
  }

  @Delete(":id/tags/:tagId")
  @Roles(UserRole.OPERATOR)
  removeTag(@Param("id") id: string, @Param("tagId") tagId: string) {
    return this.customersService.removeTag(id, tagId);
  }

  // ─── Contact Persons ──────────────────────────────────────────────────────

  @PermissionBase("cross-cutting lookup other areas need (spec-operator-permissions §4.3)")
  @Get(":id/contacts")
  @Roles(UserRole.OPERATOR)
  listContacts(@Param("id") id: string) {
    return this.customersService.listContactPersons(id);
  }

  @Post(":id/contacts")
  @Roles(UserRole.OPERATOR)
  addContact(@Param("id") id: string, @Body() dto: CreateContactPersonDto) {
    return this.customersService.addContactPerson(id, dto);
  }

  @Patch(":id/contacts/:cid")
  @Roles(UserRole.OPERATOR)
  updateContact(
    @Param("id") id: string,
    @Param("cid") cid: string,
    @Body() dto: UpdateContactPersonDto,
  ) {
    return this.customersService.updateContactPerson(id, cid, dto);
  }

  @Delete(":id/contacts/:cid")
  @Roles(UserRole.OPERATOR)
  deleteContact(@Param("id") id: string, @Param("cid") cid: string) {
    return this.customersService.deleteContactPerson(id, cid);
  }

  // ─── Comments ─────────────────────────────────────────────────────────────

  @Get(":id/comments")
  @Roles(UserRole.OPERATOR)
  listComments(@Param("id") id: string) {
    return this.customersService.listComments(id);
  }

  @Post(":id/comments")
  @Roles(UserRole.OPERATOR)
  addComment(
    @Param("id") id: string,
    @CurrentUser() user: JwtPayload,
    @Body() dto: { content: string },
  ) {
    return this.customersService.addComment(id, user.sub, dto.content);
  }

  @Delete(":id/comments/:cid")
  @Roles(UserRole.OPERATOR)
  deleteComment(@Param("id") id: string, @Param("cid") cid: string) {
    return this.customersService.deleteComment(id, cid);
  }

  // ─── Income Chart ─────────────────────────────────────────────────────────

  @RequirePermission("FINANCE", "REPORTS")
  @Get(":id/income-chart")
  @Roles(UserRole.OPERATOR)
  getIncomeChart(@Param("id") id: string) {
    return this.customersService.getIncomeChart(id);
  }

  // ─── Buyer Portal Management ──────────────────────────────────────────────

  @Post(":id/portal-invite")
  @Roles(UserRole.OPERATOR)
  @UseGuards(PlanFlagGuard)
  @RequirePlanFlag("addon.buyer_portal")
  sendPortalInvite(
    @Param("id") id: string,
    @Body() dto: PortalInviteDto,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.customersService.sendPortalInvite(id, dto, user.tenantId!);
  }

  @Post(":id/portal-resend")
  @Roles(UserRole.OPERATOR)
  @UseGuards(PlanFlagGuard)
  @RequirePlanFlag("addon.buyer_portal")
  resendPortalInvite(@Param("id") id: string, @CurrentUser() user: JwtPayload) {
    return this.customersService.resendPortalInvite(id, user.tenantId!);
  }

  @Post(":id/portal-disconnect")
  @Roles(UserRole.OPERATOR)
  @UseGuards(PlanFlagGuard)
  @RequirePlanFlag("addon.buyer_portal")
  disconnectPortal(@Param("id") id: string, @CurrentUser() user: JwtPayload) {
    return this.customersService.disconnectPortal(id, user.tenantId!);
  }

  @Get(":id/portal-status")
  @Roles(UserRole.OPERATOR)
  @UseGuards(PlanFlagGuard)
  @RequirePlanFlag("addon.buyer_portal")
  getPortalStatus(@Param("id") id: string, @CurrentUser() user: JwtPayload) {
    return this.customersService.getPortalStatus(id, user.tenantId!);
  }

  @Post(":id/portal-approve")
  @Roles(UserRole.OPERATOR)
  @UseGuards(PlanFlagGuard)
  @RequirePlanFlag("addon.buyer_portal")
  approveBuyerRequest(@Param("id") id: string, @CurrentUser() user: JwtPayload) {
    return this.customersService.approveBuyerRequest(id, user.tenantId!);
  }

  @Post(":id/portal-decline")
  @Roles(UserRole.OPERATOR)
  @UseGuards(PlanFlagGuard)
  @RequirePlanFlag("addon.buyer_portal")
  declineBuyerRequest(@Param("id") id: string, @CurrentUser() user: JwtPayload) {
    return this.customersService.declineBuyerRequest(id, user.tenantId!);
  }

  // ─── Delete ───────────────────────────────────────────────────────────────

  @Delete(":id")
  @Roles(UserRole.OPERATOR)
  remove(@Param("id") id: string, @Query("force") force?: string) {
    return this.customersService.deleteCustomer(id, force === "true");
  }

  // Restore a soft-deleted customer (the server side of the 8-second Undo).
  // `status` is the user's pre-delete status so the undo restores exactly.
  // `username` (REG-B159) lets the caller retry with a different one after a
  // 409 — the original was claimed by a newer customer while this one was removed.
  @Post(":id/restore")
  @Roles(UserRole.OPERATOR)
  @HttpCode(200)
  restore(
    @Param("id") id: string,
    @CurrentUser() user: JwtPayload,
    @Body() body?: { status?: string; username?: string },
  ) {
    return this.customersService.restoreCustomer(id, body?.status, body?.username, user.sub);
  }

  // ─── Suggest buyer account merge ──────────────────────────────────────────

  @Post("suggest-merge")
  @Roles(UserRole.OPERATOR)
  @HttpCode(200)
  suggestMerge(
    @Body() dto: { primaryCustomerId: string; secondaryCustomerId: string; notes?: string },
    @CurrentUser() user: JwtPayload,
  ) {
    return this.customersService.suggestMerge(
      user.tenantId!,
      dto.primaryCustomerId,
      dto.secondaryCustomerId,
      dto.notes,
    );
  }

  // ── Tax-exempt document endpoints ────────────────────────────────────────────

  @Get(":id/tax-documents")
  @Roles(UserRole.OPERATOR)
  getTaxDocuments(@Param("id") id: string) {
    return this.customersService.getTaxDocumentUrls(id);
  }

  @Post(":id/tax-documents")
  @Roles(UserRole.OPERATOR)
  @UseInterceptors(
    FilesInterceptor("files", 5, {
      storage: memoryStorage(),
      limits: uploadLimits(MB(15)), // 15 MB (frontend compresses first)
      fileFilter: (_req, file, cb) => {
        // RF-076/RF-157: Strict MIME allowlist — raster images and PDF only.
        // SVG is explicitly blocked (can embed JS). Any other type is also rejected.
        const ALLOWED_TAX_DOC_MIMES = new Set([
          "image/jpeg",
          "image/png",
          "image/webp",
          "application/pdf",
        ]);
        if (!ALLOWED_TAX_DOC_MIMES.has(file.mimetype)) {
          cb(
            new BadRequestException(
              `File type "${file.mimetype}" is not permitted. Allowed types: JPEG, PNG, WEBP, PDF.`,
            ),
            false,
          );
          return;
        }
        cb(null, true);
      },
    }),
  )
  async uploadTaxDocuments(@Param("id") id: string, @UploadedFiles() files: Express.Multer.File[]) {
    const results = await Promise.all(
      files.map((f) =>
        this.customersService.uploadTaxDocument(id, f.buffer, f.originalname, f.mimetype),
      ),
    );
    return { uploaded: results };
  }

  @Delete(":id/tax-documents")
  @Roles(UserRole.OPERATOR)
  @HttpCode(204)
  deleteTaxDocument(@Param("id") id: string, @Body() dto: { key: string }) {
    return this.customersService.deleteTaxDocument(id, dto.key);
  }

  // ── Generic customer documents (tax forms, agreements, other) ──────────────

  @Get(":id/documents")
  @Roles(UserRole.OPERATOR)
  listCustomerDocuments(@Param("id") id: string) {
    return this.customersService.listCustomerDocuments(id);
  }

  @Post(":id/documents")
  @Roles(UserRole.OPERATOR)
  @UseInterceptors(
    FilesInterceptor("files", 10, {
      storage: memoryStorage(),
      limits: uploadLimits(MB(15)),
      fileFilter: (_req, file, cb) => {
        // RF-076/RF-157: Strict MIME allowlist — raster images and PDF only.
        // SVG is explicitly blocked (can embed JS). Any other type is also rejected.
        const ALLOWED_CUSTOMER_DOC_MIMES = new Set([
          "image/jpeg",
          "image/png",
          "image/webp",
          "application/pdf",
        ]);
        if (!ALLOWED_CUSTOMER_DOC_MIMES.has(file.mimetype)) {
          cb(
            new BadRequestException(
              `File type "${file.mimetype}" is not permitted. Allowed types: JPEG, PNG, WEBP, PDF.`,
            ),
            false,
          );
          return;
        }
        cb(null, true);
      },
    }),
  )
  async uploadCustomerDocuments(
    @Param("id") id: string,
    @UploadedFiles() files: Express.Multer.File[],
    @Body() body: { docType?: string },
    @CurrentUser() user: JwtPayload,
  ) {
    const docType = (body?.docType || "Other").trim() || "Other";
    const results = await Promise.all(
      files.map((f) =>
        this.customersService.uploadCustomerDocument(
          id,
          f.buffer,
          f.originalname,
          f.mimetype,
          docType,
          user.sub,
        ),
      ),
    );
    return { uploaded: results };
  }

  @Delete(":id/documents/:docId")
  @Roles(UserRole.OPERATOR)
  @HttpCode(204)
  deleteCustomerDocument(@Param("id") id: string, @Param("docId") docId: string) {
    return this.customersService.deleteCustomerDocument(id, docId);
  }
}
