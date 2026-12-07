/**
 * Where CUE keeps its own small settings: per user, never next to the
 * program. Installed copies live in read-only places (/opt/cue, Program Files,
 * /Applications), so writing beside the program would fail there.
 *
 *   macOS    ~/Library/Application Support/CUE
 *   Windows  %APPDATA%\CUE
 *   Linux    $XDG_CONFIG_HOME/cue  (default ~/.config/cue)
 *
 * CUE_CONFIG_DIR overrides it (used by the tests).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';

export function configDir() {
  if (process.env.CUE_CONFIG_DIR) return path.resolve(process.env.CUE_CONFIG_DIR);
  const home = os.homedir();
  if (process.platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'CUE');
  if (process.platform === 'win32') return path.join(process.env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'CUE');
  return path.join(process.env.XDG_CONFIG_HOME || path.join(home, '.config'), 'cue');
}

/** cue.conf — remembers the decks folder. */
export const confFile = () => path.join(configDir(), 'cue.conf');
/** server.json — the running server's port, so a second launch (or a
 *  double-clicked .cue) reuses it instead of starting another one. */
export const serverFile = () => path.join(configDir(), 'server.json');

/** The decks folder saved in cue.conf (or in any of `extra` legacy files),
 *  or null. Shared by the launcher, the server and the Mac app. */
export function readDecksFolder(extra = []) {
  for (const f of [confFile(), ...extra]) {
    try {
      const m = fs.readFileSync(f, 'utf8').match(/^\s*DECKS_FOLDER\s*=\s*"?(.*?)"?\s*$/m);
      if (m && m[1]) return m[1];
    } catch { /* next */ }
  }
  return null;
}

/** Remember the decks folder. Never throws: returns false if it could not. */
export function writeDecksFolder(dir) {
  try {
    fs.mkdirSync(configDir(), { recursive: true });
    fs.writeFileSync(confFile(),
      '# CUE — the folder that holds your decks. CUE only shows what is inside it.\n' +
      '# Change it from the library (Change folder…), or edit this path.\n' +
      'DECKS_FOLDER="' + dir + '"\n');
    return true;
  } catch { return false; }
}

const PICK_TITLE = 'Choose the folder that holds your presentations';

/** The native "choose a folder" dialog for this platform, without blocking
 *  the caller. Resolves to the chosen path, or null if cancelled or no
 *  dialog is available. CUE_PICK_FOLDER (tests) answers without a dialog. */
export async function pickFolder() {
  if ('CUE_PICK_FOLDER' in process.env) return process.env.CUE_PICK_FOLDER || null;
  const run = (bin, args) => new Promise((resolve) => {
    execFile(bin, args, { encoding: 'utf8', windowsHide: true }, (err, out) =>
      resolve(err ? null : (String(out).trim() || null)));
  });
  if (process.platform === 'darwin') {
    return run('osascript', ['-e', `POSIX path of (choose folder with prompt "${PICK_TITLE}")`]);
  }
  if (process.platform === 'win32') {
    const ps = `Add-Type -AssemblyName System.Windows.Forms
$f = New-Object System.Windows.Forms.Form -Property @{TopMost=$true}
$d = New-Object System.Windows.Forms.FolderBrowserDialog
$d.Description = "${PICK_TITLE}"
if ($d.ShowDialog($f) -eq "OK") { Write-Output $d.SelectedPath }`;
    return run('powershell', ['-NoProfile', '-STA', '-Command', ps]);
  }
  return (await run('zenity', ['--file-selection', '--directory', '--title=' + PICK_TITLE]))
    ?? run('kdialog', ['--getexistingdirectory', os.homedir()]);
}
