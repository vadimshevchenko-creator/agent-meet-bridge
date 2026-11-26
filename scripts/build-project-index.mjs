#!/usr/bin/env node
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { buildProjectPack, loadProjectPack, projectIndexDir } from "../src/project-index.mjs";

const packageRoot = fileURLToPath(new URL("../", import.meta.url));

try {
  try { process.loadEnvFile(path.join(packageRoot, ".env")); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  const { values } = parseArgs({ options: {
    workspace: { type: "string" }, model: { type: "string" }, force: { type: "boolean", default: false },
  } });
  const workspace = path.resolve(values.workspace ?? process.env.MEETING_AGENT_WORKSPACE ?? process.cwd());
  const started = performance.now();
  const cached = await loadProjectPack(workspace);
  let result;
  if (cached && !cached.stale && !values.force) {
    result = { path: path.join(projectIndexDir(workspace), "pack.md"), meta: cached.meta };
    console.log("Project index is current; skipped rebuild.");
  } else {
    result = await buildProjectPack({ workspace,
      model: values.model ?? process.env.MEETING_AGENT_HARNESS_MODEL ?? "claude-sonnet-5-5",
      command: process.env.MEETING_AGENT_HARNESS_COMMAND ?? "claude",
    });
  }
  console.log(`${result.path}\n${result.meta.chars} chars; ${((performance.now() - started) / 1000).toFixed(2)}s`);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
