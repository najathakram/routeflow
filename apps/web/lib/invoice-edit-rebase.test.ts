import { rebaseInvoiceEdit, type RebaseServer } from "./invoice-edit-rebase";

/** W-2583: after a refused or lost save the page reads the invoice again and these three cases decide what happens. */
const line = (id: string, qty: number, unitPrice = 10) => ({
  id,
  orderItemId: `oi-${id}`,
  productId: `p-${id}`,
  qty,
  unitPrice,
  notes: undefined as string | undefined,
});
const server = (extra: Partial<RebaseServer<ReturnType<typeof line>>> = {}) => ({
  updatedAt: "t1",
  header: { notes: "", terms: "Net 30" },
  lines: [line("a", 2), line("b", 3)],
  payments: [] as Array<{ id: string; amount: number; status?: string }>,
  ...extra,
});

describe("rebaseInvoiceEdit", () => {
  const base = server();
  const mine = { header: { ...base.header }, lines: [line("a", 5), line("b", 3)] };

  it("payment landed: only money moved, so the typing stays and the amount is reported", () => {
    const fresh = server({
      updatedAt: "t2",
      payments: [
        { id: "pay-1", amount: 50 },
        { id: "pay-2", amount: 9, status: "VOID" },
      ],
    });
    expect(rebaseInvoiceEdit(base, mine, fresh)).toEqual({ kind: "payment", amount: 50 });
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

  it("a line note is the other person's: every rebased line carries the stored one", () => {
    const fresh = server({
      updatedAt: "t2",
      payments: [{ id: "pay-1", amount: 50 }],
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

  it("same content stored: the lost save did land", () => {
    const fresh = server({ updatedAt: "t2", lines: [{ ...line("a", 5), id: "a9" }, line("b", 3)] });
    expect(rebaseInvoiceEdit(base, mine, fresh)).toEqual({ kind: "saved" });
  });

  it("nothing moved: the refusal stands", () => {
    expect(rebaseInvoiceEdit(base, mine, server())).toEqual({ kind: "unchanged" });
  });
});
