"use client";

import * as React from "react";
import { API_ERROR_CODES, type PayRequestView } from "@routeflow/types";
import { apiErrorCodeOf } from "@/lib/api/billing";
import { fetchPayRequest, sendPayRequest } from "@/lib/api/pay-request";
import { platformPricingErrorMessage } from "@/lib/api/platform-pricing";
import { formatMoney } from "@/lib/format";
import { AdminCard } from "../../../../_components/AdminCard";
import { AdminModal } from "../../../../_components/AdminModal";
import { PAYMENT_LINK_ID, PRICE_INPUT_ID } from "./TenantPricingCard";

const PRIMARY =
  "min-h-11 w-full rounded-lg bg-indigo-700 px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-indigo-600 disabled:opacity-50 sm:w-auto";
const QUIET =
  "min-h-11 rounded-lg px-3 py-2 text-sm font-medium text-indigo-300 hover:bg-indigo-900/40";

/** "today at 2:10 PM", else "on January 3": the reader's own clock. */
function when(iso: string): string {
  const d = new Date(iso);
  return d.toDateString() === new Date().toDateString()
    ? `today at ${d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })}`
    : `on ${d.toLocaleDateString("en-US", { month: "long", day: "numeric" })}`;
}

function askedLine(asked: NonNullable<PayRequestView["asked"]>): string {
  if (asked.settledAt) {
    const done = asked.settledBy === "card" ? "Card added" : "Paid";
    return `Asked ${when(asked.at)}. ${done} ${when(asked.settledAt)}.`;
  }
  return `Asked ${when(asked.at)}${asked.open ? ", not paid yet" : ""}.`;
}

function Price({ view }: { view: PayRequestView }) {
  if (!view.price) return null;
  return (
    <p className="text-2xl font-bold text-white">
      {formatMoney(view.price.monthly)} a month{" "}
      <span className="text-base font-medium text-slate-300">
        ({view.price.source === "override" ? "special price" : "list price"})
      </span>
    </p>
  );
}

/**
 * W-2917: where this business stands and the one way to ask it for money. The mail carries RouteFlow's own billing
 * address, so there is no link to copy. Staff see the price, the first charge and every recipient before Send.
 */
export function GetPaidCard({
  tenantId,
  readAgainOn,
  onCanAsk,
}: {
  tenantId: string;
  /** The page's own reads: a new one (a payment recorded, a price saved) reads this card again. */
  readAgainOn: readonly [unknown, unknown];
  /** False when this business can't be asked, or that is not known. Pass a stable function. */
  onCanAsk: (can: boolean) => void;
}) {
  const [view, setView] = React.useState<PayRequestView | null>(null);
  const [failed, setFailed] = React.useState(false);
  const [reads, setReads] = React.useState(0);
  const [open, setOpen] = React.useState(false);
  const [note, setNote] = React.useState("");
  const [sending, setSending] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [done, setDone] = React.useState<string | null>(null);
  const [tenant, pricing] = readAgainOn;

  React.useEffect(() => {
    let live = true;
    fetchPayRequest(tenantId)
      .then((v) => {
        if (!live) return;
        setView(v);
        setFailed(false);
        onCanAsk(!v.blocked || v.needsPrice);
      })
      .catch(() => {
        if (!live) return;
        setView(null);
        setFailed(true);
        onCanAsk(false);
      });
    return () => {
      live = false;
    };
  }, [tenantId, tenant, pricing, reads, onCanAsk]);

  const openSheet = () => {
    setError(null);
    setDone(null);
    setOpen(true);
  };

  /** To the price form or the payment link further down the page, once the sheet has given the focus back. */
  const leaveTo = (id: string) => () => {
    setOpen(false);
    requestAnimationFrame(() => document.getElementById(id)?.focus());
  };
  const toPriceForm = leaveTo(PRICE_INPUT_ID);

  /** Mail doesn't work right now: the payment link to copy by hand is offered again. */
  const notSentAtAll = (why: string) => {
    setError(why);
    onCanAsk(false);
  };

  const send = async () => {
    setSending(true);
    setError(null);
    try {
      const { alreadySentAt, sent, notSent } = await sendPayRequest(tenantId, {
        ...(note.trim() ? { note: note.trim() } : {}),
        ...(view?.canceled ? { anyway: true as const } : {}),
      });
      if (!alreadySentAt && sent.length === 0) {
        notSentAtAll(`Couldn't email ${notSent.join(", ")}. Nothing was sent.`);
        return;
      }
      setDone(
        alreadySentAt
          ? `You already asked ${when(alreadySentAt)}. Nothing was sent again.`
          : `Request sent to ${sent.join(", ")}.${notSent.length ? ` Couldn't email ${notSent.join(", ")}.` : ""}`,
      );
      setNote("");
      setOpen(false);
      setReads((n) => n + 1);
    } catch (err) {
      // it changed since this was read: the card reads it again and says why, where Send can't be pressed
      if (apiErrorCodeOf(err) === API_ERROR_CODES.PAY_REQUEST_NOT_POSSIBLE) {
        setOpen(false);
        setReads((n) => n + 1);
        return;
      }
      notSentAtAll(platformPricingErrorMessage(err, "Couldn't send the request. Try again."));
    } finally {
      setSending(false);
    }
  };

  return (
    <AdminCard title="Get Paid" className="min-w-0 lg:col-span-2">
      {failed ? (
        <div className="flex flex-wrap items-center gap-3">
          <p role="alert" className="text-sm text-amber-300">
            Couldn&apos;t read how this business pays.
          </p>
          <button type="button" onClick={() => setReads((n) => n + 1)} className={QUIET}>
            Try Again
          </button>
        </div>
      ) : !view ? (
        <p className="text-sm text-slate-300">Loading…</p>
      ) : (
        <div className="flex flex-col gap-3">
          <p className="text-base font-medium text-white">{view.status}</p>
          <div>
            <p className="text-sm text-slate-300">{view.planName}</p>
            <Price view={view} />
          </div>
          {view.asked && <p className="text-sm text-slate-200">{askedLine(view.asked)}</p>}
          {done && (
            <p role="status" className="text-sm text-green-300 [overflow-wrap:anywhere]">
              {done}
            </p>
          )}
          {view.blocked && (
            <p role="status" className="text-sm text-slate-200">
              {view.blocked}
            </p>
          )}
          {view.needsPrice ? (
            <div>
              <button type="button" onClick={toPriceForm} className={PRIMARY}>
                Set Price
              </button>
            </div>
          ) : (
            !view.blocked && (
              <div>
                <button type="button" onClick={openSheet} className={PRIMARY}>
                  {view.asked?.open ? "Ask Again" : "Ask to Pay"}
                </button>
              </div>
            )
          )}
        </div>
      )}

      {view && (
        <AdminModal
          open={open}
          onClose={() => setOpen(false)}
          title={`Ask ${view.businessName} to Pay`}
          sheet
          footer={
            <>
              <button
                type="button"
                onClick={() => setOpen(false)}
                className="min-h-11 rounded-lg px-4 py-2 text-sm font-medium text-slate-300 hover:text-white"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={sending}
                onClick={() => void send()}
                className="min-h-11 rounded-lg bg-indigo-700 px-4 py-2 text-sm font-semibold text-white hover:bg-indigo-600 disabled:opacity-50"
              >
                {sending ? "Sending…" : error ? "Try Again" : view.canceled ? "Ask Anyway" : "Send"}
              </button>
            </>
          }
        >
          <div className="flex flex-col gap-4 text-sm text-slate-200">
            {view.canceled && (
              <p className="font-medium text-amber-300">{view.canceled} Ask anyway?</p>
            )}
            <div>
              <p>{view.planName}</p>
              <Price view={view} />
              {view.price && view.price.lines.length > 1 && (
                <ul className="mt-1">
                  {view.price.lines.map((l) => (
                    <li key={l.name}>
                      {l.name}
                      {l.quantity > 1 ? ` × ${l.quantity}` : ""}: {formatMoney(l.monthly)}
                    </li>
                  ))}
                </ul>
              )}
              <button type="button" onClick={toPriceForm} className={`-ml-3 ${QUIET}`}>
                Change Price
              </button>
            </div>
            <p>{view.charge}</p>
            <div>
              <p className="font-medium text-white">To</p>
              <ul>
                {view.to.map((a) => (
                  <li key={a.email} className="[overflow-wrap:anywhere]">
                    {a.name === a.email ? a.email : `${a.name}, ${a.email}`}
                    {!a.confirmed && <span className="text-amber-300"> · Not confirmed yet</span>}
                  </li>
                ))}
              </ul>
            </div>
            {view.asked?.open && <p>You asked {when(view.asked.at)}.</p>}
            <label className="block">
              Note (optional)
              <textarea
                rows={2}
                maxLength={500}
                value={note}
                onChange={(e) => setNote(e.target.value)}
                className="mt-1 w-full rounded-lg border border-slate-600 bg-slate-700 px-3 py-2 text-base text-white focus:border-indigo-500 focus:outline-none sm:text-sm"
              />
            </label>
            {error && (
              <div>
                <p role="alert" className="text-red-300 [overflow-wrap:anywhere]">
                  {error}
                </p>
                <button
                  type="button"
                  onClick={leaveTo(PAYMENT_LINK_ID)}
                  className={`-ml-3 ${QUIET}`}
                >
                  Use a Payment Link Instead
                </button>
              </div>
            )}
          </div>
        </AdminModal>
      )}
    </AdminCard>
  );
}
