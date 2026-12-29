import { askRest, createScanRest, type Piece } from "./scan-rest";

const mockGet = jest.fn();
jest.mock("./api-client", () => ({ apiClient: { get: (...a: unknown[]) => mockGet(...a) } }));

const A = "733000000011";
const SAVED = [A, "0123456", "BAG-01"];
let list: object[];
beforeEach(() => {
  list = [];
  mockGet.mockReset().mockImplementation(() => Promise.resolve({ data: { data: list } }));
});

describe("createScanRest", () => {
  /** Every question, as its pieces. */
  let asked: Piece[][];
  let rest: ReturnType<typeof createScanRest>;
  let at: number;
  beforeEach(() => {
    jest.useFakeTimers();
    [asked, at] = [[], 0];
    rest = createScanRest((run) => {
      asked.push(run);
      run.forEach((p) => (p.asked = true));
    });
  });
  afterEach(() => jest.useRealTimers());
  function wait(ms: number) {
    at += ms;
    jest.advanceTimersByTime(ms);
  }
  const put = (next: string) => rest.push(next, at);
  function keys(typed: string, gap = 10) {
    for (const key of typed) {
      wait(gap);
      put(rest.text() + key);
    }
  }
  /** A scan and its rest. */
  function scan(code: string) {
    wait(400);
    keys(code);
    wait(300);
    return asked.at(-1)!;
  }
  const texts = () => asked.map((run) => run.map((p) => p.text));

  it("asks 300 ms after the last key, once, also when the field is left then", () => {
    keys(A, 100);
    wait(299);
    expect(asked).toEqual([]);
    wait(1);
    rest.now();
    expect(texts()).toEqual([[A]]);
  });

  it("asks at once when the field is left, and not again", () => {
    keys(A);
    rest.now();
    wait(1_000);
    expect(texts()).toEqual([[A]]);
  });

  it("a longer pause starts a new piece", () => {
    keys("12", 101);
    wait(101);
    keys(A);
    wait(300);
    expect(texts()).toEqual([["1", "2", A]]);
  });

  it("each scan is asked about once, by itself, and leaves the text by itself", () => {
    const runs = [A, "BAG-01", A].map(scan);
    expect(texts()).toEqual([[A], ["BAG-01"], [A]]);
    expect(runs.map((run) => rest.take(run))).toEqual([true, true, true]);
    expect(rest.text()).toBe("");
  });

  it("an answer in any order takes its own text", () => {
    const runs = ["999000111222", A, "BAG-01"].map(scan);
    expect(rest.take(runs[2])).toBe(true);
    expect(rest.take(runs[1])).toBe(true);
    expect(rest.take(runs[1])).toBe(false);
    expect(rest.text()).toBe("999000111222");
  });

  it("a few keys behind a code may belong to it: it stays", () => {
    const run = scan("CRATE-1");
    wait(400);
    keys("0");
    expect(rest.take(run)).toBe(false);
    expect(rest.text()).toBe("CRATE-10");
  });

  it("a key at once behind a code that was asked: asked again, whole", () => {
    keys("CRATE-1");
    rest.now();
    keys("0");
    wait(300);
    expect(texts()).toEqual([["CRATE-1"], ["CRATE-10"]]);
    expect(rest.take(asked[0])).toBe(false);
  });

  it.each([
    ["a hand edit", () => put(rest.text().slice(1))],
    ["an end key", () => rest.end()],
  ])("%s ends an answer's say", (_n, then) => {
    const run = scan(A);
    then();
    expect(rest.take(run)).toBe(false);
  });

  it("a hand edit ends the run", () => {
    keys(A);
    put(rest.text().slice(0, -1));
    rest.now();
    wait(1_000);
    keys("5");
    wait(300);
    expect(texts()).toEqual([["5"]]);
    expect(rest.text()).toBe(`${A.slice(0, -1)}5`);
  });

  it("the first key of a scan over selected text belongs to the code", () => {
    keys("OLD", 200);
    wait(100);
    put(A[0]);
    keys(A.slice(1));
    wait(300);
    expect(texts().at(-1)).toEqual([A]);
  });

  it("is calm only while no key is on its way", async () => {
    let calm = false;
    keys("7");
    void rest.calm().then(() => (calm = true));
    await jest.advanceTimersByTimeAsync(299);
    expect(calm).toBe(false);
    await jest.advanceTimersByTimeAsync(51);
    expect(calm).toBe(true);
  });
});

describe("askRest", () => {
  const find = (code: string) =>
    Promise.resolve(
      code.startsWith("DOWN")
        ? { miss: "failed" }
        : SAVED.includes(code)
          ? { product: code, miss: "" }
          : { matches: [], miss: "not found" },
    );
  /** What counts, and what stays in the field. */
  async function taken(...pieces: string[]) {
    const run = pieces.map((text) => ({ text }));
    const parts = await askRest<string>(run, find);
    const stays = parts.filter((p) => !p.product).flatMap((p) => p.of.map(({ text }) => text));
    return [parts.flatMap((p) => p.product ?? []), stays.join("")];
  }

  it("a pause inside a code is one code", async () => {
    expect(await taken("7330000", "00011")).toEqual([[A], ""]);
  });

  it("each piece counts for itself, the others stay", async () => {
    expect(await taken("12", A, "BAG-01", "999000")).toEqual([[A, "BAG-01"], "12999000"]);
  });

  it("asks for the whole up to 64 characters", async () => {
    const asked = async (length: number) => {
      mockGet.mockClear();
      await taken("9".repeat(length - A.length), A);
      return mockGet.mock.calls.length;
    };
    expect(await asked(64)).toBe(3);
    expect(await asked(65)).toBe(2);
  });

  it("the whole without an answer: no piece of it counts", async () => {
    expect(await taken("DOWN", A)).toEqual([[], `DOWN${A}`]);
  });

  it.each([
    [{ barcode: `${A}5` }, []],
    [{ sku: `0${A}5` }, []],
    [{ unitSku: `${A}-A` }, []],
    [{ barcodes: [{ code: `${A}5` }] }, []],
    [{ barcode: A, sku: null, barcodes: [{ code: `0${A}` }] }, [A]],
    [{ barcode: `1${A}`, name: `${A} box` }, [A]],
  ])("a longer saved code %j", async (row, counts) => {
    list = [row];
    expect((await taken(A))[0]).toEqual(counts);
  });

  it("asks nothing about short, wordy or spaced text", async () => {
    for (const text of ["12345", "Freight", "BAG 01"]) await taken(text);
    expect(mockGet).not.toHaveBeenCalled();
  });
});
