import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { assertRefsInTenant } from "../common/assert-refs-in-tenant";
import type { AgentAssignment } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { AuditService } from "../audit/audit.service";
import { writeAuditEvent, type AuditEvent } from "../audit/audit-event";
import { bestEffortLine } from "../audit/best-effort-line";
import { auditActorOf } from "../audit/request-actor";
import {
  addCalendarDays,
  calendarDateFromIso,
  collectedDayOf,
  startOfCalendarDay,
  tenantTodayDay,
} from "../common/calendar-date";
import { tenantTimeZone } from "../common/tenant-time-zone";
import { roundMoney } from "@routeflow/pricing";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { CommissionEngineService } from "./commission-engine.service";
import { COMMISSION_EPS } from "./commission-math";
import {
  AddAgentAssignmentDto,
  AddCustomerCommissionRateDto,
  AddSalesAgentRateDto,
  BulkAgentAssignmentDto,
  CloseAgentAssignmentDto,
  CreateSalesAgentDto,
  ListCommissionAccrualsDto,
  ListSalesAgentsDto,
  RecomputeCommissionsDto,
  UpdateSalesAgentDto,
  UpdateSalesAgentStatusDto,
} from "./sales-agents.controller";

const RACED = "Another assignment change raced this one — reload and retry.";

/** A save that lost a race to an equal row answers with a sentence, not a bare server error. */
async function orConflict<T>(save: PromiseLike<T>, message: string): Promise<T> {
  try {
    return await save;
  } catch (err) {
    if ((err as { code?: string })?.code === "P2002") throw new ConflictException(message);
    throw err;
  }
}

const lastMs = (day: string) => new Date(`${day}T23:59:59.999Z`);
const justBefore = (at: Date) => new Date(at.getTime() - 1);

/** The business's calendar, read once per request. */
type Calendar = { zone: string | null; today: string };

/**
 * Whether a change effective then has to be worked out now: master's "it is in the past", plus the
 * business's today, whose UTC-midnight stamp still lies ahead of the clock east of UTC.
 */
const hasStarted = (from: Date, cal: Calendar) =>
  from.getTime() < Date.now() || collectedDayOf(from, cal.zone) === cal.today;

/**
 * Sales agent records + rates + customer attribution + the accrual ledger
 * (read side). All money re-derives from CommissionAccrual/CommissionAdjustment
 * rows — nothing here is a cached total. Backdated rate/assignment writes
 * trigger CommissionEngineService.recomputeCommissionRange so the ledger stays
 * converged (see the plan's "ledger invariant" section).
 */
@Injectable()
export class SalesAgentsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly commissionEngine: CommissionEngineService,
    private readonly audit: AuditService,
  ) {}

  private async ensureExists(id: string) {
    const agent = await this.prisma.forTenant().salesAgent.findUnique({ where: { id } });
    if (!agent) throw new NotFoundException("Sales agent not found");
    return agent;
  }

  private async ensureActiveAgent(id: string) {
    const agent = await this.ensureExists(id);
    if (agent.deletedAt) throw new BadRequestException("Sales agent has been deleted");
    return agent;
  }

  private async calendar(): Promise<Calendar> {
    const zone = await tenantTimeZone(this.prisma);
    return { zone, today: tenantTodayDay(zone) };
  }

  /** The date as sent, else the business's today. */
  private startFrom(sent: string | undefined, cal: Calendar): Date {
    return sent ? new Date(sent) : startOfCalendarDay(new Date(), cal.zone);
  }

  /** One History line, best effort. Its names are read inside the guard: a line never fails a save. */
  private async historyLine(
    db: any,
    user: JwtPayload,
    agentId: string,
    action: AuditEvent["action"],
    build: () => Promise<Pick<AuditEvent, "before" | "after" | "refs">>,
  ) {
    await bestEffortLine(db, "sales agent", async () =>
      writeAuditEvent(db, {
        tenantId: this.prisma.getTenantId()!,
        actor: auditActorOf(user),
        action,
        entity: { type: "SalesAgent", id: agentId },
        ...(await build()),
      }),
    );
  }

  private async customerRef(db: any, id: string) {
    const customer = await db.customer.findFirst({ where: { id }, select: { businessName: true } });
    return { type: "Customer", id, label: customer?.businessName };
  }

  private async agentName(db: any, id: string): Promise<string | undefined> {
    const agent = await db.salesAgent.findFirst({ where: { id }, select: { name: true } });
    return agent?.name;
  }

  async findAll(query: ListSalesAgentsDto) {
    const where: any = {};
    if (!query.includeDeleted) where.deletedAt = null;
    if (query.status) where.status = query.status;
    if (query.search) {
      where.OR = [
        { name: { contains: query.search, mode: "insensitive" } },
        { email: { contains: query.search, mode: "insensitive" } },
      ];
    }
    const agents = await this.prisma.forTenant().salesAgent.findMany({
      where,
      orderBy: { name: "asc" },
      include: {
        assignments: { where: { effectiveTo: null }, select: { id: true } },
        rates: { orderBy: { effectiveFrom: "desc" }, take: 1 },
      },
    });
    return agents.map(({ assignments, rates, ...agent }: any) => ({
      ...agent,
      openAssignmentCount: assignments.length,
      currentRatePct: rates[0] ? Number(rates[0].ratePct) : null,
    }));
  }

  async create(dto: CreateSalesAgentDto) {
    let rateFrom: Date | null = null;
    if (dto.defaultRatePct != null) {
      rateFrom = dto.rateEffectiveFrom
        ? new Date(dto.rateEffectiveFrom)
        : startOfCalendarDay(new Date(), await tenantTimeZone(this.prisma));
    }
    return this.prisma.tenantTransaction(async (tx) => {
      const agent = await tx.salesAgent.create({
        data: {
          name: dto.name,
          email: dto.email ?? null,
          phone: dto.phone ?? null,
          notes: dto.notes ?? null,
        },
      });
      if (dto.defaultRatePct != null) {
        await tx.salesAgentRate.create({
          data: {
            agentId: agent.id,
            ratePct: dto.defaultRatePct,
            effectiveFrom: rateFrom!,
          },
        });
      }
      return agent;
    });
  }

  async findOne(id: string) {
    const agent = await this.prisma.forTenant().salesAgent.findUnique({
      where: { id },
      include: {
        rates: { orderBy: { effectiveFrom: "desc" } },
        assignments: {
          where: { effectiveTo: null },
          include: { customer: { select: { id: true, businessName: true } } },
        },
      },
    });
    if (!agent) throw new NotFoundException("Sales agent not found");
    const totals = await this.prisma.forTenant().commissionAccrual.aggregate({
      where: { agentId: id },
      _sum: { accruedAmount: true, payableAmount: true, claimedAmount: true },
    });
    return {
      ...agent,
      accrualTotals: {
        accrued: roundMoney(Number(totals._sum.accruedAmount ?? 0)),
        payable: roundMoney(Number(totals._sum.payableAmount ?? 0)),
        claimed: roundMoney(Number(totals._sum.claimedAmount ?? 0)),
      },
    };
  }

  async update(id: string, dto: UpdateSalesAgentDto) {
    await this.ensureActiveAgent(id);
    const data: any = {};
    if (dto.name !== undefined) data.name = dto.name;
    if (dto.email !== undefined) data.email = dto.email;
    if (dto.phone !== undefined) data.phone = dto.phone;
    if (dto.notes !== undefined) data.notes = dto.notes;
    return this.prisma.forTenant().salesAgent.update({ where: { id }, data });
  }

  async updateStatus(id: string, dto: UpdateSalesAgentStatusDto, user: JwtPayload) {
    const agent = await this.ensureActiveAgent(id);
    const data: any = { status: dto.status };
    if (dto.status === "STOPPED_FOR_NEW") {
      data.stopNewBusinessAt = dto.stopNewBusinessAt ? new Date(dto.stopNewBusinessAt) : new Date();
    } else if (agent.status === "STOPPED_FOR_NEW") {
      // Leaving STOPPED_FOR_NEW clears the grandfathering pivot.
      data.stopNewBusinessAt = null;
    }
    const updated = await this.prisma.forTenant().salesAgent.update({ where: { id }, data });
    await this.audit.log({
      tenantId: this.prisma.getTenantId(),
      userId: user.sub,
      action: "salesAgent.status",
      entityType: "SalesAgent",
      entityId: id,
      meta: { from: agent.status, to: dto.status, stopNewBusinessAt: updated.stopNewBusinessAt },
    });
    return updated;
  }

  async remove(id: string) {
    await this.ensureActiveAgent(id);
    const [claimedAccruals, openStatement] = await Promise.all([
      this.prisma.forTenant().commissionAccrual.findMany({
        where: { agentId: id, claimedAmount: { gt: 0 } },
        include: { adjustments: { select: { amount: true } } },
      }),
      // "non-PAID statement" per the plan's DELETE /:id acceptance criterion —
      // PENDING/APPROVED are open financial obligations; VOID is conservatively
      // included too (it's an edge case, and over-blocking a delete is the safe
      // failure mode for money — never data loss, just a manual unblock).
      this.prisma.forTenant().commissionStatement.findFirst({
        where: { agentId: id, status: { not: "PAID" } },
      }),
    ]);
    const hasUnconvergedDrift = claimedAccruals.some((a: any) => {
      const adjTotal = a.adjustments.reduce((s: number, x: any) => s + Number(x.amount), 0);
      const drift = Number(a.payableAmount) - Number(a.claimedAmount) - adjTotal;
      return Math.abs(drift) > COMMISSION_EPS;
    });
    if (hasUnconvergedDrift || openStatement) {
      throw new ConflictException(
        "Cannot delete a sales agent with unconverged claimed commission or a non-paid statement outstanding.",
      );
    }
    return this.prisma.forTenant().salesAgent.update({
      where: { id },
      data: { deletedAt: new Date() },
    });
  }

  /** The new percentage in the row that already starts then, with its History line; null when nothing changes. */
  private async replaceRate(
    table: any,
    row: { id: string; ratePct: unknown },
    agentId: string,
    sentPct: number,
    user: JwtPayload,
    customerId?: string,
  ) {
    const db = this.prisma.forTenant();
    const ratePct = roundMoney(sentPct);
    if (Number(row.ratePct) === ratePct) return null;
    const rate = await table.update({ where: { id: row.id }, data: { agentId, ratePct } });
    await this.historyLine(db, user, agentId, "sales-agent.rate-changed", async () => ({
      before: { ratePct: Number(row.ratePct) },
      after: { ratePct },
      refs: [
        { type: "SalesAgent", id: agentId, label: await this.agentName(db, agentId) },
        ...(customerId ? [await this.customerRef(db, customerId)] : []),
      ],
    }));
    return rate;
  }

  async addRate(agentId: string, dto: AddSalesAgentRateDto, user: JwtPayload) {
    await this.ensureActiveAgent(agentId);
    const effectiveFrom = new Date(dto.effectiveFrom);
    const cal = await this.calendar();
    const db = this.prisma.forTenant();
    // A row for this exact start, today or later, takes the new percentage. A past one is a 409 below.
    const same = await db.salesAgentRate.findFirst({ where: { agentId, effectiveFrom } });
    const replaced = !!same && collectedDayOf(effectiveFrom, cal.zone) >= cal.today;
    let rate;
    if (replaced) {
      rate = await this.replaceRate(db.salesAgentRate, same, agentId, dto.ratePct, user);
      if (!rate) return { rate: same };
    } else {
      rate = await orConflict(
        db.salesAgentRate.create({ data: { agentId, ratePct: dto.ratePct, effectiveFrom } }),
        "A rate already exists for this agent at that effective date/time.",
      );
    }
    if (!replaced && !hasStarted(effectiveFrom, cal)) return { rate };
    const recompute = await this.commissionEngine.recomputeCommissionRange(
      { agentId },
      effectiveFrom,
    );
    return { rate, recompute };
  }

  async removeRate(agentId: string, rateId: string) {
    await this.ensureActiveAgent(agentId);
    const rate = await this.prisma.forTenant().salesAgentRate.findUnique({ where: { id: rateId } });
    if (!rate || rate.agentId !== agentId) throw new NotFoundException("Rate not found");
    if (rate.effectiveFrom.getTime() <= Date.now()) {
      throw new BadRequestException(
        "Only future-dated rates can be removed; past rates are history — insert a correcting row instead.",
      );
    }
    await this.prisma.forTenant().salesAgentRate.delete({ where: { id: rateId } });
    return { deleted: true };
  }

  async addCustomerRate(agentId: string, dto: AddCustomerCommissionRateDto, user: JwtPayload) {
    await this.ensureActiveAgent(agentId);
    const effectiveFrom = new Date(dto.effectiveFrom);
    await assertRefsInTenant(this.prisma, { customerIds: [dto.customerId] });
    const cal = await this.calendar();
    const db = this.prisma.forTenant();
    const same = await db.customerCommissionRate.findFirst({
      where: { customerId: dto.customerId, effectiveFrom },
    });
    const replaced = !!same && collectedDayOf(effectiveFrom, cal.zone) >= cal.today;
    let rate;
    if (replaced) {
      const table = db.customerCommissionRate;
      rate = await this.replaceRate(table, same, agentId, dto.ratePct, user, dto.customerId);
      if (!rate) return { rate: same };
    } else {
      rate = await orConflict(
        db.customerCommissionRate.create({
          data: { customerId: dto.customerId, agentId, ratePct: dto.ratePct, effectiveFrom },
        }),
        "A customer rate already exists at that effective date/time.",
      );
    }
    if (!replaced && !hasStarted(effectiveFrom, cal)) return { rate };
    const recompute = await this.commissionEngine.recomputeCommissionRange(
      { customerId: dto.customerId },
      effectiveFrom,
    );
    return { rate, recompute };
  }

  /**
   * An assignment interval is [effectiveFrom, effectiveTo). Closing the open row
   * at or before its own effectiveFrom inverts it, and an inverted interval
   * covers no date at all — so every accrual the outgoing agent earned would be
   * silently reattributed, with nothing in the row data left to recover the real
   * window from. History is never rewritten here: reject and make the operator
   * correct the existing row explicitly.
   */
  private assertClosesAfterStart(
    open: { effectiveFrom: Date } | null,
    closeAt: Date,
    customerId: string,
  ) {
    if (!open || closeAt.getTime() > open.effectiveFrom.getTime()) return;
    throw new BadRequestException(
      `Customer ${customerId} already has an assignment effective ${open.effectiveFrom.toISOString()}; ` +
        `the new effective date (${closeAt.toISOString()}) must be after it. ` +
        `Correct the existing assignment instead of backdating over it.`,
    );
  }

  /**
   * One customer's move to `agentId`, inside the caller's transaction. A second change on the same
   * business day (today or later) replaces the first: the open row is closed at its own start (just
   * before it, when the new one starts earlier), so it is kept and covers no sale. Every close names the row that was read, so a racing change is
   * refused instead of closed.
   */
  private async assignCustomer(
    tx: any,
    customerId: string,
    agentId: string,
    effectiveFrom: Date,
    dated: boolean,
    cal: Calendar,
    user: JwtPayload,
  ): Promise<{ assignment: AgentAssignment; changed: boolean; replaced: boolean }> {
    const open = await tx.agentAssignment.findFirst({ where: { customerId, effectiveTo: null } });
    const day = collectedDayOf(effectiveFrom, cal.zone);
    const openDay = open && collectedDayOf(open.effectiveFrom, cal.zone);
    // With no date sent, a start on a later day that the clock is already past (tomorrow's stamp, in the evening
    // west of UTC) gives way too: that save has always gone through.
    const started =
      !dated && !!open && openDay! > day && open.effectiveFrom.getTime() <= Date.now();
    const replaced = !!open && day >= cal.today && (openDay === day || started);
    if (replaced && open.agentId === agentId && open.effectiveFrom <= effectiveFrom) {
      return { assignment: open, changed: false, replaced: false };
    }
    if (open) {
      // Today or later compares days: a start saved as last evening's moment can lie after today's stamp.
      const laterDay = day >= cal.today && openDay! < day;
      if (!replaced && !laterDay) {
        this.assertClosesAfterStart(open, effectiveFrom, customerId);
      }
      // The partial unique index (AgentAssignment_open_assignment_key) backstops the create.
      const { count } = await tx.agentAssignment.updateMany({
        where: { id: open.id, effectiveTo: null },
        data: {
          effectiveTo:
            effectiveFrom < open.effectiveFrom
              ? justBefore(open.effectiveFrom)
              : replaced
                ? open.effectiveFrom
                : effectiveFrom,
        },
      });
      if (count === 0) throw new ConflictException(RACED);
    }
    // The new row starts no later than the one it replaces, or that day's sales would lose both agents.
    const from =
      replaced && open.effectiveFrom < effectiveFrom ? open.effectiveFrom : effectiveFrom;
    // The agent before a plan that is replaced early ends at the new start, not at the plan's.
    if (open && from < open.effectiveFrom) {
      await tx.agentAssignment.updateMany({
        where: { customerId, effectiveTo: open.effectiveFrom, effectiveFrom: { lte: from } },
        data: { effectiveTo: from },
      });
    }
    const assignment = await tx.agentAssignment.create({
      data: { customerId, agentId, effectiveFrom: from },
    });
    if (replaced && open.agentId !== agentId) {
      await this.historyLine(tx, user, agentId, "sales-agent.customer-moved", async () => ({
        before: { agent: await this.agentName(tx, open.agentId) },
        after: { agent: await this.agentName(tx, agentId) },
        refs: [await this.customerRef(tx, customerId)],
      }));
    }
    return { assignment, changed: true, replaced };
  }

  async addAssignment(agentId: string, dto: AddAgentAssignmentDto, user: JwtPayload) {
    await this.ensureActiveAgent(agentId);
    await assertRefsInTenant(this.prisma, { customerIds: [dto.customerId] });
    const cal = await this.calendar();
    const effectiveFrom = this.startFrom(dto.effectiveFrom, cal);
    const { assignment, changed, replaced } = await orConflict(
      this.prisma.tenantTransaction((tx) =>
        this.assignCustomer(
          tx,
          dto.customerId,
          agentId,
          effectiveFrom,
          !!dto.effectiveFrom,
          cal,
          user,
        ),
      ),
      RACED,
    );
    if (!changed || (!replaced && !hasStarted(effectiveFrom, cal))) return { assignment };
    const recompute = await this.commissionEngine.recomputeCommissionRange(
      { customerId: dto.customerId },
      assignment.effectiveFrom,
    );
    return { assignment, recompute };
  }

  async addAssignmentsBulk(agentId: string, dto: BulkAgentAssignmentDto, user: JwtPayload) {
    await this.ensureActiveAgent(agentId);
    await assertRefsInTenant(this.prisma, { customerIds: dto.customerIds });
    const cal = await this.calendar();
    const effectiveFrom = this.startFrom(dto.effectiveFrom, cal);
    const dated = !!dto.effectiveFrom;
    // One order for every list, so two bulk changes wait for each other instead of deadlocking. 500 same-day
    // replacements are some 4,500 statements, more than the default 5 s holds.
    const results = await orConflict(
      this.prisma.tenantTransaction(
        async (tx) => {
          const out: Awaited<ReturnType<SalesAgentsService["assignCustomer"]>>[] = [];
          for (const id of [...dto.customerIds].sort()) {
            out.push(await this.assignCustomer(tx, id, agentId, effectiveFrom, dated, cal, user));
          }
          return out;
        },
        { timeout: 30_000 },
      ),
      RACED,
    );
    const assignments = results.map((r) => r.assignment);
    const due = results.some((r) => r.replaced) || hasStarted(effectiveFrom, cal);
    if (!due || !results.some((r) => r.changed)) return { assignments };
    // agentId scope covers every customer now assigned to this agent — including
    // the ones just bulk-assigned — so one recompute call suffices for the batch.
    const recompute = await this.commissionEngine.recomputeCommissionRange(
      { agentId },
      new Date(Math.min(...assignments.map((a) => a.effectiveFrom.getTime()))),
    );
    return { assignments, recompute };
  }

  private findOpenRow(customerId: string) {
    return this.prisma.forTenant().agentAssignment.findFirst({
      where: { customerId, effectiveTo: null },
      select: { id: true, agentId: true, effectiveFrom: true },
    });
  }

  /** End found another row than the one it was for, or none: read again and say which. */
  private async endMissed(dto: CloseAgentAssignmentDto): Promise<{ closed: number }> {
    const open = await this.findOpenRow(dto.customerId);
    if (open) {
      const agentName = await this.agentName(this.prisma.forTenant(), open.agentId);
      // `agentName` is what the page reads: it shows its own copy of this sentence.
      throw new ConflictException({
        message: `${agentName} is the agent now. Check, then try again.`,
        agentName,
      });
    }
    // The page's row is gone: somebody ended it already, which is what the person wanted.
    if (dto.assignmentId) return { closed: 0 };
    throw new NotFoundException("No open assignment found for this customer");
  }

  async closeAssignment(dto: CloseAgentAssignmentDto) {
    const open = await this.findOpenRow(dto.customerId);
    // Given away and back since the page was read: the person still sees the agent they are ending.
    const shown =
      !open || !dto.assignmentId || open.id === dto.assignmentId
        ? open
        : await this.prisma.forTenant().agentAssignment.findFirst({
            where: { id: dto.assignmentId, customerId: dto.customerId, agentId: open.agentId },
            select: { effectiveFrom: true },
          });
    if (!open || !shown) return this.endMissed(dto);
    const now = new Date();
    const zone = await tenantTimeZone(this.prisma);
    const today = tenantTodayDay(zone, now);
    const sent = dto.effectiveTo ? new Date(dto.effectiveTo) : null;
    const start = open.effectiveFrom;
    const startDay = collectedDayOf(start, zone);
    const yesterday = calendarDateFromIso(addCalendarDays(startOfCalendarDay(now, zone), -1));
    // The page asks to undo a same-day start; yesterday = the question was confirmed past midnight.
    const undo = !!dto.assignmentId && sent?.getTime() === shown.effectiveFrom.getTime();
    // Only the day the page asked about: a newer row that starts earlier is ended, not undone.
    const shownDay = collectedDayOf(shown.effectiveFrom, zone);
    const recent = [today, yesterday];
    if (undo && recent.includes(startDay) && shownDay <= startDay) {
      const back = lastMs(startDay);
      const closed = await this.prisma.tenantTransaction(async (tx) => {
        const { count } = await tx.agentAssignment.updateMany({
          where: { id: open.id, effectiveTo: null },
          data: { effectiveTo: justBefore(start) },
        });
        // Whoever was taken over ends exactly at this start, also an agent given and replaced that same day
        // (the newest counts). An End, an undone row and a plan replaced early never do.
        if (count) {
          await tx.agentAssignment.updateMany({
            where: {
              customerId: dto.customerId,
              effectiveTo: start,
              effectiveFrom: { lte: start },
            },
            data: { effectiveTo: back },
          });
        }
        return count;
      });
      if (!closed) return this.endMissed(dto);
      const recompute = await this.commissionEngine.recomputeCommissionRange(
        { customerId: dto.customerId },
        new Date(Math.min(start.getTime(), back.getTime())),
      );
      return { closed, recompute };
    }
    // No date sent: the agent keeps the business's today and none of tomorrow. A start saved as a
    // moment already past that point (rows from before this) still ends now, as it could before.
    // An undo that comes too late, or meets a later start, is a plain End too: nobody typed that date.
    // One that lands on the shown day stops just before it: only a takeover ends exactly at a start.
    const before = undo && sent ? justBefore(sent) : sent;
    const typed = undo && (sent! <= start || !recent.includes(shownDay)) ? null : before;
    const end = lastMs(today);
    const effectiveTo =
      typed ?? (open.effectiveFrom >= end && open.effectiveFrom <= now ? now : end);
    this.assertClosesAfterStart(open, effectiveTo, dto.customerId);
    const result = await this.prisma.forTenant().agentAssignment.updateMany({
      where: { id: open.id, effectiveTo: null },
      data: { effectiveTo },
    });
    if (result.count === 0) return this.endMissed(dto);
    // A default end still recomputes, as it always has: sales already dated tomorrow leave the agent.
    if (typed && !undo && effectiveTo.getTime() >= Date.now()) return { closed: result.count };
    // A backdated close is an attribution change like any other backdate — sweep
    // it through the same recompute path so invoices in the backdated window
    // zero-target the agent who lost the customer (acceptance criterion #11).
    const recompute = await this.commissionEngine.recomputeCommissionRange(
      { customerId: dto.customerId },
      effectiveTo,
    );
    return { closed: result.count, recompute };
  }

  /**
   * Read side for the customer-page "agent box" and the mobile parity row:
   * the OPEN assignment (effectiveTo IS NULL — at most one, enforced by the
   * AgentAssignment_open_assignment_key partial unique index) plus the
   * customer's currently-effective per-customer rate. Display-only — the
   * engine resolves rates per-invoice on basisDate; this is "as of now".
   */
  async currentAssignment(customerId: string) {
    const assignment = await this.prisma.forTenant().agentAssignment.findFirst({
      where: { customerId, effectiveTo: null },
      include: { agent: { select: { id: true, name: true, status: true, deletedAt: true } } },
    });
    const rate = await this.prisma.forTenant().customerCommissionRate.findFirst({
      where: { customerId, effectiveFrom: { lte: new Date() } },
      orderBy: { effectiveFrom: "desc" },
      select: { ratePct: true, effectiveFrom: true },
    });
    const today = tenantTodayDay(await tenantTimeZone(this.prisma), new Date());
    // W-3123: nobody open covers today, but an ended row still does. `gt`: a takeover ends exactly at today's start.
    const keepsToday =
      assignment && assignment.effectiveFrom <= lastMs(today)
        ? null
        : await this.prisma.forTenant().agentAssignment.findFirst({
            where: {
              customerId,
              effectiveFrom: { lte: lastMs(today) },
              effectiveTo: { gt: new Date(today) },
            },
            orderBy: [{ effectiveFrom: "desc" }, { createdAt: "desc" }],
            select: { agent: { select: { name: true } } },
          });
    return {
      todayAgent: keepsToday?.agent.name ?? null,
      assignment: assignment
        ? { id: assignment.id, effectiveFrom: assignment.effectiveFrom, agent: assignment.agent }
        : null,
      customerRatePct: rate ? Number(rate.ratePct) : null,
    };
  }

  async getAccruals(agentId: string, query: ListCommissionAccrualsDto) {
    await this.ensureExists(agentId);
    const page = query.page ?? 1;
    const limit = query.limit ?? 50;
    const where: any = { agentId };
    if (query.status) where.status = query.status;
    if (query.from || query.to) {
      where.basisDate = {};
      if (query.from) where.basisDate.gte = new Date(query.from);
      if (query.to) where.basisDate.lte = new Date(query.to);
    }
    const [rows, total] = await Promise.all([
      this.prisma.forTenant().commissionAccrual.findMany({
        where,
        orderBy: [{ basisDate: "desc" }, { createdAt: "desc" }, { id: "desc" }],
        skip: (page - 1) * limit,
        take: limit,
        include: {
          invoice: { select: { id: true, invoiceNumber: true } },
          customer: { select: { id: true, businessName: true } },
          adjustments: { select: { amount: true } },
        },
      }),
      this.prisma.forTenant().commissionAccrual.count({ where }),
    ]);
    const items = rows.map(({ adjustments, ...row }: any) => {
      const adjustmentsTotal = roundMoney(
        adjustments.reduce((s: number, a: any) => s + Number(a.amount), 0),
      );
      const drift = roundMoney(
        Number(row.payableAmount) - Number(row.claimedAmount) - adjustmentsTotal,
      );
      return { ...row, adjustmentsTotal, drift };
    });
    return { items, total, page, limit };
  }

  async recompute(agentId: string, dto: RecomputeCommissionsDto) {
    await this.ensureExists(agentId);
    return this.commissionEngine.recomputeCommissionRange({ agentId }, new Date(dto.fromDate));
  }
}
