import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { RealtimeVoiceRuntime } from "../src/realtime-voice-runtime.mjs";
import { BrowserMeetTransport } from "../src/browser-meet-transport.mjs";
import { createMeetingChatCallbacks } from "../src/cli.mjs";

class FakeSocket extends EventEmitter {
  static instances = [];

  constructor(url, options) {
    super();
    this.url = url;
    this.options = options;
    this.readyState = 0;
    this.sent = [];
    FakeSocket.instances.push(this);
    queueMicrotask(() => {
      this.readyState = 1;
      this.emit("open");
    });
  }

  send(message) {
    const event = JSON.parse(message);
    this.sent.push(event);
    if (event.type === "session.update") {
      queueMicrotask(() => this.event({ type: "session.updated", session: { id: "test-session" } }));
    }
  }

  close(code, reason) {
    this.readyState = 3;
    this.emit("close", code, Buffer.from(reason));
  }

  event(payload) {
    this.emit("message", Buffer.from(JSON.stringify(payload)), false);
  }
}

function makeRuntime(options = {}) {
  return new RealtimeVoiceRuntime({
    provider: "openai",
    apiKey: "test-key",
    agentName: "Ada",
    mode: "passive",
    instructions: "Meeting assistant",
    WebSocketImpl: FakeSocket,
    reconnect: false,
    roomQuietGraceMs: 0,
    ...options,
  });
}

test("OpenAI realtime configures audio, tools, and 48k-to-24k conversion", async () => {
  FakeSocket.instances = [];
  const runtime = makeRuntime({ harnessEnabled: true });
  await runtime.connect();
  const socket = FakeSocket.instances[0];
  assert.match(socket.url, /^wss:\/\/api\.openai\.com\/v1\/realtime/);
  assert.equal(socket.options.headers.Authorization, "Bearer test-key");
  const update = socket.sent[0];
  assert.equal(update.type, "session.update");
  assert.equal(update.session.audio.input.format.rate, 24_000);
  assert.equal(update.session.tools[0].name, "ask_agent");
  runtime.appendAudio(Buffer.alloc(9_600));
  const appended = socket.sent.at(-1);
  assert.equal(Buffer.from(appended.audio, "base64").length, 4_800);
  await runtime.close();
});

function fakeClock() {
  let now = 10_000;
  const jobs = new Map();
  let next = 0;
  return {
    now: () => now,
    timers: {
      setTimeout: (fn, delay) => { const id = ++next; jobs.set(id, { fn, at: now + delay }); return id; },
      clearTimeout: (id) => jobs.delete(id),
    },
    async advance(ms, runtime) {
      now += ms;
      for (const [id, job] of [...jobs]) {
        if (job.at <= now) { jobs.delete(id); job.fn(); }
      }
      await runtime.eventQueue;
    },
  };
}

async function turnFixture(t, options = {}) {
  const clock = fakeClock();
  const audio = [];
  const hands = [];
  let barges = 0;
  const runtime = makeRuntime({
    agentName: "Atlas", agentNameAliases: ["Атлас"], roomQuietGraceMs: 1200,
    now: clock.now, timers: clock.timers,
    onAudio: (bytes) => audio.push(bytes[0]),
    onHoldStart: () => hands.push("up"), onHoldEnd: () => hands.push("down"),
    onBargeIn: () => { barges += 1; }, ...options,
  });
  await runtime.connect();
  t.after(() => runtime.close());
  const socket = FakeSocket.instances.at(-1);
  const emit = async (event) => { socket.event(event); await runtime.eventQueue; };
  return { runtime, socket, clock, audio, hands, barges: () => barges, emit,
    transcript: (text) => emit({ type: "conversation.item.input_audio_transcription.completed", transcript: text }),
    created: (id) => emit({ type: "response.created", response: { id, metadata: runtime.responseRequest?.event.response.metadata } }),
    // Turn-taking tests use a transcribing provider. Pass null (or use
    // smallAudio) to exercise raw audio arriving before transcript evidence.
    delta: async (id, value, text = "Here is the answer") => {
      if (text && !runtime.responses.get(id)?.audioTranscripts?.size) {
        await emit({ type: "response.output_audio_transcript.delta", response_id: id, delta: text });
      }
      await emit({ type: "response.output_audio.delta", response_id: id, delta: Buffer.alloc(48_000, value).toString("base64") });
    },
    done: (id) => emit({ type: "response.done", response: { id } }),
  };
}

const smallAudio = (f, id, value, bytes = 4800) => f.emit({
  type: "response.output_audio.delta", response_id: id, delta: Buffer.alloc(bytes, value).toString("base64"),
});
const outputText = (f, id, text, legacy = false) => f.emit({
  type: legacy ? "response.audio_transcript.delta" : "response.output_audio_transcript.delta", response_id: id, delta: text,
});

async function slowLookup(t, options = {}) {
  let resolve;
  const logs = [];
  const f = await turnFixture(t, { harnessEnabled: true,
    logger: { debug: line => logs.push(line) },
    onHarnessRequest: () => new Promise(done => { resolve = done; }), ...options });
  await f.transcript("Атлас, найди информацию про enterprise модуль");
  await f.created("lookup");
  await f.emit({ type: "response.function_call_arguments.done", response_id: "lookup",
    name: "ask_agent", call_id: "lookup-call", arguments: '{}' });
  await f.done("lookup");
  return { ...f, logs, finish: async () => {
    resolve({ answer: "Enterprise is on dev" });
    await new Promise(done => setImmediate(done));
    await f.runtime.eventQueue;
  } };
}

test("long silent lookup explicitly requests and plays its result without another utterance", async t => {
  const f = await slowLookup(t);
  await f.clock.advance(180_000, f.runtime);
  await f.finish();
  const request = f.socket.sent.find(e => e.type === "response.create");
  assert.ok(request);
  assert.match(request.response.instructions, /tool result/i);
  await f.created("answer");
  await f.delta("answer", 7);
  assert.deepEqual(f.audio, [7]);
  assert.ok(f.logs.some(line => /tool-result.*arrived/.test(line)));
  assert.ok(f.logs.some(line => /tool-result.*speak-now/.test(line)));
});

for (const release of ["quiet", "invite"]) test(`late tool result holds for another speaker and releases on ${release}`, async t => {
  const f = await slowLookup(t, { roomQuietGraceMs: 1800 });
  await f.clock.advance(60_000, f.runtime);
  await f.emit({ type: "input_audio_buffer.speech_started", item_id: "other" });
  await f.finish();
  assert.deepEqual(f.hands, ["up"], "raise the hand as soon as the completed result is ready");
  await f.created("answer");
  await f.delta("answer", 8);
  await f.done("answer");
  assert.deepEqual(f.audio, []);
  assert.deepEqual(f.hands, ["up"]);
  if (release === "quiet") {
    await f.emit({ type: "input_audio_buffer.speech_stopped", item_id: "other" });
    await f.transcript("We are discussing the roadmap");
    await f.clock.advance(1799, f.runtime);
    assert.deepEqual(f.audio, []);
    await f.clock.advance(1, f.runtime);
  } else await f.transcript("Атлас, продолжай");
  assert.deepEqual(f.audio, [8]);
  assert.deepEqual(f.hands, ["up", "down"]);
});

for (const addressed of [false, true]) test(`pending lookup survives only unaddressed speech: addressed=${addressed}`, async t => {
  const f = await slowLookup(t);
  await f.transcript(addressed ? "Атлас, проверь billing вместо enterprise" : "Let's discuss tomorrow's roadmap");
  await f.clock.advance(60_000, f.runtime);
  await f.finish();
  assert.equal(f.socket.sent.some(e => e.item?.type === "function_call_output"), !addressed);
  assert.equal(f.socket.sent.some(e => e.type === "response.create"), !addressed);
  if (addressed) assert.ok(f.logs.some(line => /invalidated.*new-addressed-request/.test(line)));
});

for (const speaker of ["Ви", "Вы", "You"]) test(`self caption echo is ignored during and after playback: ${speaker}`, async t => {
  const turns = [];
  const f = await turnFixture(t, { onTranscript: turn => turns.push(turn) });
  await f.transcript("Atlas, explain enterprise");
  await f.created("answer");
  await f.delta("answer", 9, "Enterprise functionality is available on the development branch today");
  assert.equal(f.runtime.appendCaption({ speaker, text: "Was? Enterprise analyst yes, at a plan." }), false);
  await f.done("answer");
  await f.clock.advance(1500, f.runtime);
  assert.equal(f.runtime.appendCaption({ speaker, text: "Atlas enterprise development" }), false);
  await f.clock.advance(3000, f.runtime);
  assert.equal(f.runtime.appendCaption({ speaker, text: "Enterprise functionality is available on the dev branch today" }), false);
  await f.transcript("Enterprise functionality is available on the dev branch today");
  assert.equal(turns.filter(turn => turn.kind === "speech").length, 1);
  assert.equal(f.runtime.pendingCaptions.size, 0);
  assert.equal(f.runtime.roomBusyUntil, 0);
});

test("terminal response event never sends response.cancel without an active response", async t => {
  const f = await turnFixture(t);
  await f.transcript("Atlas, answer");
  await f.created("answer");
  await f.emit({ type: "response.done", response: { id: "answer", status: "cancelled" } });
  assert.equal(f.socket.sent.some(e => e.type === "response.cancel"), false);
  await f.transcript("Atlas, stop");
  assert.equal(f.socket.sent.some(e => e.type === "response.cancel"), false);
});

test("a finished tool answer survives a long busy room and then speaks", async t => {
  const f = await slowLookup(t, { holdTimeoutMs: 2000 });
  await f.emit({ type: "input_audio_buffer.speech_started" });
  await f.finish();
  await f.created("answer"); await f.delta("answer", 1); await f.done("answer");
  await f.clock.advance(180_000, f.runtime);
  assert.equal(f.runtime.heldResponse?.id, "answer");
  assert.deepEqual(f.hands, ["up"]);
  await f.emit({ type: "input_audio_buffer.speech_stopped" });
  await f.clock.advance(1800, f.runtime);
  assert.deepEqual(f.audio, [1]);
  assert.deepEqual(f.hands, ["up", "down"]);
});

test("new addressed request invalidates a completed continuation awaiting response.created", async t => {
  const f = await slowLookup(t);
  await f.finish();
  await f.transcript("Atlas, check billing instead");
  await f.created("old-answer"); await f.delta("old-answer", 1);
  assert.deepEqual(f.audio, []);
  await f.done("old-answer");
  await f.created("new-answer"); await f.delta("new-answer", 2);
  assert.deepEqual(f.audio, [2]);
});

test("an echo transcript before VAD stop cannot leave the room busy", async t => {
  const f = await turnFixture(t);
  await f.transcript("Atlas, explain enterprise");
  await f.created("answer"); await f.delta("answer", 1, "Enterprise functionality is on the development branch");
  await f.done("answer");
  await f.emit({ type: "input_audio_buffer.speech_started", item_id: "echo" });
  await f.emit({ type: "conversation.item.input_audio_transcription.completed", item_id: "echo",
    transcript: "Enterprise functionality is on the development branch" });
  await f.emit({ type: "input_audio_buffer.speech_stopped", item_id: "echo" });
  assert.equal(f.runtime.roomSpeaking, false);
  assert.equal(f.runtime.roomBusyUntil, 0);
  await f.emit({ type: "input_audio_buffer.speech_started", item_id: "participant" });
  await f.emit({ type: "conversation.item.input_audio_transcription.completed", item_id: "echo",
    transcript: "Enterprise functionality is on the development branch" });
  assert.equal(f.runtime.roomSpeaking, true);
});

test("caption-only background speech holds a lookup without invalidating it", async t => {
  const f = await slowLookup(t, { roomQuietGraceMs: 1800 });
  f.runtime.appendCaption({ speaker: "Alex", text: "We should review tomorrow's roadmap" });
  await f.finish();
  await f.created("answer"); await f.delta("answer", 1); await f.done("answer");
  assert.deepEqual(f.hands, ["up"]);
  await f.clock.advance(1200, f.runtime);
  await f.clock.advance(1800, f.runtime);
  assert.deepEqual(f.audio, [1]);
  assert.deepEqual(f.hands, ["up", "down"]);
});

test("invite while the tool continuation awaits response.created yields the floor", async t => {
  const f = await slowLookup(t);
  await f.emit({ type: "input_audio_buffer.speech_started" });
  await f.finish();
  assert.deepEqual(f.hands, ["up"]);
  await f.transcript("Атлас, продолжай");
  await f.created("answer"); await f.delta("answer", 1);
  assert.deepEqual(f.audio, [1]);
  assert.deepEqual(f.hands, ["up", "down"]);
});

for (const output of ["audio", "tool"]) test(`unsolicited active-mode ${output} cannot replace a held tool result`, async t => {
  const f = await slowLookup(t, { mode: "active", onCodeSearch: async () => "Unsolicited result" });
  await f.emit({ type: "input_audio_buffer.speech_started" });
  await f.finish();
  await f.created("answer"); await f.delta("answer", 1); await f.done("answer");
  await f.transcript("We are still reviewing the roadmap");
  await f.created("ambient");
  if (output === "tool") {
    await f.emit({ type: "response.function_call_arguments.done", response_id: "ambient",
      name: "search_code", call_id: "ambient-search", arguments: '{"query":"roadmap"}' });
    await f.done("ambient"); await settle(f);
    await f.created("ambient-result"); await f.delta("ambient-result", 2); await f.done("ambient-result");
  } else { await f.delta("ambient", 2); await f.done("ambient"); }
  assert.equal(f.runtime.heldResponse?.id, "answer");
  await f.emit({ type: "input_audio_buffer.speech_stopped" });
  await f.clock.advance(1800, f.runtime);
  assert.deepEqual(f.audio, [1]);
});

// Hold tests exercise unsolicited active-mode answers. Directly addressed
// questions now yield the floor even if VAD still reports room speech.
async function proactive(f, text = "Explain the project") {
  const mode = f.runtime.mode;
  f.runtime.mode = "active";
  try { await f.transcript(text); } finally { f.runtime.mode = mode; }
}

test("caption fallback debounces updates, records one turn and deduplicates revisions", async (t) => {
  const transcripts = [];
  const f = await turnFixture(t, { onTranscript: e => transcripts.push(e) });
  f.runtime.appendCaption({ speaker: "Olena", text: "Atlas, can" });
  await f.clock.advance(1000, f.runtime);
  f.runtime.appendCaption({ speaker: "Olena", text: "Atlas, can you hear me?" });
  await f.clock.advance(1199, f.runtime);
  assert.equal(transcripts.length, 0);
  await f.clock.advance(1, f.runtime);
  assert.deepEqual(transcripts, [{ speaker: "Olena", text: "Atlas, can you hear me?", kind: "speech" }]);
  assert.equal(f.socket.sent.filter(e => e.type === "response.create").length, 1);
  assert.equal(f.socket.sent.find(e => e.type === "conversation.item.create").item.content[0].text, "Olena: Atlas, can you hear me?");
  f.runtime.appendCaption({ speaker: "Olena", text: "Atlas, can you hear me?" });
  await f.clock.advance(1500, f.runtime);
  assert.equal(transcripts.length, 1);
});

for (const name of ["Atlas", "Атлас", "Atlass", "Atlus", "Отлас"]) {
  test(`caption fallback uses wake gating: ${name}`, async (t) => {
    const f = await turnFixture(t);
    f.runtime.appendCaption({ speaker: "Olena", text: "The build is ready." });
    await f.clock.advance(1200, f.runtime);
    assert.equal(f.socket.sent.filter(e => e.type === "response.create").length, 0);
    f.runtime.appendCaption({ speaker: "Olena", text: `${name}, explain the build?` });
    await f.clock.advance(1200, f.runtime);
    assert.equal(f.socket.sent.filter(e => e.type === "response.create").length, 1);
  });
}

test("silent Meet PCM plus the addressed Russian caption requests a realtime answer", async (t) => {
  const f = await turnFixture(t);
  for (let i = 0; i < 10; i += 1) f.runtime.appendAudio(Buffer.alloc(9600));
  f.runtime.appendCaption({ speaker: "Vadym", text: "Атлас, ты меня слышишь?" });
  await f.clock.advance(1200, f.runtime);
  const request = f.socket.sent.find(e => e.type === "response.create");
  assert.ok(request?.response.metadata.caption_turn);
  assert.equal(f.socket.sent.find(e => e.type === "conversation.item.create").item.content[0].text,
    "Vadym: Атлас, ты меня слышишь?");
  await f.emit({ type: "response.created", response: { id: "russian-caption", metadata: request.response.metadata } });
  await f.delta("russian-caption", 1);
  await f.done("russian-caption");
  await f.clock.advance(1500, f.runtime);
  assert.deepEqual(f.audio, [1]);
});

test("audible input switches captions back to hints, including pending captions", async (t) => {
  const transcripts = [];
  const f = await turnFixture(t, { onTranscript: e => transcripts.push(e) });
  f.runtime.appendCaption({ speaker: "Olena", text: "Atlas, explain the API?" });
  f.runtime.appendAudio(Buffer.from([0, 4, 0, 4]));
  await f.clock.advance(1200, f.runtime);
  assert.equal(transcripts.length, 0);
  f.runtime.appendCaption({ speaker: "Olena", text: "Atlas, explain the schema?" });
  await f.clock.advance(1200, f.runtime);
  assert.equal(f.socket.sent.filter(e => e.type === "response.create").length, 0);
  await f.clock.advance(5000, f.runtime);
  f.runtime.appendCaption({ speaker: "Olena", text: "Atlas, explain the deployment?" });
  await f.clock.advance(1200, f.runtime);
  assert.equal(transcripts.length, 1);
});

for (const audioFirst of [true, false]) {
  test(`caption/audio dedupe in both arrival orders: audioFirst=${audioFirst}`, async (t) => {
    const transcripts = [];
    const f = await turnFixture(t, { onTranscript: e => transcripts.push(e) });
    const text = "Atlas, can you explain the API?";
    f.runtime.appendCaption({ speaker: "Olena", text });
    if (audioFirst) await f.transcript(text);
    await f.clock.advance(1200, f.runtime);
    if (!audioFirst) {
      const request = f.socket.sent.find(e => e.type === "response.create");
      await f.emit({ type: "response.created", response: { id: "caption-answer", metadata: request?.response?.metadata } });
      await f.transcript(text);
      await f.created("duplicate-audio-answer");
      assert.ok(f.socket.sent.some(e => e.type === "response.cancel" && e.response_id === "duplicate-audio-answer"));
      assert.equal(f.runtime.responses.get("caption-answer").cancelled, undefined);
    }
    assert.equal(transcripts.length, 1);
    assert.equal(f.socket.sent.filter(e => e.type === "response.create").length, audioFirst ? 0 : 1);
  });
}

test("self captions and captions after close never create turns", async (t) => {
  const transcripts = [];
  const f = await turnFixture(t, { agentDisplayName: "Engineering Helper", onTranscript: e => transcripts.push(e) });
  for (const speaker of ["Atlas", "atlas bot", "Engineering Helper"]) {
    assert.equal(f.runtime.appendCaption({ speaker, text: "Atlas, explain this?" }), false);
  }
  f.runtime.appendCaption({ speaker: "Olena", text: "Atlas, explain this?" });
  await f.runtime.close();
  await f.clock.advance(2000, f.runtime);
  assert.equal(transcripts.length, 0);
});

test("addressed chat continuation and three later questions always deliver audio", async (t) => {
  const posted = [];
  const f = await turnFixture(t, { onSendChat: async ({ text }) => { posted.push(text); return true; } });
  await f.emit({ type: "input_audio_buffer.speech_started" });
  await f.transcript("Атлас, коротко напиши про проект в чат"); await f.created("chat");
  await f.delta("chat", 1);
  await f.emit({ type: "response.function_call_arguments.done", response_id: "chat", name: "send_chat_message", call_id: "post", arguments: '{"text":"Project summary"}' });
  await f.done("chat"); await settle(f);
  await f.emit({ type: "input_audio_buffer.speech_stopped" });
  await f.clock.advance(1800, f.runtime);
  assert.deepEqual(posted, ["Project summary"]);
  assert.ok(f.socket.sent.some(e => e.item?.type === "function_call_output"));
  await f.created("followup"); await f.delta("followup", 2, "Скинул в чат."); await f.done("followup");
  for (const [i, question] of ["Атлас, ты поднял руку, что ты хотел сказать?", "Атлас, почему ты молчишь?", "Атлас, ты тут?"].entries()) {
    await f.transcript(question); await f.created(`q${i}`); await f.delta(`q${i}`, i + 3); await f.done(`q${i}`);
  }
  assert.deepEqual(f.audio, [1, 2, 3, 4, 5]);
  assert.equal(f.runtime.heldResponse, null);
  assert.equal(f.runtime.handRaised, false);
});

test("an addressed question supersedes a proactive held response and lowers the hand", async (t) => {
  const f = await turnFixture(t, { mode: "active" });
  await f.emit({ type: "input_audio_buffer.speech_started" });
  await f.transcript("The project has a problem"); await f.created("held"); await f.delta("held", 1); await f.done("held");
  assert.deepEqual(f.hands, ["up"]);
  await f.transcript("Атлас, что ты хотел сказать?"); await f.created("answer"); await f.delta("answer", 2);
  assert.deepEqual(f.audio, [2]);
  assert.deepEqual(f.hands, ["up", "down"]);
  assert.equal(f.runtime.heldResponse, null);
});

test("tool and operator response requests wait for active generation and response.created", async (t) => {
  let resolve;
  const f = await turnFixture(t, { mode: "active", onSendChat: () => new Promise(r => { resolve = r; }) });
  await f.transcript("Atlas, post in chat"); await f.created("tool");
  await f.emit({ type: "response.function_call_arguments.done", response_id: "tool", name: "send_chat_message", call_id: "post", arguments: '{"text":"hello"}' });
  await f.done("tool"); await settle(f);
  await f.transcript("We are still discussing the project"); await f.created("other");
  resolve(true); await settle(f);
  await f.runtime.speak("Operator message");
  assert.equal(f.socket.sent.filter(e => e.type === "response.create").length, 0);
  await f.done("other");
  await f.clock.advance(1800, f.runtime);
  assert.equal(f.socket.sent.filter(e => e.type === "response.create").length, 1);
  await f.created("continuation"); await f.delta("continuation", 1); await f.done("continuation");
  assert.equal(f.socket.sent.filter(e => e.type === "response.create").length, 2);
  await f.created("operator"); await f.delta("operator", 2); await f.done("operator");
  assert.deepEqual(f.audio, [1, 2]);
});

test("active-response collision retries after response.done without losing audio permission", async (t) => {
  const errors = [];
  const f = await turnFixture(t, { onError: e => errors.push(e) });
  await f.runtime.speak("Hello");
  await f.emit({ type: "error", error: { code: "conversation_already_has_active_response", message: "Conversation already has an active response in progress: resp_busy. Wait until the response is finished before creating a new one." } });
  await f.created("resp_busy"); await f.done("resp_busy");
  assert.equal(f.socket.sent.filter(e => e.type === "response.create").length, 2);
  const request = f.socket.sent.filter(e => e.type === "response.create").at(-1);
  await f.emit({ type: "response.created", response: { id: "retry", metadata: request.response?.metadata } });
  await f.delta("retry", 7); await f.done("retry");
  assert.deepEqual(f.audio, [7]);
  assert.deepEqual(errors, []);
});

test("queued caption fallback is discarded when audible PCM resumes", async (t) => {
  const f = await turnFixture(t);
  await f.transcript("Atlas, explain"); await f.created("busy");
  f.runtime.appendCaption({ speaker: "Ви", text: "Атлас, ты тут?" });
  await f.clock.advance(1200, f.runtime);
  f.runtime.appendAudio(Buffer.from([0, 4, 0, 4]));
  await f.done("busy");
  assert.equal(f.socket.sent.filter(e => e.type === "response.create").length, 0);
});

for (const speaker of ["You", "Вы", "Ви"]) test(`local-user caption label is a normal speaker: ${speaker}`, async (t) => {
  const transcripts = [];
  const f = await turnFixture(t, { onTranscript: e => transcripts.push(e) });
  assert.equal(f.runtime.appendCaption({ speaker, text: "Атлас, ты тут?" }), true);
  await f.clock.advance(1200, f.runtime);
  assert.equal(transcripts[0]?.speaker, speaker);
  assert.equal(f.socket.sent.filter(e => e.type === "response.create").length, 1);
});

test("transcript without delivered audio logs hold and playback state", async (t) => {
  const logs = [];
  const f = await turnFixture(t, { onAudio: () => false, logger: { debug: text => logs.push(text) } });
  await f.transcript("Atlas, explain"); await f.created("unheard"); await f.delta("unheard", 1); await f.done("unheard");
  assert.ok(logs.some(line => line.includes("transcript-without-audio") && line.includes("unheard") && line.includes("heldResponse") && line.includes("playingResponse")));
});

test("an automatic VAD response cannot steal a pending operator request permission", async (t) => {
  const f = await turnFixture(t);
  await f.runtime.speak("Operator message");
  await f.emit({ type: "response.created", response: { id: "vad" } });
  await f.transcript("Bob, explain"); await f.delta("vad", 1);
  await f.emit({ type: "error", error: { code: "conversation_already_has_active_response", event_id: f.runtime.responseRequest.event.event_id } });
  await f.done("vad");
  await f.created("operator"); await f.delta("operator", 2); await f.done("operator");
  assert.deepEqual(f.audio, [2]);
});

test("response.done without response.created unblocks a rejected response request", async (t) => {
  const f = await turnFixture(t);
  await f.runtime.speak("Operator message");
  await f.emit({ type: "error", error: { code: "conversation_already_has_active_response" } });
  await f.done("unknown-server-turn");
  assert.equal(f.socket.sent.filter(e => e.type === "response.create").length, 2);
  await f.created("operator"); await f.delta("operator", 2);
  assert.deepEqual(f.audio, [2]);
});

test("cancelling a proactive held response lowers its hand immediately", async (t) => {
  const f = await turnFixture(t);
  await f.emit({ type: "input_audio_buffer.speech_started" });
  await proactive(f); await f.created("held"); await f.delta("held", 1);
  await f.emit({ type: "response.done", response: { id: "held", status: "cancelled" } });
  assert.deepEqual(f.hands, ["up", "down"]);
  assert.equal(f.runtime.heldResponse, null);
});

test("a queued caption is superseded by its audio transcription without suppressing the answer", async (t) => {
  const f = await turnFixture(t);
  await f.transcript("Atlas, explain"); await f.created("busy");
  f.runtime.appendCaption({ speaker: "Ви", text: "Атлас, ты тут?" });
  await f.clock.advance(1200, f.runtime);
  await f.done("busy");
  await f.emit({ type: "error", error: { code: "conversation_already_has_active_response", message: "Conversation already has an active response in progress: resp_audio." } });
  await f.emit({ type: "response.created", response: { id: "resp_audio" } });
  await f.transcript("Атлас, ты тут?"); await f.delta("resp_audio", 3); await f.done("resp_audio");
  assert.deepEqual(f.audio, [3]);
  assert.equal(f.socket.sent.filter(e => e.type === "response.create").length, 1, "do not retry the caption after audio answered it");
});

test("caption turns hold for another speaker, release on invite, and stop pending playback", async (t) => {
  const f = await turnFixture(t, { mode: "active" });
  f.runtime.appendCaption({ speaker: "Olena", text: "Поясни API?" });
  await f.clock.advance(1000, f.runtime);
  f.runtime.appendCaption({ speaker: "Bob", text: "I am still explaining the problem" });
  await f.clock.advance(200, f.runtime);
  const request = f.socket.sent.find(e => e.type === "response.create");
  await f.emit({ type: "response.created", response: { id: "caption-held", metadata: request.response.metadata } });
  await f.delta("caption-held", 1); await f.done("caption-held");
  f.runtime.mode = "passive";
  assert.deepEqual(f.audio, []);
  assert.deepEqual(f.hands, ["up"]);
  await f.clock.advance(1200, f.runtime);
  f.runtime.appendCaption({ speaker: "Olena", text: "Атлас, говори" });
  await f.clock.advance(1200, f.runtime);
  assert.deepEqual(f.audio, [1]);
  assert.deepEqual(f.hands, ["up", "down"]);
  assert.equal(f.socket.sent.filter(e => e.type === "response.create").length, 1);
  f.runtime.appendCaption({ speaker: "Olena", text: "Атлас, стоп" });
  await f.clock.advance(1200, f.runtime);
  assert.equal(f.runtime.playingResponse, null);
});

test("caption stop invalidates a response request before response.created arrives", async (t) => {
  const f = await turnFixture(t);
  f.runtime.appendCaption({ speaker: "Olena", text: "Atlas, explain the API?" });
  await f.clock.advance(1200, f.runtime);
  const request = f.socket.sent.find(e => e.type === "response.create");
  f.runtime.appendCaption({ speaker: "Olena", text: "Atlas, stop" });
  await f.clock.advance(1200, f.runtime);
  await f.emit({ type: "response.created", response: { id: "late-caption", metadata: request.response.metadata } });
  await f.delta("late-caption", 1);
  assert.deepEqual(f.audio, []);
  assert.ok(f.socket.sent.some(e => e.type === "response.cancel" && e.response_id === "late-caption"));
});

test("caption fallback queues distinct speakers until the active response finishes", async (t) => {
  const f = await turnFixture(t);
  f.runtime.appendCaption({ speaker: "Olena", text: "Atlas, explain the API?" });
  f.runtime.appendCaption({ speaker: "Bob", text: "Atlas, explain the deployment?" });
  await f.clock.advance(1200, f.runtime);
  const request = f.socket.sent.find(e => e.type === "response.create");
  assert.equal(f.socket.sent.filter(e => e.type === "response.create").length, 1);
  await f.emit({ type: "response.created", response: { id: "first-caption", metadata: request.response.metadata } });
  await f.done("first-caption");
  assert.equal(f.socket.sent.filter(e => e.type === "response.create").length, 2);
});

test("caption/audio dedupe tolerates wake spelling and a minor ASR revision", async (t) => {
  const transcripts = [];
  const f = await turnFixture(t, { onTranscript: e => transcripts.push(e) });
  f.runtime.appendCaption({ speaker: "Olena", text: "Атлас, can you explain the deployment plan?" });
  await f.clock.advance(1200, f.runtime);
  await f.transcript("Atlas, could you explain the deployment plan?");
  assert.equal(transcripts.length, 1);
});

test("partial audio transcription keeps repeated caption updates as hints", async (t) => {
  const f = await turnFixture(t);
  const caption = { speaker: "Olena", text: "Atlas, can you explain the deployment plan?" };
  f.runtime.appendCaption(caption);
  await f.emit({ type: "conversation.item.input_audio_transcription.updated", item_id: "partial-audio", transcript: caption.text });
  await f.clock.advance(300, f.runtime);
  f.runtime.appendCaption(caption);
  await f.clock.advance(1200, f.runtime);
  assert.equal(f.socket.sent.filter(e => e.type === "response.create").length, 0);
});

for (const provider of ["openai", "grok"]) {
  for (const busy of [false, true]) {
    for (const text of ["SILENCE", "Тишина.", "молчу", "мовчу", "мовчання", "молчание", "(silence)", "[silence]", "*…[silence]!", '"silence"', "stay silent", "staying silent", "I'll stay silent", "I will stay silent", "I'll remain silent", "remaining silent", "no response", "Silence. Actually, the API…"]) {
      test(`${provider}: suppress silence before playback or hand raise (${busy}, ${text})`, async (t) => {
        const mirrored = [];
        const f = await turnFixture(t, { provider, onAgentUtterance: e => mirrored.push(e) });
        if (busy) await f.emit({ type: "input_audio_buffer.speech_started" });
        await f.transcript("Atlas, explain"); await f.created("silent");
        await smallAudio(f, "silent", 1);
        assert.deepEqual(f.audio, []); assert.deepEqual(f.hands, []);
        await outputText(f, "silent", text, provider === "grok");
        await f.delta("silent", 2); await f.done("silent");
        await f.clock.advance(2000, f.runtime);
        assert.deepEqual(f.audio, []); assert.deepEqual(f.hands, []); assert.deepEqual(mirrored, []);
        assert.equal(f.runtime.heldResponse, null);
        assert.ok(!f.runtime.responses.get("silent").audioPlayed);
        assert.equal(f.runtime.responses.get("silent").cancelled, true);
        // Exact markers remain ambiguous until response.done: generation has
        // already ended, so only the buffered audio is cancelled locally.
        assert.equal(f.socket.sent.some(e => e.type === "response.cancel" && e.response_id === "silent"),
          text === "Silence. Actually, the API…");
      });
    }
  }
  test(`${provider}: stay_silent cancels without a continuation`, async (t) => {
    const f = await turnFixture(t, { provider });
    assert.ok(f.socket.sent[0].session.tools.some(tool => tool.name === "stay_silent"));
    await f.emit({ type: "input_audio_buffer.speech_started" });
    await f.created("silent"); await smallAudio(f, "silent", 1);
    await f.emit({ type: "response.function_call_arguments.done", response_id: "silent", name: "stay_silent", call_id: "silence-call", arguments: "{}" });
    await f.transcript("Atlas, explain"); await f.delta("silent", 2); await f.done("silent");
    await f.clock.advance(2000, f.runtime);
    assert.deepEqual(f.audio, []); assert.deepEqual(f.hands, []);
    assert.equal(f.socket.sent.some(e => e.type === "response.create"), false);
    assert.ok(f.socket.sent.some(e => e.type === "response.cancel"));
  });
}

test("silence gate handles split tokens and allows the next invite's own answer", async (t) => {
  const f = await turnFixture(t);
  await f.emit({ type: "input_audio_buffer.speech_started" });
  await f.transcript("Atlas, explain"); await f.created("silent");
  await outputText(f, "silent", "Sil"); await smallAudio(f, "silent", 1);
  assert.deepEqual(f.hands, []);
  await outputText(f, "silent", "ence. Actually"); await f.done("silent");
  await f.emit({ type: "input_audio_buffer.speech_stopped" });
  await f.transcript("Атлас, говори"); await f.created("invite");
  await smallAudio(f, "invite", 2); await outputText(f, "invite", "Here is the answer");
  assert.deepEqual(f.audio, [2]); assert.deepEqual(f.hands, []);
  assert.equal(f.socket.sent.some(e => e.type === "response.cancel" && e.response_id === "invite"), false);
});

for (const provider of ["openai", "grok"]) {
  for (const completed of [false, true]) {
    test(`${provider}: silence gate waits 1500 ms without a transcript (done=${completed})`, async (t) => {
      const logs = [];
      const f = await turnFixture(t, { provider, logger: { warn: message => logs.push(message) } });
      await f.transcript("Atlas, explain"); await f.created("real");
      const bytes = f.runtime.provider.outputRate * 2 / 10;
      await smallAudio(f, "real", 1, bytes); await smallAudio(f, "real", 2, bytes);
      assert.deepEqual(f.audio, []);
      await smallAudio(f, "real", 3, bytes); await smallAudio(f, "real", 4, bytes);
      assert.deepEqual(f.audio, []); assert.deepEqual(f.hands, []);
      if (completed) await f.done("real");
      await f.clock.advance(600, f.runtime);
      assert.deepEqual(f.audio, []); assert.deepEqual(f.hands, []);
      await f.clock.advance(899, f.runtime); assert.deepEqual(f.audio, []);
      await f.clock.advance(1, f.runtime); assert.deepEqual(f.audio, [1, 2, 3, 4]);
      await smallAudio(f, "real", 5, bytes); await f.clock.advance(2000, f.runtime);
      assert.deepEqual(f.audio, [1, 2, 3, 4, 5]);
      assert.deepEqual(logs, ["[voice] no transcript within 1500 ms; playing unclassified audio"]);
    });
  }
}

for (const provider of ["openai", "grok"]) {
  for (const busy of [false, true]) for (const silent of [false, true]) {
    test(`${provider}: transcript at 900 ms controls playback and hand (busy=${busy}, silence=${silent})`, async (t) => {
      const f = await turnFixture(t, { provider });
      if (busy) await f.emit({ type: "input_audio_buffer.speech_started" });
      if (busy) await proactive(f); else await f.transcript("Atlas, explain");
      await f.created("late");
      const bytes = f.runtime.provider.outputRate;
      await smallAudio(f, "late", 1, bytes); await smallAudio(f, "late", 2, bytes);
      assert.deepEqual(f.audio, []); assert.deepEqual(f.hands, []);
      await f.clock.advance(600, f.runtime);
      assert.deepEqual(f.audio, []); assert.deepEqual(f.hands, []);
      await f.clock.advance(300, f.runtime);
      await outputText(f, "late", silent ? "stay silent" : "The answer is ready", provider === "grok");
      await f.done("late");
      assert.deepEqual(f.audio, !busy && !silent ? [1, 2] : []);
      assert.deepEqual(f.hands, busy && !silent ? ["up"] : []);
      if (busy) {
        await f.emit({ type: "input_audio_buffer.speech_stopped" });
        await f.transcript("Атлас, говори"); await f.created("invite");
        await smallAudio(f, "invite", 3); await outputText(f, "invite", "Here is the answer");
        assert.deepEqual(f.audio, silent ? [3] : [1, 2]);
        assert.equal(f.socket.sent.some(e => e.type === "response.cancel" && e.response_id === "invite"), !silent);
      }
    });
  }
  for (const ending of ["transcript", "response", "timeout"]) {
    for (const deltas of [["Sil", "ence", "."], ["stay", " silent"], ["[Silence]", "..."], ['"silence', '?!"']]) {
      test(`${provider}: ambiguous ${deltas.join("")} waits for ${ending}`, async (t) => {
        const f = await turnFixture(t, { provider });
        await f.transcript("Atlas, explain"); await f.created("marker");
        await smallAudio(f, "marker", 1);
        for (const delta of deltas) {
          await outputText(f, "marker", delta, provider === "grok");
          assert.ok(!f.runtime.responses.get("marker").cancelled);
          assert.deepEqual(f.audio, []); assert.deepEqual(f.hands, []);
        }
        if (ending === "transcript") await f.emit({
          type: provider === "grok" ? "response.audio_transcript.done" : "response.output_audio_transcript.done",
          response_id: "marker", transcript: deltas.join(""),
        });
        else if (ending === "response") await f.done("marker");
        else await f.clock.advance(1500, f.runtime);
        assert.equal(f.runtime.responses.get("marker").cancelled, true);
        await smallAudio(f, "marker", 2); await f.clock.advance(2000, f.runtime);
        assert.deepEqual(f.audio, []); assert.deepEqual(f.hands, []);
      });
    }
  }
  for (const [prefix, rest] of [
    ["Silence", " is expected when no microphone is connected."],
    ["Тишина", " в логах означает отсутствие событий."],
    ["Молчание", " — знак согласия"],
    ["stay silent", " while the microphone is disconnected."],
  ]) {
    test(`${provider}: legitimate sentence beginning ${prefix} plays in order`, async (t) => {
      const f = await turnFixture(t, { provider });
      await f.transcript("Atlas, explain"); await f.created("sentence");
      await smallAudio(f, "sentence", 1); await outputText(f, "sentence", prefix);
      assert.ok(!f.runtime.responses.get("sentence").cancelled); assert.deepEqual(f.audio, []);
      await smallAudio(f, "sentence", 2); await outputText(f, "sentence", rest);
      await smallAudio(f, "sentence", 3); await f.done("sentence");
      assert.deepEqual(f.audio, [1, 2, 3]); assert.deepEqual(f.hands, []);
    });
  }
  for (const boundary of [".", "!", "?", "…", "\n"]) {
    test(`${provider}: marker plus sentence boundary ${JSON.stringify(boundary)} drops response`, async (t) => {
      const f = await turnFixture(t, { provider });
      await f.transcript("Atlas, explain"); await f.created("confused");
      await smallAudio(f, "confused", 1); await outputText(f, "confused", "Silence");
      await outputText(f, "confused", boundary); await outputText(f, "confused", "Actually the API returns data");
      await f.done("confused"); await f.clock.advance(2000, f.runtime);
      assert.equal(f.runtime.responses.get("confused").cancelled, true);
      assert.deepEqual(f.audio, []); assert.deepEqual(f.hands, []);
    });
  }
}

test("incomplete marker prefix becomes speech at the hard cap", async (t) => {
  const f = await turnFixture(t);
  await f.transcript("Atlas, explain"); await f.created("prefix");
  await smallAudio(f, "prefix", 1); await outputText(f, "prefix", "Sil");
  await f.clock.advance(1499, f.runtime); assert.deepEqual(f.audio, []);
  await f.clock.advance(1, f.runtime); assert.deepEqual(f.audio, [1]);
});

for (const ending of ["empty transcript done", "response done before transcript"]) {
  test(`silence uses accumulated text with ${ending}`, async (t) => {
    const f = await turnFixture(t);
    await f.transcript("Atlas, explain"); await f.created("silent"); await smallAudio(f, "silent", 1);
    if (ending === "response done before transcript") await f.done("silent");
    await f.clock.advance(900, f.runtime); await outputText(f, "silent", "stay silent");
    if (ending === "empty transcript done") await f.emit({ type: "response.output_audio_transcript.done", response_id: "silent" });
    assert.equal(f.runtime.responses.get("silent").cancelled, true);
    await f.clock.advance(2000, f.runtime);
    assert.deepEqual(f.audio, []); assert.deepEqual(f.hands, []);
  });
}

test("operator speech bypasses silence suppression", async (t) => {
  const f = await turnFixture(t);
  await f.runtime.speak("Silence."); await f.created("operator");
  await outputText(f, "operator", "Silence."); await smallAudio(f, "operator", 1);
  assert.deepEqual(f.audio, [1]);
});

test("late silence never raises a hand and a new real answer wins", async (t) => {
  const f = await turnFixture(t);
  await f.emit({ type: "input_audio_buffer.speech_started" });
  await f.transcript("Atlas, explain"); await f.created("silent"); await smallAudio(f, "silent", 1, 48_000);
  await f.clock.advance(900, f.runtime);
  assert.deepEqual(f.hands, []);
  await outputText(f, "silent", "[Silence]. Actually, here is something");
  assert.equal(f.runtime.heldResponse, null); assert.deepEqual(f.hands, []);
  await proactive(f); await f.created("real"); await smallAudio(f, "real", 2);
  assert.deepEqual(f.hands, []);
  await outputText(f, "real", "The API returns a response"); await f.done("real");
  await f.transcript("Atlas, speak");
  assert.deepEqual(f.audio, [2]); assert.deepEqual(f.hands, ["up", "down"]);
});

test("forced tool continuation keeps its audio even with a silence prefix", async (t) => {
  const f = await turnFixture(t, { onCodeSearch: async () => "result" });
  await f.transcript("Atlas, explain"); await f.created("tool");
  await f.emit({ type: "response.function_call_arguments.done", response_id: "tool", name: "search_code", call_id: "search", arguments: '{"query":"api"}' });
  await f.done("tool"); await new Promise(resolve => setImmediate(resolve)); await f.runtime.eventQueue;
  assert.ok(f.socket.sent.some(e => e.type === "response.create"));
  await f.created("forced"); await outputText(f, "forced", "Silence. The API returns a response.");
  await smallAudio(f, "forced", 1); assert.deepEqual(f.audio, [1]);
});

for (const completed of [false, true]) for (const action of ["close", "disconnect", "stop"]) {
  test(`pending silence gate cannot play after ${action} (done=${completed})`, async (t) => {
    const f = await turnFixture(t);
    await f.transcript("Atlas, explain"); await f.created("pending"); await smallAudio(f, "pending", 1);
    if (completed) await f.done("pending");
    if (action === "close") await f.runtime.close();
    else if (action === "disconnect") { f.socket.close(1006, "network drop"); await f.runtime.eventQueue; }
    else await f.transcript("Atlas, stop");
    await f.clock.advance(2000, f.runtime);
    assert.deepEqual(f.audio, []); assert.deepEqual(f.hands, []);
  });
}

test("busy answer raises hand, streams into hold, and invite cancels its own response", async (t) => {
  const f = await turnFixture(t);
  await f.emit({ type: "input_audio_buffer.speech_started" });
  await proactive(f);
  await f.created("answer"); await f.delta("answer", 1); await f.delta("answer", 2); await f.done("answer");
  assert.deepEqual(f.audio, []); assert.deepEqual(f.hands, ["up"]);
  await f.emit({ type: "input_audio_buffer.speech_stopped" });
  await f.clock.advance(2000, f.runtime);
  assert.deepEqual(f.audio, []);
  await f.transcript("Атлас, отвечай");
  await f.created("invite"); await f.delta("invite", 3); await f.done("invite");
  assert.deepEqual(f.audio, [1, 2]); assert.deepEqual(f.hands, ["up", "down"]);
  assert.ok(f.socket.sent.some(e => e.type === "response.cancel" && e.response_id === "invite"));
});

test("quiet answers play immediately and operator speech bypasses busy hold", async (t) => {
  const f = await turnFixture(t);
  await f.transcript("Atlas, explain this"); await f.clock.advance(1201, f.runtime);
  await f.created("quiet"); await f.delta("quiet", 1); await f.done("quiet");
  assert.deepEqual(f.audio, [1]); assert.deepEqual(f.hands, []);
  await f.emit({ type: "input_audio_buffer.speech_started" });
  await f.runtime.speak("Operator message", { interruptible: false });
  await f.created("operator"); await f.delta("operator", 2);
  assert.deepEqual(f.audio, [1, 2]); assert.deepEqual(f.hands, []);
});

for (const mode of ["passive", "active", "unrestricted"]) {
test(`${mode}: fast answers to completed questions do not hold on the question's own quiet grace`, async (t) => {
  for (const responseFirst of [false, true]) {
    const f = await turnFixture(t, { mode });
    await f.emit({ type: "input_audio_buffer.speech_started" });
    await f.emit({ type: "input_audio_buffer.speech_stopped" });
    if (responseFirst) { await f.created("fast"); await f.delta("fast", 1); }
    await f.transcript("Atlas, explain this");
    if (!responseFirst) { await f.created("fast"); await f.delta("fast", 1); }
    assert.deepEqual(f.audio, [1]);
    assert.deepEqual(f.hands, []);
  }
});
}

test("held answer expires and rejects later deltas", async (t) => {
  const f = await turnFixture(t, { holdTimeoutMs: 500 });
  await f.emit({ type: "input_audio_buffer.speech_started" });
  await proactive(f); await f.created("answer"); await f.delta("answer", 1);
  await f.clock.advance(500, f.runtime); await f.delta("answer", 2);
  assert.deepEqual(f.audio, []); assert.deepEqual(f.hands, ["up", "down"]);
});

for (const text of ["угу", "Атлас", "stop", "not Atlasian stop"]) {
  test(`speech does not interrupt without name plus stop: ${text}`, async (t) => {
    const f = await turnFixture(t);
    await f.transcript("Atlas, explain"); await f.clock.advance(1201, f.runtime);
    await f.created("answer"); await f.delta("answer", 1);
    await f.emit({ type: "input_audio_buffer.speech_started" }); await f.transcript(text);
    assert.equal(f.barges(), 0);
    assert.equal(f.socket.sent.some(e => e.type === "response.cancel" && e.response_id === "answer"), false);
  });
}

test("name plus stop clears queued playback even after generation ends", async (t) => {
  const f = await turnFixture(t);
  await f.transcript("Atlas, explain"); await f.clock.advance(1201, f.runtime);
  await f.created("answer"); await f.delta("answer", 1); await f.done("answer");
  await f.transcript("Атлас, стоп"); await f.created("stop-response"); await f.delta("stop-response", 2);
  assert.equal(f.barges(), 1); assert.deepEqual(f.audio, [1]);
  assert.ok(f.socket.sent.some(e => e.type === "response.cancel"));
});

test("providers disable VAD interruption while keeping automatic responses", async (t) => {
  for (const provider of ["openai", "grok"]) {
    const f = await turnFixture(t, { provider });
    const session = f.socket.sent[0].session;
    const vad = session.turn_detection ?? session.audio.input.turn_detection;
    assert.equal(vad.interrupt_response, false); assert.equal(vad.create_response, true);
  }
});

for (const mode of ["passive", "active", "unrestricted"]) {
  test(`${mode}: invite response arriving before transcript is cancelled without replacing held audio`, async (t) => {
    const f = await turnFixture(t, { mode });
    await f.emit({ type: "input_audio_buffer.speech_started" });
    await proactive(f); await f.created("held"); await f.delta("held", 1); await f.done("held");
    await f.created("invite"); await f.delta("invite", 2);
    await f.transcript("Атлас, давай"); await f.done("invite");
    assert.deepEqual(f.audio, [1]); assert.deepEqual(f.hands, ["up", "down"]);
    assert.ok(f.socket.sent.some(e => e.type === "response.cancel" && e.response_id === "invite"));
  });
}

test("new proactive answer replaces a held answer without lowering hand", async (t) => {
  const f = await turnFixture(t);
  await f.emit({ type: "input_audio_buffer.speech_started" });
  await proactive(f); await f.created("old"); await f.delta("old", 1);
  await proactive(f, "Explain something else"); await f.created("new"); await f.delta("new", 2);
  await f.delta("old", 3); await f.done("old"); await f.delta("new", 4); await f.done("new");
  assert.deepEqual(f.hands, ["up"]);
  await f.transcript("Atlas, your turn");
  assert.deepEqual(f.audio, [2, 4]); assert.deepEqual(f.hands, ["up", "down"]);
});

test("stop during generation cancels only named turns and drops held answer", async (t) => {
  const f = await turnFixture(t);
  await f.transcript("Atlas, explain"); await f.clock.advance(1201, f.runtime);
  await f.created("playing"); await f.delta("playing", 1);
  await f.emit({ type: "input_audio_buffer.speech_started" });
  await proactive(f); await f.created("held"); await f.delta("held", 2);
  await f.transcript("Атлас, зачекай"); await f.delta("playing", 3); await f.delta("held", 4);
  assert.equal(f.barges(), 1); assert.deepEqual(f.audio, [1]); assert.deepEqual(f.hands, ["up", "down"]);
  for (const id of ["playing", "held"]) assert.equal(f.runtime.responses.get(id).cancelled, true);
  assert.deepEqual(f.socket.sent.filter(e => e.type === "response.cancel").map(e => e.response_id), ["held"]);
});

test("proactive reply waits for prior playback and starts without a hand if room stays quiet", async (t) => {
  const f = await turnFixture(t, { roomQuietGraceMs: 0 });
  await f.transcript("Atlas, explain"); await f.created("first"); await f.delta("first", 1);
  await proactive(f); await f.created("second"); await f.delta("second", 2); await f.done("second");
  assert.deepEqual(f.audio, [1]); assert.deepEqual(f.hands, []);
  await f.done("first"); await f.clock.advance(1100, f.runtime);
  assert.deepEqual(f.audio, [1, 2]); assert.deepEqual(f.hands, []);
});

test("queued reply raises hand if room becomes busy before prior playback ends", async (t) => {
  const f = await turnFixture(t, { roomQuietGraceMs: 0 });
  await f.transcript("Atlas, explain"); await f.created("first"); await f.delta("first", 1); await f.done("first");
  await proactive(f); await f.created("second"); await f.delta("second", 2); await f.done("second");
  await f.emit({ type: "input_audio_buffer.speech_started" }); await f.clock.advance(1100, f.runtime);
  assert.deepEqual(f.audio, [1]); assert.deepEqual(f.hands, ["up"]);
});

test("invite before generation finishes releases all subsequent deltas in order", async (t) => {
  const f = await turnFixture(t);
  await f.emit({ type: "input_audio_buffer.speech_started" });
  await proactive(f); await f.created("held"); await f.delta("held", 1);
  await f.transcript("Atlas, go ahead"); await f.created("invite");
  await f.delta("held", 2); await f.done("invite"); await f.delta("held", 3); await f.done("held");
  assert.deepEqual(f.audio, [1, 2, 3]); assert.deepEqual(f.hands, ["up", "down"]);
});

test("binary provider output follows hold and cancellation policy", async (t) => {
  const f = await turnFixture(t, { provider: "grok" });
  await f.emit({ type: "input_audio_buffer.speech_started" });
  await proactive(f); await f.created("held");
  f.socket.emit("message", Buffer.alloc(100, 1), true); await f.runtime.eventQueue;
  assert.deepEqual(f.hands, []);
  await outputText(f, "held", "Here is the answer");
  assert.deepEqual(f.audio, []); assert.deepEqual(f.hands, ["up"]);
  await f.transcript("Atlas, stop");
  f.socket.emit("message", Buffer.alloc(100, 2), true); await f.runtime.eventQueue;
  assert.deepEqual(f.audio, []); assert.deepEqual(f.hands, ["up", "down"]);
});

test("disconnect drops held output and lowers hand before reconnect", async (t) => {
  const f = await turnFixture(t);
  await f.emit({ type: "input_audio_buffer.speech_started" });
  await proactive(f); await f.created("held"); await f.delta("held", 1);
  f.socket.close(1006, "network drop"); await f.runtime.eventQueue;
  assert.deepEqual(f.hands, ["up", "down"]);
  await f.clock.advance(130_000, f.runtime); assert.deepEqual(f.audio, []);
});

test("completed transcript cancels its pending incremental duplicate", async (t) => {
  const f = await turnFixture(t);
  await f.emit({ type: "conversation.item.input_audio_transcription.updated", item_id: "turn", transcript: "Atlas, go ahead" });
  await f.emit({ type: "conversation.item.input_audio_transcription.completed", item_id: "turn", transcript: "Atlas, go ahead" });
  assert.equal(f.runtime.transcriptionTimers.size, 0);
});

for (const name of ["ask_agent", "search_code", "send_chat_message"]) test(`${name}: stop runs while tool is pending and discards late completion`, async (t) => {
  let resolveTool;
  const slow = new Promise(resolve => { resolveTool = resolve; });
  let calls = 0;
  const handler = () => { calls += 1; return slow; };
  const f = await turnFixture(t, { onHarnessRequest: handler, onCodeSearch: handler, onSendChat: handler });
  t.after(() => resolveTool("cleanup"));
  await f.transcript("Atlas, inspect this"); await f.created("tool");
  f.socket.event({ type: "response.function_call_arguments.done", response_id: "tool", name, call_id: "slow", arguments: '{"query":"users","question":"inspect","text":"hello"}' });
  f.socket.event({ type: "conversation.item.input_audio_transcription.completed", item_id: "stop", transcript: "Atlas, stop" });
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(f.socket.sent.some(e => e.type === "response.cancel" && e.response_id === "tool"), "stop must not wait for tool completion");
  assert.equal(calls, 1);
  resolveTool("late answer");
  await new Promise(resolve => setImmediate(resolve));
  await f.runtime.eventQueue;
  assert.equal(f.socket.sent.some(e => e.item?.type === "function_call_output" || e.type === "response.create"), false);
  assert.equal(f.runtime.forceNextResponse, false);
  await f.created("after-stop"); await f.delta("after-stop", 9);
  assert.deepEqual(f.audio, []);
});

test("stop clears a tool continuation permission already awaiting response.created", async (t) => {
  const f = await turnFixture(t, { onHarnessRequest: async () => "ready" });
  await f.transcript("Atlas, inspect"); await f.created("tool");
  await f.emit({ type: "response.function_call_arguments.done", response_id: "tool", name: "ask_agent", call_id: "ready", arguments: '{}' });
  await f.done("tool");
  await new Promise(resolve => setImmediate(resolve));
  await f.runtime.eventQueue;
  assert.equal(f.runtime.responseRequest.forced, true);
  await f.transcript("Atlas, stop");
  assert.equal(f.runtime.responseRequest.invalidated, true);
  await f.created("late-answer"); await f.delta("late-answer", 9);
  assert.deepEqual(f.audio, []);
});

for (const ending of ["cancelled", "close", "disconnect", "stop-after-done"]) test(`pending tool cannot continue after ${ending}`, async (t) => {
  let resolveTool;
  const slow = new Promise(resolve => { resolveTool = resolve; });
  const f = await turnFixture(t, { onHarnessRequest: () => slow });
  t.after(() => resolveTool("cleanup"));
  await f.transcript("Atlas, inspect"); await f.created("tool");
  await f.emit({ type: "response.function_call_arguments.done", response_id: "tool", name: "ask_agent", call_id: "slow", arguments: '{}' });
  if (ending === "cancelled") await f.emit({ type: "response.done", response: { id: "tool", status: "cancelled" } });
  if (ending === "close") await f.runtime.close();
  if (ending === "disconnect") f.socket.close(1006, "network drop");
  if (ending === "stop-after-done") { await f.done("tool"); await f.transcript("Atlas, stop"); }
  resolveTool("late answer");
  await new Promise(resolve => setImmediate(resolve));
  await f.runtime.eventQueue;
  assert.equal(f.socket.sent.some(e => e.item?.type === "function_call_output" || e.type === "response.create"), false);
  assert.equal(f.runtime.forceNextResponse, false);
});

test("final transcription after debounce cannot grant a second passive response", async (t) => {
  const f = await turnFixture(t);
  await f.emit({ type: "conversation.item.input_audio_transcription.updated", item_id: "question", transcript: "Atlas, explain" });
  await f.clock.advance(350, f.runtime);
  await f.created("answer"); await f.delta("answer", 1); await f.done("answer");
  await f.clock.advance(2000, f.runtime);
  await f.emit({ type: "conversation.item.input_audio_transcription.completed", item_id: "question", transcript: "Atlas, explain this" });
  await f.created("ambient"); await f.delta("ambient", 2);
  assert.deepEqual(f.audio, [1]);
  await f.transcript("Someone else is discussing this");
  assert.deepEqual(f.audio, [1]);
});

for (const text of ["Atlas, don't speak yet", "Atlas, not yet, speak later", "Атлас, пока не говори", "Атлас, ещё не отвечай", "Атлас, не кажи", "Атлас, поки не відповідай", "Атлас, ще не кажи"]) {
  test(`negated invite keeps answer held: ${text}`, async (t) => {
    const f = await turnFixture(t);
    await f.emit({ type: "input_audio_buffer.speech_started" });
    await proactive(f); await f.created("held"); await f.delta("held", 1); await f.done("held");
    await f.transcript(text); await f.created("negation"); await f.delta("negation", 2);
    assert.deepEqual(f.audio, []); assert.deepEqual(f.hands, ["up"]);
    assert.equal(f.runtime.heldResponse?.id, "held");
  });
}

for (const text of ["Atlas, explain the stop condition", "Атлас, расскажи про кнопку стоп", 'Atlas, explain "stop"']) {
  test(`topic word does not cancel playback: ${text}`, async (t) => {
    const f = await turnFixture(t);
    await f.transcript("Atlas, explain"); await f.created("answer"); await f.delta("answer", 1);
    await f.transcript(text); await f.delta("answer", 2);
    assert.equal(f.barges(), 0); assert.deepEqual(f.audio, [1, 2]);
  });
}

test("tool events from a cancelled response cannot run the harness in active mode", async (t) => {
  const calls = [];
  const f = await turnFixture(t, { mode: "active", onHarnessRequest: (request) => calls.push(request) });
  await f.transcript("Atlas, explain"); await f.created("held"); await f.delta("held", 1);
  await f.transcript("Atlas, stop");
  await f.emit({ type: "response.function_call_arguments.done", response_id: "held", name: "ask_agent", call_id: "late", arguments: '{"question":"late"}' });
  assert.deepEqual(calls, []);
});

test("closing a held answer lowers hand and clears turn timers", async (t) => {
  const f = await turnFixture(t);
  await f.emit({ type: "input_audio_buffer.speech_started" });
  await proactive(f); await f.created("held"); await f.delta("held", 1);
  await f.runtime.close(); await f.clock.advance(130_000, f.runtime);
  assert.deepEqual(f.hands, ["up", "down"]); assert.deepEqual(f.audio, []);
});

test("a dismissal does not release a held answer", async (t) => {
  const f = await turnFixture(t);
  await f.emit({ type: "input_audio_buffer.speech_started" });
  await proactive(f); await f.created("held"); await f.delta("held", 1); await f.done("held");
  await f.transcript("Атлас, не отвечай"); await f.created("dismissal"); await f.delta("dismissal", 2);
  assert.deepEqual(f.audio, []); assert.deepEqual(f.hands, ["up"]);
  assert.ok(f.socket.sent.some(e => e.type === "response.cancel" && e.response_id === "dismissal"));
});

test("realtime connect rejects a provider session error before readiness", async () => {
  class RejectingSocket extends FakeSocket {
    send(message) {
      const event = JSON.parse(message);
      this.sent.push(event);
      if (event.type === "session.update") {
        queueMicrotask(() => this.event({ type: "error", error: { message: "invalid voice" } }));
      }
    }
  }
  const runtime = makeRuntime({ WebSocketImpl: RejectingSocket, onError: () => {} });
  await assert.rejects(runtime.connect(), /invalid voice/);
  await runtime.close();
});

test("audio buffers while the socket is open but the session is not ready", async () => {
  class DelayedReadySocket extends FakeSocket {
    send(message) {
      this.sent.push(JSON.parse(message));
    }
  }
  FakeSocket.instances = [];
  const runtime = makeRuntime({ WebSocketImpl: DelayedReadySocket });
  const connecting = runtime.connect();
  await new Promise((resolve) => setImmediate(resolve));
  const socket = FakeSocket.instances[0];
  assert.equal(socket.sent[0].type, "session.update");
  assert.equal(runtime.appendAudio(Buffer.alloc(9_600)), false);
  assert.equal(socket.sent.some((event) => event.type === "input_audio_buffer.append"), false);
  socket.event({ type: "session.updated", session: { id: "delayed-session" } });
  await connecting;
  assert.equal(socket.sent.at(-1).type, "input_audio_buffer.append");
  await runtime.close();
});

test("disconnect buffers audio and flushes it after a fresh session handshake", async () => {
  FakeSocket.instances = [];
  const statuses = [];
  const runtime = makeRuntime({
    reconnect: true,
    reconnectMaxDelayMs: 5,
    onStatus: (status) => statuses.push(status.state),
  });
  await runtime.connect();
  const first = FakeSocket.instances[0];
  first.close(1006, "network drop");
  assert.equal(runtime.appendAudio(Buffer.alloc(9_600)), false);
  const deadline = Date.now() + 500;
  while (FakeSocket.instances.length < 2 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(FakeSocket.instances.length, 2);
  const second = FakeSocket.instances[1];
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(second.sent.some((event) => event.type === "input_audio_buffer.append"));
  assert.ok(statuses.includes("reconnecting"));
  assert.equal(statuses.at(-1), "connected");
  await runtime.close();
});

test("passive realtime buffers ambient output and releases addressed output", async () => {
  FakeSocket.instances = [];
  const audio = [];
  const runtime = makeRuntime({ onAudio: (bytes) => audio.push(bytes) });
  await runtime.connect();
  const socket = FakeSocket.instances[0];
  socket.event({ type: "response.created", response: { id: "ambient" } });
  socket.event({ type: "response.output_audio.delta", delta: Buffer.from([1, 2]).toString("base64") });
  socket.event({ type: "conversation.item.input_audio_transcription.completed", transcript: "What do you think?" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(audio.length, 0);
  assert.ok(socket.sent.some((event) => event.type === "response.cancel"));

  socket.event({ type: "response.created", response: { id: "addressed" } });
  socket.event({ type: "response.output_audio_transcript.delta", delta: "Here is the answer" });
  socket.event({ type: "response.output_audio.delta", delta: Buffer.from([3, 4]).toString("base64") });
  socket.event({ type: "conversation.item.input_audio_transcription.completed", transcript: "Ada, check that." });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(audio.length, 1);
  await runtime.close();
});

test("passive permission survives transcript-before-response ordering", async () => {
  FakeSocket.instances = [];
  const audio = [];
  const runtime = makeRuntime({ onAudio: (bytes) => audio.push(bytes) });
  await runtime.connect();
  const socket = FakeSocket.instances[0];
  socket.event({
    type: "conversation.item.input_audio_transcription.completed",
    transcript: "Ada, are you there?",
  });
  socket.event({ type: "response.created", response: { id: "early-transcript" } });
  socket.event({ type: "response.output_audio_transcript.delta", delta: "Yes, I am here" });
  socket.event({ type: "response.output_audio.delta", delta: Buffer.from([5, 6]).toString("base64") });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(audio.length, 1);
  await runtime.close();
});

test("passive response waits for a late transcript after response.done", async () => {
  FakeSocket.instances = [];
  const audio = [];
  const runtime = makeRuntime({ onAudio: (bytes) => audio.push(bytes) });
  await runtime.connect();
  const socket = FakeSocket.instances[0];
  socket.event({ type: "response.created", response: { id: "late-transcript" } });
  socket.event({ type: "response.output_audio_transcript.delta", delta: "Here is the answer" });
  socket.event({ type: "response.output_audio.delta", delta: Buffer.from([7, 8]).toString("base64") });
  socket.event({ type: "response.done", response: { id: "late-transcript" } });
  socket.event({
    type: "conversation.item.input_audio_transcription.completed",
    transcript: "Ada, answer this.",
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(audio.length, 1);
  await runtime.close();
});

test("realtime transcripts borrow recent Meet speaker labels", async () => {
  FakeSocket.instances = [];
  const transcripts = [];
  const runtime = makeRuntime({ mode: "active", onTranscript: (entry) => transcripts.push(entry) });
  await runtime.connect();
  runtime.appendCaption({ speaker: "Maya", text: "Ada, please inspect the webhook status." });
  FakeSocket.instances[0].event({
    type: "conversation.item.input_audio_transcription.completed",
    transcript: "Ada, inspect the webhook status.",
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(transcripts[0].speaker, "Maya");
  await runtime.close();
});

test("passive realtime follow-ups stay with the original speaker", async () => {
  FakeSocket.instances = [];
  const audio = [];
  const runtime = makeRuntime({ onAudio: (bytes) => audio.push(bytes) });
  await runtime.connect();
  const socket = FakeSocket.instances[0];

  runtime.appendCaption({ speaker: "Maya", text: "Ada, check the webhook." });
  socket.event({ type: "response.created", response: { id: "maya-addressed" } });
  socket.event({ type: "conversation.item.input_audio_transcription.completed", transcript: "Ada, check the webhook." });
  socket.event({ type: "response.done", response: { id: "maya-addressed" } });

  runtime.appendCaption({ speaker: "Lee", text: "What about the plugin?" });
  socket.event({ type: "response.created", response: { id: "lee-followup" } });
  socket.event({ type: "response.output_audio.delta", delta: Buffer.from([9]).toString("base64") });
  socket.event({ type: "conversation.item.input_audio_transcription.completed", transcript: "What about the plugin?" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(audio.length, 0);
  assert.ok(socket.sent.some((event) => event.type === "response.cancel" && event.response_id === "lee-followup"));
  await runtime.close();
});

test("provider-neutral realtime tools call the selected harness", async () => {
  FakeSocket.instances = [];
  const requests = [];
  const runtime = makeRuntime({
    mode: "active",
    harnessEnabled: true,
    onHarnessRequest: async (request) => {
      requests.push(request);
      return { output: "verified" };
    },
  });
  await runtime.connect();
  const socket = FakeSocket.instances[0];
  socket.event({
    type: "response.function_call_arguments.done",
    name: "ask_agent",
    call_id: "call-1",
    arguments: JSON.stringify({ question: "Check it", desired_action: "analyze" }),
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(requests[0].question, "Check it");
  const output = socket.sent.find((event) => event.item?.type === "function_call_output");
  assert.equal(output.item.call_id, "call-1");
  assert.ok(socket.sent.some((event) => event.type === "response.create"));
  await runtime.close();
});

test("Grok provider uses its current speech-to-speech session shape", async () => {
  FakeSocket.instances = [];
  const runtime = makeRuntime({ provider: "grok" });
  await runtime.connect();
  const socket = FakeSocket.instances[0];
  assert.match(socket.url, /^wss:\/\/api\.x\.ai\/v1\/realtime/);
  assert.equal(socket.sent[0].session.audio.input.format.rate, 48_000);
  assert.equal(socket.sent[0].session.audio.input.transcription.model, "grok-transcribe");
  await runtime.close();
});

for (const provider of ["openai", "grok"]) {
  test(`${provider}: search_code returns local results and keeps addressed permission`, async (t) => {
    const queries = [];
    const f = await turnFixture(t, {
      provider, harnessEnabled: true,
      onCodeSearch: async (request) => { queries.push(request); return "src/api.mjs:12: маршрут /users"; },
    });
    assert.deepEqual(f.socket.sent[0].session.tools.map(tool => tool.name), ["ask_agent", "search_code", "stay_silent"]);
    await f.created("search");
    await f.emit({ type: "response.function_call_arguments.done", response_id: "search", name: "search_code", call_id: "search-1", arguments: '{"query":"маршрут users"}' });
    await f.done("search");
    assert.deepEqual(queries, [], "wait for passive-mode permission");
    await f.transcript("Atlas, where is the users endpoint?");
    assert.deepEqual(queries, [{ query: "маршрут users" }]);
    const output = f.socket.sent.find(event => event.item?.type === "function_call_output");
    assert.equal(output.item.call_id, "search-1");
    assert.match(output.item.output, /src\/api.mjs:12:/);
    assert.equal(f.socket.sent.at(-1).type, "response.create");
    await f.emit({ type: "input_audio_buffer.speech_started" });
    await f.created("answer"); await f.delta("answer", 1); await f.done("answer");
    assert.deepEqual(f.audio, []); assert.deepEqual(f.hands, ["up"]);
    await f.emit({ type: "input_audio_buffer.speech_stopped" });
    await f.clock.advance(1800, f.runtime);
    assert.deepEqual(f.audio, [1]); assert.deepEqual(f.hands, ["up", "down"]);
  });
}

test("search_code is omitted without a callback and passive ambient calls are ignored", async (t) => {
  const absent = await turnFixture(t);
  assert.deepEqual(absent.socket.sent[0].session.tools.map(tool => tool.name), ["stay_silent"]);
  const queries = [];
  const f = await turnFixture(t, { onCodeSearch: (query) => queries.push(query) });
  await f.transcript("Someone else, inspect the users endpoint");
  await f.created("ambient");
  await f.emit({ type: "response.function_call_arguments.done", response_id: "ambient", name: "search_code", call_id: "ambient", arguments: '{"query":"users"}' });
  assert.deepEqual(queries, []);
  assert.equal(f.socket.sent.some(event => event.item?.type === "function_call_output"), false);
});

for (const args of ['{"query":"users"}', 'not json', '{"query":42}']) {
  test(`search_code failures return short tool output: ${args}`, async (t) => {
    const errors = [];
    const f = await turnFixture(t, {
      mode: "active", onCodeSearch: async () => { throw new Error("offline"); },
      onError: error => errors.push(error),
    });
    await f.created("search");
    await f.emit({ type: "response.function_call_arguments.done", response_id: "search", name: "search_code", call_id: "failed", arguments: args });
    await f.done("search");
    const output = f.socket.sent.find(event => event.item?.type === "function_call_output");
    assert.ok(output, "failed search still completes the tool call");
    assert.match(output.item.output, /Code search failed/);
    assert.ok(output.item.output.length < 300);
    assert.equal(f.socket.sent.at(-1).type, "response.create");
    assert.deepEqual(errors, []);
  });
}

const partial = (f, id, text) => f.emit({ type: "conversation.item.input_audio_transcription.updated", item_id: id, transcript: text });
const final = (f, id, text) => f.emit({ type: "conversation.item.input_audio_transcription.completed", item_id: id, transcript: text });
const settle = async (f) => { await new Promise(resolve => setImmediate(resolve)); await f.runtime.eventQueue; };

for (const provider of ["openai", "grok"]) test(`${provider}: chat tool waits for permission and completes once after response.done`, async (t) => {
  const sent = [];
  const f = await turnFixture(t, { provider, onSendChat: async args => { sent.push(args); return true; } });
  assert.ok(f.socket.sent[0].session.tools.some(tool => tool.name === "send_chat_message"));
  await f.created("chat");
  await f.emit({ type: "response.function_call_arguments.done", response_id: "chat", name: "send_chat_message", call_id: "chat1", arguments: '{"text":"npm run check"}' });
  assert.deepEqual(sent, []);
  await f.transcript("Atlas, post the command in chat"); await settle(f);
  assert.deepEqual(sent, [{ text: "npm run check" }]);
  assert.equal(f.socket.sent.filter(e => e.type === "response.create").length, 0);
  await f.done("chat"); await settle(f);
  assert.equal(f.socket.sent.filter(e => e.type === "response.create").length, 1);
  assert.equal(JSON.parse(f.socket.sent.find(e => e.item?.call_id === "chat1").item.output), "sent");
  await f.emit({ type: "input_audio_buffer.speech_started" });
  await f.created("confirmation"); await f.delta("confirmation", 1); await f.done("confirmation");
  assert.deepEqual(f.audio, []); assert.deepEqual(f.hands, ["up"]);
  await f.transcript("Atlas, go ahead");
  assert.deepEqual(f.audio, [1]); assert.deepEqual(f.hands, ["up", "down"]);
});

for (const failure of ["throw", "false", "invalid"]) test(`chat tool returns short error: ${failure}`, async (t) => {
  const f = await turnFixture(t, { mode: "active", onSendChat: () => { if (failure === "throw") throw new Error("secret failure details"); return false; } });
  await f.created("chat");
  await f.emit({ type: "response.function_call_arguments.done", response_id: "chat", name: "send_chat_message", call_id: "failed-chat", arguments: failure === "invalid" ? '{"text":42}' : '{"text":"hello"}' });
  await f.done("chat"); await settle(f);
  const output = JSON.parse(f.socket.sent.find(e => e.item?.call_id === "failed-chat").item.output);
  assert.match(output, /chat.*failed/i); assert.ok(output.length < 100);
  assert.equal(f.socket.sent.filter(e => e.type === "response.create").length, 1);
});

for (const provider of ["openai", "grok"]) test(`${provider}: utterance mirror emits only after playback finishes`, async (t) => {
  const utterances = [];
  const f = await turnFixture(t, { provider, onAgentUtterance: e => utterances.push(e) });
  await f.transcript("Atlas, explain"); await f.created("speech"); await f.delta("speech", 1);
  await f.emit({ type: "response.audio_transcript.delta", response_id: "speech", delta: "Hello " });
  await f.emit({ type: "response.audio_transcript.delta", response_id: "speech", delta: "room" });
  await f.emit({ type: "response.audio_transcript.done", response_id: "speech", transcript: "Hello room." });
  await f.done("speech"); assert.deepEqual(utterances, []);
  await f.clock.advance(1500, f.runtime);
  assert.deepEqual(utterances, [{ text: "Hello room.", responseId: "speech", interrupted: false }]);
  await f.clock.advance(5000, f.runtime); assert.equal(utterances.length, 1);
});

for (const outcome of ["released", "expired", "ambient", "silence", "tool-only", "cancelled"]) test(`utterance mirror: ${outcome}`, async (t) => {
  const utterances = [];
  const f = await turnFixture(t, { holdTimeoutMs: 3000, onAgentUtterance: e => utterances.push(e) });
  if (["released", "expired"].includes(outcome)) await f.emit({ type: "input_audio_buffer.speech_started" });
  if (["released", "expired"].includes(outcome)) await proactive(f);
  else await f.transcript(outcome === "ambient" ? "Someone else, explain" : "Atlas, explain");
  await f.created("speech"); if (outcome !== "tool-only") await f.delta("speech", 1, null);
  await f.emit({ type: "response.output_audio_transcript.done", response_id: "speech", transcript: outcome === "silence" ? "SILENCE" : "Hello room." });
  if (outcome === "cancelled") await f.emit({ type: "response.done", response: { id: "speech", status: "cancelled" } });
  else await f.done("speech");
  assert.deepEqual(utterances, []);
  if (outcome === "released") { await f.emit({ type: "input_audio_buffer.speech_stopped" }); await f.transcript("Atlas, go ahead"); }
  await f.clock.advance(5000, f.runtime);
  assert.equal(utterances.length, outcome === "released" ? 1 : 0);
});

test("addressed stop invalidates a chat tool already queued in the Meet transport", async (t) => {
  const transport = new BrowserMeetTransport({ profileDir: ".", logger: { warn() {} } });
  const sent = [];
  let draft = "", unblock;
  const list = values => ({ count: async () => values.length, nth: i => values[i], filter: () => ({ locator: () => list([]) }) });
  const input = { isVisible: async () => true, evaluate: async () => ["Send a message"],
    isEnabled: async () => true, isEditable: async () => true,
    fill: async text => { draft = text; }, press: async () => sent.push(draft) };
  transport.page = { isClosed: () => false, locator: selector => list(selector.startsWith("textarea") ? [input] : []), getByText: () => list([]) };
  transport.chatQueue = new Promise(resolve => { unblock = resolve; });
  t.after(() => unblock());
  const f = await turnFixture(t, createMeetingChatCallbacks({ getTransport: () => transport, agentName: "Atlas" }));
  await f.transcript("Atlas, post the command in chat"); await f.created("chat");
  await f.emit({ type: "response.function_call_arguments.done", response_id: "chat", name: "send_chat_message", call_id: "queued", arguments: '{"text":"CANCEL THIS POST"}' });
  await settle(f);
  await f.transcript("Atlas, stop");
  assert.equal(f.runtime.toolControllers.size, 0);
  unblock(); await transport.chatQueue; await settle(f);
  assert.deepEqual(sent, []);
  assert.equal(f.socket.sent.some(e => e.item?.call_id === "queued"), false);
});

for (const elapsed of [0, 100]) test(`stop after ${elapsed}ms omits a transcript with fewer than two played words`, async (t) => {
  const utterances = [];
  const f = await turnFixture(t, { onAgentUtterance: e => utterances.push(e) });
  await f.transcript("Atlas, explain"); await f.created("speech");
  await f.emit({ type: "response.output_audio.delta", response_id: "speech", delta: Buffer.alloc(480_000).toString("base64") });
  await f.emit({ type: "response.output_audio_transcript.done", response_id: "speech", transcript: "First word. Then the entire unplayed remainder of the answer." });
  await f.done("speech"); await f.clock.advance(elapsed, f.runtime);
  await f.transcript("Atlas, stop"); await settle(f);
  assert.deepEqual(utterances, []);
});

for (const buffered of [false, true]) test(`stop mirrors only the played proportion at a word boundary (buffered=${buffered})`, async (t) => {
  const utterances = [];
  const f = await turnFixture(t, { onAgentUtterance: e => utterances.push(e) });
  if (!buffered) await f.transcript("Atlas, explain");
  await f.created("speech");
  await f.emit({ type: "response.output_audio.delta", response_id: "speech", delta: Buffer.alloc(480_000).toString("base64") });
  if (buffered) await f.transcript("Atlas, explain");
  await f.emit({ type: "response.output_audio_transcript.done", response_id: "speech", transcript: "one two six ten red fox cat dog sun end" });
  await f.done("speech"); await f.clock.advance(5015, f.runtime);
  await f.transcript("Atlas, stop"); await settle(f);
  assert.deepEqual(utterances, [{ text: "one two six ten red", responseId: "speech", interrupted: true }]);
});

test("interrupted mirror excludes gaps between delivered audio chunks", async (t) => {
  const utterances = [];
  const f = await turnFixture(t, { onAgentUtterance: e => utterances.push(e) });
  await f.transcript("Atlas, explain"); await f.created("speech");
  await f.delta("speech", 1, "one two six ten red fox cat dog sun end");
  await f.clock.advance(5000, f.runtime);
  await f.delta("speech", 2);
  await f.transcript("Atlas, stop"); await settle(f);
  assert.deepEqual(utterances, [{ text: "one two six ten red", responseId: "speech", interrupted: true }]);
});

for (const failure of ["declined", "thrown"]) for (const failedChunk of [1, 2]) test(`interrupted mirror only includes a contiguous delivered prefix (${failure} chunk ${failedChunk})`, async (t) => {
  const utterances = [];
  let chunk = 0;
  const f = await turnFixture(t, { onAudio: () => {
    if (++chunk !== failedChunk) return true;
    if (failure === "thrown") throw new Error("playback unavailable");
    return false;
  }, onAgentUtterance: e => utterances.push(e), logger: { error() {} } });
  await f.transcript("Atlas, explain"); await f.created("speech");
  await f.delta("speech", 1, "one two six ten red fox cat dog sun end");
  await f.delta("speech", 2); await f.delta("speech", 3);
  await f.clock.advance(5000, f.runtime);
  await f.transcript("Atlas, stop"); await settle(f);
  assert.deepEqual(utterances, failedChunk === 1 ? [] : [{ text: "one two six", responseId: "speech", interrupted: true }]);
});

test("addressed stop mirrors the played partial transcript once, ignoring late transcript", async (t) => {
  const utterances = [];
  const f = await turnFixture(t, { onAgentUtterance: e => utterances.push(e) });
  await f.transcript("Atlas, explain"); await f.created("speech"); await f.delta("speech", 1, null);
  await f.emit({ type: "response.output_audio_transcript.delta", response_id: "speech", delta: "Here is " });
  await f.emit({ type: "response.output_audio_transcript.delta", response_id: "speech", delta: "the idea" });
  await f.clock.advance(1500, f.runtime);
  await f.transcript("Atlas, stop");
  await f.emit({ type: "response.output_audio_transcript.done", response_id: "speech", transcript: "Here is the idea and much more" });
  await f.done("speech"); await f.clock.advance(5000, f.runtime);
  assert.deepEqual(utterances, [{ text: "Here is the idea", responseId: "speech", interrupted: true }]);
});

test("mirror waits for the final audio transcript even if playback and response.done finish first", async (t) => {
  const utterances = [];
  const f = await turnFixture(t, { onAgentUtterance: e => utterances.push(e) });
  await f.transcript("Atlas, explain"); await f.created("late"); await f.delta("late", 1);
  await f.emit({ type: "response.output_audio_transcript.delta", response_id: "late", delta: "interim words" });
  await f.clock.advance(2000, f.runtime); await f.done("late");
  assert.deepEqual(utterances, []);
  await f.emit({ type: "response.output_audio_transcript.done", response_id: "late", transcript: "Final words." });
  assert.deepEqual(utterances, [{ text: "Final words.", responseId: "late", interrupted: false }]);
});

test("chat tool rejects passive ambient calls and groups parallel posts into one continuation", async (t) => {
  const posted = [];
  const f = await turnFixture(t, { onSendChat: async ({ text }) => { posted.push(text); return true; } });
  const call = (id, callId) => f.emit({ type: "response.function_call_arguments.done", response_id: id, name: "send_chat_message", call_id: callId, arguments: JSON.stringify({ text: callId }) });
  await f.transcript("Someone else, send this"); await f.created("ambient"); await call("ambient", "ignored"); await f.done("ambient");
  assert.deepEqual(posted, []);
  await f.transcript("Atlas, post two commands"); await f.created("posts");
  await call("posts", "first"); await call("posts", "second"); await settle(f);
  assert.equal(f.socket.sent.filter(e => e.type === "response.create").length, 0);
  await f.done("posts"); await settle(f);
  assert.deepEqual(posted, ["first", "second"]);
  assert.equal(f.socket.sent.filter(e => e.item?.type === "function_call_output").length, 2);
  assert.equal(f.socket.sent.filter(e => e.type === "response.create").length, 1);
});

for (const unavailable of ["missing", "failed", "declined"]) test(`mirror skips ${unavailable} playback delivery`, async (t) => {
  const utterances = [];
  const f = await turnFixture(t, {
    onAgentUtterance: e => utterances.push(e),
    onAudio: unavailable === "missing" ? undefined : unavailable === "declined" ? () => false : () => { throw new Error("playback unavailable"); },
    logger: { error() {} },
  });
  await f.transcript("Atlas, explain"); await f.created("unplayed"); await f.delta("unplayed", 1);
  await f.emit({ type: "response.output_audio_transcript.done", response_id: "unplayed", transcript: "Never played" });
  await f.done("unplayed"); await f.clock.advance(5000, f.runtime);
  assert.deepEqual(utterances, []);
});

test("an unrelated cancelled response keeps pending tool work, operator speech and permission", async (t) => {
  let resolveTool;
  const slow = new Promise(resolve => { resolveTool = resolve; });
  const f = await turnFixture(t, { onHarnessRequest: () => slow });
  t.after(() => resolveTool("cleanup"));
  await f.transcript("Atlas, check the auth flow"); await f.created("tool");
  await f.emit({ type: "response.function_call_arguments.done", response_id: "tool", name: "ask_agent", call_id: "c1", arguments: '{"question":"q","desired_action":"analyze"}' });
  await f.done("tool");
  await f.created("ambient"); await f.transcript("Bob, did you push the branch?");
  await f.emit({ type: "response.done", response: { id: "ambient", status: "cancelled" } });
  resolveTool({ output: "answer" }); await settle(f);
  assert.ok(f.socket.sent.some(e => e.item?.type === "function_call_output" && e.item.call_id === "c1"));
  assert.equal(f.socket.sent.filter(e => e.type === "response.create").length, 1);

  await f.created("ambient-2");
  await f.runtime.speak("hello");
  await f.emit({ type: "response.done", response: { id: "ambient-2", status: "cancelled" } });
  await f.created("operator"); await f.delta("operator", 6); await f.done("operator");
  assert.deepEqual(f.audio, [6], "operator speech survives an unrelated cancel");

  await f.created("ambient-3"); await f.transcript("random chat");
  await f.transcript("Atlas, what's the status?");
  await f.emit({ type: "response.done", response: { id: "ambient-3", status: "cancelled" } });
  await f.clock.advance(5_000, f.runtime);
  await f.created("answer"); await f.delta("answer", 8);
  assert.deepEqual(f.audio, [6, 8], "addressed permission survives an unrelated cancel");
});

test("parallel tool calls in one response send a single continuation after all outputs", async (t) => {
  let resolveSlow;
  const f = await turnFixture(t, {
    harnessEnabled: true,
    onHarnessRequest: () => new Promise(resolve => { resolveSlow = resolve; }),
    onCodeSearch: async () => "src/login.mjs:1: login",
  });
  await f.transcript("Atlas, where is login?"); await f.created("tools");
  await f.emit({ type: "response.function_call_arguments.done", response_id: "tools", name: "search_code", call_id: "c1", arguments: '{"query":"login"}' });
  await settle(f);
  assert.equal(f.socket.sent.filter(e => e.type === "response.create").length, 0, "the response may still emit calls");
  await f.emit({ type: "response.function_call_arguments.done", response_id: "tools", name: "ask_agent", call_id: "c2", arguments: '{}' });
  await f.done("tools"); await settle(f);
  assert.equal(f.socket.sent.filter(e => e.type === "response.create").length, 0, "wait for every output");
  resolveSlow("deep answer"); await settle(f);
  const outputs = f.socket.sent.filter(e => e.item?.type === "function_call_output").map(e => e.item.call_id);
  assert.deepEqual(outputs.sort(), ["c1", "c2"]);
  assert.equal(f.socket.sent.filter(e => e.type === "response.create").length, 1);
  assert.equal(f.socket.sent.at(-1).type, "response.create");
});

test("addressed stop aborts the running tool call signal", async (t) => {
  let signal;
  const f = await turnFixture(t, { onHarnessRequest: (_request, options) => { signal = options?.signal; return new Promise(() => {}); } });
  await f.transcript("Atlas, inspect"); await f.created("tool");
  await f.emit({ type: "response.function_call_arguments.done", response_id: "tool", name: "ask_agent", call_id: "c", arguments: '{}' });
  await settle(f);
  assert.ok(signal instanceof AbortSignal);
  assert.equal(signal.aborted, false);
  await f.transcript("Atlas, stop");
  assert.equal(signal.aborted, true);
});

test("transcription debounce runs on the injected clock", async (t) => {
  const f = await turnFixture(t);
  await f.transcript("Atlas, explain"); await f.created("answer"); await f.delta("answer", 1);
  await partial(f, "s", "Atlas, stop");
  assert.equal(f.socket.sent.some(e => e.type === "response.cancel"), false);
  await f.clock.advance(350, f.runtime);
  assert.ok(f.socket.sent.some(e => e.type === "response.cancel" && e.response_id === "answer"));
});

test("final transcript after a debounced partial still invites a held answer and is the recorded text", async (t) => {
  const records = [];
  const f = await turnFixture(t, { onTranscript: (entry) => records.push(entry.text) });
  await f.emit({ type: "input_audio_buffer.speech_started" });
  await proactive(f, "What's the API?"); await f.created("held"); await f.delta("held", 3); await f.done("held");
  assert.deepEqual(f.hands, ["up"]);
  await partial(f, "inv", "Атлас,");
  await f.clock.advance(350, f.runtime);
  await final(f, "inv", "Атлас, отвечай");
  assert.deepEqual(f.audio, [3]);
  assert.equal(f.runtime.heldResponse, null);
  assert.deepEqual(records, ["What's the API?", "Атлас, отвечай"]);
});

test("final transcript after a debounced partial still stops playback", async (t) => {
  const f = await turnFixture(t);
  await f.transcript("Atlas, explain"); await f.created("answer"); await f.delta("answer", 4);
  await partial(f, "s", "Atlas");
  await f.clock.advance(350, f.runtime);
  assert.equal(f.socket.sent.some(e => e.type === "response.cancel"), false);
  await final(f, "s", "Atlas, stop");
  assert.ok(f.socket.sent.some(e => e.type === "response.cancel" && e.response_id === "answer"));
  assert.equal(f.barges(), 1);
});

for (const text of ["Atlas, why is the build not yet green?", "Атлас, пока мы ждём деплой, расскажи про API", "Atlas, what does the hold timer do?", "Атлас, а что если ещё не готово?"]) {
  test(`question containing negation words is answered: ${text}`, async (t) => {
    const f = await turnFixture(t);
    await f.transcript(text); await f.created("answer"); await f.delta("answer", 5);
    assert.deepEqual(f.audio, [5]);
  });
}

for (const text of ["Стоп, Атлас", "Так, Атлас, стоп", "Подожди, Атлас"]) {
  test(`cue before or after a filler vocative cancels playback: ${text}`, async (t) => {
    const f = await turnFixture(t);
    await f.transcript("Atlas, explain"); await f.created("answer"); await f.delta("answer", 1);
    await f.transcript(text);
    assert.ok(f.socket.sent.some(e => e.type === "response.cancel" && e.response_id === "answer"), text);
    assert.equal(f.barges(), 1);
  });
}

for (const order of ["after-final", "before-final"]) {
  test(`a punctuated final of an invite never grants permission (${order} auto-response)`, async (t) => {
    const f = await turnFixture(t);
    await f.emit({ type: "input_audio_buffer.speech_started" });
    await proactive(f); await f.created("held"); await f.delta("held", 3); await f.done("held");
    await partial(f, "inv", "Атлас, отвечай");
    await f.clock.advance(350, f.runtime);
    assert.deepEqual(f.audio, [3]);
    if (order === "before-final") await f.created("invite-auto");
    await f.emit({ type: "input_audio_buffer.speech_stopped" });
    await final(f, "inv", "Атлас, отвечай.");
    await f.clock.advance(5000, f.runtime);
    const next = order === "before-final" ? "ambient" : "invite-auto";
    await f.created(next); await f.delta(next, 7); await f.done(next);
    assert.deepEqual(f.audio, [3]);
    assert.notEqual(f.runtime.pendingResponsePermission, true);
  });
}

for (const command of ["Атлас, отвечай", "Atlas, stop"]) {
  test(`a debounced partial queued behind its final cannot revise it: ${command}`, async (t) => {
    let release; let block = false;
    const f = await turnFixture(t, { onTranscript: async () => { if (block) await new Promise(resolve => { release = resolve; }); } });
    await f.emit({ type: "input_audio_buffer.speech_started" });
    await proactive(f); await f.created("held"); await f.delta("held", 3); await f.done("held");
    await f.emit({ type: "input_audio_buffer.speech_stopped" });
    await f.clock.advance(2000, f.runtime);
    block = true;
    f.socket.event({ type: "conversation.item.input_audio_transcription.updated", item_id: "cmd", transcript: command.split(",")[0] });
    f.socket.event({ type: "conversation.item.input_audio_transcription.completed", item_id: "other", transcript: "ok thanks" });
    await new Promise(resolve => setImmediate(resolve));
    f.socket.event({ type: "conversation.item.input_audio_transcription.completed", item_id: "cmd", transcript: command });
    const advanced = f.clock.advance(350, f.runtime);
    await new Promise(resolve => setImmediate(resolve));
    block = false; release(); await advanced;
    await settle(f); await settle(f);
    assert.equal(f.runtime.processedInputItems.get("cmd").text, command);
    await f.clock.advance(5000, f.runtime);
    await f.created("auto"); await f.delta("auto", 7);
    assert.deepEqual(f.audio, command.startsWith("Атлас") ? [3] : []);
  });
}
