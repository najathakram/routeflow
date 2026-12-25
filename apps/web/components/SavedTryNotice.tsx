import { newCreateKeys, type CreateKeys, type SavedTry } from "@/lib/create-key";

const BUTTON = "ml-2 font-medium underline disabled:opacity-40";

/**
 * W-3004: what became of the first try. The link opens in a new tab, so what is typed stays. The buttons are for a
 * saved first try only: a second record on purpose, or (scan window) dropping the invoice from the batch.
 */
export function SavedTryNotice({
  saved,
  disabled,
  onCreateAnyway,
  onSkip,
}: {
  saved: SavedTry;
  disabled?: boolean;
  onCreateAnyway?: () => void;
  onSkip?: () => void;
}) {
  return (
    <p
      role="alert"
      className="rounded-lg border border-amber-200 bg-amber-50 p-2.5 text-xs text-amber-800"
    >
      {saved.text}{" "}
      {saved.link && (
        <a
          href={saved.link.href}
          target="_blank"
          rel="noopener noreferrer"
          className="font-medium underline"
        >
          {saved.link.text}
        </a>
      )}
      {saved.link && onSkip && (
        <button type="button" onClick={onSkip} disabled={disabled} className={BUTTON}>
          Skip this invoice
        </button>
      )}
      {saved.link && onCreateAnyway && (
        <button type="button" onClick={onCreateAnyway} disabled={disabled} className={BUTTON}>
          Create anyway
        </button>
      )}
    </p>
  );
}

/** The scan window's notice: what was saved is "already in the system", so Skip and "Create anyway". */
export function ScanSavedTry({
  invoice,
  keys,
  disabled,
  onSkip,
  onPatch,
}: {
  invoice: { saved: SavedTry; createMode: string; createdBillId?: string | null };
  keys: { expense: CreateKeys };
  disabled?: boolean;
  onSkip: () => void;
  onPatch: (patch: { savedTry: null; error: null; allowDuplicate?: true }) => void;
}) {
  // A bill that exists is not what was refused: the expense is.
  const forExpense = invoice.createMode === "expense" || !!invoice.createdBillId;
  return (
    <SavedTryNotice
      saved={invoice.saved}
      disabled={disabled}
      onSkip={onSkip}
      onCreateAnyway={() => {
        if (forExpense) keys.expense = newCreateKeys();
        onPatch({ savedTry: null, error: null, ...(forExpense ? {} : { allowDuplicate: true }) });
      }}
    />
  );
}
