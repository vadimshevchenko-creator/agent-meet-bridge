import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { chromium } from "playwright";
import * as meet from "../src/browser-meet-transport.mjs";

test("audio diagnostics report capture silence even when captions work", () => {
  assert.equal(typeof meet.audioHealthFromSnapshot, "function");
  assert.equal(meet.audioHealthFromSnapshot({ contextState: "suspended" }).code, "suspended-audio");
  assert.equal(meet.audioHealthFromSnapshot({ contextState: "running", audioFrames: 10, audibleFrames: 0 }).code, "silent-audio");
  assert.equal(meet.audioHealthFromSnapshot({ contextState: "running", audioFrames: 10, audibleFrames: 2 }).code, "healthy-audio");
});

test("source selection uses energy without mixing duplicate capture paths", () => {
  assert.equal(typeof meet.selectAudioChannel, "function");
  assert.equal(meet.selectAudioChannel([new Float32Array(128), Float32Array.of(0.1, -0.2), Float32Array.of(0.01)]), 1);
  assert.equal(meet.selectAudioChannel([Float32Array.of(0.3), Float32Array.of(0.3)]), 0);
  assert.equal(meet.selectAudioChannel([Float32Array.of(0), new Float32Array(0)]), -1);
  assert.equal(meet.selectAudioChannel([Float32Array.of(NaN), Float32Array.of(0.2)]), 1);
});

test("PCM framer records each source peak, selection and exact 100ms frames", () => {
  const frames = [];
  const framer = new meet.AudioSourcePcmFramer(frame => frames.push(frame));
  framer.process([new Float32Array(4800), new Float32Array(4800).fill(0.2), new Float32Array(4800).fill(0.1)]);
  assert.equal(frames.length, 1);
  assert.equal(frames[0].buffer.byteLength, 9600);
  assert.deepEqual(frames[0].peaks, [0, 6554, 3277]);
  assert.deepEqual(frames[0].selectedSamples, [0, 4800, 0]);
  assert.equal(new Int16Array(frames[0].buffer)[0], 6553);
  framer.process([new Float32Array(4800), new Float32Array(4800), new Float32Array(4800)]);
  assert.deepEqual(frames[1].peaks, [0, 0, 0]);
  assert.deepEqual(frames[1].selectedSamples, [0, 0, 0]);
});

for (const mode of ["srcObject", "src", "page-source", "late-page-source", "constructor-source", "fallback"]) {
  test(`Chrome captures media-element ${mode} without host output or TTS feedback`, { timeout: 15_000 }, async () => {
    const server = http.createServer((_req, res) => res.end("<!doctype html><title>Media tap</title>"));
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    let browser;
    try {
      browser = await chromium.launch({ channel: process.env.MEETING_AGENT_BROWSER_CHANNEL ?? "chrome", headless: true,
        args: ["--autoplay-policy=no-user-gesture-required"] });
      const context = await browser.newContext();
      if (mode === "fallback") await context.addInitScript(() => {
        AudioWorklet.prototype.addModule = async () => { throw new Error("forced fallback"); };
      });
      await context.addInitScript({ content: meet.AUDIO_BRIDGE_SCRIPT });
      const page = await context.newPage();
      const errors = [];
      page.on("pageerror", error => errors.push(error.message));
      await page.goto(`http://127.0.0.1:${server.address().port}`);
      await page.evaluate(async mode => {
        const audio = new AudioContext();
        const oscillator = audio.createOscillator();
        const gain = audio.createGain(); gain.gain.value = 0.15;
        const destination = audio.createMediaStreamDestination();
        oscillator.connect(gain).connect(destination);
        oscillator.start(); await audio.resume();
        const element = new Audio();
        if (mode === "src" || mode.endsWith("source")) {
          const length = 48000, bytes = new ArrayBuffer(44 + length * 2), view = new DataView(bytes);
          const text = (offset, value) => [...value].forEach((c, i) => view.setUint8(offset + i, c.charCodeAt(0)));
          text(0, "RIFF"); view.setUint32(4, 36 + length * 2, true); text(8, "WAVE"); text(12, "fmt ");
          view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
          view.setUint32(24, 48000, true); view.setUint32(28, 96000, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
          text(36, "data"); view.setUint32(40, length * 2, true);
          for (let i = 0; i < length; i++) view.setInt16(44 + i * 2, Math.round(4000 * Math.sin(i * Math.PI / 50)), true);
          element.src = URL.createObjectURL(new Blob([bytes], { type: "audio/wav" }));
          element.loop = true;
        } else element.srcObject = destination.stream;
        if (mode === "page-source") audio.createMediaElementSource(element).connect(audio.destination);
        if (mode === "constructor-source") new MediaElementAudioSourceNode(audio, { mediaElement: element }).connect(audio.destination);
        await element.play(); // Detached media is covered by the prototype hook.
        if (mode === "late-page-source") audio.createMediaElementSource(element).connect(audio.destination);
        window.mediaTest = { element, audio, oscillator };
      }, mode);
      await page.waitForFunction(() => window.__meetingAgentAudioDiagnostics?.().audibleFrames > 0, null, { timeout: 5000 });
      const snapshot = await page.evaluate(() => window.__meetingAgentAudioDiagnostics());
      const kind = mode.endsWith("source") ? "destination-tap" : "media-element";
      assert.ok(snapshot.sources.find(source => source.kind === kind).peak > 256);
      assert.equal(snapshot.tracks.length, 0);
      // Changing the same playing element to the bot microphone must detach its tap.
      await page.evaluate(async () => {
        window.mediaTest.element.srcObject = await navigator.mediaDevices.getUserMedia({ audio: true });
        await window.__meetingAgentPlayPcm(btoa(String.fromCharCode(...new Uint8Array(new Int16Array(4800).fill(5000).buffer))), 48000);
      });
      await page.waitForTimeout(250);
      await page.evaluate(() => window.__meetingAgentAudioDiagnostics(true));
      await page.evaluate(async () => {
        await window.__meetingAgentPlayPcm(btoa(String.fromCharCode(...new Uint8Array(new Int16Array(4800).fill(5000).buffer))), 48000);
      });
      await page.waitForTimeout(300);
      assert.equal((await page.evaluate(() => window.__meetingAgentAudioDiagnostics())).audibleFrames, 0);
      assert.deepEqual(errors, []);
    } finally {
      await browser?.close();
      await new Promise(resolve => server.close(resolve));
    }
  });
}

test("Chrome captures graph-only playback at 44.1k, silences the destination, and honors disconnect", { timeout: 25_000 }, async () => {
  const server = http.createServer((_req, res) => res.end("<!doctype html><title>Destination tap</title>"));
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  let browser;
  try {
    browser = await chromium.launch({ channel: process.env.MEETING_AGENT_BROWSER_CHANNEL ?? "chrome", headless: true,
      args: ["--autoplay-policy=no-user-gesture-required"] });
    const context = await browser.newContext();
    // Observe what actually reaches the hardware destination, before the bridge patches connect.
    await context.addInitScript(() => {
      const connect = AudioNode.prototype.connect;
      AudioNode.prototype.connect = function(destination, ...args) {
        if (destination === this.context.destination) {
          const meter = this.context.createAnalyser();
          connect.call(this, meter);
          (window.hardwareMeters ??= []).push(meter);
        }
        return connect.call(this, destination, ...args);
      };
    });
    await context.addInitScript({ content: meet.AUDIO_BRIDGE_SCRIPT });
    const frames = [];
    await context.exposeFunction("__meetingAgentAudioIn", frame => frames.push(Buffer.from(frame, "base64")));
    const page = await context.newPage();
    await page.goto(`http://127.0.0.1:${server.address().port}`);
    await page.evaluate(async () => {
      const audio = new AudioContext({ sampleRate: 44100 });
      const oscillator = audio.createOscillator();
      const gain = audio.createGain();
      gain.gain.value = 0.2;
      oscillator.connect(gain);
      if (gain.connect(audio.destination) !== audio.destination) throw new Error("connect return changed");
      gain.connect(audio.destination); // Duplicate edges must not double the captured amplitude.
      oscillator.start();
      await audio.resume();
      window.graphTest = { audio, oscillator, gain };
    });
    await page.waitForFunction(() => window.__meetingAgentAudioDiagnostics?.().audibleFrames > 2, null, { timeout: 7000 });
    const snapshot = await page.evaluate(() => window.__meetingAgentAudioDiagnostics());
    assert.equal(snapshot.sampleRate, 48000);
    assert.equal(snapshot.tracks.length, 0);
    assert.ok(snapshot.sources.find(s => s.kind === "destination-tap").peak > 256);
    assert.ok(snapshot.peak < 8000, "duplicate destination edges must not amplify input");
    assert.ok(frames.length > 0 && frames.every(frame => frame.length === 9600));
    assert.equal(await page.evaluate(() => window.hardwareMeters.every(meter => {
      const samples = new Float32Array(meter.fftSize); meter.getFloatTimeDomainData(samples);
      return samples.every(value => value === 0);
    })), true);
    await page.evaluate(() => window.graphTest.gain.disconnect(window.graphTest.audio.destination));
    await page.waitForTimeout(250);
    await page.evaluate(() => window.__meetingAgentAudioDiagnostics(true));
    await page.waitForTimeout(350);
    assert.equal((await page.evaluate(() => window.__meetingAgentAudioDiagnostics())).audibleFrames, 0);
    await page.evaluate(() => window.graphTest.gain.connect(window.graphTest.audio.destination, 0, 0));
    await page.waitForFunction(() => window.__meetingAgentAudioDiagnostics().audibleFrames > 0);
    await page.evaluate(() => window.graphTest.gain.disconnect(0));
    await page.waitForTimeout(250);
    await page.evaluate(() => window.__meetingAgentAudioDiagnostics(true));
    await page.waitForTimeout(250);
    assert.equal((await page.evaluate(() => window.__meetingAgentAudioDiagnostics())).audibleFrames, 0);
    // The agent's synthetic microphone and its clones are never a capture source.
    await page.evaluate(async () => {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const monitor = new MediaStreamAudioSourceNode(window.graphTest.audio, { mediaStream: stream.clone() });
      monitor.connect(window.graphTest.audio.destination);
      await window.__meetingAgentPlayPcm(btoa(String.fromCharCode(...new Uint8Array(new Int16Array(4800).fill(4000).buffer))), 48000);
    });
    await page.waitForTimeout(500);
    assert.equal((await page.evaluate(() => window.__meetingAgentAudioDiagnostics())).audibleFrames, 0);
  } finally {
    await browser?.close();
    await new Promise(resolve => server.close(resolve));
  }
});

test("real Chrome WebRTC capture decodes late remote tracks without speaker playback", { timeout: 25_000 }, async () => {
  const server = http.createServer((_req, res) => res.end("<!doctype html><title>RTC capture</title>"));
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  let browser;
  try {
    browser = await chromium.launch({ channel: process.env.MEETING_AGENT_BROWSER_CHANNEL ?? "chrome", headless: true,
      args: ["--autoplay-policy=no-user-gesture-required"] });
    const context = await browser.newContext();
    await context.addInitScript({ content: meet.AUDIO_BRIDGE_SCRIPT });
    const page = await context.newPage();
    await page.goto(`http://127.0.0.1:${server.address().port}`);
    await page.evaluate(async () => {
      await window.__meetingAgentStartCapture();
      const sender = new RTCPeerConnection();
      const receiver = new RTCPeerConnection();
      sender.onicecandidate = e => e.candidate && receiver.addIceCandidate(e.candidate);
      receiver.onicecandidate = e => e.candidate && sender.addIceCandidate(e.candidate);
      const audio = new AudioContext({ sampleRate: 48000 });
      const oscillator = audio.createOscillator();
      const gain = audio.createGain();
      gain.gain.value = 0.15;
      const destination = audio.createMediaStreamDestination();
      oscillator.connect(gain).connect(destination);
      oscillator.start();
      await audio.resume();
      sender.addTrack(destination.stream.getAudioTracks()[0], destination.stream);
      await sender.setLocalDescription(await sender.createOffer());
      await receiver.setRemoteDescription(sender.localDescription);
      await receiver.setLocalDescription(await receiver.createAnswer());
      await sender.setRemoteDescription(receiver.localDescription);
      window.testRtc = { sender, receiver, audio, oscillator };
    });
    await page.waitForFunction(() => window.__meetingAgentAudioDiagnostics?.().audibleFrames > 0, null, { timeout: 10_000 });
    const snapshot = await page.evaluate(() => window.__meetingAgentAudioDiagnostics());
    assert.equal(snapshot.contextState, "running");
    assert.equal(snapshot.sampleRate, 48000);
    assert.ok(snapshot.peak >= 256);
    assert.equal(snapshot.tracks.length, 1);
    assert.equal(snapshot.tracks[0].readyState, "live");
    assert.equal(snapshot.tracks[0].enabled, true);
    assert.equal(snapshot.tracks[0].decoderVolume, 0);
    assert.equal(snapshot.tracks[0].decoderMuted, false);
    assert.equal(snapshot.tracks[0].decoderPaused, false);
    // Page-owned playback remains silenced too.
    assert.equal(await page.evaluate(async () => {
      const audio = new Audio();
      document.body.append(audio);
      await new Promise(resolve => setTimeout(resolve, 20));
      return audio.volume === 0 && audio.muted;
    }), true);
  } finally {
    await browser?.close();
    await new Promise(resolve => server.close(resolve));
  }
});
