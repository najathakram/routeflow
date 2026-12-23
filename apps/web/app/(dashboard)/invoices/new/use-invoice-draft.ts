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
  type StoredInvoiceDraft,
  type SubmitKey,
} from "@/lib/invoice-draft-storage";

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
export function useInvoiceDraft(key: string | null, form: unknown | null) {
  const [loadedKey, setLoadedKey] = React.useState<string | null>(null);
  const [offer, setOffer] = React.useState<StoredInvoiceDraft | null>(null);
  const closedRef = React.useRef(false);
  const formRef = React.useRef(form);
  formRef.current = form;

  React.useEffect(() => {
    setOffer(key ? readInvoiceDraft(key) : null);
    setLoadedKey(key);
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
      if (formRef.current)
        writeInvoiceDraft(k, { ...(formRef.current as object), submitKey: holder.peek() });
    }
    return Object.assign(holder, { write });
  });

  React.useEffect(() => {
    if (!writable || !form || closedRef.current) return;
    const t = setTimeout(() => {
      if (closedRef.current) return;
      const snap = sanitizeSnapshot(form);
      // Everything emptied out again: the old entry would restore something the user removed.
      if (snap && isPristineSnapshot(snap)) clearInvoiceDraft(key);
      else submitKey.write(key);
    }, INVOICE_DRAFT_DEBOUNCE_MS);
    return () => clearTimeout(t);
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
    /** The offer was applied (or answered): writes resume. */
    resolveOffer: React.useCallback(() => {
      if (live.current.offer) submitKey.adopt(live.current.offer.snapshot.submitKey);
      setOffer(null);
    }, [submitKey]),
    /** Discard: remove the entry and close the offer. */
    discard: React.useCallback(() => {
      clearInvoiceDraft(key);
      setOffer(null);
    }, [key]),
    /** A save succeeded: remove the entry and stop writing. */
    clear: React.useCallback(() => {
      closedRef.current = true;
      submitKey.adopt(undefined);
      clearInvoiceDraft(key);
      setOffer(null);
    }, [key, submitKey]),
  };
}
