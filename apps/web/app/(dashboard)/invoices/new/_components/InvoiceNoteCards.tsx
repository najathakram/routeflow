import { Card } from "@routeflow/ui/web";
import { PrivateNoteField } from "@/components/InvoiceNote";
import { useStaffAccess } from "@/lib/staff-access";

const BOX =
  "w-full resize-none rounded-lg border border-surface-border bg-white px-3 py-2 text-sm text-navy placeholder:text-navy/30 focus:border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500";

interface Text {
  value: string;
  onChange: (value: string) => void;
}

/** The texts under a new invoice: two the customer reads, and between them the staff's private note (W-3530). */
export function InvoiceNoteCards({
  notes,
  privateNote,
  terms,
}: {
  notes: Text;
  privateNote: Text;
  terms: Text;
}) {
  const { limited } = useStaffAccess(); // W-3531: the private note is for the rest of the team
  return (
    <>
      <Card title="Customer notes">
        <textarea
          rows={3}
          placeholder="Add any notes visible to the customer…"
          value={notes.value}
          onChange={(e) => notes.onChange(e.target.value)}
          className={BOX}
        />
      </Card>

      {!limited && (
        <Card title="Private note">
          <PrivateNoteField {...privateNote} />
        </Card>
      )}

      <Card title="Terms & Conditions">
        <textarea
          rows={3}
          placeholder="Terms and conditions for this invoice…"
          value={terms.value}
          onChange={(e) => terms.onChange(e.target.value)}
          className={BOX}
        />
      </Card>
    </>
  );
}
