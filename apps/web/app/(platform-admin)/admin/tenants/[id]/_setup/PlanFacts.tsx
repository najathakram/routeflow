import * as React from "react";
import Link from "next/link";
import type { SetupFacts } from "./types";

function Fact({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="su-fact">
      <dt>{label}</dt>
      <dd>{children}</dd>
    </div>
  );
}

/**
 * Plan and price as facts, every figure a server answer. No plan card, switch or price field: the one link opens
 * today's guarded controls in the Plan & billing tab. While anything is staged the link refuses in place.
 */
export function PlanFacts({
  tenantId,
  tenantName,
  facts,
  stagedCount,
}: {
  tenantId: string;
  tenantName: string;
  facts: SetupFacts;
  stagedCount: number;
}) {
  const [refused, setRefused] = React.useState(false);
  const staged = stagedCount > 0;
  React.useEffect(() => {
    if (!staged) setRefused(false);
  }, [staged]);

  const headline = facts.eachMonth ? `${facts.eachMonth} each month` : "No price set yet";
  const sentence = facts.trialEnds
    ? `${tenantName} is on a trial that ends ${facts.trialEnds}.`
    : facts.specialPrice
      ? `${tenantName} has a special price on the ${facts.planName} plan.`
      : `${tenantName} pays the normal ${facts.planName} plan price.`;

  return (
    <>
      <div className="su-card">
        <p className="su-big">{headline}</p>
        <p className="su-note">{sentence}</p>
      </div>
      <dl className="su-facts">
        <Fact label="Plan">{facts.planName}</Fact>
        <Fact label="Each month">{facts.eachMonth ?? "No price set yet"}</Fact>
        <Fact label="Special price">{facts.specialPrice ?? facts.keptPrice ?? "None"}</Fact>
        <Fact label="Extras">
          {facts.extras.length > 0 ? `${facts.extras.join(", ")}, billed on top` : "None"}
        </Fact>
      </dl>
      <div className="su-linkrow">
        {staged ? (
          <button type="button" className="su-lnk" onClick={() => setRefused(true)}>
            Change plan or price
          </button>
        ) : (
          <Link className="su-lnk admin-tap-text" href={`/admin/tenants/${tenantId}?tab=billing`}>
            Change plan or price
          </Link>
        )}
      </div>
      {/* the notice slot is always in the page, so a refusal never moves what is below it */}
      <div role="status" className={refused ? "su-notice" : undefined}>
        {refused
          ? `Save or discard your ${stagedCount} ${stagedCount === 1 ? "change" : "changes"} first.`
          : null}
      </div>
    </>
  );
}
