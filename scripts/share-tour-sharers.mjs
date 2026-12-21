import { launch, startBridge } from '../web/test/browser.mjs';
import { startFakeServer } from '../web/test/fake-server.mjs';
import { findUser, openClient } from '../web/test/harness.mjs';

function drawSlide(context) {
  context.fillStyle = '#f5f4ed';
  context.fillRect(0, 0, 1280, 720);
  context.fillStyle = '#006c60';
  context.font = 'bold 20px sans-serif';
  context.fillText('FIELD NOTES     /     MOBILITY                                 01     —     03', 80, 78);
  context.fillStyle = '#152e35';
  context.font = 'bold 64px sans-serif';
  context.fillText('A summer on two wheels', 76, 165);
  context.font = '26px sans-serif';
  context.fillText('Daily bike trips across the river  ·  Weekly averages', 80, 218);

  const tripsByWeek = [1240, 1610, 1490, 1870, 2030, 1920, 2190, 2380, 2530, 2370, 2670, 2840];
  tripsByWeek.forEach((trips, index) => {
    const left = 80 + index * 94;
    const height = trips / 10;
    context.fillStyle = index === 11 ? '#ed773c' : '#08796d';
    context.fillRect(left, 576 - height, 74, height);
    context.fillStyle = '#152e35';
    context.font = 'bold 20px monospace';
    context.fillText(String(trips), left + 12, 563 - height);
    context.font = '17px monospace';
    context.fillText('W' + String(index + 1).padStart(2, '0'), left + 20, 607);
  });
  context.fillStyle = '#455e64';
  context.fillText('Method   /   Both directions, weekdays only. Counts rounded to the nearest ten.', 80, 673);
}

function drawEditor(context) {
  context.fillStyle = '#111827';
  context.fillRect(0, 0, 1280, 720);
  context.fillStyle = '#223048';
  context.fillRect(0, 0, 1280, 78);
  context.fillRect(0, 344, 1280, 36);
  context.font = 'bold 25px monospace';
  context.fillStyle = '#80e1cb';
  context.fillText('mobility   /   reports   /   weekly.ts', 70, 49);
  const lines = [
    'type Crossing = {',
    '  weekday: number',
    '  inbound: number',
    '  outbound: number',
    '}',
    '',
    'export function averageTrips(week: Crossing[]) {',
    '  const weekdays = week.filter(day => day.weekday < 6)',
    '  if (weekdays.length === 0) return 0',
    '',
    '  const total = weekdays.reduce(',
    '    (sum, day) => sum + day.inbound + day.outbound,',
    '    0',
    '  )',
    '  return Math.round(total / weekdays.length / 10) * 10',
    '}',
  ];
  context.font = '25px monospace';
  lines.forEach((line, index) => {
    const baseline = 120 + index * 36;
    context.fillStyle = '#869ab9';
    context.fillText(String(index + 1).padStart(2), 44, baseline);
    let left = 112;
    for (const token of line.split(/(\b(?:type|export|function|const|if|return|number)\b|\d+)/)) {
      context.fillStyle = /^\d/.test(token) ? '#fabf80' : '#e1ebff';
      if (/^[a-z]+$/.test(token)) {
        context.fillStyle = '#c8a0ff';
      }
      context.fillText(token, left, baseline);
      left += context.measureText(token).width;
    }
  });
}

function startCanvasShare(drawContent) {
  const canvas = document.createElement('canvas');
  canvas.width = 1920;
  canvas.height = 1080;
  const context = canvas.getContext('2d');
  context.scale(1.5, 1.5);
  drawContent(context);
  const cornerMarkers = [
    { color: '#ff00ff', left: 0, top: 0 },
    { color: '#ffff00', left: 1232, top: 0 },
    { color: '#00ffff', left: 0, top: 672 },
    { color: '#00ff00', left: 1232, top: 672 },
  ];
  for (const marker of cornerMarkers) {
    context.fillStyle = marker.color;
    context.fillRect(marker.left, marker.top, 48, 48);
  }
  let frame = 0;
  setInterval(() => {
    context.fillStyle = '#253951';
    context.fillRect(1120, 28, 96, 24);
    context.fillStyle = '#68ebbf';
    context.fillRect(1120, 28, 8 + frame % 89, 24);
    frame += 1;
  }, 100);
  let sharedAsSession = mutter.client.me;
  const shareCanvas = () => {
    sharedAsSession = mutter.client.me;
    return mutter.share.start({ stream: canvas.captureStream(10), contentHint: 'detail' });
  };
  setInterval(() => {
    if (!mutter.client.isConnected) return;
    const rejoined = mutter.client.me !== sharedAsSession;
    if (rejoined && mutter.share.sharing) mutter.share.stop();
    if (rejoined || !mutter.share.sharing) {
      Promise.resolve(shareCanvas()).catch(() => {});
    }
  }, 2000);
  return shareCanvas();
}

async function configureClient(page) {
  await page.eval(`
    mutter.settings.stun = '';
    mutter.settings.turn.url = '';
    mutter.settings.transmitMode = 'ptt';
  `);
}

async function verifyShares(viewer) {
  for (const name of ['Riley', 'Noor']) {
    await viewer.waitFor(`mutter.share.available.has(${findUser(name)}?.session)`, {
      timeout: 30_000,
      label: `${name} announced a share`,
    });
    console.log(`${name} announced a share`);
  }
  await viewer.eval('mutter.share.watchAll()');
  await viewer.waitFor(`
    [...document.querySelectorAll('#stage video.remote')]
      .filter(video => video.getVideoPlaybackQuality().totalVideoFrames > 2).length === 2
  `, { timeout: 45_000, label: 'Avery receives frames from both shares' });
  console.log('Avery received frames from both shares');
  await viewer.eval('mutter.share.unwatch()');
}

const port = Number(process.argv[2] ?? 64742);
const server = await startFakeServer({ port });
let bridge;
let browser;
try {
  bridge = await startBridge();
  browser = await launch({
    args: [
      '--disable-features=WebRtcHideLocalIpsWithMdns',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
    ],
  });
  const environment = { server, bridge, browser };
  const options = { beforeConnect: configureClient };
  const riley = await openClient(environment, 'Riley', options);
  const noor = await openClient(environment, 'Noor', options);
  const avery = await openClient(environment, 'Avery', options);
  await riley.eval(`(${startCanvasShare})(${drawSlide})`);
  await noor.eval(`(${startCanvasShare})(${drawEditor})`);
  await verifyShares(avery);
  console.log(`share tour sharers ready on 127.0.0.1:${server.port}`);
  const sharingSessions = new Map();
  setInterval(async () => {
    for (const [name, page] of [['Riley', riley], ['Noor', noor]]) {
      const session = await page.eval('mutter.share.sharing ? mutter.client.me : 0').catch(() => -1);
      if (sharingSessions.get(name) !== session) {
        sharingSessions.set(name, session);
        console.log(session > 0 ? `${name} is sharing as session ${session}` : `${name} is not sharing (${session})`);
      }
    }
  }, 3000);
  await new Promise(resolve => {
    process.once('SIGINT', resolve);
    process.once('SIGTERM', resolve);
  });
} finally {
  await Promise.all([browser?.close(), bridge?.close(), server.close()]);
}
