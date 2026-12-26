import { startEnvironment, createReporter, openClient, findUser, sleep } from './harness.mjs';

const environment = await startEnvironment({ chromeArgs: ['--disable-features=WebRtcHideLocalIpsWithMdns'] });
const { server, shots } = environment;
const { check, step, checkNoPageErrors, finish } = createReporter();

const rateLimited = [];
server.on('drop', (event) => rateLimited.push(event));

const SHARERS = [
  { name: 'Alpha', width: 640, height: 360, hue: 10 },
  { name: 'Bravo', width: 480, height: 270, hue: 130 },
  { name: 'Charlie', width: 320, height: 180, hue: 250 },
];

function startCanvasShare({ name, width, height, hue }) {
  return `(() => {
    const canvas = document.createElement('canvas');
    canvas.width = ${width};
    canvas.height = ${height};
    const context = canvas.getContext('2d');
    let frame = 0;
    setInterval(() => {
      context.fillStyle = \`hsl(${hue} 70% \${35 + (frame++ % 30)}%)\`;
      context.fillRect(0, 0, ${width}, ${height});
      context.fillStyle = '#fff';
      context.font = 'bold ${Math.round(height / 6)}px sans-serif';
      context.fillText(${JSON.stringify(name)}, 20, ${Math.round(height / 2)});
      context.font = '${Math.round(height / 12)}px sans-serif';
      context.fillText('frame ' + frame, 20, ${Math.round(height * 0.75)});
    }, 33);
    const stream = canvas.captureStream(30);
    const audioContext = new AudioContext();
    const oscillator = new OscillatorNode(audioContext, { frequency: 0 });
    const destination = new MediaStreamAudioDestinationNode(audioContext);
    oscillator.connect(destination);
    oscillator.start();
    stream.addTrack(destination.stream.getAudioTracks()[0]);
    return mutter.share.start({ stream, contentHint: 'motion' });
  })()`;
}

const tileOf = (name) => `[...document.querySelectorAll('#stage .screen-tile')].find((tile) => tile.querySelector('.stage-bar:not(.own) .title strong')?.textContent === ${JSON.stringify(name)})`;

const sessionOf = (name) => `${findUser(name)}.session`;

async function spotlightWithPointer(page) {
  await page.waitFor(`mutter.share.watches.size === 2 && [...mutter.share.watches.values()].every(viewer => viewer.state === 'connected')`,
    { timeout: 25_000, label: 'both watches connected before grid gestures' });
  await page.send('Page.bringToFront');
  const video = `${tileOf('Charlie')}.querySelector('video.remote')`;
  await page.eval(`${video}.scrollIntoView({ block: 'nearest', behavior: 'instant' })`);
  const { x, y } = await page.eval(`(() => {
    const box = ${video}.getBoundingClientRect();
    return { x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2) };
  })()`);
  await page.waitFor(`document.elementFromPoint(${x}, ${y}) === ${video}`, { timeout: 3000, label: 'Charlie video receives pointer input' });
  const mouse = (type, offset) => page.send('Input.dispatchMouseEvent', {
    type, x: x + offset, y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1,
  });
  await mouse('mousePressed', 0);
  await mouse('mouseMoved', 40);
  await mouse('mouseReleased', 40);
  if (await page.eval("!!document.querySelector('.screens.spotlight')")) throw new Error('drag spotlighted a tile');
  await page.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 2 });
  try {
    const pinch = (type, spread) => page.send('Input.dispatchTouchEvent', {
      type, touchPoints: spread ? [{ x: x - spread, y, id: 1 }, { x: x + spread, y, id: 2 }] : [],
    });
    await pinch('touchStart', 20);
    await pinch('touchMove', 60);
    await pinch('touchCancel');
  } finally {
    await page.send('Emulation.setTouchEmulationEnabled', { enabled: false });
  }
  if (await page.eval("!!document.querySelector('.screens.spotlight, .screens .zoomed')")) {
    throw new Error('cancelled pinch changed the grid');
  }
  await page.send('Profiler.enable');
  try {
    await page.send('Profiler.startPreciseCoverage', { callCount: true });
    await mouse('mousePressed', 0);
    await mouse('mouseReleased', 0);
    await page.waitFor(`document.querySelectorAll('#stage .spotlit').length === 1 && ${tileOf('Charlie')}.classList.contains('spotlit')`,
      { timeout: 3000, label: 'the next click spotlights only Charlie' });
    const { result } = await page.send('Profiler.takePreciseCoverage');
    const stage = result.find(script => script.url.endsWith('/stage.js'));
    const calls = stage?.functions.find(entry => entry.functionName === 'setSpotlight')?.ranges[0].count;
    if (calls !== 1) throw new Error(`expected one setSpotlight call, got ${calls}`);
  } finally {
    await page.send('Profiler.stopPreciseCoverage');
    await page.send('Profiler.disable');
  }
}

try {
  const pages = [];
  for (const sharer of SHARERS) {
    const page = await openClient(environment, sharer.name);
    await page.eval(`mutter.settings.transmitMode = 'ptt'`);
    pages.push({ ...sharer, page });
  }
  for (const { page } of pages) {
    await page.waitFor(`mutter.client.users.size === ${SHARERS.length}`);
  }

  await step('three people share their screens at the same time', async () => {
    await Promise.all(pages.map(({ page, ...sharer }) => page.eval(startCanvasShare(sharer))));
    for (const { page } of pages) {
      await page.waitFor('!!mutter.share.sharing', { label: 'sharing started' });
      await page.waitFor(`mutter.share.available.size === ${SHARERS.length - 1}`, { timeout: 8000, label: 'every other share announced' });
      await page.waitFor(`document.querySelector('.offers .watch-all')?.textContent === 'Watch both' && document.getElementById('screenBtn').dataset.count === '2'`);
    }
  });

  await step('everyone watches both other shares at once and each tile shows its own sharer', async () => {
    await Promise.all(pages.map(({ page }) => page.click('.offers .watch-all')));
    for (const { name, page } of pages) {
      for (const other of pages.filter((candidate) => candidate.name !== name)) {
        const watch = `mutter.share.watches.get(${sessionOf(other.name)})`;
        await page.waitFor(`${watch}?.state === 'connected'`, { timeout: 25_000, label: `${name} connected to ${other.name}` });
        await page.waitFor(`${watch}?.stats.w === ${other.width} && ${watch}.stats.h === ${other.height}`, {
          timeout: 15_000,
          label: `${name} receives ${other.name}'s ${other.width}×${other.height}`,
        });
      }
      await page.waitFor(
        `[...document.querySelectorAll('#stage .screen-tile video.remote')].filter((video) => video.getVideoPlaybackQuality().totalVideoFrames > 2).length === ${SHARERS.length - 1}`,
        { timeout: 10_000, label: `${name} decodes both remote videos` }
      );
      const tiles = await page.eval(`document.querySelectorAll('#stage .screen-tile').length`);
      if (tiles !== SHARERS.length) {
        throw new Error(`${name} shows ${tiles} tiles, expected ${SHARERS.length}`);
      }
      for (const other of pages.filter((candidate) => candidate.name !== name)) {
        await page.waitFor(
          `(() => {
            const video = ${tileOf(other.name)}?.querySelector('video.remote');
            return !!video && video.srcObject === mutter.share.watches.get(${sessionOf(other.name)}).stream
              && video.videoWidth === ${other.width} && video.videoHeight === ${other.height};
          })()`,
          { timeout: 10_000, label: `${name}'s ${other.name} tile plays ${other.name}'s stream` }
        );
      }
      await page.waitFor(`mutter.share.viewerCount === ${SHARERS.length - 1}`, { timeout: 8000, label: `${name} serves both viewers` });
      const layout = await page.eval(`(() => {
        const own = document.querySelector('#stage .screen-tile.own');
        const ownBox = own.getBoundingClientRect();
        const overlaps = (box) => box.left < ownBox.right && box.right > ownBox.left && box.top < ownBox.bottom && box.bottom > ownBox.top;
        const covered = [...document.querySelectorAll('#stage .screens .screen-tile')].filter((tile) => overlaps(tile.getBoundingClientRect())).length;
        return {
          gridHasNoOwnTile: !document.querySelector('#stage .screens .screen-tile.own'),
          ownDocked: own.classList.contains('docked') && own.parentNode === document.getElementById('stage'),
          covered,
          gridCount: document.querySelector('#stage .screens').dataset.count,
          badge: document.getElementById('screenBtn').dataset.count ?? null,
          ownPlaying: !own.querySelector('video').paused,
        };
      })()`);
      if (!layout.gridHasNoOwnTile || !layout.ownDocked || layout.covered !== 0 || layout.gridCount !== '2' || layout.badge !== null || !layout.ownPlaying) {
        throw new Error(`${name} layout after watching both: ${JSON.stringify(layout)}`);
      }
      await page.waitFor(`document.querySelectorAll('#stage .screens .icon[aria-label^="Mute "], #stage .screens .icon[aria-label^="Unmute "]').length === 2`, { timeout: 8000, label: `${name} shows an audio toggle per tile` });
      const audible = await page.eval(`[...document.querySelectorAll('#stage .screens video.remote')].filter((video) => !video.muted).length`);
      if (audible !== 1) {
        throw new Error(`${name} plays audio from ${audible} streams at once, expected 1`);
      }
    }
    if (shots) {
      await pages[0].page.send('Page.bringToFront');
      await sleep(500);
      await pages[0].page.screenshot(`${shots}/group-01-three-shares.png`);
    }
  });

  await step('spotlighting one share keeps every video in the page', async () => {
    const { page } = pages[0];
    await page.eval(`(() => {
      window.groupVideos = [...document.querySelectorAll('#stage video')];
      window.groupVideoLeftPage = false;
      new MutationObserver((records) => {
        if (records.some((record) => [...record.removedNodes].some((node) => window.groupVideos.some((video) => node === video || node.contains?.(video))))) {
          window.groupVideoLeftPage = true;
        }
      }).observe(document.getElementById('stage'), { childList: true, subtree: true });
    })()`);
    await spotlightWithPointer(page);
    await page.eval(`document.querySelector('#stage .stage-bar:not(.own) .icon[title="Spotlight"]').click()`);
    await page.waitFor(`${tileOf('Bravo')}.classList.contains('spotlit') && !${tileOf('Charlie')}.classList.contains('spotlit')`, { label: 'spotlight button moves focus' });
    if (shots) {
      await sleep(300);
      await page.screenshot(`${shots}/group-02-spotlight.png`);
    }
    await page.eval(`document.querySelector('#stage .icon[title="Show all screens"]').click()`);
    await page.waitFor(`!document.querySelector('#stage .screens').classList.contains('spotlight')`);
    const kept = await page.eval(`!window.groupVideoLeftPage && window.groupVideos.every((video) => video.isConnected && !video.paused)`);
    if (!kept) {
      throw new Error('switching the layout took a video out of the page');
    }
  });

  await step('stopping one watch leaves the other watch connected', async () => {
    const { page } = pages[0];
    const bravo = sessionOf('Bravo');
    const charlie = sessionOf('Charlie');
    await page.eval(`(() => {
      window.charlieVideo = ${tileOf('Charlie')}.querySelector('video.remote');
      window.charliePeer = mutter.share.watches.get(${charlie}).pc;
      window.charlieVideoLeftPage = false;
      new MutationObserver((records) => {
        if (records.some((record) => [...record.removedNodes].some((node) => node === window.charlieVideo || node.contains?.(window.charlieVideo)))) {
          window.charlieVideoLeftPage = true;
        }
      }).observe(document.getElementById('stage'), { childList: true, subtree: true });
      ${tileOf('Bravo')}.querySelector('.icon[title="Stop watching"]').click();
    })()`);
    await page.waitFor(`!mutter.share.watches.has(${bravo}) && document.querySelectorAll('#stage .screen-tile').length === 2`);
    await pages[1].page.waitFor('mutter.share.viewerCount === 1', { timeout: 5000, label: 'Bravo released Alpha' });
    const framesBefore = await page.eval('window.charlieVideo.getVideoPlaybackQuality().totalVideoFrames');
    await sleep(1000);
    const charlieAfter = await page.eval(`({
      state: mutter.share.watches.get(${charlie})?.state,
      samePeer: mutter.share.watches.get(${charlie})?.pc === window.charliePeer,
      sameVideo: ${tileOf('Charlie')}?.querySelector('video.remote') === window.charlieVideo && window.charlieVideo.isConnected && !window.charlieVideoLeftPage,
      frames: window.charlieVideo.getVideoPlaybackQuality().totalVideoFrames,
    })`);
    if (charlieAfter.state !== 'connected' || !charlieAfter.samePeer || !charlieAfter.sameVideo || charlieAfter.frames <= framesBefore) {
      throw new Error(`closing Bravo's tile disturbed Charlie's: ${JSON.stringify({ ...charlieAfter, framesBefore })}`);
    }
    await page.eval(`mutter.share.watch(${bravo})`);
    await page.waitFor(`mutter.share.watches.get(${bravo})?.state === 'connected'`, { timeout: 15_000, label: 'Alpha rewatched Bravo' });
  });

  await step('a returning stream yields audio to the one that started during the interruption', async () => {
    const { page } = pages[1];
    await page.eval(`(() => {
      const videos = [...document.querySelectorAll('video.remote')];
      const viewerFor = video => [...mutter.share.watches.values()].find(viewer => viewer.stream === video.srcObject);
      window.firstVideo = videos.find(video => !video.muted);
      const first = viewerFor(firstVideo);
      window.secondSender = viewerFor(videos.find(video => video.muted)).sender;
      mutter.share.unwatch(secondSender);
      Object.defineProperty(first.pc, 'connectionState', { value: 'disconnected', configurable: true });
      first.pc.dispatchEvent(new Event('connectionstatechange'));
      window.restoreFirst = () => {
        delete first.pc.connectionState;
        first.pc.dispatchEvent(new Event('connectionstatechange'));
      };
      return mutter.share.watch(secondSender);
    })()`);
    await page.waitFor(`mutter.share.watches.get(secondSender)?.state === 'connected' &&
      [...document.querySelectorAll('video.remote')].some(video => video !== firstVideo && !video.muted && !video.paused && video.srcObject.getAudioTracks().length)`,
      { timeout: 15_000, label: 'second screen plays audio' });
    await page.eval('restoreFirst()');
    if (!await page.eval(`[...mutter.share.watches.values()].every(viewer => viewer.state === 'connected') &&
      firstVideo.muted && [...document.querySelectorAll('video.remote')].filter(video => !video.muted).length === 1`)) {
      throw new Error('the returning screen also played audio');
    }
  });

  await step('one sharer stopping removes only that share for everyone', async () => {
    await pages[2].page.click('#shareBtn');
    await pages[2].page.waitFor('!mutter.share.sharing');
    for (const { name, page } of pages.slice(0, 2)) {
      const other = name === 'Alpha' ? 'Bravo' : 'Alpha';
      await page.waitFor(`mutter.share.available.size === 1 && mutter.share.watches.size === 1 && !mutter.share.watches.has(${sessionOf('Charlie')})`, {
        timeout: 5000,
        label: `${name} dropped Charlie's share`,
      });
      if ((await page.eval(`mutter.share.watches.get(${sessionOf(other)})?.state`)) !== 'connected') {
        throw new Error(`${name} lost ${other}'s share when Charlie stopped`);
      }
      if (name === 'Alpha') {
        await page.waitFor(`[...document.querySelectorAll('.toast')].some((toast) => toast.textContent.includes('Charlie stopped sharing'))`, { timeout: 3000, label: 'a toast says Charlie stopped sharing' });
      }
    }
  });

  await step('closing the last watch moves your own share back to the stage and it keeps playing', async () => {
    const { page } = pages[0];
    await page.eval(`window.ownPreview = document.querySelector('#stage .screen-tile.own video')`);
    await page.eval(`mutter.share.unwatch()`);
    await page.waitFor(`mutter.share.watches.size === 0 && !!document.querySelector('#stage .screens .screen-tile.own:not(.docked)')`, { label: 'own tile back in the grid' });
    const framesBefore = await page.eval('window.ownPreview.getVideoPlaybackQuality().totalVideoFrames');
    await sleep(1000);
    const preview = await page.eval(`({
      same: document.querySelector('#stage .screen-tile.own video') === window.ownPreview,
      paused: window.ownPreview.paused,
      frames: window.ownPreview.getVideoPlaybackQuality().totalVideoFrames,
    })`);
    if (!preview.same || preview.paused || preview.frames <= framesBefore) {
      throw new Error(`own preview after undocking: ${JSON.stringify({ ...preview, framesBefore })}`);
    }
  });

  await step('a server move ends capture before anyone in the new channel can watch', async () => {
    const [alpha, bravo, charlie] = pages.map(({ page }) => page);
    await charlie.eval('mutter.client.joinChannel(1)');
    await alpha.waitFor(`${findUser('Charlie')}.channelId === 1 && mutter.share.viewerCount === 1`);
    await charlie.waitFor('mutter.share.available.size === 0');
    await alpha.eval(`window.sharedTracks = mutter.share.sharing.stream.getTracks(); true`);
    await charlie.eval(`(async () => {
      const { SignalAssembler } = await import('/src/rtcsignal.js');
      const assembler = new SignalAssembler();
      window.signals = [];
      mutter.client.addEventListener('plugin', async ({ detail: { sender, data } }) => {
        if (sender !== ${sessionOf('Alpha')}) return;
        const message = await assembler.push(sender, data);
        if (message) signals.push(message.t);
      });
    })()`);
    server.onUserState(server.userNamed('Bravo'), { session: server.userNamed('Alpha').session, channelId: 1 });
    await alpha.waitFor('mutter.client.myUser.channelId === 1');
    if (!await alpha.eval(`!mutter.share.sharing && sharedTracks.every(track => track.readyState === 'ended') &&
      document.getElementById('toasts').textContent.includes('You stopped sharing')`)) {
      throw new Error('the move did not stop capture and notify the sharer');
    }
    await bravo.waitFor('mutter.share.watches.size === 0');
    await charlie.waitFor(`${findUser('Alpha')}.channelId === 1`);
    if (await charlie.eval("signals.includes('announce') || signals.includes('offer') || mutter.share.available.size")) {
      throw new Error('the destination received screen signalling');
    }
  });

  check(rateLimited.length === 0, `the server rate-limited or rejected nothing (${rateLimited.length} drops)`);
  checkNoPageErrors(pages.map(({ name, page }) => [name, page]));
} catch (error) {
  check(false, `aborted: ${error.stack}`);
} finally {
  await environment.close();
}

finish();
