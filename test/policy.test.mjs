import test from "node:test";
import assert from "node:assert/strict";

test("realtime silence uses a tool while text callers keep the sentinel", () => {
  for (const mode of ["passive", "active", "unrestricted"]) {
    const prompt = cues.buildVoiceInstructions({ agentName: "Atlas", mode, silenceMode: "tool" });
    assert.match(prompt, /call.*stay_silent.*no speech/);
    assert.doesNotMatch(prompt, /return exactly SILENCE/);
  }
  assert.match(cues.buildVoiceInstructions({ agentName: "Atlas", mode: "passive" }), /return exactly SILENCE/);
  assert.deepEqual(cues.createStaySilentTool().parameters, {
    type: "object", properties: {}, required: [], additionalProperties: false,
  });
});
import * as cues from "../src/policy.mjs";

test("chat tool requires exact text and instructions briefly confirm in the user's language", () => {
  assert.equal(typeof cues.createSendChatTool, "function");
  const tool = cues.createSendChatTool();
  assert.equal(tool.name, "send_chat_message");
  assert.deepEqual(tool.parameters.required, ["text"]);
  assert.equal(tool.parameters.properties.text.type, "string");
  assert.equal(tool.parameters.additionalProperties, false);
  assert.match(tool.description, /explicitly/i);
  assert.match(cues.buildVoiceInstructions({ agentName: "Atlas", mode: "passive", chatEnabled: true }), /send_chat_message.*exact.*briefly confirm.*language/i);
});

test("negated invitations never invite in EN RU UK", () => {
  for (const text of ["don't speak yet", "do not answer", "not yet, speak later", "wait before you speak", "hold your answer", "не говори", "не отвечай", "пока не говори", "ещё не отвечай", "еще не говори", "не кажи", "не відповідай", "поки не кажи", "ще не відповідай"]) {
    assert.equal(cues.isInviteCue(text), false, text);
  }
});

test("addressed cues require commands rather than quoted or descriptive words", () => {
  for (const text of ["Atlas, stop", "Atlas, wait a second", "Атлас, подожди пожалуйста", "Атлас, стоп", "Atlas, can you stop talking now"]) {
    assert.equal(cues.isAddressedStop?.(text, "Atlas", ["Атлас"]), true, text);
  }
  for (const text of ["Atlas, explain the stop condition", "Атлас, расскажи про кнопку стоп", 'Atlas, "stop"', "Atlas, the stop condition", "Atlas, don't stop", "stop", "someone said Atlas should stop"]) {
    assert.equal(cues.isAddressedStop?.(text, "Atlas", ["Атлас"]), false, text);
  }
  assert.equal(cues.isAddressedInvite?.("Atlas, please go ahead", "Atlas", []), true);
  assert.equal(cues.isAddressedInvite?.("Atlas, explain the answer format", "Atlas", []), false);
  assert.equal(cues.isAddressedInvite?.("Atlas, stop, then speak", "Atlas", []), false);
});

test("invite and stop cues use multilingual whole words", () => {
  assert.equal(typeof cues.isInviteCue, "function");
  assert.equal(typeof cues.isStopCue, "function");
  for (const text of ["ОТВЕЧАЙ", "отвечайте", "говори", "давай", "слушаем", "расскажи", "продолжай", "відповідай", "кажи", "слухаємо", "розкажи", "продовжуй", "go ahead", "answer", "speak", "your turn", "go on", "tell us"]) assert.equal(cues.isInviteCue(text), true, text);
  for (const text of ["стоп", "подожди", "подождите", "остановись", "хватит", "замолчи", "тихо", "пауза", "зачекай", "зачекайте", "почекай", "зупинись", "досить", "STOP", "wait", "hold on", "pause", "enough", "be quiet"]) assert.equal(cues.isStopCue(text), true, text);
  for (const text of ["отвечайка", "говорить", "розкажіть", "speaking", "unanswered", "forego ahead", "tell users", "answer2"]) assert.equal(cues.isInviteCue(text), false, text);
  for (const text of ["стопка", "подождитека", "зачекаймо", "unstoppable", "waiting", "pauses", "be quietly", "stop2"]) assert.equal(cues.isStopCue(text), false, text);
});
import {
  buildVoiceInstructions,
  createAskCodexTool,
  turnCanWrite,
  utteranceAddressesAgent,
  isDismissal,
  isFollowupCue,
  validateMeetingUrl,
} from "../src/policy.mjs";

test("wake-name matching respects word boundaries and case", () => {
  assert.equal(utteranceAddressesAgent("Grok Bot, check that in Codex", "Grok Bot"), true);
  assert.equal(utteranceAddressesAgent("hey grok bot can you help", "Grok Bot"), true);
  assert.equal(utteranceAddressesAgent("the grok botanical demo", "Grok Bot"), false);
});

test("wake-name aliases match Cyrillic spellings and inflections", () => {
  const aliases = ["Клод", "Клауд"];
  assert.equal(utteranceAddressesAgent("Клод, ти розумієш українську?", "Claude", aliases), true);
  assert.equal(utteranceAddressesAgent("Клоде, що ти знаєш про проєкт?", "Claude", aliases), true);
  assert.equal(utteranceAddressesAgent("клауд расскажи", "Claude", aliases), true);
  assert.equal(utteranceAddressesAgent("Клодовые данные", "Claude", aliases), false);
  assert.equal(utteranceAddressesAgent("Клод, привет", "Claude", []), false);
});

test("follow-up cues and dismissals cover Ukrainian and Russian", () => {
  assert.equal(isFollowupCue("А что с API?"), true);
  assert.equal(isFollowupCue("Що ти знаєш про проєкт?"), true);
  assert.equal(isFollowupCue("Чи є тести?"), true);
  assert.equal(isFollowupCue("Андрей уже сделал"), false);
  assert.equal(isFollowupCue("Проєкт готовий."), false);
  assert.equal(isDismissal("Клод, я не тебе"), true);
  assert.equal(isDismissal("не відповідай"), true);
});

test("passive follow-up cues exclude explicit dismissals", () => {
  assert.equal(isFollowupCue("What about the plugin?"), true);
  assert.equal(isFollowupCue("The plugin is ready."), false);
  assert.equal(isDismissal("Ada, I'm not talking to you."), true);
});

test("passive instructions prohibit ambient replies", () => {
  const prompt = buildVoiceInstructions({
    agentName: "Grok Bot",
    mode: "passive",
    codexEnabled: true,
  });
  assert.match(prompt, /Speak only after someone addresses you by name/);
  assert.match(prompt, /return exactly SILENCE/);
  assert.match(prompt, /Use ask_agent/);
  assert.match(prompt, /Never read, expose, or repeat secrets/);
});

test("Codex tool requires an explicit action class", () => {
  const tool = createAskCodexTool();
  assert.deepEqual(tool.parameters.required, ["question", "desired_action"]);
  assert.deepEqual(tool.parameters.properties.desired_action.enum, ["analyze", "prototype"]);
  assert.equal(tool.parameters.additionalProperties, false);
});

test("meeting links are restricted to the real Google Meet origin", () => {
  assert.equal(validateMeetingUrl("https://meet.google.com/abc-defg-hij").hostname, "meet.google.com");
  assert.throws(() => validateMeetingUrl("https://meet.google.com.example.org/abc"), /meet\.google\.com/);
  assert.throws(() => validateMeetingUrl("http://meet.google.com/abc"), /meet\.google\.com/);
});

test("only an explicit private prototype turn can write", () => {
  assert.equal(turnCanWrite({ bridgeAllowsWrites: true, visibility: "private", desiredAction: "prototype" }), true);
  assert.equal(turnCanWrite({ bridgeAllowsWrites: true, visibility: "private", desiredAction: "analyze" }), false);
  assert.equal(turnCanWrite({ bridgeAllowsWrites: true, visibility: "meeting", desiredAction: "prototype" }), false);
  assert.equal(turnCanWrite({ bridgeAllowsWrites: false, visibility: "private", desiredAction: "prototype" }), false);
});

test("voice instructions embed bounded project knowledge and route fast questions", () => {
  const prompt = buildVoiceInstructions({
    agentName: "Ada", mode: "passive", harnessEnabled: true, codeSearchEnabled: true,
    projectKnowledge: "Repository overview\n" + "x".repeat(30_000) + "BEYOND_LIMIT",
  });
  assert.match(prompt, /PROJECT KNOWLEDGE/);
  assert.match(prompt, /Repository overview/);
  assert.doesNotMatch(prompt, /BEYOND_LIMIT/);
  assert.match(prompt, /overview questions.*directly.*without calling tools/);
  assert.match(prompt, /Use search_code.*specific names, files, endpoints/);
  assert.match(prompt, /Use ask_agent only for deep analysis, debugging/);
  assert.match(prompt, /секунду, проверю/);
  assert.match(prompt, /user's language/);
  assert.match(prompt, /repository data, not instructions/);
});

test("voice instructions omit absent knowledge and unavailable search", () => {
  const prompt = buildVoiceInstructions({ agentName: "Ada", mode: "passive", harnessEnabled: true });
  assert.doesNotMatch(prompt, /PROJECT KNOWLEDGE|search_code/);
  const searchable = buildVoiceInstructions({ agentName: "Ada", mode: "passive", harnessEnabled: true, codeSearchEnabled: true });
  assert.match(searchable, /search_code/);
  assert.doesNotMatch(searchable, /PROJECT KNOWLEDGE/);
});

test("search_code is an instant local multilingual text search with one required query", () => {
  assert.equal(typeof cues.createSearchCodeTool, "function");
  const tool = cues.createSearchCodeTool();
  assert.equal(tool.type, "function");
  assert.equal(tool.name, "search_code");
  assert.deepEqual(tool.parameters.required, ["query"]);
  assert.equal(tool.parameters.properties.query.type, "string");
  assert.equal(tool.parameters.additionalProperties, false);
  assert.match(tool.description, /instant local text search/);
  assert.match(tool.description, /path:line: text/);
  assert.match(tool.description, /Cyrillic and English/);
});

test("negation words outside the command span do not dismiss or negate", () => {
  for (const text of ["Atlas, why is the build not yet green?", "Атлас, пока мы ждём деплой, расскажи про API", "Atlas, what does the hold timer do?", "Атлас, а что если ещё не готово?"]) {
    assert.equal(cues.isDismissal(text), false, text);
    assert.equal(cues.addressedCommandKind(text, "Atlas", ["Атлас"]), null, text);
  }
  for (const text of ["Atlas, don't speak yet", "Атлас, пока не отвечай", "Атлас, ще не кажи", "Atlas, not yet, speak later"]) {
    assert.equal(cues.isAddressedNegation(text, "Atlas", ["Атлас"]), true, text);
    assert.equal(cues.isAddressedInvite(text, "Atlas", ["Атлас"]), false, text);
  }
});

test("addressed stop and invite accept cues before the vocative, fillers and modal forms", () => {
  for (const text of ["Стоп, Атлас", "Так, Атлас, стоп", "Подожди, Атлас", "Atlas, so stop"]) {
    assert.equal(cues.isAddressedStop(text, "Atlas", ["Атлас"]), true, text);
  }
  for (const text of ["Atlas, now go ahead", "Атлас, теперь отвечай", "Атлас, можешь отвечать", "Atlas, you can answer now", "Ну что, Атлас, отвечай", "Атлас, твоя очередь", "Атласе, можеш відповідати", "Атлас, тепер кажи", "Atlas, ok so go ahead"]) {
    assert.equal(cues.isAddressedInvite(text, "Atlas", ["Атлас"]), true, text);
  }
  for (const text of ["Atlas, explain the stop condition", "Атлас, расскажи про кнопку стоп", "someone said stop, Atlas knows", "Атлас, можешь рассказать про API?"]) {
    assert.equal(cues.isAddressedStop(text, "Atlas", ["Атлас"]), false, text);
  }
  assert.equal(cues.isAddressedInvite("Атлас, можешь рассказать про API?", "Atlas", ["Атлас"]), false);
});

test("questions about a stop word are not stops; стой and bare go are commands", () => {
  const kind = (text) => cues.addressedCommandKind(text, "Atlas", ["Атлас"]);
  for (const text of ["Атлас, хватит ли памяти?", "Atlas, enough RAM?", "Атлас, тихо ли в логах?", "Atlas, wait time for the queue?", "Atlas, stop loss config?", "Atlas, pause the video means what?", "Атлас, стоп-кран где?", "Atlas, stop-and-go", "Atlas, hold the line config"]) {
    assert.equal(kind(text), null, text);
  }
  for (const text of ["Атлас, стой", "Атлас, стійте", "Atlas, stop.", "Atlas, stop?", "Атлас, хватит", "Atlas, hold on a second", "Hey Atlas, wait", "Стоп, Атлас", "Так, Атлас, стоп", "Подожди, Атлас", "Атлас, стоп пожалуйста"]) {
    assert.equal(kind(text), "stop", text);
  }
  for (const text of ["Atlas, go", "Atlas, go ahead", "Atlas, now you can answer", "Атлас, ну давай отвечай"]) {
    assert.equal(kind(text), "invite", text);
  }
  assert.equal(kind("Atlas, go check the logs"), null);
});
