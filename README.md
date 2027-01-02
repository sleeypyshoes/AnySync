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
  folder. PiPrompter's original and cleaned sound get a track each, and the
  review video plays the cleaned one. A `shoot.json` beside them can give the shoot and its devices better names.
  If a Sony clip isn't there but its small preview copy (`C0001S03.MP4`) is, that is synced
  instead and the report says so. AnySync's own `SYNCS` and `Review videos` folders are never read as footage.
- **Finds one clock offset per device.** A few probe clips per device are matched
  by sound, searching first near where the clocks say, then within ten minutes,
  then across the whole day. A device is only locked when separate probes agree,
  or, when it has one short clip, when both halves of that clip agree.
- **One stray clip can't spoil a sync.** Devices that match each other but not the longest
  recording are synced as a group of their own, and the report says so. A recording that
  matches nothing is listed as unsynced. So is a clip left on a card from another day.
- **Searches harder before it gives up.** For a camera the probes can't place, such as
  glasses that were mostly used on their own, every clip is searched for by itself: all of
  its sound against every other recording, whatever its clock says. A match only counts when
  it stands out and both halves of the clip land on the same moment. The times and numbers in the file
  names say where to listen, and never decide by themselves.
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
Pro, each with Footage / Audio / Sequences folders and five sequences:

| Sequence | Contents |
| --- | --- |
| Tight | Audio-confirmed clips only, gaps closed wherever no camera was rolling |
| Full day | Real time with gaps, including estimated clips (flagged orange, with a marker; the ones to check by eye say so) |
| All clips | Every camera file in the order it was filmed, with the recorders underneath and a second between clips. Nothing is left out: clips not matched by sound sit where their clock says, and are marked |
| Slow Motion | Slow-motion clips end to end |
| Unsynced | Anything that could not be placed |

With two or more cameras you also get the cameras switched for you, take by take:

- **Everything in sync**: whole clips, every camera and sound on its own track.
- **Multicam**: one clip with an angle for each camera.
- **Auto cut**: the take made of that multicam. It changes camera in the pauses, or follows the live mix
  if you switched in [Multicam](https://github.com/sleeypyshoes/multicam) while filming. Nothing that was said is
  taken out, and any cut can be changed to another angle. It keeps off a camera whose slider is turning round.

For Premiere 2027 these come in a finished project: open it and they are there. Older Premieres get a
`multicam.xml` to import, Final Cut a `multicam.fcpxml`, and Resolve a `multicam for Resolve.fcpxml` with
`cuts for Resolve.xml` beside it, in case the first doesn't come in well. Only the Premiere 2027 project has been
tried in its editor.

Plus a sync report as `.csv` and `.txt`. The files are named after the shoot and saved
in a `SYNCS` folder beside the rushes, in the folder that holds all the cameras.

A shared shoot folder (one with a `shoot.json`) is filled in instead: timelines go in
its `XML` folder as `<shoot> synced`, and AnySync's own files in `Misc/AnySync`. The
sync is kept there too, as `sync.json` with relative paths, so scanning the folder on
another computer carries on from it without syncing again.

In Export, pick the editors you cut in (Premiere Pro, DaVinci Resolve, Final Cut Pro)
and press Export. Each brings its timeline and a project folder named after the shoot:
a Premiere Pro project (made from a blank Premiere 2026 or 2027 project, to match the newest Premiere on the computer; choose your own template
folder for older versions or other layouts; for Premiere 2027 the timelines are already in it, with the PiPrompter's edit of the shoot when there is one), a DaVinci Resolve folder and a Final Cut Pro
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

## Show me how

**Show me how** opens a second AnySync on a small made-up shoot (two cameras and a sound recorder with wrong clocks) and goes
through scanning, syncing, checking the clip it wasn't sure about, playing it and exporting. It is offered the first time, while there
are no shoots. That window has its own settings in the computer's temporary files, can't open your folders or deliver anything, and
clears up after itself. The steps and their words are in `src/renderer/show-me.js`, the shoot in `src/engine/practice-shoot.js`.

## Look

AnySync shares its colours, fonts and five looks (Midnight, Purple, Dark, Blue, Light) with
Multicam and the PiPrompter. Press **Look** under the name to choose one. The `gg-` files in
`src/renderer` are copied from the gorilla-gear-theme repo: change them there, never here,
and use the names in `style.css` instead of typing a colour. Green means OK, orange means
check this, and purple means chosen or under way. The GorillaGear name and wordmark are not
covered by the MIT licence: if you fork AnySync, replace them with your own.

## Your settings on your other machine

With [GORILLAGEAR Studio](https://github.com/sleeypyshoes/gorillagear-studio) on two linked machines, how you make proxies, export and deliver is the same on both, with nothing to press. The latest change counts. Folders, the project template, the graphics card, the subtitle engine and H.265 where it can't be played stay with each machine. `src/renderer/carried.js` has the list of what comes along.

## Shoots and clean-up

AnySync saves each shoot inside the app as you work, so there is nothing to save.
**Shoots**, the first page, lists them all: the arrow in front of one shows its details, its name
or **Open** goes to it, and the three dots or a right-click give its menu. **New folder** makes
a folder (one per shoot day, say); drag shoots onto them and drag folders into order.
Deleting a shoot never touches footage, proxies or exports. Escape goes back to the shoot
you were in, and closes any window. On the Timeline tab, select clips and press **Delete** to leave
them out of exports, deliveries and review videos; **Ctrl+Z** puts them back.

Inside GORILLAGEAR Studio, Shoots also has **Studio projects**: the same projects, parts and recordings as Studio's Projects page. The arrow opens a project, with a line for each recording and a tick when it is synced. *Open* or *Sync it* opens that recording as a shoot, and *Open the whole project* lays every part out in order on the Timeline tab, with a gap for a part that isn't recorded yet. That view is for looking and playing: a sync is changed in its own recording. *Export* there makes a finished Premiere project for Premiere 2027 (`src/engine/wholeproject.js`): each part is a timeline of its own, holding the takes that were kept, cut from its own multicam so any camera can still be chosen, and one more timeline has the parts in order. Beside it, always, is the joined timeline just as it is shown, as an `.xml` for Premiere Pro and DaVinci Resolve and an `.fcpxml` for Final Cut Pro, into the project's `Edit` folder: cameras and sounds that aren't used come along switched off, and each part has a marker (`src/engine/joined.js`). Your own footage needs nothing in Studio first, and AnySync asks Studio each time, so nothing there is changed (`src/renderer/studio-projects.js`).

### From another device

Sync opens in Studio on a phone, tablet or another computer too, and works on the footage of the machine Studio runs on. AnySync itself still answers only its own machine: Studio lets the device in by its own PIN and rules, passes on what the page asks and marks it. Such a page may use the shoots' folders, drives, cloud folders and the person's own folders, never hidden ones or the system's, and can't open anything on the machine's screen (`src/page/away.js`). AnySync has one shoot open at a time, so it is used on one screen at a time: a second one asks first, and the first is told.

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

## Subtitles

Tick "Subtitles" in Export (More options) and AnySync writes two `.srt` files beside the timelines, one that matches Tight and
one that matches Full day. Import the one for the timeline you cut with and put it at the very start, before you cut.

The words come from the presenter's script where the PiPrompter followed it. Any other sound is listened to with the
PiPrompter on this computer (0.23 or newer; 0.24 for the choice). Pick what listens beside the tick. All of them hear English only.

| Engine | Where | What you get |
|---|---|---|
| Quick | This computer | No full stops, and a good few words wrong |
| Accurate | This computer, after one 460 MB download. It needs about 1.5 GB of free memory | Few mistakes, with capitals and punctuation |
| Online | AssemblyAI, over the internet, with your own key set in the PiPrompter. **It uploads the sound and they charge for it** | Few mistakes, with capitals and punctuation |

It listens to the best sound at each moment: a recorder where one was running, or a camera, or the track you choose. What it
hears is kept in the shared Studio folder (`heard`), so no file is listened to twice unless you pick another engine, and
GORILLAGEAR Studio can use the same words on a cut timeline in Premiere.

Where people have a recording each, as in Studio's interviews and podcasts, it listens to all of them and says who is speaking
when that changes ("Say who is speaking" turns that off). The folders `Guest`, `Host` and `Sam mic` say whose a recording is.
Ums and uhs are always left out.

AnySync also leaves Studio a note of each subtitle file (`subtitles` in the same folder), so an AI you have connected to Studio
can read the words through and put them right. You can do the same by hand in Premiere or any text editor.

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

`--move "Wide=+3f"` moves a whole track three frames later and makes the timelines again;
`--move "C0001.MP4=-0.5"` moves one clip half a second earlier. Give it more than once to move
several. The move is kept with the shoot's sync, and moving it back the same amount undoes it.
Syncing afresh, or after adding footage, starts without it.

`--review 540`, `720` or `1080` also makes the review video, of the tight timeline or, with `--review-of full`, of the
whole day. `--keep` keeps the sync in a folder with no `shoot.json` too, in `SYNCS/AnySync`, so that the next run, a move or a
review video starts from it. With either, the last line also has `files`, `tracks` and `review`. `--stop-file <path>`
stops cleanly once there is a file there, as Windows has no polite stop to send.

In place of `--sync <folder>`:

- `--shoots` lists AnySync's own shoots, the ones on its Shoots page, and `--shoot <id>` works on one of them.
- `--new-shoot "Day 1" --folder <cameras> --folder <sound>` makes one of the footage in several folders. `--add-folder <path>`
  adds more to it later.

A shoot that is open in AnySync's window can be looked at, but not changed.

`--show` syncs nothing and ends with `shoot`: its tracks, each clip, and how each was synced. `--changes <file.json>` keeps a list
of changes to the tracks, for every sync from then on (`changeTracks` in `src/engine/arrange.js`): rename, merge, split, leave out,
put back, and the offset of a device whose clock was wrong. `--positions <timeline.xml>` keeps clips where a timeline that was
synced already has them, and `--positions none` forgets that. For a folder these are kept in `tracks.json`, beside the sync.

`--proxies 1080` (or `720`, `540`, `half`, `quarter`) makes proxies and nothing else. They wait while there is a file at
`--pause-file <path>`, and carry on from there.

`--auto-cut` also cuts the multicam timelines: it changes camera in the pauses, or as the live mix in
Multicam did. `--no-multicam` leaves those timelines out. An option it doesn't know is ignored.

A machine with no Premiere, like a Raspberry Pi, can't tell which one the project is for.
`--premiere-year 2027` says so, or `"editors": { "premiere": 2027 }` in the suite's shared
`settings.json`. Otherwise it makes a 2026 project, which newer versions offer to update.

`npm run dist:pi` packs this for a Raspberry Pi 4 or 5 with the 64-bit system. It uses
the Pi's own Node (18.15 or newer), ffmpeg and ffprobe. It is an early version: it has synced a short
shoot on a Pi 4B, but not yet a full day of footage.

## Window options

`--open <folder>` opens a shoot folder, `--fullscreen` and `--window` choose how. Starting
AnySync again brings the open window forward. F11, Alt+Enter or the button at the top right goes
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
| `src/engine/arrange.js`, `src/engine/savedshoots.js` | Tracks arranged, and AnySync's own shoots worked on, with no window |
| `src/engine/busy.js` | Wait while another studio app is recording |
| `src/engine/audio.js` | Turn audio into compact fingerprints (cached on disk) |
| `src/engine/correlate.js` | Find where one fingerprint fits inside another |
| `src/engine/sync.js` | Reference choice, probes, device offsets, fine-tune, refine |
| `src/engine/anchors.js` | Read a timeline the user already synced |
| `src/engine/timeline.js` | Build the five sequences |
| `src/engine/allclips.js`, `pieces.js` | The "All clips" sequence, and recordings with sound missing from their middle |
| `src/engine/export-xmeml.js`, `export-fcpxml.js` | Write the editor files |
| `src/engine/multicam.js`, `autocut.js`, `levels.js` | Multicam takes, and choosing the cuts from the pauses. `ANYSYNC_MULTICAM=0` switches them off |
| `src/engine/takenames.js` | What each take was called on the PiPrompter |
| `src/engine/takelogs.js` | Reads Multicam's take logs in the shoot folder: the cut follows the live mix, and keeps off a camera while its slider turns round |
| `src/engine/export-premiere-project.js` | Writes the multicam timelines as a finished Premiere 2027 project: one multicam per take with an angle per camera, and the cut made of it. Older Premieres get the XML below |
| `src/engine/export-multicam-xmeml.js`, `export-multicam-fcpxml.js` | Write the multicam timelines. For Premiere the cuts are multicam clips, written as PiPrompter does; more than four cameras lie in layers |
| `src/engine/report.js` | The sync report |
| `src/engine/edits.js` | Clips taken out on the Timeline tab, lav-only timelines |
| `src/engine/subtitles.js`, `heard.js`, `whosaid.js` | Subtitles for the timelines, what is said in a file, and by whom |
| `src/engine/projects.js` | Shoots saved inside the app, and their folders |
| `src/engine/cutdown.js` | Reads the PiPrompter's edit of a shoot, to put in the Premiere project |
| `src/engine/projectfiles.js` | Project folders and the Premiere project made on export |

## Licence

MIT. ffmpeg is bundled as a separate program under its own licence.
