# AnySync

Free, open-source multicam sync for Premiere Pro, DaVinci Resolve and Final Cut Pro.

AnySync lines up footage and sound from any number of cameras and recorders, even
when the timecode is useless and the clocks are hours apart. It exports a project
your editor opens directly, with every device on its own track.

## What it does

- **Scan a folder** and get one track per camera and recorder, or drop files into
  the Cameras and Audio columns yourself. Merge, split, reorder and rename tracks
  before syncing.
- **Knows a tidy shoot folder.** With `Footage/<camera>` and `Audio/<recorder>`
  inside the shoot, every camera and recorder gets its own track, named after its
  folder. PiPrompter's original and cleaned sound get a track each, and the multicam
  timelines and review video play the cleaned one. A `shoot.json` beside them can give the shoot and its devices better names.
  If a Sony clip isn't there but its small preview copy (`C0001S03.MP4`) is, that is synced
  instead and the report says so. AnySync's own `SYNCS` and `Review videos` folders are never read as footage.
- **Finds one clock offset per device.** A few probe clips per device are matched
  by sound, searching first near where the clocks say, then within ten minutes,
  then across the whole day. A device is only locked when separate probes agree,
  or, when it has one short clip, when both halves of that clip agree.
- **One stray clip can't spoil a sync.** Devices that match each other but not the longest
  recording are synced as a group of their own, and the report says so. A recording that
  matches nothing is listed as unsynced.
- **Fine-tunes every clip by audio**, then re-checks short clips against the long
  recordings.
- **Uses what you already synced.** Import a Premiere, Resolve or Final Cut
  timeline and the clips you lined up stay exactly where you put them.
- **Slow motion** is set aside in its own sequence and never synced.
- **Shows its working.** The report lists the clock and timecode difference of
  every track, the difference between every pair of tracks, how each clip was
  placed, match scores, drift, how long each stage took, and any file that could
  not be used.

## What you get

One `.xml` for Premiere Pro and DaVinci Resolve and one `.fcpxml` for Final Cut
Pro, each with Footage / Audio / Sequences folders and four sequences:

| Sequence | Contents |
| --- | --- |
| Tight | Audio-confirmed clips only, gaps closed wherever no camera was rolling |
| Full day | Real time with gaps, including estimated clips (flagged orange, with a marker; the ones to check by eye say so) |
| Slow Motion | Slow-motion clips end to end |
| Unsynced | Anything that could not be placed |

Plus a sync report as `.csv` and `.txt`. The files are named after the shoot and saved
in a `SYNCS` folder beside the rushes.

A shared shoot folder (one with a `shoot.json`) is filled in instead: timelines go in
its `XML` folder as `<shoot> synced`, and AnySync's own files in `Misc/AnySync`. The
sync is kept there too, as `sync.json` with relative paths, so scanning the folder on
another computer carries on from it without syncing again.

In Export, pick the editors you cut in (Premiere Pro, DaVinci Resolve, Final Cut Pro)
and press Export. Each brings its timeline and a project folder named after the shoot:
a Premiere Pro project (made from a blank Premiere 2026 or 2027 project, to match the newest Premiere on the computer; choose your own template
folder for older versions or other layouts), a DaVinci Resolve folder and a Final Cut Pro
folder. These go in the shoot's main folder, beside `SYNCS`, and the timelines in an `XML`
folder inside `SYNCS`. If you pick another folder to save to, everything goes in there. Your choices are remembered.

Under **More options**, choose **Lav tracks only** for the sound to leave out the camera
sound and keep just the recorders you tick, or **Both versions** for the usual files plus
a `(lavs only)` set. Avid needs AAF, which AnySync does not write yet.

## Clips with no sound to match

These are **Estimated**: placed by the camera's own timecode or clock, going by the nearest clips of that camera that
did match by sound. A camera's clock can jump, for example when it restarts. AnySync warns you when it sees that, and marks
a clip **Check** when it can't be sure: when the clock jumped somewhere around it, or when no clip matched by sound on one
side of it, where a jump wouldn't show. Look at those by eye before you cut with them.

## Look

AnySync shares its colours, fonts and five looks (Midnight, Purple, Dark, Blue, Light) with
Multicam and the PiPrompter. Press **Look** under the name to choose one. The `gg-` files in
`src/renderer` are copied from the gorilla-gear-theme repo: change them there, never here,
and use the names in `style.css` instead of typing a colour. Green means OK, orange means
check this, and purple means chosen or under way. The GorillaGear name and wordmark are not
covered by the MIT licence: if you fork AnySync, replace them with your own.

## Multicam and auto cut

With two or more cameras, Export also writes multicam timelines in a file of their own. A take is a
stretch where at least one camera kept rolling, and each take gets a folder of its own (an
event in Final Cut) named after it, with two timelines:

- **Everything in sync**: the whole take uncut, every camera and every sound on its own track. Camera
  sound is switched off wherever a recorder was running.
- **Multicam**: one multicam clip on the main camera, ready to cut. Turn on **Auto cut** and this one is
  already cut: it changes camera in the pauses between sentences, holds the main camera longest and
  never picks a camera that wasn't rolling. Nothing that was said is taken out, and the same
  footage always gives the same cut.

Recordings much shorter than the shoot's longest take (under a quarter of it, and under ten
minutes; under a tenth when no take reaches five minutes) are gathered one after another in
**Short clips** when there are two or more. A recording with a name from the PiPrompter is
always a take.

Takes recorded with the PiPrompter keep the name they had there, numbered in shooting order
(`01 Intro`, `02 Outro`). AnySync finds it in the `session_….json` kept with the sound, or in the name
of the delivered folder. That file also holds the script, which AnySync never keeps or passes on. If
only the sound files were copied, the name is gone and the takes are called Take 1, Take 2 and so on,
like any other shoot. Two takes with one name also get the time they started.

| Editor | File | How the sound works |
| --- | --- | --- |
| Premiere Pro | `<shoot> multicam.xml` | Each cut's sound comes from inside Everything in sync, so it follows when you stretch a cut, and a sound you turn off there is off in every cut |
| Final Cut Pro | `<shoot> multicam.fcpxml` | Every recorder is an angle of the multicam clip, so picture and sound are one clip |
| DaVinci Resolve | `<shoot> multicam for Resolve.fcpxml` | As Final Cut |
| DaVinci Resolve | `<shoot> cuts for Resolve.xml` | The same cuts made of the camera and sound files, in case the multicam clips don't come in well |

In a shared shoot folder these are called `<shoot> synced multicam.xml` and so on, like the other timelines.

Only clips confirmed by audio are used. Estimated clips are in the Full day timeline.

## Shoots and clean-up

AnySync saves each shoot inside the app as you work, so there is nothing to save.
**Shoots** lists them all: click one for its details, double-click to open it.
Make folders (one per shoot day, say), drag shoots onto them and drag folders into
order. Deleting a shoot never touches footage, proxies or exports. Every window
closes with Escape or a click outside it. On the Timeline tab, select clips and press **Delete** to leave
them out of exports, deliveries and review videos; **Ctrl+Z** puts them back.

## Proxies

Tick "Make proxies automatically" (on by default) and AnySync makes H.264 or H.265 proxies in the background while you arrange tracks and sync. They keep each clip's name, frame rate, timecode and audio channels. Final Cut links them from the export; in Resolve use Link Proxy Media; in Premiere use Proxy > Attach Proxies.

- **Existing proxies are used, not remade.** Before encoding, AnySync looks for proxies it made earlier, Premiere's `Proxies/<name>_Proxy`, Resolve's `Proxy/<name>`, camera-made files (Sony `SUB/<name>S03`, GoPro `.LRV`, DJI `.LRF`) and any folder you point it at, and matches them by name, length and frame rate. A run that was stopped or crashed carries on with the clips still missing. A proxy Final Cut can't open (such as `.LRV`, `.LRF` or `.mxf`) is left out of its export, because one refused proxy stops the whole import; those clips use their originals.
- **See and manage what you have.** The Proxies window lists every proxy with its size, with Show, Relink and Delete, and can find proxies you moved to another folder. Delete removes files AnySync made; proxies from an editor or camera are only unlinked.
- **Nothing half-made lands in a synced folder.** When the proxies live inside Dropbox, Google Drive or OneDrive, each one is encoded on the local disk and moved into place when complete.

## Background jobs

Proxies, review videos and deliveries each get a bar at the bottom of the window with a live still of the frame being worked on, the current clip, speed, time left, and **Pause**, **Resume** and **Stop**. A paused job frees the processor and graphics card and carries on from the same frame.

## Timeline

The Timeline tab fits the window. Drag the bar between the video and the timeline to
share the space (double-click to reset); tracks that don't fit scroll inside the
timeline. Ctrl + scroll or pinch zooms, scroll or drag moves along, Alt + scroll moves
up and down the tracks.

## Dropping footage

Drop a whole shoot folder anywhere on the window to scan it, exactly like Scan folder. Loose files dropped on the Cameras or Audio column join that column.

## Delivering to a client

Deliver puts the footage (proxies, full camera files or both), the sound, the synced
timelines for Premiere, Resolve and Final Cut, the timecode report and a read-me in one
folder. AnySync finds your Google Drive, Dropbox and OneDrive folders, so their desktop
apps upload it; share the folder link from there. The window shows the size and free
space in one line, and offers a fix (make proxies first, pick another place) when
something is in the way. Stopping and delivering again picks up
where it left off.

## Review video

Switch on "Review video" in Export (More options) or Deliver for a low-res .mp4 of the Tight or Full day
timeline: every camera in a grid with each clip's name burned in, and its own timecode from
00:00:00:00 that matches the Tight sequence in the exported XML, so
producers' notes line up with the edit.

## Run it from source

```
npm install
npm start
```

Needs Node 20 or later. ffmpeg and ffprobe come with the install.

## Sync with no window

```
node src/cli.js --sync <shoot folder>        from source, or on a Raspberry Pi
AnySync.exe --sync <shoot folder>            the installed app
```

Syncs and exports the folder without a question, for another program to start and read.
It writes one line of JSON at a time, `{"step":"sync","progress":0.4}`, and ends with
`{"result":"ready","notes":[]}`: `ready`, `check` (finished, with things to look at) or
`stopped`. While another GORILLAGEAR Studio app on the machine says it is recording, it
pauses. `--editors premiere,resolve,finalcut` picks the editors, `--editors none` only
syncs, and `--again` syncs afresh even when the shoot already holds an up-to-date sync.

With two or more cameras it writes the multicam timelines as well, as the window does.
`--auto-cut` also cuts them, changing camera in the pauses, and `--no-multicam` leaves them out.

A machine with no Premiere, like a Raspberry Pi, can't tell which one the project is for.
`--premiere-year 2027` says so, or `"editors": { "premiere": 2027 }` in the suite's shared
`settings.json`. Otherwise it makes a 2026 project, which newer versions offer to update.

`npm run dist:pi` packs this for a Raspberry Pi 4 or 5 with the 64-bit system. It uses
the Pi's own Node (18.15 or newer), ffmpeg and ffprobe. It is an early version: it has synced a short
shoot on a Pi 4B, but not yet a full day of footage.

## Window options

`--open <folder>` opens a shoot folder, `--fullscreen` and `--window` choose how. Starting
AnySync again brings the open window forward. F11 or the button at the top right goes
full screen, and Escape leaves it. The window opens where you left it.

AnySync is part of GORILLAGEAR Studio (`suite-app.json`), and needs none of it. An
installed copy says it is there in the shared Studio folder, and follows its colours.
It only reads the shared `settings.json`: colours picked in AnySync stay in AnySync.

## Tests

```
npm test          # builds a fake shoot with known answers and checks the engine
npm run smoke     # drives the real app window (Linux, needs xvfb)
```

## Build installers

```
npm run dist:win
npm run dist:mac
```

Or push a `v*` tag and the GitHub Actions workflow builds both.

## How the engine is laid out

| File | Job |
| --- | --- |
| `src/engine/probe.js`, `scan.js` | Read metadata, group files into devices |
| `src/engine/shootfolder.js` | Which folder is which camera or recorder, and `shoot.json` |
| `tools/build-pi.js` | Packs the Raspberry Pi version, which has no window |
| `src/engine/syncfile.js` | The sync kept in a shared shoot folder |
| `src/cli.js`, `src/engine/shootjob.js` | Sync and export with no window |
| `src/engine/busy.js` | Wait while another studio app is recording |
| `src/engine/audio.js` | Turn audio into compact fingerprints (cached on disk) |
| `src/engine/correlate.js` | Find where one fingerprint fits inside another |
| `src/engine/sync.js` | Reference choice, probes, device offsets, fine-tune, refine |
| `src/engine/anchors.js` | Read a timeline the user already synced |
| `src/engine/timeline.js` | Build the four sequences |
| `src/engine/export-xmeml.js`, `export-fcpxml.js` | Write the editor files |
| `src/engine/multicam.js`, `autocut.js`, `levels.js` | Multicam takes, and choosing the cuts from the pauses |
| `src/engine/takenames.js` | What each take was called on the PiPrompter |
| `src/engine/export-multicam-xmeml.js`, `export-multicam-fcpxml.js` | Write the multicam timelines |
| `src/engine/report.js` | The sync report |
| `src/engine/edits.js` | Clips taken out on the Timeline tab, lav-only timelines |
| `src/engine/projects.js` | Shoots saved inside the app, and their folders |
| `src/engine/projectfiles.js` | Project folders and the Premiere project made on export |

## Licence

MIT. ffmpeg is bundled as a separate program under its own licence.
