import assert from 'node:assert/strict';
import { test } from 'node:test';
import { probeIce } from '../app/share.js';

let launch = 0;
async function openStore(storage, vault) {
  globalThis.window = Object.assign(new EventTarget(), { mutterCredentials: vault });
  globalThis.localStorage = {
    getItem: key => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, value),
  };
  const store = await import(`../app/store.js?launch=${++launch}`);
  await store.flushCredentials();
  return store;
}

test('using another desktop port keeps passwords outside its server list', async () => {
  let value = { servers: {}, turn: '' };
  const vault = {
    read: () => ({ available: true, value: structuredClone(value) }),
    write: next => { value = structuredClone(next); },
  };
  const first = new Map();
  const original = await openStore(first, vault);
  const login = { host: 'one.invalid', port: 64738, username: 'Guest', password: 'one', remember: true };
  await original.rememberServer(login);
  const other = await openStore(new Map(), vault);
  await other.rememberServer({ ...login, host: 'two.invalid', password: 'two' });
  await other.forgetServer('two.invalid', 64738);
  const reopened = await openStore(first, vault);
  assert.equal(reopened.servers[0].password, 'one');
  await reopened.forgetServer(login.host, login.port);
  assert.deepEqual(value.servers, {});
});

test('each desktop port supplies only the password for its relay and user', async t => {
  let value = { servers: {}, turn: 'unknown' };
  const vault = {
    read: () => ({ available: true, value: structuredClone(value) }),
    write: next => { value = structuredClone(next); },
  };
  let servers;
  globalThis.RTCPeerConnection = class {
    constructor(config) { servers = config.iceServers; }
    createDataChannel() {}
    createOffer() {}
    setLocalDescription() { this.onicecandidate({ candidate: null }); }
    close() {}
  };
  t.after(() => { delete globalThis.RTCPeerConnection; });
  const profiles = ['one', 'two'].map(name => {
    const turn = { url: `turn:${name}.invalid:3478`, username: 'Guest' };
    return { turn, password: name, storage: new Map([['mutter.settings', JSON.stringify({ turn })]]) };
  });
  for (const { storage, password } of profiles) {
    const store = await openStore(storage, vault);
    assert.equal(store.settings.turn.credential, '');
    if (password === 'one') assert.match(store.credentialStorage.notice, /enter it again/i);
    store.settings.turn.credential = password;
    await store.saveSettings();
  }
  for (const { storage, turn, password } of profiles) {
    const store = await openStore(storage, vault);
    await probeIce(store.settings);
    assert.deepEqual(servers.at(-1), { urls: turn.url, username: turn.username, credential: password });
  }
  const turn = { url: 'turns:ONE.invalid:443?transport=tcp', username: 'Guest' };
  for (const username of ['Guest', 'Other']) {
    const storage = new Map([['mutter.settings', JSON.stringify({ turn: { ...turn, username } })]]);
    assert.equal((await openStore(storage, vault)).settings.turn.credential, username === 'Guest' ? 'one' : '');
  }
});

test('legacy passwords survive a locked vault and a failed write until a successful launch', async () => {
  const storage = new Map([
    ['mutter.settings', JSON.stringify({ turn: { credential: 'relay' } })],
    ['mutter.servers', JSON.stringify([{ host: 'one.invalid', port: 64738, username: 'Guest', password: 'one' }])],
  ]);
  const secretsAreKept = () => {
    assert.equal(JSON.parse(storage.get('mutter.settings')).turn.credential, 'relay');
    assert.equal(JSON.parse(storage.get('mutter.servers')).find(server => server.host === 'one.invalid').password, 'one');
  };
  const locked = await openStore(storage, { read: () => ({ available: false }) });
  locked.settings.theme = 'daylight';
  await locked.saveSettings();
  await locked.rememberServer({ host: 'two.invalid', port: 64738, username: 'Guest', password: 'two', remember: true });
  secretsAreKept();
  assert.equal(JSON.parse(storage.get('mutter.settings')).theme, 'daylight');
  assert.ok(!storage.get('mutter.servers').includes('"two"'));
  let value = { servers: {}, turn: '' };
  const read = () => ({ available: true, value: structuredClone(value) });
  const failed = await openStore(storage, { read, write: () => { throw new Error('full'); } });
  await failed.saveSettings();
  secretsAreKept();
  const store = await openStore(storage, { read, write: next => { value = structuredClone(next); } });
  assert.equal(store.credentialStorage.available, true);
  assert.equal(value.turn, 'relay');
  assert.deepEqual(Object.values(value.servers), ['one']);
  assert.equal(JSON.parse(storage.get('mutter.settings')).turn.credential, '');
  assert.ok(JSON.parse(storage.get('mutter.servers')).every(server => server.password === undefined));
  const reopened = await openStore(storage, { read });
  assert.equal(reopened.servers.find(server => server.host === 'one.invalid').password, 'one');
  assert.equal(reopened.settings.turn.credential, 'relay');
});
