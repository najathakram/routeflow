import { codedToastCopy } from "./generic-toast-copy";
import { cancelLiveReturnCopy, viewReturnAction } from "./live-return-credit-copy";

/**
 * B1664: the order cancel's error toast. Its own sentence for the live-return-credit refusal (the generic map's wording
 * says "void"), else the mapped copy of any other coded refusal, else null (the page falls back to the server sentence it
 * has always kept for UNCODED refusals). Kept out of the order page, which sits at its size ratchet.
 */
export const cancelToastCopy = (err: unknown): string | null =>
  cancelLiveReturnCopy(err) ?? codedToastCopy(err);

/** The rest of the error toast: the red variant, plus a "View return" action when the refusal names the return. */
export const cancelErrorToastProps = (err: unknown, open: (href: string) => void) => ({
  variant: "error" as const,
  action: viewReturnAction(err, open),
});
