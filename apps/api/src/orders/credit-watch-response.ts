import { AsyncLocalStorage } from "async_hooks";
import { CallHandler, ExecutionContext, Injectable, NestInterceptor } from "@nestjs/common";
import type { CreditWatchBlock } from "@routeflow/types";
import { Observable } from "rxjs";
import { map } from "rxjs/operators";

/**
 * W-1963 C2: the `credit` block a saved write answers with under Watch. The judge (`judgeCreditAt`) notes the block when the
 * figures may be shown (`creditFiguresVisible`, decided there and nowhere else); this interceptor owns the note's lifetime
 * (one request) and merges it into a plain-object response. A response with no note is left exactly as it was, so "unset" and
 * every non-office principal see today's body. Nothing here reads a role.
 */
interface Note {
  block?: CreditWatchBlock;
}
const notes = new AsyncLocalStorage<Note>();

/** Called by the judge for a visible over-limit watch. Outside a request (a cron, a spec) it is a no-op. */
export function noteCreditWatch(block: CreditWatchBlock): void {
  const note = notes.getStore();
  if (note && !note.block) note.block = block;
}

/** W-3803: an edit that runs again answers for the attempt that was saved, not for the refused one. */
export function dropCreditWatch(): void {
  const note = notes.getStore();
  if (note) note.block = undefined;
}

@Injectable()
export class CreditWatchInterceptor implements NestInterceptor {
  intercept(_ctx: ExecutionContext, next: CallHandler): Observable<unknown> {
    const note: Note = {};
    return notes.run(note, () =>
      next
        .handle()
        .pipe(
          map((body: unknown) =>
            note.block && isPlainBody(body) && !("credit" in body)
              ? { ...body, credit: note.block }
              : body,
          ),
        ),
    );
  }
}

function isPlainBody(body: unknown): body is Record<string, unknown> {
  return (
    typeof body === "object" &&
    body !== null &&
    !Array.isArray(body) &&
    Object.getPrototypeOf(body) === Object.prototype
  );
}
