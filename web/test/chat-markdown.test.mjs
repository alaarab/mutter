import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startEnvironment, openClient, sendFromComposer } from './harness.mjs';

const PYTHON = [
  'import sys',
  '',
  'def greet(name):',
  '    print("hello", name)',
  '',
  'for index in range(3):  # loop',
  ...Array.from({ length: 14 }, (_, line) => `    greet(${line})`),
].join('\n');
const MARKDOWN = 'Plan for **tonight**:\n- bring `snacks`\n- _maybe_ games\n```\nnpm run raid\n  --loud\n```';

test('Markdown is sent as HTML, shown formatted, copied as text, and own messages show delivery', { timeout: 90_000 }, async (t) => {
  const environment = await startEnvironment();
  t.after(() => environment.close());
  const reader = await openClient(environment, 'Reader');
  const writer = await openClient(environment, 'Writer');

  await sendFromComposer(writer, MARKDOWN);
  const received = `[...document.querySelectorAll('#messages .row:not(.own) .content')].at(-1)`;
  await reader.waitFor(`!!${received}?.querySelector('pre')`, { label: 'the formatted message arrived' });
  assert.equal(await reader.eval(`${received}.querySelector('b').textContent`), 'tonight');
  assert.deepEqual(await reader.eval(`[...${received}.querySelectorAll('li')].map(item => item.textContent)`), ['bring snacks', 'maybe games']);
  assert.equal(await reader.eval(`${received}.querySelector('li code').textContent`), 'snacks');
  assert.equal(await reader.eval(`${received}.querySelector('.code-block pre').textContent`), 'npm run raid\n  --loud');
  assert.ok(await reader.eval(`!!${received}.querySelector('.code-block .code-copy')`), 'code blocks offer their own Copy button');
  assert.equal(await reader.eval(`${received}.querySelector('.code-lang').textContent`), 'bash', 'an unlabelled npm command is guessed as shell');
  assert.equal(await reader.eval(`${received}.querySelector('.code-toggle').getAttribute('aria-expanded')`), 'true', 'short blocks start open');

  const own = `[...document.querySelectorAll('#messages .row.own')].at(-1)`;
  await writer.waitFor(`!!${own}?.querySelector('.receipt.delivered')`, { label: 'the first message was confirmed' });
  await sendFromComposer(writer, 'Try this:\n```python\n' + PYTHON + '\n```');
  await reader.waitFor(`!!${received}?.querySelector('code.language-python')`, { label: 'the python block arrived with its language' });
  const block = `${received}.querySelector('.code-block')`;
  assert.equal(await reader.eval(`${block}.querySelector('.code-lang').textContent`), 'python');
  assert.equal(await reader.eval(`${block}.querySelector('.code-lines').textContent`), '20 lines');
  assert.deepEqual(
    await reader.eval(`[...${block}.querySelectorAll('.tok-keyword')].slice(0, 3).map(span => span.textContent)`),
    ['import', 'def', 'for'],
    'keywords are coloured'
  );
  assert.ok(await reader.eval(`${block}.querySelector('.tok-string')?.textContent === '"hello"'`), 'strings are coloured');
  assert.ok(await reader.eval(`${block}.querySelector('.tok-comment')?.textContent === '# loop'`), 'comments are coloured');
  assert.equal(await reader.eval(`${block}.querySelector('pre').textContent`), PYTHON, 'colouring keeps the code exactly');
  assert.ok(await reader.eval(`${block}.classList.contains('collapsed')`), 'long blocks start folded');
  assert.equal(await reader.eval(`${block}.querySelector('.code-toggle').getAttribute('aria-expanded')`), 'false');
  assert.equal(await reader.eval(`${block}.querySelector('.code-more').textContent`), 'Show all 20 lines');
  const folded = await reader.eval(`${block}.querySelector('.code-body').getBoundingClientRect().height`);
  const copied = await reader.eval(`(async () => {
    let copied = null;
    navigator.clipboard.writeText = async text => { copied = text; };
    ${block}.querySelector('.code-copy').click();
    await new Promise(resolve => setTimeout(resolve, 50));
    return copied;
  })()`);
  assert.equal(copied, PYTHON, 'Copy copies the whole code even while folded');
  await reader.eval(`${block}.querySelector('.code-more').click()`);
  await reader.waitFor(`${block}.querySelector('.code-toggle').getAttribute('aria-expanded') === 'true'`, { label: 'Show all opens the block' });
  await reader.waitFor(`!${block}.getAnimations({ subtree: true }).length`, { label: 'the opening animation finished' });
  const open = await reader.eval(`${block}.querySelector('.code-body').getBoundingClientRect().height`);
  assert.ok(open > folded * 2, `the open block shows every line (${folded} -> ${open})`);
  assert.ok(
    await reader.eval(`${block}.querySelector('.code-head').getBoundingClientRect().top >= document.getElementById('messages').getBoundingClientRect().top - 1`),
    'opening the newest block keeps its header in view'
  );
  assert.ok(await reader.eval(`${block}.querySelector('.code-more').hidden`));
  await reader.eval(`${block}.querySelector('.code-toggle').click()`);
  assert.equal(await reader.eval(`${block}.querySelector('.code-toggle').getAttribute('aria-expanded')`), 'false', 'the header folds it again');

  await writer.waitFor(`!!${own}?.querySelector('.receipt.delivered')`, { label: 'the server confirmed the message' });
  assert.equal(await writer.eval(`${own}.querySelector('.receipt').getAttribute('aria-label')`), 'Delivered to the server');
  assert.equal(await reader.eval(`document.querySelectorAll('#messages .row:not(.own) .receipt').length`), 0, 'only your own messages carry ticks');

  const transcript = await reader.eval(`(async () => {
    const { transcriptText } = await import('/app/messages.js');
    return transcriptText(mutter.client.messages);
  })()`);
  assert.match(transcript, /^Writer · .+\nPlan for tonight:\n- bring snacks\n- maybe games\nnpm run raid\n {2}--loud$/m);
  assert.ok(await reader.eval(`!document.getElementById('copyChatBtn').hidden`), 'the chat header offers Copy conversation');

  environment.server.config.messageLength = 20;
  await sendFromComposer(writer, 'This one is far too long for the server');
  await writer.waitFor(`${own}.classList.contains('failed')`, { label: 'the refused message is marked' });
  assert.equal(await writer.eval(`${own}.querySelector('.receipt')`), null, 'a refused message shows no ticks');
  assert.match(await writer.eval(`${own}.querySelector('.failed-note').textContent`), /^Not delivered/);
  assert.ok(
    await writer.eval(`[...document.querySelectorAll('#messages .row.own')].at(-2).querySelector('.receipt.delivered') !== null`),
    'the refusal is pinned on the message it was about, not an earlier one'
  );
  assert.deepEqual(reader.errors(), []);
  assert.deepEqual(writer.errors(), []);
});

test('a long code block keeps its header in view while scrolling through it', { timeout: 90_000 }, async (t) => {
  const environment = await startEnvironment();
  t.after(() => environment.close());
  const reader = await openClient(environment, 'Reader');
  const writer = await openClient(environment, 'Writer');
  await reader.send('Emulation.setDeviceMetricsOverride', { width: 1180, height: 700, deviceScaleFactor: 1, mobile: false });
  const lines = Array.from({ length: 60 }, (_, index) => `echo "line ${index + 1}"`).join('\n');
  await sendFromComposer(writer, '```bash\n' + lines + '\n```');
  const block = `[...document.querySelectorAll('#messages .row:not(.own) .code-block')].at(-1)`;
  await reader.waitFor(`!!${block}?.querySelector('.code-more')`, { label: 'the long block arrived folded' });
  await reader.eval(`${block}.querySelector('.code-more').click()`);
  await reader.waitFor(`${block}.querySelector('.code-toggle').getAttribute('aria-expanded') === 'true'`);
  await sendFromComposer(writer, 'Thanks, looks good');
  await reader.waitFor(`[...document.querySelectorAll('#messages .row .content')].some((content) => content.textContent === 'Thanks, looks good')`);
  await new Promise((resolve) => setTimeout(resolve, 800));
  // Scroll so the block's top is well above the chat, its middle in view.
  const placement = await reader.eval(`(async () => {
    const box = document.getElementById('messages');
    const code = ${block};
    box.scrollTop += code.getBoundingClientRect().top - box.getBoundingClientRect().top + code.offsetHeight / 2;
    await new Promise((resolve) => setTimeout(resolve, 150));
    const head = code.querySelector('.code-head').getBoundingClientRect();
    const blockTop = code.getBoundingClientRect().top;
    // Sticky positions sit inside the chat's padding.
    const boxTop = box.getBoundingClientRect().top + parseFloat(getComputedStyle(box).paddingTop);
    const copy = code.querySelector('.code-copy').getBoundingClientRect();
    const hit = document.elementFromPoint(copy.left + copy.width / 2, copy.top + copy.height / 2);
    return { headTop: head.top, blockTop, boxTop, copyReachable: !!hit?.closest('.code-copy') };
  })()`);
  assert.ok(placement.blockTop < placement.boxTop - 100, `the block starts above the chat (${JSON.stringify(placement)})`);
  assert.ok(Math.abs(placement.headTop - placement.boxTop) < 2, `the header sticks to the top of the chat (${JSON.stringify(placement)})`);
  assert.ok(placement.copyReachable, 'Copy can still be clicked');
  assert.deepEqual(reader.errors(), []);
});

test('list numbers, links and transparent images look the way they were sent', { timeout: 60_000 }, async (t) => {
  const environment = await startEnvironment();
  t.after(() => environment.close());
  const page = await openClient(environment, 'Alpha');
  const own = `[...document.querySelectorAll('#messages .row.own')].at(-1)`;

  await sendFromComposer(page, '3. third\n4. fourth');
  await page.waitFor(`${own}?.querySelector('li')?.textContent === 'third'`);
  assert.equal(await page.eval(`${own}.querySelector('ol').start`), 3);

  const rendered = await page.eval(`(async () => {
    const { sanitize } = await import('/app/chat.js');
    const render = (html) => { const host = document.createElement('div'); host.append(sanitize(html)); return host; };
    const links = (text) => [...render(text).querySelectorAll('a')].map((link) => link.getAttribute('href'));
    return {
      start: render('<ol start="2 onclick=x"><li>x</li></ol>').innerHTML,
      text: render('Look at https://example.com/page. Now!').textContent,
      links: links('https://example.com/page. (https://example.com/a), https://example.com/b_(c) https://example.com/?q=1&amp;r=2! https://example.com/d'),
    };
  })()`);
  assert.equal(rendered.start, '<ol><li>x</li></ol>');
  assert.equal(rendered.text, 'Look at https://example.com/page. Now!');
  assert.deepEqual(rendered.links, [
    'https://example.com/page',
    'https://example.com/a',
    'https://example.com/b_(c)',
    'https://example.com/?q=1&r=2',
    'https://example.com/d',
  ]);

  const corner = await page.eval(`(async () => {
    const { imageToHtml } = await import('/app/chat.js');
    const canvas = new OffscreenCanvas(40, 40);
    canvas.getContext('2d').fillRect(10, 10, 20, 20);
    const image = new Image();
    image.src = (await imageToHtml(await canvas.convertToBlob())).match(/"(.+)"/)[1];
    await image.decode();
    const context = new OffscreenCanvas(40, 40).getContext('2d');
    context.drawImage(image, 0, 0);
    return [...context.getImageData(2, 2, 1, 1).data];
  })()`);
  assert.ok(corner.every((value) => value > 240), `the transparent corner became ${corner}`);
  assert.deepEqual(page.errors(), []);
});

test('copying a long list counts forward once in messages and transcripts', { timeout: 30_000 }, async (t) => {
  const environment = await startEnvironment();
  t.after(() => environment.close());
  const page = await openClient(environment, 'Reader');
  const result = await page.eval(String.raw`(async () => {
    const { messageText } = await import('/app/chat.js');
    const { transcriptText } = await import('/app/messages.js');
    const html = '<ol start="7">' + '<li>item</li>'.repeat(3000) + '</ol>';
    const expected = Array.from({ length: 3000 }, (_, i) => (i + 7) + '. item').join('\n');
    // Count rescans instead of depending on how fast this computer is.
    let reads = 0;
    const children = Object.getOwnPropertyDescriptor(Element.prototype, 'children').get;
    Object.defineProperty(HTMLOListElement.prototype, 'children', {
      configurable: true, get() { reads++; return children.call(this); },
    });
    try {
      const single = messageText(html);
      const transcript = transcriptText([{ html, senderName: 'Writer', date: new Date() }]);
      return [single === expected, transcript.endsWith(expected), reads];
    } finally {
      delete HTMLOListElement.prototype.children;
    }
  })()`);
  assert.deepEqual(result, [true, true, 0]);
});
