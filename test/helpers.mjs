// Shared helpers for the smoke tests: start a real CUE server on a free port
// against a temporary decks folder and a temporary settings folder.
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const tmpDir = (label) => fs.mkdtempSync(path.join(os.tmpdir(), 'cue-test-' + label + '-'));

export const freePort = () => new Promise((resolve) => {
  const s = net.createServer();
  s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

/** Wait until `proc` prints `text` on stdout (or fail after `ms`). */
export function waitFor(proc, text, ms = 10000) {
  return new Promise((resolve, reject) => {
    let out = '';
    const t = setTimeout(() => reject(new Error('Timed out waiting for "' + text + '". Output:\n' + out)), ms);
    const on = (d) => { out += d; if (out.includes(text)) { clearTimeout(t); resolve(out); } };
    proc.stdout.on('data', on);
    proc.stderr.on('data', (d) => { out += d; });
    proc.on('exit', (code) => { clearTimeout(t); reject(new Error('Exited with ' + code + ' before "' + text + '". Output:\n' + out)); });
  });
}

/** The parent environment minus anything that would pick a decks folder. */
function clean(env) {
  const e = { ...env };
  for (const k of ['CUE_ROOT', 'DECK_MANAGER_ROOT', 'CUE_DEFAULT_ROOT', 'CUE_PICK_FOLDER']) delete e[k];
  return e;
}

export async function startServer({ noRoot = false, env = {} } = {}) {
  const root = tmpDir('decks');
  const config = tmpDir('config');
  const port = await freePort();
  const proc = spawn(process.execPath, [path.join(REPO, 'server.mjs')], {
    env: { ...clean(process.env), ...(noRoot ? {} : { CUE_ROOT: root }), CUE_PORT: String(port), CUE_CONFIG_DIR: config, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  await waitFor(proc, 'CUE running');
  const base = 'http://127.0.0.1:' + port;
  const api = async (p, body, headers = {}) => {
    const r = await fetch(base + p, body === undefined ? { headers } : {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: typeof body === 'string' || body instanceof Uint8Array ? body : JSON.stringify(body),
    });
    const type = r.headers.get('content-type') || '';
    const data = type.includes('json') ? await r.json() : Buffer.from(await r.arrayBuffer());
    return { status: r.status, data, headers: r.headers };
  };
  const stop = () => new Promise((resolve) => {
    if (proc.exitCode !== null) return resolve();
    proc.once('exit', resolve);
    proc.kill();
  });
  return { root, config, port, base, api, proc, stop };
}

/** A minimal deck-stage deck in its own folder, with one image. */
export function makeDeck(root, name, { extraHead = '' } = {}) {
  const dir = path.join(root, name);
  fs.mkdirSync(path.join(dir, 'assets'), { recursive: true });
  fs.copyFileSync(path.join(REPO, 'templates', 'new-deck', 'deck-stage.js'), path.join(dir, 'deck-stage.js'));
  fs.writeFileSync(path.join(dir, 'assets', 'logo.png'), Buffer.from('89504e470d0a1a0a', 'hex'));
  fs.writeFileSync(path.join(dir, name + '.html'), `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8"><title>${name}</title>
<script src="deck-stage.js"></script>${extraHead}</head>
<body><deck-stage width="1920" height="1080">
<section><h1>One</h1><img src="assets/logo.png"></section>
<section><h1>Two</h1></section>
</deck-stage></body></html>
`);
  return name + '/' + name + '.html';
}
