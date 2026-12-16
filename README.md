# swipe

cull a shoot fast. open a folder, and press →, ← or ↑ to decide and move on. the next photo is already loaded, so there's nothing to wait for.

| key            | does                                                                      |
| -------------- | ------------------------------------------------------------------------- |
| →              | keep                                                                      |
| ←              | reject                                                                    |
| ↑              | super                                                                     |
| hold Space     | show the RAW instead of the JPEG                                          |
| I              | photo info                                                                |
| Z or Backspace | undo a decision                                                           |
| S              | stats                                                                     |
| Esc            | close stats or info                                                       |
| ⌘1 to ⌘5       | show all photos, undecided, super, keep, reject                           |
| ⌘E             | export ratings                                                            |
| ⇧⌘M            | move into folders                                                         |
| ⌘O             | open a folder (or drop one on the window, or pass it on the command line) |

⌘ is Ctrl on Windows and Linux. the Photo menu lists the decision keys too.

a JPEG and a RAW with the same name (any case) in the same folder are one photo: you see the JPEG, Space shows the RAW's embedded preview, and one decision covers both. RAW-only photos show their preview. supported RAWs: CR2, CR3, NEF, NRW, ARW, RAF, ORF, RW2, PEF, DNG, SRW, 3FR, IIQ, X3F. HEIC is skipped because Chromium can't draw it.

subfolders count too, so a card's `DCIM/100MSDCF` layout just works, and a folder reached twice is read once. symlinked photos work: moving one moves the link, and links to a moved photo are updated. nothing outside the folder you opened is ever shown, entered or moved. app libraries (`.lrlibrary`, `.photoslibrary` and the like) are never opened. photos you add or delete in Finder show up or go away without reopening the folder, and a photo still being copied in waits until the copy is done.

decisions live in the app's data folder. nothing touches your photos until you ask:

- export ratings writes an XMP sidecar next to each decided photo: super is 5 stars, keep 4, reject is Lightroom's reject (-1). a photo that lost its decision since the last export gets its rating cleared to 0. a sidecar that's already there only gets its rating changed, so edits from another app stay. Lightroom reads these for RAWs, but ignores sidecars for JPEG-only photos and for DNGs (it reads ratings inside those files instead); Bridge, Capture One and darktable read them all.
- move into folders writes the ratings, then moves each decided photo into `super/`, `keep/` or `reject/` inside the folder (names are editable in the dialog, and a name you pick sticks for later moves), keeping its subfolders: `DCIM/100MSDCF/DSC_0001.JPG` goes to `keep/DCIM/100MSDCF/`, so same-named photos from two card folders both move. a photo moves whole: JPEG, RAW, any sidecar sharing its name, like `.xmp` or `.THM`, and the `._` files a Mac leaves on exFAT cards. undecided photos stay. a folder an earlier version already moved into `hot/` or `not/` keeps using them, so its photos never split across two names. you see counts and sizes before anything moves.

moving is built to never lose a file:

- nothing is overwritten. a file is hard-linked into place, which fails if the name is taken, and the source goes only after every file of the photo is placed. a taken name leaves that photo where it was, whole, and the result says so.
- across disks, or on a card without hard links (exFAT, FAT), a file is copied, synced, checked byte for byte with SHA-256, and only then removed.
- a photo whose files changed after the move dialog opened is left alone.
- every move is written down before anything moves. if the app dies midway, the next start finishes or puts back each photo, then says which.
- undo move puts everything back. decisions follow the photos both ways, so a reopened folder shows every decision.

## scripts

```sh
pnpm dev              # run the app with hot reload
pnpm check            # spelling, format, lint, types, unit tests with coverage
pnpm make             # package a distributable into out/make
pnpm harness          # run every harness scenario against a production build
pnpm harness drive    # steer the app from stdin (see below)
pnpm harness perf     # card-sized folders held to the speed budgets (see below)
pnpm test:e2e         # the harness scenarios as Playwright tests
pnpm storybook        # loading, empty, error and other states
```

node comes from `.node-version` (use fnm). `pnpm check` spells with [typos](https://github.com/crate-ci/typos) in American English (`brew install typos-cli`).

## how it's put together

- `src/main`: Electron main process. a utility process (`index/`) lists a folder by name only, one subfolder at a time, and then watches it, so the first photo shows while a big card is still being listed. it also hands photo and RAW preview bytes straight to the window's decode workers, each over its own port, so no photo passes through main. it serves only photos inside the open folder (a symlink only if it points inside) and previews from the cache, and main replaces it at once if it dies. it holds one recursive [`fs.watch`](https://nodejs.org/api/fs.html#fswatchfilename-options-listener) (FSEvents on macOS, so there's no walk to start it), re-pairs only the photos a change touches, and sends the window just those; a new file waits until its size holds. the rest of the listing goes to the window once that photo is on screen, and a folder's decisions reach the window without their metadata, which follows as one JSON string. a JPEG shows without exiftool: only its first bytes are read for its size. [exiftool-vendored](https://github.com/photostructure/exiftool-vendored.js) starts with the app and reads metadata and pulls RAW previews out only when the window asks, nearest the cursor first and pictures before metadata. main caches RAW previews on disk (2 GB, least recently used goes first) under one index file, keyed by the RAW itself so a moved photo keeps its preview. the index process also keeps the decisions, so main never holds or parses them: each folder's are a JSON snapshot plus an append-only `.ndjson` log of changes, synced as a group every 300 ms and folded into the snapshot when the folder opens and when the app quits. a line a crash cut off is skipped. per-folder counts live in `totals.json`, so achievements never read every decision; only the stats screen does. a snapshot that can't be read is renamed to `<name>.corrupt-<time>.json`, with its log, and the folder starts fresh, with a one-line note. `shoot.ts` owns the open folder; `move.ts` is the journaled mover: every move is planned into a journal in the app's data folder, and photos move in groups of up to 100, the journal syncing once with the group's intent before any file is placed and once with its commits before any original goes. after a crash, the next start finishes the photos that got past their commit and puts the rest back. undo move reads the journal too.
- `src/renderer`: Svelte 5. a prefetch window around the cursor (12 ahead, 3 behind, RAWs decoded 3 ahead and 1 behind, at most 128 MB decoded) decodes photos at screen size in four workers, which read them from the index process. the photos either side of the one on screen are drawn ahead on their own canvases, so a decision swaps which canvas shows and draws nothing in its frame.
- `src/shared`: the pure parts, unit tested: pairing, the prefetch plan, decisions and undo, stats, achievements, XMP ratings, the move plan.
- logs are [evlog](https://www.evlog.dev) wide events in `<app data>/logs`, one NDJSON file a day. every key press logs how long the next photo took to paint.

app data lives in `~/Library/Application Support/swipe` on macOS. `SWIPE_USER_DATA=<dir>` points it somewhere else.

## achievements

they're the list in `achievements/achievements.json`, checked against `achievements/schema.json`. adding one is adding an entry:

```json
{
	"id": "hundred",
	"title": "Hundred",
	"description": "Cull 100 photos.",
	"when": [{ "metric": "totalCulls", "atLeast": 100 }]
}
```

metrics: `totalCulls`, `totalSupers`, `foldersFinished`, `sessionCulls`, `sessionUndos`, `sessionUndoRate`, `sessionPace` (decisions a minute).

## harness

`pnpm harness [name...]` builds the app if the source changed, then runs scenarios from `harness/scenarios/*.json` (schema: `harness/scenario.schema.json`). each scenario generates its own fixture folder (JPEGs, fake TIFF-based RAWs with embedded previews, corrupt and unreadable files, symlinks, card subfolders, thousands of files if asked) and its own data folder, then drives the app through Playwright's Electron support. the window opens without taking focus, so typing elsewhere can't reach a run, and on macOS the app stays out of the Dock, never becomes the active app and keeps its window behind every other app's. adding a scenario is adding a file.

after every step it checks:

- no console errors or warnings
- the photo drawn is the one at the cursor, as the right variant (JPEG or RAW)
- a key press on a photo that was already decoded paints within 16 ms (presses closer together than a frame share one, so they're reported, not failed)
- no layout shift, no blank frame on a preloaded photo
- axe finds nothing, once per distinct screen
- after anything that moves files (a move, an undo, a crash, a restart), every photo file exists exactly once, byte for byte the same

scenario steps can also click app menu items, move and undo, kill the app in the middle of a move, put a decision folder on a small disk image (`hdiutil`) to move across volumes, make the folder or the saved decisions read-only, garble the saved decisions, and add or delete files behind the app's back.

each run writes `harness/reports/<time>/`: `summary.json`, and per scenario `result.json`, `steps.ndjson` (state, failures, paint timings per step), a screenshot per step and the app's evlog files.

### drive mode

`pnpm harness drive` starts the app with an empty data folder and reads one command per line on stdin. it answers each with one JSON line: `ok`, the app `state`, invariant `violations` since the last command, new `paints`, plus whatever the command returns.

```
fixture <scenario name | path to spec.json>   make a fixture folder, print its path
open [dir]                                   open a folder (no arg: the last fixture)
key <name> [times] [delayMs]                 ArrowRight, z, i, s, Escape, Meta+3...
hold <name> / release <name>                 hold Space
export                                       confirm Export Ratings, wait for the result
move                                         plan a move into folders, confirm it, wait for the result
undo-move                                    undo the last move from the move dialog
sidecars                                     XMP ratings in the open folder
screenshot [name]                            save a PNG, print its path
state                                        print the app state
text                                         print the visible text
relaunch                                     quit and restart with the same data
wait <ms>
help
quit
```

```sh
printf 'fixture core-flow\nopen\nkey ArrowRight\nhold Space\nscreenshot raw\nquit\n' | pnpm harness drive
```

the state's `displayed.drawn` is set by the draw call itself on the canvas that's showing, so it shows what was actually put on screen. screenshots and logs land in `harness/reports/drive-<time>/`.

### perf

`pnpm harness perf [photos]` (2,000 by default) builds a card for each layout, paired, JPEG-only and RAW-only, laid out like `DCIM/100MSDCF` with 1,000 photos per folder. every file is a copy-on-write clone (APFS `clonefile`, a reflink elsewhere, a hard link as the fallback) of 15 generated camera-size pairs, so 50,000 photos take almost no disk. `--sources <dir>` clones a folder of your own JPEG and RAW pairs instead, and `--layout raw,jpeg` picks layouts.

each layout runs cold, warm (RAW layouts, with the cold run's preview cache and the folder moved) and with 90% decided, and measures first paint, the main process's event-loop delay, 200 decisions at 10/s and at 25/s (key to paint, long animation frames, photos not decoded in time), memory, the preview cache, the watcher, stats, export, the move plan and the move itself. `harness/budgets.ts` sets the limits: an enforced one fails the run, the rest are reported. numbers land in `harness/reports/perf-<time>/perf.json`.
