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
