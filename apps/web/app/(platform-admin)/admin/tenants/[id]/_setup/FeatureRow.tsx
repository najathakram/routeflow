import * as React from "react";
import { ChevronRight } from "lucide-react";
import type { RowModel } from "./feature-rows";
import {
  END_CHOICES,
  endDate,
  needsEnd,
  stagedSentence,
  type EndChoice,
  type Staged,
} from "./stage";

interface Props {
  row: RowModel;
  staged?: Staged;
  tenantName: string;
  now: Date;
  onFlip: (key: string) => void;
  onEnd: (key: string, end: EndChoice | undefined) => void;
  onOpenPlan: () => void;
}

/** The one row component: name (opens details), status, one control. Staged, it carries its sentence and question. */
export function FeatureRow({ row, staged, tenantName, now, onFlip, onEnd, onOpenPlan }: Props) {
  const [open, setOpen] = React.useState(false);
  const on = staged ? staged.to : row.served;
  const detailsId = `su-d-${row.key}`;
  const question = needsEnd(row, staged);
  const chosen = staged?.end;
  return (
    <li className="su-row" data-staged={staged ? "true" : undefined} data-key={row.key}>
      <div className="su-line">
        <button
          type="button"
          className="su-name"
          aria-expanded={open}
          aria-controls={detailsId}
          onClick={() => setOpen((v) => !v)}
        >
          <ChevronRight className="su-caret" aria-hidden />
          {row.label}
        </button>
        <div className="su-status">
          {staged ? (
            <span className="su-chip-unsaved">{`${row.served ? "On" : "Off"} → ${on ? "On" : "Off"} · not saved`}</span>
          ) : (
            <>
              <span data-on={row.served ? "true" : "false"}>{row.status}</span>
              {row.note ? <span className="su-note">{row.note}</span> : null}
            </>
          )}
        </div>
        {row.control === "switch" ? (
          <button
            type="button"
            role="switch"
            aria-checked={on}
            aria-label={row.label}
            className="su-switch"
            onClick={() => onFlip(row.key)}
          >
            <span className="su-knob" aria-hidden />
          </button>
        ) : row.control === "link" ? (
          <button type="button" className="su-lnk" onClick={onOpenPlan}>
            Change in Plan and price
          </button>
        ) : null}
      </div>
      {staged ? (
        <div className="su-stagednote">
          <p>{stagedSentence(row, staged, tenantName, now)}</p>
          {question && chosen === undefined ? (
            <div role="group" aria-label="Give free until" className="su-q">
              <span className="su-q-t" aria-hidden>
                Give free until
              </span>
              {row.normally ? <p className="su-q-h">{row.normally}</p> : null}
              <div className="su-ends">
                {END_CHOICES.map((c) => (
                  <button
                    key={String(c)}
                    type="button"
                    className="su-end"
                    aria-pressed={false}
                    onClick={() => onEnd(row.key, c)}
                  >
                    {c === "none" ? "No end date" : `${c} days`}
                    <small>
                      {c === "none"
                        ? "free until someone turns it off"
                        : `until ${endDate(c, now)}`}
                    </small>
                  </button>
                ))}
              </div>
            </div>
          ) : null}
          {question && chosen !== undefined ? (
            <button type="button" className="su-lnk" onClick={() => onEnd(row.key, undefined)}>
              Change
            </button>
          ) : null}
        </div>
      ) : null}
      {open ? (
        <dl id={detailsId} className="su-details">
          <dt>What it does</dt>
          <dd>{row.description}</dd>
          <dt>{row.served ? "Why it's on" : "Why it's off"}</dt>
          <dd>{row.status}</dd>
          {row.ifOff ? (
            <>
              <dt>If you turn it off</dt>
              <dd>{row.ifOff}</dd>
            </>
          ) : null}
          {row.setupSetting ? (
            <>
              <dt>To finish setup</dt>
              <dd>{row.setupSetting}</dd>
            </>
          ) : null}
        </dl>
      ) : null}
    </li>
  );
}
