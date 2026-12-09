"use client";

import * as React from "react";

/**
 * Mirrors `prefers-reduced-motion: reduce` so a screen can snap instead of animating (the delivery bottom sheet, the
 * dashboard editor). SSR-safe: `false` until the effect below runs client-side, so nothing reads it before hydration.
 */
export function useReducedMotion(): boolean {
  const [reduced, setReduced] = React.useState(false);

  React.useEffect(() => {
    if (typeof window === "undefined" || !window.matchMedia) return;
    const query = window.matchMedia("(prefers-reduced-motion: reduce)");
    setReduced(query.matches);
    const handler = (e: MediaQueryListEvent) => setReduced(e.matches);
    query.addEventListener("change", handler);
    return () => query.removeEventListener("change", handler);
  }, []);

  return reduced;
}
