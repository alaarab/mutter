import { MumbleClient } from './client.js';
import { AudioEngine, MICROPHONE_BLOCKED } from './audio.js';
import { ScreenShare, probeIce, turnHosts } from './share.js';
import { mountStage } from './stage.js';
import { mountRoom } from './room.js';
import { applyTheme } from './themes.js';
import { isVisible, setVisible } from './motion.js';
import { mountAppearance } from './appearance.js';
import { settings, saveSettings, servers, rememberServer, forgetServer, collapsedFor, certificateFor, rememberCertificate, credentialStorage, sameServer } from './store.js';
import { confirmCertificate } from './certificate.js';
import { DEFAULT_IMAGE_LIMIT, sanitize, imageToHtml, messageText, plainText, openViewer } from './chat.js';
import { DEFAULT_PORT } from '../src/mumble.js';
import { renderTree, refreshUser, presence, bindTreeKeyboard, updateUnread } from './tree.js';
import { MessageList, transcriptText, copyText } from './messages.js';
import { markdownToHtml } from './markdown.js';
import { renderMembers } from './members.js';
import { openPopover, closePopover, menuItem, profileCard, channelMenu, serverMenu } from './popovers.js';
import { $, el, avatar, colorFor, holdToTalk, initials } from './ui.js';
import { ICON, MARK } from './icons.js';

const DEFAULT_MESSAGE_LIMIT = 5000;
const QUOTE_MAX_CHARS = 300;
const COMPOSER_MAX_HEIGHT = 200;
const TOAST_MS = 3200;
const WARN_TOAST_MS = 6000;
const TOAST_FADE_MS = 300;
const MAX_TOASTS = 3;
const LOG_TAIL = 80;
const METER_FLOOR_DB = -70;
const METER_RANGE_DB = 60;
const MOUSE_BUTTON_AS_PTT_FROM = 3;

const client = new MumbleClient();
client.certificateTrust = confirmCertificate;
client.addEventListener('certificate-accepted', ({ detail }) => {
  try {
    rememberCertificate(detail);
  } catch {
    toast('The server certificate could not be saved. You may be asked to trust it again.', 'warn');
  }
});
const audio = new AudioEngine(client, settings);
const share = new ScreenShare(client, settings);
const ui = {
  scope: null,
  collapsed: null,
  target: null,
  profile: null,
  renderQueued: false,
  inSession: false,
  filter: '',
  unread: 0,
  recordingKey: false,
};
const wide = matchMedia('(min-width: 880px)');
window.mutter = { client, audio, share, settings, showTab };

function applyTextSize(px) {
  document.documentElement.style.setProperty('--text-size', `${px}px`);
}

function mountIcons() {
  const icons = {
    railAdd: 'plus',
    railSettings: 'settings',
    newChannelBtn: 'plus',
    voiceBtn: 'volume',
    screenBtn: 'screen',
    serverBtn: 'info',
    copyChatBtn: 'copy',
    membersBtn: 'users',
    imageBtn: 'plus',
    sendBtn: 'send',
    leaveBtn: 'leave',
    shareBtn: 'screen',
    muteBtn: 'mic',
    deafBtn: 'headphones',
    settingsClose: 'close',
    connectClose: 'close',
    vsLeave: 'leave',
  };
  for (const [id, icon] of Object.entries(icons)) {
    $(id).innerHTML = ICON[icon];
  }
  $('backBtn').prepend(el('span', { innerHTML: ICON.back }));
  $('shareBtn').append(el('span', { textContent: 'Share screen' }));
  document.querySelector('.search-icon').innerHTML = ICON.search;
  $('railHome').innerHTML = MARK;
  document.querySelector('.cap').innerHTML = MARK;
  for (const chevron of document.querySelectorAll('.chev')) {
    chevron.innerHTML = ICON.chevron;
  }
}

applyTheme(settings.theme, settings.appearance);
applyTextSize(settings.textSize);
mountIcons();
function updateCredentialStatus() {
  $('rememberLabel').textContent = credentialStorage.available ? 'Remember password securely' : 'Keep password for this session';
  $('turnCredentialHint').textContent = credentialStorage.available ? 'Credentials are saved in secure storage.' : 'Credentials stay in memory for this session.';
  $('credentialStatus').hidden = !credentialStorage.notice;
  $('credentialStatus').textContent = credentialStorage.notice;
}
updateCredentialStatus();
window.addEventListener('mutter-credential-storage', updateCredentialStatus);
const appearanceControls = mountAppearance({
  container: $('themes'), selector: $('appearance'), description: $('themeDescription'),
  settings, save: saveSettings,
});
const room = mountRoom({
  container: $('paneVoice'),
  client,
  audio,
  share,
  settings,
  canShare: ScreenShare.supported,
  canCamera: ScreenShare.cameraSupported,
  leave,
  onWatch: watchUser,
  onShare: () => $('shareBtn').click(),
  onUser: (tile, user) => openProfile(tile, user),
  onError: (text) => toast(text, 'warn'),
});
if (!AudioEngine.supported) {
  $('unsupported').hidden = false;
}

const messages = new MessageList($('messages'), {
  client,
  onImage: openViewer,
  onCopy: (message) => copy(messageText(message.html), 'Message copied'),
  onQuote: (message) => {
    // A private message must not be quoted to the whole channel.
    if (message.scope?.sessions) {
      if (!message.own && !message.senderScope) return;
      setScope(message.own ? message.scope : message.senderScope);
    }
    const input = $('chatInput');
    input.value = `> ${plainText(message.html).slice(0, QUOTE_MAX_CHARS)}\n${input.value}`;
    trackDraft();
    input.focus();
    autoGrowComposer();
  },
  onAuthor: (anchor, message) => withSender(message, (user) => openProfile(anchor, user)),
  onMessageUser: (message) => withSender(message, messageUser, message.senderScope),
  onMuteFor: (message) => withSender(message, (user) => {
    audio.setUserLocalMute(user.session, !user.localMute);
    toast(user.localMute ? `${user.name} muted for you` : `${user.name} unmuted`);
    scheduleRender();
  }),
});

function withSender({ senderSession, senderName }, action, scope = { sessions: [senderSession], name: senderName }) {
  const user = client.recipient(scope);
  if (user) {
    action(user);
  } else {
    toast(`${senderName} is no longer connected`);
  }
}

function applyLayout() {
  const desktop = wide.matches;
  document.body.dataset.layout = desktop ? 'desktop' : 'phone';
  document.body.dataset.members = desktop && settings.showMembers ? 'on' : 'off';
  $('membersBtn').classList.toggle('on', !!settings.showMembers);
  $('backBtn').hidden = desktop;
  if (desktop && document.body.dataset.tab === 'channels') {
    showTab('chat');
  }
  positionToasts();
}

function positionToasts() {
  const toasts = $('toasts');
  const main = $('main');
  if (wide.matches) {
    toasts.style.left = `${main.offsetLeft}px`;
    toasts.style.width = `${main.offsetWidth}px`;
  } else {
    toasts.style.left = '';
    toasts.style.width = '';
  }
}

function chatVisible() {
  const tab = document.body.dataset.tab;
  const chatTab = tab === 'chat' || (wide.matches && tab === 'channels');
  return ui.inSession && chatTab && !document.hidden;
}

function clearUnread() {
  ui.unread = 0;
  $('backBadge').hidden = true;
  updateUnread($('tree'), 0);
}

function showTab(name) {
  if (name === 'channels' && wide.matches) {
    name = 'chat';
  }
  const previous = document.body.dataset.tab;
  if (name !== 'screen') delete document.body.dataset.viewerChrome;
  document.body.dataset.tab = name;
  // Only now, because the voice view would ask for the cameras again while it is open.
  if (previous === 'voice' && name !== 'voice') {
    share.unwatchAllCameras();
  }
  $('serverBtn').classList.toggle('on', name === 'server');
  $('copyChatBtn').hidden = name !== 'chat';
  $('screenBtn').classList.toggle('on', name === 'screen');
  $('voiceBtn').classList.toggle('on', name === 'voice');
  if (name === 'voice') {
    room.render();
  }
  // The "New messages" line is there to be read, so it goes when the chat is left again.
  if (name !== 'chat' && !ui.unread) messages.clearUnread();
  if (chatVisible()) {
    clearUnread();
    $('messages').scrollTop = $('messages').scrollHeight;
  }
  renderChannelHead();
  if (name === 'server') {
    renderServerPane();
    serverLog.scrollTop = serverLog.scrollHeight;
  }
}

function toggleTab(name) {
  showTab(document.body.dataset.tab === name ? 'chat' : name);
}

wide.addEventListener('change', applyLayout);
$('backBtn').onclick = () => showTab('channels');
$('serverBtn').onclick = () => toggleTab('server');
async function copy(text, done) {
  if (await copyText(text)) {
    toast(done);
  } else {
    toast('Could not copy', 'warn');
  }
}

$('copyChatBtn').onclick = () => {
  const text = transcriptText(client.messages);
  if (text) {
    copy(text, 'Conversation copied');
  } else {
    toast('Nothing to copy yet');
  }
};
$('voiceBtn').onclick = () => toggleTab('voice');
$('screenBtn').onclick = () => toggleTab('screen');
$('railHome').onclick = () => showTab('chat');
$('membersBtn').onclick = () => {
  settings.showMembers = !settings.showMembers;
  saveSettings();
  applyLayout();
};
document.addEventListener('visibilitychange', () => {
  if (chatVisible()) {
    clearUnread();
  }
});

const serverLabel = (server) => (server.port === DEFAULT_PORT ? server.host : `${server.host}:${server.port}`);
const serverInitials = (server) => initials(server.host.replace(/\..*/, ''));

function renderSavedServers() {
  const list = $('savedServers');
  list.replaceChildren();
  list.hidden = !servers.length;
  for (const server of servers) {
    const picture = Object.assign(avatar(server.host, 'm'), { textContent: serverInitials(server) });
    const main = el(
      'button',
      { type: 'button', className: 'saved-main' },
      picture,
      el('span', { className: 'saved-text' }, el('strong', {}, serverLabel(server)), el('span', { className: 'sub' }, `as ${server.username}`))
    );
    main.onclick = () => {
      fillForm(server);
      connect(readForm());
    };
    const forget = el('button', { type: 'button', className: 'icon small', innerHTML: ICON.trash });
    forget.dataset.tip = 'Forget';
    forget.onclick = () => {
      if (sameServer(server, formEndpoint())) fillForm({});
      drafts.delete(draftKey(server));
      forgetServer(server.host, server.port);
      renderSavedServers();
      renderRail();
    };
    list.append(el('li', { className: 'saved-row' }, main, forget));
  }
}

function renderRail() {
  const rail = $('railServers');
  rail.replaceChildren();
  for (const server of servers) {
    const isActive = sameServer(server, ui.target);
    const isBusy = isActive && !client.isConnected && client.state !== 'disconnected';
    const button = el('button', {
      type: 'button',
      className: `rail-btn server${isActive ? ' on' : ''}${isBusy ? ' busy' : ''}`,
      textContent: serverInitials(server),
    });
    button.style.background = colorFor(server.host);
    button.dataset.tip = serverLabel(server);
    button.setAttribute('aria-label', serverLabel(server));
    button.onclick = () => {
      const alreadyThere = sameServer(server, ui.target) && client.state !== 'disconnected';
      if (alreadyThere) {
        if (client.isConnected) {
          showTab('chat');
        }
        return;
      }
      fillForm(server);
      connect(readForm());
    };
    rail.append(button);
  }
}

const formEndpoint = () => ({ host: $('host').value.trim(), port: Number($('port').value) || DEFAULT_PORT });
let passwordEndpoint;

function clearMovedPassword() {
  if (passwordEndpoint && !sameServer(passwordEndpoint, formEndpoint())) {
    $('password').value = '';
    $('remember').checked = false;
    passwordEndpoint = null;
  }
}

for (const id of ['host', 'port']) $(id).addEventListener('input', clearMovedPassword);
$('password').addEventListener('input', () => { passwordEndpoint = null; });

function fillForm(server) {
  $('host').value = server.host ?? '';
  $('port').value = server.port ?? DEFAULT_PORT;
  $('username').value = server.username ?? '';
  $('password').value = server.password ?? '';
  $('remember').checked = server.password !== undefined;
  passwordEndpoint = server.password !== undefined ? formEndpoint() : null;
}

function readForm() {
  clearMovedPassword();
  const endpoint = formEndpoint();
  if ($('password').value) passwordEndpoint = endpoint;
  return {
    ...endpoint,
    username: $('username').value.trim(),
    password: $('password').value || undefined,
    remember: $('remember').checked,
  };
}

function showConnect(open) {
  $('connect').hidden = !open;
  $('app').inert = open;
  $('connectClose').hidden = !ui.inSession;
  if (open) {
    $('host').focus();
  }
}

function showError(text) {
  $('error').hidden = !text;
  $('error').textContent = text ?? '';
}

let latestConnect = 0;

async function connect(target) {
  if (!target.host || !target.username) {
    return;
  }
  const attempt = ++latestConnect;
  if (client.state !== 'disconnected') {
    client.disconnect();
    await audio.stop();
    if (attempt !== latestConnect) {
      return;
    }
  }
  showError(null);
  ui.target = target;
  ui.collapsed = collapsedFor(target.host, target.port);
  rememberServer(target);
  renderSavedServers();
  renderRail();
  $('title').textContent = serverLabel(target);
  $('connectBtn').disabled = true;
  client.connect({ ...target, fingerprint: certificateFor(target.host, target.port) });
  if (!AudioEngine.supported || client.state === 'disconnected') {
    return;
  }
  const useTone = new URLSearchParams(location.search).get('source') === 'tone';
  try {
    await audio.start({ source: useTone ? 'tone' : undefined });
  } catch (error) {
    toast(`Audio failed: ${error.message}`, 'warn');
    client.diag('audio', `start failed: ${error.stack}`);
  }
}

function leave() {
  client.disconnect();
  audio.stop();
}

$('railAdd').onclick = () => {
  fillForm({ host: '', port: DEFAULT_PORT, username: servers[0]?.username ?? '' });
  showConnect(true);
};
function cancelAddServer() {
  showConnect(false);
  $('railAdd').focus({ preventScroll: true });
}

$('connectClose').onclick = cancelAddServer;
$('connectForm').addEventListener('submit', (event) => {
  event.preventDefault();
  connect(readForm());
});
$('leaveBtn').onclick = leave;
$('overlayLeave').onclick = leave;
renderSavedServers();
fillForm(servers[0] ?? { host: '', port: DEFAULT_PORT, username: '' });
renderRail();

const CONNECT_BUTTON_TEXT = {
  connecting: 'Connecting…',
  authenticating: 'Signing in…',
  reconnecting: 'Reconnecting…',
};

function renderConnectionState() {
  const state = client.state;
  const connected = state === 'connected';
  const waiting = !connected && state !== 'disconnected';
  const dotClass = connected ? 'on' : waiting ? 'wait' : '';
  $('dot').className = `dot ${dotClass}`;
  $('connectBtn').disabled = waiting;
  $('connectBtn').textContent = CONNECT_BUTTON_TEXT[state] ?? 'Connect';
  const voiceState = document.querySelector('.vp-state');
  voiceState.className = `vp-state${connected ? '' : waiting ? ' wait' : ' off'}`;
  voiceState.querySelector('.dot').className = `dot${dotClass ? ` ${dotClass}` : ''}`;
  $('vpState').textContent = connected ? (client.mediaState === 'ready' ? 'Voice connected' : 'Media paused')
    : waiting ? 'Connecting…' : 'Not connected';
  const channel = client.myChannel;
  const resume = $('resumeMedia');
  resume.hidden = client.mediaState !== 'paused' || !channel;
  if (!resume.hidden) {
    resume.textContent = `Resume in ${channel.name}`;
    resume.onclick = () => client.resumeMedia(channel);
  }
}

client.addEventListener('media', renderConnectionState);
client.addEventListener('users', renderConnectionState);
client.addEventListener('channels', renderConnectionState);

const drafts = new Map();
const draftKey = ({ host, port, username }) => JSON.stringify([host.toLowerCase(), port, username]);

function enterSession() {
  if (!ui.inSession) {
    ui.inSession = true;
    const draft = drafts.get(draftKey(ui.target));
    ui.otherDrafts = draft?.others ?? new Map();
    ui.scope = draft?.automatic ? null : draft?.scope ?? null;
    ui.draftChannel = draft?.automatic ? draft.scope : null;
    composer.value = draft?.text ?? '';
    autoGrowComposer();
    showConnect(false);
    messages.reset();
    for (const message of client.messages) {
      messages.append(message);
    }
    showTab('chat');
  }
  $('overlay').hidden = true;
  audio.resync();
  scheduleRender();
}

function exitSession() {
  audio.stop();
  if (ui.inSession) {
    const key = draftKey(ui.target);
    if (composer.value || ui.otherDrafts.size) {
      drafts.set(key, { ...currentDraft(), others: ui.otherDrafts });
    } else drafts.delete(key);
    composer.value = '';
    autoGrowComposer();
    ui.inSession = false;
    ui.scope = null;
    ui.draftChannel = null;
    $('pingPill').hidden = true;
    closePopover();
  }
  $('overlay').hidden = true;
  showConnect(true);
  $('subtitle').textContent = 'Not connected';
  $('memberList').replaceChildren();
  $('tree').replaceChildren();
}

client.addEventListener('state', () => {
  renderConnectionState();
  messages.refreshRetry();
  if (client.state === 'connected') {
    enterSession();
  } else if (client.state === 'reconnecting') {
    $('overlay').hidden = false;
    $('overlayText').textContent = `Reconnecting to ${ui.target?.host}…`;
  } else if (client.state === 'disconnected') {
    exitSession();
  }
  renderRail();
  renderPanels();
});
client.addEventListener('error', (event) => showError(event.detail));
window.addEventListener('online', () => client.networkReturned());
client.addEventListener('stats', () => {
  const ms = client.stats.tcpPingMs;
  $('pingPill').hidden = false;
  $('pingPill').textContent = `${ms} ms`;
  $('pingPill').classList.toggle('slow', ms > 150);
  renderServerPane();
});

function scheduleRender() {
  if (ui.renderQueued) {
    return;
  }
  ui.renderQueued = true;
  queueMicrotask(() => {
    ui.renderQueued = false;
    if (ui.inSession) {
      renderAll();
    }
  });
}

function renderAll() {
  const context = { ...treeContext(), roster: client.roster() };
  renderTree($('tree'), context);
  renderMembers($('memberList'), $('memberCount'), context);
  renderPanels();
  renderChannelHead();
  renderScope();
  renderServerPane();
  if (document.body.dataset.tab === 'voice') {
    room.render();
  }
  closeProfileOfTheGone();
  $('subtitle').textContent = `${client.users.size} online · in #${client.myChannel?.name ?? '—'}`;
}

client.addEventListener('channels', scheduleRender);
client.addEventListener('users', scheduleRender);
client.addEventListener('server', scheduleRender);
share.addEventListener('available', scheduleRender);
share.addEventListener('state', scheduleRender);
share.addEventListener('channelchange', () => toast('You stopped sharing', 'leave'));
for (const eventName of ['cameras', 'feed']) {
  share.addEventListener(eventName, () => {
    if (document.body.dataset.tab === 'voice') {
      room.render();
    }
  });
}

const isCurrentChannel = (channel) => channel.channelId === client.myChannel?.channelId;

function messageChannel(scope) {
  setScope(scope);
  showTab('chat');
}

function messageUser(user) {
  messageChannel(client.directScope(user));
  $('chatInput').focus();
}

function treeContext() {
  return {
    client,
    audio,
    share,
    collapsed: ui.collapsed?.set ?? new Set(),
    filter: ui.filter,
    unread: ui.unread,
    isCurrent: isCurrentChannel,
    onToggle: (channel) => {
      const collapsed = ui.collapsed.set;
      if (collapsed.has(channel.channelId)) {
        collapsed.delete(channel.channelId);
      } else {
        collapsed.add(channel.channelId);
      }
      ui.collapsed.save();
      renderTreeNow();
    },
    onJoin: (channel) => client.joinChannel(channel.channelId),
    onChannel: (row, channel) => openChannelMenu(row, channel),
    onUser: (row, user) => openProfile(row, user),
    onWatch: (user) => watchUser(user),
  };
}

function openChannelMenu(anchor, channel) {
  channelMenu(anchor, channel, { client, isCurrent: isCurrentChannel, setScope: messageChannel, newChannel });
}

function watchUser(user) {
  if (!share.available.has(user.session)) return;
  share.watch(user.session);
  showTab('screen');
}

function renderTreeNow() {
  renderTree($('tree'), treeContext());
}

bindTreeKeyboard($('tree'));
bindTreeKeyboard($('memberList'));

$('search').addEventListener('input', () => {
  ui.filter = $('search').value.trim().toLowerCase();
  renderTreeNow();
});
$('search').addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    $('search').value = '';
    ui.filter = '';
    renderTreeNow();
  }
});

function openProfile(anchor, user) {
  profileCard(anchor, user, {
    client,
    audio,
    share,
    presence: (someone) => presence(someone, treeContext()),
    showStats: (node) => {
      ui.profile = { session: user.session, name: user.name, stats: node };
      client.requestStats(user.session);
    },
    onMessage: messageUser,
    onWatch: watchUser,
    rerender: scheduleRender,
  });
}

// Their number goes to someone else, whose volume the card would then change.
function closeProfileOfTheGone() {
  const { profile } = ui;
  if (profile && client.users.get(profile.session)?.name !== profile.name) {
    ui.profile = null;
    if (profile.stats.isConnected) {
      closePopover();
    }
  }
}

function formatDuration(seconds) {
  if (seconds < 60) {
    return `${seconds}s`;
  }
  if (seconds < 3600) {
    return `${Math.round(seconds / 60)}m`;
  }
  return `${(seconds / 3600).toFixed(1)}h`;
}

client.addEventListener('user-stats', (event) => {
  const stats = event.detail;
  if (ui.profile?.session !== stats.session) {
    return;
  }
  const parts = [];
  if (stats.onlineSecs !== undefined) {
    parts.push(`Online ${formatDuration(stats.onlineSecs)}`);
  }
  if (stats.idleSecs) {
    parts.push(`idle ${formatDuration(stats.idleSecs)}`);
  }
  if (stats.bandwidth) {
    parts.push(`${Math.round(stats.bandwidth / 1000)} kbit/s`);
  }
  if (stats.tcpPackets !== undefined && !stats.udpPackets) {
    parts.push('TCP only');
  }
  ui.profile.stats.textContent = parts.join(' · ') || 'No stats';
});

client.addEventListener('talking', (event) => {
  const user = client.users.get(event.detail.session);
  if (user) {
    refreshUser(user, treeContext());
    if (document.body.dataset.tab === 'voice') room.refreshSpeaker(user);
  }
  renderTalkers();
  renderTalkers($('vsTalkers'));
});

// Electron has no window.prompt, so the desktop app needs a dialog of our own.
function newChannel(parent = client.myChannel?.channelId ?? 0) {
  $('channelName').value = '';
  $('channelForm').onsubmit = () => {
    const name = $('channelName').value.trim();
    if (name) {
      client.createChannel(parent, name, true);
    }
  };
  $('channelDialog').showModal();
}

$('channelCancelBtn').onclick = () => $('channelDialog').close();

$('newChannelBtn').onclick = () => newChannel();
$('serverHead').onclick = () => {
  if (ui.inSession) {
    serverMenu($('serverHead'), { showTab, newChannel, leave, copy, address: () => serverLabel(ui.target) });
  }
};

function setChannelHead(title, description, sub) {
  $('chatTitle').textContent = title;
  $('chanDesc').textContent = description;
  $('chanSub').textContent = sub;
}

function renderChannelHead() {
  const tab = document.body.dataset.tab;
  const isChat = tab === 'chat' || tab === 'channels';
  if (tab === 'server') {
    const address = ui.target ? serverLabel(ui.target) : '';
    setChannelHead('Server', address, address);
  } else if (tab === 'voice') {
    const channel = client.myChannel;
    const where = channel ? `#${channel.name} · ${client.usersIn(channel.channelId).length} here` : '';
    setChannelHead('Voice', where, where);
  } else if (tab === 'screen' && phoneViewer) {
    setChannelHead(`${phoneViewer.name}’s screen`, '', phoneViewer.status);
  } else if (tab === 'screen') {
    const available = [...share.available.keys()].filter((sender) => !share.watches.has(sender)).length;
    const parts = [];
    const watches = [...share.watches.values()];
    const connected = watches.filter((watch) => watch.state === 'connected').length;
    const failed = watches.filter((watch) => watch.state === 'failed').length;
    const settling = watches.length - connected - failed;
    const compactParts = share.sharing ? ['Sharing'] : [];
    if (watches.length > 1) {
      parts.push(`Watching ${connected}`);
      compactParts.push(`${connected} live`);
      if (settling) {
        parts.push(`${settling} connecting`);
        compactParts.push(`${settling} joining`);
      }
      if (failed) {
        parts.push(`${failed} failed`);
        compactParts.push(`${failed} failed`);
      }
    } else if (share.watching) {
      const watchedScreen = `${client.users.get(share.watching.sender)?.name ?? ''}’s screen`;
      parts.push(watchedScreen);
      compactParts.push(watchedScreen);
    }
    if (available) {
      parts.push(`${available} available`);
      compactParts.push(`${available} available`);
    }
    if (share.sharing) {
      parts.push('You’re sharing');
    }
    setChannelHead('Screen', parts.join(' · '), compactParts.join(' · '));
  } else {
    const channel = client.myChannel;
    setChannelHead(
      channel?.name ?? 'Chat',
      channel?.description ? plainText(channel.description) : '',
      client.isConnected ? `${client.users.size} online` : 'Not connected'
    );
  }
  document.querySelector('.chan-title .hash').style.display = isChat ? '' : 'none';
  document.querySelector('.chan-title .chev').style.display = isChat && client.isConnected ? '' : 'none';
}

$('titleBtn').onclick = () => {
  if (!client.isConnected) {
    return;
  }
  const tab = document.body.dataset.tab;
  if (tab !== 'chat' && tab !== 'channels') {
    showTab('chat');
    return;
  }
  const channel = client.myChannel;
  if (channel) {
    openChannelMenu($('titleBtn'), channel);
  }
};

function sendScope() {
  return ui.scope ?? ui.draftChannel ?? client.withChannelName({ channelId: client.myUser?.channelId });
}

function trackDraft() {
  if (!composer.value || ui.scope) ui.draftChannel = null;
  else ui.draftChannel ??= sendScope();
  renderScope();
}

function currentDraft() {
  return { text: composer.value, scope: composer.value ? sendScope() : null, automatic: !ui.scope };
}

function destinationKey(scope) {
  if (scope.sessions) return JSON.stringify(['user', scope.identity, scope.name]);
  return JSON.stringify([scope.treeId ?? null, scope.channelId ?? null, scope.name]);
}

function setScope(scope) {
  const previous = sendScope();
  if (composer.value) ui.otherDrafts.set(destinationKey(previous), currentDraft());
  ui.scope = scope && client.withChannelName(scope);
  ui.draftChannel = null;
  const key = destinationKey(sendScope());
  const draft = ui.otherDrafts.get(key);
  if (draft?.automatic) {
    ui.scope = null;
    ui.draftChannel = draft.scope;
  }
  composer.value = draft?.text ?? '';
  ui.otherDrafts.delete(key);
  autoGrowComposer();
  trackDraft();
}

function renderScope() {
  ui.scope &&= client.withChannelName(ui.scope);
  const scope = sendScope();
  const pill = $('scopePill');
  let title = scope.name ?? 'Chat';
  let kind = '';
  if (scope.sessions) {
    kind = 'dm';
  } else if (scope.treeId !== undefined) {
    title += ' +';
    kind = 'tree';
  }
  $('scopeName').textContent = title;
  pill.className = `scope ${kind}`;
  pill.hidden = !ui.otherDrafts?.size && !kind && scope.channelId === client.myChannel?.channelId && scope.name === client.myChannel?.name;
  $('chatInput').placeholder = client.unreachable(scope) ?? (kind === 'dm' ? `Message ${title}` : `Message #${title}`);
}

$('scopePill').onclick = () =>
  openPopover($('scopePill'), (popover) => {
    const current = client.myChannel;
    const scope = sendScope();
    const channelName = current?.name ?? 'channel';
    popover.append(el('h3', { className: 'mtitle', textContent: 'Send to' }));
    const actions = el('div', { className: 'actions' });
    actions.append(menuItem('message', `#${channelName}`, () => setScope(null), { on: !ui.scope }));
    actions.append(
      menuItem('channels', `#${channelName} and below`, () => setScope({ treeId: current?.channelId ?? 0 }), {
        on: scope.treeId === current?.channelId,
      })
    );
    if (scope.sessions) {
      actions.append(menuItem('close', `Stop messaging ${scope.name}`, () => setScope(null)));
    }
    for (const draft of ui.otherDrafts.values()) {
      actions.append(menuItem('message', `Draft for ${draft.scope.name}`, () => setScope(draft.scope)));
    }
    popover.append(actions, el('p', { className: 'hint', textContent: 'To message one person, click their name.' }));
  });

client.addEventListener('text', (event) => {
  if (!ui.inSession) {
    return;
  }
  const message = event.detail;
  if (!message.own && !message.scope?.system && !chatVisible()) {
    if (!ui.unread) messages.markUnreadFromHere();
    ui.unread++;
    $('backBadge').hidden = false;
    $('backBadge').textContent = ui.unread > 99 ? '99+' : String(ui.unread);
    updateUnread($('tree'), ui.unread);
  }
  messages.append(message);
});
client.addEventListener('text-failed', (event) => messages.markFailed(event.detail));
client.addEventListener('text-removed', (event) => messages.remove(event.detail.id));
client.addEventListener('text-delivery', (event) => messages.markDelivery(event.detail));

const composer = $('chatInput');

function autoGrowComposer() {
  composer.style.height = 'auto';
  composer.style.height = `${Math.min(composer.scrollHeight, COMPOSER_MAX_HEIGHT)}px`;
}

function sendComposer() {
  const text = composer.value.trim();
  if (!text) {
    return;
  }
  const html = markdownToHtml(text);
  if (client.sendText(html, sendScope())) {
    composer.value = '';
    trackDraft();
    autoGrowComposer();
  }
}

function imageDestination() {
  return { connection: client.connectionSignal, scope: sendScope() };
}

async function sendImage(file, { connection, scope } = imageDestination()) {
  if (!connection || connection.aborted) {
    toast('Connection changed. Photo not sent.', 'warn');
    return;
  }
  const problem = client.unreachable(scope);
  if (problem) {
    toast(problem, 'warn');
    return;
  }
  if (client.serverInfo.allowHtml === false) {
    toast('This server does not allow images.', 'warn');
    return;
  }
  // Preparing the image takes a moment, and it belongs to whoever was chosen when it began.
  try {
    const html = await imageToHtml(file, client.serverInfo.imageMessageLength || DEFAULT_IMAGE_LIMIT);
    if (!connection || connection.aborted) {
      toast('Connection changed. Photo not sent.', 'warn');
      return;
    }
    client.sendText(html, scope);
  } catch (error) {
    toast(error.message, 'warn');
  }
}

const firstImageFile = (files) => [...files].find((file) => file.type.startsWith('image/'));

composer.addEventListener('input', trackDraft);
composer.addEventListener('input', autoGrowComposer);
composer.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    $('chatForm').requestSubmit();
  }
});
composer.addEventListener('paste', (event) => {
  // Cells copied from a spreadsheet come with a picture of themselves.
  if (event.clipboardData.types.includes('text/plain')) return;
  const file = [...event.clipboardData.items].find((item) => item.type.startsWith('image/'))?.getAsFile();
  if (file) {
    event.preventDefault();
    sendImage(file);
  }
});
$('chatForm').addEventListener('submit', (event) => {
  event.preventDefault();
  sendComposer();
});
let pendingImage;
$('imageBtn').onclick = () => {
  pendingImage = imageDestination();
  $('imageInput').click();
};
$('imageInput').oncancel = () => { pendingImage = null; };
$('imageInput').onchange = () => {
  const file = $('imageInput').files[0];
  if (file && pendingImage) sendImage(file, pendingImage);
  pendingImage = null;
  $('imageInput').value = '';
};
// Without these the browser opens a file dropped beside the chat, away from Mutter.
const carriesFiles = (event) => event.dataTransfer.types.includes('Files');
window.addEventListener('dragover', (event) => {
  if (carriesFiles(event)) {
    event.preventDefault();
  }
});
window.addEventListener('drop', (event) => {
  if (!carriesFiles(event)) {
    return;
  }
  event.preventDefault();
  if (!event.target.closest('#paneChat')) {
    return;
  }
  const file = firstImageFile(event.dataTransfer.files);
  if (file) {
    sendImage(file);
  } else {
    toast('Only images can be sent', 'warn');
  }
});
$('viewer').onclick = () => {
  $('viewer').hidden = true;
};

function voiceSummary() {
  const parts = [client.stats.udp?.up ? `UDP through the bridge · ${client.stats.udp.rtt} ms` : 'TCP tunnel'];
  parts.push(client.wireFormat === 'protobuf' ? 'Mumble 1.5 packets' : 'legacy packets');
  if (client.stats.stalls) {
    parts.push(`${client.stats.stalls} delivery stalls`);
  }
  if (audio.stats.underruns) {
    parts.push(`${audio.stats.underruns} playback underruns`);
  }
  if (audio.stats.captureStalls) {
    parts.push(`${audio.stats.captureStalls} capture stalls`);
  }
  return parts.join(' · ');
}

function serverFacts() {
  const info = client.serverInfo;
  const version = info.version ?? {};
  const imageKb = Math.round((info.imageMessageLength ?? DEFAULT_IMAGE_LIMIT) / 1024);
  return [
    ['Server', `${version.release ?? 'Mumble'}${version.os ? ` on ${version.os}` : ''}`],
    ['People', `${client.users.size}${info.maxUsers ? ` of ${info.maxUsers}` : ''}`],
    ['Channels', String(client.channels.size)],
    ['Voice', voiceSummary()],
    ['Ping', client.stats.tcpPingMs ? `${client.stats.tcpPingMs} ms` : '…'],
    ['You', `${client.myUser?.name ?? ''} · session ${client.me ?? ''}`],
    ['Limits', `${info.messageLength === 0 ? 'Unlimited text' : `${info.messageLength ?? DEFAULT_MESSAGE_LIMIT} chars`}, images ${imageKb} KB${info.allowHtml === false ? ', no HTML' : ''}`],
  ];
}

function card(title, ...children) {
  return el('div', { className: 'card' }, el('h3', { textContent: title }), ...children);
}

function logText() {
  return client.log.map((entry) => `${entry.date.toISOString()} [${entry.tag}] ${entry.message}`).join('\n');
}

const copyLog = () => copy(logText(), 'Log copied');

const isAtEnd = (box) => box.scrollHeight - box.scrollTop - box.clientHeight < 8;

// Writing the same text again would still undo a selection made to copy it.
function setText(node, text) {
  if (node.textContent !== text) {
    node.textContent = text;
  }
}

// Follows the newest line, unless someone has scrolled up to read.
function showLog(box, text) {
  const follow = isAtEnd(box);
  setText(box, text || 'Nothing yet.');
  if (follow) {
    box.scrollTop = box.scrollHeight;
  }
}

let shownWelcome = null;
const serverWelcome = el('div', { className: 'card' });
const serverFactList = el('dl', { className: 'kv' });
const serverFactValues = new Map();
const serverLog = el('pre', { className: 'diag' });
const serverLogCopy = el('button', { type: 'button', className: 'ghost', textContent: 'Copy log', onclick: copyLog });
$('serverPane').append(
  serverWelcome,
  card('Connection', serverFactList),
  card('Log', serverLog, el('div', { className: 'row', style: 'margin-top:8px' }, serverLogCopy))
);

function renderServerPane() {
  if (document.body.dataset.tab !== 'server') {
    return;
  }
  const title = ui.target ? serverLabel(ui.target) : '';
  const { welcomeText = '' } = client.serverInfo;
  // Kept while it stays the same, since an image in it may have been loaded.
  if (shownWelcome?.title !== title || shownWelcome.welcomeText !== welcomeText) {
    shownWelcome = { title, welcomeText };
    const text = el('div', { className: 'welcome' });
    text.append(sanitize(welcomeText));
    serverWelcome.replaceChildren(el('h3', { textContent: title }), ...(welcomeText ? [text] : []));
  }
  for (const [key, value] of serverFacts()) {
    if (!serverFactValues.has(key)) {
      serverFactValues.set(key, el('dd'));
      serverFactList.append(el('dt', { textContent: key }), serverFactValues.get(key));
    }
    setText(serverFactValues.get(key), value);
  }
  const recent = client.log
    .slice(-LOG_TAIL)
    .map((entry) => `${entry.date.toLocaleTimeString([], { hour12: false })} [${entry.tag}] ${entry.message}`)
    .join('\n');
  showLog(serverLog, recent);
}

client.addEventListener('log', () => {
  if (document.body.dataset.tab === 'server') {
    scheduleRender();
  }
  renderDiagnostics();
});

const TRANSMIT_STATUS = {
  vad: () => 'Voice activity',
  ptt: () => 'Push to talk',
  continuous: () => 'Always on',
};

function renderMePanel() {
  const me = client.myUser;
  const displayName = me?.name ?? ui.target?.username ?? '?';
  const picture = avatar(displayName, 'l');
  picture.id = 'meAvatar';
  picture.classList.add('presence', me ? presence(me, treeContext())[1] : 'invisible');
  picture.append(el('span', { className: 'sdot' }));
  if (audio.isTransmitting && !audio.muted) {
    picture.classList.add('speaking');
  }
  $('meAvatar').replaceWith(picture);
  $('meName').textContent = me?.name ?? ui.target?.username ?? '—';
  const status = $('meStatus');
  status.className = 'sub';
  if (audio.captureError) {
    status.textContent = audio.captureError;
    status.classList.add('warn');
  } else if (audio.deafened) {
    status.textContent = 'Deafened';
  } else if (audio.muted) {
    status.textContent = 'Muted';
  } else if (client.mediaState === 'restoring') {
    status.textContent = 'Restoring channel…';
  } else if (client.mediaState === 'paused') {
    status.textContent = 'Media paused';
  } else {
    status.textContent = TRANSMIT_STATUS[settings.transmitMode]?.() ?? '';
  }
}

function microphoneStatus() {
  if (!audio.captureError) {
    return '';
  }
  const advice = audio.captureError === MICROPHONE_BLOCKED ? ' Check the site permissions in the address bar.' : '';
  return `${audio.captureError}.${advice}`;
}

function renderPanels() {
  $('meChannel').textContent = client.myChannel?.name ?? '—';
  renderMePanel();
  for (const button of [$('muteBtn'), $('vsMute')]) {
    button.innerHTML = ICON[audio.muted ? 'micOff' : 'mic'];
    button.classList.toggle('active', audio.muted);
    button.dataset.tip = audio.muted ? 'Unmute' : 'Mute';
  }
  $('voiceStrip').hidden = !client.isConnected;
  $('voiceBtn').hidden = !client.isConnected;
  $('vsChan').textContent = client.myChannel?.name ?? '';
  renderTalkers($('vsTalkers'));
  $('deafBtn').innerHTML = ICON[audio.deafened ? 'headphonesOff' : 'headphones'];
  $('deafBtn').classList.toggle('active', audio.deafened);
  $('deafBtn').dataset.tip = audio.deafened ? 'Undeafen' : 'Deafen';
  $('pttBtn').hidden = settings.transmitMode !== 'ptt';
  const keyHint = ` · ${keyLabel(settings.pttKey)}`;
  $('pttBtn').textContent = `Hold to talk${keyHint}`;
  room.updateTalk(keyHint);
  $('pttBtn').classList.toggle('active', audio.pttPressed);
  $('meter').hidden = settings.transmitMode === 'ptt';
  $('meterFill').classList.toggle('open', audio.isTransmitting);
  $('meter').classList.toggle('muted', audio.muted);
  $('micStatus').textContent = microphoneStatus();
  $('shareBtn').classList.toggle('active', !!share.sharing);
  $('shareBtn').innerHTML = `${ICON[share.sharing ? 'screenOff' : 'screen']}<span>${share.sharing ? 'Stop sharing' : 'Share screen'}</span>`;
  const screenLive = !!(share.watches.size || share.available.size || share.sharing);
  $('screenBtn').hidden = !screenLive;
  renderTalkers();
}

function renderTalkers(box = $('talkers')) {
  box.replaceChildren();
  const talking = [...client.users.values()].filter(
    (user) => user.talking || (user.session === client.me && audio.isTransmitting && !audio.muted)
  );
  if (!talking.length) {
    return;
  }
  const stack = el('span', { className: 'stack', ariaHidden: 'true' });
  for (const user of talking.slice(0, 4)) {
    stack.append(avatar(user.name, 'xs'));
  }
  const names = talking.map((user) => (user.session === client.me ? 'you' : user.name)).join(', ');
  box.append(stack, el('span', { className: 'names', textContent: names }));
}

function refreshMe() {
  renderPanels();
  if (client.myUser) {
    refreshUser(client.myUser, treeContext());
  }
  if (document.body.dataset.tab === 'voice') {
    if (client.myUser) room.refreshSpeaker(client.myUser);
    room.renderControls();
  }
}

audio.addEventListener('state', refreshMe);
audio.addEventListener('selfstate', () => saveSettings());
audio.addEventListener('transmit', refreshMe);
client.addEventListener('media', refreshMe);

const meterPercent = (db) => Math.max(0, Math.min(100, ((db - METER_FLOOR_DB) / METER_RANGE_DB) * 100));

function thresholdLabel() {
  return `${Math.round(audio.thresholdDb)} dB${settings.autoSensitivity ? ' auto' : ''}`;
}

function floorHint() {
  if (settings.autoSensitivity) {
    return `Room noise is about ${Math.round(audio.noiseFloorDb)} dB; the gate opens 12 dB above it and follows the room.`;
  }
  return 'Fixed threshold. Turn on automatic sensitivity to follow the room.';
}

audio.addEventListener('level', () => {
  const level = meterPercent(audio.inputLevelDb);
  const mark = meterPercent(audio.thresholdDb);
  $('meterFill').style.width = `${level}%`;
  $('meterMark').style.left = `${mark}%`;
  $('meterMark').hidden = settings.transmitMode !== 'vad';
  if (!$('settings').hidden) {
    $('sMeterFill').style.width = `${level}%`;
    $('sMeterMark').style.left = `${mark}%`;
    $('thresholdLabel').textContent = thresholdLabel();
    $('floorHint').textContent = floorHint();
  }
});

for (const id of ['muteBtn', 'vsMute']) {
  $(id).onclick = () => audio.setMuted(!audio.muted);
}
$('deafBtn').onclick = () => audio.setDeafened(!audio.deafened);
$('vsLeave').onclick = leave;
$('vsGo').onclick = () => showTab('voice');
$('vpGo').onclick = () => showTab('voice');
holdToTalk($('pttBtn'), audio);

const TYPING_PATTERN = /^(Key|Digit|Numpad|Space|Backquote|Minus|Equal|Bracket|Semicolon|Quote|Comma|Period|Slash|Backslash|Enter|Backspace)/;

function isTypingIn(event) {
  return /^(input|textarea|select)$/i.test(event.target.tagName) || event.target.isContentEditable;
}

function isPlainKey(code) {
  return TYPING_PATTERN.test(code);
}

function keyLabel(code) {
  if (!code) {
    return '—';
  }
  if (/^Mouse\d$/.test(code)) {
    return `Mouse ${code.slice(5)}`;
  }
  return code
    .replace(/^Key|^Digit/, '')
    .replace(/^Control(Left|Right)$/, '$1 Ctrl')
    .replace(/^Shift(Left|Right)$/, '$1 Shift')
    .replace(/^Alt(Left|Right)$/, '$1 Alt')
    .replace(/^Meta(Left|Right)$/, '$1 Meta')
    .replace(/^Backquote$/, '`')
    .replace(/([a-z])([A-Z])/g, '$1 $2');
}

function setPttKey(code) {
  audio.setPTT(false);
  settings.pttKey = code;
  renderPanels();
  saveSettings();
  endKeyRecording();
}

function endKeyRecording() {
  ui.recordingKey = false;
  $('pttKeyBtn').classList.remove('recording');
  if (isVisible($('settings'))) renderSettings();
}

window.addEventListener('keydown', (event) => {
  if (ui.recordingKey) {
    event.preventDefault();
    if (event.key === 'Escape') {
      endKeyRecording();
    } else {
      setPttKey(event.code);
    }
    return;
  }
  if (event.key === 'Escape') {
    $('viewer').hidden = true;
    if (!$('settings').hidden) {
      toggleSettings(false);
    } else if (ui.inSession && !$('connect').hidden) {
      cancelAddServer();
    }
    return;
  }
  if (event.defaultPrevented) return;
  const isStillTalking = event.repeat && audio.pttPressed;
  if (!isStillTalking && (event.code === 'Space' || event.code === 'Enter')) {
    // A button reached with the keyboard keeps its own key. After a mouse click the key still talks.
    const control = event.target.closest?.('button, a[href], summary, [role="button"]');
    if (control && control !== $('pttBtn') && control.matches(':focus-visible')) return;
  }
  const blockedByTyping = isTypingIn(event) && isPlainKey(event.code) && !isStillTalking;
  if (event.code === settings.pttKey && ui.inSession && !blockedByTyping) {
    event.preventDefault();
    if (!event.repeat) {
      audio.setPTT(true, 'keyboard');
    }
  }
});
window.addEventListener('keyup', (event) => {
  if (audio.pttSource === 'keyboard' && (event.code === settings.pttKey || event.key === 'Meta')) {
    event.preventDefault();
    audio.setPTT(false);
  }
});
window.addEventListener('mousedown', (event) => {
  const code = `Mouse${event.button}`;
  if (ui.recordingKey && event.button >= MOUSE_BUTTON_AS_PTT_FROM) {
    event.preventDefault();
    setPttKey(code);
    return;
  }
  if (code === settings.pttKey && ui.inSession) {
    event.preventDefault();
    audio.setPTT(true);
  }
});
window.addEventListener('mouseup', (event) => {
  if (`Mouse${event.button}` === settings.pttKey) {
    // Otherwise a browser goes back a page, and the call ends.
    event.preventDefault();
    if (audio.pttPressed) audio.setPTT(false);
  }
});
window.addEventListener('contextmenu', (event) => {
  if (settings.pttKey === 'Mouse2') {
    event.preventDefault();
  }
});
window.addEventListener('blur', () => audio.setPTT(false));

$('shareBtn').hidden = !ScreenShare.supported;
$('shareBtn').onclick = async () => {
  if (share.sharing) {
    share.stop();
    return;
  }
  try {
    const connection = client.connectionSignal;
    const channelId = client.myUser?.channelId;
    const permissionError = await globalThis.mutterScreenCapture?.getPermissionError?.().catch(() => null);
    if (!client.isConnected || connection !== client.connectionSignal || channelId !== client.myUser?.channelId) return;
    if (permissionError) {
      toast(permissionError, 'warn');
      return;
    }
    await share.start();
  } catch (error) {
    const permissionError = await globalThis.mutterScreenCapture?.getPermissionError?.().catch(() => null);
    if (permissionError) {
      toast(permissionError, 'warn');
    } else if (error.name !== 'NotAllowedError') {
      toast(`Can't share: ${error.message}`, 'warn');
    }
  }
};
let phoneViewer = null;
const viewerControls = document.createElement('div');
viewerControls.className = 'viewer-controls';
$('voiceBtn').parentNode.after(viewerControls);
mountStage({
  share, client, stage: $('stage'), tabs: [$('screenBtn')], showTab, toast, wide, viewerControls,
  applySink: (element) => audio.applySink(element),
  onViewerChange(viewer) {
    phoneViewer = viewer;
    if (document.body.dataset.tab === 'screen') renderChannelHead();
  },
});

let settingsAnchor = null;
function toggleSettings(open = !isVisible($('settings'))) {
  if (open) settingsAnchor = document.activeElement;
  setVisible($('settings'), open, 'sheet');
  if (open) {
    renderSettings();
    $('settingsClose').focus({ preventScroll: true });
  } else {
    endKeyRecording();
    settingsAnchor?.focus({ preventScroll: true });
  }
}

$('railSettings').onclick = () => toggleSettings();
$('settingsClose').onclick = () => toggleSettings(false);

function bindSegmented(id, value, onChange) {
  for (const button of $(id).querySelectorAll('button')) {
    button.classList.toggle('on', button.dataset.value === String(value));
    button.setAttribute('aria-pressed', String(button.dataset.value === String(value)));
    button.onclick = () => {
      onChange(button.dataset.value);
      saveSettings();
      renderSettings();
    };
  }
}

const TRANSMIT_HINT = {
  vad: () => `Opens the mic when it hears you. ${keyLabel(settings.pttKey)} talks too.`,
  ptt: () => `Hold ${keyLabel(settings.pttKey)} or the button.`,
  continuous: () => 'Always sending while unmuted.',
};

const NOISE_HINT = {
  off: () => 'Only the browser’s own echo cancellation.',
  light: () => 'Spectral suppressor, −10 dB on steady hiss, fans and hum.',
  strong: () => 'Spectral suppressor at −22 dB plus a keyboard-click ducker.',
  neural: () =>
    `RNNoise, the neural denoiser Mumble desktop uses: removes hiss, fans, keyboards and babble and tells the voice gate what is speech.${
      audio.neural === false ? ' Not available here — falling back to Strong.' : ''
    }`,
};

$('pttKeyBtn').onclick = () => {
  ui.recordingKey = !ui.recordingKey;
  $('pttKeyBtn').classList.toggle('recording', ui.recordingKey);
  $('pttKeyBtn').textContent = ui.recordingKey ? 'Press a key…' : keyLabel(settings.pttKey);
};

function renderSettings() {
  bindSegmented('transmitMode', settings.transmitMode, (value) => {
    audio.setTransmitMode(value);
  });
  $('transmitHint').textContent = TRANSMIT_HINT[settings.transmitMode]();
  if (!ui.recordingKey) {
    $('pttKeyBtn').textContent = keyLabel(settings.pttKey);
  }
  bindSegmented('bitrate', settings.bitrate, (value) => audio.setBitrate(Number(value)));
  bindSegmented('noiseSuppression', settings.noiseSuppression, (value) => audio.setNoiseSuppression(value));
  $('procEcho').checked = settings.processing.echo !== false;
  $('procNoise').checked = !!settings.processing.noise;
  $('procGain').checked = settings.processing.gain !== false;
  $('noiseHint').textContent = NOISE_HINT[settings.noiseSuppression]?.() ?? '';
  bindSegmented('textSize', settings.textSize, (value) => {
    settings.textSize = Number(value);
    applyTextSize(value);
  });
  $('autoSens').checked = settings.autoSensitivity;
  $('threshold').value = settings.autoSensitivity ? Math.round(audio.thresholdDb) : settings.vadThresholdDb;
  $('threshold').disabled = settings.autoSensitivity;
  $('thresholdLabel').textContent = thresholdLabel();
  appearanceControls.render();
  $('stunUrl').value = settings.stun ?? '';
  $('turnUrl').value = settings.turn.url;
  $('turnUser').value = settings.turn.username;
  $('turnPass').value = settings.turn.credential;
  $('shareAudio').checked = settings.shareAudio !== false;
  renderDevices();
  renderPanels();
}

function fillDeviceSelect(select, devices, fallbackLabel, chosen) {
  const genericName = fallbackLabel.replace(/^(Default|System) /, '');
  select.replaceChildren(
    el('option', { value: '', textContent: fallbackLabel }),
    ...devices.map((device, index) => el('option', { value: device.deviceId, textContent: device.label || `${genericName} ${index + 1}` }))
  );
  select.value = devices.some((device) => device.deviceId === chosen) ? chosen : '';
}

function outputStatus(outputs) {
  if (!AudioEngine.canPickOutput) {
    return 'This browser always uses the system default. Chrome and Edge can choose.';
  }
  if (outputs.some((device) => device.label)) {
    return 'Voice and a shared screen’s audio both follow this.';
  }
  return 'Allow the microphone once and the device names appear here.';
}

let deviceRender = 0;

async function renderDevices() {
  const request = ++deviceRender;
  $('outSelect').disabled = !AudioEngine.canPickOutput;
  const devices = await audio.devices();
  if (request !== deviceRender) return;
  const inputs = devices.filter(device => device.kind === 'audioinput');
  const outputs = devices.filter(device => device.kind === 'audiooutput');
  fillDeviceSelect($('micSelect'), inputs, 'Default microphone', settings.inputDeviceId);
  fillDeviceSelect($('outSelect'), outputs, 'System default', settings.outputDeviceId);
  $('outStatus').textContent = outputStatus(outputs);
}

navigator.mediaDevices?.addEventListener?.('devicechange', () => {
  if (!$('settings').hidden) {
    renderDevices();
  }
});

for (const [id, key] of [
  ['procEcho', 'echo'],
  ['procNoise', 'noise'],
  ['procGain', 'gain'],
]) {
  $(id).onchange = async () => {
    await audio.setProcessing({ [key]: $(id).checked });
    saveSettings();
  };
}
$('autoSens').onchange = () => {
  settings.autoSensitivity = $('autoSens').checked;
  saveSettings();
  renderSettings();
};
$('threshold').oninput = () => {
  settings.vadThresholdDb = Number($('threshold').value);
  saveSettings();
  $('thresholdLabel').textContent = `${settings.vadThresholdDb} dB`;
};
$('micSelect').onchange = async () => {
  await audio.setInputDevice($('micSelect').value);
  saveSettings();
};
$('outSelect').onchange = async () => {
  await audio.setOutputDevice($('outSelect').value);
  saveSettings();
};
audio.addEventListener('output', () => {
  document.querySelectorAll('video.remote').forEach((video) => audio.applySink(video));
});

for (const [id, key] of [
  ['turnUrl', 'url'],
  ['turnUser', 'username'],
  ['turnPass', 'credential'],
]) {
  $(id).onchange = () => {
    const value = $(id).value.trim();
    if (key === 'url' && settings.turn.url && turnHosts(settings.turn.url) !== turnHosts(value)) {
      $('turnUser').value = settings.turn.username = '';
      $('turnPass').value = settings.turn.credential = '';
    }
    settings.turn[key] = value;
    saveSettings();
  };
}
$('stunUrl').onchange = () => {
  settings.stun = $('stunUrl').value.trim();
  saveSettings();
};
$('shareAudio').onchange = () => {
  share.setShareAudio($('shareAudio').checked);
  saveSettings();
};

function iceVerdict(result) {
  const has = (type) => type in result.types;
  if (!has('host')) {
    return 'Something is blocking WebRTC entirely in this browser.';
  }
  if (!has('srflx') && !has('relay')) {
    return 'No public address: UDP to the STUN server is blocked here, so you can only reach people on the same network. A relay on port 443 would get through.';
  }
  if (has('relay')) {
    return 'Fine. Even a network that blocks direct connections has the relay to fall back on.';
  }
  return 'Direct connections should work unless the other end is also behind a strict NAT. Without a relay there is no fallback if they are.';
}

$('iceTest').onclick = async () => {
  const output = $('iceResult');
  output.hidden = false;
  output.textContent = 'Gathering…';
  $('iceTest').disabled = true;
  const result = await probeIce(settings);
  $('iceTest').disabled = false;
  const has = (type) => type in result.types;
  const relayLine = has('relay') ? 'yes' : result.turn ? 'no — the relay did not answer' : 'not configured';
  const lines = [
    `local address        ${has('host') ? 'yes' : 'no'}`,
    `public address       ${has('srflx') ? `yes — ${result.types.srflx}` : 'no'}`,
    `relay                ${relayLine}`,
    `gathering            ${result.how} in ${result.seconds}s`,
  ];
  if (result.error) {
    lines.push(`error                ${result.error}`);
  }
  lines.push('', iceVerdict(result));
  output.textContent = lines.join('\n');
  client.diag('share', `connection test — ${Object.keys(result.types).join(', ') || 'nothing gathered'}`);
};

function renderDiagnostics() {
  const log = $('diag');
  if (log.hidden) {
    return;
  }
  showLog(log, logText());
}

$('diagBtn').onclick = () => {
  const log = $('diag');
  log.hidden = !log.hidden;
  $('diagBtn').textContent = log.hidden ? 'Show log' : 'Hide log';
  renderDiagnostics();
  log.scrollTop = log.scrollHeight;
};
$('diagCopy').onclick = copyLog;

const TOAST_ICONS = { join: 'userPlus', leave: 'userMinus', move: 'join', warn: 'warn', info: 'info' };

function toast(text, kind = 'info') {
  const icon = TOAST_ICONS[kind] ?? 'info';
  const element = el('div', { className: `toast ${kind}`, innerHTML: ICON[icon] }, el('span', { textContent: text }));
  if (kind === 'warn') {
    element.setAttribute('role', 'alert');
  }
  $('toasts').append(element);
  setTimeout(
    () => {
      element.classList.add('out');
      setTimeout(() => element.remove(), TOAST_FADE_MS);
    },
    kind === 'warn' ? WARN_TOAST_MS : TOAST_MS
  );
  while ($('toasts').children.length > MAX_TOASTS) {
    $('toasts').firstChild.remove();
  }
}

client.addEventListener('notice', ({ detail: { text, kind } }) => {
  if (chatVisible() && ['join', 'leave', 'move'].includes(kind)) return;
  toast(text, kind);
});

applyLayout();
showTab('chat');
showConnect(true);
renderPanels();
if (location.hash === '#auto' && servers[0]) {
  connect({ ...servers[0], remember: servers[0].password !== undefined });
}
