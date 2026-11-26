import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm, symlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { runProcess } from "../src/harnesses/process-runner.mjs";
import { searchCode, formatSearchResults } from "../src/code-search.mjs";

for (const git of [true, false]) test(`search redacts whole lines before clipping (${git ? "git" : "node"})`, async (t) => {
  const workspace = await fixture(t, git);
  const values = [
    '"apiKey": "hidden-json-value"', 'password = "hidden code value"',
    'auth: hidden-yaml-value', 'const clientSecret = "hidden-client-value";',
    'PWD=hidden-env-value', 'accessKey: "hidden-access-value"',
    'credential = "hidden-credential-value"', 'passwd: hidden-passwd-value',
    'voice sk-abcdefgh1234 xai-abcdefgh1234 ghp_abcdefgh1234 AKIA1234567890ABCDEF',
    'voice eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.signature',
    'privateKey: "-----BEGIN PRIVATE KEY-----hidden-key-material-----END PRIVATE KEY-----"',
    'password = "hidden-long-' + 'x'.repeat(500) + '"',
  ];
  await writeFile(path.join(workspace, "config.json"), values.join("\n"));
  if (git) await runProcess({ command: "git", args: ["-C", workspace, "add", "config.json"] });
  for (const query of ["apiKey password auth", "clientSecret PWD accessKey", "credential passwd privateKey", "voice"]) {
    const result = await searchCode({ workspace, query, maxResults: 30, maxChars: 12000 });
    const text = formatSearchResults(result);
    assert.doesNotMatch(text, /hidden-|sk-abcdefgh|xai-abcdefgh|ghp_abcdefgh|AKIA1234567890ABCDEF|eyJhbGci/);
    assert.match(text, /\[redacted\]/);
  }
});

for (const git of [true, false]) test(`search excludes local configuration (${git ? "git" : "node"})`, async (t) => {
  const workspace = await fixture(t, git);
  const names = ["config.local.json", "settings.local.yaml", "secrets.json", "credentials.json", ".npmrc", ".netrc", "firebase.json", "service-account.json", "serviceAccountKey.json", "key.pem", "key.key", "key.p12"];
  for (const name of names) await writeFile(path.join(workspace, name), "privateconfiguration sentinel");
  if (git) await runProcess({ command: "git", args: ["-C", workspace, "add", "."] });
  assert.deepEqual((await searchCode({ workspace, query: "privateconfiguration" })).results, []);
});

for (const git of [true, false]) test(`multiline private keys are redacted without shifting line numbers (${git ? "git" : "node"})`, async (t) => {
  const workspace = await fixture(t, git);
  await writeFile(path.join(workspace, "embedded.txt"), "-----BEGIN PRIVATE KEY-----\nneedle-private-body\n-----END PRIVATE KEY-----\nneedle-public-line\n");
  if (git) await runProcess({ command: "git", args: ["-C", workspace, "add", "embedded.txt"] });
  const result = await searchCode({ workspace, query: "needle" });
  assert.doesNotMatch(formatSearchResults(result), /needle-private-body/);
  assert.ok(result.results.some(row => row.line === 4 && row.text === "needle-public-line"));
});

const fixture = async (t, git = true) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "code-search-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const files = {
    "src/deep/one.mjs": "const greeting = 'Привіт зустріч';\nconst meeting = 'voice';\n",
    "README.md": "Voice meeting зустріч\n" + "voice ".repeat(100) + "\n",
    ".env": "voice secret\n", "src/secret.json": "voice secret\n",
    "credentials/normal.txt": "voice secret\n",
    "node_modules/dep/index.js": "voice secret\n", "data/pack.md": "voice secret\n",
    "dist/index.js": "voice secret\n", "package-lock.json": "voice secret\n",
    "src/output.min.js": "voice secret\n", "src/binary.mjs": "voice\0binary",
    "src/large.js": "voice ".repeat(100_000),
  };
  for (const [name, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await writeFile(path.join(root, name), text);
  }
  await symlink(path.join(root, ".env"), path.join(root, "link.txt"));
  if (git) {
    await runProcess({ command: "git", args: ["-C", root, "init", "-q"] });
    await runProcess({ command: "git", args: ["-C", root, "add", "."] });
    await runProcess({ command: "git", args: ["-C", root, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "fixture"] });
  }
  return root;
};

for (const git of [true, false]) test(`search finds ASCII and Cyrillic safely (${git ? "git" : "fallback"})`, async (t) => {
  const workspace = await fixture(t, git);
  const result = await searchCode({ workspace, query: "VOICE зустріч" });
  assert.equal(result.engine, git ? "git" : "node");
  assert.ok(result.results.length >= 3);
  assert.equal(result.results[0].path, "README.md");
  assert.equal(result.results[0].line, 1);
  assert.ok(result.results.some((r) => r.text.includes("Привіт")));
  assert.ok(result.results.every((r) => ["README.md", "src/deep/one.mjs"].includes(r.path)));
  assert.ok(result.results.every((r) => r.text.length <= 400));
  assert.match(formatSearchResults(result), /README\.md:1: Voice meeting зустріч/);
  const capped = await searchCode({ workspace, query: "voice", maxResults: 1, maxChars: 35 });
  assert.equal(capped.results.length, 1);
  assert.equal(capped.truncated, true);
  assert.ok(formatSearchResults(capped).length <= 35);
  const empty = await searchCode({ workspace, query: "voice", maxResults: 0 });
  assert.deepEqual(empty.results, []);
});

test("search never throws on absent workspace, malformed query, or empty terms", async () => {
  assert.deepEqual((await searchCode(null)).results, []);
  assert.deepEqual((await searchCode({ workspace: "/nonexistent/code-search", query: "voice" })).results, []);
  assert.deepEqual((await searchCode({ workspace: null, query: "voice" })).results, []);
  assert.deepEqual((await searchCode({ workspace: ".", query: "a !" })).results, []);
  assert.deepEqual((await searchCode({ workspace: ".", query: { toString() { throw new Error("bad query"); } } })).results, []);
  assert.deepEqual((await searchCode({ workspace: ".", query: "voice", timeoutMs: 0 })).results, []);
});

test("search falls back when git is unavailable", async (t) => {
  const workspace = await fixture(t, false);
  const previous = process.env.PATH;
  try {
    process.env.PATH = "";
    const result = await searchCode({ workspace, query: "Привіт" });
    assert.equal(result.engine, "node");
    assert.equal(result.results[0].path, "src/deep/one.mjs");
  } finally {
    if (previous === undefined) delete process.env.PATH;
    else process.env.PATH = previous;
  }
});
