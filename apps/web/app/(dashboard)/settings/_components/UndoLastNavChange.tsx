"use client";

import { Button, useToast } from "@routeflow/ui/web";
import { useQueryClient } from "@tanstack/react-query";
import { usePreviousNavLayout, useUpdateNavLayout } from "@/lib/api/nav-layout";

/**
 * IF-7a 7a-2: "Undo last change" on Settings > Sidebar. Puts the menu back the way it was before the latest save, which
 * the server reads from the audit trail. It is never applied on its own: one click saves that layout through the same
 * PATCH /settings/nav-layout as Save (the server checks it again). Disabled when there is nothing to go back to, or
 * (`disabled`) while the editor holds unsaved changes or a save is running.
 */
export function UndoLastNavChange({ disabled = false }: { disabled?: boolean }) {
  const previous = usePreviousNavLayout();
  const update = useUpdateNavLayout();
  const qc = useQueryClient();
  const { toast } = useToast();
  const layout = previous.data ?? null;

  const undo = () => {
    if (!layout) return;
    update.mutate(layout, {
      onSuccess: () => {
        void qc.invalidateQueries({ queryKey: ["settings", "nav-layout", "previous"] });
        toast({ title: "Sidebar change undone.", variant: "success" });
      },
      // One fixed line; never the server's own message (B986)
      onError: () => toast({ title: "Couldn't undo the change. Try again.", variant: "error" }),
    });
  };

  return (
    <Button
      variant="secondary"
      onClick={undo}
      disabled={!layout || disabled || update.isPending}
      loading={update.isPending}
      title={layout ? undefined : "There is no earlier layout to go back to."}
    >
      Undo last change
    </Button>
  );
}
