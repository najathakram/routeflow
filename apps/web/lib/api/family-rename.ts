import { useOptionalToast, type ToastData } from "@routeflow/ui/web";
import type { FamilyRenameDto } from "@routeflow/types";
import { apiClient } from "@/lib/api-client";
import { genericToastCopy, LONG_TOAST_MS } from "@/lib/generic-toast-copy";
import { ownedErrorToast } from "@/lib/read-only-refusal";

/** Set to 0 by the spec. */
export const rateLimit = { waitMs: 10_000 };
/** 90 small families in a minute can meet the server's rate limit, which writes nothing: wait and send it again. */
export async function post<T>(url: string, body: unknown): Promise<T> {
  for (let left = 7; ; left--) {
    try {
      // the same request again
      return (await apiClient.post<T>(url, body)).data;
    } catch (err) {
      const status = (err as { response?: { status?: number } } | null)?.response?.status;
      if (status !== 429 || !left) throw err;
      await new Promise((go) => setTimeout(go, rateLimit.waitMs));
    }
  }
}

type Kept = Array<{ id: string; name: string; reason: string }>;

/** The one Undo loop for a press on product families, 200 products a call: each part as it is done, and what stayed. */
export async function* undoFamilyPress(linkId: string) {
  let after: string | null = null;
  do {
    const part: { done: string[]; kept: Kept; next: string | null } = await post(
      "/products/family-links/undo",
      { linkId, ...(after && { after }) },
    );
    yield part;
    after = part.next;
  } while (after);
}

const count = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
/** The first 5; the family's page lists every flavor. */
const list = (of: Array<{ name: string }>) => {
  const first = of.slice(0, 5).map((p) => p.name);
  return `${first.join(", ")}${of.length > 5 ? `, and ${of.length - 5} more on the family's page` : ""}.`;
};

/** W-3743: the note after a family's rename: how many flavor names changed too, with Undo, and which stayed. */
export function useFamilyRenameNote(refresh: () => void) {
  const show = useOptionalToast()?.toast;
  const toast = (data: Omit<ToastData, "id">) => show?.({ duration: LONG_TOAST_MS, ...data });

  const undo = async (linkId: string) => {
    try {
      const stayed: Kept = [];
      for await (const { kept } of undoFamilyPress(linkId)) stayed.push(...kept);
      if (!stayed.length) return toast({ variant: "success", title: "The old names are back" });
      toast({
        variant: "warning",
        title: `${count(stayed.length, "name")} stayed`,
        description: `Changed again since, or the old name is taken: ${list(stayed)}`,
      });
    } catch (err) {
      ownedErrorToast(toast, err, () => ({
        variant: "error",
        title: "Couldn't put every name back",
        description: genericToastCopy(err),
        action: { label: "Try again", onClick: () => void undo(linkId) },
      }));
    } finally {
      refresh();
    }
  };

  return ({ linkId, changed, kept }: FamilyRenameDto) => {
    if (!changed && !kept.length) return;
    const stayed = `stayed as ${kept.length === 1 ? "it was" : "they were"}`;
    const lead = changed ? `${kept.length} ${stayed}: ` : "";
    toast({
      variant: "info",
      title: `${count(changed || kept.length, "flavor name")} ${changed ? "changed too" : stayed}`,
      description: kept.length ? lead + list(kept) : undefined,
      action: linkId ? { label: "Undo", onClick: () => void undo(linkId) } : undefined,
    });
  };
}
