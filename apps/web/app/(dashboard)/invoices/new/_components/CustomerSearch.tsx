"use client";

import * as React from "react";
import { flushSync } from "react-dom";
import { Search, Trash2 } from "lucide-react";
import { cn } from "@routeflow/ui/web";
import { type Customer } from "@/lib/api/customers";
import { useSellableCustomers } from "@/lib/api/sellable-customers";
import { HeldCustomerRow } from "@/components/customers/HeldCustomerRow";
import { addNewCustomerLabel, noCustomersText } from "@/lib/customer-search-copy";
import { useDeniedGroups } from "@/lib/api/my-permissions";
import { useAuth } from "@/lib/auth-context";
import { useStaffAccess } from "@/lib/staff-access";
import { seesStaffControls } from "@/lib/default-unit-line";
import { WriteButton } from "@/lib/read-only-gate";
import { useNewCustomerDoor } from "../../../orders/_components/useNewCustomerDoor";
import { useListboxNav } from "@/lib/use-listbox-nav";

// The New sale / New invoice customer search (moved out of page.tsx unchanged, W-1870 PR-0 prefactor).

/** Offered to who may create a customer: the rule `HeldCustomerRow` uses for Activate. */
function AddCustomer({
  name,
  onAdd,
}: {
  name: string;
  onAdd: (name: string, opener: HTMLElement) => void;
}) {
  const { user } = useAuth();
  const denied = useDeniedGroups();
  const { limited } = useStaffAccess(); // W-3531: it holds no group, and adds customers
  if ((!limited && denied.includes("CUSTOMERS")) || !seesStaffControls(user?.role)) return null;
  return (
    <div className="px-3 pb-2">
      <WriteButton
        type="button"
        variant="secondary"
        className="h-auto min-h-[44px] w-full whitespace-normal break-words py-2"
        title={addNewCustomerLabel(name).title}
        onClick={(e) => onAdd(name, e.currentTarget)}
      >
        {addNewCustomerLabel(name).label}
      </WriteButton>
    </div>
  );
}

export function CustomerSearch({
  value,
  onSelect,
  error,
  scope,
}: {
  value: Customer | null;
  onSelect: (c: Customer | null) => void;
  error?: string;
  /** "all": list every customer, for a flow that starts no sale (billing an existing delivered order). */
  scope?: "all";
}) {
  const [query, setQuery] = React.useState("");
  const [debouncedQuery, setDebouncedQuery] = React.useState("");
  const [open, setOpen] = React.useState(false);
  const ref = React.useRef<HTMLDivElement>(null);

  React.useEffect(() => {
    const t = setTimeout(() => setDebouncedQuery(query), 150);
    return () => clearTimeout(t);
  }, [query]);

  const { data, heldMatches, pending } = useSellableCustomers(
    { search: debouncedQuery || undefined },
    { scope, withSuspended: true },
  );
  const customers: Customer[] = data?.data ?? [];

  const pick = (c: Customer) => {
    onSelect(c);
    setOpen(false);
    setQuery("");
  };

  // W-2586: New order's own add-customer window. An invoice needs no address. No dialog surrounds this search, so a
  // dismissed window hands focus back itself. A save picks synchronously: the window must be gone before the page's
  // next-frame move to the first line, which gives way to anything still holding focus.
  const inputRef = React.useRef<HTMLInputElement>(null);
  const door = useNewCustomerDoor<Customer>(
    (c) => flushSync(() => pick(c)),
    false,
    () => inputRef.current,
  );
  const doorOpen = React.useRef(false);
  doorOpen.current = door.modal !== null;
  const typed = query.trim();
  const offerAdd =
    scope !== "all" &&
    typed !== "" &&
    query === debouncedQuery &&
    data !== undefined &&
    !pending &&
    !heldMatches?.exactName;

  // ArrowDown / ArrowUp move the highlight, Enter picks it, Escape closes (W-1870 V7; the shared hook).
  const nav = useListboxNav({
    items: customers,
    open,
    onPick: pick,
    onClose: () => setOpen(false),
    resetKey: query,
    idPrefix: "invoice-customer",
  });

  // Close on outside click
  React.useEffect(() => {
    function handle(e: MouseEvent) {
      // A click in the add window is not a click away: a cancel returns to the list and its button.
      if (!doorOpen.current && ref.current && !ref.current.contains(e.target as Node)) {
        setOpen(false);
      }
    }
    document.addEventListener("mousedown", handle);
    return () => document.removeEventListener("mousedown", handle);
  }, []);

  if (value) {
    return (
      <div
        className={cn(
          "flex items-center justify-between rounded-lg border px-3 py-2.5",
          error ? "border-danger" : "border-surface-border",
        )}
      >
        <div>
          <p className="text-sm font-semibold text-navy">{value.businessName}</p>
          {value.contactName && <p className="text-xs text-navy/70">{value.contactName}</p>}
        </div>
        <button
          onClick={() => onSelect(null)}
          className="rounded p-1 text-navy/70 hover:text-danger transition-colors"
          title="Remove customer"
        >
          <Trash2 className="h-4 w-4" />
        </button>
      </div>
    );
  }

  return (
    <div ref={ref} className="relative">
      <div className="relative">
        <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-navy/30" />
        <input
          ref={inputRef}
          type="text"
          placeholder="Search customers…"
          data-skip-target
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setOpen(true);
          }}
          onClick={() => setOpen(true)}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown" && !open) setOpen(true);
            nav.onKeyDown(e);
          }}
          {...nav.inputProps}
          className={cn(
            "h-10 w-full rounded-lg border bg-white pl-9 pr-3 text-sm text-navy placeholder:text-navy/70 focus:border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500",
            error ? "border-danger" : "border-surface-border",
          )}
        />
      </div>
      {error && <p className="mt-1 text-xs text-danger">{error}</p>}
      {open && (
        <div className="absolute z-10 mt-1 w-full rounded-lg border border-surface-border bg-white shadow-lg">
          {customers.length > 0 && !pending && heldMatches?.exactName ? (
            <HeldCustomerRow held={heldMatches} />
          ) : null}
          {customers.length === 0 ? (
            pending ? null : (
              <>
                {heldMatches ? (
                  <HeldCustomerRow held={heldMatches} />
                ) : (
                  <p role="status" className="px-3 py-2 text-sm text-navy/70">
                    {noCustomersText(debouncedQuery)}
                  </p>
                )}
                {offerAdd && <AddCustomer name={typed} onAdd={door.open} />}
              </>
            )
          ) : (
            <ul id={nav.listId} role="listbox" className="max-h-48 overflow-y-auto">
              {customers.map((c, i) => (
                <li
                  key={c.id}
                  id={nav.optionId(i)}
                  role="option"
                  aria-selected={nav.highlight === i}
                >
                  <button
                    className={cn(
                      "flex w-full flex-col px-3 py-2 text-left hover:bg-surface-raised",
                      nav.highlight === i && "bg-surface-raised",
                    )}
                    onClick={() => pick(c)}
                  >
                    <span className="text-sm font-medium text-navy">{c.businessName}</span>
                    {c.contactName && <span className="text-xs text-navy/70">{c.contactName}</span>}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      {door.modal}
    </div>
  );
}
