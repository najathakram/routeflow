import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { createAttemptKeyHolder, withAttemptKey } from "@routeflow/types/sale-attempt";
import { apiClient } from "../api-client";
import { invalidateProductSet } from "./products";
import type { VariantAssignResult } from "@routeflow/types";
import type { LocalErrorToastOption } from "@/lib/local-error-toast";
export type { VariantAssignResult, VariantAssignResultItem } from "@routeflow/types";

/**
 * One target in a `POST /inventory/variant-assign` call — either an existing
 * child of the parent (`productId`) or a brand-new variant to create inline
 * (`newVariant`, name only; everything else is inherited server-side).
 * Mirrors `VariantAssignmentDto` (`apps/api/src/inventory/dto/variant-assign.dto.ts`).
 *
 * `qty` is mutually exclusive with `boxes`/`pieces` — send boxes/pieces for a
 * boxed parent so the server's own `normalizeBoxesPieces` stays authoritative
 * on the base-unit total (never re-derive that total client-side and send it
 * as `qty`).
 */
export interface VariantAssignmentInput {
  productId?: string;
  newVariant?: { name: string };
  qty?: number;
  boxes?: number;
  pieces?: number;
  /** Rare per-row override; omit to inherit the parent's averageCost. 4dp. */
  unitCostOverride?: number;
}

export interface VariantAssignRequest {
  parentProductId: string;
  assignments: VariantAssignmentInput[];
  notes?: string;
}

/**
 * Move stock from a generic parent product atomically into its variants —
 * existing children and/or brand-new ones created inline. Writes one paired
 * set of ADJUSTMENT movements under a shared `VARIANT_ASSIGN-<uuid>`
 * reference (see `InventoryService.assignToVariants`). Shared by every entry
 * point that opens `VariantSplitModal` (product detail, inventory Stock tab,
 * vendor-bill line) so behaviour is identical everywhere.
 */
export function useAssignToVariants(options?: LocalErrorToastOption) {
  const qc = useQueryClient();
  // W-3467: one key per split until an answer comes, so a split sent again moves the pieces once.
  const [keys] = useState(createAttemptKeyHolder);
  return useMutation<VariantAssignResult, Error, VariantAssignRequest>({
    meta: options?.localErrorToast ? { localErrorToast: options.localErrorToast } : undefined,
    mutationFn: (data) =>
      withAttemptKey(keys, data, (key) =>
        apiClient
          .post("/inventory/variant-assign", data, { headers: { "Idempotency-Key": key } })
          .then((r) => r.data),
      ),
    onSuccess: () => {
      invalidateProductSet(qc);
      qc.invalidateQueries({ queryKey: ["vendor-bills"] });
    },
  });
}
