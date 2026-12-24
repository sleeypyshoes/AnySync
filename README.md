# AnySync

Free, open-source multicam sync for Premiere Pro, DaVinci Resolve and Final Cut Pro.

AnySync lines up footage and sound from any number of cameras and recorders, even
when the timecode is useless and the clocks are hours apart. It exports a project
your editor opens directly, with every device on its own track.

## What it does

- **Scan a folder** and get one track per camera and recorder, or drop files into
  the Cameras and Audio columns yourself. Merge, split, reorder and rename tracks
  before syncing.
- **Finds one clock offset per device.** A few probe clips per device are matched
  by sound, searching first near where the clocks say, then within ten minutes,
  then across the whole day. A device is only locked when separate probes agree.
- **Fine-tunes every clip by audio**, then re-checks short clips against the long
  recordings.
- **Uses what you already synced.** Import a Premiere, Resolve or Final Cut
  timeline and the clips you lined up stay exactly where you put them.
- **Slow motion** is set aside in its own sequence and never synced.
- **Shows its working.** The report lists the clock and timecode difference of
  every track, the difference between every pair of tracks, how each clip was
  placed, match scores, drift, and how long each stage took.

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

In Export, pick the editors you cut in (Premiere Pro, DaVinci Resolve, Final Cut Pro)
and press Export. Each brings its timeline and a project folder named after the shoot:
a Premiere Pro project (made from a blank Premiere 2025 project; choose your own template
folder for other versions or layouts), a DaVinci Resolve folder and a Final Cut Pro
folder. Timelines then go in an `XML` folder. Your choices are remembered.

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

Only clips confirmed by audio are used. Estimated clips are in the Full day timeline.

## Projects and clean-up

AnySync saves each project inside the app as you work, so there is nothing to save.
**Projects** lists every shoot: click one for its details, double-click to open it.
Make folders (one per shoot day, say), drag projects onto them and drag folders into
order. Deleting a project never touches footage, proxies or exports. Every window
closes with Escape or a click outside it. On the Timeline tab, select clips and press **Delete** to leave
them out of exports, deliveries and review videos; **Ctrl+Z** puts them back.

## Proxies

Tick "Make proxies automatically" (on by default) and AnySync makes H.264 or H.265 proxies in the background while you arrange tracks and sync. They keep each clip's name, frame rate, timecode and audio channels. Final Cut links them from the export; in Resolve use Link Proxy Media; in Premiere use Proxy > Attach Proxies.

- **Existing proxies are used, not remade.** Before encoding, AnySync looks for proxies it made earlier, Premiere's `Proxies/<name>_Proxy`, Resolve's `Proxy/<name>`, camera-made files (Sony `SUB/<name>S03`, GoPro `.LRV`, DJI `.LRF`) and any folder you point it at, and matches them by name, length and frame rate. A run that was stopped or crashed carries on with the clips still missing.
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
| `src/engine/projects.js` | Projects saved inside the app, and their folders |
| `src/engine/projectfiles.js` | Project folders and the Premiere project made on export |

## Licence

MIT. ffmpeg is bundled as a separate program under its own licence.
