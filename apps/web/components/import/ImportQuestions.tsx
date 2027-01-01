import type { ImportQuestion } from "@routeflow/types";

const BUTTON =
  "min-h-[44px] rounded-lg border border-brand-300 px-3 py-2 text-sm font-medium text-brand-600 hover:bg-brand-50 transition-colors";

/** W-3478: what an invoices or payments file left open. "Finish import" sends the same file with the choices. */
export function ImportQuestions({
  questions,
  choices,
  onChoose,
  onFinish,
  busy,
}: {
  questions: ImportQuestion[];
  choices: Record<string, string>;
  onChoose: (choices: Record<string, string>) => void;
  onFinish: () => void;
  busy: boolean;
}) {
  const names = questions.filter((q) => q.key.startsWith("name:"));
  const all = (value: string) =>
    onChoose({ ...choices, ...Object.fromEntries(names.map((q) => [q.key, value])) });
  return (
    <section
      aria-label="Questions about this file"
      className="space-y-3 rounded-lg border border-brand-300 p-3 text-sm text-navy"
    >
      <p className="font-medium">
        {questions.length === 1 ? "1 question" : `${questions.length} questions`} before this import
        is finished. The other rows are done or listed below.
      </p>
      <p>
        You can close this page. Import the same file again later, and it asks what is still open.
      </p>
      {names.length > 1 && (
        <div className="flex flex-wrap gap-2">
          <button type="button" className={BUTTON} onClick={() => all("new")}>
            Add all as new customers
          </button>
          <button type="button" className={BUTTON} onClick={() => all("skip")}>
            Leave all out
          </button>
        </div>
      )}
      {questions.map((q) => (
        <fieldset key={q.key} className="min-w-0 border-t border-surface-border pt-2">
          <legend className="float-left w-full break-words">{q.text}</legend>
          {q.choices.map((c) => (
            <label key={c.value} className="clear-left flex min-h-[44px] items-center gap-2">
              <input
                type="radio"
                name={q.key}
                checked={choices[q.key] === c.value}
                onChange={() => onChoose({ ...choices, [q.key]: c.value })}
              />
              <span className="min-w-0 break-words">{c.label}</span>
            </label>
          ))}
        </fieldset>
      ))}
      <button
        type="button"
        onClick={onFinish}
        disabled={busy || !questions.some((q) => choices[q.key])}
        className="min-h-[44px] w-full rounded-lg bg-brand-500 py-2 text-sm font-medium text-white hover:bg-brand-600 disabled:opacity-40 transition-colors"
      >
        {busy ? "Importing…" : "Finish import"}
      </button>
    </section>
  );
}
