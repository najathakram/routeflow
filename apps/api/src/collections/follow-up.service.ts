import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import {
  CollectionOutcome,
  ContactChannel,
  InvoiceStatus,
  UserRole,
  UserStatus,
} from "@prisma/client";
import { roundMoney } from "@routeflow/pricing";
import { parseCalendarDay } from "../common/calendar-date";
import { PrismaService } from "../prisma/prisma.service";
import { lastContactsOf, SUPPORT_SENDER } from "./follow-up-worklist";

/** Matches the raw CHECK "CollectionEntry_note_length". */
export const COLLECTION_NOTE_MAX = 1000;
export const CONTACT_CHANNELS = Object.values(ContactChannel);
/** An allow-list: a value W-1490 or a later slice adds to CollectionOutcome is not a contact outcome until it is listed here. */
export const CONTACT_OUTCOMES: readonly CollectionOutcome[] = [
  CollectionOutcome.NO_ANSWER,
  CollectionOutcome.LEFT_MESSAGE,
  CollectionOutcome.WILL_PAY,
  CollectionOutcome.PAID_ALREADY,
  CollectionOutcome.DISPUTED,
  CollectionOutcome.OTHER,
];
export const DEFAULT_CONTACT_PAGE = 25;
/** W-1984: the longest dispute reason or resolution note. */
export const DISPUTE_TEXT_MAX = 500;

/** The latest day a promise may name: one year after the tenant's day (the web date field uses the same bound). */
export function promiseLatestDay(today: string): string {
  const [y, m, d] = today.split("-").map(Number);
  return new Date(Date.UTC(y + 1, m - 1, d)).toISOString().slice(0, 10);
}

export interface LogContactInput {
  customerId: string;
  invoiceId?: string;
  channel: ContactChannel;
  outcome?: CollectionOutcome;
  note?: string;
}
export interface RecordPromiseInput {
  invoiceId: string;
  amount: number;
  /** The promised calendar day, YYYY-MM-DD, on the tenant clock. */
  date: string;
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

  /** `userId` null: a send made inside a support session carries no staff sender (as the send-email route does). */
  async logContact(userId: string | null, input: LogContactInput) {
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
      // The customer's last-contact projection (the later duplicate-outreach guard reads it). Insert if missing (ON CONFLICT DO NOTHING, tenant in the row), then
      // move it forward only: a slower, older write never rolls back the time or the user.
      await tx.customerCollectionState.createMany({
        data: [
          {
            tenantId,
            customerId: customer.id,
            lastContactAt: row.createdAt,
            lastContactById: userId,
          },
        ],
        skipDuplicates: true,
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

  /** An invoice that can be chased, with its customer; 404 when it is not this tenant's. */
  private async chasableInvoice(tenantId: string, invoiceId: string) {
    const inv = await this.prisma.invoice.findFirst({
      where: { id: invoiceId, tenantId },
      select: { customerId: true, status: true },
    });
    if (!inv) throw new NotFoundException("Invoice not found");
    return inv;
  }

  /** A chasable invoice that still owes: PAID, VOID and WRITTEN_OFF have nothing left to collect (409). */
  private async owingInvoice(tenantId: string, invoiceId: string) {
    const inv = await this.chasableInvoice(tenantId, invoiceId);
    if (
      inv.status === InvoiceStatus.PAID ||
      inv.status === InvoiceStatus.VOID ||
      inv.status === InvoiceStatus.WRITTEN_OFF
    )
      throw new ConflictException("that invoice has nothing left to collect");
    return inv;
  }

  /**
   * W-1983: record a promise to pay. One live promise per invoice: a second one replaces the first (both stay in the
   * log). `today` is the tenant's calendar day, passed in by the caller (it holds the zone). Moves no money.
   */
  async recordPromise(userId: string, input: RecordPromiseInput, today: string) {
    const tenantId = this.tenantId();
    if (!parseCalendarDay(input.date))
      throw new BadRequestException("date must be a calendar day, YYYY-MM-DD");
    if (input.date < today) throw new BadRequestException("a promise date cannot be in the past");
    if (input.date > promiseLatestDay(today))
      throw new BadRequestException("a promise date cannot be more than a year ahead");
    const inv = await this.owingInvoice(tenantId, input.invoiceId);
    const promiseAmount = roundMoney(input.amount);
    const promiseDate = new Date(`${input.date}T00:00:00.000Z`);
    return this.prisma.tenantTransaction(async (tx) => {
      const row = await tx.collectionEntry.create({
        data: {
          tenantId,
          customerId: inv.customerId,
          invoiceId: input.invoiceId,
          kind: "PROMISE",
          promiseAmount,
          promiseDate,
          userId,
        },
      });
      await tx.invoiceFollowUpState.createMany({
        data: [{ tenantId, invoiceId: input.invoiceId }],
        skipDuplicates: true,
      });
      await tx.invoiceFollowUpState.updateMany({
        where: { tenantId, invoiceId: input.invoiceId },
        data: { promiseAmount, promiseDate },
      });
      return row;
    });
  }

  /** W-1983: clear the live promise by hand. Clearing when none is live is a no-op. */
  async clearPromise(userId: string, invoiceId: string) {
    const tenantId = this.tenantId();
    const inv = await this.chasableInvoice(tenantId, invoiceId);
    const state = await this.prisma.invoiceFollowUpState.findFirst({
      where: { tenantId, invoiceId },
      select: { promiseDate: true },
    });
    if (!state?.promiseDate) return { cleared: false };
    await this.prisma.tenantTransaction(async (tx) => {
      await tx.invoiceFollowUpState.updateMany({
        where: { tenantId, invoiceId },
        data: { promiseAmount: null, promiseDate: null },
      });
      await tx.collectionEntry.create({
        data: { tenantId, customerId: inv.customerId, invoiceId, kind: "PROMISE_CLEARED", userId },
      });
    });
    return { cleared: true };
  }

  /**
   * W-1984: open a dispute: a staff flag only, it moves no money and changes no balance, statement or aging figure.
   * One open dispute per invoice (409); the claim is one conditional update, so two racing opens cannot both win.
   */
  async openDispute(userId: string, input: { invoiceId: string; reason: string }) {
    const tenantId = this.tenantId();
    const reason = input.reason.trim();
    if (!reason) throw new BadRequestException("a reason is required");
    if (reason.length > DISPUTE_TEXT_MAX)
      throw new BadRequestException(`reason is at most ${DISPUTE_TEXT_MAX} characters`);
    const inv = await this.owingInvoice(tenantId, input.invoiceId);
    return this.prisma.tenantTransaction(async (tx) => {
      await tx.invoiceFollowUpState.createMany({
        data: [{ tenantId, invoiceId: input.invoiceId }],
        skipDuplicates: true,
      });
      const claimed = await tx.invoiceFollowUpState.updateMany({
        where: { tenantId, invoiceId: input.invoiceId, disputeOpenedAt: null },
        data: { disputeOpenedAt: new Date(), disputeReason: reason },
      });
      if (claimed.count === 0)
        throw new ConflictException("that invoice already has an open dispute");
      return tx.collectionEntry.create({
        data: {
          tenantId,
          customerId: inv.customerId,
          invoiceId: input.invoiceId,
          kind: "DISPUTE_OPENED",
          note: reason,
          userId,
        },
      });
    });
  }

  /** W-1984: resolve the open dispute with a note (the undo). None open is a no-op. A paid invoice can still be resolved. */
  async resolveDispute(userId: string, invoiceId: string, note: string) {
    const tenantId = this.tenantId();
    const text = note.trim();
    if (!text) throw new BadRequestException("a resolution note is required");
    if (text.length > DISPUTE_TEXT_MAX)
      throw new BadRequestException(`note is at most ${DISPUTE_TEXT_MAX} characters`);
    const inv = await this.chasableInvoice(tenantId, invoiceId);
    return this.prisma.tenantTransaction(async (tx) => {
      const cleared = await tx.invoiceFollowUpState.updateMany({
        where: { tenantId, invoiceId, disputeOpenedAt: { not: null } },
        data: { disputeOpenedAt: null, disputeReason: null },
      });
      if (cleared.count === 0) return { resolved: false };
      await tx.collectionEntry.create({
        data: {
          tenantId,
          customerId: inv.customerId,
          invoiceId,
          kind: "DISPUTE_RESOLVED",
          note: text,
          userId,
        },
      });
      return { resolved: true };
    });
  }

  /**
   * W-1985: assign, change or clear (null) the customer's collector. A collector is an ACTIVE operator or admin of this
   * business. The same collector again is a no-op (nothing logged); a change logs COLLECTOR_ASSIGNED with old and new
   * in the note. Two staff changing at once: the second gets a 409 (compare-and-set) and logs nothing. Moves no money.
   */
  async setCollector(userId: string, customerId: string, collectorUserId: string | null) {
    const tenantId = this.tenantId();
    const customer = await this.prisma.customer.findFirst({
      where: { id: customerId, tenantId, deletedAt: null },
      select: { id: true },
    });
    if (!customer) throw new NotFoundException("Customer not found");
    if (collectorUserId) {
      const staff = await this.prisma.user.findFirst({
        where: {
          id: collectorUserId,
          tenantId,
          status: UserStatus.ACTIVE,
          role: { in: [UserRole.OPERATOR, UserRole.TENANT_ADMIN] },
        },
        select: { id: true },
      });
      if (!staff)
        throw new BadRequestException(
          "the collector must be an active staff member of this business",
        );
    }
    return this.prisma.tenantTransaction(async (tx) => {
      await tx.customerCollectionState.createMany({
        data: [{ tenantId, customerId }],
        skipDuplicates: true,
      });
      const before = await tx.customerCollectionState.findFirst({
        where: { tenantId, customerId },
        select: { collectorUserId: true },
      });
      const from = before?.collectorUserId ?? null;
      if (from === collectorUserId) return { changed: false, collectorUserId };
      // Compare-and-set: only if the collector is still `from`, so the logged from/to stays true under a race.
      const swapped = await tx.customerCollectionState.updateMany({
        where: { tenantId, customerId, collectorUserId: from },
        data: { collectorUserId },
      });
      if (swapped.count === 0)
        throw new ConflictException(
          "Someone else just changed this collector. The list is updated: pick again.",
        );
      await tx.collectionEntry.create({
        data: {
          tenantId,
          customerId,
          kind: "COLLECTOR_ASSIGNED",
          note: JSON.stringify({ from, to: collectorUserId }),
          userId,
        },
      });
      return { changed: true, collectorUserId };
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
    const page = rows.slice(0, limit);
    // W-1493 PR-3: the senders' usernames, read within this tenant only (an id from another business reads null).
    const senderIds = [...new Set(page.map((r) => r.userId).filter((id): id is string => !!id))];
    const users = senderIds.length
      ? await this.prisma.user.findMany({
          where: { tenantId, id: { in: senderIds } },
          select: { id: true, username: true },
        })
      : [];
    const names = new Map(users.map((u) => [u.id, u.username]));
    const lastContact = input.customerId
      ? ((await lastContactsOf(this.prisma, tenantId, [input.customerId])).get(input.customerId) ??
        null)
      : undefined;
    return {
      rows: page.map((r) => ({
        ...r,
        by: r.userId ? (names.get(r.userId) ?? null) : SUPPORT_SENDER,
      })),
      hasMore: rows.length > limit,
      ...(lastContact === undefined ? {} : { lastContact }),
    };
  }
}
