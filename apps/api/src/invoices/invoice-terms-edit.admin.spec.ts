import { ForbiddenException } from "@nestjs/common";
import { InvoiceStatus } from "@prisma/client";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { mayEditIssuedInvoice } from "./issued-edit-permission";
import { updateInvoiceTerms } from "./invoice-terms-edit";

jest.mock("../common/tenant-time-zone", () => ({ tenantTimeZone: async () => "UTC" }));
jest.mock("./issued-edit-permission", () => ({ mayEditIssuedInvoice: jest.fn() }));
const mayEdit = mayEditIssuedInvoice as jest.Mock;
beforeEach(() =>
  mayEdit.mockReset().mockImplementation(async (_prisma, actor) => actor.role === "TENANT_ADMIN"),
);

/**
 * W-1487 item 22, amended by W-2580: after issue, whoever may edit the issued invoice (`mayEditIssuedInvoice`: an admin, or
 * a Finance operator when the tenant allows it) changes its payment terms or due date, and every such change writes one `invoice.terms-changed` audit row (who, when, before, after) in the same transaction. A DRAFT
 * is unchanged, and a non-admin may still correct the reference and subject.
 */
const ADMIN = { sub: "u-admin", role: "TENANT_ADMIN" };
const OPERATOR = { sub: "u-op", role: "OPERATOR" };

function harness(over: Record<string, unknown> = {}, tenantId: string | null = "t1") {
  const inv = {
    id: "inv-1",
    status: InvoiceStatus.SENT,
    total: 100,
    issueDate: new Date("2027-01-04T00:00:00.000Z"),
    dueDate: new Date("2027-02-03T00:00:00.000Z"),
    paymentTermsLabel: "Net 30",
    referenceNumber: "PO-1",
    subject: null,
    internalNotes: null,
    orderId: null,
    payments: [],
    ...over,
  };
  const tx = {
    $executeRaw: jest.fn(async () => 0),
    invoice: {
      findUnique: jest.fn(async () => inv),
      update: jest.fn(async (a: { data: Record<string, unknown> }) => ({ ...inv, ...a.data })),
    },
    auditLog: { create: jest.fn(async () => ({})) },
  };
  const prisma = {
    getTenantId: () => tenantId,
    forTenant: () => tx,
    tenantTransaction: jest.fn((fn: (t: typeof tx) => unknown) => fn(tx)),
  };
  return { prisma, tx };
}
const day = (d: unknown) => (d instanceof Date ? d.toISOString().slice(0, 10) : d);

describe("changing an issued invoice's terms: whoever may edit the invoice, and audited", () => {
  it("W-2580: an operator who may edit the issued invoice changes its terms: saved, one audit row in their name", async () => {
    mayEdit.mockResolvedValue(true);
    const { prisma, tx } = harness();
    await updateInvoiceTerms({ prisma }, "inv-1", { paymentTermsLabel: "Net 60" }, OPERATOR);
    expect(tx.invoice.update).toHaveBeenCalledTimes(1);
    expect((tx.auditLog.create.mock.calls[0] as any)[0].data).toMatchObject({ userId: "u-op" });
    expect(mayEdit).toHaveBeenCalledWith(prisma, OPERATOR, "t1");
    expect(mayEdit.mock.invocationCallOrder[0]).toBeLessThan(
      prisma.tenantTransaction.mock.invocationCallOrder[0],
    ); // asked before the transaction, never inside it
  });

  it("an operator changing the terms of a SENT invoice gets 403 INVOICE_TERMS_ADMIN_ONLY; nothing is written", async () => {
    const { prisma, tx } = harness();
    const err = await updateInvoiceTerms(
      { prisma },
      "inv-1",
      { paymentTermsLabel: "Net 60" },
      OPERATOR,
    ).catch((e) => e);
    expect(err).toBeInstanceOf(ForbiddenException);
    expect(err.getResponse()).toMatchObject({ code: API_ERROR_CODES.INVOICE_TERMS_ADMIN_ONLY });
    expect(tx.invoice.update).not.toHaveBeenCalled();
    expect(tx.auditLog.create).not.toHaveBeenCalled();
  });

  it("an operator moving the due date of a SENT invoice gets the same 403", async () => {
    const { prisma, tx } = harness();
    const err = await updateInvoiceTerms(
      { prisma },
      "inv-1",
      { dueDate: "2027-03-01" },
      OPERATOR,
    ).catch((e) => e);
    expect(err).toBeInstanceOf(ForbiddenException);
    expect(tx.invoice.update).not.toHaveBeenCalled();
  });

  it("a super admin with no tenant may not edit here, so gets the 403", async () => {
    const { prisma } = harness({}, null);
    await expect(
      updateInvoiceTerms(
        { prisma },
        "inv-1",
        { paymentTermsLabel: "Net 60" },
        { sub: "sa", role: "SUPER_ADMIN" },
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it("an operator re-sending the same terms with a new reference is saved, with no audit row", async () => {
    const { prisma, tx } = harness();
    await updateInvoiceTerms(
      { prisma },
      "inv-1",
      { paymentTermsLabel: "Net 30", dueDate: "2027-02-03", referenceNumber: "PO-2" },
      OPERATOR,
    );
    expect(tx.invoice.update).toHaveBeenCalledTimes(1);
    expect(tx.auditLog.create).not.toHaveBeenCalled();
  });

  it("an operator may set the terms of a DRAFT (not issued): saved, no audit row", async () => {
    const { prisma, tx } = harness({ status: InvoiceStatus.DRAFT });
    await updateInvoiceTerms({ prisma }, "inv-1", { paymentTermsLabel: "Net 60" }, OPERATOR);
    expect(tx.invoice.update).toHaveBeenCalledTimes(1);
    expect(tx.auditLog.create).not.toHaveBeenCalled();
  });

  it("an admin's Net 30 -> Net 60 moves the due date to issue + 60 days and writes one audit row with before and after", async () => {
    const { prisma, tx } = harness();
    await updateInvoiceTerms({ prisma }, "inv-1", { paymentTermsLabel: "Net 60" }, ADMIN);
    const data = (tx.invoice.update.mock.calls[0] as any)[0].data;
    expect(data.paymentTermsLabel).toBe("Net 60");
    expect(day(data.dueDate)).toBe("2027-03-05"); // 2027-01-04 + 60 calendar days
    expect(tx.auditLog.create).toHaveBeenCalledTimes(1);
    expect((tx.auditLog.create.mock.calls[0] as any)[0].data).toMatchObject({
      tenantId: "t1",
      userId: "u-admin",
      impersonatedBy: null,
      action: "invoice.terms-changed",
      entityType: "invoice",
      entityId: "inv-1",
      meta: {
        v: 1,
        via: "STAFF",
        before: { paymentTermsLabel: "Net 30", dueDate: "2027-02-03", status: "SENT" },
        after: { paymentTermsLabel: "Net 60", dueDate: "2027-03-05", status: "SENT" },
      },
    });
  });

  it("the row lock is the transaction's first statement, and the audit row is written after the update", async () => {
    const { prisma, tx } = harness();
    await updateInvoiceTerms({ prisma }, "inv-1", { dueDate: "2027-03-10" }, ADMIN);
    expect(prisma.tenantTransaction).toHaveBeenCalledTimes(1);
    const lock = (tx.$executeRaw.mock.calls[0] as any)[0].join("?");
    expect(lock).toMatch(/FROM "Invoice" WHERE id = \? FOR UPDATE/);
    expect(tx.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(
      tx.invoice.findUnique.mock.invocationCallOrder[0],
    );
    expect(tx.invoice.update.mock.invocationCallOrder[0]).toBeLessThan(
      tx.auditLog.create.mock.invocationCallOrder[0],
    );
    const meta = (tx.auditLog.create.mock.calls[0] as any)[0].data.meta;
    expect(meta.after).toEqual({
      paymentTermsLabel: "Net 30",
      dueDate: "2027-03-10",
      status: "SENT",
    });
  });

  it("an explicit due date wins over the term's arithmetic (a manual correction)", async () => {
    const { prisma, tx } = harness();
    await updateInvoiceTerms(
      { prisma },
      "inv-1",
      { paymentTermsLabel: "Net 60", dueDate: "2027-03-20" },
      ADMIN,
    );
    expect(day((tx.invoice.update.mock.calls[0] as any)[0].data.dueDate)).toBe("2027-03-20");
  });

  it("W-2581: an emptied due date (null) is cleared with its label, audited; beside a new term the term's date wins", async () => {
    const { prisma, tx } = harness();
    await updateInvoiceTerms({ prisma }, "inv-1", { dueDate: null } as any, ADMIN); // before: saved, the old date stayed
    const saved = (call: number) => (tx.invoice.update.mock.calls[call] as any)[0].data;
    expect(saved(0)).toMatchObject({ dueDate: null, paymentTermsLabel: null });
    expect((tx.auditLog.create.mock.calls[0] as any)[0].data.meta.after).toEqual({
      paymentTermsLabel: null,
      dueDate: null,
      status: "SENT",
    });
    const both = { dueDate: null, paymentTermsLabel: "Net 60" } as any;
    await updateInvoiceTerms({ prisma }, "inv-1", both, ADMIN);
    expect(day(saved(1).dueDate)).toBe("2027-03-05");
    expect(saved(1).paymentTermsLabel).toBe("Net 60");
  });

  it("W-2581 guard: null on an invoice with no due date is no change: an operator still corrects the reference", async () => {
    const { prisma, tx } = harness({ dueDate: null });
    const dto = { dueDate: null, referenceNumber: "PO-2" } as any;
    await updateInvoiceTerms({ prisma }, "inv-1", dto, OPERATOR);
    const { data } = (tx.invoice.update.mock.calls[0] as any)[0];
    expect(data).not.toHaveProperty("paymentTermsLabel");
    expect(tx.auditLog.create).not.toHaveBeenCalled();
  });

  it("a support session (impersonated admin) names the platform user on the row", async () => {
    const { prisma, tx } = harness();
    await updateInvoiceTerms(
      { prisma },
      "inv-1",
      { paymentTermsLabel: "Due on Receipt" },
      { ...ADMIN, impersonatedBy: "sa-1" },
    );
    expect((tx.auditLog.create.mock.calls[0] as any)[0].data).toMatchObject({
      userId: "u-admin",
      impersonatedBy: "sa-1",
    });
    expect(day((tx.invoice.update.mock.calls[0] as any)[0].data.dueDate)).toBe("2027-01-04");
  });
});
