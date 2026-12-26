import * as React from "react";

/** W-2977: keep the app's message quiet only while the page that words it is open (as W-2858). */
export function useMutedWhileOpen(muted: (err: unknown) => boolean) {
  const open = React.useRef(true);
  React.useEffect(() => {
    open.current = true;
    return () => {
      open.current = false;
    };
  }, []);
  return (err: unknown) => open.current && muted(err);
}
