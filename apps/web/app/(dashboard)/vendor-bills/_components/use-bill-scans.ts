import * as React from "react";
import { useToast } from "@routeflow/ui/web";
import { SCAN_LOOKUP_TIMEOUT_MS } from "@/lib/barcode-resolve";
import type { resolveBillScan } from "./bill-scan";
import type { ProductOption } from "./ProductCombobox";

type Found = Awaited<ReturnType<typeof resolveBillScan>>;
/** `title`: why it is not on the bill. */
type Scan = { title: string; said?: boolean };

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
  const [added, setAdded] = React.useState(""); // the name of the product just scanned
  const now = React.useRef(pressed); // read when a lookup answers
  now.current = pressed;
  const scans = React.useRef(out); // the newest `out`
  const keep = (all: Scan[]) => setOut((scans.current = all));
  const turn = React.useRef<Promise<unknown>>(undefined); // ends with the last scan, or 6 seconds after it
  const left = React.useRef<Scan[]>([]);
  const gaveUp = React.useRef(false); // this press waits no longer
  const run = React.useRef<(allowDuplicate: boolean) => void>(() => {});
  const box = React.useRef<HTMLInputElement>(null);

  /** Says a code that is not on the bill, once. A waiting Save on a saved bill is taken back. */
  function miss(scan: Scan, waits: boolean) {
    if (scan.said) return;
    scan.said = true;
    if (waits && holds) setPressed(null);
    else if (waits) left.current.push(scan);
    const description = "The bill isn't saved yet. Save again to save it without this item.";
    toast({ title: scan.title, variant: "error", ...(waits && holds && { description }) });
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
      if (holds) {
        scans.current.forEach((scan) => miss(scan, true));
        return keep([]); // said to be left out, so a late answer adds nothing
      }
      gaveUp.current = true;
      left.current.push(...scans.current);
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
    setAdded("");
  }, []);

  /**
   * Gives `add` what a code finds, in the order of the scans; one without an answer holds the next 6 seconds only.
   * Returns the near matches of a code that is not found, if the form is still there.
   */
  async function place(code: string, find: Promise<Found>, add: (product: ProductOption) => void) {
    const scan: Scan = { title: `${code.trim()} was not added in time.` };
    const before = turn.current;
    const late = new Promise((end) => setTimeout(end, SCAN_LOOKUP_TIMEOUT_MS));
    turn.current = Promise.race([Promise.all([find, before]), late]);
    keep([...scans.current, scan]);
    setAdded("");
    const [found] = await Promise.all([find, before]);
    const open = scans.current.includes(scan);
    keep(scans.current.filter((s) => s !== scan));
    if (found.product) return void (open && add(found.product));
    scan.title = found.miss.includes(code.trim()) ? found.miss : `${code.trim()}: ${found.miss}`;
    miss(scan, open && now.current !== null);
    return open ? (found.matches ?? []) : undefined;
  }

  return {
    formNo,
    looking: out.length > 0,
    timeoutMs: holds ? SCAN_LOOKUP_TIMEOUT_MS : undefined,
    added,
    setAdded,
    waiting: pressed !== null,
    run,
    box,
    restart,
    place,
    /** True when the press waits for a lookup; `run` is called when the last one has answered. */
    waits(allowDuplicate: boolean) {
      // A new press, not the waiting one that runs now.
      if (now.current === null) [left.current, gaveUp.current] = [[], false];
      const wait = out.length > 0 && !gaveUp.current;
      if (wait) setPressed(allowDuplicate);
      return wait;
    },
    /** After a create that waited: the codes that are not on the bill. */
    sayLeftOut() {
      const title = "The bill was created without this item.";
      for (const { title: description } of left.current.splice(0))
        toast({ title, description, variant: "error" });
    },
  };
}
