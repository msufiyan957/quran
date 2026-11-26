# Codex 001 — Doubled first word on ayah transitions (mobile only)

## Symptom

On mobile, the first word of each ayah was sometimes audibly repeated right
after the card switched to it — a quick stutter/restart. Desktop never showed
this.

## Root cause

For the common case (per-ayah audio files, not the shared-whole-surah-file
reciter), `playAt` assigns a new `audio.src` for each ayah. Right after that
assignment, `audio.duration` becomes `NaN`, so `seekTo` fell into its
"duration not known yet" branch and registered a `loadedmetadata` listener to
set `audio.currentTime = 0` — even though a freshly-loaded clip already
starts at 0. That seek-to-0 was redundant by construction.

The timing of when that listener fires is what made it mobile-only:

- On a fast desktop connection, `loadedmetadata` fires before the decoder has
  produced any audible sound, so the redundant `currentTime = 0` is a
  harmless no-op.
- On a slower mobile connection, `loadedmetadata` fires a beat *after*
  playback has already started on the first word. The seek then interrupts
  the decoder mid-word, which restarts playback from 0 — heard as the first
  word doubling.

## Fix

`seekTo` now takes a `freshSrc` flag and skips seeking entirely when the
source was just assigned and the target offset is `0` — there's nothing to
correct, since a new clip already starts there. It still seeks normally for:

- the shared-whole-surah-file reciter, where a real non-zero offset into the
  file is required, and
- loop-replay, where seeking back to the ayah's start is a genuine backward
  seek, not a no-op.

See `src/context/PlayerContext.jsx` (`seekTo`, and its two call sites in
`playAt` and the reciter/translation-change effect).

## Status

- Committed: `5166d1d` — "Improve seekTo function to handle fresh audio
  sources and prevent audio restart issues"
- Deployed: confirmed live on assalamualaikum.org (bundle hash matches local
  build of this commit)
- Verified on a real phone: **not yet** — this is a reasoned fix for the
  mechanism described above, not one confirmed by reproducing and watching
  the stutter disappear on-device

## Related

This fix sits on top of two earlier fixes to the same playback path, from
the same investigation:

1. A race condition in `playAt` where a slow (stale) network response could
   land after a newer one and overwrite the newer ayah's audio/state — fixed
   with a `playRequestIdRef` sequencing guard.
2. Audible bleed-through of the previous ayah's audio during transitions —
   fixed by calling `audio.pause()` before swapping `src` or seeking.
