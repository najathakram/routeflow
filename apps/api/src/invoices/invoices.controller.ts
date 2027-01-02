import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Optional,
  Param,
  Patch,
  Post,
  Query,
  Res,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from "@nestjs/common";
import { FileInterceptor } from "@nestjs/platform-express";
import { recorderOf } from "./payment-row-writer";
import type { Response } from "express";
import { UserRole } from "@prisma/client";
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard";
import { RolesGuard } from "../auth/guards/roles.guard";
import { Roles } from "../auth/decorators/roles.decorator";
import { CurrentUser } from "../auth/decorators/current-user.decorator";
import { refDedupeFromRequest } from "./payment-ref-dedupe";
import { assertReasonGiven } from "../audit/audit-event";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { InvoicesService } from "./invoices.service";
import { PrismaService } from "../prisma/prisma.service";
import { assertDuplicateTakesNoProducts, assertNoNewProductLines } from "./product-door-guard";
import { UpdateFromOrderService } from "./update-from-order";
import { InvoiceCustomerMove } from "./invoice-customer-move";
import { ChangeInvoiceCustomerDto } from "./dto/change-invoice-customer.dto";
import { UpdateFromOrderApplyDto, UpdateFromOrderPreviewDto } from "./dto/update-from-order.dto";
import { optionalIdempotencyKey } from "../orders/counter-sale/required-idempotency-key";
import { IdempotencyService } from "../common/idempotency.service";
import { keyedInvoice } from "./invoice-door-replay";
import { InvoicePdfService } from "./invoice-pdf.service";
import { InvoiceReminderEmailService } from "./invoice-reminder-email";
import {
  CreateInvoiceDto,
  RecordInvoicePaymentDto,
  SetCheckStatusDto,
  VoidPaymentDto,
  StandalonePaymentDto,
  UpdatePaymentDto,
  WriteOffDto,
} from "./dto/create-invoice.dto";
import { CreatePartialInvoiceDto } from "./dto/create-partial-invoice.dto";
import { UpdateInvoiceDto } from "./dto/update-invoice.dto";
import { DuplicateInvoiceDto } from "./dto/duplicate-invoice.dto";
import { UnvoidInvoiceDto } from "./dto/unvoid-invoice.dto";
import { VoidInvoiceDto } from "./dto/void-invoice.dto";
import { ListInvoicesDto } from "./dto/list-invoices.dto";
import { KpiSummaryDto } from "./dto/kpi-summary.dto";
import { PriceAdjustmentDto } from "./dto/price-adjustment.dto";
import { UpdateInvoiceTermsDto } from "./dto/update-invoice-terms.dto";
import { SaveInvoiceAddressesDto } from "./dto/save-invoice-addresses.dto";
import { SaveInvoiceNoteDto } from "./dto/save-invoice-note.dto";
import { saveInvoiceAddresses } from "./invoice-addresses";
import { saveInvoiceStaffNote } from "./invoice-staff-note";
import { UpdateShipmentDto } from "../orders/dto/update-shipment.dto";
import { MB, uploadLimits } from "../common/upload-limits";
import { stampTypedPrices, takeTypedPrices, typedOnInvoice } from "../orders/typed-prices";

import { RequirePermission } from "../auth/permissions/permission.decorators";
@RequirePermission("FINANCE")
@Controller("invoices")
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(UserRole.OPERATOR)
export class InvoicesController {
  constructor(
    private readonly invoicesService: InvoicesService,
    private readonly invoicePdfService: InvoicePdfService,
    private readonly fromOrder: UpdateFromOrderService,
    private readonly customerMove: InvoiceCustomerMove,
    private readonly reminderEmail: InvoiceReminderEmailService,
    private readonly prisma: PrismaService,
    @Optional() private readonly idempotency?: IdempotencyService,
  ) {}

  @Post()
  async create(
    @Body() dto: CreateInvoiceDto,
    @CurrentUser() user: JwtPayload,
    // IF-1a: optional (an old client is unchanged); a retry with the same key and body returns the first invoice.
    @Headers("idempotency-key") rawIdempotencyKey?: string,
  ) {
    await assertNoNewProductLines(this.prisma, dto.items); // W-2587 G1: before any read of the key
    return this.invoicesService.create(dto, user, {
      source: "request",
      warnSite: "invoices.manual", // SA-982 PR-2: a client write
      idempotencyKey: optionalIdempotencyKey(rawIdempotencyKey),
    });
  }

  @RequirePermission("FINANCE", "ORDERS")
  @Post("from-order/:orderId")
  @Roles(UserRole.OPERATOR)
  createFromOrder(@Param("orderId") orderId: string) {
    return this.invoicesService.createInvoiceFromOrder(orderId);
  }

  /**
   * Create one of many partial invoices for an order. Operator (or driver, at delivery
   * time) picks which OrderItem rows + how many of each to bill on this invoice, plus a
   * due date. Each call increments OrderItem.invoicedQty so the order can't be over-billed.
   */
  @RequirePermission("FINANCE", "ORDERS", "DISPATCH")
  @Post("from-order/:orderId/partial")
  @Roles(UserRole.OPERATOR, UserRole.DRIVER)
  createPartialFromOrder(
    @Param("orderId") orderId: string,
    @Body() dto: CreatePartialInvoiceDto,
    // W-3715: optional; a retry with the same key and body answers the first split and bills nothing more.
    @Headers("idempotency-key") rawKey?: string,
  ) {
    return keyedInvoice({
      prisma: this.prisma,
      idempotency: this.idempotency,
      key: optionalIdempotencyKey(rawKey),
      scope: "invoicePartial",
      body: { orderId, ...dto },
      make: (keyed) => this.invoicesService.createPartialFromOrder(orderId, dto, undefined, keyed),
      send: dto.send ? (id, seen) => this.invoicesService.send(id, seen) : undefined,
    });
  }

  @Get()
  @Roles(UserRole.OPERATOR, UserRole.CUSTOMER)
  findAll(@Query() query: ListInvoicesDto, @CurrentUser() user: JwtPayload) {
    return this.invoicesService.findAll(query, user);
  }

  /**
   * B12: the invoices page's six KPI tiles, aggregated server-side over the
   * whole OPEN set. Declared BEFORE any `:id` route — a literal segment
   * ("kpi-summary") registered after `:id` would be swallowed as an id value.
   *
   * Open to CUSTOMER like `findAll` above: the bar renders on `/invoices`,
   * which buyers are allowed to open, and the service scopes a buyer's
   * summary to their OWN invoices.
   */
  @Get("kpi-summary")
  @Roles(UserRole.OPERATOR, UserRole.CUSTOMER)
  getKpiSummary(@Query() query: KpiSummaryDto, @CurrentUser() user: JwtPayload) {
    return this.invoicesService.getKpiSummary(query.today, user);
  }

  @Get("payments/export")
  async exportPayments(@Query() query: any, @Res() res: Response) {
    const csv = await this.invoicesService.exportPayments(query);
    res.setHeader("Content-Type", "text/csv");
    res.setHeader("Content-Disposition", 'attachment; filename="payments.csv"');
    res.send(csv);
  }

  @Post("payments/record")
  @Roles(UserRole.OPERATOR)
  recordStandalonePayment(
    @Body() dto: StandalonePaymentDto,
    @CurrentUser() user: JwtPayload,
    // SA-824: optional (an old client is unchanged); a retry with the same key records once.
    @Headers("idempotency-key") rawIdempotencyKey?: string,
  ) {
    return this.invoicesService.recordStandalonePayment(dto, {
      source: "STAFF_ALLOCATION",
      by: recorderOf(user, "STAFF"), // W-1503 K2a
      // W-1471 A2: the staff route compares each row's seenBalance with the fresh balance (rows without one: logged).
      allocationCheck: "SEEN_MATCHES",
      actor: user?.sub ?? null,
      idempotencyKey: optionalIdempotencyKey(rawIdempotencyKey),
      refDedupe: refDedupeFromRequest(user, dto), // row 498: the staff "record anyway" flag
      handSplit: { principal: user }, // W-1503 A3: this route only (shadow until the FINANCE switch-on)
    });
  }

  @Get("payments/:paymentId")
  findPayment(@Param("paymentId") paymentId: string) {
    return this.invoicesService.findPaymentById(paymentId);
  }

  @RequirePermission("FINANCE", "DISPATCH")
  @Post("payments/:paymentId/image")
  @Roles(UserRole.OPERATOR, UserRole.DRIVER)
  @UseInterceptors(FileInterceptor("file", { limits: uploadLimits(MB(10)) }))
  uploadPaymentImage(
    @Param("paymentId") paymentId: string,
    @UploadedFile() file: Express.Multer.File,
  ) {
    if (!file) throw new BadRequestException("No file uploaded");
    return this.invoicesService.uploadPaymentImage(
      paymentId,
      file.buffer,
      file.originalname,
      file.mimetype,
    );
  }

  @Get("payments/:paymentId/image")
  getPaymentImage(@Param("paymentId") paymentId: string) {
    return this.invoicesService.getPaymentImageUrl(paymentId);
  }

  @Delete("payments/:paymentId/image")
  deletePaymentImage(@Param("paymentId") paymentId: string) {
    return this.invoicesService.deletePaymentImage(paymentId);
  }

  @Get("payments")
  listAllPayments(
    @Query("page") page?: string,
    @Query("limit") limit?: string,
    @Query("customerId") customerId?: string,
    @Query("method") method?: string,
    @Query("status") status?: string,
    @Query("dateFrom") dateFrom?: string,
    @Query("dateTo") dateTo?: string,
    @Query("search") search?: string,
    @Query("sortBy") sortBy?: string,
    @Query("sortDir") sortDir?: string,
  ) {
    return this.invoicesService.listAllPayments({
      page: page ? parseInt(page) : 1,
      limit: limit ? parseInt(limit) : 25,
      customerId,
      method,
      status,
      dateFrom,
      dateTo,
      search,
      sortBy,
      sortDir,
    });
  }

  /** IF-2b: the revision record (the invoice's `invoice.revised` audit rows), staff only, under the invoice read's groups. */
  @RequirePermission("FINANCE", "ORDERS")
  @Get(":id/revisions")
  @Roles(UserRole.OPERATOR)
  revisions(@Param("id") id: string) {
    return this.invoicesService.revisions(id);
  }

  @RequirePermission("FINANCE", "ORDERS")
  @Get(":id")
  @Roles(UserRole.OPERATOR, UserRole.CUSTOMER, UserRole.DRIVER)
  findOne(@Param("id") id: string, @CurrentUser() user: JwtPayload) {
    return this.invoicesService.findOne(id, user);
  }

  @Patch(":id") async update(
    @Param("id") id: string,
    @Body() dto: UpdateInvoiceDto,
    @CurrentUser() user: JwtPayload,
    @Headers("user-agent") userAgent?: string,
    @Headers("x-app-version") appVersion?: string,
    @Headers("x-client") xClient?: string,
  ) {
    await assertNoNewProductLines(this.prisma, dto.items, id); // W-2587 G1
    // SA-837 row 500 step 1: the client identity only feeds the missing-token warn log.
    const typed = await typedOnInvoice(this.prisma, id, dto.items); // W-3965
    const client = { userAgent, appVersion, xClient };
    const inv = await this.invoicesService.update(id, dto, user, client);
    if (typed) await stampTypedPrices(this.prisma, user, ...typed);
    return inv;
  }

  /** IF-2p: the read-only "What changes" step for the same body as `PATCH :id` (writes nothing). */
  @Post(":id/edit-preview")
  @HttpCode(HttpStatus.OK)
  editPreview(
    @Param("id") id: string,
    @Body() dto: UpdateInvoiceDto,
    @CurrentUser() user: JwtPayload,
  ) {
    takeTypedPrices(dto.items);
    return this.invoicesService.previewEdit(id, dto, user);
  }

  /**
   * Set/clear carrier shipment tracking on an invoice. Works on any non-void
   * invoice (you usually ship AFTER billing, so this is not gated to DRAFT like
   * the line-item edit). Mirrors the order's `PATCH /orders/:id/shipment`.
   */
  @Patch(":id/shipment") updateShipment(@Param("id") id: string, @Body() dto: UpdateShipmentDto) {
    return this.invoicesService.updateInvoiceShipment(id, dto);
  }

  /** W-3530: the staff's private note, on any status. FINANCE or ORDERS, like the read: whoever makes a sale can note it. */
  @RequirePermission("FINANCE", "ORDERS")
  @Patch(":id/note")
  saveNote(
    @Param("id") id: string,
    @Body() dto: SaveInvoiceNoteDto,
    @CurrentUser() user: JwtPayload,
  ) {
    return saveInvoiceStaffNote(this.prisma, id, dto, user);
  }

  /** W-3703: this invoice's bill-to and ship-to address, on any status; no figure moves. */
  @Patch(":id/addresses")
  saveAddresses(
    @Param("id") id: string,
    @Body() dto: SaveInvoiceAddressesDto,
    @CurrentUser() user: JwtPayload,
  ) {
    return saveInvoiceAddresses(this.prisma, id, dto, user);
  }

  /**
   * WP3: narrow post-issue correction — dueDate/paymentTermsLabel/
   * referenceNumber/subject only, never money. Allowed on any status except
   * VOID/WRITTEN_OFF (see `InvoicesService.updateTerms`).
   */
  @Patch(":id/terms")
  updateTerms(
    @Param("id") id: string,
    @Body() dto: UpdateInvoiceTermsDto,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.invoicesService.updateTerms(id, dto, user);
  }

  /** B1659 PR-C1: the review sheet's rows and server totals for the choices passed; writes nothing. */
  @Post(":id/update-from-order/preview")
  updateFromOrderPreview(@Param("id") id: string, @Body() dto: UpdateFromOrderPreviewDto) {
    return this.fromOrder.preview(id, dto.choices);
  }

  /** B1659 PR-C1: apply every row's choice to a DRAFT under the order lock; never sends. */
  @Post(":id/update-from-order")
  updateFromOrder(
    @Param("id") id: string,
    @Body() dto: UpdateFromOrderApplyDto,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.fromOrder.apply(id, dto, user?.sub ?? null);
  }

  @Post(":id/send") send(
    @Param("id") id: string,
    @CurrentUser() user: JwtPayload,
    @Body("expectedUpdatedAt") expectedUpdatedAt?: string,
    @Body("keepCredit") keep?: number,
  ) {
    const keepCredit = Number(keep) || undefined; // W-3998: "Issue and pay" says what is being paid
    return this.invoicesService.send(id, { principal: user, expectedUpdatedAt, keepCredit }); // C-2: staff see the credit figures
  }

  /** Send the invoice as an actual email (marks as SENT). Optional `variant`
   * (draft|final) controls which version of the PDF is attached. */
  @Post(":id/send-email")
  sendEmail(
    @Param("id") id: string,
    @Body()
    body: {
      email?: string;
      variant?: string;
      ccRemove?: string[];
      expectedUpdatedAt?: string;
      shownLastSentAt?: string | null; // W-3664: `sendState.lastSentAt` as the page showed it
    },
    @CurrentUser() user: JwtPayload,
  ) {
    const variant =
      body?.variant === "draft" || body?.variant === "final" ? body.variant : undefined;
    // W-1443 (R-239 M1): the private copy goes to the person who pressed Send, never in a support session.
    const copyActorId = user?.impersonatedBy || user?.access ? null : (user?.sub ?? null);
    return this.invoicesService.sendEmail(id, body?.email, variant, user?.sub ?? null, {
      copyActorId,
      principal: user,
      expectedUpdatedAt: body?.expectedUpdatedAt,
      shownLastSentAt: body?.shownLastSentAt,
      // IF-8b: staff pressed Send; the send dialog may have removed CC addresses for this one send
      staffCc: {
        remove: Array.isArray(body?.ccRemove)
          ? body.ccRemove.filter((a): a is string => typeof a === "string").slice(0, 10)
          : undefined,
      },
    });
  }

  /** Send a payment reminder email (does not change invoice status). */
  @Post(":id/send-reminder")
  sendReminder(
    @Param("id") id: string,
    @Body() body: { email?: string },
    @CurrentUser() user: JwtPayload,
  ) {
    // W-1493: a delivered reminder is logged as a contact; in a support session it carries no staff sender.
    return this.reminderEmail.send(
      id,
      body?.email,
      user?.impersonatedBy ? null : (user?.sub ?? null),
    );
  }
  @Post(":id/void") void(
    @Param("id") id: string,
    @Body() dto: VoidInvoiceDto,
    @CurrentUser() user: JwtPayload,
  ) {
    assertReasonGiven(dto?.reason); // W-1504 Flip: a staff void says why; order cancel's in-tx void does not
    return this.invoicesService.voidInvoice(id, user, dto);
  }
  @Post(":id/revert-to-draft")
  @Roles(UserRole.OPERATOR)
  revertToDraft(@Param("id") id: string, @CurrentUser() user: JwtPayload) {
    return this.invoicesService.revertInvoiceToDraft(id, user);
  }

  /** W-1850: moves a DRAFT, order-less invoice to another customer (the one writer of a changed customer). */
  @Post(":id/change-customer")
  @Roles(UserRole.OPERATOR)
  changeCustomer(
    @Param("id") id: string,
    @Body() dto: ChangeInvoiceCustomerDto,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.customerMove.move(id, dto, user);
  }

  @Post(":id/unvoid")
  @Roles(UserRole.OPERATOR)
  unvoid(@Param("id") id: string, @Body() dto: UnvoidInvoiceDto, @CurrentUser() user: JwtPayload) {
    return this.invoicesService.unvoidInvoice(id, user, dto);
  }

  @Post(":id/reopen") reopenInvoice(@Param("id") id: string, @CurrentUser() user: JwtPayload) {
    return this.invoicesService.reopenInvoice(id, user);
  }
  @Post(":id/duplicate") async duplicate(
    @Param("id") id: string,
    @Body() dto: DuplicateInvoiceDto,
    @CurrentUser() user: JwtPayload,
    @Headers("idempotency-key") rawKey?: string,
  ) {
    return keyedInvoice({
      prisma: this.prisma,
      idempotency: this.idempotency,
      key: optionalIdempotencyKey(rawKey),
      scope: "invoiceDuplicate",
      body: { id }, // never the acknowledgement: it is not another copy
      make: async (keyed) => {
        await assertDuplicateTakesNoProducts(this.prisma, id); // W-2587 G1
        return this.invoicesService.duplicate(id, user, dto, keyed);
      },
    });
  }

  @RequirePermission("FINANCE", "ORDERS")
  @Get(":id/pdf")
  async getPdf(
    @Param("id") id: string,
    @CurrentUser() user: JwtPayload,
    @Query("refresh") refresh?: string,
    @Query("variant") variant?: string,
  ) {
    const force = refresh === "1" || refresh === "true";
    const v = variant === "draft" || variant === "final" ? variant : undefined;
    const url = await this.invoicePdfService.getOrGenerate(id, {
      force,
      variant: v,
      access: user.access,
    });
    return { url };
  }

  @Post(":id/write-off")
  writeOff(@Param("id") id: string, @Body() dto: WriteOffDto, @CurrentUser() user: JwtPayload) {
    return this.invoicesService.writeOff(id, dto, user.sub);
  }

  /** W-3625: takes a write-off back; the late payment is then recorded as usual. */
  @Post(":id/reinstate")
  reinstate(@Param("id") id: string, @Body() dto: WriteOffDto, @CurrentUser() user: JwtPayload) {
    return this.invoicesService.reinstate(id, dto, user.sub);
  }

  @Post(":id/payments")
  recordPayment(
    @Param("id") id: string,
    @Body() dto: RecordInvoicePaymentDto,
    @CurrentUser() user: JwtPayload,
    @Headers("idempotency-key") rawIdempotencyKey?: string, // SA-824: optional, as above
  ) {
    return this.invoicesService.recordPayment(id, dto, {
      by: recorderOf(user, "STAFF"), // W-1503 K2a
      idempotencyKey: optionalIdempotencyKey(rawIdempotencyKey),
      refDedupe: refDedupeFromRequest(user, dto), // row 498: the staff "record anyway" flag
    });
  }

  @Patch(":id/payments/:paymentId/void")
  @Roles(UserRole.OPERATOR)
  voidPayment(
    @Param("id") id: string,
    @Param("paymentId") paymentId: string,
    @CurrentUser() user: JwtPayload,
    @Body() body?: VoidPaymentDto,
  ) {
    return this.invoicesService.voidPayment(id, paymentId, user, body);
  }

  /** W-1899: what a staff void of this payment would reopen and whether it needs a reason (read-only). */
  @Get(":id/payments/:paymentId/void-impact")
  getPaymentVoidImpact(@Param("id") id: string, @Param("paymentId") paymentId: string) {
    return this.invoicesService.getPaymentVoidImpact(id, paymentId);
  }

  /** P5-12: advance a CHECK payment through Recorded→Deposited→Cleared→Bounced. */
  @Patch(":id/payments/:paymentId/check-status")
  @Roles(UserRole.OPERATOR)
  setCheckStatus(
    @Param("id") id: string,
    @Param("paymentId") paymentId: string,
    @Body() dto: SetCheckStatusDto,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.invoicesService.setCheckStatus(id, paymentId, dto, user);
  }

  @Patch(":id/payments/:paymentId")
  updatePayment(
    @Param("id") id: string,
    @Param("paymentId") paymentId: string,
    @Body() dto: UpdatePaymentDto,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.invoicesService.updatePayment(id, paymentId, dto, {
      user,
      refDedupe: refDedupeFromRequest(user, dto), // row 752: the staff "record anyway" flag on an edit
    });
  }

  @Post(":id/price-adjustment")
  @Roles(UserRole.OPERATOR)
  applyPriceAdjustment(@Param("id") id: string, @Body() dto: PriceAdjustmentDto) {
    return this.invoicesService.applyPriceAdjustment(id, dto);
  }

  @Delete(":id")
  deleteInvoice(@Param("id") id: string, @CurrentUser() user: JwtPayload) {
    return this.invoicesService.deleteInvoice(id, user);
  }

  @Delete(":id/payments/:paymentId")
  deletePayment(
    @Param("id") id: string,
    @Param("paymentId") paymentId: string,
    @CurrentUser() user: JwtPayload,
    @Body() body?: VoidPaymentDto,
  ) {
    return this.invoicesService.deletePayment(id, paymentId, user, body);
  }
}
