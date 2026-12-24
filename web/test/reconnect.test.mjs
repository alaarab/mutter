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
const userState = (channelId) => frame(MessageType.userState, new Writer().uint(1, me).string(3, 'Me').uint(5, channelId).finish());

function connectedClient(t) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  const sockets = [];
  const joins = [];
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
        const message = type === MessageType.userState && decode(type, payload);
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
    for (let i = 0; i < seconds; i++) {
      t.mock.timers.tick(1000);
      await settle();
    }
  };
  return {
    client, sockets, notices, errors, joins, pass,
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
