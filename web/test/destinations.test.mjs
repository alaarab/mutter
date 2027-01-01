import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startEnvironment, openClient } from './harness.mjs';

async function writer(t) {
  const environment = await startEnvironment();
  t.after(() => environment.close());
  return openClient(environment, 'Writer');
}

test('rebinding releases a held talk key', async (t) => {
  const page = await writer(t);
  assert.equal(await page.eval(`(() => {
    mutter.audio.setPTT(true, 'keyboard');
    document.getElementById('pttKeyBtn').click();
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyJ' }));
    return [mutter.settings.pttKey, mutter.audio.pttPressed].join();
  })()`), 'KeyJ,false');
});

async function message(page, name) {
  await page.waitFor(`[...document.querySelectorAll('.member')].some(row => row.textContent.includes('${name}'))`);
  await page.eval(`[...document.querySelectorAll('.member')].find(row => row.textContent.includes('${name}')).click()`);
  await page.eval(`[...document.querySelectorAll('#popover button')].find(b => b.textContent.includes('Message')).click()`);
}

test('anonymous names cannot inherit private drafts', async (t) => {
  const env = await startEnvironment();
  t.after(() => env.close());
  const page = await openClient(env, 'Writer');
  const original = await openClient(env, 'Bravo');
  await message(page, 'Bravo');
  await page.type('#chatInput', 'secret');
  await original.close();
  await page.waitFor('mutter.client.users.size === 1');
  await openClient(env, 'Bravo');
  await page.waitFor('mutter.client.users.size === 2');
  await page.click('#sendBtn');
  assert.equal(await page.eval('chatInput.value'), 'secret');
});

test('a removed channel leaves its draft in the composer', async (t) => {
  const page = await writer(t);
  await page.eval('mutter.client.joinChannel(1)');
  await page.waitFor('mutter.client.myChannel?.channelId === 1');
  await page.type('#chatInput', 'private');
  await page.eval(`{
    const c = mutter.client;
    c.myUser.channelId = 0;
    c.channels.set(1, { channelId: 1, name: 'Replacement' });
    chatForm.requestSubmit();
  }`);
  assert.equal(await page.eval('chatInput.value'), 'private');
  await page.waitFor("toasts.textContent.includes('This channel no longer exists')");
});

test('a channel draft stays with its first channel after a move', async (t) => {
  const page = await writer(t);
  await page.type('#chatInput', 'private');
  assert.equal(await page.eval(`(() => {
    const c = mutter.client;
    c.myUser.channelId = 1;
    let destination;
    c.sendText = (_, scope) => { destination = scope.channelId; return true; };
    chatForm.requestSubmit();
    return destination;
  })()`), 0);
  await page.type('#chatInput', 'fresh');
  assert.equal(await page.eval('chatInput.placeholder'), 'Message #Lounge');
});

test('a new connection cannot inherit an open picker', async (t) => {
  const page = await writer(t);
  await page.eval(`{
    imageInput.click = () => {};
    imageBtn.click();
    mutter.client.disconnect();
  }`);
  await page.click('#connectBtn');
  await page.waitFor("mutter.client.state === 'connected'");
  await page.eval(`{
    const files = new DataTransfer();
    files.items.add(new File(['unused'], 'photo.png', { type: 'image/png' }));
    imageInput.files = files.files;
    imageInput.dispatchEvent(new Event('change'));
  }`);
  assert.equal(await page.eval("toasts.textContent.includes('Connection changed. Photo not sent.')"), true);
});

test('photo destination is captured before the picker opens', async (t) => {
  const page = await writer(t);
  await page.eval(`(async () => {
    const blob = await new Promise(resolve => document.createElement('canvas').toBlob(resolve));
    const files = new DataTransfer();
    files.items.add(new File([blob], 'photo.png', { type: blob.type }));
    mutter.client.sendText = (_, scope) => { window.photoTarget = scope.channelId; };
    imageInput.click = () => {
      mutter.client.myUser.channelId = 1;
      imageInput.files = files.files;
      imageInput.dispatchEvent(new Event('change'));
    };
    imageBtn.click();
  })()`);
  await page.waitFor('window.photoTarget !== undefined');
  assert.equal(await page.eval('window.photoTarget'), 0);
});

test('private quotes keep separate drafts for both people', async (t) => {
  const env = await startEnvironment();
  t.after(() => env.close());
  const page = await openClient(env, 'Writer');
  await openClient(env, 'Alice');
  const bob = await openClient(env, 'Bob');
  await message(page, 'Alice');
  await page.type('#chatInput', 'for Alice');
  await bob.eval(`mutter.client.sendText('from Bob', { sessions: [${env.server.userNamed('Writer').session}] })`);
  await page.waitFor(`document.querySelector('#messages [data-tip="Quote"]') !== null`);
  await page.eval(`[...document.querySelectorAll('#messages [data-tip="Quote"]')].at(-1).click()`);
  assert.equal(await page.eval('chatInput.value'), '> from Bob\n');
  await message(page, 'Alice');
  assert.equal(await page.eval('chatInput.value'), 'for Alice');
});

test('sending a restored default draft resumes following the current channel', async (t) => {
  const page = await writer(t);
  await page.type('#chatInput', 'restore this');
  await page.eval('mutter.client.disconnect()');
  await page.click('#connectBtn');
  await page.waitFor("mutter.client.state === 'connected' && chatInput.value === 'restore this'");
  await page.click('#sendBtn');
  await page.waitFor("chatInput.value === ''");
  await page.eval('mutter.client.joinChannel(1)');
  await page.waitFor('mutter.client.myChannel?.channelId === 1');
  await page.type('#chatInput', 'new draft');
  assert.equal(await page.eval('chatInput.placeholder'), 'Message #Lounge');
});
