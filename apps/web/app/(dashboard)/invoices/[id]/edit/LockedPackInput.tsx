"use client";

import * as React from "react";
import { cn } from "@routeflow/ui/web";
import { DecimalInput } from "@/components/MoneyInput";

/** The locked box line's pieces-per-box field: a pack below 2 is refused out loud (W-2722). */
export function LockedPackInput({ onCommit }: { onCommit: (pack: number) => void }) {
  const [refused, setRefused] = React.useState(false);
  const errorId = React.useId();
  return (
    <div className="flex flex-col items-end gap-1">
      <DecimalInput
        aria-label="Pieces per box"
        aria-invalid={refused || undefined}
        aria-describedby={refused ? errorId : undefined}
        decimals={0}
        value={null}
        placeholder="Pcs / box"
        onChange={() => setRefused(false)}
        onCommit={(v) => {
          setRefused(v < 2);
          onCommit(v);
        }}
        className={cn(
          "h-8 w-24 rounded border border-surface-border bg-white px-2 text-right text-sm text-navy",
          refused && "border-danger",
        )}
      />
      {refused && (
        <p id={errorId} role="alert" className="text-xs text-danger">
          Enter 2 or more
        </p>
      )}
    </div>
  );
}
