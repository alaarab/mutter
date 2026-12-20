import { ICON } from './icons.js';
import { el } from './ui.js';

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
      tab.classList.toggle('live', !!(share.watches.size || offers.length));
    }
    if (!showStage && document.body.dataset.tab === 'screen') {
      showTab('chat');
    }
    if (own && !wasSharing) {
      showTab('screen');
    }
    wasSharing = !!own;
    const keys = [...(own ? [OWN_TILE_KEY] : []), ...share.watches.keys()];
    for (const [key, tile] of tiles) {
      if (!keys.includes(key)) {
        tile.element.remove();
        tiles.delete(key);
      }
    }
    if (!keys.includes(spotlightKey) || keys.length < 2) {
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
        renderOwnTile(tile, own, keys.length);
      } else {
        renderWatchTile(tile, share.watches.get(key), keys.length);
      }
    });
    screens.dataset.count = String(keys.length);
    screens.classList.toggle('spotlight', !!spotlightKey);
    if (offers.length) {
      renderOffers(offers).scrollTop = offersScrollTop;
    }
    renderStats();
  }

  function createTile(key) {
    const isOwn = key === OWN_TILE_KEY;
    const video = el('video', { autoplay: true, playsInline: true, muted: isOwn, className: isOwn ? 'preview' : 'remote' });
    if (!isOwn) {
      applySink?.(video);
    }
    const bar = el('div');
    const frame = el('div', { className: 'frame' }, video);
    const tile = { key, video, bar, frame, note: null, stats: null, element: el('div', { className: 'screen-tile' }, bar, frame) };
    tiles.set(key, tile);
    return tile;
  }

  function replaceBar(tile, bar) {
    tile.bar.replaceWith(bar);
    tile.bar = bar;
  }

  function spotlightButton(key, tileCount) {
    if (tileCount < 2) {
      return [];
    }
    const spotlit = spotlightKey === key;
    return [
      iconButton(spotlit ? 'grid' : 'spotlight', spotlit ? 'Show all screens' : 'Spotlight', () => {
        spotlightKey = spotlit ? null : key;
        render();
        screens.scrollTop = 0;
      }),
    ];
  }

  function renderWatchTile(tile, viewer, tileCount) {
    const sender = viewer.sender;
    if (tile.video.srcObject !== viewer.stream) {
      tile.video.srcObject = viewer.stream;
    }
    tile.stats = el('span', { className: 'stats' });
    replaceBar(
      tile,
      el(
        'div',
        { className: 'stage-bar' },
        titleBlock(nameOf(sender), share.available.get(sender)?.title ?? ''),
        tile.stats,
        el('span', { className: 'spacer' }),
        ...spotlightButton(tile.key, tileCount),
        iconButton('pip', 'Picture in picture', () => tile.video.requestPictureInPicture?.().catch(() => {}), 'secondary'),
        iconButton('fullscreen', 'Full screen', () => tile.video.requestFullscreen?.().catch(() => {}), 'secondary'),
        iconButton('close', 'Stop watching', () => share.unwatch(sender))
      )
    );
    tile.note?.remove();
    tile.note = viewer.state === 'connected' ? null : connectionNote(viewer);
    if (tile.note) {
      tile.frame.append(tile.note);
    }
  }

  function connectionNote(viewer) {
    const failed = viewer.state === 'failed';
    const interrupted = viewer.state === 'disconnected';
    const heading = viewer.state === 'waiting' ? 'Too many watch requests. Retrying shortly…'
      : failed ? 'Couldn’t connect' : interrupted ? 'Connection interrupted, reconnecting…' : 'Connecting…';
    const note = el('div', { className: 'frame-note' }, el('span', { textContent: heading }));
    if (failed) {
      note.append(el('span', { className: 'sub', textContent: viewer.failure === 'hidden-addresses' ? HIDDEN_ADDRESSES_HINT : NO_CONNECTION_HINT }));
    }
    if (failed || interrupted) {
      note.append(
        el('button', { type: 'button', className: 'ghost', textContent: 'Retry', onclick: () => share.watch(viewer.sender) })
      );
    }
    return note;
  }

  function renderOwnTile(tile, own, tileCount) {
    if (tile.video.srcObject !== own.stream) {
      tile.video.srcObject = own.stream;
    }
    const watchers = share.viewerCount;
    tile.stats = el('span', { className: 'stats' });
    replaceBar(
      tile,
      el(
        'div',
        { className: 'stage-bar own' },
        titleBlock('You’re sharing', `${own.title} · ${watchers ? `${watchers} watching` : 'nobody watching yet'}`),
        tile.stats,
        el('span', { className: 'spacer' }),
        ...spotlightButton(tile.key, tileCount),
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
          textContent: `Watch all ${offers.length}`,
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
    render();
    if (event.detail?.fresh) {
      toast(`${nameOf(event.detail.sender)} started sharing`, 'join');
    }
  });
  client.addEventListener('users', render);
  render();
}
