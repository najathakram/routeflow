import { rebaseInvoiceEdit, type RebaseServer } from "./invoice-edit-rebase";

/** W-2583: after a refused or lost save the page reads the invoice again and these three cases decide what happens. */
const line = (id: string, qty: number, unitPrice = 10) => ({
  id,
  orderItemId: `oi-${id}`,
  productId: `p-${id}`,
  description: id.toUpperCase(),
  qty,
  unitPrice,
  notes: undefined as string | undefined,
  discount: undefined as number | undefined,
});
const server = (extra: Partial<RebaseServer<ReturnType<typeof line>>> = {}) => ({
  updatedAt: "t1",
  header: { notes: "", terms: "Net 30" },
  lines: [line("a", 2), line("b", 3)],
  payments: [] as Array<{ id: string; amount: number; status?: string; method?: string }>,
  ...extra,
});

describe("rebaseInvoiceEdit", () => {
  const base = server();
  const mine = { header: { ...base.header }, lines: [line("a", 5), line("b", 3)] };

  it("payment landed: only money moved, so the typing stays and the amount is reported", () => {
    const fresh = server({
      updatedAt: "t2",
      payments: [
        { amount: 50, status: "PAID", method: "CASH" },
        { amount: 9, status: "VOID", method: "CASH" },
      ],
    });
    expect(rebaseInvoiceEdit(base, mine, fresh)).toEqual({ kind: "payment", paid: 50, credit: 0 });
  });

  it("other person changed line 2: typed lines stay, their values win on untouched lines", () => {
    const fresh = server({
      updatedAt: "t2",
      header: { notes: "their note", terms: "Net 30" },
      lines: [line("a", 2), { ...line("b", 7), id: "b2" }],
    });
    const out = rebaseInvoiceEdit(base, mine, fresh);
    expect(out.kind).toBe("changed");
    if (out.kind !== "changed") return;
    expect(out.state.lines.map((l) => [l.id, l.qty])).toEqual([
      ["a", 5],
      ["b2", 7],
    ]);
    expect(out.state.header).toEqual({ notes: "their note", terms: "Net 30" });
  });

  it("W-3164: someone's new words on a line are kept, mine on that line are named, and a landed save is known", () => {
    const say = (description: string) => ({ ...line("b", 3), description });
    const fresh = server({ updatedAt: "t2", lines: [line("a", 2), say("Crate, red")] });
    const theirs = rebaseInvoiceEdit(base, mine, fresh);
    expect(theirs.kind === "changed" && theirs.state.lines[1].description).toBe("Crate, red");
    const other = { ...mine, lines: [line("a", 2), say("Crate, blue")] };
    expect(rebaseInvoiceEdit(base, other, fresh)).toMatchObject({ clash: ["B"] });
    const same = { ...mine, lines: [line("a", 2), say("Crate, red ")] };
    expect(rebaseInvoiceEdit(base, same, fresh, true)).toEqual({ kind: "saved" });
  });

  it("W-3164: a payment and someone's line discount: theirs is kept, and my own on that line is named", () => {
    const off = (n: number) => ({ ...line("b", 3), discount: n });
    const payments = [{ amount: 50, status: "PAID" }];
    const fresh = server({ updatedAt: "t2", payments, lines: [line("a", 2), off(3)] });
    const theirs = rebaseInvoiceEdit(base, mine, fresh);
    expect(theirs.kind === "changed" && theirs.state.lines[1].discount).toBe(3);
    const both = rebaseInvoiceEdit(base, { ...mine, lines: [line("a", 2), off(5)] }, fresh);
    expect(both).toMatchObject({ kind: "changed", clash: ["B"] });
  });

  it("W-3164: a line discount whose answer was lost is found saved", () => {
    const lines = [{ ...line("a", 2), discount: 5 }, line("b", 3)];
    const fresh = server({ updatedAt: "t2", lines });
    const typed = { header: { ...base.header }, lines };
    expect(rebaseInvoiceEdit(base, typed, fresh, true)).toEqual({ kind: "saved" });
  });

  it("a line note is the other person's: every rebased line carries the stored one", () => {
    const fresh = server({
      updatedAt: "t2",
      payments: [{ amount: 50, status: "PAID" }],
      lines: [
        { ...line("a", 2), notes: "back door" },
        { ...line("b", 3), notes: "ring twice" },
      ],
    });
    const out = rebaseInvoiceEdit(base, mine, fresh);
    expect(out.kind === "changed" && out.state.lines).toMatchObject([
      { id: "a", qty: 5, notes: "back door" },
      { id: "b", qty: 3, notes: "ring twice" },
    ]);
  });

  it("applied credit is not a payment, and an unconfirmed check is not named", () => {
    const fresh = server({
      updatedAt: "t2",
      payments: [
        { amount: 20, status: "PAID", method: "CREDIT_NOTE" },
        { amount: 5, status: "PAID", method: "ADVANCE" },
        { amount: 90, status: "DRAFT", method: "CHECK" },
      ],
    });
    expect(rebaseInvoiceEdit(base, mine, fresh)).toEqual({ kind: "payment", paid: 0, credit: 25 });
  });

  it.each([
    ["their price, my quantity", line("a", 5), line("a", 2, 12), [5, 12]],
    ["their quantity, my price", line("a", 2, 12), line("a", 7), [7, 12]],
  ])("merges by field: %s", (_n, typed, stored, expected) => {
    const out = rebaseInvoiceEdit(
      base,
      { header: { ...base.header }, lines: [typed, line("b", 3)] },
      server({ updatedAt: "t2", lines: [stored, line("b", 3)] }),
    );
    expect(
      out.kind === "changed" && [out.state.lines[0].qty, out.state.lines[0].unitPrice],
    ).toEqual(expected);
  });

  it("a line added here takes the id of the new stored line of the same product, one to one", () => {
    const added = { productId: "p-c", qty: 1, unitPrice: 4 };
    const fresh = server({
      updatedAt: "t2",
      header: { notes: "their note", terms: "Net 30" },
      lines: [line("a", 2), line("b", 3), { ...line("c", 1, 4), id: "c9" }],
    });
    const out = rebaseInvoiceEdit(
      base,
      {
        header: { ...base.header },
        lines: [...base.lines, added as never, { ...added } as never],
      },
      fresh,
      true,
    );
    expect(out.kind === "changed" && out.state.lines.map((l) => l.id)).toEqual([
      "a",
      "b",
      "c9",
      undefined,
    ]);
  });

  it("W-2653: a charge my unanswered save stored is taken once, by its name", () => {
    const base = server();
    const charge = { ...line("", 1), id: undefined, productId: undefined, description: "Delivery" };
    const stored = { ...line("li-9", 1), productId: undefined, description: "Delivery" };
    const out = rebaseInvoiceEdit(
      base,
      { header: base.header, lines: [...base.lines, charge as never] },
      server({ updatedAt: "2026-01-02", lines: [...base.lines, stored as never, line("li-8", 3)] }),
      true,
    );
    expect(out.kind).toBe("changed");
    if (out.kind !== "changed") return;
    expect(out.state.lines.filter((l) => l.description === "Delivery")).toHaveLength(1);
  });

  it("W-2653: a charge the server trimmed and taxed is taken once, with the stored rate", () => {
    const base = server();
    const charge = {
      ...line("", 1),
      id: undefined,
      productId: undefined,
      description: "Delivery ",
      taxRate: 0,
    };
    const stored = {
      ...line("li-9", 1),
      productId: undefined,
      description: "Delivery",
      taxRate: 0.08,
    };
    const out = rebaseInvoiceEdit(
      base,
      { header: base.header, lines: [...base.lines, charge as never] },
      server({ updatedAt: "2026-01-02", lines: [...base.lines, stored as never, line("li-8", 3)] }),
      true,
    );
    expect(out.kind).toBe("changed");
    if (out.kind !== "changed") return;
    const delivery = out.state.lines.filter((l) => l.description?.trim() === "Delivery");
    expect(delivery).toHaveLength(1);
    expect(delivery[0]).toMatchObject({ id: "li-9", taxRate: 0.08 });
  });

  it("same content stored: the lost save did land", () => {
    const fresh = server({ updatedAt: "t2", lines: [{ ...line("a", 5), id: "a9" }, line("b", 3)] });
    expect(rebaseInvoiceEdit(base, mine, fresh, true)).toEqual({ kind: "saved" });
  });

  it("after an answered refusal my new line and their new line are both kept", () => {
    const out = rebaseInvoiceEdit(
      base,
      { header: { ...base.header }, lines: [...base.lines, { productId: "p-c", qty: 3 } as never] },
      server({ updatedAt: "t2", lines: [...base.lines, line("c", 5)] }),
    );
    expect(out.kind === "changed" && out.state.lines.map((l) => l.qty)).toEqual([2, 3, 3, 5]);
  });

  const moved = (lines: ReturnType<typeof line>[], notes = "") =>
    server({ updatedAt: "t2", header: { notes, terms: "Net 30" }, lines });

  it.each([
    [
      "we changed the same field",
      [line("a", 5), line("b", 3)],
      [line("a", 4), line("b", 3)],
      ["A"],
    ],
    ["they took off a line I changed", [line("a", 5), line("b", 3)], [line("b", 3)], ["A"]],
    ["they changed a line I took off", [line("b", 3)], [line("a", 4), line("b", 3)], ["A"]],
    ["two lines", [line("a", 5), line("b", 6)], [line("a", 4), line("b", 7)], ["A", "B"]],
  ])("names every clash: %s", (_n, typed, stored, clash) => {
    const out = rebaseInvoiceEdit(
      base,
      { header: { ...base.header }, lines: typed },
      moved(stored),
    );
    expect(out).toMatchObject({ kind: "changed", clash });
  });

  it("names an invoice field we both changed", () => {
    const out = rebaseInvoiceEdit(
      base,
      { header: { notes: "mine", terms: "Net 30" }, lines: base.lines },
      moved(base.lines, "theirs"),
    );
    expect(out).toMatchObject({ kind: "changed", clash: ["the notes"] });
  });

  it("an equal change is not a clash, and a cut says so", () => {
    const typed = { header: { ...base.header }, lines: [line("a", 1), line("b", 3)] };
    expect(rebaseInvoiceEdit(base, typed, moved([line("a", 1), line("b", 3)]))).toMatchObject({
      clash: [],
      same: [{ name: "A", orderItemId: "oi-a", qty: 1, lowered: true }],
    });
  });

  it("my unanswered save landed and something else changed: no clash, my cut is listed as stored", () => {
    const out = rebaseInvoiceEdit(base, mine, moved([line("a", 5), line("b", 3)], "theirs"), true);
    expect(out).toMatchObject({ kind: "changed", clash: [], same: [{ name: "A", qty: 5 }] });
  });

  it("an equal cut is recorded on its own when only the prices differ", () => {
    const out = rebaseInvoiceEdit(
      base,
      { header: { ...base.header }, lines: [line("a", 1, 12), line("b", 3)] },
      moved([line("a", 1, 9), line("b", 3)]),
    );
    expect(out).toMatchObject({
      clash: ["A"],
      same: [{ name: "A", orderItemId: "oi-a", qty: 1, lowered: true }],
    });
  });

  it("a removed line stays off when nothing compared was changed on it", () => {
    const touched = { ...line("a", 2), overrideReason: "match" }; // price typed, then put back
    const out = rebaseInvoiceEdit(
      base,
      { header: { ...base.header }, lines: [touched, line("b", 5)] },
      moved([line("b", 3)]),
    );
    expect(out.kind === "changed" && out.state.lines.map((l) => l.id)).toEqual(["b"]);
  });

  it("nothing moved: the refusal stands", () => {
    expect(rebaseInvoiceEdit(base, mine, server())).toEqual({ kind: "unchanged" });
  });
});

describe("W-2602 an added line someone then set to another count", () => {
  it("is named as a clash after my unanswered save", () => {
    const added = { ...line("c", 1), id: undefined as unknown as string };
    const out = rebaseInvoiceEdit(
      server(),
      { header: { ...server().header }, lines: [...server().lines, added] },
      server({ updatedAt: "t2", lines: [...server().lines, line("c", 5)] }),
      true,
    );
    expect(out).toMatchObject({ kind: "changed", clash: ["C"] });
  });
});

describe("W-3151 the unit of a line", () => {
  const sold = (unitLabel: string, qty: number, unitPrice: number) => ({
    ...line("a", qty, unitPrice),
    unitLabel,
  });
  const base = server({ lines: [sold("Case", 1, 24)] });
  const typed = { header: { ...base.header }, lines: [sold("Box", 1, 13)] };

  it("my unit is kept whole over an untouched line, even with the same count", () => {
    const fresh = server({ updatedAt: "t2", lines: [{ ...sold("Case", 1, 24), id: "a2" }] });
    expect(rebaseInvoiceEdit(base, typed, fresh)).toMatchObject({
      clash: [],
      state: { lines: [{ id: "a2", unitLabel: "Box", qty: 1, unitPrice: 13 }] },
    });
  });

  it("both of us changed it: my line stays whole, never a mix, and it is named", () => {
    const fresh = server({ updatedAt: "t2", lines: [sold("Box", 2, 13)] });
    const counted = { header: { ...base.header }, lines: [sold("Case", 3, 24)] };
    expect(rebaseInvoiceEdit(base, counted, fresh)).toMatchObject({
      clash: ["A"],
      state: { lines: [{ unitLabel: "Case", qty: 3, unitPrice: 24 }] },
    });
  });

  it("their unit on a line I left alone is taken whole", () => {
    const fresh = server({ updatedAt: "t2", lines: [sold("Box", 2, 13)] });
    const mine = { header: { ...base.header }, lines: [sold("Case", 1, 24)] };
    expect(rebaseInvoiceEdit(base, mine, fresh)).toMatchObject({
      clash: [],
      state: { lines: [{ unitLabel: "Box", qty: 2, unitPrice: 13 }] },
    });
  });
});

it("R-4758 4: only the unit changed on a line someone took off: kept and named", () => {
  const base = server({ lines: [{ ...line("a", 1), unitLabel: "Case" } as never] });
  const mine = { header: base.header, lines: [{ ...line("a", 1), unitLabel: "Box" } as never] };
  const out = rebaseInvoiceEdit(base, mine, server({ updatedAt: "t2", lines: [] }));
  expect(out).toMatchObject({ kind: "changed", clash: [expect.anything()] });
});
