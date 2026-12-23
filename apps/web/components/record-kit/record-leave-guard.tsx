"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { NavigationGuardProvider, useNavigationGuard } from "next-navigation-guard";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { leavingHref } from "@/app/(dashboard)/orders/[id]/edit-leave-guard";

/**
 * Record kit, leave guard (W-1502 track B, item 37). A record with unsaved edits asks "Discard your changes?" before
 * anything takes the person away: a link, a router push or replace, browser Back, or a tab close (the browser's own
 * prompt). A clean record never asks, and the browser prompt is armed only while dirty (B3).
 *
 * next-navigation-guard blocks router push/replace, popstate and beforeunload. Links are the kit's own (below): the
 * library follows an accepted link through `window.next.router`, which the App Router never sets, so it would fall back
 * to a full page load (and a second, browser prompt); its link listener is also lost under StrictMode in dev.
 * This file is the ONLY importer of that library (pinned in record-kit.pins.test.ts). Older per-page guards
 * (`orders/[id]/edit-leave-guard.tsx`, the counter's back guard) are untouched.
 */

const KitMounted = React.createContext(false);

/** Mounted once in app/providers.tsx. */
export function RecordKitProvider({ children }: { children: React.ReactNode }) {
  return (
    <KitMounted.Provider value={true}>
      <HistoryStateSeed />
      <NavigationGuardProvider>
        {children}
        <PopstateShieldStart />
      </NavigationGuardProvider>
      <PopstateShieldEnd />
    </KitMounted.Provider>
  );
}

/**
 * The library reads `history.state` unguarded when it first sets up. Next's router writes that state before any layout
 * effect runs, so in the app this is a no-op; a test DOM (or a page outside the App Router) starts with `null` there.
 * A sibling rendered before the provider: its layout effect runs before the library's own.
 */
function HistoryStateSeed() {
  React.useLayoutEffect(() => {
    if (window.history.state == null) window.history.replaceState({}, "", window.location.href);
  }, []);
  return null;
}

/**
 * The library's popstate listener reads `event.state.<token>` unguarded, so a popstate into an entry with no state (a
 * plain `#fragment` link, or a test's `new PopStateEvent("popstate")`) throws an uncaught TypeError. Its listener is
 * added in the provider's own layout effect, which runs after every child's (Start, the provider's last child) and
 * before the next sibling's (End). Between the two, a popstate listener is registered wrapped: it skips an event with
 * no state, exactly what Next's own listener does. Only the library registers in that gap.
 */
const shielded = new WeakMap<EventListenerOrEventListenerObject, EventListener>();
let shieldOpen = false;
let shieldInstalled = false;

function installShield() {
  if (shieldInstalled) return;
  shieldInstalled = true;
  const add = window.addEventListener;
  const remove = window.removeEventListener;
  window.addEventListener = function (
    this: Window,
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | AddEventListenerOptions,
  ) {
    if (shieldOpen && type === "popstate" && typeof listener === "function") {
      const safe =
        shielded.get(listener) ??
        ((e: Event) => {
          if ((e as PopStateEvent).state != null) listener.call(window, e);
        });
      shielded.set(listener, safe);
      return add.call(this, type, safe, options);
    }
    return add.call(this, type, listener, options);
  } as typeof window.addEventListener;
  window.removeEventListener = function (
    this: Window,
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | EventListenerOptions,
  ) {
    return remove.call(this, type, shielded.get(listener) ?? listener, options);
  } as typeof window.removeEventListener;
}

function PopstateShieldStart() {
  React.useLayoutEffect(() => {
    installShield();
    shieldOpen = true;
    return () => {
      shieldOpen = false;
    };
  }, []);
  return null;
}

function PopstateShieldEnd() {
  React.useLayoutEffect(() => {
    shieldOpen = false;
  }, []);
  return null;
}

export interface RecordLeaveGuard {
  /** True while the record differs from the value it was opened with. */
  dirty: boolean;
  /** Render once anywhere on the page: the "Discard your changes?" question. */
  dialog: React.ReactNode;
  /** Leave without the question, for the page's own move after a successful Save. */
  leaveWithoutAsking: (go: () => void) => void;
  /** How many times the question has been put up, so a page can tell it was asked while something ran. */
  asks: () => number;
}

interface GuardState {
  /** Ask now? Read at navigation time, never at render time. */
  shouldAsk: () => boolean;
  /** The person chose to leave (Discard, or Save then leave): stand down until the record changes again. */
  standDown: () => void;
  asked: () => void;
}

/**
 * `value` is everything the person can edit on the record (plain data). The baseline is the value on the first render
 * where `ready` is true, so loading and seeding the form is never an edit; `ready` false (a reload re-seed) drops the
 * baseline. Typing back to the opened value makes the record clean again.
 */
export function useRecordLeaveGuard({
  what,
  value,
  ready,
  warning,
}: {
  what: string;
  value: unknown;
  ready: boolean;
  /**
   * The record is held (a receipt whose save could not be confirmed): leaving always asks, with this fixed copy
   * instead of "Discard your changes?", even if nothing was typed.
   */
  warning?: { title: string; description: string };
}): RecordLeaveGuard {
  const now = JSON.stringify(value);
  const seed = React.useRef<string | null>(null);
  if (!ready) seed.current = null;
  else if (seed.current === null) seed.current = now;
  const dirty = ready && seed.current !== now;

  const live = React.useRef({ dirty, now, held: false });
  live.current = { dirty, now, held: ready && !!warning };
  const leftAt = React.useRef<string | null>(null);
  const askCount = React.useRef(0);
  const asks = React.useCallback(() => askCount.current, []);
  const state = React.useRef<GuardState>({
    shouldAsk: () =>
      (live.current.dirty || live.current.held) && leftAt.current !== live.current.now,
    standDown: () => {
      leftAt.current = live.current.now;
    },
    asked: () => {
      askCount.current += 1;
    },
  }).current;
  const leaveWithoutAsking = React.useCallback(
    (go: () => void) => {
      state.standDown();
      go();
    },
    [state],
  );

  const mounted = React.useContext(KitMounted);
  const dialog = mounted ? <RecordLeaveDialog what={what} guard={state} warning={warning} /> : null;
  return { dirty, dialog, leaveWithoutAsking, asks };
}

function RecordLeaveDialog({
  what,
  guard,
  warning,
}: {
  what: string;
  guard: GuardState;
  warning?: { title: string; description: string };
}) {
  const router = useRouter(); // inside the provider: the guarded router, which lets a stood-down guard through
  const nav = useNavigationGuard({ enabled: guard.shouldAsk });
  const [linkTo, setLinkTo] = React.useState<string | null>(null);

  // Links: the window's capture phase runs before every document listener (the library's and Next's Link), so a plain
  // left click on a link that leaves the page asks here first and, after Discard, is followed by the router.
  React.useEffect(() => {
    const onClick = (e: MouseEvent) => {
      if (!guard.shouldAsk()) return;
      const href = leavingHref(e);
      if (href === null) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      setLinkTo(href);
    };
    window.addEventListener("click", onClick, true);
    return () => window.removeEventListener("click", onClick, true);
  }, [guard]);

  const open = nav.active || linkTo !== null;
  React.useEffect(() => {
    if (open) guard.asked();
  }, [open, guard]);

  return (
    <ConfirmDialog
      open={open}
      onClose={() => {
        if (linkTo !== null) setLinkTo(null);
        else nav.reject();
      }}
      onConfirm={() => {
        guard.standDown(); // no second, browser prompt on the way out
        if (linkTo !== null) {
          const href = linkTo;
          setLinkTo(null);
          router.push(href);
        } else nav.accept();
      }}
      title={warning?.title ?? "Discard your changes?"}
      description={
        warning?.description ??
        `You have unsaved edits to this ${what}. If you leave now they are lost.`
      }
      confirmLabel={warning ? "Leave" : "Discard"}
      cancelLabel={warning ? "Stay" : "Keep editing"}
      variant="danger"
    />
  );
}
