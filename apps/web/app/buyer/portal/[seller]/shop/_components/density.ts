export type ShopDensity = "sm" | "md" | "lg";

// Static full class strings only — Tailwind's scanner cannot see interpolated
// class names, so this map is looked up by key, never built from a template.
// UX guide improvement 8: every density starts at 2 columns below 420 px, so a phone tile has room for
// its price and its Add button ("sm" was 3 columns at 390 px). From 420 px each density is unchanged.
export const GRID_CLASS_BY_DENSITY: Record<ShopDensity, string> = {
  lg: "grid grid-cols-2 gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4",
  md: "grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5",
  sm: "grid grid-cols-2 min-[420px]:grid-cols-3 gap-2 sm:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 2xl:grid-cols-7",
};
