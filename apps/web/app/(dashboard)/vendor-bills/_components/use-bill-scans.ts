import * as React from "react";
import { useToast } from "@routeflow/ui/web";
import { SCAN_LOOKUP_TIMEOUT_MS } from "@/lib/barcode-resolve";
import type { resolveBillScan } from "./bill-scan";
import type { ProductOption } from "./ProductCombobox";

export type Found = Awaited<ReturnType<typeof resolveBillScan>>;
/** Where a product goes: into `line`, or on the bill, but not onto a line that is `waiting` for its own scan. */
export type ScanPlace = { line?: number; waiting: Array<number | undefined> };
/** From a line's field, `empty`: that line takes the product. No `source`: a camera. */
type From = { line?: number; empty?: boolean; source?: "field" };
/** A scan that is out. `not`: this product was picked in its line since. */
type Scan = From & { code: string; title: string; not?: string; done: Promise<void>; end(): void };

/**
 * W-3302: the scans of one bill form, from its box and from its lines. Save or Create waits for the lookups that are
 * out, then runs once, with what they found. `holds`: a code not found keeps the waiting Save back (a saved bill),
 * and a lookup ends after 6 seconds. New bill's lookups have no end, as before, so there the waiting Create goes on
 * after 6 seconds; it names each code it left out once the bill is created.
 */
export function useBillScans(holds: boolean) {
  const { toast } = useToast();
  const [formNo, setFormNo] = React.useState(0);
  const [out, setOut] = React.useState<Scan[]>([]);
  const [pressed, setPressed] = React.useState<boolean | null>(null); // the waiting press's `allowDuplicate`
  const now = React.useRef(pressed); // read when a lookup answers
  now.current = pressed;
  const scans = React.useRef(out); // the newest `out`, in the order of the scans
  const keep = (all: Scan[]) => setOut((scans.current = all));
  const [added, setAdded] = React.useState(""); // the name of the product just scanned
  const left = React.useRef<Array<Pick<Scan, "code" | "title">>>([]);
  const gaveUp = React.useRef(false); // this press waits no longer
  const run = React.useRef<(allowDuplicate: boolean) => void>(() => {});
  const box = React.useRef<{
    scan: (code: string, source?: "field", line?: number) => void;
    add: (product: ProductOption, source?: "field", line?: number) => void;
    focus: () => void;
  } | null>(null);
  React.useEffect(() => () => void (scans.current = []), []); // the page is left
  React.useEffect(() => {
    if (pressed === null || (out.length > 0 && !gaveUp.current)) return;
    setPressed(null);
    run.current(pressed); // this render's save, so with the lines just scanned
  }, [pressed, out]);
  React.useEffect(() => {
    if (holds || pressed === null) return;
    const end = setTimeout(() => {
      gaveUp.current = true;
      left.current.push(...scans.current);
      setOut((all) => [...all]); // wakes the effect above
    }, SCAN_LOOKUP_TIMEOUT_MS);
    return () => clearTimeout(end);
  }, [holds, pressed]);
  const restart = React.useCallback(() => {
    setFormNo((n) => n + 1);
    setOut((scans.current = [])); // an answer to an earlier form or edit adds nothing
    setPressed(null);
    setAdded("");
  }, []);

  /**
   * Puts what a code finds on the bill. Scanned in the field of an `empty` line (no product, or emptied by hand), the
   * first product found takes that line, in the order of the scans; every other one counts on the bill.
   */
  async function place(code: string, find: Promise<Found>, from: From = {}) {
    const { line, empty, source } = from;
    const before = scans.current.filter((s) => empty && s.empty && s.line === line);
    const scan = { ...from, code, title: `No answer for ${code.trim()}.` } as Scan;
    scan.done = new Promise((end) => (scan.end = end));
    keep([...scans.current, scan]);
    setAdded("");
    const answers = Promise.all([find, ...before.map((s) => s.done)]);
    const found = await Promise.race([scan.done, answers.then(([one]) => one)]);
    const open = scans.current.includes(scan);
    if (!found || (found.product && !open)) return; // a miss is said also after Cancel
    keep(scans.current.filter((s) => s !== scan));
    scan.end();
    if (found.product) {
      if (scan.empty) taken(line);
      if (found.product.id !== scan.not)
        box.current?.add(found.product, source, scan.empty ? line : undefined);
      return found;
    }
    const waits = open && now.current !== null;
    if (waits && holds) setPressed(null);
    else if (waits) left.current.push({ code, title: found.miss });
    const description = "The bill isn't saved yet. Save again to save it without this item.";
    toast({ title: found.miss, variant: "error", ...(waits && holds && { description }) });
    return found;
  }
  const taken = (line?: number) =>
    scans.current.forEach((s) => s.line === line && (s.empty = false));

  /**
   * By hand in a line whose scans are out. A pick (`id`) stands for the last one: in an empty line that one ends, else
   * it counts only if it finds another product. A bin takes the first one of an empty line along, Escape the last one.
   */
  function end(line: number | undefined, how: "pick" | "bin" | "Escape" | "named", id?: string) {
    const mine = scans.current.filter((s) => s.line === line);
    const one = how === "bin" ? mine.find((s) => s.empty) : mine[mine.length - 1];
    if (how === "pick" && one && !one.empty) one.not = id;
    else if (one && how !== "named") {
      keep(scans.current.filter((s) => s !== one));
      one.end();
    }
    if (how !== "Escape") taken(line);
  }

  return {
    formNo,
    out: out.length,
    timeoutMs: holds ? SCAN_LOOKUP_TIMEOUT_MS : undefined,
    added,
    setAdded,
    waiting: pressed !== null,
    run,
    box,
    restart,
    place,
    end,
    empties: () => scans.current.filter((s) => s.empty).map((s) => s.line),
    /** True when the press waits for a lookup; `run` is called when the last one has answered. */
    waits(allowDuplicate: boolean) {
      // A new press, not the waiting one that runs now.
      if (now.current === null) [left.current, gaveUp.current] = [[], false];
      const wait = out.length > 0 && !gaveUp.current;
      if (wait) setPressed(allowDuplicate);
      return wait;
    },
    /** After a create that waited: the codes that are not on the bill, unless a line was sent under the code itself. */
    sayLeftOut(items: Array<{ description: string }>) {
      const title = "The bill was created without this item.";
      left.current
        .splice(0)
        .filter((miss) => !items.some((item) => item.description === miss.code.trim()))
        .forEach((miss) => toast({ title, description: miss.title, variant: "error" }));
    },
  };
}
