"use client";

import * as React from "react";
import Link from "next/link";
import { Button } from "@routeflow/ui/web";
import type { CreditNoteVoidPreview } from "@routeflow/types";
import {
  UNDO_ACCESS_COPY,
  UndoReturnSheet,
  useUndoReturnAccess,
} from "@/app/(dashboard)/returns/_components/UndoReturnSheet";

/** B1660 PR-1: the one place a memo from a return says so and offers the real exit (pinned by the static test). */
export function ReturnBackedNotice({
  backingReturn,
  creditNoteId,
}: {
  backingReturn: CreditNoteVoidPreview["backingReturn"];
  creditNoteId: string;
}) {
  const access = useUndoReturnAccess();
  const [undoing, setUndoing] = React.useState(false);
  const inline = backingReturn?.kind === "INLINE";
  return (
    <div
      data-testid="return-backed-notice"
      className="space-y-3 rounded-lg bg-sunken px-3 py-3 text-sm text-navy"
    >
      <p>
        {backingReturn ? (
          <>
            This credit came from return{" "}
            <Link
              href={`/returns/${backingReturn.id}`}
              className="font-medium text-accent-deep underline"
            >
              {backingReturn.returnNumber}
            </Link>
            .
          </>
        ) : (
          "This credit came from a return."
        )}
      </p>
      {!backingReturn || !inline ? (
        <p>To undo it, contact support.</p>
      ) : access === "allowed" ? (
        <Button className="w-full" onClick={() => setUndoing(true)}>
          Undo
        </Button>
      ) : (
        <p>{UNDO_ACCESS_COPY[access]}</p>
      )}
      {backingReturn && inline && undoing && (
        <UndoReturnSheet
          open
          onClose={() => setUndoing(false)}
          returnId={backingReturn.id}
          creditNoteId={creditNoteId}
          from="memo"
        />
      )}
    </div>
  );
}
