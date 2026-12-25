import type { SavedTry } from "@/lib/create-key";

/** W-3004: what became of the first try. The link opens in a new tab, so what is typed stays. */
export function SavedTryNotice({ saved }: { saved: SavedTry }) {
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
    </p>
  );
}
