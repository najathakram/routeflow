import path from "path";

/**
 * Where the Playwright setup project writes, and every project reads, the saved session files.
 *
 * Default is the shared `e2e/setup/.auth`. Two lanes pointed at different servers share that
 * directory, so the later lane's setup rewrites the earlier lane's session and a project then
 * runs signed in against the wrong origin (B751). A lane that runs beside another sets
 * E2E_AUTH_DIR to its own directory (gitignored paths only, e.g. under `local-assets/`).
 */
export function e2eAuthDir(env: Record<string, string | undefined> = process.env): string {
  const override = env.E2E_AUTH_DIR?.trim();
  return override ? path.resolve(override) : path.join(__dirname, "../e2e/setup/.auth");
}
