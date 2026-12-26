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

function attachZoom({ video, frame }, isFocused, onTap, onSpotlight) {
  const pointers = new Map();
  let scale = 1;
  let x = 0;
  let y = 0;
  let start = null;
  let lastTap = null;
  let tapTimer;
  let suppressClick = false;
  let touchInput = false;
  let spotlightTime = -Infinity;
  const reset = el('button', {
    type: 'button', className: 'reset-zoom', textContent: 'Reset zoom', hidden: true,
    onclick: () => fit(true),
  });
  frame.append(reset);

  function clamp(offset, size, available) {
    const limit = Math.max(0, (size * scale - available) / 2);
    return Math.min(limit, Math.max(-limit, offset));
  }

  function draw(animate = false) {
    const { width, height } = frame.getBoundingClientRect();
    const ratio = video.videoWidth ? Math.min(width / video.videoWidth, height / video.videoHeight) : 1;
    x = clamp(x, video.videoWidth * ratio || width, width);
    y = clamp(y, video.videoHeight * ratio || height, height);
    video.classList.toggle('zoom-transition', animate);
    video.style.transform = scale === 1 ? '' : `translate(${x}px, ${y}px) scale(${scale})`;
    frame.classList.toggle('zoomed', scale > 1);
    reset.hidden = scale === 1;
  }

  function zoomAt(next, from, to = from, animate = false) {
    const box = frame.getBoundingClientRect();
    const nextScale = Math.min(4, Math.max(1, next));
    const factor = nextScale / scale;
    x += to.clientX - from.clientX + (from.clientX - box.left - box.width / 2 - x) * (1 - factor);
    y += to.clientY - from.clientY + (from.clientY - box.top - box.height / 2 - y) * (1 - factor);
    scale = nextScale;
    draw(animate);
  }

  function cancelTap() {
    clearTimeout(tapTimer);
    lastTap = null;
  }

  function fit(animate = false) {
    cancelTap();
    pointers.clear();
    start = null;
    scale = 1;
    x = y = 0;
    draw(animate);
  }

  function toggle(event) {
    cancelTap();
    if (scale > 1) fit(true);
    else zoomAt(2, event, event, true);
  }

  function distance(a, b) {
    return Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
  }

  function midpoint(a, b) {
    return { clientX: (a.clientX + b.clientX) / 2, clientY: (a.clientY + b.clientY) / 2 };
  }

  video.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || pointers.size >= 2) return;
    touchInput = event.pointerType === 'touch';
    pointers.set(event.pointerId, event);
    suppressClick = pointers.size > 1;
    start = suppressClick ? null : event;
    if (suppressClick) cancelTap();
    if (event.isTrusted) video.setPointerCapture(event.pointerId);
  });

  video.addEventListener('pointermove', (event) => {
    const previous = pointers.get(event.pointerId);
    if (!previous) return;
    pointers.set(event.pointerId, event);
    if (start && distance(start, event) > 7) {
      cancelTap();
      start = null;
      suppressClick = true;
    }
    if (!isFocused()) return;
    if (pointers.size === 2) {
      const other = [...pointers.values()].find((point) => point.pointerId !== event.pointerId);
      const factor = distance(event, other) / Math.max(1, distance(previous, other));
      zoomAt(scale * factor, midpoint(previous, other), midpoint(event, other));
    } else if (scale > 1 && !start) {
      zoomAt(scale, previous, event);
    }
  });

  video.addEventListener('pointercancel', (event) => {
    if (!pointers.delete(event.pointerId)) return;
    start = null;
    suppressClick = true;
    cancelTap();
  });

  video.addEventListener('pointerup', (event) => {
    if (!pointers.delete(event.pointerId) || !start) return;
    const tap = distance(start, event) <= 7 && event.timeStamp - start.timeStamp < 500;
    start = null;
    if (!tap || !isFocused()) return;
    if (event.pointerType === 'touch' && lastTap?.pointerType === 'touch' && distance(lastTap, event) < 32) {
      toggle(event);
      return;
    }
    cancelTap();
    lastTap = event;
    tapTimer = setTimeout(() => {
      lastTap = null;
      onTap();
    }, 300);
  });

  video.addEventListener('click', (event) => {
    if (event.detail === 0 && isFocused()) {
      onTap();
    } else if (!suppressClick && scale === 1 && !isFocused()) {
      spotlightTime = event.timeStamp;
      onSpotlight();
    }
  });

  video.addEventListener('dblclick', (event) => {
    if (touchInput || suppressClick || !isFocused() || event.timeStamp - spotlightTime < 500) return;
    toggle(event);
  });

  frame.addEventListener('wheel', (event) => {
    if (!isFocused() || (!event.ctrlKey && !event.metaKey)) return;
    event.preventDefault();
    zoomAt(scale * Math.exp(-event.deltaY * 0.01), event);
  }, { passive: false });

  video.addEventListener('resize', () => fit());
  const observer = new ResizeObserver(() => {
    if (scale > 1) draw();
  });
  observer.observe(frame);
  return {
    fit,
    cancelTap,
    dispose() {
      cancelTap();
      observer.disconnect();
    },
  };
}

export function mountStage({ share, client, stage, tabs, showTab, toast, applySink, wide, viewerControls, onViewerChange }) {
  const screens = el('div', { className: 'screens' });
  const tiles = new Map();
  let spotlightKey = null;
  let phoneTile = null;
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
    const ownDocked = !!own && share.watches.size > 0;
    const gridKeys = ownDocked ? [...share.watches.keys()] : keys;
    for (const [key, tile] of tiles) {
      if (!keys.includes(key)) {
        removeTile(tile);
      }
    }
    if (!gridKeys.includes(spotlightKey) || gridKeys.length < 2) {
      spotlightKey = null;
    }
    const focusedKey = spotlightKey ?? (gridKeys.length === 1 ? gridKeys[0] : null);
    const nextPhoneTile = !wide.matches && share.watches.has(focusedKey) ? focusedKey : null;
    if (phoneTile !== nextPhoneTile) {
      for (const tile of tiles.values()) {
        if (tile.bar.contains(document.activeElement)) tile.focusedAction = document.activeElement;
      }
      closeMenus();
      delete document.body.dataset.viewerChrome;
      viewerControls.replaceChildren();
      phoneTile = nextPhoneTile;
      if (phoneTile === null) onViewerChange(null);
    }
    const ownTile = own ? tiles.get(OWN_TILE_KEY) ?? createTile(OWN_TILE_KEY) : null;
    const offersScrollTop = stage.querySelector('.offers')?.scrollTop ?? 0;
    for (const child of [...stage.children]) {
      if (child !== screens && child !== ownTile?.element) child.remove();
    }
    if (!gridKeys.length) {
      screens.remove();
    } else if (!screens.isConnected) {
      stage.prepend(screens);
    }
    screens.dataset.count = String(gridKeys.length);
    screens.classList.toggle('spotlight', !!spotlightKey);
    gridKeys.forEach((key, index) => {
      const tile = tiles.get(key) ?? createTile(key);
      if (tile.element.parentNode !== screens) {
        const laterTile = gridKeys.slice(index + 1).map((laterKey) => tiles.get(laterKey)).find((later) => later?.element.parentNode === screens);
        screens.insertBefore(tile.element, laterTile?.element ?? null);
      }
      tile.element.classList.toggle('spotlit', key === spotlightKey);
    });
    if (ownTile) {
      ownTile.element.classList.toggle('docked', ownDocked);
      if (ownDocked && ownTile.element.parentNode !== stage) {
        screens.after(ownTile.element);
      }
      renderOwnTile(ownTile, own, gridKeys.length, ownDocked);
      if (ownTile.video.paused) {
        ownTile.video.play().catch(() => {});
      }
    }
    for (const key of share.watches.keys()) {
      renderWatchTile(tiles.get(key), share.watches.get(key), gridKeys.length);
    }
    if (offers.length) {
      renderOffers(offers).scrollTop = offersScrollTop;
    }
    renderStats();
  }

  function removeTile(tile) {
    clearTimeout(tile.stillConnectingTimer);
    tile.zoom?.dispose();
    tile.element.remove();
    tiles.delete(tile.key);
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
      tile.muted = false;
      const isFocused = () => screens.dataset.count === '1' || spotlightKey === key;
      tile.zoom = attachZoom(tile, isFocused, () => {
        if (phoneTile !== key || document.body.dataset.tab !== 'screen' || share.watches.get(key)?.state !== 'connected') return;
        if (document.body.dataset.viewerChrome) delete document.body.dataset.viewerChrome;
        else document.body.dataset.viewerChrome = 'hidden';
      }, () => setSpotlight(key));
    }
    tiles.set(key, tile);
    return tile;
  }

  function replaceBar(tile, bar) {
    const focused = tile.focusedAction ?? (tile.bar.contains(document.activeElement) ? document.activeElement : null);
    tile.focusedAction = null;
    if (tile.menuHost === viewerControls) {
      tile.bar.remove();
      viewerControls.replaceChildren(bar);
    } else if (tile.bar.parentNode !== tile.element) {
      tile.element.prepend(bar);
    } else {
      tile.bar.replaceWith(bar);
    }
    tile.bar = bar;
    if (tile.menuHost?.classList.contains('menu-open')) {
      placeMenu(tile.menuHost);
    }
    if (focused) {
      const buttons = [...bar.querySelectorAll('button')].filter((button) => button.getClientRects().length);
      const read = (button, attribute) => attribute.split('.').reduce((value, part) => value?.[part], button);
      const sameText = (attribute) => (button) => !!read(focused, attribute) && read(button, attribute) === read(focused, attribute);
      const match =
        buttons.find(sameText('dataset.action')) ??
        buttons.find((button) => !!focused.getAttribute('aria-label') && button.getAttribute('aria-label') === focused.getAttribute('aria-label')) ??
        buttons.find(sameText('title')) ??
        buttons.find(sameText('textContent')) ??
        buttons.find((button) => button.classList.contains('more')) ??
        buttons.find((button) => button.title === 'Full screen');
      if (match) {
        match.focus();
      } else {
        closeMenus();
      }
    }
  }

  function labelled(button, label) {
    button.setAttribute('aria-label', label);
    return button;
  }

  function isShownAsPopover(menu) {
    return !!menu?.showPopover && menu.matches(':popover-open');
  }

  function closeMenus(except = null) {
    for (const open of document.querySelectorAll('.screen-tile.menu-open, .viewer-controls.menu-open')) {
      if (open !== except) {
        open.classList.remove('menu-open');
        open.querySelector('.more')?.setAttribute('aria-expanded', 'false');
        const menu = open.querySelector('.more-menu');
        if (isShownAsPopover(menu)) {
          menu.hidePopover();
        }
      }
    }
  }

  function placeMenu(tileElement) {
    const toggle = tileElement.querySelector('.more');
    const menu = tileElement.querySelector('.more-menu');
    if (!toggle || !menu?.showPopover || toggle.offsetParent === null) {
      return;
    }
    const anchor = toggle.getBoundingClientRect();
    if (anchor.bottom < 0 || anchor.top > window.innerHeight) {
      closeMenus();
      return;
    }
    if (!menu.matches(':popover-open')) {
      menu.showPopover();
    }
    const margin = 8;
    const width = menu.offsetWidth;
    const height = menu.offsetHeight;
    const left = Math.min(Math.max(margin, anchor.right - width), window.innerWidth - width - margin);
    const below = anchor.bottom + 4;
    const top = below + height <= window.innerHeight - margin ? below : Math.max(margin, anchor.top - height - 4);
    menu.style.left = `${left}px`;
    menu.style.top = `${top}px`;
  }

  function moreMenu(tile, name, items) {
    const toggle = labelled(iconButton('more', 'More', () => {
      const opening = !tile.menuHost.classList.contains('menu-open');
      closeMenus(tile.menuHost);
      tile.menuHost.classList.toggle('menu-open', opening);
      toggle.setAttribute('aria-expanded', String(opening));
      if (opening) {
        placeMenu(tile.menuHost);
        menu.querySelector('button')?.focus();
      } else if (isShownAsPopover(menu)) {
        menu.hidePopover();
      }
    }, 'more'), `More for ${name}`);
    const menuId = `more-menu-${tile.key}`;
    toggle.setAttribute('aria-controls', menuId);
    toggle.setAttribute('aria-expanded', String(tile.menuHost.classList.contains('menu-open')));
    for (const item of items) {
      item.append(el('span', { className: 'menu-label', textContent: item.title }));
      const action = item.onclick;
      item.onclick = (event) => {
        const wasOpen = tile.menuHost.classList.contains('menu-open');
        closeMenus();
        if (wasOpen) {
          toggle.focus();
        }
        action(event);
      };
    }
    const menu = el('div', { className: 'more-menu', id: menuId, popover: 'manual' }, ...items);
    return [toggle, menu];
  }

  function spotlightButton(key, tileCount, name) {
    if (tileCount < 2) {
      return [];
    }
    const spotlit = spotlightKey === key;
    const button = labelled(
      iconButton(spotlit ? 'grid' : 'spotlight', spotlit ? 'Show all screens' : 'Spotlight', () => setSpotlight(spotlit ? null : key)),
      spotlit ? 'Show all screens' : `Spotlight ${name}`
    );
    button.dataset.action = 'spotlight';
    return [button];
  }

  function showAudioState(button, tile, name) {
    const label = button.querySelector('.menu-label');
    button.innerHTML = ICON[tile.muted ? 'volumeOff' : 'volume'];
    button.title = tile.muted ? 'Unmute screen audio' : 'Mute screen audio';
    if (label) {
      label.textContent = button.title;
      button.append(label);
    }
    button.setAttribute('aria-label', tile.muted ? `Unmute ${name}` : `Mute ${name}`);
    button.setAttribute('aria-pressed', String(tile.muted));
  }

  function audioButton(tile, name) {
    if (!tile.hasAudio || share.settings.shareAudio === false) {
      return [];
    }
    const button = iconButton('volume', '', () => {
      tile.mutedByUser = true;
      tile.muted = !tile.muted;
      tile.video.muted = tile.muted;
      showAudioState(button, tile, name);
    });
    showAudioState(button, tile, name);
    return [button];
  }

  function hasLiveAudio(viewer) {
    return !!viewer && viewer.state === 'connected' && viewer.stream.getAudioTracks().some((track) => track.readyState === 'live');
  }

  function anotherStreamIsAudible(tile) {
    return [...tiles.values()].some(
      (other) => other !== tile && other.key !== OWN_TILE_KEY && other.hasAudio && !other.muted && hasLiveAudio(share.watches.get(other.key))
    );
  }

  function renderWatchTile(tile, viewer, tileCount) {
    const sender = viewer.sender;
    if (tile.video.srcObject !== viewer.stream || tile.spotlight !== spotlightKey || tile.tileCount !== tileCount) {
      tile.zoom.fit();
      tile.spotlight = spotlightKey;
      tile.tileCount = tileCount;
    }
    if (tile.video.srcObject !== viewer.stream) {
      tile.video.srcObject = viewer.stream;
    }
    tile.name = client.users.has(sender) ? nameOf(sender) : tile.name ?? nameOf(sender);
    const name = tile.name;
    const live = hasLiveAudio(viewer);
    if (live && !tile.hasAudio && !tile.mutedByUser) {
      tile.muted = anotherStreamIsAudible(tile);
    }
    tile.hasAudio = live;
    tile.video.muted = !live || share.settings.shareAudio === false || tile.muted;
    tile.stats = el('span', { className: 'stats' });
    const inHeader = phoneTile === tile.key;
    tile.menuHost = inHeader ? viewerControls : tile.element;
    const picture = labelled(iconButton('pip', 'Picture in picture', () => tile.video.requestPictureInPicture?.().catch(() => {}), 'secondary'), `Picture in picture: ${name}`);
    const fullscreen = labelled(iconButton('fullscreen', 'Full screen', () => tile.video.requestFullscreen?.().catch(() => {}), 'secondary'), `Full screen: ${name}`);
    const stop = labelled(iconButton('close', 'Stop watching', () => share.unwatch(sender)), `Stop watching ${name}`);
    const actions = [...audioButton(tile, name), ...spotlightButton(tile.key, tileCount, name)];
    if (inHeader) {
      const menu = moreMenu(tile, name, [...actions, picture, stop]);
      replaceBar(tile, el('div', { className: 'viewer-actions' }, fullscreen, ...menu));
    } else {
      replaceBar(tile, el('div', { className: 'stage-bar' },
        titleBlock(name, share.available.get(sender)?.title ?? ''), tile.stats, el('span', { className: 'spacer' }),
        ...actions, ...moreMenu(tile, name, [picture, fullscreen]), stop
      ));
    }
    renderNote(tile, viewer);
    if (viewer.state !== 'connecting') {
      clearTimeout(tile.stillConnectingTimer);
      tile.stillConnectingViewer = null;
    } else if (tile.stillConnectingViewer !== viewer) {
      clearTimeout(tile.stillConnectingTimer);
      tile.stillConnectingViewer = viewer;
      tile.stillConnectingTimer = setTimeout(() => {
        if (tiles.get(tile.key) === tile && share.watches.get(tile.key) === viewer && viewer.state === 'connecting') {
          renderNote(tile, viewer);
        }
      }, Math.max(0, STILL_CONNECTING_MS - (performance.now() - viewer.startedAt)) + 50);
    }
  }

  function renderNote(tile, viewer) {
    const detailsWereOpen = !!tile.note?.querySelector('details')?.open;
    tile.note?.remove();
    tile.note = viewer.state === 'connected' ? null : connectionNote(viewer, tile.name);
    if (tile.note) tile.zoom.cancelTap();
    if (phoneTile === tile.key) {
      const status = tile.note?.querySelector('.heading').textContent ?? 'Watching';
      onViewerChange({ name: tile.name, status });
      if (tile.note) delete document.body.dataset.viewerChrome;
    }
    if (tile.note) {
      const details = tile.note.querySelector('details');
      if (details) {
        details.open = detailsWereOpen;
      }
      tile.frame.append(tile.note);
    }
  }

  function connectionNote(viewer, name) {
    const failed = viewer.state === 'failed';
    const interrupted = viewer.state === 'disconnected';
    const stillConnecting = performance.now() - viewer.startedAt >= STILL_CONNECTING_MS;
    const heading = viewer.state === 'waiting' ? 'Too many watch requests. Retrying shortly…'
      : viewer.state === 'paused' ? 'Media paused'
      : failed ? (phoneTile === viewer.sender ? 'Couldn’t connect' : `Couldn’t connect to ${name}’s screen`)
      : interrupted ? 'Connection interrupted, reconnecting…'
      : stillConnecting ? 'Still connecting…' : 'Connecting…';
    const settling = !failed && !interrupted;
    const note = el(
      'div',
      { className: `frame-note${failed ? ' failed' : ''}` },
      ...(settling ? [el('span', { className: 'spinner', ariaHidden: 'true' })] : []),
      el('span', { className: 'heading', textContent: heading })
    );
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
    if (failed || interrupted || (stillConnecting && viewer.state === 'connecting')) {
      note.append(
        el('button', { type: 'button', className: 'ghost', textContent: 'Retry', onclick: () => share.watch(viewer.sender, { restart: true }) })
      );
    }
    return note;
  }

  function renderOwnTile(tile, own, tileCount, docked) {
    if (tile.video.srcObject !== own.stream) {
      tile.video.srcObject = own.stream;
    }
    const watchers = share.viewerCount;
    tile.stats = el('span', { className: 'stats' });
    const heading = docked ? 'You’re live' : 'You’re sharing';
    const details = docked ? `${own.title} · ${watchers} watching` : `${own.title} · ${watchers ? `${watchers} watching` : 'nobody watching yet'}`;
    replaceBar(
      tile,
      el(
        'div',
        { className: 'stage-bar own' },
        titleBlock(heading, details),
        tile.stats,
        el('span', { className: 'spacer' }),
        ...(docked ? [] : spotlightButton(tile.key, tileCount, 'your screen')),
        contentHintPicker(own.contentHint, (hint) => share.setContentHint(hint)),
        el('button', { type: 'button', className: 'ghost danger', textContent: 'Stop', onclick: () => share.stop() })
      )
    );
  }

  function renderOffers(offers) {
    const list = el('div', { className: 'offers' });
    if (offers.length > 1) {
      list.append(
        el(
          'div',
          { className: 'offers-head' },
          el('span', { className: 'offers-title', textContent: `${offers.length} screens available` }),
          el('button', {
          type: 'button',
          className: 'watch-all',
          textContent: offers.length === 2 ? 'Watch both' : `Watch all ${offers.length}`,
          onclick: () => {
            share.watchAll();
            showTab('screen');
          },
          })
        )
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
      render();
      tile.video.play().catch(() => {});
    }
  });
  share.addEventListener('watchended', (event) => {
    const tile = tiles.get(event.detail?.sender);
    toast(`${tile?.name ?? nameOf(event.detail?.sender)} stopped sharing`, 'leave');
  });
  share.addEventListener('stats', renderStats);
  share.addEventListener('available', (event) => {
    render();
    if (event.detail?.fresh && document.body.dataset.tab !== 'screen') {
      toast(`${nameOf(event.detail.sender)} started sharing`, 'join');
    }
  });
  client.addEventListener('users', render);
  document.addEventListener('pointerdown', (event) => {
    if (!event.target.closest?.(':is(.screen-tile, .viewer-controls).menu-open :is(.more, .more-menu)')) {
      closeMenus();
    }
  });
  const repositionMenus = () => {
    for (const open of document.querySelectorAll('.screen-tile.menu-open, .viewer-controls.menu-open')) {
      if (open.querySelector('.more')?.offsetParent) {
        placeMenu(open);
      } else {
        closeMenus();
      }
    }
  };
  wide.addEventListener('change', render);
  window.addEventListener('resize', repositionMenus);
  screens.addEventListener('scroll', repositionMenus);
  document.addEventListener('focusout', (event) => {
    const disclosure = (node) => node?.closest?.(':is(.screen-tile, .viewer-controls).menu-open :is(.more, .more-menu)');
    const leaving = disclosure(event.target);
    if (leaving && leaving.closest('.menu-open') !== disclosure(event.relatedTarget)?.closest('.menu-open') && event.relatedTarget) {
      closeMenus();
    }
  });
  document.addEventListener('keydown', (event) => {
    const open = event.target.closest?.('.screen-tile.menu-open, .viewer-controls.menu-open');
    if (event.key === 'Escape' && open) {
      closeMenus();
      open.querySelector('.more')?.focus();
    }
  });
  render();
}
