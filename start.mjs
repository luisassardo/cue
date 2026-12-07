#!/usr/bin/env node
/**
 * CUE launcher — cross-platform entry point.
 *
 *   node start.mjs                 use the saved decks folder (asks on first run)
 *   node start.mjs "/path/decks"   use (and remember) that folder
 *   node start.mjs --pick          re-ask for the folder
 *
 * If CUE is already running it is reused: the browser opens on it instead of
 * a second copy starting. Otherwise it picks a
 * free port, starts the server and opens the browser.
 *
 * The decks folder is remembered in the per-user settings folder (config.mjs),
 * never next to this file, so read-only installs (/opt/cue, Program Files)
 * work. On first run it asks with the platform's native folder picker (macOS
 * osascript, Windows PowerShell, Linux zenity/kdialog) and falls back to a
 * terminal prompt.
 */
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { configDir, confFile, serverFile } from './config.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const LEGACY_CONF = path.join(HERE, 'cue.conf');   // pre-3.3 location
const argv = process.argv.slice(2);
const repick = argv.includes('--pick');
const argPath = argv.find((a) => !a.startsWith('-'));

function isDir(p) { try { return !!p && fs.statSync(p).isDirectory(); } catch { return false; } }

function readConf() {
  for (const f of [confFile(), LEGACY_CONF]) {
    try {
      const m = fs.readFileSync(f, 'utf8').match(/^\s*DECKS_FOLDER\s*=\s*"?(.*?)"?\s*$/m);
      if (m) return m[1];
    } catch { /* next */ }
  }
  return null;
}
function writeConf(dir) {
  try {
    fs.mkdirSync(configDir(), { recursive: true });
    fs.writeFileSync(confFile(),
      '# CUE — the folder that holds your decks. Edit this path or run with --pick.\n' +
      'DECKS_FOLDER="' + dir + '"\n');
  } catch (e) {
    // Never fatal: CUE still runs, it just asks again next time.
    console.log('  (Could not remember the decks folder: ' + e.message + ')');
  }
}

/** Native folder picker, per platform. Returns a path or null. */
function pickFolder() {
  const title = 'Choose the folder that holds your presentations';
  try {
    if (process.platform === 'darwin') {
      const out = execFileSync('osascript', ['-e',
        `POSIX path of (choose folder with prompt "${title}")`], { encoding: 'utf8' });
      return out.trim() || null;
    }
    if (process.platform === 'win32') {
      const ps = `Add-Type -AssemblyName System.Windows.Forms
$d = New-Object System.Windows.Forms.FolderBrowserDialog
$d.Description = "${title}"
if ($d.ShowDialog() -eq "OK") { Write-Output $d.SelectedPath }`;
      const out = execFileSync('powershell', ['-NoProfile', '-STA', '-Command', ps], { encoding: 'utf8' });
      return out.trim() || null;
    }
    for (const [bin, a] of [
      ['zenity', ['--file-selection', '--directory', '--title=' + title]],
      ['kdialog', ['--getexistingdirectory', process.env.HOME || '.']],
    ]) {
      try { return execFileSync(bin, a, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || null; }
      catch { /* try the next one */ }
    }
  } catch { /* cancelled or unavailable → fall through */ }
  return null;
}

async function askPath() {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const answer = await new Promise((r) =>
    rl.question('\nPath to the folder holding your presentations:\n> ', r));
  rl.close();
  return answer.trim().replace(/^['"]|['"]$/g, '');
}

async function resolveDecksFolder() {
  if (argPath && isDir(path.resolve(argPath))) return path.resolve(argPath);
  if (!repick) {
    const saved = readConf();
    if (isDir(saved)) return saved;
    if (isDir(process.env.CUE_ROOT)) return path.resolve(process.env.CUE_ROOT);
  }
  console.log('\n  CUE — The HTML Presentation Studio\n');
  console.log('  Choose the folder that holds your presentations…');
  let picked = pickFolder();
  if (!isDir(picked) && process.stdin.isTTY) picked = await askPath();
  if (!isDir(picked)) {
    // Last resort so CUE always starts: a "CUE Presentations" folder in the
    // user's Documents (never beside the program, which may be read-only).
    const docs = path.join(os.homedir(), 'Documents');
    picked = path.join(isDir(docs) ? docs : os.homedir(), 'CUE Presentations');
    fs.mkdirSync(picked, { recursive: true });
    console.log('  No folder chosen — using ' + picked);
  }
  return path.resolve(picked);
}

const freePort = (start) => new Promise((resolve) => {
  const probe = (p) => {
    const s = net.createServer();
    s.once('error', () => (p < start + 40 ? probe(p + 1) : resolve(start)));
    s.once('listening', () => s.close(() => resolve(p)));
    s.listen(p, '127.0.0.1');
  };
  probe(start);
});

function openBrowser(url) {
  if (process.env.CUE_NO_BROWSER) return;   // tests, headless machines
  const [bin, a] = process.platform === 'darwin' ? ['open', [url]]
    : process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]]
    : ['xdg-open', [url]];
  try {
    const child = spawn(bin, a, { stdio: 'ignore', detached: true });
    child.on('error', () => console.log('Open this in your browser: ' + url));
    child.unref();
  }
  catch { console.log('Open this in your browser: ' + url); }
}

/** A CUE that is already running (from server.json), or null. */
async function runningServer() {
  if (repick || argPath) return null;   // the person wants a different folder
  try {
    const { port } = JSON.parse(fs.readFileSync(serverFile(), 'utf8'));
    const r = await fetch('http://127.0.0.1:' + port + '/api/ping', { signal: AbortSignal.timeout(1500) });
    const info = await r.json();
    return info && info.app === 'cue' ? 'http://localhost:' + port : null;
  } catch { return null; }
}

// ------------------------------------------------------------------ main

const running = await runningServer();
if (running) {
  console.log('\n  CUE is already running — opening it.\n');
  openBrowser(running);
  process.exit(0);
}

const decks = await resolveDecksFolder();
writeConf(decks);
const port = await freePort(Number(process.env.CUE_PORT) || 4321);
process.env.CUE_ROOT = decks;
process.env.CUE_PORT = String(port);

await import('./server.mjs');            // starts listening; logs its own banner
const url = 'http://localhost:' + port;
setTimeout(() => openBrowser(url), 600);
console.log('\n  Decks folder: ' + decks);
console.log('  Change it any time:  node start.mjs --pick');
console.log('  Close this window to stop CUE.\n');
