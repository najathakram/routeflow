import * as React from "react";
import { Search } from "lucide-react";

/** Find in Setup: a field on top of the section list. Escape and Clear empty it and keep focus in it; Ctrl K focuses it. */
export const Find = React.forwardRef<
  HTMLInputElement,
  { value: string; onChange: (v: string) => void; onCancel: () => void; onEnter?: () => void }
>(function Find({ value, onChange, onCancel, onEnter }, ref) {
  return (
    <div className="su-find">
      <Search className="su-ic" aria-hidden />
      <input
        ref={ref}
        type="search"
        role="searchbox"
        aria-label="Find in Setup"
        placeholder="Find in Setup"
        autoComplete="off"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && value.trim() && onEnter) {
            e.preventDefault();
            onEnter();
          }
          if (e.key === "Escape" && value) {
            e.preventDefault();
            onChange("");
          }
        }}
      />
      {value ? (
        <button type="button" className="su-cancel" onClick={onCancel}>
          Cancel
        </button>
      ) : null}
    </div>
  );
});
