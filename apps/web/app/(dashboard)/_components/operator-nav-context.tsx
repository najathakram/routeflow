"use client";

import * as React from "react";
import type { OperatorNavContext } from "./build-operator-nav";

/**
 * W-1499 S2: the dashboard shell's menu context (role, add-ons, plan, modes ...), shared with the screens that need the
 * same menu the sidebar draws: Settings > Sidebar lists and previews it. The shell provides it once; null outside the
 * dashboard shell (a screen then has no menu to edit).
 */
const Ctx = React.createContext<OperatorNavContext | null>(null);

export function OperatorNavContextProvider({
  value,
  children,
}: {
  value: OperatorNavContext;
  children: React.ReactNode;
}) {
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useOperatorNavContext(): OperatorNavContext | null {
  return React.useContext(Ctx);
}
