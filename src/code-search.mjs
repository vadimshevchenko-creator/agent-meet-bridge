import path from "node:path";
import { lstat, readdir, readFile } from "node:fs/promises";
import { runProcess } from "./harnesses/process-runner.mjs";
import { redactSecrets } from "./project-index.mjs";
import { IGNORED_DIRECTORIES, isSearchableFile, isSensitive } from "./workspace-context.mjs";

const MAX_FILE_BYTES = 512 * 1024;
const MAX_CANDIDATES = 2_000;
const STOP_WORDS = new Set(["about", "please", "could", "would", "should", "what", "where", "which", "does", "this", "that", "with", "from", "there", "these", "как", "что", "это"]);
const termsFor = (query) => [...new Set(String(query ?? "").toLowerCase().match(/[\p{L}\p{N}_$-]{3,}/gu) ?? [])]
  .filter((term) => !STOP_WORDS.has(term)).slice(0, 4);
const eligible = isSearchableFile;
const hits = (text, terms) => terms.reduce((count, term) => count + Number(text.toLowerCase().includes(term)), 0);
const formatRow = (row) => `${row.path}:${row.line}: ${row.text}`;

const scanNode = async (workspace, terms, deadline) => {
  const queue = [workspace];
  const candidates = [];
  let files = 0;
  let bytes = 0;
  while (queue.length && files < 2_500 && bytes < 16 * 1024 * 1024 && candidates.length < MAX_CANDIDATES && Date.now() < deadline) {
    const directory = queue.shift();
    let entries;
    try { entries = await readdir(directory, { withFileTypes: true }); } catch { continue; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (Date.now() >= deadline || files >= 2_500 || bytes >= 16 * 1024 * 1024 || candidates.length >= MAX_CANDIDATES) break;
      if (entry.isSymbolicLink() || isSensitive(entry.name)) continue;
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        if (!IGNORED_DIRECTORIES.has(entry.name.toLowerCase())) queue.push(absolute);
        continue;
      }
      const relative = path.relative(workspace, absolute);
      if (!entry.isFile() || !eligible(relative)) continue;
      files++;
      try {
        const stats = await lstat(absolute);
        if (!stats.isFile() || stats.size > MAX_FILE_BYTES) continue;
        bytes += stats.size;
        const text = await readFile(absolute, "utf8");
        if (text.includes("\0")) continue;
        const lines = text.split(/\r?\n/);
        const safeLines = redactSecrets(text).split(/\r?\n/);
        for (let i = 0; i < lines.length && candidates.length < MAX_CANDIDATES; i++) {
          if (hits(lines[i], terms)) candidates.push({ path: relative, line: i + 1, text: safeLines[i] ?? "[redacted]" });
        }
      } catch { /* Files may disappear or be unreadable during a search. */ }
    }
  }
  return { candidates, truncated: queue.length > 0 || candidates.length >= MAX_CANDIDATES || files >= 2_500 || bytes >= 16 * 1024 * 1024 || Date.now() >= deadline };
};

const searchGit = async (workspace, terms, deadline) => {
  const args = ["-C", workspace, "-c", "core.quotePath=false", "grep", "-n", "-I", "-i", "--no-color", "--null", "-F"];
  for (const term of terms) args.push("-e", term);
  args.push("--", ".");
  let output;
  try {
    output = await runProcess({ command: "git", args, timeoutMs: Math.max(1, deadline - Date.now()), maxOutputBytes: 2 * 1024 * 1024 });
  } catch (error) {
    if (error.result?.code === 1) return { candidates: [], truncated: false };
    throw error;
  }
  const candidates = [];
  const checked = new Map();
  let truncated = false;
  // --null separates the filename and line number, so colons in paths are safe.
  for (const match of output.stdout.matchAll(/([^\0]+)\0(\d+)\0([^\n]*)(?:\n|$)/g)) {
    if (Date.now() >= deadline || candidates.length >= MAX_CANDIDATES) { truncated = true; break; }
    const relative = match[1];
    if (!eligible(relative)) continue;
    if (!checked.has(relative)) {
      try {
        const stats = await lstat(path.join(workspace, relative));
        checked.set(relative, stats.isFile() && stats.size <= MAX_FILE_BYTES
          ? redactSecrets(await readFile(path.join(workspace, relative), "utf8")).split(/\r?\n/)
          : null);
      } catch { checked.set(relative, null); }
    }
    const lines = checked.get(relative);
    if (lines) candidates.push({ path: relative, line: Number(match[2]), text: lines[Number(match[2]) - 1] ?? "[redacted]" });
  }
  return { candidates, truncated };
};

export const searchCode = async (options = {}) => {
  try {
    const { workspace, query, maxResults = 12, maxChars = 4_000, timeoutMs = 2_000 } = options;
    const root = path.resolve(workspace);
    const terms = termsFor(query);
    if (!terms.length || maxResults <= 0 || maxChars <= 0 || timeoutMs <= 0) return { results: [], truncated: false, engine: "node" };
    const deadline = Date.now() + Math.min(timeoutMs, 30_000);
    let found;
    let engine = "git";
    try { found = await searchGit(root, terms, deadline); }
    catch { engine = "node"; found = await scanNode(root, terms, deadline); }
    found.candidates.sort((a, b) => hits(b.text, terms) - hits(a.text, terms) || a.path.split(path.sep).length - b.path.split(path.sep).length || a.path.localeCompare(b.path) || a.line - b.line);
    const results = [];
    let remaining = maxChars;
    let truncated = found.truncated;
    for (const candidate of found.candidates) {
      const overhead = formatRow({ ...candidate, text: "" }).length + Number(results.length > 0);
      if (results.length >= maxResults || remaining <= overhead) { truncated = true; break; }
      const sanitized = redactSecrets(candidate.text).trim();
      const text = sanitized.slice(0, Math.min(400, remaining - overhead));
      if (text.length < sanitized.length) truncated = true;
      results.push({ ...candidate, text });
      remaining -= overhead + text.length;
    }
    return { results, truncated, engine };
  } catch { return { results: [], truncated: false, engine: "node", error: "Code search failed" }; }
};

export const formatSearchResults = (result) => (result?.results ?? []).map(formatRow).join("\n");
