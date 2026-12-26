import { normalizeSettings } from './preferences.js';
import { turnHosts } from './share.js';
import { DEFAULT_PORT } from '../src/mumble.js';

const SETTINGS_KEY = 'mutter.settings';
const SERVERS_KEY = 'mutter.servers';
const COLLAPSED_KEY = 'mutter.collapsed';
const CERTIFICATES_KEY = 'mutter.certificates';
const MAX_SAVED_SERVERS = 12;
export const credentialStorage = { available: false, notice: '' };
let restored = { servers: {}, turn: '' };
try {
  const result = await window.mutterCredentials?.read();
  if (result?.available) {
    credentialStorage.available = true;
    restored = result.value;
  }
  credentialStorage.notice = result?.error ?? '';
} catch {
  credentialStorage.notice = 'Saved passwords are unavailable. Reopen Mutter after unlocking secure storage.';
}
let lastSavedCredentials = JSON.stringify(restored);
let credentialWrites = Promise.resolve();
let canStore = true;
let unmovedServers = new Map();
let unmovedTurn = '';

function loadJson(key, fallback) {
  try {
    const stored = JSON.parse(localStorage.getItem(key) ?? 'null');
    if (Array.isArray(fallback)) return Array.isArray(stored) ? stored : fallback;
    return stored && typeof stored === 'object' && !Array.isArray(stored) ? stored : fallback;
  } catch {
    return fallback;
  }
}

function saveJson(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    canStore = false;
    credentialStorage.notice = 'This browser does not let Mutter save anything, so servers and settings last only for this session.';
    window.dispatchEvent(new Event('mutter-credential-storage'));
  }
}

export const settings = normalizeSettings(loadJson(SETTINGS_KEY, {}));
const origin = window.location?.origin ?? '';
const relayKey = () => JSON.stringify([turnHosts(settings.turn.url), settings.turn.username]);
// A password typed before the URL is a draft belonging to this port alone.
const savedTurn = settings.turn.url ? restored.relays?.[relayKey()]
  : restored.turnOrigin === origin ? restored.turn : '';
settings.turn.credential = savedTurn || settings.turn.credential;
if (restored.turn && restored.turnOrigin === undefined && !settings.turn.credential) {
  credentialStorage.notice = 'The saved TURN password has no known relay. Enter it again in Settings.';
}

let lastSavedSettings = null;

// Another tab may have saved something since, so only what changed here is written.
export function saveSettings() {
  const credential = settings.turn.credential === unmovedTurn ? unmovedTurn : '';
  const current = { ...settings, turn: { ...settings.turn, credential } };
  const isChanged = ([key, value]) => JSON.stringify(value) !== JSON.stringify(lastSavedSettings[key]);
  saveJson(SETTINGS_KEY, lastSavedSettings
    ? { ...loadJson(SETTINGS_KEY, {}), ...Object.fromEntries(Object.entries(current).filter(isChanged)) }
    : current);
  lastSavedSettings = structuredClone(current);
  return saveCredentials();
}

export const servers = [];
readServers();

// Also before each change, because another tab may have saved a server since.
function readServers() {
  if (!canStore) return;
  const passwords = { ...restored.servers, ...Object.fromEntries(servers.map(server => [secretKey(server), server.password])) };
  servers.length = 0;
  for (const server of loadJson(SERVERS_KEY, [])) {
    if (!server || typeof server.host !== 'string' || !server.host.trim() ||
        !Number.isInteger(server.port) || server.port < 1 || server.port > 65535 ||
        typeof server.username !== 'string' || servers.some(saved => sameServer(saved, server))) continue;
    const host = server.host.trim();
    servers.push({
      host, port: server.port, username: server.username,
      password: passwords[secretKey({ ...server, host })] ?? (typeof server.password === 'string' ? server.password : undefined),
      lastUsed: Number.isFinite(server.lastUsed) ? server.lastUsed : 0,
    });
    if (servers.length === MAX_SAVED_SERVERS) break;
  }
}

function secretKey(server) {
  return JSON.stringify([server.host.toLowerCase(), server.port, server.username]);
}

function saveServers() {
  saveJson(SERVERS_KEY, servers.map(({ password, ...server }) =>
    password && unmovedServers.get(secretKey(server)) === password ? { ...server, password } : server));
  return saveCredentials();
}

function saveCredentials() {
  if (!credentialStorage.available) return credentialWrites;
  // The vault spans desktop ports. Absence from this origin's list is not a deletion.
  const value = { ...restored, servers: { ...restored.servers } };
  const { url, credential } = settings.turn;
  if (url) {
    const key = relayKey();
    value.relays = { ...restored.relays };
    if (credential) value.relays[key] = credential;
    else delete value.relays[key];
  }
  if (!url && credential) {
    value.turn = credential;
    value.turnOrigin = origin;
  } else if (value.turnOrigin === origin || (credential && value.turnOrigin === undefined)) {
    value.turn = '';
    delete value.turnOrigin;
  }
  for (const server of servers) {
    if (typeof server.password === 'string') value.servers[secretKey(server)] = server.password;
  }
  restored = value;
  const encoded = JSON.stringify(value);
  if (encoded === lastSavedCredentials) return credentialWrites;
  lastSavedCredentials = encoded;
  credentialWrites = credentialWrites.then(async () => {
    if (!credentialStorage.available) return;
    try { await window.mutterCredentials.write(value); }
    catch {
      credentialStorage.available = false;
      credentialStorage.notice = 'Passwords could not be saved securely. They will stay available for this session.';
      window.dispatchEvent(new Event('mutter-credential-storage'));
    }
  });
  return credentialWrites;
}

export function flushCredentials() { return credentialWrites; }

// Desktop keeps the original secrets in their records until the vault has accepted them.
if (window.mutterCredentials) {
  const legacyTurn = savedTurn ? '' : settings.turn.credential;
  const legacyServers = servers.filter(server => server.password && !restored.servers[secretKey(server)]);
  if (legacyTurn || legacyServers.length) {
    await saveCredentials();
    if (!credentialStorage.available) {
      unmovedTurn = legacyTurn;
      unmovedServers = new Map(legacyServers.map(server => [secretKey(server), server.password]));
      credentialStorage.notice = 'Unlock secure storage and reopen Mutter to finish moving saved passwords.';
    }
  }
}
saveSettings();
saveServers();

function certificateKey(host, port) {
  return JSON.stringify([host.toLowerCase(), Number(port)]);
}

export function certificateFor(host, port) {
  return loadJson(CERTIFICATES_KEY, {})[certificateKey(host, port)];
}

export function rememberCertificate({ host, port, fingerprint }) {
  const certificates = loadJson(CERTIFICATES_KEY, {});
  certificates[certificateKey(host, port)] = fingerprint;
  localStorage.setItem(CERTIFICATES_KEY, JSON.stringify(certificates));
}

function serverKey(server) {
  return JSON.stringify([server.host.trim().toLowerCase(), Number(server.port)]);
}

export function sameServer(first, second) {
  return !!first && !!second && serverKey(first) === serverKey(second);
}

export function rememberServer(target) {
  readServers();
  const existing = servers.findIndex((server) => sameServer(server, target));
  if (existing >= 0) {
    delete restored.servers[secretKey(servers[existing])];
    servers.splice(existing, 1);
  }
  servers.unshift({
    host: target.host,
    port: target.port,
    username: target.username,
    password: target.remember ? target.password : undefined,
    lastUsed: Date.now(),
  });
  if (servers.length > MAX_SAVED_SERVERS) {
    delete restored.servers[secretKey(servers.pop())];
  }
  return saveServers();
}

export function forgetServer(host, port) {
  readServers();
  const index = servers.findIndex((server) => sameServer(server, { host, port }));
  if (index >= 0) {
    delete restored.servers[secretKey(servers[index])];
    servers.splice(index, 1);
    return saveServers();
  }
}

export function collapsedFor(host, port) {
  const all = loadJson(COLLAPSED_KEY, {});
  const key = port === DEFAULT_PORT ? host : `${host}:${port}`;
  const set = new Set(Array.isArray(all[key]) ? all[key] : []);
  return {
    set,
    save() {
      all[key] = [...set];
      saveJson(COLLAPSED_KEY, all);
    },
  };
}
