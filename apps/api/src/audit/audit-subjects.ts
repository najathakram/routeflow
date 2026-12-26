import type { AuditHistoryEntry, AuditRef } from "@routeflow/types";
import { readRefundCustomers } from "../refunds/refund-reader";

/**
 * W-3020: what each Activity line is about. One row per record type in `SOURCES`; one read per type per page of lines,
 * always filtered on the reader's tenant. Names are read live (soft-deleted rows included). Activity only: History is
 * read by people who may not open customers.
 */
type Subject = NonNullable<AuditHistoryEntry["subjects"]>[number];
type Line = {
  /** The invoices of the other parts of a split payment's one line. */
  also?: AuditRef[];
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

type Source = { of: (r: any) => Subject[] } & (
  | { model: string; select: object }
  | { read: (db: any, tenantId: string, ids: string[]) => Promise<any[]> }
);

const SOURCES: Record<string, Source> = {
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
  CustomerRefund: { read: readRefundCustomers, of: (r) => [theCustomer(r)] },
  Return: { model: "return", select: { customer }, of: (r) => [theCustomer(r)] },
  SupplierCredit: { model: "supplierCredit", select: { supplier }, of: theSupplier },
};

/** Stored entity types that differ from their `SOURCES` key. */
const ENTITY_TYPE: Record<string, string> = { invoice: "Invoice", advance: "AdvancePayment" };
/** A line names at most this many records of one type; cut before the reads, the rest are counted. */
const MAX_OF_A_TYPE = 3;
/** A move's line has its own customers: the invoice's customer of today took no part in it. */
const MOVES = ["invoice.customer-changed", "route-stop.customer-moved"];

/** A ref's stored number, only on the lines whose writer stores that same record's number there. */
const storedName = (line: Line, ref: AuditRef) =>
  (ref.type === "Invoice" && ["invoice.deleted", ...MOVES].includes(line.entry.action)) ||
  (ref.type === "VendorBill" &&
    (line.entityType === "VendorBill" ||
      ["supplier-credit.applied", "supplier-payment.recorded"].includes(line.entry.action)))
    ? ref.label
    : undefined;

/** The records one line points at: its own, its refs and its split's other invoices, each once. */
function pointsAt(line: Line): AuditRef[] {
  // the many-products line's product id is one of them, picked arbitrarily
  if (line.entry.action === "products.prices-changed") return [];
  const type = line.entityType ?? "";
  const mine = ENTITY_TYPE[type] ?? type;
  const all = [
    ...(line.entityId ? [{ type: mine, id: line.entityId }] : []),
    // a credit memo's memo refs are OTHER memos (reissued, replaced)
    ...line.entry.refs.filter((r) => !(mine === "CreditNote" && r.type === "CreditNote")),
    ...(line.also ?? []),
  ];
  const out = new Map<string, AuditRef>();
  for (const r of all) {
    if (!Object.hasOwn(SOURCES, r.type)) continue;
    const key = `${r.type}:${r.id}`;
    out.set(key, { ...out.get(key), ...r });
  }
  return [...out.values()];
}

/** `{ line -> what it is about }`; a line with nothing to say is left out. */
export async function auditSubjects<L extends Line>(
  db: object,
  tenantId: string,
  page: L[],
): Promise<Map<L, Pick<AuditHistoryEntry, "subjects" | "moreSubjects">>> {
  const lines = page.map((line) => {
    const all = pointsAt(line);
    const taken: Record<string, number> = {};
    const refs = all.filter((r) => (taken[r.type] = (taken[r.type] ?? 0) + 1) <= MAX_OF_A_TYPE);
    return { line, all, refs };
  });
  const found = new Map<string, Subject[]>();
  await Promise.all(
    Object.entries(SOURCES).map(async ([type, source]) => {
      const ids = [
        ...new Set(lines.flatMap((l) => l.refs.filter((r) => r.type === type).map((r) => r.id))),
      ];
      if (!ids.length) return;
      const rows =
        "read" in source
          ? await source.read(db, tenantId, ids)
          : await (db as any)[source.model].findMany({
              where: { tenantId, id: { in: ids } },
              select: { id: true, ...source.select },
            });
      for (const row of rows) found.set(`${type}:${row.id}`, source.of(row));
    }),
  );
  const out = new Map<L, Pick<AuditHistoryEntry, "subjects" | "moreSubjects">>();
  for (const { line, all, refs } of lines) {
    // one merged away can't be read, so the invoice's customer shows after all
    const ownCustomer =
      MOVES.includes(line.entry.action) ||
      line.entry.refs.some((r) => r.type === "Customer" && found.has(`Customer:${r.id}`));
    const subjects = new Map<string, Subject>();
    const named: Record<string, number> = {};
    for (const ref of refs) {
      const stored = storedName(line, ref);
      // a gone record has no page, so no id
      const hits =
        found.get(`${ref.type}:${ref.id}`) ??
        (stored ? [{ type: ref.type, id: "", name: stored }] : []);
      for (const s of hits) {
        if (!s.name.trim()) continue;
        if (ownCustomer && ref.type === "Invoice" && s.type === "Customer") continue;
        if (s.type === ref.type) named[s.type] = (named[s.type] ?? 0) + 1;
        subjects.set(`${s.type}:${s.id || s.name}`, s);
      }
    }
    // per kind, never drop one silently beside the line's amount; a kind with no name says nothing
    const more: Record<string, number> = {};
    for (const [type, count] of Object.entries(named)) {
      const left = all.filter((r) => r.type === type).length - count;
      if (left > 0) more[type] = left;
    }
    if (subjects.size)
      out.set(line, {
        subjects: [...subjects.values()],
        ...(Object.keys(more).length ? { moreSubjects: more } : {}),
      });
  }
  return out;
}
