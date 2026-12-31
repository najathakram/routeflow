import * as React from "react";
import { cn } from "@routeflow/ui/web";
import { revealOpenedList, useListboxNav } from "@/lib/use-listbox-nav";
import { WriteButton } from "@/lib/read-only-gate";
import { HeldCustomerRow } from "@/components/customers/HeldCustomerRow";
import { sellableHiddenText, type HeldMatches } from "@/lib/api/sellable-customers";
import { addNewCustomerLabel, noCustomersText } from "@/lib/customer-search-copy";

interface PickerCustomer {
  id: string;
  businessName: string;
  contactName?: string | null;
}

interface Props<C extends PickerCustomer> {
  value: string;
  onValueChange: (v: string) => void;
  results: C[];
  /** The debounced search is non-empty, so "No customers found." is a real answer. */
  searched: boolean;
  /** W-1918: the search matched only inactive or suspended customers: ONE row names them; the Add is hidden only when the typed term is exactly that business name. */
  held?: HeldMatches | null;
  /** W-1954 A4: inactive customers that match the search but are not listed (the list is not empty): one hint line says so. */
  hiddenCount?: number;
  /** Escape closes the list but keeps the text (K3). */
  listOpen: boolean;
  onListOpenChange: (open: boolean) => void;
  onPick: (c: C) => void;
  /** W-1041: offers `Add "<typed>" as a new customer` when the search found nobody. */
  onCreateNew?: (name: string) => void;
  error?: string;
  inputRef: React.Ref<HTMLInputElement>;
  /** W-2975: the list pushes the content below it down, for a window that scrolls its body (it would clip a hanging list). */
  listInFlow?: boolean;
}

/**
 * The Create Order customer search: type, ArrowUp/Down to highlight, Enter or click or Space (a
 * focused row) to pick, Escape to close the list. The rows are `button[role=option]` — the form's
 * Enter guard exempts exactly those so Tab-to-row + Enter picks.
 */
export function CustomerSearchPicker<C extends PickerCustomer>({
  value,
  onValueChange,
  results,
  searched,
  held,
  hiddenCount,
  listOpen,
  onListOpenChange,
  onPick,
  onCreateNew,
  error,
  inputRef,
  listInFlow = false,
}: Props<C>) {
  const show = listOpen && !!value && (results.length > 0 || searched);
  const nav = useListboxNav({
    items: results,
    open: show,
    onPick,
    onClose: () => onListOpenChange(false),
    resetKey: value,
    // r5 N03: exactly one match is already active, so Enter picks it; with several, Enter never chooses for you.
    initial: results.length === 1 ? 0 : -1,
    idPrefix: "customer-search",
  });
  return (
    <div className="relative">
      <input
        ref={inputRef}
        type="search"
        placeholder="Search by business name…"
        aria-label="Search customers"
        value={value}
        onChange={(e) => {
          onValueChange(e.target.value);
          onListOpenChange(true);
        }}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown" && !show && value) onListOpenChange(true);
          nav.onKeyDown(e);
        }}
        {...nav.inputProps}
        className={cn(
          "h-10 w-full rounded border bg-white px-3 text-sm text-navy placeholder:text-navy/70 focus:outline-none focus:ring-2 focus:ring-brand-500",
          error
            ? "border-danger focus:border-transparent"
            : "border-surface-border focus:border-transparent",
        )}
      />
      {error && <p className="mt-1 text-xs text-danger">{error}</p>}
      {show && (
        <ul
          ref={listInFlow ? revealOpenedList : undefined}
          id={nav.listId}
          role="listbox"
          aria-label="Customers"
          className={cn(
            !listInFlow && "absolute left-0 right-0 top-full z-10",
            "mt-1 overflow-hidden rounded-lg border border-surface-border bg-white shadow-dropdown",
          )}
        >
          {searched && held && (results.length === 0 || held.exactName) && (
            <li role="presentation">
              <HeldCustomerRow held={held} />
            </li>
          )}
          {results.length === 0 && searched && !held && (
            <li role="status" className="px-3 py-2 text-sm text-navy/70">
              {noCustomersText(value)}
            </li>
          )}
          {results.length === 0 && searched && !held?.exactName && onCreateNew && (
            <li role="presentation" className="px-3 pb-2">
              <WriteButton
                type="button"
                variant="secondary"
                className="min-h-[44px] w-full"
                title={addNewCustomerLabel(value).title}
                onClick={() => onCreateNew(value.trim())}
              >
                {addNewCustomerLabel(value).label}
              </WriteButton>
            </li>
          )}
          {results.map((c, i) => (
            <li key={c.id} role="presentation">
              <button
                type="button"
                role="option"
                id={nav.optionId(i)}
                aria-selected={i === nav.highlight}
                onClick={() => onPick(c)}
                onMouseEnter={() => nav.setHighlight(i)}
                className={cn(
                  "flex w-full items-center gap-2 px-3 py-2.5 text-left text-sm text-navy hover:bg-surface-raised",
                  i === nav.highlight && "bg-surface-raised",
                )}
              >
                <span className="font-medium">{c.businessName}</span>
                {c.contactName && <span className="text-xs text-navy/70">{c.contactName}</span>}
              </button>
            </li>
          ))}
          {results.length > 0 && sellableHiddenText(hiddenCount ?? 0) && (
            <li
              role="status"
              data-testid="hidden-customers-hint"
              className="break-words border-t border-surface-border px-3 py-2 text-xs text-navy/70"
            >
              {sellableHiddenText(hiddenCount ?? 0)}
            </li>
          )}
        </ul>
      )}
    </div>
  );
}
