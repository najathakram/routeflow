import * as React from "react";
import { useToast } from "@routeflow/ui/web";
import { SCAN_LOOKUP_TIMEOUT_MS } from "@/lib/barcode-resolve";
import type { ProductOption } from "./ProductCombobox";

/** A code that put nothing on the bill. `said`: the field it was scanned in says so itself. */
export type ScanMiss = { code: string; title: string; said?: boolean };

/**
 * W-3302: the scans of one bill form, from its box and from its lines. Save or Create waits for the lookups that are
 * out, then runs once, with what they found. `holds`: a code not found keeps the waiting Save back (a saved bill),
 * and a lookup ends after 6 seconds. New bill's lookups have no end, as before, so there the waiting Create goes on
 * after 6 seconds; it names each code it left out once the bill is created.
 */
export function useBillScans(holds: boolean) {
  const { toast } = useToast();
  const [formNo, setFormNo] = React.useState(0); // an answer to an earlier form or edit adds nothing
  const [out, setOut] = React.useState<ScanMiss[]>([]);
  const [pressed, setPressed] = React.useState<boolean | null>(null); // the waiting press's `allowDuplicate`
  // Read when a lookup answers, which is after the render that sent it.
  const now = React.useRef({ formNo, pressed, out });
  now.current = { formNo, pressed, out };
  const [added, setAdded] = React.useState(""); // the name of the product just scanned
  const left = React.useRef<ScanMiss[]>([]);
  const gaveUp = React.useRef(false); // this press waits no longer
  const run = React.useRef<(allowDuplicate: boolean) => void>(() => {});
  /** The scan box, for a code scanned in a line. */
  const box = React.useRef<{
    scan: (code: string, source?: "field") => void;
    add: (product: ProductOption, source?: "field") => void;
  } | null>(null);
  React.useEffect(() => () => void (now.current = { formNo: -1, pressed: null, out: [] }), []); // the page is left
  React.useEffect(() => {
    if (pressed === null || (out.length > 0 && !gaveUp.current)) return;
    setPressed(null);
    run.current(pressed); // this render's save, so with the lines just scanned
  }, [pressed, out]);
  React.useEffect(() => {
    if (holds || pressed === null) return;
    const end = setTimeout(() => {
      gaveUp.current = true;
      left.current.push(...now.current.out);
      setOut((all) => [...all]); // wakes the effect above
    }, SCAN_LOOKUP_TIMEOUT_MS);
    return () => clearTimeout(end);
  }, [holds, pressed]);
  const restart = React.useCallback(() => {
    setFormNo((n) => n + 1);
    setOut([]);
    setPressed(null);
    setAdded("");
  }, []);
  const open = () => now.current.formNo === formNo;

  /** Counts a lookup until it has answered. It adds its product itself, before it ends. */
  async function track(code: string, lookup: Promise<ScanMiss | undefined>) {
    const mine = { code, title: `No answer for ${code.trim()}.` };
    setOut((all) => [...all, mine]);
    setAdded("");
    const miss = await lookup;
    setOut((all) => all.filter((one) => one !== mine));
    if (!miss) return;
    const waiting = open() && now.current.pressed !== null;
    const { title } = miss;
    if (waiting && holds) {
      setPressed(null);
      const description = "The bill isn't saved yet. Save again to save it without this item.";
      return void toast({ title, description, variant: "error" });
    }
    if (waiting) left.current.push(miss);
    if (!miss.said) toast({ title, variant: "error" });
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
    open,
    track,
    /** True when the press waits for a lookup; `run` is called when the last one has answered. */
    waits(allowDuplicate: boolean) {
      // A new press, not the waiting one that runs now.
      if (now.current.pressed === null) [left.current, gaveUp.current] = [[], false];
      const wait = out.length > 0 && !gaveUp.current;
      if (wait) setPressed(allowDuplicate);
      return wait;
    },
    /** After a create that waited: the codes that are not on the bill, unless a line was sent under the code itself. */
    sayLeftOut(items: Array<{ description: string }>) {
      left.current
        .splice(0)
        .filter((miss) => !items.some((item) => item.description === miss.code.trim()))
        .forEach((miss) =>
          toast({
            title: "The bill was created without this item.",
            description: miss.title,
            variant: "error",
          }),
        );
    },
  };
}
