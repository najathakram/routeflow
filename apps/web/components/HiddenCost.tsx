/** An amount the caller has no cost rights to read (`costVisible: false`): a dash with a spoken label, never $0.00. */
export function HiddenCost() {
  return (
    <span className="relative" title="Cost hidden">
      <span aria-hidden="true">—</span>
      <span className="sr-only">Cost hidden</span>
    </span>
  );
}
