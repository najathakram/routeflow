import { BadRequestException, Injectable, NotFoundException } from "@nestjs/common";
import { InvoiceStatus } from "@prisma/client";
import type { CollectionOutcomeValue, ContactChannelValue } from "@routeflow/types";
import { PrismaService } from "../prisma/prisma.service";

/** Matches the raw CHECK "CollectionEntry_note_length". */
export const COLLECTION_NOTE_MAX = 1000;
// A type-only import: the API never value-imports @routeflow/types (compiled-API boot guard). Parity is pinned in the spec.
export const CONTACT_CHANNELS = [
  "CALL",
  "EMAIL",
  "SMS",
  "VISIT",
] as const satisfies readonly ContactChannelValue[];
/** The outcomes a contact can carry; the payment answers (RECEIVED...) belong to W-1490. */
export const CONTACT_OUTCOMES = [
  "NO_ANSWER",
  "LEFT_MESSAGE",
  "WILL_PAY",
  "PAID_ALREADY",
  "DISPUTED",
  "OTHER",
] as const satisfies readonly CollectionOutcomeValue[];
export const DEFAULT_CONTACT_PAGE = 25;

export interface LogContactInput {
  customerId: string;
  invoiceId?: string;
  channel: ContactChannelValue;
  outcome?: (typeof CONTACT_OUTCOMES)[number];
  note?: string;
}
export interface ContactListInput {
  customerId?: string;
  invoiceId?: string;
  limit?: number;
  offset?: number;
}

/**
 * W-1982 (W-1493 slice 1): the one writer of the collections log. This slice turns on kind CONTACT only; later slices
 * add their kinds here. Every read and write is scoped to the request's tenant.
 */
@Injectable()
export class FollowUpService {
  constructor(private readonly prisma: PrismaService) {}

  private tenantId(): string {
    const id = this.prisma.getTenantId();
    if (!id) throw new BadRequestException("the contact log needs a tenant context");
    return id;
  }

  async logContact(userId: string, input: LogContactInput) {
    const tenantId = this.tenantId();
    const note = input.note ?? "";
    if (note.length > COLLECTION_NOTE_MAX)
      throw new BadRequestException(`note is at most ${COLLECTION_NOTE_MAX} characters`);
    const customer = await this.prisma.customer.findFirst({
      where: { id: input.customerId, tenantId, deletedAt: null },
      select: { id: true },
    });
    if (!customer) throw new NotFoundException("Customer not found");
    if (input.invoiceId) {
      const inv = await this.prisma.invoice.findFirst({
        where: { id: input.invoiceId, tenantId },
        select: { customerId: true, status: true },
      });
      if (!inv) throw new NotFoundException("Invoice not found");
      if (inv.customerId !== customer.id)
        throw new BadRequestException("that invoice belongs to another customer");
      if (inv.status === InvoiceStatus.VOID)
        throw new BadRequestException("a voided invoice has nothing to collect");
    }
    return this.prisma.tenantTransaction(async (tx) => {
      const row = await tx.collectionEntry.create({
        data: {
          tenantId,
          customerId: customer.id,
          invoiceId: input.invoiceId ?? null,
          kind: "CONTACT",
          channel: input.channel,
          outcome: input.outcome ?? null,
          note,
          userId,
        },
      });
      // The customer's last-contact projection (the later duplicate-outreach guard reads it). Insert if missing, then
      // move it forward only: a slower, older write never rolls back the time or the user.
      await tx.customerCollectionState.upsert({
        where: { customerId: customer.id },
        create: {
          tenantId,
          customerId: customer.id,
          lastContactAt: row.createdAt,
          lastContactById: userId,
        },
        update: {},
      });
      await tx.customerCollectionState.updateMany({
        where: {
          customerId: customer.id,
          tenantId,
          OR: [{ lastContactAt: null }, { lastContactAt: { lt: row.createdAt } }],
        },
        data: { lastContactAt: row.createdAt, lastContactById: userId },
      });
      return row;
    });
  }

  /** Newest first. A customer list holds the customer's invoice entries too. */
  async list(input: ContactListInput) {
    const tenantId = this.tenantId();
    if (!input.customerId && !input.invoiceId)
      throw new BadRequestException("pass customerId or invoiceId");
    const limit = input.limit ?? DEFAULT_CONTACT_PAGE;
    const rows = await this.prisma.collectionEntry.findMany({
      where: {
        tenantId,
        ...(input.customerId ? { customerId: input.customerId } : {}),
        ...(input.invoiceId ? { invoiceId: input.invoiceId } : {}),
      },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      skip: input.offset ?? 0,
      take: limit + 1,
    });
    return { rows: rows.slice(0, limit), hasMore: rows.length > limit };
  }
}
