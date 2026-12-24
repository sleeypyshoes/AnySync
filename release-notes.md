AnySync 0.13.0

- The Premiere, DaVinci Resolve and Final Cut Pro folders now go in the main shoot folder, beside SYNCS instead of inside it.
- Premiere 2027: the project AnySync makes should now open without asking to be updated. On a computer with Premiere 2026 it still makes a 2026 one.
- Fixed: a camera or recorder with only one short clip, under about two minutes, now syncs.
- Fixed: one long clip that doesn't belong to the shoot no longer stops everything else from syncing. Clips that match each other are synced together.
- Fixed: a PiPrompter recording and its cleaned-up copy now get a track each, instead of one cutting the other short.
- Sony cameras: if only the small preview copy of a clip is in the folder, AnySync syncs that and tells you the full clip is missing. Before, the clip was left out without a word.
- For Raspberry Pi: an early version with no window, for syncing a shoot with a command. It needs a Pi 4 or 5 with a 64-bit system. It has synced short shoots on a real Pi 4, but not yet a full day of footage. The file ends in -pi.tar.gz and the steps are in its READ ME.
- For other programs: --premiere-year sets which Premiere the project is for, on a machine that has no Premiere.
