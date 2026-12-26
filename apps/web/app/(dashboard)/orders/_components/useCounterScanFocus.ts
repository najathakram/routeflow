import * as React from "react";
import { scheduleScannerRefocus } from "@/lib/refocus-scanner";
import { keyboardWouldCover } from "@/lib/touch-first";
import { scanPauseHeld } from "./counter-scan-guard";

/**
 * SA-762r (Web-1 #8): the counter's ONE scan-focus owner. Every "put the cursor back in the scan field" on the register goes
 * through `lib/refocus-scanner.ts` (the guarded B744 re-arm used by estimates, invoices/new, orders/[id] and the order modal):
 * it fires a tick later and skips when the clerk is typing in another text field (a line note, the tender, the customer
 * search), so a half-typed note is never swallowed by the scan lookup and a closed note hands the cursor back at once.
 *
 * The target is read when the timer FIRES: the customer search while a walk-in sale waits for the customer to ship to,
 * otherwise the scan field. Mount autofocus on the scan field and the note's own autofocus are the only direct focus
 * (counter-focus.structure.test.ts pins that no other counter file calls `.focus()`).
 *
 * SA-1059 (and W-3137: any touch screen while the camera is open): on a touch-first device (phone, tablet) the cursor never goes back to the SCAN field: focus there raises the soft
 * keyboard over the camera, and the clerk taps the field when they want to type. The customer search still takes focus when
 * the clerk needs it (a walk-in ship sale asks for a customer, and `focusCustomerFind` is an explicit ask).
 */
export function useCounterScanFocus(refs: {
  scanRef: React.RefObject<HTMLInputElement | null>;
  customerFindRef: React.RefObject<HTMLInputElement | null>;
  awaitingCustomerRef: React.MutableRefObject<boolean>;
  cameraOpen?: boolean;
}): {
  refocus: () => void;
  refocusAfterDialog: () => void;
  focusCustomerFind: () => void;
  refocusFromActive: () => void;
} {
  const { scanRef, customerFindRef, awaitingCustomerRef } = refs;
  // W-3137: assigned in render, so a re-arm already pending when the camera opens sees it.
  const cameraOpenRef = React.useRef(false);
  cameraOpenRef.current = refs.cameraOpen === true;
  const armed = React.useMemo<React.RefObject<HTMLInputElement | null>>(
    () => ({
      get current() {
        // Read when the timer fires. A touch-first till never hands the cursor to the scan field (the keyboard would rise over
        // the camera), even if the customer it was waiting for arrived while the timer was pending: no target, no focus.
        if (scanPauseHeld()) return null; // W-1042: a window holds the scan; a re-arm already pending finds no target
        if (awaitingCustomerRef.current) return customerFindRef.current;
        return keyboardWouldCover(cameraOpenRef.current) ? null : scanRef.current;
      },
    }),
    [scanRef, customerFindRef, awaitingCustomerRef],
  );
  // The scan field is the armed target unless a walk-in sale waits for its customer; read when the call is made.
  const keyboardWouldRise = React.useCallback(
    () => !awaitingCustomerRef.current && keyboardWouldCover(cameraOpenRef.current),
    [awaitingCustomerRef],
  );
  const refocus = React.useCallback(() => {
    if (keyboardWouldRise() || scanPauseHeld()) return;
    scheduleScannerRefocus(armed, 0, { yieldFrom: [scanRef] });
  }, [armed, scanRef, keyboardWouldRise]);
  // Enter finished the field the clerk is in (a typed quantity): the cursor may leave it for the armed field. On a touch-first
  // device there is no armed field to go to, so the field is let go of: the keyboard goes down and the camera's frames are
  // no longer dropped as "the clerk is typing".
  const refocusFromActive = React.useCallback(() => {
    if (scanPauseHeld()) return;
    if (keyboardWouldRise()) {
      const active = document.activeElement;
      if (active instanceof HTMLElement && active !== document.body) active.blur();
      return;
    }
    scheduleScannerRefocus(armed, 0, {
      yieldFrom: [scanRef, { current: document.activeElement as HTMLElement | null }],
    });
  }, [armed, scanRef, keyboardWouldRise]);
  // W-1188: a dialog (the date picker) just closed. The dialog library hands focus back to whatever it likes on its own tick,
  // and its text box can still hold focus at tick 0, so the re-arm is tried again a little later (still guarded: it never
  // takes focus from a field the clerk is typing in).
  const refocusAfterDialog = React.useCallback(() => {
    if (keyboardWouldRise() || scanPauseHeld()) return;
    scheduleScannerRefocus(armed, [0, 120, 350], { yieldFrom: [scanRef] });
  }, [armed, scanRef, keyboardWouldRise]);
  const focusCustomerFind = React.useCallback(() => {
    scheduleScannerRefocus(customerFindRef, 0, { yieldFrom: [scanRef] });
  }, [customerFindRef, scanRef]);
  return { refocus, refocusAfterDialog, focusCustomerFind, refocusFromActive };
}
