import { NotFoundException } from "@nestjs/common";
import { InvoiceStatus, Prisma } from "@prisma/client";
import { addressText } from "@routeflow/pricing";
import { writeAuditEvent } from "../audit/audit-event";
import { auditActorOf } from "../audit/request-actor";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import type { PrismaService } from "../prisma/prisma.service";
import type { SaveInvoiceAddressesDto } from "./dto/save-invoice-addresses.dto";
import { BILL_TO_ADDRESS_ORDER, invoiceAddresses, storedAddress } from "./invoice-bill-to";
import { invoiceEditRefusal } from "./invoice-edit-policy";
import { mayEditIssuedInvoice } from "./issued-edit-permission";

/**
 * W-3703: the addresses of this one invoice, on any status (a paid or void one too): they are details, so no money is
 * worked out and neither the customer nor the order changes. A real change writes one History line; the rest nothing.
 */
export async function saveInvoiceAddresses(
  prisma: PrismaService,
  id: string,
  dto: SaveInvoiceAddressesDto,
  user: JwtPayload,
) {
  const tenantId = prisma.getTenantId() as string;
  const mayEditIssued = await mayEditIssuedInvoice(prisma, user, tenantId);
  return prisma.tenantTransaction(async (tx) => {
    await tx.$executeRaw`SELECT id FROM "Invoice" WHERE id = ${id} AND "tenantId" = ${tenantId} FOR UPDATE`;
    const inv = await tx.invoice.findFirst({
      where: { id },
      select: {
        status: true,
        billTo: true,
        shipTo: true,
        customer: { select: { addresses: { orderBy: BILL_TO_ADDRESS_ORDER } } },
      },
    });
    if (!inv) throw new NotFoundException("Invoice not found");
    if (inv.status !== InvoiceStatus.DRAFT && !mayEditIssued)
      throw invoiceEditRefusal({ reason: "NOT_ADMIN" });
    const changed = (["billTo", "shipTo"] as const).filter(
      (key) =>
        dto[key] !== undefined && addressText(dto[key]) !== addressText(storedAddress(inv[key])),
    );
    const now = { ...inv, ...Object.fromEntries(changed.map((key) => [key, { ...dto[key] }])) };
    const texts = (from: typeof inv) =>
      Object.fromEntries(changed.map((key) => [key, addressText(invoiceAddresses(from)[key])]));
    if (changed.length) {
      const data = Object.fromEntries(
        changed.map((key) => [key, dto[key] ? now[key] : Prisma.DbNull]),
      );
      await tx.invoice.update({ where: { id }, data });
      await writeAuditEvent(tx, {
        tenantId,
        action: "invoice.addresses-changed",
        entity: { type: "invoice", id },
        actor: auditActorOf(user),
        before: texts(inv),
        after: texts(now),
        refs: [],
      });
    }
    return { id, ...invoiceAddresses(now) };
  });
}
