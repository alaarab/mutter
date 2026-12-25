// Run with Node for web or Electron for desktop. See ../../speed-and-polish/README.md.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { openClient, sleep, startEnvironment, unusedPort } from '../../web/test/harness.mjs';
import { startFakeServer } from '../../web/test/fake-server.mjs';

const platform = process.versions.electron ? 'desktop' : 'web';

function seed() {
  const { client, audio, share } = mutter;
  audio.setMuted(true);
  const channelId = client.myChannel.channelId;
  client.myChannel.name = 'Design review and production planning';
  client.myChannel.description = 'Friday check-in';
  const names = ['Maya Chen', 'Omar Reed', 'Leila', 'Robin Park', 'Sam Walker', 'Aisha', 'Min', 'Rosa', 'Drew', 'Kai', 'Alex'];
  for (const [index, name] of names.entries()) {
    const session = index + 100;
    client.users.set(session, { name, session, channelId, selfMute: index === 1 });
  }
  client.channels.set(99, { name: 'InternationalizationAndAccessibility', channelId: 99, parent: channelId });
  client.users.set(99, { name: 'Noor', session: 99, channelId: 99 });
  share.available.set(100, {});
  client.dispatchEvent(new Event('users'));
  document.querySelector('#membersBtn').click();
  for (const [index, html] of [
    'Can we go over the new navigation together?',
    'Yes, I have the latest prototype open.',
    'I’ll share my screen. Let’s start with the channel list.',
    'Could we also check the small window layout?',
    'Of course. Let’s take notes here.',
    'I’ll resize the window now.',
    'Can everyone see the new member list?',
    'Yes. The channel names are quite long.',
    'Let’s look at voice next.',
    'I’ll join from my phone too.',
  ].entries()) {
    client.dispatchEvent(new CustomEvent('text', { detail: {
      date: new Date(new Date().setHours(10, 24 + index)), id: crypto.randomUUID(), senderName: names[index],
      senderSession: 100 + index, html, scope: { channelId },
    } }));
  }
}

async function benchmark() {
  const { client, showTab } = mutter;
  const samples = {};
  const channelId = client.myChannel.channelId;
  const emit = (type, detail) => client.dispatchEvent(new CustomEvent(type, { detail }));
  // Exclude the first run. Flush layout on both sides and include the
  // renderer's queued microtask before taking the end timestamp.
  const measure = async (name, run) => {
    const times = [];
    for (let i = 0; i < 8; i++) {
      await new Promise(requestAnimationFrame);
      void document.body.offsetHeight;
      const start = performance.now();
      run(i);
      await Promise.resolve();
      void document.body.offsetHeight;
      times.push(performance.now() - start);
    }
    samples[name] = Number(times.slice(1).sort((a, b) => a - b)[3].toFixed(1));
  };
  showTab('chat');
  let id = 0;
  const send = fields => emit('text', { date: new Date(2025, 0, 1), id: String(++id), ...fields });
  await measure('chat80', () => {
    for (let i = 0; i < 80; i++) send({ senderName: 'Maya', senderSession: 100, html: 'Check the prototype', scope: { channelId } });
  });
  await measure('joins60', () => {
    send({ scope: { system: true }, html: 'Server' });
    for (let i = 0; i < 60; i++) send({ scope: { system: true }, presence: { kind: 'join', name: 'Guest ' + i } });
  });
  for (let session = 200; session < 800; session++) {
    client.users.set(session, { session, name: 'Guest ' + session, channelId: session < 300 ? channelId : 99 });
  }
  emit('users');
  await Promise.resolve();
  await measure('roster', i => {
    client.users.get(200).selfMute = !!(i % 2);
    emit('users');
  });
  const first = document.querySelector('#tree [role=treeitem]');
  first.focus();
  if (document.activeElement !== first) throw new Error('Tree did not receive focus');
  await measure('arrows20', () => {
    for (let i = 0; i < 20; i++) {
      const key = i % 2 ? 'ArrowUp' : 'ArrowDown';
      document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
    }
  });
  showTab('voice');
  await measure('speaking10', () => {
    for (let i = 0; i < 10; i++) {
      const user = client.users.get(200);
      user.talking = !user.talking;
      emit('talking', user);
    }
  });
  await measure('unread', () => send({ senderName: 'Maya', senderSession: 100, html: 'Hello', scope: { channelId } }));
  if (document.querySelector('.ch.current .unread')?.textContent !== '8') throw new Error('Missing unread badge');
  return samples;
}

function geometry() {
  const list = document.querySelector('#memberList');
  const input = document.querySelector('#chatInput');
  const strip = document.querySelector('#voiceStrip').getBoundingClientRect();
  const tiles = [...document.querySelectorAll('.room-tile')].map(tile => tile.getBoundingClientRect());
  const below = tiles.find(tile => tile.top > tiles[0].top && tile.left === tiles[0].left);
  return {
    width: innerWidth, height: innerHeight,
    membersOverflow: list.scrollWidth - list.clientWidth,
    composerOverflow: input.scrollHeight - input.clientHeight,
    tileOverlap: below ? Math.max(0, Math.round(tiles[0].bottom - below.top)) : null,
    stripOverlap: strip.height ? Math.max(0, strip.bottom - document.querySelector('#messages').getBoundingClientRect().top) : null,
  };
}

async function profile(run, resize, capture) {
  console.log(await run('navigator.userAgent'));
  await run('(' + seed + ')(); true');
  if (process.env.SHOTS) {
    fs.mkdirSync(process.env.SHOTS, { recursive: true });
    const screens = [
      [900, 640, 'chat'], [1180, 720, 'voice'], [390, 700, 'chat'],
      [390, 700, 'voice'], [390, 700, 'channels'], [900, 640, 'server'],
    ];
    for (const [width, height, tab] of screens) {
      await resize(width, height);
      await sleep(150);
      await run('mutter.showTab("' + tab + '")');
      await sleep(450);
      console.log(tab, await run('(' + geometry + ')()'));
      await capture(path.join(process.env.SHOTS, platform + '-' + width + '-' + tab + '.png'));
    }
  }
  await resize(1180, 720);
  await sleep(500);
  console.log('Median ms', JSON.stringify(await run('(' + benchmark + ')()')));
}

if (platform === 'web') {
  const env = await startEnvironment();
  try {
    const page = await openClient(env, 'Jamie');
    await profile(
      code => page.eval(code),
      (width, height) => page.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false }),
      file => page.screenshot(file)
    );
    if (page.errors().length) throw new Error(page.errors().join('\n'));
  } finally {
    await env.close();
  }
} else {
  const { app } = await import('electron');
  app.commandLine.appendSwitch('use-fake-device-for-media-stream');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mutter-profile-'));
  process.env.PORTABLE_EXECUTABLE_DIR = directory;
  app.once('quit', () => fs.rmSync(directory, { recursive: true, force: true, maxRetries: 3 }));
  const server = await startFakeServer({ port: 0, quiet: true });
  process.env.PORT = String(await unusedPort());
  setTimeout(() => app.exit(1), 60_000);
  app.once('browser-window-created', async (_, win) => {
    const run = code => win.webContents.executeJavaScript(code);
    try {
      await once(win.webContents, 'did-finish-load');
      await run(`(async () => {
        const wait = async predicate => {
          for (let i = 0; i < 100; i++) {
            if (predicate()) return;
            await new Promise(resolve => setTimeout(resolve, 100));
          }
          throw new Error('Connection timed out');
        };
        document.querySelector('#host').value = '127.0.0.1';
        document.querySelector('#port').value = '${server.port}';
        document.querySelector('#username').value = 'Jamie';
        document.querySelector('#connectBtn').click();
        await wait(() => document.querySelector('#certificateDialog').open);
        const fingerprint = document.querySelector('#certificateFingerprint').textContent.replaceAll(':', '');
        if (fingerprint !== '${server.fingerprint}') throw new Error('Certificate mismatch');
        document.querySelector('#certificateTrustBtn').click();
        await wait(() => mutter.client.isConnected);
      })()`);
      await profile(
        run,
        (width, height) => {
          win.setContentSize(width, height);
          win.webContents.sendInputEvent({ type: 'mouseMove', x: 1, y: 1 });
        },
        async file => fs.writeFileSync(file, (await win.webContents.capturePage()).toPNG())
      );
      app.exit(0);
    } catch (error) {
      console.error(error);
      app.exit(1);
    }
  });
  await import('../main.js');
}
