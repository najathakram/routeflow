"use client";

import * as React from "react";

/** W-2741: under a sign-in guard's spinner. After 3 s it says why the page isn't there yet. */
export function ConnectingNote() {
  const [slow, setSlow] = React.useState(false);
  React.useEffect(() => {
    const timer = setTimeout(() => setSlow(true), 3_000);
    return () => clearTimeout(timer);
  }, []);
  return (
    <p role="status" className="h-5 text-sm text-navy/70">
      {slow && "Connecting to RouteFlow…"}
    </p>
  );
}

/** The note alone on a full page, for a page without a layout of its own. */
export function ConnectingScreen() {
  return (
    <div className="flex min-h-screen items-center justify-center bg-surface-raised">
      <ConnectingNote />
    </div>
  );
}
