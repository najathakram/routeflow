"use client";

import * as React from "react";
import { API_ERROR_CODES } from "@routeflow/types";
import { superAdminClient } from "@/lib/admin-api";

/** The words for each refusal, keyed by its code. */
function refusalText(err: unknown, wanted: string, fallback: string): string {
  const body = (err as { response?: { data?: { code?: string; reason?: string } } })?.response
    ?.data;
  const code = body?.code;
  if (code === API_ERROR_CODES.WORKSPACE_ID_TAKEN) {
    return `Another business uses ${wanted}. Try another ID.`;
  }
  if (code === API_ERROR_CODES.WORKSPACE_ID_BUSINESS_IN_USE) {
    return "This business already has customers or orders, so changing the ID would break their links. This isn't available yet.";
  }
  if (code === API_ERROR_CODES.WORKSPACE_ID_INVALID) {
    if (body?.reason === "reserved") return `${wanted} is reserved. Try another ID.`;
    if (body?.reason === "test") {
      return "Test names are only for test businesses, and a test business keeps one. Try another ID.";
    }
    if (body?.reason === "shape") {
      return "Use 3 to 30 letters, numbers and hyphens, starting with a letter or number.";
    }
    return "This ID can't be used. Try another ID.";
  }
  return fallback;
}

const BUTTON = "!min-h-[44px] w-full rounded-lg px-4 text-sm font-semibold sm:w-auto";

/** W-2916: the Workspace ID on Business details, with Change for a business nobody has used yet. */
export function WorkspaceIdRow({
  tenantId,
  slug,
  onChanged,
}: {
  tenantId: string;
  slug: string;
  /** Given the ID the server now holds. */
  onChanged: (slug: string) => void;
}) {
  const [editing, setEditing] = React.useState(false);
  const [value, setValue] = React.useState("");
  const [check, setCheck] = React.useState<{ free: boolean; text: string } | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [done, setDone] = React.useState<string | null>(null);

  const url = `/platform-admin/tenants/${tenantId}/workspace-id`;
  const wanted = value.trim().toLowerCase();

  React.useEffect(() => {
    setCheck(null);
    if (!editing || wanted.length < 3 || wanted === slug) return;
    let stale = false;
    const timer = setTimeout(() => {
      superAdminClient
        .patch(url, { slug: wanted, dryRun: true })
        .then(() => !stale && setCheck({ free: true, text: `${wanted} is free.` }))
        .catch((err) => {
          const text = refusalText(err, wanted, "");
          if (!stale && text) setCheck({ free: false, text });
        });
    }, 400);
    return () => {
      stale = true;
      clearTimeout(timer);
    };
  }, [editing, wanted, slug, url]);

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      const { data } = await superAdminClient.patch(url, { slug: wanted });
      setEditing(false);
      // The server already holding another ID than the page shows also counts: an earlier answer was lost.
      if (data.changed || data.slug !== slug) {
        const emailed: string[] = data.emailedTo ?? [];
        setDone(
          `Changed to ${data.slug}. ` +
            (emailed.length
              ? `We emailed ${emailed.join(", ").replace(/\*\*\*/g, "•••")}. Tell everyone else too.`
              : `Tell them, drivers and staff too: they sign in with ${data.slug} from now on.`),
        );
        onChanged(data.slug);
      }
    } catch (err) {
      setCheck({ free: false, text: refusalText(err, wanted, "Couldn't save. Try again.") });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mb-6 text-sm">
      <div className="flex min-h-[44px] flex-wrap items-center justify-between gap-2">
        <span className="text-slate-400">Workspace ID</span>
        <span className="flex min-w-0 items-center gap-3">
          <span className="break-all font-mono text-white">{slug}</span>
          {!editing && (
            <button
              type="button"
              onClick={() => {
                setValue("");
                setDone(null);
                setEditing(true);
              }}
              className="!min-h-[44px] min-w-[44px] font-semibold text-indigo-400 hover:text-indigo-300"
            >
              Change
            </button>
          )}
        </span>
      </div>
      {done && (
        <p role="status" className="text-green-400">
          {done}
        </p>
      )}
      {editing && (
        <form onSubmit={save} className="mt-2 flex flex-col gap-2">
          <label htmlFor="new-workspace-id" className="text-xs text-slate-400">
            New Workspace ID
          </label>
          <input
            id="new-workspace-id"
            autoFocus
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            maxLength={30}
            value={value}
            onChange={(e) => setValue(e.target.value)}
            className="min-h-[44px] w-full rounded border border-slate-700 bg-slate-800 px-3 font-mono text-base text-white focus:outline-none focus:ring-1 focus:ring-indigo-500 sm:text-sm"
          />
          {check && (
            <p role="status" className={check.free ? "text-green-400" : "text-red-400"}>
              {check.text}
            </p>
          )}
          <p className="text-xs text-slate-400">They&apos;ll sign in with the new ID.</p>
          <div className="flex flex-col gap-2 sm:flex-row">
            <button
              type="submit"
              disabled={busy || !wanted}
              className={`${BUTTON} bg-indigo-600 text-white hover:bg-indigo-500 disabled:opacity-50`}
            >
              {busy ? "Saving…" : "Save"}
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => setEditing(false)}
              className={`${BUTTON} text-slate-300 ring-1 ring-slate-500 hover:bg-slate-700`}
            >
              Cancel
            </button>
          </div>
        </form>
      )}
    </div>
  );
}
