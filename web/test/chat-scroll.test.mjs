import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startEnvironment, openClient, sleep } from './harness.mjs';

const DISTANCE_FROM_BOTTOM = `(() => {
  const box = document.getElementById('messages');
  return box.scrollHeight - box.scrollTop - box.clientHeight;
})()`;

const ROW_COUNT = `document.querySelectorAll('#messages .row').length`;

test('an unlimited server receives the entire chat message beyond 5,000 characters', { timeout: 60_000 }, async (t) => {
  const environment = await startEnvironment();
  t.after(() => environment.close());
  environment.server.config.messageLength = 0;
  const writer = await openClient(environment, 'Writer');
  const reader = await openClient(environment, 'Reader');
  const text = 'Long message <&> '.repeat(400) + 'end of message';

  await writer.eval(`document.getElementById('chatInput').focus()`);
  await writer.send('Input.insertText', { text });
  assert.equal(await writer.eval(`document.getElementById('chatInput').value`), text);
  await writer.click('#sendBtn');
  await reader.waitFor(`mutter.client.messages.some(message => message.senderName === 'Writer')`);
  assert.equal(await reader.eval(`document.querySelector('#messages .row:not(.system) .content').textContent`), text);
  assert.equal(await writer.eval(`document.getElementById('chatInput').value`), '');
  await writer.click('#serverBtn');
  assert.match(await writer.eval(`document.getElementById('paneServer').textContent`), /Unlimited text/);
  assert.deepEqual(writer.errors(), []);
  assert.deepEqual(reader.errors(), []);
});

test('the latest message stays in view when the chat shrinks or a picture loads', { timeout: 90_000 }, async (t) => {
  const environment = await startEnvironment();
  t.after(() => environment.close());
  const reader = await openClient(environment, 'Reader');
  const writer = await openClient(environment, 'Writer');
  // A server takes a few messages at once, so few and tall ones fill the chat.
  const messageCount = 4;

  await writer.eval(`(() => {
    for (let line = 1; line <= ${messageCount}; line++) {
      mutter.client.sendText(('Scroll check ' + line + '<br>').repeat(20));
    }
  })()`);
  await reader.waitFor(`${ROW_COUNT} >= ${messageCount}`, { label: 'every message arrived' });
  await reader.send('Page.bringToFront');
  await sleep(300);
  assert.ok((await reader.eval(`document.getElementById('messages').scrollTop`)) > 0, 'there is more than fits');
  assert.ok((await reader.eval(DISTANCE_FROM_BOTTOM)) < 2, 'the reader starts at the latest message');

  await reader.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 420, deviceScaleFactor: 1, mobile: false });
  await sleep(400);
  assert.ok((await reader.eval(DISTANCE_FROM_BOTTOM)) < 2, 'a shorter window, like an on-screen keyboard, keeps the latest message in view');

  await writer.eval(`(async () => {
    const canvas = new OffscreenCanvas(64, 480);
    const context = canvas.getContext('2d');
    context.fillStyle = '#3a6';
    context.fillRect(0, 0, 64, 480);
    const blob = await canvas.convertToBlob({ type: 'image/png' });
    const base64 = btoa(String.fromCharCode(...new Uint8Array(await blob.arrayBuffer())));
    mutter.client.sendText('<img src="data:image/png;base64,' + base64 + '">');
  })()`);
  await reader.waitFor(
    `[...document.querySelectorAll('#messages .row img')].some((image) => image.complete && image.naturalHeight === 480)`,
    { timeout: 10_000, label: 'the picture loaded' }
  );
  await sleep(300);
  assert.ok((await reader.eval(DISTANCE_FROM_BOTTOM)) < 2, 'a picture that finishes loading keeps the latest message in view');

  await reader.eval(`document.getElementById('messages').scrollTop = 0`);
  await sleep(200);
  await reader.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
  await sleep(400);
  assert.equal(await reader.eval(`document.getElementById('messages').scrollTop`), 0, 'someone reading older messages is left where they are');
  assert.deepEqual(reader.errors(), []);
  assert.deepEqual(writer.errors(), []);
});

test('moves group only within the same destination channel', { timeout: 60_000 }, async (t) => {
  const environment = await startEnvironment();
  t.after(() => environment.close());
  const reader = await openClient(environment, 'Reader');
  const notices = await reader.eval(`(async () => {
    for (const [name, channelId] of [['Alpha', 1], ['Bravo', 2], ['Charlie', 2]]) {
      const presence = { kind: 'move', name, channelId, channelName: 'Lounge' };
      const detail = { id: crypto.randomUUID(), date: new Date(), scope: { system: true }, presence };
      mutter.client.dispatchEvent(new CustomEvent('text', { detail }));
    }
    await Promise.resolve(); // Presence names are fitted together at the end of the burst.
    return [...document.querySelectorAll('#messages .row.system .content:has(.who)')].map(content => content.textContent);
  })()`);
  assert.deepEqual(notices, ['Alpha moved to Lounge', 'Bravo and Charlie moved to Lounge']);
  assert.deepEqual(reader.errors(), []);
});

test('trimming the first join keeps the remaining names in the notice', { timeout: 60_000 }, async (t) => {
  const environment = await startEnvironment();
  t.after(() => environment.close());
  const page = await openClient(environment, 'Reader');
  const notice = await page.eval(`(async () => {
    for (const name of ['Alpha', 'Bravo', 'Charlie']) {
      const detail = { id: name, date: new Date(), scope: { system: true }, presence: { kind: 'join', name } };
      mutter.client.dispatchEvent(new CustomEvent('text', { detail }));
    }
    await Promise.resolve();
    mutter.client.dispatchEvent(new CustomEvent('text-removed', { detail: { id: 'Alpha' } }));
    return document.querySelector('#messages .presence[data-id="Bravo"] .content')?.textContent;
  })()`);
  assert.equal(notice, 'Bravo and Charlie joined');
  assert.deepEqual(page.errors(), []);
});

test('consecutive joins share one notice that stays expanded after revealing all names', { timeout: 60_000 }, async (t) => {
  const environment = await startEnvironment();
  t.after(() => environment.close());
  const reader = await openClient(environment, 'Reader');
  for (const name of ['Delta', 'Echo', 'Foxtrot']) {
    await openClient(environment, name);
  }
  await reader.waitFor(`mutter.client.messages.filter(message => message.presence?.kind === 'join').length === 3`);
  assert.deepEqual(await reader.eval(`[...document.querySelectorAll('#messages .row.system .content')]
    .filter(content => content.querySelector('.who')).map(content => content.textContent)`),
    ['Delta, Echo and Foxtrot joined']);
  await openClient(environment, 'Golf');
  const notice = `document.querySelector('#messages .row.system:last-child .content')`;
  await reader.waitFor(`${notice}.textContent === 'Delta, Echo, Foxtrot and Golf joined'`);
  await reader.send('Page.bringToFront');
  await reader.send('Emulation.setDeviceMetricsOverride', { width: 320, height: 640, deviceScaleFactor: 1, mobile: false });
  await reader.eval(`document.getElementById('messages').style.maxWidth = '210px'`);
  await reader.waitFor(`!!document.querySelector('#messages button.others')`);
  await reader.click('#messages button.others');
  assert.equal(await reader.eval(`${notice}.textContent`), 'Delta, Echo, Foxtrot and Golf joined');
  await openClient(environment, 'Hotel');
  await reader.waitFor(`mutter.client.messages.filter(message => message.presence?.kind === 'join').length === 5`);
  assert.equal(await reader.eval(`${notice}.textContent`), 'Delta, Echo, Foxtrot, Golf and Hotel joined');
  assert.deepEqual(reader.errors(), []);
});

test('three movers abbreviate at phone width and expand on click', { timeout: 60_000 }, async (t) => {
  const environment = await startEnvironment();
  t.after(() => environment.close());
  const reader = await openClient(environment, 'Reader');
  await reader.send('Page.bringToFront');
  await reader.eval(`(() => {
    for (let index = 0; index < 40; index++) {
      const detail = { id: crypto.randomUUID(), date: new Date(), scope: { system: true }, html: 'Earlier notice' };
      mutter.client.dispatchEvent(new CustomEvent('text', { detail }));
    }
    for (const name of ['Alpha', 'BravoExplorer', 'CharlieNavigator']) {
      const presence = { kind: 'move', name, channelId: 2, channelName: 'Lounge' };
      const detail = { id: crypto.randomUUID(), date: new Date(), scope: { system: true }, presence };
      mutter.client.dispatchEvent(new CustomEvent('text', { detail }));
    }
  })()`);
  const notice = `document.querySelector('#messages .row.system:last-child .content')`;
  const full = 'Alpha, BravoExplorer and CharlieNavigator moved to Lounge';
  assert.equal(await reader.eval(`${notice}.textContent`), full);
  await reader.send('Emulation.setDeviceMetricsOverride', { width: 320, height: 640, deviceScaleFactor: 1, mobile: false });
  await reader.waitFor(`!!${notice}.querySelector('button.others')`);
  assert.match(await reader.eval(`${notice}.textContent`), /^(Alpha and 2 others|3 people) moved to Lounge$/);
  assert.equal(await reader.eval(`${notice}.parentElement.offsetHeight`), 18);
  assert.equal(await reader.eval(`getComputedStyle(${notice}.nextElementSibling).display`), 'none');
  assert.ok(await reader.eval(`document.getElementById('messages').scrollTop > 0`));
  assert.ok((await reader.eval(DISTANCE_FROM_BOTTOM)) < 2);
  await reader.click('#messages button.others');
  assert.equal(await reader.eval(`${notice}.textContent`), full);
  assert.ok(await reader.eval(`${notice}.parentElement.offsetHeight > 18`));
  assert.ok((await reader.eval(DISTANCE_FROM_BOTTOM)) < 2, 'expanding the latest notice keeps the bottom in view');
  assert.deepEqual(reader.errors(), []);
});

test('a long conversation keeps only its latest rows, still at the bottom', { timeout: 60_000 }, async (t) => {
  const environment = await startEnvironment();
  t.after(() => environment.close());
  const page = await openClient(environment, 'Reader');
  await page.eval(`(() => {
    for (let line = 1; line <= 700; line++) {
      const detail = { id: 'line-' + line, date: new Date(), senderSession: 99, senderName: 'Writer', html: 'Line ' + line, scope: { channelId: 0 }, own: false };
      mutter.client.dispatchEvent(new CustomEvent('text', { detail }));
    }
  })()`);
  const rows = await page.eval(ROW_COUNT);
  assert.ok(rows >= 550 && rows <= 650, `${rows} rows`);
  assert.equal(await page.eval(`document.querySelector('#messages .row:last-child .content').textContent`), 'Line 700');
  assert.ok((await page.eval(DISTANCE_FROM_BOTTOM)) < 2);
  assert.deepEqual(page.errors(), []);
});

test('someone who got another person’s session number is not grouped under their name', { timeout: 60_000 }, async (t) => {
  const environment = await startEnvironment();
  t.after(() => environment.close());
  const page = await openClient(environment, 'Reader');
  await page.eval(`(() => {
    for (const senderName of ['Bravo', 'Bravo', 'Charlie']) {
      const detail = { id: crypto.randomUUID(), date: new Date(), senderSession: 99, senderName, html: 'Hi', scope: { channelId: 0 }, own: false };
      mutter.client.dispatchEvent(new CustomEvent('text', { detail }));
    }
  })()`);
  assert.deepEqual(
    await page.eval(`[...document.querySelectorAll('#messages .row:not(.system)')].map((row) => row.querySelector('.author')?.textContent ?? '')`),
    ['Bravo', '', 'Charlie']
  );
});

test('the "New messages" line stands above the first unread message until the chat is left again', { timeout: 60_000 }, async (t) => {
  const environment = await startEnvironment();
  t.after(() => environment.close());
  const reader = await openClient(environment, 'Reader');
  const writer = await openClient(environment, 'Writer');
  const say = async (text) => {
    await writer.eval(`mutter.client.sendText('${text}')`);
    await reader.waitFor(`mutter.client.messages.some((message) => message.html === '${text}')`);
  };
  const afterLine = `[...document.querySelectorAll('#messages .newmsgs')].map((line) => line.nextElementSibling.querySelector('.content').textContent)`;
  await reader.send('Page.bringToFront');
  await say('read');
  await reader.click('#serverBtn');
  await say('first unread');
  await say('second unread');
  await reader.click('#serverBtn');
  assert.equal(await reader.eval(`document.body.dataset.tab`), 'chat');
  assert.deepEqual(await reader.eval(afterLine), ['first unread']);
  await reader.click('#voiceBtn');
  assert.deepEqual(await reader.eval(afterLine), []);
  await say('third unread');
  await reader.click('#voiceBtn');
  assert.deepEqual(await reader.eval(afterLine), ['third unread']);

  await reader.click('#serverBtn');
  await say('fourth unread');
  await reader.click('#voiceBtn');
  await say('fifth unread');
  await reader.eval(`mutter.showTab('chat')`);
  assert.deepEqual(await reader.eval(afterLine), ['fourth unread'], 'going past the chat is not reading it');
  assert.deepEqual(reader.errors(), []);
});

test('chat bursts settle once and fit each group of joins only once', { timeout: 60_000 }, async t => {
  const environment = await startEnvironment();
  t.after(() => environment.close());
  const page = await openClient(environment, 'Reader');
  const result = await page.eval(`(async () => {
    const box = document.querySelector('#messages');
    const height = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollHeight').get;
    let reads = 0;
    Object.defineProperty(box, 'scrollHeight', { configurable: true, get() { reads++; return height.call(this); } });
    const emit = fields => mutter.client.dispatchEvent(new CustomEvent('text', {
      detail: { date: new Date(), id: crypto.randomUUID(), ...fields }
    }));
    for (let i = 0; i < 60; i++) emit({ senderName: 'Robin', senderSession: 99, html: 'Hello ' + i });
    for (let i = 0; i < 40; i++) emit({ scope: { system: true }, presence: { kind: 'join', name: 'Guest ' + i } });
    await Promise.resolve();
    delete box.scrollHeight;
    const group = box.lastElementChild;
    return { reads, names: group.title.split('\\n').length, abbreviated: !!group.querySelector('.others'),
      bottom: box.scrollHeight - box.clientHeight - box.scrollTop < 2 };
  })()`);
  assert.ok(result.reads <= 2, 'no per-message scroll measurements');
  assert.equal(result.names, 40);
  assert.ok(result.abbreviated && result.bottom);
  assert.deepEqual(page.errors(), []);
});
