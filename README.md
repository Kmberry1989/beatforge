# Sounding Out — Studio

A beat-making studio with melodic tracks and multiplayer jamming.
Merged from Beatforge (beat-making, mixer, piano roll, WASM plugins) and
Sounding Things Out (shared sessions, snap-to-key, auto-tune).

Visit the site and you'll automatically get the right version:
- **Desktop**: full studio — sequencer, piano roll, mixer, WASM plugins,
  USB MIDI/audio, sample import, Jam sessions
- **Mobile**: touch sketchpad with QR share to desktop

## Structure
- `/` — auto-redirects based on device
- `/desktop/` — Sounding Out v8 (desktop studio + `sounding-out.js` merge layer)
- `/mobile/` — mobile companion
- `/firebase-config.js` — paste your Firebase web config here to turn Jam live

## What's in the studio
- **Samples**: import your own audio files (picker or drag-drop) and assign
  them to a drum row or a synth track, with start trim, length and gain.
  No seeded sample packs — imported sounds are yours.
- **Jam**: shared Firebase sessions. Pattern, tempo, key and scale stay in
  sync; presence and chat are per session. Doors (open / recording) and
  join policies (open / vote / locked). Offline until a real Firebase
  config is pasted — sessions then stay local-only.
- **Snap-to-key**: key + scale lock for the piano roll (placed notes snap,
  out-of-scale rows dim), magic chords and progressions in the current key.
- **Quantize**: grid (1/16, 1/8, 1/4) for MIDI-recorded notes, plus a
  Quantize button for the current track. Tap tempo sets BPM from taps.
- **Auto-tune**: built-in plugin (modulated-delay pitch shifter) with a
  live correction loop that steers notes to the key, and Hard-tune for mic
  takes (offline render, with Undo). Master scope (wave / spectrogram) on
  the Mixer tab.
- **Shared links**: a mobile sketch sent to desktop (`#v7=` link) loads its
  pattern into the studio.

## Deploy
Push to GitHub main branch — workflow included (GitHub Pages).
