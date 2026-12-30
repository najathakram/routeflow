"use client";

import * as React from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Button, Modal, useOptionalToast } from "@routeflow/ui/web";
import {
  API_ERROR_CODES,
  PERMISSION_GROUPS,
  type OperatorPermissionGroup as Group,
  type OperatorPermissionsView,
} from "@routeflow/types";
import { ownedErrorLine, ownedErrorToast } from "@/lib/read-only-refusal";
import { useOperatorPermissions, useSetOperatorPermissions } from "@/lib/api/operator-permissions";
import { useFleetAccess } from "@/lib/api/addons";
import { useTenantFeatures } from "@/lib/tenant-features";
import { MiniSwitch } from "./MiniSwitch";
import { STAFF_ACCESS_COPY, type GivenAccess } from "@/lib/staff-access";
import { StaffAccessChoice } from "./StaffAccessChoice";

const COPY = {
  shadow:
    "Turning a group off is recorded now. It takes full effect when access control is switched on for your business.",
  live: "Changes take effect right away.",
  stops: "Already stops today:",
  locked: "Always on for now.",
  conflict:
    "Someone else changed this person's access. Your changes are still here. Check them and save again.",
  notOperator: "This person is no longer an operator, so there are no feature switches to set.",
  gone: "This person is no longer on your team.",
  reload: "Reload the page and try again.",
  generic: "Couldn't save. Try again.",
  loadFailed: "Couldn't load feature access. Try again.",
} as const;

const INFO = new Map(PERMISSION_GROUPS.map((g) => [g.key, g]));
const label = (g: Group) => INFO.get(g)?.label ?? g;

/**
 * W-2235 (W-1496 ruling, G8): groups whose surfaces exist only with the fleet add-on (recurring_routes or order_delivery).
 * Display only: a hidden group is simply not drawn and not sent, so the server keeps its stored state. Any group not listed
 * here is always drawn.
 */
const NEEDS_FLEET: ReadonlySet<Group> = new Set<Group>(["DISPATCH"]);

/** `status` and `body.code` of a refused request; the server's message text is never read (L-442). */
function refusal(err: unknown): { status?: number; code?: string } {
  const r = (err as { response?: { status?: number; data?: { code?: unknown } } } | null)?.response;
  return { status: r?.status, code: typeof r?.data?.code === "string" ? r.data.code : undefined };
}

/**
 * "Feature access": one switch per group the server says is editable, a fixed row per locked group, nothing for any
 * other group. The picks are only the groups this admin CHANGED, so a conflict replays exactly those onto the refetched
 * set. Save is explicit; the dialog never PUTs twice on its own.
 */
export function OperatorPermissionsDialog({
  user,
  onClose,
}: {
  user: { id: string; username: string };
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const toast = useOptionalToast()?.toast;
  const query = useOperatorPermissions(user.id);
  const save = useSetOperatorPermissions(user.id);
  const [changes, setChanges] = React.useState<Partial<Record<Group, boolean>>>({});
  const [picked, setPicked] = React.useState<Partial<GivenAccess>>({}); // W-3531: this admin's own choice
  const [notice, setNotice] = React.useState<string | null>(null);
  const view = query.data;
  // The add-on read shares the dialog's pending pattern: wait (Loading…) so no click lands on a group about to vanish.
  // A failed read counts as known: `useFleetAccess` then shows every group (fail open on display only).
  const featuresLoading = useTenantFeatures().isLoading;
  const { fleet } = useFleetAccess();
  const shown = (g: Group) => fleet || !NEEDS_FLEET.has(g);

  /** The person is gone or no longer an operator: say so, close, and refresh the team list. */
  const closeGone = React.useCallback(
    (text: string, err: unknown) => {
      if (toast) ownedErrorToast(toast, err, () => ({ title: text, variant: "error" }));
      void qc.invalidateQueries({ queryKey: ["users"] });
      onClose();
    },
    [toast, qc, onClose],
  );

  const loadErr = query.error ? refusal(query.error) : null;
  React.useEffect(() => {
    if (!loadErr) return;
    if (loadErr.status === 404) closeGone(COPY.gone, query.error);
    else if (loadErr.code === API_ERROR_CODES.PERMISSIONS_TARGET_NOT_OPERATOR)
      closeGone(COPY.notOperator, query.error);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- run once per failed read
  }, [query.error]);

  if (!view || featuresLoading) {
    return (
      <Modal open onClose={onClose} title={`Feature access for ${user.username}`} {...SHEET}>
        <div className="py-6 text-sm text-navy/70">
          <p>{query.isError ? COPY.loadFailed : "Loading…"}</p>
          {query.isError && (
            <Button
              variant="secondary"
              type="button"
              className="mt-3"
              onClick={() => void query.refetch()}
            >
              Try again
            </Button>
          )}
        </div>
      </Modal>
    );
  }

  const held = new Set<Group>(view.groups);
  const isOn = (g: Group) => changes[g] ?? held.has(g);
  const editable = view.editable.filter(shown);
  const locked = view.locked.filter(shown);
  // Display only: Counter sits right after Selling & orders; the order sent to the server is unchanged.
  const drawnRows: Group[] = editable.filter((g) => g !== "COUNTER");
  if (editable.includes("COUNTER")) drawnRows.splice(drawnRows.indexOf("ORDERS") + 1, 0, "COUNTER");
  const changed = editable.filter((g) => changes[g] !== undefined && changes[g] !== held.has(g));
  const offered = !!view.access;
  const stored = { access: view.access ?? "EVERYTHING", mayChangePrices: view.mayChangePrices };
  const given: GivenAccess = { ...stored, ...picked };
  const { access, mayChangePrices } = given;
  const accessChanged = access !== stored.access;
  const pricesChanged = access !== "EVERYTHING" && mayChangePrices !== stored.mayChangePrices;
  const off = changed.filter((g) => !isOn(g)).map(label);
  const on = changed.filter(isOn).map(label);
  if (pricesChanged) (mayChangePrices ? on : off).push(STAFF_ACCESS_COPY.prices.label);

  const toggle = (g: Group) => {
    setNotice(null);
    setChanges((c) => {
      const next = { ...c };
      if (!isOn(g) === held.has(g)) delete next[g];
      else next[g] = !isOn(g);
      return next;
    });
  };

  const submit = () => {
    setNotice(null);
    const drawn = [...editable, ...locked];
    const sent = { ...(accessChanged && { access }), ...(pricesChanged && { mayChangePrices }) };
    const granted = [...editable.filter(isOn), ...locked];
    save.mutate(
      { drawn, granted, expectedVersion: view.version, ...sent },
      {
        onSuccess: () => {
          void qc.invalidateQueries({ queryKey: ["users"] });
          onClose();
        },
        onError: async (err) => {
          const { status, code } = refusal(err);
          if (status === 409 && code === API_ERROR_CODES.PERMISSIONS_VERSION_CONFLICT) {
            const fresh = (await query.refetch()).data as OperatorPermissionsView | undefined;
            if (fresh) {
              const stillEditable = new Set(fresh.editable);
              setChanges((c) =>
                Object.fromEntries(
                  Object.entries(c).filter(([g]) => stillEditable.has(g as Group)),
                ),
              );
            }
            setNotice(COPY.conflict);
          } else if (status === 400 && code === API_ERROR_CODES.PERMISSIONS_TARGET_NOT_OPERATOR) {
            closeGone(COPY.notOperator, err);
          } else if (status === 404) {
            closeGone(COPY.gone, err);
          } else if (status === 400 && code === API_ERROR_CODES.PERMISSIONS_GRANTED_NOT_DRAWN) {
            setNotice(COPY.reload);
          } else {
            setNotice(ownedErrorLine(err, () => COPY.generic));
          }
        },
      },
    );
  };

  const row = (g: Group, fixed: boolean) => {
    const info = INFO.get(g);
    const actions = view.enforcedNow.find((e) => e.group === g)?.actions ?? [];
    return (
      <li
        key={g}
        data-testid={`permission-row-${g}`}
        className="flex items-start justify-between gap-4 py-3"
      >
        <div className="min-w-0">
          <p className="font-medium text-navy">{label(g)}</p>
          {info && <p className="text-xs text-navy/70">{info.description}</p>}
          {fixed ? (
            <p className="mt-1 text-xs text-navy/70">{COPY.locked}</p>
          ) : actions.length > 0 ? (
            <div className="mt-1 text-xs text-navy/80">
              <p className="font-medium">{COPY.stops}</p>
              <ul className="list-disc pl-4">
                {actions.map((a) => (
                  <li key={a}>{a}</li>
                ))}
              </ul>
            </div>
          ) : null}
        </div>
        {!fixed && (
          <MiniSwitch
            checked={isOn(g)}
            onToggle={() => toggle(g)}
            ariaLabel={label(g)}
            description={[
              info?.description,
              actions.length > 0 && `${COPY.stops} ${actions.join(", ")}`,
            ]
              .filter(Boolean)
              .join(" ")}
          />
        )}
      </li>
    );
  };

  return (
    <Modal
      open
      onClose={onClose}
      title={`Feature access for ${user.username}`}
      {...SHEET}
      footer={
        <div className="flex w-full flex-col gap-2">
          {notice && (
            <p role="alert" className="rounded-md bg-warning-bg px-3 py-2 text-sm text-navy">
              {notice}
            </p>
          )}
          {(off.length > 0 || on.length > 0 || accessChanged) && (
            <div className="text-xs text-navy/80">
              {accessChanged && <p>{`Access: ${STAFF_ACCESS_COPY.choices[access].label}`}</p>}
              {off.length > 0 && <p>{`Turning off: ${off.join(", ")}`}</p>}
              {on.length > 0 && <p>{`Turning on: ${on.join(", ")}`}</p>}
            </div>
          )}
          <div className="flex justify-end gap-3">
            <Button variant="secondary" type="button" onClick={onClose}>
              Cancel
            </Button>
            <Button
              type="button"
              onClick={submit}
              disabled={changed.length === 0 && !accessChanged && !pricesChanged}
              loading={save.isPending}
            >
              Save
            </Button>
          </div>
        </div>
      }
    >
      {offered && (
        <StaffAccessChoice
          value={given}
          onChange={(change) => {
            setNotice(null);
            setPicked((p) => ({ ...p, ...change }));
          }}
        />
      )}
      {/* The switches keep their states while a ready-made access stands in for them. */}
      <div hidden={offered && access !== "EVERYTHING"} className={offered ? "mt-4" : undefined}>
        <p className="text-sm text-navy/80">{view.mode === "live" ? COPY.live : COPY.shadow}</p>
        <ul className="mt-2 divide-y divide-surface-border">
          {drawnRows.map((g) => row(g, false))}
          {locked.map((g) => row(g, true))}
        </ul>
      </div>
    </Modal>
  );
}

/** Below `sm` the centred dialog becomes a full-height sheet (the body scrolls, the footer stays); from `sm` it is the house dialog. */
const SHEET = {
  className:
    "max-sm:inset-0 max-sm:h-[100dvh] max-sm:max-h-none max-sm:max-w-none max-sm:translate-x-0 max-sm:translate-y-0 max-sm:rounded-none",
} as const;
