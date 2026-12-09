"use client";

import Link from "next/link";
import { Pencil } from "lucide-react";
import { buttonVariants, cn } from "@routeflow/ui/web";

/**
 * W-1870 feel: the bar's Edit / "Edit on order" entry. It was Button's plain `<a href>`, a full page load; a next/link
 * keeps the app shell mounted (and still opens in a new tab on a modified click).
 */
export function BarEditLink({ href, label }: { href: string; label: string }) {
  return (
    <Link href={href} className={cn(buttonVariants({ variant: "secondary", size: "sm" }))}>
      <Pencil className="h-3.5 w-3.5" />
      {label}
    </Link>
  );
}
