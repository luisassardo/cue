// The launcher must work from a read-only install (/opt/cue, Program Files)
// and must reuse a CUE that is already running.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { REPO, tmpDir, freePort, waitFor } from './helpers.mjs';

// Every module the launcher and server load, as an installed copy would have them.
const FILES = fs.readdirSync(REPO).filter((f) => f.endsWith('.mjs') || f === 'package.json');

test('starts from a read-only install folder and remembers the decks folder per user', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async () => {
  const install = tmpDir('install');
  for (const f of FILES) fs.copyFileSync(path.join(REPO, f), path.join(install, f));
  fs.chmodSync(install, 0o555);
  const decks = tmpDir('decks');
  const config = tmpDir('config');
  const port = await freePort();
  const env = { ...process.env, CUE_CONFIG_DIR: config, CUE_PORT: String(port), CUE_NO_BROWSER: '1' };
  const p = spawn(process.execPath, [path.join(install, 'start.mjs'), decks], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    await waitFor(p, 'Decks folder:');
    assert.match(fs.readFileSync(path.join(config, 'cue.conf'), 'utf8'), new RegExp(decks.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')));
    // A second launch finds the running one instead of starting another.
    const second = spawn(process.execPath, [path.join(install, 'start.mjs')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    await waitFor(second, 'already running');
  } finally {
    p.kill();
    fs.chmodSync(install, 0o755);
  }
});
