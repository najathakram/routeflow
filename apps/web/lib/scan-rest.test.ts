import { askRest, createScanRest } from "./scan-rest";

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
  let asked: string[][];
  let still: () => boolean;
  let rest: ReturnType<typeof createScanRest>;
  let text: string;
  let at: number;
  beforeEach(() => {
    jest.useFakeTimers();
    [asked, text, at] = [[], "", 0];
    rest = createScanRest((pieces, s) => {
      asked.push(pieces);
      still = s;
    });
  });
  afterEach(() => jest.useRealTimers());
  function wait(ms: number) {
    at += ms;
    jest.advanceTimersByTime(ms);
  }
  function put(next: string) {
    rest.push(text, next, at);
    text = next;
  }
  function keys(typed: string, gap = 10) {
    for (const key of typed) {
      wait(gap);
      put(text + key);
    }
  }

  it("asks 300 ms after the last key, once, also when the field is left then", () => {
    keys(A, 100);
    wait(299);
    expect(asked).toEqual([]);
    wait(1);
    rest.now();
    expect(asked).toEqual([[A]]);
    expect(still()).toBe(true);
  });

  it("asks at once when the field is left, and not again", () => {
    keys(A);
    rest.now();
    wait(1_000);
    expect(asked).toEqual([[A]]);
  });

  it("a longer pause starts a new piece", () => {
    keys("12", 101);
    wait(101);
    keys(A);
    wait(300);
    expect(asked).toEqual([["1", "2", A]]);
  });

  it.each([
    ["a key", () => put(`${text}1`)],
    ["a hand edit", () => put(text.slice(1))],
    ["an end key", () => rest.end()],
  ])("%s ends an answer's say", (_n, then) => {
    keys(A);
    wait(300);
    then();
    expect(still()).toBe(false);
  });

  it("knows what the newest question is about, and that a new key is not in it", () => {
    keys(A);
    expect(rest.asks(A)).toBe(false); // not asked yet
    wait(300);
    expect(rest.asks(A)).toBe(true);
    put(`${text}1`);
    expect(rest.asks(A)).toBe(false);
    rest.now();
    expect([rest.asks(A), rest.asks("BAG-01")]).toEqual([true, false]);
    rest.end();
    expect(rest.asks(A)).toBe(false);
  });

  it("a hand edit ends the run", () => {
    keys(A);
    put(text.slice(0, -1));
    rest.now();
    wait(1_000);
    keys("5");
    wait(300);
    expect(asked).toEqual([["5"]]);
  });

  it("the first key of a scan over selected text belongs to the code", () => {
    keys("OLD", 200);
    wait(100);
    put(A[0]);
    keys(A.slice(1));
    wait(300);
    expect(asked.at(-1)).toEqual([A]);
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
    const parts = await askRest<string>(pieces, find);
    const stays = parts.filter((p) => !p.product).map((p) => p.text);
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
