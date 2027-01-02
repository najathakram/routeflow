import { ForbiddenException, NotFoundException } from "@nestjs/common";
import { InvoiceStatus, UserRole } from "@prisma/client";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import type { PrismaService } from "../prisma/prisma.service";
import type { SystemConfigService } from "../system-config/system-config.service";
import type { FeatureConfigService } from "../billing/feature-config.service";
import type { EntitlementsService } from "../billing/entitlements.service";
import { redactUpsellForCustomer } from "../common/upsell-redaction";
import { invoiceDetailFor } from "../common/staff-only-fields";
import { withNsfFeeVisible } from "./nsf-fee-invoice";
import { discountModeOf } from "../common/discount-tax-mode";
import {
  HANDOVER_SOLD_BY_SELECT,
  seesHandOverStamp,
  stampHandedOverBy,
} from "../orders/handover-stamp";
import * as acct from "../customers/invoice-account-balance"; // SA-1197: the invoice account block
import { withNoLongerFits } from "./confirmed-basis";
import * as du from "./invoice-display-unit"; // SA-827 display units
import { discountEndsOf } from "./correction/follow-invoice-lines";
import { linesOffered } from "./correction/mirror-door";
import { BILL_TO_ADDRESS_ORDER, invoiceAddresses } from "./invoice-bill-to";
import { deriveInvoiceDetailFields } from "./invoice-detail-read";
import { creditedLineIdsOf, invoiceStaffDetailFields } from "./invoice-edit-policy";
import { readInvoiceLayout } from "./invoice-layout";
import { invoiceLinesInOrder } from "./invoice-line-position";
import { dropForeignParents, LINE_NAME_PRODUCT_SELECT, withFamilyNames } from "./invoice-line-name";
import * as iGate from "./invoice-restriction-gate";
import { revisionFieldsOf } from "./invoice-revisions";
import { ownNotes } from "./invoice-moved-from";
import { listRowFlags } from "./invoice-row-flags";
import { resolveInvoiceVariant } from "./invoice-stage";
import { seesStaffNote } from "./invoice-staff-note";
import { bookedLossOf } from "./invoice-write-off";
import { stampNewPricePack } from "./loose-line-pack";
import { movedPricesOf } from "./moved-prices";
import { sumConfirmed } from "./payment-predicates";
import { goneCreditUses } from "./payment-void-tx";
import { resolvePendingMirror } from "./pending-mirror";
import { onlinePaymentGroups } from "../payment-requests/online-payment-kind";
import { latestEditRevisionNumber } from "../orders/order-revisions";

/**
 * Moved verbatim out of `invoices.service.ts` (size ratchet, W-1898). `InvoicesService.findOne` is a
 * thin delegate, so its controller and specs are unchanged. The tenant-defaults lookup is passed in
 * (it stays a private service method shared with create/update).
 */
export interface InvoiceFindOneDeps {
  prisma: PrismaService;
  systemConfig: SystemConfigService;
  featureConfig?: FeatureConfigService;
  entitlements: EntitlementsService;
  resolveTenantInvoiceDefaults: () => Promise<{ timezone: string | null }>;
}

export async function findInvoiceOne(deps: InvoiceFindOneDeps, id: string, user?: JwtPayload) {
  const inv = await deps.prisma.forTenant().invoice.findUnique({
    omit: { staffNote: !seesStaffNote(user) }, // W-3530
    where: { id }, // discount-source: exempt (selects order.createdAt and estimate.createdAt below, for discountModeOf(inv))
    include: {
      customer: {
        select: {
          id: true,
          isWalkIn: true, // SA-1197 C7: the account block fails closed without it
          isTaxExempt: true, // W-3647: `keptDiscounts` on the page
          businessName: true,
          contactName: true,
          phone: true,
          mobile: true,
          email: true,
          addresses: {
            orderBy: BILL_TO_ADDRESS_ORDER,
            select: { id: true, label: true, line1: true, line2: true, city: true, state: true, zip: true, isDefault: true, addressType: true }, // prettier-ignore
          },
        },
      },
      items: {
        include: {
          components: { orderBy: { position: "asc" } }, // #2717 M3: frozen sub-lines
          product: {
            select: { id: true, unit: true, unitsPerBox: true, ...LINE_NAME_PRODUCT_SELECT },
          },
          // RF-2-lite: surface the regulated category/subcategory NAME so clients can
          // label regulated lines (previously only the trackedCategoryId was returned).
          trackedCategory: {
            select: { id: true, name: true, taxType: true, invoiceTreatment: true },
          },
          trackedSubcategory: { select: { id: true, name: true } },
        },
      },
      payments: {
        orderBy: { createdAt: "desc" },
        include: {
          creditNote: {
            select: {
              id: true,
              creditNoteNumber: true,
              reason: true,
              amount: true,
              amountUsed: true,
              status: true,
            },
          },
        },
      },
      // The web invoice page gates Edit/Send for an order-linked DRAFT until the
      // order is delivered (the "pending mirror"). Surface the order's status here.
      order: {
        select: {
          status: true,
          orderNumber: true,
          fulfillPath: true,
          shippedAt: true,
          // row 342: "Handed over by Pat · main · 11:14 AM" (the cashier relation is staff only)
          registerKey: true,
          deliveredAt: true,
          createdAt: true, // SA-1141: the order is the source of an order-linked invoice's discount mode
          // CQ-26: a counter sale paid at the till shows no terms / due date (the web decides; nothing is stored differently)
          counterSale: true,
          routeRunStopId: true, // W-1913 PR-B: `routed` below (the order sits on a delivery stop)
          ...(seesHandOverStamp(user) ? { soldBy: HANDOVER_SOLD_BY_SELECT } : {}),
        },
      },
      estimate: { select: { createdAt: true } },
    },
  });
  if (!inv) throw new NotFoundException("Invoice not found");
  dropForeignParents(inv.items); // W-2429: another tenant's family name is never composed or sent
  if (user?.role === UserRole.CUSTOMER) {
    const customer = await deps.prisma
      .forTenant()
      .customer.findFirst({ where: { userId: user.sub } });
    if (!customer || inv.customerId !== customer.id) throw new ForbiddenException();
    if (inv.status === InvoiceStatus.DRAFT) throw new NotFoundException("Invoice not found");
    // A customer must never see an upsell's base price on their invoice.
    redactUpsellForCustomer(inv);
    await ownNotes(deps.prisma.forTenant(), inv);
  }
  // Rides the payload (/settings/invoice is staff-only), so a CUSTOMER viewer honours the layout too.
  const layout = await readInvoiceLayout(deps.systemConfig); // + SA-1197: the account block's switch
  stampHandedOverBy(inv.order, user); // row 342: staff only (`invoiceDetailFor` drops `order` for a buyer)
  await iGate.stampOverrideNames(deps.prisma.forTenant(), inv.items, user); // row 510: staff only
  const db = deps.prisma.forTenant();
  if (user && user.role !== UserRole.CUSTOMER) await stampNewPricePack(db, inv.items); // W-3985
  const payments = await withNsfFeeVisible(db, withNoLongerFits(inv).payments); // W-769: each row's derived noLongerFits flag; W-1903: its fee note's flag
  const online = await onlinePaymentGroups(
    db,
    payments.map((p) => p.paymentGroupId),
  );
  return invoiceDetailFor(user, {
    ...inv,
    ...invoiceAddresses(inv), // W-3703
    discountTaxBase: discountModeOf(inv), // SA-1141 R7: the footers read the mode, never the clock
    ...deriveInvoiceDetailFields(
      inv,
      new Date(),
      (await deps.resolveTenantInvoiceDefaults()).timezone,
    ),
    ...(await revisionFieldsOf(db, id)), // IF-2b: revisedAt, and revisionCount (money edits only)
    items: withFamilyNames(
      invoiceLinesInOrder(await du.itemsWithDisplayUnits(db, inv, deps.entitlements)),
    ), // SA-1058; #2717 M3 + SA-827; the order reads the stored text, the family name composes after it
    payments: payments.map((p) => ({ ...p, paidOnline: online.has(p.paymentGroupId ?? "") })), // W-2128: a settled card request wrote it
    routed: inv.order?.routeRunStopId != null, // W-1913 PR-B: read-only; the move dialog asks for a reason and hides from non-admins
    hideOriginalPrice: layout.hideOriginalPrice,
    hidePerPiece: layout.hidePerPiece,
    showCategorySummary: layout.showCategorySummary, // W-1367 PR-3: the page prints the summary only when on
    accountBlock: await acct.detailAccountBlock(deps.prisma, inv, layout), // SA-1197: staff only until PR-2
    accountPlace: layout.accountBalancePlace, // W-3739
    ...listRowFlags(inv), // row 401 paidAtSale + SA-1026 toCollect
    pendingMirror: await resolvePendingMirror(deps.featureConfig, inv.tenantId, inv, inv.order),
    // F3: the server's default PDF stage (a shipment invoice is FINAL); clients read it, never re-derive.
    pdfVariant: await resolveInvoiceVariant(deps.featureConfig, inv.tenantId, inv, inv.order, db),
    // #2088: the tracked send state ("emailed, modified since") and the pre-delivery lock, staff only.
    ...(user?.role === UserRole.CUSTOMER
      ? {}
      : {
          ...(await invoiceStaffDetailFields(deps.prisma, deps.featureConfig, user, inv)), // + SA-1508 editAction / editBlocked
          creditedLineIds: await creditedLineIdsOf(db, inv),
          discountEnds: await discountEndsOf(db, inv), // W-4004
          // a buyer's read comes without a user
          movedPrices:
            user && user.role !== UserRole.DRIVER
              ? await movedPricesOf(deps.prisma, deps.entitlements, inv, user)
              : undefined,
        }),
    // W-3625: what "Take write-off back" will show as owed again, beyond the live payments
    ...(user?.role !== UserRole.CUSTOMER && inv.status === InvoiceStatus.WRITTEN_OFF
      ? {
          goneCredit: sumConfirmed(await goneCreditUses(db, id)),
          bookedLoss: await bookedLossOf(db, id),
        }
      : {}),
    // W-2592: the order's edit revision, sent back as `expectedOrderRevisionNumber` with a line edit before delivery
    ...(user?.role !== UserRole.CUSTOMER && inv.orderId && inv.status === InvoiceStatus.DRAFT
      ? {
          orderRevisionNumber: await latestEditRevisionNumber(db as any, inv.orderId),
          linesEditableBeforeDelivery: deps.featureConfig
            ? await linesOffered(
                { prisma: deps.prisma, featureConfig: deps.featureConfig },
                inv.tenantId,
                inv,
                user,
              )
            : false,
        }
      : {}),
  });
}
