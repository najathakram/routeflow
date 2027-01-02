"use client";

import * as React from "react";
import * as RadixToast from "@radix-ui/react-toast";
import { CheckCircle2, XCircle, AlertTriangle, Info, X } from "lucide-react";
import { cn } from "./utils";

// ─── Types ────────────────────────────────────────────────────────────────────

export type ToastVariant = "success" | "error" | "warning" | "info";

export interface ToastAction {
  /** Button label, e.g. "Undo". */
  label: string;
  onClick: () => void;
}

export interface ToastData {
  id: string;
  title: string;
  description?: string;
  variant?: ToastVariant;
  duration?: number;
  /** Optional action button (e.g. the 8-second Undo). */
  action?: ToastAction;
  /** Optional second action beside `action` (e.g. "View limits" next to Undo). */
  secondaryAction?: ToastAction;
  /** Any number of choices of one kind, e.g. a button for each family that fits. */
  actions?: ToastAction[];
  /** Called once when the toast closes for any reason (expiry, close, swipe, an action, `dismiss`). */
  onDismiss?: () => void;
}

// ─── Variant config ───────────────────────────────────────────────────────────
// Ledger toast: white card + colored icon tile (not a colored background).

const VARIANT_CONFIG: Record<ToastVariant, { icon: () => React.ReactNode; tile: string }> = {
  success: {
    icon: () => <CheckCircle2 className="h-3.5 w-3.5 text-success" />,
    tile: "bg-success-bg",
  },
  error: {
    icon: () => <XCircle className="h-3.5 w-3.5 text-danger" />,
    tile: "bg-danger-bg",
  },
  warning: {
    icon: () => <AlertTriangle className="h-3.5 w-3.5 text-warning" />,
    tile: "bg-warning-bg",
  },
  info: {
    icon: () => <Info className="h-3.5 w-3.5 text-info" />,
    tile: "bg-info-bg",
  },
};

// ─── Reading time ─────────────────────────────────────────────────────────────

function textOf(node: React.ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  return React.isValidElement<{ children?: React.ReactNode }>(node)
    ? textOf(node.props.children)
    : "";
}

/** Time on screen with no set `duration`: the longer of 4 s and words / 4 + 1 s. */
function readingTime({ title, description }: ToastData): number {
  const words = `${textOf(title)} ${textOf(description)}`.split(/\s+/).filter(Boolean).length;
  return Math.max(4000, (words / 4 + 1) * 1000);
}

// ─── Context ──────────────────────────────────────────────────────────────────

/** `id`: a fixed name, so another screen can `dismiss` this toast. */
type NewToast = Omit<ToastData, "id"> & { id?: string };

interface ToastContextValue {
  /** Show a toast; returns its id so it can be dismissed early (e.g. on Undo). */
  toast: (data: NewToast) => string;
  /** Dismiss a toast by id. */
  dismiss: (id: string) => void;
}

const ToastContext = React.createContext<ToastContextValue | null>(null);

// ─── Provider ─────────────────────────────────────────────────────────────────

export function ToastProvider({ children }: { children: React.ReactNode }) {
  const live = React.useRef<ToastData[]>([]);
  const [toasts, setToasts] = React.useState(live.current);

  // W-4053: a message that goes up during a press covers the button and takes its release, so the press is lost. It
  // waits for the release; a press whose end is never told (an alert, a release outside the window) holds it one second.
  const pressed = React.useRef(false);
  const wait = React.useRef<ReturnType<typeof setTimeout>>(undefined);
  const released = React.useCallback(() => {
    pressed.current = false;
    clearTimeout(wait.current);
    wait.current = undefined;
    setToasts(live.current);
  }, []);
  const show = React.useCallback(() => {
    if (pressed.current) wait.current ??= setTimeout(released, 1000);
    else setToasts(live.current);
  }, [released]);
  React.useEffect(() => {
    let lift: ReturnType<typeof setTimeout>;
    const press = () => {
      clearTimeout(lift);
      pressed.current = true;
    };
    // a phone sends mousedown, mouseup and click a moment after the finger lifts, or not at all
    const lifted = () => {
      clearTimeout(lift); // a second finger lifts later than the first
      lift = setTimeout(released, 300);
    };
    const on = [
      ...["touchstart", "mousedown"].map((name) => [name, press] as const),
      ["touchend", lifted] as const,
      ...["mouseup", "dragend", "touchcancel", "pointercancel"].map((n) => [n, released] as const),
    ];
    const options = { capture: true, passive: true };
    on.forEach(([name, run]) => window.addEventListener(name, run, options));
    return () => on.forEach(([name, run]) => window.removeEventListener(name, run, options));
  }, [released]);

  const removeToast = React.useCallback(
    (id: string) => {
      const gone = live.current.find((t) => t.id === id);
      if (!gone) return; // already closed: onDismiss runs once
      live.current = live.current.filter((t) => t.id !== id);
      show();
      gone.onDismiss?.();
    },
    [show],
  );

  const addToast = React.useCallback(
    (data: NewToast): string => {
      const id =
        data.id ??
        (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
          ? crypto.randomUUID()
          : `${Date.now()}-${Math.random().toString(36).slice(2)}`);
      live.current = [...live.current, { ...data, id }];
      show();
      return id;
    },
    [show],
  );

  // The same object while messages open and close, so a message never redraws the screens that use them (W-3404).
  const api = React.useMemo(
    () => ({ toast: addToast, dismiss: removeToast }),
    [addToast, removeToast],
  );
  return (
    <ToastContext.Provider value={api}>
      <RadixToast.Provider swipeDirection="right">
        {children}
        {toasts.map((t) => {
          const config = VARIANT_CONFIG[t.variant ?? "info"] ?? VARIANT_CONFIG.info;
          return (
            <RadixToast.Root
              key={t.id}
              duration={t.duration ?? readingTime(t)}
              onOpenChange={(open) => !open && removeToast(t.id)}
              className={cn(
                "flex items-start gap-3 rounded-card border border-line bg-paper p-3.5 shadow-dropdown",
                "data-[state=open]:animate-in data-[state=closed]:animate-out",
                "data-[state=closed]:fade-out-80 data-[state=closed]:slide-out-to-right-full",
                "data-[state=open]:slide-in-from-top-full",
              )}
            >
              <span
                className={cn(
                  "mt-0.5 flex h-[26px] w-[26px] flex-shrink-0 items-center justify-center rounded",
                  config.tile,
                )}
              >
                {config.icon()}
              </span>
              <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                <RadixToast.Title className="text-[13px] font-semibold text-ink-900">
                  {t.title}
                </RadixToast.Title>
                {t.description && (
                  <RadixToast.Description className="mt-0.5 text-[12.5px] text-ink-500">
                    {t.description}
                  </RadixToast.Description>
                )}
                {(t.action || t.secondaryAction || (t.actions?.length ?? 0) > 0) && (
                  <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1">
                    {[t.action, t.secondaryAction, ...(t.actions ?? [])].map(
                      (a) =>
                        a && (
                          <RadixToast.Action key={a.label} altText={a.label} asChild>
                            <button
                              onClick={a.onClick}
                              // W-674: a 44 px tall target (the label keeps its size); it was a 19 px bare link.
                              className="inline-flex min-h-11 items-center text-left text-[12.5px] font-semibold text-accent-deep hover:underline"
                            >
                              {a.label}
                            </button>
                          </RadixToast.Action>
                        ),
                    )}
                  </div>
                )}
              </div>
              <RadixToast.Close
                className="flex-shrink-0 rounded p-0.5 text-ink-400 hover:text-navy transition-colors"
                aria-label="Dismiss"
              >
                <X className="h-4 w-4" />
              </RadixToast.Close>
            </RadixToast.Root>
          );
        })}
        {/* z-[400]: above every app modal (z-[200], the draft dock z-[210]) and popover (z-[300]), so a message raised from inside
            a window is readable, not dimmed behind it (SA-1067 C1). The camera overlay (z-[9999]) closes before it reports.
            The bottom offset clears a page's bottom bar: the page's own --toast-bottom-inset, or the bar's height (W-2425). */}
        <RadixToast.Viewport className="fixed bottom-[max(1rem,var(--toast-bottom-inset,1rem),calc(var(--rf-bottom-bar-h,0px)+12px))] right-4 z-[400] flex w-96 max-w-[calc(100vw-2rem)] flex-col gap-2 outline-none" />
      </RadixToast.Provider>
    </ToastContext.Provider>
  );
}

// ─── Hook ─────────────────────────────────────────────────────────────────────

/** The toast API when a ToastProvider is above, else null: for shared hooks that also run where no provider is mounted. */
export function useOptionalToast(): ToastContextValue | null {
  return React.useContext(ToastContext);
}

export function useToast(): ToastContextValue {
  const ctx = React.useContext(ToastContext);
  if (!ctx) {
    throw new Error("useToast must be used within a ToastProvider");
  }
  return ctx;
}
