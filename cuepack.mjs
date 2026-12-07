/**
 * cuepack.mjs — the .cue deck package: one file that carries a deck to
 * another CUE.
 *
 * A .cue file is an ordinary zip:
 *
 *   manifest.json      { format: "cue-deck", formatVersion, title, deck,
 *                        cueVersion, exportedAt, slides, files[], missing[] }
 *   <Deck>.html        the deck itself
 *   deck-stage.js      the slide engine the deck was made with
 *   assets/…           images, fonts, media
 *
 * Zero dependencies: a minimal zip writer/reader on top of node:zlib. Reading
 * is defensive because a .cue usually comes from someone else — every entry
 * name is checked (no absolute paths, no "..", no hidden files, known
 * extensions only), sizes are capped, CRCs and the manifest's SHA-256 hashes
 * are verified, and the deck's scripts are reported so the person importing
 * it can decide whether to trust it.
 */

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';

export const FORMAT = 'cue-deck';
export const FORMAT_VERSION = 1;

export const LIMITS = {
  entries: 2000,
  fileBytes: 200 * 1024 * 1024,
  totalBytes: 400 * 1024 * 1024,
  nameLength: 240,
};

/** Extensions a deck package may carry. Anything else is refused on import
 *  and skipped (and reported) on export. */
export const ALLOWED_EXT = new Set([
  'html', 'htm', 'js', 'mjs', 'css', 'json', 'map', 'txt', 'md',
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'avif', 'ico', 'heic',
  'woff', 'woff2', 'ttf', 'otf', 'eot',
  'mp4', 'webm', 'mov', 'm4v', 'mp3', 'm4a', 'wav', 'ogg', 'oga', 'vtt', 'pdf',
]);

export class PackError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

// ---------------------------------------------------------------- CRC-32

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(buf) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

// ------------------------------------------------------------- zip write

function dosTime(d) {
  const time = (d.getHours() << 11) | (d.getMinutes() << 5) | (Math.floor(d.getSeconds() / 2));
  const date = ((Math.max(1980, d.getFullYear()) - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  return { time, date };
}

/** Build a zip from [{ name, data: Buffer }]. Names use forward slashes. */
export function writeZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  const { time, date } = dosTime(new Date());
  for (const e of entries) {
    const name = Buffer.from(e.name, 'utf8');
    const raw = e.data;
    const crc = crc32(raw);
    // Already-compressed media gains nothing from deflate; store it.
    const store = /\.(png|jpe?g|gif|webp|avif|heic|woff2?|mp4|webm|mov|m4v|mp3|m4a|ogg|oga|pdf)$/i.test(e.name);
    const body = store ? raw : zlib.deflateRawSync(raw, { level: 9 });
    const method = store ? 0 : 8;

    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);           // version needed
    lh.writeUInt16LE(0x0800, 6);       // UTF-8 names
    lh.writeUInt16LE(method, 8);
    lh.writeUInt16LE(time, 10);
    lh.writeUInt16LE(date, 12);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(body.length, 18);
    lh.writeUInt32LE(raw.length, 22);
    lh.writeUInt16LE(name.length, 26);
    lh.writeUInt16LE(0, 28);
    locals.push(lh, name, body);

    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(0x031E, 4);       // made by: Unix, spec 3.0
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(0x0800, 8);
    ch.writeUInt16LE(method, 10);
    ch.writeUInt16LE(time, 12);
    ch.writeUInt16LE(date, 14);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(body.length, 20);
    ch.writeUInt32LE(raw.length, 24);
    ch.writeUInt16LE(name.length, 28);
    ch.writeUInt16LE(0, 30);           // extra
    ch.writeUInt16LE(0, 32);           // comment
    ch.writeUInt16LE(0, 34);           // disk
    ch.writeUInt16LE(0, 36);           // internal attrs
    ch.writeUInt32LE((0o100644 << 16) >>> 0, 38); // external attrs: rw-r--r--
    ch.writeUInt32LE(offset, 42);
    centrals.push(ch, name);

    offset += lh.length + name.length + body.length;
  }
  const cdSize = centrals.reduce((n, b) => n + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdSize, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...centrals, eocd]);
}

// -------------------------------------------------------------- zip read

/** Read a zip into [{ name, data }], enforcing LIMITS. Directory entries are
 *  dropped. Throws PackError on anything malformed or oversized. */
export function readZip(buf) {
  if (buf.length < 22) throw new PackError('Not a .cue file (too small)');
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65535); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new PackError('Not a .cue file (no zip directory found)');
  const count = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOff = buf.readUInt32LE(eocd + 16);
  if (count > LIMITS.entries) throw new PackError('Package has too many files');
  if (cdOff + cdSize > buf.length) throw new PackError('Package is truncated');

  const out = [];
  let total = 0;
  let p = cdOff;
  for (let i = 0; i < count; i++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) throw new PackError('Package directory is corrupt');
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    const csize = buf.readUInt32LE(p + 20);
    const usize = buf.readUInt32LE(p + 24);
    const nlen = buf.readUInt16LE(p + 28);
    const xlen = buf.readUInt16LE(p + 30);
    const clen = buf.readUInt16LE(p + 32);
    const lho = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nlen).toString('utf8');
    p += 46 + nlen + xlen + clen;

    if (name.endsWith('/')) continue;                       // directory entry
    if (flags & 1) throw new PackError('Encrypted packages are not supported');
    if (method !== 0 && method !== 8) throw new PackError('Unsupported compression in ' + name);
    if (usize > LIMITS.fileBytes) throw new PackError('File too large in package: ' + name);
    total += usize;
    if (total > LIMITS.totalBytes) throw new PackError('Package is too large');

    if (lho + 30 > buf.length || buf.readUInt32LE(lho) !== 0x04034b50) throw new PackError('Package entry is corrupt: ' + name);
    const start = lho + 30 + buf.readUInt16LE(lho + 26) + buf.readUInt16LE(lho + 28);
    if (start + csize > buf.length) throw new PackError('Package is truncated');
    const body = buf.subarray(start, start + csize);
    let data;
    try {
      data = method === 0 ? Buffer.from(body) : zlib.inflateRawSync(body, { maxOutputLength: Math.max(usize, 1) });
    } catch { throw new PackError('Could not decompress ' + name); }
    if (data.length !== usize || crc32(data) !== crc) throw new PackError('Checksum mismatch in ' + name);
    out.push({ name, data });
  }
  return out;
}

// ------------------------------------------------------------ validation

/** Return the entry name if it is a safe relative path, else throw. */
export function checkEntryName(name) {
  if (!name || name.length > LIMITS.nameLength) throw new PackError('Invalid file name in package');
  if (/[\x00-\x1f\\:*?"<>|]/.test(name)) throw new PackError('Invalid characters in ' + JSON.stringify(name));
  if (name.startsWith('/')) throw new PackError('Absolute path in package: ' + name);
  const segs = name.split('/');
  for (const s of segs) {
    if (!s || s === '.' || s === '..' || s.startsWith('.')) throw new PackError('Unsafe path in package: ' + name);
  }
  const ext = (name.match(/\.([a-z0-9]+)$/i) || [])[1];
  if (name !== 'manifest.json' && (!ext || !ALLOWED_EXT.has(ext.toLowerCase()))) {
    throw new PackError('File type not allowed in a deck package: ' + name);
  }
  return name;
}

/** Things worth telling a person before they install someone else's deck. */
export function scanDeck(files, deckName) {
  const warnings = [];
  const scripts = [];
  const remote = new Set();
  for (const f of files) {
    const lower = f.name.toLowerCase();
    if (/\.(m?js)$/.test(lower) && path.posix.basename(lower) !== 'deck-stage.js') {
      scripts.push(f.name);
    }
    if (/\.html?$/.test(lower)) {
      const txt = f.data.toString('utf8');
      for (const m of txt.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
        const attrs = m[1];
        const src = (attrs.match(/\bsrc\s*=\s*["']([^"']+)["']/i) || [])[1];
        const type = ((attrs.match(/\btype\s*=\s*["']([^"']+)["']/i) || [])[1] || '').toLowerCase();
        if (src) {
          if (/^(https?:)?\/\//i.test(src)) scripts.push(f.name + ' → ' + src);
          else if (path.posix.basename(src.split(/[?#]/)[0]).toLowerCase() !== 'deck-stage.js') scripts.push(f.name + ' → ' + src);
        } else if (m[2].trim() && !/json|template|text\/plain|__bundler/.test(type)) {
          scripts.push(f.name + ' (inline script)');
        }
      }
      const handlers = (txt.match(/\son[a-z]+\s*=\s*["']/gi) || []).length;
      if (handlers) scripts.push(f.name + ' (' + handlers + ' inline event handler' + (handlers > 1 ? 's' : '') + ')');
      for (const m of txt.matchAll(/\b(?:src|href)\s*=\s*["'](https?:\/\/[^"'/]+)/gi)) remote.add(m[1].replace(/^https?:\/\//i, ''));
      for (const m of txt.matchAll(/url\(\s*["']?(https?:\/\/[^"')/]+)/gi)) remote.add(m[1].replace(/^https?:\/\//i, ''));
    }
  }
  if (scripts.length) {
    warnings.push({
      level: 'danger',
      text: 'This deck runs its own code, besides the CUE slide engine. Only install it if you trust who sent it.',
      items: [...new Set(scripts)].slice(0, 12),
    });
  }
  if (remote.size) {
    warnings.push({
      level: 'info',
      text: 'This deck loads things from the internet, so parts of it may not show offline.',
      items: [...remote].slice(0, 12),
    });
  }
  const others = files.filter((f) => /\.html?$/i.test(f.name) && f.name !== deckName);
  if (others.length) {
    warnings.push({ level: 'info', text: 'The package carries other HTML pages besides the deck.', items: others.map((f) => f.name).slice(0, 12) });
  }
  return warnings;
}

/** Parse and verify a .cue buffer. Returns { manifest, files, warnings }. */
export function openPackage(buf) {
  const entries = readZip(buf);
  const seen = new Set();
  for (const e of entries) {
    checkEntryName(e.name);
    const key = e.name.toLowerCase();
    if (seen.has(key)) throw new PackError('Duplicate file in package: ' + e.name);
    seen.add(key);
  }
  const mf = entries.find((e) => e.name === 'manifest.json');
  if (!mf) throw new PackError('Not a CUE deck package (manifest.json missing)');
  let manifest;
  try { manifest = JSON.parse(mf.data.toString('utf8')); } catch { throw new PackError('manifest.json is not valid JSON'); }
  if (manifest.format !== FORMAT) throw new PackError('Not a CUE deck package');
  if (!(manifest.formatVersion >= 1)) throw new PackError('Unknown package version');
  if (manifest.formatVersion > FORMAT_VERSION) {
    throw new PackError('This deck was made with a newer CUE. Update CUE to open it.');
  }
  const files = entries.filter((e) => e !== mf);
  const deck = String(manifest.deck || '');
  if (!/\.html?$/i.test(deck) || !files.some((f) => f.name === deck)) {
    throw new PackError('The package does not contain its deck file');
  }
  // Every file must be declared with a matching hash, and nothing declared may be missing.
  const declared = new Map((Array.isArray(manifest.files) ? manifest.files : []).map((f) => [f.path, f]));
  for (const f of files) {
    const d = declared.get(f.name);
    if (!d) throw new PackError('Undeclared file in package: ' + f.name);
    if (d.sha256 && d.sha256 !== sha256(f.data)) throw new PackError('File was altered after export: ' + f.name);
    declared.delete(f.name);
  }
  if (declared.size) throw new PackError('Package is incomplete: ' + [...declared.keys()][0]);

  const warnings = scanDeck(files, deck);
  if (Array.isArray(manifest.missing) && manifest.missing.length) {
    warnings.push({
      level: 'warn',
      text: 'Some files the deck uses were not included by the sender, so they will appear broken.',
      items: manifest.missing.slice(0, 12).map(String),
    });
  }
  return { manifest, files, warnings };
}

// ---------------------------------------------------------------- export

/** Relative references inside HTML/CSS (src, href, poster, url(), srcset). */
function references(txt) {
  const out = new Set();
  const add = (u) => {
    u = (u || '').trim();
    if (!u || /^(?:[a-z][a-z0-9+.-]*:|\/\/|#|\/)/i.test(u)) return; // absolute, data:, anchors
    out.add(decodeSafe(u.split(/[?#]/)[0]));
  };
  for (const m of txt.matchAll(/\b(?:src|href|poster|data-src|data-background(?:-image)?)\s*=\s*["']([^"']+)["']/gi)) add(m[1]);
  for (const m of txt.matchAll(/\bsrcset\s*=\s*["']([^"']+)["']/gi)) {
    for (const part of m[1].split(',')) add(part.trim().split(/\s+/)[0]);
  }
  for (const m of txt.matchAll(/url\(\s*["']?([^"')]+)["']?\s*\)/gi)) add(m[1]);
  for (const m of txt.matchAll(/@import\s+["']([^"']+)["']/gi)) add(m[1]);
  return [...out];
}
function decodeSafe(s) { try { return decodeURIComponent(s); } catch { return s; } }

function walkFiles(dir, base = dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name.startsWith('.')) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walkFiles(p, base, out);
    else if (e.isFile()) out.push(path.relative(base, p).split(path.sep).join('/'));
  }
  return out;
}

/**
 * Build a .cue for a deck. `ownsDir` = the deck's folder holds only this deck
 * and its assets (then the whole folder travels); otherwise only the deck and
 * the files it references are taken.
 */
export function buildPackage(deckFile, { ownsDir, title, slides, cueVersion }) {
  const dir = path.dirname(deckFile);
  const deckName = path.basename(deckFile);
  const picked = new Set([deckName]);
  const missing = new Set();
  const skipped = [];

  if (ownsDir) {
    for (const rel of walkFiles(dir)) picked.add(rel);
  }
  // Follow references from the deck (and from CSS it pulls in), so decks in a
  // shared folder still travel with their images and engine.
  const queue = [deckName];
  const visited = new Set();
  while (queue.length) {
    const rel = queue.shift();
    if (visited.has(rel)) continue;
    visited.add(rel);
    const abs = path.join(dir, rel);
    let txt;
    try { txt = fs.readFileSync(abs, 'utf8'); } catch { continue; }
    for (const ref of references(txt)) {
      const target = path.posix.normalize(path.posix.join(path.posix.dirname(rel), ref));
      if (target.startsWith('../') || target === '..') { missing.add(ref); continue; }
      const file = path.join(dir, ...target.split('/'));
      if (!fs.existsSync(file) || !fs.statSync(file).isFile()) {
        // Links to other pages that do not exist are common and harmless;
        // only report what looks like a deck asset.
        if (/\.(png|jpe?g|gif|webp|svg|avif|css|m?js|woff2?|ttf|otf|mp4|webm|mp3|wav|ogg)$/i.test(target)) missing.add(ref);
        continue;
      }
      picked.add(target);
      if (/\.css$/i.test(target)) queue.push(target);
    }
  }

  const entries = [];
  const listed = [];
  let total = 0;
  for (const rel of [...picked].sort()) {
    try { checkEntryName(rel); } catch { skipped.push(rel); continue; }
    const data = fs.readFileSync(path.join(dir, ...rel.split('/')));
    total += data.length;
    if (data.length > LIMITS.fileBytes || total > LIMITS.totalBytes) {
      throw new PackError('Deck is too large to package (limit ' + (LIMITS.totalBytes >> 20) + ' MB)', 413);
    }
    entries.push({ name: rel, data });
    listed.push({ path: rel, size: data.length, sha256: sha256(data) });
  }
  const manifest = {
    format: FORMAT,
    formatVersion: FORMAT_VERSION,
    title: title || deckName.replace(/\.html?$/i, ''),
    deck: deckName,
    slides: slides ?? null,
    cueVersion: cueVersion || null,
    exportedAt: new Date().toISOString(),
    files: listed,
    missing: [...missing].sort(),
  };
  const manifestBuf = Buffer.from(JSON.stringify(manifest, null, 2) + '\n');
  return {
    buffer: writeZip([{ name: 'manifest.json', data: manifestBuf }, ...entries]),
    manifest,
    skipped,
  };
}

// --------------------------------------------------------------- install

/** Write a verified package's files into destDir (which must not exist). */
export function writePackage(files, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  const root = path.resolve(destDir);
  for (const f of files) {
    const out = path.resolve(root, ...f.name.split('/'));
    if (!out.startsWith(root + path.sep)) throw new PackError('Unsafe path in package: ' + f.name);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, f.data, { flag: 'wx' });
  }
}
