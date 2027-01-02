"use client";

import * as React from "react";
import Link from "next/link";
import { Button, Card } from "@routeflow/ui/web";
import { API_ERROR_CODES, interfacePresetById, suggestInterfacePreset } from "@routeflow/types";
import { STORE_STATE_HREF } from "@/components/RestrictionRemedyActions";
import { isAccountAdmin } from "@/lib/auth";
import { useAuth } from "@/lib/auth-context";
import {
  applyLine,
  setupNeedsRetry,
  undoLine,
  useInterfaceSetup,
} from "@/lib/api/interface-preset";
import { useNavLayout } from "@/lib/api/nav-layout";
import { InterfacePresetSheet } from "../settings/_components/InterfacePresetSheet";
import {
  firstRunErrorCode,
  useAnswerFirstRun,
  type FirstRunAnswer,
  type FirstRunStatus,
} from "@/lib/api/first-run";

/** The one address a person writes to when they want the setup changed later (COPY 2p). */
const CHANGE_LATER_EMAIL = "hello@routeflow.info";

const TICKS: { key: keyof FirstRunAnswer; label: string }[] = [
  { key: "delivery", label: "We deliver with our own trucks" },
  { key: "shipping", label: "We ship by carrier" },
  { key: "counter", label: "Customers pick up or buy at the counter" },
];

/** What a refused answer says. A closed question is not an error to the person: the card just goes away on the re-read. */
export function firstRunErrorLine(error: unknown): string | null {
  const code = firstRunErrorCode(error);
  if (code === API_ERROR_CODES.FIRST_RUN_CLOSED) return null;
  if (code === API_ERROR_CODES.FULFILMENT_CARRIER_IN_TRANSIT) {
    return "Orders are with the carrier right now. Try again once they're delivered.";
  }
  if (code === API_ERROR_CODES.FIRST_RUN_EMPTY) return "Choose at least one.";
  // Not every refusal can be retried (a 403 stays a 403), so this line promises nothing but a way to reach us.
  return `We couldn't set up your account. If this keeps happening, email ${CHANGE_LATER_EMAIL}.`;
}

function NextStep({ href, children }: { href: string; children: React.ReactNode }) {
  return (
    <li>
      <Link href={href} className="font-medium text-brand-700 underline">
        {children}
      </Link>
    </li>
  );
}

/** A finger target at phone width (44 px); the normal button height from `sm` up. */
const TOUCH = "min-h-[44px] sm:min-h-0";

/**
 * W-1501 P4: the offer to set up the menu and dashboard for this business, on the ready card. Admins only (the writers are
 * admin-only), only when the menu read answered, never on the "kept" outcome. One suggested setup, one tap (Use this, off
 * until the answered ticks are known); the other setups open the same sheet as Settings. Optional: Not now always closes
 * it (this visit only) and nothing changes. After use the card says what was done and keeps one Undo for both halves.
 */
function ScreenSetupOffer({
  delivers,
  counter,
  known,
}: {
  delivers: boolean;
  counter: boolean;
  known: boolean;
}) {
  const setup = useInterfaceSetup();
  const menuRead = useNavLayout();
  const actions = React.useRef<HTMLDivElement>(null);
  const lineRef = React.useRef<HTMLParagraphElement>(null);
  const [state, setState] = React.useState({ open: false, dismissed: false });
  const { open, dismissed } = state;
  const { result, undone, canUndo } = setup;
  // Focus follows the control the person just used: Undo appears where Use this was, and Use this returns after Undo.
  // While the sheet is open it holds focus; closing it hands focus to the result line (see `returnFocusTo`).
  React.useEffect(() => {
    if (!open && (canUndo || undone)) actions.current?.querySelector("button")?.focus();
  }, [canUndo, undone, open]);

  if (!setup.navCtx || !menuRead.isSuccess || dismissed) return null;
  const suggested = suggestInterfacePreset({ delivery: delivers, counter });
  const preset = interfacePresetById(suggested);
  const applied = result && !undone;
  const retry = !!applied && setupNeedsRetry(result);
  const noChange = result?.menu === "same" && result.dashboard === "same";
  const line = undone
    ? undoLine(undone)
    : applied
      ? setupNeedsRetry(result) || noChange
        ? applyLine(result)
        : `Your menu and dashboard are set up for ${interfacePresetById(result.presetId).name}.`
      : null;
  return (
    <section aria-labelledby="screen-setup-title" className="mt-4 border-t border-line pt-3">
      <h3 id="screen-setup-title" className="text-sm font-semibold text-navy">
        Set up your screens
      </h3>
      <p className="mt-1 text-sm text-navy/70">
        Suggested for you: <span className="font-medium">{preset.name}</span>. {preset.blurb}
      </p>
      {line && (
        <p
          ref={lineRef}
          role="status"
          tabIndex={-1}
          className="mt-2 text-sm text-navy outline-none"
        >
          {line}
        </p>
      )}
      <div ref={actions} className="mt-2 flex flex-wrap items-center gap-2">
        {canUndo && (
          <Button
            variant="secondary"
            className={TOUCH}
            onClick={() => void setup.undo()}
            disabled={setup.busy}
          >
            Undo
          </Button>
        )}
        {(!canUndo || retry) && (
          <>
            <Button
              className={TOUCH}
              onClick={() => void setup.apply(suggested)}
              loading={setup.busy}
              disabled={!known || setup.busy}
            >
              {retry ? "Try again" : "Use this"}
            </Button>
            <Button
              variant="ghost"
              className={TOUCH}
              onClick={() => setState((s) => ({ ...s, open: true }))}
            >
              See other setups
            </Button>
            <Button
              variant="ghost"
              className={TOUCH}
              onClick={() => setState((s) => ({ ...s, dismissed: true }))}
            >
              Not now
            </Button>
          </>
        )}
      </div>
      <InterfacePresetSheet
        open={open}
        onClose={() => setState((s) => ({ ...s, open: false }))}
        setup={setup}
        suggested={suggested}
        returnFocusTo={lineRef}
      />
    </section>
  );
}

/**
 * W1 (COPY 2p): the first question on a new account. Three ticks, one button. Nothing else on the page asks
 * until it is answered, and it never shows on an account that already has a setup (the API sends no state).
 * After the answer it turns into the next steps and the Workspace ID, which is what a person types to sign in.
 */
export function FirstRunCard({
  status,
  invoicesOnly = false,
}: {
  status: FirstRunStatus | undefined;
  /** W-2923: no order, driver or route step. */
  invoicesOnly?: boolean;
}) {
  const answer = useAnswerFirstRun();
  const [ticks, setTicks] = React.useState<FirstRunAnswer>({});
  const [tried, setTried] = React.useState(false);
  const [result, setResult] = React.useState<"applied" | "kept" | null>(null);
  const { user } = useAuth();

  if (!status?.state) return null;
  const pending = status.state === "pending" && result === null;
  const answered = result !== null || status.state === "answered";
  if (!pending && !answered) return null;
  // After the first order the steps have done their job.
  if (answered && status.hasOrder) return null;

  if (pending) {
    const none = !ticks.delivery && !ticks.shipping && !ticks.counter;
    const errorLine = answer.isError ? firstRunErrorLine(answer.error) : null;
    const submit = () => {
      setTried(true);
      if (none) return;
      answer.mutate(
        {
          delivery: !!ticks.delivery,
          shipping: !!ticks.shipping,
          counter: !!ticks.counter,
        },
        { onSuccess: (res) => setResult(res.outcome) },
      );
    };
    return (
      <Card data-testid="first-run-card">
        <h2 id="first-run-title" className="text-base font-semibold text-navy">
          How do orders reach your customers?
        </h2>
        <fieldset
          aria-labelledby="first-run-title"
          className="mt-3"
          aria-describedby={tried && none ? "first-run-none" : undefined}
        >
          {TICKS.map(({ key, label }) => (
            <label
              key={key}
              className="flex min-h-[44px] cursor-pointer items-center gap-2 text-sm text-navy"
            >
              <input
                type="checkbox"
                className="h-4 w-4"
                checked={!!ticks[key]}
                onChange={(e) => setTicks((t) => ({ ...t, [key]: e.target.checked }))}
              />
              {label}
            </label>
          ))}
        </fieldset>
        {tried && none && (
          <p id="first-run-none" role="alert" className="mt-2 text-sm text-danger">
            Choose at least one.
          </p>
        )}
        {errorLine && (
          <p role="alert" className="mt-2 text-sm text-danger">
            {errorLine}
          </p>
        )}
        <div className="mt-4">
          <Button onClick={submit} loading={answer.isPending}>
            Set up my account
          </Button>
        </div>
        <p className="mt-3 text-xs text-navy/70">
          Need to change this later? Email{" "}
          <a href={`mailto:${CHANGE_LATER_EMAIL}`} className="underline">
            {CHANGE_LATER_EMAIL}
          </a>
          .
        </p>
      </Card>
    );
  }

  const delivers = status.delivery;
  const counter = status.counter;
  return (
    <Card data-testid="first-run-done">
      {/* A kept setup is not "ready": the owner is told it may be half set up (COPY 2q), so the heading never claims it. */}
      <h2 className="text-base font-semibold text-navy">
        {result === "kept"
          ? "Your account is already set up, so we left it as it is."
          : "Your account is ready."}
      </h2>
      <p className="mt-1 text-sm text-navy/70">
        Your Workspace ID is <span className="font-mono font-medium">{status.workspaceId}</span>.
        You&apos;ll need it to sign in.
      </p>
      {result !== "kept" && isAccountAdmin(user) && (
        <ScreenSetupOffer
          delivers={!!delivers}
          counter={!!counter}
          known={typeof delivers === "boolean" && typeof counter === "boolean"}
        />
      )}
      <ul className="mt-3 list-disc space-y-1 pl-5 text-sm">
        <NextStep href="/products">Add your products</NextStep>
        <NextStep href="/customers">Add your customers</NextStep>
        {!invoicesOnly && <NextStep href="/orders/new">Take your first order</NextStep>}
        {delivers && <NextStep href={STORE_STATE_HREF}>Add your business address</NextStep>}
        {delivers && !invoicesOnly && <NextStep href="/drivers">Add a driver</NextStep>}
        {delivers && !invoicesOnly && (
          <NextStep href="/routes/create">Plan your first route</NextStep>
        )}
        {counter && <NextStep href="/orders/counter-sale">Start a counter sale</NextStep>}
      </ul>
    </Card>
  );
}
