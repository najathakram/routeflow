/**
 * W-3703: the two addresses of one invoice, on a real Postgres: who may change them and on which status, that a change
 * moves no figure and writes one History line, and that an untouched sent invoice keeps its fingerprint.
 * Collected only by `jest.db.config.js`. Every tenant is a throwaway `qa-w3703-...` slug (`issuedEditDbHarness`).
 */
jest.mock("./invoice-pdf.service", () => ({ InvoicePdfService: jest.fn() }));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));

import { describeDb } from "../common/testing/db-spec";
import { saveInvoiceAddresses } from "./invoice-addresses";
import { invoiceFingerprintOf } from "./invoice-send-state";
import { issuedEditDbHarness, type IssuedEditSeed as S } from "./testing/issued-edit-db-harness";

const DOCK = { line1: "9 Dock Rd", line2: "Gate 2", city: "Waco", state: "TX", zip: "76701" };
const OFFICE = { line1: "5 Office Ave", line2: "", city: "Austin", state: "TX", zip: "78702" };

describeDb("an invoice's bill-to and ship-to address, real Postgres (W-3703)", () => {
  const h = issuedEditDbHarness("w3703", "invoice-addresses.db.spec.ts", {
    extraCleanup: async (p, tenantId) => {
      await p.policyValue.deleteMany({ where: { tenantId } });
      await p.customerAddress.deleteMany({ where: { tenantId } });
    },
  });
  const { seed, run } = h;
  const db = () => h.ctx.prisma;
  const save = (s: S, body: object, role = "TENANT_ADMIN", tenantId = s.tenantId) =>
    run(tenantId, () => saveInvoiceAddresses(db(), s.inv.id, body, s.actor(role)));
  const row = (s: S) => db().invoice.findUniqueOrThrow({ where: { id: s.inv.id } });
  const history = (s: S) =>
    db().auditLog.findMany({
      where: { entityId: s.inv.id, action: "invoice.addresses-changed" },
      orderBy: { createdAt: "asc" },
    });
  const withHome = async (label: string, status: string) => {
    const s = await seed(label, { status });
    await db().customerAddress.create({
      data: { tenantId: s.tenantId, customerId: s.customerId, label: "Main", line1: "1 Main St", city: "Austin", state: "TX", zip: "78701", isDefault: true }, // prettier-ignore
    });
    return s;
  };

  it.each(["DRAFT", "SENT", "PAID", "VOID", "WRITTEN_OFF"])(
    "%s: the ship-to changes, no figure moves, one History line; the same again writes nothing",
    async (status) => {
      const s = await withHome(`st-${status.toLowerCase()}`, status);
      // the customer's own download reads it: a change of address must not take the PDF away
      await db().invoice.update({ where: { id: s.inv.id }, data: { pdfUrl: "invoices/x.pdf" } });
      const before = await row(s);
      await save(s, { shipTo: DOCK });
      const after = await row(s);
      expect(after).toEqual({ ...before, shipTo: DOCK, updatedAt: after.updatedAt });
      await save(s, { shipTo: { ...DOCK } });
      expect((await row(s)).updatedAt).toEqual(after.updatedAt);
      const lines = await history(s);
      expect(lines).toHaveLength(1);
      expect(lines[0].meta).toMatchObject({
        before: { shipTo: "" },
        after: { shipTo: "9 Dock Rd, Gate 2, Waco, TX 76701" },
      });
    },
  );

  it("an operator changes a draft's; an issued one follows the rule for editing issued invoices", async () => {
    const draft = await withHome("op-draft", "DRAFT");
    await save(draft, { billTo: OFFICE }, "OPERATOR");
    expect((await row(draft)).billTo).toEqual(OFFICE);

    const sent = await withHome("op-sent", "SENT");
    await expect(save(sent, { billTo: OFFICE }, "OPERATOR")).rejects.toMatchObject({
      response: { code: "INVOICE_EDIT_REFUSED", reason: "NOT_ADMIN" },
    });
    await run(sent.tenantId, () => db().policyValue.create({ data: { tenantId: sent.tenantId, key: "invoicing.issuedEditBy", scopeType: "TENANT", value: "admins-and-finance", reason: "spec" } })); // prettier-ignore
    await save(sent, { billTo: OFFICE }, "OPERATOR");
    expect((await row(sent)).billTo).toEqual(OFFICE);
  });

  it("another business's invoice is not found", async () => {
    const [s, other] = [await withHome("mine", "SENT"), await withHome("theirs", "SENT")];
    await expect(save(s, { shipTo: DOCK }, "TENANT_ADMIN", other.tenantId)).rejects.toThrow(
      "Invoice not found",
    );
    expect((await row(s)).shipTo).toBeNull();
  });

  it("the page's read has both addresses, the saved ones to pick from and the right to change them, for staff only", async () => {
    const s = await withHome("read", "SENT");
    await save(s, { shipTo: DOCK });
    const read = (role: string) =>
      run(s.tenantId, () => h.ctx.invoicesService.findOne(s.inv.id, s.actor(role))) as Promise<any>;
    const admin = await read("TENANT_ADMIN");
    expect(admin).toMatchObject({ billTo: { line1: "1 Main St" }, shipTo: DOCK, addressesEditable: true }); // prettier-ignore
    expect(admin.customer.addresses).toEqual([expect.objectContaining({ line1: "1 Main St" })]);
    expect((await read("OPERATOR")).addressesEditable).toBe(false);
    expect(JSON.stringify(await read("CUSTOMER"))).not.toMatch(/Dock Rd|Main St|addressesEditable/);
  });

  it("a ship-to added and taken off again: the invoice is as it was sent", async () => {
    const s = await withHome("cleared", "SENT");
    const print = () => run(s.tenantId, () => invoiceFingerprintOf(db(), undefined, s.inv.id));
    const sent = await print();
    await save(s, { shipTo: DOCK });
    expect(await print()).not.toBe(sent);
    await save(s, { shipTo: null });
    expect((await row(s)).shipTo).toBeNull();
    expect(await print()).toBe(sent);
  });

  it("the fingerprint follows a stored address, not the customer's later change", async () => {
    const s = await withHome("print", "SENT");
    const print = () => run(s.tenantId, () => invoiceFingerprintOf(db(), undefined, s.inv.id));
    const untouched = await print();
    await save(s, { billTo: OFFICE, shipTo: DOCK });
    const stored = await print();
    expect(stored).not.toBe(untouched);
    await db().customerAddress.updateMany({ where: { customerId: s.customerId }, data: { line1: "77 New St" } }); // prettier-ignore
    expect(await print()).toBe(stored);
  });
});
