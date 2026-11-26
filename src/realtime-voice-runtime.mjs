import WebSocket from "ws";
import { addressedCommandKind, createAskAgentTool, createSearchCodeTool, createSendChatTool, createStaySilentTool, isDismissal, isFollowupCue, parseNameAliases, utteranceAddressesAgent } from "./policy.mjs";

const OPEN = WebSocket.OPEN;

const SILENCE_MARKERS = [
  "silence", "тишина", "молчу", "мовчу", "мовчання", "молчание", "stay silent", "staying silent",
  "i'll stay silent", "i will stay silent", "i'll remain silent", "remaining silent", "no response",
];
const SPEECH_GATE_TIMEOUT_MS = 1500;

function silenceTextState(text, { final = false } = {}) {
  const normalized = String(text).toLowerCase().replace(/[’‘]/gu, "'")
    .replace(/^[\s*…\[\](){}"'“”«»]+/u, "").replace(/[^\S\n]+/gu, " ");
  const words = normalized.replace(/[\s\p{P}]+$/gu, "");
  if (SILENCE_MARKERS.includes(words)) return final ? "silence" : "pending";
  // Preserve sentence boundaries: "Silence. Actually…" is a confused silent
  // response, whereas "Silence is expected…" is an ordinary spoken answer.
  for (const marker of SILENCE_MARKERS) {
    if (!normalized.startsWith(marker)) continue;
    const rest = normalized.slice(marker.length).replace(/^[\])}"'“”«»*]+/u, "");
    if (/^[.!?…\n]+\s*\S/u.test(rest)) return "silence";
  }
  // An exact marker or a split word/phrase remains ambiguous until more text,
  // transcript completion, response completion, or the hard deadline.
  if (!words || SILENCE_MARKERS.some(marker => marker.startsWith(words))) return final ? "speech" : "pending";
  return "speech";
}

function transcriptText(event) {
  return String(
    event.transcript ?? event.text ?? event.delta ?? event.item?.content?.[0]?.transcript ?? "",
  ).trim();
}

function downsample48kTo24k(pcmBytes) {
  const input = new Int16Array(
    pcmBytes.buffer,
    pcmBytes.byteOffset,
    Math.floor(pcmBytes.byteLength / 2),
  );
  const output = Buffer.allocUnsafe(Math.floor(input.length / 2) * 2);
  for (let source = 0, target = 0; source + 1 < input.length; source += 2, target += 2) {
    output.writeInt16LE(Math.round((input[source] + input[source + 1]) / 2), target);
  }
  return output;
}

function comparableWords(value) {
  return new Set(String(value ?? "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .split(/\s+/)
    .filter((word) => word.length > 1));
}

function captionSimilarity(left, right) {
  const a = comparableWords(left);
  const b = comparableWords(right);
  if (!a.size || !b.size) return 0;
  let shared = 0;
  for (const word of a) if (b.has(word)) shared += 1;
  return shared / Math.min(a.size, b.size);
}

export const REALTIME_PROVIDERS = Object.freeze({
  openai: {
    id: "openai",
    defaultModel: "gpt-realtime-2.1",
    defaultVoice: "marin",
    inputRate: 24_000,
    outputRate: 24_000,
    url(model) {
      return `wss://api.openai.com/v1/realtime?model=${encodeURIComponent(model)}`;
    },
    headers(apiKey) {
      return { Authorization: `Bearer ${apiKey}` };
    },
    session({ model, voice, instructions, tools, reasoningEffort }) {
      return {
        type: "realtime",
        model,
        instructions,
        output_modalities: ["audio"],
        reasoning: { effort: reasoningEffort ?? "low" },
        audio: {
          input: {
            format: { type: "audio/pcm", rate: 24_000 },
            transcription: { model: "gpt-4o-mini-transcribe" },
            turn_detection: {
              type: "server_vad",
              threshold: 0.72,
              prefix_padding_ms: 350,
              silence_duration_ms: 650,
              create_response: true,
              interrupt_response: false,
            },
          },
          output: {
            format: { type: "audio/pcm", rate: 24_000 },
            voice,
          },
        },
        tools,
      };
    },
    speakEvents(text) {
      return [{
        type: "response.create",
        response: {
          output_modalities: ["audio"],
          instructions: `Speak this operator-supplied message exactly and naturally, without adding commentary: ${text}`,
        },
      }];
    },
  },
  grok: {
    id: "grok",
    defaultModel: "grok-voice-latest",
    defaultVoice: "eve",
    inputRate: 48_000,
    outputRate: 48_000,
    url(model) {
      return `wss://api.x.ai/v1/realtime?model=${encodeURIComponent(model)}`;
    },
    headers(apiKey) {
      return { Authorization: `Bearer ${apiKey}` };
    },
    session({ voice, instructions, tools, reasoningEffort }) {
      return {
        voice,
        instructions,
        reasoning: { effort: reasoningEffort ?? "high" },
        turn_detection: {
          type: "server_vad",
          threshold: 0.78,
          prefix_padding_ms: 350,
          silence_duration_ms: 750,
          create_response: true,
          interrupt_response: false,
        },
        audio: {
          input: {
            format: { type: "audio/pcm", rate: 48_000 },
            transcription: { model: "grok-transcribe" },
          },
          output: { format: { type: "audio/pcm", rate: 48_000 } },
        },
        tools,
      };
    },
    speakEvents(text, { interruptible = true } = {}) {
      return [{
        type: "conversation.item.create",
        item: {
          type: "force_message",
          role: "assistant",
          interruptible,
          content: [{ type: "output_text", text }],
        },
      }];
    },
  },
});

export class RealtimeVoiceRuntime {
  constructor({
    provider,
    apiKey,
    model,
    voice,
    reasoningEffort,
    instructions,
    agentName,
    agentNameAliases = parseNameAliases(),
    mode,
    harnessEnabled = false,
    onAudio,
    onBargeIn,
    onHoldStart,
    onHoldEnd,
    onTranscript,
    onHarnessRequest,
    onCodeSearch,
    onSendChat,
    onAgentUtterance,
    onStatus,
    onError,
    logger = console,
    WebSocketImpl = WebSocket,
    reconnect = true,
    reconnectMaxDelayMs = 30_000,
    maxBufferedAudioBytes,
    startupTimeoutMs = 15_000,
    roomQuietGraceMs = 1200,
    holdTimeoutMs = 120_000,
    now = Date.now,
    timers = { setTimeout, clearTimeout },
  }) {
    const config = typeof provider === "string" ? REALTIME_PROVIDERS[provider] : provider;
    if (!config) throw new Error(`Unsupported realtime provider: ${provider}`);
    if (!apiKey) throw new Error(`${config.id} realtime requires an API key`);
    this.provider = config;
    this.apiKey = apiKey;
    this.model = model ?? config.defaultModel;
    this.voice = voice ?? config.defaultVoice;
    this.reasoningEffort = reasoningEffort;
    this.instructions = instructions;
    this.agentName = agentName;
    this.agentNameAliases = agentNameAliases;
    this.mode = mode;
    this.harnessEnabled = harnessEnabled;
    this.onAudio = onAudio;
    this.onBargeIn = onBargeIn;
    this.onHoldStart = onHoldStart;
    this.onHoldEnd = onHoldEnd;
    this.now = now;
    this.timers = timers;
    this.roomQuietGraceMs = roomQuietGraceMs;
    this.holdTimeoutMs = holdTimeoutMs;
    this.roomSpeaking = false;
    this.roomBusyUntil = 0;
    this.responses = new Map();
    this.heldResponse = null;
    this.playingResponse = null;
    this.playbackUntil = 0;
    this.playbackTimer = null;
    this.handRaised = false;
    this.operatorNextResponse = false;
    this.onTranscript = onTranscript;
    this.onHarnessRequest = onHarnessRequest;
    this.onCodeSearch = onCodeSearch;
    this.onSendChat = onSendChat;
    this.onAgentUtterance = onAgentUtterance;
    this.onStatus = onStatus;
    this.onError = onError;
    this.logger = logger;
    this.WebSocketImpl = WebSocketImpl;
    this.reconnect = reconnect;
    this.reconnectMaxDelayMs = reconnectMaxDelayMs;
    this.maxBufferedAudioBytes = maxBufferedAudioBytes ?? config.inputRate * 2 * 2;
    this.startupTimeoutMs = startupTimeoutMs;
    this.socket = null;
    this.sessionReady = false;
    this.connectPromise = null;
    this.closing = false;
    this.reconnectTimer = null;
    this.reconnectAttempts = 0;
    this.audioBuffer = [];
    this.audioBufferBytes = 0;
    this.currentResponse = null;
    this.pendingResponsePermission = null;
    this.followupUntil = 0;
    this.followupSpeaker = null;
    this.forceNextResponse = false;
    this.transcriptionTimers = new Map();
    this.latestTranscriptions = new Map();
    // item_id -> { text, speaker, recorded, evaluated, granted }
    this.processedInputItems = new Map();
    this.toolGeneration = 0;
    this.toolControllers = new Set();
    this.conversationId = null;
    this.startup = null;
    this.captionHints = [];
    this.eventQueue = Promise.resolve();
  }

  get connected() {
    return this.socket?.readyState === OPEN && this.sessionReady;
  }

  async connect() {
    if (this.connectPromise) return this.connectPromise;
    if (this.connected) return;
    this.closing = false;
    this.connectPromise = this.#open();
    try {
      await this.connectPromise;
    } finally {
      this.connectPromise = null;
    }
  }

  appendAudio(pcmBytes, { sampleRate = 48_000 } = {}) {
    if (!pcmBytes?.length || this.closing) return false;
    let audio = Buffer.from(pcmBytes);
    if (sampleRate === 48_000 && this.provider.inputRate === 24_000) {
      audio = downsample48kTo24k(audio);
    } else if (sampleRate !== this.provider.inputRate) {
      this.logger.warn?.(
        `[${this.provider.id}] ignored unsupported ${sampleRate}Hz audio; expected ${this.provider.inputRate}Hz`,
      );
      return false;
    }
    if (!this.connected) {
      this.#bufferAudio(audio);
      return false;
    }
    this.#send({ type: "input_audio_buffer.append", audio: audio.toString("base64") });
    return true;
  }

  appendCaption(caption) {
    const text = typeof caption === "object" && caption ? caption.text : caption;
    const speaker = typeof caption === "object" && caption
      ? String(caption.speaker ?? "Meeting").replace(/\s+/g, " ").trim().slice(0, 80) || "Meeting"
      : "Meeting";
    const clean = String(text ?? "").replace(/\s+/g, " ").trim();
    if (!clean || speaker === "Meeting" || speaker.toLowerCase() === this.agentName.toLowerCase()) return false;
    const now = Date.now();
    this.captionHints = this.captionHints.filter((hint) => now - hint.at < 12_000);
    this.captionHints.push({ speaker, text: clean, at: now });
    if (this.captionHints.length > 20) this.captionHints.splice(0, this.captionHints.length - 20);
    return true;
  }

  announce(text) {
    return this.speak(text, { interruptible: false });
  }

  async speak(text, options = {}) {
    if (!this.connected) throw new Error(`${this.provider.id} realtime is not connected`);
    this.forceNextResponse = true;
    this.operatorNextResponse = true;
    for (const event of this.provider.speakEvents(String(text).slice(0, 2_000), options)) {
      this.#send(event);
    }
  }

  async close() {
    this.closing = true;
    this.#invalidateToolWork();
    this.processedInputItems.clear();
    this.timers.clearTimeout(this.playbackTimer);
    await this.#dropHeld();
    for (const response of this.responses.values()) {
      clearTimeout(response.cleanupTimer);
      this.timers.clearTimeout(response.gateTimer);
    }
    this.responses.clear();
    this.currentResponse = null;
    this.playingResponse = null;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    for (const timer of this.transcriptionTimers.values()) this.timers.clearTimeout(timer);
    this.transcriptionTimers.clear();
    clearTimeout(this.currentResponse?.cleanupTimer);
    this.startup?.reject(new Error(`${this.provider.id} realtime closed before session readiness`));
    this.startup = null;
    const socket = this.socket;
    this.socket = null;
    this.sessionReady = false;
    if (socket && socket.readyState < 2) socket.close(1000, "meeting ended");
    await this.onStatus?.({ state: "closed", provider: this.provider.id });
  }

  async #open() {
    await this.onStatus?.({ state: "connecting", provider: this.provider.id });
    const url = new URL(this.provider.url(this.model));
    if (this.provider.id === "grok" && this.conversationId) {
      url.searchParams.set("conversation_id", this.conversationId);
    }
    const socket = new this.WebSocketImpl(url.toString(), {
      headers: this.provider.headers(this.apiKey),
    });
    this.socket = socket;
    this.sessionReady = false;
    socket.on("message", (data, isBinary) => {
      const handle = async () => {
        if (this.socket !== socket || this.closing) return;
        if (isBinary) {
          await this.#receiveAudio(this.currentResponse, Buffer.from(data));
          return;
        }
        let event;
        try {
          event = JSON.parse(data.toString());
        } catch {
          this.logger.warn?.(`[${this.provider.id}] ignored an invalid JSON event`);
          return;
        }
        await this.#handleEvent(event);
      };
      this.eventQueue = this.eventQueue.then(handle, handle).catch((error) => {
        this.logger.error?.(`[${this.provider.id}] ${error.message}`);
        this.onError?.(error);
      });
    });
    socket.on("error", (error) => this.logger.error?.(`[${this.provider.id}] ${error.message}`));
    socket.on("close", (code, reason) => this.#handleClose(socket, code, reason));
    await new Promise((resolve, reject) => {
      socket.once("open", resolve);
      socket.once("error", reject);
    });
    const ready = new Promise((resolve, reject) => {
      const timeout = setTimeout(
        () => reject(new Error(`${this.provider.id} realtime session was not acknowledged`)),
        this.startupTimeoutMs,
      );
      timeout.unref?.();
      this.startup = {
        resolve: () => { clearTimeout(timeout); resolve(); },
        reject: (error) => { clearTimeout(timeout); reject(error); },
      };
    });
    try {
      this.#send({
        type: "session.update",
        session: this.provider.session({
          model: this.model,
          voice: this.voice,
          instructions: this.instructions,
          tools: [
            ...(this.harnessEnabled ? [createAskAgentTool()] : []),
            ...(this.onCodeSearch ? [createSearchCodeTool()] : []),
            ...(this.onSendChat ? [createSendChatTool()] : []),
            createStaySilentTool(),
          ],
          reasoningEffort: this.reasoningEffort,
        }),
      }, { beforeReady: true });
      await ready;
      this.sessionReady = true;
      this.reconnectAttempts = 0;
      this.#flushAudio();
      await this.onStatus?.({ state: "connected", provider: this.provider.id });
    } finally {
      this.startup = null;
    }
  }

  #handleClose(socket, code, reason) {
    if (this.socket !== socket) return;
    this.#invalidateToolWork();
    this.socket = null;
    this.sessionReady = false;
    this.#enqueue(async () => {
      this.timers.clearTimeout(this.playbackTimer);
      await this.#dropHeld();
      for (const response of this.responses.values()) {
        clearTimeout(response.cleanupTimer);
        this.timers.clearTimeout(response.gateTimer);
        response.cancelled = true;
      }
      this.responses.clear();
      this.currentResponse = null;
      this.playingResponse = null;
      this.playbackUntil = 0;
      this.pendingResponsePermission = null;
      this.forceNextResponse = false;
      this.operatorNextResponse = false;
      this.roomSpeaking = false;
      this.roomBusyUntil = 0;
      for (const timer of this.transcriptionTimers.values()) this.timers.clearTimeout(timer);
      this.transcriptionTimers.clear();
      this.latestTranscriptions.clear();
      this.processedInputItems.clear();
    });
    this.startup?.reject(new Error(`${this.provider.id} realtime disconnected before session readiness`));
    if (this.closing) return;
    this.logger.warn?.(`[${this.provider.id}] disconnected (${code}) ${reason.toString()}`);
    if (!this.reconnect) {
      this.onStatus?.({ state: "disconnected", provider: this.provider.id });
      return;
    }
    this.#scheduleReconnect("socket-closed");
  }

  #scheduleReconnect(reason) {
    if (this.closing || !this.reconnect || this.reconnectTimer) return;
    const attempt = ++this.reconnectAttempts;
    const delay = Math.min(this.reconnectMaxDelayMs, 500 * (2 ** Math.min(attempt - 1, 6)));
    const jitter = Math.floor(Math.random() * Math.min(500, delay / 4));
    this.onStatus?.({ state: "reconnecting", provider: this.provider.id, attempt, delayMs: delay + jitter, reason });
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect().catch((error) => {
        this.logger.error?.(`[${this.provider.id}] reconnect failed: ${error.message}`);
        const failedSocket = this.socket;
        this.socket = null;
        this.sessionReady = false;
        if (failedSocket && failedSocket.readyState < 2) failedSocket.close(1011, "session setup failed");
        this.#scheduleReconnect("handshake-failed");
      });
    }, delay + jitter);
    this.reconnectTimer.unref?.();
  }

  #bufferAudio(audio) {
    this.audioBuffer.push(audio);
    this.audioBufferBytes += audio.length;
    while (this.audioBufferBytes > this.maxBufferedAudioBytes && this.audioBuffer.length) {
      this.audioBufferBytes -= this.audioBuffer.shift().length;
    }
  }

  #flushAudio() {
    for (const audio of this.audioBuffer) {
      this.#send({ type: "input_audio_buffer.append", audio: audio.toString("base64") });
    }
    this.audioBuffer = [];
    this.audioBufferBytes = 0;
  }

  async #handleEvent(event) {
    if (event.type === "error") {
      const error = new Error(event.error?.message ?? JSON.stringify(event));
      this.startup?.reject(error);
      throw error;
    }
    if (event.type === "session.created" || event.type === "session.updated") {
      this.conversationId = event.session?.conversation_id ?? event.session?.id ?? this.conversationId;
      if (event.type === "session.updated") this.startup?.resolve();
      return;
    }
    if (event.type === "input_audio_buffer.speech_started") {
      this.roomSpeaking = true;
      return;
    }
    if (event.type === "input_audio_buffer.speech_stopped") {
      this.roomSpeaking = false;
      this.roomBusyUntil = this.now() + this.roomQuietGraceMs;
      return;
    }
    if (
      event.type === "conversation.item.input_audio_transcription.completed" ||
      event.type === "conversation.item.input_audio_transcription.done"
    ) {
      const key = event.item_id ?? "current";
      this.timers.clearTimeout(this.transcriptionTimers.get(key));
      this.transcriptionTimers.delete(key);
      this.latestTranscriptions.delete(key);
      await this.#handleInputItem(key, transcriptText(event), { final: true });
      // Providers without item IDs can only be deduplicated until their final event.
      if (!event.item_id) this.processedInputItems.delete(key);
      return;
    }
    if (event.type === "conversation.item.input_audio_transcription.updated") {
      this.roomBusyUntil = this.now() + this.roomQuietGraceMs;
      const key = event.item_id ?? "current";
      this.latestTranscriptions.set(key, transcriptText(event));
      this.timers.clearTimeout(this.transcriptionTimers.get(key));
      const timer = this.timers.setTimeout(() => {
        this.transcriptionTimers.delete(key);
        const text = this.latestTranscriptions.get(key);
        this.latestTranscriptions.delete(key);
        this.#enqueue(() => this.#handleInputItem(key, text));
      }, 300);
      timer.unref?.();
      this.transcriptionTimers.set(key, timer);
      return;
    }
    if (event.type === "response.created") {
      const forced = this.forceNextResponse;
      this.forceNextResponse = false;
      const predecided = forced || this.pendingResponsePermission !== null ||
        (this.mode !== "passive" && !this.heldResponse && !this.#isPlaying() && !this.#roomBusy());
      const allowed = forced || (this.pendingResponsePermission ?? this.mode !== "passive");
      this.pendingResponsePermission = null;
      clearTimeout(this.currentResponse?.cleanupTimer);
      this.currentResponse = {
        id: event.response?.id,
        decided: predecided,
        allowed,
        operator: this.operatorNextResponse,
        forced,
        speechState: forced ? "speech" : "pending",
        gateAudio: [],
        gateTimer: null,
        done: false,
        bufferedAudio: [],
        generatedAudioBytes: 0,
        playedAudioBytes: 0,
        playbackSegments: [],
        pendingCalls: [],
        cleanupTimer: null,
      };
      this.operatorNextResponse = false;
      this.responses.set(this.currentResponse.id, this.currentResponse);
      // Retain recent IDs to reject late deltas from cancelled/completed turns.
      for (const [id, response] of this.responses) {
        if (this.responses.size <= 64) break;
        if (response !== this.currentResponse && response !== this.heldResponse && response !== this.playingResponse) {
          this.timers.clearTimeout(response.gateTimer);
          this.responses.delete(id);
        }
      }
      if (predecided && !allowed && this.connected) {
        this.#send({ type: "response.cancel", response_id: this.currentResponse.id });
      }
      return;
    }
    if (event.type === "response.output_audio.delta" || event.type === "response.audio.delta") {
      const audio = Buffer.from(event.delta ?? event.audio ?? "", "base64");
      if (!audio.length) return;
      await this.#receiveAudio(this.#responseFor(event), audio);
      return;
    }
    if (event.type === "response.output_audio_transcript.delta" || event.type === "response.audio_transcript.delta") {
      const response = this.#responseFor(event);
      if (response && !response.cancelled) {
        const key = `${event.item_id ?? "speech"}:${event.content_index ?? 0}`;
        (response.audioTranscripts ??= new Map()).set(key,
          (response.audioTranscripts.get(key) ?? "") + String(event.delta ?? ""));
        await this.#checkSpeechGate(response);
      }
      return;
    }
    if (event.type === "response.output_audio_transcript.done" || event.type === "response.audio_transcript.done") {
      const text = transcriptText(event);
      const response = this.#responseFor(event);
      if (response && !response.cancelled) {
        const key = `${event.item_id ?? "speech"}:${event.content_index ?? 0}`;
        (response.audioTranscripts ??= new Map()).set(key, text || response.audioTranscripts.get(key) || "");
        (response.finalAudioTranscripts ??= new Set()).add(key);
        await this.#checkSpeechGate(response, { final: true });
        this.#emitAgentUtterance(response);
      }
      if (text && response?.allowed && !response.cancelled) {
        await this.onTranscript?.({ speaker: this.agentName, text, kind: "assistant" });
      }
      return;
    }
    if (event.type === "response.function_call_arguments.done") {
      if (event.name === "stay_silent") {
        const response = this.#responseFor(event);
        if (response && !response.cancelled) {
          await this.#silenceResponse(response);
          this.#send({ type: "conversation.item.create", item: {
            type: "function_call_output", call_id: event.call_id, output: '{"silent":true}',
          } });
        }
        return;
      }
      this.#handleFunctionCall(event);
      return;
    }
    if (event.type === "response.done") {
      const response = this.#responseFor(event);
      if (!response) return;
      // Only this response's own tool work is discarded; unrelated cancels
      // (ambient VAD turns) must not touch other tools or pending permissions.
      if (["cancelled", "failed"].includes(event.response?.status)) this.#cancel(response);
      await this.#checkSpeechGate(response, { final: true });
      response.done = true;
      this.#emitAgentUtterance(response);
      this.#continueAfterTools(response);
      if (response.decided) {
        if (this.currentResponse === response) this.currentResponse = null;
      } else {
        response.cleanupTimer = setTimeout(() => {
          if (this.currentResponse === response) this.currentResponse = null;
          response.bufferedAudio = [];
          response.gateAudio = [];
          this.timers.clearTimeout(response.gateTimer);
          response.pendingCalls = [];
          response.cancelled = true;
        }, 2_000);
        response.cleanupTimer.unref?.();
      }
      await this.#drainHeld();
    }
  }

  #enqueue(work) {
    this.eventQueue = this.eventQueue.then(work).catch((error) => {
      this.logger.error?.(`[${this.provider.id}] ${error.message}`);
      this.onError?.(error);
    });
  }

  #responseFor(event) {
    const id = event.response_id ?? event.response?.id;
    return id === undefined ? this.currentResponse : this.responses.get(id);
  }

  #roomBusy() {
    return this.roomSpeaking || this.now() < this.roomBusyUntil;
  }

  #isPlaying() {
    return this.playingResponse && !this.playingResponse.cancelled &&
      (!this.playingResponse.done || this.now() < this.playbackUntil);
  }

  #emitAgentUtterance(response, interrupted = false) {
    if (!response?.audioPlayed || response.cancelled || response.utteranceEmitted) return;
    if (!interrupted && (!response.done || this.heldResponse === response || this.now() < response.playbackUntil)) return;
    if (!interrupted && (!response.audioTranscripts?.size || response.finalAudioTranscripts?.size !== response.audioTranscripts.size)) return;
    let text = [...(response.audioTranscripts?.values() ?? [])].join(" ").trim();
    if (!text || (!response.forced && silenceTextState(text, { final: true }) === "silence")) return;
    if (interrupted) {
      const generated = response.generatedAudioBytes;
      const bytesPerMs = this.provider.outputRate * 2 / 1000;
      // Enqueue acknowledgements are the available playback signal. Estimate
      // only delivered PCM at its scheduled start, excluding gaps and held audio.
      response.playedAudioBytes = Math.min(generated, response.playbackSegments.reduce((total, segment) =>
        total + Math.min(segment.bytes, Math.max(0, this.now() - segment.startsAt) * bytesPerMs), 0));
      if (!(generated > 0) || !(response.playedAudioBytes > 0)) return;
      const limit = Math.floor(text.length * response.playedAudioBytes / generated);
      const words = [...text.matchAll(/\S+/gu)].filter(word => word.index + word[0].length <= limit);
      if (words.length < 2) return;
      const last = words.at(-1);
      text = text.slice(0, last.index + last[0].length);
    }
    response.utteranceEmitted = true;
    // Posting chat must never block audio/control events or transcript recording.
    Promise.resolve().then(() => this.onAgentUtterance?.({ text, responseId: response.id, interrupted }))
      .catch(error => this.logger.warn?.(`[${this.provider.id}] utterance callback failed: ${error.message}`));
  }

  #cancel(response) {
    if (!response || response.cancelled) return;
    response.cancelled = true;
    for (const controller of response.toolControllers ?? []) controller.abort();
    response.allowed = false;
    response.decided = true;
    response.bufferedAudio = [];
    response.gateAudio = [];
    this.timers.clearTimeout(response.gateTimer);
    response.pendingCalls = [];
    clearTimeout(response.cleanupTimer);
    if (!response.done && this.connected) this.#send({ type: "response.cancel", response_id: response.id });
  }

  async #setHand(raised) {
    if (this.handRaised === raised) return;
    this.handRaised = raised;
    await (raised ? this.onHoldStart?.() : this.onHoldEnd?.());
  }

  async #dropHeld({ keepHand = false } = {}) {
    const held = this.heldResponse;
    this.heldResponse = null;
    if (held) {
      this.timers.clearTimeout(held.holdTimer);
      this.#cancel(held);
    }
    if (!keepHand) await this.#setHand(false);
  }

  async #hold(response, audio) {
    if (this.heldResponse !== response) {
      const needsInvite = this.heldResponse?.needsInvite || this.#roomBusy();
      await this.#dropHeld({ keepHand: true });
      this.heldResponse = response;
      response.needsInvite = needsInvite;
      response.holdTimer = this.timers.setTimeout(() => this.#enqueue(async () => {
        if (this.heldResponse === response) await this.#dropHeld();
      }), this.holdTimeoutMs);
      response.holdTimer?.unref?.();
    }
    response.bufferedAudio.push(audio);
    if (response.needsInvite) await this.#setHand(true);
  }

  async #play(response, audio) {
    this.playingResponse = response;
    response.started = true;
    let delivered;
    try {
      delivered = await this.onAudio?.(audio, { sampleRate: this.provider.outputRate, numChannels: 1 });
    } catch (error) {
      response.playbackPrefixBroken = true;
      throw error;
    }
    // PCM16 mono duration mirrors the transport's WebAudio playback cursor.
    const startsAt = Math.max(this.now() + 15, this.playbackUntil);
    if (this.onAudio && delivered !== false) {
      response.audioPlayed = true;
      if (!response.playbackPrefixBroken) response.playbackSegments.push({ startsAt, bytes: audio.length });
    } else response.playbackPrefixBroken = true;
    this.playbackUntil = startsAt + audio.length / (this.provider.outputRate * 2) * 1000;
    response.playbackUntil = this.playbackUntil;
    this.timers.clearTimeout(this.playbackTimer);
    this.playbackTimer = this.timers.setTimeout(() => this.#enqueue(async () => {
      for (const played of this.responses.values()) this.#emitAgentUtterance(played);
      await this.#drainHeld();
    }),
      Math.max(1, this.playbackUntil - this.now()));
    this.playbackTimer?.unref?.();
  }

  async #silenceResponse(response) {
    response.speechState = "silence";
    this.#cancel(response);
    response.audioPlayed = false;
    if (this.heldResponse === response) await this.#dropHeld();
    if (this.playingResponse === response) {
      this.playingResponse = null;
      this.playbackUntil = 0;
      this.timers.clearTimeout(this.playbackTimer);
      await this.onBargeIn?.();
    }
  }

  async #checkSpeechGate(response, { final = false, expired = false } = {}) {
    if (response.speechState !== "pending" || response.cancelled) return;
    const text = [...(response.audioTranscripts?.values() ?? [])].join(" ");
    // Completion without text is not evidence of speech. Providers may send
    // transcripts late or omit them; only the hard deadline opens that fallback.
    if (!text.trim() && !expired) return;
    const state = silenceTextState(text, { final: final || expired || response.done });
    if (state === "silence") await this.#silenceResponse(response);
    else if (state === "speech") await this.#passSpeechGate(response);
    else this.#armSpeechGate(response);
  }

  #armSpeechGate(response) {
    if (response.gateTimer !== null) return;
    response.gateTimer = this.timers.setTimeout(() => this.#enqueue(async () => {
      if (response.cancelled || response.speechState !== "pending" || this.closing) return;
      const text = [...(response.audioTranscripts?.values() ?? [])].join(" ");
      if (!text.trim()) this.logger.warn?.("[voice] no transcript within 1500 ms; playing unclassified audio");
      await this.#checkSpeechGate(response, { expired: true });
    }), SPEECH_GATE_TIMEOUT_MS);
    response.gateTimer?.unref?.();
  }

  async #passSpeechGate(response) {
    if (response.cancelled || response.speechState !== "pending" || this.closing) return;
    response.speechState = "speech";
    this.timers.clearTimeout(response.gateTimer);
    response.gateTimer = null;
    for (const audio of response.gateAudio.splice(0)) await this.#receiveAudio(response, audio, { buffered: true });
  }

  async #receiveAudio(response, audio, { buffered = false } = {}) {
    if (!response || response.cancelled || !audio.length) return;
    if (!buffered) response.generatedAudioBytes += audio.length;
    if (response.speechState === "pending") {
      response.gateAudio.push(audio);
      this.#armSpeechGate(response);
      return;
    }
    if (!response.decided) { response.bufferedAudio.push(audio); return; }
    if (!response.allowed) return;
    if (!response.operator && (this.heldResponse === response ||
      (!response.started && (this.heldResponse || this.#roomBusy() || this.#isPlaying())))) {
      await this.#hold(response, audio);
      return;
    }
    await this.#play(response, audio);
  }

  async #drainHeld() {
    const response = this.heldResponse;
    if (!response || response.needsInvite || this.#isPlaying()) return;
    if (!response.invited && this.#roomBusy()) {
      response.needsInvite = true;
      await this.#setHand(true);
      return;
    }
    this.heldResponse = null;
    this.timers.clearTimeout(response.holdTimer);
    await this.#setHand(false);
    const audio = response.bufferedAudio.splice(0);
    for (const chunk of audio) await this.#play(response, chunk);
  }

  #suppressControlResponse() {
    if (this.currentResponse && !this.currentResponse.decided) {
      this.#cancel(this.currentResponse);
    } else {
      this.pendingResponsePermission = false;
    }
  }

  // Global invalidation: only an addressed stop, close, or disconnect.
  #invalidateToolWork() {
    this.toolGeneration += 1;
    for (const controller of this.toolControllers) controller.abort();
    this.toolControllers.clear();
    this.forceNextResponse = false;
    this.operatorNextResponse = false;
    this.pendingResponsePermission = null;
  }

  // A debounced partial is evaluated early for control cues, but the final text
  // is always evaluated too (a partial "Atlas," may finish as "Atlas, stop") and
  // is the only one recorded. An item can grant response permission only once.
  async #handleInputItem(key, text, { final = false } = {}) {
    const clean = String(text ?? "").trim();
    if (!clean) return;
    let item = this.processedInputItems.get(key);
    if (!item) {
      item = { text: null, speaker: null, recorded: false, evaluated: false, granted: false };
      this.processedInputItems.set(key, item);
      for (const oldKey of this.processedInputItems.keys()) {
        if (this.processedInputItems.size <= 256) break;
        this.processedInputItems.delete(oldKey);
      }
    }
    // Once the final arrived, a late debounced partial never revises the item.
    if (!final && item.recorded) return;
    const changed = item.text !== clean;
    if (!changed && (item.recorded || !final)) return;
    item.text = clean;
    if (!item.speaker || item.speaker === "Meeting") item.speaker = this.#matchCaptionSpeaker(clean);
    if (final && !item.recorded) {
      item.recorded = true;
      await this.onTranscript?.({ speaker: item.speaker, text: clean, kind: "speech" });
    }
    if (changed) await this.#handleInputTranscript(clean, item);
  }

  async #handleInputTranscript(clean, item) {
    this.roomBusyUntil = this.now() + this.roomQuietGraceMs;
    const speaker = item.speaker;
    const command = addressedCommandKind(clean, this.agentName, this.agentNameAliases);
    const addressed = utteranceAddressesAgent(clean, this.agentName, this.agentNameAliases);
    const dismissed = isDismissal(clean) || command === "negation";
    // Control utterances (stop, held dismissal/invite) never grant permission,
    // including through a later revision of the same item.
    const markControl = () => { item.evaluated = true; item.control = true; };
    if (command === "stop") {
      markControl();
      this.#invalidateToolWork();
      this.followupUntil = 0;
      this.followupSpeaker = null;
      this.#suppressControlResponse();
      const speaking = this.#isPlaying() || (this.currentResponse?.allowed && !this.currentResponse.done);
      this.#emitAgentUtterance(this.playingResponse, true);
      this.#cancel(this.currentResponse);
      this.#cancel(this.playingResponse);
      // Completed generation can still have unclassified audio waiting on its
      // deadline after currentResponse has been cleared.
      for (const response of this.responses.values()) {
        if (response.speechState === "pending") this.#cancel(response);
      }
      await this.#dropHeld();
      this.pendingResponsePermission = false;
      this.playingResponse = null;
      this.playbackUntil = 0;
      this.timers.clearTimeout(this.playbackTimer);
      if (speaking) await this.onBargeIn?.();
      return;
    }
    if (this.heldResponse && addressed && dismissed) {
      markControl();
      this.#suppressControlResponse();
      return;
    }
    if (this.heldResponse && command === "invite") {
      markControl();
      this.#suppressControlResponse();
      this.heldResponse.needsInvite = false;
      this.heldResponse.invited = true;
      await this.#setHand(false);
      await this.#drainHeld();
      return;
    }
    const directlyAddressed = addressed && !dismissed;
    if (directlyAddressed) {
      this.followupUntil = this.now() + 45_000;
      this.followupSpeaker = speaker;
    } else if (speaker !== "Meeting" && this.followupSpeaker && speaker !== this.followupSpeaker) {
      this.followupUntil = 0;
      this.followupSpeaker = null;
    }
    const sameSpeaker = speaker === "Meeting" || speaker === this.followupSpeaker;
    const inFollowup = !dismissed && sameSpeaker && isFollowupCue(clean) && this.now() < this.followupUntil;
    const allowed = this.mode !== "passive" || directlyAddressed || inFollowup;
    // The completed question yields the floor to its answer. Other room speech
    // (including a new VAD speech_started before transcription arrives) still holds it.
    if ((directlyAddressed || inFollowup) && !this.roomSpeaking) this.roomBusyUntil = 0;
    // A revised transcript of the same item may grant permission it had not yet
    // granted, but never a second time and never revoke an earlier decision.
    if (item.evaluated && (item.control || item.granted || !allowed)) return;
    item.evaluated = true;
    if (allowed) item.granted = true;
    if (this.currentResponse && !this.currentResponse.decided) {
      const response = this.currentResponse;
      clearTimeout(response.cleanupTimer);
      response.decided = true;
      response.allowed = allowed;
      const bufferedAudio = response.bufferedAudio.splice(0);
      if (allowed) {
        for (const audio of bufferedAudio) await this.#receiveAudio(response, audio, { buffered: true });
        for (const call of response.pendingCalls) this.#handleFunctionCall(call);
      } else {
        this.#cancel(response);
      }
      response.pendingCalls = [];
      if (response.done) this.currentResponse = null;
    } else {
      // Providers do not guarantee whether transcription or response.created
      // arrives first, so carry this decision into the next response.
      this.pendingResponsePermission = allowed;
    }
  }

  #matchCaptionSpeaker(text) {
    const now = Date.now();
    this.captionHints = this.captionHints.filter((hint) => now - hint.at < 12_000);
    let bestIndex = -1;
    let bestScore = 0;
    for (let index = 0; index < this.captionHints.length; index += 1) {
      const score = captionSimilarity(text, this.captionHints[index].text);
      if (score >= bestScore) {
        bestScore = score;
        bestIndex = index;
      }
    }
    if (bestIndex < 0 || bestScore < 0.55) return "Meeting";
    const [match] = this.captionHints.splice(bestIndex, 1);
    return match.speaker;
  }

  #handleFunctionCall(event) {
    const isSearch = event.name === "search_code";
    const isChat = event.name === "send_chat_message";
    const handler = isSearch ? this.onCodeSearch
      : isChat ? this.onSendChat
      : ["ask_agent", "ask_codex"].includes(event.name) ? this.onHarnessRequest : null;
    if (!handler) return;
    const response = this.#responseFor(event);
    if (response?.cancelled || (event.response_id !== undefined && !response)) return;
    if (response && !response.decided) {
      response.pendingCalls.push(event);
      return;
    }
    if ((response && !response.allowed) || (this.mode === "passive" && !response?.allowed)) return;
    // The event queue owns state changes, but never waits for external tool work.
    // Tool work belongs to its response: parallel calls share one continuation.
    // Calls without a response_id cannot be grouped, so each continues alone.
    const owner = event.response_id !== undefined && response ? response : { done: true, parent: response };
    owner.toolGeneration = this.toolGeneration;
    owner.toolSocket = this.socket;
    owner.outstandingCalls = (owner.outstandingCalls ?? 0) + 1;
    const controller = new AbortController();
    this.toolControllers.add(controller);
    (owner.toolControllers ??= new Set()).add(controller);
    if (owner.parent) (owner.parent.toolControllers ??= new Set()).add(controller);
    void this.#runFunctionCall(event, handler, isSearch, controller.signal).then((output) => {
      this.#enqueue(() => {
        this.toolControllers.delete(controller);
        owner.toolControllers.delete(controller);
        owner.parent?.toolControllers.delete(controller);
        owner.outstandingCalls -= 1;
        if (this.#toolWorkStale(owner)) return;
        this.#send({
          type: "conversation.item.create",
          item: { type: "function_call_output", call_id: event.call_id, output: JSON.stringify(output) },
        });
        owner.toolOutputsReady = true;
        this.#continueAfterTools(owner);
      });
    });
  }

  #toolWorkStale(owner) {
    return owner.toolGeneration !== this.toolGeneration || owner.cancelled || owner.parent?.cancelled ||
      owner.toolSocket !== this.socket || !this.connected || this.closing;
  }

  // Continue once, after every call of the response has output and the
  // response itself is done (further calls may still be streaming before that).
  #continueAfterTools(owner) {
    if (!owner?.toolOutputsReady || owner.outstandingCalls > 0 || !owner.done || this.#toolWorkStale(owner)) return;
    owner.toolOutputsReady = false;
    this.forceNextResponse = true;
    this.#send({ type: "response.create" });
  }

  async #runFunctionCall(event, handler, isSearch, signal) {
    const isChat = event.name === "send_chat_message";
    let output;
    try {
      const args = JSON.parse(event.arguments);
      if (isSearch && (typeof args?.query !== "string" || !args.query.trim())) {
        throw new Error("query must be a nonempty string");
      }
      if (isChat && (typeof args?.text !== "string" || !args.text.trim())) throw new Error("text must be a nonempty string");
      output = await handler(isSearch ? { query: args.query } : isChat ? { text: args.text } : args, { signal });
      if (isChat) output = output === true || output === "sent" ? "sent" : "Chat send failed.";
    } catch (error) {
      output = isChat ? "Chat send failed." : isSearch ? "Code search failed. Try a more specific query."
        : { error: error.message };
    }
    return output;
  }

  #send(message, { beforeReady = false } = {}) {
    const socketOpen = this.socket?.readyState === OPEN;
    if (!socketOpen || (!beforeReady && !this.sessionReady)) {
      throw new Error(`${this.provider.id} realtime is not connected`);
    }
    this.socket.send(JSON.stringify(message));
  }
}
