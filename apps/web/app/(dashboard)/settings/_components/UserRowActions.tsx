"use client";

import * as React from "react";
import { Pencil, SlidersHorizontal, ToggleLeft, ToggleRight } from "lucide-react";
import { cn } from "@routeflow/ui/web";
import { useAuth } from "@/lib/auth-context";
import type { AppUser } from "@/lib/api/users";
import { OperatorPermissionsDialog } from "./OperatorPermissionsDialog";

/** The team table's row-action cell: Edit (own row or admin) and Activate/Deactivate (admin, never your own row) and, on an operator's row for an account admin, Feature access. */
export function UserRowActions({
  user,
  viewerId,
  isAdmin,
  statusPending,
  onEdit,
  onToggleStatus,
}: {
  user: AppUser;
  viewerId: string | undefined;
  isAdmin: boolean;
  statusPending: boolean;
  onEdit: (user: AppUser) => void;
  onToggleStatus: (user: AppUser) => void;
}) {
  const [featureOpen, setFeatureOpen] = React.useState(false);
  // cached auth state, not the stored token: it stays put after the access token expires
  const hasTenant = !!useAuth().user?.tenantSlug;
  return (
    <td className="px-4 py-3 sticky right-0 shadow-[-6px_0_6px_-6px_rgba(15,23,42,0.25)] bg-white">
      <div className="flex items-center gap-1 justify-end">
        {(isAdmin || user.id === viewerId) && (
          <button
            title="Edit user"
            aria-label="Edit user"
            onClick={() => onEdit(user)}
            className="rounded p-1.5 text-navy/70 hover:bg-surface-raised hover:text-navy transition-colors"
          >
            <Pencil className="h-4 w-4" />
          </button>
        )}
        {/* SA #3412: no Deactivate on your own row (the API refuses it too) */}
        {isAdmin && user.id !== viewerId && (
          <button
            title={user.status === "ACTIVE" ? "Deactivate" : "Activate"}
            aria-label={`${user.status === "ACTIVE" ? "Deactivate" : "Activate"} ${user.username}`}
            onClick={() => onToggleStatus(user)}
            disabled={statusPending}
            className={cn(
              "rounded p-1.5 transition-colors disabled:opacity-50",
              user.status === "ACTIVE"
                ? "text-success hover:bg-success-bg"
                : "text-navy/30 hover:bg-surface-raised hover:text-navy",
            )}
          >
            {user.status === "ACTIVE" ? (
              <ToggleRight className="h-4 w-4" />
            ) : (
              <ToggleLeft className="h-4 w-4" />
            )}
          </button>
        )}
        {/* a super admin with no business chosen has no tenant to set access in */}
        {isAdmin && user.role === "OPERATOR" && hasTenant && (
          <button
            title="Feature access"
            aria-label={`Feature access for ${user.username}`}
            onClick={() => setFeatureOpen(true)}
            className="flex items-center gap-1 rounded p-1.5 text-xs text-navy/70 hover:bg-surface-raised hover:text-navy transition-colors"
          >
            <SlidersHorizontal className="h-4 w-4" /> Access
          </button>
        )}
        {isAdmin && user.role === "TENANT_ADMIN" && (
          <span className="max-w-[10rem] text-right text-xs leading-tight text-navy/60">
            Admins always have full access.
          </span>
        )}
      </div>
      {featureOpen && (
        <OperatorPermissionsDialog user={user} onClose={() => setFeatureOpen(false)} />
      )}
    </td>
  );
}
