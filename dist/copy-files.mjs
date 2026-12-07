#!/usr/bin/env node
/**
 * Copy the files listed in dist/files.txt into a destination folder,
 * keeping their relative paths. Used by every packaging step (build-pack.sh
 * and the release workflow) so the list lives in one place.
 *
 *   node dist/copy-files.mjs <destination>
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dest = process.argv[2];
if (!dest) { console.error('Usage: node dist/copy-files.mjs <destination>'); process.exit(1); }

const list = fs.readFileSync(path.join(ROOT, 'dist', 'files.txt'), 'utf8')
  .split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
for (const rel of list) {
  const src = path.join(ROOT, rel);
  const out = path.join(dest, rel);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.cpSync(src, out, { recursive: true, filter: (p) => !path.basename(p).startsWith('.') });
}
console.log('Copied ' + list.length + ' entries to ' + dest);
