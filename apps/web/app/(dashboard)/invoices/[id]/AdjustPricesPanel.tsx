"use client";

import * as React from "react";
import Link from "next/link";
import { AlertTriangle, SlidersHorizontal } from "lucide-react";
import {
  invoiceLineQtyText,
  isNsfLine,
  isWholeCents,
  packFromOwnSplit,
  roundMoney,
} from "@routeflow/pricing";
import type { PriceAdjustmentKeptMemo, PriceAdjustmentMemo } from "@routeflow/types";
import { Button, Card, useToast } from "@routeflow/ui/web";
import { useAdjustInvoicePrices, type Invoice } from "@/lib/api/invoices";
import { usePriceEditAllowed } from "@/lib/api/my-permissions";
import { storedFamilyLine, useFamilyPriceOffer } from "@/lib/hooks/useFamilyPriceOffer";
import { fmt } from "@/lib/formatting";
import { useFocusReturn } from "@/lib/hooks/useFocusReturn";
import { tenantTodayIso, useResyncOnZone, useTenantTimeZone } from "@/lib/tenant-timezone";
import {
  priceAdjustmentFailure,
  type PriceAdjustmentFailure,
} from "@/lib/price-adjustment-failure";
import { serverDidNotJudge } from "@/lib/refresh-no-answer";

/** The panel's DOM id: the saved page scrolls to it when the More menu's focus return stands down (W-1870 PR-8). */
export const ADJUST_PANEL_ID = "adjust-prices-panel";

/** B1058: what a bulk run that stopped partway, or was refused as overpaying, tells the operator (fixed copy). */
function PriceAdjustmentFailureNotice({
  failure,
  children,
}: {
  failure: PriceAdjustmentFailure;
  children?: React.ReactNode;
}) {
  return (
    <div
      role="alert"
      className="mb-4 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900"
    >
      <p className="font-semibold">{failure.title}</p>
      <ul className="mt-1 list-disc space-y-0.5 break-words pl-5">
        {failure.lines.map((line, i) => (
          <li key={i}>{line}</li>
        ))}
      </ul>
      {children}
    </div>
  );
}

/**
 * B1120: a typed price with a 3rd decimal (8.355). A unit price is stored in whole cents, so the API refuses
 * it; the panel flags the field instead, and `isWholeCents` is the same predicate the API's DTO uses. A blank
 * or unparseable field is not flagged (it falls back to the line's current price, as it always did).
 */
function subCentPrice(raw: string | undefined): number | null {
  if (raw == null || raw.trim() === "") return null;
  const n = Number(raw);
  return Number.isFinite(n) && !isWholeCents(n) ? n : null;
}

const KEPT_BECAUSE: Record<PriceAdjustmentKeptMemo["reason"], string> = {
  TYPED: " because its amount was set by hand",
  APPROVED_LOWER: " because a lower amount was approved",
  USED: " because it was used on another invoice or paid out",
  OTHER: "",
};

const keepsAmount = (numbers: string[]): string =>
  `${numbers.join(", ")} ${numbers.length > 1 ? "keep their amounts" : "keeps its amount"}.`;

/** W-3907: what became of the invoice's credit memos; `stay` are the ones the panel said keep their amount. */
function memoLines(answer: unknown, stay: string[]): string[] {
  const { memos = [], kept = [] } = (answer ?? {}) as {
    memos?: PriceAdjustmentMemo[];
    kept?: PriceAdjustmentKeptMemo[];
  };
  const others = stay.filter((n) => !kept.some((k) => k.number === n));
  return [
    ...memos.map((m) =>
      m.new
        ? `${m.old} was replaced by ${m.new}: ${fmt(m.to)} instead of ${fmt(m.from)}. If the customer has ${m.old}, send ${m.new}.`
        : `${m.old} was voided: at the new price the returned goods are worth ${fmt(m.to)}.`,
    ),
    ...kept.map(
      (k) =>
        `${k.number} stays at ${fmt(k.amount)}${KEPT_BECAUSE[k.reason]}. At the new price the returned goods are worth ${fmt(k.atNewPrice)}.`,
    ),
    ...(others.length > 0 ? [keepsAmount(others)] : []),
  ];
}

/** W-3064: a month before the business's today, the bulk scope's first "from" date. */
function monthAgo(zone: string | undefined): string {
  const d = new Date(`${tenantTodayIso(zone)}T00:00:00.000Z`);
  d.setUTCMonth(d.getUTCMonth() - 1);
  return d.toISOString().slice(0, 10);
}

/**
 * The invoice page's "Adjust prices" card (moved verbatim out of page.tsx so it can be tested on its own).
 * C-2b: `onCreditRefused` is the page's `useCreditLimitGuard().caught`: a raise refused for credit (409
 * CREDIT_LIMIT_EXCEEDED) opens the page's credit dialog instead of a toast.
 */
export function AdjustPricesPanel({
  invoice,
  onClose: closePanel,
  onCreditRefused,
}: {
  invoice: Invoice;
  onClose: () => void;
  onCreditRefused?: (err: unknown) => boolean;
}) {
  const { toast, dismiss } = useToast();
  const adjust = useAdjustInvoicePrices();
  const refusedToast = React.useRef(""); // W-3121: closed by the next press or with the panel, never beside "Prices updated"

  // W-1870 PR-8: the panel mounts at the foot of the invoice, below the fold. Bring it into view (house pattern:
  // block "nearest") and put focus on the first price field, so the keyboard and a screen reader land inside it.
  const rootRef = React.useRef<HTMLDivElement>(null);
  // W-1870 feel: Escape and Cancel close the panel and hand focus back to the control that opened it (More actions
  // when that control is gone, e.g. the panel was chosen from the menu).
  const focusReturn = useFocusReturn(() =>
    document.querySelector<HTMLElement>(
      '[data-testid="invoice-action-bar"] [aria-label="More actions"]',
    ),
  );
  const onClose = () => {
    dismiss(refusedToast.current);
    closePanel();
    focusReturn.onCloseAutoFocus(new Event("focus", { cancelable: true }));
  };
  const onCloseRef = React.useRef(onClose);
  onCloseRef.current = onClose;
  React.useEffect(() => {
    const root = rootRef.current;
    focusReturn.onOpenAutoFocus(); // before the first field takes focus
    const onKey = (e: KeyboardEvent) =>
      e.key === "Escape" && !e.defaultPrevented && onCloseRef.current();
    root?.addEventListener("keydown", onKey);
    return () => root?.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  React.useEffect(() => {
    const root = rootRef.current;
    root?.scrollIntoView?.({ block: "nearest" });
    root?.querySelector<HTMLInputElement>('input[type="number"]')?.focus({ preventScroll: true });
  }, []);

  const { follow = [], stay = [] } = invoice.returnMemos ?? {};
  const beforeSaving = [
    follow.length > 0 && "Goods came back on this invoice. The credit memo changes with the price.",
    stay.length > 0 && keepsAmount(stay),
  ].filter(Boolean);

  const items = invoice.items ?? [];
  // W-2012: "edited" is the box differing from what it held when the panel opened, never a comparison with a refetched price.
  const [opened] = React.useState<Record<string, string>>(() =>
    Object.fromEntries(items.map((it) => [it.id, String(Number(it.unitPrice).toFixed(2))])),
  );
  const [prices, setPrices] = React.useState<Record<string, string>>(opened);
  const [scope, setScope] = React.useState<"SINGLE" | "ALL_CUSTOMER_SINCE">("SINGLE");
  const zone = useTenantTimeZone();
  const [sinceDate, setSinceDate] = React.useState(() => monthAgo(zone));
  useResyncOnZone(zone, monthAgo, sinceDate, setSinceDate);

  // W-3095: `request` is what the listed refusal answered; `retried` puts focus back on the button.
  const [failure, setFailure] = React.useState<
    (PriceAdjustmentFailure & { request?: string; retried?: boolean }) | null
  >(null);
  const retryRef = React.useRef<HTMLButtonElement>(null);
  const hasSubCentPrice = items.some((it) => subCentPrice(prices[it.id]) != null);

  // W-2012: send only the lines staff edited, keyed by line id; a blank box keeps the old price, a typed 0 is 0.
  const changed = items.flatMap((it) => {
    const typed = prices[it.id]?.trim();
    const n = typed ? parseFloat(typed) : NaN;
    return Number.isNaN(n) || roundMoney(n) === roundMoney(Number(opened[it.id]))
      ? []
      : [{ itemId: it.id, newUnitPrice: n }];
  });

  // W-3138: one price for a family.
  const priceEditAllowed = usePriceEditAllowed();
  const fam = useFamilyPriceOffer<string>({
    lines: items.map((item) => {
      const raw = prices[item.id] ?? "";
      const upb = Number(item.unitsPerBox ?? packFromOwnSplit(item) ?? 0);
      return storedFamilyLine({
        key: item.id,
        productId: item.productId,
        product: item.product,
        description: item.description,
        // a blank, unreadable or sub-cent box makes no offer, and that line never moves
        price: subCentPrice(raw) == null ? Number(raw) || 0 : 0,
        stored: item,
        pack: upb > 1 ? upb : undefined,
        saved: true,
        moved: changed.some((c) => c.itemId === item.id),
        locked: isNsfLine(item),
        amount: { ...item, kept: item.lineDiscount ?? item.discount },
        credited: !!invoice.creditedLineIds?.includes(item.id),
        item: raw,
      });
    }),
    hold: !priceEditAllowed,
    customerId: invoice.customerId,
    write: {
      typed: () => {}, // the box keeps its raw text, written beside the call
      move: (keys, price) =>
        setPrices((p) => ({
          ...p,
          ...Object.fromEntries([...keys].map((key) => [key, roundMoney(price).toFixed(2)])),
        })),
      restore: (was) => setPrices((p) => ({ ...p, ...Object.fromEntries(was) })),
    },
  });

  // Why Apply is off, in one short line (the sub-cent box has its own message under the field).
  const applyHint = hasSubCentPrice
    ? "Prices need whole cents."
    : changed.length > 0
      ? null
      : items.some((it) => !prices[it.id]?.trim() || Number.isNaN(parseFloat(prices[it.id])))
        ? "A blank or unreadable box keeps its old price. Type a new price to apply."
        : "Change a price to apply.";

  const request = {
    items: changed,
    scope,
    ...(scope === "ALL_CUSTOMER_SINCE" ? { sinceDate } : {}),
  };
  const requestKey = JSON.stringify(request);
  // W-3095: a new price, scope or date drops the list and its button, so they never send what staff didn't see.
  React.useEffect(() => {
    if (failure?.offer && failure.request !== requestKey) setFailure(null);
    else if (failure?.retried) retryRef.current?.focus();
  }, [failure, requestKey]);

  function handleSave(leaveOutInvoiceIds?: string[]) {
    if (hasSubCentPrice || changed.length === 0) return; // B1120: the button is disabled too; never send a sub-cent price
    if (!leaveOutInvoiceIds) setFailure(null); // a retry keeps its list (and its button) while saving
    dismiss(refusedToast.current);
    const dto = {
      id: invoice.id,
      ...request,
      ...(leaveOutInvoiceIds ? { leaveOutInvoiceIds } : {}),
    };
    adjust.mutate(dto, {
      onSuccess: (updated) => {
        const { notice } = (updated ?? {}) as { notice?: string }; // W-3647: the paid ones left as they are
        const leftOut =
          (updated as { bulkSourceNotChanged?: boolean })?.bulkSourceNotChanged ||
          leaveOutInvoiceIds?.includes(invoice.id);
        toast({
          title: "Prices updated",
          description: [
            scope === "SINGLE"
              ? "Invoice prices have been adjusted."
              : leaveOutInvoiceIds?.includes(invoice.id)
                ? "Prices updated on the other invoices. This invoice was not changed because it can't take the new price."
                : (updated as { bulkSourceNotChanged?: boolean })?.bulkSourceNotChanged
                  ? "Prices updated on matching invoices. This invoice was not changed because of the date."
                  : leaveOutInvoiceIds
                    ? "Prices updated on the other invoices."
                    : "Prices updated across matching invoices.",
            ...memoLines(updated, leftOut ? [] : stay),
            notice,
          ]
            .filter(Boolean)
            .join(" "),
          variant: "success",
        });
        onClose();
      },
      onError: (err: any) => {
        const structured = priceAdjustmentFailure(err);
        // W-3095: while others can change, the list (with its way to collect payment) stands in for the dialog
        if (!structured?.offer && onCreditRefused?.(err)) return setFailure(null); // C-2b: the credit dialog, never a toast
        if (!structured) setFailure(null);
        if (structured) {
          // B1058: stays open, so the operator reads what happened to which invoice
          setFailure({ ...structured, request: requestKey, retried: !!leaveOutInvoiceIds });
          refusedToast.current = toast({
            title: structured.title,
            description: structured.lines[0],
            variant: structured.committed ? "warning" : "error",
          });
          return;
        }
        // W-3116: it may have saved, and the app-wide message says to check
        if (serverDidNotJudge(err)) return;
        refusedToast.current = toast({
          title: "Failed to adjust prices",
          description: err?.response?.data?.message ?? "Please try again.",
          variant: "error",
        });
      },
    });
  }

  return (
    <Card ref={rootRef} id={ADJUST_PANEL_ID} title="Adjust prices">
      <p className="mb-4 text-sm text-navy/70">
        Override unit prices on this invoice. Totals will be recalculated and an audit note
        appended.
      </p>
      {beforeSaving.length > 0 && (
        <p data-testid="adjust-memos" className="mb-4 text-sm text-navy">
          {beforeSaving.join(" ")}
        </p>
      )}

      {/* Per-item price inputs */}
      <div className="mb-5 divide-y divide-surface-border rounded-lg border border-surface-border">
        {items.map((item) => {
          const subCent = subCentPrice(prices[item.id]);
          return (
            <div
              key={item.id}
              onBlur={fam.leave}
              className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-2 px-4 py-3"
            >
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-medium text-navy">{item.description}</p>
                <p className="text-xs text-navy/70">
                  Qty: {invoiceLineQtyText(item)} · Current:{" "}
                  <span className="money">{fmt(Number(item.unitPrice))}</span>
                </p>
              </div>
              <div className="flex flex-col items-end gap-1">
                <div className="flex items-center gap-1.5">
                  <span className="text-sm text-navy/70">$</span>
                  <input
                    type="number"
                    step="0.01"
                    min="0"
                    value={prices[item.id] ?? ""}
                    onChange={(e) => {
                      fam.typed(item.id, Number(e.target.value));
                      setPrices((p) => ({ ...p, [item.id]: e.target.value }));
                    }}
                    onKeyDown={(e) => e.key === "Enter" && fam.leave()}
                    aria-invalid={subCent != null ? true : undefined}
                    aria-describedby={subCent != null ? `adjust-price-error-${item.id}` : undefined}
                    className={`w-28 rounded-lg border bg-white px-3 py-1.5 text-right text-sm text-navy focus:border-transparent focus:outline-none focus:ring-2 ${
                      subCent != null
                        ? "border-red-400 focus:ring-red-400"
                        : "border-surface-border focus:ring-brand-500"
                    }`}
                  />
                </div>
                {subCent != null && (
                  <p
                    id={`adjust-price-error-${item.id}`}
                    data-testid={`adjust-price-error-${item.id}`}
                    className="max-w-[11rem] text-right text-xs text-red-600"
                  >
                    Whole cents only, e.g. ${roundMoney(subCent).toFixed(2)}
                  </p>
                )}
              </div>
              {fam.under(item.id)}
            </div>
          );
        })}
      </div>

      {/* Scope */}
      <div className="mb-5 space-y-2">
        <p className="text-xs font-semibold uppercase tracking-wider text-navy/70">Scope</p>
        <label className="flex items-center gap-2.5 cursor-pointer">
          <input
            type="radio"
            name="adjust-scope"
            checked={scope === "SINGLE"}
            onChange={() => setScope("SINGLE")}
            className="accent-brand-500"
          />
          <span className="text-sm text-navy">This invoice only</span>
        </label>
        <label className="flex items-center gap-2.5 cursor-pointer">
          <input
            type="radio"
            name="adjust-scope"
            checked={scope === "ALL_CUSTOMER_SINCE"}
            onChange={() => setScope("ALL_CUSTOMER_SINCE")}
            className="accent-brand-500"
          />
          <span className="text-sm text-navy">
            All invoices for <strong>{invoice.customer?.businessName ?? "this customer"}</strong>{" "}
            from:
          </span>
        </label>
        {scope === "ALL_CUSTOMER_SINCE" && (
          <div className="ml-6 mt-1">
            <input
              type="date"
              value={sinceDate}
              onChange={(e) => setSinceDate(e.target.value)}
              className="h-9 w-36 rounded-lg border border-surface-border bg-white px-3 text-sm text-navy focus:border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500"
            />
            <p className="mt-1 text-xs text-navy/70">
              All matching invoices created on or after this date will be updated.
            </p>
          </div>
        )}
      </div>

      {scope === "ALL_CUSTOMER_SINCE" && (
        <div className="mb-4 flex items-start gap-2 rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-800">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600" />
          Bulk update will modify all open invoices for this customer from the selected date. This
          cannot be undone.
        </div>
      )}

      {failure && (
        <PriceAdjustmentFailureNotice failure={failure}>
          {failure.offer && (
            <div className="mt-2 flex flex-wrap items-center gap-3">
              <Button
                ref={retryRef}
                size="sm"
                onClick={() => handleSave(failure.offer!.leaveOut)}
                loading={adjust.isPending}
              >
                {failure.offer.canChange === 1
                  ? "Change the other invoice"
                  : `Change the other ${failure.offer.canChange}`}
              </Button>
              {failure.offer.credit && (
                <Link
                  href={`/customers/${invoice.customer?.id ?? invoice.customerId}`}
                  className="font-medium underline"
                >
                  Collect payment
                </Link>
              )}
            </div>
          )}
        </PriceAdjustmentFailureNotice>
      )}

      {applyHint && (
        <p id="adjust-apply-hint" className="mb-2 text-right text-xs text-navy/70">
          {applyHint}
        </p>
      )}
      <div className="flex justify-end gap-2">
        <Button variant="secondary" size="sm" onClick={onClose} disabled={adjust.isPending}>
          Cancel
        </Button>
        <Button
          size="sm"
          onClick={() => handleSave()}
          disabled={hasSubCentPrice || changed.length === 0}
          aria-describedby={applyHint ? "adjust-apply-hint" : undefined}
          loading={adjust.isPending}
          leftIcon={<SlidersHorizontal className="h-3.5 w-3.5" />}
        >
          Apply price changes
        </Button>
      </div>
    </Card>
  );
}
