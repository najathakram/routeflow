import * as React from "react";
import { clearableTextField } from "@routeflow/types";

/**
 * B1579: a new invoice's notes or terms field. The state, plus `wire()`, the value to send (`clearableTextField`). A field
 * that has ever held text was seeded from the business default or typed in, so clearing it sends `""` and the deleted text
 * stays deleted; a field that never held text sends no key, so the server applies its default ("Order #N" on a sale).
 */
export function useClearableText(): [
  string,
  (v: string, cleared?: boolean) => void,
  () => string | undefined,
] {
  const [value, setValue] = React.useState("");
  const heldText = React.useRef(false);
  // `cleared`: a restored draft's field held text before it was stored (W-2762)
  const set = React.useCallback((v: string, cleared = false) => {
    if (v.trim() || cleared) heldText.current = true;
    setValue(v);
  }, []);
  return [value, set, () => clearableTextField(value, heldText.current)];
}
