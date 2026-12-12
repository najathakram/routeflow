import * as React from "react";

interface Props {
  count: number;
  needAnswer: number;
  onDiscard: () => void;
  /** The review comes with A2c; until then the bar has no Review and Save (no dead button). */
  onReview?: () => void;
}

/** Docked at the bottom of the content while something is staged. With nothing staged it is not in the page at all. */
export function UnsavedBar({ count, needAnswer, onDiscard, onReview }: Props) {
  if (count === 0) return null;
  const text = `${count} ${count === 1 ? "change" : "changes"} not saved${
    needAnswer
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
        <button type="button" className="su-btn su-primary" onClick={onReview}>
          Review and Save
        </button>
      ) : null}
    </div>
  );
}
