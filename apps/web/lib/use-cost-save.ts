import * as React from "react";
import { useToast } from "@routeflow/ui/web";

/**
 * W-3298: what a Set cost window knows about its own save. `sending`: one request at a time. `closed`: the answer comes
 * after the window. `unsure`: the last reply was lost, so nothing here may say "not saved". A window that closes with
 * `left` costs (asked about, not saved) says so, whether by Escape, Cancel, the X or another page.
 */
export function useCostSave(left: { title: string; description: string } | null) {
  const { toast } = useToast();
  const [save] = React.useState({
    closed: false,
    sending: false,
    unsure: false,
    askedAt: -Infinity,
  });
  const say = React.useRef(() => {});
  React.useEffect(() => {
    say.current = () => {
      if (left && !save.sending && !save.unsure) toast(costWarning(left));
    };
  });
  React.useEffect(() => {
    save.closed = false;
    return () => {
      save.closed = true;
      say.current();
    };
  }, [save]);
  return save;
}

/** A question that just came up moved the buttons: for 0.6 s a click was aimed at what stood there before. */
export const dropEarlyClick = (save: { askedAt: number }) => (e: React.MouseEvent) => {
  if (performance.now() - save.askedAt >= 600) return;
  e.preventDefault();
  e.stopPropagation();
};

/** At least 10 seconds on screen: the window it is about may be gone. */
export const costWarning = (text: { title: string; description: string }) => ({
  ...text,
  variant: "warning" as const,
  duration: Math.max(10_000, (text.description.split(" ").length / 4 + 1) * 1000),
});
