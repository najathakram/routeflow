import { readWithEncodingFallback } from "./decode-bytes";
import { decodeLegacyBytes } from "./decode-stream";

/** W-1437 PR-1: the walk keeps its state across chunks, so a sequence split anywhere reads the same as whole. */
const textOf = async (
  source: AsyncIterable<Buffer | Uint8Array | string> | Buffer,
  encoding: "utf-8" | "windows-1252",
) => {
  let out = "";
  for await (const piece of decodeLegacyBytes(source as never, { encoding })) out += piece;
  return out;
};
const chunked = (bytes: Buffer, size: number) =>
  (async function* () {
    for (let i = 0; i < bytes.length; i += size) yield bytes.subarray(i, i + size);
  })();
const run = (bytes: Buffer, size: number) =>
  readWithEncodingFallback(
    async () => (size === 0 ? bytes : chunked(bytes, size)),
    (source, encoding) => textOf(source as never, encoding),
  );

// BOM + valid C2 A0 + valid E2 80 94 + one lone 0xA0 (line 2)
const BODY = Buffer.concat([
  Buffer.from([0xef, 0xbb, 0xbf]),
  Buffer.from("a b — c\n", "utf8"),
  Buffer.from("d"),
  Buffer.from([0xa0]),
  Buffer.from("e —\n", "utf8"),
]);

describe("decode-bytes: chunk boundaries", () => {
  it.each([0, 1, 2, 3, 5, 7])(
    "chunk size %i: the same text, one repair naming line 2",
    async (size) => {
      const r = await run(BODY, size);
      expect(r.encoding).toBe("utf-8");
      expect(r.value).toBe("a b — c\nd e —\n");
      expect(r.issues.map((i) => [i.code, i.physicalLine])).toEqual([["STRAY_BYTE_REPAIRED", 2]]);
    },
  );

  it.each([0, 1, 4])(
    "chunk size %i: without a BOM it reads as Windows-1252 and shows the check",
    async (size) => {
      const r = await run(BODY.subarray(3), size);
      expect(r.encoding).toBe("windows-1252");
      expect(r.issues.map((i) => i.code)).toEqual(["ENCODING_CHECK"]);
    },
  );
});

describe("decode-bytes: a file with no newline at all", () => {
  it("names line 1", async () => {
    const r = await run(Buffer.from([...Buffer.from("Acme"), 0xa0, ...Buffer.from("Café")]), 0);
    expect(r.encoding).toBe("windows-1252");
    expect(r.issues[0]).toMatchObject({ code: "ENCODING_CHECK", physicalLine: 1 });
  });
});

describe("decode-bytes: opens", () => {
  it.each([
    [
      "a BOM file with a stray byte",
      Buffer.concat([
        Buffer.from([0xef, 0xbb, 0xbf]),
        Buffer.from("aéb"),
        Buffer.from([0xa0, 0x0a]),
      ]),
      2,
    ],
    ["a file with no BOM", Buffer.concat([Buffer.from("aéb"), Buffer.from([0xa0, 0x0a])]), 2],
    ["clean UTF-8", Buffer.from("aéb\n"), 1],
  ])("%s opens the file the expected number of times", async (_name, bytes, opens) => {
    let n = 0;
    await readWithEncodingFallback(
      async () => {
        n++;
        return bytes;
      },
      (source, encoding) => textOf(source as never, encoding),
    );
    expect(n).toBe(opens);
  });
});
