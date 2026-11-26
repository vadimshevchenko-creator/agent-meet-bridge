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

function captionControlStateFromSnapshot({ ariaLabel = "", title = "", text = "" } = {}) {
  const label = `${ariaLabel} ${title}`.replace(/\s+/g, " ").trim();
  const token = String(text).replace(/\s+/g, " ").trim().toLowerCase();
  const turnOn = [
    /\bturn on captions\b/i,
    /\bshow captions\b/i,
    /увімкнути субтитри/iu,
    /показати субтитри/iu,
    /включить субтитры/iu,
    /показать субтитры/iu,
  ];
  const turnOff = [
    /\bturn off captions\b/i,
    /\bhide captions\b/i,
    /вимкнути субтитри/iu,
    /сховати субтитри/iu,
    /отключить субтитры/iu,
    /скрыть субтитры/iu,
  ];

  if (turnOff.some((pattern) => pattern.test(label))) return "on";
  if (turnOn.some((pattern) => pattern.test(label))) return "off";
  if (/^closed_caption_off$/i.test(token)) return "off";
  if (/^closed_caption$/i.test(token)) return "on";
  return null;
}

function isCaptionSpeechText(value) {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  if (!text || text.length > 400 || !/[\p{L}\p{N}]/u.test(text)) return false;
  if (/^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/i.test(text)) return false;
  return !/^(?:settings|mic|camera|people|chat|captions?|more|close|expand|collapse)$/i.test(text);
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
  const FRAME_SAMPLES = 4800;
  const nativeGetUserMedia = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
  let context;
  let fakeMicrophone;
  let playbackGain;
  let playbackCursor = 0;
  let captureBus;
  let captureProcessor;
  let captureSink;
  let captureFrame = new Int16Array(FRAME_SAMPLES);
  let captureOffset = 0;
  const playbackSources = new Set();
  const attachedTrackIds = new Set();
  const remoteSources = new Map();

  function silenceMediaElement(element) {
    if (!(element instanceof HTMLMediaElement)) return;
    if (!element.muted) element.muted = true;
    if (element.volume !== 0) element.volume = 0;
  }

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
      if (context.state === "suspended") await context.resume().catch(() => {});
      return;
    }
    context = new AudioContext({ sampleRate: SAMPLE_RATE });
    if (context.state === "suspended") await context.resume().catch(() => {});
    fakeMicrophone = context.createMediaStreamDestination();
    playbackGain = context.createGain();
    playbackGain.connect(fakeMicrophone);
    playbackCursor = context.currentTime;
    window.__meetingAgentSampleRate = context.sampleRate;
    console.info("[meeting-agent] audio graph ready at " + context.sampleRate + " Hz");
  }

  async function attachRemoteTrack(track) {
    if (!track || track.kind !== "audio" || attachedTrackIds.has(track.id)) return;
    await ensureAudioGraph();
    if (!captureBus) {
      captureBus = context.createGain();
      captureBus.gain.value = 1;
      captureSink = context.createGain();
      captureSink.gain.value = 0;
      captureSink.connect(context.destination);
      try {
        const workletSource = 'class MeetingAgentPcmProcessor extends AudioWorkletProcessor {' +
          'constructor(){super();this.frame=new Int16Array(4800);this.offset=0;}' +
          'process(inputs){const samples=inputs[0]&&inputs[0][0];if(!samples)return true;' +
          'for(let i=0;i<samples.length;i++){const value=Math.max(-1,Math.min(1,samples[i]));' +
          'this.frame[this.offset++]=value<0?Math.round(value*32768):Math.round(value*32767);' +
          'if(this.offset===4800){this.port.postMessage(this.frame.buffer,[this.frame.buffer]);' +
          'this.frame=new Int16Array(4800);this.offset=0;}}return true;}}' +
          'registerProcessor("meeting-agent-pcm",MeetingAgentPcmProcessor);';
        const moduleUrl = URL.createObjectURL(new Blob([workletSource], { type: "text/javascript" }));
        await context.audioWorklet.addModule(moduleUrl);
        URL.revokeObjectURL(moduleUrl);
        captureProcessor = new AudioWorkletNode(context, "meeting-agent-pcm", {
          numberOfInputs: 1,
          numberOfOutputs: 1,
          outputChannelCount: [1],
        });
        captureProcessor.port.onmessage = (event) => {
          window.__meetingAgentAudioIn?.(bytesToBase64(new Uint8Array(event.data)));
        };
      } catch (error) {
        console.warn("[meeting-agent] AudioWorklet unavailable; using ScriptProcessor: " + error.message);
        captureProcessor = context.createScriptProcessor(2048, 1, 1);
        captureProcessor.onaudioprocess = (event) => {
          const samples = event.inputBuffer.getChannelData(0);
          for (let index = 0; index < samples.length; index += 1) {
            const clamped = Math.max(-1, Math.min(1, samples[index]));
            captureFrame[captureOffset++] = clamped < 0
              ? Math.round(clamped * 32768)
              : Math.round(clamped * 32767);
            if (captureOffset !== FRAME_SAMPLES) continue;
            const bytes = new Uint8Array(captureFrame.buffer.slice(0));
            window.__meetingAgentAudioIn?.(bytesToBase64(bytes));
            captureFrame = new Int16Array(FRAME_SAMPLES);
            captureOffset = 0;
          }
        };
      }
      captureBus.connect(captureProcessor);
      captureProcessor.connect(captureSink);
    }
    const source = context.createMediaStreamSource(new MediaStream([track]));
    source.connect(captureBus);
    remoteSources.set(track.id, source);
    attachedTrackIds.add(track.id);
    window.__meetingAgentPeerIn?.();
    track.addEventListener("ended", () => {
      remoteSources.get(track.id)?.disconnect();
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
        connection.addEventListener("track", (event) => attachRemoteTrack(event.track));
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
    const inferSpeaker = (node, text) => {
      let element = node.nodeType === Node.TEXT_NODE ? node.parentElement : node;
      for (let depth = 0; element && depth < 6; depth += 1, element = element.parentElement) {
        const lines = String(element.innerText ?? "")
          .split(/\n+/)
          .map(normalize)
          .filter(Boolean);
        const textIndex = lines.findIndex((line) => line === text || line.endsWith(text));
        if (textIndex > 0) {
          const speaker = lines[textIndex - 1];
          if (speaker.length <= 80 && !ignoredCaptionText.test(speaker)) return speaker;
        }
      }
      return "Meeting";
    };
    const queueText = (rawText, node) => {
      const text = rawText?.replace(/\s+/g, " ").trim();
      window.__meetingAgentCaptionStats.observedTextNodes += 1;
      const speaker = inferSpeaker(node, text);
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
        console.info("[meeting-agent] caption candidate: " + candidateSpeaker + ": " + candidateText.slice(-240));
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
          else if (node.nodeType === Node.ELEMENT_NODE && node.childElementCount === 0) {
            candidates.push(node);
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

async function findCaptionControl(page, state) {
  const controls = page.locator('button, [role="button"]');
  const count = await controls.count();
  let hiddenMatch = null;
  for (let index = 0; index < count; index += 1) {
    const control = controls.nth(index);
    const snapshot = await control.evaluate((element) => ({
      ariaLabel: element.getAttribute("aria-label") ?? "",
      title: element.getAttribute("data-tooltip") ?? element.getAttribute("title") ?? "",
      text: element.textContent ?? "",
    })).catch(() => null);
    if (captionControlStateFromSnapshot(snapshot ?? {}) !== state) continue;
    if (await control.isVisible().catch(() => false)) return control;
    hiddenMatch ??= control;
  }
  return hiddenMatch;
}

export function handControlStateFromLabel(label) {
  const clean = String(label ?? "").trim();
  if (/^(?:raise hand|підняти руку|поднять руку)(?:\s*\([^)]*\))?$/iu.test(clean)) return "raise";
  if (/^(?:lower hand|опустити руку|опустить руку)(?:\s*\([^)]*\))?$/iu.test(clean)) return "lower";
  return null;
}

export function chatControlKindFromLabel(label) {
  const clean = String(label ?? "").trim().replace(/\s*\([^)]*\)\s*$/u, "");
  if (/^(?:chat(?: with everyone)?|чат(?: з усіма| со всеми)?)$/iu.test(clean)) return "open";
  if (/^(?:send a message|надіслати повідомлення|отправить сообщение)$/iu.test(clean)) return "input";
  if (/^(?:send|надіслати|отправить)$/iu.test(clean)) return "send";
  return null;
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

async function findChatControl(page, kind) {
  const controls = page.locator(kind === "input"
    ? 'textarea, [contenteditable="true"], [role="textbox"]'
    : 'button, [role="button"]');
  for (let i = 0, count = await controls.count(); i < count; i += 1) {
    const control = controls.nth(i);
    if (!await control.isVisible()) continue;
    const labels = await control.evaluate(element => [
      element.getAttribute("aria-label"), element.getAttribute("data-tooltip"),
      element.getAttribute("title"), element.getAttribute("placeholder"), element.textContent,
    ]);
    if (labels.some(label => chatControlKindFromLabel(label) === kind)) return control;
  }
  if (kind !== "input") return null;
  // Only fall back within an identified chat panel, never another Meet editor.
  const fallback = page.locator('[role="complementary"], [role="dialog"], [role="region"]')
    .filter({ hasText: /Chat(?: with everyone)?|Чат(?: з усіма| со всеми)?/iu })
    .locator('textarea, [contenteditable="true"]');
  for (let i = 0, count = await fallback.count(); i < count; i += 1) {
    if (await fallback.nth(i).isVisible()) return fallback.nth(i);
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

async function ensureMeetCaptions(page, logger) {
  if (await findCaptionControl(page, "on")) return "on";

  const offControl = await findCaptionControl(page, "off");
  if (offControl) {
    await offControl.click({ force: true }).catch(() => {});
    await page.waitForTimeout(750);
    if (await findCaptionControl(page, "on")) return "on";
  }

  await page.keyboard.press("c").catch(() => {});
  await page.waitForTimeout(750);
  if (await findCaptionControl(page, "on")) return "on";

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
    this.mediaDiagnosticTimer = setInterval(async () => {
      if (!this.page || this.page.isClosed()) return;
      const extraction = await this.page.evaluate(() => window.__meetingAgentCaptionStats ?? {})
        .catch(() => ({}));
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
    }, 15_000);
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
    this.captionState = await ensureMeetCaptions(this.page, this.logger);
    if (this.captionState === "on") {
      this.logger.info?.("[meet][captions] enabled and extraction observer is active");
    }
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
    if (disabled) this.logger.warn?.("[meet] chat send failed: chat disabled by host");
    else this.logger.info?.("[meet] chat available again");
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
        const opener = await findChatControl(this.page, "open");
        if (!opener) throw new Error("chat control unavailable");
        if (!await opener.isEnabled()) {
          this.#setChatDisabled(true);
          return false;
        }
        const alreadyOpen = await opener.getAttribute("aria-expanded") === "true" ||
          await opener.getAttribute("aria-pressed") === "true";
        if (cancelled()) return false;
        if (!alreadyOpen) await opener.click({ timeout: 1500 });
        // Meet renders the panel asynchronously after the control is clicked.
        for (let attempt = 0; attempt < 6 && !input; attempt += 1) {
          if (cancelled()) return false;
          input = await findChatControl(this.page, "input");
          if (!input) await this.page.waitForTimeout(200);
        }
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
        if (send) await send.click({ timeout: 1500 });
        else await input.press("Enter", { timeout: 1500 });
      }
      return !cancelled();
    }).catch(error => {
      if (cancelled()) return false;
      this.logger.warn?.(`[meet] chat send failed: ${error.message}`);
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
  captionHealthFromSnapshot,
  captionKeyWasRecentlySent,
  captionMatchesExpectedSpeech,
  isCaptionSpeechText,
  isKnownMeetChromeCaption,
  mergeIncrementalCaption,
};
