import * as React from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { flavorInName } from "@routeflow/pricing";
import { API_ERROR_CODES } from "@routeflow/types";
import { useToast } from "@routeflow/ui/web";
import { apiClient } from "@/lib/api-client";
import { outcomeUnknown } from "@/lib/credit-note-error-copy";
import { FORMULA_LEAD } from "@/lib/export";
import { genericToastCopy } from "@/lib/generic-toast-copy";
import { groupAssignErrorCopy } from "@/lib/group-assign-error-copy";
import { newClientId } from "@/lib/new-client-id";
import { ownedErrorToast } from "@/lib/read-only-refusal";
import { post, undoFamilyPress } from "./family-rename";
import { chunkIds, invalidateProductSet, type BulkAssignParentResult } from "./products";

/** One ticked line: a family to make (or, with `familyId`, to add to) and the products that join it. */
export interface FamilyOrder {
  id: string;
  name: string;
  familyId?: string;
  products: Array<{ id: string; name: string }>;
}
export interface FamilyOutcome {
  /** Empty when nothing was done. */
  text: string;
  /** What stayed out, by name, and why. */
  left: Array<{ name: string; reason: string }>;
}
interface LastLink {
  linkId: string;
  at: string;
  families: number;
  products: number;
}

export const familyCount = (n: number): string => `${n} ${n === 1 ? "family" : "families"}`;
export const productCount = (n: number): string => `${n} product${n === 1 ? "" : "s"}`;

/** The product's own flavor beside its whole name. One the server refuses is left out: the whole name says it. */
const flavorOf = (name: string): string => {
  const flavor = flavorInName(name) ?? "";
  return FORMULA_LEAD.test(flavor) || flavor.length > 200 ? "" : flavor;
};

/** A "no" to this one family. Anything else (no answer, signed out, read-only) would meet the next one too. */
const isRefusal = (err: unknown): boolean =>
  [400, 404, 409, 422].includes(
    (err as { response?: { status?: number } } | null)?.response?.status ?? 0,
  );

/**
 * W-3743: makes product families one request at a time, all under one link id, and takes the last press back. Leaving
 * the page stops it after the request that runs: what is done stays, and the next press goes on. Lines saved as names
 * stay saved: a family counts first, and after the Undo they count again.
 */
export function useFamilyLinks(isOn: boolean) {
  const qc = useQueryClient();
  const { toast } = useToast();
  const last = useQuery<LastLink | null>({
    queryKey: ["products", "family-links", "last"], // read again with the products, after each change of them
    queryFn: () => apiClient.get("/products/family-links/last").then((r) => r.data.last ?? null),
    enabled: isOn,
  });
  const [running, setRunning] = React.useState<{ what: "make" | "undo"; text: string }>();
  const [outcome, setOutcome] = React.useState<FamilyOutcome>();
  /** The press this page made or took back last: its Undo stays, also when the newest press can't be read. */
  const pressed = React.useRef<string>(undefined);
  const isHere = React.useRef(true);
  React.useEffect(() => {
    isHere.current = true;
    return () => void (isHere.current = false);
  }, []);

  const fail = (err: unknown, title: string, again: string) =>
    ownedErrorToast(toast, err, () => ({
      variant: "error",
      title,
      description: outcomeUnknown(err)
        ? `The connection was lost. What is done stays. ${again}`
        : genericToastCopy(err),
    }));
  const finish = (result: FamilyOutcome) => {
    invalidateProductSet(qc);
    setRunning(undefined);
    setOutcome(result.text || result.left.length ? result : undefined);
  };

  /** Answers the ids of the orders that are done, not of a refused one. */
  const make = async (orders: FamilyOrder[]): Promise<string[]> => {
    const linkId = (pressed.current = newClientId());
    const done: string[] = [];
    const ready = new Set<string>();
    const left: FamilyOutcome["left"] = [];
    setOutcome(undefined);
    for (const [i, order] of orders.entries()) {
      if (!isHere.current) break;
      setRunning({ what: "make", text: `Making families: ${i} of ${orders.length}` });
      const nameOf = new Map(order.products.map((p) => [p.id, p.name]));
      let familyId = order.familyId;
      try {
        for (const ids of chunkIds([...nameOf.keys()])) {
          // one after another: the second part needs the family
          const answer = await post<BulkAssignParentResult & { family: { id: string } }>(
            "/products/bulk-assign-parent",
            {
              linkId,
              ...(familyId ? { parentProductId: familyId } : { familyName: order.name }),
              assignments: ids.map((id) => ({
                id,
                variantName: flavorOf(nameOf.get(id)!),
                seenParentId: null,
              })),
            },
          );
          const family = answer.family.id;
          familyId = family;
          if (answer.succeeded.some((id) => id !== family)) ready.add(family);
          left.push(
            ...answer.failed.map((f) => ({ name: nameOf.get(f.id) ?? "", reason: f.reason })),
          );
        }
        done.push(order.id);
      } catch (err) {
        if (!isRefusal(err)) {
          fail(err, "Couldn't make every family", "Press the button again for the rest.");
          break;
        }
        const { code } = (err as { response: { data?: { code?: string } } }).response.data ?? {};
        const reason =
          code === API_ERROR_CODES.NAME_TAKEN
            ? `There is already a product called "${order.name}". Give the family another name.`
            : (groupAssignErrorCopy(err, order.products) ?? genericToastCopy(err));
        left.push({ name: order.name, reason });
      }
    }
    const text = `${familyCount(ready.size)} ${ready.size === 1 ? "is" : "are"} ready.`;
    finish({ text: ready.size ? text : "", left });
    return done;
  };

  const undo = async ({
    linkId,
    products,
  }: Pick<LastLink, "linkId" | "products">): Promise<boolean> => {
    const left: FamilyOutcome["left"] = [];
    let back = 0;
    let none = "Nothing was left to undo.";
    let isWhole = true;
    setOutcome(undefined);
    pressed.current = linkId;
    const say = () =>
      setRunning({ what: "undo", text: `${Math.min(back, products)} of ${products} taken back` });
    try {
      say();
      for await (const { done, kept } of undoFamilyPress(linkId)) {
        back += done.length;
        left.push(...kept.map(({ name, reason }) => ({ name, reason })));
        if (!isHere.current) break;
        say();
      }
    } catch (err) {
      fail(err, "Couldn't undo everything", "Press Undo again for the rest.");
      none = "";
      isWhole = false;
    }
    const text = `${productCount(back)} ${back === 1 ? "is back where it was" : "are back where they were"}.`;
    finish({ text: back ? text : left.length ? "" : none, left });
    return isWhole; // to its end, whatever stayed
  };

  const isLastUnread = last.isError && (!last.data || last.data.linkId !== pressed.current);
  return {
    /** Not the one read before, when the newest can't be read: Undo would take back another press. */
    last: isLastUnread ? undefined : (last.data ?? undefined),
    isLastUnread,
    readLast: () => void last.refetch(),
    /** The last press may be another one by now. */
    isReadingLast: last.isFetching,
    running,
    outcome,
    make,
    undo,
  };
}
