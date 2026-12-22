/** The report screens' shared "Failed to load report" block with a Retry button. */
export function ErrorState({ onRetry }: { onRetry: () => void }) {
  return (
    <div className="flex flex-col items-center gap-3 py-16 text-center">
      <p className="text-sm font-medium text-navy">Failed to load report</p>
      <p className="text-xs text-navy/70">Check your connection and try again.</p>
      <button
        onClick={onRetry}
        className="mt-1 rounded-lg border border-surface-border px-4 py-2 text-sm font-medium text-navy hover:bg-surface-raised"
      >
        Retry
      </button>
    </div>
  );
}
