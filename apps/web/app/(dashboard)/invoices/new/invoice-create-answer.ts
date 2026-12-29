import * as React from "react";
import { useRouter } from "next/navigation";
import { useQueryClient } from "@tanstack/react-query";
import { useToast } from "@routeflow/ui/web";
import { isInvoiceCreateKeyReused } from "@routeflow/types/sale-attempt";
import { LONG_TOAST_MS } from "@/lib/generic-toast-copy";
import { outcomeUnknown } from "@/lib/credit-note-error-copy";
import { isDraftChanged } from "@/lib/invoice-stale";
import { serverDidNotJudge } from "@/lib/refresh-no-answer";
import { keptDraftToast } from "@/lib/kept-draft-invoice";
import { apiClient } from "@/lib/api-client";
import { holdInvoiceNote } from "@/lib/held-invoice-note";
import { useStaffAccess } from "@/lib/staff-access";

/** W-3358: marks the invoice as sent; the server waits for no mail here, so a minute without an answer is a lost one. */
export const sendDraft = (id: string, expectedUpdatedAt?: string) =>
  apiClient.post(`/invoices/${id}/send`, { expectedUpdatedAt }, { timeout: 60_000 });
/** A lost answer is never "not sent": the invoice may have gone out. */
export const sendFailedToast = (err: unknown) =>
  outcomeUnknown(err)
    ? {
        title: "We couldn't confirm that your invoice was issued",
        description: "Here it is. Check it before you issue it again.",
      }
    : keptDraftToast(err);

/** W-2762 / W-2754: what the composer says about a create whose answer was lost, or that was answered by a replay. */
const UNCONFIRMED_COPY =
  "We couldn't confirm that your invoice was saved. Press Save again. It won't be made twice.";
const ALREADY_SAVED_COPY =
  "Your earlier invoice was saved. Open it, or press Save again to make a second one.";
const REPLAYED_COPY = "Your earlier invoice had already been saved. No second invoice was made.";
const changedCopy = (send: boolean) =>
  `Your earlier invoice was already saved and has been updated since${send ? ", so it wasn't issued" : ""}. Here is the latest.`;
/** Thrown once an invoice was opened, or offered in a message; the caller stops without a word. */
export const OPENED = new Error("opened");
const REPLACED_COPY = "Your earlier invoice was voided or deleted, so this is a new one.";

const LOST_SAVE_COPY = "Your changes may already be saved. Open the invoice to check.";
const CHANGED_ELSEWHERE_COPY =
  "This invoice was changed somewhere else after you last saved it, so this save didn't go through. Open it to see the latest. What you typed stays here.";
const STALE_AFTER_LOST_COPY =
  "This save didn't go through. An earlier one may have. Open the invoice to check.";

type CreateAnswer = { replayed?: boolean; changedSince?: boolean; replacedRemoved?: boolean };

/** A new, empty form in this page's place (`layout.tsx`); the messages on screen stay. */
export const StartOver = React.createContext<() => void>(() => undefined);

/**
 * The page's router. From the press that opens an invoice until it is on screen `opening` is true, and the form is done:
 * its lines are saved and its key is a new one, so another press would make a second invoice. New Invoice pressed
 * meanwhile cancels the opening without leaving this page, whichever door it came from: then the form starts over.
 * W-3530: it holds the private note, so every door to an invoice hands it to that invoice's page, which saves it.
 */
export function useOpeningRouter() {
  const router = useRouter();
  const { toast, dismiss } = useToast();
  const qc = useQueryClient();
  const startOver = React.useContext(StartOver);
  const [opening, setOpening] = React.useState(false);
  const [entered, setNote] = React.useState("");
  const { limited } = useStaffAccess();
  const note = limited ? "" : entered; // W-3531: not part of a ready-made access, also when it was typed before
  // A save's answer holds an older render: it must hand over what is typed by then.
  const typed = React.useRef(note);
  typed.current = note;
  const [moving, move] = React.useTransition();
  React.useEffect(() => {
    if (opening && !moving) startOver(); // an invoice that opened took this page away before
  }, [opening, moving, startOver]);
  // On the form the "not saved" message stays until the note is saved, it is dismissed or the page is left.
  const said = React.useRef<string>(undefined);
  const left = React.useRef(false);
  const unsay = () => void (said.current && dismiss(said.current));
  React.useEffect(() => {
    left.current = false;
    return () => {
      left.current = true;
      unsay();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- on leaving only
  }, []);
  /** `finished`: until then nothing may lead away from what is typed on the form. */
  const keepNote = (id: string, finished = false) =>
    void holdInvoiceNote(id, typed.current).then((saved) => {
      unsay();
      const done = finished || left.current;
      if (saved) return qc.invalidateQueries({ queryKey: ["invoices"] });
      if (saved === undefined || window.location.pathname.endsWith(id)) return; // the invoice's own page says it
      const shown = toast({
        title: `Your private note isn't saved.${done ? " Open the invoice to save it." : ""}`,
        variant: "warning",
        duration: done ? LONG_TOAST_MS : Infinity,
        action: done
          ? { label: "Open invoice", onClick: () => router.push(`/invoices/${id}`) }
          : { label: "Try again", onClick: () => keepNote(id) },
      });
      if (!done) said.current = shown;
    });
  const push = (to: string) => {
    if (to.startsWith("/invoices/")) {
      setOpening(true);
      keepNote(to.slice("/invoices/".length), true);
    }
    move(() => router.push(to));
  };
  return { ...router, push, opening, note, setNote, keepNote };
}

export function useInvoiceCreateAnswer(
  { toast, dismiss }: ReturnType<typeof useToast>,
  opener: Pick<ReturnType<typeof useRouter>, "push">,
) {
  const api = React.useRef({ toast, dismiss });
  api.current = { toast, dismiss };
  const router = React.useRef(opener);
  router.current = opener;
  const [answer] = React.useState(() => {
    let shown: string | undefined;
    let failed: unknown;
    const close = () => {
      if (shown) api.current.dismiss(shown);
      shown = undefined;
    };
    /** True when the answer is a replay, and then it was said. A new invoice for a removed one is said too. */
    const replayed = (invoice: CreateAnswer | undefined, send = false) => {
      if (invoice?.replacedRemoved)
        api.current.toast({ title: REPLACED_COPY, variant: "info", duration: LONG_TOAST_MS });
      if (!invoice?.replayed) return false;
      const title = invoice.changedSince ? changedCopy(send) : REPLAYED_COPY;
      api.current.toast({ title, variant: "info", duration: LONG_TOAST_MS });
      return true;
    };
    /** Closed by the next press. */
    const ask = (message: Parameters<typeof toast>[0]) => {
      close();
      shown = api.current.toast(message);
    };
    /** The key already saved an invoice with other contents (409): say so once; the next press saves a second one. */
    const alreadySaved = (err: unknown) => {
      if (!isInvoiceCreateKeyReused(err)) return false;
      const id = (err as { response?: { data?: { savedInvoiceId?: string } } }).response?.data
        ?.savedInvoiceId;
      ask({
        title: "Invoice already saved",
        description: ALREADY_SAVED_COPY,
        variant: "warning",
        duration: LONG_TOAST_MS,
        action: id
          ? { label: "Open invoice", onClick: () => router.current.push(`/invoices/${id}`) }
          : undefined,
      });
      return true;
    };
    /** For an error of the CREATE call only. True when it was said: nobody judged it, or the key was used. */
    const unconfirmed = (err: unknown) => {
      if (alreadySaved(err)) return true;
      if (!serverDidNotJudge(err)) return false;
      ask({ title: UNCONFIRMED_COPY, variant: "warning", duration: Infinity });
      return true;
    };
    return {
      ask,
      close,
      replayed,
      unconfirmed,
      /**
       * Wraps an awaited create, remembering its error so a later catch knows where it came from. W-3358: an invoice
       * saved again since is opened (`saved` first drops the kept form), never taken over by this older form.
       */
      async create<T extends CreateAnswer & { id: string }>(
        call: Promise<T>,
        saved?: () => void,
      ): Promise<T> {
        try {
          const invoice = await call;
          replayed(invoice);
          if (!invoice.changedSince) return invoice;
          saved?.();
          router.current.push(`/invoices/${invoice.id}`);
          throw OPENED;
        } catch (err) {
          failed = err;
          throw err;
        }
      },
      unconfirmedCreate: (err: unknown) => err === OPENED || (err === failed && unconfirmed(err)),
    };
  });
  React.useEffect(() => answer.close, [answer]);
  return answer;
}

/** H4: this draft was changed since the composer last saw it: fixed copy, never the server's. */
export const staleCopy = (err: unknown, lostSave: boolean) => {
  const copy = isDraftChanged(err) ? CHANGED_ELSEWHERE_COPY : undefined;
  if (!lostSave) return copy;
  if (copy) return STALE_AFTER_LOST_COPY;
  // A preview or download saves first, so its lost answer lands here too.
  return outcomeUnknown(err) ? LOST_SAVE_COPY : undefined;
};
