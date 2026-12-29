import { apiClient } from "./api-client";

/** W-3592: scans without an end key. The clock only says "the keys have stopped"; the catalog says what is a code. */
const PIECE_GAP_MS = 100; // a longer pause between two keys starts a new piece
const REST_MS = 300; // no key for this long: ask
const PRESS_ENTER = "Press Enter to add it.";
export const PRESS_ALL = "Press Enter to look up all that is in the box.";
/** Worth a question without Enter: 6 characters or more (the API takes 64), a digit, no space. */
export const codeLike = (text: string) => /^(?=.*\d)\S{6,64}$/.test(text.trim());

/** Keys without a pause. `asked` once only; `why` it stays in the box, by all that the box holds: Enter takes all. */
export type Piece = { text: string; asked?: boolean; why?: (box: string) => string };

/** Keeps a field's text in pieces. Once the keys rest, `onRest` gets the ones not asked about yet. */
export function createScanRest(onRest: (run: Piece[]) => void) {
  let pieces: Piece[] = [];
  let head = ""; // the text before them: a hand edit's, or the first key of a scan over selected text
  let last = 0;
  let timer: ReturnType<typeof setTimeout> | undefined; // set while keys come
  const text = () => head + pieces.map((p) => p.text).join("");
  const stop = () => (timer = void clearTimeout(timer));
  function end(edit = "") {
    stop();
    [pieces, head] = [[], edit];
  }
  /** Called at once when the field is left. */
  function now() {
    stop();
    const run = pieces.filter((p) => !p.asked);
    if (run.length) onRest(run);
  }
  function push(after: string, at: number) {
    const before = text();
    const joins = at - last <= PIECE_GAP_MS;
    last = at;
    if (after === before || !after.startsWith(before)) return end(after);
    let open = "";
    if (joins && pieces.length) open = pieces.pop()!.text;
    else if (joins) [open, head] = [head, ""];
    pieces.push({ text: open + after.slice(before.length) });
    stop();
    timer = setTimeout(now, REST_MS);
  }
  /** For Create or Save: all the text, also what a hand edit left. */
  function all() {
    stop();
    if (head) [pieces, head] = [[{ text: head }, ...pieces], ""];
    return [...pieces];
  }
  const has = (p: Piece) => pieces.includes(p);
  /** Takes a saved code out, also from before later scans. Not from before a few keys: they may belong to it, unless `sure`. */
  function take(code: Piece[], sure?: boolean) {
    const behind = pieces[pieces.indexOf(code.at(-1)!) + 1];
    if (!has(code.at(-1)!) || (!sure && behind && !codeLike(behind.text))) return false;
    pieces = pieces.filter((p) => !code.includes(p));
    return true;
  }
  /** Ends when no key is on its way, so that no scan is cut. */
  async function calm() {
    while (timer) await new Promise((next) => setTimeout(next, 50));
  }
  /** The codes that had their turn and stay. */
  const left = () => pieces.filter((p) => p.why);
  const why = () => left().at(-1)?.why?.(text().trim());
  return { now, all, push, end: () => end(), text, has, take, calm, left, why };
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

type Found<P> = { product?: P; matches?: P[]; miss: string; failed?: boolean };
/** `saved`: found, though a longer saved code may start with it. */
type Answer<P> = Partial<Found<P>> & Pick<Piece, "why"> & { of: Piece[]; code?: string; saved?: P };

/**
 * Asks about each piece, once: `product` when it counts. Pieces that rest together may be one code cut by a pause, so
 * their whole goes first, also when it has no answer (`matches` is set only when no product has the code).
 * `enter`: as after Enter, the whole is asked whatever it looks like, and no longer code is looked for.
 */
export async function askRest<P>(
  run: Piece[],
  find: (code: string) => Promise<Found<P>>,
  timeout?: number,
  enter?: boolean,
) {
  // Not a whole that the API would refuse, when codes in it can be asked by themselves.
  const any = (code: string) => code.length <= 64 || !run.some((p) => codeLike(p.text));
  run.forEach((p) => (p.asked = true));
  const ask = async (of: Piece[]): Promise<Answer<P>> => {
    const code = of
      .map((p) => p.text)
      .join("")
      .trim();
    if (!codeLike(code) && !(enter && of.length === run.length && any(code))) return { of };
    const longer = enter ? false : mayGoOn(code, timeout);
    const [found, goesOn] = await Promise.all([find(code), longer]);
    const why = (box: string) => {
      if (found.failed && (box !== code || of.length > 1))
        return "Scan lookup failed. Keep only one code in the box, then press Enter.";
      if (found.failed) return `${code}: scan lookup failed. Press Enter to try again.`;
      if (!found.product && !found.matches) return found.miss;
      if (box !== code)
        return `${code} is not on the bill. Keep only this code in the box, then press Enter.`;
      return found.product ? PRESS_ENTER : `${code} is not on the bill. Press Enter to look it up.`;
    };
    const product = goesOn ? undefined : found.product;
    return { of, code, why, ...found, product, saved: found.product };
  };
  const all = run.length > 1 ? [run] : [];
  const [one, ...parts] = await Promise.all([...all, ...run.map((p) => [p])].map(ask));
  return parts.some((p) => p.code) && (!one.code || one.matches) ? parts : [one];
}
