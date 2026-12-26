import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { ScreenShare } from '../app/share.js';
import { encodeSignal, SignalAssembler, DATA_ID } from '../src/rtcsignal.js';

function capture({ video = true, label = 'Screen' } = {}) {
  const track = Object.assign(new EventTarget(), {
    kind: video ? 'video' : 'audio', label, readyState: 'live',
    getSettings: () => ({ width: 640, height: 360 }),
    stop() { this.readyState = 'ended'; },
  });
  return { track, getTracks: () => [track], getVideoTracks: () => video ? [track] : [], getAudioTracks: () => video ? [] : [track] };
}

function setup(t, getDisplayMedia) {
  // Only suppress the perpetual stats poll; promise/compression scheduling stays real.
  t.mock.method(globalThis, 'setInterval', () => 0);
  Object.defineProperty(navigator, 'mediaDevices', { value: { getDisplayMedia }, configurable: true });
  t.after(() => delete navigator.mediaDevices);
  const client = Object.assign(new EventTarget(), {
    state: 'connected', isConnected: true, me: 1,
    myUser: { session: 1, channelId: 0 },
    users: new Map([[1, { session: 1, channelId: 0 }], [2, { session: 2, channelId: 0 }]]),
    usersIn() { return [...this.users.values()]; },
    diag() {},
    packets: [],
    sendPlugin(receivers, dataId, data) { this.packets.push(data); },
    disconnect() {
      this.state = 'disconnected';
      this.isConnected = false;
      this.dispatchEvent(new Event('state'));
    },
  });
  const share = new ScreenShare(client, {});
  t.after(() => client.disconnect());
  return { client, share };
}

test('two screen-share starts open one picker and stop releases all captured tracks', async t => {
  const stream = capture();
  let resolve;
  let opened = 0;
  const { share } = setup(t, () => { opened++; return new Promise(done => { resolve = done; }); });
  const first = share.start();
  const second = share.start();
  const pickerCount = opened;
  resolve(stream);
  assert.equal(pickerCount, 1);
  await Promise.all([first, second]);
  share.stop();
  assert.equal(stream.track.readyState, 'ended');
});

for (const action of ['stop', 'disconnect']) {
  test(`${action} while the picker is open cancels the pending capture`, async t => {
    const stream = capture();
    let resolve;
    const { client, share } = setup(t, () => new Promise(done => { resolve = done; }));
    const starting = share.start();
    if (action === 'stop') share.stop();
    else client.disconnect();
    resolve(stream);
    await starting;
    assert.equal(share.sharing, null);
    assert.equal(stream.track.readyState, 'ended');
  });
}

test('a channel change while choosing a screen cancels the capture', { timeout: 2000 }, async t => {
  const stream = capture();
  const { client, share } = setup(t, async () => stream);
  const starting = share.start();
  client.myUser.channelId = 1;
  client.dispatchEvent(new Event('users'));
  await starting;
  assert.equal(share.sharing, null);
  assert.equal(stream.track.readyState, 'ended');
  assert.equal(client.packets.length, 0);
});

test('a capture without video releases its audio before rejecting', async t => {
  const stream = capture({ video: false });
  const { share } = setup(t, () => Promise.resolve(stream));
  await assert.rejects(share.start(), /No video track/);
  assert.equal(stream.track.readyState, 'ended');
});

test('compression cannot reorder an announcement after its stop message', async t => {
  const { client, share } = setup(t);
  const stream = capture({ label: 'Presentation – 演示 '.repeat(4) });
  await share.start({ stream });
  share.stop();
  await sleep(100);
  const assembler = new SignalAssembler();
  const messages = [];
  for (const packet of client.packets) {
    const message = await assembler.push(1, packet);
    if (message) messages.push(message.t);
  }
  assert.deepEqual(messages, ['announce', 'stop']);
});

test('a share started while sharing is paused is announced once it resumes', async t => {
  const { client, share } = setup(t);
  client.mediaState = 'paused';
  await share.start({ stream: capture() });
  client.dispatchEvent(new Event('users'));
  await sleep(100);
  assert.equal(client.packets.length, 0);
  client.mediaState = 'ready';
  client.dispatchEvent(new Event('media'));
  await sleep(100);
  const assembler = new SignalAssembler();
  assert.equal((await assembler.push(1, client.packets[0])).t, 'announce');
});

test('an announcement still being compressed cannot escape into a new session', async t => {
  const { client, share } = setup(t);
  await share.start({ stream: capture({ label: 'Presentation – 演示 '.repeat(4) }) });
  client.disconnect();
  client.state = 'connected';
  client.isConnected = true;
  await sleep(100);
  assert.equal(client.packets.length, 0);
});

test('receiving a compressed announcement followed by stop leaves no stale offer', async t => {
  const { client, share } = setup(t);
  const messages = [
    { t: 'announce', id: 'screen', title: 'Presentation – 演示 '.repeat(20) },
    { t: 'stop', id: 'screen' },
  ];
  const packets = (await Promise.all(messages.map((message, index) => encodeSignal(message, index)))).flat();
  for (const data of packets) {
    client.dispatchEvent(new CustomEvent('plugin', { detail: { sender: 2, dataId: DATA_ID, data } }));
  }
  await sleep(100);
  assert.equal(share.available.size, 0);
});

test('disconnect discards an announcement still being decompressed', async t => {
  const { client, share } = setup(t);
  for (const data of await encodeSignal({ t: 'announce', id: 'screen', title: 'Presentation – 演示 '.repeat(20) }, 1)) {
    client.dispatchEvent(new CustomEvent('plugin', { detail: { sender: 2, dataId: DATA_ID, data } }));
  }
  client.disconnect();
  client.state = 'connected';
  client.isConnected = true;
  await sleep(100);
  assert.equal(share.available.size, 0);
});

test('a delayed ended event from an old capture cannot stop its replacement', async t => {
  const { share } = setup(t);
  const old = capture();
  await share.start({ stream: old });
  share.stop();
  const current = capture();
  await share.start({ stream: current });
  old.track.dispatchEvent(new Event('ended'));
  assert.equal(share.sharing.stream, current);
  assert.equal(current.track.readyState, 'live');
});

test('an announced size that is not a number is dropped', async t => {
  const { client, share } = setup(t);
  // Turning this into text throws, which left everyone in the channel without a list of screens.
  const unprintable = { toString: 1, valueOf: 1 };
  for (const data of await encodeSignal({ t: 'announce', id: 'screen', title: 'Screen', w: unprintable, h: 1080 }, 1)) {
    client.dispatchEvent(new CustomEvent('plugin', { detail: { sender: 2, dataId: DATA_ID, data } }));
  }
  await sleep(100);
  const { w, h } = share.available.get(2);
  assert.deepEqual([w, h], [0, 1080]);
});

test('the bitrate shown while sharing never compares two viewers', async t => {
  const { share } = setup(t);
  const poll = setInterval.mock.calls.at(-1).arguments[0];
  await share.start({ stream: capture() });
  const viewer = bytesSent => ({
    connectionState: 'connected', bytesSent,
    async getStats() { return new Map([['rtp', { type: 'outbound-rtp', kind: 'video', bytesSent: this.bytesSent }]]); },
    close() {},
  });
  const [first, second] = [viewer(50_000_000), viewer(1_000_000)];
  share.sharing.peers.set(2, first).set(3, second);
  const bitrates = [];
  for (const change of [() => {}, () => { first.bytesSent += 100_000; }, () => share.sharing.peers.delete(2), () => { second.bytesSent += 100_000; }]) {
    change();
    await sleep(50);
    poll();
    await sleep(10);
    bitrates.push(share.sharing.stats.kbps);
  }
  assert.ok(bitrates[1] > 0 && bitrates[3] > 0, bitrates.join());
  assert.equal(bitrates[2], 0, 'the first sample of another viewer has nothing to compare with');
});

test('changing between text and motion keeps the 1080p limit', async t => {
  const stream = capture();
  const applied = [];
  stream.track.applyConstraints = async constraints => { applied.push(constraints); };
  let requested;
  const { share } = setup(t, async ({ video }) => { requested = video; return stream; });
  await share.start();
  share.setContentHint('motion');
  share.setContentHint('detail');
  assert.deepEqual([requested, ...applied].map(({ width, height, frameRate }) => [width?.max, height?.max, frameRate.ideal]),
    [[1920, 1080, 30], [1920, 1080, 60], [1920, 1080, 30]]);
});

test('a late connection during timeout diagnostics leaves a retryable failure', { timeout: 2000 }, async t => {
  const { share } = setup(t);
  const stats = Promise.withResolvers();
  t.after(() => { delete globalThis.RTCPeerConnection; delete globalThis.MediaStream; });
  globalThis.MediaStream = class {};
  globalThis.RTCPeerConnection = class {
    getStats() { return stats.promise; }
    close() { this.connectionState = 'closed'; }
  };
  t.mock.timers.enable({ apis: ['setTimeout'] });
  share.available.set(2, { id: 'screen' });
  await share.watch(2);
  const { pc } = share.watching;
  t.mock.timers.tick(25_000);
  assert.equal(share.watching.state, 'failed');
  pc.connectionState = 'connected';
  pc.onconnectionstatechange?.();
  stats.resolve(new Map());
  await new Promise(setImmediate);
  assert.equal(pc.connectionState, 'closed');
  assert.equal(share.watching.state, 'failed');
  await share.watch(2, { restart: true });
  assert.notEqual(share.watching.pc, pc);
});

test('a camera whose connection breaks shows the person again and is asked for once more', async t => {
  const { client, share } = setup(t);
  const connections = [];
  t.after(() => { delete globalThis.RTCPeerConnection; delete globalThis.MediaStream; });
  globalThis.MediaStream = class { tracks = []; addTrack(track) { this.tracks.push(track); } };
  globalThis.RTCPeerConnection = class {
    constructor() { connections.push(this); }
    change(state) { this.connectionState = state; this.onconnectionstatechange(); }
    async getStats() { return new Map(); }
    close() { this.closed = true; }
  };
  for (const data of await encodeSignal({ t: 'announce', id: 'camera', kind: 'camera' }, 1)) {
    client.dispatchEvent(new CustomEvent('plugin', { detail: { sender: 2, dataId: DATA_ID, data } }));
  }
  await sleep(50);
  share.watchCamera(2);
  const [first] = connections;
  first.ontrack({ track: 'picture' });
  first.change('connected');
  assert.deepEqual(share.feeds.get(2).stream.tracks, ['picture']);
  first.change('failed');
  assert.deepEqual(share.feeds.get(2).stream.tracks, [], 'no frozen picture');
  await sleep(50);
  assert.equal(first.closed, true);
  assert.equal(connections.length, 2, 'asked again');
  connections[1].ontrack({ track: 'picture' });
  connections[1].change('failed');
  await sleep(50);
  assert.equal(connections.length, 2, 'a path that never worked is not tried for ever');
  assert.deepEqual([share.feeds.get(2).state, share.feeds.get(2).stream.tracks], ['failed', []]);
});
