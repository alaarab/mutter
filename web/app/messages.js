import { sanitize, messageText, linkify } from './chat.js';
import { highlight } from './highlight.js';
import { ICON } from './icons.js';
import { el, avatar, clickWithoutBubbling } from './ui.js';

const GROUP_WINDOW_MS = 7 * 60_000;
const PRESENCE_WINDOW_MS = 30_000;
const presenceGroups = new WeakMap();
const MAX_ROWS = 600;
// Removing the first row restyles all the others, so the old ones go together.
const TRIM_ROWS = 50;
const BOTTOM_THRESHOLD_PX = 40;
const FRESH_MS = 3000;
// Code longer than this starts folded to its first few lines.
const FOLD_OVER_LINES = 12;
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');

export class MessageList {
  constructor(container, ctx) {
    this.box = container;
    this.ctx = ctx;
    this.previous = null;
    this.pendingUnread = false;
    this.atBottom = true;
    this.settledLayout = '';
    this.pendingPresence = new Set();
    this.layoutQueued = false;
    this.box.addEventListener(
      'scroll',
      () => {
        if (this.currentLayout() !== this.settledLayout) {
          return;
        }
        const distance = this.box.scrollHeight - this.box.scrollTop - this.box.clientHeight;
        this.atBottom = distance < BOTTOM_THRESHOLD_PX;
      },
      { passive: true }
    );
    let previousWidth;
    let fitFrame;
    this.sizeWatcher = new ResizeObserver(entries => {
      const boxEntry = entries.find(entry => entry.target === this.box);
      if (boxEntry && boxEntry.contentRect.width !== previousWidth) {
        previousWidth = boxEntry.contentRect.width;
        cancelAnimationFrame(fitFrame);
        fitFrame = requestAnimationFrame(() => {
          if (!this.box.clientWidth) return;
          const groups = Array.from(this.box.querySelectorAll('.row.presence'), row => presenceGroups.get(row))
            .filter(group => !group.expanded && group.body.clientWidth);
          groups.forEach(showAllNames);
          fitPresence(groups);
          this.settleLayout();
        });
      }
      this.settleLayout();
    });
    this.sizeWatcher.observe(this.box);
  }

  settleLayout() {
    if (this.atBottom) {
      this.box.scrollTop = this.box.scrollHeight;
    }
    this.settledLayout = this.currentLayout();
  }

  currentLayout() {
    return `${this.box.scrollHeight}x${this.box.clientHeight}`;
  }

  reset() {
    this.pendingPresence.clear();
    this.sizeWatcher.disconnect();
    this.sizeWatcher.observe(this.box);
    this.box.replaceChildren();
    this.previous = null;
    this.pendingUnread = false;
    this.atBottom = true;
  }

  markUnreadFromHere() {
    this.pendingUnread = true;
  }

  clearUnread() {
    this.box.querySelector('.newmsgs')?.remove();
    this.pendingUnread = false;
  }

  append(message) {
    if (message.own) this.atBottom = true;
    const previous = this.previous;
    if (!previous || dayKey(previous.date) !== dayKey(message.date)) {
      this.box.append(divider(dayLabel(message.date), 'day'));
    }
    if (this.pendingUnread && !message.own && !message.scope?.system) {
      this.clearUnread();
      this.box.append(divider('New messages', 'newmsgs'));
    }
    const lastRow = this.box.lastElementChild;
    const group = presenceGroups.get(lastRow);
    if (group && canGroupPresence(group.messages[0], message)) {
      group.messages.push(message);
      this.pendingPresence.add(group);
    } else {
      const row = message.scope?.system ? systemRow(message, () => this.settleLayout()) : this.row(message, previous);
      if (Date.now() - message.date.getTime() < FRESH_MS) {
        row.classList.add('fresh');
      }
      this.box.append(row);
      const presence = presenceGroups.get(row);
      if (presence) this.pendingPresence.add(presence);
      else this.sizeWatcher.observe(row);
    }
    this.previous = message;
    if (this.box.children.length > MAX_ROWS + TRIM_ROWS) {
      for (const oldest of Array.from(this.box.children).slice(0, TRIM_ROWS)) {
        this.sizeWatcher.unobserve(oldest);
        oldest.remove();
      }
    }
    // Keep rows available for immediate delivery/failure events, but measure
    // them together after this burst (including history replay on connect).
    if (this.layoutQueued) return;
    this.layoutQueued = true;
    queueMicrotask(() => {
      this.layoutQueued = false;
      const groups = [...this.pendingPresence].filter(group => group.row.parentNode === this.box);
      this.pendingPresence.clear();
      groups.forEach(renderPresence);
      fitPresence(groups.filter(group => !group.expanded && group.body.clientWidth));
      this.settleLayout();
    });
  }

  row(message, previous) {
    const continues = continuesGroup(message, previous);
    const row = el('div', { className: `row${continues ? ' cont' : ''}${message.own ? ' own' : ''}${message.failed ? ' failed' : ''}` });
    row.dataset.id = message.id;
    const gutter = el('div', { className: 'gutter' });
    const body = el('div', { className: 'body' });
    if (continues) {
      gutter.append(el('time', { className: 'hover-time', textContent: shortTime(message.date) }));
    } else {
      gutter.append(avatar(message.senderName, 'm'));
      body.append(this.meta(message));
    }
    const content = el('div', { className: 'content' });
    content.append(sanitize(message.html));
    addCodeBlocks(content, frame => this.expanding(frame));
    this.openImages(content);
    body.append(content);
    if (message.failed) {
      body.append(this.failedNote(message));
    }
    row.append(gutter, body);
    if (message.own && message.delivery && !message.failed) {
      const last = content.lastChild;
      const destination = last?.matches?.('p, h1, h2, h3, h4, h5, h6') ? last : content;
      const image = destination.lastChild;
      const mark = receipt(message.delivery);
      if (image instanceof HTMLImageElement) {
        const frame = el('span', { className: 'image-receipt' });
        image.replaceWith(frame);
        frame.append(image, mark);
      } else {
        destination.append(mark);
      }
    }
    row.append(this.tools(message));
    return row;
  }

  openImages(content) {
    const open = ({ target }) => {
      if (target instanceof HTMLImageElement) this.ctx.onImage(target.src);
    };
    content.addEventListener('click', open);
    content.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') open(event);
    });
    // Load events do not bubble, and an image from the web is only added when asked for.
    content.addEventListener('load', ({ target }) => {
      target.tabIndex = 0;
      target.setAttribute('role', 'button');
    }, true);
  }

  meta(message) {
    const isPerson = message.senderSession !== undefined;
    const author = el(isPerson ? 'button' : 'span', { className: 'author', textContent: message.senderName ?? '…' });
    if (isPerson) {
      author.type = 'button';
      author.onclick = () => this.ctx.onAuthor?.(author, message);
    }
    const meta = el('div', { className: 'meta' }, author);
    meta.append(el('time', { textContent: shortTime(message.date), title: message.date.toLocaleString() }));
    const tag = scopeTag(message.scope, this.ctx.client);
    if (tag) {
      meta.append(el('span', { className: `tag${message.scope?.sessions?.length ? ' dm' : ''}`, textContent: tag }));
    }
    return meta;
  }

  tools(message) {
    const bar = el('div', { className: 'tools' });
    const tool = (icon, tip, action) => {
      const button = el('button', { type: 'button', innerHTML: ICON[icon] });
      button.dataset.tip = tip;
      clickWithoutBubbling(button, action);
      return button;
    };
    if (message.failed && message.retryable) {
      bar.append(this.retryTool(message));
    }
    bar.append(tool('quote', 'Quote', () => this.ctx.onQuote?.(message)));
    bar.append(tool('copy', 'Copy message', () => this.ctx.onCopy?.(message)));
    const senderOnline = message.senderSession !== undefined && this.ctx.client.users.has(message.senderSession);
    if (!message.own && senderOnline) {
      bar.append(tool('message', 'Message them', () => this.ctx.onMessageUser?.(message)));
      bar.append(tool('volumeOff', 'Mute for me', () => this.ctx.onMuteFor?.(message)));
    }
    return bar;
  }

  // A block opening near the bottom would push its own header off the top
  // while the list sticks to the latest message; let it grow downwards instead.
  expanding(frame) {
    if (!this.atBottom) return;
    const top = frame.getBoundingClientRect().top - this.box.getBoundingClientRect().top;
    const body = frame.querySelector('.code-body');
    const growth = body.scrollHeight - body.clientHeight;
    if (top - growth < 0) this.atBottom = false;
  }

  markFailed(message) {
    const row = this.box.querySelector(`[data-id="${message.id}"]`);
    if (!row || row.classList.contains('failed')) {
      return;
    }
    row.classList.add('failed');
    row.querySelector('.receipt')?.remove();
    row.querySelector('.body')?.append(this.failedNote(message));
    if (message.retryable) {
      row.querySelector('.tools')?.prepend(this.retryTool(message));
    }
  }

  failedNote(message) {
    const note = el('div', { className: 'failed-note' }, el('span', { textContent: `Not delivered · ${message.failed}` }));
    if (message.retryable) {
      const retry = el('button', { type: 'button', className: 'retry', textContent: 'Retry' });
      this.retryControl(retry, message);
      note.append(retry);
    }
    return note;
  }

  retryTool(message) {
    const button = el('button', { type: 'button', className: 'retry', innerHTML: ICON.retry });
    this.retryControl(button, message);
    return button;
  }

  retryControl(button, message) {
    button.setAttribute('aria-label', 'Try again, message not delivered');
    clickWithoutBubbling(button, () => this.ctx.client.retryText(message));
    showRetryEnabled(button, this.ctx.client.isConnected);
  }

  // Retry only works while connected; the buttons stay visible but disabled
  // while the client reconnects.
  refreshRetry() {
    for (const button of this.box.querySelectorAll('.retry')) {
      showRetryEnabled(button, this.ctx.client.isConnected);
    }
  }

  remove(id) {
    const row = this.box.querySelector(`.row[data-id="${id}"]`);
    if (!row) {
      return;
    }
    const group = presenceGroups.get(row);
    if (group?.messages.length > 1) {
      group.messages.shift();
      row.dataset.id = group.messages[0].id;
      renderPresence(group);
      return;
    }
    const before = row.previousElementSibling;
    const after = row.nextElementSibling;
    this.sizeWatcher.unobserve(row);
    row.remove();
    if (before?.classList.contains('day') && (!after || after.classList.contains('day'))) {
      before.remove();
    }
    // The next message may have been grouped under the removed one; build it
    // again so it gets back its own name and avatar if it needs them.
    const next = this.messageFor(after);
    if (after?.classList.contains('cont') && next) {
      const rebuilt = this.row(next, this.messageFor(previousRow(after)));
      this.sizeWatcher.unobserve(after);
      after.replaceWith(rebuilt);
      this.sizeWatcher.observe(rebuilt);
    }
    if (this.previous?.id === id) {
      this.previous = this.messageFor([...this.box.querySelectorAll('.row')].at(-1));
    }
    this.settledLayout = this.currentLayout();
  }

  messageFor(row) {
    return row ? (this.ctx.client.messages.find(message => message.id === row.dataset.id) ?? null) : null;
  }

  markDelivery(message) {
    const current = this.box.querySelector(`[data-id="${message.id}"] .receipt`);
    current?.replaceWith(receipt(message.delivery));
  }
}

const RECEIPT = {
  sending: { label: 'Sending', paths: '<circle cx="12" cy="12" r="7.5"/><path d="M12 8v4l2.5 1.5"/>' },
  sent: { label: 'Sent', paths: '<path d="M5 12.5l4.5 4.5L19 7.5"/>' },
  delivered: { label: 'Delivered to the server', paths: '<path d="M2.5 12.5L7 17l9.5-9.5"/><path d="M11 15.5l1.5 1.5L22 7.5"/>' },
};

function receipt(delivery) {
  const { label, paths } = RECEIPT[delivery];
  const mark = el('span', {
    className: `receipt ${delivery}`,
    innerHTML: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`,
  });
  mark.dataset.tip = label;
  mark.setAttribute('role', 'img');
  mark.setAttribute('aria-label', label);
  return mark;
}

export function copyText(text) {
  return navigator.clipboard?.writeText(text).then(() => true, () => false) ?? Promise.resolve(false);
}

// Each code block gets a header with its language, line count, a Copy
// button that copies the code exactly, and a toggle to fold it. The code is
// coloured once, here, when the row is built.
function addCodeBlocks(content, onExpand) {
  for (const pre of content.querySelectorAll('pre')) {
    if (pre.querySelector('pre')) continue;
    const text = pre.textContent;
    const code = pre.querySelector(':scope > code');
    const given = code?.className.match(/^language-(.+)$/)?.[1] ?? null;
    const { language, detected, tokens } = highlight(text, given);
    // Markup from other clients (line breaks, bold) is left as it came.
    const target = code ?? pre;
    if (![...target.querySelectorAll('*')].some(node => node.localName !== 'a')) {
      target.replaceChildren();
      for (const [kind, part] of tokens) {
        if (kind) {
          const span = el('span', { className: `tok-${kind}` });
          linkify(part, span);
          target.append(span);
        } else {
          linkify(part, target);
        }
      }
    }
    const lines = text.replace(/\n$/, '').split('\n').length;
    const long = lines > FOLD_OVER_LINES;
    const frame = el('div', { className: `code-block${long ? ' long collapsed' : ''}` });
    if (lines <= 3) frame.classList.add('short');
    const body = el('div', { className: 'code-body' });
    const label = el('span', { className: 'code-lang', textContent: language ?? 'code' });
    const toggle = el(
      'button',
      { type: 'button', className: 'code-toggle' },
      el('span', { className: 'code-chevron', innerHTML: ICON.chevron }),
      label,
      el('span', { className: 'code-lines', textContent: `${lines} ${lines === 1 ? 'line' : 'lines'}` })
    );
    if (detected) toggle.title = 'Language guessed from the code';
    const copy = el('button', { type: 'button', className: 'code-copy', innerHTML: ICON.copy });
    copy.dataset.tip = 'Copy code';
    copy.setAttribute('aria-label', 'Copy code');
    clickWithoutBubbling(copy, async () => {
      if (await copyText(text)) {
        copy.innerHTML = ICON.check;
        copy.classList.add('done');
        setTimeout(() => {
          copy.innerHTML = ICON.copy;
          copy.classList.remove('done');
        }, 1400);
      }
    });
    const more = el('button', { type: 'button', className: 'code-more', textContent: `Show all ${lines} lines` });
    const setExpanded = (expanded, animate) => {
      const from = body.getBoundingClientRect().height;
      if (expanded && animate) onExpand(frame);
      frame.classList.toggle('collapsed', !expanded);
      toggle.setAttribute('aria-expanded', String(expanded));
      toggle.setAttribute('aria-label', `${language ?? 'Code'}, ${lines} ${lines === 1 ? 'line' : 'lines'}, ${expanded ? 'expanded' : 'collapsed'}`);
      body.inert = !expanded && !long;
      more.hidden = expanded || !long;
      const duration = animate && !reducedMotion.matches ? parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--duration-panel')) : 0;
      const to = body.getBoundingClientRect().height;
      if (duration && from !== to) {
        body.animate([{ height: `${from}px` }, { height: `${to}px` }], { duration, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' });
      }
    };
    clickWithoutBubbling(toggle, () => setExpanded(frame.classList.contains('collapsed'), true));
    clickWithoutBubbling(more, () => setExpanded(true, true));
    setExpanded(!long, false);
    pre.replaceWith(frame);
    body.append(pre);
    frame.append(el('div', { className: 'code-head' }, toggle, copy), body, more);
  }
}

// The conversation as plain text, one message per paragraph, for Copy conversation.
export function transcriptText(messages) {
  return messages
    .filter(message => !message.scope?.system)
    .map(message => `${message.senderName ?? '…'} · ${message.date.toLocaleString([], { dateStyle: 'short', timeStyle: 'short' })}\n${messageText(message.html)}`)
    .join('\n\n');
}

function continuesGroup(message, previous) {
  if (!previous || previous.scope?.system) {
    return false;
  }
  return (
    previous.senderSession === message.senderSession &&
    previous.senderName === message.senderName &&
    scopeKey(previous.scope) === scopeKey(message.scope) &&
    message.date - previous.date < GROUP_WINDOW_MS &&
    dayKey(previous.date) === dayKey(message.date)
  );
}

function showRetryEnabled(button, connected) {
  button.disabled = !connected;
  button.dataset.tip = connected ? 'Retry' : 'Retry when connected';
}

function previousRow(element) {
  let node = element.previousElementSibling;
  while (node && !node.classList.contains('row')) {
    node = node.previousElementSibling;
  }
  return node;
}

function canGroupPresence(first, message) {
  const presence = message.presence;
  const elapsed = message.date - first.date;
  return message.scope?.system && presence && elapsed >= 0 && elapsed <= PRESENCE_WINDOW_MS &&
    presence.kind === first.presence.kind &&
    presence.channelId === first.presence.channelId &&
    presence.channelName === first.presence.channelName &&
    presence.how === first.presence.how;
}

function presenceAction({ kind, channelName, how }, count) {
  if (kind === 'join') return 'joined';
  if (kind === 'move') return `moved to ${channelName}`;
  if (!how || how === 'disconnected') return 'left';
  return count === 1 ? how : how.replace(/^was /, 'were ');
}

function renderPresence(group) {
  const { row, messages } = group;
  row.querySelector('time').textContent = shortTime(messages.at(-1).date);
  row.title = messages.map(({ presence, date }) => `${presence.name} · ${date.toLocaleTimeString()}`).join('\n');
  showAllNames(group);
}

function presenceName(message) {
  return el('strong', { className: 'who', textContent: message.presence.name });
}

function showAllNames({ row, content, messages }) {
  row.classList.remove('hide-time');
  content.replaceChildren();
  messages.forEach((message, index) => {
    if (index) content.append(index === messages.length - 1 ? ' and ' : ', ');
    content.append(presenceName(message));
  });
  content.append(' ', presenceAction(messages.at(-1).presence, messages.length));
}

function overflowsLine({ body }) {
  return body.offsetHeight > parseFloat(getComputedStyle(body).lineHeight);
}

function fitPresence(groups) {
  const withoutTime = groups.filter(overflowsLine);
  for (const { row } of withoutTime) row.classList.add('hide-time');

  const abbreviated = withoutTime.filter(group => group.messages.length > 1 && overflowsLine(group));
  for (const group of abbreviated) showAbbreviation(group, group.messages.length > 2);

  const counts = abbreviated.filter(group => group.messages.length > 2 && overflowsLine(group));
  for (const group of counts) showAbbreviation(group, false);
}

function showAbbreviation(group, includeFirst) {
  const { messages, content } = group;
  const count = messages.length;
  const action = presenceAction(messages.at(-1).presence, count);
  const others = el('button', { type: 'button', className: 'others' });
  clickWithoutBubbling(others, () => {
    group.expanded = true;
    showAllNames(group);
    group.onExpand();
  });
  if (includeFirst) {
    others.textContent = `and ${count - 1} others`;
    content.replaceChildren(presenceName(messages[0]), ' ', others, ' ', action);
  } else {
    others.textContent = `${count} people`;
    content.replaceChildren(others, ' ', action);
  }
}

const presenceIcons = { join: 'userPlus', leave: 'userMinus', move: 'join' };

function systemRow(message, onExpand) {
  const row = el('div', { className: 'row system' });
  row.dataset.id = message.id;
  const icon = presenceIcons[message.presence?.kind] ?? 'info';
  const gutter = el('div', { className: 'gutter', innerHTML: ICON[icon] });
  const content = el('div', { className: 'content' });
  const time = el('time', { textContent: shortTime(message.date) });
  const body = el('div', { className: 'body' }, content, time);
  row.append(gutter, body);
  if (message.presence) {
    const group = { row, body, content, messages: [message], expanded: false, onExpand };
    row.classList.add('presence');
    presenceGroups.set(row, group);
  } else {
    content.append(sanitize(message.html));
  }
  return row;
}

function divider(text, kind) {
  return el('div', { className: `divider ${kind}` }, el('span', { textContent: text }));
}

function scopeKey(scope) {
  if (scope?.sessions?.length) {
    return `dm:${scope.sessions.join(',')}`;
  }
  if (scope?.treeId !== undefined) {
    return `tree:${scope.treeId}`;
  }
  return `ch:${scope?.channelId ?? 0}`;
}

function scopeTag(scope, client) {
  if (!scope) {
    return null;
  }
  if (scope.sessions?.length) {
    return 'DM';
  }
  if (scope.treeId !== undefined) {
    return `#${client.channels.get(scope.treeId)?.name ?? 'channel'} +`;
  }
  if (scope.channelId !== undefined && scope.channelId !== client.myChannel?.channelId) {
    return `#${client.channels.get(scope.channelId)?.name ?? 'channel'}`;
  }
  return null;
}

function dayKey(date) {
  return `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
}

function relativeDay(date) {
  const today = new Date();
  const yesterday = new Date(today);
  yesterday.setDate(today.getDate() - 1);
  if (dayKey(date) === dayKey(today)) {
    return 'Today';
  }
  if (dayKey(date) === dayKey(yesterday)) {
    return 'Yesterday';
  }
  return null;
}

function dayLabel(date) {
  return relativeDay(date) ?? date.toLocaleDateString([], { weekday: 'long', month: 'long', day: 'numeric' });
}

function shortTime(date) {
  return date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}
