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
    box: "It has no box size yet.",
    pack: `Its box size isn't the usual one in ${families[0].name}.`,
    name: `Its name doesn't clearly say it's a flavor of ${families[0].name}.`,
    taken: `${families[0].name} already has a product with this name.`,
    failed: `It couldn't be added to ${families[0].name}.`,
  })[why];

/** The families it can be added to: none when its family has that name already. */
export const familiesFor = ({ why, families }: UnsureProduct): FamilyRef[] =>
  why === "taken" ? [] : families;

/** W-3743: what a new product's family note offers. The product itself stays, whatever is pressed. */
export function useFamilyJoin() {
  const qc = useQueryClient();
  const show = useOptionalToast()?.toast;
  const toast = (data: Omit<ToastData, "id">) => show?.({ duration: LONG_TOAST_MS, ...data });
  /** One request; what fails says so and can be pressed again. */
  const send = async (title: string, run: () => Promise<void>): Promise<void> => {
    try {
      await run();
    } catch (err) {
      ownedErrorToast(toast, err, () => ({
        variant: "error",
        title,
        description: genericToastCopy(err),
        action: { label: "Try again", onClick: () => void send(title, run) },
      }));
    } finally {
      invalidateProductSet(qc);
    }
  };

  /** One product: one call, so not the loop of a whole press (useFamilyLinks). */
  const undo = (linkId: string, onOut?: () => void) =>
    send("Couldn't undo that", async () => {
      const { data } = await apiClient.post("/products/family-links/undo", { linkId });
      const [stayed]: Array<{ name: string; reason: string }> = data.kept;
      if (stayed) {
        const title = `${stayed.name} stayed in the family`;
        return void toast({ variant: "warning", title, description: stayed.reason });
      }
      onOut?.();
      toast({ variant: "success", title: "Taken out of the family" });
    });

  const added = (family: FamilyRef, linkId: string, onOut?: () => void) =>
    toast({
      variant: "success",
      title: `Added to the family ${family.name}`,
      action: { label: "Undo", onClick: () => void undo(linkId, onOut) },
    });

  /** The family a person chose. `onMove` hears its name when the product is in it, and nothing after its Undo. */
  const add = (
    { id, flavor }: UnsureProduct,
    family: FamilyRef,
    onMove?: (name?: string) => void,
  ): Promise<void> => {
    const linkId = newClientId();
    return send(`Couldn't add it to ${family.name}`, async () => {
      const { data } = await apiClient.post("/products/bulk-assign-parent", {
        parentProductId: family.id,
        linkId,
        assignments: [{ id, variantName: flavor, seenParentId: null }],
      });
      const refused = data.failed[0]?.reason;
      if (refused) {
        const title = `Not added to ${family.name}`;
        return void toast({ variant: "error", title, description: refused });
      }
      onMove?.(family.name);
      added(family, linkId, onMove);
    });
  };

  /** The note after one new product. */
  const note = (result: FamilyJoinDto | undefined) => {
    result?.joined.forEach(({ family }) => added(family, result.linkId));
    result?.unsure.forEach((p) =>
      toast({
        variant: "info",
        title: `${p.name} is on its own`,
        description: whyAlone(p),
        actions: familiesFor(p).map((f) => ({
          label: `Add to ${f.name}`,
          onClick: () => void add(p, f),
        })),
      }),
    );
  };
  return { add, note };
}
