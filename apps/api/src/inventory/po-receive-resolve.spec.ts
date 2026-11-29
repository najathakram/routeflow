import { resolveReceiveLines } from "./po-receive-resolve";

/** B1520 (SA-1324 option A): each receive entry names exactly one PO line, and no line twice. */
const A = { id: "poi-a", productId: "prod-p" };
const B = { id: "poi-b", productId: "prod-q" };
const A2 = { id: "poi-a2", productId: "prod-p" }; // a second line of A's product

const lineIds = (r: ReturnType<typeof resolveReceiveLines>) =>
  r.ok ? r.resolved.map((x) => x.line.id) : r.fault;

describe("resolveReceiveLines (B1520)", () => {
  it("an id or itemId names its line; a unique productId names its line", () => {
    expect(lineIds(resolveReceiveLines([A, B], [{ id: "poi-a" }, { itemId: "poi-b" }]))).toEqual([
      "poi-a",
      "poi-b",
    ]);
    expect(lineIds(resolveReceiveLines([A, B], [{ productId: "prod-q" }]))).toEqual(["poi-b"]);
  });

  it("an id wins over the productId when both name the same line", () => {
    expect(lineIds(resolveReceiveLines([A, A2], [{ id: "poi-a2", productId: "prod-p" }]))).toEqual([
      "poi-a2",
    ]);
  });

  it("REG-B1520: the same line named twice is REPEATED, by id, by itemId, or by id then productId", () => {
    const repeated = { kind: "REPEATED", productId: "prod-p" };
    expect(lineIds(resolveReceiveLines([A], [{ itemId: "poi-a" }, { itemId: "poi-a" }]))).toEqual(
      repeated,
    );
    expect(lineIds(resolveReceiveLines([A], [{ id: "poi-a" }, { itemId: "poi-a" }]))).toEqual(
      repeated,
    );
    expect(
      lineIds(resolveReceiveLines([A, B], [{ itemId: "poi-a" }, { productId: "prod-p" }])),
    ).toEqual(repeated);
  });

  it("REG-B1520: a productId alone on a PO with two lines of it is AMBIGUOUS", () => {
    expect(lineIds(resolveReceiveLines([A, A2], [{ productId: "prod-p" }]))).toEqual({
      kind: "AMBIGUOUS",
      productId: "prod-p",
    });
  });

  it("an id and a productId of different lines is MISMATCH", () => {
    expect(lineIds(resolveReceiveLines([A, B], [{ id: "poi-a", productId: "prod-q" }]))).toEqual({
      kind: "MISMATCH",
      productId: "prod-q",
    });
  });

  it("B1237 kept: an entry that names nothing on the PO is NOT_ON_PO with what it named", () => {
    expect(lineIds(resolveReceiveLines([A], [{ productId: "prod-x" }]))).toEqual({
      kind: "NOT_ON_PO",
      ref: "prod-x",
    });
    expect(lineIds(resolveReceiveLines([A], [{ id: "poi-x" }]))).toEqual({
      kind: "NOT_ON_PO",
      ref: "poi-x",
    });
    // An unknown id is not rescued by a productId that is on the PO: the id wins.
    expect(lineIds(resolveReceiveLines([A], [{ id: "poi-x", productId: "prod-p" }]))).toEqual({
      kind: "NOT_ON_PO",
      ref: "prod-p",
    });
    expect(lineIds(resolveReceiveLines([A], [{}]))).toEqual({
      kind: "NOT_ON_PO",
      ref: "(none given)",
    });
  });

  it("the first fault in entry order is the one reported", () => {
    expect(
      lineIds(
        resolveReceiveLines([A], [{ productId: "prod-x" }, { id: "poi-a" }, { id: "poi-a" }]),
      ),
    ).toEqual({ kind: "NOT_ON_PO", ref: "prod-x" });
  });
});
