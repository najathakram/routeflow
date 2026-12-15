import {
  MAX_ALLOCATION_ROWS,
  invoiceAllocationTarget,
  planAllocation,
  roundMoney,
  sortForAllocation,
} from "@routeflow/pricing";
import type { PaymentPreview, PaymentPreviewUnsent } from "@routeflow/types";
import { screen, waitFor } from "@testing-library/react";

export interface FakeOpenInvoice {
  id: string;
  invoiceNumber: string;
  issueDate: string;
  createdAt?: string;
  dueDate?: string | null;
  balanceDue: number;
}

export interface FakePreviewRequest {
  totalAmount: number;
  pinned?: { invoiceId: string; amount: number }[];
  fillRest?: boolean;
  scopeInvoiceIds?: string[];
  firstInvoiceId?: string;
}

/**
 * What POST /invoices/payments/preview answers over these open invoices: the api's `planPayment`
 * (`apps/api/src/invoices/payment-allocation.service.ts`) over the same pricing planner, with no database.
 */
export function previewOf(
  open: FakeOpenInvoice[],
  req: FakePreviewRequest,
  unsent: PaymentPreviewUnsent[] = [],
): PaymentPreview {
  const scoped = req.scopeInvoiceIds
    ? open.filter((i) => req.scopeInvoiceIds!.includes(i.id))
    : open;
  const targets = scoped.map((i) =>
    invoiceAllocationTarget({ ...i, createdAt: i.createdAt ?? i.issueDate }),
  );
  const pins = (req.pinned ?? []).map((p) => ({ id: p.invoiceId, amount: p.amount }));
  const plan = planAllocation({
    total: req.totalAmount,
    targets,
    pinned: pins,
    fillRest: req.fillRest ?? true,
    firstId: req.firstInvoiceId,
  });
  if (!plan.ok)
    return { ok: false, code: plan.code, ...(plan.pinId ? { invoiceId: plan.pinId } : {}) };
  const placed = new Map(plan.rows.map((r) => [r.id, r.amount]));
  const pinIds = new Set(pins.map((p) => p.id));
  const byId = new Map(scoped.map((i) => [i.id, i]));
  const rows = sortForAllocation(targets)
    .slice(0, MAX_ALLOCATION_ROWS)
    .map(({ id }) => {
      const i = byId.get(id)!;
      const amount = placed.get(id) ?? 0;
      return {
        invoiceId: id,
        invoiceNumber: i.invoiceNumber,
        issueDate: i.issueDate.slice(0, 10),
        dueDate: i.dueDate ?? null,
        balanceBefore: i.balanceDue,
        amount,
        balanceAfter: roundMoney(Math.max(0, i.balanceDue - amount)),
        handSet: pinIds.has(id),
      };
    });
  return {
    ok: true,
    rows,
    allocated: plan.allocated,
    excess: plan.excess,
    truncated: plan.truncated,
    placeable: roundMoney(rows.reduce((s, r) => s + r.balanceBefore, 0)),
    unconfirmed: [],
    unsent,
  };
}

export const PREVIEW_URL = "/invoices/payments/preview";

/** An `apiClient.post` stand-in for the preview route alone: `(url, body) => { data: plan }` over `open()`. */
export const previewRoute =
  (open: () => FakeOpenInvoice[], unsent: () => PaymentPreviewUnsent[] = () => []) =>
  async (
    _url: string,
    body?: unknown,
    ..._config: unknown[]
  ): Promise<{ data: PaymentPreview }> => ({
    data: previewOf(open(), body as FakePreviewRequest, unsent()),
  });

/** The record form saves only the plan of what is on screen: wait until it has it (Save as paid enabled). */
export const planReady = () =>
  waitFor(() => expect(screen.getByRole("button", { name: "Save as paid" })).toBeEnabled());

/** An `apiClient.post` mock: the preview route answers from `open()`; every other route goes to `other`. */
export function postWithPreview(
  open: () => FakeOpenInvoice[],
  other: (url: string, body: unknown, config?: unknown) => Promise<unknown> = async () => ({
    data: {},
  }),
) {
  return async (url: string, body: unknown, config?: unknown) =>
    url === PREVIEW_URL
      ? { data: previewOf(open(), body as FakePreviewRequest) }
      : other(url, body, config);
}
