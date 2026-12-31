import * as React from "react";
import Link from "next/link";
import {
  API_ERROR_CODES,
  INVOICE_FOOTER_LIMIT_WORDS,
  INVOICE_TEMPLATE_GROUPS,
  INVOICE_TEMPLATE_SECTIONS,
  templateLabel,
} from "@routeflow/types";
import { BRAND } from "@routeflow/types/brand";
import { Button, Card, useToast } from "@routeflow/ui/web";
import type { InvoiceSettings } from "@/lib/api/invoices";
import { useRecordLeaveGuard } from "@/components/record-kit/record-leave-guard";
import { isReadOnlyRefusal } from "@/lib/read-only-refusal";
import {
  savedValues,
  switchChecked,
  switchStored,
  toPatchBodies,
  type TemplateValues,
} from "./invoice-template-draft";
import { InvoiceLayoutPreview } from "./InvoiceLayoutPreview";

/** A 400 FOOTER_TEXT_TOO_LONG from PATCH /settings/invoice (an axios error body). */
function isFooterTooLong(err: unknown): boolean {
  const code = (err as { response?: { data?: { code?: unknown } } } | null)?.response?.data?.code;
  return code === API_ERROR_CODES.FOOTER_TEXT_TOO_LONG;
}

type LayoutKey =
  | "hideOriginalPrice"
  | "hideBarcodes"
  | "hidePerPiece"
  | "hideSectionSubtotals"
  | "showCategorySections"
  | "hideAmountPaid"
  | "hideBalanceDue"
  | "showCategorySummary"
  | "showAccountBalance"
  | "hideDueTerms"
  | "showPaymentInstructions"
  | "footerText";
type LayoutSettings = Pick<
  InvoiceSettings,
  LayoutKey | "accountBalanceMode" | "accountBalancePlace"
>;

interface MutateOptions {
  onSuccess: () => void;
  onError: (err: unknown) => void;
}

interface Props {
  /** The stored values (undefined fields read as shown). */
  settings: LayoutSettings | undefined;
  /** The PATCH body in flight, so the preview shows a flip before the save returns. */
  pending: Partial<InvoiceSettings> | undefined;
  onToggle: (body: Partial<InvoiceSettings>, options: MutateOptions) => void;
  disabled: boolean;
}

/** W-1486 PR-1: every locked, switch, seed and link section, in the template list's order (pending and settings-text rows wait). */
const SECTIONS = INVOICE_TEMPLATE_SECTIONS.filter(
  (s) =>
    s.control.kind === "locked" ||
    s.control.kind === "switch" ||
    s.control.kind === "seed" || // W-1485 PR-4: Group lines by category
    s.control.kind === "link" ||
    (s.control.kind === "text" && s.control.store === "invoice"), // W-1486: the footer text
);

const ROW_CLASS =
  "flex flex-wrap items-center gap-4 rounded-lg border border-surface-border bg-surface-raised p-4";

export function InvoiceLayoutCard({ settings, pending, onToggle, disabled }: Props) {
  const { toast } = useToast();
  // W-1486 R3: edits stay in the draft (stored-value form) until Save; Save sends only what differs.
  const [edits, setEdits] = React.useState<TemplateValues>({});
  const [modeEdit, setModeEdit] = React.useState<"owed" | "account" | undefined>(undefined);

  const [placeEdit, setPlaceEdit] = React.useState<InvoiceSettings["accountBalancePlace"]>();

  const saved = savedValues(SECTIONS, settings, undefined);
  const draft = { ...saved, ...edits };
  const savedMode = settings?.accountBalanceMode === "account" ? "account" : "owed";
  const mode = modeEdit ?? savedMode;
  const savedPlace = settings?.accountBalancePlace ?? "due";
  const place = placeEdit ?? savedPlace;
  const shown = { ...settings, ...pending, ...draft, accountBalanceMode: mode };
  const body = {
    ...toPatchBodies(SECTIONS, saved, draft).invoice,
    // The credit mode only matters while open balance is on; with it off the mode is not sent (R-2206 BETA MINOR).
    ...(mode !== savedMode && draft.showAccountBalance === true
      ? { accountBalanceMode: mode }
      : {}),
    ...(place !== savedPlace && draft.showAccountBalance === true
      ? { accountBalancePlace: place }
      : {}),
  };
  const dirty = Object.keys(body).length > 0;
  const [saving, setSaving] = React.useState(false);
  // W-1486: a 400 FOOTER_TEXT_TOO_LONG shows next to the footer field; editing the footer clears it.
  const [footerError, setFooterError] = React.useState<string | null>(null);
  // Unsaved edits are never lost to a link, Back or a tab close without a question; the value is the diff, so
  // flipping a box back makes the card clean again.
  const leave = useRecordLeaveGuard({ what: "invoice layout", ready: true, value: body });

  const discard = () => {
    setEdits({});
    setModeEdit(undefined);
    setPlaceEdit(undefined);
  };

  const save = () => {
    setSaving(true);
    setFooterError(null);
    onToggle(body, {
      onSuccess: () => {
        setSaving(false);
        discard();
        toast({
          title: "Invoice settings saved",
          description: "Invoice layout updated.",
          variant: "success",
        });
      },
      onError: (err) => {
        setSaving(false);
        if (isReadOnlyRefusal(err)) return;
        if (isFooterTooLong(err)) {
          setFooterError(`The footer is too long. ${INVOICE_FOOTER_LIMIT_WORDS}`);
          return;
        }
        toast({
          title: "Failed to save",
          description: "Could not update invoice settings.",
          variant: "error",
        });
      },
    });
  };

  // Nested under its parent. The saved mode is kept while the parent is off: the box still shows it, and the PATCH
  // leaves accountBalanceMode out, so the stored value is never rewritten.
  const parentOn = draft.showAccountBalance === true;
  const placeRow = (
    <label className="ml-6 flex flex-wrap items-center gap-3 rounded-lg border border-surface-border bg-surface-raised p-4 text-sm font-semibold text-navy">
      <span className="flex-1">Where the open balance prints</span>
      <select
        value={place}
        onChange={(e) => setPlaceEdit(e.target.value as typeof place)}
        disabled={disabled || !parentOn}
        className="min-h-[44px] rounded border border-surface-border bg-white px-2 text-sm font-normal"
      >
        <option value="due">Under Balance Due</option>
        <option value="top">Top right</option>
        <option value="bottom">Bottom left</option>
      </select>
      <span className="w-full text-xs font-normal text-navy/70">
        On the PDF and the invoice pages. The email keeps it under Balance Due.
      </span>
    </label>
  );
  const creditRow = (
    <div className="ml-6 flex items-center gap-4 rounded-lg border border-surface-border bg-surface-raised p-4">
      <div className="flex-1 space-y-1">
        <p className="text-sm font-semibold text-navy">
          Also show the block when nothing else is owed
        </p>
        <p className="text-xs text-navy/70">
          Prints the open balance, credit available and balance after credit on every invoice, even
          when they are $0.00.
        </p>
      </div>
      <label className="inline-flex shrink-0 cursor-pointer items-center">
        <input
          type="checkbox"
          aria-label="Also show the block when nothing else is owed"
          checked={mode === "account"}
          onChange={(e) => setModeEdit(e.target.checked ? "account" : "owed")}
          disabled={disabled || !parentOn}
          className="h-4 w-4 rounded border-surface-border"
        />
      </label>
    </div>
  );

  return (
    <Card title="Invoice layout">
      <div className="space-y-4">
        <p className="text-sm text-navy/70">
          Choose what prints on your invoices. The counter&apos;s Print invoice prints the PDF.
        </p>
        <div className="grid gap-5 md:grid-cols-2">
          <div className="space-y-4">
            {SECTIONS.map((sec, i) => {
              const c = sec.control;
              const label = templateLabel(sec.label, BRAND.name);
              const groupLabel =
                i === 0 || SECTIONS[i - 1].group !== sec.group
                  ? INVOICE_TEMPLATE_GROUPS.find((g) => g.id === sec.group)?.label
                  : undefined;
              return (
                <React.Fragment key={sec.id}>
                  {groupLabel ? (
                    <h3 className="pt-2 text-xs font-semibold uppercase tracking-wide text-navy/60">
                      {groupLabel}
                    </h3>
                  ) : null}
                  <div data-testid="template-row" data-section={sec.id} className={ROW_CLASS}>
                    <div className="min-w-0 flex-1 space-y-1">
                      <p className="text-sm font-semibold text-navy">{label}</p>
                      {sec.help ? (
                        <p id={`${sec.id}-help`} className="text-xs text-navy/70">
                          {sec.help}
                        </p>
                      ) : null}
                      {c.kind === "locked" ? (
                        <p id={`${sec.id}-note`} className="text-xs font-medium text-navy/60">
                          Can&apos;t be turned off
                        </p>
                      ) : null}
                      {c.kind === "link" ? (
                        <Link href={c.href} className="text-xs font-medium text-brand underline">
                          {c.linkLabel}
                        </Link>
                      ) : null}
                    </div>
                    {c.kind === "locked" ? (
                      <input
                        type="checkbox"
                        aria-label={label}
                        aria-describedby={
                          sec.help ? `${sec.id}-help ${sec.id}-note` : `${sec.id}-note`
                        }
                        checked
                        disabled
                        readOnly
                        className="h-4 w-4 shrink-0 rounded border-surface-border"
                      />
                    ) : c.kind === "seed" ? (
                      <label className="inline-flex shrink-0 cursor-pointer items-center">
                        <input
                          type="checkbox"
                          aria-label={label}
                          aria-describedby={sec.help ? `${sec.id}-help` : undefined}
                          checked={draft[c.field] === true}
                          onChange={(e) => setEdits({ ...edits, [c.field]: e.target.checked })}
                          disabled={disabled}
                          className="h-4 w-4 rounded border-surface-border"
                        />
                      </label>
                    ) : c.kind === "switch" ? (
                      <label className="inline-flex shrink-0 cursor-pointer items-center">
                        <input
                          type="checkbox"
                          aria-label={label}
                          checked={switchChecked(c, draft[c.field] === true)}
                          onChange={(e) =>
                            setEdits({ ...edits, [c.field]: switchStored(c, e.target.checked) })
                          }
                          disabled={disabled}
                          className="h-4 w-4 rounded border-surface-border"
                        />
                      </label>
                    ) : c.kind === "text" ? (
                      <div className="w-full space-y-1">
                        <textarea
                          aria-label={label}
                          value={String(draft[c.field] ?? "")}
                          onChange={(e) => {
                            if (c.field === "footerText") setFooterError(null);
                            setEdits({ ...edits, [c.field]: e.target.value });
                          }}
                          aria-invalid={c.field === "footerText" && footerError ? true : undefined}
                          maxLength={c.max}
                          rows={2}
                          disabled={disabled}
                          className="w-full rounded border border-surface-border p-2 text-sm"
                        />
                        <p className="text-xs text-navy/60">
                          {String(draft[c.field] ?? "").length} / {c.max}
                        </p>
                        {c.field === "footerText" && footerError ? (
                          <p role="alert" className="text-xs font-medium text-red-600">
                            {footerError}
                          </p>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                  {sec.id === "showAccountBalance" ? creditRow : null}
                  {sec.id === "showAccountBalance" ? placeRow : null}
                </React.Fragment>
              );
            })}
            <div className="flex flex-wrap items-center gap-2">
              <Button type="button" onClick={save} disabled={!dirty || disabled || saving}>
                {saving ? "Saving…" : "Save layout"}
              </Button>
              <Button
                type="button"
                variant="secondary"
                onClick={discard}
                disabled={!dirty || disabled}
              >
                Discard
              </Button>
              {dirty ? <p className="text-xs font-medium text-navy/60">Unsaved changes</p> : null}
            </div>
          </div>
          <InvoiceLayoutPreview layout={shown} />
        </div>
      </div>
      {leave.dialog}
    </Card>
  );
}
