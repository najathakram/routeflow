"use client";

import type * as React from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { ArrowLeft } from "lucide-react";
import { cameFrom } from "@/lib/entry-from";
import { useDeclaredParent } from "@/lib/page-parent";
import { OPERATOR_NAV, type NavLeaf } from "./nav-config";
import { navLeaves } from "./nav-index";
import { parentOf } from "./nav-parent";

const LOOK =
  "inline-flex min-h-11 min-w-11 items-center justify-center gap-1.5 rounded-lg px-2 text-navy/70 transition-colors hover:bg-surface-raised hover:text-navy";

/**
 * The one back control of a dashboard page: a named link to the parent, else history back on a sub-page. `leaves` is
 * the person's menu; the full menu backs it up so a page hidden from it still has its way up.
 */
export function HeaderBack({ leaves }: { leaves: readonly NavLeaf[] }) {
  const pathname = usePathname();
  const router = useRouter();
  const declared = useDeclaredParent();
  const parent = declared ?? parentOf(pathname, [...leaves, ...navLeaves(OPERATOR_NAV)]);
  const isSubPage = pathname.split("/").filter(Boolean).length > 1;

  if (!declared && !isSubPage) return <div className="w-9 shrink-0" />;
  if (!parent)
    return (
      <button onClick={() => router.back()} className={LOOK} aria-label="Go back">
        <ArrowLeft className="h-5 w-5" aria-hidden="true" />
      </button>
    );
  // Came from the parent: go back, so its filters, page and scroll survive. A modified click, or one a leave guard
  // already took, stays theirs.
  const onClick = (e: React.MouseEvent) => {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey)
      return;
    if (cameFrom() !== parent.href) return;
    e.preventDefault();
    router.back();
  };

  return (
    <Link
      href={parent.href}
      onClick={onClick}
      className={`${LOOK} max-w-[45vw] sm:max-w-xs`}
      aria-label={`Back to ${parent.label}`}
      title={`Back to ${parent.label}`}
    >
      <ArrowLeft className="h-5 w-5 shrink-0" aria-hidden="true" />
      <span className="min-w-0 truncate text-sm font-medium">{parent.label}</span>
    </Link>
  );
}
