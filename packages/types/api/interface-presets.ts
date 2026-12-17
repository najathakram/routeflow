// ─── Screen setups (W-1501 P2): the data behind "Set up your screens" ───────────────────────────────────────
//
// One row per setup, so a new setup is one row. A setup only ORDERS and PINS: it names menu ids to rank first, pages to pin
// and dashboard widgets to show first. It never hides a page or a widget, never grants a module and is never a permission.
// Applied once by an admin through the existing menu writer and the dashboard role-default route; no setup id is stored.
// The planner that turns a row into writes lives in apps/web (.../_components/interface-preset-plan.ts).

import type { NavPreset } from "./nav-layout";

export const INTERFACE_PRESET_VALUES = [
  "standard",
  "delivery-first",
  "invoice-first",
  "warehouse-first",
] as const;
export type InterfacePresetId = (typeof INTERFACE_PRESET_VALUES)[number];

export interface InterfacePreset {
  id: InterfacePresetId;
  /** The label people see. Never says "preset" or "hide", never implies several warehouses. */
  name: string;
  /** One line under the name. */
  blurb: string;
  /** The menu grouping to apply (`applyNavPreset`); missing keeps the business's own grouping. */
  navPreset?: NavPreset;
  /** Menu ids (group ids and top-level hrefs) ranked first, in this order. */
  navFirst: string[];
  /** Pages to pin after the admin's own pins, up to the pin cap. */
  pins: string[];
  /** Dashboard widget ids shown first (DASHBOARD_WIDGET_ID_VALUES); the rest follow in their usual order. */
  dashboardFirst: string[];
}

const STANDARD: InterfacePreset = {
  id: "standard",
  name: "Standard",
  blurb: "The menu and dashboard as they come. Nothing moves.",
  navFirst: [],
  pins: [],
  dashboardFirst: [],
};

export const INTERFACE_PRESETS: readonly InterfacePreset[] = [
  STANDARD,
  {
    id: "delivery-first",
    name: "Delivery first",
    blurb: "Routes, dispatch and orders come first.",
    navFirst: ["dispatch", "orders"],
    pins: ["/routes", "/dispatch"],
    dashboardFirst: ["route-runs", "driver-status", "urgent-orders", "recent-orders"],
  },
  {
    id: "invoice-first",
    name: "Invoices first",
    blurb: "Invoices, payments and what is overdue come first.",
    navPreset: "invoice-led",
    navFirst: [],
    pins: ["/finance/payments"],
    dashboardFirst: ["overdue-invoices", "ar-aging", "stat-cards"],
  },
  {
    id: "warehouse-first",
    name: "Stock and purchasing first",
    blurb: "Inventory, purchase orders and low stock come first.",
    navPreset: "classic",
    navFirst: ["warehouse"],
    pins: ["/inventory", "/purchase-orders", "/products"],
    dashboardFirst: ["low-stock", "urgent-orders", "recent-orders", "ops-figures"],
  },
];

/** The role slots a setup fills when blank (SurfaceLayout ROLE scope ids). Custom StaffRoles keep their own dashboard. */
export const INTERFACE_PRESET_ROLE_SLOTS = ["builtin:TENANT_ADMIN", "builtin:OPERATOR"] as const;

export const interfacePresetById = (id: InterfacePresetId): InterfacePreset =>
  INTERFACE_PRESETS.find((p) => p.id === id) ?? STANDARD;

/**
 * The one suggestion rule (owner W-1500 question 1, kept): Delivery first for a business that delivers, Invoices first for
 * one that neither delivers nor runs a counter (it bills), else Standard. A suggestion only; an admin chooses.
 */
export function suggestInterfacePreset(o: {
  delivery: boolean;
  counter: boolean;
}): InterfacePresetId {
  if (o.delivery) return "delivery-first";
  return o.counter ? "standard" : "invoice-first";
}
