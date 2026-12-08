"use client";

import * as React from "react";
import type { UseFormRegisterReturn } from "react-hook-form";
import { ChevronDown } from "lucide-react";
import { cn, mergeRefs } from "./utils";

export interface SelectOption {
  value: string;
  label: string;
  disabled?: boolean;
}

export interface SelectProps extends Omit<React.SelectHTMLAttributes<HTMLSelectElement>, "size"> {
  /** Control height: "md" (default, h-10) or the compact "sm" (h-8). Never reaches the DOM `size`. */
  size?: "md" | "sm";
  label?: string;
  error?: string;
  options: SelectOption[];
  placeholder?: string;
  register?: Partial<UseFormRegisterReturn>;
}

export const Select = React.forwardRef<HTMLSelectElement, SelectProps>(
  ({ className, label, error, options, placeholder, register, id, size = "md", ...props }, ref) => {
    // B891: a unique default id (React.useId), never one derived from the label — two fields with the
    // same label (a repeated row) collided, so every label targeted the FIRST input. An explicit id wins.
    const autoId = React.useId();
    const inputId = id ?? autoId;

    return (
      <div className="flex flex-col gap-1">
        {label && (
          <label htmlFor={inputId} className="text-sm font-medium text-navy">
            {label}
          </label>
        )}
        <div className="relative">
          <select
            id={inputId}
            className={cn(
              size === "sm"
                ? "h-8 w-full appearance-none rounded border border-field bg-white px-2 pr-7 text-xs text-navy transition-colors"
                : "h-10 w-full appearance-none rounded border border-field bg-white px-3 pr-8 text-sm text-navy transition-colors",
              "focus:outline-none focus:ring-2 focus:ring-brand-500 focus:border-transparent",
              error && "border-danger focus:ring-danger",
              props.disabled && "opacity-50 cursor-not-allowed bg-surface-raised",
              className,
            )}
            aria-invalid={!!error}
            aria-describedby={error ? `${inputId}-error` : undefined}
            defaultValue={placeholder ? "" : undefined}
            {...register}
            {...props}
            ref={mergeRefs(ref, register?.ref)}
          >
            {placeholder && (
              <option value="" disabled>
                {placeholder}
              </option>
            )}
            {options.map((opt) => (
              <option key={opt.value} value={opt.value} disabled={opt.disabled}>
                {opt.label}
              </option>
            ))}
          </select>
          <ChevronDown className="pointer-events-none absolute right-2 top-1/2 h-4 w-4 -translate-y-1/2 text-navy/70" />
        </div>
        {error && (
          <p id={`${inputId}-error`} className="text-xs text-danger">
            {error}
          </p>
        )}
      </div>
    );
  },
);

Select.displayName = "Select";
