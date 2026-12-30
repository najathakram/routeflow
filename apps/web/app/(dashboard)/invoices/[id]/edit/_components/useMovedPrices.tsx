import * as React from "react";
import type { DerivedBaseMarker } from "@routeflow/pricing";
import type { MovedPrice } from "@routeflow/types";
import { FamilyPriceOffer } from "@/components/FamilyPriceOffer";
import { unitPickerValueOf } from "@/lib/order-line-unit";
import { movedWords as words, offerOf, priceDiffers } from "@/lib/moved-prices";
import { isTouchFirst } from "@/lib/touch-first";
import type { LineItemState } from "./edit-body";

type Written = "unitPrice" | "overrideReason" | "startedFrom" | "priceEdited";
/** What this reads of a line, on Edit and on New invoice. */
export type MovedLine = DerivedBaseMarker &
  Pick<LineItemState, "key" | "description" | "unitPrice"> &
  Partial<
    Pick<
      LineItemState,
      "id" | "unitLabel" | "locked" | "attestedPack" | "offeredPrice" | "priceType"
    >
  >;

/**
 * W-3621: after a customer change, this customer's prices by one press, each or all, with Undo. The server says what each
 * line was, so Undo works after a save too.
 */
export function useMovedPrices<L extends MovedLine>(o: {
  items: L[];
  /** The invoice's lines, for the unit each is stored in. */
  stored: { id: string; unitLabel?: string | null }[] | undefined;
  /** Undefined for whoever may not change prices here. */
  moved: MovedPrice[] | undefined;
  who: string;
  updateItem: (key: string, patch: Partial<Pick<LineItemState, Written>>) => void;
  totalOf: (items: L[]) => number;
  /** To the page's scan field, where it has one. */
  toScan?: (now?: boolean) => void;
}) {
  const { items, who, updateItem, toScan } = o;
  const onScanKey = toScan && (() => toScan(true));
  const pressed = React.useRef({ key: "", at: 0 });
  /** What the last Undo put back, a line's key or "all", and whose: its sentence stays, for the cursor is on it. */
  const [undone, setUndone] = React.useState<string>();

  const rows = items.flatMap((it) => {
    const m = o.moved?.find((x) => x.id === it.id);
    const unit = o.stored?.find((x) => x.id === it.id)?.unitLabel?.trim() ?? "";
    // sold by another unit or pack in this edit: the earlier price was for something else
    if (!m || it.locked || it.attestedPack || unitPickerValueOf(it) !== unit) return [];
    const now = Number(it.unitPrice);
    const before = m.was ?? it.offeredPrice ?? now;
    const marked = priceDiffers(now, before);
    const typed = it.offeredPrice != null && priceDiffers(now, it.offeredPrice);
    const own =
      (m.price != null && !priceDiffers(now, m.price)) ||
      (!typed && ["STANDARD", "SPECIAL"].includes(it.priceType ?? ""));
    return [{ it, m, now, before, marked, typed, own, to: offerOf(m, now, before) }];
  });
  type Row = (typeof rows)[number];
  const offered = rows.filter((r) => r.to !== undefined);
  const updated = rows.filter((r) => r.marked && r.own && !r.m.left);
  const leftOut = rows.filter(
    (r) =>
      !r.marked &&
      (r.m.unread || (r.m.left && (r.m.price == null || priceDiffers(r.m.price, r.now)))),
  );
  const noneRead = rows.every((r) => r.m.unread);

  const totalWith = (those: Row[], price: (r: Row) => number) => {
    const at = new Map(those.map((r) => [r.it.key, price(r)]));
    return o.totalOf(items.map((it) => ({ ...it, unitPrice: at.get(it.key) ?? it.unitPrice })));
  };
  const write = (those: Row[], price: (r: Row) => number) =>
    those.forEach((r) =>
      updateItem(r.it.key, {
        unitPrice: price(r),
        overrideReason: undefined,
        startedFrom: undefined,
        priceEdited: undefined,
      }),
    );
  const at = (key: string) => `${who} ${key}`;
  /** `key` = the line's, or "all". */
  const press =
    (those: Row[], key: string, undo: boolean) => (e: React.MouseEvent<HTMLElement>) => {
      const last = pressed.current;
      if (last.key === key && Date.now() - last.at < 600) return; // a double tap is not an Undo
      pressed.current = { key, at: Date.now() };
      const box = e.currentTarget.closest("[data-moved-prices]");
      const toSentence = () => box?.querySelector("span")?.focus();
      toSentence(); // first: a price field with the cursor in it keeps what was typed
      setUndone(undo ? at(key) : undefined);
      write(those, (r) => (undo ? r.before : r.to!));
      // by itself: a price that moves drops a reason that reads like the saved one
      if (undo)
        for (const { it, m, before } of those)
          if (priceDiffers(before, it.offeredPrice ?? before))
            updateItem(it.key, { overrideReason: m.reason ?? undefined });
      // off the button, so a scan that follows presses nothing
      setTimeout(toSentence);
      // a phone's keyboard would rise over the page, so no field takes the cursor there
      if (!isTouchFirst()) toScan?.();
    };

  function sentence() {
    const [n, k] = [offered.length, updated.length];
    const back = undone === at("all");
    if (!n && !k && !leftOut.length && !back) return null;
    const now = o.totalOf(items);
    const after =
      !k || updated.some((r) => r.typed)
        ? words.updated(
            k || n,
            totalWith(updated, (r) => r.before),
            now,
          ) + ((k ? updated : offered).some((r) => r.m.was == null) ? words.noRecord : "")
        : words.updatedBefore(k, who);
    const offer =
      words.differ(n || k, who) +
      words.ifUpdated(
        n || k,
        now,
        totalWith(offered, (r) => r.to!),
      );
    // with two lines or more both sentences keep their room, so a press moves no line under the pointer
    const row = (those: Row[], undo: boolean, text: string, action: string) =>
      (those.length > 0 || n + k > 1) && (
        <div key={String(undo)} style={{ visibility: those.length ? undefined : "hidden" }}>
          <FamilyPriceOffer
            text={text}
            action={action}
            onAction={press(those, "all", undo)}
            onScanKey={onScanKey}
          />
        </div>
      );
    const two = [
      row(offered, false, offer, words.updateAll(n || k)),
      row(updated, true, after, k === 1 ? "Undo" : "Undo all"),
    ];
    return (
      <div
        data-moved-prices=""
        className="space-y-2 rounded-lg border border-purple-200 bg-purple-50 p-3 [&_div]:md:justify-between"
      >
        {n + k > 0 && (n ? two : two.reverse())}
        {!n && !k && back && <FamilyPriceOffer text={words.areBack} />}
        {leftOut.length > 0 && (
          <FamilyPriceOffer
            text={
              noneRead
                ? words.unread(who)
                : words.leftOut(
                    leftOut.map((r) => ({ ...r.m, name: r.it.description })),
                    who,
                  )
            }
          />
        )}
      </div>
    );
  }

  function under(key: string) {
    const r = rows.find((x) => x.it.key === key);
    if (!r || (r.to === undefined && !r.marked && undone !== at(key))) return null;
    const [text, action] =
      r.to !== undefined
        ? r.m.back
          ? [words.then(r.to, who), words.putBack(r.to)]
          : [words.own(r.to, who), words.use(r.to)]
        : r.marked
          ? [words.was(r.before), r.m.left ? undefined : "Undo"]
          : [words.isBack];
    return (
      <div data-moved-prices="" className="contents">
        <FamilyPriceOffer
          quiet
          text={text}
          action={action}
          label={
            action &&
            (r.marked
              ? words.undoFor(r.it.description, r.before)
              : words.useFor(action, r.it.description))
          }
          onAction={press([r], key, r.marked)}
          onScanKey={onScanKey}
        />
      </div>
    );
  }

  /** The changed price's colour, and what the pointer says over it. */
  function mark(key: string) {
    const r = rows.find((x) => x.it.key === key);
    if (!r?.marked) return undefined;
    return {
      className: "[&>input]:border-purple-500 [&>input]:bg-purple-50",
      title: words.hover(r.before, r.now, who),
    };
  }

  return { sentence, under, mark };
}
