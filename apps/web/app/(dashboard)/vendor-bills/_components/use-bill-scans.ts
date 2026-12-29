import * as React from "react";
import { useToast } from "@routeflow/ui/web";
import type { ProductOption } from "./ProductCombobox";

/** A code that put nothing on the bill. `said`: the field it was scanned in says so itself. */
export type ScanMiss = { code: string; title: string; said?: boolean };

/**
 * W-3302: the scans of one bill form, from its box and from its lines. Save or Create waits for the lookups that are
 * out, then runs once, with what they found. `holds`: a code not found keeps the waiting Save back (a saved bill);
 * New bill goes on without it, as it did before, and says so once the bill is created.
 */
export function useBillScans(holds: boolean) {
  const { toast } = useToast();
  const [formNo, setFormNo] = React.useState(0); // an answer to an earlier form or edit adds nothing
  const [out, setOut] = React.useState(0);
  const [pressed, setPressed] = React.useState<boolean | null>(null); // the waiting press's `allowDuplicate`
  // Read when a lookup answers, which is after the render that sent it.
  const now = React.useRef({ formNo, pressed });
  now.current = { formNo, pressed };
  const [added, setAdded] = React.useState(""); // the name of the product just scanned
  const left = React.useRef<ScanMiss[]>([]);
  const run = React.useRef<(allowDuplicate: boolean) => void>(() => {});
  /** The scan box, for a code scanned in a line. */
  const box = React.useRef<{
    scan: (code: string, source?: "field") => void;
    add: (product: ProductOption, source?: "field") => void;
  } | null>(null);
  React.useEffect(() => () => void (now.current = { formNo: -1, pressed: null }), []); // the page is left
  React.useEffect(() => {
    if (pressed === null || out > 0) return;
    setPressed(null);
    run.current(pressed); // this render's save, so with the lines just scanned
  }, [pressed, out]);
  const restart = React.useCallback(() => {
    setFormNo((n) => n + 1);
    setOut(0);
    setPressed(null);
    setAdded("");
  }, []);
  const open = () => now.current.formNo === formNo;

  /** Counts a lookup until it has answered. It adds its product itself, before it ends. */
  async function track(lookup: Promise<ScanMiss | undefined>) {
    setOut((n) => n + 1);
    setAdded("");
    const miss = await lookup;
    if (open()) setOut((n) => n - 1);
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
    out,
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
      if (now.current.pressed === null) left.current = []; // a new press, not the waiting one that runs now
      if (out > 0) setPressed(allowDuplicate);
      return out > 0;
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
