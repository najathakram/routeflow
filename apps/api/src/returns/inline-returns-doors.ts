/**
 * B1660 (owner ruling 2026-12-04: the Credit memo is on "All plans"; "Undo is never gated"). The doors into the inline-returns
 * engine. Only a door named here skips the `orders_inline_returns` add-on check; every other check still runs. The union is
 * closed: the default door "inline" and any unknown value stay gated (fail closed).
 */
export const UNGATED_INLINE_RETURN_DOORS = ["credit-memo", "undo"] as const;

export type InlineReturnDoor = "inline" | (typeof UNGATED_INLINE_RETURN_DOORS)[number];

export const doorSkipsAddon = (door: InlineReturnDoor): boolean =>
  (UNGATED_INLINE_RETURN_DOORS as readonly string[]).includes(door);
