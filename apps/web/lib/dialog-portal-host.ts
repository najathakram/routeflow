/**
 * Where to portal a floating panel opened from `anchor`: INTO the closest Radix dialog content, else <body>.
 * Outside the content, a modal Radix Dialog sets body `pointer-events: none` and traps focus, so a panel on
 * <body> cannot be clicked or focused. Shared by `AnchoredPopover` and `InlineCreateSupplierModal`.
 */
export function dialogPortalHost(anchor: Element | null | undefined): HTMLElement {
  return anchor?.closest<HTMLElement>('[role="dialog"]') ?? document.body;
}
