import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import * as meet from "../src/browser-meet-transport.mjs";

test("captured captions popup controls distinguish state from the opener", () => {
  for (const ariaLabel of ["Субтитри й переклад", "Captions & translation", "Captions and translation", "Субтитры и перевод"]) {
    const snapshot = { ariaLabel, ariaHaspopup: "dialog", ariaPressed: "false", text: "translate_cc" };
    assert.equal(meet.captionControlStateFromSnapshot(snapshot), "popup-opener");
    assert.equal(meet.captionControlStateFromSnapshot({ ...snapshot, ariaPressed: "true" }), "on");
  }
  assert.equal(meet.captionControlStateFromSnapshot({ ariaLabel: "Увімкнути субтитри", text: "closed_caption_offУвімкнути субтитри" }), "off");
  for (const ariaLabel of ["Вимкнути живі субтитри", "Turn off live captions", "Выключить субтитры"])
    assert.equal(meet.captionControlStateFromSnapshot({ ariaLabel }), "on");
  for (const ariaLabel of ["Увімкнути переклад мовлення", "Відкрити налаштування перекладу мовлення", "Відкрити налаштування субтитрів"])
    assert.equal(meet.captionControlStateFromSnapshot({ ariaLabel, ariaPressed: "true" }), null);
});

test("caption text filter rejects captured UI chrome and accepts speech", () => {
  for (const text of [
    "language: Англійська", "language: БЕТА-ВЕРСІЯ", "format_size: Розмір шрифту", "circle: Колір шрифту",
    "settings: Відкрити налаштування субтитрів", "Керування зустріччю: Камеру вимкнено. Мікрофон увімкнено.",
    'Керування зустріччю: Відкрито панель "Чат під час зустрічі"', "keep: Закріпити повідомлення",
    "Почати чат з усіма: Камеру вимкнено. Мікрофон увімкнено.",
    'Почати чат з усіма: Відкрито панель "Повідомлення від організатора"', "Почати чат з усіма: Надішліть повідомлення",
    "computer_arrow_up: Показати екран", "mood: Надіслати реакцію", "translate_cc: Субтитри й переклад",
    "back_hand: Підняти руку (ctrl + ⌘ + h)", "apps: Інструменти для проведення зустрічей",
    "Інструменти для проведення зустрічей: Щоб відкрити панель, натисніть стрілку вниз…",
    "closed_caption_off: Увімкнути субтитри", "translate_spark: Перекладати мовлення",
    "Перейти вниз", "Jump to bottom", "Прокрутить вниз", "arrow_downwardПерейти вниз",
    "Камеру вимкнено. Мікрофон увімкнено.", 'Відкрито панель "Чат під час зустрічі"', "Надішліть повідомлення",
  ]) assert.equal(meet.isCaptionSpeechText(text), false, text);
  for (const text of ["Вадим Шевченко: I hear me Atlas, I hear me. Are you hear me Atlas?", "Атлас, ти мене чуєш?", "Атлас, ты меня слышишь?", "Let's discuss the caption settings."])
    assert.equal(meet.isCaptionSpeechText(text), true, text);
});

test("host-only chat headings are recognized in all supported languages", () => {
  assert.equal(typeof meet.isHostOnlyChatHeading, "function");
  for (const heading of ["Повідомлення від організатора", "Messages from the host", "Сообщения от организатора"])
    assert.equal(meet.isHostOnlyChatHeading(heading), true);
  for (const heading of ["Чат під час зустрічі", "Allow participants to send messages", "Субтитри"])
    assert.equal(meet.isHostOnlyChatHeading(heading), false);
});

function captionPage({ on = false, legacy = false, keyboardOnly = false, failure = false, popupOnlyState = false, inCall = true, region = false } = {}) {
  let expanded = false;
  let bodyFocused = false;
  const calls = [];
  const control = (attributes, visible, click) => ({
    evaluate: async callback => callback({ getAttribute: name => attributes()[name] ?? null, textContent: "" }),
    getAttribute: async name => attributes()[name] ?? null,
    isVisible: async () => visible(), click: async () => { await click(); },
  });
  const toolbar = control(() => legacy ? { "aria-label": on ? "Turn off captions" : "Turn on captions" } : {
    "aria-label": "Субтитри й переклад", "aria-haspopup": "dialog", "aria-expanded": String(expanded), "aria-pressed": String(on && !popupOnlyState),
  }, () => !keyboardOnly || on, () => { calls.push("toolbar"); if (legacy) on = !failure; else expanded = true; });
  const toggle = control(() => ({ "aria-label": on ? "Вимкнути живі субтитри" : "Увімкнути субтитри", jsname: "RrG0hf" }),
    () => expanded && !legacy, () => { calls.push("captions"); on = !failure; });
  const translation = control(() => ({ "aria-label": "Увімкнути переклад мовлення" }), () => expanded,
    () => { throw new Error("Must not click translation"); });
  const list = items => ({ count: async () => items.length, nth: index => items[index] });
  return {
    setInCall(value) { inCall = value; },
    setFailure(value) { failure = value; },
    setOn(value) { on = value; },
    getByRole: (role, { name }) => list(name.test(role === "button" ? "Завершити дзвінок" : "Субтитри")
      ? [{ isVisible: async () => role === "button" ? inCall : region && on }] : []),
    calls, locator: selector => list(selector.startsWith('[role="dialog"]') ? [translation, toggle] : [translation, toolbar, toggle]),
    waitForTimeout: async () => {},
    evaluate: async callback => {
      const body = { getAttribute: () => null, setAttribute() {}, removeAttribute() {}, focus() { document.activeElement = body; bodyFocused = true; } };
      const document = { body, activeElement: { blur() { calls.push("blur-composer"); } } };
      return vm.runInNewContext(`(${callback.toString()})()`, { document });
    },
    keyboard: { press: async key => {
      calls.push(key);
      if (key === "Escape") expanded = false;
      if (key === "c") { assert.equal(bodyFocused, true); on = !failure; }
    } },
  };
}

test("captions enable via popup, legacy toggle, or body-focused keyboard fallback", async () => {
  for (const [options, calls] of [
    [{}, ["toolbar", "captions", "Escape"]],
    [{ on: true }, []],
    [{ legacy: true }, ["toolbar"]],
    [{ keyboardOnly: true }, ["blur-composer", "c", "Escape"]],
    [{ popupOnlyState: true }, ["toolbar", "captions", "Escape"]],
  ]) {
    const page = captionPage(options);
    const logs = [];
    assert.equal(await meet.ensureMeetCaptions(page, { info: line => logs.push(line) }), "on");
    assert.deepEqual(page.calls, calls);
    assert.deepEqual(logs, ["[meet][captions] enabled"]);
  }
});

test("caption enablement does nothing in the lobby and accepts a visible caption region", async () => {
  const lobby = captionPage({ inCall: false });
  assert.equal(await meet.ensureMeetCaptions(lobby, {}), "unknown");
  assert.deepEqual(lobby.calls, []);
  const page = captionPage({ on: true, popupOnlyState: true, region: true });
  assert.equal(await meet.ensureMeetCaptions(page, {}), "on");
  assert.deepEqual(page.calls, []);
});

test("caption watchdog waits for admission, retries with backoff, bounds logs and recovers after disabling", async () => {
  assert.equal(typeof meet.createCaptionWatchdog, "function");
  let now = 0;
  const page = captionPage({ inCall: false, failure: true });
  const warnings = [], successes = [], states = [];
  const watchdog = meet.createCaptionWatchdog(page, { warn: line => warnings.push(line), info: line => successes.push(line) },
    { now: () => now, onState: state => states.push(state) });
  await watchdog.check();
  assert.deepEqual(page.calls, []);
  page.setInCall(true);
  await watchdog.check();
  const firstAttempt = page.calls.length;
  assert.ok(firstAttempt > 0);
  assert.equal(warnings.length, 1);
  now = 4999; await watchdog.check();
  assert.equal(page.calls.length, firstAttempt);
  for (now = 5000; now <= 60_000; now += 5000) await watchdog.check();
  assert.ok(page.calls.length > firstAttempt);
  assert.equal(warnings.length, 1);
  now = 65_000; await watchdog.check();
  assert.equal(warnings.length, 2);
  page.setFailure(false);
  now = 95_000; await watchdog.check();
  assert.equal(states.at(-1), "on");
  assert.equal(successes.length, 1);
  now += 5000; await watchdog.check();
  page.setOn(false);
  now += 5000; await watchdog.check();
  assert.equal(states.at(-1), "on");
  assert.equal(successes.length, 1);
  watchdog.stop();
  const count = page.calls.length;
  page.setOn(false);
  now += 5000; await watchdog.check();
  assert.equal(page.calls.length, count);
});

test("failed caption enablement is verified and warns once", async () => {
  const page = captionPage({ failure: true });
  const logs = [];
  assert.equal(await meet.ensureMeetCaptions(page, { warn: line => logs.push(line) }), "unknown");
  assert.equal(logs.length, 1);
  assert.match(logs[0], /enablement failed/);
  assert.deepEqual(page.calls, ["toolbar", "captions", "Escape", "blur-composer", "c"]);
});

test("caption keyboard fallback is skipped when focus cannot leave the composer", async () => {
  const page = captionPage({ keyboardOnly: true });
  page.evaluate = async () => false;
  assert.equal(await meet.ensureMeetCaptions(page, { warn() {} }), "unknown");
  assert.deepEqual(page.calls, []);
});

// Small DOM snapshots execute the injected observer without requiring a browser install.
function element(tag, attributes = {}, children = []) {
  const node = {
    nodeType: 1, tag, attributes, children, parentElement: null,
    getAttribute: name => attributes[name] ?? null,
    matches(selector) {
      return selector.split(",").some(part => {
        const value = part.trim();
        const attr = value.match(/^\[([^=\]]+)(?:="([^"]*)")?\]$/);
        if (attr) return attr[2] === undefined ? attr[1] in attributes : attributes[attr[1]] === attr[2];
        if (value.startsWith(".")) return (attributes.class ?? "").split(" ").includes(value.slice(1));
        return value === tag;
      });
    },
    closest(selector) { return this.matches(selector) ? this : this.parentElement?.closest(selector) ?? null; },
    querySelectorAll(selector) { return children.flatMap(child => child.nodeType === 1 ? [...(child.matches(selector) ? [child] : []), ...child.querySelectorAll(selector)] : []); },
    get innerText() { return children.map(child => child.innerText ?? child.nodeValue).join("\n"); },
    get textContent() { return this.innerText; },
  };
  for (const child of children) child.parentElement = node;
  return node;
}
const textNode = nodeValue => ({ nodeType: 3, nodeValue, parentElement: null });

test("caption observer ignores UI surfaces and reads nested speaker/speech only within captions", () => {
  const speech = textNode("Атлас, ти мене чуєш?");
  const row = element("div", {}, [element("span", {}, [textNode("Вадим Шевченко")]), element("span", {}, [speech])]);
  const jump = element("button", {}, [textNode("arrow_downwardПерейти вниз")]);
  const tooltip = element("div", { role: "tooltip" }, [textNode("tooltip speech")]);
  const live = element("div", { "aria-live": "polite" }, [textNode("live announcement")]);
  const icon = element("span", { class: "google-symbols" }, [textNode("check")]);
  const captions = element("div", { role: "region", "aria-label": "Субтитри" }, [jump, row, tooltip, live, icon]);
  const excluded = [
    element("button", {}, [textNode("toolbar speech")]),
    ...["dialog", "menu", "listbox", "tooltip", "complementary", "status", "alert"].map(role => element("div", { role }, [textNode("outside speech")])),
    element("div", { "aria-live": "polite" }, [textNode("announcement")]),
  ];
  const body = element("body", {}, [...excluded, captions]);
  let observe;
  let timer;
  const emitted = [];
  const context = {
    window: { __meetingAgentCaptionIn: caption => emitted.push(caption) },
    document: { body, createTreeWalker(root) {
      const texts = node => node.nodeType === 3 ? [node] : node.children.flatMap(texts);
      const nodes = texts(root); let index = -1;
      return { nextNode() { index += 1; return nodes[index]; }, get currentNode() { return nodes[index]; } };
    } },
    Node: { TEXT_NODE: 3, ELEMENT_NODE: 1 }, NodeFilter: { SHOW_TEXT: 4 },
    MutationObserver: class { constructor(callback) { observe = callback; } observe() {} disconnect() {} },
    setTimeout: callback => { timer = callback; }, clearTimeout: () => { timer = null; },
  };
  const start = meet.AUDIO_BRIDGE_SCRIPT.indexOf("  window.__meetingAgentStartCaptions =");
  const end = meet.AUDIO_BRIDGE_SCRIPT.indexOf("  window.__meetingAgentPlayPcm =", start);
  vm.runInNewContext(meet.AUDIO_BRIDGE_SCRIPT.slice(start, end), context);
  context.window.__meetingAgentStartCaptions();
  observe([{ type: "childList", addedNodes: [...excluded, captions] }]);
  timer();
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].speaker, "Вадим Шевченко");
  assert.equal(emitted[0].text, speech.nodeValue);
  speech.nodeValue = "Атлас, скажи щось ще.";
  observe([{ type: "characterData", target: speech, addedNodes: [] }]);
  timer();
  assert.equal(emitted.length, 2);
  assert.equal(emitted[1].text, speech.nodeValue);
  for (const excludedNode of [...excluded, jump, tooltip, live, icon]) assert.equal(meet.captionRegionForNode(excludedNode.children[0]), null);
  for (const label of ["Captions", "Субтитры", "субтитри"]) {
    captions.attributes["aria-label"] = label;
    assert.equal(meet.captionRegionForNode(speech), captions);
  }
  const dialog = element("div", { role: "dialog" }, [captions]);
  assert.equal(meet.captionRegionForNode(speech), null);
  assert.equal(dialog.children[0], captions);
});

test("host-only panel warns once, stays open, and recovers when a composer appears", async () => {
  let allowed = false;
  let open = false;
  const calls = [];
  const warnings = [];
  const control = (snapshot, visible, actions = {}) => ({
    evaluate: async () => snapshot, isVisible: async () => visible(), isEnabled: async () => true,
    getAttribute: async name => name === "aria-expanded" ? String(open) : null, ...actions,
  });
  const opener = control({ tagName: "BUTTON", labels: ["Почати чат з усіма"] }, () => true,
    { click: async () => { calls.push("open"); open = true; } });
  const input = control({ tagName: "TEXTAREA", labels: ["Надіслати повідомлення"] }, () => open && allowed,
    { isEditable: async () => true, fill: async text => calls.push(text), press: async key => calls.push(key) });
  const heading = control("Повідомлення від організатора", () => open);
  const list = items => ({ count: async () => items.length, nth: index => items[index] });
  const transport = new meet.BrowserMeetTransport({ profileDir: ".", logger: { warn: line => warnings.push(line) } });
  transport.page = { isClosed: () => false, waitForTimeout: async () => {},
    locator: selector => list(selector.startsWith("textarea") ? [input] : selector.startsWith("h1") ? [heading] : [opener]),
    keyboard: { press: async key => { throw new Error(`Unexpected key ${key}`); } },
  };
  assert.equal(await transport.sendChatMessage("first"), false);
  assert.equal(await transport.sendChatMessage("second"), false);
  assert.deepEqual(calls, ["open"]);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /^\[meet\] chat disabled by host: ask the host/);
  allowed = true;
  assert.equal(await transport.sendChatMessage("retry"), true);
  assert.deepEqual(calls, ["open", "retry", "Enter"]);
  assert.equal(transport.chatDisabled, false);
});
