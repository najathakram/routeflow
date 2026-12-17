"use client";

import { Pencil, ToggleLeft, ToggleRight } from "lucide-react";
import { cn } from "@routeflow/ui/web";
import type { AppUser } from "@/lib/api/users";

/** The team table's row-action cell: Edit (own row or admin) and Activate/Deactivate (admin, never your own row). */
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
  return (
    <td className="px-4 py-3 sticky right-0 shadow-[-6px_0_6px_-6px_rgba(15,23,42,0.25)] bg-white">
      <div className="flex items-center gap-1 justify-end">
        {(isAdmin || user.id === viewerId) && (
          <button
            title="Edit user"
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
      </div>
    </td>
  );
}
