"use client";

import { API_ERROR_CODES } from "@routeflow/types";
import { Button, useToast } from "@routeflow/ui/web";
import { useQueryClient } from "@tanstack/react-query";
import { formatDateTime } from "@/lib/format";
import { apiErrorCodeOf } from "@/lib/api/billing";
import { NOTHING, usePreviousNavLayout, type useUpdateNavLayout } from "@/lib/api/nav-layout";

const PREVIOUS_KEY = ["settings", "nav-layout", "previous"];

export const NAV_CHANGED_COPY =
  "The menu changed since you opened this page. Reload to see the latest.";

export const NAV_BUSY_COPY = "Someone else is changing the menu. Try again in a moment.";

/** The line for a refused menu write: by the error code, never the server's message (B986). */
export function navWriteErrorLine(err: unknown, fallback: string): string {
  const code = apiErrorCodeOf(err);
  if (code === API_ERROR_CODES.NAV_LAYOUT_CHANGED) return NAV_CHANGED_COPY;
  if (code === API_ERROR_CODES.CONCURRENT_UPDATE) return NAV_BUSY_COPY;
  return fallback;
}

/**
 * IF-7a 7a-2: "Undo last change" on Settings > Sidebar. Puts the menu back the way it was before the newest save, one
 * step only (the server offers nothing after an undo). It is never applied on its own: one click saves that menu through
 * the editor's own PATCH /settings/nav-layout mutation (`update`, so the editor locks while it runs) naming the audit row
 * it undoes as `undoOf`; the server refuses with NAV_LAYOUT_CHANGED if that row is no longer the newest. The line above
 * the button says what it restores, or why it is off, as visible text.
 */
export function UndoLastNavChange({
  update,
  unsaved,
  onUndone,
}: {
  update: ReturnType<typeof useUpdateNavLayout>;
  /** The editor holds unsaved changes. */
  unsaved: boolean;
  /** The undo saved: the editor drops its draft so nothing shows as unsaved. */
  onUndone: () => void;
}) {
  const query = usePreviousNavLayout();
  const qc = useQueryClient();
  const { toast } = useToast();
  const offer = query.data;
  const layout = offer?.previous ?? null;
  const undoOf = offer?.undoOf ?? null;

  const undo = () => {
    if (!layout || !undoOf) return;
    update.mutate(
      { ...layout, undoOf },
      {
        onSuccess: () => {
          // The row just undone is spent: switch the offer off now, so a second click before the re-read answers
          // cannot send it again (the server would refuse it anyway, with the wrong reason on screen).
          qc.setQueryData(PREVIOUS_KEY, NOTHING);
          onUndone();
          toast({ title: "Menu restored for everyone in your business.", variant: "success" });
        },
        onError: (err) => {
          // The code, never the server's message (B986): fixed copy, then re-read so the line is current.
          void qc.invalidateQueries({ queryKey: PREVIOUS_KEY });
          toast({
            title: navWriteErrorLine(err, "Couldn't undo the change. Try again."),
            variant: "error",
          });
        },
      },
    );
  };

  let line: string;
  if (query.isError) line = "Couldn't load the menu history";
  else if (query.isPending) line = "Checking the menu history…";
  else if (!layout) line = "Nothing to undo";
  else if (unsaved) line = "Save or discard your changes first.";
  else {
    const who = offer?.savedBy ? ` by ${offer.savedBy}` : "";
    const when = offer?.savedAt ? ` at ${formatDateTime(offer.savedAt)}` : "";
    line = `Restores the menu saved${who}${when}`;
  }

  return (
    <div className="flex flex-col items-start gap-1">
      <p id="undo-nav-hint" className="text-xs text-navy/60">
        {line}
      </p>
      <Button
        variant="secondary"
        onClick={undo}
        disabled={!layout || !undoOf || unsaved || update.isPending}
        loading={update.isPending}
        aria-describedby="undo-nav-hint"
      >
        Undo last change
      </Button>
    </div>
  );
}
