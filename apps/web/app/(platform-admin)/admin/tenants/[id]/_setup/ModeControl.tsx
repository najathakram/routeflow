import * as React from "react";
import { API_ERROR_CODES, type InvoiceStartMode } from "@routeflow/types";
import { readTenantFeatureConfig, writeTenantFeatureConfig } from "@/lib/platform-admin/features";
import { MIXED_LABEL, isOptionBlocked, selectableOptions } from "../_features/mode-utils";
import { NOT_SET, type RowModel } from "./feature-rows";

interface Props {
  tenantId: string;
  featureKey: string;
  label: string;
  mode: NonNullable<RowModel["mode"]>;
  /** The page is read again after a write; `said` is a result the tab must say, as this row may move. */
  onChanged: (said?: string) => void;
}

// W-3162: what the business's staff will see with the invoice switches on (web/lib/invoice-first-business.ts).
const START_MODE_LINE: Record<InvoiceStartMode, string> = {
  sale: "On the web, New invoice opens on the sale for this business, so with this on, some invoice and return screens there use invoice words instead of order words.",
  chooser:
    "On the web, New invoice still asks what the invoice is for, so this business keeps its order words. Its admin changes that in Settings, under Invoicing, New invoices.",
  invoices_only: "Invoices only: orders and dispatch are hidden.",
};

/**
 * The mode radios of a setting (for example "Where orders go"), inside its row's details.
 * TEMPORARY: A5's "How it works" picker replaces this. Until then it is the only screen that changes a mode, so it
 * keeps today's labels and writes through the same endpoint (`PUT feature-config/:key`), one confirm first.
 */
export function ModeControl({ tenantId, featureKey, label, mode, onChanged }: Props) {
  const [picked, setPicked] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);
  // W-2589: what the server says is still open; non-null turns the confirm line into "go on anyway"
  const [openWork, setOpenWork] = React.useState<string | null>(null);
  const [error, setError] = React.useState("");
  const radios = selectableOptions(mode.options);
  const isMixed = mode.state.effective === "mixed";
  const { pair } = mode;
  const paired = !!pair;
  const half = !!pair && pair[0].on !== pair[1].on;
  // a stored "off" reads as itself, as the row does; a refused row keeps "Not set", which its note names
  const ownOff =
    mode.fallback === "off" && !mode.refused && (mode.state.source === "TENANT" || half);
  const nameOf = (o: { key: string; label: string }) =>
    o.key === mode.fallback && !ownOff ? NOT_SET : o.label;
  const [startMode, setStartMode] = React.useState<InvoiceStartMode>();
  React.useEffect(() => {
    if (!paired) return;
    let live = true;
    readTenantFeatureConfig(tenantId, featureKey).then(
      (state) => {
        if (live) setStartMode(state.invoiceStartMode);
      },
      () => {}, // unread: no line
    );
    return () => {
      live = false;
    };
  }, [paired, tenantId, featureKey]);
  const question = () => {
    if (pair) {
      const changing = pair.filter((s) => s.on !== (picked === "on")).map((s) => `"${s.label}"`);
      return `${changing.join(" and ")} ${changing.length === 1 ? "turns" : "turn"} ${picked}. `;
    }
    const option = mode.options.find((o) => o.key === picked);
    return `Change ${label} to ${nameOf(option ?? { key: picked!, label: "the new setting" })}? `;
  };
  // A greyed choice says what to turn on first, in the feature's own name (never its key).
  const whyBlocked = (o: { requires?: string[] }) => {
    const missing = (o.requires ?? []).filter((k) => !mode.effectiveKeys.has(k));
    return missing.length
      ? `Turn on ${missing.map((k) => mode.labels[k] ?? "the feature it needs").join(" and ")} first`
      : "Not available for this business";
  };

  const pick = (next: string | null) => {
    setPicked(next);
    setOpenWork(null);
    setError("");
  };

  async function confirm(acknowledged?: boolean) {
    if (!picked || busy) return;
    setBusy(true);
    setError("");
    try {
      const saved = await writeTenantFeatureConfig(tenantId, featureKey, {
        mode: picked,
        reason: `Mode set to "${picked}" in Setup: How it works.`,
        ...(acknowledged ? { acknowledged } : {}),
      });
      pick(null);
      onChanged(
        saved.historyNotSaved
          ? "Saved. The history entry couldn't be written, so this change won't show in the history."
          : mode.refused && picked === mode.fallback
            ? "Turned off. You can turn it on again when it's ready."
            : undefined,
      );
    } catch (err) {
      const data = (
        err as {
          response?: {
            data?: {
              code?: unknown;
              openOrders?: number;
              repeatingInvoices?: number;
              waitingReturns?: number;
            };
          };
        } | null
      )?.response?.data;
      const code = data?.code;
      if (code === API_ERROR_CODES.INVOICE_SWITCH_OPEN_WORK) {
        const n = (count: number | undefined, one: string, many: string) =>
          count ? [`${count} ${count === 1 ? one : many}`] : [];
        const open = [
          ...n(data?.openOrders, "open order", "open orders"),
          ...n(
            data?.repeatingInvoices,
            "repeating invoice that sells products",
            "repeating invoices that sell products",
          ),
          ...n(data?.waitingReturns, "waiting return", "waiting returns"),
        ];
        setOpenWork(
          `This business has ${new Intl.ListFormat("en-GB").format(open) || "open work"}. Turn it on?`,
        );
        return;
      }
      if (code === API_ERROR_CODES.FEATURE_NOT_READY) {
        // said by the tab: the re-read may fold this row and take an inline message with it
        setPicked(null);
        onChanged(`${label} isn't ready yet, so it can't be turned on. Nothing was saved.`);
        return;
      }
      setError(
        code === API_ERROR_CODES.FULFILMENT_MODE_NEEDS_FLEET
          ? "This business has no delivery fleet, so Delivery and shipping can't be turned on yet."
          : code === API_ERROR_CODES.FULFILMENT_CARRIER_IN_TRANSIT
            ? "A carrier shipment is still in transit. Change the mode once it is delivered."
            : code === API_ERROR_CODES.LOCK_UNAVAILABLE
              ? "This setting is busy right now. Nothing was saved. Try again in a moment."
              : "Could not apply that change. Try again.",
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="su-mode">
      <span>Mode:</span>
      {isMixed ? <span>{MIXED_LABEL}</span> : null}
      <div
        role="radiogroup"
        aria-label={label.toLowerCase().endsWith(" mode") ? label : `${label} mode`}
      >
        {radios.map((o) => {
          const blocked = isOptionBlocked(o, mode.state);
          const checked = picked
            ? picked === o.key
            : !isMixed && !half && mode.state.effective === o.key;
          const why = blocked ? whyBlocked(o) : null;
          const whyId = `mode-${featureKey}-${o.key}-why`;
          return (
            <div key={o.key}>
              <label title={why ?? undefined}>
                <input
                  type="radio"
                  name={`mode-${featureKey}`}
                  value={o.key}
                  checked={checked}
                  disabled={blocked || busy}
                  aria-describedby={why ? whyId : undefined}
                  onChange={() => pick(!half && o.key === mode.state.effective ? null : o.key)}
                />{" "}
                {nameOf(o)}
              </label>
              {why ? (
                <>
                  <span aria-hidden> — </span>
                  <span id={whyId}>{why}</span>
                </>
              ) : null}
            </div>
          );
        })}
      </div>
      {startMode ? <p>{START_MODE_LINE[startMode]}</p> : null}
      {picked ? (
        <p>
          {openWork ? <span role="alert">{openWork} </span> : question()}
          <button
            type="button"
            className="su-btn su-primary"
            disabled={busy}
            onClick={() => confirm(openWork !== null)}
          >
            {busy ? "Saving…" : openWork ? "Turn on anyway" : "Confirm"}
          </button>{" "}
          <button type="button" className="su-lnk" disabled={busy} onClick={() => pick(null)}>
            Cancel
          </button>
        </p>
      ) : null}
      {error ? <p role="alert">{error}</p> : null}
    </div>
  );
}
