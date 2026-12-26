"use client";

import * as React from "react";
import { Loader2 } from "lucide-react";
import { Button, Card } from "@routeflow/ui/web";

/**
 * The card (title included) with the loading / load-failed shell a settings card shows until its value has loaded. Children render
 * only once there is a value (fail-closed: no control is drawn while loading or after a failed load).
 */
export function SettingsCardLoadState({
  id,
  title,
  query,
  ready,
  failedText,
  children,
}: {
  /** The card's anchor, kept while loading and after a failed load. */
  id?: string;
  title: string;
  /** The card's load query (a TanStack query result, or any object with these three members). */
  query: { isLoading: boolean; isError: boolean; refetch: () => unknown };
  /** True once there is a value to draw. */
  ready: boolean;
  failedText: string;
  children: React.ReactNode;
}) {
  let inner: React.ReactNode;
  if (query.isLoading) {
    inner = (
      <div className="flex items-center gap-2 text-sm text-navy/60">
        <Loader2 className="h-4 w-4 animate-spin" /> Loading…
      </div>
    );
  } else if (query.isError || !ready) {
    inner = (
      <div className="flex items-center justify-between gap-3 text-sm text-navy/70">
        <span>{failedText}</span>
        <Button variant="secondary" size="sm" onClick={() => query.refetch()}>
          Retry
        </Button>
      </div>
    );
  } else {
    inner = children;
  }
  return (
    <Card id={id} title={title}>
      {inner}
    </Card>
  );
}
