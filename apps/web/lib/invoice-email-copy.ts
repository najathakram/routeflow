/** W-3664: this same invoice had already gone to them, so the press emailed nothing. */
export const alreadyEmailedToast = (to: string) =>
  ({ title: `Already emailed to ${to}. Nothing new was sent.`, variant: "info" }) as const;

/** W-1443 (SA-1516): the line a send toast adds when the sender's private copy was delivered. */
export const INVOICE_COPY_TOAST = "A copy went to you.";

/** IF-8b: the line a send toast adds when the business CC list went on the email. */
export function withCcNote(text: string, ccTo?: readonly string[] | null): string {
  if (!ccTo?.length) return text;
  return `${text.endsWith(".") ? text : `${text}.`} CC: ${ccTo.join(", ")}.`;
}

/** `text` plus the copy line, only when the api reports `copiedTo` (never claim a copy that was not delivered). */
export function withCopyNote(text: string, copiedTo?: string | null): string {
  if (!copiedTo) return text;
  return `${text.endsWith(".") ? text : `${text}.`} ${INVOICE_COPY_TOAST}`;
}
