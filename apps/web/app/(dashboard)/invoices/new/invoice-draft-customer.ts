import * as React from "react";
import { API_ERROR_CODES } from "@routeflow/types";
import { draftSaveStop } from "@/lib/invoice-stale";

/**
 * W-1850 F5: the composer's preview draft belongs to the customer it was created for. When the picked customer differs
 * on Save / Send / Preview, move the draft to the picked one first (its fresh `updatedAt` becomes the save token); when
 * the server refuses the move, start a fresh draft for the picked customer (the old draft stays, labelled by its own
 * customer). Any other failure (offline, 5xx) is rethrown: the save must not carry on against the wrong customer.
 */
export interface DraftCustomerState {
  id: string;
  token: string | undefined;
}

export async function alignDraftCustomer(args: {
  draft: DraftCustomerState;
  pickedId: string;
  move: (body: {
    customerId: string;
    expectedUpdatedAt: string;
  }) => Promise<{ updatedAt?: string }>;
  fresh: () => Promise<{ id: string; updatedAt?: string }>;
}): Promise<DraftCustomerState> {
  const { draft, pickedId, move, fresh } = args;
  try {
    const moved = await move({ customerId: pickedId, expectedUpdatedAt: draft.token ?? "" });
    return { id: draft.id, token: moved?.updatedAt };
  } catch (err) {
    // W-1954: a business with "move an invoice to another customer" off refuses the move the same way: new draft.
    const code = (err as any)?.response?.data?.code;
    if (
      code !== API_ERROR_CODES.INVOICE_CUSTOMER_MOVE_REFUSED &&
      code !== API_ERROR_CODES.CHANGE_CUSTOMER_OFF
    )
      throw err;
    const created = await fresh();
    return { id: created.id, token: created.updatedAt };
  }
}

/**
 * The composer's wiring: `draftCustomer` is the customer the draft was made for (set on create); `alignDraft(dto, id)`
 * returns the draft id to save on, after moving or replacing the draft when the picked customer differs.
 */
export function useDraftCustomerAlign(deps: {
  pickedId: string | undefined;
  token: React.MutableRefObject<string | undefined>;
  api: { post: (url: string, body: unknown) => Promise<{ data: { updatedAt?: string } }> };
  fresh: (dto: unknown) => Promise<{ id: string; updatedAt?: string }>;
  setDraftId: (id: string) => void;
}) {
  const draftCustomer = React.useRef<string | undefined>(undefined);
  const live = React.useRef(deps);
  live.current = deps;
  async function alignDraft(dto: unknown, id: string | null): Promise<string | null> {
    const d = live.current;
    if (!id || !d.pickedId || draftCustomer.current === d.pickedId) return id;
    const next = await alignDraftCustomer({
      draft: { id, token: d.token.current },
      pickedId: d.pickedId,
      move: (b) => d.api.post(`/invoices/${id}/change-customer`, b).then((r) => r.data),
      fresh: () => d.fresh(dto),
    }).catch((err) => {
      if (draftSaveStop(err) !== "gone") throw err;
    });
    if (!next) return null; // W-3358: deleted meanwhile, so the caller makes a new one
    d.token.current = next.token;
    draftCustomer.current = d.pickedId;
    if (next.id !== id) d.setDraftId(next.id);
    return next.id;
  }
  return { alignDraft, draftCustomer };
}

/** The save could not even start (offline, 5xx on the move): say so, never carry on against the wrong customer. */
export const alignFailed =
  (
    toast: (t: { title: string; description: string; variant: "error" }) => void,
    handled: (err: unknown) => boolean, // a restriction warning is the user's to acknowledge, never a connection error
  ) =>
  (err: unknown) => {
    if (handled(err)) return;
    toast({
      title: "Failed to save invoice",
      description: "Please check your connection and try again.",
      variant: "error",
    });
  };
