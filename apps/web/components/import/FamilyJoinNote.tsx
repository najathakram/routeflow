import * as React from "react";
import type { FamilyJoinDto } from "@routeflow/types";
import { Button } from "@routeflow/ui/web";
import { useFamilyJoin, whyAlone } from "@/lib/api/family-join";

const products = (n: number, one: string, many: string) =>
  `${n} ${n === 1 ? `product ${one}` : `products ${many}`}`;

/** W-3743: the one note after an import: which new products joined a family by themselves, and which wait for a person. */
export function FamilyJoinNote({ result }: { result: FamilyJoinDto }) {
  const { linkId, joined, unsure } = result;
  const { undo, add } = useFamilyJoin();
  const [busy, setBusy] = React.useState(false);
  const [isUndone, setUndone] = React.useState(false);
  const [chosen, setChosen] = React.useState<Record<string, string>>({}); // product id -> its family now
  const status = React.useRef<HTMLParagraphElement>(null);
  const press = async (action: () => Promise<boolean>, done: () => void) => {
    if (busy) return;
    setBusy(true);
    if (await action()) {
      done();
      status.current?.focus(); // the pressed button is gone
    }
    setBusy(false);
  };
  const waiting = unsure.filter((p) => !chosen[p.id]).length;
  const text = [
    joined.length > 0 &&
      (isUndone
        ? "Undone. The products stay."
        : `${products(joined.length, "joined its family", "joined their families")}.`),
    waiting > 0 && `${products(waiting, "is on its own", "are on their own")}: choose a family.`,
  ];
  return (
    <div className="rounded-lg border border-surface-border bg-white px-3 py-2 text-sm text-navy">
      <p ref={status} role="status" tabIndex={-1}>
        {text.filter(Boolean).join(" ") || "All products are in a family."}
      </p>
      {joined.length > 0 && !isUndone && (
        <Button
          variant="secondary"
          size="sm"
          className="mt-2 aria-disabled:opacity-50"
          aria-disabled={busy}
          onClick={() =>
            void press(
              () => undo(linkId),
              () => setUndone(true),
            )
          }
        >
          Undo
        </Button>
      )}
      <details>
        <summary className="cursor-pointer py-3 font-medium">Show</summary>
        <ul className="max-h-80 space-y-2 overflow-y-auto break-words text-xs">
          {unsure.map((p) => (
            <li key={p.id}>
              {p.name}: {chosen[p.id] ? `added to ${chosen[p.id]}.` : whyAlone(p)}
              {!chosen[p.id] && (
                <span className="mt-1 flex flex-wrap gap-2">
                  {p.families.map((f) => (
                    <Button
                      key={f.id}
                      variant="secondary"
                      size="sm"
                      className="h-auto min-h-11 max-w-full whitespace-normal aria-disabled:opacity-50"
                      aria-disabled={busy}
                      onClick={() =>
                        void press(
                          () => add(p, f),
                          () => setChosen((now) => ({ ...now, [p.id]: f.name })),
                        )
                      }
                    >
                      Add to {f.name}
                    </Button>
                  ))}
                </span>
              )}
            </li>
          ))}
          {!isUndone && joined.map((p) => <li key={p.id}>{`${p.name}: in ${p.family.name}`}</li>)}
        </ul>
      </details>
    </div>
  );
}
