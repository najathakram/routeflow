"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import {
  Plus,
  Search,
  Building2,
  Phone,
  Mail,
  Clock,
  Pencil,
  X,
  CheckSquare,
  Trash2,
  MapPin,
  Globe,
  LayoutGrid,
  LayoutList,
  DollarSign,
} from "lucide-react";
import { PageHeader, Badge, Button, Avatar, cn } from "@routeflow/ui/web";
import { usePageTitle } from "@/lib/page-title-context";
import { useToast } from "@routeflow/ui/web";
import { useUrlSearch } from "@/lib/hooks/useUrlSearch";
import { AddressAutocomplete } from "@/components/AddressAutocomplete";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { CopyButton } from "@/components/CopyButton";
import { ClearFiltersButton } from "@/components/list-kit/ClearFiltersButton";
import { ColumnPicker } from "@/components/list-kit/ColumnPicker";
import type { ListKitColumn } from "@/components/list-kit/useListKit";
import { useBusinessColumns } from "@/lib/hooks/useBusinessColumns";
import { useSavedView } from "@/components/list-kit/useSavedView";
import { PREF } from "@routeflow/types";
import { formatMoney } from "@/lib/format";
import { shortNameList } from "@/lib/short-name-list";
import {
  useSuppliers,
  useCreateSupplier,
  useUpdateSupplier,
  useDeleteSupplier,
  useDeactivateSupplier,
  type Supplier,
} from "@/lib/api/suppliers";

// ─── Helpers ──────────────────────────────────────────────────────────────────

function fmt(n?: number) {
  if (n == null || n === 0) return null;
  return formatMoney(n);
}

// F141 F142: the initials circle and a name that truncates with the full name on hover; the card and the row share it.
function SupplierNameCell({
  name,
  contactName,
  layout,
}: {
  name: string;
  contactName?: string | null;
  layout: "card" | "row";
}) {
  const card = layout === "card";
  return (
    <div className={card ? "flex items-start gap-2 min-w-0" : "flex items-center gap-2.5"}>
      <Avatar name={name} size="sm" className={card ? "mt-0.5" : undefined} />
      <div className={card ? "min-w-0" : "min-w-0 max-w-[16rem]"}>
        <p
          className={
            card
              ? "truncate font-semibold text-navy leading-snug"
              : "truncate font-medium text-navy text-sm"
          }
          title={name}
        >
          {name}
        </p>
        {contactName && <p className="text-xs text-navy/70">{contactName}</p>}
      </div>
    </div>
  );
}

// F143 F144: an Active badge on every row is noise; only Inactive shows, and says what it means.
function InactiveBadge() {
  return (
    <span title="Deactivated. You can reactivate it on its page.">
      <Badge variant="neutral" label="Inactive" />
    </span>
  );
}

// F128 F129 F148: phone and email are tap-to-call / tap-to-mail links; a long email truncates
// (full text on hover) and a copy icon shows on hover.
function ContactLink({
  kind,
  value,
  icon: Icon,
}: {
  kind: "tel" | "mailto";
  value: string;
  icon: typeof Phone;
}) {
  return (
    <div className="group/contact flex min-w-0 max-w-[16rem] items-center gap-1.5 text-xs text-navy">
      <Icon className="h-4 w-4 shrink-0 text-navy/60" />
      <a href={`${kind}:${value}`} title={value} className="truncate hover:underline">
        {value}
      </a>
      <CopyButton
        value={value}
        label={`Copy ${kind === "tel" ? "phone number" : "email"}`}
        className="touch-reveal shrink-0 rounded p-0.5 text-navy/60 opacity-0 hover:text-navy focus:opacity-100 group-hover/contact:opacity-100 [&>span]:sr-only"
      />
    </div>
  );
}

// Same VALID_TERMS list as the API DTO (create-supplier.dto.ts) and the
// invoice pages' TERMS_OPTIONS — "" seeds/clears "no default" (falls back to
// whatever the operator picks on the bill).
const TERMS_OPTIONS = [
  { value: "", label: "No default" },
  { value: "Due on Receipt", label: "Due on Receipt" },
  { value: "Net 15", label: "Net 15" },
  { value: "Net 30", label: "Net 30" },
  { value: "Net 45", label: "Net 45" },
  { value: "Net 60", label: "Net 60" },
];

// W-2863: what a business may hide on this list. The cards follow the same choice.
const SUPPLIER_COLUMNS: readonly ListKitColumn[] = [
  { id: "supplier", label: "Supplier", hideable: false },
  { id: "contact", label: "Contact", hideable: true },
  { id: "location", label: "Location", hideable: true },
  { id: "leadTime", label: "Lead time", hideable: true },
  { id: "outstandingBalance", label: "Outstanding balance", hideable: true },
  { id: "status", label: "Status", hideable: true },
];

// ─── Supplier form modal ───────────────────────────────────────────────────────

function SupplierModal({
  initial,
  onClose,
  onSave,
  isSaving,
}: {
  initial?: Supplier;
  onClose: () => void;
  onSave: (data: Partial<Supplier>) => Promise<void>;
  isSaving: boolean;
}) {
  const [form, setForm] = React.useState({
    name: initial?.name ?? "",
    contactName: initial?.contactName ?? "",
    phone: initial?.phone ?? "",
    mobile: initial?.mobile ?? "",
    email: initial?.email ?? "",
    website: initial?.website ?? "",
    notes: initial?.notes ?? "",
    leadTimeDays: initial?.leadTimeDays != null ? String(initial.leadTimeDays) : "",
    defaultTerms: initial?.defaultTerms ?? "",
    addressLine1: initial?.addressLine1 ?? "",
    addressLine2: initial?.addressLine2 ?? "",
    city: initial?.city ?? "",
    state: initial?.state ?? "",
    zip: initial?.zip ?? "",
    country: initial?.country ?? "",
  });

  const set = (k: string, v: string) => setForm((f) => ({ ...f, [k]: v }));
  const isEdit = !!initial;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    await onSave({
      name: form.name,
      contactName: form.contactName || undefined,
      phone: form.phone || undefined,
      mobile: form.mobile || undefined,
      email: form.email || undefined,
      website: form.website || undefined,
      notes: form.notes || undefined,
      leadTimeDays: form.leadTimeDays ? Number(form.leadTimeDays) : undefined,
      // Always send — unlike the free-text fields above, "" here is a deliberate
      // choice (the "No default" option), not "leave unset", and the API reads
      // "" as "clear a previously-set default" (create-supplier.dto.ts).
      defaultTerms: form.defaultTerms,
      addressLine1: form.addressLine1 || undefined,
      addressLine2: form.addressLine2 || undefined,
      city: form.city || undefined,
      state: form.state || undefined,
      zip: form.zip || undefined,
      country: form.country || undefined,
    });
  };

  const inputCls =
    "w-full rounded border border-surface-border px-3 py-2 text-sm text-navy focus:outline-none focus:ring-2 focus:ring-brand-500";

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
      <div className="w-full max-w-lg rounded-xl border border-surface-border bg-white shadow-xl">
        <div className="flex items-center justify-between border-b border-surface-border px-6 py-4">
          <h2 className="text-base font-semibold text-navy">
            {isEdit ? "Edit supplier" : "New supplier"}
          </h2>
          <button onClick={onClose} className="text-navy/70 hover:text-navy transition-colors">
            <X className="h-4 w-4" />
          </button>
        </div>
        <form onSubmit={handleSubmit} className="max-h-[80vh] overflow-y-auto p-6">
          <div className="space-y-4">
            {/* Company info */}
            <div className="grid grid-cols-2 gap-3">
              <div className="col-span-2">
                <label className="mb-1 block text-xs font-medium text-navy/70 uppercase tracking-wide">
                  Company name *
                </label>
                <input
                  required
                  value={form.name}
                  onChange={(e) => set("name", e.target.value)}
                  className={inputCls}
                />
              </div>
              <div>
                <label className="mb-1 block text-xs font-medium text-navy/70 uppercase tracking-wide">
                  Contact person
                </label>
                <input
                  value={form.contactName}
                  onChange={(e) => set("contactName", e.target.value)}
                  className={inputCls}
                />
              </div>
              <div>
                <label className="mb-1 block text-xs font-medium text-navy/70 uppercase tracking-wide">
                  Lead time (days)
                </label>
                <input
                  type="number"
                  min="0"
                  value={form.leadTimeDays}
                  onChange={(e) => set("leadTimeDays", e.target.value)}
                  placeholder="e.g. 3"
                  className={inputCls}
                />
              </div>
              <div>
                <label className="mb-1 block text-xs font-medium text-navy/70 uppercase tracking-wide">
                  Phone
                </label>
                <input
                  type="tel"
                  value={form.phone}
                  onChange={(e) => set("phone", e.target.value)}
                  className={inputCls}
                />
              </div>
              <div>
                <label className="mb-1 block text-xs font-medium text-navy/70 uppercase tracking-wide">
                  Mobile
                </label>
                <input
                  type="tel"
                  value={form.mobile}
                  onChange={(e) => set("mobile", e.target.value)}
                  className={inputCls}
                />
              </div>
              <div>
                <label className="mb-1 block text-xs font-medium text-navy/70 uppercase tracking-wide">
                  Default payment terms
                </label>
                <select
                  value={form.defaultTerms}
                  onChange={(e) => set("defaultTerms", e.target.value)}
                  className={inputCls}
                >
                  {TERMS_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </div>
              <div className="col-span-2">
                <label className="mb-1 block text-xs font-medium text-navy/70 uppercase tracking-wide">
                  Email
                </label>
                <input
                  type="email"
                  value={form.email}
                  onChange={(e) => set("email", e.target.value)}
                  className={inputCls}
                />
              </div>
              <div className="col-span-2">
                <label className="mb-1 block text-xs font-medium text-navy/70 uppercase tracking-wide">
                  Website
                </label>
                <input
                  type="url"
                  value={form.website}
                  onChange={(e) => set("website", e.target.value)}
                  placeholder="https://"
                  className={inputCls}
                />
              </div>
            </div>

            {/* Address */}
            <div>
              <p className="mb-2 text-xs font-medium text-navy/70 uppercase tracking-wide">
                Address
              </p>
              <div className="space-y-2">
                <AddressAutocomplete
                  placeholder="Street address — start typing for suggestions"
                  value={form.addressLine1}
                  onChange={(v) => set("addressLine1", v)}
                  onAddressSelect={({ street, city, state, zip }) => {
                    set("addressLine1", street);
                    set("city", city);
                    set("state", state);
                    set("zip", zip);
                  }}
                />
                <input
                  placeholder="Address line 2"
                  value={form.addressLine2}
                  onChange={(e) => set("addressLine2", e.target.value)}
                  className={inputCls}
                />
                <div className="grid grid-cols-3 gap-2">
                  <input
                    placeholder="City"
                    value={form.city}
                    onChange={(e) => set("city", e.target.value)}
                    className={inputCls}
                  />
                  <input
                    placeholder="State"
                    value={form.state}
                    onChange={(e) => set("state", e.target.value)}
                    className={inputCls}
                  />
                  <input
                    placeholder="ZIP"
                    value={form.zip}
                    onChange={(e) => set("zip", e.target.value)}
                    className={inputCls}
                  />
                </div>
                <input
                  placeholder="Country"
                  value={form.country}
                  onChange={(e) => set("country", e.target.value)}
                  className={inputCls}
                />
              </div>
            </div>

            {/* Notes */}
            <div>
              <label className="mb-1 block text-xs font-medium text-navy/70 uppercase tracking-wide">
                Notes
              </label>
              <textarea
                rows={3}
                value={form.notes}
                onChange={(e) => set("notes", e.target.value)}
                className={inputCls}
                placeholder="Internal notes about this supplier…"
              />
            </div>
          </div>

          <div className="mt-6 flex justify-end gap-2 border-t border-surface-border pt-4">
            <Button type="button" variant="secondary" onClick={onClose} disabled={isSaving}>
              Cancel
            </Button>
            <Button type="submit" loading={isSaving}>
              {isEdit ? "Save changes" : "Add Supplier"}
            </Button>
          </div>
        </form>
      </div>
    </div>
  );
}

// ─── Supplier card (grid view) ─────────────────────────────────────────────────

function SupplierCard({
  supplier,
  onEdit,
  onView,
  onDeactivate,
  onReactivate,
  onDelete,
  isUpdating,
  selectMode,
  selected,
  onSelect,
  show,
}: {
  supplier: Supplier;
  show: (column: string) => boolean;
  onEdit: () => void;
  onView: () => void;
  onDeactivate: () => void;
  onReactivate: () => void;
  onDelete: () => void;
  isUpdating: boolean;
  selectMode?: boolean;
  selected?: boolean;
  onSelect?: () => void;
}) {
  const [confirmDeactivate, setConfirmDeactivate] = React.useState(false);
  const [confirmDelete, setConfirmDelete] = React.useState(false);
  const outstanding = supplier.outstandingBalance ?? 0;

  return (
    <div
      className={cn(
        "relative flex flex-col gap-3 rounded-xl border bg-white p-4 shadow-card transition-shadow hover:shadow-dropdown",
        !supplier.isActive && "opacity-60",
        "cursor-pointer",
        selected && "ring-2 ring-brand-500 border-brand-500",
      )}
      onClick={(e) => {
        // F140: a click on any button, link or menu item inside the card acts in place; only the card body opens it
        if ((e.target as HTMLElement).closest("button,a,[role=menuitem]")) return;
        (selectMode ? onSelect : onView)?.();
      }}
    >
      {/* Checkbox — only in selection mode */}
      {selectMode && (
        <div
          className="absolute left-3 top-3 z-10"
          onClick={(e) => {
            e.stopPropagation();
            onSelect?.();
          }}
        >
          <input
            type="checkbox"
            checked={selected ?? false}
            onChange={() => {}}
            className="h-4 w-4 cursor-pointer rounded border-navy/30 accent-brand-500"
          />
        </div>
      )}

      {/* Header row */}
      <div className={cn("flex items-start justify-between gap-2", selectMode && "pl-6")}>
        <SupplierNameCell name={supplier.name} contactName={supplier.contactName} layout="card" />
        <div className="flex shrink-0 items-center gap-1">
          {show("status") && !supplier.isActive && <InactiveBadge />}
          <button
            onClick={onEdit}
            className="rounded p-1 text-navy/30 hover:bg-surface-raised hover:text-navy transition-colors"
            title="Edit supplier"
          >
            <Pencil className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {/* Outstanding balance */}
      {show("outstandingBalance") && outstanding > 0 && (
        <div className="flex items-center gap-1.5 rounded-lg bg-warning/10 px-3 py-2">
          <DollarSign className="h-3.5 w-3.5 shrink-0 text-warning" />
          <div className="min-w-0">
            <span className="text-xs font-semibold text-warning">
              {fmt(outstanding)} outstanding
            </span>
            {(supplier.billCount ?? 0) > 0 && (
              <span className="ml-1 text-xs text-navy/70">
                across {supplier.billCount} bill{supplier.billCount !== 1 ? "s" : ""}
              </span>
            )}
          </div>
        </div>
      )}

      {/* Contact details */}
      <div className="space-y-1">
        {show("contact") && (supplier.phone || supplier.mobile) && (
          <ContactLink kind="tel" value={(supplier.phone || supplier.mobile)!} icon={Phone} />
        )}
        {show("contact") && supplier.email && (
          <ContactLink kind="mailto" value={supplier.email} icon={Mail} />
        )}
        {show("contact") && supplier.website && (
          <div className="flex items-center gap-1.5 text-xs text-navy">
            <Globe className="h-3.5 w-3.5 shrink-0 text-navy/30" />
            <span className="truncate">{supplier.website.replace(/^https?:\/\//, "")}</span>
          </div>
        )}
        {show("location") && supplier.addressLine1 && (
          <div className="flex items-start gap-1.5 text-xs text-navy/70">
            <MapPin className="h-3.5 w-3.5 shrink-0 text-navy/30 mt-0.5" />
            <span className="line-clamp-2">
              {[supplier.addressLine1, supplier.city, supplier.state, supplier.zip]
                .filter(Boolean)
                .join(", ")}
            </span>
          </div>
        )}
        {show("leadTime") && supplier.leadTimeDays != null && (
          <div className="flex items-center gap-1.5 text-xs text-navy">
            <Clock className="h-3.5 w-3.5 shrink-0 text-navy/30" />
            {supplier.leadTimeDays} day lead time
          </div>
        )}
        {supplier.notes && (
          <p className="mt-1 text-xs text-navy/70 line-clamp-2">{supplier.notes}</p>
        )}
      </div>

      {/* Footer */}
      <div className="border-t border-surface-border pt-2 mt-auto">
        {confirmDelete ? (
          <div className="flex items-center gap-2">
            <span className="text-xs text-danger">Permanently delete?</span>
            <button
              onClick={() => {
                setConfirmDelete(false);
                onDelete();
              }}
              disabled={isUpdating}
              className="text-xs font-medium text-danger hover:underline disabled:opacity-40"
            >
              Delete
            </button>
            <button
              onClick={() => setConfirmDelete(false)}
              className="text-xs text-navy/70 hover:text-navy transition-colors"
            >
              Cancel
            </button>
          </div>
        ) : confirmDeactivate ? (
          <div className="flex items-center gap-2">
            <span className="text-xs text-warning">Deactivate supplier?</span>
            <button
              onClick={() => {
                setConfirmDeactivate(false);
                onDeactivate();
              }}
              disabled={isUpdating}
              className="text-xs font-medium text-warning hover:underline disabled:opacity-40"
            >
              Yes
            </button>
            <button
              onClick={() => setConfirmDeactivate(false)}
              className="text-xs text-navy/70 hover:text-navy transition-colors"
            >
              Cancel
            </button>
          </div>
        ) : (
          <div className="flex items-center justify-between">
            {supplier.isActive ? (
              <button
                onClick={() => setConfirmDeactivate(true)}
                disabled={isUpdating}
                className="text-xs text-navy/70 hover:text-warning transition-colors disabled:opacity-40"
              >
                Deactivate
              </button>
            ) : (
              <button
                onClick={onReactivate}
                disabled={isUpdating}
                className="text-xs font-medium text-brand-500 hover:text-brand-600 transition-colors disabled:opacity-40"
              >
                Reactivate
              </button>
            )}
            <button
              onClick={() => setConfirmDelete(true)}
              disabled={isUpdating}
              className="text-xs text-danger/50 hover:text-danger transition-colors disabled:opacity-40"
            >
              Delete
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

// ─── Supplier row (list view) ──────────────────────────────────────────────────

function SupplierRow({
  supplier,
  onEdit,
  onView,
  onDeactivate,
  onReactivate,
  onDelete,
  isUpdating,
  selectMode,
  selected,
  onSelect,
  show,
  confirmDelete,
  setConfirmDelete,
}: {
  supplier: Supplier;
  show: (column: string) => boolean;
  onEdit: () => void;
  onView: () => void;
  onDeactivate: () => void;
  onReactivate: () => void;
  onDelete: () => void;
  isUpdating: boolean;
  selectMode?: boolean;
  selected?: boolean;
  onSelect?: () => void;
  confirmDelete: boolean;
  setConfirmDelete: (open: boolean) => void;
}) {
  const outstanding = supplier.outstandingBalance ?? 0;

  return (
    <tr
      className={cn(
        "group border-b border-surface-border transition-colors hover:bg-surface-raised/50 cursor-pointer",
        !supplier.isActive && "opacity-60",
        selected && "bg-brand-50/40",
      )}
      onClick={(e) => {
        if ((e.target as HTMLElement).closest("button,input,a")) return;
        if (selectMode) {
          onSelect?.();
          return;
        }
        onView();
      }}
    >
      {/* Checkbox */}
      {selectMode && (
        <td className="w-10 px-4 py-3">
          <input
            type="checkbox"
            checked={selected ?? false}
            onChange={() => onSelect?.()}
            onClick={(e) => e.stopPropagation()}
            className="h-4 w-4 cursor-pointer rounded border-navy/30 accent-brand-500"
          />
        </td>
      )}

      {/* Name + contact */}
      <td className="px-4 py-3">
        <SupplierNameCell name={supplier.name} contactName={supplier.contactName} layout="row" />
      </td>

      {/* Phone / email */}
      {show("contact") && (
        <td className="px-4 py-3">
          <div className="space-y-0.5">
            {(supplier.phone || supplier.mobile) && (
              <ContactLink kind="tel" value={(supplier.phone || supplier.mobile)!} icon={Phone} />
            )}
            {supplier.email && <ContactLink kind="mailto" value={supplier.email} icon={Mail} />}
            {!supplier.phone && !supplier.mobile && !supplier.email && (
              <span className="text-xs text-navy/60">—</span>
            )}
          </div>
        </td>
      )}

      {/* City / state */}
      {show("location") && (
        <td className="px-4 py-3 text-xs text-navy/70">
          {supplier.city || supplier.state ? (
            [supplier.city, supplier.state].filter(Boolean).join(", ")
          ) : (
            <span className="text-navy/60">—</span>
          )}
        </td>
      )}

      {/* Lead time */}
      {show("leadTime") && (
        <td className="px-4 py-3 text-center text-xs text-navy/70">
          {supplier.leadTimeDays != null ? (
            `${supplier.leadTimeDays}d`
          ) : (
            <span className="text-navy/60">—</span>
          )}
        </td>
      )}

      {/* Outstanding balance */}
      {show("outstandingBalance") && (
        <td className="px-4 py-3 text-right">
          {outstanding > 0 ? (
            <div>
              <span className="text-sm font-semibold text-warning">{fmt(outstanding)}</span>
              {(supplier.billCount ?? 0) > 0 && (
                <p className="text-[10px] text-navy/70 leading-tight">
                  {supplier.billCount} bill{supplier.billCount !== 1 ? "s" : ""}
                </p>
              )}
            </div>
          ) : (
            <span className="text-xs text-navy/60">{formatMoney(0)}</span>
          )}
        </td>
      )}

      {/* Status */}
      {show("status") && <td className="px-4 py-3">{!supplier.isActive && <InactiveBadge />}</td>}

      {/* Actions */}
      <td className="px-4 py-3 align-top">
        <div className="touch-reveal flex items-start justify-end gap-1 opacity-0 group-hover:opacity-100 transition-opacity">
          <button
            onClick={onEdit}
            className="flex h-[22px] w-[22px] [@media(hover:none)]:h-11 [@media(hover:none)]:w-11 items-center justify-center rounded text-navy/70 hover:bg-surface-raised hover:text-navy transition-colors"
            title="Edit"
          >
            <Pencil className="h-3.5 w-3.5" />
          </button>
          {confirmDelete ? (
            <div className="flex w-[22px] flex-col items-end [@media(hover:none)]:w-11">
              {/* ✕ lies where the trash was: a double tap never deletes. */}
              <button
                onClick={() => setConfirmDelete(false)}
                aria-label="Cancel"
                className="relative rounded h-[22px] w-[22px] [@media(hover:none)]:h-11 [@media(hover:none)]:w-11 text-xs text-navy/70 hover:text-navy"
              >
                ✕
              </button>
              <button
                onClick={() => {
                  setConfirmDelete(false);
                  onDelete();
                }}
                className="text-xs text-danger hover:underline [@media(hover:none)]:h-11 [@media(hover:none)]:w-11"
              >
                Delete
              </button>
            </div>
          ) : (
            <button
              onClick={() => setConfirmDelete(true)}
              className="flex h-[22px] w-[22px] [@media(hover:none)]:h-11 [@media(hover:none)]:w-11 items-center justify-center rounded text-navy/30 hover:bg-danger/10 hover:text-danger transition-colors"
              title="Delete"
            >
              <Trash2 className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      </td>
    </tr>
  );
}

// ─── Page ──────────────────────────────────────────────────────────────────────

export default function SuppliersPage() {
  const router = useRouter();
  const { setTitle } = usePageTitle();
  const { toast } = useToast();
  React.useEffect(() => {
    setTitle("Suppliers");
  }, [setTitle]);

  const [search, setSearch, debouncedSearch] = useUrlSearch();
  const [activeFilter, setActiveFilter] = React.useState<"all" | "active" | "inactive">("all");
  // W-2344: the last list/grid pick is remembered per person.
  const {
    view: viewMode,
    setView: setViewMode,
    ready: viewReady,
  } = useSavedView(PREF.suppliersView, ["list", "grid"] as const, "list");
  const [showModal, setShowModal] = React.useState(false);
  const [editTarget, setEditTarget] = React.useState<Supplier | undefined>(undefined);
  const [selectMode, setSelectMode] = React.useState(false);
  const [selected, setSelected] = React.useState<Set<string>>(new Set());
  const [isDeleting, setIsDeleting] = React.useState(false);
  const [confirmBulk, setConfirmBulk] = React.useState(false);
  const [asking, setAsking] = React.useState<string[]>([]); // the table rows with their delete question open

  const createSupplier = useCreateSupplier();
  const updateSupplier = useUpdateSupplier();
  const deactivateSupplier = useDeactivateSupplier();
  const deleteSupplier = useDeleteSupplier();

  const toggleSelect = (id: string) =>
    setSelected((prev) => {
      const next = new Set(prev);
      next.has(id) ? next.delete(id) : next.add(id);
      return next;
    });

  const exitSelectMode = () => {
    setSelectMode(false);
    setSelected(new Set());
  };

  const handleBulkDelete = async () => {
    if (isDeleting) return;
    setIsDeleting(true);
    try {
      const ids = Array.from(selected);
      // A 404 is gone from this list: deleted earlier, or another business's. The words fit both.
      let gone = 0;
      const remove = (id: string) =>
        deleteSupplier.mutateAsync(id).catch((e) => {
          if (e?.response?.status !== 404) throw e;
          gone++;
        });
      const results = await Promise.allSettled(ids.map(remove));
      const failed = ids.filter((_, i) => results[i].status === "rejected");
      const deleted = ids.length - failed.length - gone;
      const note = gone ? `${gone} ${gone === 1 ? "is" : "are"} no longer in your list.` : "";
      if (failed.length === 0) {
        const all = `${ids.length} supplier${ids.length !== 1 ? "s" : ""}`;
        if (!gone) toast({ title: `${all} deleted`, variant: "success" });
        else if (deleted)
          toast({ title: `Deleted ${deleted} of ${ids.length}`, description: note });
        else toast({ title: `${all} ${gone === 1 ? "is" : "are"} no longer in your list` });
        exitSelectMode();
      } else {
        // A supplier no longer listed (a search after selecting) is counted, never shown by id.
        const known = failed.flatMap((id) => suppliers.find((s) => s.id === id)?.name || []);
        const names = known.length ? `: ${shortNameList(known, failed.length - known.length)}` : "";
        // Said only when the server refused every one; a lost connection or a 5xx may have deleted.
        const lost = results.some((r: any) => r.reason && !(r.reason.response?.status < 500));
        const none = results.every(
          (r) => r.status === "rejected" && r.reason?.response?.status < 500,
        );
        const why = `${failed.length} couldn't be deleted${names}${lost ? ". Refresh to check." : none ? ". Nothing was deleted." : ""}`;
        toast({
          title: `Deleted ${deleted} of ${ids.length}`,
          description: note ? `${why.replace(/\.?$/, ".")} ${note}` : why,
          variant: "error",
        });
        setSelected(new Set(failed)); // a retry confirms the right count
      }
    } finally {
      setIsDeleting(false);
    }
  };

  // `limit: 0` (fetch-all) is deliberate and stays: this directory is suppliers, not the product
  // catalog, so the set is small. It also feeds three whole-set readouts that no per-page read can
  // reproduce: the header "outstanding" total, the "Total outstanding across all suppliers"
  // footer, and Select all. There is no server aggregate for payables (GET /suppliers returns rows
  // only, and the API is out of scope here), so paging would silently understate the total.
  // Revisit together with a payables-total endpoint (board note: suppliers fetch-all).
  const {
    data: result,
    isLoading,
    isError,
  } = useSuppliers({
    search: debouncedSearch || undefined,
    isActive: activeFilter === "all" ? undefined : activeFilter === "active",
    limit: 0,
  });

  const columns = useBusinessColumns("suppliers", SUPPLIER_COLUMNS);
  const suppliers: Supplier[] = result?.data ?? [];
  const total = result?.meta?.total ?? 0;
  const totalOutstanding = suppliers.reduce((sum, s) => sum + (s.outstandingBalance ?? 0), 0);

  const handleSave = async (data: Partial<Supplier>) => {
    try {
      if (editTarget) {
        await updateSupplier.mutateAsync({ id: editTarget.id, ...data });
        toast({ title: "Supplier updated", variant: "success" });
      } else {
        await createSupplier.mutateAsync(data);
        toast({ title: "Supplier added", variant: "success" });
      }
      setShowModal(false);
      setEditTarget(undefined);
    } catch (err: any) {
      toast({ title: "Failed to save", description: err?.message, variant: "error" });
      throw err;
    }
  };

  const handleDeactivate = async (supplier: Supplier) => {
    try {
      await deactivateSupplier.mutateAsync(supplier.id);
      toast({ title: "Supplier deactivated", variant: "success" });
    } catch {
      toast({ title: "Update failed", variant: "error" });
    }
  };

  const handleReactivate = async (supplier: Supplier) => {
    try {
      await updateSupplier.mutateAsync({ id: supplier.id, isActive: true });
      toast({ title: "Supplier reactivated", variant: "success" });
    } catch {
      toast({ title: "Update failed", variant: "error" });
    }
  };

  const handleDelete = async (supplier: Supplier) => {
    try {
      await deleteSupplier.mutateAsync(supplier.id);
      setAsking([]); // all: the row below moves up to where Delete was pressed
      toast({ title: "Supplier deleted", variant: "success" });
    } catch (err: any) {
      const msg = err?.response?.data?.message ?? "Failed to delete supplier";
      const text = err?.response?.status < 500 ? msg : msg.replace(/\.?$/, ". Refresh to check.");
      toast({ title: "Cannot delete supplier", description: text, variant: "error" });
    }
  };

  const sharedRowProps = (s: Supplier) => ({
    supplier: s,
    show: columns.show,
    onEdit: () => {
      if (!selectMode) {
        setEditTarget(s);
        setShowModal(true);
      }
    },
    onView: () => {
      if (!selectMode) router.push(`/suppliers/${s.id}`);
    },
    onDeactivate: () => {
      if (!selectMode) handleDeactivate(s);
    },
    onReactivate: () => {
      if (!selectMode) handleReactivate(s);
    },
    onDelete: () => {
      if (!selectMode) handleDelete(s);
    },
    isUpdating:
      updateSupplier.isPending || deactivateSupplier.isPending || deleteSupplier.isPending,
    selectMode,
    selected: selected.has(s.id),
    onSelect: () => toggleSelect(s.id),
  });

  const allSelected = suppliers.length > 0 && suppliers.every((s) => selected.has(s.id));
  const someSelected = !allSelected && suppliers.some((s) => selected.has(s.id));

  return (
    <div className="space-y-5 p-6">
      <PageHeader
        title="Suppliers"
        subtitle={`${total} supplier${total !== 1 ? "s" : ""}${columns.show("outstandingBalance") && totalOutstanding > 0 ? ` · ${fmt(totalOutstanding)} outstanding` : ""}`}
        action={
          <div className="flex flex-wrap items-center justify-end gap-2">
            <Button
              variant="secondary"
              leftIcon={
                selectMode ? <X className="h-4 w-4" /> : <CheckSquare className="h-4 w-4" />
              }
              onClick={() => (selectMode ? exitSelectMode() : setSelectMode(true))}
            >
              {selectMode ? "Cancel" : "Select"}
            </Button>
            <Button
              leftIcon={<Plus className="h-4 w-4" />}
              onClick={() => {
                setEditTarget(undefined);
                setShowModal(true);
              }}
            >
              New supplier
            </Button>
          </div>
        }
      />

      {showModal && (
        <SupplierModal
          initial={editTarget}
          onClose={() => {
            setShowModal(false);
            setEditTarget(undefined);
          }}
          onSave={handleSave}
          isSaving={createSupplier.isPending || updateSupplier.isPending}
        />
      )}

      {/* F150: bulk delete is permanent, so it asks first */}
      <ConfirmDialog
        open={confirmBulk}
        onClose={() => setConfirmBulk(false)}
        onConfirm={() => {
          setConfirmBulk(false);
          void handleBulkDelete();
        }}
        title={`Delete ${selected.size} supplier${selected.size !== 1 ? "s" : ""}?`}
        description="This permanently deletes them. A supplier with bills or purchase orders cannot be deleted."
        confirmLabel={`Delete ${selected.size}`}
        variant="danger"
      />

      {/* Selection action bar */}
      {selectMode && selected.size > 0 && (
        <div className="flex items-center justify-between rounded-lg border border-danger/30 bg-danger-bg px-4 py-3">
          <span className="text-sm font-medium text-navy">
            {selected.size} supplier{selected.size !== 1 ? "s" : ""} selected
          </span>
          <div className="flex items-center gap-2">
            <button
              onClick={() => setSelected(new Set())}
              className="text-sm text-navy/70 hover:text-navy transition-colors"
            >
              Deselect all
            </button>
            <Button
              variant="danger"
              leftIcon={<Trash2 className="h-4 w-4" />}
              loading={isDeleting}
              onClick={() => setConfirmBulk(true)}
            >
              Delete {selected.size}
            </Button>
          </div>
        </div>
      )}

      {/* Toolbar */}
      <div className="flex flex-wrap items-center gap-3">
        {/* Select-all checkbox (list view) */}
        {selectMode && viewMode === "list" && suppliers.length > 0 && (
          <label className="flex items-center gap-2 cursor-pointer select-none">
            <input
              type="checkbox"
              checked={allSelected}
              ref={(el) => {
                if (el) el.indeterminate = someSelected;
              }}
              onChange={() => {
                if (allSelected) setSelected(new Set());
                else setSelected(new Set(suppliers.map((s) => s.id)));
              }}
              className="h-4 w-4 cursor-pointer rounded border-navy/30 accent-brand-500"
            />
            <span className="text-sm text-navy/70">Select all</span>
          </label>
        )}

        {/* Search */}
        <div className="relative">
          <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-navy/30" />
          <input
            type="search"
            placeholder="Search suppliers…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="h-10 w-64 rounded border border-surface-border bg-white pl-9 pr-3 text-sm text-navy placeholder:text-navy/70 focus:border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500"
          />
        </div>

        {/* Status filter */}
        <div className="flex h-10 items-center rounded-lg border border-surface-border bg-white p-1">
          {(["all", "active", "inactive"] as const).map((f) => (
            <button
              key={f}
              onClick={() => setActiveFilter(f)}
              className={cn(
                "h-full rounded px-3 text-xs font-medium capitalize transition-colors",
                activeFilter === f ? "bg-navy text-white" : "text-navy/70 hover:text-navy",
              )}
            >
              {f}
            </button>
          ))}
        </div>

        <ClearFiltersButton
          active={Boolean(search) || activeFilter !== "all"}
          onClear={() => {
            setSearch("");
            setActiveFilter("all");
          }}
        />

        {columns.picker && <ColumnPicker {...columns.picker} onPhone business />}

        {/* View toggle (the picker carries the push to the right from md up) */}
        <div
          className={cn(
            columns.picker ? "max-md:ml-auto" : "ml-auto",
            "flex h-10 items-center rounded-lg border border-surface-border bg-white p-1",
          )}
        >
          <button
            onClick={() => setViewMode("list")}
            className={cn(
              "rounded p-1.5 transition-colors",
              viewMode === "list" ? "bg-navy text-white" : "text-navy/70 hover:text-navy",
            )}
            title="List view"
            aria-label="List view"
            aria-pressed={viewMode === "list"}
          >
            <LayoutList className="h-4 w-4" />
          </button>
          <button
            onClick={() => setViewMode("grid")}
            className={cn(
              "rounded p-1.5 transition-colors",
              viewMode === "grid" ? "bg-navy text-white" : "text-navy/70 hover:text-navy",
            )}
            title="Grid view"
            aria-label="Grid view"
            aria-pressed={viewMode === "grid"}
          >
            <LayoutGrid className="h-4 w-4" />
          </button>
        </div>
      </div>

      {/* Loading skeleton */}
      {isLoading || !viewReady || columns.loading ? (
        viewMode === "list" ? (
          <div className="overflow-hidden rounded-xl border border-surface-border bg-white">
            {Array.from({ length: 6 }).map((_, i) => (
              <div
                key={i}
                className="flex items-center gap-4 border-b border-surface-border px-4 py-3"
              >
                <div className="h-7 w-7 animate-pulse rounded-md bg-surface-raised" />
                <div className="flex-1 space-y-1.5">
                  <div className="h-3.5 w-40 animate-pulse rounded bg-surface-raised" />
                  <div className="h-3 w-24 animate-pulse rounded bg-surface-raised" />
                </div>
                <div className="h-3 w-28 animate-pulse rounded bg-surface-raised" />
                <div className="h-5 w-20 animate-pulse rounded-full bg-surface-raised" />
              </div>
            ))}
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
            {Array.from({ length: 8 }).map((_, i) => (
              <div
                key={i}
                className="h-48 animate-pulse rounded-xl border border-surface-border bg-surface-raised"
              />
            ))}
          </div>
        )
      ) : isError ? (
        <div className="flex items-center gap-2 rounded-lg border border-danger/30 bg-danger-bg px-4 py-3">
          <span className="text-sm text-danger">Failed to load data. Please try refreshing.</span>
        </div>
      ) : suppliers.length === 0 ? (
        <div className="rounded-xl border border-surface-border bg-white py-16 text-center">
          <Building2 className="mx-auto mb-3 h-10 w-10 text-navy/15" />
          <p className="text-sm font-medium text-navy/70">
            {search || activeFilter !== "all"
              ? "No suppliers match your filters."
              : "No suppliers yet. Add your first supplier to get started."}
          </p>
          {search || activeFilter !== "all" ? null : (
            <button
              onClick={() => setShowModal(true)}
              className="mt-2 text-sm text-brand-500 hover:underline"
            >
              Add your first supplier →
            </button>
          )}
        </div>
      ) : viewMode === "list" ? (
        /* ── List view ── */
        <div className="overflow-hidden rounded-xl border border-surface-border bg-white">
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-surface-border bg-surface-raised/60">
                  {selectMode && <th className="w-10 px-4 py-2.5" />}
                  <th className="px-4 py-2.5 text-left text-xs font-semibold text-navy/70 uppercase tracking-wide">
                    Supplier
                  </th>
                  {columns.show("contact") && (
                    <th className="px-4 py-2.5 text-left text-xs font-semibold text-navy/70 uppercase tracking-wide">
                      Contact
                    </th>
                  )}
                  {columns.show("location") && (
                    <th className="px-4 py-2.5 text-left text-xs font-semibold text-navy/70 uppercase tracking-wide">
                      Location
                    </th>
                  )}
                  {columns.show("leadTime") && (
                    <th className="px-4 py-2.5 text-center text-xs font-semibold text-navy/70 uppercase tracking-wide">
                      Lead time
                    </th>
                  )}
                  {columns.show("outstandingBalance") && (
                    <th className="px-4 py-2.5 text-right text-xs font-semibold text-navy/70 uppercase tracking-wide">
                      Outstanding balance
                    </th>
                  )}
                  {columns.show("status") && (
                    <th className="px-4 py-2.5 text-left text-xs font-semibold text-navy/70 uppercase tracking-wide">
                      Status
                    </th>
                  )}
                  <th className="w-20 px-4 py-2.5" />
                </tr>
              </thead>
              <tbody>
                {suppliers.map((s) => (
                  <SupplierRow
                    key={s.id}
                    {...sharedRowProps(s)}
                    confirmDelete={asking.includes(s.id)}
                    setConfirmDelete={(open) =>
                      setAsking((ids) => (open ? [...ids, s.id] : ids.filter((id) => id !== s.id)))
                    }
                  />
                ))}
              </tbody>
            </table>
          </div>

          {/* Total outstanding footer */}
          {columns.show("outstandingBalance") && totalOutstanding > 0 && (
            <div className="flex items-center justify-between border-t border-surface-border bg-surface-raised/40 px-4 py-2.5">
              <span className="text-xs text-navy/70">Total outstanding across all suppliers</span>
              <span className="text-sm font-semibold text-warning">{fmt(totalOutstanding)}</span>
            </div>
          )}
        </div>
      ) : (
        /* ── Grid view ── */
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
          {suppliers.map((s) => (
            <SupplierCard key={s.id} {...sharedRowProps(s)} />
          ))}
        </div>
      )}
    </div>
  );
}
