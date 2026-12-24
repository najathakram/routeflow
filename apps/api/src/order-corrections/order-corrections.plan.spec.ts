import {
  PlanRefusal,
  chainProblem,
  figuresMatch,
  opState,
  parsePlan,
  planSha,
  type Figures,
  type PlanOp,
} from "./order-corrections.plan";

const fig = (total: string, qty: number, lines: number): Figures => ({
  order: { total: "103.20" },
  feeInvoicedQty: qty,
  invoices: [
    {
      id: "i1",
      status: "PARTIAL",
      total,
      paid: "40.00",
      balance: (Number(total) - 40).toFixed(2),
      lines,
    },
  ],
});
const BEFORE = fig("100.00", 0, 1);
const AFTER = fig("103.20", 1, 2);
const restate = (over: Partial<PlanOp> = {}): PlanOp => ({
  id: "B1",
  kind: "restate",
  orderId: "o1",
  feeLineId: "l1",
  expectBefore: BEFORE,
  expectAfter: AFTER,
  ...over,
});
const file = (ops: unknown[]) =>
  JSON.stringify({ tenantId: "t1", actorUserId: "u1", reason: "r", ops });

describe("parsePlan", () => {
  it("reads a valid plan and gives the same sha for the same bytes", () => {
    const text = file([restate()]);
    expect(parsePlan(text).ops[0]).toMatchObject({ id: "B1", kind: "restate", feeLineId: "l1" });
    expect(planSha(text)).toBe(planSha(text));
    expect(planSha(text)).not.toBe(planSha(text + " "));
  });
  it("refuses bad JSON, no ops, a duplicate id, an unknown kind and a missing field", () => {
    expect(() => parsePlan("{")).toThrow(PlanRefusal);
    expect(() => parsePlan(file([]))).toThrow(/no ops/);
    expect(() => parsePlan(file([restate(), restate()]))).toThrow(/used twice/);
    expect(() => parsePlan(file([{ ...restate(), kind: "trim" }]))).toThrow(/kind must be one of/);
    expect(() => parsePlan(file([{ ...restate(), feeLineId: undefined }]))).toThrow(
      /feeLineId is required/,
    );
    expect(() => parsePlan(file([{ ...restate(), kind: "rename" }]))).toThrow(/name is required/);
  });
  it("money is a 2-dp string, never a number", () => {
    const bad = { ...restate(), expectAfter: { ...AFTER, order: { total: 103.2 } } };
    expect(() => parsePlan(file([bad]))).toThrow(/money must be a 2-dp string/);
    const three = { ...restate(), expectAfter: { ...AFTER, order: { total: "103.200" } } };
    expect(() => parsePlan(file([three]))).toThrow(/money must be a 2-dp string/);
  });
  it("a restate whose before equals its after would change nothing and is refused", () => {
    expect(() => parsePlan(file([restate({ expectAfter: BEFORE })]))).toThrow(
      /would change nothing/,
    );
  });
});

describe("kind cut (W-1726)", () => {
  const inv = (id: string, status: string, total = "200.00", paid = "200.00") => ({
    id,
    status,
    total,
    paid,
    balance: (Number(total) - Number(paid)).toFixed(2),
    lines: 1,
  });
  const line = (qty: number, invoicedQty: number) => ({
    id: "l1",
    qty,
    invoicedQty,
    deliveredQty: qty,
  });
  const before = {
    order: { total: "400.00" },
    line: line(40, 40),
    stock: -40,
    commissionRows: 0,
    ledgerRows: 0,
    invoices: [inv("i1", "PAID"), inv("i2", "DRAFT", "200.00", "0.00")],
  };
  const after = {
    ...before,
    order: { total: "200.00" },
    line: line(20, 20),
    stock: -20,
    invoices: [inv("i1", "PAID"), inv("i2", "VOID", "200.00", "0.00")],
  };
  const cut = (over: Record<string, unknown> = {}) => ({
    id: "C1",
    kind: "cut",
    orderId: "o1",
    lineId: "l1",
    toQty: 20,
    billOnly: false,
    voidDraftId: "i2",
    expectBefore: before,
    expectAfter: after,
    ...over,
  });

  it("parses lineId, toQty and voidDraftId; feeLineId is not asked for", () => {
    const op = parsePlan(file([cut()])).ops[0];
    expect(op).toMatchObject({ kind: "cut", lineId: "l1", toQty: 20, voidDraftId: "i2" });
    expect(op.feeLineId).toBeUndefined();
    expect(op.expectAfter).toEqual(after);
  });
  it.each([
    ["no billOnly", { billOnly: undefined }, /billOnly must be false/],
    ["billOnly true", { billOnly: true }, /billOnly must be false/],
    ["toQty 0", { toQty: 0 }, /toQty must be above 0/],
    ["expectAfter qty is not toQty", { toQty: 19 }, /line\.qty must equal toQty/],
    ["another line's figures", { lineId: "l2" }, /figures of line lineId/],
    [
      "no stock figure",
      { expectBefore: { ...before, stock: undefined } },
      /stock must be a number/,
    ],
    ["the draft not listed as DRAFT", { voidDraftId: "i9" }, /a cut changes no invoice/],
    [
      "an invoice that changes",
      { expectAfter: { ...after, invoices: [inv("i1", "PARTIAL"), after.invoices[1]] } },
      /a cut changes no invoice/,
    ],
    [
      "equal expects",
      { voidDraftId: undefined, toQty: 40, expectAfter: before },
      /would change nothing/,
    ],
  ])("refuses %s", (_name, over, re) => {
    expect(() => parsePlan(file([cut(over)]))).toThrow(re);
  });
  it("a cut is the only op on its order", () => {
    expect(() => parsePlan(file([cut(), restate()]))).toThrow(/only op on its order/);
    expect(parsePlan(file([cut(), restate({ orderId: "o2" })])).ops).toHaveLength(2);
  });
});

describe("figuresMatch compares whole cents", () => {
  it("0.01 apart is a mismatch; a figure the plan does not list is not compared", () => {
    expect(figuresMatch(AFTER, AFTER)).toBe(true);
    expect(figuresMatch(fig("103.21", 1, 2), AFTER)).toBe(false);
    expect(figuresMatch(fig("103.20", 1, 3), AFTER)).toBe(false); // line count
    expect(figuresMatch(fig("103.20", 0, 2), AFTER)).toBe(false); // fee invoicedQty
    const extra: Figures = {
      ...AFTER,
      invoices: [...AFTER.invoices, { ...AFTER.invoices[0], id: "i2" }],
    };
    expect(figuresMatch(extra, AFTER)).toBe(true);
  });
});

describe("opState: apply, already applied, or refuse", () => {
  it("restate", () => {
    expect(opState(restate(), BEFORE, "x").state).toBe("apply");
    expect(opState(restate(), AFTER, "x").state).toBe("applied");
    expect(opState(restate(), fig("101.00", 0, 1), "x").state).toBe("refuse");
  });
  it("rename tells apart by the line name, because its totals do not move", () => {
    const rename = restate({
      id: "B2",
      kind: "rename",
      name: "New",
      expectBefore: AFTER,
      expectAfter: AFTER,
    });
    expect(opState(rename, AFTER, "Old").state).toBe("apply");
    expect(opState(rename, AFTER, "New").state).toBe("applied");
    expect(opState(rename, BEFORE, "Old").state).toBe("refuse");
  });
});

describe("chainProblem", () => {
  const rename = restate({
    id: "B2",
    kind: "rename",
    name: "N",
    expectBefore: AFTER,
    expectAfter: AFTER,
  });
  it("a later op on the same order must start from the earlier op's after", () => {
    expect(chainProblem([restate(), rename])).toBeNull();
    expect(chainProblem([restate(), { ...rename, expectBefore: fig("103.21", 1, 2) }])).toMatch(
      /op B2: expectBefore is not op B1/,
    );
  });
  it("ops on different orders are independent", () => {
    expect(
      chainProblem([restate(), { ...rename, orderId: "o2", expectBefore: BEFORE }]),
    ).toBeNull();
  });
});
