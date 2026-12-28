"use client";

import * as React from "react";
import { StartOver } from "./invoice-create-answer";

/** Lets the New invoice form start over in place (`useOpeningRouter`). */
export default function NewInvoiceLayout({ children }: { children: React.ReactNode }) {
  const [round, setRound] = React.useState(0);
  const startOver = React.useCallback(() => setRound((n) => n + 1), []);
  return (
    <StartOver.Provider value={startOver}>
      <React.Fragment key={round}>{children}</React.Fragment>
    </StartOver.Provider>
  );
}
