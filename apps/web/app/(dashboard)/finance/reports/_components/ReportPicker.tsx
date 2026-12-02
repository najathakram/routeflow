"use client";

interface ReportPickerGroup {
  id: string;
  label: string;
  reports: { id: string; label: string }[];
}

/**
 * UXG-R10 C5 PR-5: below md, a native "Report" select replaces the 288 px rail. It picks through the page's
 * own `selectReport`, so the URL and the fleet rule do not change. Hidden from md up.
 */
export function ReportPicker({
  groups,
  value,
  onSelect,
}: {
  groups: ReportPickerGroup[];
  value: string;
  onSelect: (id: string) => void;
}) {
  return (
    <div
      data-testid="reports-picker"
      className="shrink-0 border-b border-surface-border bg-white px-4 py-3 md:hidden"
    >
      <label htmlFor="report-picker" className="mb-1 block text-xs font-medium text-navy/70">
        Report
      </label>
      <select
        id="report-picker"
        value={value}
        onChange={(e) => onSelect(e.target.value)}
        className="h-11 w-full rounded border border-surface-border bg-white px-3 text-sm text-navy"
      >
        {groups.map((group) => (
          <optgroup key={group.id} label={group.label}>
            {group.reports.map((report) => (
              <option key={report.id} value={report.id}>
                {report.label}
              </option>
            ))}
          </optgroup>
        ))}
      </select>
    </div>
  );
}
