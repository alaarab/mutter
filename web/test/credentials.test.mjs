import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startEnvironment, openClient, sleep } from './harness.mjs';

test('browser migrates legacy passwords into memory and never persists replacements', { timeout: 60_000 }, async t => {
  const environment = await startEnvironment();
  t.after(() => environment.close());
  const page = await environment.browser.newPage(environment.bridge.url);
  await page.eval(`localStorage.setItem('mutter.settings',JSON.stringify({theme:'carbon',turn:{url:'turn:example.invalid',username:'relay',credential:'legacy-turn-secret'}}));
    localStorage.setItem('mutter.servers',JSON.stringify([{host:'example.invalid',port:64738,username:'Test',password:'legacy-server-secret'}]));`);
  await page.goto(environment.bridge.url);
  await page.waitFor('!!window.mutter');
  const read = () => page.eval(`(async () => {
    const store = await import('/app/store.js');
    return { password: store.servers[0].password ?? null, turn: store.settings.turn.credential,
      publicData: JSON.stringify({...localStorage}), label: document.getElementById('rememberLabel').textContent };
  })()`);
  const migrated = await read();
  assert.equal(migrated.password, 'legacy-server-secret');
  assert.equal(migrated.turn, 'legacy-turn-secret');
  assert.ok(!migrated.publicData.includes('legacy-server-secret'));
  assert.ok(!migrated.publicData.includes('legacy-turn-secret'));
  assert.match(migrated.label, /this session/);
  await page.eval(`(async () => {
    const store = await import('/app/store.js');
    store.settings.turn.credential = 'replacement-turn-secret';
    await store.saveSettings();
    await store.rememberServer({host:'example.invalid',port:64738,username:'Test',password:'replacement-server-secret',remember:true});
  })()`);
  assert.ok(!(await read()).publicData.includes('replacement-'));
  await page.goto(environment.bridge.url);
  await page.waitFor('!!window.mutter');
  assert.equal((await read()).password, null);
  assert.equal((await read()).turn, '');
  assert.deepEqual(page.errors(), []);
});

test('a remembered password is cleared on edits and forgetting', { timeout: 60_000 }, async t => {
  const environment = await startEnvironment();
  t.after(() => environment.close());
  const page = await environment.browser.newPage(environment.bridge.url);
  for (const change of ['host', 'port', 'forget']) {
    await page.eval(`localStorage.setItem('mutter.servers', JSON.stringify([
      {host:'one.invalid', port:64738, username:'Guest', password:'first'}
    ]))`);
    await page.goto(environment.bridge.url);
    await page.waitFor("document.getElementById('password').value === 'first'");
    if (change === 'forget') await page.click('#savedServers [data-tip="Forget"]');
    else await page.eval(`{
      const field = document.getElementById('${change}');
      field.value = '${change === 'port' ? '1234' : 'two.invalid'}';
      field.dispatchEvent(new Event('input'));
    }`);
    assert.deepEqual(await page.eval(`[document.getElementById('password').value, document.getElementById('remember').checked]`), ['', false]);
  }
});

test('a typed password belongs to the server only after submitting the form', { timeout: 60_000 }, async t => {
  const environment = await startEnvironment();
  t.after(() => environment.close());
  const fields = `[document.getElementById('password').value, document.getElementById('remember').checked]`;
  const page = await openClient(environment, 'Guest', {
    beforeConnect: async page => {
      await page.type('#host', 'typo.invalid');
      await page.type('#password', 'first');
      await page.click('#remember');
      await page.type('#host', '127.0.0.1');
      assert.deepEqual(await page.eval(fields), ['first', true]);
    },
  });
  await page.click('#leaveBtn');
  await page.waitFor("mutter.client.state === 'disconnected'");
  assert.deepEqual(await page.eval(fields), ['first', true]);
  await page.type('#host', 'other.invalid');
  assert.deepEqual(await page.eval(fields), ['', false]);
});

test('TURN credentials follow the relay host across changes of scheme, port and transport', { timeout: 60_000 }, async t => {
  const environment = await startEnvironment();
  t.after(() => environment.close());
  const page = await environment.browser.newPage(environment.bridge.url);
  await page.waitFor('!!window.mutter');
  const change = async (id, value) => {
    await page.type('#' + id, value);
    await page.eval(`document.getElementById('${id}').dispatchEvent(new Event('change'))`);
  };
  const credentials = `[mutter.settings.turn.username, mutter.settings.turn.credential,
    document.getElementById('turnUser').value, document.getElementById('turnPass').value]`;
  await change('turnUser', 'Guest');
  await change('turnPass', 'first');
  for (const url of ['turn:relay.invalid:3478', 'turns:RELAY.invalid:443?transport=tcp']) {
    await change('turnUrl', url);
    assert.deepEqual(await page.eval(credentials), ['Guest', 'first', 'Guest', 'first']);
  }
  await change('turnUrl', 'turns:other.invalid:443?transport=tcp');
  assert.deepEqual(await page.eval(credentials), ['', '', '', '']);
  const first = 'turn:a.invalid:3478?transport=udp';
  await change('turnUrl', first + ',turn:b.invalid:3478');
  await change('turnUser', 'Guest');
  await change('turnPass', 'second');
  await change('turnUrl', 'turns:B.invalid:443 ' + first);
  assert.deepEqual(await page.eval(credentials), ['Guest', 'second', 'Guest', 'second']);
  await change('turnUrl', first + ',turn:b.invalid:3478');
  await change('turnUrl', first + ',turn:c.invalid:3478');
  assert.deepEqual(await page.eval(credentials), ['', '', '', '']);
  assert.deepEqual(await page.eval(`(async () => {
    let servers;
    window.RTCPeerConnection = class {
      constructor(config) { servers = config.iceServers; }
      createDataChannel() {}
      createOffer() {}
      setLocalDescription() { this.onicecandidate({ candidate: null }); }
      close() {}
    };
    const { probeIce } = await import('/app/share.js');
    await probeIce({ turn: mutter.settings.turn });
    return servers;
  })()`), [{ urls: first }, { urls: 'turn:c.invalid:3478' }]);
});

test('browser recovers malformed saved data and treats server hostnames consistently', { timeout: 60_000 }, async t => {
  const environment = await startEnvironment();
  t.after(() => environment.close());
  const page = await environment.browser.newPage(environment.bridge.url);
  await page.eval(`localStorage.setItem('mutter.settings', JSON.stringify({ theme: {toString: null}, transmitMode: 42, processing: null, turn: [] }));
    localStorage.setItem('mutter.servers', JSON.stringify({host: 'broken'}));
    localStorage.setItem('mutter.certificates', '[]');
    localStorage.setItem('mutter.collapsed', JSON.stringify({'example.invalid': 42}));`);
  await page.goto(environment.bridge.url);
  await page.waitFor('!!window.mutter');
  assert.deepEqual(await page.eval(`(async () => {
    const store = await import('/app/store.js');
    return {servers: store.servers, mode: store.settings.transmitMode,
      collapsed: [...store.collapsedFor('example.invalid', 64738).set]};
  })()`), {servers: [], mode: 'vad', collapsed: []});
  await page.eval(`localStorage.setItem('mutter.servers', JSON.stringify([
    null, [], {}, {host: 'bad.invalid', port: -1, username: 'Test'},
    {host: 'Example.invalid', port: 64738, username: 'First'},
    {host: 'example.invalid', port: 64738, username: 'Duplicate'}
  ]));`);
  await page.goto(environment.bridge.url);
  await page.waitFor('!!window.mutter');
  assert.deepEqual(await page.eval(`(async () => {
    const store = await import('/app/store.js');
    const restored = store.servers.map(server => server.username);
    await store.rememberServer({host: 'EXAMPLE.invalid', port: 64738, username: 'Updated'});
    const updated = store.servers.map(server => server.username);
    await store.forgetServer('example.invalid', 64738);
    return {restored, updated, remaining: store.servers.length};
  })()`), {restored: ['First'], updated: ['Updated'], remaining: 0});
  assert.deepEqual(page.errors(), []);
});

test('a browser that stores nothing still opens Mutter and connects', { timeout: 60_000 }, async t => {
  const environment = await startEnvironment();
  t.after(() => environment.close());
  for (const initScript of [
    `Storage.prototype.setItem = () => { throw new DOMException('Full', 'QuotaExceededError'); };`,
    `Object.defineProperty(window, 'localStorage', { get() { throw new DOMException('Access is denied for this document.', 'SecurityError'); } });`,
  ]) {
    const page = await openClient(environment, 'Guest', { initScript });
    assert.match(await page.eval(`document.getElementById('credentialStatus').textContent`), /only for this session/);
    await page.click('#muteBtn');
    await page.waitFor('mutter.client.myUser.selfMute');
    assert.deepEqual(page.errors(), []);
    await page.close();
    while (environment.server.users.size) await sleep(50);
  }
});

test('collapsed channels are remembered for each server, not each host', { timeout: 60_000 }, async t => {
  const environment = await startEnvironment();
  t.after(() => environment.close());
  const page = await environment.browser.newPage(environment.bridge.url);
  assert.deepEqual(await page.eval(`(async () => {
    localStorage.setItem('mutter.collapsed', JSON.stringify({'example.invalid': [1]}));
    const { collapsedFor } = await import('/app/store.js');
    const other = collapsedFor('example.invalid', 50000);
    other.set.add(2);
    other.save();
    return [64738, 50000].map(port => [...collapsedFor('example.invalid', port).set]);
  })()`), [[1], [2]]);
});
