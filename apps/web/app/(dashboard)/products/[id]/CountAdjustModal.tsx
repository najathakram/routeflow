"use client";

import * as React from "react";
import { Button, Modal, useToast } from "@routeflow/ui/web";
import {
  ADJUSTMENT_REASON_LABELS,
  ADJUSTMENT_REASON_NOTE_MAX,
  type AdjustmentReason,
} from "@routeflow/types";
import { useProductCount } from "@/lib/api/inventory";
import { AgainButton, change, savedAlready, useRepeat } from "@/components/SavedAlready";
import { useProductUnits, useUnitsEnabled } from "@/lib/api/product-units";
import {
  belowZeroWarning,
  buildCountRequest,
  countUnitOptions,
  noteHint,
  previewLines,
  resultingStock,
  reasonHint,
  rowProblem,
  stockWithWord,
  todayISO,
  validateCount,
  type CountForm,
  type CountMode,
} from "@/lib/product-count";
import { countErrorText } from "@/lib/product-count-error";
import { outcomeUnknown } from "@/lib/credit-note-error-copy";

export interface CountTarget {
  id: string;
  name: string;
  unit: string;
  unitsPerBox?: number | null;
  packLabel?: string | null;
  baseUnitLabel?: string | null;
  /** PIECES (system-wide stock unit). */
  currentStock: number;
}

const UNSAVED =
  "We couldn't confirm that this adjustment was saved. Press Save again: the same entry counts only once. If you change it first, check the stock before you save.";

// Every control is at least 44 px tall below `sm` (staff use the web at 390 px).
const TALL = "min-h-[44px] sm:min-h-0";
const INPUT =
  "w-full rounded border border-surface-border px-3 py-2 text-sm text-navy focus:outline-none focus:ring-2 focus:ring-brand-500 " +
  TALL;

/** A labelled two-option control (tabs, Add | Remove): a sunken track, the selected segment raised. */
function Segmented<T extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: T;
  options: [T, string][];
  onChange: (v: T) => void;
}) {
  return (
    <div
      role="radiogroup"
      aria-label={label}
      className="flex gap-1 rounded-lg bg-navy/10 p-1 shadow-inner"
    >
      {options.map(([v, text]) => (
        <button
          key={v}
          type="button"
          role="radio"
          aria-checked={value === v}
          onClick={() => onChange(v)}
          className={`flex-1 rounded-md px-3 py-1.5 text-sm font-medium ${TALL} ${
            value === v
              ? "bg-white text-navy shadow-card ring-1 ring-surface-border"
              : "text-navy/70"
          }`}
        >
          {text}
        </button>
      ))}
    </div>
  );
}

/**
 * SA-828 (row 657) + SA-957 M1 / SA-958: count the stock, or adjust it, as one quantity row per unit the
 * product offers ("3 Case + 4 Box"; blank = 0). The preview shows the RESULTING stock before anything is
 * written; a result under zero is warned about, not blocked; the server re-validates.
 */
export function CountAdjustModal({
  product,
  onClose,
  onSent,
}: {
  product: CountTarget;
  onClose: () => void;
  /** W-3740: a count was sent, so from here on this window says what happened to the stock. */
  onSent?: () => void;
}) {
  const unitsEnabled = useUnitsEnabled();
  const ladder = useProductUnits(product.id, unitsEnabled);
  const options = React.useMemo(
    () => countUnitOptions(product, unitsEnabled ? ladder.data : null),
    [product, unitsEnabled, ladder.data],
  );
  const count = useProductCount(product.id);
  const { toast } = useToast();
  const [form, setForm] = React.useState<CountForm>({
    mode: "SET",
    sign: "-",
    quantities: {},
    reason: "",
    note: "",
    date: "",
  });
  const [showDate, setShowDate] = React.useState(false);
  const [serverError, setServerError] = React.useState<string | null>(null);
  // The request whose answer was lost, until another one is sent.
  const [lost, setLost] = React.useState<string | null>(null);
  const errorRef = React.useRef<HTMLParagraphElement>(null);
  const body = buildCountRequest(form, options);
  const { same, repeat } = useRepeat(count.data, count.variables, body); // a Set has no key: never
  const stockNow = (form.mode === "ADJUST" ? count.data?.stockNow : null) ?? product.currentStock;
  const notice = repeat
    ? `${savedAlready(repeat, [`adjustment of ${change.format(repeat.deltaPieces)}`, "changed"], (n) => stockWithWord(n, options))} If someone undid it by mistake or counted without it, or if this is a second one, make it again. Otherwise, close this window.`
    : serverError;
  // The body scrolls under the pinned footer on a short screen: bring a refusal into view.
  React.useEffect(() => {
    if (notice) errorRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [notice]);

  const patch = (p: Partial<CountForm>) => {
    // the advice to check the stock stays while the entry is changed; the next press clears it
    setServerError((e) => (e === UNSAVED ? e : null));
    setForm((prev) => ({ ...prev, ...p }));
  };
  const setRow = (value: string, text: string) =>
    patch({ quantities: { ...form.quantities, [value]: text } });

  const problem = validateCount(form, options);
  // the stock may already hold that entry: previewing it again would count it twice
  const unsure = lost !== null && lost === JSON.stringify(body);
  const lines = unsure ? [] : previewLines(form, options, stockNow);
  const belowZero = unsure ? null : belowZeroWarning(form, options, stockNow);
  const typed = Object.values(form.quantities).some((t) => t.trim() !== "");
  const reasonProblem = typed ? reasonHint(form) : null;
  const noteProblem = typed ? noteHint(form) : null;

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (problem || count.isPending) return;
    save();
  };
  const save = (againKey?: string) => {
    onSent?.();
    if (againKey) count.again(body, againKey);
    setServerError(null);
    const text = JSON.stringify(body);
    if (text !== lost) setLost(null);
    count.mutate(body, {
      onSuccess: (res) => {
        if (res.replayed) return setLost(text); // it changed nothing: the window stays open and says so
        toast({
          title: `Stock updated to ${stockWithWord(res.stockAfter, options)}`,
          variant: "success",
        });
        onClose();
      },
      onError: (err) => {
        const unknown = form.mode === "ADJUST" && outcomeUnknown(err);
        if (unknown) setLost(text);
        setServerError(unknown ? UNSAVED : countErrorText(err));
      },
    });
  };

  const modes: [CountMode, string][] = [
    ["SET", "Set count"],
    ["ADJUST", "Adjust"],
  ];

  return (
    <Modal
      open
      onClose={onClose}
      anchor="top"
      // a pressed Save takes the lost-answer text away and the window shrinks: a second click then lands outside
      onInteractOutside={(e) => (lost || count.isPending) && e.preventDefault()}
      closeClassName="min-h-[44px] min-w-[44px] sm:min-h-0 sm:min-w-0"
      title={`Count / Adjust — ${product.name}`}
      footer={
        <>
          <Button variant="secondary" type="button" onClick={onClose} className={TALL}>
            {repeat ? "Close" : "Cancel"}
          </Button>
          <Button
            type="submit"
            form="count-form"
            disabled={problem !== null}
            loading={count.isPending}
            className={TALL}
          >
            Save
          </Button>
        </>
      }
    >
      <form id="count-form" onSubmit={handleSubmit} className="space-y-4">
        <Segmented
          label="What to do"
          value={form.mode}
          options={modes}
          onChange={(mode) => patch({ mode })}
        />

        {form.mode === "ADJUST" && (
          <Segmented
            label="Add or remove"
            value={form.sign}
            options={[
              ["+", "Add"],
              ["-", "Remove"],
            ]}
            onChange={(sign) => patch({ sign })}
          />
        )}

        <fieldset className="space-y-2">
          <legend className="mb-1 block text-xs text-navy">
            {form.mode === "SET" ? "Counted" : "Amount"}
          </legend>
          {options.map((o, i) => {
            const text = form.quantities[o.value] ?? "";
            const err = rowProblem(o, text, options);
            const errId = `count-row-error-${i}`;
            return (
              <div key={o.value || "pack"}>
                <div className="flex items-center gap-2">
                  <label htmlFor={`count-qty-${i}`} className="w-28 shrink-0 text-sm text-navy">
                    {o.label}
                    {o.factor > 1 && (
                      <span className="block text-xs text-navy/60">
                        {"\u00d7"}
                        {o.factor}
                      </span>
                    )}
                  </label>
                  <input
                    id={`count-qty-${i}`}
                    autoFocus={i === 0}
                    inputMode="decimal"
                    value={text}
                    onChange={(e) => setRow(o.value, e.target.value)}
                    className={INPUT}
                    placeholder="0"
                    aria-describedby={err ? errId : "count-preview"}
                    aria-invalid={err ? true : undefined}
                  />
                </div>
                {err && (
                  <p
                    id={errId}
                    role="alert"
                    className="mt-1 text-xs text-red-600"
                    data-testid={`count-row-error-${o.label}`}
                  >
                    {err}
                  </p>
                )}
              </div>
            );
          })}
          {lines.length > 0 && (
            <div id="count-preview" className="space-y-0.5 pt-1" data-testid="count-preview">
              {lines.map((l) => (
                <p key={l} className="text-xs font-medium text-navy">
                  {l}
                </p>
              ))}
            </div>
          )}
          {belowZero && (
            <p
              role="status"
              className="text-xs font-medium text-amber-700"
              data-testid="count-below-zero"
            >
              {belowZero}
            </p>
          )}
        </fieldset>

        <div>
          <label htmlFor="count-reason" className="mb-1 block text-xs text-navy">
            Reason *
          </label>
          <select
            id="count-reason"
            value={form.reason}
            onChange={(e) => patch({ reason: e.target.value as AdjustmentReason | "" })}
            className={INPUT}
            aria-describedby={reasonProblem ? "count-reason-hint" : undefined}
          >
            <option value="">Choose a reason</option>
            {(Object.keys(ADJUSTMENT_REASON_LABELS) as AdjustmentReason[]).map((r) => (
              <option key={r} value={r}>
                {ADJUSTMENT_REASON_LABELS[r]}
              </option>
            ))}
          </select>
          {reasonProblem && (
            <p
              id="count-reason-hint"
              className="mt-1 text-xs text-navy/70"
              data-testid="count-reason-hint"
            >
              {reasonProblem}
            </p>
          )}
        </div>

        <div>
          <label htmlFor="count-note" className="mb-1 block text-xs text-navy">
            Note{form.reason === "OTHER" ? " *" : " (optional)"}
          </label>
          <textarea
            id="count-note"
            rows={2}
            maxLength={ADJUSTMENT_REASON_NOTE_MAX}
            value={form.note}
            onChange={(e) => patch({ note: e.target.value })}
            className={`${INPUT} resize-none`}
            aria-describedby={noteProblem ? "count-note-hint" : undefined}
          />
          <div className="mt-1 flex justify-between gap-2 text-xs">
            {noteProblem ? (
              <span id="count-note-hint" className="text-navy/70" data-testid="count-note-hint">
                {noteProblem}
              </span>
            ) : (
              <span />
            )}
            <span className="text-navy/50">
              {form.note.length}/{ADJUSTMENT_REASON_NOTE_MAX}
            </span>
          </div>
        </div>

        {showDate ? (
          <div>
            <label htmlFor="count-date" className="mb-1 block text-xs text-navy">
              Date
            </label>
            <input
              id="count-date"
              type="date"
              max={todayISO()}
              value={form.date || todayISO()}
              onChange={(e) => patch({ date: e.target.value })}
              className={INPUT}
            />
          </div>
        ) : (
          <button
            type="button"
            onClick={() => setShowDate(true)}
            className={`text-xs font-medium text-brand-600 hover:underline ${TALL}`}
          >
            Change date
          </button>
        )}

        {notice && !(notice === UNSAVED && form.mode === "SET") && (
          <p
            ref={errorRef}
            role="alert"
            className="rounded bg-red-50 px-3 py-2 text-sm text-red-700"
          >
            {notice}
            {repeat && same && (
              <AgainButton
                label={`${form.sign === "-" ? "Remove" : "Add"} again: ${stockWithWord(Math.abs(resultingStock(form, options, 0) ?? 0), options)}`}
                onPress={save}
              />
            )}
          </p>
        )}
      </form>
    </Modal>
  );
}
