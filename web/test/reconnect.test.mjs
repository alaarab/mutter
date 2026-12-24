import assert from 'node:assert/strict';
import { test } from 'node:test';
import { frame, MessageType } from '../src/mumble.js';
import { Writer } from '../src/protobuf.js';
import { MumbleClient } from '../app/client.js';

const settle = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

function connectedClient(t) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  const sockets = [];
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
        const sync = frame(MessageType.serverSync, new Writer().uint(1, 1).finish());
        this.onmessage?.({ data: sync.buffer.slice(sync.byteOffset, sync.byteOffset + sync.byteLength) });
      });
    }
    send() {}
    close() {}
  };
  const client = new MumbleClient();
  const notices = [];
  client.addEventListener('notice', ({ detail }) => notices.push(detail.text));
  client.connect({ host: 'server', username: 'Me' });
  const pass = async (seconds) => {
    for (let i = 0; i < seconds; i++) {
      t.mock.timers.tick(1000);
      await settle();
    }
  };
  return {
    client, sockets, notices, pass,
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
