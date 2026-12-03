import path from "node:path";
import { chromium } from "playwright";

const AUDIO_SAMPLE_RATE = 48_000;
const CAPTION_SETTLE_MS = 1_600;
const CAPTION_SENT_DEDUPE_WINDOW_MS = 8_000;
const HOST_ADMISSION_TIMEOUT_MS = 3 * 60_000;
const MEET_BROWSER_ARGS = Object.freeze([
  "--use-fake-ui-for-media-stream",
  "--autoplay-policy=no-user-gesture-required",
  "--disable-blink-features=AutomationControlled",
  "--disable-session-crashed-bubble",
  "--hide-crash-restore-bubble",
]);

function mergeIncrementalCaption(whole, previousFragment, nextFragment) {
  const normalize = (value) => value?.replace(/\s+/g, " ").trim() ?? "";
  const fold = (value) => normalize(value)
    .toLocaleLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
  const replaceTrailingFragment = () => {
    const normalizedWhole = normalize(whole);
    const normalizedPrevious = normalize(previousFragment);
    if (normalizedWhole.endsWith(normalizedPrevious)) {
      return normalize(`${normalizedWhole.slice(0, -normalizedPrevious.length)} ${nextFragment}`);
    }
    return normalize(nextFragment);
  };
  const commonPrefixWords = (left, right) => {
    const leftWords = fold(left).split(" ").filter(Boolean);
    const rightWords = fold(right).split(" ").filter(Boolean);
    const limit = Math.min(leftWords.length, rightWords.length);
    let count = 0;
    while (count < limit && leftWords[count] === rightWords[count]) count += 1;
    return { count, shorter: limit };
  };

  whole = normalize(whole);
  previousFragment = normalize(previousFragment);
  nextFragment = normalize(nextFragment);
  if (!whole || !previousFragment) return nextFragment;
  if (!nextFragment) return whole;

  const previousFolded = fold(previousFragment);
  const nextFolded = fold(nextFragment);
  if (nextFolded === previousFolded || nextFolded.startsWith(`${previousFolded} `)) {
    return replaceTrailingFragment();
  }
  if (previousFolded.startsWith(`${nextFolded} `)) return whole;

  const fragmentPrefix = commonPrefixWords(previousFragment, nextFragment);
  if (fragmentPrefix.count >= 5 && fragmentPrefix.count / fragmentPrefix.shorter >= 0.6) {
    return replaceTrailingFragment();
  }

  const wholePrefix = commonPrefixWords(whole, nextFragment);
  if (wholePrefix.count >= 5 && wholePrefix.count / wholePrefix.shorter >= 0.6) {
    return nextFragment;
  }

  const lastWholeWord = whole.match(/([\p{L}\p{N}]+)[^\p{L}\p{N}]*$/u)?.[1] ?? "";
  const firstNextWord = nextFragment.match(/^[^\p{L}\p{N}]*([\p{L}\p{N}]+)/u)?.[1] ?? "";
  const lastFolded = fold(lastWholeWord);
  const firstFolded = fold(firstNextWord);
  if (
    Math.min(lastFolded.length, firstFolded.length) >= 3 &&
    (lastFolded.startsWith(firstFolded) || firstFolded.startsWith(lastFolded))
  ) {
    return normalize(`${whole.replace(/([\p{L}\p{N}]+)[^\p{L}\p{N}]*$/u, "")} ${nextFragment}`);
  }

  let overlap = Math.min(whole.length, nextFragment.length);
  while (
    overlap > 0 &&
    whole.slice(-overlap).toLocaleLowerCase() !== nextFragment.slice(0, overlap).toLocaleLowerCase()
  ) overlap -= 1;
  return normalize(`${whole} ${nextFragment.slice(overlap)}`);
}

function captionMatchesExpectedSpeech(caption, expectedSpeech) {
  const words = (value) => String(value ?? "")
    .toLocaleLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .split(" ")
    .filter(Boolean);
  const captionWords = words(caption);
  const expectedWords = words(expectedSpeech);
  if (captionWords.length < 4 || expectedWords.length < 4) return false;

  const captionLine = captionWords.join(" ");
  const expectedLine = expectedWords.join(" ");
  if (captionLine.includes(expectedLine) || expectedLine.includes(captionLine)) return true;

  let longestRun = 0;
  for (let captionIndex = 0; captionIndex < captionWords.length; captionIndex += 1) {
    for (let expectedIndex = 0; expectedIndex < expectedWords.length; expectedIndex += 1) {
      let run = 0;
      while (
        captionIndex + run < captionWords.length &&
        expectedIndex + run < expectedWords.length &&
        captionWords[captionIndex + run] === expectedWords[expectedIndex + run]
      ) run += 1;
      longestRun = Math.max(longestRun, run);
    }
  }
  return longestRun >= 5;
}

function isKnownMeetChromeCaption(speaker, text) {
  const normalize = (value) => String(value ?? "").replace(/\s+/g, " ").trim();
  return (
    /^radio_button_checked$/i.test(normalize(speaker)) &&
    /^This meeting is being recorded\.?$/i.test(normalize(text))
  );
}

function captionControlStateFromSnapshot({ ariaLabel = "", title = "", text = "", ariaHaspopup = "", ariaPressed = "" } = {}) {
  const label = `${ariaLabel} ${title}`.replace(/\s+/g, " ").trim();
  const token = String(text).replace(/\s+/g, " ").trim().toLowerCase();
  const popupLabel = /^(?:captions (?:&|and) translation|субтитри й переклад|субтитры и перевод)$/iu;
  if ([ariaLabel, title].some(value => popupLabel.test(value.trim())) || token === "translate_cc") {
    return ariaPressed === "true" ? "on" : "popup-opener";
  }
  if (/settings|налаштуван|настройк|translation|переклад|перевод/iu.test(label)) return null;
  const turnOn = [
    /\bturn on captions\b/i,
    /\bshow captions\b/i,
    /увімкнути субтитри/iu,
    /показати субтитри/iu,
    /включить субтитры/iu,
    /показать субтитры/iu,
  ];
  const turnOff = [
    /\bturn off (?:live )?captions\b/i,
    /\bhide captions\b/i,
    /вимкнути (?:живі )?субтитри/iu,
    /сховати субтитри/iu,
    /отключить субтитры/iu,
    /выключить субтитры/iu,
    /скрыть субтитры/iu,
  ];

  if (turnOff.some((pattern) => pattern.test(label))) return "on";
  if (turnOn.some((pattern) => pattern.test(label))) return ariaPressed === "true" ? "on" : ariaHaspopup === "dialog" ? "popup-opener" : "off";
  if (/^closed_caption_off$/i.test(token)) return "off";
  if (/^closed_caption$/i.test(token)) return "on";
  return null;
}

function isCaptionSpeechText(value) {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  if (!text || text.length > 400 || !/[\p{L}\p{N}]/u.test(text)) return false;
  if (/^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/i.test(text)) return false;
  if (/^(?:language|format_size|circle|settings|keep|computer_arrow_up|mood|translate_cc|back_hand|apps|closed_caption_off|translate_spark|arrow_downward)(?:\s*[:：]|(?=[А-ЯІЇЄҐа-яіїєґ])|$)/u.test(text)) return false;
  if (/^(?:Керування зустріччю|Почати чат з усіма|Інструменти для проведення зустрічей)(?::|$)/iu.test(text)) return false;
  if (/^(?:Камеру вимкнено\.|Відкрито панель |Щоб відкрити панель,)/iu.test(text)) return false;
  if (/^(?:Надішліть повідомлення|Надіслати повідомлення|Перейти вниз|Перейти до найновіших субтитрів|Jump to bottom|Прокрутить вниз|Англійська|БЕТА-ВЕРСІЯ|Розмір шрифту|Колір шрифту|Відкрити налаштування субтитрів|Закріпити повідомлення|Показати екран|Надіслати реакцію|Субтитри й переклад|Увімкнути субтитри|Перекладати мовлення|Підняти руку(?:\s*\([^)]*\))?)$/iu.test(text)) return false;
  return !/^(?:settings|mic|camera|people|chat|captions?|more|close|expand|collapse)$/i.test(text);
}

// Keep this self-contained: it is also injected into the Meet page.
function captionRegionForNode(node) {
  const element = node?.nodeType === 3 ? node.parentElement : node;
  if (!element?.closest) return null;
  const region = element.closest('[role="region"]');
  if (!region || !/^(?:Субтитри|Captions|Субтитры)$/iu.test(region.getAttribute("aria-label")?.trim() ?? "")) return null;
  if (element.closest('button, [role="button"], [role="tooltip"], [role="dialog"], [role="menu"], [role="listbox"], [role="complementary"], [role="status"], [role="alert"], [aria-live], [aria-hidden="true"], .material-icons, .google-symbols')) return null;
  return region;
}

function captionHealthFromSnapshot({
  captionState = "unknown",
  audioFrames = 0,
  audibleFrames = 0,
  observedTextNodes = 0,
  emittedCaptions = 0,
} = {}) {
  if (emittedCaptions > 0) return { code: "healthy", message: "speech captions are being received" };
  if (captionState !== "on") {
    return { code: "missing-captions", message: "captions are not confirmed enabled" };
  }
  if (audioFrames === 0) {
    return { code: "missing-audio", message: "no remote audio frames have reached the browser bridge" };
  }
  if (audibleFrames === 0) {
    return { code: "silent-audio", message: "remote audio frames are present but contain no audible samples" };
  }
  if (observedTextNodes > 0) {
    return { code: "failed-extraction", message: "Meet DOM text changed but no speech caption was extracted" };
  }
  return { code: "missing-captions", message: "audio is audible but Meet has not rendered caption text" };
}

export function audioHealthFromSnapshot({ contextState, audioFrames = 0, audibleFrames = 0 } = {}) {
  if (contextState && contextState !== "running") return { code: "suspended-audio", message: `audio context is ${contextState}` };
  if (!audioFrames) return { code: "missing-audio", message: "no remote PCM frames" };
  if (!audibleFrames) return { code: "silent-audio", message: "remote PCM frames are silent" };
  return { code: "healthy-audio", message: "remote PCM is audible" };
}

// Shared by the worklet, its fallback, and unit tests. Choose one capture path
// per render quantum so duplicate taps cannot double the meeting's volume.
export function selectAudioChannel(channels) {
  let selected = -1, energy = 0;
  channels.forEach((samples, index) => {
    let sum = 0;
    for (const value of samples ?? []) if (Number.isFinite(value)) sum += value * value;
    const mean = sum / (samples?.length || 1);
    if (mean > energy) { energy = mean; selected = index; }
  });
  return selected;
}

export class AudioSourcePcmFramer {
  constructor(emit) {
    this.emit = emit;
    this.frame = new Int16Array(4800);
    this.offset = 0;
    this.peaks = [0, 0, 0];
    this.selectedSamples = [0, 0, 0];
  }
  process(channels) {
    const selected = selectAudioChannel(channels);
    const length = channels.find(samples => samples?.length)?.length ?? 128;
    for (let i = 0; i < length; i += 1) {
      channels.forEach((samples, index) => {
        const value = Number.isFinite(samples?.[i]) ? samples[i] : 0;
        this.peaks[index] = Math.max(this.peaks[index], Math.min(32768, Math.round(Math.abs(value) * 32768)));
      });
      const value = Math.max(-1, Math.min(1, channels[selected]?.[i] || 0));
      this.frame[this.offset++] = Math.round(value * (value < 0 ? 32768 : 32767));
      if (selected >= 0) this.selectedSamples[selected] += 1;
      if (this.offset !== this.frame.length) continue;
      this.emit({ buffer: this.frame.buffer, peaks: this.peaks, selectedSamples: this.selectedSamples });
      this.frame = new Int16Array(4800);
      this.offset = 0;
      this.peaks = [0, 0, 0];
      this.selectedSamples = [0, 0, 0];
    }
  }
}

function captionCandidateOnSpeakerChange(pendingCandidate, nextSpeaker) {
  if (!pendingCandidate) return null;
  const pendingSpeaker = String(pendingCandidate.speaker ?? "").trim();
  const normalizedNextSpeaker = String(nextSpeaker ?? "").trim();
  if (!pendingSpeaker || !normalizedNextSpeaker || pendingSpeaker === normalizedNextSpeaker) return null;
  return pendingCandidate;
}

function captionKeyWasRecentlySent(key, lastSentKey, lastSentAt, now, windowMs = 8_000) {
  return Boolean(
    key &&
    key === lastSentKey &&
    Number.isFinite(lastSentAt) &&
    Number.isFinite(now) &&
    now >= lastSentAt &&
    now - lastSentAt <= windowMs
  );
}

// This script runs before Google Meet's application code. It gives Meet a Web
// Audio-backed microphone and taps remote WebRTC audio into 100 ms PCM frames.
const AUDIO_BRIDGE_SCRIPT = String.raw`
(() => {
  if (window.__meetingAgentBridgeInstalled) return;
  window.__meetingAgentBridgeInstalled = true;

  const SAMPLE_RATE = 48000;
  const nativeGetUserMedia = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
  let context;
  let fakeMicrophone;
  let playbackGain;
  let playbackCursor = 0;
  let captureBuses;
  let captureReady;
  let captureProcessor;
  let captureSink;
  const playbackSources = new Set();
  const attachedTrackIds = new Set();
  const remoteSources = new Map();
  const decodingElements = new WeakSet();
  const mediaSources = new WeakMap();
  const pageMediaSources = new WeakMap();
  const elementStreams = new WeakMap();
  const destinationTaps = new WeakMap();
  const sourceKinds = ["track", "destination-tap", "media-element"];
  const sourceStats = sourceKinds.map(kind => ({ kind, peak: 0, selectedSamples: 0 }));
  const ownTrackIds = new Set();
  const excludedNodes = new WeakSet();
  const downstream = new WeakMap();
  const destinationRoutes = new WeakMap();
  const nativeConnect = AudioNode.prototype.connect;
  const nativeDisconnect = AudioNode.prototype.disconnect;
  const nativeMediaSource = AudioContext.prototype.createMediaElementSource;
  let audioFrames = 0;
  let audibleFrames = 0;
  let peak = 0;
  let graphReady;

  const isOwnStream = stream => stream?.getAudioTracks?.().some(track => ownTrackIds.has(track.id));
  const trackClone = MediaStreamTrack.prototype.clone;
  MediaStreamTrack.prototype.clone = function() {
    const cloned = trackClone.call(this);
    if (ownTrackIds.has(this.id)) ownTrackIds.add(cloned.id);
    return cloned;
  };
  const streamClone = MediaStream.prototype.clone;
  MediaStream.prototype.clone = function() {
    const cloned = streamClone.call(this);
    if (isOwnStream(this)) cloned.getAudioTracks().forEach(track => ownTrackIds.add(track.id));
    return cloned;
  };

  function excludeNode(node) {
    if (excludedNodes.has(node)) return;
    excludedNodes.add(node);
    node.stream?.getAudioTracks().forEach(track => ownTrackIds.add(track.id));
    const tap = destinationTaps.get(node.context);
    for (const output of destinationRoutes.get(node) ?? []) {
      try { nativeDisconnect.call(node, tap.input, output); } catch {}
      nativeConnect.call(node, tap.silent, output);
    }
    for (const target of downstream.get(node) ?? []) excludeNode(target);
  }

  const streamSource = AudioContext.prototype.createMediaStreamSource;
  AudioContext.prototype.createMediaStreamSource = function(stream) {
    const node = streamSource.call(this, stream);
    if (isOwnStream(stream)) excludeNode(node);
    return node;
  };
  function pageMediaSource(audioContext, element, create) {
    const owned = mediaSources.get(element);
    let node;
    if (owned && !pageMediaSources.has(element)) {
      // WebAudio binds an element only once. If Meet claims it after play(),
      // hand its signal across contexts instead of throwing InvalidStateError.
      const handoff = context.createMediaStreamDestination();
      owned.disconnect();
      owned.connect(handoff);
      node = audioContext.createMediaStreamSource(handoff.stream);
      Object.defineProperty(node, "mediaElement", { value: element });
    } else node = create();
    pageMediaSources.set(element, node);
    if (isOwnStream(element.srcObject)) excludeNode(node);
    return node;
  }
  AudioContext.prototype.createMediaElementSource = function(element) {
    return pageMediaSource(this, element, () => nativeMediaSource.call(this, element));
  };

  // Meet can use constructors instead of the equivalent context factories.
  for (const name of ["MediaElementAudioSourceNode", "MediaStreamAudioSourceNode", "MediaStreamTrackAudioSourceNode"]) {
    const Native = window[name];
    if (!Native) continue;
    window[name] = new Proxy(Native, {
      construct(Target, args, NewTarget) {
        const [audioContext, options = {}] = args;
        const create = () => Reflect.construct(Target, args, NewTarget);
        if (name === "MediaElementAudioSourceNode") return pageMediaSource(audioContext, options.mediaElement, create);
        const node = create();
        if (isOwnStream(options.mediaStream) || ownTrackIds.has(options.mediaStreamTrack?.id)) excludeNode(node);
        return node;
      },
    });
  }

  function tapElementStream(element) {
    const stream = element.srcObject;
    const previous = elementStreams.get(element);
    if (previous?.stream === stream) return;
    previous?.source?.disconnect();
    elementStreams.delete(element);
    if (!(stream instanceof MediaStream) || isOwnStream(stream) || decodingElements.has(element)) return;
    const entry = { stream, source: null, pending: false };
    elementStreams.set(element, entry);
    const attach = async () => {
      if (!stream.getAudioTracks().length || entry.source || entry.pending || elementStreams.get(element) !== entry) return;
      entry.pending = true;
      try {
        const source = await attachCaptureStream(stream, "media-element");
        if (elementStreams.get(element) !== entry || isOwnStream(element.srcObject)) source.disconnect();
        else entry.source = source;
      } finally { entry.pending = false; }
    };
    stream.addEventListener("addtrack", () => void attach().catch(() => {}));
    void attach().catch(() => {});
  }

  // srcObject is a property, not a DOM attribute. Watch swaps synchronously so
  // an element reused for the synthetic microphone cannot feed TTS into capture.
  const srcObjectProperty = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, "srcObject");
  Object.defineProperty(HTMLMediaElement.prototype, "srcObject", {
    ...srcObjectProperty,
    set(stream) {
      srcObjectProperty.set.call(this, stream);
      if (decodingElements.has(this)) return;
      tapElementStream(this);
      if (mediaSources.has(this) || pageMediaSources.has(this) || isOwnStream(stream)) silenceMediaElement(this);
      else { this.muted = true; this.volume = 0; }
    },
  });

  function destinationTap(audioContext) {
    let tap = destinationTaps.get(audioContext);
    if (tap) return tap;
    const input = audioContext.createGain();
    const silent = audioContext.createGain();
    silent.gain.value = 0;
    const destination = audioContext.createMediaStreamDestination();
    nativeConnect.call(input, destination);
    nativeConnect.call(input, silent);
    nativeConnect.call(silent, audioContext.destination);
    tap = { input, silent, destination };
    destinationTaps.set(audioContext, tap);
    // MediaStreamAudioSourceNode resamples the foreign context into our 48 kHz clock.
    void attachCaptureStream(destination.stream, "destination-tap").then(source => {
      if (audioContext.state === "closed") { source.disconnect(); return; }
      audioContext.addEventListener("statechange", () => {
        if (audioContext.state === "closed") source.disconnect();
      });
    }).catch(error => console.warn("[meeting-agent] destination tap failed: " + error.message));
    return tap;
  }

  AudioNode.prototype.connect = function(destination, ...args) {
    if (this.context !== context && destination === this.context.destination && this.context.createMediaStreamDestination) {
      const tap = destinationTap(this.context);
      nativeConnect.call(this, excludedNodes.has(this) ? tap.silent : tap.input, ...args);
      let routes = destinationRoutes.get(this);
      if (!routes) destinationRoutes.set(this, routes = new Set());
      routes.add(args[0] ?? 0);
      return destination;
    }
    const result = nativeConnect.call(this, destination, ...args);
    if (this.context !== context && destination instanceof AudioNode) {
      let targets = downstream.get(this);
      if (!targets) downstream.set(this, targets = new Set());
      targets.add(destination);
      if (excludedNodes.has(this)) excludeNode(destination);
    }
    return result;
  };
  AudioNode.prototype.disconnect = function(...args) {
    const original = args[0];
    const tap = destinationTaps.get(this.context);
    if (this.context !== context && original === this.context.destination && tap) {
      args[0] = excludedNodes.has(this) ? tap.silent : tap.input;
    }
    const result = nativeDisconnect.apply(this, args);
    const routes = destinationRoutes.get(this);
    if (!args.length) { routes?.clear(); downstream.delete(this); }
    else if (typeof original === "number") routes?.delete(original);
    else if (original === this.context.destination) {
      if (args.length > 1) routes?.delete(args[1]); else routes?.clear();
    } else downstream.get(this)?.delete(original);
    return result;
  };

  function silenceMediaElement(element) {
    if (!(element instanceof HTMLMediaElement)) return;
    if (!decodingElements.has(element) && (element.srcObject || element.currentSrc || element.src)) {
      tapElementStream(element);
      if (!isOwnStream(element.srcObject)) {
        const pageSource = pageMediaSources.get(element);
        if (pageSource) {
          // The page owns the source; its destination connections are already tapped.
          if (element.muted) element.muted = false;
          if (element.volume === 0) element.volume = 1;
          return;
        }
        try {
          let source = mediaSources.get(element);
          if (!source) {
            void ensureAudioGraph();
            source = nativeMediaSource.call(context, element);
            mediaSources.set(element, source);
            nativeConnect.call(source, captureSink);
            void ensureCaptureGraph().then(() => {
              if (!isOwnStream(element.srcObject)) source.connect(captureBuses[2]);
            }).catch(error => console.warn("[meeting-agent] media tap failed: " + error.message));
          }
          // Output was rerouted synchronously. Silence is after the tap, never at the element.
          if (element.muted) element.muted = false;
          if (element.volume === 0) element.volume = 1;
          return;
        } catch (error) {
          // A source constructed outside the factory can already own this element.
          // Keep it silent; captureStream can still work in browsers that capture pre-volume.
          if (!mediaSources.has(element) && element.captureStream) {
            mediaSources.set(element, null);
            try {
              const stream = element.captureStream();
              const attach = () => {
                if (!stream.getAudioTracks().length) return;
                stream.removeEventListener("addtrack", attach);
                void attachCaptureStream(stream, "media-element").catch(() => {});
              };
              stream.addEventListener("addtrack", attach);
              attach();
            } catch {}
          }
        }
      } else {
        mediaSources.get(element)?.disconnect();
        const pageSource = pageMediaSources.get(element);
        if (pageSource) excludeNode(pageSource);
      }
    }
    if (element.volume !== 0) element.volume = 0;
    // Keep our remote-stream consumers decoding. Their volume is zero before
    // srcObject/play, so this exception can never route sound to host speakers.
    if (!decodingElements.has(element) && !element.muted) element.muted = true;
  }

  const nativePlay = HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play = function(...args) {
    silenceMediaElement(this);
    return nativePlay.apply(this, args);
  };

  function silenceMediaTree(root) {
    if (root instanceof HTMLMediaElement) silenceMediaElement(root);
    root?.querySelectorAll?.("audio,video").forEach(silenceMediaElement);
  }

  const playbackSilencer = new MutationObserver((mutations) => {
    for (const mutation of mutations) {
      if (mutation.target instanceof HTMLMediaElement) silenceMediaElement(mutation.target);
      mutation.addedNodes.forEach((node) => silenceMediaTree(node));
    }
  });
  const startPlaybackSilencer = () => {
    silenceMediaTree(document);
    if (document.documentElement) {
      playbackSilencer.observe(document.documentElement, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["muted", "volume"],
      });
    }
  };
  document.addEventListener("play", (event) => silenceMediaElement(event.target), true);
  document.addEventListener("volumechange", (event) => silenceMediaElement(event.target), true);
  if (document.documentElement) startPlaybackSilencer();
  else document.addEventListener("DOMContentLoaded", startPlaybackSilencer, { once: true });
  window.__meetingAgentSilencesLocalPlayback = true;

  function bytesToBase64(bytes) {
    let binary = "";
    for (let offset = 0; offset < bytes.length; offset += 8192) {
      binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
    }
    return btoa(binary);
  }

  async function ensureAudioGraph() {
    if (context) {
      await graphReady;
      if (context.state !== "running" && context.state !== "closed") await context.resume().catch(() => {});
      return;
    }
    context = new AudioContext({ sampleRate: SAMPLE_RATE });
    captureSink = context.createGain();
    captureSink.gain.value = 0;
    captureSink.connect(context.destination);
    fakeMicrophone = context.createMediaStreamDestination();
    fakeMicrophone.stream.getAudioTracks().forEach(track => ownTrackIds.add(track.id));
    playbackGain = context.createGain();
    playbackGain.connect(fakeMicrophone);
    graphReady = (async () => {
      if (context.state !== "running") await context.resume().catch(() => {});
      playbackCursor = context.currentTime;
      window.__meetingAgentSampleRate = context.sampleRate;
      console.info("[meeting-agent] audio graph ready at " + context.sampleRate + " Hz");
    })();
    await graphReady;
  }

  function capturePcm(bytes) {
    const samples = new Int16Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 2);
    let framePeak = 0;
    for (const sample of samples) framePeak = Math.max(framePeak, Math.abs(sample));
    audioFrames += 1;
    if (framePeak >= 256) audibleFrames += 1;
    peak = Math.max(peak, framePeak);
    window.__meetingAgentAudioIn?.(bytesToBase64(bytes));
  }

  window.__meetingAgentAudioDiagnostics = (reset = false) => {
    const snapshot = {
      contextState: context?.state ?? "not-created", sampleRate: context?.sampleRate ?? null,
      audioFrames, audibleFrames, peak,
      sources: sourceStats.map(stats => ({ ...stats })),
      tracks: [...remoteSources.values()].map(({ track, decoder }) => ({
        idSuffix: track.id.slice(-8), muted: track.muted, enabled: track.enabled, readyState: track.readyState,
        decoderMuted: decoder.muted, decoderVolume: decoder.volume, decoderPaused: decoder.paused,
      })),
    };
    // Counters describe this diagnostic interval, not the whole meeting.
    if (reset) {
      audioFrames = 0; audibleFrames = 0; peak = 0;
      sourceStats.forEach(stats => { stats.peak = 0; stats.selectedSamples = 0; });
    }
    if (context && context.state !== "running" && context.state !== "closed") void ensureAudioGraph();
    return snapshot;
  };

  async function ensureCaptureGraph() {
    await ensureAudioGraph();
    if (captureReady) return captureReady;
    captureReady = (async () => {
      captureBuses = sourceKinds.map(() => {
        const bus = context.createGain();
        bus.channelCount = 1;
        bus.channelCountMode = "explicit";
        return bus;
      });
      const consume = ({ buffer, peaks, selectedSamples }) => {
        sourceStats.forEach((stats, index) => {
          stats.peak = Math.max(stats.peak, peaks[index]);
          stats.selectedSamples += selectedSamples[index];
        });
        capturePcm(new Uint8Array(buffer));
      };
      const selectAudioChannel = ${selectAudioChannel.toString()};
      const AudioSourcePcmFramer = ${AudioSourcePcmFramer.toString()};
      try {
        const workletSource = selectAudioChannel.toString() + '\n' + AudioSourcePcmFramer.toString() + '\n' +
          'class MeetingAgentPcmProcessor extends AudioWorkletProcessor {' +
          'constructor(){super();this.framer=new AudioSourcePcmFramer(data=>this.port.postMessage(data,[data.buffer]));}' +
          'process(inputs){this.framer.process(inputs.map(input=>input[0]));return true;}}' +
          'registerProcessor("meeting-agent-pcm",MeetingAgentPcmProcessor);';
        const moduleUrl = URL.createObjectURL(new Blob([workletSource], { type: "text/javascript" }));
        try { await context.audioWorklet.addModule(moduleUrl); }
        finally { URL.revokeObjectURL(moduleUrl); }
        captureProcessor = new AudioWorkletNode(context, "meeting-agent-pcm", {
          numberOfInputs: 3,
          numberOfOutputs: 1,
          outputChannelCount: [1],
        });
        captureProcessor.port.onmessage = event => consume(event.data);
        captureBuses.forEach((bus, index) => bus.connect(captureProcessor, 0, index));
      } catch (error) {
        console.warn("[meeting-agent] AudioWorklet unavailable; using ScriptProcessor: " + error.message);
        captureProcessor = context.createScriptProcessor(2048, 3, 1);
        const merger = context.createChannelMerger(3);
        captureBuses.forEach((bus, index) => bus.connect(merger, 0, index));
        merger.connect(captureProcessor);
        const framer = new AudioSourcePcmFramer(consume);
        captureProcessor.onaudioprocess = (event) => {
          framer.process(sourceKinds.map((_, index) => event.inputBuffer.getChannelData(index)));
        };
      }
      captureProcessor.connect(captureSink);
    })();
    return captureReady;
  }

  async function attachCaptureStream(stream, kind) {
    await ensureCaptureGraph();
    const source = context.createMediaStreamSource(stream);
    if (!isOwnStream(stream)) source.connect(captureBuses[sourceKinds.indexOf(kind)]);
    return source;
  }

  async function attachRemoteTrack(track) {
    if (!track || track.kind !== "audio" || ownTrackIds.has(track.id) || attachedTrackIds.has(track.id)) return;
    attachedTrackIds.add(track.id);
    await ensureCaptureGraph();
    const stream = new MediaStream([track]);
    // Chromium may deliver zeros to WebAudio for RTC tracks with no playing
    // media consumer: https://issues.chromium.org/issues/40094084
    const decoder = new Audio();
    decodingElements.add(decoder);
    decoder.volume = 0;
    decoder.muted = false;
    decoder.srcObject = stream;
    decoder.addEventListener("volumechange", () => silenceMediaElement(decoder));
    const startDecoder = () => {
      void ensureAudioGraph();
      decoder.play().catch(error => console.warn("[meeting-agent] remote decoder play failed: " + error.message));
    };
    startDecoder();
    track.addEventListener("unmute", startDecoder);
    const source = context.createMediaStreamSource(stream);
    source.connect(captureBuses[0]);
    remoteSources.set(track.id, { source, track, decoder });
    window.__meetingAgentPeerIn?.();
    track.addEventListener("ended", () => {
      source.disconnect();
      decoder.pause();
      decoder.srcObject = null;
      track.removeEventListener("unmute", startDecoder);
      remoteSources.delete(track.id);
      attachedTrackIds.delete(track.id);
    }, { once: true });
    console.info("[meeting-agent] attached remote audio track to PCM capture");
  }

  const NativePeerConnection = window.RTCPeerConnection;
  if (NativePeerConnection) {
    window.RTCPeerConnection = new Proxy(NativePeerConnection, {
      construct(Target, args, NewTarget) {
        const connection = Reflect.construct(Target, args, NewTarget);
        connection.addEventListener("track", (event) => {
          attachRemoteTrack(event.track).catch(error => {
            attachedTrackIds.delete(event.track.id);
            console.warn("[meeting-agent] remote capture failed: " + error.message);
          });
        });
        return connection;
      },
    });
  }

  navigator.mediaDevices.getUserMedia = async (constraints = {}) => {
    if (!constraints.audio) {
      // Meet may probe video independently before the pre-join camera control
      // settles. Return an empty stream instead of ever touching a camera.
      if (constraints.video) return new MediaStream();
      return nativeGetUserMedia(constraints);
    }
    await ensureAudioGraph();
    const outgoing = new MediaStream();
    // The meeting agent is intentionally audio-only. Never acquire or expose
    // a physical camera track, even if Meet requests one during pre-join.
    fakeMicrophone.stream.getAudioTracks().forEach((track) => outgoing.addTrack(track));
    return outgoing;
  };

  window.__meetingAgentStartCapture = async () => {
    await ensureAudioGraph();
  };

  window.__meetingAgentStartCaptions = () => {
    let lastSent = "";
    let lastSentAt = 0;
    let lastCandidate = null;
    let wakeBuffer = null;
    let lastHumanSpeaker = "Meeting";
    let timer;
    const ignoredCaptionText = /^(?:(?:\d{1,2}:\d{2})(?:\s*[AP]M)?|[AP]M|Captions?|Meeting details|Share screen|Leave call|Turn (?:on|off)|More options|Chat(?: with everyone)?|Meeting tools|Host controls|People|External participants joined|Jump to bottom|arrow_downward|Loading(?:\.\.\.)?|Reframe|Backgrounds and effects|Others might still see your full video\.?|Got it|Summarize captions|summarize_auto_\d+|Close)$/i;
    const normalize = (value) => value?.replace(/\s+/g, " ").trim() ?? "";
    const mergeIncremental = ${mergeIncrementalCaption.toString()};
    const matchesExpectedSpeech = ${captionMatchesExpectedSpeech.toString()};
    const matchesMeetChromeCaption = ${isKnownMeetChromeCaption.toString()};
    const isSpeechText = ${isCaptionSpeechText.toString()};
    const captionRegion = ${captionRegionForNode.toString()};
    const candidateOnSpeakerChange = ${captionCandidateOnSpeakerChange.toString()};
    const keyWasRecentlySent = ${captionKeyWasRecentlySent.toString()};
    window.__meetingAgentExpectedSpeech = window.__meetingAgentExpectedSpeech ?? [];
    window.__meetingAgentCaptionStats = {
      observedTextNodes: 0,
      rejectedTextNodes: 0,
      emittedCaptions: 0,
    };
    const emitCandidate = (candidate) => {
      const emittedAt = Date.now();
      if (!candidate || keyWasRecentlySent(candidate.key, lastSent, lastSentAt, emittedAt, ${CAPTION_SENT_DEDUPE_WINDOW_MS})) return;
      lastSent = candidate.key;
      lastSentAt = emittedAt;
      window.__meetingAgentCaptionStats.emittedCaptions += 1;
      window.__meetingAgentCaptionIn?.({ speaker: candidate.speaker, text: candidate.text });
    };
    const inferSpeaker = (node, text, region) => {
      let element = node.nodeType === Node.TEXT_NODE ? node.parentElement : node;
      for (let depth = 0; element && depth < 6; depth += 1, element = element.parentElement) {
        const lines = String(element.innerText ?? "")
          .split(/\n+/)
          .map(normalize)
          .filter(Boolean);
        const textIndex = lines.findIndex((line) => line === text || line.endsWith(text));
        if (textIndex > 0) {
          const speaker = lines[textIndex - 1];
          if (speaker.length <= 80 && isSpeechText(speaker) && !ignoredCaptionText.test(speaker)) return speaker;
        }
        if (textIndex === 0 && lines.length > 1) return null; // Speaker label, not speech.
        if (element === region) break;
      }
      return "Meeting";
    };
    const queueText = (rawText, node) => {
      const region = captionRegion(node);
      if (!region) return;
      const text = rawText?.replace(/\s+/g, " ").trim();
      window.__meetingAgentCaptionStats.observedTextNodes += 1;
      const speaker = inferSpeaker(node, text, region);
      if (speaker === null) return;
      const agentName = normalize(window.__meetingAgentDisplayName);
      const normalizedSpeaker = normalize(speaker);
      const escapedAgentName = agentName.replace(/[\\^$.*+?()[\\]{}|]/g, "\\$&");
      const addressesAgent = Boolean(agentName && new RegExp("(^|[^A-Za-z0-9])" + escapedAgentName + "([^A-Za-z0-9]|$)", "i").test(text));
      const isAgentCaption =
        /^you$/i.test(normalizedSpeaker) ||
        (agentName && new RegExp("^" + escapedAgentName + "(?:\\s+Bot)?$", "i").test(normalizedSpeaker));
      const now = Date.now();
      window.__meetingAgentExpectedSpeech = window.__meetingAgentExpectedSpeech
        .filter((entry) => entry.expiresAt > now);
      const matchesAgentSpeech = window.__meetingAgentExpectedSpeech
        .some((entry) => matchesExpectedSpeech(text, entry.text));
      if (
        !isSpeechText(text) ||
        isAgentCaption ||
        matchesAgentSpeech ||
        matchesMeetChromeCaption(speaker, text) ||
        ignoredCaptionText.test(text) ||
        /more_vert|visual_effects|frame_person|devices/i.test(text)
      ) {
        window.__meetingAgentCaptionStats.rejectedTextNodes += 1;
        return;
      }
      if (speaker !== "Meeting") lastHumanSpeaker = speaker;
      const effectiveSpeaker = speaker === "Meeting" ? lastHumanSpeaker : speaker;
      const previousSpeakerCandidate = candidateOnSpeakerChange(lastCandidate, effectiveSpeaker);
      if (previousSpeakerCandidate) {
        clearTimeout(timer);
        emitCandidate(previousSpeakerCandidate);
        lastCandidate = null;
        wakeBuffer = null;
      }
      if (addressesAgent) {
        if (!wakeBuffer || effectiveSpeaker !== wakeBuffer.speaker) {
          wakeBuffer = { speaker: effectiveSpeaker, text, lastFragment: text };
        } else {
          wakeBuffer.text = mergeIncremental(wakeBuffer.text, wakeBuffer.lastFragment, text);
          wakeBuffer.lastFragment = text;
        }
      } else if (wakeBuffer && effectiveSpeaker === wakeBuffer.speaker) {
        wakeBuffer.text = mergeIncremental(wakeBuffer.text, wakeBuffer.lastFragment, text);
        wakeBuffer.lastFragment = text;
      }
      const candidateSpeaker = wakeBuffer?.speaker ?? effectiveSpeaker;
      const candidateText = wakeBuffer?.text ?? text;
      const key = candidateSpeaker + "\u0000" + candidateText;
      if (keyWasRecentlySent(key, lastSent, lastSentAt, now, ${CAPTION_SENT_DEDUPE_WINDOW_MS})) return;
      if (key !== (lastCandidate?.key ?? "")) {
        lastCandidate = { key, speaker: candidateSpeaker, text: candidateText };
      }
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (
          !lastCandidate ||
          keyWasRecentlySent(lastCandidate.key, lastSent, lastSentAt, Date.now(), ${CAPTION_SENT_DEDUPE_WINDOW_MS})
        ) return;
        emitCandidate(lastCandidate);
        wakeBuffer = null;
      }, ${CAPTION_SETTLE_MS});
    };
    window.__meetingAgentCaptionObserver?.disconnect();
    window.__meetingAgentCaptionObserver = new MutationObserver((mutations) => {
      for (const mutation of mutations) {
        const candidates = [];
        if (mutation.type === "characterData") candidates.push(mutation.target);
        for (const node of mutation.addedNodes) {
          if (node.nodeType === Node.TEXT_NODE) candidates.push(node);
          else if (node.nodeType === Node.ELEMENT_NODE) {
            // Added caption blocks may already contain the speaker and speech subtree.
            const regions = node.matches('[role="region"]') || captionRegion(node)
              ? [node] : [...node.querySelectorAll('[role="region"]')];
            for (const root of regions) {
              if (!captionRegion(root)) continue;
              const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
              while (walker.nextNode()) candidates.push(walker.currentNode);
            }
          }
        }
        for (const node of candidates) {
          const rawText = node.nodeType === Node.TEXT_NODE ? node.nodeValue : node.textContent;
          const text = rawText?.replace(/\s+/g, " ").trim();
          if (text && text.length <= 400) queueText(text, node);
        }
      }
    });
    window.__meetingAgentCaptionObserver.observe(document.body, {
      childList: true,
      subtree: true,
      characterData: true,
    });
  };

  window.__meetingAgentPlayPcm = async (base64Pcm, sampleRate = SAMPLE_RATE) => {
    await ensureAudioGraph();
    const binary = atob(base64Pcm);
    const samples = new Float32Array(binary.length / 2);
    for (let index = 0; index < samples.length; index += 1) {
      let value = binary.charCodeAt(index * 2) | (binary.charCodeAt(index * 2 + 1) << 8);
      if (value >= 0x8000) value -= 0x10000;
      samples[index] = value / 32768;
    }
    const buffer = context.createBuffer(1, samples.length, sampleRate);
    buffer.copyToChannel(samples, 0);
    const source = context.createBufferSource();
    source.buffer = buffer;
    source.connect(playbackGain);
    const startsAt = Math.max(context.currentTime + 0.015, playbackCursor);
    playbackCursor = startsAt + buffer.duration;
    playbackSources.add(source);
    source.addEventListener("ended", () => playbackSources.delete(source), { once: true });
    source.start(startsAt);
  };

  window.__meetingAgentClearPlayback = () => {
    for (const source of playbackSources) {
      try { source.stop(); } catch {}
    }
    playbackSources.clear();
    if (context) playbackCursor = context.currentTime;
  };
})();
`;

async function findCaptionControl(page, state, { dialog = false } = {}) {
  const controls = page.locator(dialog ? '[role="dialog"] button, [role="dialog"] [role="button"]' : 'button, [role="button"]');
  const count = await controls.count();
  for (let index = 0; index < count; index += 1) {
    const control = controls.nth(index);
    const snapshot = await control.evaluate((element) => ({
      ariaLabel: element.getAttribute("aria-label") ?? "",
      title: element.getAttribute("data-tooltip") ?? element.getAttribute("title") ?? "",
      text: element.textContent ?? "",
      ariaHaspopup: element.getAttribute("aria-haspopup") ?? "",
      ariaPressed: element.getAttribute("aria-pressed") ?? "",
    })).catch(() => null);
    if (captionControlStateFromSnapshot(snapshot ?? {}) !== state) continue;
    if (await control.isVisible().catch(() => false)) return control;
  }
  return null;
}

export function handControlStateFromLabel(label) {
  const clean = String(label ?? "").trim();
  if (/^(?:raise hand|підняти руку|поднять руку)(?:\s*\([^)]*\))?$/iu.test(clean)) return "raise";
  if (/^(?:lower hand|опустити руку|опустить руку)(?:\s*\([^)]*\))?$/iu.test(clean)) return "lower";
  return null;
}

const CHAT_OPEN_LABEL = /^(?:chat(?: with everyone)?|(?:open|show) chat|start (?:a )?chat with everyone|in-call messages|messages|чат(?: з усіма(?: учасниками)?| для всіх| со всеми(?: участниками)?| для всех)?|(?:відкрити|почати) чат(?: з усіма)?|начать чат (?:со|с) всеми|открыть чат|повідомлення(?: під час дзвінка)?|сообщения(?: в чате)?)$/iu;
const CHAT_CLOSE_LABEL = /^(?:close chat|закрити чат|закрыть чат)$/iu;
const CHAT_COMPOSER_LABEL = /^(?:send a message(?: to everyone)?|надіслати повідомлення(?: всім)?|отправить сообщение(?: всем)?|повідомлення|сообщение)$/iu;
const CHAT_PANEL_HEADING = /^(?:in-call messages|chat(?: with everyone)?|чат(?: під час зустрічі| з усіма| со всеми)?|повідомлення(?: під час дзвінка)?|сообщения(?: в чате)?)$/iu;
const CHAT_UNSAFE_LABEL = /allow|дозволити|разрешить/iu;

export function isHostOnlyChatHeading(heading) {
  return /^(?:Повідомлення від організатора|Messages from the host|Сообщения от организатора)$/iu.test(String(heading ?? "").replace(/\s+/gu, " ").trim());
}

async function hasOpenChatPanel(page) {
  const headings = page.locator('h1, h2, h3, [role="heading"], [role="complementary"], [role="dialog"], [role="region"]');
  for (let index = 0, count = await headings.count(); index < count; index += 1) {
    const heading = headings.nth(index);
    if (!await heading.isVisible().catch(() => false)) continue;
    const label = await heading.evaluate(element => element.getAttribute("aria-label") || element.textContent || "").catch(() => "");
    if (isHostOnlyChatHeading(label) || CHAT_PANEL_HEADING.test(String(label).trim())) return true;
  }
  return false;
}

export function normalizeChatControlLabel(label) {
  const clean = String(label ?? "").replace(/\s+/gu, " ").trim().replace(/\s*\([^)]*\)\s*$/u, "");
  const stripGlyphs = text => text.replace(/^(?:(?:chat_bubble|forum|comment)\s*)+/iu, "")
    .replace(/(?:\s*(?:chat_bubble|forum|comment))+$/iu, "").trim();
  const base = stripGlyphs(clean);
  // "chat" is both a glyph and a real label: prefer a complete semantic label.
  const candidates = new Set([base]);
  for (const candidate of candidates) {
    if (CHAT_OPEN_LABEL.test(candidate) || CHAT_CLOSE_LABEL.test(candidate) || CHAT_COMPOSER_LABEL.test(candidate)) return candidate;
    if (/^chat/iu.test(candidate)) candidates.add(stripGlyphs(candidate.slice(4)));
    if (/chat$/iu.test(candidate)) candidates.add(stripGlyphs(candidate.slice(0, -4)));
  }
  return base;
}

export function isChatComposerLabel(label) {
  return CHAT_COMPOSER_LABEL.test(normalizeChatControlLabel(label));
}

export function chatControlKindFromLabel(label) {
  const clean = normalizeChatControlLabel(label);
  if (CHAT_OPEN_LABEL.test(clean)) return "open";
  if (CHAT_COMPOSER_LABEL.test(clean)) return "input";
  if (/^(?:send|надіслати|отправить)$/iu.test(clean)) return "send";
  return null;
}

export function chatControlKindFromSnapshot({ labels = [], role = "", tagName = "", editable = false, panelHeadings = [], checked = null } = {}) {
  if (checked !== null || /^(?:switch|checkbox|menuitemcheckbox|menuitemradio)$/iu.test(role) || labels.some(label => CHAT_UNSAFE_LABEL.test(label ?? ""))) return null;
  const input = tagName === "TEXTAREA" || editable || role === "textbox";
  if (input) {
    if (labels.some(isChatComposerLabel)) return "input";
    return tagName === "TEXTAREA" && panelHeadings.some(heading => CHAT_PANEL_HEADING.test(normalizeChatControlLabel(heading))) ? "input" : null;
  }
  if (labels.some(label => CHAT_CLOSE_LABEL.test(normalizeChatControlLabel(label)))) return "close";
  if (labels.some(label => CHAT_OPEN_LABEL.test(normalizeChatControlLabel(label)))) return "open";
  return labels.some(label => isChatComposerLabel(label) || chatControlKindFromLabel(label) === "send") ? "send" : null;
}

export function meetChatShortcut(platform = process.platform) {
  return platform === "darwin" ? "Meta+Control+c" : "Control+Alt+c";
}

export function sanitizeChatDiagnosticLabels(snapshots = []) {
  const labels = new Set();
  for (const snapshot of snapshots) {
    const label = String(snapshot?.ariaLabel || snapshot?.tooltip || snapshot?.title || "")
      .replace(/[\u0000-\u001f\u007f-\u009f]/gu, " ").replace(/\s+/gu, " ").trim().slice(0, 40);
    if (label) labels.add(label);
    if (labels.size === 40) break;
  }
  return [...labels];
}

export function splitChatMessage(text, max = 500) {
  let remaining = String(text ?? "").trim();
  const limit = Number.isFinite(max) ? Math.max(1, Math.floor(max)) : 500;
  const messages = [];
  while (remaining.length > limit) {
    const head = remaining.slice(0, limit + 1);
    const sentences = [...head.matchAll(/[.!?…](?:\s+|$)/gu)].filter(match => match.index < limit);
    let cut = sentences.at(-1)?.index;
    if (cut !== undefined) cut += 1;
    else cut = head.search(/\s+\S*$/u);
    if (!cut || cut < 0) cut = limit;
    // Avoid splitting a UTF-16 surrogate pair in long unbroken text.
    if (cut > 1 && /[\uD800-\uDBFF]/u.test(remaining[cut - 1])) cut -= 1;
    messages.push(remaining.slice(0, cut).trim());
    remaining = remaining.slice(cut).trim();
  }
  if (remaining) messages.push(remaining);
  return messages;
}

async function chatControlSnapshot(control) {
  return control.evaluate(element => {
    const attributes = node => [node.getAttribute("aria-label"), node.getAttribute("data-tooltip"), node.getAttribute("title")];
    const input = element.matches('textarea, [contenteditable="true"], [role="textbox"]');
    const labels = [...attributes(element), element.getAttribute("placeholder")];
    if (!input) {
      labels.push(element.textContent);
      const parent = element.parentElement?.closest('button, [role="button"]');
      if (parent) labels.push(...attributes(parent));
      for (const child of element.querySelectorAll('[aria-label], [role="button"]')) labels.push(...attributes(child));
    }
    const panel = input ? element.closest('[role="complementary"], [role="dialog"], [role="region"], [aria-label="Бічна панель"], [aria-label="Side panel"], [aria-label="Боковая панель"]') : null;
    return {
      labels, tagName: element.tagName, role: element.getAttribute("role") ?? "",
      editable: element.isContentEditable, checked: element.getAttribute("aria-checked"),
      jsname: element.getAttribute("jsname"), pressed: element.getAttribute("aria-pressed"),
      panelHeadings: panel ? [...panel.querySelectorAll('h1, h2, h3, [role="heading"]')].map(heading => heading.textContent?.trim()) : [],
    };
  });
}

async function findChatControl(page, kind, { menu = false } = {}) {
  const controls = page.locator(kind === "input"
    ? 'textarea, [contenteditable="true"], [role="textbox"]'
    : menu ? '[role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"]' : 'button, [role="button"]');
  let match = null;
  for (let i = 0, count = await controls.count(); i < count; i += 1) {
    const control = controls.nth(i);
    if (!await control.isVisible().catch(() => false)) continue;
    const snapshot = await chatControlSnapshot(control).catch(() => null);
    if (!snapshot || chatControlKindFromSnapshot(snapshot) !== kind) continue;
    if (kind === "open" && (snapshot.jsname || snapshot.pressed !== null && snapshot.pressed !== undefined)) return control;
    match ??= control;
  }
  return match;
}

async function pollChatInput(page, cancelled) {
  for (let attempt = 0; attempt < 6 && !cancelled(); attempt += 1) {
    const input = await findChatControl(page, "input");
    if (input) return input;
    await page.waitForTimeout(200);
  }
  return null;
}

async function openMeetChat(page, cancelled) {
  const opener = await findChatControl(page, "open");
  const alreadyOpen = opener && (await opener.getAttribute("aria-expanded") === "true" || await opener.getAttribute("aria-pressed") === "true") || await findChatControl(page, "close") || await hasOpenChatPanel(page);
  if (cancelled()) return {};
  if (opener && !await opener.isEnabled()) return { disabled: true };
  if (cancelled()) return {};
  if (opener || alreadyOpen) {
    if (!alreadyOpen) await opener.click({ timeout: 1500 }).catch(() => {});
    const input = await pollChatInput(page, cancelled);
    // An expanded control must never be toggled closed by a fallback shortcut.
    if (input || cancelled()) return { input };
    if (alreadyOpen || await hasOpenChatPanel(page) ||
      opener && (await opener.getAttribute("aria-expanded") === "true" || await opener.getAttribute("aria-pressed") === "true")) return { disabled: true };
  }
  await page.keyboard.press(meetChatShortcut()).catch(() => {});
  let input = await pollChatInput(page, cancelled);
  if (input || cancelled()) return { input };
  if (await hasOpenChatPanel(page)) return { disabled: true };
  const more = await findChatOverflowControl(page);
  if (!more || cancelled()) return {};
  let selectedChat = false;
  try {
    await more.click({ timeout: 1500 });
    for (let attempt = 0; attempt < 6 && !cancelled(); attempt += 1) {
      const item = await findChatControl(page, "open", { menu: true });
      if (cancelled()) return {};
      if (item) {
        await item.click({ timeout: 1500 });
        selectedChat = true;
        input = await pollChatInput(page, cancelled);
        return input || cancelled() ? { input } : { disabled: true };
      }
      await page.waitForTimeout(200);
    }
    return {};
  } finally {
    if (!input && !selectedChat) await page.keyboard.press("Escape").catch(() => {});
  }
}

async function findChatOverflowControl(page) {
  const controls = page.locator('button, [role="button"]');
  for (let i = 0, count = await controls.count(); i < count; i += 1) {
    const control = controls.nth(i);
    if (!await control.isVisible().catch(() => false)) continue;
    const snapshot = await chatControlSnapshot(control).catch(() => null);
    if (snapshot?.labels.some(label => /^(?:more options|meeting tools|більше варіантів|інші опції|інструменти для проведення зустрічей|другие параметры|ещё|еще|ще)$/iu.test(normalizeChatControlLabel(label)))) return control;
  }
  return null;
}

async function findHandControl(page) {
  const controls = page.locator('button, [role="button"]');
  const count = await controls.count();
  for (let index = 0; index < count; index += 1) {
    const control = controls.nth(index);
    if (!await control.isVisible()) continue;
    const labels = await control.evaluate((element) => [
      element.getAttribute("aria-label"), element.getAttribute("data-tooltip"),
      element.getAttribute("title"), element.textContent,
    ]);
    const state = labels.map(handControlStateFromLabel).find(Boolean);
    if (state) return { control, state };
  }
  return null;
}

async function anyVisible(locator) {
  for (let i = 0, count = await locator.count(); i < count; i += 1) {
    if (await locator.nth(i).isVisible().catch(() => false)) return true;
  }
  return false;
}

async function hasCallToolbar(page) {
  return anyVisible(page.getByRole("button", {
    name: /^(?:Leave call|Hang up|End call|Завершити дзвінок|Завершити виклик|Покинути дзвінок|Вийти з дзвінка|Завершить звонок|Покинуть звонок)(?:\s*\([^)]*\))?$/iu,
  }));
}

async function captionsAreEnabled(page) {
  return Boolean(await findCaptionControl(page, "on")) || anyVisible(page.getByRole("region", {
    name: /^(?:Субтитри|Captions|Субтитры)$/iu,
  }));
}

export function createCaptionWatchdog(page, logger = {}, { now = Date.now, onState = () => {} } = {}) {
  let busy = false, stopped = false, successLogged = false;
  let nextAttempt = 0, failures = 0, lastWarning = -Infinity;
  const report = (state) => {
    if (stopped) return;
    onState(state);
    if (state === "on") {
      failures = 0;
      nextAttempt = 0;
      if (!successLogged) logger.info?.("[meet][captions] enabled");
      successLogged = true;
    }
  };
  const warn = () => {
    if (stopped || now() - lastWarning < 60_000) return;
    lastWarning = now();
    logger.warn?.("[meet][captions] enablement failed: captions not confirmed; watchdog will retry");
  };
  return {
    stop() { stopped = true; },
    async check() {
      if (busy || stopped) return;
      busy = true;
      try {
        if (!await hasCallToolbar(page)) { report("unknown"); return; }
        if (await captionsAreEnabled(page)) { report("on"); return; }
        report("unknown");
        if (now() < nextAttempt || stopped) return;
        // Reserve the next retry even if the page disappears during enablement.
        nextAttempt = now() + Math.min(30_000, 5000 * 2 ** Math.min(failures++, 3));
        const state = await ensureMeetCaptions(page, {});
        report(state);
        if (state !== "on") warn();
      } catch {
        report("unknown");
        warn();
      } finally {
        busy = false;
      }
    },
  };
}

async function ensureMeetCaptions(page, logger = {}) {
  if (!await hasCallToolbar(page)) return "unknown";
  const enabled = async (closePopup = false) => {
    if (closePopup) await page.keyboard.press("Escape").catch(() => {});
    logger.info?.("[meet][captions] enabled");
    return "on";
  };
  const waitUntilEnabled = async () => {
    for (let attempt = 0; attempt < 6; attempt += 1) {
      if (await captionsAreEnabled(page)) return true;
      await page.waitForTimeout(150);
    }
    return false;
  };
  if (await captionsAreEnabled(page)) return enabled();

  const popup = await findCaptionControl(page, "popup-opener");
  if (popup) {
    if (await popup.getAttribute("aria-expanded") !== "true") await popup.click({ timeout: 1500 }).catch(() => {});
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const turnOn = await findCaptionControl(page, "off", { dialog: true });
      if (turnOn) {
        await turnOn.click({ timeout: 1500 }).catch(() => {});
        break;
      }
      await page.waitForTimeout(150);
    }
    if (await waitUntilEnabled()) return enabled(true);
    await page.keyboard.press("Escape").catch(() => {});
  } else {
    const offControl = await findCaptionControl(page, "off");
    if (offControl) {
      await offControl.click({ timeout: 1500 }).catch(() => {});
      if (await waitUntilEnabled()) return enabled();
    }
  }

  // Keyboard shortcuts must not insert text into an open chat composer.
  const focused = await page.evaluate(() => {
    document.activeElement?.blur();
    const body = document.body;
    const tabIndex = body.getAttribute("tabindex");
    body.setAttribute("tabindex", "-1");
    body.focus();
    const focused = document.activeElement === body;
    if (tabIndex === null) body.removeAttribute("tabindex");
    else body.setAttribute("tabindex", tabIndex);
    return focused;
  }).catch(() => false);
  if (focused) {
    // Recheck after focusing, in case the earlier click took effect late.
    if (!await hasCallToolbar(page)) return "unknown";
    if (await captionsAreEnabled(page)) return enabled();
    await page.keyboard.press("c").catch(() => {});
    if (await waitUntilEnabled()) return enabled(true);
  }

  logger.warn?.("[meet][captions] enablement failed: no enabled caption control was detected after click and keyboard fallback");
  return "unknown";
}

async function matchingControl(page, name, { requireVisible = true } = {}) {
  const candidates = [
    page.getByRole("button", { name, exact: false }),
    page.getByText(name, { exact: true }),
  ];
  for (const matches of candidates) {
    const count = await matches.count();
    for (let index = 0; index < count; index += 1) {
      const candidate = matches.nth(index);
      if (!requireVisible || (await candidate.isVisible().catch(() => false))) return candidate;
    }
  }
  return null;
}

async function clickButton(page, names, { timeoutMs = 2_000 } = {}) {
  for (const name of names) {
    try {
      const control = await matchingControl(page, name);
      if (control) {
        await control.click({ timeout: timeoutMs });
        return true;
      }
    } catch {
      // Meet changes labels frequently; try the next accessible label.
    }
  }
  return false;
}

async function waitForButton(page, names, timeoutMs, { requireVisible = true } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    for (const name of names) {
      const control = await matchingControl(page, name, { requireVisible });
      if (control) return control;
    }
    await page.waitForTimeout(500);
  }
  return null;
}

async function clickDomControl(page, names) {
  return page.evaluate((labels) => {
    const controls = [...document.querySelectorAll('button, [role="button"]')];
    const control = controls.find((element) => {
      const text = [
        element.getAttribute("aria-label"),
        element.getAttribute("data-tooltip"),
        element.textContent,
      ]
        .filter(Boolean)
        .join(" ")
        .replace(/\s+/g, " ")
        .trim();
      return labels.some((label) => text.includes(label));
    });
    if (!control) return false;
    control.click();
    return true;
  }, names);
}

async function waitAndClickDomControl(page, names, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await clickDomControl(page, names)) return true;
    await page.waitForTimeout(500);
  }
  return false;
}

export function meetingJoinStateFromSnapshot({ bodyText = "", controlTokens = [] } = {}) {
  const tokens = new Set(controlTokens.map((token) => String(token).trim().toLowerCase()));
  const hasEndCall = tokens.has("call_end");
  const hasMediaControl = [
    "mic",
    "mic_off",
    "videocam",
    "videocam_off",
    "present_to_all",
    "closed_caption",
    "closed_caption_off",
  ].some((token) => tokens.has(token));

  if (hasEndCall && hasMediaControl) return "in-call";

  const text = String(bodyText).replace(/\s+/g, " ").trim();
  const waitingForAdmission = [
    /wait(?:ing)? for (?:the )?(?:host|organizer).*?(?:let|allow).*?(?:join|into)/i,
    /you(?:'|’)ll join (?:the )?call when someone lets you in/i,
    /зачекайте,? доки організатор(?: зустрічі)?.*?дозволить вам приєднатися(?: до дзвінка)?/iu,
    /очікуйте,? доки організатор(?: зустрічі)?.*?дозволить вам приєднатися(?: до дзвінка)?/iu,
    /подождите,? пока организатор(?: встречи)?.*?разрешит вам присоединиться(?: к звонку)?/iu,
  ].some((pattern) => pattern.test(text));

  if (waitingForAdmission) return "waiting-admission";
  if (
    /Meeting details/i.test(text) && /Share screen/i.test(text)
    || /Відомості про зустріч/iu.test(text) && /Показати екран/iu.test(text)
    || /Сведения о встрече/iu.test(text) && /Показать экран/iu.test(text)
  ) return "in-call";

  return "unknown";
}

async function meetingJoinState(page) {
  const snapshot = await page.evaluate(() => {
    const stableTokens = new Set([
      "call_end",
      "mic",
      "mic_off",
      "videocam",
      "videocam_off",
      "present_to_all",
      "closed_caption",
      "closed_caption_off",
    ]);
    const controlTokens = [];
    const controls = document.querySelectorAll('button, [role="button"]');

    for (const control of controls) {
      const descendants = control.querySelectorAll("i, span, [aria-hidden='true']");
      for (const descendant of descendants) {
        const token = descendant.textContent?.trim().toLowerCase();
        if (stableTokens.has(token)) controlTokens.push(token);
      }
    }

    return {
      bodyText: document.body?.innerText ?? "",
      controlTokens,
    };
  });

  return meetingJoinStateFromSnapshot(snapshot);
}

async function pageIsInCall(page) {
  return (await meetingJoinState(page)) === "in-call";
}

async function waitForHostAdmission(page, logger, timeoutMs = HOST_ADMISSION_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs;
  let loggedWaiting = false;

  while (Date.now() < deadline) {
    const state = await meetingJoinState(page);
    if (state === "in-call") return true;
    if (state === "waiting-admission" && !loggedWaiting) {
      logger.info?.("[meet] waiting for host admission (up to 3 minutes)");
      loggedWaiting = true;
    }
    await page.waitForTimeout(500);
  }

  return false;
}

export function meetingPopulationFromSnapshot({ bodyText = "", ariaLabels = [] } = {}) {
  const body = String(bodyText).replace(/\s+/g, " ").trim();
  const labels = ariaLabels.map((label) => String(label).replace(/\s+/g, " ").trim());
  const ended = /\b(?:you left the meeting|meeting (?:has )?ended|return to home screen)\b/i.test(body);
  const alone = /\b(?:no one else is here|you(?:'re| are) the only one here|waiting for others to join)\b/i.test(body);
  let participantCount = null;
  for (const label of labels) {
    const match = label.match(/\b(?:participants?|people|show everyone)\s*(?:[:(]\s*)?(\d+)\s*\)?/i)
      ?? label.match(/\b(\d+)\s+(?:participants?|people)\b/i);
    if (match) participantCount = Math.max(participantCount ?? 0, Number(match[1]));
  }
  return { ended, alone, participantCount };
}

export function nextMeetingPresence(
  { seenOthers = false, aloneSince = null } = {},
  { ended = false, alone = false, participantCount = null } = {},
  { now = Date.now(), timeoutMs = 5 * 60_000 } = {},
) {
  if (ended) {
    return { seenOthers, aloneSince, shouldLeave: true, reason: "meeting-ended" };
  }
  if (!alone && (participantCount ?? 0) > 1) {
    return { seenOthers: true, aloneSince: null, shouldLeave: false, reason: null };
  }
  const aloneNow = alone || (seenOthers && participantCount === 1);
  if (!seenOthers || !aloneNow) {
    return { seenOthers, aloneSince: null, shouldLeave: false, reason: null };
  }
  const startedAt = aloneSince ?? now;
  const shouldLeave = now - startedAt >= timeoutMs;
  return {
    seenOthers,
    aloneSince: startedAt,
    shouldLeave,
    reason: shouldLeave ? "last-participant-left" : null,
  };
}

export class BrowserMeetTransport {
  constructor({
    meetingUrl,
    displayName,
    profileDir,
    headless = false,
    browserChannel = "chrome",
    admissionTimeoutMs = HOST_ADMISSION_TIMEOUT_MS,
    aloneTimeoutMs = 5 * 60_000,
    presenceCheckIntervalMs = 5_000,
    logger = console,
    onAudio,
    onCaption,
    onAlone,
    onStatus,
    onFatal,
    autoReconnect = true,
    maxReconnectAttempts = 8,
  }) {
    this.meetingUrl = meetingUrl;
    this.displayName = displayName;
    this.profileDir = path.resolve(profileDir);
    this.headless = headless;
    this.browserChannel = browserChannel;
    this.admissionTimeoutMs = Math.min(admissionTimeoutMs, HOST_ADMISSION_TIMEOUT_MS);
    this.aloneTimeoutMs = aloneTimeoutMs;
    this.presenceCheckIntervalMs = presenceCheckIntervalMs;
    this.logger = logger;
    this.onAudio = onAudio;
    this.onCaption = onCaption;
    this.onAlone = onAlone;
    this.onStatus = onStatus;
    this.onFatal = onFatal;
    this.autoReconnect = autoReconnect;
    this.maxReconnectAttempts = maxReconnectAttempts;
    this.context = null;
    this.page = null;
    this.handRaised = false;
    this.handQueue = Promise.resolve();
    this.chatQueue = Promise.resolve();
    this.chatGeneration = 0;
    this.chatDisabled = false;
    this.chatDiagnosticsLogged = false;
    this.presenceTimer = null;
    this.seenOthers = false;
    this.aloneSince = null;
    this.aloneTriggered = false;
    this.intentionalClose = false;
    this.hasJoined = false;
    this.reconnectAttempts = 0;
    this.reconnectTimer = null;
    this.reconnecting = false;
    this.presenceCheckPending = false;
    this.captionState = "unknown";
    this.captionWatchdog = null;
    this.captionWatchdogTimer = null;
    this.audioFrames = 0;
    this.audibleFrames = 0;
    this.receivedCaptions = 0;
    this.mediaDiagnosticTimer = null;
    this.lastMediaDiagnosticCode = null;
  }

  async #checkPresence() {
    if (!this.page || this.page.isClosed() || this.aloneTriggered || this.presenceCheckPending) return;
    this.presenceCheckPending = true;
    try {
      const snapshot = await this.page.evaluate(() => {
        if (!document.body) return { bodyText: "", ariaLabels: [] };
        const signalPattern = /\b(?:you left the meeting|meeting (?:has )?ended|return to home screen|no one else is here|you(?:'re| are) the only one here|waiting for others to join)\b/i;
        const signals = [];
        const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
        let inspected = 0;
        while (signals.length < 20 && inspected < 20_000) {
          const node = walker.nextNode();
          if (!node) break;
          inspected += 1;
          const text = String(node.nodeValue ?? "").replace(/\s+/g, " ").trim();
          if (text.length <= 160 && signalPattern.test(text)) signals.push(text);
        }
        const ariaLabels = [];
        const labeled = document.querySelectorAll(
          '[aria-label*="participant" i], [aria-label*="people" i], [aria-label*="everyone" i]',
        );
        for (let index = 0; index < labeled.length && ariaLabels.length < 100; index += 1) {
          const label = labeled[index].getAttribute("aria-label");
          if (label && label.length <= 200) ariaLabels.push(label);
        }
        return { bodyText: signals.join(" "), ariaLabels };
      }).catch(() => null);
      if (!snapshot) return;
      const now = Date.now();
      const next = nextMeetingPresence(
        { seenOthers: this.seenOthers, aloneSince: this.aloneSince },
        meetingPopulationFromSnapshot(snapshot),
        { now, timeoutMs: this.aloneTimeoutMs },
      );
      this.seenOthers = next.seenOthers;
      this.aloneSince = next.aloneSince;
      if (!next.shouldLeave) return;
      this.aloneTriggered = true;
      await this.onAlone?.({
        reason: next.reason,
        aloneForMs: next.aloneSince === null ? 0 : now - next.aloneSince,
      });
    } finally {
      this.presenceCheckPending = false;
    }
  }

  #startPresenceMonitor() {
    if (!this.onAlone || this.aloneTimeoutMs <= 0) return;
    clearInterval(this.presenceTimer);
    this.presenceTimer = setInterval(() => {
      this.#checkPresence().catch((error) => {
        this.logger.warn?.(`[meet] presence check failed: ${error.message}`);
      });
    }, this.presenceCheckIntervalMs);
    this.presenceTimer.unref?.();
  }

  #startMediaDiagnostics() {
    clearInterval(this.mediaDiagnosticTimer);
    this.lastMediaDiagnosticCode = null;
    let lastAudioCode = null;
    this.mediaDiagnosticTimer = setInterval(async () => {
      if (!this.page || this.page.isClosed()) return;
      const extraction = await this.page.evaluate(() => ({
        ...window.__meetingAgentCaptionStats,
        audio: window.__meetingAgentAudioDiagnostics?.(true),
      }))
        .catch(() => ({}));
      const audioHealth = audioHealthFromSnapshot(extraction.audio);
      if (lastAudioCode !== audioHealth.code || audioHealth.code !== "healthy-audio") {
        this.logger.info?.(`[meet][audio:${audioHealth.code}] ${audioHealth.message}; ${JSON.stringify(extraction.audio ?? {})}`);
      }
      lastAudioCode = audioHealth.code;
      const health = captionHealthFromSnapshot({
        captionState: this.captionState,
        audioFrames: this.audioFrames,
        audibleFrames: this.audibleFrames,
        observedTextNodes: extraction.observedTextNodes ?? 0,
        emittedCaptions: Math.max(this.receivedCaptions, extraction.emittedCaptions ?? 0),
      });
      if (health.code === this.lastMediaDiagnosticCode) return;
      this.lastMediaDiagnosticCode = health.code;
      const details = `audioFrames=${this.audioFrames} audibleFrames=${this.audibleFrames} observedText=${extraction.observedTextNodes ?? 0} captions=${this.receivedCaptions}`;
      if (health.code === "healthy") {
        this.logger.info?.(`[meet][diagnostic] ${health.message}; ${details}`);
        return;
      }
      this.logger.warn?.(`[meet][diagnostic:${health.code}] ${health.message}; ${details}`);
    }, 10_000);
    this.mediaDiagnosticTimer.unref?.();
  }

  async join() {
    this.intentionalClose = false;
    await this.#joinOnce();
    this.hasJoined = true;
    this.reconnectAttempts = 0;
    await this.onStatus?.({ state: "joined" });
  }

  #scheduleReconnect(reason) {
    if (
      this.intentionalClose || !this.autoReconnect || !this.hasJoined ||
      this.reconnectTimer || this.reconnecting
    ) return;
    const attempt = ++this.reconnectAttempts;
    if (attempt > this.maxReconnectAttempts) {
      this.onStatus?.({ state: "failed", reason });
      this.onFatal?.(new Error(`Google Meet browser recovery failed after ${this.maxReconnectAttempts} attempts`));
      return;
    }
    const delay = Math.min(30_000, 1_000 * (2 ** Math.min(attempt - 1, 5)));
    this.onStatus?.({ state: "reconnecting", reason, attempt, delayMs: delay });
    this.logger.warn?.(`[meet] browser disconnected; rejoining in ${delay}ms (attempt ${attempt})`);
    this.reconnectTimer = setTimeout(async () => {
      this.reconnectTimer = null;
      this.reconnecting = true;
      let recovered = false;
      try {
        await this.#joinOnce();
        recovered = true;
        this.reconnectAttempts = 0;
        await this.onStatus?.({ state: "joined", recovered: true });
      } catch (error) {
        this.logger.warn?.(`[meet] rejoin failed: ${error.message}`);
        await this.context?.close().catch(() => {});
        this.context = null;
        this.page = null;
      } finally {
        this.reconnecting = false;
      }
      if (!recovered) this.#scheduleReconnect("rejoin-failed");
    }, delay);
    this.reconnectTimer.unref?.();
  }

  async #joinOnce() {
    clearInterval(this.captionWatchdogTimer);
    this.captionWatchdog?.stop();
    this.handRaised = false;
    this.captionState = "unknown";
    this.audioFrames = 0;
    this.audibleFrames = 0;
    this.receivedCaptions = 0;
    const launchOptions = {
      headless: this.headless,
      args: [...MEET_BROWSER_ARGS],
      viewport: { width: 1280, height: 850 },
      permissions: ["microphone"],
    };
    if (this.browserChannel && this.browserChannel !== "chromium") {
      launchOptions.channel = this.browserChannel;
    }
    const launchedContext = await chromium.launchPersistentContext(this.profileDir, launchOptions);
    this.context = launchedContext;
    launchedContext.once("close", () => {
      if (this.context !== launchedContext) return;
      this.context = null;
      this.page = null;
      clearInterval(this.presenceTimer);
      this.presenceTimer = null;
      clearInterval(this.mediaDiagnosticTimer);
      this.mediaDiagnosticTimer = null;
      clearInterval(this.captionWatchdogTimer);
      this.captionWatchdog?.stop();
      this.#scheduleReconnect("browser-closed");
    });
    await this.context.addInitScript({ content: AUDIO_BRIDGE_SCRIPT });
    await this.context.exposeFunction("__meetingAgentAudioIn", async (base64Pcm) => {
      const pcm = Buffer.from(base64Pcm, "base64");
      this.audioFrames += 1;
      for (let offset = 0; offset + 1 < pcm.length; offset += 2) {
        if (Math.abs(pcm.readInt16LE(offset)) < 256) continue;
        this.audibleFrames += 1;
        break;
      }
      await this.onAudio?.(pcm);
    });
    await this.context.exposeFunction("__meetingAgentCaptionIn", async (caption) => {
      this.seenOthers = true;
      this.aloneSince = null;
      this.receivedCaptions += 1;
      this.logger.debug?.(
        `[meet][captions] received speech caption #${this.receivedCaptions} (${caption.text.length} chars)`,
      );
      await this.onCaption?.(caption);
    });
    await this.context.exposeFunction("__meetingAgentPeerIn", async () => {
      this.seenOthers = true;
      this.aloneSince = null;
    });
    const restoredPages = this.context.pages();
    this.page = restoredPages[0] ?? (await this.context.newPage());
    for (const stalePage of restoredPages.slice(1)) {
      await stalePage.close().catch(() => {});
    }
    this.page.on("console", (message) => {
      if (message.text().includes("[meeting-agent]")) this.logger.debug?.(message.text());
    });
    this.page.on("pageerror", (error) => this.logger.error?.(`[meet] ${error.message}`));
    this.page.on("crash", () => {
      this.logger.warn?.("[meet] renderer crashed");
      launchedContext.close().catch(() => {});
    });

    await this.page.goto(this.meetingUrl, { waitUntil: "domcontentloaded", timeout: 60_000 });
    await this.page.evaluate((displayName) => {
      window.__meetingAgentDisplayName = displayName;
    }, this.displayName);
    for (const selector of [
      'input[aria-label="Your name"]',
      'input[placeholder="Your name"]',
      'input[type="text"]',
    ]) {
      const input = this.page.locator(selector).first();
      if ((await input.count()) && (await input.isVisible().catch(() => false))) {
        await input.fill(this.displayName);
        break;
      }
    }

    await clickDomControl(this.page, ["Continue without microphone and camera"]);
    await clickDomControl(this.page, ["Not now"]);
    await clickDomControl(this.page, ["Turn off camera"]);
    await clickDomControl(this.page, ["Turn on microphone"]);
    const joinNames = [
      "Switch here",
      "Join here too",
      "Ask to join",
      "Join now",
      "Join meeting",
      "Rejoin",
      "Надіслати запит на приєднання",
      "Попросити приєднатися",
      "Приєднатися",
      "Попросить разрешения присоединиться",
      "Присоединиться",
    ];
    let admitted = await pageIsInCall(this.page);
    let state = admitted ? "in-call" : await meetingJoinState(this.page);

    if (!admitted && state === "waiting-admission") {
      admitted = await waitForHostAdmission(this.page, this.logger, this.admissionTimeoutMs);
    }

    if (!admitted && state !== "waiting-admission") {
      const join = await waitForButton(this.page, joinNames, 15_000);
      if (!join) {
        state = await meetingJoinState(this.page);
        if (state === "in-call") admitted = true;
        else if (state === "waiting-admission") {
          admitted = await waitForHostAdmission(this.page, this.logger, this.admissionTimeoutMs);
        } else {
          const pageText = (await this.page.locator("body").innerText()).replace(/\s+/g, " ").slice(0, 500);
          throw new Error(`Google Meet join button was not found. Page: ${pageText}`);
        }
      } else {
        await join.click({ force: true });
        admitted = await waitForHostAdmission(this.page, this.logger, this.admissionTimeoutMs);
      }
    }

    if (!admitted) {
      throw new Error("Google Meet host did not admit the bot within 3 minutes");
    }
    const cameraIsOn = await matchingControl(this.page, "Turn off camera", {
      requireVisible: false,
    });
    if (cameraIsOn) {
      await this.page.keyboard.press("Meta+e");
      await this.page.waitForTimeout(500);
    }
    const cameraStillOn = await matchingControl(this.page, "Turn off camera", {
      requireVisible: false,
    });
    if (cameraStillOn) throw new Error("Google Meet camera could not be turned off");
    await this.page.evaluate(() => window.__meetingAgentStartCapture());
    await this.page.evaluate(() => window.__meetingAgentStartCaptions());
    this.captionWatchdog = createCaptionWatchdog(this.page, this.logger, {
      onState: state => { this.captionState = state; },
    });
    await this.captionWatchdog.check();
    this.captionWatchdogTimer = setInterval(() => void this.captionWatchdog.check(), 5000);
    this.captionWatchdogTimer.unref?.();
    const sampleRate = await this.page.evaluate(() => window.__meetingAgentSampleRate);
    if (sampleRate !== AUDIO_SAMPLE_RATE) {
      throw new Error(`Chromium opened audio at ${sampleRate} Hz; ${AUDIO_SAMPLE_RATE} Hz is required`);
    }
    this.#startPresenceMonitor();
    this.#startMediaDiagnostics();
  }

  async playAudio(pcmBytes, sampleRate = AUDIO_SAMPLE_RATE) {
    if (!this.page || this.page.isClosed()) return false;
    await this.page.evaluate(
      ({ base64Pcm, sampleRate }) => window.__meetingAgentPlayPcm(base64Pcm, sampleRate),
      { base64Pcm: Buffer.from(pcmBytes).toString("base64"), sampleRate },
    );
    return true;
  }

  async expectAgentSpeech(text, ttlMs = 30_000) {
    if (!this.page || this.page.isClosed()) return;
    const clean = String(text ?? "").replace(/\s+/g, " ").trim();
    if (!clean) return;
    await this.page.evaluate(({ text, expiresAt }) => {
      window.__meetingAgentExpectedSpeech = window.__meetingAgentExpectedSpeech ?? [];
      window.__meetingAgentExpectedSpeech.push({ text, expiresAt });
      if (window.__meetingAgentExpectedSpeech.length > 12) {
        window.__meetingAgentExpectedSpeech.splice(0, window.__meetingAgentExpectedSpeech.length - 12);
      }
    }, { text: clean, expiresAt: Date.now() + ttlMs });
  }

  async clearPlayback() {
    if (!this.page || this.page.isClosed()) return;
    await this.page.evaluate(() => window.__meetingAgentClearPlayback());
  }

  async raiseHand() {
    return this.#setHandRaised(true);
  }

  #setChatDisabled(disabled) {
    if (this.chatDisabled === disabled) return;
    this.chatDisabled = disabled;
    if (disabled) this.logger.warn?.('[meet] chat disabled by host: ask the host to turn on "Дозволити учасникам надсилати повідомлення" (Allow participants to send messages)');
    else this.logger.info?.("[meet] chat available again");
  }

  async #logChatDiagnostics() {
    if (this.chatDiagnosticsLogged) return;
    this.chatDiagnosticsLogged = true;
    const snapshots = [];
    try {
      const controls = this.page?.locator('button, [role="button"]');
      for (let i = 0, count = controls ? await controls.count() : 0; i < count; i += 1) {
        const control = controls.nth(i);
        if (!await control.isVisible().catch(() => false)) continue;
        const snapshot = await control.evaluate(element => ({
          ariaLabel: element.getAttribute("aria-label"),
          tooltip: element.getAttribute("data-tooltip"),
          title: element.getAttribute("title"),
        })).catch(() => null);
        if (snapshot) snapshots.push(snapshot);
        if (sanitizeChatDiagnosticLabels(snapshots).length === 40) break;
      }
    } catch {
      // The page may already be closed; still emit one bounded diagnostic line.
    }
    try {
      this.logger.warn?.(`[meet] chat diagnostics: buttons=${JSON.stringify(sanitizeChatDiagnosticLabels(snapshots))}`);
    } catch { /* Diagnostics must never escape into the runtime. */ }
  }

  async sendChatMessage(text, { signal } = {}) {
    const generation = this.chatGeneration;
    const cancelled = () => signal?.aborted || this.intentionalClose || generation !== this.chatGeneration;
    this.chatQueue = this.chatQueue.then(async () => {
      if (cancelled()) return false;
      const messages = splitChatMessage(text);
      if (!messages.length) return false;
      if (!this.page || this.page.isClosed()) throw new Error("meeting page unavailable");
      let input = await findChatControl(this.page, "input");
      if (!input) {
        const opened = await openMeetChat(this.page, cancelled);
        if (cancelled()) return false;
        if (opened.disabled) {
          this.#setChatDisabled(true);
          return false;
        }
        input = opened.input;
        if (!input) throw new Error("chat control unavailable");
      }
      if (cancelled()) return false;
      // Playwright's isEnabled includes native disabled and aria-disabled.
      // Inspect the composer on every send; meeting messages are not notices.
      const disabled = !input || !await input.isEnabled() || !await input.isEditable();
      this.#setChatDisabled(disabled);
      if (disabled) {
        return false;
      }
      for (const message of messages) {
        if (cancelled()) return false;
        await input.fill(message, { timeout: 1500 });
        const send = await findChatControl(this.page, "send");
        if (cancelled()) return false;
        let sent = false;
        if (send) {
          for (let attempt = 0; attempt < 15 && !cancelled(); attempt += 1) {
            if (await send.isEnabled().catch(() => false)) {
              if (cancelled()) return false;
              sent = await send.click({ timeout: 1500 }).then(() => true, () => false);
              break;
            }
            await this.page.waitForTimeout(100);
          }
        }
        if (cancelled()) return false;
        if (!sent) await input.press("Enter", { timeout: 1500 });
      }
      return !cancelled();
    }).catch(async error => {
      if (cancelled()) return false;
      this.logger.warn?.(`[meet] chat send failed: ${error.message}`);
      await this.#logChatDiagnostics();
      return false;
    });
    return this.chatQueue;
  }

  async lowerHand() {
    return this.#setHandRaised(false);
  }

  #setHandRaised(raised) {
    // Serialize toggles so a quick invite cannot race an in-flight raise.
    this.handQueue = this.handQueue.then(async () => {
      if (!this.page || this.page.isClosed()) { this.handRaised = false; return; }
      const match = await findHandControl(this.page);
      if (match) this.handRaised = match.state === "lower";
      if (this.handRaised === raised) return;
      if (match) await match.control.click({ timeout: 1500 });
      else await this.page.keyboard.press("Control+Meta+h");
      this.handRaised = raised;
    }).catch((error) => {
      this.logger.warn?.(`[meet] ${raised ? "raise" : "lower"} hand failed: ${error.message}`);
    });
    return this.handQueue;
  }

  async close() {
    this.intentionalClose = true;
    this.chatGeneration += 1;
    this.chatQueue = Promise.resolve();
    await this.lowerHand();
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    clearInterval(this.presenceTimer);
    this.presenceTimer = null;
    clearInterval(this.mediaDiagnosticTimer);
    this.mediaDiagnosticTimer = null;
    clearInterval(this.captionWatchdogTimer);
    this.captionWatchdog?.stop();
    try {
      await clickButton(this.page, ["Leave call", "Hang up", "End call"]);
    } finally {
      await this.context?.close();
      this.context = null;
      this.page = null;
    }
  }
}

export async function openBotProfile({ profileDir, browserChannel = "chrome" }) {
  const options = {
    headless: false,
    viewport: { width: 1180, height: 820 },
  };
  if (browserChannel && browserChannel !== "chromium") options.channel = browserChannel;
  const context = await chromium.launchPersistentContext(path.resolve(profileDir), options);
  const page = context.pages()[0] ?? (await context.newPage());
  await page.goto("https://meet.google.com/", {
    waitUntil: "domcontentloaded",
    timeout: 60_000,
  });
  return context;
}

export async function inspectBotProfile({ profileDir, browserChannel = "chrome" }) {
  const options = {
    headless: true,
    viewport: { width: 1180, height: 820 },
  };
  if (browserChannel && browserChannel !== "chromium") options.channel = browserChannel;
  const context = await chromium.launchPersistentContext(path.resolve(profileDir), options);
  try {
    const page = context.pages()[0] ?? (await context.newPage());
    await page.goto("https://meet.google.com/", {
      waitUntil: "domcontentloaded",
      timeout: 60_000,
    });
    await page.waitForTimeout(1_000);
    const currentUrl = page.url();
    const bodyText = await page.locator("body").innerText().catch(() => "");
    const account = bodyText.match(/[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}/)?.[0] ?? null;
    return {
      signedIn: !new URL(currentUrl).hostname.endsWith("accounts.google.com"),
      account,
      currentUrl,
    };
  } finally {
    await context.close();
  }
}

export {
  AUDIO_BRIDGE_SCRIPT,
  AUDIO_SAMPLE_RATE,
  CAPTION_SETTLE_MS,
  CAPTION_SENT_DEDUPE_WINDOW_MS,
  HOST_ADMISSION_TIMEOUT_MS,
  MEET_BROWSER_ARGS,
  captionCandidateOnSpeakerChange,
  captionControlStateFromSnapshot,
  captionRegionForNode,
  ensureMeetCaptions,
  captionHealthFromSnapshot,
  captionKeyWasRecentlySent,
  captionMatchesExpectedSpeech,
  isCaptionSpeechText,
  isKnownMeetChromeCaption,
  mergeIncrementalCaption,
};
