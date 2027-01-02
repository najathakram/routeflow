"use client";

import { forwardRef, useId, type ReactNode } from "react";
import { PAYMENTS_CHANGED, type PaidCutChoice } from "@routeflow/types";
import { formatMoney } from "@/lib/format";
import type { PaidCutAsk } from "@/lib/paid-cut";

type Answer = PaidCutChoice["answer"];

/** W-3353: credit, or the payment was typed wrong. A named radio group that takes focus; every figure is the server's. */
export const PaidCutQuestion = forwardRef<
  HTMLDivElement,
  PaidCutAsk & {
    value: Answer | undefined;
    onChange: (answer: Answer) => void;
    disabled?: boolean;
    creditHint?: ReactNode;
  }
>(function PaidCutQuestion(
  { paid, total, choices, changed, value, onChange, disabled, creditHint },
  ref,
) {
  const id = useId();
  const fix = choices.correctPayment;
  const options: Array<[Answer, string]> = [
    ["CREDIT", `Leave ${formatMoney(choices.credit)} as credit`],
  ];
  if (fix)
    options.push(["PAYMENT", `The payment was typed wrong. Change it to ${formatMoney(fix.to)}`]);
  return (
    <div
      ref={ref}
      role="radiogroup"
      tabIndex={-1}
      aria-labelledby={`${id}q`}
      aria-describedby={
        changed || choices.whyNot || choices.creditReturned
          ? `${id}changed ${id}back ${id}why`
          : undefined
      }
      className="flex min-w-0 flex-col rounded-md text-sm text-navy focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400"
    >
      {changed && <p id={`${id}changed`}>{PAYMENTS_CHANGED}</p>}
      <p id={`${id}q`} className="font-medium">
        The customer paid {formatMoney(paid)}. The new total is {formatMoney(total)}.
      </p>
      {choices.creditReturned ? (
        <p id={`${id}back`}>
          {formatMoney(choices.creditReturned)} of applied credit goes back to the customer either
          way.
        </p>
      ) : null}
      {options.map(([answer, label]) => (
        <label key={answer} className="flex min-h-[44px] items-center gap-3">
          <input
            type="radio"
            name={id}
            className="h-4 w-4 shrink-0"
            checked={value === answer}
            disabled={disabled}
            onChange={() => onChange(answer)}
          />
          <span>
            {label}
            {answer === "CREDIT" && creditHint}
          </span>
        </label>
      ))}
      {choices.whyNot && (
        <p id={`${id}why`} className="text-xs text-navy/70">
          {choices.whyNot}
        </p>
      )}
    </div>
  );
});
