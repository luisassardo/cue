/**
 * CUE — local server for creating and managing HTML presentations
 * built on the <deck-stage> web component. Zero npm dependencies.
 *
 *   node server.mjs          → http://localhost:4321
 *
 * Routes:
 *   GET  /                      deck library
 *   GET  /__dm/<file>           CUE client assets (edit-mode.js, …)
 *   GET  /files/<path>          any file under the workshop folder; deck HTML
 *                               gets the editing/presenter scripts injected
 *                               on the fly (files on disk stay clean)
 *   GET  /api/folder            {root, name} — the decks folder (null = none chosen)
 *   POST /api/folder            {path} → use that folder from now on (remembered)
 *   POST /api/folder/choose     show the native folder picker, then use the choice
 *   GET  /api/decks             list decks (path, title, slides, mtime, bundled)
 *   GET  /api/slide-templates   slide layout snippets for "New slide…"
 *   GET  /api/notes?path=       speaker notes JSON for a deck
 *   POST /api/save              {path, stage, notes?} → rewrite <deck-stage>
 *                               region (+ #speaker-notes), with backup
 *   POST /api/new-deck          {name} → scaffold from templates/new-deck
 *   POST /api/duplicate-deck    {path, name}
 *   POST /api/rename-deck       {path, name}
 *   POST /api/move-deck         {path, folder} → move a deck into ROOT/<folder>
 *   POST /api/hide-deck         {path, hidden} → hide/show a deck in the library
 *                               (metadata only — the file is never touched)
 *   POST /api/delete-deck       {path} → move a deck to ROOT/.cue-trash
 *   POST /api/unbundle          {path} → extract a bundled single-file deck
 *   POST /api/upload            {path, name, data} → save a base64 image into
 *                               the deck's assets/ and return its relative src
 *   GET  /api/sync?deck=        Server-Sent Events stream of {index} for a deck
 *   POST /api/sync              {deck, index, id} → fan out to sync subscribers
 *   POST /api/cue               {deck, ev, id} → ephemeral fan-out (annotation)
 *   GET  /api/pdf?path=         render deck to PDF (headless Chrome) and download
 *
 * Every write keeps a timestamped backup in ROOT/.cue-backups/<deck>/
 * (last 20 per deck).
 *
 * Slide-position sync (presenter ⇄ slideshow ⇄ editor) goes through the SSE
 * bus rather than the browser's BroadcastChannel so it also bridges separate
 * WKWebView windows in the native app and different browsers.
 */

import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { unbundle } from './unbundle.mjs';
import { serverFile, readDecksFolder, writeDecksFolder, pickFolder } from './config.mjs';
import { buildPackage, openPackage, writePackage, PackError, LIMITS as PACK_LIMITS } from './cuepack.mjs';

// DM_DIR = where the tool's own files live (templates, client assets).
// ROOT   = the decks folder. CUE only lists and touches what is inside it.
//          Chosen by the person (start.mjs, the Mac app, or "Change folder…"
//          in the library) and remembered in cue.conf (config.mjs). CUE_ROOT
//          (or the pre-rename DECK_MANAGER_ROOT) sets it for this run;
//          CUE_DEFAULT_ROOT is used only when nothing was chosen yet. With
//          none of these, the library asks for a folder.
const DM_DIR = path.dirname(fileURLToPath(import.meta.url));
let ROOT = null;          // set by setRoot(); null until a folder is chosen
const PORT = Number(process.env.CUE_PORT || process.env.DECK_MANAGER_PORT || 4321);
// Backups live with the decks (in ROOT), never inside the tool folder, so the
// tool's git repo stays free of deck content.
let BACKUPS = null;
const MAX_BACKUPS = 20;            // most recent backups kept per deck…
const BACKUP_DAYS = 30;            // …plus the last one of each of these days
const BACKUP_MIN_GAP_MS = 5 * 60 * 1000; // autosave runs every few hundred ms;
                                   // one backup per 5 minutes of editing
// Decks that arrive as .cue packages are installed here (under ROOT).
const RECEIVED_DIR = 'Received';

let VERSION = '0.0.0';
try { VERSION = JSON.parse(fs.readFileSync(path.join(DM_DIR, 'package.json'), 'utf8')).version || VERSION; } catch {}

const SCAN_SKIP = new Set(['ref', 'deck-manager', 'CUE', 'node_modules', 'uploads', 'assets']);

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.webp': 'image/webp', '.ico': 'image/x-icon',
  '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf',
  '.mp4': 'video/mp4', '.mp3': 'audio/mpeg', '.pdf': 'application/pdf',
};

// ---------------------------------------------------------------- helpers

/** Resolve a client-supplied relative path, refusing anything outside ROOT. */
function safePath(rel) {
  const base = root();
  const p = path.resolve(base, rel);
  if (p !== base && !p.startsWith(base + path.sep)) throw new HttpError(400, 'Path outside workshop folder');
  return p;
}

function sanitizeName(name) {
  const n = String(name || '').replace(/[/\\:*?"<>|]/g, '-').replace(/\s+/g, ' ').trim();
  if (!n || n.startsWith('.')) throw new HttpError(400, 'Invalid name');
  return n;
}

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function json(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(body);
}

async function readRaw(req, limit) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw new HttpError(413, 'Body too large');
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}

async function readBody(req) {
  const raw = (await readRaw(req, 50 * 1024 * 1024)).toString('utf8');
  try { return raw ? JSON.parse(raw) : {}; } catch { throw new HttpError(400, 'Invalid JSON'); }
}

// ---------------------------------------------------------------- guard

// The server only ever talks to CUE's own pages on this machine. Every
// request must name this server as its Host (defeats DNS rebinding), and
// anything coming from another site is refused: browsers mark such requests
// with Sec-Fetch-Site / Origin, and a page elsewhere cannot send the JSON
// content type without a CORS preflight, which this server never grants.
const LOCAL_HOSTS = ['localhost', '127.0.0.1', '[::1]'];
const isLocalHost = (h) => LOCAL_HOSTS.some((n) => h === n + ':' + PORT);
const isLocalOrigin = (o) => LOCAL_HOSTS.some((n) => o === 'http://' + n + ':' + PORT);

function guard(req) {
  const host = String(req.headers.host || '').toLowerCase();
  if (!isLocalHost(host)) throw new HttpError(403, 'Forbidden');
  const site = req.headers['sec-fetch-site'];
  if (site && site !== 'same-origin' && site !== 'none') throw new HttpError(403, 'Cross-site request refused');
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    const origin = req.headers.origin;
    if (origin !== undefined && !isLocalOrigin(String(origin).toLowerCase())) {
      throw new HttpError(403, 'Cross-site request refused');
    }
    const type = String(req.headers['content-type'] || '').toLowerCase();
    if (!type.startsWith('application/json') && !type.startsWith('application/octet-stream')) {
      throw new HttpError(415, 'Unsupported content type');
    }
  }
}

// ------------------------------------------------------------ hidden decks

// Hidden decks are pure library metadata in ROOT/.cue.json — hiding
// never touches the deck's files, so the TRAINING folder stays exactly as the
// user organized it.
const META_FILE = () => path.join(root(), '.cue.json');

function readMeta() {
  try { return JSON.parse(fs.readFileSync(META_FILE(), 'utf8')) || {}; } catch { return {}; }
}
function hiddenSet() { return new Set(readMeta().hidden || []); }
async function setHidden(rel, hidden) {
  safePath(rel); // validate only — nothing on disk is modified for the deck
  const meta = readMeta();
  const set = new Set(meta.hidden || []);
  if (hidden) set.add(rel); else set.delete(rel);
  meta.hidden = [...set].sort();
  await fsp.writeFile(META_FILE(), JSON.stringify(meta, null, 2) + '\n');
  return { hidden: !!hidden };
}


// ------------------------------------------------------------------ folder

/** The decks folder, or a 409 the library turns into "choose a folder". */
function root() {
  if (!ROOT) throw new HttpError(409, 'Choose the folder that holds your presentations first.');
  return ROOT;
}

/** Switch to another decks folder. CUE only ever looks inside this folder. */
function setRoot(dir) {
  ROOT = path.resolve(dir);
  BACKUPS = path.join(ROOT, '.cue-backups');
  // One-time migration of the pre-rename data folders. Renaming is atomic and
  // only runs when the new name is still free, so it can never merge or clobber.
  for (const [from, to] of [
    ['.deck-manager-backups', '.cue-backups'],
    ['.deck-manager-trash', '.cue-trash'],
    ['.deck-manager.json', '.cue.json'],
  ]) {
    const src = path.join(ROOT, from);
    const dst = path.join(ROOT, to);
    if (fs.existsSync(src) && !fs.existsSync(dst)) {
      try { fs.renameSync(src, dst); console.log('Migrated ' + from + ' → ' + to); } catch {}
    }
  }
  inbox.clear();
  writeServerInfo();
  console.log('Managing: ' + ROOT);
}

function isDirSync(p) { try { return fs.statSync(p).isDirectory(); } catch { return false; } }

/** Use `dir` as the decks folder from now on, and remember it. */
function useFolder(dir) {
  if (typeof dir !== 'string' || !dir.trim()) throw new HttpError(400, 'No folder given');
  const abs = path.resolve(dir.trim());
  if (!isDirSync(abs)) throw new HttpError(400, 'That folder does not exist');
  setRoot(abs);
  writeDecksFolder(abs);
  return folderInfo();
}

function folderInfo() {
  return { root: ROOT, name: ROOT ? (path.basename(ROOT) || ROOT) : null };
}

// ------------------------------------------------------------------ decks

function isDeckHtml(txt) {
  return txt.includes('<deck-stage') ||
    (isBundle(txt) && txt.includes('deck-stage')) ||
    txt.includes('component-from-global-scope="deck-stage"');
}
function isBundle(txt) { return txt.includes('__bundler/manifest'); }

/** A self-contained HTML slide deck that is NOT a deck-stage deck (its own
 *  slide engine). Listed in the library as "external": openable / presentable
 *  as a window / manageable, but not editable with the deck-stage tools. */
function isExternalDeck(txt) {
  if (isDeckHtml(txt) || isBundle(txt)) return false;
  if (!/<html[\s>]/i.test(txt) || !/<body[\s>]/i.test(txt)) return false; // full doc only
  const signals = [
    /class="[^"]*\bslides?\b/i,          // .slide / .slides
    /\bid="(deck|stage|slides?|viewport)"/i,
    /class="(deck|reveal|slides|impress)"/i,
    /<section[\s>][\s\S]*<section[\s>]/i, // multiple <section>s
    /<title>[^<]*(deck|slides?|presentation)/i,
    /(keydown|keyup)[\s\S]{0,400}(ArrowRight|ArrowLeft|PageDown|" ")/i, // slide nav
  ];
  return signals.some((re) => re.test(txt));
}

async function findDecks() {
  if (!ROOT) return [];   // no folder chosen yet
  const out = [];
  const hid = hiddenSet();
  async function walk(dir, depth) {
    let entries;
    try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.name.startsWith('.')) continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (SCAN_SKIP.has(e.name) || depth >= 3) continue;
        await walk(p, depth + 1);
      } else if (e.name.toLowerCase().endsWith('.html')) {
        let txt;
        try { txt = await fsp.readFile(p, 'utf8'); } catch { continue; }
        const deckStage = isDeckHtml(txt);
        const external = !deckStage && isExternalDeck(txt);
        if (!deckStage && !external) continue;
        const bundled = deckStage && isBundle(txt);
        // A bundled file whose import folder already exists is redundant —
        // the editable folder version represents it in the library.
        if (bundled && fs.existsSync(p.replace(/\.html$/i, ''))) continue;
        const rel = path.relative(root(), p);
        const title = bundled
          ? e.name.replace(/\.html$/i, '')
          : ((txt.match(/<title>([^<]*)<\/title>/i) || [])[1] || e.name.replace(/\.html$/i, '')).trim();
        const st = await fsp.stat(p);
        // Group = the folder chain above the deck's movable unit ('' = top
        // level). A deck-with-assets folder is the unit, so it doesn't count
        // as a group of its own; a category folder holding several decks does.
        const unit = deckUnit(p);
        out.push({
          path: rel,
          title,
          slides: (bundled || external) ? null : countSlides(txt),
          bundled,
          external,
          group: path.relative(root(), path.dirname(unit.target)) || '',
          hidden: hid.has(rel),
          mtime: st.mtimeMs,
        });
      }
    }
  }
  await walk(root(), 0);
  return out.sort((a, b) => b.mtime - a.mtime);
}

/** Count direct <section> children of <deck-stage> without a DOM. */
function countSlides(txt) {
  const open = txt.match(/<deck-stage\b[^>]*>/i);
  const close = txt.lastIndexOf('</deck-stage>');
  if (!open || close < 0) return null;
  const inner = txt.slice(open.index + open[0].length, close);
  // Sections never nest in these decks; a plain open-tag count is exact enough.
  return (inner.match(/<section\b/gi) || []).length;
}

function extractNotes(txt) {
  const m = txt.match(/<script type="application\/json" id="speaker-notes">([\s\S]*?)<\/script>/);
  if (!m) return [];
  try { const v = JSON.parse(m[1]); return Array.isArray(v) ? v : []; } catch { return []; }
}

// ------------------------------------------------------------------ save

async function backup(file) {
  const rel = path.relative(root(), file).replace(/[/\\]/g, '__');
  const dir = path.join(BACKUPS, rel);
  await fsp.mkdir(dir, { recursive: true });
  let names = (await fsp.readdir(dir)).filter((f) => f.endsWith('.html')).sort();
  // Autosave fires every few hundred milliseconds while editing. Backing up
  // each save would cycle the whole history in a minute, so take at most one
  // backup per BACKUP_MIN_GAP_MS.
  if (names.length) {
    try {
      const st = await fsp.stat(path.join(dir, names[names.length - 1]));
      if (Date.now() - st.mtimeMs < BACKUP_MIN_GAP_MS) return;
    } catch {}
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  await fsp.copyFile(file, path.join(dir, stamp + '.html'));
  names.push(stamp + '.html');
  // Keep the newest MAX_BACKUPS, plus the newest backup of each of the last
  // BACKUP_DAYS days, so yesterday's version survives a busy editing session.
  const keep = new Set(names.slice(-MAX_BACKUPS));
  const days = new Map();
  for (const n of names) days.set(n.slice(0, 10), n);   // later wins per day
  [...days.keys()].sort().slice(-BACKUP_DAYS).forEach((d) => keep.add(days.get(d)));
  for (const n of names) if (!keep.has(n)) await fsp.unlink(path.join(dir, n)).catch(() => {});
}

/** Replace the slide region (and optionally speaker notes) in a deck file. */
async function saveDeck(rel, stage, notes, baseMtime) {
  const file = safePath(rel);
  // Refuse to overwrite changes made elsewhere since the editor loaded the
  // deck (another window, another person on a synced folder, a text editor).
  if (typeof baseMtime === 'number') {
    const st = await fsp.stat(file);
    if (Math.abs(st.mtimeMs - baseMtime) > 1) {
      throw new HttpError(409, 'This deck was changed somewhere else. Reload to see the latest version.');
    }
  }
  let txt = await fsp.readFile(file, 'utf8');
  if (isBundle(txt)) throw new HttpError(400, 'Bundled decks are read-only — import them first');
  const open = txt.match(/<deck-stage\b[^>]*>/i);
  const close = txt.lastIndexOf('</deck-stage>');
  if (!open || close < 0) throw new HttpError(400, 'No <deck-stage> element in file');
  await backup(file);
  if (typeof stage === 'string') {
    txt = txt.slice(0, open.index + open[0].length) + '\n' + stage + '\n' + txt.slice(close);
  }
  if (Array.isArray(notes)) {
    const tag = '<script type="application/json" id="speaker-notes">' +
      JSON.stringify(notes, null, 1).replace(/<\//g, '<\\/') + '</script>';
    if (/<script type="application\/json" id="speaker-notes">[\s\S]*?<\/script>/.test(txt)) {
      txt = txt.replace(/<script type="application\/json" id="speaker-notes">[\s\S]*?<\/script>/, tag);
    } else {
      const at = txt.lastIndexOf('</body>');
      txt = at >= 0 ? txt.slice(0, at) + tag + '\n' + txt.slice(at) : txt + '\n' + tag;
    }
  }
  await fsp.writeFile(file, txt);
  return { slides: countSlides(txt), mtime: (await fsp.stat(file)).mtimeMs };
}

// ------------------------------------------------------- deck management

async function copyDir(src, dst) {
  await fsp.cp(src, dst, { recursive: true, errorOnExist: true, force: false });
}

function retitle(txt, name) {
  return txt.replace(/<title>[^<]*<\/title>/i, '<title>' + name + '</title>');
}

async function newDeck(name) {
  name = sanitizeName(name);
  const dir = path.join(root(), name);
  if (fs.existsSync(dir)) throw new HttpError(409, 'A folder named "' + name + '" already exists');
  await copyDir(path.join(DM_DIR, 'templates', 'new-deck'), dir);
  const src = path.join(dir, 'deck.html');
  const dst = path.join(dir, name + '.html');
  const txt = retitle(await fsp.readFile(src, 'utf8'), name);
  await fsp.writeFile(dst, txt);
  await fsp.unlink(src);
  return { path: path.relative(root(), dst) };
}

/** The movable unit for a deck: its containing folder when the deck is the
 *  folder's ONLY .html (the folder holds the deck + its assets), else just the
 *  .html file itself. Several decks may share a category folder (e.g. OSINT/
 *  holding three day-slides) — file ops must never take siblings with them. */
// A deck "owns" its folder only when everything else in it is recognizably a
// web asset of the deck. Any real document (.key, .docx, .pdf, video, another
// tool's files) marks the folder as shared/topic material — then file ops touch
// ONLY the .html. Misclassification errs toward file-only, which is the safe
// direction: worst case assets stay behind, but user materials are never
// dragged around or trashed.
const ASSET_FILE_RE = /\.(m?js|css|json|map|png|jpe?g|gif|webp|svg|ico|avif|woff2?|ttf|otf|eot|txt)$/i;
const ASSET_DIR_NAMES = new Set(['assets', 'asset', 'images', 'img', 'fonts', 'media', 'files', 'static', 'lib', 'css', 'js', 'vendor', 'uploads']);

function deckUnit(file) {
  const dir = path.dirname(file);
  if (dir === root()) return { target: file, ownsDir: false };
  const entries = fs.readdirSync(dir, { withFileTypes: true }).filter((e) => !e.name.startsWith('.'));
  const htmlCount = entries.filter((e) => e.isFile() && e.name.toLowerCase().endsWith('.html')).length;
  const others = entries.filter((e) => !(e.isFile() && e.name.toLowerCase().endsWith('.html')));
  const allAssets = others.length > 0 && others.every((e) =>
    e.isDirectory() ? ASSET_DIR_NAMES.has(e.name.toLowerCase()) : ASSET_FILE_RE.test(e.name));
  const owns = htmlCount === 1 && allAssets;
  return { target: owns ? dir : file, ownsDir: owns };
}

async function duplicateDeck(rel, name) {
  name = sanitizeName(name);
  const file = safePath(rel);
  const { ownsDir } = deckUnit(file);
  const parent = ownsDir ? path.dirname(path.dirname(file)) : path.dirname(file);
  let dst;
  if (ownsDir) {
    // Copy the deck's folder (with assets) next to the original.
    const dstDir = path.join(parent, name);
    if (fs.existsSync(dstDir)) throw new HttpError(409, '"' + name + '" already exists');
    await copyDir(path.dirname(file), dstDir);
    dst = path.join(dstDir, name + '.html');
    await fsp.rename(path.join(dstDir, path.basename(file)), dst);
  } else {
    // Shared folder or loose root file → copy just the file, same folder.
    dst = path.join(parent, name + '.html');
    if (fs.existsSync(dst)) throw new HttpError(409, '"' + name + '" already exists');
    await fsp.copyFile(file, dst);
  }
  await fsp.writeFile(dst, retitle(await fsp.readFile(dst, 'utf8'), name));
  return { path: path.relative(root(), dst) };
}

async function renameDeck(rel, name) {
  name = sanitizeName(name);
  const file = safePath(rel);
  const { ownsDir } = deckUnit(file);
  let dst;
  if (ownsDir) {
    const dir = path.dirname(file);
    const newDir = path.join(path.dirname(dir), name);
    if (fs.existsSync(newDir)) throw new HttpError(409, 'Already exists');
    await fsp.rename(dir, newDir);
    dst = path.join(newDir, name + '.html');
    await fsp.rename(path.join(newDir, path.basename(file)), dst);
  } else {
    dst = path.join(path.dirname(file), name + '.html');
    if (fs.existsSync(dst)) throw new HttpError(409, 'Already exists');
    await fsp.rename(file, dst);
  }
  await fsp.writeFile(dst, retitle(await fsp.readFile(dst, 'utf8'), name));
  return { path: path.relative(root(), dst) };
}

/** Delete a deck by moving it to ROOT/.cue-trash (reversible — the
 *  user can restore it from there or empty it). */
async function deleteDeck(rel) {
  const file = safePath(rel);
  if (file === root()) throw new HttpError(400, 'Invalid target');
  const { target } = deckUnit(file);
  if (target === root()) throw new HttpError(400, 'Invalid target');
  const trash = path.join(root(), '.cue-trash');
  await fsp.mkdir(trash, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const dest = path.join(trash, stamp + '__' + path.basename(target));
  await fsp.rename(target, dest);
  return { trashed: path.relative(root(), dest) };
}

/** Move a deck (its unit — folder-with-assets or single file) into a group
 *  folder under ROOT ("A" or "A/B"). Empty folder name = the top level. */
async function moveDeck(rel, folder) {
  folder = String(folder || '').split('/')
    .map((s) => s.replace(/[\\:*?"<>|]/g, '-').replace(/\s+/g, ' ').trim())
    .filter(Boolean).join('/');
  if (folder.split('/').some((s) => s.startsWith('.') || SCAN_SKIP.has(s))) {
    throw new HttpError(400, 'Invalid folder name');
  }
  const file = safePath(rel);
  const { target, ownsDir } = deckUnit(file);
  const destDir = folder ? safePath(folder) : root();
  if (path.dirname(target) === destDir) return { path: rel };   // already there
  const dest = path.join(destDir, path.basename(target));
  if (fs.existsSync(dest)) throw new HttpError(409, '"' + path.basename(target) + '" already exists in ' + (folder || 'the top level'));
  await fsp.mkdir(destDir, { recursive: true });
  const srcDir = path.dirname(target);
  await fsp.rename(target, dest);
  // A wrapper/category folder left empty by the move is noise — drop it.
  if (srcDir !== root()) {
    try {
      const left = (await fsp.readdir(srcDir)).filter((f) => f !== '.DS_Store');
      if (!left.length) await fsp.rm(srcDir, { recursive: true });
    } catch {}
  }
  const newFile = ownsDir ? path.join(dest, path.basename(file)) : dest;
  return { path: path.relative(root(), newFile) };
}

/** Save an uploaded image (base64) into assets/ next to the deck file and
 *  return its src relative to the deck, ready for an <img>. */
const IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|svg|avif|heic)$/i;
async function uploadAsset(rel, name, data) {
  const file = safePath(rel);
  if (!fs.existsSync(file)) throw new HttpError(404, 'Deck not found');
  name = String(name || 'image.png').split('/').pop()
    .replace(/[\\:*?"<>|#]/g, '-').replace(/\s+/g, ' ').trim() || 'image.png';
  if (!IMAGE_EXT_RE.test(name)) name += '.png';
  const buf = Buffer.from(String(data || ''), 'base64');
  if (!buf.length) throw new HttpError(400, 'Empty image');
  if (buf.length > 25 * 1024 * 1024) throw new HttpError(413, 'Image too large (25 MB max)');
  const assetsDir = path.join(path.dirname(file), 'assets');
  await fsp.mkdir(assetsDir, { recursive: true });
  const base = name.replace(IMAGE_EXT_RE, '');
  const ext = name.match(IMAGE_EXT_RE)[0];
  let dest = path.join(assetsDir, name);
  let n = 1;
  while (fs.existsSync(dest)) dest = path.join(assetsDir, base + '-' + (n++) + ext);
  await fsp.writeFile(dest, buf);
  return { src: 'assets/' + path.basename(dest) };
}

async function slideTemplates() {
  const dir = path.join(DM_DIR, 'templates', 'slides');
  let files;
  try { files = (await fsp.readdir(dir)).filter((f) => f.endsWith('.html')).sort(); } catch { return []; }
  const out = [];
  for (const f of files) {
    const html = await fsp.readFile(path.join(dir, f), 'utf8');
    out.push({ name: f.replace(/^\d+-/, '').replace(/\.html$/, '').replace(/-/g, ' '), html });
  }
  return out;
}

// ------------------------------------------------------------- sync bus

// Per-deck Server-Sent-Events subscribers and last-known slide index. Any
// window (presenter, slideshow, editor) POSTs its position; the server fans
// it out to every other subscriber of the same deck.
const syncClients = new Map(); // deckPath → Set<res>
const syncState = new Map();   // deckPath → { index, id }

function syncSubscribe(res, deck) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-store',
    Connection: 'keep-alive',
  });
  res.write('retry: 2000\n\n');
  let set = syncClients.get(deck);
  if (!set) { set = new Set(); syncClients.set(deck, set); }
  set.add(res);
  const last = syncState.get(deck);
  if (last) res.write('data: ' + JSON.stringify(last) + '\n\n');
  // Heartbeat keeps proxies / WKWebView from closing an idle stream.
  const beat = setInterval(() => { try { res.write(': ping\n\n'); } catch {} }, 25000);
  res.on('close', () => { clearInterval(beat); set.delete(res); });
}

/** Ephemeral fan-out: presenter → slideshow annotation events (laser pointer,
 *  ink, blackout). Deliberately NOT stored — a window joining later should get
 *  the current slide, not a replay of someone's pointer movements. */
function cuePublish(deck, ev, id) {
  const set = syncClients.get(deck);
  if (!set) return;
  const line = 'data: ' + JSON.stringify({ ev, id }) + '\n\n';
  for (const res of set) { try { res.write(line); } catch {} }
}

function syncPublish(deck, index, id) {
  const payload = { index, id };
  syncState.set(deck, payload);
  const set = syncClients.get(deck);
  if (!set) return;
  const line = 'data: ' + JSON.stringify(payload) + '\n\n';
  for (const res of set) { try { res.write(line); } catch {} }
}

// -------------------------------------------------------------- PDF export

// Chromium-based browsers that can print a deck to PDF headlessly, per OS.
function browserCandidates() {
  if (process.platform === 'darwin') {
    return ['Google Chrome', 'Brave Browser', 'Microsoft Edge', 'Chromium']
      .flatMap((n) => ['/Applications/' + n + '.app/Contents/MacOS/' + n,
        path.join(os.homedir(), 'Applications', n + '.app', 'Contents', 'MacOS', n)]);
  }
  if (process.platform === 'win32') {
    const roots = [process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA]
      .filter(Boolean);
    return roots.flatMap((r) => [
      path.join(r, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(r, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(r, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
      path.join(r, 'Chromium', 'Application', 'chrome.exe'),
    ]);
  }
  // Linux and the rest: whatever is on PATH, plus the usual Snap/Flatpak spots.
  const names = ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser',
    'microsoft-edge', 'microsoft-edge-stable', 'brave-browser'];
  const dirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  return [...dirs.flatMap((d) => names.map((n) => path.join(d, n))), '/snap/bin/chromium'];
}
let _browser;
function findBrowser() {
  if (_browser !== undefined) return _browser;
  if (process.env.CUE_BROWSER) return (_browser = process.env.CUE_BROWSER);
  _browser = browserCandidates().find((p) => {
    try { fs.accessSync(p, process.platform === 'win32' ? fs.constants.F_OK : fs.constants.X_OK); return fs.statSync(p).isFile(); }
    catch { return false; }
  }) || null;
  return _browser;
}

/** Render a deck to a one-slide-per-page PDF via headless Chromium and stream
 *  it back as a download. The deck's own @media print / @page rules do the
 *  layout; ?raw=1 keeps the manager's editing chrome out of the capture. */
async function exportPdf(res, rel) {
  const file = safePath(rel);
  const txt = await fsp.readFile(file, 'utf8');
  if (isBundle(txt)) throw new HttpError(400, 'Import this deck before exporting');
  const browser = findBrowser();
  if (!browser) throw new HttpError(501, 'No Chrome/Brave/Edge found for PDF — use the browser Print dialog (Save as PDF)');

  const title = (txt.match(/<title>([^<]*)<\/title>/i) || [])[1] || path.basename(file, '.html');
  const url = 'http://127.0.0.1:' + PORT + '/files/' +
    rel.split(path.sep).map(encodeURIComponent).join('/') + '?raw=1&print=1';
  // A private, throw-away profile and output folder per export.
  const work = await fsp.mkdtemp(path.join(os.tmpdir(), 'cue-pdf-'));
  const tmp = path.join(work, 'deck.pdf');
  const profile = path.join(work, 'profile');
  const cleanup = () => setTimeout(() => fsp.rm(work, { recursive: true, force: true }).catch(() => {}), 1500);

  await new Promise((resolve, reject) => {
    const args = [
      // Plain --headless: Chrome 132+ refuses --headless=old.
      '--headless', '--disable-gpu', '--hide-scrollbars', '--no-first-run',
      '--no-pdf-header-footer', '--virtual-time-budget=6000',
      '--user-data-dir=' + profile,
      '--print-to-pdf=' + tmp,
      // Chrome refuses to start as root without this (Linux containers).
      ...(process.getuid?.() === 0 ? ['--no-sandbox'] : []),
      url,
    ];
    const child = spawn(browser, args, { stdio: 'ignore' });
    let done = false;
    const finish = (err) => {
      if (done) return; done = true;
      clearInterval(poll); clearTimeout(killer);
      try { child.kill('SIGKILL'); } catch {}
      err ? reject(err) : resolve();
    };
    // Headless Chrome writes the finished PDF in one shot but then lingers
    // (the deck's animation loop keeps it "busy"), so instead of waiting for
    // exit we poll for the file to appear and its size to settle, then kill it.
    let last = -1;
    const poll = setInterval(() => {
      let sz;
      try { sz = fs.statSync(tmp).size; } catch { return; }
      if (sz > 1000 && sz === last) finish();       // two equal non-zero reads
      last = sz;
    }, 250);
    const killer = setTimeout(() => finish(fs.existsSync(tmp) ? null
      : new HttpError(500, 'PDF render timed out')), 30000);
    child.on('error', (e) => finish(e));
  }).catch((e) => { cleanup(); throw e; });

  let buf;
  try { buf = await fsp.readFile(tmp); } finally { cleanup(); }
  const safeTitle = title.trim().replace(/[/\\:*?"<>|]/g, '-') || 'deck';
  // HTTP headers only allow Latin-1: deck titles with em dashes/accents made
  // writeHead throw ("Invalid character in header content"). Send an ASCII
  // fallback plus the RFC 5987 filename* form so browsers keep the full name.
  const ascii = safeTitle.replace(/[^\x20-\x7E]/g, '-');
  res.writeHead(200, {
    'Content-Type': 'application/pdf',
    'Content-Length': buf.length,
    'Content-Disposition': 'attachment; filename="' + ascii + '.pdf"; ' +
      "filename*=UTF-8''" + encodeURIComponent(safeTitle + '.pdf'),
  });
  res.end(buf);
}

// ------------------------------------------------------- .cue packages

/** Download a deck as a .cue package another CUE can import. */
async function exportCue(res, rel) {
  const file = safePath(rel);
  const txt = await fsp.readFile(file, 'utf8');
  if (isBundle(txt)) throw new HttpError(400, 'Import this deck before sharing it');
  const title = ((txt.match(/<title>([^<]*)<\/title>/i) || [])[1] || path.basename(file, '.html')).trim();
  const { ownsDir } = deckUnit(file);
  let pkg;
  try {
    pkg = buildPackage(file, { ownsDir, title, slides: countSlides(txt), cueVersion: VERSION });
  } catch (e) {
    if (e instanceof PackError) throw new HttpError(e.status, e.message);
    throw e;
  }
  const safeTitle = title.replace(/[/\\:*?"<>|]/g, '-') || 'deck';
  const ascii = safeTitle.replace(/[^\x20-\x7E]/g, '-');
  res.writeHead(200, {
    'Content-Type': 'application/x-cue-deck',
    'Content-Length': pkg.buffer.length,
    'Cache-Control': 'no-store',
    'Content-Disposition': 'attachment; filename="' + ascii + '.cue"; ' +
      "filename*=UTF-8''" + encodeURIComponent(safeTitle + '.cue'),
  });
  res.end(pkg.buffer);
}

// Packages waiting for the person to confirm: they are verified on arrival
// (upload, drag-and-drop, or a double-clicked .cue handed over by start.mjs or
// the Mac app), shown with any warnings, and only written to disk on "Install".
const inbox = new Map();   // id → { pkg, name, at }
const INBOX_TTL_MS = 60 * 60 * 1000;

function receivedFolderFor(title) {
  const base = String(title || 'Deck').replace(/[/\\:*?"<>|]/g, '-').replace(/\s+/g, ' ').trim()
    .replace(/^\.+/, '') || 'Deck';
  return path.join(RECEIVED_DIR, base);
}

/** Verify a .cue and park it in the inbox. Exported for start.mjs. */
export function stagePackage(buf, name) {
  for (const [id, v] of inbox) if (Date.now() - v.at > INBOX_TTL_MS) inbox.delete(id);
  let pkg;
  try { pkg = openPackage(buf); }
  catch (e) {
    if (e instanceof PackError) throw new HttpError(e.status, e.message);
    throw new HttpError(400, 'Could not read this file as a CUE deck package');
  }
  const id = crypto.randomBytes(9).toString('base64url');
  inbox.set(id, { pkg, name: String(name || ''), at: Date.now() });
  return inboxSummary(id);
}

function inboxSummary(id) {
  const item = inbox.get(id);
  if (!item) throw new HttpError(404, 'That package is no longer waiting — open the file again');
  const { manifest, files, warnings } = item.pkg;
  const folder = receivedFolderFor(manifest.title);
  return {
    id,
    file: item.name,
    title: manifest.title,
    slides: manifest.slides,
    cueVersion: manifest.cueVersion,
    exportedAt: manifest.exportedAt,
    files: files.length,
    bytes: files.reduce((n, f) => n + f.data.length, 0),
    warnings,
    destination: folder.split(path.sep).join('/'),
    exists: fs.existsSync(path.join(root(), folder)),
  };
}

/** Write a staged package into ROOT/Received/<title>. mode: 'copy' keeps an
 *  existing deck of the same name and installs beside it; 'replace' moves the
 *  existing one to the trash first. */
async function installPackage(id, mode) {
  const item = inbox.get(id);
  if (!item) throw new HttpError(404, 'That package is no longer waiting — open the file again');
  const { manifest, files } = item.pkg;
  const folder = receivedFolderFor(manifest.title);
  let dest = safePath(folder);
  if (fs.existsSync(dest)) {
    if (mode === 'replace') {
      const trash = path.join(root(), '.cue-trash');
      await fsp.mkdir(trash, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      await fsp.rename(dest, path.join(trash, stamp + '__' + path.basename(dest)));
    } else {
      let n = 2;
      while (fs.existsSync(dest + ' (' + n + ')')) n++;
      dest = dest + ' (' + n + ')';
    }
  }
  try { writePackage(files, dest); }
  catch (e) {
    await fsp.rm(dest, { recursive: true, force: true }).catch(() => {});
    if (e instanceof PackError) throw new HttpError(e.status, e.message);
    throw e;
  }
  inbox.delete(id);
  return { path: path.relative(root(), path.join(dest, ...manifest.deck.split('/'))).split(path.sep).join('/') };
}

// ----------------------------------------------------------------- serve

/** Inject client script(s) before </body>. deck-stage decks get the full
 *  editor + presenter; external decks get only a minimal "back to library" bar. */
function injectScripts(txt, srcs, prefix = '') {
  const tags = prefix + srcs.map((s) => `<script src="${s}" defer></script>`).join('') + '\n';
  const at = txt.lastIndexOf('</body>');
  return at >= 0 ? txt.slice(0, at) + tags + txt.slice(at) : txt + tags;
}

// Some decks pin the component to the viewport (deck-stage{position:fixed;
// inset:0}). Document CSS on the host outranks the component's :host print
// rules, so every slide collapses onto one printed page. Injected only for
// PDF rendering (?print=1) and stronger than any author rule.
const PRINT_FIX = '<style>@media print{deck-stage{position:static!important;' +
  'inset:auto!important;width:auto!important;height:auto!important;' +
  'transform:none!important;overflow:visible!important}}</style>';

async function serveFile(res, file, { inject = false, printFix = false } = {}) {
  let st;
  try { st = await fsp.stat(file); } catch { return json(res, 404, { error: 'Not found' }); }
  if (st.isDirectory()) return json(res, 404, { error: 'Not found' });
  const ext = path.extname(file).toLowerCase();
  const mime = MIME[ext] || 'application/octet-stream';
  if (ext === '.html' && (inject || printFix)) {
    let txt = await fsp.readFile(file, 'utf8');
    if (inject) {
      if (isDeckHtml(txt) && !isBundle(txt)) {
        txt = injectScripts(txt, ['/__dm/edit-mode.js', '/__dm/presenter.js', '/__dm/annotate.js'],
          // The editor sends this back on save so changes made elsewhere are not overwritten.
          '<script>window.__cueMtime=' + JSON.stringify(st.mtimeMs) + '</script>');
      } else if (isExternalDeck(txt)) {
        txt = injectScripts(txt, ['/__dm/external-mode.js']);
      }
    }
    if (printFix && isDeckHtml(txt) && !isBundle(txt)) {
      const at = txt.lastIndexOf('</body>');
      txt = at >= 0 ? txt.slice(0, at) + PRINT_FIX + txt.slice(at) : txt + PRINT_FIX;
    }
    res.writeHead(200, { 'Content-Type': mime, 'Cache-Control': 'no-store' });
    return res.end(txt);
  }
  res.writeHead(200, { 'Content-Type': mime, 'Cache-Control': 'no-store', 'Content-Length': st.size });
  fs.createReadStream(file).pipe(res);
}

const server = http.createServer(async (req, res) => {
  try {
    guard(req);
    let u, p;
    try { u = new URL(req.url, 'http://localhost'); p = decodeURIComponent(u.pathname); }
    catch { throw new HttpError(400, 'Bad request'); }
    if (req.method === 'GET') {
      if (p === '/api/ping') return json(res, 200, { app: 'cue', version: VERSION, root: ROOT });
      if (p === '/' || p === '/index.html') return await serveFile(res, path.join(DM_DIR, 'library.html'));
      if (p.startsWith('/__dm/')) {
        const rel = p.slice('/__dm/'.length);
        const f = path.resolve(DM_DIR, rel);
        if (!f.startsWith(DM_DIR + path.sep)) throw new HttpError(400, 'Bad path');
        return await serveFile(res, f);
      }
      if (p.startsWith('/files/')) {
        return await serveFile(res, safePath(p.slice('/files/'.length)),
          { inject: !u.searchParams.has('raw'), printFix: u.searchParams.has('print') });
      }
      if (p === '/api/folder') return json(res, 200, folderInfo());
      if (p === '/api/decks') return json(res, 200, await findDecks());
      if (p === '/api/slide-templates') return json(res, 200, await slideTemplates());
      if (p === '/api/notes') {
        const txt = await fsp.readFile(safePath(u.searchParams.get('path') || ''), 'utf8');
        return json(res, 200, extractNotes(txt));
      }
      if (p === '/api/sync') return syncSubscribe(res, u.searchParams.get('deck') || '');
      if (p === '/api/pdf') return await exportPdf(res, u.searchParams.get('path') || '');
      if (p === '/api/export-cue') return await exportCue(res, u.searchParams.get('path') || '');
      if (p.startsWith('/api/inbox/')) return json(res, 200, inboxSummary(p.slice('/api/inbox/'.length)));
    }
    if (req.method === 'POST' && p === '/api/inbox') {
      // Raw .cue bytes; the original file name rides in a header.
      const buf = await readRaw(req, PACK_LIMITS.totalBytes + 16 * 1024 * 1024);
      let name = '';
      try { name = decodeURIComponent(String(req.headers['x-cue-filename'] || '')); } catch {}
      return json(res, 200, stagePackage(buf, name));
    }
    if (req.method === 'POST') {
      const body = await readBody(req);
      if (p === '/api/sync') { syncPublish(body.deck || '', body.index | 0, body.id || ''); return json(res, 200, { ok: true }); }
      if (p === '/api/cue') { cuePublish(body.deck || '', body.ev || {}, body.id || ''); return json(res, 200, { ok: true }); }
      if (p === '/api/folder') return json(res, 200, useFolder(body.path));
      if (p === '/api/folder/choose') {
        const picked = await pickFolder();
        return json(res, 200, picked ? useFolder(picked) : { ...folderInfo(), cancelled: true });
      }
      if (p === '/api/save') return json(res, 200, await saveDeck(body.path, body.stage, body.notes, body.baseMtime));
      if (p === '/api/inbox/install') return json(res, 200, await installPackage(body.id, body.mode));
      if (p === '/api/inbox/discard') { inbox.delete(String(body.id || '')); return json(res, 200, { ok: true }); }
      if (p === '/api/new-deck') return json(res, 200, await newDeck(body.name));
      if (p === '/api/duplicate-deck') return json(res, 200, await duplicateDeck(body.path, body.name));
      if (p === '/api/rename-deck') return json(res, 200, await renameDeck(body.path, body.name));
      if (p === '/api/move-deck') return json(res, 200, await moveDeck(body.path, body.folder));
      if (p === '/api/hide-deck') return json(res, 200, await setHidden(body.path, !!body.hidden));
      if (p === '/api/upload') return json(res, 200, await uploadAsset(body.path, body.name, body.data));
      if (p === '/api/delete-deck') return json(res, 200, await deleteDeck(body.path));
      if (p === '/api/unbundle') {
        const file = safePath(body.path);
        const outDir = path.join(path.dirname(file), path.basename(file, '.html'));
        if (fs.existsSync(outDir)) throw new HttpError(409, 'Folder "' + path.basename(outDir) + '" already exists');
        const r = unbundle(file, outDir);
        return json(res, 200, { path: path.relative(root(), r.outFile) });
      }
    }
    json(res, 404, { error: 'Not found' });
  } catch (err) {
    const status = err instanceof HttpError ? err.status : 500;
    if (status === 500) console.error(err);
    if (res.headersSent) { try { res.end(); } catch {} return; }
    json(res, status, { error: err.message });
  }
});

function writeServerInfo() {
  if (!server.listening) return;
  // Let a second launch find this one (see start.mjs). Best effort.
  const info = serverFile();
  try {
    fs.mkdirSync(path.dirname(info), { recursive: true });
    fs.writeFileSync(info, JSON.stringify({ port: PORT, pid: process.pid, root: ROOT }) + '\n');
  } catch {}
}

{
  const envRoot = process.env.CUE_ROOT || process.env.DECK_MANAGER_ROOT;
  const saved = readDecksFolder();
  const fallback = process.env.CUE_DEFAULT_ROOT;
  if (envRoot) setRoot(envRoot);
  else if (saved && isDirSync(saved)) setRoot(saved);
  else if (fallback && isDirSync(fallback)) { setRoot(fallback); writeDecksFolder(ROOT); }
  else console.log('No decks folder chosen yet — the library will ask for one.');
}

server.listen(PORT, '127.0.0.1', () => {
  console.log('CUE running at http://localhost:' + PORT);
  writeServerInfo();
  const info = serverFile();
  const forget = () => {
    try { if (JSON.parse(fs.readFileSync(info, 'utf8')).pid === process.pid) fs.unlinkSync(info); } catch {}
  };
  process.on('exit', forget);
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => process.exit(0));
});

export { server };
