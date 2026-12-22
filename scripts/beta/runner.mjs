// Playwright runner: signs in as the seeded local test admin and walks each row at each of its widths.
// Run as a child process: node runner.mjs <spec.json>. Playwright comes from apps/web's install; no new dependency.
import { locate } from "./steps.mjs";
import { createRequire } from "node:module";
import { readFileSync, writeFileSync, mkdirSync, appendFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BETA_BASE_URL, BETA_LOGINS, BETA_WIDTHS } from "./config.mjs";
import {
  assertLocalBase,
  assertLogin,
  loginTenant,
  readSeedConst,
  setupError,
} from "./capture.mjs";
import { createCollector } from "./flow.mjs";
import { loadLocalSaEnv } from "../lib/local-sa-env.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));

export async function run({ rows, outDir, baseUrl, slug, user, pass }, deps = {}) {
  // W-2570: the platform-admin password is typed on the local stack's own address only
  const saRow = rows.find((r) => BETA_LOGINS[r.login]?.platformAdmin);
  if (saRow && !(URL.canParse(baseUrl) && new URL(baseUrl).origin === BETA_BASE_URL))
    throw new Error(
      `row ${saRow.name}: login platformAdmin is local only (${BETA_BASE_URL}); refusing this base URL`,
    );
  assertLocalBase(baseUrl);
  assertLogin({ BETA_LOGIN_USER: user, BETA_LOGIN_PASS: pass });
  // one value for the login field and the x-tenant-slug header, approved once before the browser starts
  const defaultWorkspace = loginTenant({
    BETA_LOGIN_TENANT: process.env.BETA_LOGIN_TENANT || slug,
  });
  // W-1816/W-2348: a row's "login" picks its own workspace and, for a persona with a user, its own seeded credentials;
  // every row is approved (and every persona password read) before the browser starts
  const readConst = deps.readSeedConst ?? readSeedConst;
  const sessionOf = (row) => {
    if (row.login === undefined) return { workspace: defaultWorkspace, user, pass };
    if (!Object.hasOwn(BETA_LOGINS, row.login))
      throw new Error(`row ${row.name}: unknown login ${JSON.stringify(row.login)}`);
    const p = BETA_LOGINS[row.login];
    if (p.platformAdmin) {
      const env = deps.env ?? process.env;
      const { PLAYWRIGHT_SA_USERNAME: saUser, PLAYWRIGHT_SA_PASSWORD: saPass } = env;
      if (!saUser || !saPass)
        throw new Error(
          `row ${row.name}: login platformAdmin needs PLAYWRIGHT_SA_USERNAME and PLAYWRIGHT_SA_PASSWORD (npm run local:sa); refusing to run`,
        );
      return { platformAdmin: true, user: saUser, pass: saPass };
    }
    const workspace = loginTenant({ BETA_LOGIN_TENANT: p.tenant });
    return p.user
      ? { workspace, user: p.user, pass: readConst(p.passConst) }
      : { workspace, user, pass };
  };
  const sessions = rows.map(sessionOf);
  const chromium =
    deps.chromium ??
    createRequire(path.join(HERE, "..", "..", "apps", "web", "package.json"))("@playwright/test")
      .chromium;
  mkdirSync(outDir, { recursive: true });
  const log = path.join(outDir, "flow.log");
  writeFileSync(log, "");
  const browser = await chromium.launch();
  let failed = 0;
  for (const [ri, row] of rows.entries()) {
    const { platformAdmin, workspace, user, pass } = sessions[ri];
    for (const width of row.widths ?? BETA_WIDTHS) {
      const ctx = await browser.newContext({
        baseURL: baseUrl,
        viewport: { width, height: 900 },
        // a SUPER_ADMIN has no tenant: the web's admin login sends no tenant header
        extraHTTPHeaders: platformAdmin ? {} : { "x-tenant-slug": workspace },
      });
      const page = await ctx.newPage();
      const col = createCollector();
      // a response matching a declared `expect` entry (method, path prefix, exact status) is not a failure,
      // and neither is the console line the browser logs for it (matched by the message's location url, either event order)
      const expects = row.expect ?? [];
      const seen = new Set();
      const okUrls = new Set();
      const byUrl = new Map();
      page.on("console", (m) => {
        if (m.type() !== "error") return;
        const url = m.location?.()?.url ?? "";
        if (okUrls.has(url)) return;
        const text = m.text().slice(0, 200);
        col.consoleErrors.push(text);
        byUrl.set(url, [...(byUrl.get(url) ?? []), text]);
      });
      page.on("response", (r) => {
        const u = new URL(r.url());
        const hit = expects.findIndex(
          (x) =>
            x.method === r.request().method() &&
            u.pathname.startsWith(x.path) &&
            x.status === r.status(),
        );
        if (hit >= 0) {
          seen.add(hit);
          okUrls.add(r.url());
          for (const t of byUrl.get(r.url()) ?? []) {
            const i = col.consoleErrors.indexOf(t);
            if (i >= 0) col.consoleErrors.splice(i, 1);
          }
        } else if (r.status() >= 400)
          col.failedRequests.push({ status: r.status(), url: u.pathname });
      });
      const note = (step, ok, t0, error) =>
        appendFileSync(
          log,
          JSON.stringify({
            row: row.name,
            width,
            step,
            ok,
            ms: Date.now() - t0,
            ...(error ? { error } : {}),
            ...col.snapshot(),
          }) + "\n",
        );
      let rowOk = true;
      try {
        let t = Date.now();
        if (platformAdmin) {
          await page.goto("/admin-login");
          await page.getByPlaceholder("Platform admin username").fill(user);
          await page.getByPlaceholder("Password", { exact: true }).fill(pass);
        } else {
          await page.goto("/login");
          await page.getByLabel("Workspace ID").fill(workspace);
          await page.getByLabel("Username or email").fill(user);
          await page.getByPlaceholder("Enter your password").fill(pass);
        }
        await page.getByRole("button", { name: "Sign in", exact: true }).click();
        const home = platformAdmin ? "**/admin/dashboard" : "**/dashboard";
        await page.waitForURL(home, { timeout: 30_000 });
        col.reset(); // a row is judged from its own goto onward
        note("login", true, t);
        t = Date.now();
        await page.goto(row.path);
        note(`goto ${row.path}`, true, t);
        for (const step of row.steps) {
          t = Date.now();
          const [verb, arg] = Object.entries(step)[0];
          try {
            if (verb === "goto") await page.goto(arg);
            else if (verb === "click") await locate(page, "click", arg).click({ timeout: 15_000 });
            else if (verb === "fill") await locate(page, "fill", arg).fill(arg.value);
            else if (verb === "select")
              await locate(page, "select", arg).selectOption(arg.value, { timeout: 15_000 });
            else if (verb === "waitFor") {
              // visible elements only: a hidden first match (a closed dialog, a sr-only copy) must not satisfy or stall the wait
              const loc = arg.role
                ? page.getByRole(arg.role, { name: arg.name })
                : page.getByText(arg.text);
              await loc.filter({ visible: true }).first().waitFor({ timeout: 15_000 });
            } else if (verb === "press") await page.keyboard.press(arg);
            note(verb, true, t);
          } catch {
            note(verb, false, t);
            rowOk = false;
            break;
          }
        }
        const missing = expects.filter((_, i) => !seen.has(i));
        if (rowOk && missing.length) {
          const x = missing[0];
          note(
            "expect",
            false,
            Date.now(),
            `expected ${x.method} ${x.path} ${x.status} never arrived`,
          );
          rowOk = false;
        }
      } catch (e) {
        note("setup", false, Date.now(), setupError(e, [user, pass]));
        rowOk = false;
      }
      await page
        .screenshot({
          path: path.join(outDir, `${row.name}@${width}.png`),
          fullPage: true,
          animations: "disabled", // W-1907: a mid-transition frame is not evidence
        })
        .catch(() => {});
      if (!rowOk) failed++;
      await ctx.close();
    }
  }
  await browser.close();
  return { failed };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const spec = JSON.parse(readFileSync(process.argv[2], "utf8"));
  // cwd is the tick's tree, where `npm run local:sa` wrote the throwaway account
  loadLocalSaEnv(process.env, path.resolve("local-assets", "local-sa.env"));
  const { failed } = await run({
    ...spec,
    user: process.env.BETA_LOGIN_USER,
    pass: process.env.BETA_LOGIN_PASS,
  });
  process.exit(failed > 0 ? 4 : 0);
}
