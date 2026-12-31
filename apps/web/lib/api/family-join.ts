import { useQueryClient } from "@tanstack/react-query";
import { useOptionalToast, type ToastData } from "@routeflow/ui/web";
import type { FamilyJoinDto, FamilyRef } from "@routeflow/types";
import { apiClient } from "@/lib/api-client";
import { genericToastCopy, LONG_TOAST_MS } from "@/lib/generic-toast-copy";
import { newClientId } from "@/lib/new-client-id";
import { ownedErrorToast } from "@/lib/read-only-refusal";
import { invalidateProductSet } from "./product-set";

export type UnsureProduct = FamilyJoinDto["unsure"][number];

/** Why a new product stayed on its own, for the note after a create and after an import. */
export const whyAlone = ({ why, families }: UnsureProduct): string =>
  ({
    families: "More than one family fits.",
    pack: `Its box size isn't the usual one in ${families[0].name}.`,
    name: `Its name doesn't clearly say it's a flavor of ${families[0].name}.`,
    failed: `It couldn't be added to ${families[0].name}.`,
  })[why];

/** W-3743: what a new product's family note offers. The product itself stays, whatever is pressed. */
export function useFamilyJoin() {
  const qc = useQueryClient();
  const show = useOptionalToast()?.toast;
  const toast = (data: Omit<ToastData, "id">) => show?.(data);
  const fail = (err: unknown, title: string) =>
    ownedErrorToast(toast, err, () => ({
      variant: "error",
      title,
      description: genericToastCopy(err),
    }));

  /** Takes a whole link back, 200 products a call. True when it ran to the end. */
  const undo = async (linkId: string): Promise<boolean> => {
    const kept: Array<{ name: string; reason: string }> = [];
    try {
      let after: string | null = null;
      do {
        const { data }: { data: { kept: typeof kept; next: string | null } } = await apiClient.post(
          "/products/family-links/undo",
          { linkId, after: after ?? undefined },
        );
        kept.push(...data.kept);
        after = data.next;
      } while (after);
      toast(
        kept.length
          ? {
              variant: "warning",
              title: `${kept.length} stayed in the family`,
              description: kept.map((k) => `${k.name}: ${k.reason}`).join(" "),
              duration: LONG_TOAST_MS,
            }
          : { variant: "success", title: "Taken out of the family" },
      );
      return true;
    } catch (err) {
      fail(err, "Couldn't undo that");
      return false;
    } finally {
      invalidateProductSet(qc);
    }
  };

  const added = (family: FamilyRef, linkId: string) =>
    toast({
      variant: "success",
      title: `Added to ${family.name}`,
      duration: 8000,
      action: { label: "Undo", onClick: () => void undo(linkId) },
    });

  /** The family a person chose. True when the product is in it. */
  const add = async ({ id, flavor }: UnsureProduct, family: FamilyRef): Promise<boolean> => {
    const linkId = newClientId();
    try {
      const { data } = await apiClient.post("/products/bulk-assign-parent", {
        parentProductId: family.id,
        linkId,
        assignments: [{ id, variantName: flavor, seenParentId: null }],
      });
      const refused = data.failed[0]?.reason;
      if (refused) {
        toast({ variant: "error", title: `Not added to ${family.name}`, description: refused });
      } else added(family, linkId);
      return !refused;
    } catch (err) {
      fail(err, `Couldn't add it to ${family.name}`);
      return false;
    } finally {
      invalidateProductSet(qc);
    }
  };

  /** The note after one new product. */
  const note = (result: FamilyJoinDto | undefined) => {
    result?.joined.forEach(({ family }) => added(family, result.linkId));
    result?.unsure.forEach((p) =>
      toast({
        variant: "info",
        title: `${p.name} is on its own`,
        description: whyAlone(p),
        duration: LONG_TOAST_MS,
        actions: p.families.map((f) => ({
          label: `Add to ${f.name}`,
          onClick: () => void add(p, f),
        })),
      }),
    );
  };
  return { undo, add, note };
}
