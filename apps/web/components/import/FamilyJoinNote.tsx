import * as React from "react";
import type { FamilyJoinDto } from "@routeflow/types";
import { Button } from "@routeflow/ui/web";
import { familiesFor, useFamilyJoin, whyAlone } from "@/lib/api/family-join";
import { useFamilyLinks } from "@/lib/api/product-family-links";

const products = (n: number, one: string, many: string) =>
  `${n} ${n === 1 ? `product ${one}` : `products ${many}`}`;

/** W-3743: the one note after an import: which new products joined a family by themselves, and which wait for a person. */
export function FamilyJoinNote({ result }: { result: FamilyJoinDto }) {
  const { linkId, joined, unsure } = result;
  const { add } = useFamilyJoin();
  const { undo, running, outcome } = useFamilyLinks(false);
  const [busy, setBusy] = React.useState(false);
  const [isUndone, setUndone] = React.useState(false);
  const [chosen, setChosen] = React.useState<Record<string, string>>({}); // product id -> its family now
  const status = React.useRef<HTMLParagraphElement>(null);
  const press = async (action: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    await action();
    setBusy(false);
  };
  const changed = `${isUndone}${Object.keys(chosen)}`;
  React.useEffect(() => {
    if (changed !== "false") status.current?.focus(); // the pressed button is gone
  }, [changed]);
  const stayed = outcome?.left.length ?? 0;
  const taken = unsure.filter((p) => !familiesFor(p).length).length;
  const waiting = unsure.filter((p) => !chosen[p.id]).length - taken;
  const text = [
    joined.length > 0 &&
      (outcome
        ? `${outcome.text} ${stayed ? `${products(stayed, "stayed in its family", "stayed in their families")}.` : ""}`.trim()
        : `${products(joined.length, "joined its family", "joined their families")}.`),
    waiting > 0 &&
      (outcome
        ? `${waiting} more ${waiting === 1 ? "product needs" : "products need"} a family: choose one below.`
        : `${products(waiting, "is on its own", "are on their own")}: choose a family.`),
    taken > 0 &&
      `${products(taken, "has a name that its family", "have names that their families")} already ${taken === 1 ? "has" : "have"}.`,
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
          className="mt-2 min-h-11 aria-disabled:opacity-50"
          aria-disabled={busy}
          onClick={() =>
            void press(async () => setUndone(await undo({ linkId, products: joined.length })))
          }
        >
          {running?.text ?? "Undo"}
        </Button>
      )}
      <details open={unsure.length > 0 || stayed > 0}>
        <summary className="cursor-pointer py-3 font-medium">Show</summary>
        <ul className="max-h-80 space-y-2 overflow-y-auto break-words text-xs">
          {unsure.map((p) => (
            <li key={p.id}>
              {p.name}: {chosen[p.id] ? `added to ${chosen[p.id]}.` : whyAlone(p)}
              {!chosen[p.id] && familiesFor(p).length > 0 && (
                <span className="mt-1 flex flex-wrap gap-2">
                  {familiesFor(p).map((f) => (
                    <Button
                      key={f.id}
                      variant="secondary"
                      size="sm"
                      className="h-auto min-h-11 max-w-full whitespace-normal aria-disabled:opacity-50"
                      aria-disabled={busy}
                      onClick={() =>
                        void press(() =>
                          add(p, f, (name = "") => setChosen((now) => ({ ...now, [p.id]: name }))),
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
          {(outcome?.left ?? []).map((p) => (
            <li key={p.name}>{`${p.name}: ${p.reason}`}</li>
          ))}
          {!outcome && joined.map((p) => <li key={p.id}>{`${p.name}: in ${p.family.name}`}</li>)}
        </ul>
      </details>
    </div>
  );
}
