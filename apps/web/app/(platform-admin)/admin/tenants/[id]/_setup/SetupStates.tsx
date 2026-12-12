import * as React from "react";

/** Skeleton rows at the final heights, so nothing shifts when the data arrives. */
export function SetupLoading() {
  return (
    <div role="status" aria-busy="true" aria-label="Loading Setup" className="su">
      <div className="su-strip" aria-hidden>
        <div className="su-skel" style={{ gridColumn: "1 / -1", border: 0, height: 76 }} />
      </div>
      <div className="su-facts" aria-hidden>
        {[0, 1, 2, 3].map((i) => (
          <div key={i} className="su-skel" />
        ))}
      </div>
    </div>
  );
}

/** Nothing was changed: the page read nothing and wrote nothing. */
export function SetupFailed({ tenantName, onRetry }: { tenantName: string; onRetry: () => void }) {
  return (
    <div className="su su-fail" role="alert">
      <p>{`Setup didn't load. Nothing was changed for ${tenantName}. Try again in a minute.`}</p>
      <button type="button" className="su-btn" onClick={onRetry}>
        Try Again
      </button>
    </div>
  );
}
