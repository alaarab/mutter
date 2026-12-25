import { app, Menu } from 'electron';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { uIOhook, UiohookKey } from 'uiohook-napi';

const timeout = setTimeout(() => app.exit(1), 30_000);

function menuRoles(menu = Menu.getApplicationMenu()) {
  return menu.items.flatMap((item) => [item.role, ...(item.submenu ? menuRoles(item.submenu) : [])]);
}

async function pushToTalk(window) {
  const run = (code) => window.webContents.executeJavaScript(code);
  const isTalking = () => run('mutter.audio.pttPressed');
  let focused = true;
  window.isFocused = () => focused;
  const leaveWindow = async (settings) => {
    await run(`Object.assign(mutter.settings, ${JSON.stringify(settings)}); 1`);
    focused = false;
    window.emit('blur');
    await run('1');
  };
  const enterWindow = () => {
    focused = true;
    window.emit('focus');
  };

  await leaveWindow({ transmitMode: 'vad', pttKey: 'Space' });
  uIOhook.emit('keydown', { keycode: UiohookKey.Space });
  assert.equal(await isTalking(), false, 'typing a space in another program must not open the mic');
  uIOhook.emit('keyup', { keycode: UiohookKey.Space });

  for (const settings of [{ transmitMode: 'ptt', pttKey: 'Space' }, { transmitMode: 'vad', pttKey: 'F13' }]) {
    enterWindow();
    await leaveWindow(settings);
    const event = { keycode: UiohookKey[settings.pttKey] };
    uIOhook.emit('keydown', event);
    assert.equal(await isTalking(), true, `${settings.pttKey} talks from another program`);
    uIOhook.emit('keyup', event);
    assert.equal(await isTalking(), false);
  }

  enterWindow();
  await leaveWindow({ transmitMode: 'ptt', pttKey: 'Mouse3' });
  uIOhook.emit('mousedown', { button: 4 });
  assert.equal(await isTalking(), true);
  enterWindow();
  uIOhook.emit('mouseup', { button: 4 });
  assert.equal(await isTalking(), false, 'letting go outside the window closes the mic after Mutter gained focus');
  console.log('PASS: push to talk from other windows');
}

async function crash(window) {
  const contents = window.webContents;
  contents.forcefullyCrashRenderer();
  await once(contents, 'did-finish-load');
  assert.equal(await contents.executeJavaScript('mutter.client.state'), 'disconnected');
  let loads = 0;
  contents.on('did-finish-load', () => loads++);
  contents.forcefullyCrashRenderer();
  await once(contents, 'render-process-gone');
  await new Promise((resolve) => setTimeout(resolve, 2000));
  assert.equal(loads, 0, 'a page that crashes again at once is not reloaded for ever');
  console.log('PASS: a crashed page is loaded again');
}

app.once('browser-window-created', (_event, window) => {
  window.webContents.once('did-finish-load', async () => {
    try {
      const roles = menuRoles();
      for (const role of ['reload', 'forcereload', 'close']) assert.ok(!roles.includes(role), `no shortcut to ${role}, which ends the call`);
      for (const role of ['copy', 'paste', 'zoomin', 'quit']) assert.ok(roles.includes(role), `${role} is still there`);
      await pushToTalk(window);
      await crash(window);
      clearTimeout(timeout);
      app.exit(0);
    } catch (error) {
      console.error(error);
      app.exit(1);
    }
  });
});
await import('../main.js');
