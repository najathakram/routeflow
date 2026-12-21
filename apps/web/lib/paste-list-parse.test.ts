import { PASTE_LIST_MAX_ROWS, parsePasteList } from "./paste-list-parse";

/**
 * W-2475: the pasted text becomes (code, quantity) rows or a named error row. Nothing is coerced:
 * the quick-add parser (parseAddQty) turns junk into 1 and clamps 10000 to 9999, which on a paste
 * would book a quantity nobody typed.
 */
const MAX = 9999;
const ok = (text: string) => {
  const r = parsePasteList(text, MAX);
  if (r.tooMany) throw new Error("too many");
  return r;
};

describe("parsePasteList", () => {
  it("tab, comma, semicolon and last-space rows give a code and a quantity; quoted cells, CRLF and a BOM header row are handled", () => {
    const r = ok(
      '\uFEFFSKU,Qty\r\nACME-100\t3\r\nACME-200, 12\r\nACME-300;4\r\nACME 400 5\r\n\r\n"A,B",6\r\n',
    );
    expect(r.errors).toEqual([]);
    expect(r.rows.map((x) => [x.code, x.qty])).toEqual([
      ["ACME-100", 3],
      ["ACME-200", 12],
      ["ACME-300", 4],
      ["ACME 400", 5],
      ["A,B", 6],
    ]);
  });

  it("'1,200', '1e3', '2.5', '0', '-1', '' and '10000' are error rows", () => {
    for (const q of ["1,200", "1e3", "2.5", "0", "-1", "", "10000"]) {
      const r = ok(`ACME-100\t${q}`);
      expect(r.rows).toEqual([]);
      expect(r.errors).toHaveLength(1);
    }
    expect(ok("ACME-100\t").errors[0].reason).toBe("no-qty");
    expect(ok("ACME-100").errors[0].reason).toBe("no-qty");
    expect(ok("ACME-100\t2.5").errors[0].reason).toBe("bad-qty");
    expect(ok("ACME-100\t9999").rows[0].qty).toBe(9999);
  });

  it("a trailing empty spreadsheet cell is ignored; a missing quantity is still reported", () => {
    expect(ok("ACME-100\t3\t").rows).toEqual([
      expect.objectContaining({ code: "ACME-100", qty: 3 }),
    ]);
    expect(ok("ACME-100\t\t").errors[0].reason).toBe("no-qty");
  });

  it("a comma row with 3 cells is an error row; a tab row with '1,200' is too", () => {
    expect(ok("ACME-100,1,200").rows).toEqual([]);
    expect(ok("ACME-100,1,200").errors[0].reason).toBe("shape");
    expect(ok("ACME-100\t1,200").rows).toEqual([]);
    expect(ok("ACME-100\t1\t2").errors[0].reason).toBe("shape");
  });

  it("a code is kept verbatim ('00123'); '1.23E+11' is an error row; 201 rows are refused whole", () => {
    const r = ok("00123, 2\n1.23E+11, 3");
    expect(r.rows).toEqual([expect.objectContaining({ code: "00123", qty: 2 })]);
    expect(r.errors[0].reason).toBe("spreadsheet-code");
    const rows = (n: number) => Array.from({ length: n }, (_, i) => `SKU${i}, 1`).join("\n");
    expect(PASTE_LIST_MAX_ROWS).toBe(200);
    expect(parsePasteList(rows(200), MAX).tooMany).toBe(false);
    expect(parsePasteList(rows(201), MAX)).toEqual({ tooMany: true, count: 201 });
  });
});
