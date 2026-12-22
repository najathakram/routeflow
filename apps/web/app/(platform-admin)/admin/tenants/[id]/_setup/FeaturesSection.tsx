import * as React from "react";
import { FeatureRow } from "./FeatureRow";
import { GROUP_ORDER, filterRows, type RowFilter, type RowModel } from "./feature-rows";
import { matchesQuery } from "./find-model";
import type { EndChoice, Staged } from "./stage";

export interface RowActions {
  staged: Record<string, Staged>;
  tenantName: string;
  now: Date;
  onFlip: (key: string) => void;
  onEnd: (key: string, end: EndChoice | undefined) => void;
  onOpenPlan: () => void;
  tenantId?: string;
  onModeChanged?: (key: string, said?: string) => void;
  onGoTo?: (key: string) => void;
}

const FILTERS: { key: RowFilter; label: string }[] = [
  { key: "all", label: "All" },
  { key: "on", label: "On" },
  { key: "off", label: "Off" },
  { key: "exceptions", label: "Exceptions" },
];

function Rows({ rows, a }: { rows: RowModel[]; a: RowActions }) {
  return (
    <ul className="su-rows">
      {rows.map((r) => (
        <FeatureRow
          key={r.key}
          row={r}
          staged={a.staged[r.key]}
          tenantName={a.tenantName}
          now={a.now}
          onFlip={a.onFlip}
          onEnd={a.onEnd}
          onOpenPlan={a.onOpenPlan}
          tenantId={a.tenantId}
          onModeChanged={a.onModeChanged}
          onGoTo={a.onGoTo}
        />
      ))}
    </ul>
  );
}

function Grouped({ rows, a }: { rows: RowModel[]; a: RowActions }) {
  const groups = GROUP_ORDER.filter((g) => rows.some((r) => r.group === g));
  return (
    <>
      {groups.map((g) => (
        <div key={g} className="su-group">
          <h3 className="su-gh">{g}</h3>
          <Rows rows={rows.filter((r) => r.group === g)} a={a} />
        </div>
      ))}
    </>
  );
}

/** Features: the filter, then the rows in groups. The switch only stages; nothing is written here. */
export function FeaturesSection({
  rows,
  filter,
  onFilter,
  actions,
}: {
  rows: RowModel[];
  filter: RowFilter;
  onFilter: (f: RowFilter) => void;
  actions: RowActions;
}) {
  const { current, ended } = filterRows(rows, filter);
  const count = (f: RowFilter) => filterRows(rows, f).current.length;
  const folded = filter === "all" ? rows.filter((r) => r.fold) : [];
  return (
    <>
      <div className="su-filters" role="group" aria-label="Show">
        {FILTERS.map(({ key, label }) => (
          <button
            key={key}
            type="button"
            className="su-fchip"
            aria-pressed={filter === key}
            onClick={() => onFilter(key)}
          >
            {`${label} ${count(key)}`}
          </button>
        ))}
      </div>
      {filter === "exceptions" ? (
        <p className="su-hint">
          An exception is something this business has that its plan does not give, or the other way
          round. Each one shows why and when it ends.
        </p>
      ) : null}
      <Grouped rows={current} a={actions} />
      {ended.length ? (
        <div className="su-group">
          <h3 className="su-gh">Ended in the last 30 days</h3>
          <Rows rows={ended} a={actions} />
        </div>
      ) : null}
      {folded.length ? (
        <details className="su-group su-fold">
          <summary className="su-gh">{`Nothing to set here (${folded.length})`}</summary>
          <Rows rows={folded} a={actions} />
        </details>
      ) : null}
    </>
  );
}

/** Find's results replace the content in place. Unsaved rows are pinned first, whether or not they match. */
export function FindResults({
  rows,
  query,
  onClear,
  actions,
}: {
  rows: RowModel[];
  query: string;
  onClear: () => void;
  actions: RowActions;
}) {
  const pinned = rows.filter((r) => actions.staged[r.key]);
  const found = rows.filter((r) => !actions.staged[r.key] && matchesQuery(r, query));
  return (
    <section className="su-content" aria-label="Search results">
      <h2 className="su-title">Features</h2>
      {pinned.length ? <Rows rows={pinned} a={actions} /> : null}
      {found.length ? <Rows rows={found} a={actions} /> : null}
      {found.length === 0 ? (
        <div className="su-none">
          <p role="status">{`No setting matches "${query.trim()}".`}</p>
          <button type="button" className="su-lnk" onClick={onClear}>
            Clear Search
          </button>
        </div>
      ) : null}
    </section>
  );
}
