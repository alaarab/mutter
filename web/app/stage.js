import { ICON } from './icons.js';
import { el } from './ui.js';

const STILL_CONNECTING_MS = 8000;
const NO_CONNECTION_HINT =
  'One of you is on a network that blocks direct connections. A relay (TURN) in Settings → Screen share fixes that.';
const OWN_TILE_KEY = 'own';
const HIDDEN_ADDRESSES_HINT =
  'Both browsers hid their local network addresses, so the computers couldn’t find each other. The Mutter desktop app or allowing microphone access shares the address; a relay (TURN) in Settings → Screen share works everywhere.';

function formatBitrate(kbps) {
  return kbps >= 1000 ? `${(kbps / 1000).toFixed(1)} Mbit/s` : `${kbps} kbit/s`;
}

function formatStats({ w, h, fps, kbps, codec }) {
  if (!w) {
    return '';
  }
  return `${w}×${h} · ${fps} fps · ${formatBitrate(kbps)}${codec ? ` · ${codec}` : ''}`;
}

function iconButton(icon, title, onclick, extraClass = '') {
  return el('button', { type: 'button', className: `icon ${extraClass}`.trim(), title, innerHTML: ICON[icon], onclick });
}

function contentHintPicker(value, onChange) {
  const box = el('div', { className: 'segmented mini secondary' });
  for (const [hint, label] of [
    ['detail', 'Text'],
    ['motion', 'Motion'],
  ]) {
    box.append(
      el('button', {
        type: 'button',
        className: hint === value ? 'on' : '',
        textContent: label,
        onclick: () => onChange(hint),
      })
    );
  }
  return box;
}

function titleBlock(strong, sub) {
  return el('span', { className: 'title' }, el('strong', {}, strong), el('span', { className: 'sub', textContent: sub }));
}

export function mountStage({ share, client, stage, tabs, showTab, toast, applySink }) {
  const screens = el('div', { className: 'screens' });
  const tiles = new Map();
  let spotlightKey = null;
  let wasSharing = false;

  const nameOf = (session) => client.users.get(session)?.name ?? 'Someone';

  function render() {
    const own = share.sharing;
    const offers = [...share.available].filter(([sender]) => !share.watches.has(sender));
    const showStage = !!(share.watches.size || own || offers.length);
    for (const tab of tabs) {
      tab.hidden = !showStage;
      tab.classList.toggle('live', offers.length > 0);
      if (offers.length) {
        tab.dataset.count = String(offers.length);
      } else {
        delete tab.dataset.count;
      }
      tab.dataset.tip = offers.length ? `Watch screens · ${offers.length} available` : 'Screens';
    }
    if (!showStage && document.body.dataset.tab === 'screen') {
      showTab('chat');
    }
    if (own && !wasSharing) {
      showTab('screen');
    }
    wasSharing = !!own;
    const keys = [...share.watches.keys(), ...(own ? [OWN_TILE_KEY] : [])];
    const ownFloats = !!own && share.watches.size > 0;
    const gridCount = ownFloats ? share.watches.size : keys.length;
    for (const [key, tile] of tiles) {
      if (!keys.includes(key)) {
        tile.element.remove();
        tiles.delete(key);
      }
    }
    if (!keys.includes(spotlightKey) || gridCount < 2 || (ownFloats && spotlightKey === OWN_TILE_KEY)) {
      spotlightKey = null;
    }
    const offersScrollTop = stage.querySelector('.offers')?.scrollTop ?? 0;
    for (const child of [...stage.children]) {
      if (child !== screens) child.remove();
    }
    if (!keys.length) {
      screens.remove();
    } else if (!screens.isConnected) {
      stage.append(screens);
    }
    keys.forEach((key, index) => {
      const tile = tiles.get(key) ?? createTile(key);
      if (!tile.element.isConnected) {
        const laterTile = keys.slice(index + 1).map((laterKey) => tiles.get(laterKey)).find((later) => later?.element.isConnected);
        screens.insertBefore(tile.element, laterTile?.element ?? null);
      }
      tile.element.classList.toggle('spotlit', key === spotlightKey);
      if (key === OWN_TILE_KEY) {
        tile.element.classList.toggle('floating', ownFloats);
        renderOwnTile(tile, own, gridCount, ownFloats);
      } else {
        renderWatchTile(tile, share.watches.get(key), gridCount);
      }
    });
    screens.dataset.count = String(gridCount);
    screens.classList.toggle('spotlight', !!spotlightKey);
    const offersList = offers.length ? renderOffers(offers) : null;
    if (offersList) {
      offersList.scrollTop = offersScrollTop;
    }
    const ownTile = tiles.get(OWN_TILE_KEY);
    if (ownTile) {
      ownTile.element.style.bottom = ownFloats ? `${(offersList?.offsetHeight ?? 0) + 12}px` : '';
      if (ownTile.video.paused) {
        ownTile.video.play().catch(() => {});
      }
    }
    renderStats();
  }

  function setSpotlight(key) {
    spotlightKey = key;
    render();
    screens.scrollTop = 0;
  }

  function createTile(key) {
    const isOwn = key === OWN_TILE_KEY;
    const video = el('video', { autoplay: true, playsInline: true, muted: isOwn, className: isOwn ? 'preview' : 'remote' });
    if (!isOwn) {
      applySink?.(video);
    }
    const bar = el('div');
    const frame = el('div', { className: 'frame' }, video);
    const tile = { key, video, bar, frame, note: null, stats: null, element: el('div', { className: isOwn ? 'screen-tile own' : 'screen-tile' }, bar, frame) };
    if (!isOwn) {
      tile.muted = [...tiles.values()].some((other) => other.key !== OWN_TILE_KEY && other.hasAudio && !other.muted);
      video.muted = tile.muted;
      video.addEventListener('click', () => {
        if (screens.dataset.count !== '1' && spotlightKey !== key) {
          setSpotlight(key);
        }
      });
    }
    tiles.set(key, tile);
    return tile;
  }

  function replaceBar(tile, bar) {
    tile.bar.replaceWith(bar);
    tile.bar = bar;
  }

  function labelled(button, label) {
    button.setAttribute('aria-label', label);
    return button;
  }

  function spotlightButton(key, tileCount, name) {
    if (tileCount < 2) {
      return [];
    }
    const spotlit = spotlightKey === key;
    return [
      labelled(
        iconButton(spotlit ? 'grid' : 'spotlight', spotlit ? 'Show all screens' : 'Spotlight', () => setSpotlight(spotlit ? null : key)),
        spotlit ? 'Show all screens' : `Spotlight ${name}`
      ),
    ];
  }

  function audioButton(tile, name) {
    if (!tile.hasAudio) {
      return [];
    }
    const label = tile.muted ? `Unmute ${name}` : `Mute ${name}`;
    return [
      labelled(
        iconButton(tile.muted ? 'volumeOff' : 'volume', tile.muted ? 'Unmute screen audio' : 'Mute screen audio', () => {
          tile.muted = !tile.muted;
          tile.video.muted = tile.muted;
          render();
        }),
        label
      ),
    ];
  }

  function renderWatchTile(tile, viewer, tileCount) {
    const sender = viewer.sender;
    if (tile.video.srcObject !== viewer.stream) {
      tile.video.srcObject = viewer.stream;
    }
    const name = nameOf(sender);
    tile.hasAudio = share.settings.shareAudio !== false && !!share.available.get(sender)?.audio;
    tile.video.muted = !!tile.muted;
    tile.stats = el('span', { className: 'stats' });
    replaceBar(
      tile,
      el(
        'div',
        { className: 'stage-bar' },
        titleBlock(name, share.available.get(sender)?.title ?? ''),
        tile.stats,
        el('span', { className: 'spacer' }),
        ...audioButton(tile, name),
        ...spotlightButton(tile.key, tileCount, name),
        labelled(iconButton('pip', 'Picture in picture', () => tile.video.requestPictureInPicture?.().catch(() => {}), 'secondary'), `Picture in picture: ${name}`),
        labelled(iconButton('fullscreen', 'Full screen', () => tile.video.requestFullscreen?.().catch(() => {}), 'secondary'), `Full screen: ${name}`),
        labelled(iconButton('close', 'Stop watching', () => share.unwatch(sender)), `Stop watching ${name}`)
      )
    );
    tile.note?.remove();
    tile.note = viewer.state === 'connected' ? null : connectionNote(viewer, name);
    if (tile.note) {
      tile.frame.append(tile.note);
    }
    if (viewer.state === 'connecting' && tile.stillConnectingViewer !== viewer) {
      tile.stillConnectingViewer = viewer;
      setTimeout(render, Math.max(0, STILL_CONNECTING_MS - (performance.now() - viewer.startedAt)) + 50);
    }
  }

  function connectionNote(viewer, name) {
    const failed = viewer.state === 'failed';
    const interrupted = viewer.state === 'disconnected';
    const stillConnecting = performance.now() - viewer.startedAt >= STILL_CONNECTING_MS;
    const heading = viewer.state === 'waiting' ? 'Too many watch requests. Retrying shortly…'
      : failed ? `Couldn’t connect to ${name}’s screen`
      : interrupted ? 'Connection interrupted, reconnecting…'
      : stillConnecting ? 'Still connecting…' : 'Connecting…';
    const note = el('div', { className: 'frame-note' }, el('span', { textContent: heading }));
    if (failed) {
      note.append(
        el(
          'details',
          { className: 'sub' },
          el('summary', { textContent: 'Details' }),
          el('span', { textContent: viewer.failure === 'hidden-addresses' ? HIDDEN_ADDRESSES_HINT : NO_CONNECTION_HINT })
        )
      );
    }
    if (failed || interrupted) {
      note.append(
        el('button', { type: 'button', className: 'ghost', textContent: 'Retry', onclick: () => share.watch(viewer.sender) })
      );
    }
    return note;
  }

  function renderOwnTile(tile, own, tileCount, floating) {
    if (tile.video.srcObject !== own.stream) {
      tile.video.srcObject = own.stream;
    }
    const watchers = share.viewerCount;
    tile.stats = el('span', { className: 'stats' });
    const heading = floating ? 'You’re live' : 'You’re sharing';
    const details = floating ? `${watchers} watching` : `${own.title} · ${watchers ? `${watchers} watching` : 'nobody watching yet'}`;
    replaceBar(
      tile,
      el(
        'div',
        { className: 'stage-bar own' },
        titleBlock(heading, details),
        tile.stats,
        el('span', { className: 'spacer' }),
        ...(floating ? [] : spotlightButton(tile.key, tileCount, 'your screen')),
        contentHintPicker(own.contentHint, (hint) => share.setContentHint(hint)),
        el('button', { type: 'button', className: 'ghost danger', textContent: 'Stop', onclick: () => share.stop() })
      )
    );
  }

  function renderOffers(offers) {
    const list = el('div', { className: 'offers' });
    if (offers.length > 1) {
      list.append(
        el('button', {
          type: 'button',
          className: 'watch-all',
          textContent: offers.length === 2 ? 'Watch both' : `Watch all ${offers.length}`,
          onclick: () => {
            share.watchAll();
            showTab('screen');
          },
        })
      );
    }
    for (const [sender, offer] of offers) {
      const details = `${offer.title}${offer.w ? ` · ${offer.w}×${offer.h}` : ''}${offer.audio ? ' · audio' : ''}`;
      list.append(
        el(
          'div',
          { className: 'offer' },
          el('span', { className: 'offer-icon', innerHTML: ICON.screen }),
          titleBlock(`${nameOf(sender)} is sharing`, details),
          el('button', {
            type: 'button',
            className: 'watch',
            textContent: 'Watch',
            onclick: () => {
              share.watch(sender);
              showTab('screen');
            },
          })
        )
      );
    }
    stage.append(list);
    return list;
  }

  function renderStats() {
    for (const tile of tiles.values()) {
      if (!tile.stats) {
        continue;
      }
      if (tile.key !== OWN_TILE_KEY) {
        tile.stats.textContent = formatStats(share.watches.get(tile.key)?.stats ?? {});
        continue;
      }
      const own = share.sharing;
      tile.stats.replaceChildren();
      if (own?.stats?.w) {
        tile.stats.append(formatStats(own.stats));
        if (own.stats.limited) {
          const cause = own.stats.limited === 'cpu' ? 'CPU' : own.stats.limited;
          tile.stats.append(el('span', { className: 'limited', textContent: ` · limited by ${cause}` }));
        }
      }
    }
  }

  share.addEventListener('state', render);
  share.addEventListener('stream', (event) => {
    const sender = event.detail?.sender;
    const tile = tiles.get(sender);
    const viewer = share.watches.get(sender);
    if (tile && viewer) {
      tile.video.srcObject = viewer.stream;
      tile.video.play().catch(() => {});
    }
  });
  share.addEventListener('stats', renderStats);
  share.addEventListener('available', (event) => {
    const endedWhileWatched = event.detail?.ended && tiles.has(event.detail.sender);
    render();
    if (endedWhileWatched) {
      toast(`${nameOf(event.detail.sender)} stopped sharing`, 'leave');
    }
    if (event.detail?.fresh) {
      toast(`${nameOf(event.detail.sender)} started sharing`, 'join');
    }
  });
  client.addEventListener('users', render);
  render();
}
