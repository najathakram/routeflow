import * as fs from "fs";
import * as path from "path";
import * as ts from "typescript";

/**
 * W-913 (SA-932 §B): no credit note is ever written on the walk-in account. Every code path under apps/api/src
 * that WRITES a CreditNote row must go through `assertCreditCustomerNotWalkIn`, called BEFORE the write.
 *
 * Structural proof (TypeScript AST, no regex over source; L-205: structure, never scraped text):
 *   1. INVENTORY - every function/method that calls `creditNote.create|createMany|upsert` (or inserts into the
 *      "CreditNote" table by raw SQL) must EQUAL the table below, both ways. A NEW writer fails until it is listed
 *      here with its guard; a removed/renamed one fails until its row is dropped.
 *   2. CALL PROOF - each listed writer contains a real CallExpression to the guard, positioned before its first
 *      write (a comment, a string or a renamed method cannot satisfy it).
 *   3. CALLERS - the writers are private plumbing: only the listed callers may reach them, so a new door to a
 *      credit-note write is a conscious edit of this table (reissue and create() reach insertCreditNoteInTx; the
 *      inline capture reaches mintStandaloneInTx).
 */
const GUARD = "assertCreditCustomerNotWalkIn";

const WRITERS: Record<string, string> = {
  "credit-notes/credit-notes.service.ts::CreditNotesService.mintStandaloneInTx": GUARD,
  "credit-notes/credit-notes.service.ts::CreditNotesService.insertCreditNoteInTx": GUARD,
};

/** writer method name -> the callers allowed to reach it (key: file::Class.method). */
const CALLERS: Record<string, string[]> = {
  insertCreditNoteInTx: [
    "credit-notes/credit-notes.service.ts::CreditNotesService.create",
    "credit-notes/credit-note-reissue.service.ts::CreditNoteReissueService.reissue",
  ],
  mintStandaloneInTx: [
    "returns/inline-returns.service.ts::InlineReturnsService.issueCreditInTx",
    "returns/cash-left.ts::billCashLeftInTx", // W-3361: the paid-out part of an undone return's memo
  ],
};

const WRITE_OPS = new Set(["create", "createMany", "createManyAndReturn", "upsert"]);

const parse = (name: string, text: string) =>
  ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true);

/** The enclosing `Class.method` (or free function) name of a node, or null. */
function unitName(node: ts.Node): string | null {
  for (let n: ts.Node | undefined = node; n; n = n.parent) {
    if (ts.isMethodDeclaration(n) && n.name && ts.isClassDeclaration(n.parent)) {
      return `${n.parent.name?.text ?? "<anon>"}.${n.name.getText()}`;
    }
    if (ts.isFunctionDeclaration(n) && n.name) return n.name.text;
  }
  return null;
}

/** `<anything>.creditNote.<write op>(...)` calls, and raw-SQL inserts into the "CreditNote" table. */
function creditNoteWrites(sf: ts.SourceFile): Array<{ node: ts.Node; pos: number }> {
  const out: Array<{ node: ts.Node; pos: number }> = [];
  const visit = (n: ts.Node) => {
    if (
      ts.isCallExpression(n) &&
      ts.isPropertyAccessExpression(n.expression) &&
      WRITE_OPS.has(n.expression.name.text) &&
      ts.isPropertyAccessExpression(n.expression.expression) &&
      n.expression.expression.name.text === "creditNote"
    ) {
      out.push({ node: n, pos: n.getStart() });
    }
    if (
      ts.isTaggedTemplateExpression(n) &&
      /INSERT\s+INTO\s+"?CreditNote"?\b/i.test(n.template.getText())
    ) {
      out.push({ node: n, pos: n.getStart() });
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

/** Start positions of real calls named `name` (`name(...)` or `x.name(...)`) inside `node`. */
function callPositions(node: ts.Node, name: string): number[] {
  const out: number[] = [];
  const visit = (n: ts.Node) => {
    if (ts.isCallExpression(n)) {
      const e = n.expression;
      const callee = ts.isIdentifier(e)
        ? e.text
        : ts.isPropertyAccessExpression(e)
          ? e.name.text
          : "";
      if (callee === name) out.push(n.getStart());
    }
    ts.forEachChild(n, visit);
  };
  visit(node);
  return out.sort((a, b) => a - b);
}

const SRC = path.join(__dirname, "..");
function walk(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
    const full = path.join(dir, d.name);
    if (d.isDirectory()) return d.name === "node_modules" ? [] : walk(full);
    return d.name.endsWith(".ts") && !/\.(spec|test|db\.spec)\.ts$/.test(d.name) ? [full] : [];
  });
}
const rel = (f: string) => path.relative(SRC, f).split(path.sep).join("/");
const files = new Map(walk(SRC).map((f) => [rel(f), parse(f, fs.readFileSync(f, "utf8"))]));

function inventory(): Map<string, { sf: ts.SourceFile; positions: number[]; node: ts.Node }> {
  const out = new Map<string, { sf: ts.SourceFile; positions: number[]; node: ts.Node }>();
  for (const [file, sf] of files) {
    for (const w of creditNoteWrites(sf)) {
      const unit = unitName(w.node) ?? "<top level>";
      const key = `${file}::${unit}`;
      const cur = out.get(key);
      if (cur) cur.positions.push(w.pos);
      else out.set(key, { sf, positions: [w.pos], node: w.node });
    }
  }
  return out;
}

function enclosingUnit(node: ts.Node): ts.Node | null {
  for (let n: ts.Node | undefined = node; n; n = n.parent) {
    if (ts.isMethodDeclaration(n) || ts.isFunctionDeclaration(n)) return n;
  }
  return null;
}

describe("the scanner itself (so a silent no-match cannot pass the checks below)", () => {
  it("finds creditNote writes and raw inserts, ignores reads and other models", () => {
    const sf = parse(
      "x.ts",
      `class A {
         m(tx) { return tx.creditNote.create({ data: {} }); }
         n(tx) { return tx.creditNote.findMany({}); }
         o(tx) { return tx.invoice.create({ data: {} }); }
         p(tx) { return tx.creditNote.createMany({ data: [] }); }
         q(tx) { return tx.$executeRaw\`INSERT INTO "CreditNote" (id) VALUES (1)\`; }
       }`,
    );
    expect(creditNoteWrites(sf).map((w) => unitName(w.node))).toEqual(["A.m", "A.p", "A.q"]);
  });

  it("a guard in a comment or a string is not a call; a real call is, with its position", () => {
    const sf = parse(
      "x.ts",
      `class A { m(tx) { /* ${GUARD}(tx) */ const s = "${GUARD}(tx)"; ${GUARD}(tx, 1); } }`,
    );
    expect(callPositions(sf, GUARD)).toHaveLength(1);
  });

  it("the real tree yields a plausible inventory (not zero)", () => {
    expect(inventory().size).toBeGreaterThanOrEqual(2);
  });
});

describe("every CreditNote writer refuses the walk-in account first (W-913)", () => {
  it("the writers found in apps/api/src equal the guarded table, both directions", () => {
    expect([...inventory().keys()].sort()).toEqual(Object.keys(WRITERS).sort());
  });

  it.each(Object.entries(WRITERS))(
    "%s calls %s as a real call BEFORE its first CreditNote write",
    (key, guard) => {
      const found = inventory().get(key);
      expect(found).toBeDefined();
      const unit = enclosingUnit(found!.node)!;
      const calls = callPositions(unit, guard);
      expect(calls.length).toBeGreaterThan(0);
      expect(calls[0]).toBeLessThan(Math.min(...found!.positions));
    },
  );

  it.each(Object.entries(CALLERS))(
    "%s is reached only from its listed callers",
    (writerMethod, allowed) => {
      const callers = new Set<string>();
      for (const [file, sf] of files) {
        const visit = (n: ts.Node) => {
          if (
            ts.isCallExpression(n) &&
            ts.isPropertyAccessExpression(n.expression) &&
            n.expression.name.text === writerMethod
          ) {
            callers.add(`${file}::${unitName(n) ?? "<top level>"}`);
          }
          ts.forEachChild(n, visit);
        };
        visit(sf);
      }
      expect([...callers].sort()).toEqual([...allowed].sort());
    },
  );
});

/**
 * W-1504 PR-3b (R6): every restore of an applied note names its audit row (`RestoreRow`, 4th argument). A caller
 * that passes "enclosing" writes the one `credit-note.*` row for the whole event itself; any other caller gets an
 * `unapplied` row with its cause. The table is exact, so a new restore caller, or a changed row, is a conscious edit.
 */
const RESTORE = "restoreCreditFromPaymentInTx";
const CNS = "credit-notes/credit-notes.service.ts";
const RESTORE_ROWS: Record<string, string> = {
  [`${CNS}::CreditNotesService.cancelStandaloneInTx`]: `"enclosing"`,
  [`${CNS}::CreditNotesService.voidWithReversalInTx`]: `"enclosing"`,
  [`${CNS}::CreditNotesService.giveAppliedBackInTx`]: `{cause:"invoice-edit"}`,
  [`${CNS}::CreditNotesService.pullBackOrderCreditPair`]: `{cause:"order-pull-back"}`,
  [`${CNS}::CreditNotesService.releaseCreditsInTx`]: `{cause}`,
  [`${CNS}::CreditNotesService.settleOrderCreditsInTx`]: `{cause:"order-settle"}`,
  [`${CNS}::CreditNotesService.unapplyFromInvoice`]: `{cause:"unapply"}`,
};

/** `file::unit` -> the row argument's text (whitespace dropped) for each `x.restoreCreditFromPaymentInTx(...)` call. */
function restoreRows(file: string, sf: ts.SourceFile): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  const visit = (n: ts.Node) => {
    if (
      ts.isCallExpression(n) &&
      ts.isPropertyAccessExpression(n.expression) &&
      n.expression.name.text === RESTORE
    ) {
      out.push([
        `${file}::${unitName(n) ?? "<top level>"}`,
        (n.arguments[3]?.getText() ?? "<none>").replace(/\s+/g, ""),
      ]);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

function unitNode(key: string): ts.Node {
  const [file, unit] = key.split("::");
  let found: ts.Node | null = null;
  const visit = (n: ts.Node) => {
    if (!found && ts.isMethodDeclaration(n) && unitName(n) === unit) found = n;
    ts.forEachChild(n, visit);
  };
  visit(files.get(file)!);
  return found!;
}

describe("W-1504 PR-3b: every credit restore names its audit row", () => {
  it("the scanner reads the 4th argument, and a changed row is seen (red probe)", () => {
    const src = `class S {
        a(tx) { return this.${RESTORE}(tx, null, p, { cause: "unapply" }); }
        b(tx) { return this.${RESTORE}(tx, null, p, "enclosing", 5, {}); }
        c(tx) { return this.${RESTORE}(tx, null, p); }
      }`;
    expect(restoreRows("x.ts", parse("x.ts", src))).toEqual([
      ["x.ts::S.a", `{cause:"unapply"}`],
      ["x.ts::S.b", `"enclosing"`],
      ["x.ts::S.c", "<none>"],
    ]);
    // the probe: the real file with unapply's row swapped to "enclosing" no longer matches the table
    const real = fs.readFileSync(path.join(SRC, CNS), "utf8");
    const swapped = real.replace(`{ cause: "unapply" }`, `"enclosing"`);
    expect(swapped).not.toBe(real);
    expect(Object.fromEntries(restoreRows(CNS, parse(CNS, swapped)))).not.toEqual(RESTORE_ROWS);
  });

  it("the restore calls in apps/api/src equal the table, call for call", () => {
    const all = [...files].flatMap(([file, sf]) => restoreRows(file, sf));
    expect(all).toHaveLength(Object.keys(RESTORE_ROWS).length);
    expect(Object.fromEntries(all)).toEqual(RESTORE_ROWS);
  });

  // W-1504 PR-3c (R-1436 LOW): releaseCreditsInTx's `{cause}` is one of exactly two, set by its two callers.
  it("releaseCreditsInTx's callers pass its two causes: invoice-void and order-release", () => {
    const causes: string[] = [];
    const visit = (n: ts.Node) => {
      if (
        ts.isCallExpression(n) &&
        ts.isPropertyAccessExpression(n.expression) &&
        n.expression.name.text === "releaseCreditsInTx"
      )
        causes.push(n.arguments[2]?.getText() ?? "<none>");
      ts.forEachChild(n, visit);
    };
    for (const [, sf] of files) visit(sf);
    expect(causes.sort()).toEqual([`"invoice-void"`, `"order-release"`]);
  });

  it.each(Object.entries(RESTORE_ROWS).filter(([, row]) => row === `"enclosing"`))(
    '%s passes "enclosing", so it writes the event\'s one credit-note row itself',
    (key) => {
      // PR-3c wrote void-with-reversal's row, so no "enclosing" caller is excepted any more
      expect(callPositions(unitNode(key), "writeCreditNoteEventInTx").length).toBeGreaterThan(0);
    },
  );
});

/**
 * W-1504 PR-3c (R-1477 LOW, pc-6): the two note locks 3c added sit before the reads they guard (B1052, Invoice ->
 * CreditNote). The suites stay green without them, so the order is pinned here, on the real source's AST.
 */
describe("W-1504 PR-3c: the note locks come before the reads they guard", () => {
  const VOID = "invoices/invoice-void-tx.ts";

  /** The function or method named `unit` (`fn` or `Class.method`) in `sf`. */
  function findUnit(sf: ts.SourceFile, unit: string): ts.Node | null {
    let found: ts.Node | null = null;
    const visit = (n: ts.Node) => {
      if (
        !found &&
        (ts.isMethodDeclaration(n) || ts.isFunctionDeclaration(n)) &&
        unitName(n) === unit
      )
        found = n;
      ts.forEachChild(n, visit);
    };
    visit(sf);
    return found;
  }

  /** Start of the first `<x>.<model>.<op>(...)` call inside `node`. */
  function firstModelCall(node: ts.Node, model: string, op: string): number | undefined {
    const out: number[] = [];
    const visit = (n: ts.Node) => {
      if (
        ts.isCallExpression(n) &&
        ts.isPropertyAccessExpression(n.expression) &&
        n.expression.name.text === op &&
        ts.isPropertyAccessExpression(n.expression.expression) &&
        n.expression.expression.name.text === model
      )
        out.push(n.getStart());
      ts.forEachChild(n, visit);
    };
    visit(node);
    return out.sort((a, b) => a - b)[0];
  }

  /** B1664 guard (the void's one read of the sourced notes): lockSourcedCreditNotes, then that read. */
  function voidLocksFirst(sf: ts.SourceFile): boolean {
    const fn = findUnit(sf, "assertNoLiveReturnCreditCut");
    if (!fn) return false;
    const lock = callPositions(fn, "lockSourcedCreditNotes")[0];
    const read = firstModelCall(fn, "creditNote", "findMany");
    return lock !== undefined && read !== undefined && lock < read;
  }

  /** The standalone cancel: the note lock, then the before figures. */
  function cancelLocksFirst(sf: ts.SourceFile): boolean {
    const fn = findUnit(sf, "CreditNotesService.cancelStandaloneInTx");
    if (!fn) return false;
    const lock = callPositions(fn, "lockCreditNotes")[0];
    const before = callPositions(fn, "snapshotCreditNoteInTx")[0];
    return lock !== undefined && before !== undefined && lock < before;
  }

  it("the void guard locks the invoice's sourced notes, then reads them", () => {
    expect(voidLocksFirst(files.get(VOID)!)).toBe(true);
  });

  it("the standalone cancel locks its note before it reads the before figures", () => {
    expect(cancelLocksFirst(files.get(CNS)!)).toBe(true);
  });

  it("red probe: removing either lock call fails its pin", () => {
    const v = fs.readFileSync(path.join(SRC, VOID), "utf8");
    const vCut = v.replace("await lockSourcedCreditNotes(tx, invoiceId);", "");
    expect(vCut).not.toBe(v);
    expect(voidLocksFirst(parse(VOID, vCut))).toBe(false);

    const c = fs.readFileSync(path.join(SRC, CNS), "utf8");
    const cCut = c.replace(
      "await lockCreditNotes(tx, this.prisma.getTenantId(), [creditNoteId]);",
      "",
    );
    expect(cCut).not.toBe(c);
    expect(cancelLocksFirst(parse(CNS, cCut))).toBe(false);
  });
});
