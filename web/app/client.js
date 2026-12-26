import {
  DEFAULT_PORT,
  CLIENT_VERSION,
  FrameParser,
  MessageType,
  decode,
  versionMessage,
  authenticateMessage,
  pingMessage,
  userStateMessage,
  textMessage,
  udpTunnel,
  pluginDataMessage,
  createChannelMessage,
  userStatsRequest,
  requestBlobMessage,
  REJECT_REASONS,
} from '../src/mumble.js';
import { encodeAudio, decodeVoice, wireFormatFor } from '../src/voice.js';
import { escapeHtml } from './chat.js';
import { SERVER_PACE_MS, ServerPace } from './server-pace.js';

const REJECT_USERNAME_IN_USE = 5;
const USERNAME_RETRIES_BEFORE_RENAME = 2;
const PING_INTERVAL_MS = 5000;
const WATCHDOG_MS = 20_000;
const HANDSHAKE_TIMEOUT_MS = 20_000;
const MAX_CACHED_BLOBS = 256;
const TALK_SWEEP_MS = 100;
const TALK_HOLD_MS = 250;
const MAX_RECONNECT_DELAY_MS = 30_000;
const MAX_MESSAGES = 2000;
const MAX_HISTORY_BYTES = 8_000_000;
const historyEncoder = new TextEncoder();
const messageBytes = (message) => historyEncoder.encode(message.html).byteLength;
const MAX_LOG_ENTRIES = 400;
const PING_SAMPLE_COUNT = 10;
const MAX_PING_MS = 60_000;
const STALL_GAP_MS = 250;
const NEW_SPURT_GAP_MS = 2000;
const STALL_FRAMES = 20;
const ROSTER_MESSAGE_TYPES = new Set([MessageType.channelState, MessageType.channelRemove, MessageType.userState, MessageType.userRemove]);

// Mumble's TextMessage permission bit, for a text the server refuses.
const TEXT_MESSAGE_PERMISSION = 0x200;
const DELIVERY_RANK = { sending: 0, sent: 1, delivered: 2 };
const SENT_CHECK_MS = 50;

const SELF_STATE_CHECK_MS = 2000;
const SELF_STATE_TRIES = 5;

// How a server says that someone is not registered any more.
const NOT_REGISTERED = 0xffffffff;

const DenyType = {
  text: 0,
  permission: 1,
  superUser: 2,
  channelName: 3,
  textTooLong: 4,
  h9k: 5,
  temporaryChannel: 6,
  missingCertificate: 7,
  userName: 8,
  channelFull: 9,
  nestingLimit: 10,
  channelCountLimit: 11,
  channelListenerLimit: 12,
  userListenerLimit: 13,
};

const DENY_TEXT = {
  [DenyType.permission]: 'You don’t have permission for that',
  [DenyType.superUser]: 'Only the SuperUser can do that',
  [DenyType.channelName]: 'That channel name isn’t allowed',
  [DenyType.textTooLong]: 'Message too long for this server',
  [DenyType.temporaryChannel]: 'Not allowed in a temporary channel',
  [DenyType.missingCertificate]: 'A certificate is required',
  [DenyType.userName]: 'That username isn’t allowed',
  [DenyType.channelFull]: 'Channel is full',
  [DenyType.nestingLimit]: 'Channels are nested too deep',
  [DenyType.channelCountLimit]: 'Too many channels',
  [DenyType.channelListenerLimit]: 'Channel listener limit reached',
  [DenyType.userListenerLimit]: 'You’re listening to too many channels',
};

function hexOf(bytes) {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export function compareByName(a, b) {
  return (a.name ?? '').localeCompare(b.name ?? '');
}

export function compareChannels(a, b) {
  return (a.position ?? 0) - (b.position ?? 0) || compareByName(a, b);
}

export class MumbleClient extends EventTarget {
  state = 'disconnected';
  channels = new Map();
  users = new Map();
  messages = [];
  #historyBytes = 0;
  me = null;
  serverInfo = {};
  wireFormat = 'protobuf';
  stats = { tcpPingMs: 0, samples: [], udp: null, stalls: 0 };
  log = [];
  certificateTrust = null;
  handshakeTimeoutMs = HANDSHAKE_TIMEOUT_MS;

  #socket = null;
  #opening = null;
  #parser = null;
  #target = null;
  #intentional = false;
  #reconnectAttempt = 0;
  #rosterIsStale = false;
  #lostChannel = null;
  #needsConsent = false;

  get mediaState() {
    if (!this.isConnected) return 'offline';
    if (this.#needsConsent) return 'paused';
    return this.#lostChannel ? 'restoring' : 'ready';
  }

  resumeMedia(channel) {
    if (this.mediaState !== 'paused' || !channel || channel !== this.myChannel) return;
    this.#needsConsent = false;
    this.#emit('media');
  }
  #usernameInUseRetries = 0;
  #usernameOverride = null;
  #frameNumber = 0;
  #nextArrival = 0;
  #talkers = new Map();
  #channelsBefore = new Map();
  #lastPacket = new Map();
  #lastReceivedAt = 0;
  #undelivered = [];
  #waitingTexts = [];
  #pace = new ServerPace();
  #lastPingStamp = 0;
  #timers = {};
  #blobs = new Map();
  #listening = new Map();
  #awaitedBlobs = { comment: new Set(), description: new Set() };
  #unsentBlobs = { comment: [], description: [] };
  #blobFlushQueued = false;

  connect(target) {
    this.#teardown();
    this.#target = { port: DEFAULT_PORT, ...target };
    this.#intentional = false;
    this.#reconnectAttempt = 0;
    this.#usernameInUseRetries = 0;
    this.#usernameOverride = null;
    this.messages = [];
    this.#historyBytes = 0;
    this.#listening.clear();
    this.#rosterIsStale = false;
    this.#lostChannel = null;
    this.#needsConsent = false;
    this.#resetRoster();
    this.#channelsBefore.clear();
    this.#open();
  }

  /** The computer is on a network again: try now, and soon after that, whatever the delay was. */
  networkReturned() {
    if (this.#reconnectAttempt === 0) return;
    this.#reconnectAttempt = 1;
    if (this.#timers.reconnect) this.#reconnect();
  }

  disconnect() {
    this.#intentional = true;
    this.#teardown();
    this.#setState('disconnected');
  }

  get connectionSignal() {
    return this.#opening?.signal;
  }

  get isConnected() {
    return this.state === 'connected';
  }

  get myUser() {
    return this.users.get(this.me);
  }

  get myChannel() {
    return this.channels.get(this.myUser?.channelId ?? 0);
  }

  get rootChannel() {
    return this.channels.get(0);
  }

  children(channelId) {
    return [...this.channels.values()]
      .filter((channel) => channel.parent === channelId && channel.channelId !== channelId)
      .sort(compareChannels);
  }

  usersIn(channelId) {
    return [...this.users.values()].filter((user) => (user.channelId ?? 0) === channelId).sort(compareByName);
  }

  roster() {
    const childrenOf = new Map();
    const usersOf = new Map();
    for (const channel of this.channels.values()) {
      if (channel.parent === undefined || channel.parent === channel.channelId) {
        continue;
      }
      if (!childrenOf.has(channel.parent)) {
        childrenOf.set(channel.parent, []);
      }
      childrenOf.get(channel.parent).push(channel);
    }
    for (const user of this.users.values()) {
      const channelId = user.channelId ?? 0;
      if (!usersOf.has(channelId)) {
        usersOf.set(channelId, []);
      }
      usersOf.get(channelId).push(user);
    }
    for (const children of childrenOf.values()) {
      children.sort(compareChannels);
    }
    for (const users of usersOf.values()) {
      users.sort(compareByName);
    }
    const subtreeCounts = new Map();
    const visited = new Set();
    for (const start of [0, ...this.channels.keys()]) {
      const order = [];
      const pending = [start];
      while (pending.length) {
        const channelId = pending.pop();
        if (visited.has(channelId)) {
          continue;
        }
        visited.add(channelId);
        order.push(channelId);
        for (const child of childrenOf.get(channelId) ?? []) {
          pending.push(child.channelId);
        }
      }
      for (let index = order.length - 1; index >= 0; index--) {
        const channelId = order[index];
        let count = usersOf.get(channelId)?.length ?? 0;
        for (const child of childrenOf.get(channelId) ?? []) {
          count += subtreeCounts.get(child.channelId) ?? 0;
        }
        subtreeCounts.set(channelId, count);
      }
    }
    return {
      children: (channelId) => childrenOf.get(channelId) ?? [],
      users: (channelId) => usersOf.get(channelId) ?? [],
      subtreeCount: (channelId) => subtreeCounts.get(channelId) ?? 0,
    };
  }

  // Only a server account or a certificate survives a new arrival.
  directScope(user) {
    const identity = user.userId != null ? { userId: user.userId }
      : user.hash ? { hash: user.hash } : { arrival: user.arrival };
    return { sessions: [user.session], name: user.name, identity };
  }

  recipient({ sessions: [session], name, identity }) {
    const matches = (user) => user && (name === undefined || user.name === name) &&
      (!identity || (identity.userId != null ? user.userId === identity.userId
        : identity.hash ? user.hash === identity.hash : user.arrival === identity.arrival));
    const user = this.users.get(session);
    return matches(user) ? user : [...this.users.values()].find(matches);
  }

  // The server gives the number of a removed channel to a new one, so a channel
  // goes by name too, and by the names it had before.
  withChannelName(scope) {
    return scope.sessions || this.unreachable(scope) ? scope : { ...scope, name: this.channels.get(scope.treeId ?? scope.channelId).name };
  }

  // Why nobody would get a message sent to this scope, or null.
  unreachable(scope) {
    if (scope.sessions) {
      return this.recipient(scope) ? null : `${scope.name ?? 'This person'} is no longer connected`;
    }
    const channel = this.channels.get(scope.treeId ?? scope.channelId);
    const { name = channel?.name } = scope;
    return channel && (channel.name === name || channel.formerNames?.includes(name)) ? null : 'This channel no longer exists';
  }

  #canSend(scope) {
    const problem = this.isConnected ? this.unreachable(scope) : 'Not connected';
    if (problem) {
      this.#note(`${problem} — message not sent.`);
    }
    return !problem;
  }

  sendText(html, scope = { channelId: this.myUser?.channelId ?? 0 }) {
    if (!this.#canSend(scope)) {
      return false;
    }
    if (scope.sessions) {
      scope = this.directScope(this.recipient(scope));
    }
    this.#waitingTexts.push(this.#pushMessage({
      senderSession: this.me,
      senderName: this.myUser?.name ?? 'Me',
      html,
      scope: this.withChannelName(scope),
      own: true,
      delivery: 'sending',
    }));
    this.#sendWaitingTexts();
    return true;
  }

  #sendWaitingTexts() {
    clearTimeout(this.#timers.texts);
    // The last one is kept for a mute change.
    while (this.#waitingTexts.length && this.#pace.left > 1) {
      this.#sendNow(this.#waitingTexts.shift());
    }
    if (this.#waitingTexts.length) {
      this.#timers.texts = setTimeout(() => this.#sendWaitingTexts(), SERVER_PACE_MS);
    }
  }

  #sendNow(message) {
    const { html, scope } = message;
    // It may have waited, and the channel or the person can be gone by now.
    const problem = this.unreachable(scope);
    if (problem) {
      this.#markFailed(message, problem);
      return;
    }
    this.#pace.spend();
    this.#send(
      textMessage({
        html,
        channelIds: scope.channelId !== undefined ? [scope.channelId] : [],
        treeIds: scope.treeId !== undefined ? [scope.treeId] : [],
        sessions: scope.sessions ? [this.recipient(scope).session] : [],
      })
    );
    // Mumble has no delivery receipts. The server handles a connection's
    // messages in order, so the reply to a ping sent right after the text
    // means it has accepted and relayed the text, or refused it first.
    const ackStamp = this.#pingStamp();
    this.#send(pingMessage(ackStamp));
    this.#undelivered.push({ message, ackStamp });
    this.#markSentOnceFlushed(message);
  }

  #pingStamp() {
    this.#lastPingStamp = Math.max(Date.now() * 1000, this.#lastPingStamp + 1);
    return this.#lastPingStamp;
  }

  #markSentOnceFlushed(message) {
    const socket = this.#socket;
    const check = () => {
      if (socket !== this.#socket || message.delivery !== 'sending') {
        return;
      }
      if (socket.bufferedAmount === 0) {
        this.#setDelivery(message, 'sent');
      } else {
        setTimeout(check, SENT_CHECK_MS);
      }
    };
    setTimeout(check, 0);
  }

  #setDelivery(message, delivery) {
    if (message.failed || DELIVERY_RANK[delivery] <= DELIVERY_RANK[message.delivery]) {
      return;
    }
    message.delivery = delivery;
    this.#emit('text-delivery', message);
  }

  #failOldestUndelivered(reason, { retryable = false } = {}) {
    const pending = this.#undelivered.shift();
    if (pending) {
      this.#markFailed(pending.message, reason, retryable);
    }
  }

  #markFailed(message, reason, retryable = false) {
    message.failed = reason;
    message.retryable = retryable;
    this.#emit('text-failed', message);
  }

  // Sends a failed message again as a new one at the bottom. Only messages
  // lost with the connection can be retried: the server would refuse a
  // refused one again. A message already retried is gone from the list, so
  // a second click sends nothing.
  retryText(message) {
    const index = this.messages.indexOf(message);
    if (!this.isConnected || !message.retryable || index === -1 || !this.#canSend(message.scope)) {
      return false;
    }
    this.messages.splice(index, 1);
    this.#historyBytes -= messageBytes(message);
    this.#emit('text-removed', message);
    return this.sendText(message.html, message.scope);
  }

  joinChannel(channelId) {
    this.#pace.spend();
    this.#send(userStateMessage({ session: this.me, channelId }));
  }

  // How loud someone is for you alone, kept by name for when they or you reconnect.
  setListening(session, change) {
    const user = this.users.get(session);
    if (user) {
      const { localMute, localVolume } = Object.assign(user, change);
      this.#listening.set(user.name, { localMute, localVolume });
    }
  }

  setSelfMute(on) {
    this.#setSelf(on ? { selfMute: true } : { selfMute: false, selfDeaf: false });
  }

  setSelfDeaf(on) {
    this.#setSelf(on ? { selfDeaf: true, selfMute: true } : { selfDeaf: false });
  }

  // Someone who unmutes and stays muted on the server talks to nobody, so this
  // goes on until the server has answered with the change.
  #setSelf(change, tries = SELF_STATE_TRIES) {
    this.#pace.spend();
    this.#send(userStateMessage({ session: this.me, ...change }));
    clearTimeout(this.#timers.selfState);
    this.#timers.selfState = setTimeout(() => {
      const isDone = Object.keys(change).every((key) => !!this.myUser?.[key] === change[key]);
      if (!isDone && tries > 1) this.#setSelf(change, tries - 1);
    }, SELF_STATE_CHECK_MS);
  }

  createChannel(parent, name, temporary = true) {
    this.#send(createChannelMessage({ parent, name, temporary }));
  }

  requestStats(session) {
    this.#send(userStatsRequest(session));
  }

  sendAudio(opus, frameCount = 1, isTerminator = false) {
    if (this.mediaState !== 'ready') return;
    const packet = encodeAudio({ frameNumber: this.#frameNumber, opus, isTerminator }, this.wireFormat);
    this.#frameNumber += Math.max(1, frameCount);
    this.#send(udpTunnel(packet));
  }

  sendPlugin(receivers, dataId, data) {
    if (this.mediaState !== 'ready' || !receivers.length) {
      return false;
    }
    this.#send(pluginDataMessage({ receivers, dataId, data }));
    return true;
  }

  diag(tag, message) {
    this.log.push({ date: new Date(), tag, message });
    if (this.log.length > MAX_LOG_ENTRIES) {
      this.log.shift();
    }
    this.#emit('log');
  }

  async #open() {
    const opening = new AbortController();
    this.#opening = opening;
    this.#setState(this.#reconnectAttempt ? 'reconnecting' : 'connecting');
    this.#armHandshakeTimer();
    let token;
    try {
      const response = await fetch('/bridge-token', { cache: 'no-store', signal: opening.signal });
      if (!response.ok) throw new Error('The local bridge refused the connection.');
      ({ token } = await response.json());
    } catch (error) {
      if (!opening.signal.aborted) this.#fail(error.message);
      return;
    }
    if (opening.signal.aborted || this.#opening !== opening) return;
    const socket = new WebSocket(`ws://${location.host}/bridge?token=${encodeURIComponent(token)}`);
    socket.binaryType = 'arraybuffer';
    this.#socket = socket;
    this.#parser = new FrameParser();
    socket.onopen = () => {
      if (this.#socket !== socket) return;
      socket.send(JSON.stringify({ host: this.#target.host, port: this.#target.port, fingerprint: this.#target.fingerprint }));
    };
    socket.onmessage = (event) => {
      if (this.#socket !== socket) return;
      if (typeof event.data === 'string') {
        this.#onBridgeEvent(JSON.parse(event.data));
        return;
      }
      this.#onBytes(new Uint8Array(event.data));
    };
    socket.onclose = () => {
      if (this.#socket === socket) {
        this.#fail(this.#intentional ? null : 'Connection closed');
      }
    };
  }

  async #onBridgeEvent(message) {
    if (message.event === 'open') {
      this.#target.fingerprint = message.fingerprint;
      this.#emit('certificate-accepted', { host: this.#target.host, port: this.#target.port, fingerprint: message.fingerprint });
      this.#handshake();
    } else if (message.event === 'certificate') {
      const socket = this.#socket;
      const signal = this.#opening.signal;
      clearTimeout(this.#timers.handshake);
      let accepted = false;
      try {
        accepted = await this.certificateTrust?.(message, signal);
      } catch {}
      if (signal.aborted || this.#socket !== socket) return;
      if (accepted === true) {
        this.#armHandshakeTimer();
        socket.send(JSON.stringify({ event: 'trust', fingerprint: message.fingerprint }));
      } else {
        this.#intentional = true;
        this.#note('Server certificate not trusted.');
        this.#fail(null);
      }
    } else if (message.event === 'error') {
      this.#fail(message.message);
    } else if (message.event === 'udp') {
      this.stats.udp = { up: message.up, rtt: message.rtt };
      const lane = message.up ? `voice over UDP through the bridge (${message.rtt} ms)` : 'voice over the TCP tunnel';
      this.diag('voice', lane);
      this.#emit('stats');
    }
  }

  #onBytes(bytes) {
    this.#lastReceivedAt = Date.now();
    let frames;
    try {
      frames = this.#parser.push(bytes);
    } catch (error) {
      this.#fail(error.message);
      return;
    }
    for (const { type, payload } of frames) {
      if (type === MessageType.udpTunnel) {
        this.#onVoice(payload);
      } else {
        this.#onMessage(type, decode(type, payload));
      }
    }
  }

  #handshake() {
    this.#setState('authenticating');
    this.#send(
      versionMessage({
        ...CLIENT_VERSION,
        release: 'Mutter Web',
        os: 'Web',
        osVersion: navigator.platform || '1',
      })
    );
    this.#send(
      authenticateMessage({
        username: this.#usernameOverride ?? this.#target.username,
        password: this.#target.password,
        tokens: this.#target.tokens ?? [],
      })
    );
  }

  #armHandshakeTimer() {
    clearTimeout(this.#timers.handshake);
    this.#timers.handshake = setTimeout(() => {
      this.diag('connection', `the server did not finish signing in within ${this.handshakeTimeoutMs / 1000} s — dropping`);
      this.#fail('The server did not finish signing in.');
    }, this.handshakeTimeoutMs);
  }

  #send(bytes) {
    if (this.#socket?.readyState === WebSocket.OPEN) {
      this.#socket.send(bytes);
    }
  }

  #teardown() {
    this.#opening?.abort();
    this.#opening = null;
    while (this.#undelivered.length) {
      this.#failOldestUndelivered('connection lost before the server confirmed it', { retryable: true });
    }
    for (const message of this.#waitingTexts.splice(0)) {
      this.#markFailed(message, 'connection lost before it was sent', true);
    }
    this.#pace = new ServerPace();
    for (const timer of Object.values(this.#timers)) {
      clearInterval(timer);
      clearTimeout(timer);
    }
    this.#timers = {};
    this.#forgetBlobRequests();
    const socket = this.#socket;
    this.#socket = null;
    try {
      socket?.close();
    } catch {}
    for (const session of [...this.#talkers.keys()]) {
      this.#setTalking(session, false);
    }
    this.#lastPacket.clear();
    this.#frameNumber = 0;
    this.stats.udp = null;
  }

  #fail(message) {
    const wasSynced = this.state === 'connected';
    const wasReconnecting = this.#reconnectAttempt > 0;
    if (wasSynced && !this.#needsConsent) {
      // Dropping again before the return was confirmed must not make the default channel the lost one.
      this.#lostChannel ??= this.myChannel;
    }
    this.#teardown();
    if (this.#intentional) {
      this.#setState('disconnected');
      return;
    }
    if (message && wasReconnecting) {
      this.diag('connection', message);
    } else if (message) {
      this.#note(message);
    }
    if (!wasSynced && !wasReconnecting) {
      this.#setState('disconnected');
      this.#emit('error', message ?? 'Disconnected');
      return;
    }
    this.#reconnectAttempt++;
    const delay = Math.min(MAX_RECONNECT_DELAY_MS, 2 ** this.#reconnectAttempt * 1000);
    this.#rosterIsStale = true;
    this.#setState('reconnecting');
    this.diag('connection', `reconnecting in ${delay / 1000}s (attempt ${this.#reconnectAttempt})`);
    this.#timers.reconnect = setTimeout(() => this.#reconnect(), delay);
  }

  #reconnect() {
    clearTimeout(this.#timers.reconnect);
    delete this.#timers.reconnect;
    if (!this.#intentional && !this.#socket) {
      this.#open();
    }
  }

  #resetRoster() {
    // Added to, because the connection can break again before every channel is back.
    this.#channelsBefore = new Map([...this.#channelsBefore, ...this.channels]);
    this.channels.clear();
    this.users.clear();
    this.me = null;
    this.#emit('channels');
    this.#emit('users');
  }

  // The server hands out its session numbers again, so nothing may be kept for them.
  #forgetStaleRoster() {
    if (this.#rosterIsStale) {
      this.#rosterIsStale = false;
      this.#resetRoster();
    }
  }

  // After a dropout the server puts anyone it has not registered in its default channel, where
  // they would go on talking to other people. It reuses the numbers of channels that are gone.
  #returnToLostChannel() {
    const lost = this.#lostChannel;
    if (!lost) return;
    if (this.channels.get(lost.channelId)?.name !== lost.name) {
      this.#finishReturn(false);
    } else if (this.myUser?.channelId === lost.channelId) {
      this.#finishReturn(true);
    } else {
      this.#timers.restore = setTimeout(() => this.#finishReturn(false), 10_000);
      this.joinChannel(lost.channelId);
    }
  }

  #finishReturn(success) {
    if (!this.#lostChannel) return;
    clearTimeout(this.#timers.restore);
    this.#lostChannel = null;
    this.#needsConsent = !success;
    this.#emit('media');
  }

  #startTimers() {
    this.#lastReceivedAt = Date.now();
    this.#timers.ping = setInterval(() => {
      this.#send(pingMessage(this.#pingStamp()));
      if (Date.now() - this.#lastReceivedAt > WATCHDOG_MS) {
        this.diag('connection', 'server went silent — dropping');
        this.#fail('The server stopped responding.');
      }
    }, PING_INTERVAL_MS);
    this.#timers.talk = setInterval(() => {
      const now = Date.now();
      for (const [session, lastHeard] of this.#talkers) {
        if (now - lastHeard > TALK_HOLD_MS) {
          this.#setTalking(session, false);
        }
      }
    }, TALK_SWEEP_MS);
  }

  #onMessage(type, message) {
    if (ROSTER_MESSAGE_TYPES.has(type)) {
      this.#forgetStaleRoster();
    }
    switch (type) {
      case MessageType.version:
        this.#onVersion(message);
        break;
      case MessageType.reject:
        this.#onReject(message);
        break;
      case MessageType.channelState:
        this.#onChannelState(message);
        break;
      case MessageType.channelRemove:
        this.channels.delete(message.channelId);
        this.#awaitedBlobs.description.delete(message.channelId);
        this.#emit('channels');
        break;
      case MessageType.userState:
        this.#onUserState(message);
        break;
      case MessageType.userRemove:
        this.#onUserRemove(message);
        break;
      case MessageType.serverSync:
        this.#onServerSync(message);
        break;
      case MessageType.serverConfig:
        Object.assign(this.serverInfo, message);
        this.#emit('server');
        break;
      case MessageType.textMessage:
        this.#onTextMessage(message);
        break;
      case MessageType.permissionDenied:
        this.#onPermissionDenied(message);
        break;
      case MessageType.ping:
        this.#onPing(message);
        break;
      case MessageType.userStats:
        this.#emit('user-stats', message);
        break;
      case MessageType.pluginDataTransmission:
        if (message.data) {
          this.#emit('plugin', { sender: message.senderSession, dataId: message.dataId, data: message.data });
        }
        break;
      default:
        break;
    }
  }

  #onVersion(message) {
    this.serverInfo.version = message;
    this.wireFormat = wireFormatFor(message);
    this.diag('connection', `server ${message.release ?? ''} (${this.wireFormat} voice)`);
  }

  #onReject(message) {
    const reason = message.reason || REJECT_REASONS[message.type] || 'Rejected';
    if (message.type === REJECT_USERNAME_IN_USE && this.#reconnectAttempt > 0) {
      this.#usernameInUseRetries++;
      if (this.#usernameInUseRetries >= USERNAME_RETRIES_BEFORE_RENAME) {
        this.#usernameOverride = `${this.#target.username}${this.#usernameInUseRetries}`;
      }
      this.#fail(reason);
      return;
    }
    this.#endCall(reason);
  }

  // The server does not want us, so there is no use in trying again.
  #endCall(reason) {
    this.#intentional = true;
    this.#teardown();
    this.#setState('disconnected');
    this.#emit('error', reason);
  }

  #onChannelState(message) {
    const previous = this.channels.get(message.channelId) ?? {};
    const defaultParent = message.channelId === 0 ? undefined : 0;
    const channel = {
      ...previous,
      ...message,
      parent: message.parent ?? previous.parent ?? defaultParent,
    };
    if (previous.name !== undefined && previous.name !== channel.name) {
      channel.formerNames = [...(previous.formerNames ?? []), previous.name];
    }
    const before = this.#channelsBefore.get(message.channelId);
    this.#channelsBefore.delete(message.channelId);
    if (before?.formerNames && before.name === channel.name) {
      channel.formerNames = before.formerNames;
    }
    this.#resolveBlob(channel, previous, message, { kind: 'description', id: message.channelId, text: 'description', hash: 'descriptionHash' });
    this.channels.set(message.channelId, channel);
    this.#emit('channels');
  }

  #onUserState(message) {
    const previous = this.users.get(message.session);
    const known = previous ?? this.#listening.get(message.name);
    const user = { ...known, ...message, arrival: previous?.arrival ?? ++this.#nextArrival, channelId: message.channelId ?? previous?.channelId ?? 0 };
    if (user.userId === NOT_REGISTERED) user.userId = undefined;
    this.#resolveBlob(user, previous, message, { kind: 'comment', id: message.session, text: 'comment', hash: 'commentHash' });
    this.users.set(message.session, user);
    if (this.isConnected && this.#lostChannel && message.session === this.me && message.channelId === this.#lostChannel.channelId &&
        this.myChannel?.name === this.#lostChannel.name) {
      this.#finishReturn(true);
    }
    if (this.isConnected) {
      if (!previous) {
        this.#notice(`${user.name} connected`, 'join', { name: user.name });
      } else if (message.channelId !== undefined && previous.channelId !== message.channelId) {
        const channelName = this.channels.get(message.channelId)?.name ?? 'a channel';
        this.#notice(`${user.name} moved to ${channelName}`, 'move', { name: user.name, channelId: message.channelId, channelName });
      }
    }
    this.#emit('users');
  }

  #onUserRemove(message) {
    if (this.isConnected && message.session === this.me) {
      this.#endCall(message.reason || (message.ban ? 'You were banned.' : 'You were kicked.'));
      return;
    }
    const gone = this.users.get(message.session);
    this.users.delete(message.session);
    this.#talkers.delete(message.session);
    this.#lastPacket.delete(message.session);
    this.#awaitedBlobs.comment.delete(message.session);
    if (gone && this.isConnected) {
      const how = message.ban ? 'was banned' : message.actor !== undefined ? 'was kicked' : 'disconnected';
      this.#notice(`${gone.name} ${how}`, 'leave', { name: gone.name, how });
    }
    this.#emit('users');
  }

  #onServerSync(message) {
    this.#forgetStaleRoster();
    this.#channelsBefore.clear();
    clearTimeout(this.#timers.handshake);
    delete this.#timers.handshake;
    this.me = message.session;
    this.#reconnectAttempt = 0;
    this.#usernameInUseRetries = 0;
    this.#usernameOverride = null;
    this.serverInfo.welcomeText = message.welcomeText;
    this.serverInfo.maxBandwidth = message.maxBandwidth;
    this.#emit('server');
    this.#setState('connected');
    this.#returnToLostChannel();
    this.#startTimers();
    if (message.welcomeText) {
      this.#pushMessage({ senderName: 'Server', html: message.welcomeText, scope: { system: true } });
    }
    this.#emit('users');
    this.#emit('channels');
  }

  #onTextMessage(message) {
    const sender = this.users.get(message.actor);
    let scope;
    if (message.sessions?.length) {
      scope = { sessions: message.sessions };
    } else if (message.treeIds?.length) {
      scope = { treeId: message.treeIds[0] };
    } else {
      scope = { channelId: message.channelIds?.[0] ?? 0 };
    }
    this.#pushMessage({
      senderSession: message.actor,
      senderName: sender?.name ?? 'Server',
      senderScope: sender && this.directScope(sender),
      html: message.message ?? '',
      scope,
      own: false,
    });
  }

  #onPermissionDenied(message) {
    let text;
    if (message.type === DenyType.text) {
      text = message.reason || 'Not allowed';
    } else {
      text = DENY_TEXT[message.type] ?? 'Not allowed';
      if (message.reason) {
        text += ` — ${message.reason}`;
      }
    }
    this.#note(text);
    const refusesText =
      message.type === DenyType.textTooLong ||
      (message.type === DenyType.permission && message.permission === TEXT_MESSAGE_PERMISSION);
    if (refusesText) {
      this.#failOldestUndelivered(text);
    } else if (this.isConnected) {
      this.#finishReturn(false);
    }
  }

  #onPing(message) {
    if (!message.timestamp) {
      return;
    }
    const echoed = Number(message.timestamp);
    while (this.#undelivered.length && this.#undelivered[0].ackStamp <= echoed) {
      this.#setDelivery(this.#undelivered.shift().message, 'delivered');
    }
    const roundTrip = Date.now() - Number(BigInt(message.timestamp) / 1000n);
    if (roundTrip < 0 || roundTrip >= MAX_PING_MS) {
      return;
    }
    const { samples } = this.stats;
    samples.push(roundTrip);
    if (samples.length > PING_SAMPLE_COUNT) {
      samples.shift();
    }
    this.stats.tcpPingMs = Math.round(samples.reduce((sum, value) => sum + value, 0) / samples.length);
    this.#emit('stats');
  }

  #onVoice(payload) {
    const packet = decodeVoice(payload, this.wireFormat);
    if (!packet || packet.kind !== 'audio') {
      return;
    }
    const user = this.users.get(packet.session);
    if (!user || user.localMute) {
      return;
    }
    this.#noteDeliveryStall(user, packet);
    this.#talkers.set(packet.session, Date.now());
    if (!user.talking) {
      this.#setTalking(packet.session, true);
    }
    this.#emit('voice', packet);
    if (packet.isTerminator) {
      this.#setTalking(packet.session, false);
      this.#lastPacket.delete(packet.session);
    }
  }

  #noteDeliveryStall(user, packet) {
    const now = Date.now();
    const frame = Number(packet.frameNumber);
    const last = this.#lastPacket.get(packet.session);
    const quietFor = last ? now - last.at : 0;
    if (last && quietFor > STALL_GAP_MS && quietFor < NEW_SPURT_GAP_MS && frame - last.frame >= STALL_FRAMES) {
      this.stats.stalls++;
      this.diag('voice', `${user.name}: ${now - last.at} ms delivery stall (${frame - last.frame} frames arrived late)`);
    }
    this.#lastPacket.set(packet.session, { at: now, frame });
  }

  #resolveBlob(record, previous, message, { kind, id, text, hash }) {
    if (message[hash] !== undefined) {
      const digest = hexOf(message[hash]);
      record[hash] = digest;
      if (message[text] !== undefined) {
        this.#rememberBlob(digest, message[text]);
        return;
      }
      const known = this.#blobs.get(digest) ?? (previous?.[hash] === digest ? previous[text] : undefined);
      if (known !== undefined) {
        record[text] = known;
      } else {
        delete record[text];
        this.#requestBlob(kind, id);
      }
      return;
    }
    if (message[text] === undefined) {
      return;
    }
    if (this.#awaitedBlobs[kind].delete(id) && record[hash]) {
      this.#rememberBlob(record[hash], message[text]);
    } else {
      delete record[hash];
    }
  }

  #rememberBlob(digest, value) {
    this.#blobs.delete(digest);
    this.#blobs.set(digest, value);
    if (this.#blobs.size > MAX_CACHED_BLOBS) {
      this.#blobs.delete(this.#blobs.keys().next().value);
    }
  }

  #requestBlob(kind, id) {
    if (this.#awaitedBlobs[kind].has(id)) {
      return;
    }
    this.#awaitedBlobs[kind].add(id);
    this.#unsentBlobs[kind].push(id);
    if (!this.#blobFlushQueued) {
      this.#blobFlushQueued = true;
      queueMicrotask(() => this.#flushBlobRequests());
    }
  }

  #flushBlobRequests() {
    this.#blobFlushQueued = false;
    const { comment, description } = this.#unsentBlobs;
    this.#unsentBlobs = { comment: [], description: [] };
    if (comment.length || description.length) {
      this.#send(requestBlobMessage({ sessionComments: comment, channelDescriptions: description }));
    }
  }

  #forgetBlobRequests() {
    this.#awaitedBlobs.comment.clear();
    this.#awaitedBlobs.description.clear();
    this.#unsentBlobs = { comment: [], description: [] };
  }

  #setTalking(session, talking) {
    const user = this.users.get(session);
    if (!talking) {
      this.#talkers.delete(session);
    }
    if (!user || !!user.talking === talking) {
      return;
    }
    user.talking = talking;
    this.#emit('talking', { session, talking });
  }

  #setState(state) {
    if (this.state === state) {
      return;
    }
    this.state = state;
    this.diag('connection', `state → ${state}`);
    this.#emit('state');
  }

  #emit(name, detail) {
    this.dispatchEvent(new CustomEvent(name, { detail }));
  }

  #pushMessage(fields) {
    const message = { id: crypto.randomUUID(), date: new Date(), ...fields };
    this.messages.push(message);
    this.#historyBytes += messageBytes(message);
    while (this.messages.length > MAX_MESSAGES || (this.#historyBytes > MAX_HISTORY_BYTES && this.messages.length > 1)) {
      const oldest = this.messages.shift();
      this.#historyBytes -= messageBytes(oldest);
      this.#emit('text-removed', oldest);
    }
    this.#emit('text', message);
    return message;
  }

  #notice(text, kind, details) {
    this.#emit('notice', { text, kind });
    if (details) {
      this.diag('presence', text);
      this.#pushMessage({ senderName: 'Server', html: escapeHtml(text), scope: { system: true }, presence: { kind, ...details } });
    }
  }

  #note(text) {
    this.#notice(text, 'info');
    this.diag('connection', text);
  }
}
