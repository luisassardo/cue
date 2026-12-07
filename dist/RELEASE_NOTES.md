### New in 3.5 — your decks folder, and only that

**CUE only shows the presentations inside the folder you choose** (and its
subfolders), so each instructor organizes their decks however they like.
The first time, CUE asks for the folder. Change it any time with the 📁 folder
button at the top of the library, or *File ▸ Choose Decks Folder…* in the Mac
app; CUE switches right away, without restarting.

The Mac app no longer scans your whole Desktop when no folder was chosen.

### 3.4.2

**The Mac app is signed and notarized by Apple**, so it opens with a double-click
on any Mac, with no trip to System Settings.

### New in 3.4 — share decks with other instructors

**Share a deck as one file.** On any card, *··· ▸ Share as .cue file* saves
the deck with its images, fonts and slide engine into a single `.cue` file.
Send it by email, a drive or chat.

**Open what you receive.** Double-click a `.cue` file (macOS, Windows and
Linux), click *Import…* in the library, or drag the file onto it. CUE shows
what the package holds — slides, size, who-made-it version — and installs it
in a *Received* folder. If you already have that deck you can keep both or
replace yours (the old one goes to `.cue-trash`).

**Checked before it lands.** CUE refuses packages with unsafe paths, unknown
file types or files altered after export, and warns when a deck runs code of
its own besides the CUE slide engine or loads things from the internet.

**Import… works in the Mac app**, which now also shows a file picker.

### New in 3.3 — ready to hand to other instructors

**The installers work out of the box.** The macOS app in the `.dmg` now finds
its own server (it looked outside the app and failed to start), and it runs
on Intel Macs as well as Apple Silicon. The Linux `.deb` no longer stops on
first launch: CUE keeps its settings in your user folder
(`~/Library/Application Support/CUE`, `%APPDATA%\CUE`, `~/.config/cue`)
instead of next to the program. The library logo now ships in every package.

**Safer local server.** Other web pages open in your browser can no longer
rename, move, overwrite or delete your decks through CUE, and a malformed
address can no longer stop CUE in the middle of a session.

**PDF export everywhere.** CUE finds Chrome, Edge, Brave or Chromium on
Windows and Linux too, and works with current Chrome (which dropped the old
headless mode).

**Your edits are safer.** Backups are taken every 5 minutes while you edit
(the last 20, plus one per day for 30 days) instead of on every keystroke-save,
and CUE refuses to overwrite a deck that was changed somewhere else since you
opened it.

**One CUE at a time.** Starting CUE while it is already running opens the
running one.

### Fixed in 3.2.1

**The presenter could lose control of the shared slideshow.** With both windows
open, advancing in the presenter moved its own counter while the screen your
audience sees stayed on the same slide.

The cause was a connection budget, not the sync itself. Browsers allow six
concurrent connections per origin, and every live update stream holds one open.
Between the presenter (itself plus its two slide previews) and the slideshow
window (the deck plus annotation), CUE was holding five — leaving one slot to
share with the decks' own images, so the message announcing the next slide was
queued and never sent. It went wrong only when both windows were open, which is
to say only ever in a real workshop.

Each page now shares a single stream, and the presenter drives its own previews
directly instead of listening to a bus it is publishing to. Five connections
down to one per window.

**CUE — The HTML Presentation Studio.** A local studio for HTML presentations:
a library of every deck, inline editing, presenter view, a clean window you can
screen-share in Zoom/Meet, and one-click PDF export. Nothing is uploaded
anywhere; every change saves straight into the deck's `.html` file.

### Download

**`CUE-portable.zip`** — works on macOS, Windows and Linux. Unzip it anywhere
and double-click the launcher for your system:

| | |
|---|---|
| macOS | `Start CUE (macOS).command` |
| Windows | `Start CUE (Windows).bat` |
| Linux | `./start-cue.sh` |

On first launch CUE asks which folder holds your presentations — point it at
your decks folder (a synced drive works fine) and it remembers.

**One prerequisite:** [Node.js](https://nodejs.org) (free, LTS version). The
launcher checks for it and offers the download link if it's missing. Installers
with the runtime already bundled — `.dmg`, `.exe`, `.deb` — are built by the
release workflow and land here too.

### New in 3.1

**Annotate while you present.** In the slideshow window (the one you share):
`L` laser pointer, `P` pen, `B` black screen, `E` erase, `C` cycle colour — or
drive it from the presenter window, where moving the mouse across the
current-slide preview moves the laser on the shared screen and dragging draws.
Ink is per slide and never touches the deck file.

**Translate a deck side by side.** *Translate…* on a library card copies the
deck and opens the original and the translation next to each other — slide
text, slide names and speaker notes — with progress as you go. Only text is
rewritten, so both language versions keep identical structure and design.

### Making decks

Decks are plain HTML, one `<section>` per slide. Read **AUTHORING.md** (included
in the zip) before building one — and give it to any AI assistant you ask for
slides, so what comes back is actually editable in CUE. Validate anything with:

```
node cue-doctor.mjs "path/to/My Deck/My Deck.html"
```

Full docs: <https://github.com/luisassardo/cue>
