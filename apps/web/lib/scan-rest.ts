import { apiClient } from "./api-client";

/** W-3592: scans without an end key. The clock only says "the keys have stopped"; the catalog says what is a code. */
const PIECE_GAP_MS = 100; // a longer pause between two keys starts a new piece
const REST_MS = 300; // no key for this long: ask
export const PRESS_ENTER = "Press Enter to add it.";
/** Worth a question without Enter: 6 characters or more, a digit, no space. */
export const codeLike = (text: string) => /^(?=.*\d)\S{6,}$/.test(text.trim());

/** Hands over the pieces typed at the end of a field once the keys rest. `still`: nothing was typed or taken since. */
export function createScanRest(onRest: (pieces: string[], still: () => boolean) => void) {
  let [pieces, asked]: string[][] = [[], []];
  let head = ""; // left by a hand edit; the first key of a scan over selected text is one
  let last = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  function set(next: string[], edit = "") {
    clearTimeout(timer);
    [pieces, head] = [next, edit];
  }
  /** Asks once; called at once when the field is left. */
  function now() {
    const mine = pieces;
    if (!mine.length || asked === mine) return;
    asked = mine;
    onRest(mine, () => mine === pieces);
  }
  function push(before: string, after: string, at: number) {
    const joins = at - last <= PIECE_GAP_MS;
    last = at;
    if (after === before || !after.startsWith(before)) return set([], after);
    const open = joins ? head || pieces.at(-1) || "" : "";
    set([...(joins ? pieces.slice(0, -1) : pieces), open + after.slice(before.length)]);
    timer = setTimeout(now, REST_MS);
  }
  return { now, push, end: () => set([]) };
}

/** A longer saved code starts with this one, or it can't be told: then only Enter says that the code is whole. */
async function mayGoOn(code: string, timeout?: number): Promise<boolean> {
  const bare = (c?: string | null) => (c ?? "").toUpperCase().replace(/^[^1-9A-Z]+|[^0-9A-Z]/g, "");
  try {
    const params = { scanCode: code, limit: 20 };
    const rows: any[] = (await apiClient.get("/products", { params, timeout })).data.data;
    const codes = (p: any) =>
      [p.barcode, p.sku, p.unitSku].concat(p.barcodes?.map((b: any) => b.code));
    const longer = (c?: string | null) => bare(c) !== bare(code) && bare(c).startsWith(bare(code));
    return rows.length >= params.limit || rows.flatMap(codes).some(longer);
  } catch {
    return true;
  }
}

type Piece<P> = { text: string; code?: string; why?: string; product?: P; matches?: P[] };

/**
 * What each piece is: `product` when it counts, else `why` its code does not. A code cut by a pause is one piece, also
 * when it does not count or has no answer (`matches` is set only when no product has the code).
 */
export async function askRest<P>(
  pieces: string[],
  find: (code: string) => Promise<{ product?: P; matches?: P[]; miss: string }>,
  timeout?: number,
) {
  const ask = async (text: string): Promise<Piece<P>> => {
    const code = text.trim();
    if (!codeLike(code)) return { text };
    const [found, goesOn] = await Promise.all([find(code), mayGoOn(code, timeout)]);
    const unknown = `${code} is not on the bill. Press Enter to look it up.`;
    const why = found.product ? PRESS_ENTER : found.matches ? unknown : found.miss;
    return { text, code, why, ...found, product: goesOn ? undefined : found.product };
  };
  const all = pieces.length > 1 ? [pieces.join("")] : [];
  const [one, ...parts] = await Promise.all([...all, ...pieces].map(ask));
  return parts.length && (!one.code || one.matches) ? parts : [one];
}
