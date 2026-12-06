"use client";

import * as React from "react";

// The frame of a kit list (SA-1300 (a)): the screen's header (its title, primary action and tiles),
// then one card holding the toolbar and the body, then the pager. Loading and empty states belong to
// the body (`ListTable` wraps the shared Table's skeleton rows and empty slot).

export interface ListShellProps {
  /** The screen's PageHeader and any tiles; wraps at phone width. */
  header?: React.ReactNode;
  toolbar: React.ReactNode;
  /** The table on desktop, the cards on phones. */
  children: React.ReactNode;
  /** A line under the body inside the card, for example a compliance note. */
  footnote?: React.ReactNode;
  pager?: React.ReactNode;
}

export function ListShell({ header, toolbar, children, footnote, pager }: ListShellProps) {
  return (
    <div className="space-y-5 p-4 sm:p-6" data-list-kit>
      {header}
      <div className="rounded-lg border border-surface-border bg-white shadow-card">
        {toolbar}
        {children}
        {footnote && (
          <div className="flex items-center gap-2.5 border-t border-surface-border px-4 py-3">
            {footnote}
          </div>
        )}
      </div>
      {pager}
    </div>
  );
}
