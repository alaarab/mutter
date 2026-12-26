import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decode, frame, FrameParser, MessageType } from '../src/mumble.js';
import { Writer } from '../src/protobuf.js';
import { MumbleClient } from '../app/client.js';

const settle = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

const me = 1;
const channelState = (id, name) => frame(MessageType.channelState, new Writer().uint(1, id).string(3, name).finish());
const channelRemove = (id) => frame(MessageType.channelRemove, new Writer().uint(1, id).finish());
const selfMute = (on) => frame(MessageType.userState, new Writer().uint(1, me).bool(9, on).finish());
const userState = (channelId) => frame(MessageType.userState, new Writer().uint(1, me).string(3, 'Me').uint(5, channelId).finish());

function connectedClient(t) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  t.mock.method(performance, 'now', () => Date.now());
  const sockets = [];
  const joins = [];
  const media = [];
  const sent = [];
  let serverIsUp = true;
  globalThis.location = { host: 'bridge' };
  t.mock.method(globalThis, 'fetch', async () => ({ ok: true, json: async () => ({ token: 'token' }) }));
  globalThis.WebSocket = class {
    static OPEN = 1;
    readyState = 1;
    constructor() {
      sockets.push(this);
      queueMicrotask(() => {
        this.onopen?.();
        if (!serverIsUp) {
          this.onmessage?.({ data: JSON.stringify({ event: 'error', message: 'connect ECONNREFUSED' }) });
          return;
        }
        this.onmessage?.({ data: JSON.stringify({ event: 'open', fingerprint: 'f' }) });
        this.say(channelState(0, 'Root'), channelState(2, 'Games'), userState(0));
        this.say(frame(MessageType.serverSync, new Writer().uint(1, me).finish()));
      });
    }
    say(...messages) {
      for (const bytes of messages) {
        this.onmessage?.({ data: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) });
      }
    }
    send(data) {
      if (typeof data === 'string') return;
      for (const { type, payload } of new FrameParser().push(new Uint8Array(data))) {
        if (type === MessageType.udpTunnel || type === MessageType.pluginDataTransmission) media.push(type);
        if (type !== MessageType.userState && type !== MessageType.textMessage) continue;
        const message = decode(type, payload);
        sent.push(message);
        if (message.channelId !== undefined) joins.push(message.channelId);
      }
    }
    close() {}
  };
  const client = new MumbleClient();
  const notices = [];
  const errors = [];
  client.addEventListener('error', ({ detail }) => errors.push(detail));
  client.addEventListener('notice', ({ detail }) => notices.push(detail.text));
  client.connect({ host: 'server', username: 'Me' });
  const pass = async (seconds) => {
    for (let i = 0; i < seconds * 10; i++) {
      t.mock.timers.tick(100);
      await settle();
    }
  };
  return {
    client, sockets, notices, errors, joins, sent, media, pass,
    goDown() {
      serverIsUp = false;
      sockets.at(-1).onclose();
    },
    comeUp() {
      serverIsUp = true;
    },
  };
}

test('a lost connection is tried again until it is back, and says so once', async (t) => {
  const { client, sockets, notices, pass, goDown, comeUp } = connectedClient(t);
  await settle();
  assert.equal(client.state, 'connected');
  goDown();
  await pass(3600);
  assert.equal(client.state, 'reconnecting');
  const tries = sockets.length - 1;
  assert.ok(tries > 110 && tries < 130, `${tries} tries in an hour`);
  assert.deepEqual(notices, ['Connection closed']);
  comeUp();
  await pass(30);
  assert.equal(client.state, 'connected');
  client.disconnect();
});

test('a returning network is used at once, and leaving stops the tries', async (t) => {
  const { client, sockets, pass, goDown, comeUp } = connectedClient(t);
  await settle();
  client.networkReturned();
  await settle();
  assert.equal(sockets.length, 1, 'a call that never dropped is left alone');
  goDown();
  await pass(61);
  const before = sockets.length;
  client.networkReturned();
  await settle();
  assert.equal(sockets.length, before + 1);
  // The network can be up a moment before the server is reachable through it.
  await pass(4);
  assert.equal(sockets.length, before + 2);
  comeUp();
  client.networkReturned();
  await settle();
  assert.equal(client.state, 'connected');
  goDown();
  await settle();
  client.disconnect();
  const left = sockets.length;
  client.networkReturned();
  await pass(120);
  assert.equal(sockets.length, left);
  assert.equal(client.state, 'disconnected');
});

test('a kick or a ban ends the call and says why', async (t) => {
  const { client, sockets, errors, pass, goDown } = connectedClient(t);
  await settle();
  const removal = (reason, ban) => frame(MessageType.userRemove, new Writer().uint(1, me).uint(2, 9).string(3, reason).bool(4, ban).finish());
  sockets.at(-1).say(removal('Spamming', true));
  goDown();
  await pass(120);
  assert.equal(client.state, 'disconnected');
  assert.equal(sockets.length, 1);
  assert.deepEqual(errors, ['Spamming']);
});

test('dropping again before the return is confirmed still leads back to the channel', async (t) => {
  const { client, sockets, joins, pass, goDown, comeUp } = connectedClient(t);
  await settle();
  sockets.at(-1).say(userState(2));
  for (const expected of [[2], [2, 2]]) {
    goDown();
    comeUp();
    await pass(3);
    assert.equal(client.state, 'connected');
    assert.deepEqual(joins, expected);
  }
  sockets.at(-1).say(userState(2));
  sockets.at(-1).say(userState(0));
  goDown();
  comeUp();
  await pass(3);
  assert.deepEqual(joins, [2, 2], 'moving away on purpose is not undone');
  client.disconnect();
});

test('voice and sharing wait for the requested channel or explicit consent', async (t) => {
  const { client, sockets, media, pass, goDown, comeUp } = connectedClient(t);
  await settle();
  const transmit = () => {
    client.sendAudio(Uint8Array.of(1));
    client.sendPlugin([2], 'mutter/rtc', Uint8Array.of(2));
  };
  const reconnect = async () => { goDown(); comeUp(); await pass(3); };
  sockets.at(-1).say(userState(2));
  await reconnect();
  transmit();
  await reconnect();
  sockets.at(-1).say(userState(0));
  transmit();
  assert.deepEqual(media, []);
  sockets.at(-1).say(userState(2));
  transmit();
  assert.deepEqual(media.splice(0), [MessageType.udpTunnel, MessageType.pluginDataTransmission]);
  await reconnect();
  sockets.at(-1).say(frame(MessageType.permissionDenied, new Writer().uint(5, 9).finish()));
  transmit();
  await reconnect();
  transmit();
  assert.deepEqual(media, []);
  client.resumeMedia(client.myChannel);
  transmit();
  assert.equal(media.length, 2);
  client.disconnect();
});

test('a refused return is not tried again at the next dropout', async (t) => {
  const { client, sockets, joins, pass, goDown, comeUp } = connectedClient(t);
  await settle();
  sockets.at(-1).say(userState(2));
  goDown();
  comeUp();
  await pass(3);
  assert.deepEqual(joins, [2]);
  const channelFull = 9;
  sockets.at(-1).say(frame(MessageType.permissionDenied, new Writer().uint(5, channelFull).finish()));
  goDown();
  comeUp();
  await pass(3);
  assert.equal(client.state, 'connected');
  assert.deepEqual(joins, [2]);
  client.disconnect();
});

test('real chat history evicts older rows by UTF-8 size', async (t) => {
  const { client, sockets } = connectedClient(t);
  await settle();
  const removed = [];
  client.addEventListener('text-removed', ({ detail }) => removed.push(detail.id));
  const body = 'é'.repeat(50_000);
  for (let i = 0; i < 81; i++) {
    sockets.at(-1).say(frame(MessageType.textMessage, new Writer().uint(1, 9).uint(3, 0).string(5, body).finish()));
  }
  assert.equal(client.messages.length, 80);
  assert.equal(removed.length, 1);
  client.disconnect();
});

test('texts go no faster than the server takes them, and a mute does not wait for them', async (t) => {
  const { client, sockets, sent, pass, goDown } = connectedClient(t);
  await settle();
  const texts = () => sent.map(({ message }) => message).filter(Boolean);
  const lines = ['1', '2', '3', '4', '5', '6', '7', '8'];
  for (const line of lines) client.sendText(line);
  assert.deepEqual(texts(), lines.slice(0, 4), 'one of the five that the server takes at once is left for a mute');
  client.setSelfMute(true);
  assert.equal(sent.at(-1).selfMute, true);
  sockets.at(-1).say(selfMute(true));
  await pass(3);
  assert.ok(texts().length < 8, 'about one a second');
  await pass(3);
  assert.deepEqual(texts(), lines);
  for (const line of lines) client.sendText(line);
  goDown();
  const waiting = client.messages.filter((message) => message.own).slice(-8);
  assert.deepEqual(waiting.map(({ html, retryable }) => [html, retryable]), lines.map((line) => [line, true]));
  client.disconnect();
});

// Mumble's own rule. It takes five at once and gives one back for each whole second.
function takenByServer() {
  let taken = 0;
  let since = Date.now();
  return () => {
    const regained = Math.floor((Date.now() - since) / 1000);
    if (regained > 0) {
      since = Date.now();
      taken = Math.max(0, taken - regained);
    }
    return taken < 5 && ++taken > 0;
  };
}

for (const pause of [0.2, 0.7, 0.9, 1]) {
  test(`every text arrives when one is typed each ${pause} s, also after changing channels`, async (t) => {
    const { client, sockets, sent, pass } = connectedClient(t);
    await settle();
    const isTaken = takenByServer();
    const arrived = [];
    const { push } = sent;
    sent.push = (message) => {
      if (isTaken()) arrived.push(message.message);
      return push.call(sent, message);
    };
    client.joinChannel(2);
    client.joinChannel(0);
    const lines = Array.from({ length: 30 }, (_, index) => `line ${index}`);
    for (const line of lines) {
      client.sendText(line);
      await pass(pause);
      sockets.at(-1).say(channelState(0, 'Root'));
    }
    for (let i = 0; i < 4; i++) {
      await pass(10);
      sockets.at(-1).say(channelState(0, 'Root'));
    }
    assert.deepEqual(arrived.filter(Boolean), lines);
    client.disconnect();
  });
}

test('a mute change is sent again until the server has made it', async (t) => {
  const { client, sockets, sent, pass } = connectedClient(t);
  await settle();
  const changes = () => sent.filter(({ selfMute }) => selfMute !== undefined).length;
  sockets.at(-1).say(selfMute(true));
  client.setSelfMute(false);
  await pass(5);
  assert.equal(changes(), 3);
  sockets.at(-1).say(selfMute(false));
  await pass(10);
  assert.equal(changes(), 3);
  client.disconnect();
});

test('a lost DM rejects a guest who takes the name, even with the old session', async (t) => {
  const { client, sockets, pass, goDown, comeUp } = connectedClient(t);
  await settle();
  const guest = (session, hash) => frame(MessageType.userState,
    new Writer().uint(1, session).string(3, 'Guest').string(15, hash).finish());
  sockets.at(-1).say(guest(2, 'first'));
  client.sendText('private', { sessions: [2], name: 'Guest' });
  const message = client.messages.at(-1);
  goDown();
  comeUp();
  await pass(3);
  sockets.at(-1).say(guest(2, 'replacement'));
  assert.equal(client.retryText(message), false);
  sockets.at(-1).say(guest(7, 'first'));
  assert.equal(client.retryText(message), true);
  assert.deepEqual(client.messages.at(-1).scope.sessions, [7]);
  client.disconnect();
});

test('a message is not sent again to another channel that got the number', async (t) => {
  const { client, sockets, sent, pass, goDown, comeUp } = connectedClient(t);
  await settle();
  client.sendText('for Games only', { channelId: 2 });
  goDown();
  comeUp();
  await pass(3);
  assert.equal(client.state, 'connected');
  const before = sent.length;
  sockets.at(-1).say(channelRemove(2));
  sockets.at(-1).say(channelState(2, 'Strangers'));
  const [message] = client.messages.filter((each) => each.own);
  assert.equal(message.retryable, true);
  assert.equal(client.retryText(message), false);
  sockets.at(-1).say(channelRemove(2));
  sockets.at(-1).say(channelState(2, 'Games'));
  assert.equal(client.retryText(message), true);
  assert.equal(sent.length, before + 1);
  client.disconnect();
});

test('a channel that gets another name is still the one that was chosen', async (t) => {
  const { client, sockets, sent, pass } = connectedClient(t);
  await settle();
  const say = (...events) => events.forEach((event) => sockets.at(-1).say(event));
  const chosen = client.withChannelName({ channelId: 2 });
  for (const line of ['1', '2', '3', '4', '5', '6']) client.sendText(line, chosen);
  say(channelState(2, 'Party games'));
  await pass(4);
  assert.deepEqual(sent.map(({ message }) => message).filter(Boolean), ['1', '2', '3', '4', '5', '6']);
  assert.equal(client.sendText('7', chosen), true);
  say(channelRemove(2), channelState(2, 'Strangers'));
  assert.equal(client.sendText('8', chosen), false);
  client.disconnect();
});

test('a channel that got another name is still the one that was chosen after a dropout', async (t) => {
  const { client, sockets, sent, pass, goDown, comeUp } = connectedClient(t);
  await settle();
  sockets.at(-1).say(channelState(2, 'Play'));
  const chosen = client.withChannelName({ channelId: 2 });
  sockets.at(-1).say(channelState(2, 'Games'));
  for (const breaksOff of [false, true]) {
    goDown();
    comeUp();
    await pass(1.9);
    if (breaksOff) {
      goDown();
      await pass(0.1);
      sockets.at(-1).say(channelState(0, 'Root'));
      goDown();
      comeUp();
    }
    await pass(5);
    assert.equal(client.state, 'connected');
    assert.equal(client.sendText('hello', chosen), true);
    assert.equal(sent.at(-1).message, 'hello');
  }
  sockets.at(-1).say(channelRemove(2), channelState(2, 'Games'));
  assert.equal(client.sendText('for Play only', chosen), false);
  client.disconnect();
});
