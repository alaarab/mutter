import { bitrateWithin, missingPackets, SAMPLES_PER_SEQUENCE_UNIT } from '../src/voice.js';
import { UNDERRUN_CONFIRM_MS } from './jitter.js';

const SAMPLE_RATE = 48_000;
const FRAME_MS = 20;
const FRAME_SAMPLES = 960;
const FRAMES_PER_PACKET = FRAME_MS / 10;
const MICROS_PER_SEQUENCE_UNIT = 10_000;
const HANGOVER_MS = 400;
const VAD_OPEN = 0.5;
const VAD_HOLD = 0.3;
const NO_VAD = -1;
const FLOOR_RISE_DB_PER_FRAME = (0.5 * FRAME_MS) / 1000;
const THRESHOLD_ABOVE_FLOOR_DB = 12;
const VAD_LEVEL_ABOVE_FLOOR_DB = 6;
const SILENCE_DB = -90;
const LEVEL_EVENT_EVERY_FRAMES = 3;
const CAPTURE_STALL_MS = 150;
const STALL_LOG_INTERVAL_MS = 2000;
const DEVICE_LIST_TIMEOUT_MS = 2000;
const OUTPUT_RETRY_MS = 500;
const MICROPHONE_RETRY_MS = [500, 1000, 2000];
const ENCODER_RETRY_MS = 500;
const BLOCKED_START_MS = 500;
export const MICROPHONE_BLOCKED = 'Microphone blocked';
const MAX_CONCEALED_PACKETS = 3;
const MAX_GAP_PACKETS = 25;
const CONCEAL_FLOOR = 0.4;
const CONCEAL_FADE_SAMPLES = 96;
const REORDER_WAIT_MS = 30;
const MAX_REORDER_DEPTH = 1;
// Desktop Mumble can start counting from zero again after silence.
const LATE_TOLERANCE_UNITS = 100;
const RESTART_AFTER_MS = 1000;
const RECENT_PACKETS = 8;
const OPUS_COMPLEXITY = 10;
const EXPECTED_PACKET_LOSS_PERCENT = 10;
const OPUS_FRAME_MS = [
  10, 20, 40, 60, 10, 20, 40, 60, 10, 20, 40, 60, 10, 20, 10, 20,
  2.5, 5, 10, 20, 2.5, 5, 10, 20, 2.5, 5, 10, 20, 2.5, 5, 10, 20,
];

function opusSequenceUnits(opus) {
  const config = opus[0] >> 3;
  const code = opus[0] & 3;
  const frames = code === 0 ? 1 : code === 3 ? opus[1] & 63 : 2;
  return Math.max(1, Math.round(frames * OPUS_FRAME_MS[config] / 10));
}

function rmsDb(samples) {
  let sum = 0;
  for (let i = 0; i < samples.length; i++) {
    sum += samples[i] * samples[i];
  }
  return 20 * Math.log10(Math.sqrt(sum / samples.length) + 1e-9);
}

function concealmentFills(pcm, count) {
  const fills = [];
  const total = pcm.length * count;
  let position = 0;
  for (let index = 0; index < count; index++) {
    const mirrored = index % 2 === 0;
    const fill = new Float32Array(pcm.length);
    for (let i = 0; i < pcm.length; i++, position++) {
      const source = mirrored ? pcm[pcm.length - 1 - i] : pcm[i];
      let envelope = 1 - (1 - CONCEAL_FLOOR) * (position / total);
      const remaining = total - position;
      if (remaining <= CONCEAL_FADE_SAMPLES) {
        envelope *= remaining / CONCEAL_FADE_SAMPLES;
      }
      fill[i] = source * envelope;
    }
    fills.push(fill);
  }
  return fills;
}

function fadeIn(pcm) {
  const fade = Math.min(CONCEAL_FADE_SAMPLES, pcm.length);
  for (let i = 0; i < fade; i++) {
    pcm[i] *= i / fade;
  }
}

function captureErrorText(error) {
  if (error.name === 'NotAllowedError') {
    return MICROPHONE_BLOCKED;
  }
  if (error.name === 'NotFoundError') {
    return 'No microphone';
  }
  return error.message;
}

export class AudioEngine extends EventTarget {
  inputLevelDb = -80;
  noiseFloorDb = -60;
  effectiveThresholdDb = -38;
  isTransmitting = false;
  pttSource = null;
  get pttPressed() { return this.pttSource !== null; }
  muted = false;
  deafened = false;
  running = false;
  captureError = null;
  neural = undefined;
  stats = { packetsIn: 0, samplesOut: 0, concealed: 0, underruns: 0, captureStalls: 0, jitterMs: null };

  #context = null;
  #mixer = null;
  #framer = null;
  #captureEpoch = 0;
  #stream = null;
  #source = null;
  #encoder = null;
  #decoders = new Map();
  #receivers = new Map();
  #gateOpen = false;
  #closing = false;
  #lastVoiceAt = 0;
  #pendingTerminators = [];
  #timestamp = 0;
  #levelTick = 0;
  #vadCandidate = null;
  #pttRelease = null;
  #lastFrameAt = 0;
  #lastStallLogAt = 0;
  #rnnoiseBytes = null;
  #captureResolve = null;
  #generation = 0;
  #starting = null;
  #isHeldBack = false;
  #microphoneRequest = 0;
  #recoveringDevices = null;

  constructor(client, settings) {
    super();
    this.client = client;
    this.settings = settings;
    this.deafened = settings.selfDeaf === true;
    this.muted = settings.selfMute === true || this.deafened;
    client.addEventListener('voice', (event) => this.#onVoice(event.detail));
    client.addEventListener('users', () => this.#pruneDecoders());
    client.addEventListener('server', () => this.#reconfigureEncoder());
    client.addEventListener('state', () => this.#syncMedia());
    client.addEventListener('media', () => this.#syncMedia());
    navigator.mediaDevices?.addEventListener('devicechange', () => this.#onDeviceChange());
  }

  static get supported() {
    return (
      typeof AudioEncoder !== 'undefined' &&
      typeof AudioDecoder !== 'undefined' &&
      'audioWorklet' in AudioContext.prototype
    );
  }

  static get canPickOutput() {
    return typeof AudioContext !== 'undefined' && 'setSinkId' in AudioContext.prototype;
  }

  get thresholdDb() {
    return this.settings.autoSensitivity ? this.effectiveThresholdDb : this.settings.vadThresholdDb;
  }

  start(options = {}) {
    if (this.running) {
      return Promise.resolve();
    }
    if (this.#starting?.generation === this.#generation) {
      return this.#starting.promise;
    }
    const starting = { generation: this.#generation, promise: null };
    starting.promise = this.#startFresh(options, starting.generation);
    this.#starting = starting;
    const forgetStart = () => {
      if (this.#starting === starting) {
        this.#starting = null;
      }
    };
    starting.promise.then(forgetStart, forgetStart);
    return starting.promise;
  }

  async #startFresh({ source }, generation) {
    const isStale = () => generation !== this.#generation;
    const context = new AudioContext({ sampleRate: SAMPLE_RATE, latencyHint: 'interactive' });
    try {
      await context.audioWorklet.addModule('/app/worklets.js');
    } catch (error) {
      context.close().catch(() => {});
      throw error;
    }
    if (isStale()) {
      context.close().catch(() => {});
      return;
    }
    this.#context = context;
    context.onerror = () => this.#recoverOutput(context);
    context.onstatechange = () => {
      if (this.#context !== context) return;
      if (context.state !== 'running') {
        this.#interruptCapture();
        this.#clearPlayback();
      } else {
        this.#retryMicrophone();
      }
    };
    try {
      this.#createMixer();
      this.#createFramer();
      this.#createEncoder();
      this.running = true;
      await this.#applySink();
      if (isStale()) {
        return;
      }
      await this.#resume(context);
      if (isStale()) {
        return;
      }
      if (source === 'tone') {
        this.#startTestTone();
      } else {
        await this.#openMicrophone();
        if (!isStale() && this.#lacksChosenOutput()) {
          await this.#applySink();
        }
      }
    } catch (error) {
      if (!isStale()) {
        await this.stop();
      }
      throw error;
    }
    if (!isStale()) {
      this.#emit('state');
    }
  }

  // A page that opened by itself, with #auto, stays silent until its first click or key.
  async #resume(context) {
    this.#isHeldBack = true;
    const waiting = new AbortController();
    const retry = () => context.resume().catch(() => waiting.abort());
    for (const eventName of ['pointerup', 'keydown']) {
      window.addEventListener(eventName, retry, { capture: true, signal: waiting.signal });
    }
    const say = (text) => {
      if (this.#context === context) {
        this.captureError = text;
        this.#emit('state');
      }
    };
    const notice = setTimeout(() => say('Click to turn on voice'), BLOCKED_START_MS);
    try {
      await context.resume();
    } finally {
      waiting.abort();
      clearTimeout(notice);
      if (this.#context === context) this.#isHeldBack = false;
      say(null);
    }
  }

  async stop() {
    this.#generation++;
    this.#microphoneRequest++;
    this.#recoveringDevices = null;
    this.captureError = null;
    if (!this.running && !this.#context) {
      return;
    }
    this.running = false;
    const context = this.#context;
    this.#source?.disconnect();
    this.#framer?.disconnect();
    this.#stopStream();
    this.#closeQuietly(this.#encoder);
    this.#clearPlayback();
    this.#context = null;
    this.#mixer = null;
    this.#framer = null;
    this.#source = null;
    this.#encoder = null;
    this.#endTransmission();
    this.#gateOpen = false;
    this.#closing = false;
    this.#pendingTerminators = [];
    this.#setTransmitting(false);
    await context?.close().catch(() => {});
    this.#emit('state');
  }

  async setProcessing(patch) {
    this.settings.processing = { ...this.settings.processing, ...patch };
    if (this.running) {
      await this.#openMicrophone();
    }
  }

  async setInputDevice(deviceId) {
    this.settings.inputDeviceId = deviceId;
    if (this.running) {
      await this.#openMicrophone();
    }
  }

  async devices() {
    let timer;
    try {
      const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve(null), DEVICE_LIST_TIMEOUT_MS); });
      const all = await Promise.race([navigator.mediaDevices.enumerateDevices(), timeout]);
      if (!all) {
        this.#diag('the browser did not answer enumerateDevices()');
        return [];
      }
      return all;
    } catch {
      return [];
    } finally {
      clearTimeout(timer);
    }
  }

  async setOutputDevice(deviceId) {
    this.settings.outputDeviceId = deviceId;
    await this.#applySink();
    this.#emit('state');
  }

  applySink(element) {
    element.setSinkId?.(this.#context?.sinkId ?? this.settings.outputDeviceId ?? '').catch(() => {});
  }

  setBitrate(bitsPerSecond) {
    this.settings.bitrate = bitsPerSecond;
    this.#reconfigureEncoder();
  }

  #reconfigureEncoder() {
    if (this.#encoder?.state === 'configured') {
      this.#encoder.configure(this.#encoderConfig());
    }
  }

  setNoiseSuppression(level) {
    this.settings.noiseSuppression = level;
    this.#framer?.port.postMessage({ type: 'suppress', level });
    this.#emit('state');
  }

  setMuted(on) {
    if (!on && this.muted) this.#captureBoundary();
    this.muted = on;
    this.client.setSelfMute(on);
    if (on) {
      this.#endTransmission();
    } else {
      this.setDeafened(false, false);
    }
    this.#rememberSelfState();
    this.#emit('state');
  }

  setDeafened(on, syncWithServer = true) {
    this.deafened = on;
    this.#mixer?.port.postMessage({ type: 'master', gain: on ? 0 : 1 });
    if (syncWithServer) {
      this.client.setSelfDeaf(on);
    }
    if (on) {
      this.muted = true;
      this.#endTransmission();
    }
    this.#rememberSelfState();
    this.#emit('state');
  }

  #rememberSelfState() {
    if (this.settings.selfMute === this.muted && this.settings.selfDeaf === this.deafened) {
      return;
    }
    this.settings.selfMute = this.muted;
    this.settings.selfDeaf = this.deafened;
    this.#emit('selfstate');
  }

  setPTT(pressed, source = 'button') {
    if (pressed === this.pttPressed) return;
    if (pressed && (this.settings.transmitMode === 'ptt' || !this.#gateOpen)) this.#captureBoundary();
    this.pttSource = pressed ? source : null;
    if (!pressed && this.settings.transmitMode === 'ptt') {
      if (this.#source && this.#context.state === 'running' && !this.muted && this.client.mediaState === 'ready') {
        this.#pttRelease = {
          sample: Math.round(this.#context.currentTime * SAMPLE_RATE),
          timer: setTimeout(() => this.#endTransmission(), CAPTURE_STALL_MS),
        };
        this.#framer.port.postMessage({ type: 'finish' });
      } else {
        this.#endTransmission();
      }
    }
    this.#emit('state');
  }

  setTransmitMode(mode) {
    if (mode !== this.settings.transmitMode) this.#endTransmission();
    if (this.settings.transmitMode === 'ptt' && mode !== 'ptt' && !this.pttPressed) {
      this.#captureBoundary();
    }
    this.settings.transmitMode = mode;
  }

  #syncMedia() {
    if (this.client.mediaState === 'ready') {
      this.#captureBoundary();
    } else {
      this.#gateOpen = false;
      this.#closing = false;
      this.#endTransmission();
      this.#setTransmitting(false);
    }
  }

  #captureBoundary() {
    this.#vadCandidate = null;
    if (this.#pttRelease) this.#endTransmission();
    this.#framer?.port.postMessage({ type: 'boundary', epoch: ++this.#captureEpoch });
  }

  #interruptCapture() {
    this.#endTransmission();
    this.#setTransmitting(false);
    this.#captureBoundary();
  }

  setUserVolume(session, gain) {
    this.client.setListening(session, { localVolume: gain });
    this.#updateGain(session);
  }

  setUserLocalMute(session, on) {
    this.client.setListening(session, { localMute: on });
    this.#updateGain(session);
  }

  // The mixer keeps a second of sound for everyone it hears of, so it only hears of those who spoke.
  #updateGain(session) {
    if (!this.#decoders.has(session)) {
      return;
    }
    const user = this.client.users.get(session);
    const gain = user?.localMute ? 0 : (user?.localVolume ?? 1);
    this.#mixer?.port.postMessage({ type: 'gain', session, gain });
  }

  captureOutput(milliseconds) {
    if (!this.#mixer) {
      return Promise.resolve(new Float32Array(0));
    }
    return new Promise((resolve) => {
      this.#captureResolve = resolve;
      this.#mixer.port.postMessage({ type: 'capture', samples: Math.round((milliseconds / 1000) * SAMPLE_RATE) });
    });
  }

  resync() {
    if (this.deafened) {
      this.client.setSelfDeaf(true);
    } else if (this.muted) {
      this.client.setSelfMute(true);
    }
  }

  #createMixer() {
    this.#mixer = new AudioWorkletNode(this.#context, 'mutter-mixer', { outputChannelCount: [2] });
    this.#mixer.connect(this.#context.destination);
    this.#mixer.port.postMessage({ type: 'master', gain: this.deafened ? 0 : 1 });
    this.#mixer.port.onmessage = ({ data }) => {
      if (data.type === 'capture') {
        this.#captureResolve?.(data.samples);
        this.#captureResolve = null;
        return;
      }
      if (data.type === 'health') {
        this.stats.underruns += data.underruns;
        this.stats.jitterMs = data.jitterMs;
        const dry = data.underruns ? `playback ran dry ${data.underruns}× in the last second — ` : '';
        this.#diag(`${dry}${data.reason}; buffer now ${data.jitterMs} ms`);
      }
    };
  }

  #createFramer() {
    const framer = new AudioWorkletNode(this.#context, 'mutter-framer', { numberOfInputs: 1, numberOfOutputs: 0 });
    this.#framer = framer;
    this.#captureEpoch = 0;
    framer.port.onmessage = ({ data }) => {
      if (this.#framer !== framer) return;
      if (data.type === 'rnnoise') {
        this.#onRnnoiseStatus(data);
      } else if (data.epoch === this.#captureEpoch && this.#context.state === 'running') {
        if (data.type === 'finished') {
          if (this.#pttRelease) this.#endTransmission();
          return;
        }
        if (this.#pttRelease) {
          // A render quantum can cross the release before the worklet gets the message.
          const count = this.#pttRelease.sample - data.start;
          if (count <= 0) return;
          if (count < FRAME_SAMPLES) data.samples.fill(0, count);
        }
        this.#onFrame(data.samples, data.vad);
      }
    };
    this.#framer.port.postMessage({ type: 'suppress', level: this.settings.noiseSuppression });
    this.#loadRnnoise();
  }

  #onRnnoiseStatus({ ready, error }) {
    this.neural = ready;
    this.#diag(ready ? 'RNNoise ready' : `RNNoise failed: ${error}`);
    if (!ready && this.settings.noiseSuppression === 'neural') {
      this.setNoiseSuppression('strong');
    }
    this.#emit('state');
  }

  async #loadRnnoise() {
    if (this.neural === false) {
      return;
    }
    const framer = this.#framer;
    try {
      this.#rnnoiseBytes ??= await (await fetch('/app/rnnoise.wasm')).arrayBuffer();
      if (this.#framer !== framer) {
        return;
      }
      const copy = this.#rnnoiseBytes.slice(0);
      framer.port.postMessage({ type: 'rnnoise', bytes: copy }, [copy]);
    } catch (error) {
      this.neural = false;
      this.#diag(`RNNoise unavailable: ${error.message}`);
      if (this.settings.noiseSuppression === 'neural') {
        this.setNoiseSuppression('strong');
      }
    }
  }

  #createEncoder() {
    const encoder = new AudioEncoder({
      output: (chunk) => this.#onEncodedChunk(chunk),
      error: (error) => {
        this.#diag(`encoder error: ${error.message}`);
        this.#pendingTerminators = [];
        if (!this.#gateOpen) {
          this.#setTransmitting(false);
        }
        setTimeout(() => {
          if (this.#encoder === encoder) {
            this.#createEncoder();
          }
        }, ENCODER_RETRY_MS);
      },
    });
    encoder.configure(this.#encoderConfig());
    this.#encoder = encoder;
  }

  #encoderConfig() {
    return {
      codec: 'opus',
      sampleRate: SAMPLE_RATE,
      numberOfChannels: 1,
      bitrate: bitrateWithin(this.client.serverInfo.maxBandwidth, this.settings.bitrate, 1000 / FRAME_MS),
      opus: {
        frameDuration: FRAME_MS * 1000,
        application: 'voip',
        signal: 'voice',
        complexity: OPUS_COMPLEXITY,
        useinbandfec: true,
        packetlossperc: EXPECTED_PACKET_LOSS_PERCENT,
      },
    };
  }

  #onEncodedChunk(chunk) {
    const bytes = new Uint8Array(chunk.byteLength);
    chunk.copyTo(bytes);
    const isTerminator = this.#pendingTerminators.shift() ?? false;
    this.client.sendAudio(bytes, FRAMES_PER_PACKET, isTerminator);
    if (isTerminator && !this.#gateOpen) {
      this.#setTransmitting(false);
    }
  }

  #startTestTone() {
    const oscillator = new OscillatorNode(this.#context, { frequency: 440 });
    const gain = new GainNode(this.#context, { gain: 0.2 });
    oscillator.connect(gain);
    oscillator.start();
    this.#source = gain;
    this.#source.connect(this.#framer);
    this.#diag('voice started (test tone)');
  }

  #microphoneConstraints(id) {
    const { processing } = this.settings;
    return {
      echoCancellation: processing.echo !== false,
      noiseSuppression: !!processing.noise,
      autoGainControl: processing.gain !== false,
      voiceIsolation: !!processing.noise,
      channelCount: 1,
      sampleRate: SAMPLE_RATE,
      ...(id ? { deviceId: { exact: id } } : {}),
    };
  }

  #stopStream() {
    this.#stream?.getTracks().forEach((track) => track.stop());
    this.#stream = null;
  }

  #retryMicrophone(retry = 0) {
    if (this.running && !this.#isHeldBack && !this.#recoveringDevices && this.#context.state === 'running' &&
        this.captureError && this.captureError !== MICROPHONE_BLOCKED) {
      this.#openMicrophone(this.settings.inputDeviceId, retry);
    }
  }

  async #openMicrophone(deviceId = this.settings.inputDeviceId, retry = 0) {
    const request = ++this.#microphoneRequest;
    this.#source?.disconnect();
    if (this.#source) this.#interruptCapture();
    this.#stopStream();
    this.#source = null;
    this.captureError = null;
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: this.#microphoneConstraints(deviceId) });
    } catch (error) {
      if (request !== this.#microphoneRequest || !this.running) {
        return;
      }
      if (deviceId && error.name !== 'NotAllowedError') {
        return this.#openMicrophone('', retry);
      }
      this.captureError = captureErrorText(error);
      this.#endTransmission();
      this.#diag(`microphone unavailable: ${error.name} ${error.message} — playback only`);
      this.#emit('state');
      if (error.name !== 'NotAllowedError' && retry < MICROPHONE_RETRY_MS.length) {
        setTimeout(() => {
          if (request === this.#microphoneRequest) this.#retryMicrophone(retry + 1);
        }, MICROPHONE_RETRY_MS[retry]);
      }
      return;
    }
    if (request !== this.#microphoneRequest || !this.running) {
      stream.getTracks().forEach((track) => track.stop());
      return;
    }
    this.#stream = stream;
    const track = stream.getAudioTracks()[0];
    this.#source = new MediaStreamAudioSourceNode(this.#context, { mediaStream: stream });
    this.#source.connect(this.#framer);
    track.onended = () => {
      this.#diag('microphone track ended');
      this.#openMicrophone();
    };
    this.#diag(`voice started (${track.label || 'microphone'})`);
    this.#emit('state');
  }

  async #applySink() {
    const context = this.#context;
    const id = this.settings.outputDeviceId;
    if (!context?.setSinkId) {
      this.#emit('output');
      return;
    }
    try {
      await context.setSinkId(id);
      this.#diag(`output → ${id ? id.slice(0, 8) : 'system default'}`);
    } catch (error) {
      this.#diag(`output device rejected, using the system default: ${error.message}`);
      await context.setSinkId('').catch(() => {});
    }
    if (this.#context === context) this.#emit('output');
  }

  #lacksChosenOutput() {
    const id = this.settings.outputDeviceId;
    return !!id && this.#context.sinkId !== id;
  }

  // Losing the output device suspends the whole context, the microphone with it.
  async #recoverOutput(context) {
    this.#diag('the output device failed, using the system default');
    await context.setSinkId?.('').catch(() => {});
    if (this.#context === context) this.#emit('output');
    setTimeout(() => {
      if (this.#context === context) {
        context.resume().catch(() => {});
      }
    }, OUTPUT_RETRY_MS);
  }

  // Goes back to the chosen devices when they are plugged in again.
  async #onDeviceChange() {
    if (!this.running || this.#isHeldBack) {
      return;
    }
    const context = this.#context;
    const recovery = this.devices();
    this.#recoveringDevices = recovery;
    const devices = await recovery;
    if (this.#recoveringDevices !== recovery) return;
    if (this.#isHeldBack) {
      this.#recoveringDevices = null;
      return;
    }
    const isPresent = (id) => devices.some((device) => device.deviceId === id);
    if (context.state !== 'running') {
      await this.#applySink();
      if (this.#recoveringDevices !== recovery) return;
      await context.resume().catch(() => {});
    } else if (this.#lacksChosenOutput() && isPresent(this.settings.outputDeviceId)) {
      await this.#applySink();
    }
    if (this.#recoveringDevices !== recovery) return;
    this.#recoveringDevices = null;
    const chosen = this.settings.inputDeviceId;
    const current = this.#stream?.getAudioTracks()[0].getSettings().deviceId;
    const chosenIsBack = current && chosen && current !== chosen && isPresent(chosen);
    if (chosenIsBack) this.#openMicrophone();
    else this.#retryMicrophone();
  }

  #noteCaptureStall() {
    const now = performance.now();
    const gap = now - this.#lastFrameAt;
    const stalled = this.#lastFrameAt && gap > CAPTURE_STALL_MS;
    if (stalled && now - this.#lastStallLogAt > STALL_LOG_INTERVAL_MS) {
      this.#lastStallLogAt = now;
      this.stats.captureStalls++;
      this.#diag(`capture stalled ${Math.round(gap)} ms — the page was busy`);
    }
    this.#lastFrameAt = now;
  }

  #trackNoiseFloor(db) {
    if (this.#gateOpen || db <= SILENCE_DB) {
      return;
    }
    if (db < this.noiseFloorDb) {
      this.noiseFloorDb = db;
    } else {
      this.noiseFloorDb = Math.min(db, this.noiseFloorDb + FLOOR_RISE_DB_PER_FRAME);
    }
    this.effectiveThresholdDb = Math.min(-15, Math.max(-60, this.noiseFloorDb + THRESHOLD_ABOVE_FLOOR_DB));
  }

  #onFrame(samples, vad = NO_VAD) {
    if (!this.running) {
      return;
    }
    this.#noteCaptureStall();
    const db = rmsDb(samples);
    this.inputLevelDb = db;
    if (++this.#levelTick % LEVEL_EVENT_EVERY_FRAMES === 0) {
      this.#emit('level');
    }
    this.#trackNoiseFloor(db);
    const wants = this.#wantsToTransmit(db, vad);
    const first = this.#vadCandidate;
    this.#vadCandidate = null;
    if (wants && !this.#gateOpen && this.settings.transmitMode === 'vad' && !this.pttPressed && !first) {
      this.#vadCandidate = samples;
      return;
    }
    this.#updateGate(wants);
    if (!this.#gateOpen && !this.#closing) {
      return;
    }
    if (this.#encoder?.state !== 'configured') {
      return;
    }
    if (this.#closing && (this.muted || this.deafened || this.settings.transmitMode === 'ptt')) {
      samples.fill(0);
    }
    if (wants && first) this.#encodeFrame(first);
    this.#encodeFrame(samples);
  }

  #updateGate(wants) {
    const now = performance.now();
    const hangover = this.settings.transmitMode === 'ptt' ? 0 : HANGOVER_MS;
    if (wants) {
      this.#lastVoiceAt = now;
      if (!this.#gateOpen) {
        this.#gateOpen = true;
        this.#closing = false;
        this.#setTransmitting(true);
      }
    } else if (this.#gateOpen && now - this.#lastVoiceAt > hangover) {
      this.#closeGate();
    }
  }

  #encodeFrame(samples) {
    this.#pendingTerminators.push(this.#closing);
    this.#closing = false;
    this.#encoder.encode(
      new AudioData({
        format: 'f32-planar',
        sampleRate: SAMPLE_RATE,
        numberOfFrames: FRAME_SAMPLES,
        numberOfChannels: 1,
        timestamp: this.#timestamp,
        data: samples,
      })
    );
    this.#timestamp += FRAME_MS * 1000;
  }

  #wantsToTransmit(db, vad) {
    // Its last frames can arrive after the microphone is gone, with no other to end what they start.
    if (this.muted || this.captureError || this.client.mediaState !== 'ready') {
      return false;
    }
    switch (this.settings.transmitMode) {
      case 'continuous':
        return true;
      case 'ptt':
        return this.pttPressed || !!this.#pttRelease;
      default:
        if (this.pttPressed) {
          return true;
        }
        if (vad >= 0) {
          const vadThreshold = this.#gateOpen ? VAD_HOLD : VAD_OPEN;
          const levelFloor = Math.min(this.thresholdDb, this.noiseFloorDb + VAD_LEVEL_ABOVE_FLOOR_DB);
          return vad >= vadThreshold && db > levelFloor;
        }
        return db > this.thresholdDb;
    }
  }

  #closeGate() {
    if (this.#gateOpen) {
      this.#gateOpen = false;
      this.#closing = true;
    }
  }

  #endTransmission() {
    clearTimeout(this.#pttRelease?.timer);
    this.#pttRelease = null;
    this.#vadCandidate = null;
    this.#closeGate();
    if (this.#closing && this.#encoder?.state === 'configured') {
      this.#encodeFrame(new Float32Array(FRAME_SAMPLES));
    }
  }

  #setTransmitting(on) {
    if (this.isTransmitting !== on) {
      this.isTransmitting = on;
      this.#emit('transmit');
    }
  }

  #canPlay() {
    if (this.#context?.state === 'running') return true;
    this.#clearPlayback();
    return false;
  }

  #onVoice(packet) {
    if (!this.running || this.deafened || !this.#canPlay()) {
      return;
    }
    this.stats.packetsIn++;
    if (!packet.opus.length && (!packet.isTerminator || !this.#receivers.has(packet.session))) return;
    const receiver = this.#receiverFor(packet.session);
    const sequence = Number(packet.frameNumber);
    const now = performance.now();
    const gap = now - receiver.lastPacketAt;
    const restart = receiver.restart;
    receiver.restart = null;
    if (restart && sequence === restart.next && now - restart.at <= UNDERRUN_CONFIRM_MS &&
        (sequence < receiver.nextSequence || restart.sequence === 0)) {
      this.#restartCount(receiver);
      this.#play(receiver, restart.packet, restart.sequence);
    } else if (receiver.nextSequence !== null && sequence < receiver.nextSequence) {
      const behind = receiver.nextSequence - sequence;
      if (!packet.opus.length || (behind <= LATE_TOLERANCE_UNITS && gap < RESTART_AFTER_MS)) return;
      const previous = receiver.recent.get(sequence);
      const duplicate = previous?.length === packet.opus.length && previous.every((byte, i) => byte === packet.opus[i]);
      if (duplicate && sequence !== 0) return;
      // A repeated zero or a count with its first packet missing needs a second packet.
      if (sequence !== 0 || duplicate) {
        receiver.restart = { packet, sequence, next: sequence + opusSequenceUnits(packet.opus), at: now };
        return;
      }
      this.#restartCount(receiver);
    } else if (packet.opus.length && gap > UNDERRUN_CONFIRM_MS) {
      receiver.lastSequence = null;
    }
    receiver.lastPacketAt = now;
    receiver.pending.set(sequence, packet);
    this.#drainPending(receiver, false);
  }

  #restartCount(receiver) {
    this.#drainPending(receiver, true);
    receiver.recent.clear();
    receiver.nextSequence = null;
    receiver.lastSequence = null;
    receiver.queue.push({ broke: true });
  }

  #receiverFor(session) {
    let receiver = this.#receivers.get(session);
    if (!receiver) {
      receiver = {
        session,
        nextSequence: null,
        restart: null,
        recent: new Map(),
        lastSequence: null,
        lastPacketAt: 0,
        lastPcm: null,
        unitsPerPacket: FRAMES_PER_PACKET,
        pending: new Map(),
        flushTimer: null,
        queue: [],
        fadeInNext: false,
      };
      this.#receivers.set(session, receiver);
    }
    return receiver;
  }

  #drainPending(receiver, flushing) {
    while (receiver.pending.size) {
      const lowest = Math.min(...receiver.pending.keys());
      const inOrder = receiver.lastSequence === null || lowest === receiver.nextSequence;
      if (!inOrder && !flushing && receiver.pending.size <= MAX_REORDER_DEPTH) {
        receiver.flushTimer ??= setTimeout(() => {
          receiver.flushTimer = null;
          if (this.#canPlay()) this.#drainPending(receiver, true);
        }, REORDER_WAIT_MS);
        return;
      }
      const packet = receiver.pending.get(lowest);
      receiver.pending.delete(lowest);
      if (!packet.opus.length) {
        if (receiver.lastSequence !== null) {
          receiver.nextSequence = lowest;
          receiver.lastSequence = null;
          receiver.queue.push({ ending: true });
          this.#emitReady(receiver);
        }
        continue;
      }
      if (!inOrder) {
        this.#scheduleConcealment(receiver, lowest);
      }
      this.#play(receiver, packet, lowest);
    }
    clearTimeout(receiver.flushTimer);
    receiver.flushTimer = null;
  }

  #scheduleConcealment(receiver, targetSequence) {
    if (receiver.lastSequence === null) {
      return;
    }
    const packetSamples = receiver.unitsPerPacket * SAMPLES_PER_SEQUENCE_UNIT;
    const missing = missingPackets(receiver.lastSequence, packetSamples, targetSequence);
    if (missing <= 0) {
      return;
    }
    if (missing > MAX_GAP_PACKETS) {
      receiver.queue.push({ broke: true });
      return;
    }
    receiver.queue.push({ fills: missing, packetSamples });
  }

  #play(receiver, packet, sequence) {
    const decoder = this.#decoderFor(receiver.session);
    if (decoder.state !== 'configured') {
      return;
    }
    const timestamp = sequence * MICROS_PER_SEQUENCE_UNIT;
    decoder.decode(new EncodedAudioChunk({ type: 'key', timestamp, data: packet.opus }));
    receiver.queue.push({ pcm: null, isTerminator: packet.isTerminator });
    receiver.recent.set(sequence, packet.opus);
    if (receiver.recent.size > RECENT_PACKETS) receiver.recent.delete(receiver.recent.keys().next().value);
    receiver.lastSequence = packet.isTerminator ? null : sequence;
    receiver.unitsPerPacket = opusSequenceUnits(packet.opus);
    receiver.nextSequence = sequence + receiver.unitsPerPacket;
  }

  #decoderFor(session) {
    let decoder = this.#decoders.get(session);
    if (decoder) {
      return decoder;
    }
    decoder = new AudioDecoder({
      output: (audio) => {
        if (this.#decoders.get(session) !== decoder || !this.#canPlay()) {
          audio.close();
          return;
        }
        this.#onDecoded(session, audio);
      },
      error: (error) => {
        if (this.#decoders.get(session) !== decoder) return;
        this.#diag(`decoder ${session}: ${error.message}`);
        this.#decoders.delete(session);
        this.#receivers.get(session)?.queue.splice(0);
      },
    });
    decoder.configure({ codec: 'opus', sampleRate: SAMPLE_RATE, numberOfChannels: 1 });
    this.#decoders.set(session, decoder);
    this.#updateGain(session);
    return decoder;
  }

  #onDecoded(session, audio) {
    const pcm = new Float32Array(audio.numberOfFrames);
    audio.copyTo(pcm, { planeIndex: 0, format: 'f32-planar' });
    audio.close();
    this.stats.samplesOut += pcm.length;
    const receiver = this.#receivers.get(session);
    const waiting = receiver?.queue.find((item) => item.fills === undefined && item.pcm === null);
    if (!waiting) {
      this.#mixer?.port.postMessage({ type: 'push', session, samples: pcm }, [pcm.buffer]);
      return;
    }
    waiting.pcm = pcm;
    this.#emitReady(receiver);
  }

  #emitReady(receiver) {
    while (receiver.queue.length) {
      const item = receiver.queue[0];
      if (item.broke) {
        this.#emitBreak(receiver);
      } else if (item.ending) {
        this.#mixer?.port.postMessage({ type: 'end', session: receiver.session });
      } else if (item.fills !== undefined) {
        this.#emitFills(receiver, item.fills, item.packetSamples);
      } else if (item.pcm) {
        this.#emitDecoded(receiver, item);
      } else {
        return;
      }
      receiver.queue.shift();
    }
  }

  #emitBreak(receiver) {
    receiver.fadeInNext = true;
    receiver.lastPcm = null;
    this.#mixer?.port.postMessage({ type: 'end', session: receiver.session });
  }

  #emitFills(receiver, fills, packetSamples) {
    receiver.fadeInNext = true;
    if (!receiver.lastPcm) {
      return;
    }
    const repeated = Math.min(fills, MAX_CONCEALED_PACKETS);
    for (const fill of concealmentFills(receiver.lastPcm, repeated)) {
      this.#mixer?.port.postMessage({ type: 'push', session: receiver.session, samples: fill }, [fill.buffer]);
    }
    for (let extra = repeated; extra < fills; extra++) {
      const quiet = new Float32Array(packetSamples);
      this.#mixer?.port.postMessage({ type: 'push', session: receiver.session, samples: quiet }, [quiet.buffer]);
    }
    this.stats.concealed += fills;
  }

  #emitDecoded(receiver, item) {
    const pcm = item.pcm;
    if (receiver.fadeInNext) {
      fadeIn(pcm);
      receiver.fadeInNext = false;
    }
    receiver.lastPcm = pcm.slice();
    this.#mixer?.port.postMessage({ type: 'push', session: receiver.session, samples: pcm }, [pcm.buffer]);
    if (item.isTerminator) {
      this.#mixer?.port.postMessage({ type: 'end', session: receiver.session });
    }
  }

  #clearPlayback() {
    for (const session of this.#receivers.keys()) {
      this.#removeReceiver(session);
    }
  }

  #pruneDecoders() {
    for (const session of this.#receivers.keys()) {
      if (!this.client.users.has(session)) this.#removeReceiver(session);
    }
  }

  #removeReceiver(session) {
    this.#closeQuietly(this.#decoders.get(session));
    this.#decoders.delete(session);
    clearTimeout(this.#receivers.get(session).flushTimer);
    this.#receivers.delete(session);
    this.#mixer?.port.postMessage({ type: 'remove', session });
  }

  #closeQuietly(codec) {
    try {
      codec?.close();
    } catch {}
  }

  #emit(name) {
    this.dispatchEvent(new CustomEvent(name));
  }

  #diag(message) {
    this.client.diag('audio', message);
  }
}
