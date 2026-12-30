import * as React from "react";
import { useToast } from "@routeflow/ui/web";
import { SCAN_LOOKUP_TIMEOUT_MS } from "@/lib/barcode-resolve";
import type { resolveBillScan } from "./bill-scan";
import type { ProductOption } from "./ProductCombobox";

type Found = Awaited<ReturnType<typeof resolveBillScan>>;
/** `title`: why it is not on the bill. `quiet`: no end key, so no Save is taken back (W-3592). */
type Scan = { title: string; said?: boolean; quiet?: Quiet };
/** `calm`: no scan is being typed now. `left`: its text is still in the box, so there is something to name. */
type Quiet = { calm: () => Promise<void>; left: () => boolean; line?: boolean }; // `line`: always a message

/**
 * W-3302: the scan box's lookups of one bill form. Save or Create waits for them, 6 seconds at most, then runs once
 * with what they found. `holds` (a saved bill): a code not found, or without an answer, keeps the waiting Save back.
 * New bill goes on without it, as before, and names each code left out once the bill is created.
 */
export function useBillScans(holds: boolean) {
  const { toast } = useToast();
  const [formNo, setFormNo] = React.useState(0);
  const [out, setOut] = React.useState<Scan[]>([]);
  const [pressed, setPressed] = React.useState<boolean | null>(null); // the waiting press's `allowDuplicate`
  const [status, setStatus] = React.useState(""); // the line under the box
  const now = React.useRef(pressed); // read when a lookup answers
  now.current = pressed;
  const scans = React.useRef(out); // the newest `out`
  const keep = (all: Scan[]) => setOut((scans.current = all));
  const turn = React.useRef<Promise<unknown>>(undefined); // ends with the last scan, or 6 seconds after it
  const left = React.useRef<Scan[]>([]);
  const gaveUp = React.useRef(false); // this press waits no longer
  const run = React.useRef<(allowDuplicate: boolean) => void>(() => {});
  const box = React.useRef<HTMLInputElement>(null);
  /** Asks now about a scan still resting in the box, unless `late`; returns the text left in the box (W-3592). */
  const ask = React.useRef<(late?: boolean) => string>(() => "");
  /** The scan being typed in a line's field (W-3584): `now` asks about it, `calm` waits for its last key. */
  const lines = React.useRef<{ now: () => void; calm: () => Promise<void> | undefined }>(undefined);
  const unfound = React.useRef(new Set<string>());

  /** Says a code that is not on the bill, once. A waiting Save on a saved bill is taken back. */
  function miss(scan: Scan, waits: boolean) {
    // The line under the box names one code, once nothing else is looked up. More than that needs a message.
    const seen = !waits && !scans.current.length && !scan.title.includes(", ");
    const box = scan.quiet && !scan.quiet.line;
    if (scan.said || (box && (waits || seen || !scan.quiet!.left()))) return;
    scan.said = true;
    const back = waits && holds && !scan.quiet;
    if (back) setPressed(null);
    else if (waits && !holds) left.current.push(scan);
    const description = "The bill isn't saved yet. Save again to save it without this item.";
    toast({ title: scan.title, variant: "error", ...(back && { description }) });
  }

  React.useEffect(() => () => void (scans.current = []), []); // the page is left
  React.useEffect(() => {
    if (pressed === null || (out.length > 0 && !gaveUp.current)) return;
    setPressed(null);
    run.current(pressed); // this render's save, so with the lines just scanned
  }, [pressed, out]);
  React.useEffect(() => {
    if (pressed === null) return;
    const end = setTimeout(() => {
      gaveUp.current = true;
      if (holds) {
        scans.current.forEach((scan) => miss(scan, true));
        return keep([]); // said to be left out, so a late answer adds nothing
      }
      left.current.push(...scans.current.filter((scan) => !scan.quiet)); // `waits` names the box's text
      keep([...scans.current]); // wakes the effect above
    }, SCAN_LOOKUP_TIMEOUT_MS);
    return () => clearTimeout(end);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pressed]);
  const restart = React.useCallback(() => {
    setFormNo((n) => n + 1);
    setOut((scans.current = [])); // an answer to an earlier form or edit adds nothing
    turn.current = undefined;
    setPressed(null);
    setStatus("");
  }, []);

  /**
   * Gives `add` what a code finds, in the order of the scans; one without an answer holds the next 6 seconds only.
   * Returns the near matches of a code that is not found, if the form is still there. A `quiet` question (W-3592) may
   * be about several codes: `add` returns the ones that are not on the bill.
   */
  async function place<P = ProductOption>(
    code: string,
    find: Promise<Omit<Found, "product"> & { product?: P }>,
    add: (product: P) => string | void,
    quiet?: Quiet,
  ) {
    const scan: Scan = { title: `${code.trim()} was not added in time.`, quiet };
    const before = turn.current;
    code.split(", ").forEach((c) => unfound.current.add(c.trim()));
    const late = new Promise((end) => setTimeout(end, SCAN_LOOKUP_TIMEOUT_MS));
    const ready = Promise.all([find, before]).then(async ([answer]) => {
      await Promise.all([quiet?.calm(), lines.current?.calm()]);
      return answer;
    });
    turn.current = Promise.race([ready, late]);
    keep([...scans.current, scan]);
    setStatus("");
    const found = await ready;
    const open = scans.current.includes(scan);
    keep(scans.current.filter((s) => s !== scan));
    const missing = found.product && open && add(found.product);
    if (found.product && !missing) return void unfound.current.delete(code.trim());
    if (missing) scan.title = `Not on the bill: ${missing}`;
    else
      scan.title = found.miss.includes(code.trim()) ? found.miss : `${code.trim()}: ${found.miss}`;
    miss(scan, open && now.current !== null);
    return open ? (found.matches ?? []) : undefined;
  }

  return {
    formNo,
    looking: out.length > 0,
    timeoutMs: holds ? SCAN_LOOKUP_TIMEOUT_MS : undefined,
    status,
    setStatus,
    waiting: pressed !== null,
    run,
    box,
    ask,
    lines,
    restart,
    place,
    /** True when the press waits for a lookup; `run` is called when the last one has answered. */
    waits(allowDuplicate: boolean) {
      // A new press, not the waiting one that runs now.
      if (now.current === null) [left.current, gaveUp.current] = [[], false];
      if (!gaveUp.current) lines.current?.now();
      const text = ask.current(gaveUp.current);
      // `out`: an answer that came in a moment ago is on the bill only after the next redraw.
      const wait = (out.length > 0 || scans.current.length > 0) && !gaveUp.current;
      if (wait) setPressed((now.current = allowDuplicate));
      else if (text) toast({ title: `Left in the scan box, not added: ${text}`, variant: "error" });
      return wait;
    },
    /** After a save: the lines whose code was not found, and after a create that waited the codes not on the bill. */
    sayLeftOut(items: Array<{ productId?: string; description: string }>) {
      const texts = items.filter((i) => !i.productId).map((i) => i.description.trim());
      const codes = [...new Set(texts)].filter((text) => unfound.current.has(text));
      for (const code of codes)
        toast({ title: `${code} is on the bill as text, without a product.`, variant: "error" });
      const title = "The bill was created without this item.";
      for (const { title: description } of left.current.splice(0))
        if (!codes.some((code) => description.includes(code)))
          toast({ title, description, variant: "error" });
    },
  };
}
