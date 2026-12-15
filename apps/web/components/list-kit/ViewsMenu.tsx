"use client";

import * as React from "react";
import { Bookmark, Trash2 } from "lucide-react";
import { Button, FloatingPanel, useToast } from "@routeflow/ui/web";
import {
  LIST_VIEW_DEFAULT_NAME,
  LIST_VIEW_MAX,
  LIST_VIEW_NAME_MAX,
  type ListView,
} from "@routeflow/types";
import type { ListKit } from "./useListKit";

// Saved views (W-1993): Default, the person's saved views, and a box that saves what is on screen.
// Shown at every width: a view carries search and filters, which a phone has too.

export type ViewsMenuProps = Pick<
  ListKit,
  "views" | "saveView" | "applyView" | "deleteView" | "restoreView" | "saveError" | "clearSaveError"
>;

const UNDO_MS = 8000;
const FULL = `A list keeps up to ${LIST_VIEW_MAX} saved views, and fewer if they are very large. Delete one and try again.`;
const NAME_ERRORS = {
  empty: "Type a name for the view.",
  "too-long": `Use ${LIST_VIEW_NAME_MAX} characters or fewer.`,
  reserved: `"${LIST_VIEW_DEFAULT_NAME}" is the built-in view. Choose another name.`,
  duplicate: "A view with that name already exists.",
  full: FULL,
};
const FAILED = "Your last change to columns and views wasn't saved. Try again.";
const COLUMNS_FULL =
  "That change didn't fit in what a list can remember, so it wasn't kept. Delete a saved view and try again.";

export function ViewsMenu(kit: ViewsMenuProps) {
  const { views, saveError, clearSaveError } = kit;
  const { toast } = useToast();
  const [open, setOpen] = React.useState(false);
  const [opener, setOpener] = React.useState<HTMLButtonElement | null>(null);
  const latest = React.useRef(kit);
  latest.current = kit;
  const [name, setName] = React.useState("");
  // The one line under the box: why a save was refused, or that it worked.
  const [note, setNote] = React.useState<{ error?: string; saved?: string }>({});

  // A refused or oversized write says so once, panel open or not. A "full" from Save view is shown
  // inline and cleared in the same handler, so it never reaches this effect.
  React.useEffect(() => {
    if (!saveError) return;
    toast({
      title: saveError === "failed" ? FAILED : COLUMNS_FULL,
      variant: "error",
    });
    clearSaveError();
  }, [saveError, clearSaveError, toast]);

  function save(event: React.FormEvent) {
    event.preventDefault();
    const result = kit.saveView(name);
    if (!result.ok) {
      setNote({ error: NAME_ERRORS[result.error] });
      if (result.error === "full") clearSaveError();
      return;
    }
    setNote({ saved: `View "${result.view.name}" saved.` });
    setName("");
  }

  function remove(view: ListView) {
    const removed = kit.deleteView(view.id);
    if (!removed) return;
    // The panel is modal (focus trapped, page inert), so its Undo toast could not be pressed while it
    // is open: close it. Focus goes back to the Views button, never to the body.
    setOpen(false);
    toast({
      title: `View "${view.name}" deleted`,
      duration: UNDO_MS,
      action: {
        label: "Undo",
        onClick: () => {
          const result = latest.current.restoreView(removed);
          if (result.ok) return;
          if (result.error === "full") {
            latest.current.clearSaveError();
            toast({
              title: `"${view.name}" can't come back: a list keeps up to ${LIST_VIEW_MAX} saved views, and fewer if they are very large.`,
              variant: "error",
            });
          } else if (!latest.current.views.some((x) => x.id === view.id)) {
            toast({
              title: `"${view.name}" can't come back: another view now has that name.`,
              variant: "error",
            });
          }
        },
      },
    });
  }

  return (
    <div className="inline-flex" data-list-kit-views>
      <Button
        ref={setOpener}
        variant="secondary"
        size="sm"
        leftIcon={<Bookmark className="h-4 w-4" />}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen(true)}
      >
        Views
      </Button>
      <FloatingPanel
        open={open}
        onOpenChange={setOpen}
        anchor={opener}
        origin={opener}
        title="Views"
        description="Save the columns, search and filters on screen as a view. Your views are kept for you only."
        footer={null}
      >
        <ul className="space-y-1">
          <li>
            <button
              type="button"
              className="w-full rounded-md px-2 py-1.5 text-left text-sm text-navy hover:bg-surface-raised"
              onClick={() => {
                kit.applyView(null);
                setOpen(false);
              }}
            >
              {LIST_VIEW_DEFAULT_NAME}
            </button>
          </li>
          {views.map((view) => (
            <li key={view.id} className="flex items-center gap-1">
              <button
                type="button"
                className="min-w-0 flex-1 truncate rounded-md px-2 py-1.5 text-left text-sm text-navy hover:bg-surface-raised"
                onClick={() => {
                  kit.applyView(view);
                  setOpen(false);
                }}
              >
                {view.name}
              </button>
              <button
                type="button"
                aria-label={`Delete view ${view.name}`}
                className="rounded p-1.5 text-navy/70 hover:text-danger"
                onClick={() => remove(view)}
              >
                <Trash2 className="h-4 w-4" />
              </button>
            </li>
          ))}
        </ul>
        <form onSubmit={save} className="mt-3 space-y-1.5 border-t border-surface-border pt-3">
          <label htmlFor="views-menu-name" className="block text-xs font-medium text-navy">
            View name
          </label>
          <div className="flex items-center gap-2">
            <input
              id="views-menu-name"
              value={name}
              aria-invalid={note.error ? true : undefined}
              onChange={(e) => {
                setName(e.target.value);
                setNote({});
              }}
              className="h-8 min-w-0 flex-1 rounded-lg border border-surface-border bg-white px-2 text-xs text-navy focus:border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500"
            />
            <Button type="submit" size="sm">
              Save view
            </Button>
          </div>
          {note.error && (
            <p role="alert" className="text-xs text-danger">
              {note.error}
            </p>
          )}
          {note.saved && (
            <p role="status" className="text-xs text-navy/70">
              {note.saved}
            </p>
          )}
        </form>
      </FloatingPanel>
    </div>
  );
}
