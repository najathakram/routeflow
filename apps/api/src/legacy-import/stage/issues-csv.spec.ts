import { csvCell, issueCsvLine } from "./issues-csv";

/**
 * R-403: the issue CSV is opened in a spreadsheet by the owner, and its cells carry text from a customer's file (a file
 * name, a customer, an item). A cell that starts with = + - @ tab or CR would run as a formula, so it gets a leading
 * apostrophe; quoting and "" escaping keep a comma, quote or newline inside its own cell.
 */
describe("csvCell", () => {
  it.each([
    ["=", "=HYPERLINK(1)", "'=HYPERLINK(1)"],
    ["+", "+1+1", "'+1+1"],
    ["-", "-2+3", "'-2+3"],
    ["@", "@SUM(A1)", "'@SUM(A1)"],
    ["tab", "\tcmd", "'\tcmd"],
  ])("a cell starting with %s gets a leading apostrophe", (_n, input, out) => {
    expect(csvCell(input)).toBe(out);
  });

  it("a cell starting with CR gets the apostrophe, and is quoted because it holds a CR", () => {
    expect(csvCell("\rcmd")).toBe('"\'\rcmd"');
  });

  it("a formula that also holds a quote is neutralised first, then quoted with doubled quotes", () => {
    expect(csvCell('=HYPERLINK("x")')).toBe('"\'=HYPERLINK(""x"")"');
  });

  it("an ordinary cell is untouched; a negative number as a number is not a formula (no apostrophe)", () => {
    expect(csvCell("Acme Foods")).toBe("Acme Foods");
    expect(csvCell("a-b")).toBe("a-b");
    expect(csvCell(12)).toBe("12");
  });

  it("a comma, a quote and a newline are quoted, and quotes are doubled", () => {
    expect(csvCell("a,b")).toBe('"a,b"');
    expect(csvCell('say "hi"')).toBe('"say ""hi"""');
    expect(csvCell("line1\nline2")).toBe('"line1\nline2"');
  });

  it("null is an empty cell", () => {
    expect(csvCell(null)).toBe("");
  });

  it("a row is one CRLF-ended line of seven cells in header order", () => {
    expect(
      issueCsvLine({
        fileName: "=x.csv",
        physicalLine: 4,
        recordNo: null,
        severity: "ERROR",
        code: "ROW_SHORT",
        sourceDocKey: "untyped+:7",
        message: "A row, short",
      }),
    ).toBe('\'=x.csv,4,,ERROR,ROW_SHORT,untyped+:7,"A row, short"\r\n');
  });
});
