// W-1956: the scripted docs check that replaces the lead's docs mark on a desk docs PR.
// Pure judgement here (paths, size, which runners to call); the runners that touch git live in docs-check-run.mjs.
// The register prefix comes from registry-root.mjs (no reader names the register path itself).
import { registrySource } from "../lib/registry-root.mjs";
import { matchesAny } from "./read-rule.mjs";

/** A bug file or status file of the register: <prefix>/<subdir>/..., subdirs from config.deskRegisterSubdirs. */
export const isDeskCampaignPath = (f, config, prefix = registrySource().prefix) =>
  (config.deskRegisterSubdirs ?? []).some((d) => f.startsWith(`${prefix}/${d}/`));

/** The generated code-map refresh: the generated tree and _meta.json (config.docsCheck.generatedGlobs). */
export const isGeneratedMapPath = (f, config) =>
  matchesAny(f, config.docsCheck?.generatedGlobs ?? []);

const isLessonsPath = (f) => f.startsWith(".claude/lessons/");

// deskDocsGlobs never reach into the register (the ledger and board stay with the lead): a glob match counts
// only when the path is not under the register prefix; a campaign bug/status file is admitted by its own rule.
const underRegister = (f, prefix = registrySource().prefix) =>
  f === prefix || f.startsWith(`${prefix}/`);

/** Every path (old and new) is under deskDocsGlobs or is a campaign bug/status file. At least one path. */
export const deskDocsPaths = (paths, config) =>
  paths.length > 0 &&
  paths.every(
    (f) =>
      (matchesAny(f, config.deskDocsGlobs) && !underRegister(f)) || isDeskCampaignPath(f, config),
  );

const changed = (f) => (f.additions ?? 0) + (f.deletions ?? 0);

/**
 * Judge one PR. files: [{ filename, previous?, additions, deletions }]. run: { leak, sync, lessons }, each an async
 * () => { ok, detail }; a check runs only when it applies, and only after the cheap path and size rules pass.
 * Returns { ok, reasons[] }. A runner that throws fails closed.
 */
export async function docsCheck({ files, config, run }) {
  const reasons = [];
  const paths = [...new Set(files.flatMap((f) => [f.filename, f.previous].filter(Boolean)))];
  const outside = paths.filter((f) => !deskDocsPaths([f], config));
  if (outside.length || !paths.length)
    reasons.push(
      outside.length
        ? `paths: ${outside[0]}${outside.length > 1 ? ` +${outside.length - 1}` : ""} is not docs, code-map, lessons or a bug/status file`
        : "paths: no files",
    );
  const lines = files.reduce((n, f) => n + changed(f), 0);
  const max = config.docsCheck?.maxLines ?? 3000;
  const generatedOnly = paths.length > 0 && paths.every((f) => isGeneratedMapPath(f, config));
  if (lines > max && !generatedOnly)
    reasons.push(
      `size: ${lines} changed lines (max ${max}; only the generated code-map is exempt)`,
    );
  if (reasons.length) return { ok: false, reasons };

  const steps = ["leak"];
  if (paths.some((f) => isDeskCampaignPath(f, config))) steps.push("sync");
  if (paths.some(isLessonsPath)) steps.push("lessons");
  for (const name of steps) {
    try {
      const r = await run[name]();
      if (!r?.ok) reasons.push(`${name}: ${r?.detail || "failed"}`);
    } catch (e) {
      reasons.push(`${name}: ${e.message}`);
    }
  }
  return { ok: reasons.length === 0, reasons };
}
