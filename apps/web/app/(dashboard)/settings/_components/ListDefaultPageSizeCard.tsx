"use client";

import * as React from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Card, useToast } from "@routeflow/ui/web";
import { DEFAULT_LIST_PAGE_SIZE, LIST_PAGE_SIZES, parseListPageSize } from "@routeflow/types";
import { apiClient } from "@/lib/api-client";

/**
 * IF-9b: the business's default rows per page on lists (Settings > Business profile). Saved on change through
 * PATCH /settings `listDefaultPageSize` (SystemConfig `lists.defaultPageSize`). A person's own pick in a list's
 * pager still wins; with neither, lists show 20.
 */
export function ListDefaultPageSizeCard() {
  const { toast } = useToast();
  const qc = useQueryClient();
  const settings = useQuery({
    queryKey: ["settings"],
    queryFn: () => apiClient.get("/settings").then((r) => r.data),
    staleTime: 60_000,
    retry: false,
    select: (s: { listDefaultPageSize?: unknown } | undefined) =>
      parseListPageSize(s?.listDefaultPageSize),
  });
  const save = useMutation({
    mutationFn: (size: number) =>
      apiClient.patch("/settings", { listDefaultPageSize: size }).then((r) => r.data),
    onSuccess: (data) => {
      qc.setQueryData(["settings"], data);
      toast({ variant: "success", title: "Default rows per page saved" });
    },
    onError: () => toast({ variant: "error", title: "Couldn't save the default rows per page" }),
  });

  const value = save.isPending ? save.variables : (settings.data ?? DEFAULT_LIST_PAGE_SIZE);

  return (
    <Card id="list-page-size" title="Lists">
      <label className="flex items-center justify-between gap-4">
        <span className="min-w-0">
          <span className="block text-sm font-medium text-navy">Rows per page</span>
          <span className="block text-xs text-navy/70">
            How many rows the Customers, Invoices and Products lists and each customer&apos;s
            invoice history show for everyone in your business. Anyone can still pick a different
            number on a list for themselves.
          </span>
        </span>
        <select
          value={value}
          disabled={settings.isLoading || save.isPending}
          onChange={(e) => save.mutate(Number(e.target.value))}
          className="h-9 rounded-lg border border-surface-border bg-white px-2 text-sm text-navy focus:border-brand-500 focus:outline-none focus:ring-1 focus:ring-brand-500"
        >
          {LIST_PAGE_SIZES.map((n) => (
            <option key={n} value={n}>
              {n}
            </option>
          ))}
        </select>
      </label>
    </Card>
  );
}
