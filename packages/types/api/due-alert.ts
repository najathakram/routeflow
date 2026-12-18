/**
 * W-2349: the choices of the `invoicing.dueAlertOffsets` policy (the daily staff email of invoices coming due and
 * late). The api keeps a runtime copy (it never value-imports this package); due-alert.service.spec.ts pins it equal.
 */
export const DUE_ALERT_OFFSET_VALUES = ["off", "due-day", "standard"] as const;
export type DueAlertOffsets = (typeof DUE_ALERT_OFFSET_VALUES)[number];
