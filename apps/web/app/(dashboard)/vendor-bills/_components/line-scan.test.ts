import { land, LINE, lineOf, putBack } from "./line-scan";

/** W-3584: the rule for a scan in a bill line, without a page. */
type Row = Parameters<typeof lineOf>[0] & { qty: string; unitCost: string; costTyped?: boolean };
const row = (productId: string, qty: string, unitCost = "9.99", more = {}): Row => ({
  productId,
  description: productId && `Acme ${productId}`,
  qty,
  unitCost,
  ...more,
});
const BAG = { id: "bag", name: "Acme bag" } as Parameters<typeof land>[2];
const put = {
  add: (rows: Row[]) => [...rows, row("bag", "1", "2.50")],
  fill: (r: Row) => ({ ...r, ...row("bag", r.qty, "2.50") }),
};
const read = (rows?: Row[]) => rows?.map((r) => `${r.productId} ${r.qty} x ${r.unitCost}`);
/** A line `was`, then the same line as the scan's keys left it. */
function typed(was: Row, keys: Partial<Row>) {
  const line = lineOf(was);
  return { line, was, after: { ...was, ...keys } };
}

describe("putBack", () => {
  it("takes the scan's digits out, and the mark that the cost was typed", () => {
    const { line, was, after } = typed(row("cola", "3", ""), { unitCost: "7330", costTyped: true });
    const [back] = putBack([after], { line, after, was });
    expect(back.unitCost).toBe("");
    expect(back.costTyped).toBeUndefined();
  });

  it("leaves what somebody changed since", () => {
    const { line, was, after } = typed(row("cola", "3"), { unitCost: "9.997330" });
    const now = [{ ...after, unitCost: "7.25" }];
    expect(read(putBack(now, { line, after, was }))).toEqual(["cola 3 x 7.25"]);
  });

  it("a figure typed behind the scan stays, without the scan's digits", () => {
    const { line, was, after } = typed(row("cola", "3"), { qty: "3733000000035" });
    const now = [{ ...after, qty: "37330000000355" }];
    expect(read(putBack(now, { line, after, was, typed: "5" }))).toEqual(["cola 5 x 9.99"]);
  });

  it.each([
    ["1234.50", "1234.50"],
    [".75", ".75"],
    ["13.0", "13.0"], // a 5 may still come
    ["5.", "5"],
    ["+5", "5"],
    [".", "9.99"],
    ["-", "9.99"],
    ["5e", "9.99"],
  ])("%j typed behind the scan leaves the cost at %s", (keys, cost) => {
    const { line, was, after } = typed(row("cola", "3"), { unitCost: "3733000000035" });
    const now = [{ ...after, unitCost: "" }]; // what a number box holds after a bad key
    expect(read(putBack(now, { line, after, was, typed: keys }))).toEqual([`cola 3 x ${cost}`]);
  });

  it.each([
    [undefined, 3733000000035, "24", 24], // New bill keeps a number
    [6, 3733000000035, "0", undefined],
    [6, 3733000000035, "-", 6],
    ["", "3733000000035", "24", "24"], // a saved bill keeps text
  ])("a pack of %j, %j scanned in, %j typed: %j", (before, scanned, keys, packSize) => {
    const { line, was, after } = typed(row("cola", "3", "9.99", { packSize: before }), {
      packSize: scanned,
    } as object);
    expect(putBack([after], { line, after, was, typed: keys })[0]).toMatchObject({ packSize });
  });

  it("another line of the same product is not touched", () => {
    const { line, was, after } = typed(row("cola", "3"), { qty: "3733" });
    const now = [row("cola", "3733"), after];
    expect(read(putBack(now, { line, after, was }))).toEqual(["cola 3733 x 9.99", "cola 3 x 9.99"]);
  });
});

describe("land", () => {
  const name = { name: true, picker: false, there: true };

  it("a line with a product keeps it, its count and its cost", () => {
    const { line, was, after } = typed(row("cola", "3"), {});
    const landed = land([after], { line, was, after, ...name }, BAG, put);
    expect(read(landed.rows)).toEqual(["cola 3 x 9.99", "bag 1 x 2.50"]);
  });

  it("a line without one takes the scan", () => {
    const { line, was, after } = typed(row("", "2", ""), { description: "733000000035" });
    const landed = land([after], { line, was, after, ...name }, BAG, put);
    expect(read(landed.rows)).toEqual(["bag 2 x 2.50"]);
  });

  it("typed text of a line without a product stays", () => {
    const was = { ...row("", "1", "15"), description: "Delivery" };
    const line = lineOf(was);
    const after = { ...was, description: "Delivery733000000035" };
    const { rows } = land([after], { line, was, after, ...name }, BAG, put);
    expect(rows?.[0].description).toBe("Delivery");
    expect(read(rows)).toEqual([" 1 x 15", "bag 1 x 2.50"]);
  });

  it("a line that is gone: the scan is a line of its own", () => {
    const { line, was, after } = typed(row("", "1", ""), {});
    const { rows } = land([row("cola", "7")], { line, was, after, ...name }, BAG, put);
    expect(read(rows)).toEqual(["cola 7 x 9.99", "bag 1 x 2.50"]);
  });

  it("the scan's text is gone from the name: nothing is added", () => {
    const { line, was, after } = typed(row("", "1", ""), {});
    expect(land([after], { line, was, after, ...name, there: false }, BAG, put)).toEqual({});
  });
});

it("the mark goes along with a change and never into a saved form", () => {
  const cola = row("cola", "3");
  const line = lineOf(cola);
  expect({ ...cola, qty: "4" }[LINE]).toBe(line);
  expect(JSON.parse(JSON.stringify(cola))).toEqual(row("cola", "3"));
});
