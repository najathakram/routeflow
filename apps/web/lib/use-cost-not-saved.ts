import * as React from "react";
import { useToast } from "@routeflow/ui/web";

/**
 * W-3298: a cost the server asked about is not saved until the person answers. A window that closes first (Escape, Cancel,
 * the X, another page) says which costs were left. `open` holds the message about the questions on screen, or null.
 * Returns whether the window is closed, for an answer that arrives later.
 */
export function useCostNotSaved(open: { title: string; description: string } | null) {
  const { toast } = useToast();
  const closed = React.useRef(false);
  const latest = React.useRef(() => {});
  React.useEffect(() => {
    latest.current = () => open && toast(costNotSaved(open));
  });
  React.useEffect(() => {
    closed.current = false;
    return () => {
      closed.current = true;
      latest.current();
    };
  }, []);
  return closed;
}

/** Longer on screen than the default: the window it is about is gone. */
export const costNotSaved = (text: { title: string; description: string }) => ({
  ...text,
  variant: "warning" as const,
  duration: 10_000,
});
