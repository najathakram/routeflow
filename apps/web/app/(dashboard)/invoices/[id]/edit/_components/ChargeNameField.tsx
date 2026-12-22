import { MOBILE_FIELD_LABEL } from "../../../new/row-grid";

/** W-2653: a new charge's name, in the product search's place. Same height and focus ring as the row's other fields. */
export function ChargeNameField({
  value,
  onChange,
}: {
  value: string;
  onChange: (name: string) => void;
}) {
  return (
    <label className="block w-full">
      <span className={MOBILE_FIELD_LABEL}>Charge name</span>
      <input
        type="text"
        aria-label="Charge name"
        placeholder="Charge name"
        maxLength={256}
        autoFocus
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="h-9 w-full rounded border border-surface-border bg-white px-2 text-sm text-navy focus:border-transparent focus:outline-none focus:ring-1 focus:ring-brand-500 max-md:h-11"
      />
    </label>
  );
}
