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
 * One answer per cut line. The page's preview already priced "all back on the shelf"; any other set is asked again with
 * those answers. The query key IS the set, so only the reply for the answers on screen is ever read (an old one is
 * dropped). The picks sit in the query cache, so "Back to editing" then Review keeps them while the cut is the same.
 */
export function useAnsweredPreview(
  body: ReviewBody,
  preview: InvoiceEditPreview,
  cuts: ShippedCut[],
) {
  const client = useQueryClient();
  const memory = [
    "invoice-edit-picks",
    body.id,
    cuts.map((c) => `${c.orderItemId}:${c.qtyBefore}>${c.qtyAfter}`).join(),
  ];
  const [picked, setPicked] = useState<Answers>(() => client.getQueryData<Answers>(memory) ?? {});
  const shippedLines = cuts.map((c) => ({
    orderItemId: c.orderItemId,
    answer: picked[c.orderItemId] ?? PRESET,
  }));
  const presetAnswer = preview.saleEdit?.byAnswer[PRESET];
  const ask =
    !!presetAnswer?.retryable || (cuts.length > 0 && shippedLines.some((l) => l.answer !== PRESET));
  const query = useQuery({
    queryKey: ["invoice-edit-answers", body, shippedLines],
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
  const answered = ask ? query.data?.saleEdit?.byAnswer[PRESET] : presetAnswer;
  const checking = ask && query.isFetching;
  return {
    shippedLines,
    pick: (orderItemId: string, answer: ShippedLineAnswerValue) => {
      const next = { ...picked, [orderItemId]: answer };
      setPicked(next);
      client.setQueryData(memory, next);
    },
    /** The figures to show: none while checking or after a failed check, so old ones never look final. */
    chosen: checking || query.isError ? undefined : answered,
    checking,
    error: ask && !checking ? query.error : null,
    retry: () => void query.refetch(),
  };
}
