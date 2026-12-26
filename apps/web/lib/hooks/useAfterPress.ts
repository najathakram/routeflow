import * as React from "react";

/**
 * Runs `fn` once no pointer is down and the press's click has been delivered. For anything that moves the page:
 * a row that appears between pointer down and up takes the tap away from what it was aimed at.
 */
export function useAfterPress() {
  const down = React.useRef(false);
  const cancel = React.useRef(() => {});
  React.useEffect(() => {
    const set = (e: Event) => {
      down.current = e.type === "pointerdown";
    };
    const types = ["pointerdown", "pointerup", "pointercancel"];
    types.forEach((t) => document.addEventListener(t, set, true));
    return () => {
      types.forEach((t) => document.removeEventListener(t, set, true));
      cancel.current();
    };
  }, []);
  return React.useMemo(
    () => ({
      cancel: () => cancel.current(),
      run(fn: () => void) {
        cancel.current();
        let timer: number | undefined;
        // a timer, not a microtask: mouseup and click follow in the current task
        const soon = () => {
          timer = window.setTimeout(fn);
        };
        cancel.current = () => {
          window.clearTimeout(timer);
          document.removeEventListener("pointerup", soon);
          document.removeEventListener("pointercancel", soon);
        };
        if (!down.current) return soon();
        document.addEventListener("pointerup", soon, { once: true });
        document.addEventListener("pointercancel", soon, { once: true });
      },
    }),
    [],
  );
}
