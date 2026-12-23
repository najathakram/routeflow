import {
  Body,
  ConflictException,
  Controller,
  NotFoundException,
  Optional,
  Param,
  Post,
  UseGuards,
} from "@nestjs/common";
import { UserRole } from "@prisma/client";
import type { IssueSaleResult } from "@routeflow/types";
import { CurrentUser } from "../auth/decorators/current-user.decorator";
import { Roles } from "../auth/decorators/roles.decorator";
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard";
import { RolesGuard } from "../auth/guards/roles.guard";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { OperatorPermissionsService } from "../auth/permissions/operator-permissions.service";
import { RequirePermission } from "../auth/permissions/permission.decorators";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { requireTenantContext } from "../common/require-tenant-context";
import { assertInvoiceCurrent } from "../invoices/invoice-current";
import { clearIssuedRunError } from "../recurring-invoices/recurring-run-issued";
import { IssueSaleDto } from "./dto/issue-sale.dto";
import { finalizeInvoiceFirstSale } from "./invoice-first-sale";
import { assertInvoiceFirstSaleDoor } from "./invoice-first-sale-gate";
import {
  assertNotWaitingForStop,
  readIssuableSale,
  STOP_ORDER_SELECT,
} from "./invoice-issue-offer";
import { assertRevisionCurrent } from "./locked-edit-guards";
import { OrdersService } from "./orders.service";

const notAvailable = () =>
  new ConflictException({
    code: API_ERROR_CODES.INVOICE_ISSUE_NOT_AVAILABLE,
    message: "This invoice can't be issued from here.",
  });

/**
 * W-2627: issue a saved invoice-first draft from its invoice. It is `POST /orders/sell/finalize` with the key read from
 * the invoice's own order (the client never sends one), so roles, permissions and the door are finalize's. It lives with
 * OrdersModule because the finalize is OrdersService's (no module cycle).
 */
@RequirePermission("ORDERS", "FINANCE")
@Controller("invoices")
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(UserRole.OPERATOR)
export class InvoiceIssueSaleController {
  constructor(
    private readonly orders: OrdersService,
    @Optional() private readonly permissions?: OperatorPermissionsService,
  ) {}

  @Post(":id/issue-sale")
  async issueSale(
    @Param("id") id: string,
    @Body() dto: IssueSaleDto,
    @CurrentUser() user: JwtPayload,
  ) {
    const { prisma, featureConfig, invoicesService } = this.orders;
    requireTenantContext(prisma);
    const db = prisma.forTenant();
    const read = () =>
      db.invoice.findFirst({
        where: { id },
        select: { id: true, orderId: true, status: true, updatedAt: true },
      });
    const invoice = await read();
    if (!invoice) throw new NotFoundException("Invoice not found");
    const sale = await readIssuableSale(db, invoice);
    if (!sale) {
      const where = { id: invoice.orderId ?? "" };
      const order = await db.order.findUnique({ where, select: STOP_ORDER_SELECT });
      await assertNotWaitingForStop(prisma, order); // W-2860: out with a driver: the answer is the stop
      throw notAvailable();
    }
    await assertInvoiceFirstSaleDoor(
      { permissions: this.permissions, featureConfig, prisma },
      user,
      sale.key,
    );
    let leftAsDraft: IssueSaleResult["leftAsDraft"];
    if (!sale.done) {
      const { expectedUpdatedAt, expectedOrderRevisionNumber: revision, ...ack } = dto;
      try {
        await finalizeInvoiceFirstSale(this.orders, user, sale.key, ack, {
          // Under the sale lock: a second press finds the sale done; any other change makes the page stale.
          check: async () => {
            const current = await read(); // voided or discarded while this waited: not available
            const under = current && (await readIssuableSale(db, current));
            if (!under) throw notAvailable();
            if (under.done) return;
            assertInvoiceCurrent(current, expectedUpdatedAt);
            await assertRevisionCurrent(db, current.orderId!, revision);
          },
          expectedRevision: revision,
          onLeftAsDraft: (drafts) => (leftAsDraft = drafts),
        });
      } catch (err) {
        if (!(await read())) throw notAvailable(); // discarded while this ran
        throw err;
      }
    }
    await clearIssuedRunError(db, sale.key); // W-2609: also when a second press finds the sale done
    const issued = await invoicesService.findOne(id, user);
    return leftAsDraft?.length ? { ...issued, leftAsDraft } : issued;
  }
}
