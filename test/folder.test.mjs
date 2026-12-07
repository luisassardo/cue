// The decks folder: CUE only shows what is inside the folder the person
// chose, asks for one when none is chosen, and can switch without a restart.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startServer, makeDeck, tmpDir } from './helpers.mjs';

test('with no folder chosen, the library is empty and deck actions ask for one', async () => {
  const s = await startServer({ noRoot: true });
  try {
    const f = await s.api('/api/folder');
    assert.equal(f.status, 200);
    assert.equal(f.data.root, null);
    assert.deepEqual((await s.api('/api/decks')).data, []);
    const r = await s.api('/api/new-deck', { name: 'X' });
    assert.equal(r.status, 409);
  } finally { await s.stop(); }
});

test('switching folders shows only the decks inside the new folder, and is remembered', async () => {
  const s = await startServer();
  try {
    makeDeck(s.root, 'OldOne');
    const other = tmpDir('other');
    const rel = makeDeck(other, 'NewOne');
    const r = await s.api('/api/folder', { path: other });
    assert.equal(r.status, 200);
    assert.equal(r.data.root, path.resolve(other));
    const titles = (await s.api('/api/decks')).data.map((d) => d.title);
    assert.deepEqual(titles, ['NewOne']);
    // Files outside the chosen folder are no longer reachable.
    assert.equal((await s.api('/files/' + encodeURI(rel))).status, 200);
    assert.notEqual((await s.api('/files/../' + path.basename(s.root) + '/OldOne/OldOne.html')).status, 200);
    const conf = fs.readFileSync(path.join(s.config, 'cue.conf'), 'utf8');
    assert.ok(conf.includes('DECKS_FOLDER="' + path.resolve(other) + '"'));
  } finally { await s.stop(); }
});

test('a missing folder is refused', async () => {
  const s = await startServer();
  try {
    const r = await s.api('/api/folder', { path: path.join(s.root, 'nope') });
    assert.equal(r.status, 400);
    assert.equal((await s.api('/api/folder')).data.root, path.resolve(s.root));
  } finally { await s.stop(); }
});

test('the folder picker result is used; cancelling keeps the current folder', async () => {
  const picked = tmpDir('picked');
  makeDeck(picked, 'Picked');
  const s = await startServer({ noRoot: true, env: { CUE_PICK_FOLDER: picked } });
  try {
    const r = await s.api('/api/folder/choose', {});
    assert.equal(r.data.root, path.resolve(picked));
    assert.deepEqual((await s.api('/api/decks')).data.map((d) => d.title), ['Picked']);
  } finally { await s.stop(); }
  const c = await startServer({ env: { CUE_PICK_FOLDER: '' } });
  try {
    const r = await c.api('/api/folder/choose', {});
    assert.equal(r.data.cancelled, true);
    assert.equal(r.data.root, path.resolve(c.root));
  } finally { await c.stop(); }
});

test('a saved folder is used on the next start; CUE_DEFAULT_ROOT only when none is saved', async () => {
  const saved = tmpDir('saved');
  const fallback = tmpDir('fallback');
  const s = await startServer({ noRoot: true, env: { CUE_DEFAULT_ROOT: fallback } });
  try {
    assert.equal((await s.api('/api/folder')).data.root, path.resolve(fallback));
    fs.writeFileSync(path.join(s.config, 'cue.conf'), 'DECKS_FOLDER="' + saved + '"\n');
  } finally { await s.stop(); }
  const again = await startServer({ noRoot: true, env: { CUE_DEFAULT_ROOT: fallback, CUE_CONFIG_DIR: s.config } });
  try {
    assert.equal((await again.api('/api/folder')).data.root, path.resolve(saved));
  } finally { await again.stop(); }
});
