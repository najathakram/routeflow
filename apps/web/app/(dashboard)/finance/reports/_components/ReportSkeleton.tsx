/** The loading block the report screens share: three pulsing lines. */
export function ReportSkeleton() {
  return (
    <div className="space-y-2 p-4" aria-busy="true">
      {[0, 1, 2].map((i) => (
        <div key={i} className="h-5 animate-pulse rounded bg-surface-raised" />
      ))}
    </div>
  );
}
