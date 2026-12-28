import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import { useOptionalToast } from "@routeflow/ui/web";
import type { OrderGoodsOut } from "@routeflow/types";
import { apiClient } from "../api-client";
import * as goodsOut from "../goods-already-out";
import { useDeniedGroups } from "./my-permissions";
import { useStockAvailability } from "./stock-availability";

const read = (path: string) =>
  apiClient
    .get<OrderGoodsOut[]>(`${path}/goods-out`)
    .then((r) => (Array.isArray(r.data) ? r.data : []));
/** What the open page says, so its save can say its own number. */
const said = new Map<string, goodsOut.GoodsOutNote[]>();

/** W-3158: the notes for an open edit page; `path` null = no delivered order behind it. */
export function useGoodsOut(
  path: string | null,
  stored: readonly goodsOut.StoredLine[],
  lines: readonly goodsOut.EditedLine[],
) {
  // gcTime 0: the next edit never opens on the counts from before a save
  const { data } = useQuery({
    queryKey: ["goods-out", path],
    queryFn: () => read(path!),
    enabled: !!path,
    gcTime: 0,
  });
  const notes = path && data ? goodsOut.goodsOutNotes(data, stored, lines) : [];
  const stock = useStockAvailability({ productIds: notes.map((n) => n.productId), mode: "edit" });
  const mayCount = !useDeniedGroups().includes("CATALOG");
  React.useEffect(() => {
    if (path) said.set(path, notes);
    return () => void (path && said.delete(path));
  });
  return notes.map((n) => {
    const onHand = stock.data?.items.find((i) => i.productId === n.productId)?.availablePieces;
    return { ...n, words: goodsOut.goodsOutWords(n, onHand, mayCount) };
  });
}

/** After a save: where it moved another number than the note said (a return came in meanwhile), say the save's own. */
export function useSayGoodsOut() {
  const toast = useOptionalToast()?.toast;
  return async (path: string) => {
    const notes = said.get(path);
    if (!notes?.length) return;
    const now = await read(path).catch(() => []); // the save stands; only this extra read failed
    for (const n of notes) {
      const booked = now.find((g) => g.productId === n.productId)?.booked;
      const left = goodsOut.round3((booked ?? NaN) - n.booked);
      if (booked !== undefined && left !== n.left)
        toast?.({
          title: `Saved. ${n.name}: ${Math.abs(left)} ${left < 0 ? "went back to" : "left"} your stock. The note said ${n.left} would leave.`,
          variant: "warning",
          duration: 15000,
        });
    }
  };
}
