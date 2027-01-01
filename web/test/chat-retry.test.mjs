import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { startEnvironment, openClient, sendFromComposer, sleep } from './harness.mjs';

const LOST = 'Lost on the way, send me again';
const own = `[...document.querySelectorAll('#messages .row.own')].at(-1)`;
const rowsWith = (text) => `[...document.querySelectorAll('#messages .row .content')].filter((content) => content.textContent === ${JSON.stringify(text)}).length`;

async function shoot(environment, page, name) {
  if (!environment.shots) return;
  for (const appearance of ['light', 'dark']) {
    await page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: appearance }, { name: 'prefers-reduced-motion', value: 'reduce' }] });
    await page.waitFor(`document.documentElement.dataset.appearance === '${appearance}'`);
    await sleep(200);
    await page.screenshot(path.join(environment.shots, `retry-${name}-${appearance}.png`));
  }
}

test('a message lost with the connection can be sent again once reconnected, and only once', { timeout: 90_000 }, async (t) => {
  const environment = await startEnvironment();
  t.after(() => environment.close());
  const reader = await openClient(environment, 'Reader');
  const writer = await openClient(environment, 'Writer');
  await writer.send('Emulation.setDeviceMetricsOverride', { width: 1180, height: 760, deviceScaleFactor: 1, mobile: false });

  await sendFromComposer(writer, 'This one makes it');
  await writer.waitFor(`!!${own}?.querySelector('.receipt.delivered')`, { label: 'the first message was confirmed' });

  environment.server.stall('Writer');
  await sendFromComposer(writer, LOST);
  await writer.waitFor(`${own}.querySelector('.content').textContent === ${JSON.stringify(LOST)}`);
  const lostId = await writer.eval(`${own}.dataset.id`);
  environment.server.drop('Writer');
  await writer.waitFor(`${own}.classList.contains('failed')`, { label: 'the unconfirmed message failed with the connection' });
  assert.match(await writer.eval(`${own}.querySelector('.failed-note').textContent`), /^Not delivered · connection lost before the server confirmed it/);
  assert.equal(await writer.eval(`${own}.querySelector('.failed-note .retry').getAttribute('aria-label')`), 'Try again, message not delivered');
  assert.ok(await writer.eval(`!!${own}.querySelector('.tools .retry')`), 'the hover toolbar offers Retry too');
  await writer.waitFor(`mutter.client.state === 'reconnecting'`);
  await writer.waitFor(`[...${own}.querySelectorAll('.retry')].every((button) => button.disabled)`, { label: 'Retry waits for the connection' });
  assert.equal(await writer.eval(`mutter.client.retryText(mutter.client.messages.find((message) => message.id === ${JSON.stringify(lostId)}))`), false);

  await writer.waitFor(`mutter.client.state === 'connected'`, { timeout: 20_000, label: 'the client reconnected by itself' });
  await writer.waitFor(`[...${own}.querySelectorAll('.retry')].every((button) => !button.disabled)`, { label: 'Retry is ready once connected' });
  await writer.eval(`${own}.querySelector('.failed-note .retry').focus()`);
  await shoot(environment, writer, 'failed');

  await writer.eval(`(() => {
    const button = ${own}.querySelector('.failed-note .retry');
    button.click();
    button.click();
  })()`);
  await writer.waitFor(`!!${own}?.querySelector('.receipt.delivered')`, { label: 'the resent message was confirmed' });
  assert.equal(await writer.eval(`document.querySelector('#messages [data-id="${lostId}"]')`), null, 'the failed row is gone');
  assert.equal(await writer.eval(`${own}.querySelector('.content').textContent`), LOST, 'the resend is the newest message');
  assert.equal(await writer.eval(`document.querySelectorAll('#messages .row.failed').length`), 0);
  assert.equal(await writer.eval(rowsWith(LOST)), 1);
  assert.equal(await writer.eval(`mutter.client.messages.filter((message) => message.html.includes('Lost on the way')).length`), 1);
  assert.equal(await writer.eval(`document.querySelectorAll('#messages .divider.day').length`), 1, 'no stray day divider');

  await reader.waitFor(`${rowsWith(LOST)} === 1`, { label: 'the reader got the resend' });
  await sleep(500);
  assert.equal(await reader.eval(rowsWith(LOST)), 1, 'the reader got it exactly once');
  await writer.eval(`document.activeElement?.blur()`);
  await shoot(environment, writer, 'resent');

  environment.server.config.messageLength = 20;
  await sendFromComposer(writer, 'This one is far too long for the server');
  await writer.waitFor(`${own}.classList.contains('failed')`, { label: 'the refused message is marked' });
  assert.equal(await writer.eval(`${own}.querySelectorAll('.retry').length`), 0, 'a refusal cannot be retried');
  assert.equal(await writer.eval(`mutter.client.retryText(mutter.client.messages.at(-1))`), false);

  assert.deepEqual(reader.errors(), []);
  assert.deepEqual(writer.errors(), []);
});

test('a direct message reaches that person or nobody', { timeout: 90_000 }, async (t) => {
  const environment = await startEnvironment();
  t.after(() => environment.close());
  const { server } = environment;
  const SECRET = 'only for Bravo';
  server.accounts = new Map([['Bravo', 42]]);
  const writer = await openClient(environment, 'Writer');
  const other = await openClient(environment, 'Other');
  let bravo = await openClient(environment, 'Bravo');
  const placeholder = `document.getElementById('chatInput').placeholder`;
  const draft = `document.getElementById('chatInput').value`;
  const bravoLeaves = async () => {
    await bravo.close();
    await writer.waitFor(`![...mutter.client.users.values()].some((user) => user.name === 'Bravo')`, { label: 'Bravo is gone' });
  };

  await writer.waitFor(`mutter.client.users.size === 3`);
  await writer.eval(`[...document.querySelectorAll('.member')].find((row) => row.textContent.includes('Bravo')).click()`);
  await writer.eval(`[...document.querySelectorAll('#popover button')].find((button) => button.textContent.includes('Message')).click()`);
  assert.equal(await writer.eval(placeholder), 'Message Bravo');

  await t.test('a draft stays put when the person leaves', async () => {
    await writer.type('#chatInput', SECRET);
    await bravoLeaves();
    assert.equal(await writer.eval(placeholder), 'Bravo is no longer connected');
    await writer.click('#sendBtn');
    await sleep(300);
    assert.equal(await writer.eval(draft), SECRET);
    assert.equal(await other.eval(rowsWith(SECRET)), 0);
  });

  await t.test('it goes out once they are back, also after reconnecting', async () => {
    bravo = await openClient(environment, 'Bravo');
    server.drop('Writer');
    await writer.waitFor(`mutter.client.state === 'reconnecting'`);
    await writer.waitFor(`mutter.client.state === 'connected'`, { timeout: 20_000 });
    await writer.waitFor(`${placeholder} === 'Message Bravo'`);
    await writer.click('#sendBtn');
    await bravo.waitFor(`${rowsWith(SECRET)} === 1`, { label: 'Bravo got the message' });
    await writer.waitFor(`!!${own}.querySelector('.receipt.delivered')`);
    assert.equal(await other.eval(rowsWith(SECRET)), 0);
  });

  await t.test('retrying does not send it to whoever has their session number now', async () => {
    const lost = 'lost on the way to Bravo';
    server.stall('Writer');
    await sendFromComposer(writer, lost);
    await writer.waitFor(`${own}.querySelector('.content').textContent === ${JSON.stringify(lost)}`);
    const next = server.nextSession;
    server.nextSession = server.userNamed('Bravo').session;
    await bravo.close();
    const heir = await openClient(environment, 'Heir');
    server.nextSession = next;
    server.drop('Writer');
    await writer.waitFor(`mutter.client.state === 'reconnecting'`);
    await writer.waitFor(`mutter.client.state === 'connected'`, { timeout: 20_000 });
    await writer.click('.row.failed .failed-note .retry');
    await sleep(300);
    assert.equal(await writer.eval(`document.querySelectorAll('.row.failed').length`), 1, 'the message can still be retried later');
    assert.equal(await heir.eval(rowsWith(lost)), 0);
    assert.deepEqual(heir.errors(), []);
  });
  assert.deepEqual(writer.errors(), []);
  assert.deepEqual(other.errors(), []);
});

test('leaving clears a private quote with its destination', { timeout: 60_000 }, async (t) => {
  const environment = await startEnvironment();
  t.after(() => environment.close());
  const reader = await openClient(environment, 'Reader');
  const writer = await openClient(environment, 'Writer');
  await writer.waitFor('mutter.client.users.size === 2');
  await writer.eval(`mutter.client.sendText('private quote', { sessions: [${environment.server.userNamed('Reader').session}] })`);
  await reader.waitFor(`${rowsWith('private quote')} === 1`);
  await reader.eval(`[...document.querySelectorAll('#messages [data-tip="Quote"]')].at(-1).click()`);
  const draft = "document.getElementById('chatInput').value";
  assert.match(await reader.eval(draft), /private quote/);
  await reader.eval('mutter.client.disconnect()');
  assert.equal(await reader.eval(draft), '');
});
