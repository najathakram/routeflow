import type * as React from "react";

/** W-3208: Enter in a box never saves the form; only the button does. */
export function enterSavesNothing(e: React.KeyboardEvent<HTMLFormElement>) {
  const box = e.target;
  // contains(): the new-supplier window is portalled out of the form but its events bubble here.
  if (e.key !== "Enter" || !(box instanceof HTMLInputElement) || !e.currentTarget.contains(box))
    return;
  e.preventDefault();
  if (box.type === "number") box.blur(); // as New invoice's number boxes
}
