import { buyerSearchWhere } from "./buyer-catalog-where";

type Row = Record<string, unknown>;
/** Reads a clause the way the database does: AND, OR, a relation, contains without case. */
const matches = (row: Row | null | undefined, where: Row): boolean =>
  !!row &&
  Object.entries(where).every(([key, want]) => {
    if (key === "AND") return (want as Row[]).every((w) => matches(row, w));
    if (key === "OR") return (want as Row[]).some((w) => matches(row, w));
    const { contains } = want as { contains?: string };
    if (contains === undefined) return matches(row[key] as Row, want as Row);
    return String(row[key] ?? "")
      .toLowerCase()
      .includes(contains.toLowerCase());
  });
const FIELDS = ["name", "sku", "barcode", "unitSku", "variantName"];
/** One phrase in one field: what the shop did before W-4027. */
const byPhrase = (row: Row, phrase: string) => {
  const ci = { contains: phrase, mode: "insensitive" };
  const own = FIELDS.map((f) => ({ [f]: ci }));
  return matches(row, { OR: [...own, { parent: { name: ci } }, { parent: { sku: ci } }] });
};

const rows: Record<string, Row> = {
  mint: { name: "Acme 50K - Mint - 5ct", sku: "AC 50-M", barcode: "012345678905" },
  grape: { name: "Acme 50K - Grape - 5ct", sku: "AC 50-G", unitSku: "ONE-7" },
  classic: { name: "Classic", variantName: "Classic", parent: { name: "Acme Chips", sku: "CH-1" } },
  other: { name: "Zed Mint  Tea", sku: null, parent: null },
};
const found = (search: string) =>
  Object.keys(rows).filter((k) => matches(rows[k], buyerSearchWhere(search)));

describe("buyerSearchWhere: every word somewhere (W-4027)", () => {
  it.each([
    ["acme mint", ["mint"]],
    ["mint acme", ["mint"]],
    ["  ACME \t  mint  ", ["mint"]],
    ["chips classic", ["classic"]],
    ["ch-1 classic", ["classic"]],
    ["acme 50-g", ["grape"]],
    ["mint", ["mint", "other"]],
    ["acme", ["mint", "grape", "classic"]],
    ["acme lime", []],
    ["AC 50-M", ["mint"]],
    ["012345678905", ["mint"]],
    ["one-7", ["grape"]],
    ["", ["mint", "grape", "classic", "other"]],
  ])("%j finds %j", (search, want) => {
    expect(found(search)).toEqual(want);
  });

  it("finds all a phrase found", () => {
    const texts = Object.values(rows).flatMap((r) =>
      [r, r.parent as Row].flatMap((o) =>
        Object.values(o ?? {}).filter((v) => typeof v === "string"),
      ),
    ) as string[];
    let tried = 0;
    for (const text of texts)
      for (let from = 0; from < text.length; from++)
        for (let to = from + 1; to <= text.length; to++) {
          const phrase = text.slice(from, to).trim();
          const before = Object.keys(rows).filter((k) => byPhrase(rows[k], phrase));
          expect(found(phrase)).toEqual(expect.arrayContaining(before));
          tried++;
        }
    expect(tried).toBeGreaterThan(500);
  });

  it("a very long search asks the database for 20 words at most", () => {
    expect(buyerSearchWhere("a ".repeat(5000)).AND).toHaveLength(20);
  });
});
