import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { test } from 'node:test';
import { launch, startBridge, terminate, exitOf, DevToolsConnection, Page } from '../../web/test/browser.mjs';
import { startFakeServer } from '../../web/test/fake-server.mjs';
import { openClient, sleep } from '../../web/test/harness.mjs';

const electron = createRequire(import.meta.url)('electron');
const desktop = fileURLToPath(new URL('../', import.meta.url));
const macSystemPicker = process.platform === 'darwin' && Number(os.release().split('.')[0]) >= 24;
const waylandPicker = process.platform === 'linux' && process.env.MUTTER_TEST_OZONE === 'wayland';

async function within(label, milliseconds, work) {
  let timer;
  const deadline = new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} did not finish within ${milliseconds / 1000} s`)), milliseconds);
  });
  try {
    return await Promise.race([work(), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

const TEST_TIMEOUT_MS = macSystemPicker || waylandPicker ? 180_000 : 120_000;
const CLEANUP_RESERVE_MS = 20_000;
let phaseDeadline = Infinity;

function phase(label, milliseconds, work) {
  const allowed = Math.min(milliseconds, phaseDeadline - Date.now());
  console.log(`Phase: ${label}`);
  if (allowed <= 0) {
    return Promise.reject(new Error(`${label} could not start: the test's time budget is spent`));
  }
  return within(label, allowed, work);
}

function boundedCleanup(t, label, work, milliseconds = 10_000) {
  t.after(() => within(`cleanup: ${label}`, milliseconds, async () => work()).catch(error => {
    console.log(error.message);
    process.exitCode = 1;
  }));
}

async function unusedPort() {
  const socket = net.createServer();
  try {
    socket.listen(0, '127.0.0.1');
    await once(socket, 'listening');
    return socket.address().port;
  } finally {
    if (socket.listening) await new Promise(resolve => socket.close(resolve));
  }
}

// Use a private display on Linux, or select the test window on macOS. No capture API is mocked.
test('Electron desktop capture reaches an independent viewer, changes pixels, and stops cleanly', { timeout: TEST_TIMEOUT_MS }, async t => {
  phaseDeadline = Date.now() + TEST_TIMEOUT_MS - CLEANUP_RESERVE_MS;
  const server = await phase('start the fake Mumble server', 15_000, () => startFakeServer({ port: 0, quiet: true }));
  boundedCleanup(t, 'fake server', () => server.close());
  const bridge = await phase('start the bridge', 20_000, () => startBridge());
  boundedCleanup(t, 'bridge', () => bridge.close());
  const launching = launch({ fakeMedia: false });
  boundedCleanup(t, 'viewer browser', async () => (await launching.catch(() => null))?.close(), 60_000);
  const browser = await phase('launch the viewer browser', 55_000, () => launching);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mutter-desktop-share-'));
  let electronProcess = null;
  let electronExited = null;
  boundedCleanup(t, 'Electron and its data folder', async () => {
    try {
      if (electronProcess) await terminate(electronProcess, electronExited);
    } finally {
      await fs.promises.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  }, 20_000);
  const port = await phase('find a free port', 10_000, () => unusedPort());
  const env = { ...process.env, PORT: String(port), PORTABLE_EXECUTABLE_DIR: directory };
  delete env.ELECTRON_RUN_AS_NODE;
  const ozone = process.env.MUTTER_TEST_OZONE || 'x11';
  // PipeWire may supply GPU buffers; a software-only Electron renderer cannot
  // import their DMA-BUF modifiers. Keep the normal GPU path on Wayland.
  const child = spawn(electron, ['.', '--no-sandbox', ...(ozone === 'wayland' ? [] : ['--disable-gpu']),
    ...(process.platform === 'linux' ? [`--ozone-platform=${ozone}`] : []),
    '--password-store=basic',
    '--autoplay-policy=no-user-gesture-required', '--remote-debugging-port=0'], { cwd: desktop, env });
  const exited = exitOf(child);
  electronProcess = child;
  electronExited = exited;
  let diagnostics = '';
  let endpoint;
  child.once('error', error => { diagnostics += `\nElectron spawn failed: ${error.message}`; });
  let errorOutput = '';
  const record = bytes => {
    diagnostics = (diagnostics + bytes).slice(-8000);
    if (process.env.VERBOSE) process.stderr.write(bytes);
  };
  child.stdout.on('data', record);
  child.stderr.on('data', bytes => {
    record(bytes);
    errorOutput = (errorOutput + bytes).slice(-8000);
    endpoint ??= errorOutput.match(/DevTools listening on (ws:\/\/\S+)\r?\n/)?.[1];
  });
  console.log('Phase: start Electron');
  for (let attempt = 0; attempt < 150 && !endpoint && child.exitCode === null; attempt++) {
    await sleep(100);
  }
  assert.ok(endpoint, diagnostics);
  console.log('Electron started on the isolated display');
  const devtools = new DevToolsConnection(endpoint);
  boundedCleanup(t, 'Electron DevTools', () => devtools.socket.close());
  await phase('connect to Electron DevTools', 15_000, () => devtools.ready);
  async function findPage(suffix) {
    for (let attempt = 0; attempt < (ozone === 'wayland' ? 600 : 150); attempt++) {
      const { targetInfos } = await devtools.send('Target.getTargets');
      const target = targetInfos.find(info => info.type === 'page' && info.url === `http://localhost:${port}${suffix}`);
      if (target) {
        const { sessionId } = await devtools.send('Target.attachToTarget', { targetId: target.targetId, flatten: true });
        const page = new Page({ devtools, verbose: !!process.env.VERBOSE }, sessionId, target.targetId);
        await page.send('Page.enable');
        // Runtime.enable can execute Electron's preload bootstrap in the initial
        // empty document before startup data arrives (electron/electron#54149).
        // Target URLs may change before navigation commits; use the frame URL.
        let committed = false;
        for (let poll = 0; poll < 150; poll++) {
          const { frameTree } = await page.send('Page.getFrameTree');
          if (frameTree.frame.url === target.url) { committed = true; break; }
          await sleep(100);
        }
        assert.ok(committed, `Electron navigation did not commit: ${target.url}`);
        await page.send('Runtime.enable');
        return page;
      }
      await sleep(100);
    }
    throw new Error(`Missing Electron page ${suffix}\n${diagnostics}`);
  }
  const sharer = await phase('open the Electron main window', ozone === 'wayland' ? 70_000 : 30_000, () => findPage('/'));
  console.log('Electron main window ready');
  await phase('wait for the Electron app', 35_000, async () => {
    await sharer.waitFor('!!globalThis.mutter', { timeout: 30_000, label: 'Electron app initialized' }).catch(error => {
      throw new Error(`${error.message}\n${diagnostics}\n${JSON.stringify(sharer.logs)}`);
    });
    assert.equal(await sharer.eval('typeof mutterCredentials?.read'), 'function', 'credential preload loaded');
  });
  await phase('connect the Electron sharer', 30_000, async () => {
    await sharer.eval(`history.replaceState(null, '', '/?source=tone')`);
    await sharer.eval(`mutter.settings.stun = ''; mutter.settings.transmitMode = 'ptt'`);
    await sharer.type('#host', '127.0.0.1');
    await sharer.type('#port', String(server.port));
    await sharer.type('#username', 'ElectronSharer');
    await sharer.click('#connectBtn');
    await sharer.waitFor(`document.getElementById('certificateDialog').open`);
    assert.equal(await sharer.eval(`document.getElementById('certificateFingerprint').textContent.replaceAll(':', '')`), server.fingerprint);
    await sharer.click('#certificateTrustBtn');
    await sharer.waitFor(`mutter.client.state === 'connected'`);
  });
  const viewer = await phase('connect the independent viewer', 30_000, () => openClient({ server, bridge, browser }, 'IndependentViewer', {
    beforeConnect: page => page.eval(`mutter.settings.stun = ''; mutter.settings.shareAudio = false`),
  }));
  await phase('prepare the capture check', 15_000, async () => {
    await sharer.waitFor('mutter.client.users.size === 2');
    console.log('Both clients connected to the local Mumble test server');
    // Record capture rejection before the UI dismisses its temporary toast.
    await sharer.eval(`(() => {
      const start = mutter.share.start.bind(mutter.share);
      mutter.share.start = (...args) => start(...args).catch(error => {
        window.captureError = error.name + ': ' + error.message;
        throw error;
      });
    })()`);
  });
  if (!macSystemPicker && ozone !== 'wayland') await phase('cancel the capture picker', 30_000, async () => {
    await sharer.send('Runtime.evaluate', { expression: `document.getElementById('shareBtn').click()`, userGesture: true });
    const canceledPicker = await findPage('/app/picker.html');
    // Navigation can commit before the renderer's module attaches UI handlers.
    await canceledPicker.waitFor(`typeof document.getElementById('cancel')?.onclick === 'function'`);
    await canceledPicker.eval(`setTimeout(() => document.getElementById('cancel').click(), 50); true`);
    await sharer.waitFor('!!window.captureError', { label: 'canceled capture rejects instead of hanging' }).catch(async error => {
      throw new Error(`${error.message}\n${diagnostics}\n${JSON.stringify(sharer.logs)}`);
    });
    let closed = false;
    for (let poll = 0; poll < 100; poll++) {
      const { targetInfos } = await devtools.send('Target.getTargets');
      if (!targetInfos.some(target => target.targetId === canceledPicker.targetId)) { closed = true; break; }
      await sleep(100);
    }
    assert.ok(closed, 'the canceled picker must close before the next attempt');
    assert.equal(await sharer.eval('!!mutter.share.sharing'), false);
    assert.equal(await viewer.eval('mutter.share.available.size'), 0);
    await sharer.eval('delete window.captureError');
    console.log('Canceling the picker settled capture; a fresh attempt can start');
  });
  await phase('press Share screen', 10_000, () => sharer.send('Runtime.evaluate', { expression: `document.getElementById('shareBtn').click()`, userGesture: true }));
  if (macSystemPicker) {
    console.log('Select only the Mutter window in the macOS system sharing picker');
  } else if (ozone === 'wayland') {
    console.log('Select the isolated test monitor in the Wayland system sharing picker');
  } else await phase('choose a screen in the capture picker', 30_000, async () => {
    const picker = await findPage('/app/picker.html');
    console.log('Desktop capture picker opened');
    await picker.waitFor(`!!document.querySelector('.src[data-source^="screen:"]')`).catch(async error => {
      throw new Error(`${error.message}\n${diagnostics}\n${JSON.stringify(picker.errors())}\n${await picker.eval('document.body.innerText')}`);
    });
    await picker.click('.src[data-source^="screen:"]');
    // Return the CDP result before the selection closes the picker target.
    await picker.eval(`setTimeout(() => document.getElementById('share').click(), 50); true`);
  });
  await phase('start native capture', macSystemPicker || ozone === 'wayland' ? 125_000 : 15_000, () =>
    sharer.waitFor('!!mutter.share.sharing || !!window.captureError', { timeout: macSystemPicker || ozone === 'wayland' ? 120_000 : 10_000 }).catch(async error => {
      throw new Error(`${error.message}\n${diagnostics}\n${JSON.stringify(sharer.logs)}\n${JSON.stringify(await sharer.eval('mutter.client.log'))}`);
    }));
  const captureSettings = await phase('read the capture settings', 10_000, async () => {
    assert.equal(await sharer.eval('window.captureError'), undefined, diagnostics);
    console.log('Native desktop capture started');
    return sharer.eval('mutter.share.sharing.stream.getVideoTracks()[0].getSettings()');
  });
  console.log(`Capture settings: ${JSON.stringify(captureSettings)}`);
  if (!macSystemPicker) await phase('fill the screen with the test pattern', 15_000, async () => {
    await sharer.send('Runtime.evaluate', {
      expression: 'document.documentElement.requestFullscreen()', awaitPromise: true, userGesture: true,
    });
    await sharer.waitFor('!!document.fullscreenElement');
  });
  await phase('draw the red pattern', 10_000, () => sharer.eval(`(() => {
    const pattern = document.createElement('div');
    pattern.id = 'capturePattern';
    Object.assign(pattern.style, { position: 'fixed', inset: '0', zIndex: '2147483647', background: 'rgb(220, 20, 20)' });
    document.body.append(pattern);
  })()`));
  await phase('watch the desktop share', 40_000, async () => {
    await viewer.waitFor('mutter.share.available.size === 1');
    await viewer.click('.offer .watch');
    await viewer.waitFor(`mutter.share.watching?.state === 'connected'`, { timeout: 25_000 });
  });
  console.log('Independent viewer connected over WebRTC');
  const hasColor = channel => `(() => {
    const video = document.querySelector('#stage video.remote');
    if (!video?.videoWidth || video.getVideoPlaybackQuality().totalVideoFrames < 3) return false;
    const canvas = document.createElement('canvas'); canvas.width = 32; canvas.height = 20;
    const ctx = canvas.getContext('2d'); ctx.drawImage(video, 0, 0, 32, 20);
    const data = ctx.getImageData(0, 0, 32, 20).data;
    let count = 0;
    for (let i = 0; i < data.length; i += 4) {
      if (data[i + ${channel}] > 170 && data[i + ${channel === 0 ? 2 : 0}] < 65) count++;
    }
    return count > 32 * 20 * 0.5;
  })()`;
  await phase('decode the captured pixels', 40_000, async () => {
    await viewer.waitFor(hasColor(0), { timeout: 15_000, label: 'real desktop red pixels decoded' }).catch(async error => {
      throw new Error(`${error.message}; viewer: ${JSON.stringify(await viewer.eval(`(() => {
        const video = document.querySelector('#stage video.remote');
        return { width: video?.videoWidth, height: video?.videoHeight, frames: video?.getVideoPlaybackQuality().totalVideoFrames };
      })()`))}; capture: ${JSON.stringify(captureSettings)}`);
    });
    await sharer.eval(`document.getElementById('capturePattern').style.background = 'rgb(20, 20, 220)'`);
    await viewer.waitFor(hasColor(2), { timeout: 10_000, label: 'updated desktop blue pixels decoded' });
    await sharer.waitFor('mutter.share.viewerCount === 1');
  });
  const { settings, audioTracks } = await phase('read the final capture settings', 10_000, async () => ({
    settings: await sharer.eval('mutter.share.sharing.stream.getVideoTracks()[0].getSettings()'),
    audioTracks: await sharer.eval('mutter.share.sharing.stream.getAudioTracks().length'),
  }));
  t.diagnostic(`Desktop capture decoded by a separate Chromium process: ${settings.width}×${settings.height}; red → blue pixels verified.`);
  t.diagnostic(`Optional system audio tracks: ${audioTracks}.`);
  await phase('stop sharing', 20_000, async () => {
    await sharer.eval(`window.capturedTracks = mutter.share.sharing.stream.getTracks(); mutter.share.stop()`);
    await viewer.waitFor('!mutter.share.watching && mutter.share.available.size === 0');
    assert.equal(await sharer.eval(`capturedTracks.every(track => track.readyState === 'ended')`), true);
  });
  assert.deepEqual(sharer.errors(), []);
  assert.deepEqual(viewer.errors(), []);
});
