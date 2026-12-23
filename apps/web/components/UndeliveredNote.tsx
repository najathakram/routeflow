/**
 * W-2853: what became of the goods a stop left undelivered: back in stock, or already billed and waiting for a return.
 * `text` says a count in the line's own words; the counts are in the line's own unit.
 */
export function UndeliveredNote({
  released,
  billed,
  text,
}: {
  released: number;
  billed: number;
  text: (qty: number) => string;
}) {
  return (
    <>
      {released > 0 && <p className="text-xs text-navy/70">{text(released)} back in stock.</p>}
      {billed > 0 && (
        <p className="text-xs text-navy/70">
          {text(billed)} not delivered, already billed. Record a return to credit them.
        </p>
      )}
    </>
  );
}
