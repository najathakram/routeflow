import { BadRequestException, NotFoundException } from "@nestjs/common";
import { API_ERROR_CODES } from "../common/api-error-codes";
import {
  type ReviewWriterDeps,
  clearPaymentFlag,
  flagPayment,
  keepReviewTargets,
  restoreReviewTargets,
} from "./payment-review-writer";

/**
 * W-1491 P2 (T10, T12b): the review writer's refusals and the split-payment cover, with a fake transaction. The DB
 * halves (tenancy, the poisoned transaction, what a mark changes) are in payment-review-writer.db.spec.ts.
 */
const ACTOR = { userId: "u1", impersonatedBy: null, via: "STAFF" as const };
const ctx = { tenantId: "t1", userId: "u1", actor: ACTOR };

/** `payments` = the rows the tenant owns, by id; a row names its group, and `legs` are every row of a group. */
function fake(opts: {
  payments?: Array<Record<string, unknown> & { id: string }>;
  legs?: Record<string, string[]>;
  advances?: string[];
  inserted?: (id: string) => boolean;
}) {
  const sqlValues: unknown[][] = [];
  const tx = {
    invoicePayment: {
      findMany: jest.fn(async ({ where }: any) => {
        if (where.id)
          return (opts.payments ?? []).filter((p) => where.id.in.includes(p.id)).map(withInvoice);
        const groups: string[] = where.paymentGroupId.in;
        return groups.flatMap((g) => (opts.legs?.[g] ?? []).map((id) => withInvoice({ id })));
      }),
    },
    advancePayment: {
      findMany: jest.fn(async ({ where }: any) =>
        (opts.advances ?? []).filter((id) => where.id.in.includes(id)).map((id) => ({ id })),
      ),
    },
    $queryRaw: jest.fn(async (sql: { values: unknown[] }) => {
      sqlValues.push(sql.values);
      const id = String(sql.values.find((v) => typeof v === "string" && /^(p|a)\d$/.test(v)));
      return (opts.inserted?.(id) ?? true) ? [{ id: `m-${id}` }] : [];
    }),
    auditLog: { create: jest.fn(async () => ({})) },
  };
  const db = { $transaction: jest.fn(async (fn: (t: typeof tx) => unknown) => fn(tx)) };
  return { db: db as unknown as ReviewWriterDeps["db"] & typeof db, tx, sqlValues };
}
const withInvoice = (p: Record<string, unknown> & { id: string }) => {
  const { customerId, ...rest } = p as { customerId?: string } & typeof p;
  return {
    paymentGroupId: null,
    invoiceId: "inv1",
    method: "TRANSFER",
    reference: null,
    amount: 40,
    status: "PAID",
    paidAt: new Date("2026-03-12T12:00:00Z"),
    ...rest,
    invoice: { customerId: customerId ?? "c1" },
  };
};

describe("keepReviewTargets (W-1491 P2)", () => {
  const dup = (id: string, over: Record<string, unknown> = {}) => ({
    id,
    paymentGroupId: null,
    reference: "ACME-001",
    ...over,
  });
  const two = (key: string) => [
    { kind: "PAYMENT" as const, id: "p1", groupKey: key },
    { kind: "PAYMENT" as const, id: "p2", groupKey: key },
  ];

  it("T10 (D6): a made-up shared groupKey on two unrelated payments is refused, nothing stored", async () => {
    const f = fake({ payments: [dup("p1"), dup("p2", { reference: "OTHER-9" })] });
    const err = await keepReviewTargets({ db: f.db }, ctx, {
      category: "POSSIBLE_DUPLICATE",
      targets: two("made-up-shared-key"),
    }).catch((e) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect(err.getResponse()).toMatchObject({ code: API_ERROR_CODES.REVIEW_GROUP_TOO_WIDE });
    expect(f.tx.$queryRaw).not.toHaveBeenCalled();
    expect(f.tx.auditLog.create).not.toHaveBeenCalled();
  });

  it("T10 (D6): payments of different customers, methods or paid days are not one group", async () => {
    for (const over of [
      { customerId: "c2" },
      { method: "CHECK" },
      { paidAt: new Date("2026-03-19T12:00:00Z") },
    ]) {
      const f = fake({ payments: [dup("p1"), dup("p2", over)] });
      await expect(
        keepReviewTargets({ db: f.db }, ctx, {
          category: "POSSIBLE_DUPLICATE",
          targets: two("same"),
        }),
      ).rejects.toMatchObject({ response: { code: API_ERROR_CODES.REVIEW_GROUP_TOO_WIDE } });
    }
  });

  it("N7: two groups equal in everything but the amount are two groups, refused in one call", async () => {
    const f = fake({ payments: [dup("p1", { amount: 40 }), dup("p2", { amount: 55 })] });
    await expect(
      keepReviewTargets({ db: f.db }, ctx, {
        category: "POSSIBLE_DUPLICATE",
        targets: two("x"),
      }),
    ).rejects.toMatchObject({ response: { code: API_ERROR_CODES.REVIEW_GROUP_TOO_WIDE } });
    expect(f.tx.$queryRaw).not.toHaveBeenCalled();
  });

  it("T10 (D6): a real group still works, whatever keys the client sent", async () => {
    const f = fake({ payments: [dup("p1"), dup("p2", { reference: "acme 001" })] });
    const out = await keepReviewTargets({ db: f.db }, ctx, {
      category: "POSSIBLE_DUPLICATE",
      targets: [
        { kind: "PAYMENT", id: "p1", groupKey: "x" },
        { kind: "PAYMENT", id: "p2" },
      ],
    });
    expect(out).toEqual({ kept: 2, already: 0 });
  });

  it("NB1: rows are written in id order whatever order they were named in", async () => {
    const f = fake({ payments: [dup("p3"), dup("p1"), dup("p2")] });
    await keepReviewTargets({ db: f.db }, ctx, {
      category: "STALE_DRAFT",
      targets: ["p3", "p1", "p2"].map((id) => ({ kind: "PAYMENT" as const, id })),
    });
    const order = f.sqlValues.map((v) => v.find((x) => typeof x === "string" && /^p\d$/.test(x)));
    expect(order).toEqual(["p1", "p2", "p3"]);
  });

  it("N4: a mark audits before nothing / after the category; a restore before the category / after nothing", async () => {
    const f = fake({ advances: ["a1"] });
    const mark = {
      category: "UNAPPLIED" as const,
      targets: [{ kind: "ADVANCE" as const, id: "a1" }],
    };
    await keepReviewTargets({ db: f.db }, ctx, mark);
    await restoreReviewTargets({ db: f.db }, ctx, mark);
    const metas = f.tx.auditLog.create.mock.calls.map((c: any) =>
      JSON.parse(JSON.stringify(c[0].data.meta)),
    );
    expect([metas[0].before, metas[0].after]).toEqual([null, { category: "UNAPPLIED" }]);
    expect([metas[1].before, metas[1].after]).toEqual([{ category: "UNAPPLIED" }, null]);
  });

  it("T12b: keeping one leg of a split payment marks every leg, VOID legs included", async () => {
    const f = fake({
      payments: [{ id: "p1", paymentGroupId: "g1" }],
      legs: { g1: ["p1", "p2", "p3"] }, // p3 is a VOID leg: the group read has no status filter
    });
    const out = await keepReviewTargets({ db: f.db }, ctx, {
      category: "STALE_DRAFT",
      targets: [{ kind: "PAYMENT", id: "p1" }],
    });
    expect(out).toEqual({ kept: 1, already: 0 });
    const marked = f.sqlValues.map((v) => v.find((x) => typeof x === "string" && /^p\d$/.test(x)));
    expect(marked.sort()).toEqual(["p1", "p2", "p3"]);
    expect(f.tx.auditLog.create).toHaveBeenCalledTimes(3);
  });

  it.each([
    ["DISPUTED", "PAYMENT"],
    ["OVERPAID", "PAYMENT"],
    ["UNAPPLIED", "PAYMENT"], // an advance category with a payment target
    ["STALE_DRAFT", "ADVANCE"], // a payment category with an advance target
    ["NOPE", "PAYMENT"],
  ])("T12b: %s with a %s target is a 400 and writes nothing", async (category, kind) => {
    const f = fake({ payments: [{ id: "p1", paymentGroupId: null }], advances: ["a1"] });
    await expect(
      keepReviewTargets({ db: f.db }, ctx, {
        category: category as never,
        targets: [{ kind: kind as never, id: "p1" }],
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(f.db.$transaction).not.toHaveBeenCalled();
  });

  it("an empty list and a list over the page cap are refused", async () => {
    const f = fake({});
    await expect(
      keepReviewTargets({ db: f.db }, ctx, { category: "STALE_DRAFT", targets: [] }),
    ).rejects.toBeInstanceOf(BadRequestException);
    const many = Array.from({ length: 51 }, (_, i) => ({ kind: "PAYMENT" as const, id: `p${i}` }));
    await expect(
      keepReviewTargets({ db: f.db }, ctx, { category: "STALE_DRAFT", targets: many }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it("a target this tenant does not own is a 404 and stores nothing", async () => {
    const f = fake({ payments: [{ id: "p1", paymentGroupId: null }] });
    await expect(
      keepReviewTargets({ db: f.db }, ctx, {
        category: "STALE_DRAFT",
        targets: [
          { kind: "PAYMENT", id: "p1" },
          { kind: "PAYMENT", id: "p-other" },
        ],
      }),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(f.tx.$queryRaw).not.toHaveBeenCalled();
    expect(f.tx.auditLog.create).not.toHaveBeenCalled();
  });

  it("a second Keep on the same row is already, with no audit row", async () => {
    const f = fake({ advances: ["a1"], inserted: () => false });
    const out = await keepReviewTargets({ db: f.db }, ctx, {
      category: "UNAPPLIED",
      targets: [{ kind: "ADVANCE", id: "a1" }],
    });
    expect(out).toEqual({ kept: 0, already: 1 });
    expect(f.tx.auditLog.create).not.toHaveBeenCalled();
  });

  it("every insert is ON CONFLICT DO NOTHING RETURNING, never a create (a caught P2002 poisons the transaction)", () => {
    const src = require("fs").readFileSync(
      require("path").join(__dirname, "payment-review-writer.ts"),
      "utf8",
    );
    expect(src).toMatch(/ON CONFLICT[\s\S]*DO NOTHING[\s\S]*RETURNING/);
    expect(src).not.toMatch(/paymentReviewDismissal\.create/);
  });
});

describe("restoreReviewTargets / flagPayment / clearPaymentFlag (W-1491 P2)", () => {
  it("Bring back deletes the marks of the covered rows and audits each one removed", async () => {
    const f = fake({ payments: [{ id: "p1", paymentGroupId: "g1" }], legs: { g1: ["p1", "p2"] } });
    const out = await restoreReviewTargets({ db: f.db }, ctx, {
      category: "STALE_DRAFT",
      targets: [{ kind: "PAYMENT", id: "p1" }],
    });
    expect(out.restored).toBe(2);
    expect(f.tx.auditLog.create).toHaveBeenCalledTimes(2);
  });

  it("Flag payment needs a note", async () => {
    const f = fake({});
    await expect(
      flagPayment({ db: f.db }, ctx, { paymentId: "p1", reason: "  " }),
    ).rejects.toMatchObject({
      response: { code: API_ERROR_CODES.AUDIT_REASON_REQUIRED },
    });
    expect(f.db.$transaction).not.toHaveBeenCalled();
  });

  it("a payment of another tenant cannot be flagged or cleared (404)", async () => {
    const f = fake({});
    (f.tx.invoicePayment as any).findFirst = jest.fn(async () => null);
    await expect(
      flagPayment({ db: f.db }, ctx, { paymentId: "p1", reason: "wrong amount" }),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(clearPaymentFlag({ db: f.db }, ctx, { paymentId: "p1" })).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });
});
