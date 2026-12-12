import * as React from "react";
import Link from "next/link";
import type { SetupFacts } from "./types";

function Cell({ label, value, sub }: { label: string; value: string; sub?: string | null }) {
  return (
    <div role="group" aria-label={label} className="su-cell">
      <span className="su-l">{label}</span>
      <span className="su-v">{value}</span>
      {sub ? <span className="su-s">{sub}</span> : null}
    </div>
  );
}

/**
 * The top of Setup: the plan, the plan price, the special price and the exceptions, then the one next step and a way
 * to History. Read-only. "Show It" and the last change with Undo arrive with the rows and the review.
 */
export function SetupStrip({
  tenantId,
  tenantName,
  facts,
}: {
  tenantId: string;
  tenantName: string;
  facts: SetupFacts;
}) {
  const { exceptions } = facts;
  return (
    <section className="su-strip" aria-label={`${tenantName} at a glance`}>
      <Cell
        label="Plan"
        value={facts.planName}
        sub={facts.trialEnds ? `Trial ends ${facts.trialEnds}` : null}
      />
      <Cell label="Plan price" value={facts.planPrice ?? "Not set"} sub="each month" />
      <Cell label="Special price" value={facts.specialPrice ?? "None"} />
      <Cell
        label="Exceptions"
        value={
          exceptions.count === 0
            ? "None"
            : `${exceptions.count} ${exceptions.count === 1 ? "exception" : "exceptions"}`
        }
        sub={exceptions.endingThisWeek > 0 ? `${exceptions.endingThisWeek} ends this week` : null}
      />
      <div className="su-meta">
        {facts.nextStep ? <span className="su-next">{facts.nextStep}</span> : null}
        <span className="su-sp">
          <Link className="su-lnk admin-tap-text" href={`/admin/tenants/${tenantId}?tab=history`}>
            See History
          </Link>
        </span>
      </div>
    </section>
  );
}
