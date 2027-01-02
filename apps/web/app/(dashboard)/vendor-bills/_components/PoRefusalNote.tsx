import type { PoBillRefusal } from "@/lib/po-bill-refusal";

/** The bill is more than its purchase order: the server's lines and advice. */
export function PoRefusalNote({ refusal }: { refusal: PoBillRefusal }) {
  return (
    <div
      role="alert"
      className="rounded-lg border border-danger/40 bg-danger/5 px-3 py-2.5 text-sm text-navy"
    >
      <p className="font-medium text-danger">
        This bill is more than {refusal.poNumber} authorised
      </p>
      <ul className="mt-1 list-disc space-y-0.5 pl-5 text-navy/80">
        {refusal.lines.map((l) => (
          <li key={l}>{l}</li>
        ))}
      </ul>
      <p className="mt-1.5 text-navy/70">{refusal.advice}</p>
    </div>
  );
}
