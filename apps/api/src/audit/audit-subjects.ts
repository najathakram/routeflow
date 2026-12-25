import type { AuditHistoryEntry, AuditRef } from "@routeflow/types";

/**
 * W-3020: what each Activity line is about. One row per record type in `SOURCES`; one read per type per page of lines,
 * always filtered on the reader's tenant. Names are read live (soft-deleted rows included). Activity only: History is
 * read by people who may not open customers.
 */
type Subject = NonNullable<AuditHistoryEntry["subjects"]>[number];
type Line = {
  entityId?: string | null;
  entityType?: string;
  entry: { action: string; refs: AuditRef[] };
};

const customer = { select: { id: true, businessName: true } };
const supplier = { select: { id: true, name: true } };
const theCustomer = (r: any): Subject => ({
  type: "Customer",
  id: r.customer.id,
  name: r.customer.businessName,
});
const theSupplier = (r: any): Subject[] =>
  r.supplier ? [{ type: "Supplier", id: r.supplier.id, name: r.supplier.name }] : [];
/** A record with its own name or number. */
const own = (type: string, r: any, name: string): Subject => ({ type, id: r.id, name });

const SOURCES: Record<string, { model: string; select: object; of: (r: any) => Subject[] }> = {
  Invoice: {
    model: "invoice",
    select: { invoiceNumber: true, customer },
    of: (r) => [own("Invoice", r, r.invoiceNumber), theCustomer(r)],
  },
  CreditNote: {
    model: "creditNote",
    select: { creditNoteNumber: true, customer },
    of: (r) => [own("CreditNote", r, r.creditNoteNumber), theCustomer(r)],
  },
  Customer: {
    model: "customer",
    select: { businessName: true },
    of: (r) => [own("Customer", r, r.businessName)],
  },
  Product: { model: "product", select: { name: true }, of: (r) => [own("Product", r, r.name)] },
  VendorBill: {
    model: "vendorBill",
    select: { billNumber: true, supplier },
    of: (r) => [own("VendorBill", r, r.billNumber), ...theSupplier(r)],
  },
  Supplier: { model: "supplier", select: { name: true }, of: (r) => [own("Supplier", r, r.name)] },
  User: { model: "user", select: { username: true }, of: (r) => [own("User", r, r.username)] },
  AdvancePayment: { model: "advancePayment", select: { customer }, of: (r) => [theCustomer(r)] },
  CustomerRefund: { model: "customerRefund", select: { customer }, of: (r) => [theCustomer(r)] },
  Return: { model: "return", select: { customer }, of: (r) => [theCustomer(r)] },
  SupplierCredit: { model: "supplierCredit", select: { supplier }, of: theSupplier },
};

/** Stored entity types that differ from their `SOURCES` key. */
const ENTITY_TYPE: Record<string, string> = { invoice: "Invoice", advance: "AdvancePayment" };
/** Their lines are about no one record. */
const NO_SUBJECT_TYPES = ["SystemConfig", "SurfaceLayout", "tenant", "stock-count"];

/** A ref's stored number, only where it is that record's own: never another document's. */
const storedName = (line: Line, ref: AuditRef) =>
  (ref.type === "Invoice" &&
    ["invoice.deleted", "route-stop.customer-moved"].includes(line.entry.action)) ||
  (ref.type === "VendorBill" && line.entityType === "VendorBill")
    ? ref.label
    : undefined;

/** The records one line points at: its own, then its refs, each once. */
function pointsAt(line: Line): AuditRef[] {
  // the many-products line's product id is one of them, picked arbitrarily
  if (line.entry.action === "products.prices-changed") return [];
  const type = line.entityType ?? "";
  if (NO_SUBJECT_TYPES.includes(type)) return [];
  const mine = ENTITY_TYPE[type] ?? type;
  const all = [
    ...(line.entityId ? [{ type: mine, id: line.entityId }] : []),
    // a credit memo's memo refs are OTHER memos (reissued, replaced)
    ...line.entry.refs.filter((r) => !(mine === "CreditNote" && r.type === "CreditNote")),
  ];
  const out = new Map<string, AuditRef>();
  for (const r of all) {
    if (!Object.hasOwn(SOURCES, r.type)) continue;
    const key = `${r.type}:${r.id}`;
    out.set(key, { ...out.get(key), ...r });
  }
  return [...out.values()];
}

/** `{ line -> its subjects }`; a line with none is left out. */
export async function auditSubjects<L extends Line>(
  db: object,
  tenantId: string,
  page: L[],
): Promise<Map<L, Subject[]>> {
  const lines = page.map((line) => ({ line, refs: pointsAt(line) }));
  const found = new Map<string, Subject[]>();
  await Promise.all(
    Object.entries(SOURCES).map(async ([type, source]) => {
      const ids = lines.flatMap((l) => l.refs.filter((r) => r.type === type).map((r) => r.id));
      if (!ids.length) return;
      const rows = await (db as any)[source.model].findMany({
        where: { tenantId, id: { in: [...new Set(ids)] } },
        select: { id: true, ...source.select },
      });
      for (const row of rows) found.set(`${type}:${row.id}`, source.of(row));
    }),
  );
  const out = new Map<L, Subject[]>();
  for (const { line, refs } of lines) {
    const subjects = new Map<string, Subject>();
    for (const ref of refs) {
      const name = storedName(line, ref);
      // a gone record has no page, so no id
      const hits =
        found.get(`${ref.type}:${ref.id}`) ?? (name ? [{ type: ref.type, id: "", name }] : []);
      for (const s of hits) subjects.set(`${s.type}:${s.id || s.name}`, s);
    }
    if (subjects.size) out.set(line, [...subjects.values()]);
  }
  return out;
}
