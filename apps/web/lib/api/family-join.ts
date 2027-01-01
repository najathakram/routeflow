import * as React from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useOptionalToast, type ToastData } from "@routeflow/ui/web";
import { displayProductName, type FamilyJoinDto, type FamilyRef } from "@routeflow/types";
import { apiClient } from "@/lib/api-client";
import { genericToastCopy, LONG_TOAST_MS } from "@/lib/generic-toast-copy";
import { moveNote } from "@/lib/kept-labels-copy";
import { newClientId } from "@/lib/new-client-id";
import { ownedErrorToast } from "@/lib/read-only-refusal";
import { auditHistoryKey } from "./audit";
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

  const moving = React.useRef(new Set<string>());
  /**
   * W-3607: one product out of its family, or `back` into it: the write behind "Variant of" on the product page. Not
   * `add`: that refuses a family that is sold itself and has no other flavor, and a product that is switched off, and it
   * takes the Undo of the families made in bulk. Reads first, so a move somebody else made meanwhile stays.
   */
  const move = async (id: string, family: FamilyRef, back: boolean): Promise<void> => {
    if (moving.current.has(id)) return;
    moving.current.add(id);
    const failed = back
      ? `Couldn't add it to ${family.name}`
      : "Couldn't take it out of the family";
    await send(failed, async () => {
      const { data: now } = await apiClient.get(`/products/${id}`);
      const name = displayProductName(now);
      if ((now.parentProductId ?? null) !== (back ? null : family.id)) {
        const description = `${name} was moved already. Its own page shows where it is now.`;
        return void toast({ variant: "warning", title: "Nothing was changed", description });
      }
      const parentProductId = back ? family.id : null;
      const { data } = await apiClient.patch(`/products/${id}`, { parentProductId });
      void qc.invalidateQueries({ queryKey: auditHistoryKey("Product", id) });
      toast({
        variant: "success",
        title: `${name} was ${back ? "added to" : "taken out of"} the family ${family.name}`,
        description: moveNote(data, back ? family.name : null) ?? undefined,
        ...(!back && { action: { label: "Undo", onClick: () => void move(id, family, true) } }),
      });
    });
    moving.current.delete(id);
  };
  const takeOut = (id: string, family: FamilyRef) => void move(id, family, false);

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
  return { add, note, takeOut };
}
