import { useQuery } from "@tanstack/react-query";
import type {
  PaymentReviewCategory,
  PaymentReviewFilters,
  PaymentReviewPage,
} from "@routeflow/types/api/payment-review";
import { apiClient } from "../api-client";

/** W-1491 P1b: one page of the payment review (GET /payment-review, FINANCE, read only). One category per call, paged. */
export function usePaymentReview(
  category: PaymentReviewCategory,
  params: PaymentReviewFilters & { limit: number; offset: number },
) {
  return useQuery<PaymentReviewPage>({
    queryKey: [
      "payment-review",
      category,
      params.customerId ?? null,
      params.imported ?? false,
      params.limit,
      params.offset,
    ],
    queryFn: () =>
      apiClient
        .get("/payment-review", {
          params: {
            category,
            limit: params.limit,
            offset: params.offset,
            ...(params.customerId ? { customerId: params.customerId } : {}),
            ...(params.imported ? { imported: true } : {}),
          },
        })
        .then((r) => r.data),
  });
}
