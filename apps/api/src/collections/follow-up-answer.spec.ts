import { BadRequestException, ConflictException, NotFoundException } from "@nestjs/common";
import { CollectionOutcome } from "@prisma/client";
import { FollowUpService, ANSWER_OUTCOMES } from "./follow-up.service";

/** W-2355 PR 1: the stored answers Review later and Not received, and Bring back. */
const TODAY = "2026-12-18";
const CREATED = new Date("2026-12-18T15:00:00.000Z");

function harness(invoice: Record<string, unknown> | null = { customerId: "c1", status: "SENT" }) {
  const tx = {
    collectionEntry: {
      create: jest.fn().mockResolvedValue({ id: "e1", createdAt: CREATED }),
    },
    invoiceFollowUpState: {
      createMany: jest.fn().mockResolvedValue({ count: 1 }),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
  };
  const prisma = {
    getTenantId: () => "t1",
    invoice: { findFirst: jest.fn().mockResolvedValue(invoice) },
    tenantTransaction: jest.fn(async (fn: (t: typeof tx) => unknown) => fn(tx)),
  };
  return { tx, prisma, svc: new FollowUpService(prisma as never) };
}
const later = { invoiceId: "i1", outcome: CollectionOutcome.REVIEW_LATER, backOn: "2026-12-22" };
const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);

describe("FollowUpService.answer", () => {
  it("Review later stores an ANSWER and the hold in one transaction", async () => {
    const h = harness();
    await h.svc.answer("u1", { ...later, note: "call Monday" }, TODAY);
    expect(h.prisma.tenantTransaction).toHaveBeenCalledTimes(1);
    expect(h.tx.collectionEntry.create.mock.calls[0][0].data).toEqual({
      tenantId: "t1",
      customerId: "c1",
      invoiceId: "i1",
      kind: "ANSWER",
      outcome: "REVIEW_LATER",
      note: "call Monday",
      snoozedThrough: day("2026-12-21"),
      userId: "u1",
    });
    expect(h.tx.invoiceFollowUpState.createMany.mock.calls[0][0]).toMatchObject({
      data: [{ tenantId: "t1", invoiceId: "i1" }],
      skipDuplicates: true,
    });
    const upd = h.tx.invoiceFollowUpState.updateMany.mock.calls[0][0];
    expect(upd.where).toMatchObject({ tenantId: "t1", invoiceId: "i1" });
    expect(upd.data).toEqual({
      lastOutcome: "REVIEW_LATER",
      lastNote: "call Monday",
      lastAt: CREATED,
      lastById: "u1",
      snoozedThrough: day("2026-12-21"),
    });
  });

  it("backOn bounds on the tenant day", async () => {
    const run = (backOn?: string, outcome: CollectionOutcome = CollectionOutcome.REVIEW_LATER) =>
      harness().svc.answer("u1", { invoiceId: "i1", outcome, backOn }, TODAY);
    for (const bad of ["2026-12-18", "2026-12-17", "2027-03-19", "2026-02-30", "12/20/2026"])
      await expect(run(bad)).rejects.toThrow(BadRequestException);
    await expect(run(undefined)).rejects.toThrow(BadRequestException);
    await expect(run("2026-12-19")).resolves.toBeDefined();
    await expect(run("2027-03-18")).resolves.toBeDefined();
  });

  it("Not received with no date clears the hold", async () => {
    const h = harness();
    await h.svc.answer("u1", { invoiceId: "i1", outcome: CollectionOutcome.NOT_RECEIVED }, TODAY);
    expect(h.tx.collectionEntry.create.mock.calls[0][0].data).toMatchObject({
      outcome: "NOT_RECEIVED",
      snoozedThrough: null,
    });
    expect(h.tx.invoiceFollowUpState.updateMany.mock.calls[0][0].data).toMatchObject({
      lastOutcome: "NOT_RECEIVED",
      snoozedThrough: null,
    });
  });

  it("only Not received and Review later are stored answers", async () => {
    expect([...ANSWER_OUTCOMES]).toEqual(["NOT_RECEIVED", "REVIEW_LATER"]);
    for (const outcome of [
      CollectionOutcome.RECEIVED,
      CollectionOutcome.PARTIALLY_RECEIVED,
      CollectionOutcome.ALREADY_RECORDED,
      CollectionOutcome.NO_ANSWER,
    ])
      await expect(harness().svc.answer("u1", { ...later, outcome }, TODAY)).rejects.toThrow(
        BadRequestException,
      );
  });

  it("a note over the limit is refused", async () => {
    await expect(
      harness().svc.answer("u1", { ...later, note: "x".repeat(1001) }, TODAY),
    ).rejects.toThrow(BadRequestException);
  });

  it("a closed or draft invoice cannot be answered", async () => {
    for (const status of ["PAID", "VOID", "WRITTEN_OFF", "DRAFT"]) {
      const h = harness({ customerId: "c1", status });
      await expect(h.svc.answer("u1", later, TODAY)).rejects.toThrow(ConflictException);
      expect(h.prisma.tenantTransaction).not.toHaveBeenCalled();
    }
    const part = harness({ customerId: "c1", status: "PARTIAL" });
    await expect(part.svc.answer("u1", later, TODAY)).resolves.toBeDefined();
    const other = harness(null);
    await expect(other.svc.answer("u1", later, TODAY)).rejects.toThrow(NotFoundException);
    expect(other.prisma.invoice.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "i1", tenantId: "t1" } }),
    );
  });

  it("an older answer never overwrites a newer one (guard)", async () => {
    const h = harness();
    await h.svc.answer("u1", later, TODAY);
    expect(h.tx.invoiceFollowUpState.updateMany.mock.calls[0][0].where).toEqual({
      tenantId: "t1",
      invoiceId: "i1",
      OR: [{ lastAt: null }, { lastAt: { lt: CREATED } }],
    });
  });
});

describe("FollowUpService.bringBack", () => {
  it("ends a live hold once", async () => {
    const h = harness();
    expect(await h.svc.bringBack("u1", "i1", TODAY)).toEqual({ broughtBack: true });
    expect(h.tx.invoiceFollowUpState.updateMany.mock.calls[0][0]).toEqual({
      where: { tenantId: "t1", invoiceId: "i1", snoozedThrough: { gte: day(TODAY) } },
      data: { snoozedThrough: day("2026-12-17") },
    });
    expect(h.tx.collectionEntry.create.mock.calls[0][0].data).toMatchObject({
      tenantId: "t1",
      customerId: "c1",
      invoiceId: "i1",
      kind: "SNOOZE_CLEARED",
      userId: "u1",
    });
  });

  it("a second call, or a call with no live hold, writes nothing", async () => {
    const h = harness();
    h.tx.invoiceFollowUpState.updateMany.mockResolvedValue({ count: 0 });
    expect(await h.svc.bringBack("u1", "i1", TODAY)).toEqual({ broughtBack: false });
    expect(h.tx.collectionEntry.create).not.toHaveBeenCalled();
  });

  it("404 for another tenant's invoice", async () => {
    await expect(harness(null).svc.bringBack("u1", "i1", TODAY)).rejects.toThrow(NotFoundException);
  });
});
