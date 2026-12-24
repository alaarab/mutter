import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { test } from 'node:test';
import { unusedPort } from '../../web/test/harness.mjs';

test('push to talk from other windows and a crashed page behave', { timeout: 60_000 }, async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mutter-window-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const env = { ...process.env, PORT: String(await unusedPort()), PORTABLE_EXECUTABLE_DIR: directory };
  delete env.ELECTRON_RUN_AS_NODE;
  const electron = createRequire(import.meta.url)('electron');
  const probe = fileURLToPath(new URL('window-probe.mjs', import.meta.url));
  const child = spawn(electron, [probe, ...(process.platform === 'linux' ? ['--no-sandbox'] : [])], { env });
  t.after(() => child.kill('SIGKILL'));
  let output = '';
  child.stdout.on('data', bytes => output += bytes);
  child.stderr.on('data', bytes => output += bytes);
  const code = await new Promise((resolve, reject) => { child.once('exit', resolve); child.once('error', reject); });
  assert.equal(code, 0, output);
  assert.match(output, /PASS: push to talk from other windows/);
  assert.match(output, /PASS: a crashed page is loaded again/);
});
