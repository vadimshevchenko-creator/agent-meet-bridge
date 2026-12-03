import test from "node:test";
import assert from "node:assert/strict";
import * as meet from "../src/browser-meet-transport.mjs";

const opener = { tagName: "BUTTON", labels: ["Почати чат з усіма", "chatchat_bubble"], jsname: "A5il2e", expanded: "false" };
const composer = { tagName: "TEXTAREA", labels: ["Надіслати повідомлення"], panelHeadings: ["Чат під час зустрічі", "Безперервний чат вимкнено"] };
const send = { tagName: "BUTTON", labels: ["Надіслати повідомлення"], jsname: "SoqoBf" };
const hostToggle = { tagName: "BUTTON", labels: ["Дозволити учасникам надсилати повідомлення"], jsname: "DMn7nd" };

// Exercise the actual Playwright evaluate callback with the captured DOM attributes.
function fixtureElement(snapshot) {
  const attributes = {
    "aria-label": snapshot.labels?.[0], "jsname": snapshot.jsname,
    "aria-pressed": snapshot.pressed, "role": snapshot.role, "aria-checked": snapshot.checked,
  };
  const panel = { querySelectorAll: () => (snapshot.panelHeadings ?? []).map(textContent => ({ textContent })) };
  return {
    tagName: snapshot.tagName, isContentEditable: snapshot.editable ?? false,
    textContent: snapshot.labels?.[1] ?? "", getAttribute: name => attributes[name] ?? null,
    matches: () => snapshot.tagName === "TEXTAREA" || snapshot.editable || snapshot.role === "textbox",
    closest: () => snapshot.panelHeadings?.length ? panel : null,
    parentElement: snapshot.parentLabel ? { closest: () => fixtureElement({ tagName: "DIV", labels: [snapshot.parentLabel] }) } : null,
    querySelectorAll: () => snapshot.childLabel ? [fixtureElement({ tagName: "SPAN", labels: [snapshot.childLabel] })] : [],
  };
}

test("captured Ukrainian Meet controls distinguish opener, composer, send and host toggle", () => {
  assert.equal(typeof meet.chatControlKindFromSnapshot, "function");
  for (const [snapshot, kind] of [[opener, "open"], [composer, "input"], [send, "send"], [hostToggle, null]]) {
    assert.equal(meet.chatControlKindFromSnapshot(snapshot), kind);
  }
  for (const label of ["Почати чат з усіма", "Start a chat with everyone", "Start chat with everyone", "Начать чат со всеми", "Начать чат с всеми"])
    assert.equal(meet.chatControlKindFromLabel(label), "open", label);
  for (const role of ["switch", "checkbox", "menuitemcheckbox", "menuitemradio"])
    assert.equal(meet.chatControlKindFromSnapshot({ ...opener, role }), null, role);
  assert.equal(meet.chatControlKindFromSnapshot({ ...opener, labels: ["Allow participants to send messages", "Chat"] }), null);
  assert.equal(meet.chatControlKindFromSnapshot({ ...opener, labels: ["Разрешить отправлять сообщения", "Чат"] }), null);
  assert.equal(meet.chatControlKindFromSnapshot({ tagName: "TEXTAREA", labels: [], panelHeadings: ["Чат під час зустрічі"] }), "input");
  assert.equal(meet.chatControlKindFromSnapshot({ tagName: "TEXTAREA", labels: [], panelHeadings: ["Субтитри"] }), null);
  assert.equal(meet.chatControlKindFromSnapshot({ tagName: "DIV", editable: true, labels: [], panelHeadings: ["Чат"] }), null);
});

function fixturePage({ expanded = false, shortcut = false, overflow = false, hidden = false, clickFails = false, enabledAfter = 2, missing = false, noMenuItem = false, openerSnapshot = opener, noComposer = false, closeOnly = false } = {}) {
  let open = expanded;
  let menuOpen = false;
  let draft = "";
  let enabledChecks = 0;
  const calls = [];
  const sent = [];
  const control = (snapshot, visible, click) => ({
    evaluate: async callback => callback(fixtureElement(snapshot)), isVisible: async () => visible(),
    isEnabled: async () => true, isEditable: async () => true,
    getAttribute: async name => name === "aria-expanded" ? String(open) : null,
    click: async () => { calls.push(snapshot.labels[0]); await click?.(); },
  });
  const chat = control(openerSnapshot, () => !hidden && !shortcut && !overflow && !missing && !closeOnly, () => { open = !open; });
  const close = control({ tagName: "BUTTON", labels: ["Закрити чат"] }, () => closeOnly, () => { throw new Error("CLOSE MUST NEVER BE CLICKED"); });
  const input = { ...control(composer, () => open && !noComposer), fill: async text => { draft = text; }, press: async () => { calls.push("Enter"); sent.push(draft); } };
  const sendButton = { ...control(send, () => open, () => { if (clickFails) throw new Error("detached"); sent.push(draft); }),
    isEnabled: async () => ++enabledChecks >= enabledAfter };
  const toggle = control(hostToggle, () => open, () => { throw new Error("HOST TOGGLE MUST NEVER BE CLICKED"); });
  const more = control({ tagName: "BUTTON", labels: ["Інші опції"] }, () => overflow, () => { menuOpen = true; });
  const item = control({ ...opener, role: "menuitem" }, () => menuOpen && !noMenuItem, () => { open = true; menuOpen = false; });
  const list = values => ({ count: async () => values.length, nth: index => values[index] });
  return { calls, sent, isClosed: () => false, waitForTimeout: async () => {},
    keyboard: { press: async key => { calls.push(key); if (shortcut) open = true; if (key === "Escape") menuOpen = false; } },
    locator: selector => list(selector.startsWith("textarea") ? [input] : selector.includes("menuitem") ? [item] : [toggle, more, chat, close, sendButton]),
  };
}

test("captured Meet UI opens chat, waits for enabled send, and preserves an open panel", async () => {
  for (const expanded of [false, true]) {
    const transport = new meet.BrowserMeetTransport({ profileDir: "." });
    transport.page = fixturePage({ expanded });
    assert.equal(await transport.sendChatMessage("hello"), true);
    assert.deepEqual(transport.page.sent, ["hello"]);
    assert.deepEqual(transport.page.calls, [...(expanded ? [] : [opener.labels[0]]), send.labels[0]]);
  }
});

test("chat uses shortcut then overflow fallbacks without clicking a hidden opener", async () => {
  for (const options of [{ shortcut: true }, { overflow: true }, { shortcut: true, hidden: true }]) {
    const transport = new meet.BrowserMeetTransport({ profileDir: "." });
    transport.page = fixturePage(options);
    assert.equal(await transport.sendChatMessage("hello"), true);
    assert.deepEqual(transport.page.sent, ["hello"]);
    assert.equal(transport.page.calls[0], process.platform === "darwin" ? "Meta+Control+c" : "Control+Alt+c");
    if (options.overflow) assert.ok(transport.page.calls.includes("Інші опції"));
  }
});

test("send click failure falls back to Enter without throwing", async () => {
  const transport = new meet.BrowserMeetTransport({ profileDir: "." });
  transport.page = fixturePage({ clickFails: true });
  assert.equal(await transport.sendChatMessage("hello"), true);
  assert.deepEqual(transport.page.sent, ["hello"]);
  assert.equal(transport.page.calls.at(-1), "Enter");
});

test("a send button that stays disabled falls back to Enter", async () => {
  const transport = new meet.BrowserMeetTransport({ profileDir: "." });
  transport.page = fixturePage({ enabledAfter: Infinity });
  assert.equal(await transport.sendChatMessage("hello"), true);
  assert.deepEqual(transport.page.sent, ["hello"]);
  assert.equal(transport.page.calls.at(-1), "Enter");
});

test("opener labels are read from ancestor and descendant accessible elements", async () => {
  for (const key of ["parentLabel", "childLabel"]) {
    const transport = new meet.BrowserMeetTransport({ profileDir: "." });
    transport.page = fixturePage({ openerSnapshot: { ...opener, labels: ["", ""], [key]: "Почати чат з усіма" } });
    assert.equal(await transport.sendChatMessage("hello"), true);
    assert.deepEqual(transport.page.sent, ["hello"]);
  }
});

test("a close-chat indicator suppresses shortcut toggling and overflow cleanup uses Escape", async () => {
  for (const options of [{ closeOnly: true, noComposer: true }, { overflow: true, noMenuItem: true }]) {
    const transport = new meet.BrowserMeetTransport({ profileDir: ".", logger: { warn() {} } });
    transport.page = fixturePage(options);
    assert.equal(await transport.sendChatMessage("hello"), false);
    if (options.closeOnly) assert.deepEqual(transport.page.calls, []);
    else assert.equal(transport.page.calls.at(-1), "Escape");
  }
});

test("missing chat logs diagnostics once and keeps failures greppable", async () => {
  const warnings = [];
  const transport = new meet.BrowserMeetTransport({ profileDir: ".", logger: { warn: text => warnings.push(text) } });
  transport.page = fixturePage({ missing: true });
  assert.equal(await transport.sendChatMessage("hello"), false);
  assert.equal(await transport.sendChatMessage("again"), false);
  assert.equal(warnings.filter(line => line.startsWith("[meet] chat diagnostics: buttons=[")).length, 1);
  assert.equal(warnings.filter(line => line === "[meet] chat send failed: chat control unavailable").length, 2);
});
