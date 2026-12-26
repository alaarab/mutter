import { startEnvironment, createReporter, openClient, sleep } from './harness.mjs';

const environment = await startEnvironment({ chromeArgs: ['--disable-features=WebRtcHideLocalIpsWithMdns'] });
const { server, shots } = environment;
const { check, step, checkNoPageErrors, finish } = createReporter();

let drops = 0;
server.on('drop', () => drops++);

async function openViewer(name) {
  const page = await openClient(environment, name);
  await page.eval(`mutter.settings.transmitMode = 'ptt'`);
  return page;
}

async function withPhoneViewer(page, run) {
  await page.waitFor("mutter.share.watching?.state === 'connected'", { timeout: 15_000, label: 'phone viewer connected' });
  await page.send('Page.bringToFront');
  await page.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  try {
    await page.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 2 });
    await page.waitFor(`document.querySelector('.viewer-actions')?.offsetHeight > 0 &&
      document.querySelector('#chatTitle').textContent === 'Alpha’s screen' &&
      !document.querySelector('#stage .stage-bar') && document.querySelector('#stage video.remote')?.videoWidth === 640`,
      { timeout: 8000, label: 'single phone header and decoded screen' });
    const touch = (type, x, y) => page.send('Input.dispatchTouchEvent', {
      type, touchPoints: type === 'touchEnd' ? [] : [{ x, y, id: 1 }],
    });
    const tap = async (x, y) => {
      await touch('touchStart', x, y);
      await touch('touchEnd');
    };
    await run(touch, tap);
  } finally {
    await page.send('Emulation.setTouchEmulationEnabled', { enabled: false });
    await page.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
    await page.waitFor("!document.querySelector('.viewer-actions')", { timeout: 2000, label: 'desktop layout restored' });
  }
}

async function checkPhoneZoom(page) {
  await withPhoneViewer(page, async (touch, tap) => {
    await tap(195, 450);
    await tap(195, 450);
    await sleep(400);
    await page.waitFor(`document.querySelector('.reset-zoom')?.offsetHeight === 44 &&
      document.querySelector('.chan-head').offsetHeight > 0 &&
      getComputedStyle(document.querySelector('#stage video.remote')).transform === 'matrix(2, 0, 0, 2, 0, 0)'`,
      { timeout: 2000, label: 'double-tap zooms to 2x with chrome visible' });
    await touch('touchStart', 40, 450);
    await touch('touchMove', 195, 575);
    await touch('touchMove', 350, 700);
    await sleep(150);
    await touch('touchEnd');
    const pan = await page.eval(`(() => {
      const video = document.querySelector('#stage video.remote');
      const matrix = new DOMMatrix(getComputedStyle(video).transform);
      return { x: matrix.m41, y: matrix.m42, limit: video.parentElement.clientWidth / 2 };
    })()`);
    if (Math.abs(pan.x - pan.limit) > 1 || Math.abs(pan.y) > 1) {
      throw new Error(`pan escaped aspect-fit bounds: ${JSON.stringify(pan)}`);
    }
    const [x, y] = await page.eval(`(() => {
      const reset = document.querySelector('.reset-zoom');
      const box = reset.getBoundingClientRect();
      const x = Math.round(box.x + box.width / 2);
      const y = Math.round(box.y + box.height / 2);
      const target = document.elementFromPoint(x, y);
      if (target !== reset) throw new Error('Reset zoom covered by ' + target?.className);
      return [x, y];
    })()`);
    await touch('touchStart', x, y);
    await sleep(60);
    await touch('touchEnd');
    await page.waitFor("document.querySelector('.reset-zoom').hidden", { timeout: 2000, label: 'Reset zoom tap activates the button' });
    await page.waitFor(`(() => {
      const video = document.querySelector('#stage video.remote');
      const box = video.getBoundingClientRect();
      const frame = video.parentElement.getBoundingClientRect();
      return !video.style.transform && Math.abs(box.width - frame.width) < 0.5 &&
        Math.abs(box.height - frame.height) < 0.5 && Math.abs(box.left - frame.left) < 0.5 && Math.abs(box.top - frame.top) < 0.5;
    })()`, { timeout: 2000, label: 'Reset zoom restores the fitted video bounds' });
  });
}

async function checkInterruptedTap(page, tap) {
  await page.eval(`(() => {
    const { share } = mutter;
    const viewer = share.watching;
    const video = document.querySelector('#stage video.remote');
    window.interruptedTap = () => false;
    video.addEventListener('pointerup', () => {
      if (viewer.state !== 'connected') return;
      viewer.state = 'disconnected';
      share.dispatchEvent(new Event('state'));
      const interrupted = !!document.querySelector('#stage .frame-note');
      viewer.state = 'connected';
      share.dispatchEvent(new Event('state'));
      window.interruptedTap = () => interrupted && share.watching === viewer && video.isConnected &&
        !document.querySelector('#stage .frame-note') && !document.body.dataset.viewerChrome &&
        document.querySelector('.chan-head').offsetHeight > 0;
    }, { once: true });
  })()`);
  await tap(195, 450);
  await sleep(400);
  if (!await page.eval('window.interruptedTap()')) {
    throw new Error('a pending tap survived a brief interruption or the viewer was replaced');
  }
}

async function checkPhoneExit(page) {
  await withPhoneViewer(page, async (touch, tap) => {
    await checkInterruptedTap(page, tap);
    await tap(195, 450);
    await page.waitFor("document.querySelector('.chan-head').offsetHeight === 0", { timeout: 2000, label: 'tap hides chrome' });
    await tap(195, 450);
    await page.eval('mutter.client.joinChannel(1)');
    await page.waitFor("!mutter.share.watching && document.body.dataset.tab !== 'screen'", { timeout: 5000, label: 'leaving ends the watch' });
    await sleep(400);
    if (!await page.eval(`!document.body.dataset.viewerChrome && document.querySelector('.chan-head').offsetHeight > 0 &&
      document.querySelector('#backBtn').offsetWidth > 0 && !document.querySelector('.viewer-actions')`)) {
      throw new Error('phone navigation did not stay restored after the watch ended');
    }
  });
}

try {
  const alpha = await openViewer('Alpha');
  const bravo = await openViewer('Bravo');
  await alpha.waitFor('mutter.client.users.size === 2');

  await step('Alpha starts sharing a 640×360 canvas stream with an audio track', async () => {
    await alpha.eval(`(() => {
      const canvas = document.createElement('canvas');
      canvas.width = 640;
      canvas.height = 360;
      const context = canvas.getContext('2d');
      let frame = 0;
      setInterval(() => {
        context.fillStyle = \`hsl(\${frame++ % 360} 70% 50%)\`;
        context.fillRect(0, 0, 640, 360);
        context.fillStyle = '#fff';
        context.font = '48px sans-serif';
        context.fillText('frame ' + frame, 40, 200);
      }, 33);
      const stream = canvas.captureStream(30);
      const audioContext = new AudioContext();
      const oscillator = new OscillatorNode(audioContext);
      const destination = new MediaStreamAudioDestinationNode(audioContext);
      oscillator.connect(destination);
      oscillator.start();
      stream.addTrack(destination.stream.getAudioTracks()[0]);
      return mutter.share.start({ stream, contentHint: 'motion' });
    })()`);
    await alpha.waitFor('!!mutter.share.sharing && mutter.share.sharing.audio === true');
    await alpha.waitFor(
      `document.getElementById('shareBtn').classList.contains('active') && !document.getElementById('screenBtn').hidden && document.body.dataset.tab === 'screen'`
    );
  });

  await step('Bravo is offered the share (announce arrived, card and badge shown)', async () => {
    await bravo.waitFor('mutter.share.available.size === 1', { timeout: 5000 });
    await bravo.waitFor(
      `!!document.querySelector('.offer .watch') && !!document.querySelector('.user .live-badge') && !document.getElementById('screenBtn').hidden`
    );
    await bravo.waitFor(`[...document.querySelectorAll('.toast')].some(t => t.textContent.includes('started sharing'))`, { timeout: 3000 });
  });

  await step('Watch → WebRTC connects and frames arrive with stats', async () => {
    await alpha.send('Page.bringToFront');
    await bravo.eval('mutter.settings.shareAudio = false');
    await bravo.click('.offer .watch');
    await bravo.waitFor(`mutter.share.watching?.state === 'connected'`, { timeout: 15_000, label: 'peer connection connected' });
    await alpha.waitFor(`!![...mutter.share.sharing.peers.values()][0]?.remoteDescription?.sdp`, { label: 'sharer applied the answer' });
    const audio = await alpha.eval(`(() => {
      const sdp = [...mutter.share.sharing.peers.values()][0].remoteDescription.sdp;
      const section = sdp.split(/(?=m=)/).find(s => s.startsWith('m=audio')) ?? '';
      return { port: Number(section.split(' ')[1]), inactive: /a=inactive/.test(section), video: /m=video/.test(sdp) };
    })()`);
    if (!audio.video || !(audio.port === 0 || audio.inactive)) {
      throw new Error(`viewer did not decline audio: ${JSON.stringify(audio)}`);
    }
    await bravo.waitFor(`mutter.share.watching?.stats.w === 640 && mutter.share.watching.stats.h === 360`, {
      timeout: 15_000,
      label: 'video stats report 640×360',
    });
    await bravo.waitFor(
      `(() => { const v = document.querySelector('#stage video'); return v && v.videoWidth === 640 && v.getVideoPlaybackQuality().totalVideoFrames > 2; })()`,
      { timeout: 8000, label: 'video element decoding frames' }
    );
    await checkPhoneZoom(bravo);
    await bravo.waitFor(`document.querySelector('#stage .stage-bar:not(.own) .stats')?.textContent.includes('640×360')`);
    if ((await bravo.eval(`document.querySelector('.stage-bar .title .sub')?.textContent`)) !== 'Screen') {
      throw new Error('opaque track label leaked into the title');
    }
    await alpha.waitFor(`mutter.share.viewerCount === 1`, { timeout: 5000 });
    const encoding = await alpha.eval(`(() => {
      const peer = [...mutter.share.sharing.peers.values()][0];
      return peer.getSenders().find(sender => sender.track?.kind === 'video').getParameters().encodings[0];
    })()`);
    if (encoding.maxBitrate !== 6_000_000 || encoding.maxFramerate !== 60) {
      throw new Error(`screen-share encoding limits were not applied: ${JSON.stringify(encoding)}`);
    }
    if (shots) {
      await bravo.send('Page.bringToFront');
      await bravo.screenshot(`${shots}/04-watching.png`);
      await alpha.send('Page.bringToFront');
      await alpha.screenshot(`${shots}/05-sharing.png`);
    }
  });

  await step('a rejected degradation preference leaves the new encoding caps in effect', async () => {
    await alpha.eval(`window.previewBefore = document.querySelector('#stage video.preview')`);
    await alpha.eval(`(() => {
      const peer = [...mutter.share.sharing.peers.values()][0];
      const sender = peer.getSenders().find(sender => sender.track?.kind === 'video');
      sender.setParameters = function (parameters) {
        if ('degradationPreference' in parameters) {
          return Promise.reject(new DOMException('degradation preference is unsupported', 'NotSupportedError'));
        }
        return RTCRtpSender.prototype.setParameters.call(this, parameters);
      };
      mutter.share.setContentHint('detail');
    })()`);
    await alpha.waitFor(`mutter.client.log.some(entry => entry.message.includes('degradation preference is unsupported'))`);
    const encoding = await alpha.eval(`(() => {
      const peer = [...mutter.share.sharing.peers.values()][0];
      const sender = peer.getSenders().find(sender => sender.track?.kind === 'video');
      delete sender.setParameters;
      return sender.getParameters().encodings[0];
    })()`);
    if (encoding.maxBitrate !== 6_000_000 || encoding.maxFramerate !== 30) {
      throw new Error(`encoding caps were lost after the rejection: ${JSON.stringify(encoding)}`);
    }
    if ((await bravo.eval(`mutter.share.watching?.state`)) !== 'connected') {
      throw new Error('connection dropped');
    }
    const samePreview = await alpha.eval(`!!window.previewBefore && document.querySelector('#stage video.preview') === window.previewBefore && !window.previewBefore.paused`);
    if (!samePreview) {
      throw new Error('the sharing preview was recreated or paused by a re-render');
    }
  });

  await step('the watched video stays in the page while people mute and unmute', async () => {
    await bravo.eval(`(() => {
      window.watchedVideo = document.querySelector('#stage video.remote');
      window.videoLeftPage = false;
      // A video moved back in the same task is still taken out of the page
      // first, which ends full screen; the removal records show it.
      new MutationObserver((records) => {
        if (records.some((record) => [...record.removedNodes].some((node) => node === window.watchedVideo || node.contains?.(window.watchedVideo)))) {
          window.videoLeftPage = true;
        }
      }).observe(document.getElementById('stage'), { childList: true, subtree: true });
    })()`);
    for (const muted of [true, false, true, false]) {
      await alpha.eval(`mutter.client.setSelfMute(${muted})`);
      await sleep(250);
    }
    const kept = await bravo.eval(`!!window.watchedVideo && !window.videoLeftPage && document.querySelector('#stage video.remote') === window.watchedVideo`);
    if (!kept) {
      throw new Error('a roster update took the video out of the page, which ends full screen and picture in picture');
    }
  });

  await step('Stop watching closes the sharer’s peer', async () => {
    await bravo.eval(`document.querySelector('.stage-bar .icon[title="Stop watching"]').click()`);
    await bravo.waitFor('!mutter.share.watching');
    await alpha.waitFor('mutter.share.sharing.peers.size === 0', { timeout: 5000 });
    if (!(await bravo.eval(`!!document.querySelector('.offer .watch')`))) {
      throw new Error('offer card should return');
    }
  });

  await step('watching twice in a row keeps one connection', async () => {
    await bravo.eval(`(() => {
      const sender = [...mutter.share.available.keys()][0];
      mutter.share.watch(sender);
      mutter.share.watch(sender);
    })()`);
    await bravo.waitFor(`mutter.share.watching?.state === 'connected'`, { timeout: 15_000, label: 'double watch connected' });
    await sleep(1500);
    if ((await bravo.eval(`mutter.share.watching?.state`)) !== 'connected') {
      throw new Error('the second watch broke the first connection');
    }
    const peers = await alpha.eval('mutter.share.sharing.peers.size');
    if (peers !== 1) {
      throw new Error(`sharer holds ${peers} peers for one viewer`);
    }
  });

  await step('an offer meant for an earlier watch is ignored', async () => {
    await bravo.eval(`(() => {
      const sender = [...mutter.share.available.keys()][0];
      mutter.share.unwatch();
      mutter.share.watch(sender);
    })()`);
    // The sharer answers this watch as usual; first, a real offer tagged for
    // another watch arrives, as one left in flight by a quick unwatch would.
    await alpha.eval(`(async () => {
      const { encodeSignal, DATA_ID } = await import('/src/rtcsignal.js');
      const stray = new RTCPeerConnection();
      stray.addTransceiver('video', { direction: 'sendonly' });
      await stray.setLocalDescription(await stray.createOffer());
      const bravo = [...mutter.client.users.values()].find((user) => user.name === 'Bravo').session;
      const offer = { t: 'offer', id: mutter.share.sharing.id, sdp: stray.localDescription.sdp, n: -1 };
      for (const data of await encodeSignal(offer, 250)) mutter.client.sendPlugin([bravo], DATA_ID, data);
      stray.close();
    })()`);
    await bravo.waitFor(`mutter.client.log.some((entry) => entry.message === 'ignored an offer for an earlier watch')`, { timeout: 5000, label: 'the stray offer was ignored' });
    await bravo.waitFor(`mutter.share.watching?.state === 'connected'`, { timeout: 15_000, label: 'connected despite the stray offer' });
    await alpha.waitFor('mutter.share.sharing.peers.size === 1', { timeout: 5000, label: 'one peer for the viewer' });
  });

  await step('a viewer who leaves the channel is dropped and cannot watch from outside', async () => {
    await bravo.eval('mutter.client.joinChannel(1)');
    await alpha.waitFor('mutter.share.sharing.peers.size === 0', { timeout: 5000, label: 'sharer closed the departed viewer' });
    await bravo.waitFor('!mutter.share.watching && mutter.share.available.size === 0', { timeout: 5000 });
    await bravo.eval(`(async () => {
      const { encodeSignal, DATA_ID } = await import('/src/rtcsignal.js');
      const sharer = [...mutter.client.users.values()].find((user) => user.name === 'Alpha').session;
      const id = ${JSON.stringify(await alpha.eval('mutter.share.sharing.id'))};
      for (const data of await encodeSignal({ t: 'watch', id }, 200)) {
        mutter.client.sendPlugin([sharer], DATA_ID, data);
      }
    })()`);
    await alpha.waitFor(`mutter.client.log.some((entry) => entry.message.includes('not in this channel'))`, { timeout: 5000 });
    if ((await alpha.eval('mutter.share.sharing.peers.size')) !== 0) {
      throw new Error('sharer answered a watch from another channel');
    }
  });

  await step('coming back to the channel offers the share again', async () => {
    await bravo.eval('mutter.client.joinChannel(0)');
    await bravo.waitFor('mutter.share.available.size === 1', { timeout: 5000, label: 'announce after returning' });
    await bravo.click('.offer .watch');
    await bravo.waitFor(`mutter.share.watching?.state === 'connected'`, { timeout: 15_000 });
    await bravo.eval(`document.querySelector('.stage-bar .icon[title="Stop watching"]').click()`);
    await alpha.waitFor('mutter.share.sharing.peers.size === 0', { timeout: 5000 });
  });

  await step('two quick camera starts leave no camera running after Camera off', async () => {
    const live = await alpha.eval(`(async () => {
      const tracks = [];
      const original = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
      navigator.mediaDevices.getUserMedia = async (constraints) => {
        const stream = await original(constraints);
        tracks.push(...stream.getTracks());
        return stream;
      };
      await Promise.all([mutter.share.startCamera(), mutter.share.startCamera()]);
      mutter.share.stopCamera();
      navigator.mediaDevices.getUserMedia = original;
      return { opened: tracks.length, live: tracks.filter((track) => track.readyState === 'live').length };
    })()`);
    if (live.opened !== 1 || live.live !== 0) {
      throw new Error(`camera tracks after Camera off: ${JSON.stringify(live)}`);
    }
  });

  await step('a newcomer gets the announcement and a fifth rapid watch waits, then connects', async () => {
    const charlie = await openViewer('Charlie');
    try {
      await charlie.waitFor('mutter.share.available.size === 1', { timeout: 4000 });
      await charlie.eval(`(async () => {
        const { DATA_ID, SignalAssembler } = await import('/src/rtcsignal.js');
        const assembler = new SignalAssembler();
        const sender = [...mutter.share.available.keys()][0];
        const sendPlugin = mutter.client.sendPlugin.bind(mutter.client);
        window.sentWatches = 0;
        mutter.client.sendPlugin = (receivers, dataId, data) => {
          if (dataId === DATA_ID) {
            assembler.push(0, data).then(message => {
              if (message?.t === 'watch') window.sentWatches++;
            });
          }
          return sendPlugin(receivers, dataId, data);
        };
        for (let i = 0; i < 4; i++) {
          mutter.share.watch(sender);
          await new Promise(resolve => setTimeout(resolve, 0));
          if (window.sentWatches !== i + 1) throw new Error('watch burst did not reach the wire');
          mutter.share.unwatch();
        }
      })()`);
      await charlie.click('.offer .watch');
      await charlie.waitFor(
        `document.querySelector('.frame-note')?.textContent.includes('Retrying shortly') && sentWatches === 4`,
        { timeout: 1500, label: 'fifth watch waits with a visible retry note' }
      );
      await charlie.waitFor(`sentWatches === 5 && mutter.share.watching?.state === 'connected'`, {
        timeout: 15_000, label: 'queued watch reaches the sharer and connects automatically',
      });
      await checkPhoneExit(charlie);
    } finally {
      await charlie.eval('mutter.client.disconnect()');
    }
    await alpha.waitFor('mutter.client.users.size === 2');
  });

  await step('screen audio can be enabled after declining it and muted across roster updates', async () => {
    await bravo.click('.offer .watch');
    await bravo.waitFor("mutter.share.watching?.state === 'connected'", { timeout: 15_000 });
    await bravo.click('#railSettings');
    await bravo.click('#shareAudio');
    await bravo.waitFor(`mutter.share.watching?.state === 'connected' && mutter.share.watching.stream.getAudioTracks().some(track => !track.muted && track.readyState === 'live') &&
      !document.querySelector('video.remote').muted && !document.querySelector('video.remote').paused`,
      { timeout: 15_000, label: 'renegotiated screen audio plays' });
    await bravo.eval("window.playingScreen = document.querySelector('video.remote'); true");
    await bravo.click('#shareAudio');
    if (!await bravo.eval('playingScreen.muted')) throw new Error('screen audio stayed on');
    await bravo.eval("mutter.client.dispatchEvent(new Event('users'))");
    if (!await bravo.eval('playingScreen.muted && playingScreen.isConnected')) throw new Error('roster update restored audio');
    await bravo.click('#shareAudio');
    if (!await bravo.eval('!playingScreen.muted && !playingScreen.paused')) throw new Error('screen audio stayed off');
    await bravo.click('#settingsClose');
    await bravo.eval('mutter.share.unwatch()');
  });

  await step('Stop sharing clears the offer everywhere', async () => {
    await alpha.click('#shareBtn');
    await alpha.waitFor('!mutter.share.sharing');
    await bravo.waitFor(
      'mutter.share.available.size === 0 && document.getElementById("screenBtn").hidden && document.body.dataset.tab !== "screen"',
      { timeout: 4000 }
    );
  });

  check(drops === 0, 'nothing was rate-limited or oversized');
  checkNoPageErrors([
    ['Alpha', alpha],
    ['Bravo', bravo],
  ]);
} catch (error) {
  check(false, `aborted: ${error.stack}`);
} finally {
  await environment.close();
}

finish();
