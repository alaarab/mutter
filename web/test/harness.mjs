import fs from 'node:fs';
import net from 'node:net';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { startFakeServer } from './fake-server.mjs';
import { launch, startBridge } from './browser.mjs';

export { sleep };

export async function unusedPort() {
  const reservation = net.createServer().listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const { port } = reservation.address();
  await new Promise((resolve) => reservation.close(resolve));
  return port;
}

export async function startEnvironment({ chromeArgs = [] } = {}) {
  const server = await startFakeServer({ port: 0, quiet: !process.env.VERBOSE });
  let bridge;
  let browser;
  try {
    bridge = await startBridge();
    browser = await launch({ args: chromeArgs });
  } catch (error) {
    await bridge?.close();
    await server.close();
    throw error;
  }
  const shots = process.env.SHOTS;
  if (shots) {
    fs.mkdirSync(shots, { recursive: true });
  }
  return {
    server,
    bridge,
    browser,
    shots,
    async close() {
      bridge.close();
      try { await browser.close(); }
      finally { await server.close(); }
    },
  };
}

export function createReporter() {
  const failures = [];
  const check = (condition, label) => {
    console.log(`${condition ? ' ok ' : 'FAIL'} ${label}`);
    if (!condition) {
      failures.push(label);
    }
  };
  const step = async (label, run) => {
    try {
      await run();
      check(true, label);
    } catch (error) {
      check(false, `${label} — ${error.message}`);
    }
  };
  const checkNoPageErrors = (pages) => {
    for (const [name, page] of pages) {
      const errors = page.errors();
      const detail = errors.length ? `\n      ${errors.join('\n      ')}` : '';
      check(errors.length === 0, `${name}: no page exceptions${detail}`);
    }
  };
  const finish = () => {
    if (failures.length) {
      console.error(`\n${failures.length} failure(s)`);
      process.exit(1);
    }
    console.log('\nPASS');
  };
  return { check, step, checkNoPageErrors, finish };
}

export async function fillConnectForm(page, environment, name) {
  await page.type('#host', '127.0.0.1');
  await page.type('#port', String(environment.server.port));
  await page.type('#username', name);
}

export async function trustIfAsked(page, environment) {
  await page.waitFor(`mutter.client.state !== 'connecting' || document.getElementById('certificateDialog').open`);
  if (await page.eval(`document.getElementById('certificateDialog').open`)) {
    const fingerprint = await page.eval(`document.getElementById('certificateFingerprint').textContent.replaceAll(':', '')`);
    if (fingerprint !== environment.server.fingerprint) throw new Error('Unexpected fake-server certificate');
    await page.click('#certificateTrustBtn');
  }
}

// `initScript` runs in the page before any of the app's own scripts.
export async function openClient(environment, name, { beforeConnect, initScript } = {}) {
  const page = await environment.browser.newPage();
  if (initScript) await page.send('Page.addScriptToEvaluateOnNewDocument', { source: initScript });
  await page.goto(`${environment.bridge.url}/?source=tone`);
  await page.waitFor('!!globalThis.mutter', { label: 'app initialized' });
  await fillConnectForm(page, environment, name);
  await beforeConnect?.(page);
  await page.click('#connectBtn');
  await trustIfAsked(page, environment);
  await page.waitFor(`mutter.client.state === 'connected'`, { label: `${name} connected` });
  return page;
}

export async function sendFromComposer(page, text) {
  await page.type('#chatInput', text);
  await page.click('#sendBtn');
}

// Shares a 640×360 canvas that changes every frame.
export const CANVAS_SHARE = `(() => {
  const canvas = document.createElement('canvas');
  canvas.width = 640;
  canvas.height = 360;
  const context = canvas.getContext('2d');
  let frame = 0;
  setInterval(() => {
    context.fillStyle = 'hsl(' + (frame++ % 360) + ' 70% 50%)';
    context.fillRect(0, 0, 640, 360);
  }, 33);
  return mutter.share.start({ stream: canvas.captureStream(30) });
})()`;

export function findUser(name) {
  return `[...mutter.client.users.values()].find(u => u.name === ${JSON.stringify(name)})`;
}

// Feed the production framer in the page and control when the engine receives each message.
export const CONTROLLED_FRAMER = `
  const queued = [];
  window.AudioWorkletProcessor = class {
    port = { postMessage: data => queued.push(data) };
  };
  window.registerProcessor = (name, processor) => {
    if (name === 'mutter-framer') window.Framer = processor;
  };
  await import('/app/worklets.js');
  window.AudioWorkletNode = class extends AudioWorkletNode {
    constructor(context, name, options) {
      super(context, name, options);
      if (name !== 'mutter-framer') return;
      const framer = new Framer();
      const port = { postMessage(data) {
        if (data.type === 'finish') window.beforeFinish?.();
        framer.port.onmessage({ data });
      } };
      Object.defineProperty(this, 'port', { value: port });
      window.currentFrame = 0;
      Object.defineProperty(context, 'currentTime', { get: () => currentFrame / context.sampleRate });
      window.feed = samples => {
        framer.process([[samples]]);
        window.currentFrame += samples.length;
      };
      window.deliver = () => queued.splice(0).forEach(data => port.onmessage({ data }));
    }
  };
  window.encoded = [];
  const encode = AudioEncoder.prototype.encode;
  AudioEncoder.prototype.encode = function (frame) {
    const samples = new Float32Array(frame.numberOfFrames);
    frame.copyTo(samples, { planeIndex: 0 });
    encoded.push(samples);
    encode.call(this, frame);
  };
`;
