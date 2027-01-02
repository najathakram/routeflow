"use client";

import * as React from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { lineNameKey as nameKey } from "@routeflow/pricing";
import type { BulkSetCategoryResult, UndoSetCategoryResult } from "@routeflow/types";
import { Button, Modal, useToast } from "@routeflow/ui/web";
import { CategoryCombobox } from "@/components/CategoryCombobox";
import { apiClient } from "@/lib/api-client";
import { useProductCategories as useLabels } from "@/lib/api/product-labels";
import { invalidateProductSet } from "@/lib/api/product-set";
import { promotionStatus, usePromotions } from "@/lib/api/promotions";
import { setCategoryCopy, undoCategoryCopy } from "@/lib/bulk-category";
import { outcomeUnknown } from "@/lib/credit-note-error-copy";
import { LONG_TOAST_MS as duration, genericToastCopy } from "@/lib/generic-toast-copy";
import { newClientId } from "@/lib/new-client-id";
import { WriteButton } from "@/lib/read-only-gate";
import { ownedErrorLine, ownedErrorToast } from "@/lib/read-only-refusal";
import { RESTRICT_MAX, RESTRICT_TOO_MANY, productsText } from "@/lib/rule-chooser";

const PATH = "/products/bulk-category";
const TAP = "max-sm:h-11";
/** A product of this page; none for one that "Select all matching" ticked on another. */
type Row = { category?: string | null; trackedSubcategoryId?: string | null } | undefined;
type Ticks = { selected: Set<string>; setSelected: (f: (now: Set<string>) => Set<string>) => void };
type Props = Ticks & { rows: ReadonlyMap<string, Row> };

/** W-4027: "Set category…" in the products bulk bar: one press for the ticked products, with one Undo. */
export function SetCategoryButton({ selected, rows, setSelected }: Props) {
  const { toast } = useToast();
  const qc = useQueryClient();
  const [open, setOpen] = React.useState(false);
  const [value, setValue] = React.useState("");
  // the same products and category keep their id, so sending them again after a lost answer changes nothing
  const press = React.useRef({ key: "", id: "" });
  const field = React.useId();
  const ids = Array.from(selected);
  const category = value.trim(); // the server picks the spelling when the name is there in other capitals
  const key = JSON.stringify([category, ids]);
  // true while the window shows the press that was sent; a failure at any other time is the app's message
  const shown = React.useRef(false);
  React.useEffect(() => {
    shown.current = open && press.current.key === key;
    return () => void (shown.current = false);
  });

  const refresh = () => {
    invalidateProductSet(qc);
    qc.invalidateQueries({ queryKey: ["product-categories"] });
  };

  // Plain calls: the toast outlives this button, which goes with the selection.
  const undo = async (pressId: string) => {
    try {
      const { data } = await apiClient.post<UndoSetCategoryResult>(`${PATH}/undo`, { pressId });
      refresh();
      toast({ ...undoCategoryCopy(data), duration });
    } catch (err) {
      const action = { label: "Try again", onClick: () => undo(pressId) };
      const copy = { title: "Couldn't undo", description: genericToastCopy(err) };
      ownedErrorToast(toast, err, () => ({ ...copy, variant: "error", duration, action }));
    }
  };

  const save = useMutation({
    mutationFn: (sent: { pressId: string; ids: string[]; category: string }) =>
      apiClient.post<BulkSetCategoryResult>(PATH, sent).then((r) => r.data),
    onSuccess: (data, { pressId, ids: done }) => {
      if (shown.current) setOpen(false);
      press.current.key = "";
      refresh();
      const variant = data.changed ? "success" : "info";
      const action = data.changed ? { label: "Undo", onClick: () => undo(pressId) } : undefined;
      toast({ ...setCategoryCopy(data), variant, duration, action });
      setSelected((now) => new Set([...now].filter((id) => !done.includes(id))));
    },
    meta: { localErrorToast: () => shown.current },
  });
  const unsure =
    "We couldn't confirm that it was saved. Press Set category again: nothing is set twice.";
  const err = press.current.key === key ? save.error : null;
  const error =
    err && ownedErrorLine(err, () => (outcomeUnknown(err) ? unsure : genericToastCopy(err)));
  const ready = !!category && ids.length <= RESTRICT_MAX && !save.isPending;
  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!ready) return;
    if (press.current.key !== key) press.current = { key, id: newClientId() };
    shown.current = true;
    save.mutate({ pressId: press.current.id, ids, category });
  };

  return (
    <>
      <WriteButton variant="secondary" className={TAP} onClick={() => setOpen(true)}>
        Set category…
      </WriteButton>
      <Modal
        open={open}
        onClose={() => setOpen(false)}
        title="Set category"
        description={`${productsText(ids.length)} selected`}
        closeClassName="max-sm:min-h-11 max-sm:min-w-11"
        footer={
          <>
            <Button variant="secondary" className={TAP} onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button
              form={`${field}f`}
              type="submit"
              className={TAP}
              disabled={!ready}
              loading={save.isPending}
            >
              Set category
            </Button>
          </>
        }
      >
        <form id={`${field}f`} onSubmit={submit} className="space-y-3 text-sm text-navy">
          <label htmlFor={field} className="block font-medium">
            Category
          </label>
          <CategoryCombobox exact id={field} value={value} onChange={setValue} className={TAP} />
          {ids.length > RESTRICT_MAX && <p className="text-danger">{RESTRICT_TOO_MANY}</p>}
          <Consequences category={category} picked={ids.map((id) => rows.get(id))} />
          {error && (
            <p role="alert" className="text-danger">
              {error}
            </p>
          )}
        </form>
      </Modal>
    </>
  );
}

/** What else the press changes, said before it and only when it is so. A product this page doesn't hold may be any. */
function Consequences({ category, picked }: { category: string; picked: Row[] }) {
  const { data: promotions = [], isError } = usePromotions(); // not everyone may read the deals
  const { data: labels = [] } = useLabels();
  if (!category) return null; // read as the window opens, so a quick Enter meets them
  const key = nameKey(category); // as the server matches a category to a label, and to the other spellings of it
  const free = picked.filter((r) => !r?.trackedSubcategoryId);
  // a deal matches to the letter: one on this name may be joined by any other spelling, one on another name is left
  const meets = (d: (typeof promotions)[number]) =>
    free.some((r) => !r || (r.category === d.category) !== (nameKey(d.category ?? "") === key));
  const moving = promotions.filter((d) => d.scope === "CATEGORY" && meets(d));
  const dealMoves = moving.some((d) => promotionStatus(d) === "ACTIVE");
  const coming = moving.filter((d) => promotionStatus(d) === "SCHEDULED");
  const [next] = coming.sort((a, b) => a.startsAt.localeCompare(b.startsAt));
  const day = { month: "short", day: "numeric" } as const; // in this person's zone, as on the promotions page
  const relabelled = free.some((r) => !r || nameKey(r.category ?? "") !== key);
  const label = labels.find((l) => relabelled && !l.archivedAt && nameKey(l.name) === key);
  const rules = label?.activeRestrictionCount ?? 0;
  const use = rules === 1 ? "rule uses" : "rules use";
  return (
    <>
      {free.length > 0 && (isError || dealMoves) && (
        <p>Running category deals follow the category.</p>
      )}
      {next && (
        <p>{`A deal on “${next.category}” starts ${new Date(next.startsAt).toLocaleDateString("en-US", day)}. Products in that category get it.`}</p>
      )}
      {label && <p>{`The label “${label.name}” is added too.`}</p>}
      {rules > 0 && <p>{`${rules} selling ${use} this label and will cover these products.`}</p>}
    </>
  );
}
