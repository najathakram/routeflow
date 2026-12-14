"use client";

import * as React from "react";
import { useToast } from "@routeflow/ui/web";
import { genericToastCopy } from "@/lib/generic-toast-copy";
import { useSetCollector } from "@/lib/api/follow-up";
import { useAllUsers, type AppUser } from "@/lib/api/users";
import { useReadOnlyRefusal } from "@/lib/read-only-gate";
import { ownedErrorToast } from "@/lib/read-only-refusal";

/** Staff who can work collections (the server checks the same: active operator or admin). */
const canCollect = (u: AppUser) =>
  u.status === "ACTIVE" && (u.role === "OPERATOR" || u.role === "TENANT_ADMIN");

/** W-1985: the staff list once (cached by the query), for the filter, the picker and the collector's name. */
export function useCollectors() {
  const all = useAllUsers().data ?? [];
  const eligible = all.filter(canCollect);
  const nameOf = (id: string | null | undefined) => {
    if (!id) return "Unassigned";
    const u = all.find((x) => x.id === id);
    return u ? `${u.username}${canCollect(u) ? "" : " (inactive)"}` : "Former staff";
  };
  return { eligible, nameOf };
}

/** The eligible staff as select options (the filter and the picker share it). */
function StaffOptions({ staff }: { staff: AppUser[] }) {
  return staff.map((u) => (
    <option key={u.id} value={u.id}>
      {u.username}
    </option>
  ));
}

/** W-1985: the collector filter above the lenses; "All" is the empty value, kept in the URL by the caller. */
export function CollectorFilter({
  value,
  onChange,
}: {
  value: string;
  onChange: (v: string) => void;
}) {
  const { eligible } = useCollectors();
  return (
    <label className="flex items-center gap-2 text-sm text-navy">
      <span>Collector:</span>
      <select
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="h-11 rounded border border-surface-border bg-white px-2 text-sm"
      >
        <option value="">All collectors</option>
        <option value="me">Mine</option>
        <option value="unassigned">Unassigned</option>
        <StaffOptions staff={eligible} />
      </select>
    </label>
  );
}

/** W-1985: one customer's collector: a select of eligible staff plus Unassigned (staff only; the server checks again). */
export function CollectorPicker({
  customerId,
  customerName,
  collectorUserId,
}: {
  customerId: string;
  customerName: string;
  collectorUserId: string | null;
}) {
  const { eligible, nameOf } = useCollectors();
  const { toast } = useToast();
  const set = useSetCollector();
  const { refused } = useReadOnlyRefusal();
  // A collector who was deactivated stays shown (and can be changed away from).
  const keep = collectorUserId && !eligible.some((u) => u.id === collectorUserId);
  return (
    <label className="flex items-center gap-1 text-xs text-navy/70">
      <span>Collector:</span>
      <select
        aria-label={`Collector for ${customerName}`}
        value={collectorUserId ?? ""}
        disabled={set.isPending || refused}
        onChange={(e) => {
          const next = e.target.value || null;
          set.mutate(
            { customerId, collectorUserId: next },
            {
              onSuccess: () =>
                toast({
                  title: next ? `Collector set to ${nameOf(next)}.` : "Collector removed.",
                  variant: "success",
                }),
              onError: (err) =>
                ownedErrorToast(toast, err, () => ({
                  title: genericToastCopy(
                    err,
                    "Someone else just changed this collector. The list is updated: pick again.",
                  ),
                  variant: "error",
                })),
            },
          );
        }}
        className="h-9 min-w-0 max-w-[10rem] rounded border border-surface-border bg-white px-1 text-sm text-navy"
      >
        <option value="">Unassigned</option>
        {keep && <option value={collectorUserId}>{nameOf(collectorUserId)}</option>}
        <StaffOptions staff={eligible} />
      </select>
    </label>
  );
}
