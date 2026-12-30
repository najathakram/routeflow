import { apiClient } from "./api-client";

/** W-3592: scans without an end key. The clock only says "the keys have stopped"; the catalog says what is a code. */
const PIECE_GAP_MS = 100; // a longer pause between two keys starts a new piece
const REST_MS = 300; // no key for this long: ask
export const PRESS_ENTER = "Press Enter to add it.";
export const PRESS_ALL = "Press Enter to look up all that is in the box.";
/** Worth a question without Enter: 6 characters or more (the API takes 64), a digit, no space. */
export const codeLike = (text: string) => /^(?=.*\d)\S{6,64}$/.test(text.trim());

/** Keys without a pause. `asked` once only; `why` it stays in the box, by all that the box holds: Enter takes all. */
export type Piece = {
  text: string;
  asked?: boolean;
  why?: (box: string) => string;
  /** W-3584, a bill line's field: what stood there before its first key, and the question that is out. */
  was?: unknown;
  by?: { end: boolean };
};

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
  /** The pieces without an answer yet. The next key starts a new one. */
  function open() {
    stop();
    last = 0;
    return pieces.filter((p) => !p.why);
  }
  function push(after: string, at: number, was?: unknown) {
    const before = text();
    const joins = at - last <= PIECE_GAP_MS;
    last = at;
    if (after === before || !after.startsWith(before)) return end(after);
    let from: Piece = { text: "", was };
    if (joins && pieces.length) from = pieces.pop()!;
    else if (joins) [from.text, head] = [head, ""];
    pieces.push({ text: from.text + after.slice(before.length), was: from.was });
    stop();
    timer = setTimeout(now, REST_MS);
  }
  const has = (p: Piece) => pieces.includes(p);
  /** Takes a saved code out, also from before later scans. Not from before a few keys: they may belong to it. */
  function take(code: Piece[]) {
    const behind = pieces[pieces.indexOf(code.at(-1)!) + 1];
    if (!has(code.at(-1)!) || (behind && !codeLike(behind.text))) return false;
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
  return { now, open, push, end: () => end(), text, has, take, calm, left, why };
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
type Answer<P> = Partial<Found<P>> & Pick<Piece, "why"> & { of: Piece[]; code?: string };

/**
 * Asks about each piece, once: `product` when it counts. Pieces that rest together may be one code cut by a pause, so
 * their whole goes first, also when it has no answer (`matches` is set only when no product has the code).
 */
export async function askRest<P>(
  run: Piece[],
  find: (code: string) => Promise<Found<P>>,
  timeout?: number,
  /** `sure`: an end key said that the code is whole. */
  { worth = codeLike, sure = false } = {},
) {
  run.forEach((p) => (p.asked = true));
  const ask = async (of: Piece[]): Promise<Answer<P>> => {
    const code = of
      .map((p) => p.text)
      .join("")
      .trim();
    if (!worth(code)) return { of };
    const [found, goesOn] = await Promise.all([find(code), !sure && mayGoOn(code, timeout)]);
    const why = (box: string) => {
      if (found.failed && (box !== code || of.length > 1))
        return "Scan lookup failed. Keep only one code in the box, then press Enter.";
      if (found.failed) return `${code}: scan lookup failed. Press Enter to try again.`;
      if (!found.product && !found.matches) return found.miss;
      if (box !== code)
        return `${code} is not on the bill. Keep only this code in the box, then press Enter.`;
      return found.product ? PRESS_ENTER : `${code} is not on the bill. Press Enter to look it up.`;
    };
    return { of, code, why, ...found, product: goesOn ? undefined : found.product };
  };
  const all = run.length > 1 ? [run] : [];
  const [one, ...parts] = await Promise.all([...all, ...run.map((p) => [p])].map(ask));
  return parts.length && (!one.code || one.matches) ? parts : [one];
}
