import * as React from "react";
import { useOptionalToast } from "@routeflow/ui/web";

/** W-3531: an unknown code scanned into a line by someone who can't add a product: said, and the scanner's typing goes. */
export function useUnknownCode(
  input: React.RefObject<HTMLInputElement | null>,
  putBack: (text: string) => void,
  picked?: string, // the product's name on the line before the typing
) {
  const toasts = useOptionalToast();
  const before = React.useRef(""); // the field's text when it got the focus or a pick
  const unknownCode = (code: string) => {
    const typed = input.current?.value ?? "";
    // a scanner's digits only: a word typed fast stays, and so does a product picked meanwhile.
    // typed over a selected name, nothing else is left: the name it had
    if (/^\d+$/.test(code) && typed.endsWith(code))
      putBack(typed.slice(0, -code.length) || before.current);
    // a code with letters: only right behind a picked name, so its product comes back
    else if (picked && typed === picked + code) putBack(picked);
    toasts?.toast({ title: "No product has that code", variant: "warning" });
  };
  return { before, unknownCode };
}
