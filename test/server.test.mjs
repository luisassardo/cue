// Smoke tests for the local server: library, saving, backups and the request
// guard that keeps other web pages away from your decks.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { startServer, makeDeck } from './helpers.mjs';

let s;
before(async () => { s = await startServer(); });
after(async () => { await s.stop(); });

/** Raw request, so headers like Host can be set freely. */
function raw(method, p, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: s.port, method, path: p, headers }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => resolve({ status: res.statusCode, data }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

test('lists decks and reports its version', async () => {
  const rel = makeDeck(s.root, 'Alpha');
  const { status, data } = await s.api('/api/decks');
  assert.equal(status, 200);
  const d = data.find((x) => x.path === rel.split('/').join(path.sep));
  assert.ok(d, 'deck listed');
  assert.equal(d.slides, 2);
  const ping = await s.api('/api/ping');
  assert.equal(ping.data.app, 'cue');
  assert.match(ping.data.version, /^\d+\.\d+\.\d+/);
});

test('writes server.json so a second launch can find it', () => {
  const info = JSON.parse(fs.readFileSync(path.join(s.config, 'server.json'), 'utf8'));
  assert.equal(info.port, s.port);
});

test('refuses requests from other web sites', async () => {
  makeDeck(s.root, 'Target');
  const body = JSON.stringify({ path: 'Target/Target.html', name: 'Pwned' });
  // A form/fetch from another site: text/plain needs no preflight, so it must be refused here.
  let r = await raw('POST', '/api/rename-deck', { headers: { 'Content-Type': 'text/plain', Host: '127.0.0.1:' + s.port }, body });
  assert.equal(r.status, 415);
  r = await raw('POST', '/api/rename-deck', {
    headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example', Host: '127.0.0.1:' + s.port }, body });
  assert.equal(r.status, 403);
  r = await raw('POST', '/api/rename-deck', {
    headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'cross-site', Host: '127.0.0.1:' + s.port }, body });
  assert.equal(r.status, 403);
  // DNS rebinding: right address, foreign Host name.
  r = await raw('GET', '/api/decks', { headers: { Host: 'attacker.example:' + s.port } });
  assert.equal(r.status, 403);
  assert.ok(fs.existsSync(path.join(s.root, 'Target', 'Target.html')), 'deck untouched');
});

test('accepts its own pages', async () => {
  makeDeck(s.root, 'Mine');
  const r = await raw('POST', '/api/rename-deck', {
    headers: { 'Content-Type': 'application/json', Origin: 'http://localhost:' + s.port, Host: 'localhost:' + s.port },
    body: JSON.stringify({ path: 'Mine/Mine.html', name: 'Mine 2' }) });
  assert.equal(r.status, 200, r.data);
  assert.ok(fs.existsSync(path.join(s.root, 'Mine 2', 'Mine 2.html')));
});

test('a malformed URL is a 400, not a crash', async () => {
  const r = await raw('GET', '/%E0%A4%A', { headers: { Host: '127.0.0.1:' + s.port } });
  assert.equal(r.status, 400);
  const again = await s.api('/api/ping');
  assert.equal(again.status, 200, 'server still up');
});

test('save refuses to overwrite changes made elsewhere', async () => {
  const rel = makeDeck(s.root, 'Beta');
  const file = path.join(s.root, ...rel.split('/'));
  const page = await s.api('/files/' + rel.split('/').map(encodeURIComponent).join('/'));
  const html = page.data.toString('utf8');
  const m = html.match(/window\.__cueMtime=([\d.]+)/);
  assert.ok(m, 'editor page carries the file mtime');
  const base = Number(m[1]);

  const ok = await s.api('/api/save', { path: rel, stage: '<section>Edited</section>', baseMtime: base });
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  assert.equal(typeof ok.data.mtime, 'number');

  // Someone else edits the file…
  const later = new Date(Date.now() + 5000);
  fs.utimesSync(file, later, later);
  const stale = await s.api('/api/save', { path: rel, stage: '<section>Mine</section>', baseMtime: ok.data.mtime });
  assert.equal(stale.status, 409);
  assert.match(fs.readFileSync(file, 'utf8'), /Edited/);
});

test('autosave does not churn backups', async () => {
  const rel = makeDeck(s.root, 'Gamma');
  for (let i = 0; i < 5; i++) {
    const r = await s.api('/api/save', { path: rel, stage: '<section>v' + i + '</section>' });
    assert.equal(r.status, 200);
  }
  const dir = path.join(s.root, '.cue-backups', 'Gamma__Gamma.html');
  assert.equal(fs.readdirSync(dir).length, 1, 'one backup per 5 minutes of editing');
});

test('paths outside the decks folder are refused', async () => {
  const r = await s.api('/api/notes?path=' + encodeURIComponent('../../etc/passwd'));
  assert.equal(r.status, 400);
});

test('exports a PDF with a Chromium browser (Chrome, Edge, Brave…)', async (t) => {
  const rel = makeDeck(s.root, 'Pdf');
  const r = await s.api('/api/pdf?path=' + encodeURIComponent(rel));
  if (r.status === 501) return t.skip('no Chromium-based browser on this machine');
  assert.equal(r.status, 200, String(r.data));
  assert.equal(r.data.subarray(0, 5).toString(), '%PDF-');
});
