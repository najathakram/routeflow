import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

// The API image's builder stage must be able to raise the Node heap for `nest build` (it runs out of
// memory in a 6 GiB Colima VM), but only when asked: with no arg the Railway build stays exactly as it was.
const ROOT = path.resolve(__dirname, "../../../..");
const read = (p: string) => fs.readFileSync(path.join(ROOT, p), "utf8");
const builder = (read("apps/api/Dockerfile").split(/^FROM /m)[1] ?? "").replace(/\r/g, "");

describe("api Dockerfile build heap", () => {
  it("declares NODE_BUILD_HEAP_MB in the builder stage with an empty default", () => {
    expect(builder).toMatch(/^ARG NODE_BUILD_HEAP_MB=$/m);
  });
  it("sets --max-old-space-size from the arg only when it is non-empty, around the build", () => {
    const run = /^RUN if .*(?:\\\n.*)*npm run build.*$/m.exec(builder)?.[0] ?? "";
    expect(run).toMatch(/\[ -n "\$NODE_BUILD_HEAP_MB" \]/);
    expect(run).toContain('NODE_OPTIONS="--max-old-space-size=$NODE_BUILD_HEAP_MB"');
  });
  it("the RUN line has no literal \\n and its script is valid shell (sh -n)", () => {
    const run = /^RUN if .*(?:\\\n.*)*npm run build.*$/m.exec(builder)?.[0] ?? "";
    expect(run).not.toContain("\\n"); // a literal backslash-n broke the build (R: #5112)
    const script = run.replace(/^RUN /, "").replace(/\\\n/g, " "); // Docker joins a continued RUN line
    const r = spawnSync("sh", ["-n"], { input: script, encoding: "utf8" });
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
  });
  it("never bakes the heap into the runtime image", () => {
    const runner =
      read("apps/api/Dockerfile")
        .replace(/\r/g, "")
        .split(/^FROM /m)[2] ?? "";
    expect(runner).not.toMatch(/NODE_BUILD_HEAP_MB|max-old-space-size/);
  });
  it("local compose passes 4096 to the shared api build", () => {
    const compose = read("docker-compose.yml").replace(/\r/g, "");
    const anchor = compose.split("x-api-build: &api-build")[1]?.split(/^services:/m)[0] ?? "";
    expect(anchor).toMatch(/args:\s*\n\s+NODE_BUILD_HEAP_MB: "4096"/);
  });
});

// Same contract for the web image: `next build` type-checks since #5671 and runs out of heap in a
// small Docker VM, so the builder stage takes an optional heap arg (empty default leaves Railway as is).
describe("web Dockerfile build heap", () => {
  const webDockerfile = read("apps/web/Dockerfile").replace(/\r/g, "");
  const webBuilder = webDockerfile.split(/^FROM /m)[1] ?? "";
  const webRun = /^RUN if .*(?:\\\n.*)*npm run build.*$/m.exec(webBuilder)?.[0] ?? "";

  it("declares NODE_BUILD_HEAP_MB in the builder stage with an empty default", () => {
    expect(webBuilder).toMatch(/^ARG NODE_BUILD_HEAP_MB=$/m);
  });
  it("sets --max-old-space-size from the arg only when it is non-empty, around the build", () => {
    expect(webRun).toMatch(/\[ -n "\$NODE_BUILD_HEAP_MB" \]/);
    expect(webRun).toContain('NODE_OPTIONS="--max-old-space-size=$NODE_BUILD_HEAP_MB"');
  });
  it("the RUN line has no literal \\n and its script is valid shell (sh -n)", () => {
    expect(webRun).not.toBe("");
    expect(webRun).not.toContain("\\n");
    const script = webRun.replace(/^RUN /, "").replace(/\\\n/g, " ");
    const r = spawnSync("sh", ["-n"], { input: script, encoding: "utf8" });
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
  });
  it("never bakes the heap into the runtime image", () => {
    const runner = webDockerfile.split(/^FROM /m)[2] ?? "";
    expect(runner).not.toMatch(/NODE_BUILD_HEAP_MB|max-old-space-size/);
  });
  it("local compose passes 4096 to the web build", () => {
    const compose = read("docker-compose.yml").replace(/\r/g, "");
    const web = compose.split("dockerfile: apps/web/Dockerfile")[1]?.split(/^ {2}\S.*:$/m)[0] ?? "";
    expect(web).toMatch(/args:[\s\S]*NODE_BUILD_HEAP_MB: "4096"/);
  });
});
