import { cn } from "@routeflow/ui/web";

/** The segmented preset control shared by the insights panel and the product Sales card. */
export function Segmented<T extends string | number>({
  options,
  value,
  onChange,
  label,
}: {
  options: readonly { value: T; label: string; aria: string }[];
  value: T;
  onChange: (v: T) => void;
  label: string;
}) {
  return (
    <div
      role="group"
      aria-label={label}
      className="flex items-center rounded-lg border border-surface-border bg-surface-raised p-0.5"
    >
      {options.map((o) => (
        <button
          key={String(o.value)}
          type="button"
          aria-label={o.aria}
          aria-pressed={value === o.value}
          onClick={() => onChange(o.value)}
          className={cn(
            "min-h-[32px] rounded-md px-2.5 py-1 text-[11px] font-medium transition-colors",
            value === o.value
              ? "bg-white text-brand-600 shadow-sm"
              : "text-navy/70 hover:text-navy",
          )}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}
