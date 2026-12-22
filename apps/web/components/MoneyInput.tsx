"use client";

import * as React from "react";
import { cn } from "@routeflow/ui/web";

/**
 * Decimal text inputs that NEVER reformat while the user is typing — the fix
 * for the "type 2.50, get 2.05" family of bugs. Two rules make it safe:
 *
 * 1. The visible text lives in LOCAL state. While the field is focused it is
 *    only sanitized (digits + one dot + ≤`decimals` places), never re-derived
 *    from the parsed number, so intermediate states like "2." and "" survive.
 * 2. The parent receives `parsed | null` on every keystroke (totals stay live),
 *    and external `value` changes are echoed into the text ONLY while the
 *    field is not focused (supports cross-field lenses like price ↔ $-off).
 *
 * Formatting to a fixed number of decimals happens exactly once: on blur.
 */

/**
 * Strip anything but digits + one dot (+ optional leading minus); clamp decimal places; "." → "0.".
 * Whole numbers (decimals 0): the dot ends the number and stays in the text, so later digits never join it;
 * a comma is a thousands separator there.
 */
export function sanitizeDecimalText(raw: string, decimals: number, allowNegative = false): string {
  const negative = allowNegative && raw.trimStart().startsWith("-");
  let out = "";
  let seenDot = false;
  for (const ch of decimals > 0 ? raw.replace(/,/g, ".") : raw) {
    if (ch >= "0" && ch <= "9") out += ch;
    else if (ch === "." && !seenDot) {
      seenDot = true;
      out += ".";
      if (decimals === 0) break;
    }
  }
  if (out.startsWith(".")) out = `0${out}`;
  if (seenDot) {
    const [whole, frac = ""] = out.split(".");
    out = `${whole}.${frac.slice(0, decimals)}`;
  }
  return negative ? `-${out}` : out;
}

export interface DecimalInputProps extends Omit<
  React.InputHTMLAttributes<HTMLInputElement>,
  "value" | "onChange" | "type"
> {
  value: number | null;
  onChange: (value: number | null) => void;
  /** Max fractional digits while typing; also the blur format. Default 2. */
  decimals?: number;
  min?: number;
  max?: number;
  /** Permit a leading "-" (e.g. invoice adjustments). Default false. */
  allowNegative?: boolean;
  selectOnFocus?: boolean;
  /**
   * Unfocused display drops trailing zeros (0.0000 -> 0, 8.2500 -> 8.25). The value keeps full
   * precision and typing is untouched. Default false: the fixed-decimals output is unchanged.
   */
  trimZeros?: boolean;
  /**
   * Fired once per edit session (blur, or Enter which blurs) with the committed value, and
   * ONLY when it differs from the value the field had at focus time. Use this for side effects
   * that must not run while the user is mid-keystroke — e.g. the product tier-price cascade.
   * `onChange` still fires per keystroke so live totals keep working. The second argument is the value the field
   * held at FOCUS time (the "old" side of the edit), so a caller never keeps its own, staleable copy of it.
   */
  onCommit?: (value: number, valueAtFocus: number | null) => void;
}

export const DecimalInput = React.forwardRef<HTMLInputElement, DecimalInputProps>(
  function DecimalInput(
    {
      value,
      onChange,
      onCommit,
      decimals = 2,
      min,
      max,
      allowNegative = false,
      selectOnFocus = true,
      trimZeros = false,
      className,
      onKeyDown,
      ...rest
    },
    ref,
  ) {
    const show = (n: number) =>
      trimZeros ? String(Number(n.toFixed(decimals))) : n.toFixed(decimals);
    const [text, setText] = React.useState(value == null ? "" : show(value));
    const focusedRef = React.useRef(false);
    const valueAtFocusRef = React.useRef<number | null>(null);
    // True once the user has typed since focusing: their text is never overwritten from outside.
    const typedRef = React.useRef(false);
    const innerRef = React.useRef<HTMLInputElement | null>(null);
    const setRefs = (el: HTMLInputElement | null) => {
      innerRef.current = el;
      if (typeof ref === "function") ref(el);
      else if (ref) (ref as React.MutableRefObject<HTMLInputElement | null>).current = el;
    };

    // Echo external value changes into the text while unfocused (this replaces the old
    // reformat-on-every-render behavior). While FOCUSED, only when the user has not typed yet: a
    // value that lands after focus (an async unit-price pick) is shown and re-selected, so the next
    // digit replaces it instead of appending to stale or hidden text (apple-ux 2026-10-13: 272.00).
    React.useEffect(() => {
      if (focusedRef.current && typedRef.current) return;
      const current = text === "" ? null : parseFloat(text);
      const same =
        (value == null && current == null) ||
        (value != null && current != null && Math.abs(current - value) < 1e-9);
      if (same) return;
      setText(value == null ? "" : show(value));
      if (focusedRef.current) valueAtFocusRef.current = value;
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [value, decimals]);
    // Any text change the user did not type (a late value, whether or not onFocus has run yet) re-selects
    // the whole field when it holds focus, so the next digit replaces it.
    React.useLayoutEffect(() => {
      const el = innerRef.current;
      if (!selectOnFocus || typedRef.current || !el || document.activeElement !== el) return;
      el.select();
    }, [text, selectOnFocus]);

    const cap = (n: number): number => (max != null && n > max ? max : n);
    const clamp = (n: number): number => cap(min != null && n < min ? min : n);

    return (
      <input
        ref={setRefs}
        type="text"
        inputMode="decimal"
        autoComplete="off"
        value={text}
        onFocus={(e) => {
          focusedRef.current = true;
          typedRef.current = false;
          valueAtFocusRef.current = value;
          if (selectOnFocus) e.currentTarget.select();
        }}
        onChange={(e) => {
          typedRef.current = true;
          const sanitized = sanitizeDecimalText(e.target.value, decimals, allowNegative);
          setText(sanitized);
          const parsed = sanitized === "" || sanitized === "-" ? null : parseFloat(sanitized);
          // The minimum waits for blur: "1" may be the start of "12".
          onChange(parsed == null || Number.isNaN(parsed) ? null : cap(parsed));
        }}
        onKeyDown={(e) => {
          onKeyDown?.(e);
          // Enter commits: blur runs the change-detection below.
          if (e.key === "Enter") e.currentTarget.blur();
        }}
        onBlur={() => {
          focusedRef.current = false;
          typedRef.current = false;
          const parsed = text === "" || text === "-" ? null : parseFloat(text);
          if (parsed == null || Number.isNaN(parsed)) {
            setText(value == null ? "" : show(value));
            return; // nothing committed — a cleared/invalid field must not fire onCommit
          }
          const clamped = clamp(parsed);
          setText(show(clamped));
          if (clamped !== parsed) onChange(clamped);
          const before = valueAtFocusRef.current;
          const changed = before == null || Math.abs(clamped - before) >= 1e-9;
          if (changed) onCommit?.(clamped, before);
        }}
        className={cn(
          "w-full rounded border border-surface-border px-3 py-2 text-sm text-navy focus:outline-none focus:ring-2 focus:ring-brand-500",
          className,
        )}
        {...rest}
      />
    );
  },
);

export type MoneyInputProps = Omit<DecimalInputProps, "decimals">;

/** DecimalInput fixed to cents — the standard money field. */
export const MoneyInput = React.forwardRef<HTMLInputElement, MoneyInputProps>(
  function MoneyInput(props, ref) {
    return <DecimalInput ref={ref} decimals={2} {...props} />;
  },
);
