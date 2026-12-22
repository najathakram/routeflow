"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import type { InvoiceEditPreview, ShippedCut, ShippedLineAnswerValue } from "@routeflow/types";
import { apiClient } from "@/lib/api-client";

export type ReviewBody = { id: string } & Record<string, unknown>;
type Answers = Record<string, ShippedLineAnswerValue>;

/** W-2582: "Back on the shelf" is the preset; the server has no default, so every cut is always sent. */
const PRESET: ShippedLineAnswerValue = "CAME_BACK";

/** Pieces this cut returns: what was billed and had left, less what stays (pieces the customer kept earlier stay kept). */
export const piecesBack = (c: ShippedCut) => Math.min(c.delivered, c.qtyBefore) - c.qtyAfter;

/**
 * One answer per cut line. The page's preview already priced "every line back" and "no line back"; a mixed set is asked
 * again with those answers. The query key IS the set, so only the reply for the answers on screen is ever read (an old one is
 * dropped). The picks sit in the query cache, so a second Review keeps them; the page drops them when it is left.
 */
export function useAnsweredPreview(
  body: ReviewBody,
  preview: InvoiceEditPreview,
  cuts: ShippedCut[],
) {
  const client = useQueryClient();
  // W-2583: by invoice alone, so a pick stays for every line still asked when the invoice moves on.
  const memory = ["invoice-edit-picks", body.id];
  const [picked, setPicked] = useState<Answers>(() => client.getQueryData<Answers>(memory) ?? {});
  const shippedLines = cuts.map((c) => ({
    orderItemId: c.orderItemId,
    answer: picked[c.orderItemId] ?? PRESET,
  }));
  // The page's preview priced both "same answer on every line" sets; only a mixed set is asked.
  const all = shippedLines[0]?.answer ?? PRESET;
  const priced = preview.saleEdit?.byAnswer[all];
  const ask = !!priced?.retryable || shippedLines.some((l) => l.answer !== all);
  const query = useQuery({
    // A memo given meanwhile changes `creditedBefore`, so a mixed set is asked again too.
    queryKey: ["invoice-edit-answers", body, shippedLines, preview.creditedBefore],
    queryFn: async () => {
      const { id, ...dto } = body;
      const res = await apiClient.post<InvoiceEditPreview>(`/invoices/${id}/edit-preview`, {
        ...dto,
        ...(shippedLines.length > 0 ? { shippedLines } : {}),
      });
      return res.data;
    },
    enabled: ask,
    retry: false,
    gcTime: 0,
    staleTime: 0,
  });
  // Priced for exactly these answers, both entries of `byAnswer` hold the one result.
  const answered = ask ? query.data?.saleEdit?.byAnswer[PRESET] : priced;
  // Offline, react-query pauses the request: not checking, so the screen says it couldn't check.
  const checking = ask && query.fetchStatus === "fetching";
  return {
    shippedLines,
    pick: (orderItemId: string, answer: ShippedLineAnswerValue) => {
      const next = { ...picked, [orderItemId]: answer };
      setPicked(next);
      // Nothing watches this key, so it would be dropped after five minutes; the page removes it.
      client.setQueryDefaults(memory, { gcTime: Infinity });
      client.setQueryData(memory, next);
    },
    /** The figures to show: none while checking or after a failed check, so old ones never look final. */
    chosen: checking || query.isError ? undefined : answered,
    checking,
    error: ask && !checking ? query.error : null,
    retry: () => void query.refetch(),
  };
}
