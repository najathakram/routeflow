"use client";

import * as React from "react";
import {
  INVOICE_DRAFT_DEBOUNCE_MS,
  clearInvoiceDraft,
  createSubmitKey,
  isPristineSnapshot,
  readInvoiceDraft,
  sanitizeSnapshot,
  writeInvoiceDraft,
  type InvoiceDraftSnapshot,
  type SubmitKey,
} from "@/lib/invoice-draft-storage";

/** What differs between two kept forms (W-2995: New supplier bill keeps itself the same way). */
export interface DraftKind<S> {
  read(key: string | null): { savedAt: number; snapshot: S } | null;
  write(key: string | null, form: unknown): unknown;
  /** `held`: the key this tab holds. `saved`: the record now exists on the server. */
  clear(key: string | null, held?: string, saved?: boolean): void;
  /** Nothing the person entered is in the form. */
  isEmpty(form: unknown): boolean;
  /** A form that opens and closes on one page: its key is made when first kept, and it is written at once. */
  reopens?: boolean;
}

const INVOICE: DraftKind<InvoiceDraftSnapshot> = {
  read: (key) => readInvoiceDraft(key),
  write: (key, form) => writeInvoiceDraft(key, form),
  clear: (key) => clearInvoiceDraft(key),
  isEmpty: (form) => {
    const snap = sanitizeSnapshot(form);
    return !!snap && isPristineSnapshot(snap);
  },
};

/**
 * ROW 447: keeps the new-invoice form in localStorage (debounced) and surfaces a stored draft as an OFFER.
 *
 * - `key` null (no tenant or no user) = the hook does nothing.
 * - While an offer is open nothing is written, so typing into a fresh form cannot overwrite the draft being offered.
 * - `clear()` (a save went through) removes the entry and stops writing for the rest of this page's life: the invoice
 *   now exists on the server, and a later write would offer a duplicate on the next visit.
 * - W-2762: it holds the create's Idempotency-Key and writes every change of it at once: a lost
 *   answer must not lose it, and a used one must not come back.
 * - A pending write is flushed on pagehide so a quick refresh does not lose the last keystrokes.
 */
export function useInvoiceDraft<S extends { submitKey?: string } = InvoiceDraftSnapshot>(
  key: string | null,
  form: unknown | null,
  kind: DraftKind<S> = INVOICE as unknown as DraftKind<S>,
) {
  const [loadedKey, setLoadedKey] = React.useState<string | null>(null);
  const [offer, setOffer] = React.useState<{ savedAt: number; snapshot: S } | null>(null);
  const closedRef = React.useRef(false);
  const formRef = React.useRef(form);
  formRef.current = form;

  React.useEffect(() => {
    // On opening only: a save still on its way when the form closes needs the key it sent.
    if (kind.reopens && key) {
      submitKey.adopt(undefined);
      closedRef.current = false;
    }
    setOffer(key ? kind.read(key) : null);
    setLoadedKey(key);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `kind` and `submitKey` never change
  }, [key]);

  const writable = !!key && loadedKey === key && !offer;

  // Stable identity (callers capture it on the first render), so it reads through a ref.
  const live = React.useRef({ key, writable, offer });
  live.current = { key, writable, offer };
  // An answer that comes after the person left told them nothing: the stored key must stay.
  const mounted = React.useRef(false);
  React.useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const [submitKey] = React.useState(() => {
    const holder = createSubmitKey(() => {
      if (mounted.current && live.current.writable && !closedRef.current) write(live.current.key);
    });
    function write(k: string | null) {
      const now = formRef.current;
      if (!now) return;
      if (kind.reopens && !kind.isEmpty(now)) holder.current();
      kind.write(k, { ...(now as object), submitKey: holder.peek() });
    }
    return Object.assign(holder, { write });
  });

  React.useEffect(() => {
    if (!writable || !form || closedRef.current) return;
    const keep = () => {
      if (closedRef.current) return;
      // Everything emptied out again: the old entry would restore something the user removed.
      if (kind.isEmpty(form)) kind.clear(key, submitKey.peek());
      else submitKey.write(key);
    };
    if (kind.reopens) return keep();
    const t = setTimeout(keep, INVOICE_DRAFT_DEBOUNCE_MS);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `kind` never changes
  }, [writable, form, key, submitKey]);

  React.useEffect(() => {
    if (!writable) return;
    const flush = () => {
      if (!closedRef.current) submitKey.write(key);
    };
    window.addEventListener("pagehide", flush);
    return () => window.removeEventListener("pagehide", flush);
  }, [writable, key, submitKey]);

  return {
    /** W-2762: the create's Idempotency-Key, kept in the draft. */
    submitKey: submitKey as SubmitKey,
    /** The stored draft being offered, or null. */
    offer,
    heldKey: () => submitKey.peek(),
    /** Write now, not at the next change. */
    flush: () => submitKey.write(key),
    /** This form is no draft any more: stop writing it. A stored draft (another tab's) stays, and Restore writes again. */
    close: () => void (closedRef.current = true),
    /** The offer was applied (or answered): writes resume. */
    resolveOffer: React.useCallback(() => {
      if (live.current.offer) {
        submitKey.adopt(live.current.offer.snapshot.submitKey);
        closedRef.current = false;
      }
      setOffer(null);
    }, [submitKey]),
    /** Discard: remove the entry and close the offer. */
    discard: React.useCallback(() => {
      kind.clear(key, submitKey.peek());
      // The next thing typed here is another record.
      if (kind.reopens) submitKey.adopt(undefined);
      setOffer(null);
      // eslint-disable-next-line react-hooks/exhaustive-deps -- `kind` never changes
    }, [key, submitKey]),
    /** A save succeeded: remove the entry and stop writing. */
    clear: React.useCallback(() => {
      closedRef.current = true;
      kind.clear(key, submitKey.peek(), true);
      submitKey.adopt(undefined);
      setOffer(null);
      // eslint-disable-next-line react-hooks/exhaustive-deps -- `kind` never changes
    }, [key, submitKey]),
  };
}
