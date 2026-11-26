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
    created: (id) => emit({ type: "response.created", response: { id } }),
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
        assert.ok(f.socket.sent.some(e => e.type === "response.cancel" && e.response_id === "silent"));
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
      await f.transcript("Atlas, explain"); await f.created("late");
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
  await f.transcript("Atlas, explain again"); await f.created("real"); await smallAudio(f, "real", 2);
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
  await f.transcript("Atlas, explain this");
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
  await f.transcript("Atlas, explain this"); await f.created("answer"); await f.delta("answer", 1);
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
    await f.transcript("Atlas, explain"); await f.created("held"); await f.delta("held", 1); await f.done("held");
    await f.created("invite"); await f.delta("invite", 2);
    await f.transcript("Атлас, давай"); await f.done("invite");
    assert.deepEqual(f.audio, [1]); assert.deepEqual(f.hands, ["up", "down"]);
    assert.ok(f.socket.sent.some(e => e.type === "response.cancel" && e.response_id === "invite"));
  });
}

test("new allowed answer replaces a held answer without lowering hand", async (t) => {
  const f = await turnFixture(t);
  await f.emit({ type: "input_audio_buffer.speech_started" });
  await f.transcript("Atlas, explain"); await f.created("old"); await f.delta("old", 1);
  await f.transcript("Atlas, explain something else"); await f.created("new"); await f.delta("new", 2);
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
  await f.transcript("Atlas, another question"); await f.created("held"); await f.delta("held", 2);
  await f.transcript("Атлас, зачекай"); await f.delta("playing", 3); await f.delta("held", 4);
  assert.equal(f.barges(), 1); assert.deepEqual(f.audio, [1]); assert.deepEqual(f.hands, ["up", "down"]);
  for (const id of ["playing", "held"]) assert.ok(f.socket.sent.some(e => e.type === "response.cancel" && e.response_id === id));
});

test("allowed reply waits for prior playback and starts without a hand if room stays quiet", async (t) => {
  const f = await turnFixture(t, { roomQuietGraceMs: 0 });
  await f.transcript("Atlas, explain"); await f.created("first"); await f.delta("first", 1);
  await f.transcript("Atlas, another question"); await f.created("second"); await f.delta("second", 2); await f.done("second");
  assert.deepEqual(f.audio, [1]); assert.deepEqual(f.hands, []);
  await f.done("first"); await f.clock.advance(1100, f.runtime);
  assert.deepEqual(f.audio, [1, 2]); assert.deepEqual(f.hands, []);
});

test("queued reply raises hand if room becomes busy before prior playback ends", async (t) => {
  const f = await turnFixture(t, { roomQuietGraceMs: 0 });
  await f.transcript("Atlas, explain"); await f.created("first"); await f.delta("first", 1); await f.done("first");
  await f.transcript("Atlas, another question"); await f.created("second"); await f.delta("second", 2); await f.done("second");
  await f.emit({ type: "input_audio_buffer.speech_started" }); await f.clock.advance(1100, f.runtime);
  assert.deepEqual(f.audio, [1]); assert.deepEqual(f.hands, ["up"]);
});

test("invite before generation finishes releases all subsequent deltas in order", async (t) => {
  const f = await turnFixture(t);
  await f.emit({ type: "input_audio_buffer.speech_started" });
  await f.transcript("Atlas, explain"); await f.created("held"); await f.delta("held", 1);
  await f.transcript("Atlas, go ahead"); await f.created("invite");
  await f.delta("held", 2); await f.done("invite"); await f.delta("held", 3); await f.done("held");
  assert.deepEqual(f.audio, [1, 2, 3]); assert.deepEqual(f.hands, ["up", "down"]);
});

test("binary provider output follows hold and cancellation policy", async (t) => {
  const f = await turnFixture(t, { provider: "grok" });
  await f.emit({ type: "input_audio_buffer.speech_started" });
  await f.transcript("Atlas, explain"); await f.created("held");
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
  await f.transcript("Atlas, explain"); await f.created("held"); await f.delta("held", 1);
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
  assert.equal(f.runtime.forceNextResponse, true);
  await f.transcript("Atlas, stop");
  assert.equal(f.runtime.forceNextResponse, false);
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
    await f.transcript("Atlas, explain"); await f.created("held"); await f.delta("held", 1); await f.done("held");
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
  await f.transcript("Atlas, explain"); await f.created("held"); await f.delta("held", 1);
  await f.runtime.close(); await f.clock.advance(130_000, f.runtime);
  assert.deepEqual(f.hands, ["up", "down"]); assert.deepEqual(f.audio, []);
});

test("a dismissal does not release a held answer", async (t) => {
  const f = await turnFixture(t);
  await f.emit({ type: "input_audio_buffer.speech_started" });
  await f.transcript("Atlas, explain"); await f.created("held"); await f.delta("held", 1); await f.done("held");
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
  test(`${provider}: search_code returns local results and preserves busy-room holds`, async (t) => {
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
    await f.transcript("Atlas, answer");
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
  assert.deepEqual(f.audio, []);
  await f.transcript("Atlas, go ahead"); assert.deepEqual(f.audio, [1]);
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
  await f.transcript(outcome === "ambient" ? "Someone else, explain" : "Atlas, explain");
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
  await f.transcript("Atlas, what's the API?"); await f.created("held"); await f.delta("held", 3); await f.done("held");
  assert.deepEqual(f.hands, ["up"]);
  await partial(f, "inv", "Атлас,");
  await f.clock.advance(350, f.runtime);
  await final(f, "inv", "Атлас, отвечай");
  assert.deepEqual(f.audio, [3]);
  assert.equal(f.runtime.heldResponse, null);
  assert.deepEqual(records, ["Atlas, what's the API?", "Атлас, отвечай"]);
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
    await f.transcript("Atlas, what's the API?"); await f.created("held"); await f.delta("held", 3); await f.done("held");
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
    await f.transcript("Atlas, what's the API?"); await f.created("held"); await f.delta("held", 3); await f.done("held");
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
