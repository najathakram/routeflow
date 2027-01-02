import { ForbiddenException } from "@nestjs/common";
import { ORDER_LINE_NAME_SELECT, dropForeignParents } from "../invoices/invoice-line-name";
import { ChangeRequestStatus, OrderReviewFlagKind, OrderStatus, UserRole } from "@prisma/client";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { JwtPayload } from "../auth/jwt-payload.interface";
import type { InvoiceLedConfig } from "../invoices/invoice-led";
import { ownNotes } from "../invoices/invoice-moved-from";
import { attachToBill } from "../invoices/remaining-to-bill";
import type { PrismaService } from "../prisma/prisma.service";
import { ordersFor } from "../common/staff-only-fields";
import { ACTIVE_ORDER_STATUSES } from "../common/terminal-order-statuses";
import { ListOrdersDto } from "./dto/list-orders.dto";
import { dateAndShipmentFilters } from "./list-filters";
import { needsReviewWhere } from "./offline/review-flags";

/** OrdersService.findAll, moved verbatim (size ratchet): the paged, role-scoped order list. */
export async function findAllOrdersImpl(
  prisma: PrismaService,
  query: ListOrdersDto,
  user: JwtPayload,
  featureConfig?: InvoiceLedConfig,
) {
  const {
    customerId,
    productId,
    search,
    status,
    statusGroup,
    urgent,
    page = 1,
    limit = 20,
    fulfillPath,
  } = query;
  const skip = (page - 1) * limit;
  const where: any = {};

  if (user.role === UserRole.CUSTOMER) {
    // REG-B131: `deletedAt: null` here — a removal deactivates the user but an access token
    // minted just before it stays valid for up to 15 minutes, so a removed customer's own
    // in-flight session must fall into the existing refusal below.
    const customer = await prisma
      .forTenant()
      .customer.findFirst({ where: { userId: user.sub, deletedAt: null } });
    if (!customer)
      throw new ForbiddenException({
        code: API_ERROR_CODES.CUSTOMER_NOT_LINKED,
        message: "Customer record not found",
      });
    where.customerId = customer.id;
  } else if (customerId) {
    where.customerId = customerId;
  }

  // B144: `search` composes with the role/customerId scope above instead of
  // being swallowed by an `else if` — matches order NUMBER as well as the
  // customer's businessName.
  if (search) {
    where.OR = [
      { orderNumber: { contains: search, mode: "insensitive" } },
      { customer: { businessName: { contains: search, mode: "insensitive" } } },
    ];
  }

  // PR-B: "which orders had this item?" — an AND-ed relation filter, so it
  // narrows whatever customer/status/date filters are already set instead of
  // replacing them. Equality can never match NULL, so ad-hoc unlisted lines
  // (productId = null) are excluded for free.
  if (productId) where.lineItems = { some: { productId } };

  if (status) where.status = status;
  else if (statusGroup === "ACTIVE") where.status = { in: [...ACTIVE_ORDER_STATUSES] };
  if (urgent !== undefined) where.urgent = urgent;
  // Ad-hoc trips + fulfillment mode: filter by ROUTE/SHIP. Omitted ⇒ no where
  // key at all (every existing order stays visible either way).
  if (fulfillPath) where.fulfillPath = fulfillPath;
  Object.assign(
    where,
    dateAndShipmentFilters(query),
    needsReviewWhere(query.needsReview, user, query.needsReview ? prisma.getTenantId() : null),
  );

  const [data, total] = await Promise.all([
    prisma.forTenant().order.findMany({
      where,
      include: {
        customer: { select: { id: true, businessName: true } },
        lineItems: { include: { product: { select: ORDER_LINE_NAME_SELECT } } },
        // P5-11: pending change-request count for the orders-list badge. Filtered relation count
        // — additive; clients that don't know `_count` ignore it.
        _count: {
          select: {
            changeRequests: { where: { status: ChangeRequestStatus.PENDING } },
          },
        },
      },
      skip,
      take: limit,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    }),
    prisma.forTenant().order.count({ where }),
  ]);

  if (user.role === UserRole.CUSTOMER || user.type === "BUYER")
    await ownNotes(prisma.forTenant(), ...data);
  const rows = ordersFor(user, dropForeignParents(data)); // W-2424 / B1211: no other tenant's family name // customer-facing fields only for the customer
  // W-3435: one customer's orders are what "Bill an order" offers, so they say what can be billed
  if (customerId) await attachToBill(prisma.forTenant(), rows, user.role, featureConfig);
  const meta = { total, page, limit, totalPages: Math.ceil(total / limit) };
  // W-1963 C4: the review list also says how many standing orders the credit limit is holding as drafts (staff only).
  if (!where.reviewFlags) return { data: rows, meta };
  const heldForCredit = await prisma.forTenant().order.count({
    where: {
      templateId: { not: null },
      status: OrderStatus.DRAFT,
      reviewFlags: {
        some: {
          tenantId: where.reviewFlags.some.tenantId,
          kind: OrderReviewFlagKind.CREDIT_BLOCKED,
          resolvedAt: null,
        },
      },
    },
  });
  return { data: rows, meta: { ...meta, heldForCredit } };
}
