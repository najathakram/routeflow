"use client";

import * as React from "react";
import { cn } from "@routeflow/ui/web";
import { WriteButton } from "@/lib/read-only-gate";
import { HeldCustomerRow } from "@/components/customers/HeldCustomerRow";
import type { HeldMatches } from "@/lib/api/sellable-customers";
import { addNewCustomerLabel, noCustomersText } from "@/lib/customer-search-copy";

/** CQ-11: the customer search came back empty (a typed search with no match), instead of a blank dropdown. */
export const COUNTER_NO_CUSTOMERS_COPY = "No customers found";

/** The slice of a customer row the picker shows and hands back (the screen keeps the whole row). */
export interface CustomerMatch {
  id: string;
  businessName: string;
}

/**
 * R7b 1.2 (c): the WAI-ARIA combobox/listbox pattern for the search field. The field keeps DOM focus; ArrowDown/ArrowUp move
 * `aria-activedescendant` over the matches, Enter picks the active one (with none active, Enter is left to the field), and
 * Escape closes the list until the search text changes. Spread `inputProps` on the field and pass `listboxProps` to the list.
 */
export function useCustomerListbox<C extends CustomerMatch>(
  matches: readonly C[],
  search: string,
  onPick: (customer: C) => void,
) {
  const baseId = React.useId();
  const [active, setActive] = React.useState(-1);
  const [closed, setClosed] = React.useState(false);
  // a new search (or a new answer) starts over
  const matchKey = matches.map((c) => c.id).join("|");
  React.useEffect(() => {
    setActive(-1);
    setClosed(false);
  }, [search, matchKey]);
  const open = matches.length > 0 && !closed;
  const optionId = (i: number) => `${baseId}-opt-${i}`;
  const inputProps = {
    role: "combobox" as const,
    "aria-autocomplete": "list" as const,
    "aria-expanded": open,
    "aria-controls": open ? `${baseId}-list` : undefined,
    "aria-describedby": open ? `${baseId}-keys` : undefined,
    "aria-activedescendant": open && active >= 0 ? optionId(active) : undefined,
    onKeyDown: (e: React.KeyboardEvent<HTMLInputElement>) => {
      if (matches.length === 0) return;
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setClosed(false);
        setActive((i) => (i + 1) % matches.length);
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        setClosed(false);
        setActive((i) => (i <= 0 ? matches.length - 1 : i - 1));
      } else if (e.key === "Enter" && open && matches[active >= 0 ? active : 0]) {
        // B1469: the hint says "Enter to pick", so Enter with nothing highlighted picks the first row. (Customer search only:
        // items are scanned in their own field, so a scanner's Enter never lands here.)
        e.preventDefault();
        onPick(matches[active >= 0 ? active : 0]);
      } else if (e.key === "Escape" && open) {
        e.preventDefault();
        setClosed(true);
        setActive(-1);
      }
    },
  };
  return {
    inputProps,
    listbox: { id: `${baseId}-list`, keysId: `${baseId}-keys`, open, active, optionId },
  };
}

export type CustomerListbox = ReturnType<typeof useCustomerListbox>["listbox"];

/**
 * Whether the no-match row (and its `Add "<typed>" as a new customer`) is drawn: a typed search that answered with nothing.
 * ONE value: the screen also reads it to leave "New customer" out while that Add shows (SA-1066 F6), so they never differ.
 */
export const noMatchAddShows = (matchCount: number, search: string, answered: boolean) =>
  matchCount === 0 && search.trim() !== "" && answered;

/**
 * The counter's customer search results: up to six names to pick from, or, once a typed search has answered with nothing, a
 * plain "No customers found" (CQ-11) instead of an empty dropdown. Nothing shows before the first answer or for a blank search.
 */
export function CounterCustomerMatches<C extends CustomerMatch>({
  search,
  matches,
  answered,
  held,
  disabled,
  onPick,
  listbox,
  onCreateNew,
}: {
  /** the text in the search field */
  search: string;
  matches: readonly C[];
  /** the search for `search` has an answer (not loading, not failed) */
  answered: boolean;
  /** W-1918: the search matched only inactive or suspended customers: ONE row names them; the Add is hidden only when the typed term is exactly that business name. */
  held?: HeldMatches | null;
  disabled: boolean;
  onPick: (customer: C) => void;
  /** keyboard state from `useCustomerListbox`; without it the list is click-only */
  listbox?: CustomerListbox;
  /** W-1041: offers `Add "<typed>" as a new customer` under "No customers found"; without it the line stands alone. The
   *  button is passed so the window can hand focus back to it (F21): a click does not focus a button in Safari. */
  onCreateNew?: (name: string, opener: HTMLElement) => void;
}) {
  if (matches.length > 0) {
    if (listbox && !listbox.open) return null;
    return (
      <>
        {held?.exactName ? (
          <div data-testid="counter-customer-held" className="rounded border">
            <HeldCustomerRow held={held} />
          </div>
        ) : null}
        <ul
          className="rounded border text-sm"
          role={listbox ? "listbox" : undefined}
          id={listbox?.id}
          aria-label={listbox ? "Matching customers" : undefined}
        >
          {matches.map((c, i) => (
            <li
              key={c.id}
              role={listbox ? "option" : undefined}
              id={listbox?.optionId(i)}
              aria-selected={listbox ? listbox.active === i : undefined}
              aria-disabled={disabled || undefined}
              className={cn(
                "min-h-[44px] w-full px-3 py-2 text-left",
                disabled ? "opacity-40" : "cursor-pointer hover:bg-gray-50",
                listbox?.active === i && "bg-gray-100",
              )}
              onClick={() => {
                if (!disabled) onPick(c);
              }}
            >
              {c.businessName}
            </li>
          ))}
        </ul>
        {listbox && !disabled ? (
          // arrow keys exist on a keyboard only: phones and tablets never see the line
          <p
            id={listbox.keysId}
            className="hidden text-xs text-navy/70 lg:block"
            data-testid="counter-customer-keys"
          >
            <span aria-hidden="true">↑↓ to choose · Enter to pick</span>
            <span className="sr-only">Up and down arrows to choose, Enter to pick</span>
          </p>
        ) : null}
      </>
    );
  }
  if (noMatchAddShows(matches.length, search, answered)) {
    return (
      <>
        {held ? (
          <div data-testid="counter-customer-none" className="rounded border">
            <HeldCustomerRow held={held} />
          </div>
        ) : (
          <p role="status" className="text-sm text-navy/70" data-testid="counter-customer-none">
            {noCustomersText(search, COUNTER_NO_CUSTOMERS_COPY)}
          </p>
        )}
        {onCreateNew && !held?.exactName ? (
          <WriteButton
            type="button"
            variant="secondary"
            className="min-h-[44px] w-full sm:w-auto"
            disabled={disabled}
            title={addNewCustomerLabel(search).title}
            onClick={(e) => onCreateNew(search.trim(), e.currentTarget)}
          >
            {addNewCustomerLabel(search).label}
          </WriteButton>
        ) : null}
      </>
    );
  }
  return null;
}
