import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startEnvironment, openClient, fillConnectForm, trustIfAsked, findUser, sleep, CONTROLLED_FRAMER } from './harness.mjs';

const INSTRUMENT = `
  window.capturedTracks = [];
  window.audioContexts = [];
  const originalGetUserMedia = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
  navigator.mediaDevices.getUserMedia = async (constraints) => {
    const stream = await originalGetUserMedia(constraints);
    const delay = window.getUserMediaDelayMs ?? 0;
    if (delay) {
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
    window.capturedTracks.push(...stream.getTracks());
    return stream;
  };
  const OriginalAudioContext = window.AudioContext;
  window.AudioContext = class extends OriginalAudioContext {
    constructor(...options) {
      super(...options);
      window.audioContexts.push(this);
    }
  };
`;

const LIVE_TRACKS = `window.capturedTracks.filter((track) => track.readyState === 'live').length`;
const OPEN_CONTEXTS = `window.audioContexts.filter((context) => context.state !== 'closed').length`;

async function openInstrumented(environment, query = '') {
  const page = await environment.browser.newPage();
  await page.send('Page.addScriptToEvaluateOnNewDocument', { source: INSTRUMENT });
  await page.goto(`${environment.bridge.url}/${query}`);
  await page.waitFor('!!globalThis.mutter', { label: 'app initialized' });
  return page;
}

test('a connect the server rejects leaves no microphone or audio running', { timeout: 60_000 }, async (t) => {
  const environment = await startEnvironment();
  t.after(() => environment.close());
  await openClient(environment, 'Taken');
  const page = await openInstrumented(environment);
  await fillConnectForm(page, environment, 'Taken');
  await page.click('#connectBtn');
  await page.waitFor(`!document.getElementById('error').hidden && mutter.client.state === 'disconnected'`, { label: 'rejected' });
  assert.match(await page.eval(`document.getElementById('error').textContent`), /already in use/);
  await sleep(1000);
  assert.ok((await page.eval('window.audioContexts.length')) >= 1, 'audio was started for the attempt');
  assert.equal(await page.eval('mutter.audio.running'), false);
  assert.equal(await page.eval(LIVE_TRACKS), 0);
  assert.equal(await page.eval(OPEN_CONTEXTS), 0);
  assert.deepEqual(page.errors(), []);
});

test('leaving while the microphone is still being granted releases it when it arrives', { timeout: 60_000 }, async (t) => {
  const environment = await startEnvironment();
  t.after(() => environment.close());
  const page = await openInstrumented(environment);
  await page.eval('window.getUserMediaDelayMs = 1500');
  await fillConnectForm(page, environment, 'Slow');
  await page.click('#connectBtn');
  await trustIfAsked(page, environment);
  await page.waitFor(`mutter.client.state === 'connected'`);
  await page.click('#leaveBtn');
  await page.waitFor(`mutter.client.state === 'disconnected'`);
  await page.waitFor('window.capturedTracks.length > 0', { timeout: 10_000, label: 'the delayed microphone arrived' });
  await sleep(300);
  assert.equal(await page.eval(LIVE_TRACKS), 0);
  assert.equal(await page.eval(OPEN_CONTEXTS), 0);
  assert.equal(await page.eval('mutter.audio.running'), false);
  assert.deepEqual(page.errors(), []);
});

test('clicking a saved server twice leaves exactly one audio context running', { timeout: 60_000 }, async (t) => {
  const environment = await startEnvironment();
  t.after(() => environment.close());
  const first = await openClient(environment, 'Twice');
  await first.click('#leaveBtn');
  await first.waitFor(`mutter.client.state === 'disconnected'`);
  await first.close();
  const page = await openInstrumented(environment, '?source=tone');
  await page.waitFor(`!!document.querySelector('.saved-main')`);
  await page.eval(`(() => {
    const saved = document.querySelector('.saved-main');
    saved.click();
    saved.click();
  })()`);
  await page.waitFor(`mutter.client.state === 'connected' && mutter.audio.running`);
  await sleep(500);
  assert.equal(await page.eval(OPEN_CONTEXTS), 1);
  assert.equal(environment.server.users.size, 1);
  await page.click('#leaveBtn');
  await page.waitFor(`mutter.client.state === 'disconnected'`);
  await page.waitFor(`${OPEN_CONTEXTS} === 0`, { label: 'every audio context closed' });
  assert.deepEqual(page.errors(), []);
});

test('a server that never finishes signing in times out and frees the Connect button', { timeout: 60_000 }, async (t) => {
  const environment = await startEnvironment();
  t.after(() => environment.close());
  environment.server.holdSync = true;
  const page = await openInstrumented(environment, '?source=tone');
  await page.eval('mutter.client.handshakeTimeoutMs = 1500');
  await fillConnectForm(page, environment, 'Waiting');
  await page.click('#connectBtn');
  await trustIfAsked(page, environment);
  await page.waitFor(`mutter.client.state === 'authenticating'`);
  await page.waitFor(`mutter.client.state === 'disconnected'`, { timeout: 10_000, label: 'handshake timed out' });
  assert.match(await page.eval(`document.getElementById('error').textContent`), /did not finish signing in/);
  assert.equal(await page.eval(`document.getElementById('connectBtn').disabled`), false);
  await page.waitFor(`${OPEN_CONTEXTS} === 0`, { label: 'audio released' });
  environment.server.holdSync = false;
  await page.click('#connectBtn');
  await page.waitFor(`mutter.client.state === 'connected'`);
  assert.deepEqual(page.errors(), []);
});

test('long comments and channel descriptions arrive by hash and follow changes', { timeout: 60_000 }, async (t) => {
  const environment = await startEnvironment();
  t.after(() => environment.close());
  const { server } = environment;
  const rules = `House rules: ${'be kind, '.repeat(40)}`;
  server.channels.get(1).description = rules;
  await openClient(environment, 'Alpha');
  const bravo = await openClient(environment, 'Bravo');
  await bravo.waitFor(`mutter.client.channels.get(1)?.description === ${JSON.stringify(rules)}`, { label: 'long description fetched' });
  assert.equal(typeof (await bravo.eval('mutter.client.channels.get(1).descriptionHash')), 'string');
  assert.ok(server.blobRequests.some((request) => request.channelDescriptions.includes(1)));

  const alphaSession = server.userNamed('Alpha').session;
  const biography = `About me: ${'I test voice chat clients. '.repeat(10)}`;
  server.setComment(alphaSession, biography);
  await bravo.waitFor(`${findUser('Alpha')}?.comment === ${JSON.stringify(biography)}`, { label: 'long comment fetched' });

  server.setComment(alphaSession, 'Short now');
  await bravo.waitFor(`${findUser('Alpha')}?.comment === 'Short now'`);
  assert.equal(await bravo.eval(`${findUser('Alpha')}.commentHash`), undefined);

  const newer = `Updated: ${'still testing. '.repeat(12)}`;
  server.setComment(alphaSession, newer);
  await bravo.waitFor(`${findUser('Alpha')}?.comment === ${JSON.stringify(newer)}`, { label: 'changed long comment fetched' });
  assert.deepEqual(bravo.errors(), []);
});

test('a channel tree with a parent loop renders each channel once', { timeout: 60_000 }, async (t) => {
  const environment = await startEnvironment();
  t.after(() => environment.close());
  const page = await environment.browser.newPage(environment.bridge.url);
  const rendered = await page.eval(`(async () => {
    const { MumbleClient } = await import('/app/client.js');
    const { renderTree } = await import('/app/tree.js');
    const client = new MumbleClient();
    client.channels.set(0, { channelId: 0, name: 'Root', parent: 2 });
    client.channels.set(1, { channelId: 1, name: 'One', parent: 0 });
    client.channels.set(2, { channelId: 2, name: 'Two', parent: 1 });
    client.users.set(1, { session: 1, name: 'Looped', channelId: 2 });
    const container = document.createElement('div');
    renderTree(container, {
      client,
      audio: { isTransmitting: false },
      share: { available: new Map(), sharing: null },
      collapsed: new Set(),
      filter: '',
      unread: 0,
      isCurrent: () => false,
    });
    return [...container.querySelectorAll('.name')].map((name) => name.textContent);
  })()`);
  assert.deepEqual(rendered, ['Root', 'One', 'Two', 'Looped']);
  assert.deepEqual(page.errors(), []);
});

test('a new talk spurt is not counted as a delivery stall, a mid-speech loss burst still is', { timeout: 60_000 }, async (t) => {
  const environment = await startEnvironment();
  t.after(() => environment.close());
  const page = await environment.browser.newPage(environment.bridge.url);
  const stalls = await page.eval(`(async () => {
    const { MumbleClient } = await import('/app/client.js');
    const { frame, MessageType } = await import('/src/mumble.js');
    const { Writer } = await import('/src/protobuf.js');
    const { encodeServerAudio } = await import('/src/voice.js');
    const wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
    let socket = null;
    window.WebSocket = class {
      static OPEN = 1;
      readyState = 1;
      constructor() {
        socket = this;
      }
      send() {}
      close() {}
    };
    const client = new MumbleClient();
    client.connect({ host: 'voice.example', port: 64738, username: 'Listener' });
    while (!socket) {
      await wait(10);
    }
    const deliver = (type, payload) => socket.onmessage({ data: frame(type, payload).buffer });
    socket.onmessage({ data: JSON.stringify({ event: 'open', fingerprint: 'f'.repeat(64) }) });
    deliver(MessageType.userState, new Writer().uint(1, 2).string(3, 'Talker').uint(5, 0).finish());
    deliver(MessageType.userState, new Writer().uint(1, 1).string(3, 'Listener').uint(5, 0).finish());
    deliver(MessageType.serverSync, new Writer().uint(1, 1).finish());
    const speak = (frameNumber, isTerminator = false) =>
      deliver(MessageType.udpTunnel, encodeServerAudio({ session: 2, frameNumber, opus: new Uint8Array([1, 2, 3]), isTerminator }, 'protobuf'));
    const counts = {};
    for (let packet = 0; packet < 10; packet++) speak(packet * 2);
    speak(20, true);
    await wait(400);
    for (let packet = 0; packet < 10; packet++) speak(200 + packet * 2);
    counts.afterTerminatedSpurt = client.stats.stalls;
    await wait(2200);
    for (let packet = 0; packet < 10; packet++) speak(600 + packet * 2);
    counts.afterLongSilence = client.stats.stalls;
    await wait(400);
    speak(700);
    counts.afterLossBurst = client.stats.stalls;
    client.disconnect();
    return counts;
  })()`);
  assert.deepEqual(stalls, { afterTerminatedSpurt: 0, afterLongSilence: 0, afterLossBurst: 1 });
  assert.deepEqual(page.errors(), []);
});

test('auto connect keeps the saved password in secure storage', { timeout: 60_000 }, async (t) => {
  const environment = await startEnvironment();
  t.after(() => environment.close());
  const { server, bridge } = environment;
  const page = await environment.browser.newPage(bridge.url);
  const secretKey = JSON.stringify(['127.0.0.1', server.port, 'Keeper']);
  await page.eval(`localStorage.setItem('mutter.servers', JSON.stringify([{ host: '127.0.0.1', port: ${server.port}, username: 'Keeper', lastUsed: 1 }]))`);
  await page.eval(`localStorage.setItem('mutter.certificates', JSON.stringify({ ${JSON.stringify(JSON.stringify(['127.0.0.1', server.port]))}: '${server.fingerprint}' }))`);
  await page.send('Page.addScriptToEvaluateOnNewDocument', {
    source: `
      window.credentialWrites = [];
      window.mutterCredentials = {
        read: async () => ({ available: true, value: { servers: { ${JSON.stringify(secretKey)}: 'hunter2' }, turn: '' } }),
        write: async (value) => { window.credentialWrites.push(value); },
      };
    `,
  });
  await page.goto(`${bridge.url}/?source=tone#auto`);
  await page.waitFor(`mutter.client.state === 'connected'`, { label: 'auto connected' });
  await sleep(300);
  const writes = await page.eval('window.credentialWrites');
  for (const write of writes) {
    assert.equal(write.servers[secretKey], 'hunter2');
  }
  assert.equal(await page.eval(`mutter.client.state`), 'connected');
  assert.ok(!(await page.eval(`localStorage.getItem('mutter.servers')`)).includes('hunter2'));
  assert.deepEqual(page.errors(), []);
});

// Plays packets from a made-up speaker (session 2) and records what reaches the mixer.
const LISTENER = `async (frameMs = 20, packetCount = 3) => {
  const { AudioEngine } = await import('/app/audio.js');
  const { normalizeSettings } = await import('/app/preferences.js');
  const packets = [];
  const encoder = new AudioEncoder({ output: (chunk) => { const bytes = new Uint8Array(chunk.byteLength); chunk.copyTo(bytes); packets.push(bytes); }, error() {} });
  const samples = frameMs * 48;
  encoder.configure({ codec: 'opus', sampleRate: 48000, numberOfChannels: 1, bitrate: 32000, opus: { frameDuration: frameMs * 1000 } });
  for (let index = 0; index < packetCount; index++) {
    encoder.encode(new AudioData({ format: 'f32-planar', sampleRate: 48000, numberOfFrames: samples, numberOfChannels: 1, timestamp: index * frameMs * 1000, data: new Float32Array(samples).fill(0.01) }));
  }
  await encoder.flush();
  const posted = [];
  const markers = [];
  const originalPost = MessagePort.prototype.postMessage;
  MessagePort.prototype.postMessage = function (message, ...rest) {
    if (message?.session === 2) {
      posted.push(message.type);
      if (message.type === 'push') markers.push(message.samples[0]);
    }
    return originalPost.call(this, message, ...rest);
  };
  const client = Object.assign(new EventTarget(), {
    users: new Map([[2, { session: 2, name: 'Talker' }]]),
    serverInfo: {},
    isConnected: false,
    diag() {},
    setSelfMute() {},
    setSelfDeaf() {},
  });
  const engine = new AudioEngine(client, normalizeSettings({}));
  await engine.start({ source: 'tone' });
  return {
    engine,
    packets,
    posted,
    markers,
    count: (type) => posted.filter((sent) => sent === type).length,
    wait: (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
    voice: (frameNumber, opus = packets[1], isTerminator = false) =>
      client.dispatchEvent(new CustomEvent('voice', { detail: { session: 2, frameNumber: BigInt(frameNumber), opus, isTerminator } })),
    async stop() {
      await engine.stop();
      MessagePort.prototype.postMessage = originalPost;
    },
  };
}`;

test('all four 10 ms packets reach the mixer in order', { timeout: 60_000 }, async (t) => {
  const environment = await startEnvironment();
  t.after(() => environment.close());
  const page = await environment.browser.newPage(environment.bridge.url);
  await page.eval(`(async () => {
    window.decoded = [];
    window.AudioDecoder = class extends AudioDecoder {
      constructor(init) {
        super({ ...init, output(audio) {
          decoded.push([audio.timestamp, audio.numberOfFrames]);
          init.output(audio);
        } });
      }
    };
    window.listener = await (${LISTENER})(10, 4);
    for (let i = 0; i < 4; i++) {
      listener.voice(i, listener.packets[i]);
      await listener.wait(10);
    }
  })()`);
  await page.waitFor("listener.count('push') >= 4", { label: 'four mixer pushes' });
  assert.deepEqual(await page.eval('decoded'), [[0, 480], [10000, 480], [20000, 480], [30000, 480]]);
  await page.eval('listener.stop()');
  assert.deepEqual(page.errors(), []);
});

test('suspending playback discards buffered and incoming voice and fresh voice still plays', { timeout: 60_000 }, async (t) => {
  const environment = await startEnvironment();
  t.after(() => environment.close());
  const page = await openInstrumented(environment);
  await page.eval(`(async () => {
    window.AudioDecoder = class extends AudioDecoder {
      constructor(init) {
        super({ ...init, output(audio) {
          if (audio.timestamp === 20000) window.lateOutput = () => init.output(audio);
          else init.output(audio);
        } });
      }
    };
    window.listener = await (${LISTENER})();
    listener.voice(0);
    listener.voice(2);
  })()`);
  await page.waitFor("listener.count('push') === 1 && !!window.lateOutput");
  const result = await page.eval(`(async () => {
    const { engine, voice, packets, count, wait, stop } = listener;
    const context = audioContexts.at(-1);
    await context.suspend();
    for (const frame of [4, 6, 8]) voice(frame, packets[0]);
    await wait(100);
    const quiet = engine.captureOutput(200);
    await context.resume();
    lateOutput();
    const silent = (await quiet).every(value => value === 0);
    const pushes = count('push');
    voice(10, packets[0], true);
    const audible = (await engine.captureOutput(500)).some(value => value !== 0);
    await stop();
    return { silent, pushes, audible };
  })()`);
  assert.deepEqual(result, { silent: true, pushes: 1, audible: true });
  assert.deepEqual(page.errors(), []);
});

test('a completed word rejects its duplicate but a later counter restart plays', { timeout: 60_000 }, async (t) => {
  const environment = await startEnvironment();
  t.after(() => environment.close());
  const page = await environment.browser.newPage(environment.bridge.url);
  await page.eval(`(async () => {
    window.AudioDecoder = class extends AudioDecoder {
      constructor(init) { super(init); window.decoder = this; }
    };
    window.listener = await (${LISTENER})();
    const { voice, packets } = listener;
    window.now = 0;
    performance.now = () => now;
    voice(100);
    voice(102);
    voice(104, packets[2], true);
    voice(102);
  })()`);
  await page.waitFor("listener.count('end') === 1");
  await page.eval('now += 1100; listener.voice(102); decoder.flush()');
  assert.equal(await page.eval("listener.count('push')"), 3);
  await page.eval('listener.voice(0); listener.voice(2); listener.voice(4, listener.packets[2], true); decoder.flush()');
  assert.equal(await page.eval("listener.count('push')"), 6);
  await page.eval('now += 1100; listener.voice(0); decoder.flush()');
  assert.equal(await page.eval("listener.count('push')"), 6, 'the same zero alone is ambiguous');
  await page.eval('listener.voice(2); listener.voice(4, listener.packets[2], true); decoder.flush()');
  assert.equal(await page.eval("listener.count('push')"), 9, 'the confirmed restart includes its first packet');
  await page.eval('listener.voice(1000); listener.voice(102); listener.voice(1002, listener.packets[2], true); decoder.flush()');
  assert.equal(await page.eval("listener.count('push')"), 11, 'a large backward jump alone cannot restart active speech');
  await page.eval('listener.stop()');
  assert.deepEqual(page.errors(), []);
});

test('a missing terminator after a short word is not filled with old voice after silence', { timeout: 60_000 }, async (t) => {
  const environment = await startEnvironment();
  t.after(() => environment.close());
  const page = await environment.browser.newPage(environment.bridge.url);
  await page.eval(`(async () => {
    window.AudioDecoder = class extends AudioDecoder {
      constructor(init) {
        // Chrome counts output timestamps on without the gaps, so go by the order of the packets.
        const markers = [];
        super({ ...init, output(audio) {
          const marker = markers.shift();
          audio.copyTo = samples => samples.fill(marker);
          init.output(audio);
        } });
        this.markers = markers;
      }
      decode(chunk) {
        this.markers.push((chunk.timestamp / 10000) % 10 < 4 ? 0.25 : -0.5);
        super.decode(chunk);
      }
    };
    window.listener = await (${LISTENER})();
    let now = 0;
    performance.now = () => now;
    const { voice, packets } = listener;
    let start = 0;
    for (const pause of [400, 600, 900, 1100]) {
      voice(start);
      voice(start + 2);
      now += pause;
      voice(start + 6);
      voice(start + 8, packets[0], true);
      start += 10;
    }
  })()`);
  await page.waitFor("listener.count('end') === 4");
  assert.deepEqual(await page.eval('listener.markers'), Array(4).fill([0.25, 0.25, -0.5, -0.5]).flat());
  await page.eval('listener.stop()');
  assert.deepEqual(page.errors(), []);
});

test('an early empty terminator waits for the final audio packet', { timeout: 60_000 }, async t => {
  const environment = await startEnvironment();
  t.after(() => environment.close());
  const page = await environment.browser.newPage(environment.bridge.url);
  await page.eval(`(async () => {
    window.listener = await (${LISTENER})();
    listener.voice(0);
    listener.voice(4, new Uint8Array(), true);
    listener.voice(2);
  })()`);
  await page.waitFor("listener.count('end') === 1");
  assert.deepEqual(await page.eval("listener.posted.filter(type => type !== 'gain')"), ['push', 'push', 'end']);
  await page.eval('listener.stop()');
  assert.deepEqual(page.errors(), []);
});

test('an empty terminator packet still ends the speaker’s stream', { timeout: 60_000 }, async (t) => {
  const environment = await startEnvironment();
  t.after(() => environment.close());
  const page = await environment.browser.newPage(environment.bridge.url);
  const ended = await page.eval(`(async () => {
    const { voice, packets, count, wait, stop } = await (${LISTENER})();
    voice(0, packets[0]);
    voice(2, packets[1]);
    await wait(100);
    voice(4, new Uint8Array(0), true);
    await wait(100);
    await stop();
    return count('end');
  })()`);
  assert.equal(ended, 1);
  assert.deepEqual(page.errors(), []);
});

test('a speaker whose frame count starts over is heard, a late packet is not', { timeout: 60_000 }, async (t) => {
  const environment = await startEnvironment();
  t.after(() => environment.close());
  const page = await environment.browser.newPage(environment.bridge.url);
  const played = await page.eval(`(async () => {
    const { voice, count, wait, stop } = await (${LISTENER})();
    const heard = {};
    const say = async (label, frames, expected) => {
      const before = count('push');
      frames.forEach((frame) => voice(frame));
      for (const end = performance.now() + 5000; count('push') < before + expected && performance.now() < end; ) await wait(20);
      await wait(100);
      heard[label] = count('push') - before;
    };
    await say('first', [3000, 3002, 3004], 3);
    await say('late', [3002], 0);
    await say('restarted', [0, 2, 4], 3);
    await wait(1100);
    await say('restartedAfterAShortWord', [0, 2, 4], 3);
    await stop();
    return heard;
  })()`);
  assert.deepEqual(played, { first: 3, late: 0, restarted: 3, restartedAfterAShortWord: 3 });
  assert.deepEqual(page.errors(), []);
});

// `unplugged` holds the ids of devices that are gone. Chromium ends the tracks of a
// lost microphone, and suspends an audio context whose output is lost.
const UNPLUGGABLE = `
  window.unplugged = new Set();
  const mediaDevices = navigator.mediaDevices;
  const capture = mediaDevices.getUserMedia.bind(mediaDevices);
  mediaDevices.getUserMedia = async (constraints) => {
    if (window.unplugged.has(constraints.audio.deviceId?.exact) || window.unplugged.has('every microphone')) {
      throw new DOMException('Requested device not found', 'NotFoundError');
    }
    return capture(constraints);
  };
  const setSinkId = AudioContext.prototype.setSinkId;
  AudioContext.prototype.setSinkId = async function (id) {
    if (window.unplugged.has(id)) {
      throw new DOMException('Requested device not found', 'NotFoundError');
    }
    return setSinkId.call(this, id);
  };
  window.unplugMicrophone = (...ids) => {
    ids.forEach((id) => window.unplugged.add(id));
    const track = window.capturedTracks.at(-1);
    track.stop();
    track.dispatchEvent(new Event('ended'));
  };
  window.unplugOutput = async (id) => {
    window.unplugged.add(id);
    const context = window.audioContexts.at(-1);
    await context.suspend();
    context.dispatchEvent(new Event('error'));
  };
  window.plugIn = () => {
    window.unplugged.clear();
    mediaDevices.dispatchEvent(new Event('devicechange'));
  };
`;

async function openWithDevices(environment, name) {
  const page = await environment.browser.newPage();
  await page.send('Page.addScriptToEvaluateOnNewDocument', { source: UNPLUGGABLE + INSTRUMENT });
  await page.goto(environment.bridge.url);
  await page.waitFor('!!globalThis.mutter', { label: 'app initialized' });
  await fillConnectForm(page, environment, name);
  await page.click('#connectBtn');
  await trustIfAsked(page, environment);
  await page.waitFor(`mutter.client.state === 'connected' && window.capturedTracks.length === 1`, { label: 'microphone open' });
  return page;
}

const MICROPHONE_IN_USE = `window.capturedTracks.at(-1).getSettings().deviceId`;
const OUTPUT_IN_USE = `window.audioContexts.at(-1).sinkId`;

test('suspension and microphone replacement discard partial and queued input and voice resumes', { timeout: 60_000 }, async t => {
  const environment = await startEnvironment();
  t.after(() => environment.close());
  const page = await openInstrumented(environment);
  await page.eval(`(async () => {
    ${UNPLUGGABLE}
    ${CONTROLLED_FRAMER}
    Object.assign(mutter.settings, { transmitMode: 'continuous', noiseSuppression: 'off' });
  })()`);
  await fillConnectForm(page, environment, 'Speaker');
  await page.click('#connectBtn');
  await trustIfAsked(page, environment);
  await page.waitFor(`mutter.client.mediaState === 'ready' && ${LIVE_TRACKS} === 1`);
  for (const loss of ['suspend', 'unplug']) {
    assert.equal(await page.eval(`(() => {
      feed(new Float32Array(960).fill(0.5));
      deliver();
      feed(new Float32Array(960 + 896).fill(0.75));
      return mutter.audio.isTransmitting;
    })()`), true);
    if (loss === 'suspend') {
      await page.eval('audioContexts.at(-1).suspend()');
      await page.waitFor('!mutter.audio.isTransmitting', { label: 'talking light off during suspension' });
      await page.eval('audioContexts.at(-1).resume()');
    } else {
      await page.eval("unplugMicrophone('every microphone')");
      await page.waitFor("mutter.audio.captureError === 'No microphone' && !mutter.audio.isTransmitting");
      await page.eval('plugIn()');
      await page.waitFor(`${LIVE_TRACKS} === 1 && !mutter.audio.captureError`);
    }
    assert.deepEqual(await page.eval(`(() => {
      encoded.length = 0;
      feed(new Float32Array(960).fill(0.125));
      deliver();
      return [mutter.audio.isTransmitting, ...encoded.map(frame => Math.max(...frame))];
    })()`), [true, 0.125], loss);
  }
  assert.deepEqual(page.errors(), []);
});

test('unplugging the chosen headset falls back to the defaults and plugging it in returns to it', { timeout: 60_000 }, async (t) => {
  const environment = await startEnvironment();
  t.after(() => environment.close());
  const page = await openWithDevices(environment, 'Headset');
  const ids = await page.eval(`(async () => {
    const devices = await navigator.mediaDevices.enumerateDevices();
    const idOf = (kind) => devices.filter((device) => device.kind === kind).at(-1).deviceId;
    return { microphone: idOf('audioinput'), output: idOf('audiooutput') };
  })()`);
  await page.eval(`mutter.audio.setInputDevice('${ids.microphone}').then(() => mutter.audio.setOutputDevice('${ids.output}'))`);
  await page.waitFor(`${MICROPHONE_IN_USE} === '${ids.microphone}' && ${OUTPUT_IN_USE} === '${ids.output}'`);

  await page.eval(`window.unplugMicrophone('${ids.microphone}'); window.unplugOutput('${ids.output}')`);
  await page.waitFor(`${MICROPHONE_IN_USE} === 'default'`, { label: 'the default microphone took over' });
  await page.waitFor(`${OUTPUT_IN_USE} === '' && window.audioContexts.at(-1).state === 'running'`, { label: 'the default output took over' });
  await page.eval(`mutter.audio.addEventListener('level', () => { window.heardMicrophone = true; })`);
  await page.waitFor('window.heardMicrophone', { label: 'the microphone is heard' });
  assert.equal(await page.eval('mutter.audio.captureError'), null);
  assert.deepEqual(await page.eval('({ microphone: mutter.settings.inputDeviceId, output: mutter.settings.outputDeviceId })'), ids, 'the choice is kept');

  await page.eval('window.plugIn()');
  await page.waitFor(`${MICROPHONE_IN_USE} === '${ids.microphone}' && ${OUTPUT_IN_USE} === '${ids.output}'`, { label: 'back on the headset' });
  assert.equal(await page.eval(LIVE_TRACKS), 1);
  assert.deepEqual(page.errors(), []);
});

test('a screen opened without the headset follows output recovery and fallback', { timeout: 60_000 }, async t => {
  const environment = await startEnvironment({ chromeArgs: ['--disable-features=WebRtcHideLocalIpsWithMdns'] });
  t.after(() => environment.close());
  const page = await openWithDevices(environment, 'Headset');
  const sharer = await openClient(environment, 'Sharer');
  await page.eval(`(async () => {
    const setSink = HTMLMediaElement.prototype.setSinkId;
    HTMLMediaElement.prototype.setSinkId = async function (id) {
      if (unplugged.has(id)) throw new DOMException('Output missing', 'NotFoundError');
      return setSink.call(this, id);
    };
    const devices = await navigator.mediaDevices.enumerateDevices();
    window.headset = devices.filter(device => device.kind === 'audiooutput').at(-1).deviceId;
    await mutter.audio.setOutputDevice(headset);
    await unplugOutput(headset);
  })()`);
  const fallback = `${OUTPUT_IN_USE} === '' && audioContexts.at(-1).state === 'running'`;
  await page.waitFor(fallback);
  await sharer.eval('navigator.mediaDevices.getUserMedia({ audio: true, video: true }).then(stream => mutter.share.start({ stream }))');
  await page.waitFor('mutter.share.available.size === 1');
  await page.click('.offer .watch');
  await page.waitFor("mutter.share.watching?.state === 'connected' && mutter.share.watching.stream.getAudioTracks().length", { timeout: 15_000 });
  await page.eval("window.screenVideo = document.querySelector('video.remote'); true");
  assert.equal(await page.eval('screenVideo.sinkId'), '');
  await page.eval('plugIn()');
  await page.waitFor(`${OUTPUT_IN_USE} === headset && screenVideo.sinkId === headset`, { label: 'voice and screen returned to the headset' });
  await page.eval('unplugOutput(headset)');
  await page.waitFor(`${fallback} && screenVideo.sinkId === ''`, { label: 'both outputs fell back again' });
});

test('the returning output resumes before capture and a busy microphone recovers without another device change', { timeout: 60_000 }, async (t) => {
  const environment = await startEnvironment();
  t.after(() => environment.close());
  const page = await openWithDevices(environment, 'Speaker');
  await page.eval(`(async () => {
    const context = window.audioContexts.at(-1);
    const resume = context.resume.bind(context);
    context.resume = async () => {
      if (window.unplugged.has('')) {
        window.failedResume = true;
        throw new DOMException('No output', 'NotFoundError');
      }
      return resume();
    };
    await window.unplugOutput('');
  })()`);
  await page.waitFor('window.failedResume');
  await page.eval(`(async () => {
    const context = window.audioContexts.at(-1);
    window.unplugged.add('every microphone');
    const schedule = window.setTimeout;
    const timers = [];
    window.setTimeout = (callback, delay, ...args) => {
      if (delay === 500) return timers.push({ callback, delay });
      return schedule(callback, delay, ...args);
    };
    await mutter.audio.setInputDevice('');
    window.setTimeout = schedule;
    window.recovery = [];
    const apply = context.setSinkId.bind(context);
    context.setSinkId = id => {
      window.recovery.push('output');
      return apply(id);
    };
    const open = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    let busy = true;
    navigator.mediaDevices.getUserMedia = async constraints => {
      window.recovery.push('capture while ' + context.state);
      if (busy) {
        busy = false;
        throw new DOMException('Busy', 'NotReadableError');
      }
      return open(constraints);
    };
    const enumerate = navigator.mediaDevices.enumerateDevices.bind(navigator.mediaDevices);
    let finishEnumeration;
    navigator.mediaDevices.enumerateDevices = () => new Promise(resolve => { finishEnumeration = resolve; });
    window.plugIn();
    if (!timers.length) throw new Error('Expected a microphone retry');
    for (const timer of timers) if (timer.delay <= 700) timer.callback();
    finishEnumeration(enumerate());
    navigator.mediaDevices.enumerateDevices = enumerate;
  })()`);
  await page.waitFor(`${LIVE_TRACKS} === 1 && !mutter.audio.captureError`, { label: 'microphone reopened' });
  assert.deepEqual(await page.eval('window.recovery'), ['output', 'capture while running', 'capture while running']);
  assert.deepEqual(page.errors(), []);
});

test('losing the only microphone stops transmitting until one is plugged in', { timeout: 60_000 }, async (t) => {
  const environment = await startEnvironment();
  t.after(() => environment.close());
  const listener = await openClient(environment, 'Listener');
  const page = await openWithDevices(environment, 'Speaker');
  await page.eval(`mutter.settings.transmitMode = 'continuous'`);
  const speaking = `${findUser('Speaker')}?.talking === true`;
  await listener.waitFor(speaking);
  await listener.eval(`mutter.client.addEventListener('voice', ({ detail }) => { window.sawEnd ||= detail.isTerminator; })`);

  // The page is busy at that moment, so the last sounds are still waiting when the microphone is gone.
  await page.eval(`for (const end = performance.now() + 300; performance.now() < end; ); window.unplugMicrophone('every microphone');`);
  await page.waitFor(`document.getElementById('meStatus').textContent === 'No microphone'`);
  await page.waitFor('!mutter.audio.isTransmitting', { label: 'no longer shown as transmitting' });
  await listener.waitFor('window.sawEnd', { label: 'the listener was told the speech ended' });

  await page.eval('window.plugIn()');
  await listener.waitFor(speaking, { label: 'heard again' });
  assert.equal(await page.eval('mutter.audio.captureError'), null);
  assert.deepEqual(page.errors(), []);
});

test('self mute and deafen survive a dropped connection and a relaunch', { timeout: 90_000 }, async (t) => {
  const environment = await startEnvironment();
  t.after(() => environment.close());
  const serverSees = (field) => [...environment.server.users.values()].find((user) => user.name === 'Quiet')?.[field] === true;
  const waitForServer = async (field, label) => {
    const deadline = Date.now() + 10_000;
    while (!serverSees(field)) {
      if (Date.now() > deadline) {
        throw new Error(`the server never saw ${label}`);
      }
      await sleep(50);
    }
  };

  let page = await openInstrumented(environment);
  await fillConnectForm(page, environment, 'Quiet');
  await page.click('#connectBtn');
  await trustIfAsked(page, environment);
  await page.waitFor(`mutter.client.state === 'connected'`);
  await page.click('#muteBtn');
  await waitForServer('selfMute', 'the mute');

  environment.server.drop('Quiet');
  await page.waitFor(`mutter.client.state === 'reconnecting'`, { timeout: 5000 });
  await page.waitFor(`mutter.client.state === 'connected'`, { timeout: 15_000 });
  await waitForServer('selfMute', 'the mute after reconnecting');
  assert.equal(await page.eval('mutter.audio.muted'), true);

  await page.click('#deafBtn');
  await waitForServer('selfDeaf', 'the deafen');
  await page.click('#leaveBtn');
  await page.waitFor(`mutter.client.state === 'disconnected'`);
  await page.close();

  page = await openInstrumented(environment);
  assert.equal(await page.eval('mutter.audio.muted && mutter.audio.deafened'), true);
  await fillConnectForm(page, environment, 'Quiet');
  await page.click('#connectBtn');
  await trustIfAsked(page, environment);
  await page.waitFor(`mutter.client.state === 'connected'`);
  await waitForServer('selfDeaf', 'the deafen after relaunching');
  assert.ok(serverSees('selfMute'), 'deafened implies muted on the server');
  assert.deepEqual(page.errors(), []);
});

test('a dropped connection returns you to the channel you were in, unless it is another one now', { timeout: 90_000 }, async (t) => {
  const environment = await startEnvironment();
  t.after(() => environment.close());
  const page = await openClient(environment, 'Alpha');
  const channel = () => [...environment.server.users.values()].find((user) => user.name === 'Alpha')?.channelId;
  const reconnect = async () => {
    environment.server.drop('Alpha');
    await page.waitFor(`mutter.client.state === 'reconnecting'`);
    await page.waitFor(`mutter.client.state === 'connected'`, { timeout: 15_000 });
  };
  await page.eval(`mutter.client.joinChannel(3)`);
  await page.waitFor(`mutter.client.myUser?.channelId === 3`);
  await reconnect();
  await page.waitFor(`mutter.client.myUser?.channelId === 3`);
  assert.equal(channel(), 3);

  environment.server.channels.get(3).name = 'Staff only';
  await reconnect();
  await sleep(500);
  assert.equal(channel(), 0);
  assert.deepEqual(page.errors(), []);
});

test('continuous voice stays quiet while restoring a channel and until consent after refusal', { timeout: 60_000 }, async (t) => {
  const environment = await startEnvironment();
  t.after(() => environment.close());
  const page = await openClient(environment, 'Speaker');
  await page.eval(`mutter.settings.transmitMode = 'continuous'; mutter.client.joinChannel(3)`);
  await page.waitFor('mutter.client.myUser?.channelId === 3 && mutter.audio.isTransmitting');
  await page.eval(`{
    const join = mutter.client.joinChannel.bind(mutter.client);
    mutter.client.joinChannel = id => { window.finishJoin = () => join(id); };
  }`);
  environment.server.drop('Speaker');
  await page.waitFor('!!window.finishJoin', { label: 'return requested' });
  const checkQuiet = async status => {
    await sleep(150);
    assert.equal(await page.eval("document.getElementById('meStatus').textContent"), status);
    assert.equal(await page.eval('mutter.audio.isTransmitting'), false);
    assert.equal(await page.eval(`document.querySelectorAll('.talking, .speaking, #meterFill.open, #talkers .names, #vsTalkers .names').length`), 0);
  };
  await checkQuiet('Restoring channel…');
  environment.server.channels.delete(3);
  await page.eval('finishJoin()');
  await page.waitFor("!document.getElementById('resumeMedia').hidden");
  await checkQuiet('Media paused');
  await page.click('#resumeMedia');
  await page.waitFor("mutter.audio.isTransmitting && !!document.querySelector('#meAvatar.speaking')");
  assert.equal(await page.eval("document.getElementById('meStatus').textContent"), 'Always on');
  assert.deepEqual(page.errors(), []);
});

test('a dropped connection leaves nobody shown as talking and keeps who is muted or turned down for you', { timeout: 90_000 }, async (t) => {
  const environment = await startEnvironment();
  t.after(() => environment.close());
  const page = await openClient(environment, 'Alpha');
  let bravo = await openClient(environment, 'Bravo');
  const charlie = await openClient(environment, 'Charlie');
  for (const speaker of [bravo, charlie]) {
    await speaker.eval(`mutter.settings.transmitMode = 'continuous'`);
  }
  await page.click('#muteBtn');
  await page.waitFor(`!mutter.audio.isTransmitting && ${findUser('Bravo')}?.talking && ${findUser('Charlie')}?.talking`);
  await page.eval(`mutter.audio.setUserLocalMute(${findUser('Bravo')}.session, true)`);
  await page.eval(`mutter.audio.setUserVolume(${findUser('Charlie')}.session, 0.3)`);
  const chosen = `({ bravo: ${findUser('Bravo')}?.localMute, charlie: ${findUser('Charlie')}?.localVolume })`;
  const asChosen = `(({ bravo, charlie }) => bravo === true && charlie === 0.3)(${chosen})`;
  await page.waitFor(asChosen);

  environment.server.drop('Alpha');
  await page.waitFor(`mutter.client.state === 'reconnecting'`);
  assert.equal(await page.eval(`document.querySelectorAll('.talking, .speaking').length`), 0);
  assert.equal(await page.eval(`document.getElementById('talkers').textContent`), '');
  await page.waitFor(`mutter.client.state === 'connected'`, { timeout: 15_000 });
  assert.deepEqual(await page.eval(chosen), { bravo: true, charlie: 0.3 });

  await bravo.close();
  await page.waitFor(`!${findUser('Bravo')}`);
  bravo = await openClient(environment, 'Bravo');
  await page.waitFor(`!!${findUser('Bravo')}`);
  assert.deepEqual(await page.eval(chosen), { bravo: true, charlie: 0.3 });
  for (const client of [page, bravo, charlie]) {
    assert.deepEqual(client.errors(), []);
  }
});

test('voice that the browser holds back after auto connect starts with the first click', { timeout: 60_000 }, async (t) => {
  const environment = await startEnvironment({ chromeArgs: ['--autoplay-policy=document-user-activation-required'] });
  t.after(() => environment.close());
  const { server, bridge } = environment;
  const page = await environment.browser.newPage();
  await page.send('Page.addScriptToEvaluateOnNewDocument', { source: `
    localStorage.setItem('mutter.servers', JSON.stringify([{ host: '127.0.0.1', port: ${server.port}, username: 'Auto', lastUsed: 1 }]));
    localStorage.setItem('mutter.certificates', JSON.stringify({ [JSON.stringify(['127.0.0.1', ${server.port}])]: '${server.fingerprint}' }));
  ` });
  await page.goto(`${bridge.url}/?source=tone#auto`);
  const status = `document.getElementById('meStatus').textContent`;
  await page.waitFor(`mutter.client.state === 'connected' && ${status} === 'Click to turn on voice'`);
  await page.eval(`navigator.mediaDevices.dispatchEvent(new Event('devicechange'))`);
  await sleep(300);
  assert.equal(await page.eval(status), 'Click to turn on voice', 'a headset that connects changes nothing yet');
  for (const type of ['mousePressed', 'mouseReleased']) {
    await page.send('Input.dispatchMouseEvent', { type, x: 640, y: 300, button: 'left', clickCount: 1 });
  }
  await page.waitFor('mutter.audio.isTransmitting', { label: 'voice started' });
  assert.equal(await page.eval(status), 'Voice activity');
  assert.deepEqual(page.errors(), []);
});
