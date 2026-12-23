import { serverDidNotJudge } from "./refresh-no-answer";

/**
 * W-2741: a page load during an outage. Repeats `refresh` while the server doesn't answer (after 2, 4, 8, then every
 * 15 s) and hands `judged` its verdict once. Returns the stop: after it nothing more is sent or handed over.
 */
export function refreshUntilJudged<T>(
  refresh: () => Promise<T | null>,
  judged: (session: T | null) => void,
): () => void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const ask = async (gap: number) => {
    let session: T | null = null;
    try {
      session = await refresh();
    } catch (err) {
      if (stopped) return;
      if (serverDidNotJudge(err)) {
        timer = setTimeout(() => void ask(Math.min(gap * 2, 15_000)), gap);
        return;
      }
    }
    if (!stopped) judged(session);
  };
  void ask(2_000);
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}
