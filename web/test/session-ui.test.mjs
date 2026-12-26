import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { startEnvironment, openClient, fillConnectForm, trustIfAsked, findUser, sleep, CANVAS_SHARE, CONTROLLED_FRAMER } from './harness.mjs';
import { startFakeServer } from './fake-server.mjs';
import { frame, MessageType } from '../src/mumble.js';
import { Writer } from '../src/protobuf.js';
import { SignalAssembler } from '../src/rtcsignal.js';

const RECORD_ENCODER = `
  window.encoderBitrates = [];
  const configure = AudioEncoder.prototype.configure;
  AudioEncoder.prototype.configure = function (config) {
    window.encoderBitrates.push(config.bitrate);
    return configure.call(this, config);
  };
`;

const LAST_TOAST = `[...document.querySelectorAll('.toast')].at(-1)?.textContent`;

test('voice is encoded within the bandwidth the server allows', { timeout: 60_000 }, async (t) => {
  const environment = await startEnvironment();
  t.after(() => environment.close());
  environment.server.config.maxBandwidth = 48_000;
  const page = await openClient(environment, 'Alpha', { initScript: RECORD_ENCODER });
  await page.waitFor('window.encoderBitrates.at(-1) === 30400', { label: 'the default 40 kbit/s is lowered' });
  await page.eval('mutter.audio.setBitrate(96000)');
  assert.equal(await page.eval('window.encoderBitrates.at(-1)'), 30_400);
  await page.eval('mutter.audio.setBitrate(16000)');
  assert.equal(await page.eval('window.encoderBitrates.at(-1)'), 16_000);
  assert.deepEqual(page.errors(), []);
});

test('voice goes on when the encoder fails during a call', { timeout: 60_000 }, async (t) => {
  const environment = await startEnvironment();
  t.after(() => environment.close());
  const page = await openClient(environment, 'Alpha', {
    initScript: `
      const Encoder = AudioEncoder;
      window.AudioEncoder = class extends Encoder {
        constructor(init) {
          super(init);
          window.failEncoder = () => { this.close(); init.error(new DOMException('Encoding error', 'EncodingError')); };
        }
      };
    `,
  });
  await page.waitFor('mutter.audio.isTransmitting', { label: 'the test tone is sent' });
  await page.eval(`{
    window.failEncoder();
    window.packetsAfter = 0;
    const { client } = mutter;
    const send = client.sendAudio;
    client.sendAudio = function (...args) { window.packetsAfter++; return send.apply(this, args); };
  }`);
  await page.waitFor('window.packetsAfter > 20', { timeout: 5000, label: 'voice after the failure' });
  assert.deepEqual(page.errors(), []);
});

test('names, statuses and the server menu do what they show', { timeout: 60_000 }, async (t) => {
  const environment = await startEnvironment();
  t.after(() => environment.close());
  const alpha = await openClient(environment, 'Alpha');
  const bravo = await openClient(environment, 'Bravo');

  await t.test('the welcome message has no clickable name, a person’s message does', async () => {
    await bravo.eval(`mutter.client.sendText('hello')`);
    await alpha.waitFor(`document.querySelector('#messages button.author')?.textContent === 'Bravo'`);
    assert.equal(await alpha.eval(`document.querySelectorAll('#messages button.author').length`), 1);
    await alpha.click('#messages button.author');
    await alpha.waitFor(`document.querySelector('#popover.profile')?.textContent.includes('Bravo')`, { label: 'Bravo’s profile' });
    await alpha.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape' });
  });

  await t.test('speaking and muted statuses have their own colours', async () => {
    const statusShows = (statusClass) => alpha.waitFor(
      `(() => {
        const status = document.querySelector('.member .status.${statusClass}');
        if (!status) return false;
        const probe = document.createElement('i');
        probe.style.color = 'var(--${statusClass})';
        status.append(probe);
        const matches = getComputedStyle(status).color === getComputedStyle(probe).color;
        probe.remove();
        return matches;
      })()`,
      { label: `a ${statusClass} status in its own colour` }
    );
    // Bravo's test tone opens the voice gate by itself.
    await statusShows('speaking');
    await bravo.click('#muteBtn');
    await alpha.click('#muteBtn');
    await statusShows('muted');
  });

  await t.test('copying the address reports whether it worked', async () => {
    for (const [result, message] of [['resolve()', 'Address copied'], ['reject(new Error())', 'Could not copy']]) {
      await alpha.eval(`Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: () => Promise.${result} } })`);
      await alpha.click('#serverHead');
      await alpha.waitFor(`[...document.querySelectorAll('#popover button')].some((item) => item.textContent.includes('Copy address'))`);
      await alpha.eval(`[...document.querySelectorAll('#popover button')].find((item) => item.textContent.includes('Copy address')).click()`);
      await alpha.waitFor(`${LAST_TOAST}?.includes('${message}')`, { label: message });
    }
  });

  await t.test('copying a message or the conversation reports whether it worked', async () => {
    for (const [selector, done] of [['#copyChatBtn', 'Conversation copied'], ['#messages .tools [data-tip="Copy message"]', 'Message copied']]) {
      for (const [result, message] of [['resolve()', done], ['reject(new Error())', 'Could not copy']]) {
        await alpha.eval(`document.getElementById('toasts').replaceChildren()`);
        await alpha.eval(`Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: () => Promise.${result} } })`);
        await alpha.click(selector);
        await alpha.waitFor(`${LAST_TOAST}?.includes('${message}')`, { label: `${selector}: ${message}` });
      }
    }
  });

  await t.test('a name whose person left says so', async () => {
    await bravo.eval(`mutter.client.disconnect()`);
    await alpha.waitFor('mutter.client.users.size === 1');
    await alpha.click('#messages button.author');
    await alpha.waitFor(`${LAST_TOAST}?.includes('Bravo is no longer connected')`);
  });

  await t.test('and finds them again once they are back with another number', async () => {
    const returned = await openClient(environment, 'Bravo');
    await alpha.waitFor(`!!${findUser('Bravo')}`);
    await alpha.eval(`document.querySelector('#messages .tools [data-tip="Mute for me"]').click()`);
    await alpha.waitFor(`${findUser('Bravo')}.localMute === true`);
    await returned.close();
  });
  assert.deepEqual(alpha.errors(), []);
});

test('a new channel is named in the app, without window.prompt', { timeout: 60_000 }, async (t) => {
  const environment = await startEnvironment();
  t.after(() => environment.close());
  // Electron throws here, which left the desktop app's buttons doing nothing.
  const page = await openClient(environment, 'Alpha', { initScript: `window.prompt = () => { throw new Error('prompt() is not supported.'); }` });
  const channelNamed = (name) => `[...mutter.client.channels.values()].find((channel) => channel.name === '${name}')`;

  await page.click('#newChannelBtn');
  assert.equal(await page.eval(`document.getElementById('channelDialog').open && document.activeElement.id`), 'channelName');
  await page.type('#channelName', 'Not this one');
  await page.click('#channelCancelBtn');
  assert.equal(await page.eval(`document.getElementById('channelDialog').open`), false);

  await page.eval(`[...document.querySelectorAll('#tree [role=treeitem]')].find((row) => row.textContent.includes('Games')).click()`);
  await page.waitFor(`[...document.querySelectorAll('#popover button')].some((item) => item.textContent.includes('New channel inside'))`);
  await page.eval(`[...document.querySelectorAll('#popover button')].find((item) => item.textContent.includes('New channel inside')).click()`);
  assert.equal(await page.eval(`document.getElementById('channelName').value`), '');
  await page.type('#channelName', '  Chess ');
  await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
  await page.waitFor(channelNamed('Chess'), { label: 'the new channel' });
  assert.equal(await page.eval(`${channelNamed('Chess')}.parent`), 2, 'inside Games');
  assert.equal(await page.eval(`document.getElementById('channelDialog').open`), false);
  assert.equal(await page.eval(`!!${channelNamed('Not this one')}`), false);
  assert.deepEqual(page.errors(), []);
});

test('leaving during the desktop permission check never opens the picker', { timeout: 60_000 }, async t => {
  const environment = await startEnvironment();
  t.after(() => environment.close());
  const page = await openClient(environment, 'Alpha');
  const result = await page.eval(`(async () => {
    const permission = Promise.withResolvers();
    window.mutterScreenCapture = { getPermissionError: () => permission.promise };
    let opened = 0;
    navigator.mediaDevices.getDisplayMedia = async () => {
      opened++;
      return document.createElement('canvas').captureStream();
    };
    const start = document.getElementById('shareBtn').onclick();
    mutter.client.disconnect();
    permission.resolve(null);
    await start;
    return { opened, sharing: !!mutter.share.sharing };
  })()`);
  assert.deepEqual(result, { opened: 0, sharing: false });
});

test('a watch requested while paused reaches the sharer once after consent', { timeout: 60_000 }, async t => {
  const environment = await startEnvironment({ chromeArgs: ['--disable-features=WebRtcHideLocalIpsWithMdns'] });
  t.after(() => environment.close());
  const { server } = environment;
  const viewer = await openClient(environment, 'Viewer');
  const sharer = await openClient(environment, 'Sharer');
  await viewer.eval('mutter.client.joinChannel(3)');
  await viewer.waitFor('mutter.client.myUser.channelId === 3');
  server.channels.delete(3);
  server.drop('Viewer');
  await viewer.waitFor("mutter.client.mediaState === 'paused' && !document.getElementById('resumeMedia').hidden");
  const sent = t.mock.method(server, 'onPlugin');
  await sharer.eval(CANVAS_SHARE);
  await viewer.waitFor('!!document.querySelector(".offer .watch")');
  await viewer.click('.offer .watch');
  assert.equal(await viewer.eval('mutter.share.watching.state'), 'paused');
  await viewer.click('#resumeMedia');
  await viewer.waitFor(`mutter.share.watching?.state === 'connected' && document.querySelector('video.remote')?.videoWidth === 640`,
    { timeout: 20_000, label: 'the requested screen plays' });
  const assembler = new SignalAssembler();
  const watches = [];
  for (const { arguments: [user, packet] } of sent.mock.calls) {
    if (user.name !== 'Viewer') continue;
    const message = await assembler.push(user.session, packet.data);
    if (message?.t === 'watch') watches.push(packet.receiverSessions);
  }
  assert.deepEqual(watches, [[server.userNamed('Sharer').session]]);
});

test('an old Watch action closes the profile and keeps chat visible after sharing ends', { timeout: 60_000 }, async t => {
  const environment = await startEnvironment();
  t.after(() => environment.close());
  const page = await openClient(environment, 'Alpha');
  const bravo = await openClient(environment, 'Bravo');
  await bravo.eval(CANVAS_SHARE);
  await page.waitFor('mutter.share.available.size === 1 && document.querySelectorAll(".member").length === 2');
  await page.eval(`[...document.querySelectorAll('.member')].find(member => member.textContent.includes('Bravo')).click()`);
  await bravo.click('#shareBtn');
  await page.waitFor('document.getElementById("screenBtn").hidden && !mutter.share.available.size');
  await page.eval(`[...document.querySelectorAll('#popover .action')].find(button => button.textContent.includes('Watch their screen')).click()`);
  assert.equal(await page.eval('document.body.dataset.tab'), 'chat');
  assert.equal(await page.eval('document.getElementById("popover").inert'), true);
});

test('a relay without its password or a mistyped server does not stop screen sharing', { timeout: 60_000 }, async (t) => {
  const environment = await startEnvironment({ chromeArgs: ['--disable-features=WebRtcHideLocalIpsWithMdns'] });
  t.after(() => environment.close());
  const alpha = await openClient(environment, 'Alpha');
  const bravo = await openClient(environment, 'Bravo');
  // The browser build forgets the relay's password on every reload.
  await bravo.eval(`mutter.settings.turn = { url: 'turn:relay.example:3478', username: 'me', credential: '' }; 1`);
  await alpha.eval(`mutter.settings.stun = 'relay.example:3478'; 1`);
  await alpha.eval(CANVAS_SHARE);
  await bravo.waitFor('mutter.share.available.size === 1');
  await bravo.eval('mutter.share.watchAll(); 1');
  await bravo.waitFor(`mutter.share.watching?.state === 'connected'`, { label: 'the screen connects', timeout: 20_000 });
  for (const [page, url] of [[alpha, 'relay.example:3478'], [bravo, 'turn:relay.example:3478']]) {
    assert.ok(await page.eval(`mutter.client.log.some((entry) => entry.message.startsWith('${url} is not used'))`), url);
  }
  await bravo.eval('iceTest.click(); 1');
  await bravo.waitFor('!iceTest.disabled', { label: 'the connection test finishes', timeout: 20_000 });
  assert.match(await bravo.eval('document.getElementById("iceResult").textContent'), /local address +yes[^]*error +turn:relay.example:3478 is not used/);
  assert.deepEqual([...alpha.errors(), ...bravo.errors()], []);
});

test('push to talk lasts exactly as long as the key or the button is held', { timeout: 60_000 }, async (t) => {
  const environment = await startEnvironment();
  t.after(() => environment.close());
  const page = await openClient(environment, 'Alpha');
  await page.click('#railSettings');
  await page.click('#transmitMode [data-value="ptt"]');
  await page.click('#settingsClose');
  await page.waitFor(`!mutter.audio.isTransmitting && document.getElementById('settings').hidden`, { label: 'quiet until pressed' });
  await page.eval(`(() => {
    const send = mutter.client.sendAudio;
    window.packets = 0;
    mutter.client.sendAudio = function (...packet) {
      window.packets++;
      return send.apply(this, packet);
    };
  })()`);
  const moveTo = (x, y) => page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
  const press = (type, at) => page.send('Input.dispatchMouseEvent', { type, x: at.x, y: at.y, button: 'left', clickCount: 1 });
  const button = await page.eval(`(() => { const box = document.getElementById('pttBtn').getBoundingClientRect(); return { x: box.x + box.width / 2, y: box.y + box.height / 2 }; })()`);

  await t.test('a pointer passing over the button leaves the held key alone', async () => {
    await page.key('Space', ' ', { up: false });
    await page.waitFor('mutter.audio.isTransmitting');
    await moveTo(button.x, button.y);
    await moveTo(700, 300);
    await sleep(600);
    assert.equal(await page.eval('mutter.audio.isTransmitting'), true);
  });

  await t.test('letting go stops the voice at once', async () => {
    await page.key('Space', ' ', { down: false });
    await page.eval('window.packets = 0');
    await sleep(600);
    const packets = await page.eval('window.packets');
    assert.ok(packets < 10, `${packets * 20} ms of voice followed the release`);
    assert.equal(await page.eval('mutter.audio.isTransmitting'), false);
  });

  await t.test('the button works by itself', async () => {
    await moveTo(button.x, button.y);
    await press('mousePressed', button);
    await page.waitFor('mutter.audio.isTransmitting');
    await press('mouseReleased', button);
    await page.waitFor('!mutter.audio.isTransmitting');
  });
  assert.deepEqual(page.errors(), []);
});

test('releasing Command ends push to talk when the talk key release is missing', { timeout: 60_000 }, async (t) => {
  const environment = await startEnvironment();
  t.after(() => environment.close());
  const page = await openClient(environment, 'Speaker');
  await page.eval(`mutter.settings.transmitMode = 'ptt'; document.activeElement.blur()`);
  await page.key('Space', ' ', { up: false });
  await page.waitFor('mutter.audio.pttPressed && mutter.audio.isTransmitting');
  await page.key('MetaLeft', 'Meta');
  assert.equal(await page.eval('mutter.audio.pttPressed'), false);
  await page.waitFor('!mutter.audio.isTransmitting');
  const pointer = type => page.eval(`document.getElementById('pttBtn').dispatchEvent(new PointerEvent('${type}'))`);
  await pointer('pointerdown');
  await page.waitFor('mutter.audio.isTransmitting');
  await page.key('MetaLeft', 'Meta');
  assert.equal(await page.eval('mutter.audio.pttPressed && mutter.audio.isTransmitting'), true);
  await pointer('pointerup');
  await page.waitFor('!mutter.audio.pttPressed && !mutter.audio.isTransmitting');
  assert.deepEqual(page.errors(), []);
});

test('the last packet carries silence after mute, deafen or talk key release and sound after voice activity', { timeout: 60_000 }, async (t) => {
  const environment = await startEnvironment();
  t.after(() => environment.close());
  const page = await openClient(environment, 'Speaker', {
    initScript: `
      window.AudioEncoder = class extends AudioEncoder {
        constructor(init) {
          super(init);
          this.output = init.output;
        }
        encode(frame) {
          const samples = new Float32Array(frame.numberOfFrames);
          frame.copyTo(samples, { planeIndex: 0 });
          this.output(new EncodedAudioChunk({ type: 'key', timestamp: frame.timestamp, data: samples }));
        }
      };
    `,
    beforeConnect: page => page.eval(`{
      mutter.settings.noiseSuppression = 'off';
      mutter.settings.autoSensitivity = false;
      mutter.client.sendAudio = (bytes, frames, end) => {
        const samples = new Float32Array(bytes.buffer);
        window.lastPacket = { end, silent: samples.every(sample => sample === 0), length: samples.length };
      };
    }`),
  });
  for (const [mode, stop, silent] of [
    ['continuous', 'mutter.audio.setMuted(true)', true],
    ['continuous', 'mutter.audio.setDeafened(true)', true],
    ['ptt', 'mutter.audio.setPTT(false)', true],
    ['vad', 'mutter.settings.vadThresholdDb = 0', false],
  ]) {
    await page.eval(`mutter.settings.transmitMode = '${mode}'; mutter.audio.setMuted(false); mutter.audio.setPTT(${mode === 'ptt'})`);
    await page.waitFor('window.lastPacket && !lastPacket.end && !lastPacket.silent');
    await page.eval(stop);
    await page.waitFor('lastPacket.end');
    assert.deepEqual(await page.eval('lastPacket'), { end: true, silent, length: 960 }, stop);
  }
  assert.deepEqual(page.errors(), []);
});

test('opening excludes closed samples and explicit stops send silence before the next microphone frame', { timeout: 60_000 }, async (t) => {
  const environment = await startEnvironment();
  t.after(() => environment.close());
  const page = await openClient(environment, 'Speaker', {
    beforeConnect: page => page.eval(`(async () => {
      mutter.settings.transmitMode = 'ptt';
      mutter.settings.noiseSuppression = 'off';
      ${CONTROLLED_FRAMER}
      window.packets = [];
      window.peaks = [];
      const decoder = new AudioDecoder({
        output(audio) {
          const samples = new Float32Array(audio.numberOfFrames);
          audio.copyTo(samples, { planeIndex: 0, format: 'f32-planar' });
          audio.close();
          peaks.push(Math.max(...samples.map(Math.abs)));
        },
        error(error) { throw error; },
      });
      decoder.configure({ codec: 'opus', sampleRate: 48000, numberOfChannels: 1 });
      mutter.client.sendAudio = (bytes, frames, end) => {
        decoder.decode(new EncodedAudioChunk({ type: 'key', timestamp: packets.length * 20000, data: bytes }));
        packets.push(end);
      };
    })()`),
  });
  await page.waitFor('!!window.feed && mutter.audio.running');
  for (const [open, close] of [
    ['audio.setPTT(true)', 'audio.setMuted(true)'],
    ['audio.setMuted(false)', 'audio.setDeafened(true)'],
    ['audio.setMuted(false)', 'audio.setPTT(false)'],
  ]) {
    const beforeSound = await page.eval(`(() => {
      const { audio } = mutter;
      const marker = Float32Array.from({ length: 1600 }, (_, i) => 0.75 * Math.sin(i / 6));
      const before = encoded.length;
      feed(marker);
      ${open};
      feed(new Float32Array(320));
      deliver();
      ${close};
      deliver();
      const count = encoded.length - before;
      feed(marker.subarray(0, 960));
      deliver();
      return count;
    })()`);
    assert.equal(beforeSound, 2, close);
    await page.waitFor('peaks.length === encoded.length', { label: 'decoded both outgoing packets' });
    assert.deepEqual(await page.eval('packets.slice(-2)'), [false, true], close);
    const peaks = await page.eval('window.peaks.slice(-2)');
    assert.ok(peaks.every(peak => peak < 0.01), `${open} / ${close} leaked the marker: ${peaks}`);
  }
  for (const [full, crossing] of [[2, false], [0, false], [0, true]]) {
    const frames = await page.eval(`(() => {
      const before = encoded.length;
      mutter.audio.setPTT(true);
      feed(new Float32Array(${full} * 960).fill(0.125));
      deliver();
      feed(new Float32Array(896).fill(0.25));
      if (${crossing}) window.beforeFinish = () => feed(new Float32Array(128).fill(-0.5));
      mutter.audio.setPTT(false);
      feed(new Float32Array(960).fill(-0.5));
      deliver();
      return encoded.slice(before).map(frame => [frame[0], frame[895], frame[896], Math.min(...frame)]);
    })()`);
    assert.deepEqual(frames, [
      ...Array(full).fill([0.125, 0.125, 0.125, 0.125]),
      [0.25, 0.25, 0, 0], [0, 0, 0, 0],
    ]);
  }
  await page.waitFor('peaks.length === encoded.length');
  assert.deepEqual(await page.eval('packets.slice(-8)'), [false, false, false, true, false, true, false, true]);
  assert.deepEqual(page.errors(), []);
});

test('voice activity sends both confirming frames and discards isolated or muted attempts', { timeout: 60_000 }, async t => {
  const environment = await startEnvironment();
  t.after(() => environment.close());
  const page = await openClient(environment, 'Speaker', {
    beforeConnect: page => page.eval(`(async () => {
      ${CONTROLLED_FRAMER}
      Object.assign(mutter.settings, { transmitMode: 'vad', noiseSuppression: 'off', autoSensitivity: false });
    })()`),
  });
  await page.waitFor('!!window.feed && mutter.audio.running');
  assert.deepEqual(await page.eval(`(() => {
    const say = value => { feed(new Float32Array(960).fill(value)); deliver(); };
    say(0.5);
    say(0);
    say(0.75);
    mutter.audio.setMuted(true);
    mutter.audio.setMuted(false);
    say(0.125);
    const before = encoded.length;
    say(0.25);
    return [before, ...encoded.map(frame => frame[0])];
  })()`), [0, 0.125, 0.25]);
  assert.deepEqual(page.errors(), []);
});

test('talking again before the last packet is out still counts as talking', { timeout: 60_000 }, async (t) => {
  const environment = await startEnvironment();
  t.after(() => environment.close());
  const page = await openClient(environment, 'Alpha');
  await page.waitFor('mutter.audio.isTransmitting');
  for (const pause of [0, 20, 25, 30]) {
    await page.eval(`(async () => {
      mutter.audio.setMuted(true);
      if (${pause}) await new Promise((resolve) => setTimeout(resolve, ${pause}));
      mutter.audio.setMuted(false);
      await new Promise((resolve) => setTimeout(resolve, 400));
    })()`);
    assert.equal(await page.eval('mutter.audio.isTransmitting'), true, `unmuted after ${pause} ms`);
  }
  assert.deepEqual(page.errors(), []);
});

test('a press on a button counts even when its icon or label is redrawn meanwhile', { timeout: 60_000 }, async (t) => {
  const environment = await startEnvironment();
  t.after(() => environment.close());
  const page = await openClient(environment, 'Alpha');
  const pressDuringRedraw = async (selector) => {
    const at = await page.eval(`(() => { const box = document.querySelector('${selector}').getBoundingClientRect(); return { x: box.x + box.width / 2, y: box.y + box.height / 2 }; })()`);
    const mouse = (type) => page.send('Input.dispatchMouseEvent', { type, ...at, button: 'left', clickCount: 1 });
    await mouse('mousePressed');
    await page.eval(`mutter.audio.dispatchEvent(new CustomEvent('transmit'))`);
    await mouse('mouseReleased');
  };
  await pressDuringRedraw('#muteBtn svg');
  await page.waitFor('mutter.audio.muted', { label: 'muted' });
  await page.eval('mutter.audio.setMuted(false)');
  await page.waitFor(`!!document.querySelector('#talkers .names')`, { label: 'someone is talking' });
  await pressDuringRedraw('#talkers .names');
  await page.waitFor(`document.body.dataset.tab === 'voice'`, { label: 'the voice view' });
  assert.deepEqual(page.errors(), []);
});

test('the voice view mutes and unmutes someone for you', { timeout: 60_000 }, async (t) => {
  const environment = await startEnvironment();
  t.after(() => environment.close());
  const page = await openClient(environment, 'Alpha');
  const bravo = await openClient(environment, 'Bravo');
  await page.waitFor(`mutter.client.users.size === 2`);
  await page.click('#voiceBtn');
  assert.deepEqual(await page.eval(`[...document.querySelectorAll('.room-name .text')].map((name) => name.textContent)`), ['Alpha (you)', 'Bravo']);
  // Any change of state replaces the user record the tile was made from.
  await bravo.click('#muteBtn');
  await page.waitFor(`${findUser('Bravo')}.selfMute`);
  for (const [action, muted] of [['Mute for me', true], ['Unmute for me', false]]) {
    await page.click('.room-profile[aria-label="Bravo"]');
    await page.waitFor(`[...document.querySelectorAll('#popover button')].some((item) => item.textContent === '${action}')`, { label: action });
    await page.eval(`[...document.querySelectorAll('#popover button')].find((item) => item.textContent === '${action}').click()`);
    assert.equal(await page.eval(`${findUser('Bravo')}.localMute`), muted);
  }
  assert.deepEqual(page.errors(), []);
});

test('the profile of someone who leaves closes', { timeout: 60_000 }, async (t) => {
  const environment = await startEnvironment();
  t.after(() => environment.close());
  const page = await openClient(environment, 'Alpha');
  const bravo = await openClient(environment, 'Bravo');
  await page.waitFor(`${findUser('Bravo')} && document.querySelectorAll('.member').length === 2`);
  await page.eval(`[...document.querySelectorAll('.member')].find((member) => member.textContent.includes('Bravo')).click()`);
  const isOpen = `!!document.querySelector('#popover.profile:not([inert])')`;
  await page.waitFor(isOpen, { label: 'Bravo’s profile' });
  await bravo.click('#muteBtn');
  await page.waitFor(`${findUser('Bravo')}.selfMute`);
  assert.equal(await page.eval(isOpen), true, 'a change of state leaves it open');
  await bravo.eval('mutter.client.disconnect()');
  await page.waitFor(`mutter.client.users.size === 1 && !(${isOpen})`, { timeout: 5000, label: 'the profile to close' });
  assert.deepEqual(page.errors(), []);
});

test('volume and mute for one person change what you hear of them', { timeout: 60_000 }, async (t) => {
  const environment = await startEnvironment();
  t.after(() => environment.close());
  const page = await openClient(environment, 'Alpha');
  const bravo = await openClient(environment, 'Bravo', { beforeConnect: (client) => client.eval('mutter.audio.muted = true') });
  await page.waitFor(`${findUser('Bravo')}?.selfMute`);
  const set = (method, value) => page.eval(`mutter.audio.${method}(${findUser('Bravo')}.session, ${value})`);
  const heard = (from, to, label) => page.waitFor(
    `mutter.audio.captureOutput(100).then((samples) => { const peak = Math.max(...samples.map(Math.abs)); return peak >= ${from} && peak <= ${to}; })`,
    { label }
  );
  await set('setUserVolume', 0.25);
  await bravo.eval('mutter.audio.setMuted(false)');
  await heard(0.03, 0.08, 'a quarter of the 0.2 tone, set before Bravo spoke');
  await set('setUserVolume', 1);
  await heard(0.15, 0.3, 'the whole tone');
  await set('setUserLocalMute', true);
  await heard(0, 0, 'silence');
  await set('setUserLocalMute', false);
  await heard(0.15, 0.3, 'the whole tone again');
  assert.deepEqual(page.errors(), []);
});

test('a file dropped anywhere stays in Mutter, and an image dropped on the chat or composer is sent', { timeout: 60_000 }, async (t) => {
  const environment = await startEnvironment();
  t.after(() => environment.close());
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mutter-drop-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const image = path.join(directory, 'dot.png');
  const text = path.join(directory, 'notes.txt');
  fs.writeFileSync(text, 'notes');
  const page = await openClient(environment, 'Alpha');
  const pixels = await page.eval(`(async () => {
    const canvas = new OffscreenCanvas(8, 8);
    canvas.getContext('2d').fillRect(0, 0, 8, 8);
    return [...new Uint8Array(await (await canvas.convertToBlob()).arrayBuffer())];
  })()`);
  fs.writeFileSync(image, Buffer.from(pixels));
  const drop = async (selector, file) => {
    const at = await page.eval(`(() => { const box = document.querySelector('${selector}').getBoundingClientRect(); return { x: box.x + box.width / 2, y: box.y + box.height / 2 }; })()`);
    for (const type of ['dragEnter', 'dragOver', 'drop']) {
      await page.send('Input.dispatchDragEvent', { type, ...at, data: { items: [], files: [file], dragOperationsMask: 1 } });
    }
  };
  const images = `document.querySelectorAll('#messages .content img').length`;
  await drop('#messages', image);
  await page.waitFor(`${images} === 1`);
  await drop('#chatInput', image);
  await page.waitFor(`${images} === 2`);
  await drop('#messages', text);
  await page.waitFor(`${LAST_TOAST}?.includes('Only images can be sent')`);
  await drop('#sidebar', image);
  await sleep(500);
  assert.equal(await page.eval(images), 2);
  const { targetInfos } = await environment.browser.devtools.send('Target.getTargets');
  assert.deepEqual(targetInfos.filter((target) => target.url.startsWith('file:')), [], 'no dropped file was opened');
  assert.deepEqual(page.errors(), []);
});

test('an image still being converted cannot cross servers with identical Root channels', { timeout: 60_000 }, async (t) => {
  const environment = await startEnvironment();
  t.after(() => environment.close());
  const second = await startFakeServer({ port: 0, quiet: true });
  t.after(() => second.close());
  const page = await openClient(environment, 'Alpha');
  await page.eval(`{
    const canvas = new OffscreenCanvas(4, 4);
    canvas.getContext('2d').fillRect(0, 0, 4, 4);
    const bitmap = createImageBitmap(canvas);
    window.createImageBitmap = () => new Promise(resolve => { window.finishImage = () => resolve(bitmap); });
    const dataTransfer = new DataTransfer();
    dataTransfer.items.add(new File(['photo'], 'photo.png', {type: 'image/png'}));
    document.querySelector('#chatInput').dispatchEvent(new DragEvent('drop', {dataTransfer, bubbles: true}));
  }`);
  await page.waitFor('!!window.finishImage');
  await page.click('#railAdd');
  await fillConnectForm(page, { server: second }, 'Alpha');
  await page.click('#connectBtn');
  await trustIfAsked(page, { server: second });
  await page.waitFor("mutter.client.isConnected && document.getElementById('connect').hidden");
  await page.eval('window.finishImage()');
  await page.waitFor(`${LAST_TOAST}?.includes('Photo not sent')`);
  assert.equal(await page.eval('mutter.client.messages.some(message => message.own)'), false);
});

test('another server can be added and joined without leaving the first', { timeout: 60_000 }, async (t) => {
  const environment = await startEnvironment();
  t.after(() => environment.close());
  const second = await startFakeServer({ port: 0, quiet: true });
  t.after(() => second.close());
  const page = await openClient(environment, 'Alpha');
  await page.send('Page.bringToFront');
  const connectOpen = `!document.getElementById('connect').hidden`;

  await page.click('#railAdd');
  assert.deepEqual(await page.eval(`(({ textContent, disabled }) => ({ textContent, disabled }))(document.getElementById('connectBtn'))`), { textContent: 'Connect', disabled: false });
  const visited = new Set();
  for (let step = 0; step < 15; step++) {
    await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
    visited.add(await page.eval(`document.activeElement === document.body || !!document.activeElement.closest('#connect')`));
  }
  assert.deepEqual([...visited], [true], 'Tab stays in the form while it covers everything else');
  await page.key('Escape', 'Escape');
  assert.equal(await page.eval(connectOpen), false);
  assert.equal(await page.eval('document.activeElement.id'), 'railAdd');

  await page.click('#railAdd');
  await fillConnectForm(page, { server: second }, 'Alpha');
  await page.click('#connectBtn');
  await trustIfAsked(page, { server: second });
  await page.waitFor(`mutter.client.state === 'connected' && ${connectOpen} === false`, { label: 'joined the second server' });
  assert.equal(second.users.size, 1);
  while (environment.server.users.size) await sleep(50);
  assert.equal(await page.eval(`document.getElementById('app').inert`), false);
  assert.deepEqual(page.errors(), []);
});

test('switching servers keeps a private draft with its recipient', { timeout: 60_000 }, async (t) => {
  const environment = await startEnvironment();
  t.after(() => environment.close());
  const second = await startFakeServer({ port: 0, quiet: true });
  t.after(() => second.close());
  const page = await openClient(environment, 'Alpha');
  const peer = await openClient(environment, 'Bravo');
  await page.waitFor("mutter.client.users.size === 2");
  await page.eval(`[...document.querySelectorAll('.member')].find(row => row.textContent.includes('Bravo')).click()`);
  await page.eval(`[...document.querySelectorAll('#popover button')].find(button => button.textContent.includes('Message')).click()`);
  await page.type('#chatInput', 'private draft');
  await peer.close();
  await page.waitFor('mutter.client.users.size === 1');

  await page.click('#railAdd');
  await fillConnectForm(page, { server: second }, 'Alpha');
  await page.click('#connectBtn');
  await trustIfAsked(page, { server: second });
  await page.waitFor("mutter.client.state === 'connected' && document.getElementById('connect').hidden");
  assert.equal(await page.eval("document.getElementById('chatInput').value"), '');
  // The other tab can have saved a different username for this endpoint.
  await page.click('#railAdd');
  await fillConnectForm(page, environment, 'Alpha');
  await page.click('#connectBtn');
  await trustIfAsked(page, environment);
  await page.waitFor("document.getElementById('chatInput').value === 'private draft'");
  await page.waitFor("document.getElementById('chatInput').placeholder === 'Bravo is no longer connected'");
  await page.click('#sendBtn');
  assert.equal(await page.eval("document.getElementById('chatInput').value"), 'private draft');
});

test('the server view stays where it was read while the server is busy', { timeout: 60_000 }, async (t) => {
  const environment = await startEnvironment();
  t.after(() => environment.close());
  const page = await openClient(environment, 'Alpha');
  await page.eval(`mutter.client.serverInfo.welcomeText = 'Hello <img src="http://127.0.0.1:1/banner.png">'`);
  await page.eval(`for (let line = 0; line < 60; line++) mutter.client.diag('test', 'line ' + line)`);
  await page.click('#serverBtn');
  const log = `document.querySelector('#serverPane .diag')`;
  const fromEnd = `${log}.scrollHeight - ${log}.scrollTop - ${log}.clientHeight`;
  assert.ok((await page.eval(fromEnd)) < 2, 'opens at the newest line');
  await page.eval(`mutter.client.diag('test', 'one more')`);
  assert.ok((await page.eval(fromEnd)) < 2, 'follows new lines');

  await page.click('#serverPane .image-load');
  await page.eval(`${log}.scrollTop = 20`);
  await page.eval(`mutter.client.diag('test', 'and another')`);
  await page.waitFor(`${log}.textContent.includes('and another')`);
  assert.equal(await page.eval(`${log}.scrollTop`), 20, 'reading further up is left alone');
  assert.equal(await page.eval(`document.querySelectorAll('#serverPane .welcome img').length`), 1, 'the loaded image stays');
  assert.match(await page.eval(`document.getElementById('serverPane').textContent`), /People1 of 100/);

  await page.eval(`getSelection().selectAllChildren([...document.querySelectorAll('#serverPane dt')].find((key) => key.textContent === 'Server').nextElementSibling)`);
  const selected = await page.eval('String(getSelection())');
  await page.eval(`mutter.client.dispatchEvent(new CustomEvent('stats'))`);
  assert.equal(await page.eval('String(getSelection())'), selected, 'text selected to copy stays selected through a ping');
  assert.ok(selected);
});

test('an image in the chat opens and closes with the keyboard', { timeout: 60_000 }, async (t) => {
  const environment = await startEnvironment();
  t.after(() => environment.close());
  const page = await openClient(environment, 'Alpha');
  await page.send('Page.bringToFront');
  await page.eval(`(() => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 200;
    mutter.client.sendText('<img src="' + canvas.toDataURL('image/png') + '">');
  })()`);
  const image = `document.querySelector('#messages .content img')`;
  await page.waitFor(`${image}?.complete`);
  await page.eval(`document.getElementById('membersBtn').focus()`);
  const press = async (key, windowsVirtualKeyCode) => {
    await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key, code: key, windowsVirtualKeyCode });
    await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code: key, windowsVirtualKeyCode });
  };
  for (let step = 0; step < 20 && !(await page.eval(`document.activeElement === ${image}`)); step++) await press('Tab', 9);
  assert.equal(await page.eval(`document.activeElement === ${image}`), true, 'Tab reaches the image');
  const viewerOpen = `!document.getElementById('viewer').hidden`;
  await press('Enter', 13);
  assert.equal(await page.eval(viewerOpen), true);
  assert.equal(await page.eval(`document.querySelector('#viewer img').src === ${image}.src`), true);
  await press('Escape', 27);
  assert.equal(await page.eval(viewerOpen), false);
  assert.equal(await page.eval(`document.activeElement === ${image}`), true, 'the place in the chat is kept');
  assert.deepEqual(page.errors(), []);
});

test('what is written goes only where it should', { timeout: 60_000 }, async (t) => {
  const environment = await startEnvironment();
  t.after(() => environment.close());
  const alpha = await openClient(environment, 'Alpha');
  const bravo = await openClient(environment, 'Bravo');
  const carol = await openClient(environment, 'Carol');
  await bravo.waitFor('mutter.client.users.size === 3');
  const pasteWithPicture = (types) => alpha.eval(`(() => {
    const clipboardData = new DataTransfer();
    for (const [type, text] of ${JSON.stringify(types)}) clipboardData.setData(type, text);
    clipboardData.items.add(new File(['x'], 'image.png', { type: 'image/png' }));
    const event = new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true });
    return document.getElementById('chatInput').dispatchEvent(event);
  })()`);

  await t.test('a quoted private message is answered in private', async () => {
    await bravo.eval(`mutter.client.sendText('only for you', { sessions: [${findUser('Alpha')}.session], name: 'Alpha' })`);
    await alpha.waitFor(`!!document.querySelector('.row .tag.dm')`);
    await alpha.click('.row:has(.tag.dm) .tools [data-tip="Quote"]');
    assert.deepEqual(await alpha.eval(`[document.getElementById('scopePill').hidden, document.getElementById('scopeName').textContent]`), [false, 'Bravo']);
    await alpha.eval(`document.getElementById('chatInput').value += 'my answer'`);
    await alpha.click('#sendBtn');
    await bravo.waitFor(`[...document.querySelectorAll('.row .content')].some((content) => content.textContent.includes('my answer'))`);
    await sleep(300);
    assert.equal(await carol.eval(`mutter.client.messages.filter((message) => /only for you|my answer/.test(message.html)).length`), 0);
  });

  await t.test('cells copied with a picture of themselves are pasted as text', async () => {
    assert.equal(await pasteWithPicture([['text/plain', 'Total'], ['text/html', '<td>Total</td>']]), true, 'the browser pastes the text');
    assert.equal(await pasteWithPicture([['text/html', '<img src="x">']]), false, 'a copied picture is sent');
  });

  await t.test('no image is sent to a server that would drop it without a word', async () => {
    await alpha.eval(`mutter.client.serverInfo.allowHtml = false`);
    await pasteWithPicture([]);
    await alpha.waitFor(`${LAST_TOAST} === 'This server does not allow images.'`);
  });
});

test('a mouse button for push to talk does not go back a page, and a held key types nothing', { timeout: 60_000 }, async (t) => {
  const environment = await startEnvironment();
  t.after(() => environment.close());
  const page = await openClient(environment, 'Alpha');
  await page.eval(`mutter.settings.transmitMode = 'ptt'`);
  const space = { key: ' ', code: 'Space', windowsVirtualKeyCode: 32, text: ' ' };
  await page.eval(`document.activeElement.blur()`);
  await page.send('Input.dispatchKeyEvent', { type: 'keyDown', ...space });
  await page.eval(`document.getElementById('chatInput').focus()`);
  for (let i = 0; i < 5; i++) await page.send('Input.dispatchKeyEvent', { type: 'keyDown', autoRepeat: true, ...space });
  assert.deepEqual(await page.eval(`[mutter.audio.pttPressed, document.getElementById('chatInput').value]`), [true, '']);
  await page.send('Input.dispatchKeyEvent', { type: 'keyUp', ...space });
  assert.equal(await page.eval(`mutter.audio.pttPressed`), false);
  await page.eval(`mutter.settings.pttKey = 'Mouse3'`);
  const release = `document.body.dispatchEvent(new MouseEvent('mouseup', { button: 3, bubbles: true, cancelable: true }))`;
  assert.equal(await page.eval(release), false);
  assert.deepEqual(page.errors(), []);
});

test('a number that passes to someone else brings nothing of the person before', { timeout: 60_000 }, async (t) => {
  const environment = await startEnvironment();
  t.after(() => environment.close());
  const { server } = environment;
  const alpha = await openClient(environment, 'Alpha');
  await openClient(environment, 'Bravo');
  await alpha.waitFor('mutter.client.users.size === 2');
  await alpha.click('#voiceBtn');
  const faces = `[...document.querySelectorAll('.room-tile .avatar')].map((avatar) => avatar.textContent)`;
  await alpha.waitFor(`${faces}.join() === 'A,B'`);
  const { session } = server.userNamed('Bravo');
  const change = (write) => server.broadcast(frame(MessageType.userState, write(new Writer().uint(1, session)).finish()));
  change((writer) => writer.uint(4, 7));
  await alpha.waitFor(`${findUser('Bravo')}.userId === 7`);
  change((writer) => writer.uint(4, 0xffffffff));
  await alpha.waitFor(`${findUser('Bravo')}.userId === undefined`, { label: 'someone unregistered is not registered' });
  change((writer) => writer.string(3, 'Zoe'));
  await alpha.waitFor(`${faces}.join() === 'A,Z'`);
  assert.deepEqual(alpha.errors(), []);
});

test('channel capacity counts only direct occupants', { timeout: 30_000 }, async (t) => {
  const environment = await startEnvironment();
  t.after(() => environment.close());
  const page = await openClient(environment, 'Alpha');
  const peer = await openClient(environment, 'Bravo');
  await peer.eval('mutter.client.joinChannel(1)');
  environment.server.broadcast(frame(MessageType.channelState, new Writer().uint(1, 0).uint(11, 1).finish()));
  await page.waitFor("document.querySelector('#tree .ch.current .count')?.textContent === '1/1 · 2 total'");
});

test('a chosen channel is shown by the name it has now', { timeout: 60_000 }, async (t) => {
  const environment = await startEnvironment();
  t.after(() => environment.close());
  const page = await openClient(environment, 'Alpha');
  const { channelId } = await page.eval(`mutter.client.myChannel`);
  await page.click('#titleBtn');
  await page.eval(`[...document.querySelectorAll('button')].find((button) => button.textContent.trim() === 'Message here and below').click()`);
  const rename = (name) => frame(MessageType.channelState, new Writer().uint(1, channelId).string(3, name).finish());
  environment.server.broadcast(rename('Party games'));
  const shown = `[document.getElementById('scopeName').textContent, document.getElementById('chatInput').placeholder].join(' | ')`;
  await page.waitFor(`${shown} === 'Party games + | Message #Party games +'`);
  assert.deepEqual(page.errors(), []);
});

test('two open tabs keep what the other one saved', { timeout: 60_000 }, async (t) => {
  const environment = await startEnvironment();
  t.after(() => environment.close());
  const one = await openClient(environment, 'Alpha');
  const two = await openClient(environment, 'Bravo');
  const store = (page, script) => page.eval(`import('/app/store.js').then(async (store) => { ${script} })`);
  await store(two, `store.rememberServer({ host: 'other.example', port: 64738, username: 'Bravo' }); store.settings.pttKey = 'F13'; store.saveSettings();`);
  // Chrome passes what one tab saved to the other's process a moment later.
  await one.waitFor(`localStorage.getItem('mutter.servers')?.includes('other.example') && localStorage.getItem('mutter.settings')?.includes('F13')`);
  await store(one, `store.rememberServer({ host: 'third.example', port: 64738, username: 'Alpha' }); store.settings.textSize = 17; store.saveSettings();`);
  const saved = await one.eval(`['mutter.servers', 'mutter.settings'].map((key) => JSON.parse(localStorage.getItem(key)))`);
  assert.deepEqual(saved[0].map(({ host }) => host), ['third.example', 'other.example', '127.0.0.1']);
  assert.deepEqual([saved[1].pttKey, saved[1].textSize], ['F13', 17]);
});

test('busy rooms keep tiles, channel counts and chat controls in their own space', { timeout: 60_000 }, async t => {
  const environment = await startEnvironment();
  t.after(() => environment.close());
  const page = await openClient(environment, 'Jamie');
  await page.eval(`{
    const { client } = mutter;
    client.myChannel.name = 'Planning'.repeat(12);
    for (let session = 100; session < 111; session++) {
      client.users.set(session, { session, name: 'Guest ' + session, channelId: client.myChannel.channelId });
    }
    client.dispatchEvent(new Event('users'));
    document.querySelector('#membersBtn').click();
  }`);
  await page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  for (const width of [1180, 900, 390, 320]) {
    await page.send('Emulation.setDeviceMetricsOverride', { width, height: 640, deviceScaleFactor: 1, mobile: false });
    await page.eval("mutter.showTab('chat')");
    await page.waitFor(`document.body.dataset.layout === '${width >= 880 ? 'desktop' : 'phone'}'`);
    await page.waitFor("!document.querySelector('#voiceStrip').getAnimations().length");
    const fits = await page.eval(`(() => {
      const list = document.querySelector('#memberList');
      const input = document.querySelector('#chatInput');
      const strip = document.querySelector('#voiceStrip').getBoundingClientRect();
      const messages = document.querySelector('#messages').getBoundingClientRect();
      return {
        members: innerWidth < 880 || (list.clientWidth > 0 && list.scrollWidth === list.clientWidth),
        placeholder: input.clientHeight > 0 && input.scrollHeight === input.clientHeight,
        voice: innerWidth >= 880 || (strip.height > 0 && strip.bottom <= messages.top),
      };
    })()`);
    assert.deepEqual(fits, { members: true, placeholder: true, voice: true }, 'chat at ' + width);
    await page.eval("mutter.showTab('voice')");
    await page.waitFor("!document.querySelector('.room-grid').getAnimations({ subtree: true }).length");
    const layout = await page.eval(`(() => {
      const grid = document.querySelector('.room-grid');
      const tiles = [...grid.querySelectorAll('.room-tile')].map(tile => tile.getBoundingClientRect());
      const overlaps = tiles.some((a, i) => tiles.slice(i + 1).some(b =>
        a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom));
      return [tiles.length, overlaps, tiles[0].top >= grid.getBoundingClientRect().top,
        tiles.at(-1).bottom <= grid.getBoundingClientRect().top + grid.scrollHeight + 1];
    })()`);
    assert.deepEqual(layout, [12, false, true, true], 'every tile reachable at ' + width);
  }
  // A phone on its side: a long draft scrolls inside the box, and Send stays in reach.
  await page.send('Emulation.setDeviceMetricsOverride', { width: 640, height: 300, deviceScaleFactor: 1, mobile: true });
  await page.eval("mutter.showTab('chat')");
  await page.waitFor("document.body.dataset.layout === 'phone'");
  const reachable = await page.eval(`(() => {
    const input = document.querySelector('#chatInput');
    input.value = Array(10).fill('line').join('\\n');
    input.dispatchEvent(new Event('input', { bubbles: true }));
    const composer = document.querySelector('.composer').getBoundingClientRect();
    return [composer.bottom <= innerHeight, input.scrollHeight > input.clientHeight, input.clientHeight >= 40];
  })()`);
  assert.deepEqual(reachable, [true, true, true], 'a long draft on a phone on its side');
  assert.deepEqual(page.errors(), []);
});

test('speaking and unread badges update without rebuilding the room or the rosters', { timeout: 60_000 }, async t => {
  const environment = await startEnvironment();
  t.after(() => environment.close());
  const page = await openClient(environment, 'Jamie');
  const result = await page.eval(`(async () => {
    const { client, showTab } = mutter;
    const user = { session: 100, name: 'Robin', channelId: client.myChannel.channelId };
    client.myChannel.maxUsers = 20;
    client.users.set(user.session, user);
    let scans = 0;
    const roster = client.roster.bind(client);
    client.roster = () => { scans++; return roster(); };
    client.dispatchEvent(new Event('users'));
    await Promise.resolve();
    const initialScans = scans;
    showTab('voice');
    const badge = document.querySelector('.ch.current .count');
    let mutations = 0;
    const observer = new MutationObserver(records => { mutations += records.length; });
    observer.observe(document.querySelector('.room-tile.me'), { childList: true, subtree: true, attributes: true });
    user.talking = true;
    client.dispatchEvent(new CustomEvent('talking', { detail: user }));
    const speaking = document.querySelector('.room-tile.speaking:not(.me) .text')?.textContent;
    const status = document.querySelector('.member[data-session="100"] .status')?.textContent;
    for (let i = 0; i < 101; i++) {
      const detail = { id: String(i), date: new Date(), senderSession: 100, senderName: 'Robin', html: 'Hello' };
      client.dispatchEvent(new CustomEvent('text', { detail }));
    }
    await Promise.resolve();
    const unread = badge.textContent;
    mutations += observer.takeRecords().length;
    observer.disconnect();
    showTab('chat');
    await Promise.resolve();
    return { initialScans, scans, speaking, status, unread, occupancy: badge.textContent, mutations };
  })()`);
  assert.deepEqual(result, { initialScans: 1, scans: 1, speaking: 'Robin', status: 'Speaking', unread: '99+', occupancy: '2/20', mutations: 0 });
  assert.deepEqual(page.errors(), []);
});
