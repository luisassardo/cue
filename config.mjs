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
import os from 'node:os';
import path from 'node:path';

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
