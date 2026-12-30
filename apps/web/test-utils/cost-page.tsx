import * as React from "react";
import { CostDisplayContext } from "@/components/cost/CostDisplay";

/** A page with its cost eye (W-3689), without the setting and the rights reads: `CostDisplay.test.tsx` covers those. */
export function CostPage({
  start = "hidden",
  mayShow = true,
  children,
}: {
  start?: "hidden" | "shown";
  /** False: a person without the right to see cost, so no eye. */
  mayShow?: boolean;
  children: React.ReactNode;
}) {
  const [shown, setShown] = React.useState(start === "shown");
  const value = React.useMemo(
    () => ({ shown, canToggle: mayShow, toggle: () => setShown((s) => !s) }),
    [shown, mayShow],
  );
  return <CostDisplayContext.Provider value={value}>{children}</CostDisplayContext.Provider>;
}
