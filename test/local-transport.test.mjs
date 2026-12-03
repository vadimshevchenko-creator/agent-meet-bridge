import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import * as handControls from "../src/browser-meet-transport.mjs";

test("chat labels match EN RU UK with shortcuts and reject unrelated controls", () => {
  assert.equal(typeof handControls.chatControlKindFromLabel, "function");
  for (const label of ["Chat", "Chat with everyone", "Чат з усіма", "Чат со всеми", "Чат"]) {
    assert.equal(handControls.chatControlKindFromLabel(`${label} (Ctrl + Alt + c)`), "open");
  }
  for (const label of ["Send a message", "Надіслати повідомлення", "Отправить сообщение"]) assert.equal(handControls.chatControlKindFromLabel(label), "input");
  for (const label of ["Send", "Надіслати", "Отправить"]) assert.equal(handControls.chatControlKindFromLabel(label), "send");
  for (const label of ["Close chat", "Chat settings", "Don't send", ""]) assert.equal(handControls.chatControlKindFromLabel(label), null);
});

test("chat opener labels tolerate localized variants, glyphs, and shortcut hints", () => {
  for (const label of [
    "chat", "Chat with everyone", "Open chat", "Show chat", "In-call messages", "Messages",
    "Чат", "Чат з усіма", "Чат з усіма учасниками", "Чат для всіх", "Відкрити чат",
    "Повідомлення", "Повідомлення під час дзвінка", "Чат со всеми", "Чат со всеми участниками",
    "Чат для всех", "Открыть чат", "Сообщения", "Сообщения в чате",
    "chat_bubbleЧат з усіма", "Chat with everyone (Ctrl + Alt + C)",
    "forum  Відкрити   чат comment", "chatOpen chat", "chat Chat with everyone chat",
  ]) assert.equal(handControls.chatControlKindFromLabel(label), "open", label);
  // Settings/history labels are not openers even though they contain a chat word.
  for (const label of ["Captions", "Субтитри", "Close chat", "Закрити чат", "Закрыть чат",
    "Raise hand", "Підняти руку", "Chat history settings", "Chat settings", "chat_bubbleClose chat",
  ]) assert.equal(handControls.chatControlKindFromLabel(label), null, label);
});

test("chat normalization preserves semantic chat words and removes only edge glyphs", () => {
  assert.equal(typeof handControls.normalizeChatControlLabel, "function");
  for (const [label, expected] of [
    ["  Chat   with everyone (Ctrl + Alt + C)  ", "Chat with everyone"],
    ["chat_bubbleЧат з усіма", "Чат з усіма"],
    ["forum Відкрити чат comment", "Відкрити чат"],
    ["chatOpen chat", "Open chat"], ["Close chat", "Close chat"], [null, ""],
  ]) assert.equal(handControls.normalizeChatControlLabel(label), expected);
});

test("chat composers recognize explicit localized message labels", () => {
  assert.equal(typeof handControls.isChatComposerLabel, "function");
  for (const label of ["Send a message to everyone", "Send a message", "Надіслати повідомлення всім",
    "Надіслати повідомлення", "Отправить сообщение всем", "Отправить сообщение", "Повідомлення", "Сообщение",
  ]) assert.equal(handControls.isChatComposerLabel(label), true, label);
  for (const label of ["Captions", "Chat history settings", "Meeting notes", "Close chat"])
    assert.equal(handControls.isChatComposerLabel(label), false, label);
});

test("chat shortcuts select macOS and Windows/Linux modifier keys", () => {
  assert.equal(typeof handControls.meetChatShortcut, "function");
  assert.equal(handControls.meetChatShortcut("darwin"), "Meta+Control+c");
  for (const platform of ["linux", "win32"]) assert.equal(handControls.meetChatShortcut(platform), "Control+Alt+c");
});

test("chat diagnostic labels use only bounded, distinct control attributes", () => {
  assert.equal(typeof handControls.sanitizeChatDiagnosticLabels, "function");
  const labels = handControls.sanitizeChatDiagnosticLabels([
    { ariaLabel: "  Open\n chat\u0000 ", tooltip: "ignored" },
    { ariaLabel: "Open chat" }, { tooltip: "More options", title: "ignored" },
    { title: "x".repeat(60) }, { text: "PRIVATE CHAT OR CAPTION CONTENT" },
    ...Array.from({ length: 50 }, (_, index) => ({ ariaLabel: `Button ${index}` })),
  ]);
  assert.equal(labels.length, 40);
  assert.deepEqual(labels.slice(0, 3), ["Open chat", "More options", "x".repeat(40)]);
  assert.equal(labels.some(label => /PRIVATE|ignored|[\n\u0000]/u.test(label)), false);
});

test("chat splitting preserves content and prefers sentences then words", () => {
  assert.equal(typeof handControls.splitChatMessage, "function");
  assert.deepEqual(handControls.splitChatMessage("First sentence. Second sentence. Third.", 30), ["First sentence.", "Second sentence. Third."]);
  assert.deepEqual(handControls.splitChatMessage("one two three four", 9), ["one two", "three", "four"]);
  assert.deepEqual(handControls.splitChatMessage("abcdefghij", 4), ["abcd", "efgh", "ij"]);
  assert.deepEqual(handControls.splitChatMessage("abcd.", 4), ["abcd", "."]);
  assert.deepEqual(handControls.splitChatMessage("  "), []);
});

function chatPage({ disabled = false, closed = false, enterFails = false, unlabelled = false, notice = "", onFill, onPost } = {}) {
  let opened = false;
  let draft = "";
  const sent = [];
  const input = {
    isVisible: async () => opened, evaluate: async () => ({ tagName: "TEXTAREA", labels: [unlabelled ? "" : "Надіслати повідомлення"], panelHeadings: ["Чат під час зустрічі"] }),
    isEnabled: async () => !disabled, isEditable: async () => !disabled,
    fill: async text => { draft = text; await onFill?.(); await new Promise(resolve => setImmediate(resolve)); },
    press: async () => { if (enterFails) throw new Error("disconnected"); sent.push(draft); await onPost?.(); },
  };
  const opener = { isVisible: async () => true, evaluate: async () => ({ tagName: "BUTTON", labels: ["Чат з усіма (Ctrl + Alt + c)"] }), isEnabled: async () => true,
    getAttribute: async () => String(opened), click: async () => { opened = !opened; } };
  const list = values => ({ count: async () => values.length, nth: i => values[i], filter: () => ({ locator: () => list(unlabelled && opened ? [input] : []) }) });
  return { sent, isClosed: () => closed, getByText: regex => list(regex.test(notice) ? [{}] : []), waitForTimeout: async () => {},
    locator: selector => list(selector.startsWith("button") ? [opener] : selector.startsWith('textarea') ? [input] : []),
  };
}

test("chat sends serialize, split, and keep the existing panel open, including fallback editor", async () => {
  for (const unlabelled of [false, true]) {
    const transport = new handControls.BrowserMeetTransport({ profileDir: "." });
    transport.page = chatPage({ unlabelled });
    assert.deepEqual(await Promise.all([transport.sendChatMessage("x".repeat(501)), transport.sendChatMessage("second")]), [true, true]);
    assert.deepEqual(transport.page.sent, ["x".repeat(500), "x", "second"]);
  }
});

test("ordinary meeting text cannot disable an editable chat composer", async () => {
  const transport = new handControls.BrowserMeetTransport({ profileDir: ".", logger: { warn() {} } });
  transport.page = chatPage({ notice: "Can someone explain why chat was disabled yesterday?" });
  assert.equal(await transport.sendChatMessage("hello"), true);
  assert.equal(await transport.sendChatMessage("retry"), true);
  assert.deepEqual(transport.page.sent, ["hello", "retry"]);
  assert.equal(transport.chatDisabled, false);
});

test("chat rechecks host restrictions and logs each availability transition once", async () => {
  const logs = [];
  const transport = new handControls.BrowserMeetTransport({ profileDir: ".", logger: { warn: text => logs.push(text), info: text => logs.push(text) } });
  transport.page = chatPage({ disabled: true });
  assert.equal(await transport.sendChatMessage("blocked"), false);
  assert.equal(await transport.sendChatMessage("still blocked"), false);
  transport.page = chatPage();
  assert.equal(await transport.sendChatMessage("enabled again"), true);
  assert.equal(await transport.sendChatMessage("still enabled"), true);
  transport.page = chatPage({ disabled: true });
  assert.equal(await transport.sendChatMessage("blocked again"), false);
  assert.equal(logs.filter(line => !line.startsWith("[meet] chat diagnostics:")).length, 3);
});

test("aborted chat is dropped on dequeue and uncancelled mirror still posts", async () => {
  const transport = new handControls.BrowserMeetTransport({ profileDir: "." });
  transport.page = chatPage();
  let unblock;
  transport.chatQueue = new Promise(resolve => { unblock = resolve; });
  const controller = new AbortController();
  const stopped = transport.sendChatMessage("cancel this", { signal: controller.signal });
  const mirror = transport.sendChatMessage("Atlas: Already said …");
  controller.abort(); unblock();
  assert.equal(await stopped, false);
  assert.equal(await mirror, true);
  assert.deepEqual(transport.page.sent, ["Atlas: Already said …"]);
});

for (const abortAt of ["fill", "first post"]) test(`chat cancellation at ${abortAt} drops unsent chunks`, async () => {
  const controller = new AbortController();
  const transport = new handControls.BrowserMeetTransport({ profileDir: "." });
  transport.page = chatPage({
    onFill: abortAt === "fill" ? () => controller.abort() : undefined,
    onPost: abortAt === "first post" ? () => controller.abort() : undefined,
  });
  assert.equal(await transport.sendChatMessage("x".repeat(1001), { signal: controller.signal }), false);
  assert.deepEqual(transport.page.sent, abortAt === "fill" ? [] : ["x".repeat(500)]);
});

test("closing transport invalidates queued tool and mirror messages before leaving", async () => {
  const transport = new handControls.BrowserMeetTransport({ profileDir: "." });
  const page = transport.page = chatPage();
  let unblock, finishLowering;
  transport.chatQueue = new Promise(resolve => { unblock = resolve; });
  transport.lowerHand = () => new Promise(resolve => { finishLowering = resolve; });
  const tool = transport.sendChatMessage("tool");
  const mirror = transport.sendChatMessage("mirror");
  const closing = transport.close();
  unblock();
  try {
    assert.deepEqual(await Promise.all([tool, mirror]), [false, false]);
    assert.deepEqual(page.sent, []);
  } finally { finishLowering(); await closing; }
});

test("host-disabled chat logs once; ordinary send failures return false and recover", async () => {
  const logs = [];
  const transport = new handControls.BrowserMeetTransport({ profileDir: ".", logger: { warn: text => logs.push(text) } });
  transport.page = chatPage({ disabled: true });
  assert.equal(await transport.sendChatMessage("hello"), false);
  assert.equal(await transport.sendChatMessage("again"), false);
  assert.equal(logs.filter(line => line.includes("chat disabled by host:")).length, 1);
  assert.match(logs[0], /Allow participants to send messages/);
  const retry = new handControls.BrowserMeetTransport({ profileDir: ".", logger: { warn: text => logs.push(text) } });
  retry.page = chatPage({ enterFails: true });
  assert.equal(await retry.sendChatMessage("hello"), false);
  retry.page = chatPage(); assert.equal(await retry.sendChatMessage("retry"), true);
  retry.page = chatPage({ closed: true }); assert.equal(await retry.sendChatMessage("closed"), false);
});

test("missing composer in an already open panel does not toggle the user's panel closed", async () => {
  let clicks = 0;
  const opener = { isVisible: async () => true, evaluate: async () => ({ tagName: "BUTTON", labels: ["Chat with everyone"] }), isEnabled: async () => true,
    getAttribute: async name => name === "aria-expanded" ? "true" : null, click: async () => { clicks += 1; } };
  const empty = { count: async () => 0, filter: () => ({ locator: () => empty }) };
  const transport = new handControls.BrowserMeetTransport({ profileDir: ".", logger: { warn() {} } });
  transport.page = { isClosed: () => false, waitForTimeout: async () => {},
    locator: selector => selector.startsWith("button") ? { count: async () => 1, nth: () => opener } : empty,
    getByText: () => ({ count: async () => 1 }),
  };
  assert.equal(await transport.sendChatMessage("hello"), false);
  assert.equal(clicks, 0);
  assert.equal(transport.chatDisabled, true);
});

test("Meet playback reports whether audio was delivered to the page", async () => {
  const transport = new handControls.BrowserMeetTransport({ profileDir: "." });
  assert.equal(await transport.playAudio(Buffer.alloc(4)), false);
  transport.page = { isClosed: () => true };
  assert.equal(await transport.playAudio(Buffer.alloc(4)), false);
  transport.page = { isClosed: () => false, evaluate: async () => {} };
  assert.equal(await transport.playAudio(Buffer.alloc(4)), true);
});

test("hand labels accept localized controls and shortcut suffixes", () => {
  assert.equal(typeof handControls.handControlStateFromLabel, "function");
  for (const label of ["Raise hand", "Підняти руку", "Поднять руку"]) assert.equal(handControls.handControlStateFromLabel(`${label} (ctrl + ⌘ + h)`), "raise");
  for (const label of ["Lower hand", "Опустити руку", "Опустить руку"]) assert.equal(handControls.handControlStateFromLabel(label), "lower");
  for (const label of ["Raise hands", "Lower hands", "Settings", "Do not raise hand"]) assert.equal(handControls.handControlStateFromLabel(label), null);
});

test("Meet hand controls serialize idempotent toggles and use shortcut fallback", async () => {
  const presses = [];
  const transport = new BrowserMeetTransport({ profileDir: ".", logger: { warn() {} } });
  transport.page = { isClosed: () => false, locator: () => ({ count: async () => 0 }), keyboard: { press: async (keys) => presses.push(keys) } };
  await Promise.all([transport.raiseHand(), transport.raiseHand(), transport.lowerHand(), transport.lowerHand()]);
  assert.deepEqual(presses, ["Control+Meta+h", "Control+Meta+h"]);
  assert.equal(transport.handRaised, false);
});

test("Meet hand state follows localized button and failures never escape", async () => {
  const warnings = [];
  const transport = new BrowserMeetTransport({ profileDir: ".", logger: { warn: (text) => warnings.push(text) } });
  let raised = false;
  let clicks = 0;
  const button = {
    isVisible: async () => true,
    evaluate: async () => [raised ? "Опустити руку" : "Підняти руку"],
    click: async () => { clicks += 1; raised = !raised; },
  };
  transport.page = { isClosed: () => false, locator: () => ({ count: async () => 1, nth: () => button }) };
  await transport.raiseHand(); await transport.raiseHand(); await transport.lowerHand();
  assert.equal(clicks, 2); assert.equal(raised, false);
  button.evaluate = async () => { throw new Error("page unavailable"); };
  await assert.doesNotReject(transport.raiseHand());
  assert.match(warnings[0], /^\[meet\] raise hand failed: page unavailable/);
});
import {
  AUDIO_BRIDGE_SCRIPT,
  AUDIO_SAMPLE_RATE,
  BrowserMeetTransport,
  CAPTION_SETTLE_MS,
  CAPTION_SENT_DEDUPE_WINDOW_MS,
  HOST_ADMISSION_TIMEOUT_MS,
  MEET_BROWSER_ARGS,
  captionCandidateOnSpeakerChange,
  captionHealthFromSnapshot,
  captionControlStateFromSnapshot,
  captionKeyWasRecentlySent,
  captionMatchesExpectedSpeech,
  isCaptionSpeechText,
  isKnownMeetChromeCaption,
  meetingPopulationFromSnapshot,
  meetingJoinStateFromSnapshot,
  mergeIncrementalCaption,
  nextMeetingPresence,
} from "../src/browser-meet-transport.mjs";
import { GrokVoiceRuntime } from "../src/grok-voice-runtime.mjs";

test("local Meet transport uses the same 48 kHz PCM rate as Grok", () => {
  assert.equal(AUDIO_SAMPLE_RATE, 48_000);
  assert.doesNotThrow(() => new Function(AUDIO_BRIDGE_SCRIPT));
});

test("local Meet transport keeps a dedicated persistent browser profile", () => {
  const transport = new BrowserMeetTransport({
    meetingUrl: "https://meet.google.com/abc-defg-hij",
    displayName: "Grok Bot",
    profileDir: "./data/browser-profile",
  });
  assert.equal(transport.displayName, "Grok Bot");
  assert.equal(transport.profileDir, path.resolve("./data/browser-profile"));
});

test("Meet join detection recognizes an existing call from stable control tokens", () => {
  assert.equal(
    meetingJoinStateFromSnapshot({
      bodyText: "Відомості про зустріч Учасники: 2",
      controlTokens: ["mic_off", "videocam_off", "call_end"],
    }),
    "in-call",
  );
});

test("Meet join detection recognizes host-admission waiting in supported languages", () => {
  const waitingMessages = [
    "Wait for the host to let you into the call",
    "Зачекайте, доки організатор зустрічі дозволить вам приєднатися до дзвінка",
    "Подождите, пока организатор встречи разрешит вам присоединиться к звонку",
  ];

  for (const bodyText of waitingMessages) {
    assert.equal(
      meetingJoinStateFromSnapshot({ bodyText }),
      "waiting-admission",
      bodyText,
    );
  }
  assert.equal(HOST_ADMISSION_TIMEOUT_MS, 3 * 60_000);
});

test("bot capture does not use Chrome mute-audio, which zeros WebRTC samples", () => {
  assert.equal(MEET_BROWSER_ARGS.includes("--mute-audio"), false);
});

test("bot media elements are locally silenced to prevent same-machine feedback", async () => {
  const source = await readFile(new URL("../src/browser-meet-transport.mjs", import.meta.url), "utf8");
  assert.match(source, /__meetingAgentSilencesLocalPlayback/);
  assert.match(source, /element\.muted = true/);
  assert.match(source, /element\.volume = 0/);
});

test("remote WebRTC tracks are mixed into the realtime PCM input bridge", async () => {
  const source = await readFile(new URL("../src/browser-meet-transport.mjs", import.meta.url), "utf8");
  assert.match(source, /const stream = new MediaStream\(\[track\]\)/);
  assert.match(source, /decoder\.srcObject = stream/);
  assert.match(source, /createMediaStreamSource\(stream\)/);
  assert.match(source, /__meetingAgentAudioIn/);
  // Exact 100 ms framing and nonzero PCM are exercised by meet-audio.test.mjs.
});

test("meeting population detection recognizes only-participant and ended states", () => {
  assert.deepEqual(
    meetingPopulationFromSnapshot({ bodyText: "You're the only one here" }),
    { ended: false, alone: true, participantCount: null },
  );
  assert.deepEqual(
    meetingPopulationFromSnapshot({ ariaLabels: ["People (3)"] }),
    { ended: false, alone: false, participantCount: 3 },
  );
  assert.equal(meetingPopulationFromSnapshot({ bodyText: "Meeting has ended" }).ended, true);
});

test("alone timeout starts only after another participant was observed", () => {
  const timeoutMs = 5 * 60_000;
  const initialAlone = nextMeetingPresence(
    {},
    { alone: true },
    { now: 1_000, timeoutMs },
  );
  assert.equal(initialAlone.shouldLeave, false);
  assert.equal(initialAlone.aloneSince, null);

  const occupied = nextMeetingPresence(
    initialAlone,
    { participantCount: 2 },
    { now: 2_000, timeoutMs },
  );
  const alone = nextMeetingPresence(
    occupied,
    { alone: true, participantCount: 2 },
    { now: 3_000, timeoutMs },
  );
  assert.equal(alone.shouldLeave, false);
  assert.equal(alone.aloneSince, 3_000);
  assert.equal(
    nextMeetingPresence(alone, { alone: true }, { now: 302_999, timeoutMs }).shouldLeave,
    false,
  );
  assert.equal(
    nextMeetingPresence(alone, { alone: true }, { now: 303_000, timeoutMs }).shouldLeave,
    true,
  );
});

test("caption capture records ambient speech instead of requiring the wake name", async () => {
  const source = await readFile(new URL("../src/browser-meet-transport.mjs", import.meta.url), "utf8");
  assert.match(source, /speaker: candidate\.speaker/);
  assert.doesNotMatch(source, /SuppressCaptionsUntil/);
  assert.match(source, /isAgentCaption/);
  assert.match(source, /wakeBuffer/);
  assert.match(source, /mergeIncremental/);
});

test("caption controls are recognized in English, Ukrainian, and Russian", () => {
  const controls = [
    [{ ariaLabel: "Turn on captions" }, "off"],
    [{ ariaLabel: "Turn off captions" }, "on"],
    [{ ariaLabel: "Увімкнути субтитри" }, "off"],
    [{ ariaLabel: "Вимкнути субтитри" }, "on"],
    [{ ariaLabel: "Включить субтитры" }, "off"],
    [{ ariaLabel: "Отключить субтитры" }, "on"],
    [{ text: "closed_caption_off" }, "off"],
    [{ text: "closed_caption" }, "on"],
  ];

  for (const [snapshot, expected] of controls) {
    assert.equal(captionControlStateFromSnapshot(snapshot), expected, JSON.stringify(snapshot));
  }
  assert.equal(captionControlStateFromSnapshot({ ariaLabel: "Settings", text: "settings" }), null);
});

test("caption extraction rejects Meet toolbar glyphs but accepts multilingual speech", () => {
  for (const token of ["mic_off", "settings", "keyboard_arrow_down", "closed_caption", "more_vert"]) {
    assert.equal(isCaptionSpeechText(token), false, token);
  }
  for (const speech of [
    "John, can you hear me?",
    "Джоне, ти мене чуєш?",
    "Джон, ты меня слышишь?",
  ]) {
    assert.equal(isCaptionSpeechText(speech), true, speech);
  }
});

test("caption diagnostics distinguish disabled captions, missing audio, and extraction failure", () => {
  assert.equal(captionHealthFromSnapshot({ captionState: "unknown" }).code, "missing-captions");
  assert.equal(captionHealthFromSnapshot({ captionState: "on", audioFrames: 0 }).code, "missing-audio");
  assert.equal(
    captionHealthFromSnapshot({
      captionState: "on",
      audioFrames: 12,
      audibleFrames: 4,
      observedTextNodes: 8,
      emittedCaptions: 0,
    }).code,
    "failed-extraction",
  );
  assert.equal(
    captionHealthFromSnapshot({ captionState: "on", audioFrames: 12, audibleFrames: 4, emittedCaptions: 1 }).code,
    "healthy",
  );
});

test("caption settling flushes a pending candidate before a different speaker arrives", () => {
  const pending = {
    key: "Ben Basche\u0000John, can you hear me?",
    speaker: "Ben Basche",
    text: "John, can you hear me?",
  };
  assert.equal(captionCandidateOnSpeakerChange(pending, "Willie Cilliers"), pending);
  assert.equal(captionCandidateOnSpeakerChange(pending, "Ben Basche"), null);
  assert.equal(captionCandidateOnSpeakerChange(null, "Willie Cilliers"), null);
});

test("caption bridge applies speaker-transition flushing to ambient speech as well as wake turns", () => {
  assert.match(AUDIO_BRIDGE_SCRIPT, /candidateOnSpeakerChange\(lastCandidate, effectiveSpeaker\)/);
  assert.match(AUDIO_BRIDGE_SCRIPT, /emitCandidate\(previousSpeakerCandidate\)/);
});

test("browser exact-caption suppression expires instead of hiding later repetition forever", () => {
  const key = "Willie\u0000Can you hear me?";
  assert.equal(CAPTION_SENT_DEDUPE_WINDOW_MS, 8_000);
  assert.equal(captionKeyWasRecentlySent(key, key, 1_000, 9_000), true);
  assert.equal(captionKeyWasRecentlySent(key, key, 1_000, 9_001), false);
  assert.equal(captionKeyWasRecentlySent(key, "Ben\u0000Can you hear me?", 1_000, 2_000), false);
  assert.match(AUDIO_BRIDGE_SCRIPT, /keyWasRecentlySent\(key, lastSent, lastSentAt, now/);
});

test("speaker-transition settling preserves rapid A to B to A order and same-speaker revision", () => {
  const events = [
    { speaker: "Ben", text: "John, can you" },
    { speaker: "Ben", text: "John, can you hear me?" },
    { speaker: "Willie", text: "I can hear you." },
    { speaker: "Ben", text: "Great, thank you." },
  ];
  const emitted = [];
  let pending = null;
  for (const event of events) {
    const flush = captionCandidateOnSpeakerChange(pending, event.speaker);
    if (flush) emitted.push(flush);
    pending = { key: `${event.speaker}\u0000${event.text}`, ...event };
  }
  if (pending) emitted.push(pending);
  assert.deepEqual(emitted.map(({ speaker, text }) => ({ speaker, text })), [
    { speaker: "Ben", text: "John, can you hear me?" },
    { speaker: "Willie", text: "I can hear you." },
    { speaker: "Ben", text: "Great, thank you." },
  ]);
});

test("incremental Meet hypotheses replace punctuation revisions instead of duplicating them", () => {
  const fragments = [
    "Okay, we're waiting for Village John.",
    "Okay, we're waiting for Village John get.",
    "Okay, we're waiting for Village John. Get ready with.",
    "Okay, we're waiting for Village John. Get ready with all the.",
    "Okay, we're waiting for Village John. Get ready with all the cont.",
    "Okay, we're waiting for Village John. Get ready with all the context.",
    "Okay, we're waiting for Village John. Get ready with all the context on activ.",
    "activities.",
    "activities plug-in.",
    "activities plug-in as.",
    "activities plug-in as we do.",
  ];
  let whole = fragments[0];
  for (let index = 1; index < fragments.length; index += 1) {
    whole = mergeIncrementalCaption(whole, fragments[index - 1], fragments[index]);
  }
  assert.equal(
    whole,
    "Okay, we're waiting for Village John. Get ready with all the context on activities plug-in as we do.",
  );
});

test("incremental wake-name questions settle on the final hypothesis", () => {
  const fragments = [
    "John.",
    "John do?",
    "John, do you have?",
    "John, do you have the?",
    "John, do you have the cont?",
    "John, do you have the context?",
  ];
  let whole = fragments[0];
  for (let index = 1; index < fragments.length; index += 1) {
    whole = mergeIncrementalCaption(whole, fragments[index - 1], fragments[index]);
  }
  assert.equal(whole, "John, do you have the context?");
});

test("a corrected whole hypothesis replaces the stale assembled caption", () => {
  assert.equal(
    mergeIncrementalCaption(
      "Okay, we're waiting for Village John. Get ready with all the context on activities plug-in as we do.",
      "activities plug-in as we do.",
      "Okay, we're waiting for Village John. Get ready with all the contacts on activities. Plug-in is.",
    ),
    "Okay, we're waiting for Village John. Get ready with all the contacts on activities. Plug-in is.",
  );
});

test("caption merging appends unrelated blocks and ignores shorter interim regressions", () => {
  assert.equal(
    mergeIncrementalCaption(
      "John, review the pricing.",
      "John, review the pricing.",
      "Willie described the checkout.",
    ),
    "John, review the pricing. Willie described the checkout.",
  );
  assert.equal(
    mergeIncrementalCaption(
      "John, do you have the context?",
      "John, do you have the context?",
      "John, do",
    ),
    "John, do you have the context?",
  );
  assert.equal(CAPTION_SETTLE_MS, 1_600);
});

test("captions matching John's recent spoken output are recognized as self-speech", () => {
  const expected = "Hi Willie, I'm John, an AI participant supporting Ben. I'm listening and keeping a transcript, so just say John whenever you'd like my input.";
  assert.equal(
    captionMatchesExpectedSpeech(
      "I'm listening and keeping a transcript, so just say John whenever you'd like my input.",
      expected,
    ),
    true,
  );
  assert.equal(
    captionMatchesExpectedSpeech(
      "Willie explained that the WordPress token field is still blocking the embed.",
      expected,
    ),
    false,
  );
});

test("caption bridge filters known Meet chrome without suppressing participant speech", () => {
  assert.match(AUDIO_BRIDGE_SCRIPT, /Summarize captions/);
  assert.match(AUDIO_BRIDGE_SCRIPT, /matchesAgentSpeech/);
  assert.equal(
    isKnownMeetChromeCaption("radio_button_checked", "This meeting is being recorded"),
    true,
  );
  assert.equal(
    isKnownMeetChromeCaption("Ben Basche", "This meeting is being recorded"),
    false,
  );
  assert.equal(
    isKnownMeetChromeCaption("radio_button_checked", "Willie explained the plugin workflow"),
    false,
  );
  assert.doesNotMatch(AUDIO_BRIDGE_SCRIPT, /Willie explained/);
});

test("Grok input is safely ignored until the realtime socket is open", () => {
  const runtime = new GrokVoiceRuntime({
    apiKey: "test",
    instructions: "test",
    agentName: "Grok Bot",
    mode: "passive",
  });
  assert.doesNotThrow(() => runtime.appendAudio(Buffer.alloc(9_600)));
});
