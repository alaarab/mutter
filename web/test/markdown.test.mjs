import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { markdownToHtml } from '../app/markdown.js';

const cases = JSON.parse(readFileSync(new URL('./fixtures/markdown.json', import.meta.url), 'utf8'));

for (const { name, markdown, html } of cases) {
  test(`markdown: ${name}`, () => {
    assert.equal(markdownToHtml(markdown), html);
  });
}

test('a flood of closing brackets after a link is trimmed at once', { timeout: 5000 }, () => {
  const brackets = ')'.repeat(131_000);
  assert.equal(markdownToHtml(`https://a.b${brackets}`), `<a href="https://a.b">https://a.b</a>${brackets}`);
});
