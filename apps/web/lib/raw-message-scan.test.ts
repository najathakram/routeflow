import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  locatedRawMessageReadsInOnError,
  onErrorHandlerCount,
  rawMessageReads,
  rawMessageReadsInOnError,
  scanTree,
} from "./raw-message-scan";
import ALLOWLIST from "./raw-message-allowlist.json";

/**
 * B986 static pin: no non-test source under apps/web reads a server / axios message outside the closed allowlist
 * `raw-message-allowlist.json`. A RATCHET: each file's count must EQUAL its entry (a new read anywhere fails, and removing a
 * read without lowering the entry fails too). There is NO hand-edited pending total (two PRs that each remove an entry used to
 * clash on it): the pending sum is DERIVED from the allowlist and checked against the scan. The PERMANENT entries are pinned
 * exactly (file + count); a PENDING entry must carry a tracked-id (B### or SA-###) reason, so the allowlist cannot grow silently.
 */
const WEB = path.resolve(__dirname, "..");

type Entry = { count: number; why: string; permanent?: boolean };
const allow = ALLOWLIST as Record<string, Entry>;

/** Reads that are lookups, classifications or logs and never render the text. Pinned EXACTLY (file -> count). */
const PERMANENT_EXPECTED: Record<string, number> = {
  "lib/api/restriction-warning.ts": 1,
  "app/(dashboard)/orders/_components/scan/useScanCodeHandler.ts": 2,
  "lib/buyer-auth-context.tsx": 2,
  "lib/credit-note-error-copy.ts": 1,
  "lib/customer-form-error-copy.ts": 1,
  "lib/e2e-setup-guard.ts": 2,
  "lib/generic-toast-copy.ts": 1,
  "lib/hooks/useRealtimeUpdates.ts": 1,
  "lib/password-policy.ts": 1,
  "lib/reason-copy.ts": 1,
};

describe("no raw server message in apps/web UI (B986 ratchet)", () => {
  const found = scanTree(WEB);

  it("every file with a raw message read is allowlisted at its exact count", () => {
    const bad: string[] = [];
    for (const [f, n] of Object.entries(found)) {
      if (!allow[f]) bad.push(`${f}: ${n} raw message read(s), not allowlisted`);
      else if (allow[f].count !== n)
        bad.push(`${f}: ${n} read(s) but the allowlist says ${allow[f].count}`);
    }
    for (const f of Object.keys(allow))
      if (!found[f]) bad.push(`${f}: allowlisted but has no raw message read (delete the entry)`);
    expect(bad).toEqual([]);
  });

  it("the PERMANENT entries are exactly the expected files and counts, each with a reason", () => {
    const perm = Object.fromEntries(
      Object.entries(allow)
        .filter(([, e]) => e.permanent)
        .map(([f, e]) => [f, e.count]),
    );
    expect(perm).toEqual(PERMANENT_EXPECTED);
    for (const e of Object.values(allow)) expect(e.why.length).toBeGreaterThan(8);
  });

  it("the PENDING total is derived: the allowlist's pending sum equals the pending reads the scan finds", () => {
    const pendingFiles = Object.entries(allow).filter(([, e]) => !e.permanent);
    const allowed = pendingFiles.reduce((a, [, e]) => a + e.count, 0);
    const scanned = pendingFiles.reduce((a, [f]) => a + (found[f] ?? 0), 0);
    expect(scanned).toBe(allowed);
  });

  it("the allowlist cannot grow without a reason: every PENDING entry names its tracked id (B### or SA-###)", () => {
    for (const [f, e] of Object.entries(allow))
      if (!e.permanent)
        expect({ f, why: e.why }).toEqual({ f, why: expect.stringMatching(/^(B|SA-)\d{3}/) });
  });
});

/**
 * WALKER-level proof: real FILE fixtures in a temp tree, one per bypass form, run through the same `scanTree` the ratchet uses.
 * A form the scanner stops catching turns its fixture red.
 */
describe("scanTree catches every bypass form (file fixtures)", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rf-b986-scan-"));
  const write = (name: string, body: string) => {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), body);
  };

  const MUST_CATCH: Record<string, string> = {
    "a/response-data.ts": "toast({ title: err?.response?.data?.message });",
    "a/alias-err.ts": "const m = err.message;",
    "a/alias-e.ts": "const m = e?.message ?? 'x';",
    "a/cast.ts": "const m = (err as Error).message;",
    "a/cast-any.ts": "const m = (e as any)?.message;",
    "a/cast-object.ts": "const m = (err as { message?: string })?.message;",
    "a/bracket.ts": 'const m = err["message"]; const n = data?.["message"];',
    "a/bracket-single.ts": "const m = body['message'];",
    "a/destructure.tsx": "const { message } = err;",
    "a/destructure-rename.ts": "const { message: msg } = error;",
    "a/destructure-nested.ts": "const { data: { message } } = err.response;",
    "a/payload-alias.ts": "const p = r.response.data; toast(payload.message);",
    "a/body-alias.ts": "setError(body.message);",
    "a/res-alias.ts": "setError(res.data.message);",
    "a/after-slashes-in-string.ts": 'const u = "https://x.test/a//b"; const m = err.message;',
    "a/after-slashes-in-single.ts": "const u = 'a//b'; const m = e.message;",
    "a/template.tsx": "const t = `Failed: ${err.message}`;",
    "a/template-nested.tsx": "const t = `a ${cond ? `b ${e.message}` : ''}`;",
    "a/jsx.tsx": "const x = <p>{err.message}</p>;",
    // The two JSX holes the string-masking scanner had: an apostrophe in JSX TEXT, and `/>` after a quoted attribute.
    "a/jsx-apostrophe.tsx": "const x = <p>Don't show {err.message}</p>;",
    "a/jsx-apostrophe-after.tsx": "const x = <p>It's {err.message} and it's {e.message}</p>;",
    "a/jsx-selfclose.tsx": 'const x = <><input value="a" />{err.message}</>;',
    "a/jsx-attr-expr.tsx": 'const x = <Alert title="oops" description={body.message} />;',
    "a/gate-receiver.tsx": "const x = <p>{gate.message}</p>;",
  };
  const MUST_IGNORE: Record<string, string> = {
    "b/line-comment.ts": "// err.message is never shown\nconst x = 1;",
    "b/block-comment.ts": "/* e.message and response.data.message */ const x = 1;",
    "b/in-string.ts": "const s = 'err.message'; const t = \"data.message\";",
    "b/in-template-text.ts": "const s = `the text err.message here`;",
    "b/regex.ts": "const re = /err.message/; const ok = 1;",
    "b/other-receiver.ts": "const x = thing.message; const y = form.message;",
    "b/test-file.test.ts": "const m = err.message;",
  };
  beforeAll(() => {
    for (const [f, b] of Object.entries({ ...MUST_CATCH, ...MUST_IGNORE })) write(f, b);
  });
  afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

  it.each(Object.keys(MUST_CATCH))("catches %s", (f) => {
    expect(scanTree(root)[f]).toBeGreaterThanOrEqual(1);
  });

  it.each(Object.keys(MUST_IGNORE))("ignores %s", (f) => {
    expect(scanTree(root)[f]).toBeUndefined();
  });

  it("counts a read once even when two forms match it, and every read on a line", () => {
    expect(rawMessageReads("const a = err?.response?.data?.message ?? err.message;")).toHaveLength(
      2,
    );
    expect(rawMessageReads("x = (err as Error).message")).toHaveLength(1);
  });

  it("a JSX apostrophe or a self-closing tag no longer blanks the rest of the line", () => {
    expect(rawMessageReads("const x = <p>Don't {err.message}</p>;")).toHaveLength(1);
    expect(rawMessageReads('const x = <><input value="a" />{err.message}</>;')).toHaveLength(1);
  });

  it(".ts mode parses type assertions and generics", () => {
    expect(
      rawMessageReads("const m = (<Error>err).message; const f = <T,>(x: T) => x;", "ts"),
    ).toHaveLength(1);
  });
});

/**
 * W-1933: the per-file ratchet above counts reads, it does not say WHERE. The payment edit save kept a raw
 * `err?.response?.data?.message` in its `onError` (behind payEditCopy) and the count stayed at its allowlisted number. These
 * pins name the handler: the invoice page's payment edit save and row Void answer with fixed copy only.
 */
describe("rawMessageReadsInOnError (W-1933)", () => {
  const call = (body: string) =>
    `updatePayment.mutate(body, { onSuccess: () => ok(), onError: (err: any) => { ${body} } });`;

  it("finds a raw read inside the named call's onError, arrow or method form", () => {
    expect(
      rawMessageReadsInOnError(
        call("toast({ description: payEditCopy(err) ?? err?.response?.data?.message ?? 'x' });"),
        "updatePayment.mutate",
      ),
    ).toHaveLength(1);
    expect(
      rawMessageReadsInOnError(
        "updatePayment.mutate(b, { onError(e) { toast(e.message); } });",
        "updatePayment.mutate",
      ),
    ).toHaveLength(1);
  });

  it("ignores a read outside the onError, in another call, and fixed-copy handlers", () => {
    expect(
      rawMessageReadsInOnError(
        "updatePayment.mutate(b, { onSuccess: () => toast(res.data.message) });",
        "updatePayment.mutate",
      ),
    ).toEqual([]);
    expect(
      rawMessageReadsInOnError(
        "other.mutate(b, { onError: (err) => toast(err.message) });",
        "updatePayment.mutate",
      ),
    ).toEqual([]);
    expect(
      rawMessageReadsInOnError(
        call("toast({ description: payEditCopy(err) ?? genericToastCopy(err) });"),
        "updatePayment.mutate",
      ),
    ).toEqual([]);
  });

  it("the invoice page's payment edit save and row Void read no server text in their onError", () => {
    const page = fs.readFileSync(path.join(WEB, "app/(dashboard)/invoices/[id]/page.tsx"), "utf8");
    expect(onErrorHandlerCount(page, "updatePayment.mutate")).toBe(2); // the edit save and the row Void: a rename must not leave this checking nothing
    expect(rawMessageReadsInOnError(page, "updatePayment.mutate")).toEqual([]);
  });

  it("the same pin, with each failing read named by file:line and a fix hint", () => {
    const page = fs.readFileSync(path.join(WEB, "app/(dashboard)/invoices/[id]/page.tsx"), "utf8");
    expect(
      locatedRawMessageReadsInOnError(page, "updatePayment.mutate").map(
        (r) =>
          `invoices/[id]/page.tsx:${r.line} reads \`${r.text}\` in an updatePayment onError: show fixed copy (genericToastCopy / payEditCopy), never the server text`,
      ),
    ).toEqual([]);
  });

  it("the located variant lists exactly the reads the plain scan lists", () => {
    const src =
      "updatePayment.mutate(b, { onError: (err) => { toast(err.message); log(err.response.data.detail); } });";
    const plain = rawMessageReadsInOnError(src, "updatePayment.mutate");
    expect(plain.length).toBeGreaterThan(0);
    expect(locatedRawMessageReadsInOnError(src, "updatePayment.mutate").map((r) => r.text)).toEqual(
      plain,
    );
  });
});

/** W-1942: the handler shapes the first W-1933 rule missed. Each fixture is a raw read in a payment handler. */
describe("rawMessageReadsInOnError: widened handler shapes (W-1942)", () => {
  const M = "updatePayment.mutate";
  const reads = (src: string, callee: string | RegExp = M) => rawMessageReadsInOnError(src, callee);

  it("a handler passed by name is resolved to its declaration in the file", () => {
    expect(
      reads(
        "const onFail = (err) => { toast(err.response.data.message); }; updatePayment.mutate(b, { onError: onFail });",
      ),
    ).toHaveLength(1);
    expect(
      reads(
        "function onFail(err) { toast(err.message); } updatePayment.mutate(b, { onError: onFail });",
      ),
    ).toHaveLength(1);
    expect(onErrorHandlerCount("updatePayment.mutate(b, { onError: unknownFn });", M)).toBe(0);
  });

  it("a message destructured in the parameter list is a read", () => {
    expect(
      reads(
        "updatePayment.mutate(b, { onError: ({ response: { data: { message } } }) => toast(message) });",
      ),
    ).toHaveLength(1);
    expect(
      reads("updatePayment.mutate(b, { onError: ({ message }) => toast(message) });"),
    ).toHaveLength(1);
    expect(reads("updatePayment.mutate(b, { onError: ({ response }) => toast(fixed) });")).toEqual(
      [],
    );
  });

  it("an alias outside RECEIVERS, and a differently named error parameter, are errors too", () => {
    expect(
      reads(
        "updatePayment.mutate(b, { onError: (err) => { const b = err.response.data; toast(b.message); } });",
      ),
    ).toHaveLength(1);
    expect(
      reads("updatePayment.mutate(b, { onError: (failure) => toast(failure.message) });"),
    ).toHaveLength(1);
    expect(
      reads(
        "updatePayment.mutate(b, { onError: (err) => { const x = other.thing; toast(x.message); } });",
      ),
    ).toEqual([]);
  });

  it("a mutateAsync().catch handler is scanned, inline or by name", () => {
    expect(
      reads(
        "updatePayment.mutateAsync(b).catch((err) => toast(err.message));",
        "updatePayment.mutateAsync",
      ),
    ).toHaveLength(1);
    expect(
      reads(
        "const h = (e) => toast(e.response.data.message); updatePayment.mutateAsync(b).catch(h);",
        "updatePayment.mutateAsync",
      ),
    ).toHaveLength(1);
    expect(
      reads("updatePayment.mutateAsync(b).catch(() => toast(fixed));", "updatePayment.mutateAsync"),
    ).toEqual([]);
  });

  it("a pattern callee covers every mutate / mutateAsync call", () => {
    expect(
      reads(
        "a.mutate(x, { onError: (e) => toast(e.message) }); b.mutateAsync(y).catch((e) => toast(e.message));",
        /\.(mutate|mutateAsync)$/,
      ),
    ).toHaveLength(2);
  });
});
