// The .cue deck package: export → import round trip, and refusal of
// malformed or tampered packages.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { startServer, makeDeck, REPO } from './helpers.mjs';
import { writeZip, readZip, openPackage } from '../cuepack.mjs';

let s;
before(async () => { s = await startServer(); });
after(async () => { await s.stop(); });

const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
function pkg(files, manifestPatch = {}) {
  const manifest = {
    format: 'cue-deck', formatVersion: 1, title: 'Test', deck: 'Test.html',
    files: files.map((f) => ({ path: f.name, size: f.data.length, sha256: sha(f.data) })),
    ...manifestPatch,
  };
  return writeZip([{ name: 'manifest.json', data: Buffer.from(JSON.stringify(manifest)) }, ...files]);
}
const deckFile = (name = 'Test.html', body = '<deck-stage><section>Hi</section></deck-stage>') =>
  ({ name, data: Buffer.from('<!DOCTYPE html><html><head><title>Test</title><script src="deck-stage.js"></script></head><body>' + body + '</body></html>') });

test('zip writer and reader round-trip', () => {
  const files = [{ name: 'a.txt', data: Buffer.from('hello'.repeat(100)) }, { name: 'b/c.png', data: crypto.randomBytes(300) }];
  const back = readZip(writeZip(files));
  assert.deepEqual(back.map((f) => f.name), ['a.txt', 'b/c.png']);
  assert.ok(back[0].data.equals(files[0].data) && back[1].data.equals(files[1].data));
});

test('export then import a deck', async () => {
  const rel = makeDeck(s.root, 'Workshop Día 1');
  const exp = await s.api('/api/export-cue?path=' + encodeURIComponent(rel));
  assert.equal(exp.status, 200);
  assert.match(exp.headers.get('content-disposition'), /\.cue/);
  const opened = openPackage(exp.data);
  assert.deepEqual(opened.files.map((f) => f.name).sort(), ['Workshop Día 1.html', 'assets/logo.png', 'deck-stage.js']);
  assert.equal(opened.manifest.slides, 2);
  assert.deepEqual(opened.warnings, [], 'a plain deck raises no warnings');

  const staged = await s.api('/api/inbox', exp.data, { 'Content-Type': 'application/octet-stream', 'X-CUE-Filename': encodeURIComponent('Workshop Día 1.cue') });
  assert.equal(staged.status, 200, JSON.stringify(staged.data));
  assert.equal(staged.data.title, 'Workshop Día 1');
  assert.equal(staged.data.exists, false);

  const again = await s.api('/api/inbox/' + staged.data.id);
  assert.equal(again.data.id, staged.data.id);

  const inst = await s.api('/api/inbox/install', { id: staged.data.id, mode: 'copy' });
  assert.equal(inst.status, 200, JSON.stringify(inst.data));
  assert.equal(inst.data.path, 'Received/Workshop Día 1/Workshop Día 1.html');
  const installed = path.join(s.root, 'Received', 'Workshop Día 1');
  assert.ok(fs.existsSync(path.join(installed, 'assets', 'logo.png')));

  // Same deck again: "Keep both" installs beside it, "Replace" trashes the old one.
  const s2 = await s.api('/api/inbox', exp.data, { 'Content-Type': 'application/octet-stream' });
  assert.equal(s2.data.exists, true);
  const copy = await s.api('/api/inbox/install', { id: s2.data.id, mode: 'copy' });
  assert.equal(copy.data.path, 'Received/Workshop Día 1 (2)/Workshop Día 1.html');
  const s3 = await s.api('/api/inbox', exp.data, { 'Content-Type': 'application/octet-stream' });
  const rep = await s.api('/api/inbox/install', { id: s3.data.id, mode: 'replace' });
  assert.equal(rep.status, 200);
  assert.ok(fs.readdirSync(path.join(s.root, '.cue-trash')).some((n) => n.endsWith('Workshop Día 1')));

  const decks = await s.api('/api/decks');
  assert.ok(decks.data.some((d) => d.group === 'Received'), 'appears in the library under Received');
});

test('a deck in a shared folder travels with the files it uses', async () => {
  const dir = path.join(s.root, 'Shared');
  fs.mkdirSync(path.join(dir, 'img'), { recursive: true });
  fs.copyFileSync(path.join(REPO, 'templates', 'new-deck', 'deck-stage.js'), path.join(dir, 'deck-stage.js'));
  fs.writeFileSync(path.join(dir, 'img', 'a.png'), 'x');
  fs.writeFileSync(path.join(dir, 'notes.docx'), 'not part of the deck');
  fs.writeFileSync(path.join(dir, 'One.html'), '<html><head><title>One</title><script src="deck-stage.js"></script></head><body><deck-stage><section><img src="img/a.png"><img src="img/missing.png"></section></deck-stage></body></html>');
  fs.writeFileSync(path.join(dir, 'Two.html'), '<html><body><deck-stage><section>2</section></deck-stage></body></html>');
  const exp = await s.api('/api/export-cue?path=' + encodeURIComponent('Shared/One.html'));
  const opened = openPackage(exp.data);
  assert.deepEqual(opened.files.map((f) => f.name).sort(), ['One.html', 'deck-stage.js', 'img/a.png']);
  assert.deepEqual(opened.manifest.missing, ['img/missing.png']);
  assert.ok(opened.warnings.some((w) => w.level === 'warn'), 'recipient is told files are missing');
});

test('warns about decks that run their own code', () => {
  const files = [deckFile('Test.html', '<deck-stage><section onclick="steal()">x</section></deck-stage><script>fetch("/api/delete-deck")</script>')];
  const { warnings } = openPackage(pkg(files));
  const danger = warnings.find((w) => w.level === 'danger');
  assert.ok(danger, 'danger warning');
  assert.ok(danger.items.some((i) => i.includes('inline script')));
});

test('refuses unsafe or tampered packages', async () => {
  const bad = [
    ['path traversal', pkg([deckFile(), { name: '../evil.html', data: Buffer.from('x') }])],
    ['absolute path', pkg([deckFile(), { name: '/etc/evil.js', data: Buffer.from('x') }])],
    ['hidden file', pkg([deckFile(), { name: '.bashrc', data: Buffer.from('x') }])],
    ['executable', pkg([deckFile(), { name: 'run.exe', data: Buffer.from('x') }])],
    ['undeclared file', (() => { const m = { format: 'cue-deck', formatVersion: 1, title: 'T', deck: 'Test.html', files: [] };
      return writeZip([{ name: 'manifest.json', data: Buffer.from(JSON.stringify(m)) }, deckFile()]); })()],
    ['altered file', pkg([deckFile()], { files: [{ path: 'Test.html', sha256: '0'.repeat(64) }] })],
    ['no deck', pkg([deckFile()], { deck: 'Other.html' })],
    ['newer format', pkg([deckFile()], { formatVersion: 99 })],
    ['not a zip', Buffer.from('hello, this is not a zip file at all')],
  ];
  for (const [label, buf] of bad) {
    const r = await s.api('/api/inbox', buf, { 'Content-Type': 'application/octet-stream' });
    assert.equal(r.status, 400, label + ': ' + JSON.stringify(r.data));
  }
  assert.ok(!fs.existsSync(path.join(path.dirname(s.root), 'evil.html')));
});
