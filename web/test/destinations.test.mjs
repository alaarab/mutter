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
