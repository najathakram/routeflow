import { readFileSync } from "fs";
import { join } from "path";

/**
 * H4 (SA must): the composer PATCHes its OWN preview draft (preview, download, submit). Every one of those
 * PATCHes must carry the draft's token, threaded from each create / update response (a PDF render leaves it
 * alone, row 502). Otherwise the no-token log never goes quiet and making the token required would break the
 * composer. Source pin: the page is too heavy to mount here.
 */
const src = readFileSync(join(__dirname, "page.tsx"), "utf8");

/** The argument text of every `updateInvoice.mutate(...)` / `.mutateAsync(...)` call (balanced parens). */
function updateCalls(text: string): string[] {
  const out: string[] = [];
  const re = /updateInvoice\.mutate(?:Async)?\(/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    let depth = 1;
    let i = m.index + m[0].length;
    while (i < text.length && depth > 0) {
      if (text[i] === "(") depth += 1;
      else if (text[i] === ")") depth -= 1;
      i += 1;
    }
    out.push(text.slice(m.index, i));
  }
  return out;
}

describe("/invoices/new draft token (H4)", () => {
  it("every PATCH of the composer's draft sends expectedUpdatedAt from the draft token", () => {
    const calls = updateCalls(src);
    expect(calls.length).toBeGreaterThanOrEqual(2);
    for (const c of calls) {
      // the token is in the payload object, i.e. before the options object of .mutate(dto, opts)
      const payload = c.split(/\},\s*\{\s*\n?\s*onSuccess/)[0];
      expect(payload).toMatch(/expectedUpdatedAt:\s*draftToken\.current/);
    }
  });

  it("the token is taken from every create and update response", () => {
    expect(src).toMatch(/draftToken\.current\s*=\s*saved\?\.updatedAt/);
    expect(src).toMatch(/draftToken\.current\s*=\s*created\?\.updatedAt/);
  });

  it("W-3358: the token is only ever this page's own write, never a re-read of somebody else's", () => {
    const from = [...src.matchAll(/draftToken\.current = ([^;]+);/g)].map((m) => m[1]);
    // Preview and Download's save, the create, and Save's own save (also when its send fails)
    expect(from).toEqual(["saved?.updatedAt", "created?.updatedAt", "saved?.updatedAt"]);
  });

  it("W-3358: no save on this page says Reload (a reload empties the form), and both sends name a version", () => {
    expect(src).not.toMatch(/INVOICE_STALE_COPY/);
    const sends = [...src.matchAll(/await sendDraft\(\w+, ([^)]+)\);/g)].map((m) => m[1]);
    expect(sends).toEqual(["draftToken.current", "saved?.updatedAt"]);
    expect(src).not.toMatch(/\/send`/); // no send past sendDraft
  });
});
