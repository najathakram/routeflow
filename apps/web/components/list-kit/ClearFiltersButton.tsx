import * as React from "react";
import { Button } from "@routeflow/ui";

export interface ClearFiltersButtonProps {
  /** True when any filter is set; the button is absent otherwise. */
  active: boolean;
  onClear: () => void;
  label?: string;
}

export function ClearFiltersButton({
  active,
  onClear,
  label = "Clear filters",
}: ClearFiltersButtonProps) {
  if (!active) return null;
  return (
    <Button type="button" variant="ghost" size="sm" onClick={onClear}>
      {label}
    </Button>
  );
}
