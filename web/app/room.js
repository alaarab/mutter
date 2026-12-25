import { ICON } from './icons.js';
import { el, avatar, colorFor, clickWithoutBubbling, holdToTalk } from './ui.js';
import { presence, STATUS_CLASSES } from './tree.js';

function statusGlyph(statusClass) {
  switch (statusClass) {
    case 'muted':
      return ICON.micOff;
    case 'deaf':
      return ICON.headphonesOff;
    default:
      return '';
  }
}

function barButton(icon, tip) {
  const button = el('button', { type: 'button', className: 'icon', innerHTML: ICON[icon] });
  button.dataset.tip = tip;
  return button;
}

export function mountRoom({ container, client, audio, share, settings, canShare, canCamera, leave, onShare, onWatch, onUser, onError }) {
  const context = { client, audio, share };
  const tiles = new Map();
  const grid = el('div', { className: 'room-grid' });
  const hint = el('p', { className: 'room-hint', hidden: true });
  const talk = el('button', { type: 'button', className: 'room-talk', textContent: 'Hold to talk' });
  const keyHint = el('span', { className: 'room-key' });
  talk.append(keyHint);
  const mute = barButton('mic', 'Mute');
  const deafen = barButton('headphones', 'Deafen');
  const camera = barButton('video', 'Camera');
  const flip = barButton('flip', 'Switch camera');
  const screen = barButton('screen', 'Share screen');
  const hangup = barButton('leave', 'Disconnect');
  hangup.classList.add('danger');
  const bar = el('div', { className: 'room-bar' }, talk, mute, deafen, camera, flip, screen, hangup);
  grid.append(hint);
  container.append(grid, bar);

  mute.onclick = () => audio.setMuted(!audio.muted);
  deafen.onclick = () => audio.setDeafened(!audio.deafened);
  camera.onclick = () => {
    if (share.camera) {
      share.stopCamera();
      return;
    }
    share.startCamera().catch((error) => onError(`Camera: ${error.message}`));
  };
  flip.onclick = () => share.flipCamera().catch((error) => onError(`Camera: ${error.message}`));
  screen.onclick = onShare;
  hangup.onclick = leave;
  holdToTalk(talk, audio);

  function tintFor(name) {
    const tints = ['--accent', '--secondary', '--streaming', '--online', '--away', '--whisper'];
    let hash = 0;
    for (const character of name ?? '') {
      hash = (hash * 31 + character.codePointAt(0)) >>> 0;
    }
    return `var(${tints[hash % tints.length]})`;
  }

  function makeTile(user) {
    const freshUser = () => client.users.get(user.session) ?? user;
    const picture = avatar(user.name, 'xl');
    picture.style.removeProperty('background');
    const name = el('span', { className: 'room-name' }, el('span', { className: 'glyph' }), el('span', { className: 'text' }));
    const live = el('span', { className: 'room-live', textContent: 'LIVE', hidden: true });
    const profile = el('button', { type: 'button', className: 'room-profile' });
    const watch = el('button', { type: 'button', className: 'room-watch', hidden: true });
    clickWithoutBubbling(watch, () => onWatch(freshUser()));
    const tile = el('div', { className: 'room-tile' }, picture, live, name, profile, watch);
    tile.dataset.name = user.name;
    tile.style.setProperty('--tile', colorFor(user.name));
    tile.style.setProperty('--tile-tint', tintFor(user.name));
    profile.onclick = () => onUser(profile, freshUser());
    return tile;
  }

  function updatePresence(tile, user) {
    const isMe = user.session === client.me;
    const [, statusClass] = presence(user, context);
    tile.classList.remove(...STATUS_CLASSES);
    tile.classList.add(statusClass);
    tile.classList.toggle('me', isMe);
    const picture = tile.querySelector('.avatar');
    picture.classList.remove(...STATUS_CLASSES);
    picture.classList.add('presence', statusClass);
    tile.querySelector('.room-name .glyph').innerHTML = statusGlyph(statusClass);
  }

  function updateTile(tile, user) {
    const isMe = user.session === client.me;
    updatePresence(tile, user);
    tile.querySelector('.room-name .text').textContent = isMe ? `${user.name} (you)` : user.name;
    tile.querySelector('.room-profile').setAttribute('aria-label', user.name);
    tile.querySelector('.room-live').hidden = !isMe || !share.sharing;
    const watch = tile.querySelector('.room-watch');
    const state = share.watches.get(user.session)?.state;
    watch.hidden = isMe || !(state || share.available.has(user.session));
    const connected = state === 'connected';
    const retry = ['failed', 'disconnected', 'closed'].includes(state);
    const label = !state ? 'Watch screen' : retry ? 'Retry' : connected ? 'Watching' : 'Connecting…';
    if (watch.textContent !== label) {
      watch.classList.toggle('watching', connected);
      watch.classList.toggle('connecting', label === 'Connecting…');
      watch.innerHTML = connected ? ICON.check : ICON.screen;
      watch.append(label);
    }
    watch.setAttribute('aria-label', `${label}: ${user.name}`);
    showCamera(tile, isMe ? share.camera?.stream : share.feeds.get(user.session)?.stream, isMe);
  }

  function showCamera(tile, stream, mirrored) {
    const playing = !!stream?.getVideoTracks().length;
    let video = tile.querySelector('video');
    if (playing) {
      if (!video) {
        video = el('video', { autoplay: true, playsInline: true, muted: true });
        tile.prepend(video);
      }
      if (video.srcObject !== stream) {
        video.srcObject = stream;
      }
      video.classList.toggle('mirror', mirrored);
    } else {
      video?.remove();
    }
    tile.classList.toggle('video', playing);
  }

  function followCameras(users) {
    const inChannel = new Set(users.map((user) => user.session));
    for (const sender of share.cameras.keys()) {
      if (inChannel.has(sender) && sender !== client.me) {
        share.watchCamera(sender);
      }
    }
    for (const sender of [...share.feeds.keys()]) {
      if (!inChannel.has(sender)) {
        share.unwatchCamera(sender);
      }
    }
  }

  function placeInOrder(ordered) {
    ordered.forEach((tile, index) => {
      if (grid.children[index] !== tile) {
        grid.insertBefore(tile, grid.children[index] ?? null);
      }
    });
  }

  function render() {
    const channel = client.myChannel;
    const users = channel && client.isConnected ? client.usersIn(channel.channelId) : [];
    users.sort((a, b) => (b.session === client.me) - (a.session === client.me));
    const seen = new Set();
    const ordered = [];
    for (const user of users) {
      let tile = tiles.get(user.session);
      // The server gives a session number to other people, whose initials and colours differ.
      if (tile?.dataset.name !== user.name) {
        tile?.remove();
        tile = makeTile(user);
        tiles.set(user.session, tile);
      }
      updateTile(tile, user);
      ordered.push(tile);
      seen.add(user.session);
    }
    for (const [session, tile] of tiles) {
      if (!seen.has(session)) {
        tile.remove();
        tiles.delete(session);
      }
    }
    placeInOrder(ordered);
    followCameras(users);
    grid.dataset.count = String(users.length);
    hint.hidden = users.length !== 1;
    hint.textContent = channel ? `Only you in #${channel.name} so far.` : '';
    renderControls();
  }

  function renderControls() {
    talk.hidden = settings.transmitMode !== 'ptt';
    talk.classList.toggle('active', audio.pttPressed);
    mute.innerHTML = ICON[audio.muted ? 'micOff' : 'mic'];
    mute.classList.toggle('active', audio.muted);
    mute.dataset.tip = audio.muted ? 'Unmute' : 'Mute';
    deafen.innerHTML = ICON[audio.deafened ? 'headphonesOff' : 'headphones'];
    deafen.classList.toggle('active', audio.deafened);
    deafen.dataset.tip = audio.deafened ? 'Undeafen' : 'Deafen';
    camera.hidden = !canCamera;
    camera.innerHTML = ICON[share.camera ? 'videoOff' : 'video'];
    camera.classList.toggle('engaged', !!share.camera);
    camera.dataset.tip = share.camera ? 'Camera off' : 'Camera';
    flip.hidden = !(share.camera && share.canFlip);
    screen.hidden = !canShare;
    screen.innerHTML = ICON[share.sharing ? 'screenOff' : 'screen'];
    screen.classList.toggle('engaged', !!share.sharing);
    screen.dataset.tip = share.sharing ? 'Stop sharing' : 'Share screen';
  }

  function updateTalk(hint) {
    talk.hidden = settings.transmitMode !== 'ptt';
    keyHint.textContent = hint;
  }

  function refreshSpeaker(user) {
    const tile = tiles.get(user.session);
    if (tile) updatePresence(tile, user);
  }

  return { render, renderControls, updateTalk, refreshSpeaker };
}
