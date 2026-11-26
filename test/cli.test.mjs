import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as cliModule from "../src/cli.mjs";
import { ClaudeCodeHarness } from "../src/harnesses/claude-code-harness.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cli = path.join(root, "src/cli.mjs");

test("meeting chat callbacks redact, cap tool payload, and mirror only spoken text with the agent name", async () => {
  const sent = [];
  const callbacks = cliModule.createMeetingChatCallbacks({ getTransport: () => ({ sendChatMessage: text => { sent.push(text); return true; } }), agentName: "Атлас", mirror: true });
  assert.equal(await callbacks.onSendChat({ text: "sk-secret-token " + "x".repeat(3000) }), true);
  assert.equal(sent[0].length, 2000); assert.match(sent[0], /^\[redacted\]/);
  await callbacks.onAgentUtterance({ text: "Скинул в чат", interrupted: false });
  await callbacks.onAgentUtterance({ text: "sk-secret-token", interrupted: true });
  await callbacks.onAgentUtterance({ text: "SILENCE" });
  assert.deepEqual(sent.slice(1), ["Атлас: Скинул в чат", "Атлас: [redacted] …"]);
  const controller = new AbortController(); controller.abort();
  assert.equal(await callbacks.onSendChat({ text: "cancelled" }, { signal: controller.signal }), false);
  assert.equal(sent.length, 3);
  assert.equal(cliModule.createMeetingChatCallbacks({ getTransport: () => ({}) }).onAgentUtterance, undefined);
  assert.equal(await cliModule.createMeetingChatCallbacks({ getTransport: () => ({}) }).onSendChat({ text: "local" }), false);
});

test("chat callbacks redact unquoted authorization in tool and mirror posts", async () => {
  const sent = [];
  const callbacks = cliModule.createMeetingChatCallbacks({
    getTransport: () => ({ sendChatMessage: text => { sent.push(text); return true; } }), agentName: "Atlas", mirror: true,
  });
  await callbacks.onSendChat({ text: "Authorization: Bearer abcdef1234567890" });
  await callbacks.onAgentUtterance({ text: "Authorization: Bearer abcdef1234567890" });
  assert.deepEqual(sent, ["Authorization: Bearer [redacted]", "Atlas: Authorization: Bearer [redacted]"]);
});

test("tool chat forwards its generation signal while mirror chat stays independent", async () => {
  const calls = [];
  const callbacks = cliModule.createMeetingChatCallbacks({
    getTransport: () => ({ sendChatMessage: (...args) => { calls.push(args); return true; } }), agentName: "Atlas", mirror: true,
  });
  const controller = new AbortController();
  await callbacks.onSendChat({ text: "command" }, { signal: controller.signal });
  controller.abort();
  await callbacks.onAgentUtterance({ text: "Already said", interrupted: true });
  assert.equal(calls[0][1]?.signal, controller.signal);
  assert.deepEqual(calls[1], ["Atlas: Already said …"]);
});

for (const flag of ["--no-announce", "--no-open-sidecar", "--chat-mirror", "--no-chat-mirror"]) {
  test(`CLI accepts ${flag}`, () => {
    const result = spawnSync(process.execPath, [cli, "help", flag], {
      cwd: root,
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Agent Meet Bridge/);
  });
}

test("CLI accepts explicit fixed-page Notion notes flags", () => {
  const result = spawnSync(process.execPath, [
    cli,
    "help",
    "--notion-notes",
    "--notion-page-id",
    "00000000-0000-0000-0000-000000000000",
    "--notion-meeting-id",
    "activities-2026-08-25",
  ], {
    cwd: root,
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /--notion-notes/);
  assert.match(result.stdout, /--notion-page-id/);
  assert.match(result.stdout, /--notion-meeting-id/);
});

test("project knowledge status handles absent, current and stale packs", () => {
  assert.equal(typeof cliModule.formatProjectKnowledgeStatus, "function");
  assert.equal(cliModule.formatProjectKnowledgeStatus(null), "Project knowledge: none — run npm run index for faster answers");
  const pack = { text: "overview", meta: { chars: 8 }, stale: false };
  assert.equal(cliModule.formatProjectKnowledgeStatus(pack, "/cache/pack.md"), "Project knowledge: /cache/pack.md (8 chars)");
  assert.match(cliModule.formatProjectKnowledgeStatus({ ...pack, stale: true }, "/cache/pack.md"), /8 chars, stale — run npm run index/);
});

test("prewarm returns immediately and Claude resumes only after the private READY turn", async () => {
  assert.equal(typeof cliModule.startHarnessPrewarm, "function");
  const turns = [];
  let finishPrewarm;
  const harness = new ClaudeCodeHarness({ workspace: root, runner: async ({ args }) => {
    turns.push(args);
    if (turns.length === 1) await new Promise(resolve => { finishPrewarm = resolve; });
    return { stdout: JSON.stringify({ result: turns.length === 1 ? "READY" : "answer", session_id: "warm-session" }) };
  } });
  await harness.start();
  const prewarm = cliModule.startHarnessPrewarm(harness, { projectKnowledge: "Known architecture" });
  assert.equal(typeof prewarm.ask, "function");
  const answer = prewarm.ask({ prompt: "Where is the API?", allowWrites: false });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(turns.length, 1);
  assert.match(turns[0].at(-1), /README\/CLAUDE.md\/AGENTS.md/);
  assert.match(turns[0].at(-1), /Known architecture/);
  assert.match(turns[0].at(-1), /Reply with READY only/);
  assert.ok(turns[0].includes("dontAsk"));
  finishPrewarm();
  assert.equal(await prewarm.ready, undefined, "READY is discarded, never returned as a meeting answer");
  assert.equal((await answer).text, "answer");
  assert.ok(turns[1].includes("--resume"));
  assert.ok(turns[1].includes("warm-session"));
});

test("prewarm failure only logs and subsequent harness turns remain usable", async () => {
  assert.equal(typeof cliModule.startHarnessPrewarm, "function");
  const logs = [];
  let count = 0;
  const prewarm = cliModule.startHarnessPrewarm({ ask: async () => {
    if (++count === 1) throw new Error("Claude CLI not signed in");
    if (count === 2) throw new Error("question failed");
    return { text: "recovered" };
  } }, { logger: { warn: message => logs.push(message) } });
  await prewarm.ready;
  assert.deepEqual(logs, ["[harness] prewarm failed: Claude CLI not signed in"]);
  await assert.rejects(prewarm.ask({ prompt: "first" }), /question failed/);
  assert.deepEqual(await prewarm.ask({ prompt: "second" }), { text: "recovered" });
});

test("aborted meeting asks are skipped before they start and interrupt a running turn", async () => {
  const prompts = [];
  let interrupts = 0;
  let finishRunning;
  const prewarm = cliModule.startHarnessPrewarm({
    ask: async ({ prompt, signal }) => {
      assert.equal(signal, undefined, "the queue owns the signal");
      prompts.push(prompt);
      if (prompt === "prewarm" || prompt.includes("READY")) return { text: "READY" };
      if (prompt === "running") await new Promise(resolve => { finishRunning = resolve; });
      return { text: prompt };
    },
    interrupt: async () => { interrupts += 1; finishRunning?.(); },
  });
  await prewarm.ready;
  const runningController = new AbortController();
  const queuedController = new AbortController();
  const running = prewarm.ask({ prompt: "running", signal: runningController.signal });
  const stale = prewarm.ask({ prompt: "stale", signal: queuedController.signal });
  const fresh = prewarm.ask({ prompt: "fresh" });
  await new Promise(resolve => setImmediate(resolve));
  queuedController.abort();
  runningController.abort();
  await running;
  await assert.rejects(stale, { name: "AbortError" });
  assert.deepEqual(await fresh, { text: "fresh" });
  assert.equal(interrupts, 1);
  assert.deepEqual(prompts.slice(1), ["running", "fresh"]);
});
