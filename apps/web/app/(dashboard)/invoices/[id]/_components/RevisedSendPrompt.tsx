"use client";

import { Button } from "@routeflow/ui/web";

/** IF-2.13: offered after an issued edit when the invoice changed since it was emailed. Never sends by itself. */
export function RevisedSendPrompt({
  show,
  sending,
  onSend,
}: {
  show: boolean;
  sending: boolean;
  onSend: () => void;
}) {
  if (!show) return null;
  return (
    <div className="flex items-center justify-between gap-3 rounded-md border border-amber-200 bg-amber-50 p-3 text-sm">
      <span>This invoice changed after it was emailed.</span>
      <Button size="sm" onClick={onSend} loading={sending} disabled={sending}>
        Email updated invoice
      </Button>
    </div>
  );
}
