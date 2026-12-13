import * as React from "react";

interface Props {
  count: number;
  needAnswer: number;
  /** Names of the changes that still need an answer, so the bar says which one and what to answer. */
  asks?: string[];
  onDiscard: () => void;
  onReview?: () => void;
}

/** Docked at the bottom of the content while something is staged. With nothing staged it is not in the page at all. */
export function UnsavedBar({ count, needAnswer, asks, onDiscard, onReview }: Props) {
  if (count === 0) return null;
  const ask = asks?.length
    ? asks.length === 1
      ? `${asks[0]}: choose how long it's free`
      : `${asks.join(", ")}: choose how long each is free`
    : null;
  const text = `${count} ${count === 1 ? "change" : "changes"} not saved${
    ask
      ? ` · ${ask}`
      : needAnswer
        ? ` · ${needAnswer} ${needAnswer === 1 ? "change needs" : "changes need"} an answer`
        : ""
  }`;
  return (
    <div className="su-bar" role="region" aria-label="Unsaved changes">
      <p>{text}</p>
      <button type="button" className="su-btn" onClick={onDiscard}>
        Discard
      </button>
      {onReview ? (
        <button type="button" data-review className="su-btn su-primary" onClick={onReview}>
          Review and Save
        </button>
      ) : null}
    </div>
  );
}
