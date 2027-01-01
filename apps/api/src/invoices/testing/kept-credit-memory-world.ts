/**
 * The small in-memory database of the W-3415 unit specs (kept-credit-paid-out.spec.ts, paid-back-goods.spec.ts): it applies
 * the `where` it is given, so every figure is read back from rows, not from a call shape. The real doors run over it.
 */
import { roundMoney } from "@routeflow/pricing";
import { buyerSpendTotal } from "../../buyer/buyer-spend";
import {
  fetchAccrualNetSales,
  fetchAccrualNetSalesByCustomer,
  fetchAccrualNetSalesByCustomerRows,
} from "../../common/invoiced-sales";
import { AdvanceBounceController } from "../advance-bounce.controller";
import { deletePayment, setCheckStatus, voidPayment } from "../invoice-payments";

export type Row = Record<string, any>;
export const DAY = new Date("2026-12-03T18:00:00Z");
export const BY = { sub: "u-1", role: "TENANT_ADMIN", tenantId: "t-1" } as any;

const cmp = (v: any) => (v instanceof Date ? v.getTime() : v);

/** SQL's three values: null is "unknown", as a NULL column gives to LIKE, <> and NOT. */
function matches(row: Row, where: Row, rel: (row: Row, key: string) => Row | null): boolean | null {
  const and = (xs: Array<boolean | null>) =>
    xs.includes(false) ? false : xs.includes(null) ? null : true;
  const or = (xs: Array<boolean | null>) =>
    xs.includes(true) ? true : xs.includes(null) ? null : false;
  const not = (x: boolean | null) => (x === null ? null : !x);
  const list = (x: any) => (Array.isArray(x) ? x : [x]);
  return and(
    Object.entries(where ?? {}).map(([key, c]) => {
      if (c === undefined) return true;
      if (key === "AND") return and(list(c).map((w) => matches(row, w, rel)));
      if (key === "OR") return or(list(c).map((w) => matches(row, w, rel)));
      if (key === "NOT") return not(and(list(c).map((w) => matches(row, w, rel))));
      if (key === "invoice" || key === "order") {
        const other = rel(row, key);
        return other ? matches(other, c, rel) : false;
      }
      const v = cmp(row[key] ?? null);
      if (c === null) return v === null;
      if (typeof c !== "object" || c instanceof Date) return v === null ? null : v === cmp(c);
      return and(
        Object.entries(c).map(([op, a]: [string, any]) => {
          if (op === "not" && a === null) return v !== null;
          if (v === null) return null;
          if (op === "not") return v !== cmp(a);
          if (op === "in") return a.includes(v);
          if (op === "notIn") return !a.includes(v);
          if (op === "startsWith") return String(v).startsWith(a);
          if (op === "endsWith") return String(v).endsWith(a);
          if (op === "gte") return v >= cmp(a);
          if (op === "gt") return v > cmp(a);
          if (op === "lte") return v <= cmp(a);
          if (op === "lt") return v < cmp(a);
          throw new Error(`fake: unsupported ${key}.${op}`);
        }),
      );
    }),
  );
}

export type Seed = {
  /** What the check was for, and what of it paid invoice A (0: the whole check was kept as credit). */
  check: number;
  invoiceA?: number;
  usedOnB?: number;
  refunds?: Array<{ amount: number; tender?: string; at?: Date; status?: string }>;
  /** The stored balance, when it does not follow from the rows. */
  balance?: number;
  customer?: Row;
};

export function world(seed: Seed) {
  const a = seed.invoiceA ?? 0;
  const kept = roundMoney(seed.check - a);
  const usedOnB = seed.usedOnB ?? 0;
  const refunds = seed.refunds ?? [];
  const paid = refunds.filter((r) => (r.status ?? "PAID") === "PAID");
  const inv = (id: string, total: number): Row => ({
    id,
    tenantId: "t-1",
    customerId: "c-1",
    invoiceNumber: id.toUpperCase(),
    status: total > 0 ? "PAID" : "SENT",
    subtotal: total,
    total,
    taxAmount: 0,
    createdAt: DAY,
    issueDate: DAY,
    dueDate: new Date("2027-01-03"),
    paidAt: DAY,
    orderId: null,
    legacyDocumentId: null,
    feeForPaymentId: null,
  });
  const t: Record<string, Row[]> = {
    customer: [
      {
        id: "c-1",
        tenantId: "t-1",
        deletedAt: null,
        supplierOnly: false,
        isWalkIn: false,
        ...seed.customer,
      },
    ],
    invoice: [...(a ? [inv("inv-a", a)] : []), ...(usedOnB ? [inv("inv-b", usedOnB)] : [])],
    invoiceItem: [],
    invoicePayment: [
      ...(a
        ? [
            {
              id: "pay-a",
              invoiceId: "inv-a",
              amount: a,
              method: "CHECK",
              status: "PAID",
              checkStatus: "RECORDED",
              paymentGroupId: null,
              paidAt: DAY,
              reference: "1042",
            },
          ]
        : []),
      ...(usedOnB
        ? [
            {
              id: "use-b",
              invoiceId: "inv-b",
              amount: usedOnB,
              method: "ADVANCE",
              status: "PAID",
              checkStatus: null,
              paymentGroupId: null,
              paidAt: DAY,
              advancePaymentId: "ap-1",
            },
          ]
        : []),
    ],
    advancePayment: [
      {
        id: "ap-1",
        tenantId: "t-1",
        customerId: "c-1",
        amount: kept,
        balance:
          seed.balance ?? roundMoney(kept - usedOnB - paid.reduce((s, r) => s + r.amount, 0)),
        method: "CHECK",
        reference: "1042",
        notes: null,
        sourcePaymentId: a ? "pay-a" : null,
        legacyDocumentId: null,
      },
    ],
    customerRefund: refunds.map((r, i) => ({
      id: `ref-${i + 1}`,
      tenantId: "t-1",
      customerId: "c-1",
      advancePaymentId: "ap-1",
      status: "PAID",
      tender: "CASH",
      refundedAt: r.at ?? DAY,
      ...r,
    })),
    creditNote: [],
    creditNoteItem: [],
    auditLog: [],
  };
  const rel = (row: Row, key: string) =>
    (key === "invoice" ? t.invoice.find((i) => i.id === row.invoiceId) : null) ?? null;
  const joined = (name: string, row: Row): Row => ({
    ...row,
    ...(name === "invoicePayment" && { invoice: rel(row, "invoice") }),
    ...(name === "invoice" && {
      // copies, as a read gives: a later write doesn't change what was read before it
      payments: t.invoicePayment.filter((p) => p.invoiceId === row.id).map((p) => ({ ...p })),
      items: t.invoiceItem.filter((l) => l.invoiceId === row.id).map((l) => ({ ...l })),
      order: null,
      estimate: null,
      customer: t.customer.find((c) => c.id === row.customerId) ?? null,
    }),
    ...(name === "creditNote" && {
      items: t.creditNoteItem.filter((l) => l.creditNoteId === row.id),
    }),
    ...(name === "invoiceItem" && {
      product: (t.product ?? []).find((p) => p.id === row.productId) ?? null,
    }),
  });
  /** Only the columns a read asks for, as Postgres answers: a column nobody selected is not there. */
  const asked = (row: Row | null, select?: Row): any =>
    row && select
      ? Object.fromEntries(Object.keys(select).flatMap((k) => (k in row ? [[k, row[k]]] : [])))
      : row;
  let clock = DAY.getTime();
  const addLines = (invoiceId: string, lines: Row[] = []) => {
    for (const l of lines)
      t.invoiceItem.push({ id: `line-${t.invoiceItem.length + 1}`, invoiceId, ...l });
  };
  const model = (name: string) => {
    const rows = () => (t[name] ??= []);
    const pick = (where: Row = {}) => rows().filter((r) => matches(r, where, rel) === true);
    const sums = (hit: Row[], keys: Row = {}) =>
      Object.fromEntries(
        Object.keys(keys).map((k) => [k, hit.reduce((s, r) => s + Number(r[k] ?? 0), 0)]),
      );
    const write = (r: Row, data: Row) => {
      if (name === "invoice") r.updatedAt = new Date((clock += 1000));
      for (const [k, v] of Object.entries(data)) {
        if (v === undefined) continue;
        if (k === "items") {
          addLines(r.id, v.create);
          continue;
        }
        const by = v?.increment ?? (v?.decrement === undefined ? undefined : -v.decrement);
        r[k] = by === undefined ? v : roundMoney(Number(r[k]) + by);
      }
      return joined(name, r);
    };
    return {
      findMany: async (q: Row = {}) => {
        const hit = pick(q.where).map((r) => joined(name, r));
        for (const by of [q.orderBy ?? []].flat().reverse())
          for (const [k, way] of Object.entries(by))
            if (way === "asc" || way === "desc")
              hit.sort((a, b) => {
                const [x, y] = way === "asc" ? [cmp(a[k]), cmp(b[k])] : [cmp(b[k]), cmp(a[k])];
                return x < y ? -1 : x > y ? 1 : 0;
              });
        // the one nested filter the bounce reads: `payments: { where: CONFIRMED_PAYMENT }`
        const p = q.include?.payments?.where;
        return p
          ? hit.map((r) => ({ ...r, payments: r.payments.filter((x: Row) => matches(x, p, rel)) }))
          : hit.map((r) => asked(r, q.select));
      },
      findFirst: async (q: Row) =>
        asked(pick(q.where).map((r) => joined(name, r))[0] ?? null, q.select),
      findUnique: async (q: Row) => {
        const r = pick(q.where).map((x) => joined(name, x))[0] ?? null;
        const p = q.include?.payments?.where;
        return r && p
          ? { ...r, payments: r.payments.filter((x: Row) => matches(x, p, rel)) }
          : asked(r, q.select);
      },
      count: async (q: Row = {}) => pick(q.where).length,
      aggregate: async (q: Row) => ({
        _sum: sums(pick(q.where), q._sum),
        _max: { position: Math.max(-1, ...pick(q.where).map((r) => Number(r.position ?? 0))) },
        _count: pick(q.where).length,
      }),
      groupBy: async (q: Row) => {
        const hit = pick(q.where);
        return hit.length ? [{ customerId: "c-1", _sum: sums(hit, q._sum) }] : [];
      },
      create: async (q: Row) => {
        const { items, ...data } = q.data;
        const row = { id: `${name}-${rows().length + 1}`, ...data };
        rows().push({
          tenantId: "t-1",
          orderId: null,
          legacyDocumentId: null,
          feeForPaymentId: null,
          updatedAt: DAY,
          ...(name === "invoicePayment" && { status: "PAID", createdAt: DAY }), // the columns' defaults
          ...row,
        });
        addLines(row.id, items?.create);
        return joined(name, rows().at(-1)!);
      },
      update: async (q: Row) => write(pick(q.where)[0], q.data),
      updateMany: async (q: Row) => {
        const hit = pick(q.where);
        hit.forEach((r) => write(r, q.data));
        return { count: hit.length };
      },
      delete: async (q: Row) => {
        const hit = pick(q.where)[0];
        t[name] = rows().filter((r) => r !== hit);
        return hit;
      },
      deleteMany: async (q: Row) => {
        const hit = new Set(pick(q.where));
        t[name] = rows().filter((r) => !hit.has(r));
        return { count: hit.size };
      },
    };
  };
  const advance = (id: unknown) => t.advancePayment.find((a) => a.id === id);
  /** The raw statements that say something: a memo's figures, a credit's locked balance, its capped give-back. The rest lock. */
  const raw = (sql: TemplateStringsArray, values: unknown[]) => {
    const said = sql.join("?");
    if (/^SELECT.* FROM "CreditNote" WHERE id = /.test(said))
      return t.creditNote.filter((c) => c.id === values[0]);
    if (/^SELECT.* FROM "AdvancePayment" WHERE id = /.test(said)) {
      const { tenantId, balance } = advance(values[0])!;
      return [{ tenantId, balance }];
    }
    if (!said.includes("SET balance = LEAST(amount, balance + ")) return [];
    const row = advance(values[1]);
    if (!row || /:REVERSED$/.test(row.reference ?? "")) return [];
    row.balance = Math.min(row.amount, roundMoney(row.balance + Number(values[0])));
    return [row];
  };
  const models = new Map<string, any>();
  const db: any = new Proxy(
    {
      $executeRaw: async (sql: TemplateStringsArray, ...values: unknown[]) =>
        /^UPDATE/.test(sql[0]) ? raw(sql, values).length : 1,
      $queryRaw: async (sql: TemplateStringsArray, ...values: unknown[]) => raw(sql, values),
      getTenantId: () => "t-1",
      forTenant: () => db,
      tenantTransaction: async (fn: (tx: any) => unknown) => fn(db),
    } as Row,
    {
      get: (own, key: string) => {
        if (key in own) return own[key];
        if (typeof key !== "string" || key === "then") return undefined;
        if (!models.has(key)) models.set(key, model(key));
        return models.get(key);
      },
    },
  );
  let number = 98;
  const reserveNext = jest.fn(async () => `INV-2026-${String((number += 1)).padStart(4, "0")}`);
  const deps: any = {
    prisma: db,
    gateway: { emitInvoiceUpdated: jest.fn() },
    commissionEngine: { syncInvoiceCommissionSafe: jest.fn() },
    numbering: { reserveNext },
    svc: {
      /** The one single-payment void, as far as money goes: the row is VOID and a use returns to its advance. */
      voidPaymentInTx: async (_tx: any, _after: any, invoiceId: string, paymentId: string) => {
        const row = t.invoicePayment.find((p) => p.id === paymentId)!;
        row.status = "VOID";
        t.invoice.find((i) => i.id === invoiceId)!.status = "SENT";
        const ap = t.advancePayment.find((x) => x.id === row.advancePaymentId);
        if (ap) ap.balance = roundMoney(ap.balance + row.amount);
      },
    },
  };
  const window = { gte: new Date("2026-01-01"), lte: new Date("2027-12-31") } as any;
  return {
    t,
    db,
    deps,
    reserveNext,
    bounce: () => setCheckStatus(deps, "inv-a", "pay-a", { status: "BOUNCED" } as any, BY) as any,
    /** The route the web's Void payment uses. */
    remove: () => deletePayment(deps, "inv-a", "pay-a", BY, { reason: "STAFF_VOID" }) as any,
    void: () => voidPayment(deps, "inv-a", "pay-a", BY, { reason: "STAFF_VOID" }) as any,
    bounceKept: () =>
      new AdvanceBounceController(
        {
          voidPaymentInTx: deps.svc.voidPaymentInTx,
          paymentDeps: () => deps,
        } as any,
        db,
      ).bounce("c-1", "ap-1", BY) as any,
    /** What the customer owes: every live invoice less its paid payments. */
    owes: () =>
      t.invoice.reduce(
        (s, i) =>
          roundMoney(
            s +
              i.total -
              t.invoicePayment
                .filter((p) => p.invoiceId === i.id && p.status === "PAID")
                .reduce((x, p) => x + p.amount, 0),
          ),
        0,
      ),
    /** The three net-sales reads and the buyer's own spend: they must agree. */
    sales: async () => [
      (await fetchAccrualNetSales(db, "t-1", window)).net,
      (await fetchAccrualNetSalesByCustomer(db, "t-1", window)).get("c-1")?.net ?? 0,
      (await fetchAccrualNetSalesByCustomerRows(db, "t-1", window)).get("c-1")?.net ?? 0,
      await buyerSpendTotal(db, "c-1", "UTC"),
    ],
    charges: () => t.invoice.filter((i) => i.id !== "inv-a" && i.id !== "inv-b"),
  };
}
