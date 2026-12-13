import * as React from "react";

/** How long Undo stays offered after a save. */
export const UNDO_WINDOW_MS = 10_000;

/** "Saved 2 changes. Undo": a status line on the dark surface that offers Undo, then goes quiet. */
export function SavedToast({
  text,
  canUndo,
  busy,
  onUndo,
  onDone,
}: {
  text: string;
  canUndo: boolean;
  busy: boolean;
  onUndo: () => void;
  onDone: () => void;
}) {
  const done = React.useRef(onDone);
  done.current = onDone;
  React.useEffect(() => {
    if (busy) return;
    const t = setTimeout(() => done.current(), UNDO_WINDOW_MS);
    return () => clearTimeout(t);
  }, [text, canUndo, busy]);
  return (
    <div role="status" className="su-toast">
      <span>{text}</span>
      {canUndo ? (
        <button type="button" className="su-lnk" disabled={busy} onClick={onUndo}>
          Undo
        </button>
      ) : null}
    </div>
  );
}
