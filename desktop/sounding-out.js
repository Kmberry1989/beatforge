'use strict';
/* ============================================================================
   Sounding Out v8 — merge layer (Beatforge + Sounding Things Out)
   ----------------------------------------------------------------------------
   Everything in this file is layered ON TOP of the Beatforge v7 core in
   index.html. It adds:
     1. Sample import — user audio files as drum samples AND instrument
        sounds (picker + drag-drop, assign, trim, gain). No seeded packs.
     2. Jam — Sounding Things Out's Firebase shared session, adapted so two
        people can play the same pattern together (pattern / tempo / key /
        scale sync, presence, chat). Runs local-only until a real Firebase
        config is pasted into firebase-config.js.
     3. Snap-to-key / scale lock (Sounding Things Out nearestScale), magic
        chords + progressions, quantization for MIDI-recorded notes, tap
        tempo (from the Hum prototype), and auto-tune — Sounding Things
        Out's modulated-delay pitch shifter (live, as a built-in plugin)
        plus its offline hard-tune render for mic takes. There is no
        "auto-enhance" feature in any source project; these are the real
        equivalents that exist.
     4. Master scope (waveform / spectrogram) on the Mixer tab.
     5. Voice library — categorized synth voices per track (MIDI sounds).
   The host's globals (bpm, pattern, pianoPattern, tracks, customBuffers,
   playSound, playSynthNote, toggleNote, renderPiano, renderMixer,
   saveProjectDB, loadProjectDB, onMidi, loadBuiltIn, workletSources,
   BUILTIN_PLUGINS, initAudio, toast, dbPromise) are wrapped, never edited.
   ========================================================================== */

const SO = window.SO = {}; // debug / test handle
const soClamp = (v, a, b) => Math.min(b, Math.max(a, v));
const soUid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
const soEsc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const soLoadScript = src => new Promise((res, rej) => { const s = document.createElement('script'); s.src = src; s.onload = res; s.onerror = rej; document.head.appendChild(s); });

/* ================= Scales / snap-to-key (Sounding Things Out) ================= */
const SO_NOTES12 = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const SO_SCALES = {
  'Chromatic': [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11],
  'Major': [0, 2, 4, 5, 7, 9, 11],
  'Minor': [0, 2, 3, 5, 7, 8, 10],
  'Dorian': [0, 2, 3, 5, 7, 9, 10],
  'Pentatonic Major': [0, 2, 4, 7, 9],
  'Pentatonic Minor': [0, 3, 5, 7, 10],
  'Blues': [0, 3, 5, 6, 7, 10],
};
let soKeyRoot = 0;   // pitch class of the session key (0 = C)
let soSnap = true;   // snap placed / recorded notes to the scale

function soScaleIntervals() { const s = $('#scale'); return SO_SCALES[s ? s.value : 'Chromatic'] || SO_SCALES['Chromatic']; }
function soScalePcs() { return soScaleIntervals().map(iv => (soKeyRoot + iv) % 12); }
// Nearest scale note (MIDI) to m, in the current key/scale. Port of STO nearestScale.
function soNearestScaleMidi(m) {
  const sc = soScaleIntervals(); let best = m, bd = 1e9;
  for (let o = -2; o <= 2; o++) for (const iv of sc) {
    const cand = 60 + soKeyRoot + iv + o * 12, d = Math.abs(cand - m);
    if (d < bd) { bd = d; best = cand; }
  }
  return best;
}
// Nearest scale note index (0..23, MIDI 60+n) to a piano-roll note index.
function soNearestScaleNote(noteIdx) {
  if (soScaleIntervals().length === 12) return noteIdx;
  return soClamp(soNearestScaleMidi(60 + noteIdx) - 60, 0, NOTES - 1);
}
SO.nearestScale = soNearestScaleNote; SO.nearestScaleMidi = soNearestScaleMidi; SO.SCALES = SO_SCALES;

/* ================= 1. Sample import ================= */
const SO_DRUM_IDS = () => (typeof trackDefs !== 'undefined' ? trackDefs.map(t => t.id).filter(id => id !== 'audio_in') : []);
const SO_SYNTH_IDS = ['synth', 'synth_bass', 'synth_pad', 'synth_pluck', 'synth_lead'];
const SO_SYNTH_LABELS = { synth: 'Synth', synth_bass: 'S-Bass', synth_pad: 'S-Pad', synth_pluck: 'S-Pluck', synth_lead: 'S-Lead' };
let soSamples = [];      // {id,name,dur,kind:'drum'|'inst'|null,target,offset,length,gain,rootNote,buffer}
let soInstBuffers = {};  // trackId -> AudioBuffer (instrument sounds)
let soSeq = 0;
SO.samples = () => soSamples; SO.instBuffers = () => soInstBuffers;

function soSampleMetaForTarget(target, kind) { return soSamples.find(s => s.target === target && s.kind === kind); }

function soBuildSamplePanel() {
  const seq = $('#sequencer'); if (!seq || $('#soSamples')) return;
  const panel = document.createElement('div');
  panel.id = 'soSamples';
  panel.className = 'mb-4 p-3 rounded-2xl bg-zinc-950/70 border border-zinc-900';
  panel.innerHTML =
    '<div class="flex items-center gap-2 flex-wrap">' +
      '<h3 class="font-semibold text-sm">Samples</h3>' +
      '<button id="soImportBtn" class="h-7 px-2.5 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-xs">Import audio</button>' +
      '<button id="soRecordBtn" class="h-7 px-2.5 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-xs flex items-center gap-1.5"><span class="w-2 h-2 rounded-full bg-red-500"></span><span id="soRecordLabel">Record sample</span></button>' +
      '<input id="soFileInput" type="file" accept="audio/*,.wav,.mp3,.ogg,.m4a,.webm,.flac" multiple class="hidden">' +
      '<span class="text-[11px] text-zinc-500">Drop audio files here, or on a drum row. Assign to a drum row or a synth track.</span>' +
    '</div>' +
    '<div id="soSampleList" class="mt-2 space-y-2"></div>';
  seq.parentNode.insertBefore(panel, seq);
  $('#soImportBtn').onclick = () => $('#soFileInput').click();
  $('#soRecordBtn').onclick = soToggleRecordSample;
  $('#soFileInput').onchange = e => { soImportFiles(e.target.files); e.target.value = ''; };
  panel.addEventListener('dragover', e => { e.preventDefault(); panel.classList.add('border-emerald-500/50'); });
  panel.addEventListener('dragleave', () => panel.classList.remove('border-emerald-500/50'));
  panel.addEventListener('drop', e => { e.preventDefault(); panel.classList.remove('border-emerald-500/50'); soImportFiles(e.dataTransfer.files); });
}

async function soImportFiles(fileList) {
  const files = [...(fileList || [])];
  if (!files.length) return;
  await initAudio();
  let added = 0;
  for (const file of files) {
    const okType = file.type.startsWith('audio/') || /\.(wav|mp3|ogg|m4a|webm|flac)$/i.test(file.name);
    if (!okType) { toast('Not audio: ' + file.name); continue; }
    try {
      const ab = await file.arrayBuffer();
      const buf = await audioCtx.decodeAudioData(ab);
      const s = {
        id: 'so' + (++soSeq), name: file.name, dur: buf.duration,
        kind: null, target: null, offset: 0, length: buf.duration,
        gain: 1, rootNote: 0, buffer: buf,
      };
      // Default: first drum row with no custom sample and no sample assigned.
      const free = SO_DRUM_IDS().find(id => !customBuffers[id] && !soSamples.some(x => x.target === id));
      if (free) soSetSampleTarget(s, free);
      soSamples.push(s); added++;
    } catch (e) { toast('Could not decode: ' + file.name); }
  }
  if (added) { renderSampleList(); toast('Imported ' + added + ' file' + (added > 1 ? 's' : '')); }
}

/* Create your own sample: mic capture lands in the same list as an import,
   assignable to any drum row and persisted by the same autosave path. */
let soSampleRecorder = null;
async function soToggleRecordSample() {
  const btn = $('#soRecordBtn'), label = $('#soRecordLabel');
  if (soSampleRecorder && soSampleRecorder.state !== 'inactive') { soSampleRecorder.stop(); return; }
  await initAudio();
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch (e) {
    toast('Microphone access denied or unavailable.');
    return;
  }
  const chunks = [];
  soSampleRecorder = new MediaRecorder(stream);
  soSampleRecorder.ondataavailable = e => { if (e.data.size) chunks.push(e.data); };
  soSampleRecorder.onstop = async () => {
    stream.getTracks().forEach(t => t.stop());
    soSampleRecorder = null;
    if (label) label.textContent = 'Record sample';
    if (btn) btn.classList.remove('border-red-500/60', 'text-red-300');
    try {
      const blob = new Blob(chunks, { type: chunks[0] ? chunks[0].type : 'audio/webm' });
      const buf = await audioCtx.decodeAudioData(await blob.arrayBuffer());
      const n = soSamples.filter(s => /^Recorded sample \d+$/.test(s.name)).length + 1;
      const s = {
        id: 'so' + (++soSeq), name: 'Recorded sample ' + n, dur: buf.duration,
        kind: null, target: null, offset: 0, length: buf.duration,
        gain: 1, rootNote: 0, buffer: buf,
      };
      const free = SO_DRUM_IDS().find(id => !customBuffers[id] && !soSamples.some(x => x.target === id));
      if (free) soSetSampleTarget(s, free);
      soSamples.push(s);
      renderSampleList();
      toast('Sample recorded');
    } catch (e) { toast('Could not decode recording'); }
  };
  soSampleRecorder.start();
  if (label) label.textContent = 'Stop';
  if (btn) btn.classList.add('border-red-500/60', 'text-red-300');
}

function soSetSampleTarget(s, target) {
  // Clear any other sample holding this target.
  soSamples.forEach(x => { if (x !== s && x.target === target) { x.target = null; x.kind = null; } });
  if (s.target && s.kind === 'drum' && customBuffers[s.target] === s.buffer) delete customBuffers[s.target];
  if (s.target && s.kind === 'inst' && soInstBuffers[s.target] === s.buffer) delete soInstBuffers[s.target];
  s.target = target || null;
  if (!target) { s.kind = null; return; }
  if (SO_SYNTH_IDS.includes(target)) { s.kind = 'inst'; soInstBuffers[target] = s.buffer; }
  else { s.kind = 'drum'; customBuffers[target] = s.buffer; }
}

function renderSampleList() {
  const list = $('#soSampleList'); if (!list) return;
  list.innerHTML = '';
  if (!soSamples.length) { list.innerHTML = '<div class="text-[11px] text-zinc-600">No imported samples yet.</div>'; return; }
  const drumOpts = SO_DRUM_IDS().map(id => {
    const def = trackDefs.find(t => t.id === id);
    return '<option value="' + id + '">' + soEsc((def && def.name) || id) + '</option>';
  }).join('');
  const synthOpts = SO_SYNTH_IDS.map(id => '<option value="' + id + '">' + SO_SYNTH_LABELS[id] + '</option>').join('');
  soSamples.forEach(s => {
    const chip = document.createElement('div');
    chip.className = 'flex items-center gap-2 flex-wrap text-xs bg-zinc-900/60 border border-zinc-800 rounded-lg px-2 py-1.5';
    chip.innerHTML =
      '<span class="font-medium max-w-[150px] truncate" title="' + soEsc(s.name) + '">' + soEsc(s.name) + '</span>' +
      '<span class="text-zinc-500">' + s.dur.toFixed(2) + 's</span>' +
      '<select class="so-assign h-6 px-1 rounded bg-zinc-950 border border-zinc-800 text-[11px]">' +
        '<option value="">—</option><optgroup label="Drums">' + drumOpts + '</optgroup>' +
        '<optgroup label="Instruments">' + synthOpts + '</optgroup></select>' +
      '<label class="flex items-center gap-1 text-zinc-400">Start <input type="range" class="so-range so-start" min="0" max="' + Math.max(0, s.dur - 0.05).toFixed(2) + '" step="0.01" value="' + s.offset.toFixed(2) + '"> <span class="so-start-v text-zinc-300 w-9">' + s.offset.toFixed(2) + 's</span></label>' +
      '<label class="flex items-center gap-1 text-zinc-400">Len <input type="range" class="so-range so-len" min="0.05" max="' + Math.max(0.05, s.dur - s.offset).toFixed(2) + '" step="0.01" value="' + Math.min(s.length, s.dur - s.offset).toFixed(2) + '"> <span class="so-len-v text-zinc-300 w-9">' + Math.min(s.length, s.dur - s.offset).toFixed(2) + 's</span></label>' +
      '<label class="flex items-center gap-1 text-zinc-400">Gain <input type="range" class="so-range so-gain" min="0" max="1.5" step="0.01" value="' + s.gain + '"></label>' +
      '<button class="so-play h-6 px-2 rounded bg-zinc-800 hover:bg-zinc-700 border border-zinc-700">Play</button>' +
      '<button class="so-edit h-6 px-2 rounded bg-zinc-800 hover:bg-zinc-700 border border-zinc-700">Edit</button>' +
      '<button class="so-remove h-6 px-2 rounded bg-zinc-800 hover:bg-zinc-700 border border-zinc-700 text-zinc-400">Remove</button>';
    const assign = chip.querySelector('.so-assign');
    assign.value = s.target || '';
    assign.onchange = () => { soSetSampleTarget(s, assign.value || null); renderSampleList(); };
    const start = chip.querySelector('.so-start'), lenEl = chip.querySelector('.so-len');
    start.oninput = () => {
      s.offset = +start.value; chip.querySelector('.so-start-v').textContent = s.offset.toFixed(2) + 's';
      lenEl.max = Math.max(0.05, s.dur - s.offset).toFixed(2);
      if (s.length > s.dur - s.offset) { s.length = s.dur - s.offset; lenEl.value = s.length.toFixed(2); chip.querySelector('.so-len-v').textContent = s.length.toFixed(2) + 's'; }
    };
    lenEl.oninput = () => { s.length = +lenEl.value; chip.querySelector('.so-len-v').textContent = s.length.toFixed(2) + 's'; };
    chip.querySelector('.so-gain').oninput = e => { s.gain = +e.target.value; };
    chip.querySelector('.so-play').onclick = async () => {
      await initAudio();
      const src = audioCtx.createBufferSource(); src.buffer = s.buffer;
      const g = audioCtx.createGain(); g.gain.value = s.gain;
      src.connect(g).connect(masterGain);
      src.start(0, Math.min(s.offset, s.dur - 0.01), Math.max(0.02, Math.min(s.length, s.dur - s.offset)));
    };
    chip.querySelector('.so-edit').onclick = () => soSampleEditorOpen(s);
    chip.querySelector('.so-remove').onclick = () => {
      soSetSampleTarget(s, null);
      soSamples = soSamples.filter(x => x !== s);
      renderSampleList();
    };
    list.appendChild(chip);
  });
}

/* Drum playback with trim/gain — wraps the host's playSound. */
const _soPlaySound = playSound;
playSound = function (tIdx, time, v, vel) {
  if (!audioCtx || vel <= 0.01) return;
  const id = trackDefs[tIdx].id;
  const meta = soSampleMetaForTarget(id, 'drum');
  const buf = customBuffers[id];
  if (meta && buf) {
    soSampleDefaults(meta);
    const src = audioCtx.createBufferSource(); src.buffer = soSampleBuffer(meta);
    src.playbackRate.value = Math.pow(2, (meta.pitchSemi || 0) / 12);
    src.loop = !!meta.loop;
    const g = audioCtx.createGain();
    const off = Math.min(meta.offset, buf.duration - 0.01);
    const len = Math.max(0.02, Math.min(meta.length, buf.duration - off));
    if (meta.loop) { src.loopStart = off; src.loopEnd = off + len; }
    soSampleEnv(g, time, len / src.playbackRate.value, vel * (meta.gain ?? 1), meta);
    src.connect(g).connect(tracks[id].input);
    src.start(time, off, len);
    return;
  }
  _soPlaySound(tIdx, time, v, vel);
};

/* ================= Voice library — branched-out MIDI sounds =================
   Every synth track can play any voice in this library. The five Classic
   voices are the original host sounds: when a track is set to its Classic
   default, playback goes through the host's own playSynthNote untouched, so
   saved projects sound exactly as before. All other voices render here —
   Web Audio synthesis only, no samples, no downloads.
   Voice params: oscs [type, ratio, detuneCents, gain] ('pulse25'/'pulse12'
   are duty-cycle waves), gain peak, atk/dec/sus/rel amp envelope, fixed =
   one-shot decay seconds (0 = hold for note length), fType/fMult/fHz/fQ
   filter, fEnv/fDec filter sweep, vib [rate, cents, delay], trem [rate,
   depth], fm [ratio, index, decay], noise level, drive amount,
   pitch [startMultiplier, decay] pitch envelope. */
const SO_VOICE_CATS = ['Classic', 'Keys', 'Bass', 'Leads', 'Pads', 'Plucks', 'Bells', 'Orchestra', 'Chiptune', 'Weird'];
const SO_VOICES = [
  // Classic — the original five (host-rendered when a track's default)
  { id: 'classic_synth', name: 'Synth 1', cat: 'Classic' },
  { id: 'classic_bass', name: 'S-Bass', cat: 'Classic' },
  { id: 'classic_pad', name: 'S-Pad', cat: 'Classic' },
  { id: 'classic_pluck', name: 'S-Pluck', cat: 'Classic' },
  { id: 'classic_lead', name: 'S-Lead', cat: 'Classic' },
  // Keys
  { id: 'soft_keys', name: 'Soft Keys', cat: 'Keys', oscs: [['sine',1,0,1],['triangle',1,0,0.45],['sine',2,0,0.18]], gain: 0.3, atk: 0.009, dec: 0.55, sus: 0.32, rel: 0.45, fType: 'lowpass', fMult: 3.2, fQ: 0.4 },
  { id: 'velvet_piano', name: 'Velvet Piano', cat: 'Keys', oscs: [['triangle',1,0,1],['sine',2,0,0.35],['sine',3,0,0.12]], gain: 0.34, atk: 0.004, dec: 0.5, sus: 0.35, rel: 0.35, fType: 'lowpass', fMult: 6, fQ: 0.4 },
  { id: 'bright_piano', name: 'Bright Piano', cat: 'Keys', oscs: [['sawtooth',1,0,0.7],['square',1,4,0.3],['sine',2,0,0.4]], gain: 0.26, atk: 0.003, dec: 0.35, sus: 0.3, rel: 0.3, fType: 'lowpass', fMult: 4, fEnv: 3, fDec: 0.25, fQ: 0.7 },
  { id: 'rhodes_glow', name: 'Rhodes Glow', cat: 'Keys', oscs: [['sine',1,0,1],['sine',2,0,0.25]], gain: 0.36, atk: 0.005, dec: 0.8, sus: 0.45, rel: 0.5, fm: [14, 1.6, 0.18], trem: [4.5, 0.18] },
  { id: 'wurli_warm', name: 'Wurli Warm', cat: 'Keys', oscs: [['sine',1,0,1],['triangle',1,6,0.5]], gain: 0.34, atk: 0.006, dec: 0.45, sus: 0.5, rel: 0.35, fm: [7, 0.9, 0.3], drive: 1.6 },
  { id: 'honky_keys', name: 'Honky Keys', cat: 'Keys', oscs: [['square',1,-9,0.5],['square',1,9,0.5],['sine',2,0,0.3]], gain: 0.22, atk: 0.004, dec: 0.3, sus: 0.4, rel: 0.25, fType: 'lowpass', fMult: 5, fQ: 0.5 },
  { id: 'toy_piano', name: 'Toy Piano', cat: 'Keys', oscs: [['sine',1,0,1],['sine',4,0,0.4],['sine',6.2,0,0.15]], gain: 0.32, atk: 0.002, fixed: 0.9, noise: 0.05 },
  { id: 'grand_hall', name: 'Grand Hall', cat: 'Keys', oscs: [['triangle',1,0,1],['sawtooth',1,3,0.25],['sine',2,0,0.45],['sine',0.5,0,0.3]], gain: 0.3, atk: 0.004, dec: 0.9, sus: 0.3, rel: 0.8, fType: 'lowpass', fMult: 5, fEnv: 2, fDec: 0.4, fQ: 0.4 },
  // Bass
  { id: 'sub_sine', name: 'Sub Sine', cat: 'Bass', oscs: [['sine',0.5,0,1],['sine',1,0,0.35]], gain: 0.42, atk: 0.008, dec: 0.15, sus: 0.85, rel: 0.18 },
  { id: 'reese_growl', name: 'Reese Growl', cat: 'Bass', oscs: [['sawtooth',0.5,-14,0.6],['sawtooth',0.5,14,0.6],['sine',0.5,0,0.5]], gain: 0.3, atk: 0.01, dec: 0.2, sus: 0.8, rel: 0.2, fType: 'lowpass', fMult: 3, fQ: 2 },
  { id: 'acid_bass', name: 'Acid Bass', cat: 'Bass', oscs: [['sawtooth',0.5,0,1]], gain: 0.34, atk: 0.004, dec: 0.18, sus: 0.45, rel: 0.12, fType: 'lowpass', fMult: 2, fEnv: 9, fDec: 0.16, fQ: 11 },
  { id: 'funk_bass', name: 'Funk Bass', cat: 'Bass', oscs: [['square',0.5,0,0.8],['sine',0.5,0,0.6]], gain: 0.36, atk: 0.004, dec: 0.14, sus: 0.5, rel: 0.1, fType: 'lowpass', fMult: 3, fEnv: 5, fDec: 0.1, fQ: 4 },
  { id: 'dub_bass', name: 'Dub Bass', cat: 'Bass', oscs: [['sine',0.5,0,1],['triangle',0.5,0,0.4]], gain: 0.44, atk: 0.02, dec: 0.3, sus: 0.9, rel: 0.45, fType: 'lowpass', fHz: 320, fQ: 0.6 },
  { id: 'pick_bass', name: 'Pick Bass', cat: 'Bass', oscs: [['triangle',0.5,0,0.9],['sawtooth',0.5,0,0.45]], gain: 0.36, atk: 0.003, dec: 0.22, sus: 0.35, rel: 0.14, fType: 'lowpass', fMult: 6, fEnv: 2.5, fDec: 0.08, fQ: 0.8, noise: 0.04 },
  { id: 'bass_808', name: '808 Bass', cat: 'Bass', oscs: [['sine',0.5,0,1]], gain: 0.48, atk: 0.003, fixed: 1.4, pitch: [2.2, 0.09], drive: 1.3 },
  { id: 'growl_bass', name: 'Growl Bass', cat: 'Bass', oscs: [['sawtooth',0.5,0,1]], gain: 0.22, atk: 0.006, dec: 0.25, sus: 0.7, rel: 0.18, fm: [0.5, 2.4, 0.5], fType: 'lowpass', fMult: 4, fQ: 3, drive: 2.2 },
  // Leads
  { id: 'laser_lead', name: 'Laser Lead', cat: 'Leads', oscs: [['sawtooth',1,0,1]], gain: 0.24, atk: 0.004, dec: 0.12, sus: 0.65, rel: 0.16, pitch: [1.6, 0.07], fType: 'lowpass', fMult: 7, fQ: 1.5 },
  { id: 'square_lead', name: 'Square Lead', cat: 'Leads', oscs: [['square',1,0,1]], gain: 0.2, atk: 0.006, dec: 0.1, sus: 0.75, rel: 0.14, fType: 'lowpass', fMult: 6, fQ: 0.7, vib: [5.5, 18, 0.12] },
  { id: 'silk_lead', name: 'Silk Lead', cat: 'Leads', oscs: [['sine',1,0,1],['sine',2,0,0.3]], gain: 0.32, atk: 0.03, dec: 0.2, sus: 0.8, rel: 0.3, vib: [5, 26, 0.15] },
  { id: 'power_lead', name: 'Power Lead', cat: 'Leads', oscs: [['sawtooth',1,-11,0.55],['sawtooth',1,11,0.55],['square',0.5,0,0.35]], gain: 0.26, atk: 0.008, dec: 0.15, sus: 0.8, rel: 0.22, fType: 'lowpass', fMult: 8, fQ: 0.8, vib: [5.2, 14, 0.2] },
  { id: 'hollow_lead', name: 'Hollow Lead', cat: 'Leads', oscs: [['square',1,0,0.8],['sine',1,0,0.5]], gain: 0.32, atk: 0.01, dec: 0.18, sus: 0.7, rel: 0.25, fType: 'bandpass', fMult: 2.2, fQ: 1.1 },
  { id: 'vocal_lead', name: 'Vocal Lead', cat: 'Leads', oscs: [['sawtooth',1,0,1]], gain: 0.4, atk: 0.05, dec: 0.3, sus: 0.75, rel: 0.3, fType: 'bandpass', fHz: 750, fEnv: 1.9, fDec: 0.45, fQ: 2.4, vib: [5.4, 30, 0.18] },
  { id: 'screamer', name: 'Screamer', cat: 'Leads', oscs: [['sawtooth',1,0,0.8],['square',1,7,0.5]], gain: 0.17, atk: 0.006, dec: 0.14, sus: 0.8, rel: 0.2, drive: 3.2, fType: 'lowpass', fMult: 9, fQ: 1, vib: [6, 22, 0.1] },
  { id: 'flute_lead', name: 'Flute Lead', cat: 'Leads', oscs: [['sine',1,0,1],['sine',2,0,0.12]], gain: 0.34, atk: 0.06, dec: 0.2, sus: 0.85, rel: 0.28, noise: 0.035, vib: [4.8, 20, 0.2] },
  // Pads
  { id: 'warm_pad', name: 'Warm Pad', cat: 'Pads', oscs: [['sawtooth',1,-8,0.45],['sawtooth',1,8,0.45],['sine',0.5,0,0.4]], gain: 0.26, atk: 0.45, dec: 0.6, sus: 0.8, rel: 0.9, fType: 'lowpass', fMult: 3.2, fQ: 0.5 },
  { id: 'glass_pad', name: 'Glass Pad', cat: 'Pads', oscs: [['sine',1,0,0.8],['sine',2,5,0.4],['sine',3,0,0.18]], gain: 0.28, atk: 0.35, dec: 0.8, sus: 0.65, rel: 1.1, fm: [3.01, 0.7, 1.2] },
  { id: 'choir_pad', name: 'Choir Pad', cat: 'Pads', oscs: [['sawtooth',1,-6,0.5],['sawtooth',1,6,0.5]], gain: 0.24, atk: 0.55, dec: 0.7, sus: 0.8, rel: 1.0, fType: 'bandpass', fHz: 900, fQ: 0.9, vib: [4.6, 12, 0.4] },
  { id: 'dark_pad', name: 'Dark Pad', cat: 'Pads', oscs: [['sawtooth',0.5,0,0.6],['triangle',1,-5,0.5],['triangle',1,5,0.5]], gain: 0.28, atk: 0.6, dec: 0.8, sus: 0.85, rel: 1.2, fType: 'lowpass', fHz: 650, fQ: 0.7 },
  { id: 'shimmer_pad', name: 'Shimmer Pad', cat: 'Pads', oscs: [['sine',1,0,0.6],['sine',2,9,0.45],['sine',4,-7,0.2]], gain: 0.26, atk: 0.5, dec: 0.9, sus: 0.7, rel: 1.4, trem: [0.4, 0.3] },
  { id: 'nebula_pad', name: 'Nebula Pad', cat: 'Pads', oscs: [['sawtooth',1,-16,0.4],['sawtooth',1,16,0.4],['square',0.5,0,0.3]], gain: 0.24, atk: 0.8, dec: 1.0, sus: 0.75, rel: 1.5, fType: 'lowpass', fMult: 2.6, fQ: 1.4, trem: [0.25, 0.35] },
  { id: 'string_pad', name: 'String Pad', cat: 'Pads', oscs: [['sawtooth',1,-7,0.5],['sawtooth',1,7,0.5],['sawtooth',2,0,0.18]], gain: 0.24, atk: 0.35, dec: 0.5, sus: 0.85, rel: 0.8, fType: 'lowpass', fMult: 4.5, fQ: 0.4, vib: [5, 10, 0.5] },
  // Plucks
  { id: 'nylon_pluck', name: 'Nylon Pluck', cat: 'Plucks', oscs: [['triangle',1,0,1],['sine',2,0,0.3]], gain: 0.36, atk: 0.003, fixed: 0.55, fType: 'lowpass', fMult: 5, fQ: 0.5 },
  { id: 'harp_pluck', name: 'Harp Pluck', cat: 'Plucks', oscs: [['sine',1,0,0.9],['triangle',1,0,0.5],['sine',3,0,0.15]], gain: 0.32, atk: 0.002, fixed: 1.5, fType: 'lowpass', fMult: 7, fQ: 0.4 },
  { id: 'kalimba', name: 'Kalimba', cat: 'Plucks', oscs: [['sine',1,0,1],['sine',3.9,0,0.28],['sine',5.4,0,0.1]], gain: 0.36, atk: 0.002, fixed: 0.8, noise: 0.03 },
  { id: 'bright_pluck', name: 'Bright Pluck', cat: 'Plucks', oscs: [['sawtooth',1,0,0.8],['square',1,0,0.35]], gain: 0.26, atk: 0.002, fixed: 0.4, fType: 'lowpass', fMult: 3, fEnv: 6, fDec: 0.12, fQ: 2 },
  { id: 'muted_pluck', name: 'Muted Pluck', cat: 'Plucks', oscs: [['square',1,0,0.8],['sine',0.5,0,0.5]], gain: 0.28, atk: 0.002, fixed: 0.18, fType: 'lowpass', fMult: 4, fQ: 1 },
  { id: 'crystal_pluck', name: 'Crystal Pluck', cat: 'Plucks', oscs: [['sine',1,0,0.9],['sine',2,0,0.35]], gain: 0.3, atk: 0.002, fixed: 1.1, fm: [2.99, 1.1, 0.35] },
  { id: 'sitar_buzz', name: 'Sitar Buzz', cat: 'Plucks', oscs: [['sawtooth',1,0,0.7],['sawtooth',1,5,0.5],['sine',0.5,0,0.4]], gain: 0.26, atk: 0.003, fixed: 1.3, fType: 'bandpass', fMult: 3, fQ: 1.6, drive: 1.8 },
  // Bells
  { id: 'fm_bell', name: 'FM Bell', cat: 'Bells', oscs: [['sine',1,0,1]], gain: 0.34, atk: 0.002, fixed: 2.2, fm: [3.52, 3.2, 0.7] },
  { id: 'music_box', name: 'Music Box', cat: 'Bells', oscs: [['sine',2,0,0.9],['sine',6.1,0,0.25]], gain: 0.3, atk: 0.002, fixed: 1.6, noise: 0.02 },
  { id: 'tubular', name: 'Tubular', cat: 'Bells', oscs: [['sine',1,0,1],['sine',2.76,0,0.4],['sine',5.4,0,0.18],['sine',8.9,0,0.07]], gain: 0.34, atk: 0.002, fixed: 2.8 },
  { id: 'glocken', name: 'Glocken', cat: 'Bells', oscs: [['sine',2,0,1],['sine',5.9,0,0.3],['sine',8.2,0,0.12]], gain: 0.28, atk: 0.001, fixed: 1.2 },
  { id: 'sine_bell', name: 'Sine Bell', cat: 'Bells', oscs: [['sine',1,0,1],['sine',2,3,0.3]], gain: 0.36, atk: 0.003, fixed: 1.9, trem: [3.2, 0.22] },
  { id: 'church_bell', name: 'Church Bell', cat: 'Bells', oscs: [['sine',0.5,0,0.9],['sine',1,0,0.7],['sine',1.19,0,0.4],['sine',1.5,0,0.3],['sine',2.74,0,0.2]], gain: 0.38, atk: 0.002, fixed: 3.2 },
  // Orchestra
  { id: 'strings', name: 'Strings', cat: 'Orchestra', oscs: [['sawtooth',1,-6,0.55],['sawtooth',1,6,0.55]], gain: 0.24, atk: 0.14, dec: 0.3, sus: 0.85, rel: 0.45, fType: 'lowpass', fMult: 5, fQ: 0.4, vib: [5.1, 16, 0.25] },
  { id: 'pizzicato', name: 'Pizzicato', cat: 'Orchestra', oscs: [['triangle',1,0,1],['sine',2,0,0.25]], gain: 0.38, atk: 0.003, fixed: 0.32, fType: 'lowpass', fMult: 6, fQ: 0.6 },
  { id: 'brass', name: 'Brass', cat: 'Orchestra', oscs: [['sawtooth',1,0,0.85],['square',1,4,0.3]], gain: 0.26, atk: 0.07, dec: 0.2, sus: 0.8, rel: 0.25, fType: 'lowpass', fMult: 2.2, fEnv: 3.2, fDec: 0.18, fQ: 0.9 },
  { id: 'soft_horn', name: 'Soft Horn', cat: 'Orchestra', oscs: [['sawtooth',1,0,0.7],['sine',1,0,0.5]], gain: 0.28, atk: 0.11, dec: 0.3, sus: 0.8, rel: 0.4, fType: 'lowpass', fMult: 2.6, fQ: 0.5, vib: [4.7, 12, 0.3] },
  { id: 'organ', name: 'Organ', cat: 'Orchestra', oscs: [['sine',1,0,0.8],['sine',2,0,0.55],['sine',3,0,0.3],['sine',4,0,0.18],['sine',0.5,0,0.5]], gain: 0.3, atk: 0.012, dec: 0.08, sus: 0.92, rel: 0.12 },
  { id: 'reed_organ', name: 'Reed Organ', cat: 'Orchestra', oscs: [['square',1,0,0.55],['square',2,3,0.25],['sine',0.5,0,0.5]], gain: 0.24, atk: 0.05, dec: 0.15, sus: 0.88, rel: 0.2, fType: 'lowpass', fMult: 5, fQ: 0.6, trem: [5.8, 0.12] },
  { id: 'choir_ah', name: 'Choir Ah', cat: 'Orchestra', oscs: [['sawtooth',1,-5,0.5],['sawtooth',1,5,0.5],['sine',0.5,0,0.35]], gain: 0.42, atk: 0.22, dec: 0.4, sus: 0.82, rel: 0.6, fType: 'bandpass', fHz: 730, fQ: 1.3, vib: [4.9, 14, 0.35] },
  // Chiptune
  { id: 'pulse_25', name: 'Pulse 25', cat: 'Chiptune', oscs: [['pulse25',1,0,1]], gain: 0.22, atk: 0.003, dec: 0.08, sus: 0.8, rel: 0.08 },
  { id: 'pulse_12', name: 'Pulse 12', cat: 'Chiptune', oscs: [['pulse12',1,0,1]], gain: 0.22, atk: 0.003, dec: 0.08, sus: 0.8, rel: 0.08 },
  { id: 'chip_bass', name: 'Chip Bass', cat: 'Chiptune', oscs: [['triangle',0.5,0,1],['pulse25',0.5,0,0.4]], gain: 0.36, atk: 0.003, dec: 0.1, sus: 0.75, rel: 0.09 },
  { id: 'arp_square', name: 'Arp Square', cat: 'Chiptune', oscs: [['square',1,0,0.9],['square',2,0,0.3]], gain: 0.2, atk: 0.002, fixed: 0.22 },
  { id: 'chip_lead', name: 'Chip Lead', cat: 'Chiptune', oscs: [['pulse25',1,0,0.9],['sine',1,0,0.35]], gain: 0.24, atk: 0.004, dec: 0.1, sus: 0.78, rel: 0.1, vib: [6.5, 24, 0.08] },
  { id: 'bit_lead', name: 'Bit Lead', cat: 'Chiptune', oscs: [['square',1,0,1]], gain: 0.13, atk: 0.003, dec: 0.09, sus: 0.8, rel: 0.09, drive: 4.5, fType: 'lowpass', fMult: 10, fQ: 0.5 },
  // Weird
  { id: 'theremin', name: 'Theremin', cat: 'Weird', oscs: [['sine',1,0,1]], gain: 0.34, atk: 0.09, dec: 0.25, sus: 0.9, rel: 0.35, vib: [5.6, 38, 0.1] },
  { id: 'wobble', name: 'Wobble', cat: 'Weird', oscs: [['sawtooth',0.5,0,0.9],['square',0.5,0,0.4]], gain: 0.3, atk: 0.008, dec: 0.2, sus: 0.85, rel: 0.2, fType: 'lowpass', fMult: 2, fQ: 8, fLfo: [3.5, 5] },
  { id: 'fm_growl', name: 'FM Growl', cat: 'Weird', oscs: [['sine',1,0,1]], gain: 0.32, atk: 0.006, dec: 0.3, sus: 0.7, rel: 0.25, fm: [1.41, 4.5, 0.9], drive: 1.7 },
  { id: 'metal_hit', name: 'Metal Hit', cat: 'Weird', oscs: [['square',1,0,0.5],['square',1.47,0,0.4],['square',2.09,0,0.3],['sine',0.5,0,0.6]], gain: 0.42, atk: 0.001, fixed: 0.7, fType: 'highpass', fHz: 900, fQ: 0.7, noise: 0.12 },
  { id: 'reverse_pad', name: 'Reverse Pad', cat: 'Weird', oscs: [['sawtooth',1,-9,0.45],['sawtooth',1,9,0.45],['sine',2,0,0.3]], gain: 0.26, atk: 1.1, dec: 0.4, sus: 0.7, rel: 0.25, fType: 'lowpass', fMult: 2.4, fEnv: 3.5, fDec: 1.1, fQ: 1 },
  { id: 'space_whistle', name: 'Space Whistle', cat: 'Weird', oscs: [['sine',2,0,1]], gain: 0.26, atk: 0.04, dec: 0.2, sus: 0.8, rel: 0.3, pitch: [0.82, 0.22], vib: [6.2, 30, 0.15] },
];
const SO_VOICE_BY_ID = Object.fromEntries(SO_VOICES.map(v => [v.id, v]));
const SO_TRACK_DEFAULT_VOICE = { synth: 'classic_synth', synth_bass: 'classic_bass', synth_pad: 'classic_pad', synth_pluck: 'classic_pluck', synth_lead: 'classic_lead' };
let soTrackVoices = Object.assign({}, SO_TRACK_DEFAULT_VOICE);
try {
  const savedVoices = JSON.parse(localStorage.getItem('so-voices') || 'null');
  if (savedVoices) for (const id of SO_SYNTH_IDS) if (SO_VOICE_BY_ID[savedVoices[id]]) soTrackVoices[id] = savedVoices[id];
} catch (e) {}
function soPersistVoices() { try { localStorage.setItem('so-voices', JSON.stringify(soTrackVoices)); } catch (e) {} }
function soSetTrackVoice(trackId, voiceId) {
  if (!SO_VOICE_BY_ID[voiceId] || !SO_SYNTH_IDS.includes(trackId)) return;
  soTrackVoices[trackId] = voiceId;
  soPersistVoices();
  const sel = $('#soVoice');
  if (sel && typeof currentPianoTrack !== 'undefined' && currentPianoTrack === trackId) sel.value = voiceId;
}
SO.voices = SO_VOICES;
SO.voiceFor = trackId => soTrackVoices[trackId];
SO.setVoice = soSetTrackVoice;

/* Polyphony guard: cap live voices per track, steal the oldest. */
const SO_MAX_VOICES_PER_TRACK = 20;
const soActiveVoices = {};
function soRegisterVoice(trackId, handle) {
  const list = soActiveVoices[trackId] || (soActiveVoices[trackId] = []);
  list.push(handle);
  while (list.length > SO_MAX_VOICES_PER_TRACK) { const old = list.shift(); try { old.kill(); } catch (e) {} }
  handle.onDone = () => { const i = list.indexOf(handle); if (i > -1) list.splice(i, 1); };
}

const soPulseWaves = new WeakMap();
function soPulseWave(ctx, duty) {
  let per = soPulseWaves.get(ctx);
  if (!per) { per = {}; soPulseWaves.set(ctx, per); }
  if (per[duty]) return per[duty];
  const N = 48, real = new Float32Array(N), imag = new Float32Array(N);
  for (let n = 1; n < N; n++) {
    const a = 2 * Math.PI * n * duty;
    real[n] = (2 / (n * Math.PI)) * Math.sin(a);
    imag[n] = (2 / (n * Math.PI)) * (1 - Math.cos(a));
  }
  per[duty] = ctx.createPeriodicWave(real, imag, { disableNormalization: false });
  return per[duty];
}
const soNoiseBufs = new WeakMap();
function soVoiceNoise(ctx) {
  let buf = soNoiseBufs.get(ctx);
  if (!buf) {
    buf = ctx.createBuffer(1, ctx.sampleRate, ctx.sampleRate);
    const d = buf.getChannelData(0);
    for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
    soNoiseBufs.set(ctx, buf);
  }
  return buf;
}
function soDriveCurve(amount) {
  const n = 256, curve = new Float32Array(n);
  for (let i = 0; i < n; i++) { const x = i / (n - 1) * 2 - 1; curve[i] = Math.tanh(amount * x) / Math.tanh(amount); }
  return curve;
}

/* Render one voice note into dest. Works on a live AudioContext and on an
   OfflineAudioContext (verification renders through this exact path). */
function soRenderVoice(ctx, dest, voice, freq, time, vel, dur, bendCents) {
  const peak = Math.max(0.001, vel * (voice.gain ?? 0.3));
  const atk = voice.atk ?? 0.01, rel = voice.rel ?? 0.2;
  const fixed = voice.fixed || 0;
  const end = fixed ? time + fixed : time + Math.max(dur, atk + 0.05) + rel;
  const env = ctx.createGain();
  env.gain.setValueAtTime(0, time);
  env.gain.linearRampToValueAtTime(peak, time + atk);
  if (fixed) {
    env.gain.exponentialRampToValueAtTime(0.001, time + fixed);
  } else {
    const sus = peak * (voice.sus ?? 0.8);
    env.gain.exponentialRampToValueAtTime(Math.max(0.001, sus), time + atk + (voice.dec ?? 0.2));
    env.gain.setValueAtTime(Math.max(0.001, sus), Math.max(time + atk + (voice.dec ?? 0.2), time + dur));
    env.gain.exponentialRampToValueAtTime(0.001, time + dur + rel);
  }
  let head = env;
  if (voice.drive) {
    const shaper = ctx.createWaveShaper();
    shaper.curve = soDriveCurve(voice.drive);
    shaper.oversample = '2x';
    env.connect(shaper); head = shaper;
  }
  let filter = null;
  if (voice.fType) {
    filter = ctx.createBiquadFilter();
    filter.type = voice.fType;
    const base = Math.min(14000, Math.max(40, voice.fHz || freq * (voice.fMult || 4)));
    filter.Q.value = voice.fQ ?? 0.7;
    if (voice.fEnv) {
      filter.frequency.setValueAtTime(Math.min(16000, base * voice.fEnv), time);
      filter.frequency.exponentialRampToValueAtTime(base, time + (voice.fDec ?? 0.2));
    } else filter.frequency.setValueAtTime(base, time);
    if (voice.fLfo) {
      const lfo = ctx.createOscillator(); lfo.frequency.value = voice.fLfo[0];
      const depth = ctx.createGain(); depth.gain.value = base * voice.fLfo[1] * 0.18;
      lfo.connect(depth); depth.connect(filter.frequency);
      lfo.start(time); lfo.stop(end + 0.1);
    }
    head.connect(filter); head = filter;
  }
  head.connect(dest);

  const oscs = [], nodes = [env];
  if (head !== env) nodes.push(head);
  const oscGainSum = (voice.oscs || [['sine', 1, 0, 1]]).reduce((s, o) => s + o[3], 0) || 1;
  let vibGain = null;
  if (voice.vib) {
    const lfo = ctx.createOscillator(); lfo.frequency.value = voice.vib[0];
    vibGain = ctx.createGain();
    vibGain.gain.setValueAtTime(0, time);
    vibGain.gain.linearRampToValueAtTime(voice.vib[1], time + (voice.vib[2] || 0) + 0.25);
    lfo.connect(vibGain); lfo.start(time); lfo.stop(end + 0.1);
    nodes.push(lfo, vibGain);
  }
  if (voice.trem) {
    const lfo = ctx.createOscillator(); lfo.frequency.value = voice.trem[0];
    const depth = ctx.createGain(); depth.gain.value = peak * voice.trem[1] * 0.5;
    lfo.connect(depth); depth.connect(env.gain);
    lfo.start(time); lfo.stop(end + 0.1);
    nodes.push(lfo, depth);
  }
  for (const [type, ratio, detune, g] of (voice.oscs || [['sine', 1, 0, 1]])) {
    const osc = ctx.createOscillator();
    if (type === 'pulse25') osc.setPeriodicWave(soPulseWave(ctx, 0.25));
    else if (type === 'pulse12') osc.setPeriodicWave(soPulseWave(ctx, 0.125));
    else osc.type = type;
    const f = freq * ratio;
    if (voice.pitch) {
      osc.frequency.setValueAtTime(f * voice.pitch[0], time);
      osc.frequency.exponentialRampToValueAtTime(f, time + voice.pitch[1]);
    } else osc.frequency.setValueAtTime(f, time);
    osc.detune.value = detune || 0;
    if (bendCents && bendCents.length) {
      osc.detune.setValueAtTime((detune || 0) + bendCents[0][1], time);
      for (let i = 1; i < bendCents.length; i++) osc.detune.linearRampToValueAtTime((detune || 0) + bendCents[i][1], time + bendCents[i][0]);
    }
    if (vibGain) vibGain.connect(osc.detune);
    const og = ctx.createGain(); og.gain.value = g / oscGainSum;
    osc.connect(og); og.connect(env);
    osc.start(time); osc.stop(end + 0.1);
    oscs.push(osc); nodes.push(og);
    if (voice.fm) {
      const mod = ctx.createOscillator(); mod.frequency.value = f * voice.fm[0];
      if (bendCents && bendCents.length) {
        mod.detune.setValueAtTime(bendCents[0][1], time);
        for (let i = 1; i < bendCents.length; i++) mod.detune.linearRampToValueAtTime(bendCents[i][1], time + bendCents[i][0]);
      }
      const modGain = ctx.createGain();
      modGain.gain.setValueAtTime(voice.fm[1] * f, time);
      modGain.gain.exponentialRampToValueAtTime(0.001, time + voice.fm[2]);
      mod.connect(modGain); modGain.connect(osc.frequency);
      mod.start(time); mod.stop(end + 0.1);
      nodes.push(mod, modGain);
    }
  }
  if (voice.noise) {
    const src = ctx.createBufferSource(); src.buffer = soVoiceNoise(ctx); src.loop = true;
    const bp = ctx.createBiquadFilter(); bp.type = 'bandpass';
    bp.frequency.value = Math.min(12000, freq * 2); bp.Q.value = 0.8;
    const ng = ctx.createGain(); ng.gain.value = voice.noise;
    src.connect(bp); bp.connect(ng); ng.connect(env);
    src.start(time); src.stop(end + 0.1);
    oscs.push(src); nodes.push(bp, ng);
  }
  const handle = {
    kill() {
      try {
        const t = ctx.currentTime;
        env.gain.cancelScheduledValues(t);
        env.gain.setTargetAtTime(0.001, t, 0.02);
        oscs.forEach(o => { try { o.stop(t + 0.12); } catch (e) {} });
      } catch (e) {}
    },
    onDone: null,
  };
  let doneCount = 0;
  oscs.forEach(o => {
    o.onended = () => {
      if (++doneCount >= oscs.length) {
        nodes.forEach(n => { try { n.disconnect(); } catch (e) {} });
        if (handle.onDone) handle.onDone();
      }
    };
  });
  return handle;
}

/* Voice picker in the piano toolbar, beside the track select. */
function soBuildVoicePicker() {
  const trackSel = $('#pianoTrackSelect');
  if (!trackSel || $('#soVoice')) return;
  const sel = document.createElement('select');
  sel.id = 'soVoice';
  sel.className = 'h-7 px-2 rounded-lg bg-zinc-900 border border-zinc-800 text-xs font-mono text-amber-300 max-w-[150px]';
  sel.title = 'Voice';
  sel.innerHTML = SO_VOICE_CATS.map(cat =>
    '<optgroup label="' + cat + '">' +
    SO_VOICES.filter(v => v.cat === cat).map(v => '<option value="' + v.id + '">' + v.name + '</option>').join('') +
    '</optgroup>').join('');
  sel.value = soTrackVoices[currentPianoTrack] || SO_TRACK_DEFAULT_VOICE[currentPianoTrack];
  const prev = document.createElement('button');
  prev.className = 'h-7 w-6 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-xs text-zinc-300';
  prev.textContent = '‹'; prev.title = 'Previous voice';
  const next = document.createElement('button');
  next.className = prev.className;
  next.textContent = '›'; next.title = 'Next voice';
  trackSel.after(next); trackSel.after(sel); trackSel.after(prev);
  const audition = () => { if (audioCtx) playSynthNote(currentPianoTrack, 12, audioCtx.currentTime, 0.85, 4); };
  const step = dir => {
    const ids = (typeof soVoiceOrder === 'function') ? soVoiceOrder() : SO_VOICES.map(v => v.id);
    const i = ids.indexOf(sel.value);
    sel.value = ids[(i + dir + ids.length) % ids.length];
    sel.onchange();
  };
  prev.onclick = () => step(-1);
  next.onclick = () => step(1);
  sel.onchange = () => { soSetTrackVoice(currentPianoTrack, sel.value); audition(); };
  const hostOnChange = trackSel.onchange;
  trackSel.onchange = e => {
    if (hostOnChange) hostOnChange(e);
    sel.value = soTrackVoices[currentPianoTrack] || SO_TRACK_DEFAULT_VOICE[currentPianoTrack];
  };
  // Keep the toolbar from clipping the picker on narrow screens.
  const bar = trackSel.closest('.flex.items-center.justify-between');
  if (bar) { bar.style.flexWrap = 'wrap'; bar.style.height = 'auto'; bar.style.minHeight = '2.75rem'; bar.style.rowGap = '0.25rem'; bar.style.paddingTop = '0.25rem'; bar.style.paddingBottom = '0.25rem'; }
}

/* Instrument playback — an assigned sample replaces the synth, pitched by note. */
const _soPlaySynthNote = playSynthNote;
playSynthNote = function (trackId, noteIdx, time, vel, lenSteps = 1) {
  const buf = soInstBuffers[trackId];
  if (buf && tracks[trackId] && audioCtx) {
    const meta = soSampleMetaForTarget(trackId, 'inst');
    if (meta) soSampleDefaults(meta);
    const root = meta ? meta.rootNote : 0;
    const src = audioCtx.createBufferSource(); src.buffer = meta ? soSampleBuffer(meta) : buf;
    const rate = Math.pow(2, (noteIdx - root + (meta ? meta.pitchSemi || 0 : 0)) / 12);
    src.loop = !!(meta && meta.loop);
    src.playbackRate.value = rate;
    const g = audioCtx.createGain();
    const dur = Math.max(0.1, (60 / bpm / 4) * lenSteps);
    const off = meta ? Math.min(meta.offset, buf.duration - 0.01) : 0;
    const len = meta ? Math.max(0.02, Math.min(meta.length, buf.duration - off)) : buf.duration;
    const gv = vel * 0.3 * (meta ? (meta.gain ?? 1) : 1);
    if (meta && (meta.fadeIn > 0.001 || meta.fadeOut > 0.001)) {
      soSampleEnv(g, time, dur, gv, meta);
    } else {
      g.gain.setValueAtTime(0, time);
      g.gain.linearRampToValueAtTime(gv, time + 0.01);
      g.gain.setValueAtTime(gv, time + Math.max(0.02, dur - 0.05));
      g.gain.exponentialRampToValueAtTime(0.001, time + dur);
    }
    const bendS = (typeof soBendCurveFor === 'function') ? soBendCurveFor(trackId, lenSteps) : null;
    if (bendS && src.detune) {
      src.detune.setValueAtTime(bendS[0][1], time);
      for (let i = 1; i < bendS.length; i++) src.detune.linearRampToValueAtTime(bendS[i][1], time + bendS[i][0]);
    }
    src.connect(g).connect(tracks[trackId].input);
    src.start(time, off, Math.min(len, dur * rate));
    return;
  }
  const voiceId = soTrackVoices[trackId];
  const bend = (typeof soBendCurveFor === 'function') ? soBendCurveFor(trackId, lenSteps) : null;
  if (voiceId && voiceId !== SO_TRACK_DEFAULT_VOICE[trackId] && SO_VOICE_BY_ID[voiceId] && tracks[trackId] && audioCtx) {
    const freq = 440 * Math.pow(2, (60 + noteIdx - 69) / 12);
    const dur = Math.max(0.1, (60 / bpm / 4) * lenSteps);
    soRegisterVoice(trackId, soRenderVoice(audioCtx, tracks[trackId].input, SO_VOICE_BY_ID[voiceId], freq, time, vel, dur, bend));
    return;
  }
  if (bend && audioCtx) {
    /* Classic host voice + bend: capture the oscillators the host creates
       for this note and ride their detune along the curve. Sound stays the
       exact host render, just bent. */
    const captured = [];
    const origCreate = audioCtx.createOscillator.bind(audioCtx);
    audioCtx.createOscillator = function () { const o = origCreate(); captured.push(o); return o; };
    try { _soPlaySynthNote(trackId, noteIdx, time, vel, lenSteps); }
    finally { audioCtx.createOscillator = origCreate; }
    captured.forEach(o => {
      const base = o.detune.value || 0;
      o.detune.setValueAtTime(base + bend[0][1], time);
      for (let i = 1; i < bend.length; i++) o.detune.linearRampToValueAtTime(base + bend[i][1], time + bend[i][0]);
    });
    return;
  }
  _soPlaySynthNote(trackId, noteIdx, time, vel, lenSteps);
};

/* Save/load extension — drum buffers ride with the host save; instrument
   buffers + sample metadata live in a second record ('autosave-so'). */
async function soSaveExtension() {
  const db = await dbPromise;
  const ser = {};
  for (const id in soInstBuffers) {
    const buf = soInstBuffers[id], channels = [];
    for (let c = 0; c < buf.numberOfChannels; c++) channels.push(buf.getChannelData(c));
    ser[id] = { sr: buf.sampleRate, channels };
  }
  const meta = soSamples.map(s => ({ id: s.id, name: s.name, dur: s.dur, kind: s.kind, target: s.target, offset: s.offset, length: s.length, gain: s.gain, rootNote: s.rootNote, fadeIn: s.fadeIn || 0, fadeOut: s.fadeOut || 0, reverse: !!s.reverse, pitchSemi: s.pitchSemi || 0, loop: !!s.loop }));
  const tx = db.transaction('projects', 'readwrite');
  tx.objectStore('projects').put({ meta, instBuffers: ser, voices: Object.assign({}, soTrackVoices), bend: (typeof soBendSerialize === 'function') ? soBendSerialize() : {},
    play: (typeof soPlaySerialize === 'function') ? soPlaySerialize() : null,
    boards: (typeof soBoardsSerialize === 'function') ? soBoardsSerialize() : {},
    timeline: (typeof soTlSerialize === 'function') ? soTlSerialize() : null,
    tracks: (typeof soTtSerialize === 'function') ? soTtSerialize() : null }, 'autosave-so');
}
async function soLoadExtension() {
  const db = await dbPromise;
  const tx = db.transaction('projects', 'readonly');
  const req = tx.objectStore('projects').get('autosave-so');
  const data = await new Promise(res => { req.onsuccess = () => res(req.result); req.onerror = () => res(null); });
  if (!data) return;
  /* Host loadProjectDB finishes inside its own onsuccess, after this runs —
     wait for the drum buffers it restores before matching metadata to them. */
  for (let i = 0; i < 40; i++) {
    const waiting = (data.meta || []).some(m => m.kind === 'drum' && m.target && !customBuffers[m.target]);
    if (!waiting) break;
    await new Promise(r => setTimeout(r, 100));
  }
  soSamples = []; soInstBuffers = {};
  if (data.instBuffers) {
    for (const id in data.instBuffers) {
      const sb = data.instBuffers[id];
      const buf = audioCtx.createBuffer(sb.channels.length, sb.channels[0].length, sb.sr);
      for (let c = 0; c < sb.channels.length; c++) buf.copyToChannel(sb.channels[c], c);
      soInstBuffers[id] = buf;
    }
  }
  (data.meta || []).forEach(m => {
    const s = Object.assign({}, m, { buffer: null });
    if (m.kind === 'drum' && m.target && customBuffers[m.target]) s.buffer = customBuffers[m.target];
    if (m.kind === 'inst' && m.target && soInstBuffers[m.target]) s.buffer = soInstBuffers[m.target];
    if (s.buffer) soSamples.push(s);
  });
  if (data.voices) for (const id of SO_SYNTH_IDS) if (SO_VOICE_BY_ID[data.voices[id]]) soTrackVoices[id] = data.voices[id];
  soPersistVoices();
  const vsel = $('#soVoice'); if (vsel) vsel.value = soTrackVoices[currentPianoTrack];
  if (typeof soBendLoad === 'function') soBendLoad(data.bend); // absent in old projects = empty curves
  if (typeof soPlayLoad === 'function') soPlayLoad(data.play);
  if (typeof soBoardsLoad === 'function') soBoardsLoad(data.boards);
  if (typeof soTlLoad === 'function') soTlLoad(data.timeline);
  if (typeof soTtLoad === 'function' && data.tracks) soTtLoad(data.tracks);
  renderSampleList();
}

/* ================= 2. Snap-to-key wiring + magic chords ================= */
function soBuildPianoControls() {
  const scaleSel = $('#scale'); if (!scaleSel || $('#soKey')) return;
  // The scale select was decorative in v7 — wire it, and add the scales STO knows.
  ['Pentatonic Major', 'Pentatonic Minor', 'Blues'].forEach(name => {
    const o = document.createElement('option'); o.textContent = name; scaleSel.appendChild(o);
  });
  const keySel = document.createElement('select');
  keySel.id = 'soKey';
  keySel.className = 'h-7 px-2 rounded-lg bg-zinc-900 border border-zinc-800 text-xs';
  keySel.innerHTML = SO_NOTES12.map((n, i) => '<option value="' + i + '">' + n + '</option>').join('');
  keySel.title = 'Key';
  const snapWrap = document.createElement('label');
  snapWrap.className = 'flex items-center gap-1 text-xs text-zinc-300 cursor-pointer select-none';
  snapWrap.innerHTML = '<input id="soSnap" type="checkbox" checked class="accent-emerald-500"> Snap';
  const quantSel = document.createElement('select');
  quantSel.id = 'soQuant';
  quantSel.className = 'h-7 px-2 rounded-lg bg-zinc-900 border border-zinc-800 text-xs';
  quantSel.title = 'Quantize grid for MIDI recording';
  quantSel.innerHTML = '<option value="0">Quant: Off</option><option value="1">Quant: 1/16</option><option value="2">Quant: 1/8</option><option value="4">Quant: 1/4</option>';
  const recBtn = document.createElement('button');
  recBtn.id = 'soRecMidi';
  recBtn.className = 'h-7 px-2.5 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-xs';
  recBtn.textContent = 'Rec MIDI';
  const qBtn = document.createElement('button');
  qBtn.id = 'soQuantizeBtn';
  qBtn.className = 'h-7 px-2.5 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-xs';
  qBtn.textContent = 'Quantize';
  const row = scaleSel.parentElement;
  row.insertBefore(keySel, scaleSel);
  row.insertBefore(snapWrap, scaleSel.nextSibling);
  row.appendChild(quantSel); row.appendChild(recBtn); row.appendChild(qBtn);

  keySel.onchange = () => { soKeyRoot = +keySel.value; renderPiano(); };
  scaleSel.onchange = () => { renderPiano(); renderChordBar(); };
  snapWrap.querySelector('#soSnap').onchange = e => { soSnap = e.target.checked; renderPiano(); };
  recBtn.onclick = () => {
    soRecMidi = !soRecMidi;
    recBtn.classList.toggle('bg-red-600', soRecMidi);
    recBtn.classList.toggle('text-white', soRecMidi);
    recBtn.classList.toggle('border-red-500', soRecMidi);
    if (soRecMidi && !isPlaying) toast('Rec MIDI armed — start Play to capture');
  };
  qBtn.onclick = () => soQuantizeCurrentTrack();

  // Chords bar under the piano toolbar.
  const toolbar = row.parentElement;
  const bar = document.createElement('div');
  bar.id = 'soChords';
  bar.className = 'flex items-center gap-1.5 flex-wrap mt-2';
  toolbar.parentNode.insertBefore(bar, toolbar.nextSibling);
  renderChordBar();
}

/* Diatonic chords for the current key/scale, labelled by root + quality. */
function soDiaChords() {
  const sc = soScaleIntervals();
  if (sc.length < 3) return [];
  return sc.slice(0, 7).map((iv, idx) => {
    const deg = i => sc[(idx + i) % 7] + ((idx + i) >= 7 ? 12 : 0);
    const root = 12 + soKeyRoot + iv;
    const third = 12 + soKeyRoot + deg(2), fifth = 12 + soKeyRoot + deg(4);
    const t3 = (third - root) % 12, t5 = (fifth - root) % 12;
    const rootPc = (soKeyRoot + iv) % 12;
    let label = SO_NOTES12[rootPc];
    if (t3 === 3) label += 'm';
    if (t5 === 6) label += 'dim';
    return { label, notes: [root, third, fifth].map(n => soClamp(n, 0, NOTES - 1)) };
  });
}
function renderChordBar() {
  const bar = $('#soChords'); if (!bar) return;
  bar.innerHTML = '<span class="text-[10px] text-zinc-500 uppercase">Chords</span>';
  soDiaChords().forEach((ch, i) => {
    const b = document.createElement('button');
    b.className = 'h-6 px-2 rounded-md bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-[11px]';
    b.textContent = ch.label;
    b.onclick = () => soInsertChord(ch.notes, 0, 2);
    bar.appendChild(b);
  });
  const sep = document.createElement('span'); sep.className = 'text-zinc-700'; sep.textContent = '|'; bar.appendChild(sep);
  const progLabel = document.createElement('span'); progLabel.className = 'text-[10px] text-zinc-500 uppercase'; progLabel.textContent = 'Prog'; bar.appendChild(progLabel);
  [[0, 4, 5, 3, '1-5-6-4'], [0, 5, 3, 4, '1-6-4-5'], [5, 3, 0, 4, '6-4-1-5']].forEach(([a, b2, c, d, label]) => {
    const b = document.createElement('button');
    b.className = 'h-6 px-2 rounded-md bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-[11px]';
    b.textContent = label;
    b.onclick = () => {
      const chords = soDiaChords(); if (!chords.length) return;
      [a, b2, c, d].forEach((deg, i) => { const ch = chords[deg]; if (ch) soInsertChord(ch.notes, i * 4, 3); });
      drawPianoNotes();
    };
    bar.appendChild(b);
  });
}
function soInsertChord(notes, stepOff, len) {
  const step = patternPage * 16 + stepOff;
  notes.forEach(n => {
    const idx = pianoPattern.findIndex(p => p.step === step && p.note === n && p.track === currentPianoTrack);
    if (idx > -1) pianoPattern.splice(idx, 1);
    pianoPattern.push({ step, note: n, vel: 0.9, track: currentPianoTrack, len });
  });
  drawPianoNotes();
}

/* Snap placed notes to the scale; dim out-of-scale rows. */
const _soToggleNote = toggleNote;
toggleNote = function (step, note) {
  if (soSnap) note = soNearestScaleNote(note);
  _soToggleNote(step, note);
};
const _soRenderPiano = renderPiano;
renderPiano = function () {
  _soRenderPiano();
  const sc = soScaleIntervals();
  if (sc.length === 12 || (typeof soStayInKey !== 'undefined' ? soStayInKey === 'off' : !soSnap)) return;
  const pcs = soScalePcs();
  document.querySelectorAll('#pianoGrid > div').forEach(cell => {
    if (cell.dataset.note === undefined || cell.dataset.step === undefined) return;
    const n = +cell.dataset.note;
    const pc = (((60 + n - soKeyRoot) % 12) + 12) % 12;
    if (!pcs.includes(pc)) cell.classList.add('piano-cell-oos');
  });
  [...document.querySelectorAll('#pianoKeys > div')].forEach((k, i) => {
    const n = NOTES - 1 - i;
    const pc = (((60 + n - soKeyRoot) % 12) + 12) % 12;
    k.style.opacity = pcs.includes(pc) ? '' : '0.35';
  });
};

/* ================= 3. Quantization + MIDI record (STO) ================= */
let soRecMidi = false;
function soQuantGrid() { const q = $('#soQuant'); return q ? +q.value : 0; }
function soQuantizeStep(step) { // STO: snap a step position to the grid
  const g = soQuantGrid(); if (!g) return step;
  return soClamp(Math.round(step / g) * g, 0, 127);
}
SO.quantizeStep = soQuantizeStep;
function soQuantizeCurrentTrack() {
  const g = soQuantGrid();
  if (!g) { toast('Pick a quantize grid first'); return; }
  let n = 0;
  pianoPattern.forEach(p => {
    if (p.track !== currentPianoTrack) return;
    const q = soQuantizeStep(p.step);
    if (q !== p.step) { p.step = q; n++; }
  });
  drawPianoNotes();
  toast(n ? 'Quantized ' + n + ' note' + (n > 1 ? 's' : '') : 'Already on the grid');
}
const _soOnMidi = onMidi;
onMidi = function (e) {
  const [st, note, vel] = e.data;
  if ((st & 0xf0) === 0x90 && vel > 0 && soRecMidi && isPlaying) {
    const absStep = playMode === 'song' ? globalStep : currentStep;
    const step = soQuantizeStep(absStep);
    let n = note - 60;
    if (soSnap) n = soNearestScaleNote(n);
    n = soClamp(n, 0, NOTES - 1);
    const idx = pianoPattern.findIndex(p => p.step === step && p.note === n && p.track === currentPianoTrack);
    if (idx === -1) pianoPattern.push({ step, note: n, vel: soDynVel(vel / 127), track: currentPianoTrack, len: 1 });
    drawPianoNotes();
  }
  _soOnMidi(e);
};

/* ================= 4. Tap tempo (Hum prototype) ================= */
let soTaps = [];
function soBuildTapTempo() {
  const bpmEl = $('#bpm'); if (!bpmEl || $('#soTapBtn')) return;
  const btn = document.createElement('button');
  btn.id = 'soTapBtn';
  btn.className = 'h-7 px-2 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-xs';
  btn.textContent = 'Tap';
  btn.title = 'Tap to set tempo';
  btn.onclick = () => {
    const now = performance.now();
    soTaps.push(now); soTaps = soTaps.filter(t => now - t < 4000);
    if (soTaps.length < 2) return;
    const iv = [];
    for (let i = 1; i < soTaps.length; i++) iv.push(soTaps[i] - soTaps[i - 1]);
    iv.sort((a, b) => a - b);
    const ms = iv[Math.floor(iv.length / 2)]; // median, like the Hum tap
    let b = 60000 / ms;
    while (b < 60) b *= 2; while (b > 200) b /= 2;
    bpm = Math.round(b); bpmEl.value = bpm;
  };
  bpmEl.parentNode.insertBefore(btn, bpmEl.nextSibling);
}

/* ================= 5. Auto-tune (Sounding Things Out) ================= */
/* The modulated-delay pitch shifter from STO's buildTrackChain.setTune,
   ported to an AudioWorklet so it can live in a track's plugin chain:
   s = 2^(cents/1200); LFO freq f = clamp(|s-1|/D, .2, 9); delay time is
   swept D/2 ± D/2 by a sawtooth, sign flipped when s < 1. */
workletSources['bf-autotune'] = `
class AutoTune extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [
      { name: 'amount', defaultValue: 0.6, minValue: 0, maxValue: 1 },
      { name: 'cents', defaultValue: 0, minValue: -100, maxValue: 100 },
    ];
  }
  constructor() { super(); this.buf = new Float32Array(4096); this.w = 0; this.phase = 0; }
  process(inputs, outputs, params) {
    const inp = inputs[0][0], out = outputs[0][0];
    if (!inp || !out) return true;
    const amount = params.amount[0], cents = params.cents[0];
    const D = 0.012, s = Math.pow(2, cents / 1200);
    const f = Math.min(9, Math.max(0.2, Math.abs(s - 1) / D));
    const sign = s >= 1 ? 1 : -1;
    for (let i = 0; i < inp.length; i++) {
      this.buf[this.w] = inp[i];
      this.phase += f / sampleRate; if (this.phase >= 1) this.phase -= 1;
      const saw = 2 * this.phase - 1;
      const dly = (D / 2 + (D / 2) * saw * sign) * sampleRate;
      let rp = this.w - dly; while (rp < 0) rp += 4096;
      const i0 = Math.floor(rp), frac = rp - i0;
      const a = this.buf[i0 % 4096], b = this.buf[(i0 + 1) % 4096];
      const shifted = a + (b - a) * frac;
      out[i] = inp[i] * (1 - amount) + shifted * amount;
      this.w = (this.w + 1) % 4096;
    }
    return true;
  }
}
registerProcessor('bf-autotune', AutoTune);
`;
BUILTIN_PLUGINS['autotune'] = {
  name: 'AutoTune', desc: 'Stay-in-key pitch correction',
  wasmBase64: 'AGFzbQEAAAABCAJgAn9/AX8DAgEABwcBA2FkZAAACgkBBwAgACABags=',
  processor: 'bf-autotune',
  params: [{ id: 'amount', name: 'Amount', min: 0, max: 1, step: 0.01, default: 0.6 }],
};

/* Live correction loop — STO startTuneLoop, reading an analyser tapped on
   the track input and steering the plugin's cents param toward the key. */
const soTuneLoops = {};
/* Live pitch detection — STO's detectPitch had a broken autocorrelation
   (it multiplied x[i] by a running sum instead of x[i+lag]), so it returned
   nonsense on pure tones (140 Hz for a 440 Hz sine). This is the correct
   autocorrelation from STO's own detectPitchFast, with the live loop's
   RMS gate and frequency range. */
function soDetectPitch(data, sr) {
  const N = data.length;
  let rms = 0; for (let i = 0; i < N; i++) rms += data[i] * data[i];
  rms = Math.sqrt(rms / N); if (rms < 0.012) return null;
  let e0 = 0; for (let i = 0; i < N; i++) e0 += data[i] * data[i];
  if (e0 <= 0) return null;
  const minLag = Math.max(2, Math.floor(sr / 1200)), maxLag = Math.min(N - 2, Math.ceil(sr / 50));
  const corr = lag => { let s = 0; for (let i = 0; i < N - lag; i++) s += data[i] * data[i + lag]; return s / e0; };
  let bestLag = -1, bestVal = 0.3;
  for (let lag = minLag; lag <= maxLag; lag++) { const v = corr(lag); if (v > bestVal) { bestVal = v; bestLag = lag; } }
  if (bestLag < 0) return null;
  const y0 = corr(bestLag - 1), y1 = bestVal, y2 = corr(bestLag + 1), den = (y0 - 2 * y1 + y2);
  const shift = den !== 0 ? 0.5 * (y0 - y2) / den : 0;
  const f = sr / (bestLag + soClamp(shift, -1, 1));
  return (f > 50 && f < 1200) ? f : null;
}
/* Host v7 calls updatePluginRack() from loadBuiltIn but never defines it,
   so every plugin load threw after chaining (no window, no toast). The rack
   renderer is renderPluginRack — alias it. */
function updatePluginRack() { renderPluginRack(); }

const _soLoadBuiltIn = loadBuiltIn;
loadBuiltIn = async function (trackId, slot, key) {
  const loopKey = trackId + ':' + slot;
  const old = soTuneLoops[loopKey];
  if (old) {
    clearInterval(old.timer);
    if (old.analyser && tracks[trackId]) { try { tracks[trackId].input.disconnect(old.analyser); } catch (e) {} }
    delete soTuneLoops[loopKey];
  }
  const r = await _soLoadBuiltIn(trackId, slot, key);
  if (key === 'autotune') {
    const node = tracks[trackId] && tracks[trackId].pluginNodes[slot];
    if (node && audioCtx) {
      const an = audioCtx.createAnalyser(); an.fftSize = 2048;
      tracks[trackId].input.connect(an);
      const buf = new Float32Array(2048);
      const timer = setInterval(() => {
        if (!node || !tracks[trackId]) return;
        an.getFloatTimeDomainData(buf);
        const f = soDetectPitch(buf, audioCtx.sampleRate);
        const centsParam = node.parameters.get('cents');
        if (!f) { centsParam.setTargetAtTime(0, audioCtx.currentTime, 0.05); return; }
        const m = 69 + 12 * Math.log2(f / 440);
        const near = soNearestScaleMidi(Math.round(m));
        centsParam.setTargetAtTime((near - m) * 100, audioCtx.currentTime, 0.05);
      }, 110);
      soTuneLoops[loopKey] = { timer, analyser: an };
    }
  }
  return r;
};

/* Offline hard-tune for a mic take — STO hardTuneBuffer, snapped to the
   session key/scale instead of always major. Async with yields (the pitch
   scan is heavy on long takes). */
function soDetectPitchFast(data, sr) {
  const N = data.length; let rms = 0; for (let i = 0; i < N; i++) rms += data[i] * data[i];
  rms = Math.sqrt(rms / N); if (rms < 0.015) return null;
  let e0 = 0; for (let i = 0; i < N; i++) e0 += data[i] * data[i];
  if (e0 <= 0) return null;
  const minLag = Math.max(2, Math.floor(sr / 1200)), maxLag = Math.min(N - 2, Math.ceil(sr / 50));
  const corr = lag => { let s = 0; for (let i = 0; i < N - lag; i++) s += data[i] * data[i + lag]; return s / e0; };
  let bestLag = -1, bestVal = 0.3;
  for (let lag = minLag; lag <= maxLag; lag++) { const v = corr(lag); if (v > bestVal) { bestVal = v; bestLag = lag; } }
  if (bestLag < 0) return null;
  const y0 = corr(bestLag - 1), y1 = bestVal, y2 = corr(bestLag + 1), den = (y0 - 2 * y1 + y2);
  const shift = den !== 0 ? 0.5 * (y0 - y2) / den : 0;
  return sr / (bestLag + soClamp(shift, -1, 1));
}
async function soHardTuneBuffer(buf) {
  const sr = buf.sampleRate, nCh = buf.numberOfChannels, len = buf.length;
  const N = 1024, hop = 256, nWin = Math.ceil(len / hop);
  const in0 = buf.getChannelData(0);
  const ratios = new Float32Array(nWin), win = new Float32Array(N);
  const targetPcs = soScalePcs();
  for (let w = 0; w < nWin; w++) {
    const pos = w * hop;
    for (let i = 0; i < N; i++) win[i] = (pos + i < len) ? in0[pos + i] : 0;
    const f = soDetectPitchFast(win, sr);
    if (!f) { ratios[w] = 1; }
    else {
      const m = Math.round(69 + 12 * Math.log2(f / 440));
      const pc = ((m % 12) + 12) % 12;
      let best = targetPcs[0], bd = 99;
      for (const tp of targetPcs) { let d = Math.abs(tp - pc); d = Math.min(d, 12 - d); if (d < bd) { bd = d; best = tp; } }
      let diff = best - pc; if (diff > 6) diff -= 12; if (diff < -6) diff += 12;
      ratios[w] = soClamp(Math.pow(2, diff / 12), 0.5, 2);
    }
    if (w % 64 === 0) await new Promise(r => setTimeout(r, 0));
  }
  const hann = new Float32Array(N), wsum = new Float32Array(len);
  for (let i = 0; i < N; i++) hann[i] = 0.5 * (1 - Math.cos(2 * Math.PI * i / N));
  for (let w = 0; w < nWin; w++) { const pos = w * hop; for (let i = 0; i < N; i++) { const o = pos + i; if (o < len) wsum[o] += hann[i]; } }
  const out = audioCtx.createBuffer(nCh, len, sr);
  for (let ch = 0; ch < nCh; ch++) {
    const inch = buf.getChannelData(ch), outch = out.getChannelData(ch);
    for (let w = 0; w < nWin; w++) {
      const r = ratios[w], pos = w * hop;
      for (let i = 0; i < N; i++) {
        const p = (pos + i) * r, i0 = Math.floor(p), fr = p - i0, o = pos + i;
        if (o >= len) break;
        let v = 0;
        if (i0 >= 0 && i0 + 1 < len) v = inch[i0] * (1 - fr) + inch[i0 + 1] * fr;
        else if (i0 >= 0 && i0 < len) v = inch[i0];
        outch[o] += v * hann[i];
      }
    }
    for (let i = 0; i < len; i++) if (wsum[i] > 1e-4) outch[i] /= wsum[i];
  }
  return out;
}
let soTuneOrig = null;
const _soRenderMixer = renderMixer;
renderMixer = function () {
  _soRenderMixer();
  document.querySelectorAll('#mixer > div').forEach(st => {
    if (!st.textContent.includes('AUDIO REC')) return;
    if (st.querySelector('[data-so-tune]')) return;
    const row = document.createElement('div');
    row.className = 'flex items-center gap-2 mt-2';
    row.setAttribute('data-so-tune', '1');
    row.innerHTML =
      '<button class="h-7 px-2.5 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-xs" data-so-hardtune>Hard-tune</button>' +
      '<button class="h-7 px-2.5 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-xs hidden" data-so-tuneundo>Undo</button>' +
      '<span class="text-[10px] text-zinc-500">Snaps the take to the key</span>';
    st.appendChild(row);
    row.querySelector('[data-so-hardtune]').onclick = async () => {
      if (!customBuffers['audio_in']) { toast('Record a take first'); return; }
      const btn = row.querySelector('[data-so-hardtune]');
      btn.textContent = 'Tuning…'; btn.disabled = true;
      try {
        soTuneOrig = customBuffers['audio_in'];
        customBuffers['audio_in'] = await soHardTuneBuffer(soTuneOrig);
        row.querySelector('[data-so-tuneundo]').classList.remove('hidden');
        toast('Take hard-tuned to the key');
      } catch (e) { toast('Hard-tune failed'); }
      btn.textContent = 'Hard-tune'; btn.disabled = false;
    };
    row.querySelector('[data-so-tuneundo]').onclick = () => {
      if (soTuneOrig) { customBuffers['audio_in'] = soTuneOrig; soTuneOrig = null; row.querySelector('[data-so-tuneundo]').classList.add('hidden'); toast('Take restored'); }
    };
  });
};

/* ================= 6. Master scope (Sounding Things Out) ================= */
let soScopeAnalyser = null, soScopeMode = 'wave';
function soBuildScope() {
  const mixer = $('#mixer'); if (!mixer || $('#soScope')) return;
  const card = document.createElement('div');
  card.className = 'mb-4 p-3 rounded-2xl bg-zinc-950/70 border border-zinc-900';
  card.innerHTML = '<div class="flex items-center gap-2 mb-2"><h3 class="font-semibold text-sm">Master</h3>' +
    '<button data-so-scope="wave" class="h-6 px-2 rounded-md bg-zinc-800 text-white text-[11px]">Wave</button>' +
    '<button data-so-scope="spectro" class="h-6 px-2 rounded-md bg-zinc-900 text-zinc-400 text-[11px]">Spectrogram</button></div>' +
    '<canvas id="soScope" class="w-full rounded-lg bg-black" height="72"></canvas>';
  mixer.parentNode.insertBefore(card, mixer);
  card.querySelectorAll('[data-so-scope]').forEach(b => b.onclick = () => {
    soScopeMode = b.dataset.soScope;
    card.querySelectorAll('[data-so-scope]').forEach(x => {
      const on = x.dataset.soScope === soScopeMode;
      x.className = 'h-6 px-2 rounded-md text-[11px] ' + (on ? 'bg-zinc-800 text-white' : 'bg-zinc-900 text-zinc-400');
    });
  });
  requestAnimationFrame(soScopeLoop);
}
function soScopeLoop() {
  requestAnimationFrame(soScopeLoop);
  const cv = $('#soScope'); if (!cv) return;
  const tab = $('#tab-mixer'); if (!tab || tab.classList.contains('hidden')) return;
  if (audioCtx && masterGain && !soScopeAnalyser) {
    soScopeAnalyser = audioCtx.createAnalyser(); soScopeAnalyser.fftSize = 2048;
    masterGain.connect(soScopeAnalyser);
  }
  const ctx = cv.getContext('2d');
  if (cv.width !== (cv.clientWidth || 600)) cv.width = cv.clientWidth || 600;
  const W = cv.width, H = cv.height;
  if (!soScopeAnalyser) {
    ctx.fillStyle = '#000'; ctx.fillRect(0, 0, W, H);
    ctx.fillStyle = '#b0b0bc'; ctx.font = '11px sans-serif'; ctx.fillText('Start audio to see the master bus', 10, 20);
    return;
  }
  if (soScopeMode === 'wave') {
    const data = new Uint8Array(soScopeAnalyser.fftSize);
    soScopeAnalyser.getByteTimeDomainData(data);
    ctx.fillStyle = '#000'; ctx.fillRect(0, 0, W, H);
    ctx.strokeStyle = '#34d399'; ctx.lineWidth = 1.5; ctx.beginPath();
    for (let x = 0; x < W; x++) {
      const v = data[Math.floor(x / W * data.length)] / 128 - 1;
      const y = H / 2 + v * H * 0.45;
      x === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
    }
    ctx.stroke();
  } else {
    const data = new Uint8Array(soScopeAnalyser.frequencyBinCount);
    soScopeAnalyser.getByteFrequencyData(data);
    const img = ctx.getImageData(1, 0, W - 1, H); ctx.putImageData(img, 0, 0);
    for (let y = 0; y < H; y++) {
      const v = data[Math.floor((1 - y / H) * data.length)] / 255;
      ctx.fillStyle = v > 0.05 ? 'hsl(' + Math.round(160 + v * 160) + ',80%,' + Math.round(20 + v * 50) + '%)' : '#000';
      ctx.fillRect(W - 1, H - 1 - y, 1, 1);
    }
  }
}

/* ================= 7. Jam — Sounding Things Out multiplayer ================= */
const SO_VIBES = [
  { id: 'dreamy', name: 'Dreamy', key: 'A', bpm: 92 },
  { id: 'hype', name: 'Hype', key: 'E', bpm: 128 },
  { id: 'moody', name: 'Moody', key: 'D', bpm: 76 },
  { id: 'funky', name: 'Funky', key: 'G', bpm: 104 },
  { id: 'tender', name: 'Tender', key: 'C', bpm: 84 },
  { id: 'wild', name: 'Wild', key: 'F#', bpm: 140 },
];
const SOJ = {
  mode: 'local', fb: null,
  me: { uid: '', name: '' },
  session: null, sessions: [], presence: [], chat: {},
  lastPublishedAt: 0, applyingRemote: false, musicHash: '',
  unsub: null, chatRef: null, presRef: null, pollTimer: null, sessionsHash: '',
};
SO.jam = SOJ;

function soJamInit() {
  try {
    const saved = JSON.parse(localStorage.getItem('so-me') || 'null');
    if (saved && saved.uid) SOJ.me = saved;
    else { SOJ.me = { uid: soUid(), name: '' }; localStorage.setItem('so-me', JSON.stringify(SOJ.me)); }
  } catch (e) { SOJ.me = { uid: soUid(), name: '' }; }
  SOJ.sessions = soJamLoadLocal();
  const jamBtn = document.querySelector('[data-tab="jam"]');
  if (jamBtn) jamBtn.addEventListener('click', () => renderJam());
  renderJam();
  soJamInitFirebase();
}
function soJamLoadLocal() { try { return JSON.parse(localStorage.getItem('so-sessions-local') || '[]'); } catch (e) { return []; } }
function soJamSaveLocal() { try { localStorage.setItem('so-sessions-local', JSON.stringify(SOJ.sessions.filter(s => !s._remote))); } catch (e) {} }
function soJamSaveMe() { try { localStorage.setItem('so-me', JSON.stringify(SOJ.me)); } catch (e) {} }
function soJamNet(st) {
  const dot = $('#jamNetDot'); if (dot) dot.className = 'w-2 h-2 rounded-full ' + (st === 'live' ? 'bg-emerald-400' : 'bg-zinc-600');
  const label = $('#jamStatus'); if (label) label.textContent = st === 'live' ? 'Live sync' : 'Offline — local session only';
}
function soJamDoc(s) {
  const c = Object.assign({}, s); delete c._remote;
  // Firestore's JS SDK rejects nested arrays, and music.pattern is a 2D
  // grid (tracks x steps). Flatten it for the wire, with rows/cols so the
  // read side can reshape it. Copy music first — the shallow copy above
  // still shares the live session's music object.
  if (c.music && Array.isArray(c.music.pattern) && c.music.pattern.length && Array.isArray(c.music.pattern[0])) {
    const rows = c.music.pattern.length, cols = c.music.pattern[0].length;
    c.music = Object.assign({}, c.music, { pattern: c.music.pattern.flat(), patternRows: rows, patternCols: cols });
  }
  return c;
}
// Reshape a flattened Firestore pattern back to the nested grid the
// sequencer uses. Passes an already-nested (local) pattern through.
function soJamUnflattenPattern(m) {
  if (!m || !Array.isArray(m.pattern)) return m ? m.pattern : m;
  if (m.pattern.length && Array.isArray(m.pattern[0])) return m.pattern;
  const rows = m.patternRows || 15, cols = m.patternCols || 128;
  const flat = m.pattern, out = [];
  for (let r = 0; r < rows; r++) {
    const row = flat.slice(r * cols, (r + 1) * cols);
    while (row.length < cols) row.push(0);
    out.push(row);
  }
  return out;
}
function soJamSessionWrite(s) {
  if (!SOJ.fb) return;
  let payload;
  try { payload = Object.assign(soJamDoc(s), { updatedAt: Date.now() }); }
  catch (e) { soJamWriteFail(s, e); return; }
  let p;
  try { p = SOJ.fb.db.collection('so_sessions').doc(s.id).set(payload, { merge: true }); }
  catch (e) { soJamWriteFail(s, e); return; }
  p.catch(e => soJamWriteFail(s, e));
}
// One throttled error surface for session writes (sync validation throws
// and async rejections alike). The 1s music-publish poll must not spam it.
function soJamWriteFail(s, e) {
  console.warn('jam write failed', e);
  const now = Date.now();
  if (SOJ._lastWriteErrId !== s.id || now - (SOJ._lastWriteErrAt || 0) > 10000) {
    SOJ._lastWriteErrId = s.id; SOJ._lastWriteErrAt = now;
    toast('Jam sync failed — session not saved online (' + (e && e.code ? e.code : (e && e.message ? e.message : 'write rejected')) + ')');
  }
}

// Sessions created before anonymous sign-in finished carry the temporary
// local UID as creator/member, which the Firestore rule (creator must equal
// the signed-in UID) rejects. Re-stamp them with the real Firebase UID
// once sign-in completes, then push them online.
function soJamAdoptUid(prevUid, newUid) {
  let changed = false;
  SOJ.sessions.forEach(s => {
    if (s._remote) return;
    if (s.creator === prevUid) { s.creator = newUid; changed = true; }
    if (Array.isArray(s.members)) s.members = s.members.map(m => { if (m === prevUid) { changed = true; return newUid; } return m; });
    if (Array.isArray(s.joinReq)) s.joinReq.forEach(r => {
      if (r && r.uid === prevUid) { r.uid = newUid; changed = true; }
      if (r && r.votes && Object.prototype.hasOwnProperty.call(r.votes, prevUid)) { r.votes[newUid] = r.votes[prevUid]; delete r.votes[prevUid]; changed = true; }
    });
  });
  if (!changed) return;
  soJamSaveLocal();
  SOJ.sessions.filter(s => !s._remote).forEach(s => soJamSessionWrite(s));
}

async function soJamInitFirebase() {
  const cfg = window.FIREBASE_CONFIG;
  if (!cfg || !cfg.apiKey || String(cfg.apiKey).includes('PASTE')) { soJamNet('offline'); return; }
  try {
    await soLoadScript('https://www.gstatic.com/firebasejs/10.12.0/firebase-app-compat.js');
    await soLoadScript('https://www.gstatic.com/firebasejs/10.12.0/firebase-auth-compat.js');
    await soLoadScript('https://www.gstatic.com/firebasejs/10.12.0/firebase-firestore-compat.js');
    await soLoadScript('https://www.gstatic.com/firebasejs/10.12.0/firebase-database-compat.js');
    firebase.initializeApp(cfg);
    await firebase.auth().signInAnonymously();
    const prevUid = SOJ.me.uid;
    const u = firebase.auth().currentUser; if (u) SOJ.me.uid = u.uid;
    SOJ.fb = { db: firebase.firestore(), rtdb: firebase.database() };
    SOJ.mode = 'live';
    soJamNet('live');
    if (u && prevUid && prevUid !== u.uid) soJamAdoptUid(prevUid, u.uid);
    SOJ.fb.db.collection('so_sessions').orderBy('updatedAt', 'desc').limit(20).onSnapshot(qs => {
      const remote = []; qs.forEach(d => remote.push(Object.assign({ id: d.id, _remote: true }, d.data())));
      const remoteIds = new Set(remote.map(r => r.id));
      const local = SOJ.sessions.filter(s => !s._remote && !remoteIds.has(s.id));
      SOJ.sessions = [...remote, ...local];
      // Only re-render the lobby; an open session keeps its own subscription
      // so a chat draft is never wiped by a remote update.
      if (!SOJ.session) {
        const h = JSON.stringify(SOJ.sessions.map(s => s.id + ':' + (s.updatedAt || 0)));
        if (h !== SOJ.sessionsHash) { SOJ.sessionsHash = h; renderJam(); }
      }
    });
    const pd = await SOJ.fb.db.collection('so_profiles').doc(SOJ.me.uid).get();
    if (pd.exists && pd.data().name) { SOJ.me.name = pd.data().name; soJamSaveMe(); renderJam(); }
  } catch (e) { console.warn('firebase off', e); soJamNet('offline'); }
}

function soJamCur() { return SOJ.session ? SOJ.sessions.find(s => s.id === SOJ.session) : null; }
function renderJam() {
  const body = $('#jamBody'); if (!body) return;
  const s = soJamCur();
  if (!s) { renderJamLobby(body); return; }
  renderJamSession(body, s);
}
function renderJamLobby(body) {
  body.innerHTML = '<div class="space-y-3">' +
    '<div class="flex items-center gap-2 flex-wrap"><label class="text-xs text-zinc-400">Your name</label>' +
    '<input id="soJamName" class="h-8 px-2 rounded-lg bg-zinc-900 border border-zinc-800 text-sm w-40" placeholder="Player" value="' + soEsc(SOJ.me.name) + '"></div>' +
    '<div class="p-3 rounded-xl bg-zinc-900/60 border border-zinc-800 space-y-2">' +
      '<div class="text-sm font-semibold">New session</div>' +
      '<div class="flex items-center gap-2 flex-wrap">' +
        '<input id="soJamNewName" class="h-8 px-2 rounded-lg bg-zinc-950 border border-zinc-800 text-sm flex-1 min-w-[140px]" placeholder="Session name">' +
        '<select id="soJamVibe" class="h-8 px-2 rounded-lg bg-zinc-950 border border-zinc-800 text-sm">' + SO_VIBES.map(v => '<option value="' + v.id + '">' + v.name + ' · ' + v.bpm + ' BPM · ' + v.key + '</option>').join('') + '</select>' +
        '<select id="soJamDoor" class="h-8 px-2 rounded-lg bg-zinc-950 border border-zinc-800 text-sm"><option value="open">Door: Open</option><option value="recording">Door: Recording</option></select>' +
        '<select id="soJamPolicy" class="h-8 px-2 rounded-lg bg-zinc-950 border border-zinc-800 text-sm"><option value="open">Join: Open</option><option value="vote">Join: Vote</option><option value="locked">Join: Locked</option></select>' +
        '<button id="soJamCreate" class="h-8 px-3 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-sm font-medium">Create</button>' +
      '</div></div>' +
    '<div id="soJamList" class="space-y-2"></div></div>';
  const nameInput = body.querySelector('#soJamName');
  nameInput.onchange = () => {
    SOJ.me.name = nameInput.value.trim(); soJamSaveMe();
    if (SOJ.fb) SOJ.fb.db.collection('so_profiles').doc(SOJ.me.uid).set({ name: SOJ.me.name }, { merge: true }).catch(e => { console.warn('jam profile write failed', e); toast('Could not save your Jam name online'); });
  };
  body.querySelector('#soJamCreate').onclick = () => {
    const name = body.querySelector('#soJamNewName').value.trim() || 'Untitled session';
    soJamCreate({ name, vibe: body.querySelector('#soJamVibe').value, door: body.querySelector('#soJamDoor').value, policy: body.querySelector('#soJamPolicy').value });
  };
  const list = body.querySelector('#soJamList');
  if (!SOJ.sessions.length) { list.innerHTML = '<p class="text-xs text-zinc-500">No sessions yet — open the first door.</p>'; return; }
  [...SOJ.sessions].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)).forEach(sess => {
    const member = sess.members.includes(SOJ.me.uid);
    const d = document.createElement('div');
    d.className = 'flex items-center gap-3 p-3 rounded-xl bg-zinc-900/60 border border-zinc-800';
    d.innerHTML = '<div class="w-2.5 h-2.5 rounded-full shrink-0 ' + (sess.door === 'open' ? 'bg-emerald-400' : 'bg-red-500') + '"></div>' +
      '<div class="flex-1 min-w-0"><div class="font-medium text-sm truncate">' + soEsc(sess.name) + '</div>' +
      '<div class="text-[11px] text-zinc-500">' + soEsc(sess.desc || '') + ' · ' + sess.members.length + ' in · ' + sess.policy + '</div></div>' +
      '<button class="h-8 px-3 rounded-lg text-sm ' + (member ? 'bg-emerald-600 hover:bg-emerald-500' : 'bg-zinc-800 hover:bg-zinc-700 border border-zinc-700') + '">' + (member ? 'Enter' : ((sess.door === 'open' && sess.policy === 'open') ? 'Join' : 'Knock')) + '</button>';
    d.querySelector('button').onclick = () => soJamRequestJoin(sess.id);
    list.appendChild(d);
  });
}
function renderJamSession(body, s) {
  const vibe = SO_VIBES.find(v => v.id === s.vibe) || {};
  body.innerHTML = '<div class="space-y-3">' +
    '<div class="flex items-center gap-2 flex-wrap">' +
      '<div class="w-2.5 h-2.5 rounded-full ' + (s.door === 'open' ? 'bg-emerald-400' : 'bg-red-500') + '"></div>' +
      '<div class="font-semibold">' + soEsc(s.name) + '</div>' +
      '<span class="text-xs text-zinc-500">' + soEsc(vibe.name || '') + ' · ' + s.bpm + ' BPM · key of ' + soEsc(s.keyName || '') + ' · ' + s.policy + '</span>' +
      '<span class="text-xs ' + (SOJ.mode === 'live' ? 'text-emerald-400' : 'text-zinc-500') + '">' + (SOJ.mode === 'live' ? 'Synced' : 'Local only') + '</span>' +
      '<div class="flex-1"></div>' +
      '<button id="soJamLeave" class="h-7 px-2.5 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-xs">Leave</button>' +
    '</div>' +
    '<div id="soJamMembers" class="flex items-center gap-2 flex-wrap text-xs"></div>' +
    '<div id="soJamReqs" class="space-y-2"></div>' +
    '<div class="p-3 rounded-xl bg-zinc-900/60 border border-zinc-800">' +
      '<div class="text-sm font-semibold mb-2">Chat</div>' +
      '<div id="soJamChat" class="space-y-1 max-h-40 overflow-auto text-sm"></div>' +
      '<div class="flex gap-2 mt-2"><input id="soJamChatIn" class="h-8 px-2 rounded-lg bg-zinc-950 border border-zinc-800 text-sm flex-1" placeholder="Say something">' +
      '<button id="soJamChatSend" class="h-8 px-3 rounded-lg bg-zinc-800 hover:bg-zinc-700 border border-zinc-700 text-sm">Send</button></div>' +
    '</div></div>';
  body.querySelector('#soJamLeave').onclick = () => soJamLeave();
  const send = () => {
    const inp = body.querySelector('#soJamChatIn'); const text = inp.value.trim(); if (!text) return;
    soJamChatPush({ uid: SOJ.me.uid, name: SOJ.me.name || 'Player', text, ts: Date.now() });
    inp.value = '';
  };
  body.querySelector('#soJamChatSend').onclick = send;
  body.querySelector('#soJamChatIn').onkeydown = e => { if (e.key === 'Enter') send(); };
  soJamRenderMembers(s); soJamRenderChat(s); soJamRenderReqs(s);
}
function soJamPersonName(id) {
  if (id === SOJ.me.uid) return SOJ.me.name || 'You';
  const p = SOJ.presence.find(p => p.uid === id);
  return (p && p.name) || 'Guest';
}
function soJamRenderMembers(s) {
  const el = $('#soJamMembers'); if (!el) return;
  el.innerHTML = s.members.map(m => '<span class="px-2 py-1 rounded-full bg-zinc-800 border border-zinc-700">' + soEsc(soJamPersonName(m)) + '</span>').join('') || '<span class="text-zinc-500">No members</span>';
}
function soJamRenderChat(s) {
  const el = $('#soJamChat'); if (!el) return;
  const msgs = (SOJ.chat[s.id] || []).slice(-30);
  el.innerHTML = msgs.map(m => '<div><span class="text-zinc-400">' + soEsc(m.name) + ':</span> ' + soEsc(m.text) + '</div>').join('') || '<div class="text-zinc-500 text-xs">No messages yet.</div>';
  el.scrollTop = el.scrollHeight;
}
function soJamRenderReqs(s) {
  const el = $('#soJamReqs'); if (!el) return;
  el.innerHTML = '';
  (s.joinReq || []).forEach(r => {
    const yN = s.members.filter(m => r.votes[m]).length, nN = s.members.filter(m => r.votes[m] === false).length;
    const d = document.createElement('div');
    d.className = 'flex items-center gap-2 text-xs p-2 rounded-lg bg-zinc-900/60 border border-zinc-800';
    d.innerHTML = '<span>' + soEsc(soJamPersonName(r.uid)) + ' is knocking… (' + yN + ' yes / ' + nN + ' no)</span>' +
      '<button class="h-6 px-2 rounded bg-emerald-600 text-white" data-y="1">Let in</button>' +
      '<button class="h-6 px-2 rounded bg-zinc-800 border border-zinc-700" data-n="1">Not now</button>';
    d.querySelector('[data-y]').onclick = () => soJamCastVote(s, r.uid, true);
    d.querySelector('[data-n]').onclick = () => soJamCastVote(s, r.uid, false);
    el.appendChild(d);
  });
}

function soJamCreate({ name, vibe, door, policy }) {
  const v = SO_VIBES.find(x => x.id === vibe) || SO_VIBES[0];
  const s = {
    id: soUid(), name, vibe: v.id, keyName: v.key, key: SO_NOTES12.indexOf(v.key), bpm: v.bpm,
    door, policy, creator: SOJ.me.uid, members: [SOJ.me.uid], joinReq: [],
    desc: v.name + ' · ' + v.bpm + ' BPM · key of ' + v.key, createdAt: Date.now(),
    music: soJamMusicState(),
  };
  SOJ.sessions.unshift(s); soJamSaveLocal(); soJamSessionWrite(s);
  soJamEnter(s.id);
  toast('Session open — green light');
}
function soJamMusicState() {
  return {
    bpm, timeSig, key: soKeyRoot,
    scale: $('#scale') ? $('#scale').value : 'Chromatic',
    pattern, pianoPattern,
    // Off-beat layer (Jam polyrhythm): shared so the friend's stretched grid plays on both sides.
    offbeat: { enabled: offbeat.enabled, sig: offbeat.sig, steps: offbeat.steps, track: offbeat.track, pattern: offbeat.pattern.slice() },
    // Song sections: shared so the calm/build/chorus form plays on both sides.
    sections: { enabled: sections.enabled, active: sections.active, bars: sections.bars.slice() },
    littleHands: soLittleHands,
    voices: Object.assign({}, soTrackVoices),
    bend: (typeof soBendSerialize === 'function') ? soBendSerialize() : {},
    play: (typeof soPlaySerialize === 'function') ? soPlaySerialize() : null,
    trackModes: (typeof soTrackModes !== 'undefined') ? JSON.parse(JSON.stringify(soTrackModes)) : {},
    updatedAt: Date.now(),
  };
}
function soJamEnter(id) {
  const s = SOJ.sessions.find(x => x.id === id); if (!s) return;
  SOJ.session = id;
  try { SOJ.chat[id] = JSON.parse(localStorage.getItem('so-chat-' + id) || '[]'); } catch (e) { SOJ.chat[id] = []; }
  soJamApplyMusic(s.music);
  renderJam();
  soJamSubscribeSession();
  soJamStartMusicPoll();
}
function soJamApplyMusic(m) {
  if (!m) return;
  SOJ.applyingRemote = true;
  try {
    if (typeof m.bpm === 'number') { bpm = m.bpm; const b = $('#bpm'); if (b) b.value = bpm; }
    if (typeof m.timeSig === 'number') { timeSig = m.timeSig; const t = $('#timeSig'); if (t) t.value = String(m.timeSig); }
    if (typeof m.key === 'number') { soKeyRoot = m.key; const k = $('#soKey'); if (k) k.value = String(m.key); }
    if (typeof m.scale === 'string') { const sc = $('#scale'); if (sc && SO_SCALES[m.scale]) sc.value = m.scale; }
    if (Array.isArray(m.pattern)) pattern = soJamUnflattenPattern(m);
    if (Array.isArray(m.pianoPattern)) pianoPattern = m.pianoPattern;
    if (m.offbeat && typeof m.offbeat === 'object') {
      offbeat.enabled = !!m.offbeat.enabled;
      if (typeof m.offbeat.sig === 'string' && OFFBEAT_SIGS[m.offbeat.sig]) { offbeat.sig = m.offbeat.sig; offbeat.steps = OFFBEAT_SIGS[m.offbeat.sig]; }
      else if (typeof m.offbeat.steps === 'number') offbeat.steps = Math.max(1, Math.min(32, Math.round(m.offbeat.steps)));
      if (typeof m.offbeat.track === 'number') offbeat.track = Math.max(0, Math.min(14, Math.round(m.offbeat.track)));
      if (Array.isArray(m.offbeat.pattern)) {
        offbeat.pattern = m.offbeat.pattern.slice(0, 32);
        while (offbeat.pattern.length < 32) offbeat.pattern.push(0);
      }
      offbeatStep = 0;
      if (typeof renderOffbeat === 'function') renderOffbeat();
    }
    if (m.sections && typeof m.sections === 'object') {
      sections.enabled = !!m.sections.enabled;
      if (typeof m.sections.active === 'number') sections.active = Math.max(0, Math.min(2, Math.round(m.sections.active)));
      if (Array.isArray(m.sections.bars)) sections.bars = [0,1,2].map(i => [1,2,4,8].includes(m.sections.bars[i]) ? m.sections.bars[i] : 2);
      sectionStepsLeft = sections.bars[sections.active] * 16;
      if (typeof renderSections === 'function') renderSections();
    }
    if (typeof m.littleHands === 'boolean' && m.littleHands !== soLittleHands) soSetLittleHands(m.littleHands);
    if (m.voices && typeof m.voices === 'object') { for (const id of SO_SYNTH_IDS) if (SO_VOICE_BY_ID[m.voices[id]]) soTrackVoices[id] = m.voices[id]; soPersistVoices(); const vsel = $('#soVoice'); if (vsel) vsel.value = soTrackVoices[currentPianoTrack]; }
    if (m.bend && typeof soBendLoad === 'function') soBendLoad(m.bend);
    if (m.trackModes && typeof SO !== 'undefined' && SO.trackModes) SO.trackModes.load(m.trackModes);
    if (m.play && typeof soPlayLoad === 'function') soPlayLoad(m.play);
    renderSequencer(); drawPianoNotes(); renderPiano(); renderChordBar();
  } finally { SOJ.applyingRemote = false; }
  SOJ.musicHash = soJamMusicHash();
}
function soJamMusicHash() {
  try { return JSON.stringify({ bpm, timeSig, key: soKeyRoot, scale: $('#scale') ? $('#scale').value : 'Chromatic', pattern, pianoPattern, offbeat, sections: { enabled: sections.enabled, active: sections.active, bars: sections.bars }, littleHands: soLittleHands, voices: soTrackVoices, bend: (typeof soBendSerialize === 'function') ? soBendSerialize() : {}, play: (typeof soPlaySerialize === 'function') ? soPlaySerialize() : null }); } catch (e) { return ''; }
}
function soJamPublishMusic() {
  const s = soJamCur(); if (!s || SOJ.mode !== 'live' || SOJ.applyingRemote) return;
  const m = soJamMusicState();
  SOJ.lastPublishedAt = m.updatedAt;
  s.music = m;
  soJamSessionWrite(s);
}
function soJamStartMusicPoll() {
  clearInterval(SOJ.pollTimer);
  SOJ.musicHash = soJamMusicHash();
  SOJ.pollTimer = setInterval(() => {
    if (!SOJ.session || SOJ.mode !== 'live' || SOJ.applyingRemote) return;
    const h = soJamMusicHash();
    if (h !== SOJ.musicHash) { SOJ.musicHash = h; soJamPublishMusic(); }
  }, 1000);
}
function soJamSubscribeSession() {
  if (SOJ.unsub) { SOJ.unsub(); SOJ.unsub = null; }
  if (SOJ.chatRef) { SOJ.chatRef.off(); SOJ.chatRef = null; }
  if (SOJ.presRef) { SOJ.presRef.off(); SOJ.presRef = null; }
  const s = soJamCur(); if (!s) return;
  if (SOJ.mode !== 'live' || !SOJ.fb) return;
  SOJ.unsub = SOJ.fb.db.collection('so_sessions').doc(s.id).onSnapshot(doc => {
    if (!doc.exists) return;
    const data = doc.data();
    const idx = SOJ.sessions.findIndex(x => x.id === s.id);
    if (idx > -1) SOJ.sessions[idx] = Object.assign({ id: s.id, _remote: true }, data);
    const cur = soJamCur(); if (!cur) return;
    if (cur.music && cur.music.updatedAt && cur.music.updatedAt !== SOJ.lastPublishedAt) soJamApplyMusic(cur.music);
    soJamRenderMembers(cur); soJamRenderReqs(cur);
  });
  SOJ.presRef = SOJ.fb.rtdb.ref('so_presence/' + s.id);
  SOJ.presRef.on('value', snap => {
    const v = snap.val() || {};
    SOJ.presence = Object.entries(v).map(([id, p]) => ({ uid: id, ...p }));
    if (soJamCur()) soJamRenderMembers(soJamCur());
  });
  const meRef = SOJ.fb.rtdb.ref('so_presence/' + s.id + '/' + SOJ.me.uid);
  SOJ.fb.rtdb.ref('.info/connected').on('value', snap => {
    if (snap.val() === true) { meRef.onDisconnect().remove(); meRef.set({ name: SOJ.me.name || 'Player', ts: Date.now() }); }
  });
  SOJ.chatRef = SOJ.fb.rtdb.ref('so_chat/' + s.id).limitToLast(30);
  SOJ.chatRef.on('value', snap => {
    const v = snap.val() || {};
    SOJ.chat[s.id] = Object.values(v).sort((a, b) => a.ts - b.ts);
    if (soJamCur()) soJamRenderChat(soJamCur());
  });
}
function soJamRequestJoin(id) {
  const s = SOJ.sessions.find(x => x.id === id); if (!s) return;
  if (s.members.includes(SOJ.me.uid)) { soJamEnter(id); return; }
  const needsVote = (s.policy === 'locked') || (s.policy === 'vote' && s.door === 'recording');
  if (!needsVote) { s.members.push(SOJ.me.uid); soJamSaveLocal(); soJamSessionWrite(s); soJamEnter(id); toast('You walked right in'); return; }
  if ((s.joinReq || []).find(r => r.uid === SOJ.me.uid)) { toast('Already knocking…'); return; }
  s.joinReq = s.joinReq || []; s.joinReq.push({ uid: SOJ.me.uid, votes: {} });
  soJamSaveLocal(); soJamSessionWrite(s); renderJam();
  toast('Knock knock… members are voting');
}
function soJamCastVote(s, reqUid, yes) {
  const r = (s.joinReq || []).find(r => r.uid === reqUid); if (!r || !s.members.includes(SOJ.me.uid)) return;
  r.votes[SOJ.me.uid] = !!yes;
  soJamSessionWrite(s);
  const ms = s.members, yesN = ms.filter(m => r.votes[m]).length, noN = ms.filter(m => r.votes[m] === false).length, voted = yesN + noN;
  let done = null;
  if (yesN > ms.length / 2) done = true; else if (noN >= ms.length / 2) done = false;
  else if (voted === ms.length) { done = yesN === noN ? !!r.votes[s.creator] : yesN > noN; }
  if (done === true) { s.members.push(reqUid); s.joinReq = s.joinReq.filter(x => x.uid !== reqUid); toast(soJamPersonName(reqUid) + ' was voted in'); }
  else if (done === false) { s.joinReq = s.joinReq.filter(x => x.uid !== reqUid); toast('The room voted no this time'); }
  soJamSaveLocal(); soJamSessionWrite(s); renderJam();
}
function soJamChatPush(m) {
  const s = soJamCur(); if (!s) return;
  if (SOJ.mode === 'live' && SOJ.fb) { SOJ.fb.rtdb.ref('so_chat/' + s.id).push(m); return; }
  SOJ.chat[s.id] = SOJ.chat[s.id] || []; SOJ.chat[s.id].push(m);
  try { localStorage.setItem('so-chat-' + s.id, JSON.stringify(SOJ.chat[s.id].slice(-30))); } catch (e) {}
  soJamRenderChat(s);
}
function soJamLeave() {
  if (SOJ.unsub) { SOJ.unsub(); SOJ.unsub = null; }
  if (SOJ.chatRef) { SOJ.chatRef.off(); SOJ.chatRef = null; }
  if (SOJ.presRef) { SOJ.presRef.off(); SOJ.presRef = null; }
  clearInterval(SOJ.pollTimer);
  SOJ.session = null; SOJ.presence = [];
  renderJam();
}

/* ================= 8. Shared link (mobile "Send to Desktop") ================= */
/* LZString decompressFromEncodedURIComponent — standard algorithm. The mobile
   app compresses {v:7, t:tempo, tr:[{n:trackId, s:sound, p:'0101…'}]}. */
const SO_LZ_URI = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+-$';
function soLzDecompress(length, resetValue, getNextValue) {
  const dictionary = [];
  let next = 0, enlargeIn = 4, dictSize = 4, numBits = 3, entry = '', result = [], i, w, bits, resb, maxpower, power, c;
  const data = { val: getNextValue(0), position: resetValue, index: 1 };
  for (i = 0; i < 3; i++) dictionary[i] = i;
  const readBits = num => {
    let res = 0, p = 1;
    while (p !== Math.pow(2, num)) {
      resb = data.val & data.position;
      data.position >>= 1;
      if (data.position === 0) { data.position = resetValue; data.val = getNextValue(data.index++); }
      res |= (resb > 0 ? 1 : 0) * p; p <<= 1;
    }
    return res;
  };
  bits = readBits(2);
  switch (next = bits) {
    case 0: c = String.fromCharCode(readBits(8)); break;
    case 1: c = String.fromCharCode(readBits(16)); break;
    case 2: return '';
  }
  dictionary[3] = c; w = c; result.push(c);
  while (true) {
    if (data.index > length) return '';
    c = readBits(numBits);
    switch (c) {
      case 0: dictionary[dictSize++] = String.fromCharCode(readBits(8)); c = dictSize - 1; enlargeIn--; break;
      case 1: dictionary[dictSize++] = String.fromCharCode(readBits(16)); c = dictSize - 1; enlargeIn--; break;
      case 2: return result.join('');
    }
    if (enlargeIn === 0) { enlargeIn = Math.pow(2, numBits); numBits++; }
    if (dictionary[c]) { entry = dictionary[c]; }
    else if (c === dictSize) { entry = w + w.charAt(0); }
    else { return null; }
    result.push(entry);
    dictionary[dictSize++] = w + entry.charAt(0);
    enlargeIn--;
    w = entry;
    if (enlargeIn === 0) { enlargeIn = Math.pow(2, numBits); numBits++; }
  }
}
function soLzDecompressFromEncodedURIComponent(input) {
  if (input == null) return '';
  if (input === '') return null;
  input = input.replace(/ /g, '+');
  return soLzDecompress(input.length, 32, index => SO_LZ_URI.indexOf(input.charAt(index)));
}
SO.lzDecompress = soLzDecompressFromEncodedURIComponent;
function soLoadSharedHash() {
  const h = location.hash || '';
  if (!h.startsWith('#v7=')) return;
  try {
    const raw = soLzDecompressFromEncodedURIComponent(h.slice(4));
    if (!raw) return;
    const data = JSON.parse(raw);
    if (data.v !== 7 || !Array.isArray(data.tr)) return;
    if (typeof data.t === 'number') { bpm = soClamp(Math.round(data.t), 60, 200); const b = $('#bpm'); if (b) b.value = bpm; }
    data.tr.forEach(tr => {
      const idx = trackDefs.findIndex(t => t.id === tr.n);
      if (idx < 0) return;
      const bits = String(tr.p || '');
      for (let s = 0; s < 16 && s < bits.length; s++) pattern[idx][s] = bits[s] === '1' ? 1 : 0;
      if (typeof tr.s === 'number') sounds[idx] = tr.s;
    });
    renderSequencer();
    toast('Shared pattern loaded');
  } catch (e) { console.warn('bad share link', e); }
}


/* ================= 5. Little Hands — family jam mode (Vibe Zoo prototype) =================
   ON by default: every key on the strip plays a note in the current
   key/scale (black-key positions snap to the nearest in-key note instead
   of triggering anything else), and effect controls (FX buttons, plugin
   slots/pickers) are locked so casual taps can't open them. A deliberate
   two-second hold on the mode button unlocks effects and true chromatic
   keys; the same hold re-locks. Mode state syncs in Jam like sections. */
let soLittleHands = true;
let soLhVoice = 'soft_keys';
try { soLhVoice = localStorage.getItem('so-lh-voice') || 'soft_keys'; } catch (e) {}
let soLhLastNote = null;
let soLhLastRaw = -1, soLhLastAt = 0;
function soLhIntervals() {
  const sc = soScaleIntervals();
  // Chromatic has wrong notes by definition — little hands falls back to
  // pentatonic major in the current key so no tap can clash.
  return sc.length === 12 ? SO_SCALES['Pentatonic Major'] : sc;
}
function soLhNote(rawIdx) {
  if (!soLittleHands) {
    if (typeof soStayMapNote === 'function') {
      const mapped = soStayMapNote(rawIdx);
      return mapped === null ? -1 : mapped; // strict: blocked
    }
    return rawIdx;
  }
  const ivs = soLhIntervals();
  let best = rawIdx, bd = 1e9;
  for (let o = -1; o <= 2; o++) for (const iv of ivs) {
    const cand = soKeyRoot + iv + o * 12, d = Math.abs(cand - rawIdx);
    if (cand >= 0 && cand < NOTES && d < bd) { bd = d; best = cand; }
  }
  return soClamp(best, 0, NOTES - 1);
}
async function soLhPlay(rawIdx) {
  /* Black keys play their exact pitch. Little Hands snapping remapped
     them to neighbouring white notes, so black notes never sounded
     and the keys felt dead (Kyle, Dec 26). White keys keep the
     in-key snap; a black key is a deliberate tap. */
  const nowMs = performance.now();
  if (soLhLastRaw === rawIdx && nowMs - soLhLastAt < 70) return rawIdx;
  soLhLastRaw = rawIdx; soLhLastAt = nowMs;
  const isBlack = [1, 3, 6, 8, 10].includes(((rawIdx % 12) + 12) % 12);
  const note = isBlack ? rawIdx : soLhNote(rawIdx);
  if (note < 0) return rawIdx;
  soLhLastNote = note;
  await initAudio();
  if (audioCtx && soLittleHands && soLhVoice !== 'track' && SO_VOICE_BY_ID[soLhVoice] && tracks[currentPianoTrack]) {
    /* Gentle default: Little Hands never blasts the harsh classic synth. */
    const freq = 440 * Math.pow(2, (60 + note - 69) / 12);
    soRegisterVoice(currentPianoTrack, soRenderVoice(audioCtx, tracks[currentPianoTrack].input,
      SO_VOICE_BY_ID[soLhVoice], freq, audioCtx.currentTime, soDynVel(0.75), 1.2, null));
  } else if (audioCtx) playSynthNote(currentPianoTrack, note, audioCtx.currentTime, soDynVel(0.75), 2);
  const el = document.querySelector('#soLhKeys [data-note="' + rawIdx + '"]');
  if (el) { el.classList.add('so-lh-hit'); setTimeout(() => el.classList.remove('so-lh-hit'), 180); }
  return note;
}
function soSetLittleHands(on) {
  soLittleHands = !!on;
  document.body.classList.toggle('so-lh-locked', soLittleHands);
  const btn = $('#soLhBtn');
  if (btn) {
    btn.setAttribute('aria-pressed', String(soLittleHands));
    btn.title = soLittleHands ? 'Little Hands on — hold to unlock effects' : 'Effects unlocked — hold to re-lock';
    btn.querySelector('.so-lh-lock').innerHTML = soLittleHands
      ? '<rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>'
      : '<rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V7a4 4 0 0 1 7.7-1.5"/>';
  }
  soRenderLhKeys();
}
function soRenderLhKeys() {
  const wrap = $('#soLhKeys'); if (!wrap) return;
  wrap.innerHTML = '';
  const whites = [], blacks = [];
  for (let n = 0; n < NOTES; n++) ([1, 3, 6, 8, 10].includes(n % 12) ? blacks : whites).push(n);
  const wPct = 100 / whites.length;
  whites.forEach((n, i) => {
    const k = document.createElement('button');
    k.className = 'so-lh-key so-lh-white';
    k.dataset.note = n;
    k.style.left = (i * wPct) + '%'; k.style.width = wPct + '%';
    k.setAttribute('aria-label', SO_NOTES12[n % 12] + (4 + Math.floor(n / 12)));
    k.innerHTML = '<span>' + SO_NOTES12[n % 12] + '</span>';
    soLhBindKey(k, n);
    wrap.appendChild(k);
  });
  blacks.forEach(n => {
    const wi = whites.filter(w => w < n).length;
    const k = document.createElement('button');
    k.className = 'so-lh-key so-lh-black' + (soLittleHands ? ' so-lh-musical' : '');
    k.dataset.note = n;
    k.style.left = 'calc(' + (wi * wPct) + '% - ' + (wPct * 0.32) + '%)';
    k.style.width = (wPct * 0.64) + '%';
    k.setAttribute('aria-label', SO_NOTES12[n % 12] + (4 + Math.floor(n / 12)));
    soLhBindKey(k, n);
    wrap.appendChild(k);
  });
}
function soLhBindKey(k, n) {
  k.addEventListener('pointerdown', e => {
    e.preventDefault();
    /* Release implicit touch capture so sliding across keys fires
       pointerenter on neighbours (glissando); each pointer is
       independent, so black+white multi-touch works. */
    try { k.releasePointerCapture(e.pointerId); } catch (err) {}
    soLhPlay(n);
  });
  k.addEventListener('pointerenter', e => {
    if (e.buttons > 0) soLhPlay(n);
  });
}
function soBuildLittleHands() {
  const anchor = $('#stepsIndicator'); if (!anchor || $('#soLittleHands')) return;
  const style = document.createElement('style');
  style.textContent =
    '#soLhKeys{position:relative;height:104px;touch-action:none;-webkit-user-select:none;user-select:none;-webkit-touch-callout:none}' +
    '.so-lh-key{position:absolute;top:0;padding:0;cursor:pointer;-webkit-tap-highlight-color:transparent}' +
    '.so-lh-white{height:100%;background:linear-gradient(to bottom,#fafafa,#d4d4d8);border:1px solid #a1a1aa;border-radius:0 0 6px 6px;color:#52525b;display:flex;align-items:flex-end;justify-content:center}' +
    '.so-lh-white span{font-size:9px;font-family:monospace;padding-bottom:4px;pointer-events:none}' +
    '.so-lh-black{height:62%;background:linear-gradient(to bottom,#27272a,#09090b);border:1px solid #000;border-radius:0 0 5px 5px;z-index:2}' +
    '.so-lh-black.so-lh-musical{background:linear-gradient(to bottom,#134e4a,#042f2e);border-color:#115e59}' +
    '.so-lh-key.so-lh-hit{filter:brightness(1.35)}' +
    '#soLhBtn{position:relative;--lh-p:0}' +
    '#soLhBtn::before{content:"";position:absolute;inset:-3px;border-radius:10px;padding:2px;background:conic-gradient(#2dd4bf calc(var(--lh-p)*1turn),transparent 0);-webkit-mask:linear-gradient(#000 0 0) content-box,linear-gradient(#000 0 0);-webkit-mask-composite:xor;mask-composite:exclude;pointer-events:none}' +
    'body.so-lh-locked .inline-plugin-btn,body.so-lh-locked .plugin-slot,body.so-lh-locked #builtinList button,body.so-lh-locked #loadWasmBtn,body.so-lh-locked #openRack{opacity:.3;pointer-events:none}';
  document.head.appendChild(style);
  const panel = document.createElement('div');
  panel.id = 'soLittleHands';
  panel.className = 'mb-3 p-3 rounded-2xl bg-zinc-950/70 border border-zinc-900';
  panel.innerHTML =
    '<div class="flex items-center gap-2 mb-2">' +
      '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#2dd4bf" stroke-width="2" stroke-linecap="round"><path d="M18 11V6.5a1.5 1.5 0 0 0-3 0V11m0-5.5v-2a1.5 1.5 0 0 0-3 0V11m0-7.5a1.5 1.5 0 0 0-3 0V12m6-1a1.5 1.5 0 0 1 3 0v3c0 3.5-2.5 6-6 6s-5-1.8-6.6-4.6L4 12.6c-.4-.8.1-1.6.9-1.8.6-.1 1.2.2 1.5.7L8 14V6"/></svg>' +
      '<h3 class="font-semibold text-sm">Little Hands</h3>' +
      '<span id="soLhKeyName" class="text-[11px] mono text-teal-300"></span>' +
      '<select id="soLhVoice" aria-label="Little Hands sound" class="h-8 px-2 rounded-lg bg-zinc-900 border border-zinc-800 text-xs">' +
        [['soft_keys','Soft Keys'],['music_box','Music Box'],['kalimba','Kalimba'],['velvet_piano','Velvet Piano'],['rhodes_glow','Rhodes Glow'],['track','Track voice']]
          .map(([v,l]) => '<option value="' + v + '">' + l + '</option>').join('') +
      '</select>' +
      '<div class="flex-1"></div>' +
      '<button id="soLhBtn" class="h-8 w-8 grid place-items-center rounded-lg bg-zinc-900 border border-zinc-800" aria-label="Hold to unlock effects">' +
        '<svg class="so-lh-lock" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"></svg>' +
      '</button>' +
    '</div>' +
    '<div id="soLhKeys"></div>';
  anchor.parentNode.insertBefore(panel, anchor);
  const updKeyName = () => {
    const el = $('#soLhKeyName'); if (!el) return;
    const sc = $('#scale') ? $('#scale').value : 'Chromatic';
    el.textContent = SO_NOTES12[soKeyRoot] + ' ' + (sc === 'Chromatic' ? 'Pentatonic' : sc);
  };
  updKeyName();
  const lhVoiceSel = $('#soLhVoice');
  if (lhVoiceSel) {
    lhVoiceSel.value = soLhVoice;
    lhVoiceSel.onchange = () => { soLhVoice = lhVoiceSel.value; try { localStorage.setItem('so-lh-voice', soLhVoice); } catch (e) {} soLhPlay(12); };
  }
  const scaleSel = $('#scale'); if (scaleSel) scaleSel.addEventListener('change', () => { updKeyName(); soRenderLhKeys(); });
  const keySel = $('#soKey'); if (keySel) keySel.addEventListener('change', () => { updKeyName(); soRenderLhKeys(); });

  // Two-second hold to unlock / re-lock, ring fills while holding.
  const btn = $('#soLhBtn');
  let holdStart = 0, holdRaf = 0;
  const stopHold = () => { cancelAnimationFrame(holdRaf); holdStart = 0; btn.style.setProperty('--lh-p', 0); };
  const tick = () => {
    if (!holdStart) return;
    const p = (performance.now() - holdStart) / 2000;
    btn.style.setProperty('--lh-p', Math.min(p, 1));
    if (p >= 1) { stopHold(); soSetLittleHands(!soLittleHands); toast(soLittleHands ? 'Little Hands on' : 'Effects unlocked'); return; }
    holdRaf = requestAnimationFrame(tick);
  };
  btn.addEventListener('pointerdown', e => { e.preventDefault(); try { btn.setPointerCapture(e.pointerId); } catch (err) {} holdStart = performance.now(); holdRaf = requestAnimationFrame(tick); });
  ['pointerup', 'pointercancel'].forEach(ev => btn.addEventListener(ev, stopHold));
  btn.addEventListener('keydown', e => { if ((e.key === 'Enter' || e.key === ' ') && !e.repeat && !holdStart) { e.preventDefault(); holdStart = performance.now(); holdRaf = requestAnimationFrame(tick); } });
  btn.addEventListener('keyup', stopHold);
  btn.addEventListener('click', e => e.preventDefault());

  // Belt and braces: locked effect controls swallow clicks even if a
  // re-render drops the CSS lock for a frame.
  document.addEventListener('click', e => {
    if (!soLittleHands) return;
    if (e.target.closest('.inline-plugin-btn, .plugin-slot, #builtinList button, #loadWasmBtn, #openRack, #soPedalboard button, #soPedalboard select, #soPedalboard input')) {
      e.preventDefault(); e.stopPropagation();
    }
  }, true);

  soSetLittleHands(true);
}
SO.littleHands = () => soLittleHands;
SO.lhNote = soLhNote;
SO.lhPlay = (...a) => soLhPlay(...a);
SO.lhLastNote = () => soLhLastNote;
SO.setLittleHands = soSetLittleHands;

/* ================= 6. Editing toolbar — tools, selection, bend, view =================
   One tool strip shared by piano roll + sequencer. Draw (host behavior),
   Select (rectangle; button click cycles plain / + add / − subtract),
   Move, Bend (draw-curve lane under the piano roll), Erase, Duplicate
   (drag a selection to copy it where dropped). No copy/paste.
   Selection is local-only (never synced through Jam); bend curves sync
   with Jam and persist in the project save. View: zoom in/out/fit/
   selection per surface, UI scale synced with the zoom pill, pinch and
   Ctrl/Cmd+wheel zoom. */
let soTool = 'draw';            // draw | select | move | bend | erase | duplicate
let soSelectMode = 0;           // 0 plain, 1 add (+), 2 subtract (−)
let soPianoSel = new Set();     // note object refs, current track only
let soDrumSel = new Set();      // "track:step" keys, active pads only
let soActiveTab = 'seq';
let soBend = {};                // trackId -> [{s: step, v: semitones}] sorted
let soSchedStep = null;         // step being scheduled (bend lookup)
let soPianoZoom = 1, soSeqZoom = 1;
const SO_BEND_RANGE = 2;        // ± semitones

function soBendSerialize() {
  const out = {};
  for (const id of SO_SYNTH_IDS) if (soBend[id] && soBend[id].length) out[id] = soBend[id].map(p => ({ s: p.s, v: p.v }));
  return out;
}
function soBendLoad(data) {
  soBend = {};
  if (data && typeof data === 'object') {
    for (const id of SO_SYNTH_IDS) {
      if (!Array.isArray(data[id])) continue;
      soBend[id] = data[id]
        .filter(p => p && isFinite(p.s) && isFinite(p.v))
        .map(p => ({ s: soClamp(+p.s, 0, 127), v: soClamp(+p.v, -SO_BEND_RANGE, SO_BEND_RANGE) }))
        .sort((a, b) => a.s - b.s);
      if (!soBend[id].length) delete soBend[id];
    }
  }
  soBendLaneRefresh();
}
function soBendValueAt(trackId, step) {
  const pts = soBend[trackId];
  if (!pts || !pts.length) return 0;
  if (step <= pts[0].s) { // ramp in from 0 over the step before the curve
    const d = pts[0].s - step;
    return d >= 1 ? 0 : pts[0].v * (1 - d);
  }
  const last = pts[pts.length - 1];
  if (step >= last.s) {
    const d = step - last.s;
    return d >= 1 ? 0 : last.v * (1 - d);
  }
  for (let i = 1; i < pts.length; i++) {
    if (step <= pts[i].s) {
      const a = pts[i - 1], b = pts[i];
      const t = b.s === a.s ? 1 : (step - a.s) / (b.s - a.s);
      return a.v + (b.v - a.v) * t;
    }
  }
  return 0;
}
/* Detune curve for one sounding note: [[secondsFromStart, cents], ...]
   or null when the curve is flat zero across the note. */
function soBendCurveFor(trackId, lenSteps) {
  if (!soBend[trackId] || !soBend[trackId].length) return null;
  const start = soSchedStep !== null ? soSchedStep : (isPlaying ? currentStep : null);
  if (start === null) return null;
  const secPerStep = 60 / bpm / 4;
  const span = Math.max(1, lenSteps || 1) + 1;
  const pts = [];
  let any = false;
  for (let d = 0; d <= span + 0.001; d += 0.25) {
    const v = soBendValueAt(trackId, start + d);
    if (Math.abs(v) > 0.005) any = true;
    pts.push([d * secPerStep, v * 100]);
  }
  return any ? pts : null;
}
const _soScheduleStep = scheduleStep;
scheduleStep = function (step, time, mode) {
  soSchedStep = ((step % 128) + 128) % 128;
  try { _soScheduleStep(step, time, mode); } finally { soSchedStep = null; }
};

/* ---------- toolbar DOM ---------- */
const SO_TOOL_DEFS = [
  ['draw', 'Draw', '<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/>'],
  ['select', 'Select', '<rect x="4" y="4" width="16" height="16" rx="1" stroke-dasharray="4 3"/>'],
  ['move', 'Move', '<path d="M12 3v18M3 12h18"/><path d="m8 7 4-4 4 4M8 17l4 4 4-4M7 8l-4 4 4 4M17 8l4 4-4 4"/>'],
  ['bend', 'Bend', '<path d="M3 17c5 0 6-10 10-10 3 0 5 3 8 3"/><path d="M3 21h18" stroke-dasharray="3 3"/>'],
  ['erase', 'Erase', '<path d="m7 21-4.3-4.3a2.4 2.4 0 0 1 0-3.4l9.6-9.6a2.4 2.4 0 0 1 3.4 0l5.6 5.6a2.4 2.4 0 0 1 0 3.4L13 21"/><path d="M22 21H7"/><path d="m5 11 9 9"/>'],
  ['duplicate', 'Duplicate', '<rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>'],
];
function soToolBtn(id, label, icon) {
  return '<button data-so-tool="' + id + '" title="' + label + '" aria-pressed="false" class="so-tool-btn relative h-8 px-2 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-xs flex items-center gap-1.5 transition">' +
    '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' + icon + '</svg>' +
    '' +
    (id === 'select' ? '<span id="soSelectBadge" class="absolute -top-1.5 -right-1.5 min-w-[16px] h-4 px-0.5 rounded-full bg-amber-500 text-black text-[11px] font-bold leading-4 text-center hidden"></span>' : '') +
    '</button>';
}
function soBuildToolbar() {
  if ($('#soToolbar')) return;
  const style = document.createElement('style');
  style.textContent =
    '.so-tool-btn.so-on{background:#065f46;border-color:#10b981;color:#ecfdf5}' +
    '.so-tool-btn:disabled{opacity:.35;pointer-events:none}' +
    '.so-view-btn:disabled{opacity:.35;pointer-events:none}' +
    '#pianoGrid .piano-note.so-sel{outline:2px solid #fbbf24;outline-offset:0;background:rgba(251,191,36,.92)!important;z-index:6}' +
    '#sequencer .pad.so-sel{outline:2px solid #fbbf24;outline-offset:-2px;z-index:3}' +
    '.so-rect{position:fixed;z-index:60;border:1.5px dashed #fbbf24;background:rgba(251,191,36,.14);pointer-events:none}' +
    '#soBendCanvas{touch-action:none;cursor:crosshair;display:block}' +
    '#pianoGrid{touch-action:auto}' +
    'body.so-tool-edit #pianoGrid{touch-action:none}';
  document.head.appendChild(style);

  const nav = document.querySelector('.tab-btn');
  const headerRow = nav ? nav.closest('div.flex') : null;
  const bar = document.createElement('div');
  bar.id = 'soToolbar';
  bar.className = 'flex items-center gap-1.5 px-2 sm:px-3 pb-2 flex-wrap';
  bar.innerHTML =
    '<div class="flex items-center gap-1 p-1 bg-zinc-950 rounded-xl border border-zinc-900" role="toolbar" aria-label="Editing tools">' +
      SO_TOOL_DEFS.map(d => soToolBtn(d[0], d[1], d[2])).join('') +
    '</div>' +
    '<div id="soSelActions" class="hidden items-center gap-1 p-1 bg-amber-950/40 rounded-xl border border-amber-900/50">' +
      '<span id="soSelCount" class="text-[11px] mono text-amber-300 px-1"></span>' +
      '<button data-so-act="delete" class="h-8 px-2 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-xs">Delete</button>' +
      '<button data-so-act="quantize" class="h-8 px-2 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-xs">Quantize</button>' +
      '<button data-so-act="transpose-down" title="Transpose down" class="h-8 px-2 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-xs">Transpose −</button>' +
      '<button data-so-act="transpose-up" title="Transpose up" class="h-8 px-2 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-xs">+</button>' +
      '<button data-so-act="bend-reset" class="h-8 px-2 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-xs">Bend reset</button>' +
    '</div>' +
    '<div class="flex-1"></div>' +
    '<div class="flex items-center gap-1 p-1 bg-zinc-950 rounded-xl border border-zinc-900" aria-label="View">' +
      '<button data-so-view="out" title="Zoom out" class="so-view-btn h-8 w-8 grid place-items-center rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-800"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="m21 21-4.3-4.3M8 11h6"/></svg></button>' +
      '<button data-so-view="in" title="Zoom in" class="so-view-btn h-8 w-8 grid place-items-center rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-800"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="m21 21-4.3-4.3M11 8v6M8 11h6"/></svg></button>' +
      '<button data-so-view="fit" title="Zoom to fit" class="so-view-btn h-8 px-2 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-xs flex items-center gap-1"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M8 3H5a2 2 0 0 0-2 2v3M16 3h3a2 2 0 0 1 2 2v3M8 21H5a2 2 0 0 1-2-2v-3M16 21h3a2 2 0 0 0 2-2v-3"/></svg></button>' +
      '<button data-so-view="selection" id="soZoomSelBtn" title="Zoom to selection" class="so-view-btn h-8 px-2 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-xs flex items-center gap-1"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><rect x="7" y="7" width="10" height="10" rx="1" stroke-dasharray="3 2"/><path d="M3 8V5a2 2 0 0 1 2-2h3M16 3h3a2 2 0 0 1 2 2v3M21 16v3a2 2 0 0 1-2 2h-3M8 21H5a2 2 0 0 1-2-2v-3"/></svg></button>' +
      '<div class="w-px h-5 bg-zinc-800 mx-0.5"></div>' +
      '<span class="text-[10px] text-zinc-500 uppercase px-0.5 hidden sm:inline">UI</span>' +
      '<button data-so-ui="down" title="Interface smaller" class="so-view-btn h-8 w-7 grid place-items-center rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-sm">−</button>' +
      '<span id="soUiScaleLabel" class="text-[11px] mono text-zinc-300 w-10 text-center">100%</span>' +
      '<button data-so-ui="up" title="Interface bigger" class="so-view-btn h-8 w-7 grid place-items-center rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-sm">+</button>' +
    '</div>';
  if (headerRow && headerRow.parentNode) headerRow.parentNode.insertBefore(bar, headerRow.nextSibling);
  else document.body.prepend(bar);

  bar.querySelectorAll('[data-so-tool]').forEach(b => b.onclick = () => soToolButton(b.dataset.soTool));
  bar.querySelectorAll('[data-so-act]').forEach(b => b.onclick = () => soSelectionAction(b.dataset.soAct));
  bar.querySelectorAll('[data-so-view]').forEach(b => b.onclick = () => soViewAction(b.dataset.soView));
  bar.querySelectorAll('[data-so-ui]').forEach(b => b.onclick = () => soUiScale(b.dataset.soUi === 'up' ? 0.1 : -0.1));
  $$('.tab-btn').forEach(b => b.addEventListener('click', () => {
    soActiveTab = b.dataset.tab;
    if (soActiveTab === 'seq' && soTool === 'bend') soSetTool('draw');
    soRefreshToolbar();
    if (soActiveTab === 'piano') soBendLaneRefresh();
  }));
  const trackSel = $('#pianoTrackSelect');
  if (trackSel) trackSel.addEventListener('change', () => { soPianoSel.clear(); soRefreshSelection(); soBendLaneRefresh(); });
  soRefreshToolbar();
}
function soToolButton(id) {
  if (id === 'select' && soTool === 'select') {
    soSelectMode = (soSelectMode + 1) % 3; // plain -> + add -> − subtract -> plain
    soRefreshToolbar();
    return;
  }
  soSetTool(id);
}
function soSetTool(id) {
  soTool = id;
  if (id === 'select') soSelectMode = 0;
  document.body.classList.toggle('so-tool-edit', id !== 'draw');
  soRefreshToolbar();
  soBendLaneRefresh();
}
function soRefreshToolbar() {
  $$('#soToolbar [data-so-tool]').forEach(b => {
    const on = b.dataset.soTool === soTool;
    b.classList.toggle('so-on', on);
    b.setAttribute('aria-pressed', String(on));
    if (b.dataset.soTool === 'bend') b.disabled = soActiveTab === 'seq';
  });
  const badge = $('#soSelectBadge');
  if (badge) {
    badge.textContent = soSelectMode === 1 ? '+' : soSelectMode === 2 ? '−' : '';
    badge.classList.toggle('hidden', !(soTool === 'select' && soSelectMode !== 0));
  }
  const lbl = $('#soUiScaleLabel');
  if (lbl && typeof soZoom !== 'undefined') lbl.textContent = Math.round(soZoom * 100) + '%';
  soRefreshSelection();
}
function soUiScale(delta) {
  if (typeof soZoom === 'undefined' || typeof soApplyZoom !== 'function') return;
  soZoom = Math.min(1.5, Math.max(0.5, +(soZoom + delta).toFixed(2)));
  soApplyZoom();
  soRefreshToolbar();
}
/* ---------- selection state + actions ---------- */
function soSelSurface() {
  if (soActiveTab === 'piano' && soPianoSel.size) return 'piano';
  if (soActiveTab === 'seq' && soDrumSel.size) return 'drums';
  if (soPianoSel.size) return 'piano';
  if (soDrumSel.size) return 'drums';
  return null;
}
function soRefreshSelection() {
  const wrap = $('#soSelActions');
  const surface = soSelSurface();
  const count = surface === 'piano' ? soPianoSel.size : surface === 'drums' ? soDrumSel.size : 0;
  if (wrap) {
    wrap.classList.toggle('hidden', !count);
    wrap.classList.toggle('flex', !!count);
    const c = $('#soSelCount');
    if (c) c.textContent = count ? count + ' selected' : '';
    const br = wrap.querySelector('[data-so-act="bend-reset"]');
    if (br) { br.disabled = surface !== 'piano'; br.style.opacity = surface === 'piano' ? '' : '.35'; }
  }
  const zs = $('#soZoomSelBtn');
  if (zs) zs.disabled = !count;
}
function soClearSelection() {
  soPianoSel.clear(); soDrumSel.clear();
  drawPianoNotes(); soMarkDrumSelection(); soRefreshSelection();
}
function soSelectionAction(act) {
  const surface = soSelSurface();
  if (!surface) return;
  if (act === 'delete') {
    if (surface === 'piano') {
      pianoPattern = pianoPattern.filter(p => !soPianoSel.has(p));
      soPianoSel.clear(); drawPianoNotes();
    } else {
      soDrumSel.forEach(k => { const [t, s] = k.split(':').map(Number); pattern[t][s] = 0; });
      soDrumSel.clear(); renderSequencer();
    }
  } else if (act === 'quantize') {
    if (surface === 'piano') {
      const g = soQuantGrid();
      if (!g) { toast('Pick a quantize grid first'); return; }
      soPianoSel.forEach(p => { p.step = soQuantizeStep(p.step); });
      soDedupePiano(); drawPianoNotes();
    } else toast('Already on the grid');
  } else if (act === 'transpose-up' || act === 'transpose-down') {
    const d = act === 'transpose-up' ? 1 : -1;
    soNudgeSelection(0, d);
  } else if (act === 'bend-reset') {
    if (surface !== 'piano' || !soPianoSel.size) return;
    const steps = [...soPianoSel].map(p => [p.step, p.step + (p.len || 1)]);
    const lo = Math.min(...steps.map(s => s[0])), hi = Math.max(...steps.map(s => s[1]));
    const pts = soBend[currentPianoTrack] || [];
    soBend[currentPianoTrack] = pts.filter(p => p.s < lo || p.s > hi);
    if (!soBend[currentPianoTrack].length) delete soBend[currentPianoTrack];
    soBendLaneRefresh();
    toast('Bend cleared');
  }
  soRefreshSelection();
}
function soDedupePiano() {
  const seen = new Set();
  pianoPattern = pianoPattern.filter(p => {
    const k = p.track + ':' + p.step + ':' + p.note;
    if (seen.has(k) && !soPianoSel.has(p)) return false;
    if (seen.has(k)) return false;
    seen.add(k); return true;
  });
  soPianoSel = new Set([...soPianoSel].filter(p => pianoPattern.includes(p)));
}
function soNudgeSelection(dStep, dNote) {
  const surface = soSelSurface();
  if (!surface) return;
  if (surface === 'piano') {
    soPianoSel.forEach(p => {
      p.step = soClamp(p.step + dStep, 0, 127);
      p.note = soClamp(p.note + dNote, 0, NOTES - 1);
      if (dNote && soSnap) p.note = soNearestScaleNote(p.note);
    });
    soDedupePiano(); drawPianoNotes();
  } else {
    const entries = [...soDrumSel].map(k => { const [t, s] = k.split(':').map(Number); return { t, s, v: pattern[t][s] }; });
    entries.forEach(e => { pattern[e.t][e.s] = 0; });
    soDrumSel.clear();
    entries.forEach(e => {
      const t = soClamp(e.t - dNote, 0, 14), s = soClamp(e.s + dStep, 0, 127);
      pattern[t][s] = e.v; soDrumSel.add(t + ':' + s);
    });
    renderSequencer();
  }
  soRefreshSelection();
}

/* ---------- piano roll tools ---------- */
function soPianoPos(e) {
  const rect = pianoGrid.getBoundingClientRect();
  const x = (e.clientX - rect.left) / soPianoZoom;
  const y = (e.clientY - rect.top) / soPianoZoom;
  return { stepFloat: x / 40 + patternPage * 16, noteFloat: NOTES - 1 - y / 20, x, y };
}
function soPianoNoteAt(pos) {
  const step = Math.floor(pos.stepFloat), note = Math.round(pos.noteFloat);
  return pianoPattern.find(p => p.track === currentPianoTrack && p.note === note && step >= p.step && step < p.step + (p.len || 1)) || null;
}
function soApplyRectSelection(surface, found, mode) {
  if (surface === 'piano') {
    if (mode === 0) soPianoSel = new Set(found);
    else if (mode === 1) found.forEach(p => soPianoSel.add(p));
    else found.forEach(p => soPianoSel.delete(p));
    soDrumSel.clear();
    drawPianoNotes();
  } else {
    if (mode === 0) soDrumSel = new Set(found);
    else if (mode === 1) found.forEach(k => soDrumSel.add(k));
    else found.forEach(k => soDrumSel.delete(k));
    soPianoSel.clear();
    soMarkDrumSelection();
  }
  soRefreshSelection();
}
function soRectEl() {
  let el = $('#soRectBox');
  if (!el) { el = document.createElement('div'); el.id = 'soRectBox'; el.className = 'so-rect'; document.body.appendChild(el); }
  return el;
}
function soShowRect(x0, y0, x1, y1) {
  const el = soRectEl();
  el.style.display = 'block';
  el.style.left = Math.min(x0, x1) + 'px'; el.style.top = Math.min(y0, y1) + 'px';
  el.style.width = Math.abs(x1 - x0) + 'px'; el.style.height = Math.abs(y1 - y0) + 'px';
}
function soHideRect() { const el = $('#soRectBox'); if (el) el.style.display = 'none'; }

let soDrag = null;
function soPianoPointerDown(e) {
  if (e.button !== undefined && e.button !== 0) return;
  const shiftMode = e.shiftKey ? 1 : e.altKey ? 2 : null;
  if (soTool === 'draw' && shiftMode === null) return; // host draw/resize untouched
  if (e.target.dataset && e.target.dataset.resizeStep && soTool === 'draw') return;
  e.preventDefault(); e.stopPropagation();
  try { pianoGrid.setPointerCapture(e.pointerId); } catch (err) {}
  const pos = soPianoPos(e);
  const note = soPianoNoteAt(pos);
  const mode = shiftMode !== null ? shiftMode : soSelectMode;
  soDrag = { surface: 'piano', x0: e.clientX, y0: e.clientY, pos0: pos, moved: false, mode, kind: 'rect' };
  if (shiftMode === null && soTool === 'erase') {
    soDrag.kind = 'erase';
    if (note) { pianoPattern = pianoPattern.filter(p => p !== note); soPianoSel.delete(note); drawPianoNotes(); soRefreshSelection(); }
  } else if (shiftMode === null && (soTool === 'move' || soTool === 'duplicate' || (soTool === 'select' && note && soPianoSel.has(note)))) {
    if (note) {
      if (!soPianoSel.has(note)) { soPianoSel = new Set([note]); soDrumSel.clear(); }
      soDrag.kind = soTool === 'duplicate' ? 'duplicate' : 'move';
      soDrag.orig = [...soPianoSel].map(p => ({ p, step: p.step, note: p.note }));
      if (soDrag.kind === 'duplicate') {
        soDrag.clones = soDrag.orig.map(o => {
          const c = Object.assign({}, o.p);
          pianoPattern.push(c);
          return { p: c, step: o.step, note: o.note };
        });
        soDrag.orig = soDrag.clones;
        soPianoSel = new Set(soDrag.clones.map(o => o.p));
      }
      drawPianoNotes(); soRefreshSelection();
    }
  } else if (shiftMode === null && soTool === 'bend') {
    soDrag.kind = 'none'; // bend draws in the lane, grid is inert
  }
  // select tool (or shift/alt): rect; click-without-drag handled on up
  soDrag.clickNote = note;
}
function soPianoPointerMove(e) {
  if (!soDrag || soDrag.surface !== 'piano') return;
  const dx = e.clientX - soDrag.x0, dy = e.clientY - soDrag.y0;
  if (Math.abs(dx) + Math.abs(dy) > 4) soDrag.moved = true;
  if (!soDrag.moved) return;
  if (soDrag.kind === 'rect') {
    soShowRect(soDrag.x0, soDrag.y0, e.clientX, e.clientY);
  } else if (soDrag.kind === 'erase') {
    const note = soPianoNoteAt(soPianoPos(e));
    if (note) { pianoPattern = pianoPattern.filter(p => p !== note); soPianoSel.delete(note); drawPianoNotes(); soRefreshSelection(); }
  } else if (soDrag.kind === 'move' || soDrag.kind === 'duplicate') {
    let dStep = Math.round(dx / (40 * soPianoZoom));
    const g = soQuantGrid();
    if (g) dStep = Math.round(dStep / g) * g;
    const dNote = -Math.round(dy / (20 * soPianoZoom));
    soDrag.orig.forEach(o => {
      o.p.step = soClamp(o.step + dStep, 0, 127);
      o.p.note = soClamp(o.note + dNote, 0, NOTES - 1);
      if (dNote && soSnap) o.p.note = soNearestScaleNote(o.p.note);
    });
    soDrag.dStep = dStep; soDrag.dNote = dNote;
    drawPianoNotes();
  }
}
function soPianoPointerUp(e) {
  if (!soDrag || soDrag.surface !== 'piano') return;
  const drag = soDrag; soDrag = null;
  soHideRect();
  if (drag.kind === 'rect') {
    if (!drag.moved) {
      // plain click: select the clicked note (or clear on empty, plain mode)
      if (drag.clickNote) soApplyRectSelection('piano', [drag.clickNote], drag.mode);
      else if (drag.mode === 0) { soPianoSel.clear(); drawPianoNotes(); soRefreshSelection(); }
      return;
    }
    const a = drag.pos0, b = soPianoPos(e);
    const s0 = Math.min(a.stepFloat, b.stepFloat), s1 = Math.max(a.stepFloat, b.stepFloat);
    const n0 = Math.min(a.noteFloat, b.noteFloat), n1 = Math.max(a.noteFloat, b.noteFloat);
    const found = pianoPattern.filter(p => p.track === currentPianoTrack &&
      p.step + (p.len || 1) > s0 && p.step < s1 && p.note >= Math.floor(n0) && p.note <= Math.ceil(n1));
    soApplyRectSelection('piano', found, drag.mode);
  } else if (drag.kind === 'duplicate' && !drag.moved) {
    const clones = new Set((drag.clones || []).map(o => o.p));
    pianoPattern = pianoPattern.filter(p => !clones.has(p));
    soPianoSel.clear(); drawPianoNotes(); soRefreshSelection();
  } else if (drag.kind === 'move' || drag.kind === 'duplicate') {
    soDedupePiano(); drawPianoNotes(); soRefreshSelection();
  }
}
/* ---------- sequencer tools ---------- */
function soMarkDrumSelection() {
  seqEl.querySelectorAll('.pad').forEach(p => {
    p.classList.toggle('so-sel', soDrumSel.has(p.dataset.t + ':' + p.dataset.s));
  });
}
function soPadAt(e) {
  const el = document.elementFromPoint(e.clientX, e.clientY);
  return el && el.closest ? el.closest('.pad') : null;
}
function soSeqPointerDown(e) {
  if (e.button !== undefined && e.button !== 0) return;
  const pad = e.target.closest ? e.target.closest('.pad') : null;
  if (!pad) return;
  const shiftMode = e.shiftKey ? 1 : e.altKey ? 2 : null;
  if (soTool === 'draw' && shiftMode === null) return; // host pad painting untouched
  if (soTool === 'bend' && shiftMode === null) return; // bend greyed out on drums
  e.preventDefault(); e.stopPropagation();
  try { seqEl.setPointerCapture(e.pointerId); } catch (err) {}
  const t = +pad.dataset.t, s = +pad.dataset.s;
  const mode = shiftMode !== null ? shiftMode : soSelectMode;
  soDrag = { surface: 'drums', x0: e.clientX, y0: e.clientY, t0: t, s0: s, moved: false, mode, kind: 'rect' };
  if (shiftMode === null && soTool === 'erase') {
    soDrag.kind = 'erase';
    pattern[t][s] = 0; soDrumSel.delete(t + ':' + s); renderSequencer(); soRefreshSelection();
  } else if (shiftMode === null && (soTool === 'move' || soTool === 'duplicate' || (soTool === 'select' && soDrumSel.has(t + ':' + s)))) {
    if (pattern[t][s] > 0.01 || soDrumSel.has(t + ':' + s)) {
      if (!soDrumSel.has(t + ':' + s)) { soDrumSel = new Set([t + ':' + s]); soPianoSel.clear(); }
      soDrag.kind = soTool === 'duplicate' ? 'duplicate' : 'move';
      soDrag.entries = [...soDrumSel].map(k => { const [tt, ss] = k.split(':').map(Number); return { t: tt, s: ss, v: pattern[tt][ss] }; });
      soMarkDrumSelection(); soRefreshSelection();
    }
  }
  soDrag.clickKey = pattern[t][s] > 0.01 ? t + ':' + s : null;
}
function soSeqPointerMove(e) {
  if (!soDrag || soDrag.surface !== 'drums') return;
  const dx = e.clientX - soDrag.x0, dy = e.clientY - soDrag.y0;
  if (Math.abs(dx) + Math.abs(dy) > 4) soDrag.moved = true;
  if (!soDrag.moved) return;
  if (soDrag.kind === 'rect') {
    soShowRect(soDrag.x0, soDrag.y0, e.clientX, e.clientY);
  } else if (soDrag.kind === 'erase') {
    const pad = soPadAt(e);
    if (pad) {
      const t = +pad.dataset.t, s = +pad.dataset.s;
      if (pattern[t][s] !== 0) { pattern[t][s] = 0; soDrumSel.delete(t + ':' + s); renderSequencer(); soRefreshSelection(); }
    }
  } else if (soDrag.kind === 'move' || soDrag.kind === 'duplicate') {
    const pad = soPadAt(e);
    if (pad) { soDrag.dT = +pad.dataset.t - soDrag.t0; soDrag.dS = +pad.dataset.s - soDrag.s0; }
    // ghost: shift selected pads visually until drop
    seqEl.querySelectorAll('.pad.so-sel').forEach(p => { p.style.transform = 'translate(' + dx + 'px,' + dy + 'px)'; p.style.zIndex = 4; p.style.pointerEvents = 'none'; });
  }
}
function soSeqPointerUp(e) {
  if (!soDrag || soDrag.surface !== 'drums') return;
  const drag = soDrag; soDrag = null;
  soHideRect();
  seqEl.querySelectorAll('.pad.so-sel').forEach(p => { p.style.transform = ''; p.style.zIndex = ''; p.style.pointerEvents = ''; });
  if (drag.kind === 'rect') {
    if (!drag.moved) {
      if (drag.clickKey) soApplyRectSelection('drums', [drag.clickKey], drag.mode);
      else if (drag.mode === 0) { soDrumSel.clear(); soMarkDrumSelection(); soRefreshSelection(); }
      return;
    }
    const x0 = Math.min(drag.x0, e.clientX), x1 = Math.max(drag.x0, e.clientX);
    const y0 = Math.min(drag.y0, e.clientY), y1 = Math.max(drag.y0, e.clientY);
    const found = [];
    seqEl.querySelectorAll('.pad').forEach(p => {
      const t = +p.dataset.t, s = +p.dataset.s;
      if (pattern[t][s] <= 0.01) return;
      const r = p.getBoundingClientRect();
      if (r.right > x0 && r.left < x1 && r.bottom > y0 && r.top < y1) found.push(t + ':' + s);
    });
    soApplyRectSelection('drums', found, drag.mode);
  } else if ((drag.kind === 'move' || drag.kind === 'duplicate') && drag.moved && (drag.dT || drag.dS)) {
    const entries = drag.entries || [];
    if (drag.kind === 'move') entries.forEach(en => { pattern[en.t][en.s] = 0; });
    soDrumSel.clear();
    entries.forEach(en => {
      const t = soClamp(en.t + (drag.dT || 0), 0, 14);
      const s = soClamp(en.s + (drag.dS || 0), 0, 127);
      pattern[t][s] = en.v;
      soDrumSel.add(t + ':' + s);
    });
    renderSequencer(); soRefreshSelection();
  } else {
    soMarkDrumSelection();
  }
}

/* ---------- bend lane ---------- */
let soBendCanvas = null, soBendReadout = null, soBendLaneEl = null, soBendDraw = null;
function soBuildBendLane() {
  const wrap = $('#pianoGridWrap');
  if (!wrap || $('#soBendLane')) return;
  const flexRow = wrap.parentElement;
  const lane = document.createElement('div');
  lane.id = 'soBendLane';
  lane.className = 'hidden border-t border-zinc-900 bg-zinc-950/70';
  lane.innerHTML =
    '<div class="flex items-stretch">' +
      '<div id="soBendSpacer" class="shrink-0 border-r border-zinc-900 flex flex-col items-end justify-center pr-1.5 py-1">' +
        '<span class="text-[10px] uppercase tracking-wider text-amber-400 font-semibold">Bend</span>' +
        '<span id="soBendReadout" class="text-[10px] mono text-zinc-400"></span>' +
      '</div>' +
      '<div id="soBendView" class="flex-1 min-w-0 overflow-hidden relative">' +
        '<div id="soBendInner" class="relative"><canvas id="soBendCanvas" height="76"></canvas></div>' +
      '</div>' +
    '</div>';
  flexRow.parentNode.insertBefore(lane, flexRow.nextSibling);
  soBendLaneEl = lane;
  soBendCanvas = $('#soBendCanvas');
  soBendReadout = $('#soBendReadout');
  const spacer = $('#soBendSpacer');
  if (spacer && pianoKeys) spacer.style.width = pianoKeys.offsetWidth + 'px';

  const lanePos = e => {
    const rect = soBendCanvas.getBoundingClientRect();
    const x = e.clientX - rect.left, y = e.clientY - rect.top;
    const step = x / (40 * soPianoZoom) + patternPage * 16;
    const v = soClamp((38 - y) / 32 * SO_BEND_RANGE, -SO_BEND_RANGE, SO_BEND_RANGE);
    return { step, v };
  };
  const writePoint = (step, v) => {
    const track = currentPianoTrack;
    const pts = (soBend[track] || []).filter(p => Math.abs(p.s - step) > 0.24);
    pts.push({ s: Math.round(step * 4) / 4, v: Math.round(v * 100) / 100 });
    pts.sort((a, b) => a.s - b.s);
    soBend[track] = pts;
  };
  soBendCanvas.addEventListener('pointerdown', e => {
    if (e.button !== undefined && e.button !== 0) return;
    e.preventDefault();
    try { soBendCanvas.setPointerCapture(e.pointerId); } catch (err) {}
    const p = lanePos(e);
    soBendDraw = { lastStep: p.step, lastV: p.v };
    writePoint(p.step, p.v);
    soBendShowReadout(p.v);
    soBendLaneDraw();
  });
  soBendCanvas.addEventListener('pointermove', e => {
    const p = lanePos(e);
    soBendShowReadout(p.v);
    if (!soBendDraw) return;
    const from = soBendDraw.lastStep, to = p.step;
    const steps = Math.max(1, Math.round(Math.abs(to - from) / 0.25));
    for (let i = 1; i <= steps; i++) {
      const t = i / steps;
      writePoint(from + (to - from) * t, soBendDraw.lastV + (p.v - soBendDraw.lastV) * t);
    }
    soBendDraw = { lastStep: p.step, lastV: p.v };
    soBendLaneDraw();
  });
  const endDraw = () => { soBendDraw = null; };
  soBendCanvas.addEventListener('pointerup', endDraw);
  soBendCanvas.addEventListener('pointercancel', endDraw);
  soBendCanvas.addEventListener('pointerleave', () => { if (!soBendDraw) soBendShowReadout(null); });
  soBendCanvas.addEventListener('dblclick', e => {
    e.preventDefault();
    delete soBend[currentPianoTrack];
    soBendShowReadout(null);
    soBendLaneRefresh();
    toast('Bend cleared');
  });
  wrap.addEventListener('scroll', () => soBendLaneSyncScroll());
  soBendLaneRefresh();
}
function soBendShowReadout(v) {
  if (!soBendReadout) return;
  soBendReadout.textContent = v === null || v === undefined ? '' : (v >= 0 ? '+' : '') + v.toFixed(2) + ' st';
}
function soBendLaneSyncScroll() {
  const inner = $('#soBendInner'), wrap = $('#pianoGridWrap');
  if (inner && wrap) inner.style.transform = 'translateX(' + (-wrap.scrollLeft) + 'px)';
}
function soBendLaneRefresh() {
  if (!soBendLaneEl) return;
  const has = !!(soBend[currentPianoTrack] && soBend[currentPianoTrack].length);
  const show = soTool === 'bend' || has;
  soBendLaneEl.classList.toggle('hidden', !show);
  const spacer = $('#soBendSpacer');
  if (spacer && pianoKeys && pianoKeys.offsetWidth) spacer.style.width = pianoKeys.offsetWidth + 'px';
  if (show) { soBendLaneDraw(); soBendLaneSyncScroll(); }
}
function soBendLaneDraw() {
  if (!soBendCanvas) return;
  const w = Math.round(1280 * soPianoZoom), h = 76;
  if (soBendCanvas.width !== w) soBendCanvas.width = w;
  soBendCanvas.style.width = w + 'px';
  const inner = $('#soBendInner');
  if (inner) inner.style.width = w + 'px';
  const ctx = soBendCanvas.getContext('2d');
  ctx.clearRect(0, 0, w, h);
  const offset = patternPage * 16;
  const stepPx = 40 * soPianoZoom;
  const yFor = v => 38 - (v / SO_BEND_RANGE) * 32;
  ctx.strokeStyle = 'rgba(255,255,255,.07)';
  ctx.lineWidth = 1;
  for (let s = 0; s <= 32; s += 4) {
    ctx.beginPath(); ctx.moveTo(s * stepPx + .5, 0); ctx.lineTo(s * stepPx + .5, h); ctx.stroke();
  }
  ctx.strokeStyle = 'rgba(255,255,255,.22)';
  ctx.beginPath(); ctx.moveTo(0, yFor(0) + .5); ctx.lineTo(w, yFor(0) + .5); ctx.stroke();
  ctx.fillStyle = 'rgba(161,161,170,.9)';
  ctx.font = '9px monospace';
  ctx.fillText('+2', 3, 10);
  ctx.fillText('−2', 3, h - 3);
  const pts = soBend[currentPianoTrack];
  if (!pts || !pts.length) return;
  // shaded bent region + curve
  ctx.beginPath();
  let started = false;
  for (let s = offset; s <= offset + 32; s += 0.25) {
    const x = (s - offset) * stepPx, y = yFor(soBendValueAt(currentPianoTrack, s));
    if (!started) { ctx.moveTo(x, yFor(0)); ctx.lineTo(x, y); started = true; }
    else ctx.lineTo(x, y);
  }
  ctx.lineTo(32 * stepPx, yFor(0));
  ctx.closePath();
  ctx.fillStyle = 'rgba(245,158,11,.20)';
  ctx.fill();
  ctx.beginPath();
  for (let s = offset; s <= offset + 32; s += 0.25) {
    const x = (s - offset) * stepPx, y = yFor(soBendValueAt(currentPianoTrack, s));
    if (s === offset) ctx.moveTo(x, y); else ctx.lineTo(x, y);
  }
  ctx.strokeStyle = '#f59e0b';
  ctx.lineWidth = 2;
  ctx.stroke();
  ctx.fillStyle = '#fbbf24';
  pts.forEach(p => {
    if (p.s < offset || p.s > offset + 32) return;
    ctx.beginPath();
    ctx.arc((p.s - offset) * stepPx, yFor(p.v), 2.5, 0, Math.PI * 2);
    ctx.fill();
  });
}
/* ---------- view: zoom in/out/fit/selection + pinch/wheel ---------- */
function soApplyPianoZoom() {
  const z = soPianoZoom;
  pianoGrid.style.width = (1280 * z) + 'px';
  pianoGrid.style.height = (480 * z) + 'px';
  pianoGrid.style.transform = 'scale(' + z + ')';
  pianoGrid.style.transformOrigin = '0 0';
  if (pianoKeys) {
    pianoKeys.style.height = (480 * z) + 'px';
    pianoKeys.style.transform = 'scaleY(' + z + ')';
    pianoKeys.style.transformOrigin = '0 0';
  }
  soBendLaneDraw();
  soBendLaneSyncScroll();
}
function soSetPianoZoom(z, centerClientX, centerClientY) {
  const wrap = $('#pianoGridWrap');
  const old = soPianoZoom;
  z = soClamp(z, 0.25, 3);
  if (!wrap || z === old) { soPianoZoom = z; soApplyPianoZoom(); return; }
  const rect = wrap.getBoundingClientRect();
  const cx = centerClientX !== undefined ? centerClientX - rect.left : wrap.clientWidth / 2;
  const cy = centerClientY !== undefined ? centerClientY - rect.top : wrap.clientHeight / 2;
  const stepAt = (wrap.scrollLeft + cx) / (40 * old);
  const noteYAt = (wrap.scrollTop + cy) / old;
  soPianoZoom = z;
  soApplyPianoZoom();
  wrap.scrollLeft = Math.max(0, stepAt * 40 * z - cx);
  wrap.scrollTop = Math.max(0, noteYAt * z - cy);
  soBendLaneSyncScroll();
}
function soApplySeqZoom() {
  seqEl.style.width = (100 * soSeqZoom) + '%';
  const ind = $('#stepsIndicator');
  if (ind) ind.style.width = (100 * soSeqZoom) + '%';
}
function soSetSeqZoom(z) {
  soSeqZoom = soClamp(z, 0.4, 3);
  soApplySeqZoom();
}
function soViewAction(act) {
  const piano = soActiveTab === 'piano';
  if (act === 'in' || act === 'out') {
    const f = act === 'in' ? 1.25 : 0.8;
    if (piano) soSetPianoZoom(soPianoZoom * f); else soSetSeqZoom(soSeqZoom * f);
  } else if (act === 'fit') {
    if (piano) {
      const wrap = $('#pianoGridWrap');
      if (wrap && wrap.clientWidth) {
        soPianoZoom = soClamp(Math.min(wrap.clientWidth / 1280, wrap.clientHeight / 480), 0.25, 3);
        soApplyPianoZoom();
        wrap.scrollLeft = 0; wrap.scrollTop = 0;
        soBendLaneSyncScroll();
      }
    } else soSetSeqZoom(1);
  } else if (act === 'selection') {
    soZoomToSelection();
  }
}
function soZoomToSelection() {
  const surface = soSelSurface();
  if (!surface) return;
  if (surface === 'piano') {
    const wrap = $('#pianoGridWrap');
    if (!wrap || !wrap.clientWidth) return;
    const notes = [...soPianoSel];
    const s0 = Math.min(...notes.map(p => p.step));
    const s1 = Math.max(...notes.map(p => p.step + (p.len || 1)));
    const n0 = Math.min(...notes.map(p => p.note));
    const n1 = Math.max(...notes.map(p => p.note));
    const wPx = Math.max(40, (s1 - s0) * 40), hPx = Math.max(20, (n1 - n0 + 1) * 20);
    soPianoZoom = soClamp(Math.min(wrap.clientWidth / (wPx + 120), wrap.clientHeight / (hPx + 80)), 0.25, 3);
    soApplyPianoZoom();
    const offset = patternPage * 16;
    wrap.scrollLeft = Math.max(0, (s0 - offset) * 40 * soPianoZoom - 60);
    wrap.scrollTop = Math.max(0, (NOTES - 1 - n1) * 20 * soPianoZoom - 40);
    soBendLaneSyncScroll();
  } else {
    const section = $('#tab-seq');
    const pads = [...soDrumSel].map(k => { const [t, s] = k.split(':').map(Number); return seqEl.querySelector('.pad[data-t="' + t + '"][data-s="' + s + '"]'); }).filter(Boolean);
    if (!section || !pads.length) return;
    const rects = pads.map(p => p.getBoundingClientRect());
    const bboxW = Math.max(...rects.map(r => r.right)) - Math.min(...rects.map(r => r.left));
    if (bboxW > 0) soSetSeqZoom(soSeqZoom * (section.clientWidth - 120) / bboxW);
    const first = pads[0].getBoundingClientRect(), sec = section.getBoundingClientRect();
    section.scrollLeft += first.left - sec.left - 100;
    section.scrollTop += first.top - sec.top - 80;
  }
}
function soBindZoomGestures() {
  const wrap = $('#pianoGridWrap');
  const seqSection = $('#tab-seq');
  const wheel = (surface) => e => {
    if (!e.ctrlKey && !e.metaKey) return;
    e.preventDefault();
    const f = e.deltaY < 0 ? 1.1 : 0.9;
    if (surface === 'piano') soSetPianoZoom(soPianoZoom * f, e.clientX, e.clientY);
    else soSetSeqZoom(soSeqZoom * f);
  };
  if (wrap) wrap.addEventListener('wheel', wheel('piano'), { passive: false });
  if (seqSection) seqSection.addEventListener('wheel', wheel('seq'), { passive: false });
  // Pinch: two pointers on a surface zoom it; cancels any tool drag.
  const pinch = (el, surface) => {
    if (!el) return;
    const pointers = new Map();
    let startDist = 0, startZoom = 1;
    el.addEventListener('pointerdown', e => {
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (pointers.size === 2) {
        const [a, b] = [...pointers.values()];
        startDist = Math.hypot(a.x - b.x, a.y - b.y) || 1;
        startZoom = surface === 'piano' ? soPianoZoom : soSeqZoom;
        soDrag = null; soHideRect();
      }
    }, true);
    el.addEventListener('pointermove', e => {
      if (!pointers.has(e.pointerId)) return;
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (pointers.size === 2 && startDist) {
        const [a, b] = [...pointers.values()];
        const d = Math.hypot(a.x - b.x, a.y - b.y);
        const z = startZoom * d / startDist;
        if (surface === 'piano') soSetPianoZoom(z, (a.x + b.x) / 2, (a.y + b.y) / 2);
        else soSetSeqZoom(z);
      }
    }, true);
    const done = e => { pointers.delete(e.pointerId); if (pointers.size < 2) startDist = 0; };
    el.addEventListener('pointerup', done, true);
    el.addEventListener('pointercancel', done, true);
  };
  pinch(wrap, 'piano');
  pinch(seqSection, 'seq');
}

/* ---------- keyboard ---------- */
function soBindToolKeys() {
  document.addEventListener('keydown', e => {
    const t = e.target;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'SELECT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
    const k = e.key;
    if (k === 'Escape') { soClearSelection(); return; }
    if ((k === 'Delete' || k === 'Backspace') && soSelSurface()) { e.preventDefault(); soSelectionAction('delete'); return; }
    if (k.startsWith('Arrow') && soSelSurface()) {
      e.preventDefault();
      if (k === 'ArrowLeft') soNudgeSelection(-1, 0);
      else if (k === 'ArrowRight') soNudgeSelection(1, 0);
      else if (k === 'ArrowUp') soNudgeSelection(0, 1);
      else if (k === 'ArrowDown') soNudgeSelection(0, -1);
      return;
    }
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const lk = k.toLowerCase();
    if (lk === 'v') soToolButton('select');
    else if (lk === 'b') soSetTool('draw');
    else if (lk === 'm') soSetTool('move');
    else if (lk === 'p') { if (soActiveTab !== 'seq') soSetTool('bend'); }
    else if (lk === 'e') soSetTool('erase');
    else if (k === '+' || k === '=') soViewAction('in');
    else if (k === '-' || k === '_') soViewAction('out');
    else if (k === '0') soViewAction('fit');
    else if (k === ')' || lk === 'f') soViewAction('selection');
  });
}

/* ---------- host render wraps: selection highlight + zoom ---------- */
const _soDrawPianoNotes = drawPianoNotes;
drawPianoNotes = function () {
  _soDrawPianoNotes();
  soPianoSel = new Set([...soPianoSel].filter(p => pianoPattern.includes(p)));
  if (soPianoSel.size) {
    const keys = new Set([...soPianoSel].map(p => p.step + ':' + p.note));
    pianoGrid.querySelectorAll('.piano-note').forEach(el => {
      const h = el.querySelector('[data-resize-step]');
      if (h && keys.has(h.dataset.resizeStep + ':' + h.dataset.resizeNote)) el.classList.add('so-sel');
    });
  }
  soRefreshSelection();
  soBendLaneDraw();
};
const _soRenderSequencer = renderSequencer;
renderSequencer = function () {
  _soRenderSequencer();
  soMarkDrumSelection();
  soRefreshSelection();
};
const _soRenderPianoZoom = renderPiano;
renderPiano = function () {
  _soRenderPianoZoom();
  soApplyPianoZoom();
};
const _soUpdatePlayhead = updatePlayhead;
updatePlayhead = function () {
  _soUpdatePlayhead();
  const ph = $('#pianoPlayhead');
  if (ph && ph.style.display !== 'none') {
    const activeStep = playMode === 'song' ? globalStep : currentStep;
    const rel = activeStep - (patternPage * 16);
    if (rel >= 0 && rel < 32) ph.style.left = (rel * 40 * soPianoZoom) + 'px';
  }
};
function soBuildTools() {
  soBuildToolbar();
  soBuildBendLane();
  pianoGrid.addEventListener('pointerdown', soPianoPointerDown, true);
  pianoGrid.addEventListener('pointermove', soPianoPointerMove, true);
  pianoGrid.addEventListener('pointerup', soPianoPointerUp, true);
  pianoGrid.addEventListener('pointercancel', soPianoPointerUp, true);
  seqEl.addEventListener('pointerdown', soSeqPointerDown, true);
  seqEl.addEventListener('pointermove', soSeqPointerMove, true);
  seqEl.addEventListener('pointerup', soSeqPointerUp, true);
  seqEl.addEventListener('pointercancel', soSeqPointerUp, true);
  soBindZoomGestures();
  soBindToolKeys();
  soApplyPianoZoom();
  soRefreshToolbar();
}
SO.tool = () => soTool;
SO.setTool = soSetTool;
SO.selectMode = () => soSelectMode;
SO.pianoSelection = () => [...soPianoSel];
SO.drumSelection = () => [...soDrumSel];
SO.bend = () => soBendSerialize();
SO.bendValueAt = soBendValueAt;
SO.pianoZoom = () => soPianoZoom;
SO.seqZoom = () => soSeqZoom;
SO.setPianoZoom = soSetPianoZoom;
SO.setSeqZoom = soSetSeqZoom;
SO.view = soViewAction;
/* ================= 7. Magic chord, arpeggiator, auto-play =================
   All off by default; existing projects play identical until switched on.
   Magic chord: one live key (MIDI / Little Hands) or piano-roll placement
   becomes a full in-key chord. Arp: per synth track, held notes (MIDI or
   magic-chord tones) cycle at a tempo-synced rate. Auto-play: per synth
   track generative notes, scale-constrained and grid-quantized, seeded
   deterministically by step so Jam sides generate the same line. */
let soMagic = { on: false, type: 'auto' };
const SO_ARP_DEFAULT = () => ({ on: false, pattern: 'up', rate: 16, octaves: 1, gate: 0.8 });
let soArp = {}; SO_SYNTH_IDS.forEach(id => soArp[id] = SO_ARP_DEFAULT());
let soAuto = { density: 0.5, tracks: {} };
SO_SYNTH_IDS.forEach(id => soAuto.tracks[id] = false);

function soMagicChordNotes(noteIdx) {
  const root = soSnap ? soNearestScaleNote(noteIdx) : noteIdx;
  let tones;
  if (soMagic.type === 'auto') {
    const sc = soScaleIntervals();
    if (sc.length === 12) tones = [0, 4, 7];
    else {
      // diatonic triad: root + scale degrees +2, +4 above the root degree
      const rootMidi = 60 + root;
      const degOf = m => {
        let best = 0, bd = 1e9;
        for (let o = -1; o <= 2; o++) sc.forEach((iv, i) => {
          const cand = 60 + soKeyRoot + iv + o * 12, d = Math.abs(cand - m);
          if (d < bd) { bd = d; best = i + o * sc.length; }
        });
        return best;
      };
      const degNote = d => {
        const o = Math.floor(d / sc.length), i = ((d % sc.length) + sc.length) % sc.length;
        return 60 + soKeyRoot + sc[i] + o * 12 - 60;
      };
      const d0 = degOf(rootMidi);
      tones = [degNote(d0), degNote(d0 + 2), degNote(d0 + 4)].map(n => n - root);
    }
  } else {
    const shapes = { major: [0, 4, 7], minor: [0, 3, 7], dom7: [0, 4, 7, 10], sus: [0, 5, 7], add9: [0, 4, 7, 14] };
    tones = shapes[soMagic.type] || shapes.major;
  }
  let notes = tones.map(t => root + t);
  if (soSnap && soMagic.type !== 'auto') notes = notes.map(n => soNearestScaleNote(soClamp(n, 0, NOTES - 1)));
  return [...new Set(notes.map(n => soClamp(n, 0, NOTES - 1)))].sort((a, b) => a - b);
}
/* Piano-roll placement becomes chord placement while Magic is on. */
const _soToggleNoteMagic = toggleNote;
toggleNote = function (step, note) {
  if (!soMagic.on) { _soToggleNoteMagic(step, note); return; }
  const chord = soMagicChordNotes(note);
  const exists = pianoPattern.some(p => p.step === step && p.note === chord[0] && p.track === currentPianoTrack);
  if (exists) {
    pianoPattern = pianoPattern.filter(p => !(p.step === step && p.track === currentPianoTrack && chord.includes(p.note)));
  } else {
    chord.forEach(n => {
      if (!pianoPattern.some(p => p.step === step && p.note === n && p.track === currentPianoTrack))
        pianoPattern.push({ step, note: n, vel: 0.9, track: currentPianoTrack, len: 1 });
    });
  }
  drawPianoNotes();
  if (audioCtx) chord.forEach(n => playSynthNote(currentPianoTrack, n, audioCtx.currentTime, 0.2, 1));
};

/* --- arpeggiator engine --- */
let soHeld = {}; // trackId -> Set of noteIdx
SO_SYNTH_IDS.forEach(id => soHeld[id] = new Set());
let soArpTimer = null, soArpNextTime = {}, soArpIndex = {};
function soArpSequence(trackId) {
  const cfg = soArp[trackId];
  const held = [...(soHeld[trackId] || [])].sort((a, b) => a - b);
  if (!held.length) return [];
  let seq = [];
  for (let o = 0; o < cfg.octaves; o++) held.forEach(n => seq.push(soClamp(n + o * 12, 0, NOTES - 1)));
  seq = [...new Set(seq)];
  if (cfg.pattern === 'down') seq.reverse();
  else if (cfg.pattern === 'updown' && seq.length > 2) seq = seq.concat(seq.slice(1, -1).reverse());
  return seq;
}
function soArpStepSeconds(trackId) {
  const rate = soArp[trackId].rate; // 8, 16, or 12 (triplet 8ths = 3 per beat)
  return 60 / bpm * (4 / rate);
}
function soArpTick() {
  if (!audioCtx) return;
  const ahead = audioCtx.currentTime + 0.12;
  SO_SYNTH_IDS.forEach(trackId => {
    const cfg = soArp[trackId];
    if (!cfg.on || !soHeld[trackId].size) return;
    if (!soArpNextTime[trackId] || soArpNextTime[trackId] < audioCtx.currentTime) soArpNextTime[trackId] = audioCtx.currentTime + 0.02;
    while (soArpNextTime[trackId] < ahead) {
      const seq = soArpSequence(trackId);
      if (!seq.length) break;
      const idx = soArpIndex[trackId] || 0;
      const note = cfg.pattern === 'random' ? seq[Math.floor(Math.random() * seq.length)] : seq[idx % seq.length];
      const gateSteps = Math.max(0.25, cfg.gate * (16 / cfg.rate));
      playSynthNote(trackId, note, soArpNextTime[trackId], 0.85, gateSteps);
      soArpLog.push({ trackId, note, time: soArpNextTime[trackId] }); if (soArpLog.length > 500) soArpLog.shift();
      soArpIndex[trackId] = idx + 1;
      soArpNextTime[trackId] += soArpStepSeconds(trackId);
    }
  });
}
let soArpLog = [];
function soArpEnsureTimer() {
  const anyOn = SO_SYNTH_IDS.some(id => soArp[id].on && soHeld[id].size);
  if (anyOn && !soArpTimer) soArpTimer = setInterval(soArpTick, 25);
  if (!anyOn && soArpTimer) { clearInterval(soArpTimer); soArpTimer = null; }
}
function soHeldNote(trackId, noteIdx, on) {
  if (on) soHeld[trackId].add(noteIdx); else soHeld[trackId].delete(noteIdx);
  if (!soHeld[trackId].size) { soArpIndex[trackId] = 0; soArpNextTime[trackId] = 0; }
  soArpEnsureTimer();
}

/* --- auto-play: deterministic generative line per track --- */
function soHash01(a, b, c) {
  let h = (a * 374761393 + b * 668265263 + c * 2246822519) >>> 0;
  h = (h ^ (h >> 13)) >>> 0; h = Math.imul(h, 1274126177) >>> 0;
  return ((h ^ (h >> 16)) >>> 0) / 4294967296;
}
function soAutoNoteForStep(trackId, step) {
  if (!soAuto.tracks[trackId]) return null;
  if (typeof sectionSynthAwake === 'function' && !sectionSynthAwake(trackId)) return null;
  const ti = SO_SYNTH_IDS.indexOf(trackId);
  const density = soAuto.density;
  const pos = step % 16, bar = Math.floor(step / 16);
  // musical rhythm weighting: downbeats and offbeats likelier than 16th ghosts
  const weight = pos % 4 === 0 ? 1 : pos % 2 === 0 ? 0.65 : 0.35;
  if (soHash01(step, ti, 7) > density * weight) return null;
  const sc = soScaleIntervals().length === 12 ? SO_SCALES['Pentatonic Major'] : soScaleIntervals();
  const baseDeg = Math.floor(soHash01(bar, ti, 13) * sc.length);
  const contour = [0, 2, 1, 3, 2, 4, 3, 2, 1, 2, 0, 1, 2, 3, 1, 0][pos];
  const deg = baseDeg + contour;
  const oct = Math.floor(deg / sc.length), idx = ((deg % sc.length) + sc.length) % sc.length;
  const register = { synth: 12, synth_bass: 0, synth_pad: 7, synth_pluck: 14, synth_lead: 16 }[trackId] ?? 12;
  const note = soClamp(register + soKeyRoot + sc[idx] + (oct - 1) * 12, 0, NOTES - 1);
  const len = trackId === 'synth_pad' ? 8 : pos % 4 === 0 ? 3 : 1;
  return { note, vel: 0.55 + soHash01(step, ti, 29) * 0.35, len };
}
const _soScheduleStepAuto = scheduleStep;
scheduleStep = function (step, time, mode) {
  _soScheduleStepAuto(step, time, mode);
  if (!audioCtx) return;
  SO_SYNTH_IDS.forEach(trackId => {
    const n = soAutoNoteForStep(trackId, ((step % 128) + 128) % 128);
    if (n) {
      const prev = soSchedStep; soSchedStep = ((step % 128) + 128) % 128;
      try { playSynthNote(trackId, n.note, time, n.vel, n.len); } finally { soSchedStep = prev; }
      soAutoLog.push({ trackId, step, note: n.note }); if (soAutoLog.length > 500) soAutoLog.shift();
    }
  });
};
let soAutoLog = [];

/* --- live input routing: MIDI + Little Hands through magic/arp --- */
const _soOnMidiMagic = onMidi;
onMidi = function (e) {
  const [st, note, vel] = e.data;
  const type = st & 0xf0;
  const trackId = currentPianoTrack;
  if (type === 0x80 || (type === 0x90 && vel === 0)) {
    const notes = soMagic.on ? soMagicChordNotes(note - 60) : [soClamp(note - 60, 0, NOTES - 1)];
    notes.forEach(n => soHeldNote(trackId, n, false));
    return;
  }
  if (type === 0x90 && vel > 0) {
    const raw = soClamp(note - 60, 0, NOTES - 1);
    const notes = soMagic.on ? soMagicChordNotes(raw) : [raw];
    if (soArp[trackId].on) {
      notes.forEach(n => soHeldNote(trackId, n, true));
      if (soRecMidi && isPlaying) _soOnMidiMagic(e); // recording still captures the played key
      return;
    }
    if (soMagic.on) {
      initAudio();
      if (audioCtx) notes.forEach(n => playSynthNote(trackId, n, audioCtx.currentTime, vel / 127, 2));
      if (soRecMidi && isPlaying) _soOnMidiMagic(e);
      return;
    }
  }
  _soOnMidiMagic(e);
};
const _soLhPlay = soLhPlay;
soLhPlay = async function (rawIdx) {
  const note = soLhNote(rawIdx);
  if (note < 0) return rawIdx;
  const trackId = currentPianoTrack;
  if (soArp[trackId].on || soMagic.on) {
    await initAudio();
    const notes = soMagic.on ? soMagicChordNotes(note) : [note];
    if (soArp[trackId].on) {
      soHeld[trackId] = new Set(notes);
      soArpIndex[trackId] = 0; soArpNextTime[trackId] = 0;
      soArpEnsureTimer();
    } else if (audioCtx) {
      notes.forEach(n => playSynthNote(trackId, n, audioCtx.currentTime, 0.9, 2));
    }
    const el = document.querySelector('#soLhKeys [data-note="' + note + '"]');
    if (el) { el.classList.add('so-lh-hit'); setTimeout(() => el.classList.remove('so-lh-hit'), 180); }
    soLhLastNote = note;
    return note;
  }
  return _soLhPlay(rawIdx);
};
/* ================= 8. Amps + pedalboard =================
   Per-track pedalboard inserted ahead of the existing plugin slots:
   pre -> pedalboard -> WASM plugins -> EQ -> pan -> gain. Boards build
   lazily on first pedal, so untouched tracks keep the exact host chain.
   Little Hands lock covers the board like other FX controls. */
const SO_AMP_MODELS = {
  clean:   { name: 'Clean',     drive: 1.4, cab: 6500, bass: 2, mid: 0, treble: 3, level: 0.9 },
  tweed:   { name: 'Tweed',     drive: 3.2, cab: 4800, bass: 4, mid: 3, treble: 1, level: 0.85 },
  crunch:  { name: 'Crunch',    drive: 6,   cab: 4200, bass: 3, mid: 4, treble: 2, level: 0.8 },
  highgain:{ name: 'High Gain', drive: 14,  cab: 3800, bass: 5, mid: -3, treble: 4, level: 0.72 },
  bassamp: { name: 'Bass Amp',  drive: 2.2, cab: 2600, bass: 6, mid: 1, treble: -2, level: 0.95 },
};
const SO_PEDALS = {
  amp:       { name: 'Amp',        color: '#b45309', params: [['gain', 'Gain', 0, 10, 5], ['bass', 'Bass', -10, 10, 0], ['mid', 'Mid', -10, 10, 0], ['treble', 'Treble', -10, 10, 0]] },
  drive:     { name: 'Drive',      color: '#dc2626', params: [['gain', 'Gain', 0, 10, 5], ['tone', 'Tone', 0, 10, 6], ['level', 'Level', 0, 10, 7]] },
  chorus:    { name: 'Chorus',     color: '#0891b2', params: [['rate', 'Rate', 0.1, 5, 1.2], ['depth', 'Depth', 0, 10, 5], ['mix', 'Mix', 0, 10, 5]] },
  delay:     { name: 'Delay',      color: '#2563eb', params: [['time', 'Time', 0.05, 1, 0.33], ['feedback', 'Fbk', 0, 0.9, 0.35], ['mix', 'Mix', 0, 10, 4]] },
  reverb:    { name: 'Reverb',     color: '#7c3aed', params: [['size', 'Size', 0.3, 4, 1.8], ['mix', 'Mix', 0, 10, 4]] },
  tremolo:   { name: 'Tremolo',    color: '#059669', params: [['rate', 'Rate', 0.5, 12, 5], ['depth', 'Depth', 0, 10, 6]] },
  phaser:    { name: 'Phaser',     color: '#db2777', params: [['rate', 'Rate', 0.05, 4, 0.6], ['depth', 'Depth', 0, 10, 6], ['mix', 'Mix', 0, 10, 5]] },
  wah:       { name: 'Wah',        color: '#ca8a04', params: [['freq', 'Freq', 200, 2500, 800], ['q', 'Q', 0.5, 12, 5], ['auto', 'Auto', 0, 6, 0]] },
  compressor:{ name: 'Comp',       color: '#475569', params: [['threshold', 'Thr', -48, 0, -18], ['ratio', 'Ratio', 1, 20, 4], ['attack', 'Atk', 0.001, 0.2, 0.01]] },
  eq:        { name: 'EQ',         color: '#0d9488', params: [['low', 'Low', -12, 12, 0], ['mid', 'Mid', -12, 12, 0], ['high', 'High', -12, 12, 0]] },
};
let soBoards = {};      // trackId -> [{type,on,model?,params:{}}]
let soBoardNodes = {};  // trackId -> {input, output, units:[{dry,wet,apply}]}
let soBoardTrack = 'synth';

function soPedalDefaults(type) {
  const params = {};
  SO_PEDALS[type].params.forEach(([id, , , , dflt]) => params[id] = dflt);
  const p = { type, on: true, params };
  if (type === 'amp') p.model = 'crunch';
  return p;
}
function soImpulse(ctx, seconds, decay) {
  const rate = ctx.sampleRate, len = Math.max(1, Math.floor(rate * seconds));
  const buf = ctx.createBuffer(2, len, rate);
  for (let c = 0; c < 2; c++) {
    const d = buf.getChannelData(c);
    for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, decay);
  }
  return buf;
}
/* Build one pedal's graph in any context (live or offline for tests).
   Returns {input, output, apply(pedal)} — dry/wet crossfade = stomp. */
function soBuildPedal(ctx, pedal) {
  const input = ctx.createGain(), output = ctx.createGain();
  const dry = ctx.createGain(), wet = ctx.createGain();
  input.connect(dry); dry.connect(output);
  wet.connect(output);
  const P = pedal.params;
  let apply = () => {};
  const chain = nodes => { let last = input; nodes.forEach(n => { last.connect(n); last = n; }); last.connect(wet); };
  switch (pedal.type) {
    case 'amp': {
      const pre = ctx.createGain(), shaper = ctx.createWaveShaper();
      const bass = ctx.createBiquadFilter(); bass.type = 'lowshelf'; bass.frequency.value = 110;
      const mid = ctx.createBiquadFilter(); mid.type = 'peaking'; mid.frequency.value = 650; mid.Q.value = 0.8;
      const treb = ctx.createBiquadFilter(); treb.type = 'highshelf'; treb.frequency.value = 3400;
      const cab = ctx.createBiquadFilter(); cab.type = 'lowpass'; cab.Q.value = 0.6;
      const hp = ctx.createBiquadFilter(); hp.type = 'highpass'; hp.frequency.value = 70;
      const level = ctx.createGain();
      chain([pre, shaper, bass, mid, treb, cab, hp, level]);
      apply = p => {
        const m = SO_AMP_MODELS[p.model] || SO_AMP_MODELS.crunch;
        const drive = m.drive * (0.25 + p.params.gain / 10 * 1.5);
        pre.gain.value = 1 + p.params.gain / 10 * 2.2;
        shaper.curve = soDriveCurve(Math.max(1.05, drive));
        bass.gain.value = m.bass + p.params.bass;
        mid.gain.value = m.mid + p.params.mid;
        treb.gain.value = m.treble + p.params.treble;
        cab.frequency.value = m.cab;
        level.gain.value = m.level;
      };
      break;
    }
    case 'drive': {
      const pre = ctx.createGain(), shaper = ctx.createWaveShaper();
      const tone = ctx.createBiquadFilter(); tone.type = 'lowpass';
      const level = ctx.createGain();
      chain([pre, shaper, tone, level]);
      apply = p => {
        pre.gain.value = 1 + p.params.gain / 10 * 3;
        shaper.curve = soDriveCurve(1.2 + p.params.gain * 1.1);
        tone.frequency.value = 900 + p.params.tone / 10 * 6500;
        level.gain.value = 0.25 + p.params.level / 10 * 0.85;
      };
      break;
    }
    case 'chorus': {
      const delay = ctx.createDelay(0.06); delay.delayTime.value = 0.02;
      const lfo = ctx.createOscillator(), depth = ctx.createGain();
      lfo.connect(depth); depth.connect(delay.delayTime); lfo.start();
      const mixG = ctx.createGain();
      input.connect(delay); delay.connect(mixG); mixG.connect(wet);
      apply = p => {
        lfo.frequency.value = p.params.rate;
        depth.gain.value = p.params.depth / 10 * 0.006;
        mixG.gain.value = p.params.mix / 10;
      };
      break;
    }
    case 'delay': {
      const delay = ctx.createDelay(2), fb = ctx.createGain(), mixG = ctx.createGain();
      input.connect(delay); delay.connect(fb); fb.connect(delay);
      delay.connect(mixG); mixG.connect(wet);
      apply = p => {
        delay.delayTime.value = p.params.time;
        fb.gain.value = p.params.feedback;
        mixG.gain.value = p.params.mix / 10;
      };
      break;
    }
    case 'reverb': {
      const conv = ctx.createConvolver(), mixG = ctx.createGain();
      input.connect(conv); conv.connect(mixG); mixG.connect(wet);
      let lastSize = 0;
      apply = p => {
        if (Math.abs(p.params.size - lastSize) > 0.05) { conv.buffer = soImpulse(ctx, p.params.size, 2.2); lastSize = p.params.size; }
        mixG.gain.value = p.params.mix / 10;
      };
      break;
    }
    case 'tremolo': {
      const g = ctx.createGain(), lfo = ctx.createOscillator(), depth = ctx.createGain();
      lfo.connect(depth); depth.connect(g.gain); lfo.start();
      chain([g]);
      apply = p => {
        lfo.frequency.value = p.params.rate;
        const d = p.params.depth / 10 * 0.5;
        g.gain.value = 1 - d;
        depth.gain.value = d;
      };
      break;
    }
    case 'phaser': {
      const stages = [0, 1, 2, 3].map(() => { const f = ctx.createBiquadFilter(); f.type = 'allpass'; f.Q.value = 0.9; return f; });
      const lfo = ctx.createOscillator(), depth = ctx.createGain(), mixG = ctx.createGain();
      lfo.connect(depth); stages.forEach(f => depth.connect(f.frequency)); lfo.start();
      let last = input; stages.forEach(f => { last.connect(f); last = f; });
      last.connect(mixG); mixG.connect(wet);
      apply = p => {
        lfo.frequency.value = p.params.rate;
        stages.forEach((f, i) => f.frequency.value = 350 * Math.pow(1.7, i));
        depth.gain.value = p.params.depth / 10 * 700;
        mixG.gain.value = p.params.mix / 10;
      };
      break;
    }
    case 'wah': {
      const bp = ctx.createBiquadFilter(); bp.type = 'bandpass';
      const lfo = ctx.createOscillator(), depth = ctx.createGain();
      lfo.connect(depth); depth.connect(bp.frequency); lfo.start();
      const boost = ctx.createGain(); boost.gain.value = 1.6;
      chain([bp, boost]);
      apply = p => {
        bp.frequency.value = p.params.freq;
        bp.Q.value = p.params.q;
        lfo.frequency.value = Math.max(0.01, p.params.auto);
        depth.gain.value = p.params.auto > 0 ? p.params.freq * 0.55 : 0;
      };
      break;
    }
    case 'compressor': {
      const comp = ctx.createDynamicsCompressor();
      chain([comp]);
      apply = p => {
        comp.threshold.value = p.params.threshold;
        comp.ratio.value = p.params.ratio;
        comp.attack.value = p.params.attack;
        comp.release.value = 0.24;
      };
      break;
    }
    case 'eq': {
      const low = ctx.createBiquadFilter(); low.type = 'lowshelf'; low.frequency.value = 140;
      const mid = ctx.createBiquadFilter(); mid.type = 'peaking'; mid.frequency.value = 1000; mid.Q.value = 0.9;
      const high = ctx.createBiquadFilter(); high.type = 'highshelf'; high.frequency.value = 5200;
      chain([low, mid, high]);
      apply = p => { low.gain.value = p.params.low; mid.gain.value = p.params.mid; high.gain.value = p.params.high; };
      break;
    }
  }
  const setOn = on => {
    const t = ctx.currentTime;
    dry.gain.setTargetAtTime(on ? 0 : 1, t, 0.012);
    wet.gain.setTargetAtTime(on ? 1 : 0, t, 0.012);
  };
  apply(pedal);
  dry.gain.value = pedal.on ? 0 : 1;
  wet.gain.value = pedal.on ? 1 : 0;
  return { input, output, apply, setOn };
}
function soBoardRebuild(trackId) {
  if (!audioCtx || !tracks[trackId]) return;
  const board = soBoards[trackId] || [];
  const old = soBoardNodes[trackId];
  if (old) { try { old.input.disconnect(); old.output.disconnect(); } catch (e) {} }
  if (!board.length) { delete soBoardNodes[trackId]; rebuildTrackChain(trackId); return; }
  const input = audioCtx.createGain(), output = audioCtx.createGain();
  let last = input;
  const units = board.map(pedal => {
    const unit = soBuildPedal(audioCtx, pedal);
    last.connect(unit.input); last = unit.output;
    return unit;
  });
  last.connect(output);
  soBoardNodes[trackId] = { input, output, units };
  rebuildTrackChain(trackId); // wrap inserts board ahead of plugin slots
}
/* Insert pedalboard between pre and the plugin chain on every rebuild. */
const _soRebuildTrackChain = rebuildTrackChain;
rebuildTrackChain = function (id) {
  _soRebuildTrackChain(id);
  const board = soBoardNodes[id];
  const t = tracks[id];
  if (!board || !t) return;
  try { t.pre.disconnect(); } catch (e) {}
  t.pre.connect(board.input);
  const firstPlugin = t.pluginNodes.find(n => n);
  try { board.output.disconnect(); } catch (e) {}
  board.output.connect(firstPlugin || t.eqLow);
  if (window.revSend) t.pre.connect(revSend);
  if (window.delSend) t.pre.connect(delSend);
};
/* ---------- play panel UI (magic / arp / auto) ---------- */
function soToggleBtn(id, label, on) {
  return '<button id="' + id + '" aria-pressed="' + on + '" class="h-7 px-2.5 rounded-lg border text-xs font-medium transition ' +
    (on ? 'bg-emerald-600 border-emerald-500 text-white' : 'bg-zinc-900 hover:bg-zinc-800 border-zinc-800 text-zinc-300') + '">' + label + '</button>';
}
function soBuildPlayPanel() {
  const chords = $('#soChords');
  if (!chords || $('#soPlayPanel')) return;
  const panel = document.createElement('div');
  panel.id = 'soPlayPanel';
  panel.className = 'flex items-center gap-2 flex-wrap mt-2';
  panel.innerHTML =
    '<span class="text-[10px] text-zinc-500 uppercase">Magic</span>' +
    soToggleBtn('soMagicBtn', 'Chord', soMagic.on) +
    '<select id="soMagicType" class="h-7 px-2 rounded-lg bg-zinc-900 border border-zinc-800 text-xs">' +
      '<option value="auto">Auto</option><option value="major">Major</option><option value="minor">Minor</option>' +
      '<option value="dom7">7th</option><option value="sus">Sus</option><option value="add9">Add9</option></select>' +
    '<span class="text-zinc-700">|</span>' +
    '<span class="text-[10px] text-zinc-500 uppercase">Arp</span>' +
    soToggleBtn('soArpBtn', 'Arp', false) +
    '<select id="soArpPattern" class="h-7 px-2 rounded-lg bg-zinc-900 border border-zinc-800 text-xs">' +
      '<option value="up">Up</option><option value="down">Down</option><option value="updown">Up-Down</option><option value="random">Random</option></select>' +
    '<select id="soArpRate" class="h-7 px-2 rounded-lg bg-zinc-900 border border-zinc-800 text-xs">' +
      '<option value="8">1/8</option><option value="16" selected>1/16</option><option value="12">1/8T</option></select>' +
    '<select id="soArpOct" class="h-7 px-2 rounded-lg bg-zinc-900 border border-zinc-800 text-xs">' +
      '<option value="1">1 oct</option><option value="2">2 oct</option><option value="3">3 oct</option></select>' +
    '<label class="flex items-center gap-1 text-[11px] text-zinc-400">Gate <input id="soArpGate" type="range" min="10" max="100" value="80" class="knob so-range"></label>' +
    '<span class="text-zinc-700">|</span>' +
    '<span class="text-[10px] text-zinc-500 uppercase">Auto</span>' +
    SO_SYNTH_IDS.map(id => '<button data-so-auto="' + id + '" aria-pressed="false" class="h-7 px-2 rounded-lg border text-[11px] font-medium transition bg-zinc-900 hover:bg-zinc-800 border-zinc-800 text-zinc-300">' + SO_SYNTH_LABELS[id] + '</button>').join('') +
    '<label class="flex items-center gap-1 text-[11px] text-zinc-400">Density <input id="soAutoDensity" type="range" min="0" max="100" value="50" class="knob so-range"></label>';
  chords.parentNode.insertBefore(panel, chords.nextSibling);

  const paintToggle = (btn, on) => {
    btn.setAttribute('aria-pressed', String(on));
    btn.className = btn.className.replace(/bg-\S+|border-\S+|text-\S+/g, '').trim() +
      ' ' + (on ? 'bg-emerald-600 border-emerald-500 text-white' : 'bg-zinc-900 hover:bg-zinc-800 border-zinc-800 text-zinc-300');
  };
  panel._paintToggle = paintToggle;
  $('#soMagicBtn').onclick = () => { soMagic.on = !soMagic.on; paintToggle($('#soMagicBtn'), soMagic.on); };
  $('#soMagicType').onchange = e => { soMagic.type = e.target.value; };
  const arpCfg = () => soArp[currentPianoTrack];
  $('#soArpBtn').onclick = () => {
    arpCfg().on = !arpCfg().on;
    paintToggle($('#soArpBtn'), arpCfg().on);
    if (!arpCfg().on) { soHeld[currentPianoTrack].clear(); }
    soArpEnsureTimer();
  };
  $('#soArpPattern').onchange = e => { arpCfg().pattern = e.target.value; };
  $('#soArpRate').onchange = e => { arpCfg().rate = +e.target.value; };
  $('#soArpOct').onchange = e => { arpCfg().octaves = +e.target.value; };
  $('#soArpGate').oninput = e => { arpCfg().gate = +e.target.value / 100; };
  panel.querySelectorAll('[data-so-auto]').forEach(b => b.onclick = () => {
    const id = b.dataset.soAuto;
    soAuto.tracks[id] = !soAuto.tracks[id];
    paintToggle(b, soAuto.tracks[id]);
  });
  $('#soAutoDensity').oninput = e => { soAuto.density = +e.target.value / 100; };
  const trackSel = $('#pianoTrackSelect');
  if (trackSel) trackSel.addEventListener('change', soRefreshPlayPanel);
  soRefreshPlayPanel();
}
function soRefreshPlayPanel() {
  const panel = $('#soPlayPanel');
  if (!panel || !panel._paintToggle) return;
  const paint = panel._paintToggle;
  paint($('#soMagicBtn'), soMagic.on);
  $('#soMagicType').value = soMagic.type;
  const cfg = soArp[currentPianoTrack];
  paint($('#soArpBtn'), cfg.on);
  $('#soArpPattern').value = cfg.pattern;
  $('#soArpRate').value = String(cfg.rate);
  $('#soArpOct').value = String(cfg.octaves);
  $('#soArpGate').value = Math.round(cfg.gate * 100);
  panel.querySelectorAll('[data-so-auto]').forEach(b => paint(b, !!soAuto.tracks[b.dataset.soAuto]));
  $('#soAutoDensity').value = Math.round(soAuto.density * 100);
}

/* ---------- pedalboard UI ---------- */
function soBuildPedalboard() {
  const tab = $('#tab-plugins');
  if (!tab || $('#soPedalboard')) return;
  const style = document.createElement('style');
  style.textContent =
    'body.so-lh-locked #soPedalboard button,body.so-lh-locked #soPedalboard select,body.so-lh-locked #soPedalboard input{opacity:.3;pointer-events:none}' +
    '.so-pedal{scroll-snap-align:start}';
  document.head.appendChild(style);
  const panel = document.createElement('div');
  panel.id = 'soPedalboard';
  panel.className = 'p-3 sm:p-4 max-w-[1100px] mx-auto';
  const trackOpts = () => {
    const ids = (typeof trackDefs !== 'undefined' ? trackDefs.map(t => t.id) : []).concat(SO_SYNTH_IDS);
    return ids.map(id => {
      const def = (typeof trackDefs !== 'undefined' ? trackDefs.find(t => t.id === id) : null);
      const label = def ? def.name : SO_SYNTH_LABELS[id];
      return '<option value="' + id + '"' + (id === soBoardTrack ? ' selected' : '') + '>' + label + '</option>';
    }).join('');
  };
  panel.innerHTML =
    '<div class="p-4 rounded-2xl bg-zinc-950/70 border border-zinc-900">' +
      '<div class="flex items-center gap-2 flex-wrap mb-3">' +
        '<h3 class="font-semibold">Pedalboard</h3>' +
        '<select id="soBoardTrackSel" class="h-7 px-2 rounded-lg bg-zinc-900 border border-zinc-800 text-xs">' + trackOpts() + '</select>' +
        '<div class="flex-1"></div>' +
        '<select id="soPedalAddSel" class="h-7 px-2 rounded-lg bg-zinc-900 border border-zinc-800 text-xs">' +
          Object.entries(SO_PEDALS).map(([id, d]) => '<option value="' + id + '">' + d.name + '</option>').join('') +
        '</select>' +
        '<button id="soPedalAddBtn" class="h-7 px-2.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-medium">Add</button>' +
      '</div>' +
      '<div id="soBoardStrip" class="flex gap-2 overflow-x-auto pb-2" style="scroll-snap-type:x proximity"></div>' +
    '</div>';
  tab.insertBefore(panel, tab.firstChild);
  $('#soBoardTrackSel').onchange = e => { soBoardTrack = e.target.value; soRenderBoard(); };
  $('#soPedalAddBtn').onclick = async () => {
    await initAudio();
    const type = $('#soPedalAddSel').value;
    (soBoards[soBoardTrack] = soBoards[soBoardTrack] || []).push(soPedalDefaults(type));
    soBoardRebuild(soBoardTrack);
    soRenderBoard();
  };
  soRenderBoard();
}
function soRenderBoard() {
  const strip = $('#soBoardStrip');
  if (!strip) return;
  const board = soBoards[soBoardTrack] || [];
  if (!board.length) {
    strip.innerHTML = '<div class="text-xs text-zinc-500 py-3">No pedals on this track.</div>';
    return;
  }
  strip.innerHTML = '';
  board.forEach((pedal, i) => {
    const def = SO_PEDALS[pedal.type];
    const card = document.createElement('div');
    card.className = 'so-pedal shrink-0 w-[132px] rounded-xl border p-2 ' + (pedal.on ? 'border-zinc-700 bg-zinc-900' : 'border-zinc-900 bg-zinc-950 opacity-60');
    card.style.borderTop = '3px solid ' + def.color;
    let html =
      '<div class="flex items-center justify-between mb-1">' +
        '<span class="text-xs font-bold tracking-wide">' + def.name + '</span>' +
        '<button data-act="remove" title="Remove" class="text-zinc-500 hover:text-white text-sm leading-none px-1">×</button>' +
      '</div>';
    if (pedal.type === 'amp') {
      html += '<select data-act="model" class="w-full h-6 mb-1 px-1 rounded bg-zinc-950 border border-zinc-800 text-[11px]">' +
        Object.entries(SO_AMP_MODELS).map(([id, m]) => '<option value="' + id + '"' + (pedal.model === id ? ' selected' : '') + '>' + m.name + '</option>').join('') +
        '</select>';
    }
    def.params.forEach(([id, label, min, max]) => {
      html += '<label class="block text-[10px] text-zinc-400 mt-1">' + label +
        '<input data-param="' + id + '" type="range" min="' + min + '" max="' + max + '" step="' + ((max - min) / 100) + '" value="' + pedal.params[id] + '" class="knob w-full"></label>';
    });
    html +=
      '<div class="flex items-center justify-between mt-2">' +
        '<button data-act="left" title="Move left" class="h-6 w-6 rounded bg-zinc-950 border border-zinc-800 text-xs" ' + (i === 0 ? 'disabled style="opacity:.3"' : '') + '>‹</button>' +
        '<button data-act="stomp" aria-pressed="' + pedal.on + '" title="On/off" class="h-6 w-6 rounded-full border-2 ' + (pedal.on ? 'bg-emerald-500 border-emerald-300' : 'bg-zinc-800 border-zinc-600') + '"></button>' +
        '<button data-act="right" title="Move right" class="h-6 w-6 rounded bg-zinc-950 border border-zinc-800 text-xs" ' + (i === board.length - 1 ? 'disabled style="opacity:.3"' : '') + '>›</button>' +
      '</div>';
    card.innerHTML = html;
    card.querySelectorAll('[data-param]').forEach(inp => inp.oninput = () => {
      pedal.params[inp.dataset.param] = +inp.value;
      const unit = soBoardNodes[soBoardTrack] && soBoardNodes[soBoardTrack].units[i];
      if (unit) unit.apply(pedal);
    });
    const modelSel = card.querySelector('[data-act="model"]');
    if (modelSel) modelSel.onchange = () => {
      pedal.model = modelSel.value;
      const unit = soBoardNodes[soBoardTrack] && soBoardNodes[soBoardTrack].units[i];
      if (unit) unit.apply(pedal);
    };
    card.querySelector('[data-act="stomp"]').onclick = async () => {
      await initAudio();
      pedal.on = !pedal.on;
      const unit = soBoardNodes[soBoardTrack] && soBoardNodes[soBoardTrack].units[i];
      if (unit) unit.setOn(pedal.on); else soBoardRebuild(soBoardTrack);
      soRenderBoard();
    };
    card.querySelector('[data-act="remove"]').onclick = () => {
      board.splice(i, 1);
      soBoardRebuild(soBoardTrack);
      soRenderBoard();
    };
    const move = dir => {
      const j = i + dir;
      if (j < 0 || j >= board.length) return;
      [board[i], board[j]] = [board[j], board[i]];
      soBoardRebuild(soBoardTrack);
      soRenderBoard();
    };
    card.querySelector('[data-act="left"]').onclick = () => move(-1);
    card.querySelector('[data-act="right"]').onclick = () => move(1);
    strip.appendChild(card);
  });
}
/* ---------- play/board persistence ---------- */
function soPlaySerialize() {
  return {
    magic: Object.assign({}, soMagic),
    arp: JSON.parse(JSON.stringify(soArp)),
    auto: { density: soAuto.density, tracks: Object.assign({}, soAuto.tracks) },
  };
}
function soPlayLoad(data) {
  if (!data || typeof data !== 'object') return;
  if (data.magic) { soMagic.on = !!data.magic.on; if (data.magic.type) soMagic.type = data.magic.type; }
  if (data.arp) SO_SYNTH_IDS.forEach(id => {
    if (data.arp[id]) soArp[id] = Object.assign(SO_ARP_DEFAULT(), data.arp[id]);
  });
  if (data.auto) {
    if (typeof data.auto.density === 'number') soAuto.density = soClamp(data.auto.density, 0, 1);
    if (data.auto.tracks) SO_SYNTH_IDS.forEach(id => soAuto.tracks[id] = !!data.auto.tracks[id]);
  }
  soRefreshPlayPanel();
}
function soBoardsSerialize() {
  const out = {};
  for (const id in soBoards) if (soBoards[id].length) out[id] = JSON.parse(JSON.stringify(soBoards[id]));
  return out;
}
function soBoardsLoad(data) {
  const prev = Object.keys(soBoards);
  soBoards = {};
  if (data && typeof data === 'object') {
    for (const id in data) {
      if (!Array.isArray(data[id])) continue;
      soBoards[id] = data[id].filter(p => p && SO_PEDALS[p.type]).map(p => {
        const d = soPedalDefaults(p.type);
        d.on = p.on !== false;
        if (p.model && SO_AMP_MODELS[p.model]) d.model = p.model;
        Object.assign(d.params, p.params || {});
        return d;
      });
      if (!soBoards[id].length) delete soBoards[id];
    }
  }
  if (audioCtx) [...new Set(prev.concat(Object.keys(soBoards)))].forEach(id => soBoardRebuild(id));
  soRenderBoard();
}
SO.magic = () => Object.assign({}, soMagic);
SO.magicChord = soMagicChordNotes;
SO.arp = () => JSON.parse(JSON.stringify(soArp));
SO.arpLog = () => soArpLog.slice();
SO.auto = () => JSON.parse(JSON.stringify(soAuto));
SO.autoLog = () => soAutoLog.slice();
SO.autoNoteForStep = soAutoNoteForStep;
SO.boards = () => soBoardsSerialize();
SO.buildPedal = soBuildPedal;
/* ================= 9. Play tab — borrowed from Sounding Things Out =================
   Kyle's earlier prototype (github.com/Kmberry1989/sounding-things-out):
   theremin pad (up = higher, sideways = louder, snap to scale), motion
   instruments (tilt-to-play + camera-motion, pentatonic so it always
   fits), five Learn lessons (pitch meter, clap timing, call & response,
   harmony stacking, FX seasoning), and profiles (name/bio/photo there;
   here a profile also carries your Sounding Out settings). Adapted to
   the current key/scale/track system; arm-and-record left behind (no
   audio-track recording here) in favour of write-to-roll for theremin. */
let soPlayCleanup = [];
function soPlayNoteName(midi) { return SO_NOTES12[((midi % 12) + 12) % 12] + (Math.floor(midi / 12) - 1); }
function soBuildPlayTab() {
  if ($('#tab-play')) return;
  const nav = document.querySelector('.tab-btn');
  if (!nav) return;
  const btn = document.createElement('button');
  btn.dataset.tab = 'play';
  btn.className = 'tab-btn px-3 h-7 rounded-lg text-[13px] font-medium text-zinc-400 hover:text-zinc-200';
  btn.textContent = 'Play';
  const jamBtn = document.querySelector('[data-tab="jam"]');
  jamBtn.parentNode.insertBefore(btn, jamBtn);
  btn.onclick = () => {
    $$('.tab-btn').forEach(x => x.classList.remove('active', 'bg-zinc-800', 'text-white'));
    btn.classList.add('active', 'bg-zinc-800', 'text-white');
    $$('.tab-panel').forEach(p => p.classList.add('hidden'));
    $('#tab-play').classList.remove('hidden');
    soActiveTab = 'play';
    soRefreshToolbar();
  };
  const section = document.createElement('section');
  section.id = 'tab-play';
  section.className = 'tab-panel absolute inset-0 overflow-auto hidden';
  section.innerHTML =
    '<div class="p-3 sm:p-4 max-w-[1100px] mx-auto grid md:grid-cols-2 gap-4">' +
      '<div class="p-4 rounded-2xl bg-zinc-950/70 border border-zinc-900">' +
        '<div class="flex items-center gap-2 mb-2"><h3 class="font-semibold">Theremin</h3>' +
        '<span id="soThNote" class="text-sm mono text-violet-300">–</span><div class="flex-1"></div>' +
        '<label class="flex items-center gap-1 text-xs text-zinc-300 cursor-pointer"><input id="soThSnap" type="checkbox" checked class="accent-emerald-500"> Snap</label>' +
        '<label class="flex items-center gap-1 text-xs text-zinc-300 cursor-pointer"><input id="soThWrite" type="checkbox" class="accent-emerald-500"> Write to roll</label></div>' +
        '<div id="soThPad" class="relative rounded-xl border border-violet-900/60 overflow-hidden" style="height:220px;touch-action:none;background:linear-gradient(180deg,#2e1065,#09090b)">' +
          '<div id="soThDot" class="absolute w-5 h-5 rounded-full bg-violet-300 shadow-lg shadow-violet-500/50 hidden" style="transform:translate(-50%,-50%)"></div>' +
          '<div class="absolute bottom-2 w-full text-center text-[11px] text-zinc-400">up = higher · sideways = louder</div>' +
        '</div>' +
      '</div>' +
      '<div class="p-4 rounded-2xl bg-zinc-950/70 border border-zinc-900">' +
        '<div class="flex items-center gap-2 mb-2"><h3 class="font-semibold">Motion</h3>' +
        '<span id="soMotNote" class="text-sm mono text-emerald-300"></span></div>' +
        '<p class="text-xs text-zinc-500 mb-3">Move and it plays notes that fit the key.</p>' +
        '<div class="flex items-center gap-2 flex-wrap">' +
          '<button id="soTiltBtn" class="h-8 px-3 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-medium">Tilt mode</button>' +
          '<button id="soCamBtn" class="h-8 px-3 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-xs">Camera mode</button>' +
          '<button id="soMotStop" class="h-8 px-3 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-xs hidden">Stop</button>' +
        '</div>' +
        '<canvas id="soCamView" width="160" height="120" class="hidden mt-3 rounded-lg border border-zinc-800"></canvas>' +
        '<p id="soMotState" class="text-xs text-zinc-500 mt-2"></p>' +
      '</div>' +
      '<div class="p-4 rounded-2xl bg-zinc-950/70 border border-zinc-900">' +
        '<h3 class="font-semibold mb-2">Learn</h3>' +
        '<div id="soLessonList" class="space-y-2"></div>' +
        '<div id="soLessonDetail" class="hidden">' +
          '<button id="soLessonBack" class="h-7 px-2.5 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-xs mb-2">Back</button>' +
          '<div id="soLessonBody"></div>' +
        '</div>' +
      '</div>' +
      '<div class="p-4 rounded-2xl bg-zinc-950/70 border border-zinc-900">' +
        '<h3 class="font-semibold mb-2">Profiles</h3>' +
        '<div id="soProfileList" class="space-y-2 mb-3"></div>' +
        '<div class="flex items-center gap-2 flex-wrap">' +
          '<input id="soProfileName" type="text" placeholder="Name" class="h-8 px-2 rounded-lg bg-zinc-900 border border-zinc-800 text-xs w-32">' +
          '<input id="soProfileBio" type="text" placeholder="Bio" class="h-8 px-2 rounded-lg bg-zinc-900 border border-zinc-800 text-xs flex-1 min-w-[120px]">' +
          '<button id="soProfileSave" class="h-8 px-3 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-medium">Save profile</button>' +
        '</div>' +
      '</div>' +
    '</div>';
  const main = document.querySelector('main');
  main.appendChild(section);
  soBuildTheremin();
  soBuildMotion();
  soRenderLessons();
  soRenderProfiles();
  $('#soLessonBack').onclick = () => {
    soPlayCleanup.forEach(fn => { try { fn(); } catch (e) {} });
    soPlayCleanup = [];
    $('#soLessonList').classList.remove('hidden');
    $('#soLessonDetail').classList.add('hidden');
  };
  $('#soProfileSave').onclick = soProfileSaveCurrent;
}

/* --- theremin (STO: sine + vibrato, snap to scale) --- */
let soThNodes = null, soThLastWritten = null;
function soThereminFreq(x, y, snap) {
  const root = 60 + soKeyRoot;
  let midi = root + 24 - y * 24;
  if (snap) midi = soNearestScaleMidi(Math.round(midi));
  return { midi, freq: 440 * Math.pow(2, (midi - 69) / 12), vol: 0.05 + x * 0.45 };
}
function soBuildTheremin() {
  const pad = $('#soThPad'), dot = $('#soThDot');
  if (!pad) return;
  const pos = e => {
    const r = pad.getBoundingClientRect();
    return { x: soClamp((e.clientX - r.left) / r.width, 0, 1), y: soClamp((e.clientY - r.top) / r.height, 0, 1) };
  };
  const apply = p => {
    const snap = $('#soThSnap').checked;
    const { midi, freq, vol } = soThereminFreq(p.x, p.y, snap);
    const t = audioCtx.currentTime;
    soThNodes.o.frequency.setTargetAtTime(freq, t, 0.03);
    soThNodes.g.gain.setTargetAtTime(vol * soDynFactor(), t, 0.05);
    dot.style.left = (p.x * 100) + '%';
    dot.style.top = (p.y * 100) + '%';
    $('#soThNote').textContent = soPlayNoteName(Math.round(midi));
    if ($('#soThWrite').checked && isPlaying) {
      const note = soClamp(Math.round(midi) - 60, 0, NOTES - 1);
      const step = currentStep;
      const key = step + ':' + note;
      if (soThLastWritten !== key) {
        soThLastWritten = key;
        if (!pianoPattern.some(n => n.step === step && n.note === note && n.track === currentPianoTrack)) {
          pianoPattern.push({ step, note, vel: 0.9, track: currentPianoTrack, len: 1 });
          drawPianoNotes();
        }
      }
    }
    return { midi, freq, vol };
  };
  pad.addEventListener('pointerdown', async e => {
    e.preventDefault();
    await initAudio();
    if (audioCtx.state === 'suspended') await audioCtx.resume();
    try { pad.setPointerCapture(e.pointerId); } catch (err) {}
    const o = audioCtx.createOscillator(), g = audioCtx.createGain();
    const vib = audioCtx.createOscillator(), vg = audioCtx.createGain();
    o.type = 'sine';
    vib.frequency.value = 5.5;
    const dest = tracks[currentPianoTrack] ? tracks[currentPianoTrack].input : masterGain;
    o.connect(g); g.connect(dest);
    vib.connect(vg); vg.connect(o.frequency);
    const p = pos(e);
    const { freq } = soThereminFreq(p.x, p.y, $('#soThSnap').checked);
    o.frequency.value = freq;
    vg.gain.value = freq * 0.006;
    g.gain.value = 0;
    o.start(); vib.start();
    soThNodes = { o, g, vib };
    dot.classList.remove('hidden');
    apply(p);
  });
  pad.addEventListener('pointermove', e => { if (soThNodes) { e.preventDefault(); apply(pos(e)); } });
  const end = () => {
    if (!soThNodes) return;
    const { o, g, vib } = soThNodes, t = audioCtx.currentTime;
    g.gain.setTargetAtTime(0.0001, t, 0.08);
    setTimeout(() => { try { o.stop(); vib.stop(); } catch (e) {} }, 400);
    soThNodes = null; soThLastWritten = null;
    dot.classList.add('hidden');
    $('#soThNote').textContent = '–';
  };
  ['pointerup', 'pointerleave', 'pointercancel'].forEach(ev => pad.addEventListener(ev, end));
}

/* --- motion (STO: tilt gamma -> pentatonic, beta -> volume;
       camera frame-diff -> pentatonic notes) --- */
let soMotOsc = null, soMotCleanup = null;
function soMotionNote(gamma, beta) {
  const penta = SO_SCALES['Pentatonic Major'];
  const idx = soClamp(Math.round((gamma + 45) / 90 * 7), 0, 7);
  const midi = 60 + soKeyRoot + penta[idx % 5] + Math.floor(idx / 5) * 12;
  const vol = soClamp(0.15 + Math.abs(beta || 0) / 90 * 0.5, 0, 0.6);
  return { midi, vol };
}
function soMotTone(midi, vol) {
  if (!audioCtx) return;
  if (!soMotOsc) {
    const o = audioCtx.createOscillator(), g = audioCtx.createGain();
    o.type = 'triangle';
    const dest = tracks[currentPianoTrack] ? tracks[currentPianoTrack].input : masterGain;
    o.connect(g); g.connect(dest); o.start();
    soMotOsc = { o, g };
  }
  const t = audioCtx.currentTime;
  soMotOsc.o.frequency.setTargetAtTime(440 * Math.pow(2, (midi - 69) / 12), t, 0.05);
  soMotOsc.g.gain.setTargetAtTime(vol, t, 0.08);
}
function soMotQuiet() {
  if (soMotOsc && audioCtx) soMotOsc.g.gain.setTargetAtTime(0.0001, audioCtx.currentTime, 0.1);
}
function soMotStopAll() {
  if (soMotCleanup) { try { soMotCleanup(); } catch (e) {} soMotCleanup = null; }
  soMotQuiet();
  const stop = $('#soMotStop'); if (stop) stop.classList.add('hidden');
  const note = $('#soMotNote'); if (note) note.textContent = '';
  const cv = $('#soCamView'); if (cv) cv.classList.add('hidden');
}
function soBuildMotion() {
  const state = msg => { const el = $('#soMotState'); if (el) el.textContent = msg; };
  $('#soMotStop').onclick = () => { soMotStopAll(); state(''); };
  $('#soTiltBtn').onclick = async () => {
    await initAudio();
    soMotStopAll();
    try {
      if (typeof DeviceOrientationEvent !== 'undefined' && DeviceOrientationEvent.requestPermission) {
        const res = await DeviceOrientationEvent.requestPermission();
        if (res !== 'granted') { state('Motion permission denied.'); return; }
      }
    } catch (e) { state('Motion permission denied.'); return; }
    $('#soMotStop').classList.remove('hidden');
    state('Tilt to play.');
    const h = e => {
      if (e.gamma == null) return;
      const { midi, vol } = soMotionNote(e.gamma, e.beta);
      soMotTone(midi, vol);
      $('#soMotNote').textContent = soPlayNoteName(midi);
    };
    window.addEventListener('deviceorientation', h);
    soMotCleanup = () => window.removeEventListener('deviceorientation', h);
  };
  $('#soCamBtn').onclick = async () => {
    await initAudio();
    soMotStopAll();
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'user', width: { ideal: 320 } } });
    } catch (e) { state('Camera unavailable.'); return; }
    const cv = $('#soCamView');
    cv.classList.remove('hidden');
    $('#soMotStop').classList.remove('hidden');
    state('Move to play.');
    const v = document.createElement('video');
    v.muted = true; v.playsInline = true; v.srcObject = stream;
    await v.play();
    const cx = cv.getContext('2d', { willReadFrequently: true });
    cx.drawImage(v, 0, 0, 160, 120);
    let prev = cx.getImageData(0, 0, 160, 120), last = 0;
    const penta = SO_SCALES['Pentatonic Major'];
    const iv = setInterval(() => {
      cx.drawImage(v, 0, 0, 160, 120);
      const cur = cx.getImageData(0, 0, 160, 120);
      let diff = 0;
      const a = prev.data, b = cur.data;
      for (let i = 0; i < a.length; i += 16) diff += Math.abs(a[i] - b[i]);
      diff /= (a.length / 16 * 255);
      prev = cur;
      if (diff > 0.06 && Date.now() - last > 320) {
        last = Date.now();
        const midi = 60 + soKeyRoot + penta[Math.floor(Math.random() * 5)] + 12;
        const note = soClamp(midi - 60, 0, NOTES - 1);
        playSynthNote(currentPianoTrack, note, audioCtx.currentTime, 0.85, 4);
        $('#soMotNote').textContent = soPlayNoteName(midi);
      }
    }, 120);
    soMotCleanup = () => { clearInterval(iv); stream.getTracks().forEach(t => t.stop()); };
  };
}
/* --- Learn: STO's five lessons, adapted to current key/scale/bpm --- */
const SO_LESSONS = [
  { id: 'key', tag: 'HARMONY 101', title: 'Find the key together',
    body: 'Before anyone plays a note, hum the home note together. If everyone can find this one note, you already sound like a band. The needle shows how close you are.',
    build: el => soPitchMeter(el, 60 + soKeyRoot, 'Hum until the needle parks in the green. That note is home.') },
  { id: 'count', tag: 'TIMING', title: 'The mighty 1-2-3-4',
    body: 'Great bands breathe together. Tap the big button exactly on each click. 8 taps, then we score you (kindly).',
    build: el => soClapGame(el) },
  { id: 'call', tag: 'LISTENING', title: 'Call & response',
    body: 'Music is conversation. The app sings a little 4-note phrase — you sing it back on the buttons. Wrong notes are just jazz.',
    build: el => soCallResponse(el) },
  { id: 'stack', tag: 'HARMONY 102', title: 'Stack a harmony',
    body: 'One person holds the home note (the drone). You sing above it — aim for the sparkly notes: the 3rd or the 5th.',
    build: el => soHarmonyStack(el) },
  { id: 'fx', tag: 'PRODUCER BRAIN', title: 'Seasoning: FX',
    body: 'Record 3 seconds of anything — your voice, a clap, a sneeze. Then drag the sliders and hear it turn into a record.',
    build: el => soFxPlayground(el) },
];
function soRenderLessons() {
  const list = $('#soLessonList');
  if (!list) return;
  list.innerHTML = '';
  SO_LESSONS.forEach(ls => {
    const d = document.createElement('button');
    d.className = 'w-full text-left p-3 rounded-xl bg-zinc-900/60 border border-zinc-800 hover:border-zinc-700 transition';
    d.innerHTML = '<div class="text-[10px] tracking-widest text-cyan-400 font-semibold">' + ls.tag + '</div>' +
      '<div class="font-medium text-sm">' + ls.title + '</div>' +
      '<div class="text-xs text-zinc-500">' + ls.body.split('.')[0] + '.</div>';
    d.onclick = () => {
      soPlayCleanup.forEach(fn => { try { fn(); } catch (e) {} });
      soPlayCleanup = [];
      list.classList.add('hidden');
      $('#soLessonDetail').classList.remove('hidden');
      const b = $('#soLessonBody');
      b.innerHTML = '<div class="text-[10px] tracking-widest text-cyan-400 font-semibold">' + ls.tag + '</div>' +
        '<h4 class="font-semibold">' + ls.title + '</h4><p class="text-xs text-zinc-400 mb-3">' + ls.body + '</p><div id="soLessonWidget"></div>';
      ls.build($('#soLessonWidget'));
    };
    list.appendChild(d);
  });
}
async function soMicAnalyser() {
  await initAudio();
  const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } });
  const src = audioCtx.createMediaStreamSource(stream);
  const an = audioCtx.createAnalyser();
  an.fftSize = 2048;
  src.connect(an);
  return { stream, an };
}
function soMeterHTML() {
  return '<div class="relative h-12 rounded-xl bg-zinc-900 border border-zinc-800 overflow-hidden mb-2">' +
    '<div class="so-meter-zone absolute top-0 bottom-0 bg-emerald-500/25" style="left:40%;width:20%"></div>' +
    '<div class="so-meter-needle absolute top-0 bottom-0 w-0.5 bg-amber-400" style="left:50%"></div>' +
    '<div class="so-meter-label absolute inset-0 grid place-items-center text-sm mono text-zinc-200">—</div></div>';
}
function soPitchMeter(el, targetMidi, hint) {
  el.innerHTML = soMeterHTML() +
    '<button class="so-pm-start h-8 px-3 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-medium">Start mic</button>' +
    '<p class="so-pm-hint text-xs text-zinc-500 mt-2">' + hint + '</p>';
  el.querySelector('.so-pm-start').onclick = async e => {
    e.target.classList.add('hidden');
    let mic;
    try { mic = await soMicAnalyser(); }
    catch (err) { el.querySelector('.so-pm-hint').textContent = 'Mic unavailable.'; return; }
    const buf = new Float32Array(mic.an.fftSize);
    const iv = setInterval(() => {
      mic.an.getFloatTimeDomainData(buf);
      const f = soDetectPitch(buf, audioCtx.sampleRate);
      const needle = el.querySelector('.so-meter-needle'), label = el.querySelector('.so-meter-label');
      if (!f) { label.textContent = '…make a sound'; return; }
      const midi = 69 + 12 * Math.log2(f / 440);
      // nearest octave of the target
      let ref = targetMidi;
      while (ref < midi - 6) ref += 12;
      while (ref > midi + 6) ref -= 12;
      const cents = (midi - ref) * 100;
      needle.style.left = soClamp(50 + cents * 0.7, 4, 96) + '%';
      label.textContent = soPlayNoteName(Math.round(midi)) + ' — ' +
        (Math.abs(cents) < 15 ? 'LOCKED IN' : cents > 0 ? Math.round(cents) + '¢ sharp' : Math.round(-cents) + '¢ flat');
      el.querySelector('.so-pm-hint').textContent = Math.abs(cents) < 15 ? 'That is it — hold it. That is home.' : hint;
    }, 90);
    soPlayCleanup.push(() => { clearInterval(iv); mic.stream.getTracks().forEach(t => t.stop()); });
  };
}
function soClapGame(el) {
  el.innerHTML =
    '<button class="so-cg-tap w-full h-24 rounded-2xl bg-zinc-900 border border-zinc-800 text-xl font-bold disabled:opacity-40" disabled>TAP</button>' +
    '<div class="so-cg-score text-center text-sm mono my-2">press start</div>' +
    '<button class="so-cg-start w-full h-8 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-medium">Start (8 clicks)</button>' +
    '<p class="so-cg-feed text-xs text-zinc-500 mt-2"></p>';
  el.querySelector('.so-cg-start').onclick = async e => {
    await initAudio();
    e.target.classList.add('hidden');
    const tap = el.querySelector('.so-cg-tap');
    tap.disabled = false;
    const beat = 60 / bpm, t0 = audioCtx.currentTime + 0.15;
    let n = 0; const hits = [];
    const click = (time, accent) => {
      const o = audioCtx.createOscillator(), g = audioCtx.createGain();
      o.frequency.value = accent ? 1560 : 1040;
      g.gain.setValueAtTime(0.25, time);
      g.gain.exponentialRampToValueAtTime(0.001, time + 0.06);
      o.connect(g); g.connect(masterGain);
      o.start(time); o.stop(time + 0.08);
    };
    const iv = setInterval(() => {
      if (n >= 8) {
        clearInterval(iv);
        tap.disabled = true;
        const good = hits.filter(h => h < 0.09).length;
        el.querySelector('.so-cg-score').textContent = good + '/8 locked in';
        el.querySelector('.so-cg-feed').textContent = good >= 7 ? 'Certified pocket. The band fears you.'
          : good >= 4 ? 'Solid. A couple drifted — breathe with the click.'
          : 'The click is your friend. Feel it in your chest, not your brain.';
        return;
      }
      click(audioCtx.currentTime + 0.02, n === 0);
      n++;
    }, beat * 1000);
    soPlayCleanup.push(() => clearInterval(iv));
    tap.onclick = () => {
      const now = audioCtx.currentTime, ph = (now - t0) % beat, err = Math.min(ph, beat - ph);
      hits.push(err);
      el.querySelector('.so-cg-score').textContent = err < 0.09 ? 'nice' : err < 0.18 ? 'close' : 'drift';
    };
  };
}
function soCallResponse(el) {
  const deg = [0, 4, 7, 12], names = ['1', '3', '5', '8'];
  let phrase = [], guess = [], playing = false;
  el.innerHTML =
    '<div class="flex justify-center gap-2 mb-2">' +
      deg.map((d, i) => '<button data-i="' + i + '" class="so-cr-btn w-14 h-14 rounded-xl bg-zinc-900 border border-zinc-800 text-lg font-bold">' + names[i] + '</button>').join('') +
    '</div>' +
    '<div class="flex gap-2"><button class="so-cr-play flex-1 h-8 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-medium">Hear the phrase</button>' +
    '<button class="so-cr-new h-8 px-3 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-xs">New phrase</button></div>' +
    '<p class="so-cr-feed text-center text-sm mono mt-2"></p>';
  const playNote = (midi, time) => {
    const o = audioCtx.createOscillator(), g = audioCtx.createGain();
    o.type = 'triangle';
    o.frequency.value = 440 * Math.pow(2, (midi - 69) / 12);
    g.gain.setValueAtTime(0.4, time);
    g.gain.exponentialRampToValueAtTime(0.001, time + 0.4);
    o.connect(g); g.connect(masterGain);
    o.start(time); o.stop(time + 0.45);
  };
  const newPhrase = () => { phrase = [0, 1, 2, 3].map(() => Math.floor(Math.random() * 4)); guess = []; el.querySelector('.so-cr-feed').textContent = ''; };
  newPhrase();
  el.querySelector('.so-cr-play').onclick = async () => {
    if (playing) return;
    playing = true;
    await initAudio();
    const root = 60 + soKeyRoot, t0 = audioCtx.currentTime + 0.1;
    phrase.forEach((d, i) => playNote(root + deg[d], t0 + i * 0.45));
    setTimeout(() => playing = false, phrase.length * 450 + 200);
  };
  el.querySelector('.so-cr-new').onclick = newPhrase;
  el.querySelectorAll('.so-cr-btn').forEach(b => b.onclick = async () => {
    await initAudio();
    const i = +b.dataset.i;
    playNote(60 + soKeyRoot + deg[i], audioCtx.currentTime);
    guess.push(i);
    b.classList.add('bg-emerald-700');
    setTimeout(() => b.classList.remove('bg-emerald-700'), 150);
    if (guess.length === phrase.length) {
      const ok = guess.every((g, j) => g === phrase[j]);
      el.querySelector('.so-cr-feed').textContent = ok ? 'Nailed it.' : 'Close — hear the phrase and try again.';
      guess = [];
    }
  });
  el._soPhrase = () => phrase.slice();
}
function soHarmonyStack(el) {
  el.innerHTML =
    '<button class="so-hs-drone w-full h-8 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-medium mb-2">Hold the home note (drone)</button>' +
    soMeterHTML() +
    '<button class="so-hs-mic hidden h-8 px-3 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-xs">Sing over it</button>' +
    '<p class="so-hs-hint text-xs text-zinc-500 mt-2">One friend holds the drone. You aim for the sparkly notes.</p>';
  let drone = null;
  const stopDrone = () => { if (drone) { drone.forEach(o => { try { o.stop(); } catch (e) {} }); drone = null; } };
  el.querySelector('.so-hs-drone').onclick = async e => {
    await initAudio();
    if (drone) { stopDrone(); e.target.textContent = 'Hold the home note (drone)'; return; }
    const r = 440 * Math.pow(2, (48 + soKeyRoot - 69) / 12);
    drone = [-4, 4].map(dt => {
      const o = audioCtx.createOscillator(), g = audioCtx.createGain();
      o.type = 'sawtooth'; o.frequency.value = r; o.detune.value = dt; g.gain.value = 0.05;
      o.connect(g); g.connect(masterGain); o.start();
      return o;
    });
    e.target.textContent = 'Stop drone';
    el.querySelector('.so-hs-mic').classList.remove('hidden');
  };
  soPlayCleanup.push(stopDrone);
  el.querySelector('.so-hs-mic').onclick = async e => {
    e.target.classList.add('hidden');
    let mic;
    try { mic = await soMicAnalyser(); }
    catch (err) { el.querySelector('.so-hs-hint').textContent = 'Mic unavailable.'; return; }
    const buf = new Float32Array(mic.an.fftSize);
    const iv = setInterval(() => {
      mic.an.getFloatTimeDomainData(buf);
      const f = soDetectPitch(buf, audioCtx.sampleRate);
      if (!f) return;
      const midi = 69 + 12 * Math.log2(f / 440);
      const st = ((Math.round(midi) - soKeyRoot) % 12 + 12) % 12;
      el.querySelector('.so-meter-label').textContent = soPlayNoteName(Math.round(midi));
      el.querySelector('.so-meter-needle').style.left = (8 + st / 12 * 84) + '%';
      const zone = el.querySelector('.so-meter-zone');
      zone.style.left = (8 + 4 / 12 * 84 - 8) + '%'; zone.style.width = '16%';
      const targets = { 0: 'home (octave up)', 4: 'the 3rd', 7: 'the 5th' };
      el.querySelector('.so-hs-hint').textContent = targets[st]
        ? 'That is ' + targets[st] + ' — hold it.'
        : 'Slide around… the sparkly notes are the 3rd and the 5th.';
    }, 100);
    soPlayCleanup.push(() => { clearInterval(iv); mic.stream.getTracks().forEach(t => t.stop()); });
  };
}
function soFxPlayground(el) {
  el.innerHTML =
    '<button class="so-fx-rec w-full h-16 rounded-2xl bg-zinc-900 border border-zinc-800 font-bold">HOLD 3s</button>' +
    '<div class="mt-2 space-y-1">' +
      '<label class="flex items-center gap-2 text-[11px] text-zinc-400">Auto-tune <input data-fx="tune" type="range" min="0" max="1" step="0.01" value="0.5" class="knob flex-1"></label>' +
      '<label class="flex items-center gap-2 text-[11px] text-zinc-400">Echo <input data-fx="echo" type="range" min="0" max="1" step="0.01" value="0.3" class="knob flex-1"></label>' +
      '<label class="flex items-center gap-2 text-[11px] text-zinc-400">Reverb <input data-fx="verb" type="range" min="0" max="1" step="0.01" value="0.4" class="knob flex-1"></label>' +
    '</div>' +
    '<button class="so-fx-play hidden w-full h-8 mt-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-medium">Hear it seasoned</button>' +
    '<p class="so-fx-state text-xs text-zinc-500 mt-1"></p>';
  let buf = null;
  el.querySelector('.so-fx-rec').addEventListener('pointerdown', async e => {
    e.preventDefault();
    await initAudio();
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const mr = new MediaRecorder(stream), chunks = [];
      mr.ondataavailable = x => { if (x.data.size) chunks.push(x.data); };
      mr.onstop = async () => {
        stream.getTracks().forEach(t => t.stop());
        const ab = await new Blob(chunks).arrayBuffer();
        buf = await audioCtx.decodeAudioData(ab);
        el.querySelector('.so-fx-play').classList.remove('hidden');
        el.querySelector('.so-fx-state').textContent = 'Got it.';
      };
      mr.start();
      setTimeout(() => { if (mr.state !== 'inactive') mr.stop(); }, 3000);
    } catch (err) { el.querySelector('.so-fx-state').textContent = 'Mic unavailable.'; }
  });
  el.querySelector('.so-fx-play').onclick = async () => {
    if (!buf) return;
    await initAudio();
    const val = id => +el.querySelector('[data-fx="' + id + '"]').value;
    let playBuf = buf;
    if (val('tune') > 0.05 && typeof soHardTuneBuffer === 'function') {
      try { playBuf = await soHardTuneBuffer(buf); } catch (e) {}
    }
    const sr = 44100;
    const oc = new OfflineAudioContext(2, Math.ceil(sr * (playBuf.duration + 1)), sr);
    const src = oc.createBufferSource(); src.buffer = playBuf;
    const dry = oc.createGain(); dry.gain.value = 0.9;
    src.connect(dry); dry.connect(oc.destination);
    const delay = oc.createDelay(2); delay.delayTime.value = 60 / bpm * 0.75;
    const fb = oc.createGain(); fb.gain.value = 0.35;
    const echoG = oc.createGain(); echoG.gain.value = val('echo') * 0.7;
    src.connect(delay); delay.connect(fb); fb.connect(delay); delay.connect(echoG); echoG.connect(oc.destination);
    const conv = oc.createConvolver(); conv.buffer = soImpulse(oc, 1.8, 2.2);
    const verbG = oc.createGain(); verbG.gain.value = val('verb') * 0.8;
    src.connect(conv); conv.connect(verbG); verbG.connect(oc.destination);
    src.start();
    const out = await oc.startRendering();
    const s = audioCtx.createBufferSource(); s.buffer = out; s.connect(masterGain); s.start();
  };
}

/* --- Profiles: STO name/bio/photo, plus a settings snapshot --- */
let soProfiles = [];
try { soProfiles = JSON.parse(localStorage.getItem('so-profiles') || '[]'); } catch (e) { soProfiles = []; }
let soActiveProfile = null;
try { soActiveProfile = localStorage.getItem('so-profile-active'); } catch (e) {}
function soProfilesPersist() {
  try {
    localStorage.setItem('so-profiles', JSON.stringify(soProfiles));
    if (soActiveProfile) localStorage.setItem('so-profile-active', soActiveProfile);
    else localStorage.removeItem('so-profile-active');
  } catch (e) {}
}
function soSettingsSnapshot() {
  return {
    bpm, key: soKeyRoot, scale: $('#scale') ? $('#scale').value : 'Chromatic',
    voices: Object.assign({}, soTrackVoices),
    bend: soBendSerialize(),
    play: soPlaySerialize(),
    boards: soBoardsSerialize(),
    stayInKey: typeof soStayInKey !== 'undefined' ? soStayInKey : 'snap',
  };
}
function soSettingsApply(s) {
  if (!s) return;
  if (typeof s.bpm === 'number') { bpm = s.bpm; const b = $('#bpm'); if (b) b.value = bpm; }
  if (typeof s.key === 'number') { soKeyRoot = s.key; const k = $('#soKey'); if (k) k.value = String(s.key); }
  if (s.scale && SO_SCALES[s.scale]) { const sc = $('#scale'); if (sc) sc.value = s.scale; }
  if (s.voices) { for (const id of SO_SYNTH_IDS) if (SO_VOICE_BY_ID[s.voices[id]]) soTrackVoices[id] = s.voices[id]; soPersistVoices(); const v = $('#soVoice'); if (v) v.value = soTrackVoices[currentPianoTrack]; }
  if (s.bend) soBendLoad(s.bend);
  if (s.play) soPlayLoad(s.play);
  if (s.boards) soBoardsLoad(s.boards);
  if (s.stayInKey && typeof soSetStayInKey === 'function') soSetStayInKey(s.stayInKey);
  renderPiano(); renderChordBar();
}
function soInitialAvatar(name) {
  const c = document.createElement('canvas'); c.width = c.height = 64;
  const x = c.getContext('2d');
  const h = [...(name || '?')].reduce((a, ch) => a + ch.charCodeAt(0), 0);
  x.fillStyle = 'hsl(' + (h % 360) + ',60%,38%)'; x.fillRect(0, 0, 64, 64);
  x.fillStyle = '#fff'; x.font = 'bold 28px sans-serif'; x.textAlign = 'center'; x.textBaseline = 'middle';
  x.fillText(((name || '?').trim()[0] || '?').toUpperCase(), 32, 34);
  return c.toDataURL();
}
function soRenderProfiles() {
  const list = $('#soProfileList');
  if (!list) return;
  if (!soProfiles.length) {
    list.innerHTML = '<p class="text-xs text-zinc-500">No profiles yet. Save one from your current settings.</p>';
    return;
  }
  list.innerHTML = '';
  soProfiles.forEach(p => {
    const row = document.createElement('div');
    row.className = 'flex items-center gap-2 p-2 rounded-xl border ' +
      (p.id === soActiveProfile ? 'border-emerald-700 bg-emerald-950/30' : 'border-zinc-800 bg-zinc-900/60');
    row.innerHTML =
      '<img alt="" class="w-9 h-9 rounded-full shrink-0" src="' + (p.photo || soInitialAvatar(p.name)) + '">' +
      '<div class="flex-1 min-w-0"><div class="text-sm font-medium truncate">' + soEsc(p.name) + '</div>' +
      '<div class="text-[11px] text-zinc-500 truncate">' + soEsc(p.bio || '') + '</div></div>' +
      '<button data-act="use" class="h-7 px-2.5 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-xs">' + (p.id === soActiveProfile ? 'Active' : 'Use') + '</button>' +
      '<button data-act="update" title="Update from current settings" class="h-7 px-2 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-xs">Save</button>' +
      '<button data-act="delete" title="Delete" class="h-7 px-2 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-xs">×</button>';
    row.querySelector('[data-act="use"]').onclick = () => soProfileUse(p.id);
    row.querySelector('[data-act="update"]').onclick = () => {
      p.settings = soSettingsSnapshot();
      soProfilesPersist();
      toast('Profile updated');
    };
    row.querySelector('[data-act="delete"]').onclick = () => {
      soProfiles = soProfiles.filter(x => x.id !== p.id);
      if (soActiveProfile === p.id) soActiveProfile = null;
      soProfilesPersist();
      soRenderProfiles();
    };
    list.appendChild(row);
  });
}
function soProfileSaveCurrent() {
  const name = ($('#soProfileName').value || '').trim();
  if (!name) { toast('Name first'); return; }
  const bio = ($('#soProfileBio').value || '').trim();
  const existing = soProfiles.find(p => p.name.toLowerCase() === name.toLowerCase());
  if (existing) {
    existing.bio = bio;
    existing.settings = soSettingsSnapshot();
    soActiveProfile = existing.id;
  } else {
    const p = { id: soUid(), name, bio, photo: '', settings: soSettingsSnapshot() };
    soProfiles.push(p);
    soActiveProfile = p.id;
  }
  soProfilesPersist();
  soRenderProfiles();
  toast('Profile saved');
}
function soProfileUse(id) {
  const p = soProfiles.find(x => x.id === id);
  if (!p) return;
  soActiveProfile = id;
  soSettingsApply(p.settings);
  if (typeof SOJ !== 'undefined' && SOJ.me) { SOJ.me.name = p.name; soJamSaveMe(); }
  soProfilesPersist();
  soRenderProfiles();
  toast('Profile: ' + p.name);
}
SO.profiles = () => JSON.parse(JSON.stringify(soProfiles));
SO.profileUse = soProfileUse;
SO.thereminFreq = soThereminFreq;
SO.motionNote = soMotionNote;
/* ================= 10. Stay in key + live auto tune =================
   Stay-in-key modes: Off / Snap (nearest scale tone) / Guide (out-of-key
   dimmed, playing allowed) / Strict (forced in-key; out-of-key placement
   prevented). Little Hands keeps its own always-in-key rule while on.
   Live auto tune: mic -> bf-autotune worklet (modulated-delay shifter)
   steered by pitch detection toward the nearest scale tone. */
let soStayInKey = 'snap';
try { soStayInKey = localStorage.getItem('so-stay-in-key') || 'snap'; } catch (e) {}
if (!['off', 'snap', 'guide', 'strict'].includes(soStayInKey)) soStayInKey = 'snap';
function soSetStayInKey(mode) {
  if (!['off', 'snap', 'guide', 'strict'].includes(mode)) return;
  soStayInKey = mode;
  soSnap = mode === 'snap' || mode === 'strict';
  try { localStorage.setItem('so-stay-in-key', mode); } catch (e) {}
  const sel = $('#soStayInKey');
  if (sel) sel.value = mode;
  const snapBox = $('#soSnap');
  if (snapBox) snapBox.checked = soSnap;
  renderPiano();
}
function soStayMapNote(noteIdx) {
  // Returns the note to play/place, or null when Strict blocks it.
  if (soStayInKey === 'strict') {
    const pcs = soScalePcs();
    if (soScaleIntervals().length !== 12 && !pcs.includes(((60 + noteIdx) % 12 + 12) % 12)) return null;
    return noteIdx;
  }
  if (soStayInKey === 'snap') return soNearestScaleNote(noteIdx);
  return noteIdx; // off / guide: as played
}
function soBuildStayInKey() {
  const snapBox = $('#soSnap');
  if (!snapBox || $('#soStayInKey')) return;
  const sel = document.createElement('select');
  sel.id = 'soStayInKey';
  sel.className = 'h-7 px-2 rounded-lg bg-zinc-900 border border-zinc-800 text-xs';
  sel.title = 'Stay in key';
  sel.innerHTML =
    '<option value="off">Key: Off</option><option value="snap">Key: Snap</option>' +
    '<option value="guide">Key: Guide</option><option value="strict">Key: Strict</option>';
  sel.value = soStayInKey;
  sel.onchange = () => soSetStayInKey(sel.value);
  snapBox.closest('label').after(sel);
  snapBox.onchange = () => soSetStayInKey(snapBox.checked ? 'snap' : 'off');
  soSnap = soStayInKey === 'snap' || soStayInKey === 'strict';
  snapBox.checked = soSnap;
}
/* Strict blocks out-of-key placement; Guide/Off place as clicked. */
const _soToggleNoteStay = toggleNote;
toggleNote = function (step, note) {
  if (soStayInKey === 'strict' && !soMagic.on) {
    if (soStayMapNote(note) === null) { toast('Out of key'); return; }
  }
  _soToggleNoteStay(step, note);
};
/* MIDI live input mapping per mode (record path already snaps via soSnap). */
const _soOnMidiStay = onMidi;
onMidi = function (e) {
  const [st, note, vel] = e.data;
  if ((st & 0xf0) === 0x90 && vel > 0 && !soMagic.on && !soArp[currentPianoTrack].on) {
    const mapped = soStayMapNote(soClamp(note - 60, 0, NOTES - 1));
    if (mapped === null) return; // strict: out-of-key key makes no sound
    if (mapped !== note - 60) {
      initAudio();
      if (audioCtx) playSynthNote(currentPianoTrack, mapped, audioCtx.currentTime, vel / 127, 1);
      if (soRecMidi && isPlaying) _soOnMidiStay(e);
      return;
    }
  }
  _soOnMidiStay(e);
};

/* --- live auto tune --- */
let soTune = { amount: 0.8, speed: 0.7 }; // speed 0 slow glide .. 1 hard snap
try { Object.assign(soTune, JSON.parse(localStorage.getItem('so-autotune') || '{}')); } catch (e) {}
let soTuneLive = null;
function soTuneCorrectionCents(freq) {
  if (!freq) return 0;
  const midi = 69 + 12 * Math.log2(freq / 440);
  const target = soNearestScaleMidi(Math.round(midi));
  return soClamp((target - midi) * 100, -100, 100);
}
function soBuildAutoTune() {
  const grid = document.querySelector('#tab-play .grid');
  if (!grid || $('#soAutoTuneCard')) return;
  const card = document.createElement('div');
  card.id = 'soAutoTuneCard';
  card.className = 'p-4 rounded-2xl bg-zinc-950/70 border border-zinc-900';
  card.innerHTML =
    '<div class="flex items-center gap-2 mb-2"><h3 class="font-semibold">Auto tune</h3>' +
    '<span id="soTuneNote" class="text-sm mono text-cyan-300"></span><div class="flex-1"></div>' +
    '<button id="soTuneBtn" aria-pressed="false" class="h-8 px-3 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-xs font-medium">Mic on</button></div>' +
    '<label class="flex items-center gap-2 text-[11px] text-zinc-400">Amount <input id="soTuneAmount" type="range" min="0" max="100" value="' + Math.round(soTune.amount * 100) + '" class="knob flex-1"></label>' +
    '<label class="flex items-center gap-2 text-[11px] text-zinc-400 mt-1">Speed <input id="soTuneSpeed" type="range" min="0" max="100" value="' + Math.round(soTune.speed * 100) + '" class="knob flex-1"></label>' +
    '<p id="soTuneState" class="text-xs text-zinc-500 mt-2"></p>';
  grid.appendChild(card);
  const persist = () => { try { localStorage.setItem('so-autotune', JSON.stringify(soTune)); } catch (e) {} };
  $('#soTuneAmount').oninput = e => {
    soTune.amount = +e.target.value / 100;
    persist();
    if (soTuneLive) soTuneLive.node.parameters.get('amount').setTargetAtTime(soTune.amount, audioCtx.currentTime, 0.03);
  };
  $('#soTuneSpeed').oninput = e => { soTune.speed = +e.target.value / 100; persist(); };
  $('#soTuneBtn').onclick = () => soTuneLive ? soTuneStop() : soTuneStart();
}
async function soTuneStart() {
  const state = msg => { const el = $('#soTuneState'); if (el) el.textContent = msg; };
  await initAudio();
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } });
  } catch (e) { state('Mic unavailable.'); return; }
  let node;
  try {
    node = new AudioWorkletNode(audioCtx, 'bf-autotune');
  } catch (e) {
    stream.getTracks().forEach(t => t.stop());
    state('Auto tune unavailable in this browser.');
    return;
  }
  const src = audioCtx.createMediaStreamSource(stream);
  const an = audioCtx.createAnalyser(); an.fftSize = 2048;
  const out = audioCtx.createGain(); out.gain.value = 0.9;
  src.connect(an);
  src.connect(node);
  node.connect(out);
  out.connect(tracks[currentPianoTrack] ? tracks[currentPianoTrack].input : masterGain);
  node.parameters.get('amount').value = soTune.amount;
  const buf = new Float32Array(2048);
  const timer = setInterval(() => {
    an.getFloatTimeDomainData(buf);
    const f = soDetectPitch(buf, audioCtx.sampleRate);
    const centsParam = node.parameters.get('cents');
    const tc = 0.005 + (1 - soTune.speed) * 0.25; // hard snap .. slow glide
    if (!f) {
      centsParam.setTargetAtTime(0, audioCtx.currentTime, 0.08);
      const n = $('#soTuneNote'); if (n) n.textContent = '';
      return;
    }
    const cents = soTuneCorrectionCents(f);
    centsParam.setTargetAtTime(cents, audioCtx.currentTime, tc);
    const midi = 69 + 12 * Math.log2(f / 440);
    const n = $('#soTuneNote');
    if (n) n.textContent = soPlayNoteName(Math.round(midi)) + ' ' + (cents >= 0 ? '+' : '') + Math.round(cents) + '¢';
    soTuneLive.lastCents = cents;
    soTuneLive.lastFreq = f;
  }, 50);
  soTuneLive = { stream, node, timer, lastCents: 0, lastFreq: 0 };
  const btn = $('#soTuneBtn');
  btn.textContent = 'Mic off';
  btn.setAttribute('aria-pressed', 'true');
  btn.classList.add('bg-emerald-600', 'text-white');
  const latMs = Math.round(((audioCtx.outputLatency || 0) + (audioCtx.baseLatency || 0)) * 1000);
  state('Live. Output latency ~' + latMs + ' ms + pitch window.');
}
function soTuneStop() {
  if (!soTuneLive) return;
  clearInterval(soTuneLive.timer);
  soTuneLive.stream.getTracks().forEach(t => t.stop());
  try { soTuneLive.node.disconnect(); } catch (e) {}
  soTuneLive = null;
  const btn = $('#soTuneBtn');
  if (btn) {
    btn.textContent = 'Mic on';
    btn.setAttribute('aria-pressed', 'false');
    btn.classList.remove('bg-emerald-600', 'text-white');
  }
  const n = $('#soTuneNote'); if (n) n.textContent = '';
  const s = $('#soTuneState'); if (s) s.textContent = '';
}
SO.stayInKey = () => soStayInKey;
SO.setStayInKey = soSetStayInKey;
SO.stayMapNote = soStayMapNote;
SO.tuneCorrectionCents = soTuneCorrectionCents;
SO.tuneLive = () => soTuneLive ? { lastCents: soTuneLive.lastCents, lastFreq: soTuneLive.lastFreq } : null;
/* ================= 11. Ambient bed (Ambient Procedural Music Studio) =================
   Borrowed: mood presets, chord-progression pad/bass/melody/air layers,
   wandering melody walk, XY Bright/Space pad, density. Adapted: follows
   Sounding Out key/scale/bpm instead of owning tempo/key; presets set
   density/bright/space/progression/layers only. Skipped as duplicates:
   its drums/roll (sequencer), per-track FX (pedalboard), theremin and
   camera conductor (Play tab motion), loop bank/sections (sections),
   hum loop (auto tune + mic takes), visualizer (master scope). */
SO_SCALES['Lydian'] = [0, 2, 4, 6, 7, 9, 11];
SO_SCALES['Mixolydian'] = [0, 2, 4, 5, 7, 9, 10];
SO_SCALES['Harmonic Minor'] = [0, 2, 3, 5, 7, 8, 11];
const SO_AMBIENT_PRESETS = [
  { name: 'Drift', density: 0.42, bright: 0.55, space: 0.6, prog: [0, 4, 5, 3], layers: { pad: 1, melody: 1, bass: 1, air: 1 } },
  { name: 'Tidepool', density: 0.36, bright: 0.42, space: 0.72, prog: [0, 5, 3, 4], layers: { pad: 1, melody: 1, bass: 1, air: 1 } },
  { name: 'Canopy', density: 0.55, bright: 0.68, space: 0.48, prog: [0, 3, 6, 4], layers: { pad: 1, melody: 1, bass: 1, air: 0 } },
  { name: 'Dusk Field', density: 0.34, bright: 0.5, space: 0.66, prog: [0, 4, 1, 5], layers: { pad: 1, melody: 1, bass: 1, air: 1 } },
  { name: 'Still Water', density: 0.4, bright: 0.6, space: 0.58, prog: [0, 5, 4, 2], layers: { pad: 1, melody: 1, bass: 0, air: 1 } },
  { name: 'Night Bloom', density: 0.3, bright: 0.36, space: 0.78, prog: [0, 6, 3, 5], layers: { pad: 1, melody: 1, bass: 1, air: 1 } },
];
let soAmbient = { on: false, preset: 0, density: 0.42, bright: 0.55, space: 0.6, prog: [0, 4, 5, 3], layers: { pad: 1, melody: 1, bass: 1, air: 1 } };
try { Object.assign(soAmbient, JSON.parse(localStorage.getItem('so-ambient') || '{}')); soAmbient.on = false; } catch (e) {}
let soAmbNodes = null, soAmbTimer = null, soAmbBar = 0, soAmbNextBar = 0, soAmbMelDeg = 4, soAmbMelDir = 1;
const soAmbLog = [];
function soAmbientPersist() {
  try { localStorage.setItem('so-ambient', JSON.stringify(Object.assign({}, soAmbient, { on: false }))); } catch (e) {}
}
function soAmbScale() {
  const sc = soScaleIntervals();
  return sc.length === 12 ? SO_SCALES['Major'] : sc;
}
function soDegreeMidi(rootMidi, deg) {
  const s = soAmbScale(), L = s.length;
  return rootMidi + Math.floor(deg / L) * 12 + s[((deg % L) + L) % L];
}
function soBuildAmbient() {
  const grid = document.querySelector('#tab-play .grid');
  if (!grid || $('#soAmbientCard')) return;
  const scaleSel = $('#scale');
  if (scaleSel) ['Lydian', 'Mixolydian', 'Harmonic Minor'].forEach(n => {
    if (![...scaleSel.options].some(o => o.value === n)) scaleSel.add(new Option(n, n));
  });
  const card = document.createElement('div');
  card.id = 'soAmbientCard';
  card.className = 'p-4 rounded-2xl bg-zinc-950/70 border border-zinc-900';
  card.innerHTML =
    '<div class="flex items-center gap-2 mb-2"><h3 class="font-semibold">Ambient</h3>' +
    '<span id="soAmbProg" class="text-xs mono text-zinc-500"></span><div class="flex-1"></div>' +
    '<select id="soAmbPreset" class="h-8 px-2 rounded-lg bg-zinc-900 border border-zinc-800 text-xs">' +
      SO_AMBIENT_PRESETS.map((p, i) => '<option value="' + i + '">' + p.name + '</option>').join('') + '</select>' +
    '<button id="soAmbBtn" aria-pressed="false" class="h-8 px-3 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-xs font-medium">On</button></div>' +
    '<div id="soAmbXY" class="relative h-28 rounded-xl bg-zinc-900/70 border border-zinc-800 overflow-hidden" style="touch-action:none">' +
      '<div class="absolute inset-0 grid place-items-center text-[10px] text-zinc-600 pointer-events-none">Bright → · Space ↑</div>' +
      '<div id="soAmbDot" class="absolute w-3.5 h-3.5 rounded-full bg-cyan-400 pointer-events-none" style="transform:translate(-50%,-50%)"></div></div>' +
    '<label class="flex items-center gap-2 text-[11px] text-zinc-400 mt-2">Density <input id="soAmbDensity" type="range" min="5" max="100" class="knob flex-1"></label>' +
    '<div class="flex gap-1.5 mt-2">' +
      ['pad', 'melody', 'bass', 'air'].map(l =>
        '<button data-layer="' + l + '" class="so-amb-layer h-7 px-2.5 rounded-lg border text-xs capitalize">' + l + '</button>').join('') +
    '</div>';
  grid.appendChild(card);
  const syncUI = () => {
    $('#soAmbPreset').value = String(soAmbient.preset);
    $('#soAmbDensity').value = Math.round(soAmbient.density * 100);
    const dot = $('#soAmbDot');
    dot.style.left = (soAmbient.bright * 100) + '%';
    dot.style.top = ((1 - soAmbient.space) * 100) + '%';
    $('#soAmbProg').textContent = soAmbient.prog.map(d => ['I', 'II', 'III', 'IV', 'V', 'VI', 'VII'][d % 7]).join(' – ');
    card.querySelectorAll('.so-amb-layer').forEach(b => {
      const on = !!soAmbient.layers[b.dataset.layer];
      b.className = 'so-amb-layer h-7 px-2.5 rounded-lg border text-xs capitalize ' +
        (on ? 'bg-emerald-600 text-white border-emerald-600' : 'bg-zinc-900 border-zinc-800 text-zinc-400');
      b.setAttribute('aria-pressed', String(on));
    });
    const btn = $('#soAmbBtn');
    btn.textContent = soAmbient.on ? 'Off' : 'On';
    btn.setAttribute('aria-pressed', String(soAmbient.on));
    btn.classList.toggle('bg-emerald-600', soAmbient.on);
    btn.classList.toggle('text-white', soAmbient.on);
  };
  card._sync = syncUI;
  $('#soAmbPreset').onchange = e => {
    const p = SO_AMBIENT_PRESETS[+e.target.value];
    soAmbient.preset = +e.target.value;
    soAmbient.density = p.density; soAmbient.bright = p.bright; soAmbient.space = p.space;
    soAmbient.prog = p.prog.slice(); soAmbient.layers = Object.assign({}, p.layers);
    soAmbientPersist(); syncUI(); soAmbApplySpace();
  };
  $('#soAmbDensity').oninput = e => { soAmbient.density = +e.target.value / 100; soAmbientPersist(); };
  card.querySelectorAll('.so-amb-layer').forEach(b => b.onclick = () => {
    soAmbient.layers[b.dataset.layer] = soAmbient.layers[b.dataset.layer] ? 0 : 1;
    soAmbientPersist(); syncUI();
  });
  const xy = $('#soAmbXY');
  let xyDrag = false;
  const xySet = e => {
    const r = xy.getBoundingClientRect();
    soAmbient.bright = soClamp((e.clientX - r.left) / r.width, 0, 1);
    soAmbient.space = soClamp(1 - (e.clientY - r.top) / r.height, 0, 1);
    syncUI(); soAmbApplySpace();
  };
  xy.addEventListener('pointerdown', e => { xyDrag = true; xy.setPointerCapture(e.pointerId); xySet(e); });
  xy.addEventListener('pointermove', e => { if (xyDrag) xySet(e); });
  xy.addEventListener('pointerup', () => { xyDrag = false; soAmbientPersist(); });
  $('#soAmbBtn').onclick = () => soAmbient.on ? soAmbientStop() : soAmbientStart();
  syncUI();
}
function soAmbApplySpace() {
  if (!soAmbNodes || !audioCtx) return;
  soAmbNodes.filter.frequency.setTargetAtTime(320 + soAmbient.bright * 3200, audioCtx.currentTime, 0.15);
  soAmbNodes.verbGain.gain.setTargetAtTime(soAmbient.space * 0.7, audioCtx.currentTime, 0.1);
  soAmbNodes.echoGain.gain.setTargetAtTime(soAmbient.space * 0.35, audioCtx.currentTime, 0.1);
}
async function soAmbientStart() {
  await initAudio();
  if (!soAmbNodes) {
    const filter = audioCtx.createBiquadFilter();
    filter.type = 'lowpass';
    const gain = audioCtx.createGain(); gain.gain.value = 0.9;
    filter.connect(gain); gain.connect(masterGain);
    const conv = audioCtx.createConvolver(); conv.buffer = soImpulse(audioCtx, 2.8, 2.4);
    const verbGain = audioCtx.createGain();
    filter.connect(conv); conv.connect(verbGain); verbGain.connect(masterGain);
    const delay = audioCtx.createDelay(2);
    const fb = audioCtx.createGain(); fb.gain.value = 0.38;
    const echoGain = audioCtx.createGain();
    filter.connect(delay); delay.connect(fb); fb.connect(delay); delay.connect(echoGain); echoGain.connect(masterGain);
    soAmbNodes = { filter, gain, verbGain, echoGain, delay };
  }
  soAmbNodes.delay.delayTime.value = 60 / bpm * 0.75;
  soAmbApplySpace();
  soAmbient.on = true;
  soAmbBar = 0;
  soAmbNextBar = audioCtx.currentTime + 0.1;
  soAmbTimer = setInterval(soAmbSchedule, 120);
  soAmbSchedule();
  const card = $('#soAmbientCard'); if (card && card._sync) card._sync();
}
function soAmbientStop() {
  soAmbient.on = false;
  if (soAmbTimer) clearInterval(soAmbTimer);
  soAmbTimer = null;
  const card = $('#soAmbientCard'); if (card && card._sync) card._sync();
}
function soAmbTone(t, midi, dur, peak, type) {
  const o = audioCtx.createOscillator(), g = audioCtx.createGain();
  o.type = type || 'sine';
  o.frequency.value = 440 * Math.pow(2, (midi - 69) / 12);
  g.gain.setValueAtTime(0, t);
  g.gain.linearRampToValueAtTime(peak, t + Math.min(0.6, dur * 0.3));
  g.gain.setValueAtTime(peak, t + dur * 0.7);
  g.gain.linearRampToValueAtTime(0, t + dur);
  o.connect(g); g.connect(soAmbNodes.filter);
  o.start(t); o.stop(t + dur + 0.1);
}
function soAmbSchedule() {
  if (!soAmbient.on || !audioCtx) return;
  const barDur = 60 / bpm * 4;
  while (soAmbNextBar < audioCtx.currentTime + 0.4) {
    const t = soAmbNextBar, deg = soAmbient.prog[soAmbBar % soAmbient.prog.length];
    const root = 48 + soKeyRoot;
    if (soAmbient.layers.pad) {
      [0, 2, 4, 6].forEach((off, i) => {
        if (i === 3 && Math.random() < 0.4) return;
        const midi = soDegreeMidi(root, deg + off);
        soAmbLog.push({ type: 'pad', midi });
        soAmbTone(t, midi, barDur * 1.25, 0.11, i % 2 ? 'sine' : 'triangle');
      });
    }
    if (soAmbient.layers.bass) {
      const midi = soDegreeMidi(36 + soKeyRoot, deg);
      soAmbLog.push({ type: 'bass', midi });
      soAmbTone(t, midi, Math.min(barDur, 2.6), 0.32, 'sine');
    }
    if (soAmbient.layers.air) {
      const src = audioCtx.createBufferSource();
      src.buffer = (() => { const b = audioCtx.createBuffer(1, Math.floor(audioCtx.sampleRate * (barDur + 0.5)), audioCtx.sampleRate); const dd = b.getChannelData(0); for (let i = 0; i < dd.length; i++) dd[i] = Math.random() * 2 - 1; return b; })();
      const f = audioCtx.createBiquadFilter(); f.type = 'bandpass';
      f.frequency.value = 600 + soAmbient.bright * 1800; f.Q.value = 0.7;
      const g = audioCtx.createGain();
      g.gain.setValueAtTime(0, t);
      g.gain.linearRampToValueAtTime(0.035, t + barDur * 0.5);
      g.gain.linearRampToValueAtTime(0, t + barDur * 1.1);
      src.connect(f); f.connect(g); g.connect(soAmbNodes.filter);
      src.start(t); src.stop(t + barDur * 1.15);
      soAmbLog.push({ type: 'air', midi: -1 });
    }
    if (soAmbient.layers.melody) {
      const slots = 8;
      for (let i = 0; i < slots; i++) {
        if (Math.random() > soAmbient.density) continue;
        const r = Math.random();
        if (r < 0.55) soAmbMelDeg += soAmbMelDir * (Math.random() < 0.7 ? 1 : 2);
        else if (r < 0.7) soAmbMelDeg -= soAmbMelDir;
        else if (r < 0.8) soAmbMelDeg += Math.random() < 0.5 ? -2 : 3;
        if (soAmbMelDeg > 11) { soAmbMelDeg = 9; soAmbMelDir = -1; }
        if (soAmbMelDeg < 2) { soAmbMelDeg = 4; soAmbMelDir = 1; }
        const midi = soDegreeMidi(60 + soKeyRoot, soAmbMelDeg);
        soAmbLog.push({ type: 'melody', midi });
        soAmbTone(t + i * barDur / slots, midi, 1.4 + soAmbient.space * 1.2, 0.16, 'sine');
      }
    }
    if (soAmbLog.length > 400) soAmbLog.splice(0, soAmbLog.length - 400);
    soAmbBar++;
    soAmbNextBar += barDur;
  }
}
SO.ambient = () => JSON.parse(JSON.stringify(soAmbient));
SO.ambientLog = () => soAmbLog.slice();
/* ================= 12. Touch fretboard =================
   Scrollable neck, capo, fingered chord shapes + presets, sound-hole
   strum/pick, Karplus-Strong pluck voices. Guitar/bass/ukulele. */
const SO_FRET_INSTRUMENTS = {
  guitar: { label: 'Guitar', strings: [40, 45, 50, 55, 59, 64], names: ['E', 'A', 'D', 'G', 'B', 'e'] },
  bass: { label: 'Bass', strings: [28, 33, 38, 43], names: ['E', 'A', 'D', 'G'] },
  ukulele: { label: 'Ukulele', strings: [67, 60, 64, 69], names: ['G', 'C', 'E', 'A'] },
};
const SO_TUNINGS = {
  'Standard': null,
  'Drop D': [38, 45, 50, 55, 59, 64],
  'Open G': [38, 43, 50, 55, 59, 62],
  'DADGAD': [38, 45, 50, 55, 57, 62],
};
/* shapes per instrument, string order as SO_FRET_INSTRUMENTS; -1 muted, 0 open.
   Ukulele fingerings are real G-C-E-A shapes; bass shapes are root-position
   triad/arpeggio patterns (root, fifth, octave, third) on E-A-D-G. */
const SO_CHORD_SHAPES = {
  guitar: {
    'G': [3, 2, 0, 0, 0, 3], 'C': [-1, 3, 2, 0, 1, 0], 'D': [-1, -1, 0, 2, 3, 2],
    'Em': [0, 2, 2, 0, 0, 0], 'Am': [-1, 0, 2, 2, 1, 0], 'E': [0, 2, 2, 1, 0, 0],
    'A': [-1, 0, 2, 2, 2, 0], 'Dm': [-1, -1, 0, 2, 3, 1], 'G7': [3, 2, 0, 0, 0, 1],
    'Cadd9': [-1, 3, 2, 0, 3, 3], 'F barre': [1, 3, 3, 2, 1, 1], 'Bm barre': [-1, 2, 4, 4, 3, 2],
  },
  ukulele: {
    'G': [0, 2, 3, 2], 'C': [0, 0, 0, 3], 'D': [2, 2, 2, 0],
    'Em': [0, 4, 3, 2], 'Am': [2, 0, 0, 0], 'E': [1, 4, 0, 2],
    'A': [2, 1, 0, 0], 'Dm': [2, 2, 1, 0], 'G7': [0, 2, 1, 2],
    'Cadd9': [0, 2, 0, 3], 'F barre': [5, 5, 5, 3], 'Bm barre': [4, 2, 2, 2],
  },
  bass: {
    'G': [3, 5, 5, 4], 'C': [-1, 3, 2, 0], 'D': [-1, 5, 4, 2],
    'Em': [0, 2, 2, 0], 'Am': [5, 7, 7, 5], 'E': [0, 2, 2, 1],
    'A': [5, 7, 7, 6], 'Dm': [-1, 5, 3, 2], 'G7': [3, 5, 3, 4],
    'Cadd9': [0, 3, 0, 0], 'F': [1, 3, 3, 2], 'Bm': [7, 9, 9, 7],
  },
};
let soFret = { instrument: 'guitar', tuning: 'Standard', capo: 0, voice: 'steel', shape: [3, 2, 0, 0, 0, 3], record: false, windowFrets: 5, position: 1 };
try { Object.assign(soFret, JSON.parse(localStorage.getItem('so-fretboard') || '{}')); } catch (e) {}
const soStrumLog = [];
const soPluckCache = {};
function soFretPersist() { try { localStorage.setItem('so-fretboard', JSON.stringify(soFret)); } catch (e) {} }
function soFretOpenStrings() {
  const inst = SO_FRET_INSTRUMENTS[soFret.instrument];
  if (soFret.instrument === 'guitar' && SO_TUNINGS[soFret.tuning]) return SO_TUNINGS[soFret.tuning].slice();
  return inst.strings.slice();
}
function soFretPitches() {
  const open = soFretOpenStrings();
  return soFretEffectiveShape().map((f, i) => {
    if (f < 0 || i >= open.length) return null;
    return open[i] + Math.max(f, soFret.capo);
  });
}
/* Apply a chord preset for the current instrument. Guitar shapes are
   fingered for standard tuning; in an alternate tuning each string's fret
   moves by the tuning offset so the preset still sounds the named chord
   (all listed tunings tune down or stay, so no fret goes negative).
   Capo then transposes the whole shape up. */
function soApplyShape(name) {
  const shapes = SO_CHORD_SHAPES[soFret.instrument];
  if (!shapes || !shapes[name]) return false;
  let shape = shapes[name].slice();
  if (soFret.instrument === 'guitar' && SO_TUNINGS[soFret.tuning]) {
    const std = SO_FRET_INSTRUMENTS.guitar.strings, alt = SO_TUNINGS[soFret.tuning];
    shape = shape.map((f, i) => f < 0 ? -1 : f + (std[i] - alt[i]));
  }
  soFret.shape = shape.map(f => f > 0 ? f + soFret.capo : f);
  const posFrets = soFret.shape.filter(f => f > 0);
  soFret.position = posFrets.length && Math.min(...posFrets) > 2 ? Math.min(...posFrets) : 1;
  soFretPersist(); soFretRender();
  return true;
}
/* Move the whole shape up/down the neck by semitones. Every sounding
   string moves together (open strings fret at the new position); shifting
   down stops at the nut/capo instead of warping the shape. */
function soShiftFret(d) {
  const capo = soFret.capo;
  const eff = soFret.shape.map(f => f < 0 ? null : Math.max(f, capo));
  if (d < 0 && eff.some(e => e !== null && e + d < capo)) {
    toast(capo > 0 ? 'At capo' : 'At the nut');
    return false;
  }
  soFret.shape = eff.map(e => e === null ? -1 : (e + d > capo ? e + d : 0));
  soFret.position = Math.max(1, soFretPosition() + d);
  soFretPersist(); soFretRender();
  return true;
}
/* Shape buttons always match the selected instrument. */
function soFretShapeRow() {
  const shapeRow = $('#soShapeRow');
  if (!shapeRow) return;
  shapeRow.innerHTML = '';
  Object.keys(SO_CHORD_SHAPES[soFret.instrument] || {}).forEach(name => {
    const b = document.createElement('button');
    b.className = 'h-7 px-2.5 shrink-0 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-xs';
    b.textContent = name;
    b.dataset.shape = name;
    b.onclick = () => soApplyShape(name);
    shapeRow.appendChild(b);
  });
  [['Shift −', -1], ['Shift +', 1]].forEach(([label, d]) => {
    const b = document.createElement('button');
    b.className = 'h-7 px-2.5 shrink-0 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-xs';
    b.textContent = label;
    b.dataset.shift = d;
    b.onclick = () => soShiftFret(d);
    shapeRow.appendChild(b);
  });
  const tuningSel = $('#soFretTuning');
  if (tuningSel) tuningSel.style.display = soFret.instrument === 'guitar' ? '' : 'none';
}
function soChordName(pitches) {
  const notes = pitches.filter(p => p !== null);
  if (notes.length < 2) return notes.length ? soPlayNoteName(notes[0]) : '—';
  const pcs = [...new Set(notes.map(p => ((p % 12) + 12) % 12))];
  /* lowest sounding pitch names the bass note (ukulele tuning is reentrant,
     so the first string is not the lowest) */
  const bassPc = ((Math.min(...notes) % 12) + 12) % 12;
  const templates = [
    ['', [0, 4, 7]], ['m', [0, 3, 7]], ['7', [0, 4, 7, 10]], ['maj7', [0, 4, 7, 11]],
    ['m7', [0, 3, 7, 10]], ['dim', [0, 3, 6]], ['aug', [0, 4, 8]], ['sus4', [0, 5, 7]],
    ['sus2', [0, 2, 7]], ['add9', [0, 2, 4, 7]], ['6', [0, 4, 7, 9]], ['m6', [0, 3, 7, 9]],
    ['9', [0, 2, 4, 7, 10]], ['5', [0, 7]], ['m7b5', [0, 3, 6, 10]],
  ];
  for (const root of pcs) {
    const rel = pcs.map(p => ((p - root) % 12 + 12) % 12).sort((a, b) => a - b);
    for (const [suffix, tmpl] of templates) {
      if (rel.length === tmpl.length && rel.every((v, i) => v === tmpl[i])) {
        const name = SO_NOTES12[root] + suffix;
        return root === bassPc ? name : name + '/' + SO_NOTES12[bassPc];
      }
    }
  }
  return pcs.map(p => SO_NOTES12[p]).join(' ');
}
async function soPluck(midi, velocity, stringIdx) {
  await initAudio();
  const key = soFret.voice + ':' + midi;
  let buf = soPluckCache[key];
  if (!buf) {
    const sr = audioCtx.sampleRate, dur = 2.2, len = Math.floor(sr * dur);
    buf = audioCtx.createBuffer(1, len, sr);
    const d = buf.getChannelData(0);
    const freq = 440 * Math.pow(2, (midi - 69) / 12);
    const N = Math.max(2, Math.round(sr / freq));
    const damp = soFret.voice === 'nylon' ? 0.994 : soFret.voice === 'electric' ? 0.997 : 0.998;
    const bright = soFret.voice === 'nylon' ? 0.35 : 0.5;
    let prev = 0;
    for (let i = 0; i < N; i++) {
      const noise = Math.random() * 2 - 1;
      prev = prev + bright * (noise - prev); // nylon: softer excitation
      d[i] = prev;
    }
    for (let i = N; i < len; i++) {
      const a = d[i - N], b = d[i - N + 1] || a;
      d[i] = damp * 0.5 * (a + b);
    }
    soPluckCache[key] = buf;
  }
  const src = audioCtx.createBufferSource();
  src.buffer = buf;
  const g = audioCtx.createGain();
  g.gain.value = soClamp(velocity, 0.05, 1) * 0.55;
  src.connect(g);
  const dest = tracks[currentPianoTrack] ? tracks[currentPianoTrack].input : masterGain;
  if (soFret.voice === 'electric') {
    const shaper = audioCtx.createWaveShaper();
    shaper.curve = soDriveCurve(0.35);
    g.connect(shaper); shaper.connect(dest);
  } else {
    g.connect(dest);
  }
  src.start();
  soStrumLog.push({ string: stringIdx, midi, velocity: Math.round(velocity * 100) / 100 });
  if (soStrumLog.length > 200) soStrumLog.splice(0, soStrumLog.length - 200);
  if (soFret.record && isPlaying) {
    let note = midi - 60;
    while (note < 0) note += 12;
    while (note > 23) note -= 12;
    const step = typeof soCurrentStep === 'number' ? soCurrentStep : 0;
    if (!pianoPattern.some(p => p.step === step && p.note === note)) {
      pianoPattern.push({ step, note });
      drawPianoNotes();
    }
  }
}
/* ---- Vertical neck + sound hole (Kyle reference, Dec 26 2026) ----
   Phone-first: header chips per string, a 3/4/5-fret window of big
   circle targets filling the top, strings running continuously into
   the sound hole at the bottom for strumming/picking. Multi-touch
   chord grips: held fingers count while held, a quick tap latches.
   Slide the fret-number rail (or two-finger slide on the neck) to
   shift position; the shape transposes with the window, open/muted
   strings stay as they are. */
const soFretHeld = new Map();   // pointerId -> {si, fret, t0, cell, moved}
const soFretRing = {};          // stringIdx -> performance.now() of last pluck
let soFretGeom = null;
function soFretWindow() { return [3, 4, 5].includes(soFret.windowFrets) ? soFret.windowFrets : 5; }
function soFretPosition() {
  const max = 16 - soFretWindow();
  return soClamp(Math.round(soFret.position || 1), 1, max);
}
function soFretEffectiveShape() {
  const eff = soFret.shape.slice();
  for (const h of soFretHeld.values()) {
    if (h.si < eff.length) eff[h.si] = eff[h.si] > 0 ? Math.max(eff[h.si], h.fret) : h.fret;
  }
  return eff;
}
function soFretSetPosition(p, transpose) {
  const win = soFretWindow(), max = 16 - win;
  let next = soClamp(Math.round(p), 1, max);
  const cur = soFretPosition();
  let d = next - cur;
  if (transpose && d !== 0) {
    // keep every fretted note on the neck (<=15)
    const fretted = soFret.shape.filter(f => f > 0);
    if (fretted.length) {
      d = soClamp(d, 1 - Math.min(...fretted), 15 - Math.max(...fretted));
      next = cur + d;
      if (d !== 0) soFret.shape = soFret.shape.map(f => f > 0 ? f + d : f);
    }
  }
  soFret.position = next;
  soFretPersist(); soFretRender();
  return next;
}
function soBuildFretboard() {
  if ($('#tab-fret')) return;
  const tabBtns = document.querySelectorAll('.tab-btn');
  const jamBtn = document.querySelector('[data-tab="jam"]');
  const btn = document.createElement('button');
  btn.className = 'tab-btn px-3 py-1.5 rounded-lg text-xs font-medium text-zinc-400 hover:text-zinc-200 transition';
  btn.dataset.tab = 'fret';
  btn.textContent = 'Fretboard';
  if (jamBtn) jamBtn.parentNode.insertBefore(btn, jamBtn);
  else if (tabBtns.length) tabBtns[tabBtns.length - 1].after(btn);
  const section = document.createElement('section');
  section.id = 'tab-fret';
  section.className = 'tab-panel absolute inset-0 overflow-hidden hidden';
  section.innerHTML =
     '<div class="h-full flex flex-col max-w-[640px] mx-auto p-2 gap-1.5" style="height:100%;display:flex;flex-direction:column;max-width:640px;margin:0 auto;padding:8px;gap:6px;box-sizing:border-box">' +
       '<div class="flex items-center gap-1.5 overflow-x-auto" style="display:flex;align-items:center;gap:6px;overflow-x:auto;scrollbar-width:none">' +
        '<select id="soFretInst" class="h-8 px-2 rounded-lg bg-zinc-900 border border-zinc-800 text-xs">' +
          Object.entries(SO_FRET_INSTRUMENTS).map(([k, v]) => '<option value="' + k + '">' + v.label + '</option>').join('') + '</select>' +
        '<select id="soFretTuning" class="h-8 px-2 rounded-lg bg-zinc-900 border border-zinc-800 text-xs">' +
          Object.keys(SO_TUNINGS).map(t => '<option>' + t + '</option>').join('') + '</select>' +
        '<select id="soFretVoice" class="h-8 px-2 rounded-lg bg-zinc-900 border border-zinc-800 text-xs">' +
          '<option value="nylon">Nylon</option><option value="steel">Steel</option><option value="electric">Electric</option></select>' +
        '<label class="flex items-center gap-1 text-xs text-zinc-400">Capo ' +
          '<button id="soCapoMinus" class="w-7 h-7 rounded-lg bg-zinc-900 border border-zinc-800">−</button>' +
          '<span id="soCapoVal" class="mono w-4 text-center text-zinc-200">0</span>' +
          '<button id="soCapoPlus" class="w-7 h-7 rounded-lg bg-zinc-900 border border-zinc-800">+</button></label>' +
        '<div class="flex rounded-lg border border-zinc-800 overflow-hidden" id="soFretWin">' +
          [3, 4, 5].map(n => '<button data-win="' + n + '" class="w-8 h-8 text-xs bg-zinc-900">' + n + '</button>').join('') +
        '</div>' +
        '<button id="soFretRecord" aria-pressed="false" class="h-8 px-3 rounded-lg bg-zinc-900 border border-zinc-800 text-xs">Record</button>' +
         '<span id="soFretPos" class="text-[11px] mono text-zinc-500"></span>' +
        '<div id="soChordName" class="text-xl font-bold mono"></div>' +
        '<span id="soChordKey" class="text-[11px] px-2 py-0.5 rounded-full border border-zinc-800 text-zinc-500"></span>' +
      '</div>' +
       '<div id="soShapeRow" class="flex gap-1.5 overflow-x-auto pb-0.5" style="display:flex;gap:6px;overflow-x:auto;scrollbar-width:none"></div>' +
       '<div id="soFretChips" class="flex gap-1.5" style="display:flex;gap:6px;padding-right:38px"></div>' +
       '<div class="flex-1 min-h-0 rounded-2xl border border-zinc-900 bg-black overflow-hidden" style="flex:1;min-height:0;border-radius:16px;background:#000;overflow:hidden">' +
         '<canvas id="soFretCanvas" class="w-full h-full block" style="width:100%;height:100%;display:block;touch-action:none"></canvas>' +
      '</div>' +
    '</div>';
  const main = document.querySelector('main') || document.body;
  main.appendChild(section);
  btn.onclick = () => {
    document.querySelectorAll('.tab-btn').forEach(x => x.classList.remove('active', 'bg-zinc-800', 'text-white'));
    btn.classList.add('active', 'bg-zinc-800', 'text-white');
    document.querySelectorAll('.tab-panel').forEach(p => p.classList.add('hidden'));
    section.classList.remove('hidden');
    soActiveTab = 'fret';
    soFretRender();
  };
  $('#soFretInst').value = soFret.instrument;
  $('#soFretTuning').value = soFret.tuning;
  $('#soFretVoice').value = soFret.voice;
  $('#soFretInst').onchange = e => {
    soFret.instrument = e.target.value;
    const n = SO_FRET_INSTRUMENTS[soFret.instrument].strings.length;
    soFret.shape = new Array(n).fill(0);
    soFret.position = 1;
    soFretHeld.clear();
    soFretPersist(); soFretShapeRow(); soFretRender();
  };
  $('#soFretTuning').onchange = e => { soFret.tuning = e.target.value; soFretPersist(); soFretRender(); };
  $('#soFretVoice').onchange = e => { soFret.voice = e.target.value; soFretPersist(); };
  $('#soCapoMinus').onclick = () => { soFret.capo = Math.max(0, soFret.capo - 1); soFretPersist(); soFretRender(); };
  $('#soCapoPlus').onclick = () => { soFret.capo = Math.min(7, soFret.capo + 1); soFretPersist(); soFretRender(); };
  document.querySelectorAll('#soFretWin [data-win]').forEach(b => b.onclick = () => {
    soFret.windowFrets = +b.dataset.win;
    soFret.position = soFretPosition();
    soFretPersist(); soFretRender();
  });
  $('#soFretRecord').onclick = e => {
    soFret.record = !soFret.record;
    e.target.setAttribute('aria-pressed', String(soFret.record));
    e.target.classList.toggle('bg-red-600', soFret.record);
    e.target.classList.toggle('text-white', soFret.record);
    soFretPersist();
  };
  if (soFret.record) $('#soFretRecord').click(), soFret.record = true;
  soFretShapeRow();
  soFretCanvasInit();
  soFretRender();
}
function soFretGeometry() {
  const cv = $('#soFretCanvas');
  if (!cv) return null;
  const w = cv.clientWidth, h = cv.clientHeight;
  if (!w || !h) return null;
  const n = SO_FRET_INSTRUMENTS[soFret.instrument].strings.length;
  const railW = 38, neckW = w - railW;
  const neckH = Math.round(h * 0.64), holeH = h - neckH;
  const win = soFretWindow(), rowH = neckH / win;
  const pad = neckW / n;
  const stringX = i => (i + 0.5) * pad;
  soFretGeom = { w, h, n, railW, neckW, neckH, holeH, win, rowH, pad, stringX, pos: soFretPosition() };
  return soFretGeom;
}
function soFretRender() {
  const cv = $('#soFretCanvas');
  if (!cv) return;
  const inst = SO_FRET_INSTRUMENTS[soFret.instrument];
  const nStrings = inst.strings.length;
  if (soFret.shape.length !== nStrings) soFret.shape = new Array(nStrings).fill(0);
  $('#soCapoVal').textContent = soFret.capo;
  const pitches = soFretPitches();
  $('#soChordName').textContent = soChordName(pitches);
  const pcs = soScalePcs();
  const inKey = pitches.filter(p => p !== null).every(p => pcs.includes(((p % 12) + 12) % 12));
  const keyBadge = $('#soChordKey');
  keyBadge.textContent = inKey ? 'in key' : 'out of key';
  keyBadge.className = 'text-[11px] px-2 py-0.5 rounded-full border ' +
    (inKey ? 'border-emerald-800 text-emerald-400' : 'border-zinc-800 text-zinc-500');
  const pos = soFretPosition();
  const ord = pos === 1 ? '1st' : pos === 2 ? '2nd' : pos === 3 ? '3rd' : pos + 'th';
  $('#soFretPos').textContent = ord + ' position';
  document.querySelectorAll('#soFretWin [data-win]').forEach(b => {
    const on = +b.dataset.win === soFretWindow();
    b.className = 'w-8 h-8 text-xs ' + (on ? 'bg-emerald-600 text-white' : 'bg-zinc-900 text-zinc-400');
  });
  // header chips: string name + fretted fret / O open / X muted; tap toggles mute
  const eff = soFretEffectiveShape();
  const chips = $('#soFretChips');
  chips.innerHTML = '';
  for (let si = 0; si < nStrings; si++) {
    const f = eff[si];
    const chip = document.createElement('button');
    chip.dataset.chip = si;
    chip.className = 'flex-1 h-11 rounded-xl border mono leading-tight ' +
      (f < 0 ? 'bg-red-950/60 border-red-900 text-red-300' :
       f > 0 ? 'bg-zinc-800 border-emerald-700 text-zinc-100' : 'bg-zinc-900 border-zinc-800 text-zinc-300');
    chip.innerHTML = '<span class="block text-[13px]">' + inst.names[si] + '</span>' +
      '<span class="block text-[12px] ' + (f > 0 ? 'text-emerald-400' : 'text-zinc-500') + '">' +
      (f < 0 ? 'X' : f === 0 ? 'O' : f) + '</span>';
    chip.onclick = () => {
      soFret.shape[si] = soFret.shape[si] < 0 ? 0 : -1;
      soFretPersist(); soFretRender();
    };
    chips.appendChild(chip);
  }
  soFretDraw();
}
const soHoleVibe = {};
function soFretDraw() {
  const cv = $('#soFretCanvas');
  if (!cv) return;
  const g = soFretGeometry();
  if (!g) return;
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  if (cv.width !== Math.round(g.w * dpr) || cv.height !== Math.round(g.h * dpr)) {
    cv.width = Math.round(g.w * dpr); cv.height = Math.round(g.h * dpr);
  }
  const x = cv.getContext('2d');
  x.setTransform(dpr, 0, 0, dpr, 0, 0);
  x.clearRect(0, 0, g.w, g.h);
  x.fillStyle = '#000'; x.fillRect(0, 0, g.w, g.h);
  const inst = SO_FRET_INSTRUMENTS[soFret.instrument];
  const eff = soFretEffectiveShape();
  const pitches = soFretPitches();
  const heldCells = new Set([...soFretHeld.values()].map(hd => hd.si + ':' + hd.fret));
  // sound hole (body, bottom)
  const holeCx = g.neckW / 2, holeCy = g.neckH + g.holeH / 2;
  const holeR = Math.min(g.neckW * 0.44, g.holeH * 0.47);
  x.beginPath(); x.arc(holeCx, holeCy, holeR, 0, Math.PI * 2);
  x.fillStyle = '#050505'; x.fill();
  x.strokeStyle = '#3f3f46'; x.lineWidth = 3; x.stroke();
  // fret wires + inlays + numbers rail
  for (let r = 0; r < g.win; r++) {
    const fret = g.pos + r, yTop = r * g.rowH, yMid = yTop + g.rowH / 2;
    if ([3, 5, 7, 9, 15].includes(fret) || fret === 12) {
      const dots = fret === 12 ? [0.32, 0.68] : [0.5];
      x.fillStyle = '#27272a';
      for (const fx of dots) {
        x.beginPath(); x.arc(g.neckW * fx, yMid, 7, 0, Math.PI * 2); x.fill();
      }
    }
    x.strokeStyle = '#3f3f46'; x.lineWidth = (g.pos === 1 && r === 0) ? 5 : 2;
    x.beginPath(); x.moveTo(6, yTop + g.rowH); x.lineTo(g.neckW - 6, yTop + g.rowH); x.stroke();
    x.fillStyle = '#b0b0bc'; x.font = '13px monospace'; x.textAlign = 'center';
    x.fillText(String(fret), g.neckW + g.railW / 2, yMid + 4);
  }
  x.fillStyle = '#b0b0bc'; x.font = '11px monospace';
  x.fillText('↕', g.neckW + g.railW / 2, 14);
  // capo bar
  if (soFret.capo >= g.pos && soFret.capo < g.pos + g.win) {
    const y = (soFret.capo - g.pos + 1) * g.rowH;
    x.fillStyle = 'rgba(245,158,11,0.85)';
    x.fillRect(4, y - 4, g.neckW - 8, 8);
  }
  // strings, continuous neck -> hole, with vibration
  const now = performance.now();
  for (let si = 0; si < g.n; si++) {
    const sx = g.stringX(si);
    const vibe = (soHoleVibe[si] || 0) * 4;
    const thick = 1 + (g.n - si) * 0.45;
    x.beginPath();
    for (let py = 0; py <= g.h; py += 10) {
      const amp = py < g.neckH ? vibe * 0.35 : vibe;
      const off = Math.sin(py / 30 + now / 26) * amp;
      py === 0 ? x.moveTo(sx + off, py) : x.lineTo(sx + off, py);
    }
    x.strokeStyle = pitches[si] === null ? '#3f3f46' : '#a1a1aa';
    x.lineWidth = thick; x.stroke();
    // brighter pass over the hole
    x.beginPath();
    for (let py = g.neckH; py <= g.h; py += 10) {
      const off = Math.sin(py / 30 + now / 26) * vibe;
      py === g.neckH ? x.moveTo(sx + off, py) : x.lineTo(sx + off, py);
    }
    x.strokeStyle = pitches[si] === null ? '#52525b' : '#e4e4e7';
    x.lineWidth = thick + 0.6; x.stroke();
  }
  // circle targets; green = fingered (latched), bright ring = held now
  const r = Math.min(27, g.rowH * 0.37, g.pad * 0.44);
  for (let si = 0; si < g.n; si++) {
    for (let row = 0; row < g.win; row++) {
      const fret = g.pos + row;
      const cx = g.stringX(si), cy = row * g.rowH + g.rowH / 2;
      const latched = soFret.shape[si] === fret;
      const held = heldCells.has(si + ':' + fret);
      x.beginPath(); x.arc(cx, cy, r, 0, Math.PI * 2);
      if (latched || held) {
        x.fillStyle = held ? '#34d399' : '#10b981'; x.fill();
        x.strokeStyle = held ? '#ecfdf5' : '#6ee7b7'; x.lineWidth = held ? 3 : 1.5; x.stroke();
      } else {
        x.strokeStyle = 'rgba(113,113,122,0.45)'; x.lineWidth = 1.5; x.stroke();
      }
    }
  }
  let anyVibe = false;
  for (const k in soHoleVibe) {
    soHoleVibe[k] *= 0.93;
    if (soHoleVibe[k] > 0.02) anyVibe = true;
  }
  if (anyVibe && !cv._anim) {
    cv._anim = true;
    requestAnimationFrame(() => { cv._anim = false; soFretDraw(); });
  }
}
function soHoleDraw() { soFretDraw(); }
function soFretPluckString(si, vel) {
  const p = soFretPitches()[si];
  if (p === null) return false;
  vel = soDynVel(vel);
  soPluck(p, vel, si);
  soHoleVibe[si] = vel;
  soFretRing[si] = performance.now();
  soFretDraw();
  return true;
}
function soFretCanvasInit() {
  const cv = $('#soFretCanvas');
  if (!cv || cv._init) return;
  cv._init = true;
  const pointers = new Map(); // id -> {kind:'neck'|'hole'|'slide', ...}
  const local = e => {
    const r = cv.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top, t: performance.now() };
  };
  const cellAt = (g, p) => {
    const si = soClamp(Math.floor(p.x / g.pad), 0, g.n - 1);
    const row = soClamp(Math.floor(p.y / g.rowH), 0, g.win - 1);
    return { si, fret: g.pos + row };
  };
  cv.addEventListener('pointerdown', e => {
    e.preventDefault();
    try { cv.setPointerCapture(e.pointerId); } catch (err) {}
    const g = soFretGeometry(); if (!g) return;
    const p = local(e);
    if (p.x >= g.neckW) { // fret-number rail: slide to shift position
      pointers.set(e.pointerId, { kind: 'slide', startY: p.y, startPos: soFretPosition(), rowH: g.rowH });
      return;
    }
    if (p.y < g.neckH) {
      const c = cellAt(g, p);
      const hd = { si: c.si, fret: c.fret, t0: p.t, cell: c.si + ':' + c.fret, moved: false, startX: p.x, startY: p.y };
      soFretHeld.set(e.pointerId, hd);
      pointers.set(e.pointerId, { kind: 'neck' });
      // hammer-on: finger lands on a ringing string -> pitch changes
      if (soFretRing[c.si] && p.t - soFretRing[c.si] < 2200) soFretPluckString(c.si, 0.45);
      soFretRender();
      return;
    }
    // sound hole: tap picks, swipe strums
    const si = soClamp(Math.round(p.x / g.pad - 0.5), 0, g.n - 1);
    pointers.set(e.pointerId, { kind: 'hole', lastX: p.x, lastT: p.t, crossed: new Set([si]) });
    soFretPluckString(si, 0.65);
  });
  cv.addEventListener('pointermove', e => {
    const ptr = pointers.get(e.pointerId);
    if (!ptr) return;
    const g = soFretGeometry(); if (!g) return;
    const p = local(e);
    if (ptr.kind === 'slide') {
      const steps = Math.round((p.y - ptr.startY) / (ptr.rowH * 0.6));
      // slide down = lower on the neck = higher position number
      const target = ptr.startPos + steps;
      if (target !== soFretPosition()) soFretSetPosition(target, true);
      return;
    }
    if (ptr.kind === 'neck') {
      const hd = soFretHeld.get(e.pointerId);
      if (!hd) return;
      // two-finger slide: both neck fingers travelling together shift position
      const neckPtrs = [...pointers.entries()].filter(([, v]) => v.kind === 'neck');
      if (neckPtrs.length >= 2 && Math.abs(p.y - hd.startY) > 34) {
        const others = neckPtrs.filter(([id]) => id !== e.pointerId)
          .map(([id]) => soFretHeld.get(id)).filter(Boolean);
        if (others.every(o => o.movedY && Math.sign(o.movedY) === Math.sign(p.y - hd.startY))) {
          const steps = Math.round((p.y - hd.startY) / (g.rowH * 0.6));
          if (steps !== 0) {
            soFretSetPosition(soFretPosition() + steps, true);
            for (const o of [hd, ...others]) { o.startY = p.y; o.moved = true; }
          }
          return;
        }
      }
      hd.movedY = p.y - hd.startY;
      if (p.y < g.neckH) {
        const c = cellAt(g, p);
        if (c.si !== hd.si || c.fret !== hd.fret) {
          hd.si = c.si; hd.fret = c.fret; hd.moved = true;
          if (soFretRing[c.si] && p.t - soFretRing[c.si] < 2200) soFretPluckString(c.si, 0.4);
          soFretRender();
        }
      }
      return;
    }
    if (ptr.kind === 'hole') {
      const dt = Math.max(1, p.t - ptr.lastT);
      const speed = Math.abs(p.x - ptr.lastX) / dt * 1000; // px/sec
      const vel = soClamp(0.3 + speed / 1400, 0.3, 1);
      const from = Math.floor(ptr.lastX / g.pad), to = Math.floor(p.x / g.pad);
      const step = to > from ? 1 : -1;
      for (let si = from + step; step > 0 ? si <= to : si >= to; si += step) {
        if (si < 0 || si >= g.n || ptr.crossed.has(si)) continue;
        ptr.crossed.add(si);
        soFretPluckString(si, vel);
      }
      ptr.lastX = p.x; ptr.lastT = p.t;
    }
  });
  const end = e => {
    const ptr = pointers.get(e.pointerId);
    pointers.delete(e.pointerId);
    if (!ptr) return;
    if (ptr.kind === 'neck') {
      const hd = soFretHeld.get(e.pointerId);
      soFretHeld.delete(e.pointerId);
      // quick tap latches/unlatches; a hold just fingers while held
      if (hd && !hd.moved && performance.now() - hd.t0 < 280) {
        soFret.shape[hd.si] = soFret.shape[hd.si] === hd.fret ? 0 : hd.fret;
        soFretPersist();
        if (soFret.shape[hd.si] > 0) soFretPluckString(hd.si, 0.5);
      }
      soFretRender();
    }
    if (ptr.kind === 'slide') soFretRender(); // locks in (position is integer)
  };
  cv.addEventListener('pointerup', end);
  cv.addEventListener('pointercancel', end);
  if (window.ResizeObserver) new ResizeObserver(() => soFretDraw()).observe(cv);
}
function soHoleInit() { soFretCanvasInit(); }
SO.fretPitches = soFretPitches;
SO.chordName = () => soChordName(soFretPitches());
SO.strumLog = () => soStrumLog.slice();
SO.setFretShape = shape => { soFret.shape = shape.slice(); soFretRender(); };
SO.setCapo = c => { soFret.capo = c; soFretRender(); };
SO.fretShapes = () => JSON.parse(JSON.stringify(SO_CHORD_SHAPES));
SO.applyShape = soApplyShape;
SO.shiftFret = soShiftFret;
SO.fretState = () => JSON.parse(JSON.stringify(soFret));
SO.fretWindow = soFretWindow;
SO.setFretWindow = n => { soFret.windowFrets = n; soFret.position = soFretPosition(); soFretPersist(); soFretRender(); };
SO.fretPosition = soFretPosition;
SO.setFretPosition = (p, transpose) => soFretSetPosition(p, !!transpose);
SO.fretEffectiveShape = soFretEffectiveShape;
SO.fretHeldCount = () => soFretHeld.size;
SO.fretGeom = () => soFretGeometry();
/* ================= 13. DJ decks — mixing / scratching / effects =================
   Two decks (A/B) in their own tab. Load audio files, Samples-panel
   samples/takes, or a captured 1-bar loop of the playing project.
   Playback is a granular scheduler: short windowed grains read from the
   buffer (or its reversed copy) at a hand-controlled rate, so dragging
   the platter/waveform scratches forward AND backward with pitch
   following the hand, vinyl-style. Release resumes tempo. No key lock.
   Per deck: tempo, cue, sync, 3-band EQ, gain, channel fader, filter
   sweep, echo/verb/flange/crush/gate (pedalboard units reused where
   clean), brake, spinback, loop rolls. Crossfader with smooth/sharp
   curves. Mix records to a download and into Samples. */
const SO_DJ_FX = [
  ['echo', 'Echo'], ['verb', 'Verb'], ['flange', 'Flange'],
  ['crush', 'Crush'], ['gate', 'Gate'],
];
let soDjSettings = { cross: 0, curve: 'smooth', master: 0.9, decks: {} };
try { Object.assign(soDjSettings, JSON.parse(localStorage.getItem('so-dj') || '{}')); } catch (e) {}
function soDjPersist() {
  soDjSettings.decks = {};
  for (const d of soDjDecks) soDjSettings.decks[d.id] = {
    tempo: d.tempo, gain: d.gain, fader: d.fader, eq: d.eq, filter: d.filter,
    fx: Object.assign({}, d.fx), bpmManual: d.bpmManual || 0,
  };
  try { localStorage.setItem('so-dj', JSON.stringify(soDjSettings)); } catch (e) {}
}
function soDjDeckState(id) {
  const s = (soDjSettings.decks || {})[id] || {};
  return {
    id, buffer: null, revBuffer: null, name: '', peaks: null,
    pos: 0, cue: 0, playing: false, tempo: s.tempo || 1,
    gain: s.gain != null ? s.gain : 1, fader: s.fader != null ? s.fader : 0.85,
    eq: Object.assign({ low: 0, mid: 0, high: 0 }, s.eq || {}),
    filter: s.filter || 0,
    fx: Object.assign({ echo: false, verb: false, flange: false, crush: false, gate: false }, s.fx || {}),
    bpm: 0, bpmManual: s.bpmManual || 0, tapTimes: [],
    scratching: false, scratchRate: 0, wasPlaying: false,
    brake: null, spin: null, roll: null, loop: false,
    nextGrain: 0, nodes: null, els: {},
  };
}
const soDjDecks = [soDjDeckState('A'), soDjDeckState('B')];
let soDjNodes = null;      // {master, recordDest}
let soDjTimer = null, soDjRaf = null, soDjRecorder = null;

function soDjCrossGains(x, curve) {
  x = soClamp(x, -1, 1);
  if (curve === 'sharp') {
    return [x <= 0 ? 1 : Math.max(0, 1 - x * 3), x >= 0 ? 1 : Math.max(0, 1 + x * 3)];
  }
  const a = (x + 1) / 2 * Math.PI / 2; // constant-power
  return [Math.cos(a), Math.sin(a)];
}
function soDjCrushUnit(ctx) {
  const input = ctx.createGain(), output = ctx.createGain();
  const dry = ctx.createGain(), wet = ctx.createGain();
  input.connect(dry); dry.connect(output); wet.connect(output);
  const shaper = ctx.createWaveShaper();
  const curve = new Float32Array(1024), steps = 14;
  for (let i = 0; i < 1024; i++) {
    const v = i / 512 - 1;
    curve[i] = Math.round(v * steps) / steps;
  }
  shaper.curve = curve;
  const lp = ctx.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = 5200;
  const boost = ctx.createGain(); boost.gain.value = 1.15;
  input.connect(shaper); shaper.connect(lp); lp.connect(boost); boost.connect(wet);
  const setOn = on => {
    const t = ctx.currentTime;
    dry.gain.setTargetAtTime(on ? 0 : 1, t, 0.012);
    wet.gain.setTargetAtTime(on ? 1 : 0, t, 0.012);
  };
  dry.gain.value = 1; wet.gain.value = 0;
  return { input, output, setOn, apply: () => {} };
}
/* One deck's FX insert chain in any context (live or offline tests).
   Reuses pedalboard units: delay=echo, reverb, chorus=flange,
   tremolo=gate. Returns {input, output, units:{echo,verb,flange,crush,gate}}. */
function soDjBuildFx(ctx, fxState) {
  const input = ctx.createGain(), output = ctx.createGain();
  const mk = (type, params) => soBuildPedal(ctx, { type, on: !!fxState[type === 'delay' ? 'echo' : type === 'reverb' ? 'verb' : type === 'chorus' ? 'flange' : 'gate'], params });
  const units = {
    echo: mk('delay', { time: 0.375, feedback: 0.42, mix: 5 }),
    verb: mk('reverb', { size: 2.2, mix: 5 }),
    flange: mk('chorus', { rate: 0.35, depth: 8, mix: 7 }),
    crush: soDjCrushUnit(ctx),
    gate: mk('tremolo', { rate: 8, depth: 10 }),
  };
  if (fxState.crush) { units.crush.setOn(true); }
  let last = input;
  for (const k of ['echo', 'verb', 'flange', 'crush', 'gate']) {
    last.connect(units[k].input); last = units[k].output;
  }
  last.connect(output);
  return { input, output, units };
}
async function soDjEnsureAudio() {
  await initAudio();
  if (audioCtx.state === 'suspended') await audioCtx.resume();
  if (soDjNodes) return;
  const master = audioCtx.createGain();
  master.gain.value = soDjSettings.master;
  master.connect(masterGain);
  soDjNodes = { master };
  for (const d of soDjDecks) {
    const input = audioCtx.createGain();
    const eqLow = audioCtx.createBiquadFilter(); eqLow.type = 'lowshelf'; eqLow.frequency.value = 140;
    const eqMid = audioCtx.createBiquadFilter(); eqMid.type = 'peaking'; eqMid.frequency.value = 1000; eqMid.Q.value = 0.9;
    const eqHigh = audioCtx.createBiquadFilter(); eqHigh.type = 'highshelf'; eqHigh.frequency.value = 5200;
    const filter = audioCtx.createBiquadFilter(); filter.type = 'lowpass'; filter.frequency.value = 20000; filter.Q.value = 0.8;
    const trim = audioCtx.createGain();
    const fx = soDjBuildFx(audioCtx, d.fx);
    const fader = audioCtx.createGain();
    const cross = audioCtx.createGain();
    const analyser = audioCtx.createAnalyser(); analyser.fftSize = 2048;
    input.connect(eqLow); eqLow.connect(eqMid); eqMid.connect(eqHigh);
    eqHigh.connect(filter); filter.connect(trim); trim.connect(fx.input);
    fx.output.connect(fader); fader.connect(cross); cross.connect(master);
    cross.connect(analyser);
    d.nodes = { input, eqLow, eqMid, eqHigh, filter, trim, fx, fader, cross, analyser };
    soDjApplyDeck(d);
  }
  soDjApplyCross();
}
function soDjApplyDeck(d) {
  if (!d.nodes) return;
  const n = d.nodes;
  n.eqLow.gain.value = d.eq.low; n.eqMid.gain.value = d.eq.mid; n.eqHigh.gain.value = d.eq.high;
  n.trim.gain.value = d.gain;
  n.fader.gain.value = d.fader * d.fader;
  if (d.filter === 0) { n.filter.type = 'lowpass'; n.filter.frequency.value = 20000; }
  else if (d.filter > 0) { n.filter.type = 'lowpass'; n.filter.frequency.value = 20000 * Math.pow(120 / 20000, d.filter); }
  else { n.filter.type = 'highpass'; n.filter.frequency.value = 20 * Math.pow(6000 / 20, -d.filter); }
  for (const [k] of SO_DJ_FX) n.fx.units[k].setOn(!!d.fx[k]);
}
function soDjApplyCross() {
  const [ga, gb] = soDjCrossGains(soDjSettings.cross, soDjSettings.curve);
  if (soDjDecks[0].nodes) soDjDecks[0].nodes.cross.gain.value = ga;
  if (soDjDecks[1].nodes) soDjDecks[1].nodes.cross.gain.value = gb;
  if (soDjNodes) soDjNodes.master.gain.value = soDjSettings.master;
}
/* ---- loading ---- */
function soDjPeaks(buffer, bins) {
  const ch = buffer.getChannelData(0), peaks = new Float32Array(bins);
  const per = Math.max(1, Math.floor(ch.length / bins));
  for (let i = 0; i < bins; i++) {
    let m = 0;
    for (let j = 0; j < per; j += 16) m = Math.max(m, Math.abs(ch[i * per + j] || 0));
    peaks[i] = m;
  }
  return peaks;
}
function soDjReverse(buffer) {
  const rev = audioCtx.createBuffer(buffer.numberOfChannels, buffer.length, buffer.sampleRate);
  for (let c = 0; c < buffer.numberOfChannels; c++) {
    const src = buffer.getChannelData(c), dst = rev.getChannelData(c);
    for (let i = 0; i < src.length; i++) dst[i] = src[src.length - 1 - i];
  }
  return rev;
}
/* Rough BPM: onset-envelope autocorrelation, 60–180. Estimate only —
   tap/set overrides. Returns 0 when nothing convincing is found. */
function soDjDetectBpm(buffer) {
  const ch = buffer.getChannelData(0), sr = buffer.sampleRate;
  const hop = Math.floor(sr / 100), frames = Math.min(6000, Math.floor(ch.length / hop));
  if (frames < 400) return 0;
  const env = new Float32Array(frames);
  let prev = 0;
  for (let i = 0; i < frames; i++) {
    let e = 0;
    for (let j = 0; j < hop; j += 8) { const v = ch[i * hop + j] || 0; e += v * v; }
    env[i] = Math.max(0, e - prev); prev = e;
  }
  let best = 0, bestLag = 0;
  for (let lag = 33; lag <= 100; lag++) { // 180..60 BPM at 100 fps
    let s = 0;
    for (let i = lag; i < frames; i++) s += env[i] * env[i - lag];
    if (s > best) { best = s; bestLag = lag; }
  }
  if (!bestLag || best <= 0) return 0;
  let bpm = 6000 / bestLag;
  while (bpm < 90) bpm *= 2;
  while (bpm > 180) bpm /= 2;
  return Math.round(bpm * 10) / 10;
}
async function soDjLoadBuffer(d, buffer, name) {
  await soDjEnsureAudio();
  d.buffer = buffer;
  d.revBuffer = soDjReverse(buffer);
  d.name = name || 'Audio';
  d.peaks = soDjPeaks(buffer, 720);
  d.pos = 0; d.cue = 0; d.playing = false; d.roll = null;
  d.bpm = d.bpmManual || soDjDetectBpm(buffer);
  soDjRefreshDeck(d);
  soDjDrawWave(d);
}
async function soDjLoadFile(d, file) {
  await soDjEnsureAudio();
  try {
    const buf = await audioCtx.decodeAudioData(await file.arrayBuffer());
    await soDjLoadBuffer(d, buf, file.name);
    toast('Deck ' + d.id + ': ' + file.name);
  } catch (e) { toast('Could not decode ' + file.name); }
}
async function soDjCaptureLoop(d) {
  await soDjEnsureAudio();
  if (!isPlaying) { toast('Press play first, then capture'); return; }
  const barDur = 240 / bpm;
  const dest = audioCtx.createMediaStreamDestination();
  masterCompressor.connect(dest);
  const rec = new MediaRecorder(dest.stream), chunks = [];
  rec.ondataavailable = e => chunks.push(e.data);
  rec.onstop = async () => {
    try { masterCompressor.disconnect(dest); } catch (e) {}
    try {
      const raw = await audioCtx.decodeAudioData(await new Blob(chunks).arrayBuffer());
      const len = Math.min(raw.length, Math.floor(barDur * raw.sampleRate));
      const buf = audioCtx.createBuffer(raw.numberOfChannels, len, raw.sampleRate);
      for (let c = 0; c < raw.numberOfChannels; c++) buf.copyToChannel(raw.getChannelData(c).subarray(0, len), c);
      await soDjLoadBuffer(d, buf, 'Project loop ' + Math.round(bpm) + ' BPM');
      d.bpm = bpm; soDjRefreshDeck(d);
      toast('Deck ' + d.id + ': project loop captured');
    } catch (e) { toast('Capture failed'); }
  };
  rec.start();
  setTimeout(() => { if (rec.state !== 'inactive') rec.stop(); }, barDur * 1000);
  toast('Capturing 1 bar…');
}
/* ---- granular playback / scratch engine ---- */
const SO_DJ_GRAIN = 0.05, SO_DJ_HOP = 0.016;
function soDjRate(d) {
  if (d.scratching) return d.scratchRate;
  if (d.spin) {
    const t = (performance.now() - d.spin.t0) / 1000;
    if (t < 1.1) return d.tempo + d.spin.v * Math.exp(-t * 3.2);
    d.spin = null;
  }
  if (d.brake) {
    const t = (performance.now() - d.brake.t0) / 1000;
    if (t >= 0.85) { d.brake = null; d.playing = false; soDjRefreshDeck(d); return 0; }
    return d.tempo * Math.pow(1 - t / 0.85, 1.6);
  }
  return d.playing ? d.tempo : 0;
}
function soDjGrain(d, when, rate) {
  const dur = d.buffer.duration;
  const src = audioCtx.createBufferSource();
  const g = audioCtx.createGain();
  const mag = soClamp(Math.abs(rate), 0.02, 4.5);
  src.playbackRate.value = mag;
  let offset;
  if (rate >= 0) { src.buffer = d.buffer; offset = soClamp(d.pos, 0, Math.max(0, dur - 0.01)); }
  else { src.buffer = d.revBuffer; offset = soClamp(dur - d.pos, 0, Math.max(0, dur - 0.01)); }
  const gd = SO_DJ_GRAIN;
  g.gain.setValueAtTime(0, when);
  g.gain.linearRampToValueAtTime(0.62, when + gd / 2);
  g.gain.linearRampToValueAtTime(0, when + gd);
  src.connect(g); g.connect(d.nodes.input);
  try { src.start(when, offset); src.stop(when + gd + 0.03); } catch (e) {}
}
function soDjTick() {
  if (!audioCtx) return;
  let active = false;
  for (const d of soDjDecks) {
    if (!d.buffer || !d.nodes) continue;
    const rate = soDjRate(d);
    if (!d.playing && !d.scratching && !d.brake && !d.spin) continue;
    active = true;
    if (!d.nextGrain || d.nextGrain < audioCtx.currentTime) d.nextGrain = audioCtx.currentTime + 0.02;
    while (d.nextGrain < audioCtx.currentTime + 0.085) {
      if (Math.abs(rate) >= 0.02) soDjGrain(d, d.nextGrain, rate);
      if (!d.scratching) {
        d.pos += rate * SO_DJ_HOP;
        if (d.roll) {
          const end = d.roll.start + d.roll.len;
          if (d.pos >= end) d.pos = d.roll.start + (d.pos - end);
          if (d.pos < d.roll.start) d.pos = end - (d.roll.start - d.pos);
        } else if (d.pos >= d.buffer.duration) {
          if (d.loop) d.pos = d.pos - d.buffer.duration;
          else { d.pos = d.buffer.duration; d.playing = false; soDjRefreshDeck(d); }
        }
        if (d.pos < 0) d.pos = 0;
      }
      d.nextGrain += SO_DJ_HOP;
    }
  }
  if (!active && soDjTimer) { clearInterval(soDjTimer); soDjTimer = null; }
}
function soDjKick() {
  if (!soDjTimer) soDjTimer = setInterval(soDjTick, 25);
  soDjTick();
}
/* ---- transport actions ---- */
async function soDjPlayToggle(d) {
  await soDjEnsureAudio();
  if (!d.buffer) { toast('Load audio on Deck ' + d.id); return; }
  if (d.pos >= d.buffer.duration - 0.02) d.pos = d.cue;
  d.playing = !d.playing;
  d.brake = null; d.spin = null;
  soDjKick(); soDjRefreshDeck(d);
}
function soDjCue(d) {
  if (!d.buffer) return;
  if (d.playing) { d.pos = d.cue; }
  else { d.cue = d.pos; }
  soDjDrawWave(d); soDjRefreshDeck(d);
}
function soDjSync(d) {
  const other = soDjDecks.find(x => x !== d);
  const target = other && other.bpm ? other.bpm * other.tempo : bpm;
  if (!d.bpm) { toast('No BPM on Deck ' + d.id + ' — tap it in'); return; }
  d.tempo = soClamp(target / d.bpm, 0.5, 1.5);
  soDjRefreshDeck(d); soDjPersist();
  toast('Deck ' + d.id + ' synced to ' + Math.round(target) + ' BPM');
}
function soDjTap(d) {
  const now = performance.now();
  d.tapTimes = d.tapTimes.filter(t => now - t < 2500);
  d.tapTimes.push(now);
  if (d.tapTimes.length >= 3) {
    const iv = (d.tapTimes[d.tapTimes.length - 1] - d.tapTimes[0]) / (d.tapTimes.length - 1);
    d.bpmManual = Math.round(60000 / iv * 10) / 10;
    d.bpm = d.bpmManual;
    soDjRefreshDeck(d); soDjPersist();
  }
}
function soDjRoll(d, beats, on) {
  if (!d.buffer) return;
  if (on) {
    const beat = 60 / (d.bpm ? d.bpm * d.tempo : bpm);
    d.roll = { start: d.pos, len: Math.max(0.03, beat * beats) };
    if (!d.playing) { d.playing = true; }
    soDjKick();
  } else d.roll = null;
  soDjRefreshDeck(d);
}
/* ---- mix recording ---- */
async function soDjRecordToggle(btn) {
  await soDjEnsureAudio();
  if (soDjRecorder && soDjRecorder.state !== 'inactive') { soDjRecorder.stop(); return; }
  const dest = audioCtx.createMediaStreamDestination();
  soDjNodes.master.connect(dest);
  const chunks = [];
  soDjRecorder = new MediaRecorder(dest.stream);
  soDjRecorder.ondataavailable = e => chunks.push(e.data);
  soDjRecorder.onstop = async () => {
    try { soDjNodes.master.disconnect(dest); } catch (e) {}
    btn.textContent = 'Record mix';
    btn.classList.remove('bg-rose-600/50', 'border-rose-500', 'text-rose-200');
    const blob = new Blob(chunks, { type: 'audio/webm;codecs=opus' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'Sounding_Out_DJ_Mix_' + Math.floor(Date.now() / 1000) + '.webm';
    a.click();
    try {
      const buf = await audioCtx.decodeAudioData(await blob.arrayBuffer());
      soSamples.push({ id: soUid(), name: 'DJ mix ' + new Date().toLocaleTimeString(), dur: buf.duration, kind: null, target: null, offset: 0, length: buf.duration, gain: 1, rootNote: 60, buffer: buf });
      renderSampleList();
      toast('Mix saved — download + Samples');
    } catch (e) { toast('Mix downloaded'); }
  };
  soDjRecorder.start();
  btn.textContent = 'Stop mix';
  btn.classList.add('bg-rose-600/50', 'border-rose-500', 'text-rose-200');
  toast('Recording DJ mix…');
}
/* ---- UI ---- */
const SO_DJ_SVG = {
  play: '<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><path d="M7 4.5v15l13-7.5z"/></svg>',
  pause: '<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="4.5" width="4" height="15" rx="1"/><rect x="14" y="4.5" width="4" height="15" rx="1"/></svg>',
  cue: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M5 21V4"/><path d="M5 4h12l-2.5 4L17 12H5" fill="currentColor" stroke="none"/></svg>',
};
function soDjSlider(label, min, max, step, val, cls) {
  return '<label class="flex items-center gap-1.5 text-[11px] text-zinc-400 min-w-0"><span class="w-9 shrink-0">' + label + '</span>' +
    '<input type="range" class="knob flex-1 min-w-0 ' + cls + '" min="' + min + '" max="' + max + '" step="' + step + '" value="' + val + '"></label>';
}
function soDjDeckHtml(d) {
  const accent = d.id === 'A' ? 'text-cyan-300' : 'text-rose-300';
  return '<div class="p-3 sm:p-4 rounded-2xl bg-zinc-950/70 border border-zinc-900 space-y-2.5" data-dj-deck="' + d.id + '">' +
    '<div class="flex items-center gap-2 min-w-0"><span class="font-bold ' + accent + '">Deck ' + d.id + '</span>' +
      '<span class="dj-name text-xs text-zinc-400 truncate flex-1">No audio</span>' +
      '<span class="dj-bpm mono text-xs text-zinc-300 shrink-0">– BPM</span>' +
      '<span class="dj-time mono text-xs text-zinc-500 shrink-0">0:00</span></div>' +
    '<canvas class="dj-wave w-full rounded-xl border border-zinc-900 bg-zinc-900/40" height="72" style="touch-action:none;cursor:ew-resize"></canvas>' +
    '<div class="flex items-center gap-2.5">' +
      '<div class="dj-platter relative shrink-0 rounded-full border border-zinc-800" style="width:92px;height:92px;touch-action:none;cursor:grab;background:radial-gradient(circle,#27272a 0 18%,#18181b 19% 62%,#09090b 63% 100%)">' +
        '<div class="dj-platter-dot absolute rounded-full ' + (d.id === 'A' ? 'bg-cyan-300' : 'bg-rose-300') + '" style="width:10px;height:10px;left:50%;top:7px;transform:translateX(-50%)"></div>' +
        '<div class="absolute rounded-full bg-zinc-700" style="width:14px;height:14px;left:50%;top:50%;transform:translate(-50%,-50%)"></div></div>' +
      '<div class="flex-1 min-w-0 space-y-2">' +
        '<div class="flex flex-wrap gap-1.5">' +
          '<button class="dj-play h-9 px-3 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-xs flex items-center gap-1.5">' + SO_DJ_SVG.play + '<span>Play</span></button>' +
          '<button class="dj-cue h-9 px-2.5 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-xs flex items-center gap-1">' + SO_DJ_SVG.cue + 'Cue</button>' +
          '<button class="dj-sync h-9 px-2.5 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-xs">Sync</button>' +
          '<button class="dj-tap h-9 px-2.5 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-xs">Tap</button>' +
          '<button class="dj-loop h-9 px-2.5 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-xs" aria-pressed="false">Loop</button>' +
        '</div>' +
        soDjSlider('Tempo', -50, 50, 0.1, (d.tempo - 1) * 100, 'dj-tempo') +
        '<div class="flex items-center gap-1.5 text-[11px] text-zinc-400"><span class="w-9 shrink-0">BPM</span>' +
          '<input type="number" class="dj-bpm-in h-7 w-20 px-2 rounded-lg bg-zinc-900 border border-zinc-800 text-xs mono" min="40" max="240" step="0.1" value="' + (d.bpmManual || '') + '">' +
          '<span class="dj-tempo-val mono text-zinc-500">+0.0%</span></div>' +
      '</div></div>' +
    '<div class="flex flex-wrap items-center gap-1.5">' +
      '<button class="dj-file-btn h-8 px-2.5 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-xs">Load file</button>' +
      '<input type="file" accept="audio/*" class="dj-file hidden">' +
      '<select class="dj-sample h-8 px-2 rounded-lg bg-zinc-900 border border-zinc-800 text-xs max-w-[150px]"><option value="">Sample…</option></select>' +
      '<button class="dj-sample-load h-8 px-2.5 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-xs">Load</button>' +
      '<button class="dj-capture h-8 px-2.5 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-xs">Capture loop</button>' +
    '</div>' +
    '<div class="grid grid-cols-2 gap-x-3 gap-y-1.5">' +
      soDjSlider('Gain', 0, 150, 1, d.gain * 100, 'dj-gain') +
      soDjSlider('Fader', 0, 100, 1, d.fader * 100, 'dj-fader') +
      soDjSlider('Low', -24, 12, 0.5, d.eq.low, 'dj-eq-low') +
      soDjSlider('Mid', -24, 12, 0.5, d.eq.mid, 'dj-eq-mid') +
      soDjSlider('High', -24, 12, 0.5, d.eq.high, 'dj-eq-high') +
      soDjSlider('Filter', -100, 100, 1, d.filter * 100, 'dj-filter') +
    '</div>' +
    '<div class="flex flex-wrap gap-1.5">' +
      SO_DJ_FX.map(([k, label]) => '<button data-dj-fx="' + k + '" aria-pressed="' + !!d.fx[k] + '" class="dj-fx h-8 px-2.5 rounded-lg border text-xs ' + (d.fx[k] ? 'bg-emerald-900/60 border-emerald-700 text-emerald-200' : 'bg-zinc-900 hover:bg-zinc-800 border-zinc-800') + '">' + label + '</button>').join('') +
      '<span class="w-px h-6 bg-zinc-800 mx-0.5 self-center"></span>' +
      '<button class="dj-brake h-8 px-2.5 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-xs">Brake</button>' +
      '<button class="dj-spin h-8 px-2.5 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-xs">Spinback</button>' +
    '</div>' +
    '<div class="flex flex-wrap items-center gap-1.5"><span class="text-[11px] text-zinc-500 w-9">Roll</span>' +
      [0.25, 0.5, 1].map(b => '<button data-dj-roll="' + b + '" class="dj-roll h-8 px-3 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-xs" style="touch-action:none">' + (b === 1 ? '1' : b === 0.5 ? '1/2' : '1/4') + '</button>').join('') +
    '</div>' +
  '</div>';
}
function soDjFmtTime(s) {
  s = Math.max(0, s || 0);
  return Math.floor(s / 60) + ':' + String(Math.floor(s % 60)).padStart(2, '0');
}
function soDjRefreshDeck(d) {
  const e = d.els;
  if (!e.name) return;
  e.name.textContent = d.name || 'No audio';
  const eff = d.bpm ? d.bpm * d.tempo : 0;
  e.bpm.textContent = d.bpm ? eff.toFixed(1) + ' BPM' : '– BPM';
  e.time.textContent = soDjFmtTime(d.pos) + (d.buffer ? ' / ' + soDjFmtTime(d.buffer.duration) : '');
  e.play.innerHTML = (d.playing ? SO_DJ_SVG.pause : SO_DJ_SVG.play) + '<span>' + (d.playing ? 'Pause' : 'Play') + '</span>';
  e.tempo.value = (d.tempo - 1) * 100;
  e.tempoVal.textContent = ((d.tempo - 1) * 100 >= 0 ? '+' : '') + ((d.tempo - 1) * 100).toFixed(1) + '%';
  e.loop.setAttribute('aria-pressed', String(d.loop));
  e.loop.className = 'dj-loop h-9 px-2.5 rounded-lg border text-xs ' + (d.loop ? 'bg-emerald-900/60 border-emerald-700 text-emerald-200' : 'bg-zinc-900 hover:bg-zinc-800 border-zinc-800');
  if (document.activeElement !== e.bpmIn) e.bpmIn.value = d.bpmManual || (d.bpm ? Math.round(d.bpm * 10) / 10 : '');
}
function soDjDrawWave(d) {
  const cv = d.els.wave;
  if (!cv) return;
  const w = cv.clientWidth || 600;
  if (cv.width !== w * 2) cv.width = w * 2;
  cv.height = 144;
  const x = cv.getContext('2d');
  x.clearRect(0, 0, cv.width, cv.height);
  const mid = cv.height / 2;
  if (!d.peaks) {
    x.strokeStyle = '#3f3f46'; x.beginPath(); x.moveTo(0, mid); x.lineTo(cv.width, mid); x.stroke();
    return;
  }
  const bins = d.peaks.length, bw = cv.width / bins;
  const played = d.buffer ? d.pos / d.buffer.duration : 0;
  for (let i = 0; i < bins; i++) {
    const h = Math.max(2, d.peaks[i] * (cv.height - 12));
    x.fillStyle = i / bins <= played ? (d.id === 'A' ? '#22d3ee' : '#fb7185') : '#52525b';
    x.fillRect(i * bw, mid - h / 2, Math.max(1, bw - 0.5), h);
  }
  if (d.buffer) {
    x.fillStyle = '#fbbf24';
    x.fillRect(d.cue / d.buffer.duration * cv.width - 1, 0, 2, cv.height);
    x.fillStyle = '#fafafa';
    x.fillRect(played * cv.width - 1, 0, 2, cv.height);
  }
}
function soDjRefreshSamples() {
  for (const d of soDjDecks) {
    if (!d.els.sample) continue;
    const cur = d.els.sample.value;
    d.els.sample.innerHTML = '<option value="">Sample…</option>' +
      soSamples.filter(s => s.buffer).map(s => '<option value="' + s.id + '">' + soEsc(s.name) + '</option>').join('');
    d.els.sample.value = cur;
  }
}
function soDjScratchWire(d, el, toDeltaSec) {
  let last = null, lastT = 0;
  el.addEventListener('pointerdown', async e => {
    if (!d.buffer) return;
    await soDjEnsureAudio();
    el.setPointerCapture(e.pointerId);
    d.scratching = true;
    d.wasPlaying = d.playing;
    d.scratchRate = 0;
    last = e; lastT = performance.now();
    soDjKick();
  });
  el.addEventListener('pointermove', e => {
    if (!d.scratching || !last) return;
    const now = performance.now();
    const dSec = toDeltaSec(last, e, el);
    const dt = Math.max(1, now - lastT) / 1000;
    d.pos = soClamp(d.pos + dSec, 0, d.buffer.duration);
    const inst = dSec / dt;
    d.scratchRate = soClamp(d.scratchRate * 0.55 + inst * 0.45, -6, 6);
    last = e; lastT = now;
    soDjDrawWave(d);
  });
  const end = () => {
    if (!d.scratching) return;
    d.scratching = false;
    d.scratchRate = 0;
    d.playing = d.wasPlaying;
    soDjKick(); soDjRefreshDeck(d);
  };
  el.addEventListener('pointerup', end);
  el.addEventListener('pointercancel', end);
}
function soDjWireDeck(d, card) {
  const q = sel => card.querySelector(sel);
  d.els = {
    name: q('.dj-name'), bpm: q('.dj-bpm'), time: q('.dj-time'), wave: q('.dj-wave'),
    platter: q('.dj-platter'), dot: q('.dj-platter-dot'), play: q('.dj-play'),
    tempo: q('.dj-tempo'), tempoVal: q('.dj-tempo-val'), bpmIn: q('.dj-bpm-in'),
    loop: q('.dj-loop'), sample: q('.dj-sample'),
  };
  q('.dj-play').onclick = () => soDjPlayToggle(d);
  q('.dj-cue').onclick = () => soDjCue(d);
  q('.dj-sync').onclick = () => soDjSync(d);
  q('.dj-tap').onclick = () => soDjTap(d);
  d.els.loop.onclick = () => { d.loop = !d.loop; soDjRefreshDeck(d); };
  d.els.tempo.oninput = e => { d.tempo = 1 + (+e.target.value) / 100; soDjRefreshDeck(d); soDjPersist(); };
  d.els.bpmIn.onchange = e => {
    const v = parseFloat(e.target.value);
    d.bpmManual = v > 0 ? v : 0;
    d.bpm = d.bpmManual || (d.buffer ? soDjDetectBpm(d.buffer) : 0);
    soDjRefreshDeck(d); soDjPersist();
  };
  q('.dj-file-btn').onclick = () => q('.dj-file').click();
  q('.dj-file').onchange = e => { if (e.target.files[0]) soDjLoadFile(d, e.target.files[0]); e.target.value = ''; };
  q('.dj-sample-load').onclick = async () => {
    const s = soSamples.find(x => x.id === d.els.sample.value);
    if (!s || !s.buffer) { toast('Pick a sample first'); return; }
    await soDjLoadBuffer(d, s.buffer, s.name);
  };
  q('.dj-capture').onclick = () => soDjCaptureLoop(d);
  const bind = (sel, fn) => { q(sel).oninput = e => { fn(+e.target.value); soDjApplyDeck(d); soDjPersist(); }; };
  bind('.dj-gain', v => d.gain = v / 100);
  bind('.dj-fader', v => d.fader = v / 100);
  bind('.dj-eq-low', v => d.eq.low = v);
  bind('.dj-eq-mid', v => d.eq.mid = v);
  bind('.dj-eq-high', v => d.eq.high = v);
  bind('.dj-filter', v => d.filter = v / 100);
  card.querySelectorAll('[data-dj-fx]').forEach(btn => {
    btn.onclick = async () => {
      await soDjEnsureAudio();
      const k = btn.dataset.djFx;
      d.fx[k] = !d.fx[k];
      btn.setAttribute('aria-pressed', String(d.fx[k]));
      btn.className = 'dj-fx h-8 px-2.5 rounded-lg border text-xs ' + (d.fx[k] ? 'bg-emerald-900/60 border-emerald-700 text-emerald-200' : 'bg-zinc-900 hover:bg-zinc-800 border-zinc-800');
      soDjApplyDeck(d); soDjPersist();
    };
  });
  q('.dj-brake').onclick = async () => {
    await soDjEnsureAudio();
    if (d.playing) { d.brake = { t0: performance.now() }; soDjKick(); }
  };
  q('.dj-spin').onclick = async () => {
    await soDjEnsureAudio();
    if (!d.buffer) return;
    d.spin = { t0: performance.now(), v: -7 };
    if (!d.playing) d.playing = true;
    soDjKick(); soDjRefreshDeck(d);
  };
  card.querySelectorAll('[data-dj-roll]').forEach(btn => {
    const beats = parseFloat(btn.dataset.djRoll);
    btn.addEventListener('pointerdown', async e => {
      e.preventDefault();
      await soDjEnsureAudio();
      soDjRoll(d, beats, true);
      btn.classList.add('bg-amber-900/60', 'border-amber-700', 'text-amber-200');
    });
    const off = () => { soDjRoll(d, beats, false); btn.classList.remove('bg-amber-900/60', 'border-amber-700', 'text-amber-200'); };
    btn.addEventListener('pointerup', off);
    btn.addEventListener('pointerleave', off);
    btn.addEventListener('pointercancel', off);
  });
  /* platter: angle delta -> seconds (1.8 s per revolution, 33 rpm) */
  soDjScratchWire(d, d.els.platter, (last, e, el) => {
    const r = el.getBoundingClientRect();
    const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
    let da = Math.atan2(e.clientY - cy, e.clientX - cx) - Math.atan2(last.clientY - cy, last.clientX - cx);
    if (da > Math.PI) da -= Math.PI * 2;
    if (da < -Math.PI) da += Math.PI * 2;
    return da / (Math.PI * 2) * 1.8;
  });
  /* waveform: horizontal drag -> seconds */
  soDjScratchWire(d, d.els.wave, (last, e, el) => {
    return (e.clientX - last.clientX) / Math.max(1, el.clientWidth) * d.buffer.duration;
  });
  soDjRefreshDeck(d);
  soDjDrawWave(d);
}
function soDjAnimate() {
  if (soActiveTab !== 'dj') { soDjRaf = null; return; }
  for (const d of soDjDecks) {
    if (d.playing || d.scratching) {
      soDjDrawWave(d);
      d.els.time.textContent = soDjFmtTime(d.pos) + (d.buffer ? ' / ' + soDjFmtTime(d.buffer.duration) : '');
      if (d.els.platter) d.els.platter.style.transform = 'rotate(' + (d.pos / 1.8 * 360 % 360) + 'deg)';
    }
  }
  soDjRaf = requestAnimationFrame(soDjAnimate);
}
function soBuildDj() {
  if ($('#tab-dj')) return;
  const jamBtn = document.querySelector('[data-tab="jam"]');
  const btn = document.createElement('button');
  btn.dataset.tab = 'dj';
  btn.className = 'tab-btn px-3 h-7 rounded-lg text-[13px] font-medium text-zinc-400 hover:text-zinc-200';
  btn.textContent = 'DJ';
  if (jamBtn) jamBtn.parentNode.insertBefore(btn, jamBtn);
  const section = document.createElement('section');
  section.id = 'tab-dj';
  section.className = 'tab-panel absolute inset-0 overflow-auto hidden';
  section.innerHTML =
    '<div class="p-3 sm:p-4 max-w-[1200px] mx-auto space-y-3">' +
      '<div class="grid lg:grid-cols-2 gap-3">' + soDjDecks.map(soDjDeckHtml).join('') + '</div>' +
      '<div class="p-3 sm:p-4 rounded-2xl bg-zinc-950/70 border border-zinc-900">' +
        '<div class="flex items-center gap-3">' +
          '<span class="font-bold text-cyan-300">A</span>' +
          '<input id="soDjCross" type="range" class="knob flex-1 min-w-0" min="-100" max="100" step="1" value="' + Math.round(soDjSettings.cross * 100) + '">' +
          '<span class="font-bold text-rose-300">B</span>' +
        '</div>' +
        '<div class="flex flex-wrap items-center gap-2 mt-2.5">' +
          '<select id="soDjCurve" class="h-8 px-2 rounded-lg bg-zinc-900 border border-zinc-800 text-xs">' +
            '<option value="smooth"' + (soDjSettings.curve === 'smooth' ? ' selected' : '') + '>Smooth curve</option>' +
            '<option value="sharp"' + (soDjSettings.curve === 'sharp' ? ' selected' : '') + '>Sharp curve</option></select>' +
          '<label class="flex items-center gap-1.5 text-[11px] text-zinc-400 flex-1 min-w-[140px]"><span class="w-11 shrink-0">Master</span>' +
            '<input id="soDjMaster" type="range" class="knob flex-1 min-w-0" min="0" max="120" step="1" value="' + Math.round(soDjSettings.master * 100) + '"></label>' +
          '<button id="soDjRecord" class="h-8 px-3 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-xs">Record mix</button>' +
        '</div>' +
      '</div>' +
    '</div>';
  const main = document.querySelector('main') || document.body;
  main.appendChild(section);
  section.querySelectorAll('[data-dj-deck]').forEach(card => {
    soDjWireDeck(soDjDecks.find(d => d.id === card.dataset.djDeck), card);
  });
  section.querySelector('#soDjCross').oninput = e => {
    soDjSettings.cross = (+e.target.value) / 100;
    soDjApplyCross(); soDjPersist();
  };
  section.querySelector('#soDjCurve').onchange = e => {
    soDjSettings.curve = e.target.value;
    soDjApplyCross(); soDjPersist();
  };
  section.querySelector('#soDjMaster').oninput = e => {
    soDjSettings.master = (+e.target.value) / 100;
    soDjApplyCross(); soDjPersist();
  };
  section.querySelector('#soDjRecord').onclick = e => soDjRecordToggle(e.currentTarget);
  btn.onclick = () => {
    $$('.tab-btn').forEach(x => x.classList.remove('active', 'bg-zinc-800', 'text-white'));
    btn.classList.add('active', 'bg-zinc-800', 'text-white');
    $$('.tab-panel').forEach(p => p.classList.add('hidden'));
    section.classList.remove('hidden');
    soActiveTab = 'dj';
    soDjRefreshSamples();
    soDjDecks.forEach(d => { soDjRefreshDeck(d); soDjDrawWave(d); });
    if (!soDjRaf) soDjAnimate();
    soRefreshToolbar();
  };
}
SO.dj = {
  decks: () => soDjDecks.map(d => ({
    id: d.id, name: d.name, pos: d.pos, cue: d.cue, playing: d.playing,
    tempo: d.tempo, bpm: d.bpm, scratching: d.scratching, scratchRate: d.scratchRate,
    rate: soDjRate(d), roll: d.roll, fx: Object.assign({}, d.fx),
    duration: d.buffer ? d.buffer.duration : 0,
  })),
  loadBuffer: (id, buffer, name) => soDjLoadBuffer(soDjDecks.find(d => d.id === id), buffer, name),
  play: id => soDjPlayToggle(soDjDecks.find(d => d.id === id)),
  sync: id => soDjSync(soDjDecks.find(d => d.id === id)),
  roll: (id, beats, on) => soDjRoll(soDjDecks.find(d => d.id === id), beats, on),
  setCross: (x, curve) => {
    soDjSettings.cross = x;
    if (curve) soDjSettings.curve = curve;
    const el = $('#soDjCross'); if (el) el.value = Math.round(x * 100);
    soDjApplyCross();
  },
  crossGains: soDjCrossGains,
  buildFx: soDjBuildFx,
  detectBpm: soDjDetectBpm,
  rms: id => {
    const d = soDjDecks.find(x => x.id === id);
    if (!d.nodes) return 0;
    const buf = new Float32Array(d.nodes.analyser.fftSize);
    d.nodes.analyser.getFloatTimeDomainData(buf);
    let s = 0; for (const v of buf) s += v * v;
    return Math.sqrt(s / buf.length);
  },
  ensureAudio: soDjEnsureAudio,
};

/* ================= 14. Vocal Booth =================
   Takes first: count-in + loop recording over the playing project, takes
   stacked per pass, per-bar comping into a keeper lane, latency
   compensation onto the grid. Then: vocal chain (auto tune / de-ess /
   comp / EQ / doubler / reverb / delay sends, presets, print or live),
   harmony LAYERS as first-class tracks (generated in-key from the keeper,
   recorded as their own take stacks, doubles, choir stacks — each with
   mute/solo/volume/pan and its own chain preset), lyrics + guide melody
   + pitch meter, and fun voices (vocoder / formant / chipmunk / monster
   / megaphone). Takes + layers persist in IndexedDB; settings/lyrics in
   localStorage. Mic never auto-starts; nothing seeded. */
workletSources['bf-vb-capture'] = `
class VbCapture extends AudioWorkletProcessor {
  constructor() { super(); this.buf = new Float32Array(4096); this.n = 0; }
  process(inputs) {
    const inp = inputs[0][0];
    if (inp) {
      for (let i = 0; i < inp.length; i++) {
        this.buf[this.n++] = inp[i];
        if (this.n >= 4096) { this.port.postMessage(this.buf.slice(0)); this.n = 0; }
      }
    }
    return true;
  }
}
registerProcessor('bf-vb-capture', VbCapture);
`;
workletSources['bf-vb-shift'] = `
class VbShift extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [{ name: 'cents', defaultValue: 0, minValue: -2400, maxValue: 2400 }];
  }
  constructor() { super(); this.buf = new Float32Array(16384); this.w = 0; this.phase = 0; }
  process(inputs, outputs, params) {
    const inp = inputs[0][0], out = outputs[0][0];
    if (!inp || !out) return true;
    const cents = params.cents[0];
    const D = 0.02, s = Math.pow(2, cents / 1200);
    const f = Math.min(24, Math.max(0.2, Math.abs(s - 1) / D));
    const sign = s >= 1 ? 1 : -1;
    for (let i = 0; i < inp.length; i++) {
      this.buf[this.w] = inp[i];
      this.phase += f / sampleRate; if (this.phase >= 1) this.phase -= 1;
      const saw = 2 * this.phase - 1;
      const dly = (D / 2 + (D / 2) * saw * sign) * sampleRate;
      let rp = this.w - dly; while (rp < 0) rp += 16384;
      const i0 = Math.floor(rp), frac = rp - i0;
      const a = this.buf[i0 % 16384], b = this.buf[(i0 + 1) % 16384];
      out[i] = a + (b - a) * frac;
      this.w = (this.w + 1) % 16384;
    }
    return true;
  }
}
registerProcessor('bf-vb-shift', VbShift);
`;

const SO_VB_PRESETS = {
  dry:       { name: 'Dry',       tune: 0,   deess: 0,   comp: 0,   eqLow: 0,  eqMid: 0,  eqHigh: 0, doubler: 0,   reverb: 0,   delay: 0 },
  pop:       { name: 'Pop',       tune: 0.7, deess: 0.5, comp: 0.6, eqLow: -2, eqMid: 1,  eqHigh: 3, doubler: 0.25, reverb: 0.3, delay: 0.15 },
  rap:       { name: 'Rap',       tune: 0.9, deess: 0.4, comp: 0.8, eqLow: 2,  eqMid: 2,  eqHigh: 1, doubler: 0.4,  reverb: 0.12, delay: 0.25 },
  choir:     { name: 'Choir',     tune: 0.5, deess: 0.3, comp: 0.4, eqLow: -1, eqMid: 0,  eqHigh: 2, doubler: 0.7,  reverb: 0.65, delay: 0.1 },
  robot:     { name: 'Robot',     tune: 1,   deess: 0.2, comp: 0.7, eqLow: -4, eqMid: 4,  eqHigh: 2, doubler: 0.5,  reverb: 0.2,  delay: 0.35 },
  telephone: { name: 'Telephone', tune: 0,   deess: 0,   comp: 0.9, eqLow: -12, eqMid: 6, eqHigh: -12, doubler: 0,  reverb: 0,    delay: 0 },
};
const SO_VB_LAYER_KINDS = {
  lead:   'Lead',
  gen:    'Harmony',
  rec:    'Recorded',
  double: 'Double',
  choir:  'Choir',
};
let soVb = {
  layers: [],            // {id,name,kind,steps,detune,delayMs,voices,mute,solo,vol,pan,preset,takes:[],comp:{},collapsed}
  recLayerId: null,      // layer recording targets
  countIn: true, loopRec: true, monitor: false, guide: false, print: false,
  punchOn: false, punchIn: 0, punchOut: 1,
  nudgeMs: 0, latencyMs: 0,
  chain: Object.assign({ preset: 'pop', fun: 'none', funAmt: 0.6 }, SO_VB_PRESETS.pop),
  lyrics: '', lyricTimes: [], lyricTapNext: 0,
  recording: false, keeperOn: false,
};
try {
  const saved = JSON.parse(localStorage.getItem('so-vocal-booth') || 'null');
  if (saved) {
    Object.assign(soVb, saved);
    soVb.recording = false; soVb.keeperOn = false;
    (soVb.layers || []).forEach(l => { l.takes = []; l._render = null; });
  }
} catch (e) {}
if (!soVb.layers.length) {
  soVb.layers = [{ id: 'lead', name: 'Lead', kind: 'lead', steps: 0, detune: 0, delayMs: 0, voices: 6,
    mute: false, solo: false, vol: 0.9, pan: 0, preset: 'pop', takes: [], comp: {}, collapsed: false }];
}
soVb.recLayerId = soVb.recLayerId || 'lead';
let soVbMic = null;        // {stream, src, analyser, chain, monitorGain, timer}
let soVbRec = null;        // recording session
let soVbKeeper = null;     // {src, startTime, buffer}
let soVbMixCache = null;   // {key, buffer}
let soVbRenderSeq = 0;
/* undo/redo: session-only snapshot history. Snapshots hold layer/comp/
   chain/lyric state plus take ids; take PCM stays in the registry (and
   is re-stored to IndexedDB on restore), so undoing a delete brings
   the actual audio back. */
let soVbUndoStack = [], soVbRedoStack = [], soVbPendingSnap = null;
const soVbTakeRegistry = new Map();
function soVbRegisterTake(t) { if (t && t.id) soVbTakeRegistry.set(t.id, t); }
/* big waveform view state */
let soVbWaveSel = { kind: 'keeper' };   // or {kind:'take', layerId, takeId}
let soVbWaveView = { start: 0, dur: 1 }; // fractions of the buffer
let soVbWaveSeek = 0;                    // seconds
let soVbWavePlay = null;                 // {src, startCtx, startOffset, dur}
let soVbWaveCache = null;                // {key, buf, peaks}

function soVbPersist() {
  try {
    const slim = Object.assign({}, soVb, {
      recording: false, keeperOn: false,
      layers: soVb.layers.map(l => Object.assign({}, l, { takes: undefined, _render: undefined })),
    });
    localStorage.setItem('so-vocal-booth', JSON.stringify(slim));
  } catch (e) {}
}
function soVbLoopDur() { return patternLengthBars * 4 * 60 / bpm; }
function soVbBarDur() { return 4 * 60 / bpm; }
function soVbLayer(id) { return soVb.layers.find(l => l.id === id); }
function soVbLead() { return soVb.layers.find(l => l.kind === 'lead') || soVb.layers[0]; }
function soVbInvalidate() { soVbMixCache = null; soVbWaveCache = null; soVb.layers.forEach(l => { if (l.kind !== 'rec' && l.kind !== 'lead') l._render = null; }); }

/* ---------- undo / redo ---------- */
function soVbSnapshot() {
  return JSON.parse(JSON.stringify({
    layers: soVb.layers.map(l => Object.assign({}, l,
      { takes: undefined, _render: undefined, takeIds: l.takes.map(t => t.id) })),
    chain: soVb.chain, lyrics: soVb.lyrics, lyricTimes: soVb.lyricTimes,
    lyricTapNext: soVb.lyricTapNext, recLayerId: soVb.recLayerId, print: soVb.print,
    waveSel: soVbWaveSel,
  }));
}
function soVbPushHistory(label) {
  const snap = soVbSnapshot();
  const top = soVbUndoStack[soVbUndoStack.length - 1];
  /* dedupe: pending-capture + explicit handler push of the same state */
  if (!top || JSON.stringify(top.snap) !== JSON.stringify(snap)) {
    soVbUndoStack.push({ label, snap });
    if (soVbUndoStack.length > 50) soVbUndoStack.shift();
  }
  soVbRedoStack = [];
  soVbHistoryUi();
}
function soVbHistoryUi() {
  const u = $('#soVbUndo'), r = $('#soVbRedo');
  if (u) { u.disabled = !soVbUndoStack.length; u.classList.toggle('opacity-40', !soVbUndoStack.length); }
  if (r) { r.disabled = !soVbRedoStack.length; r.classList.toggle('opacity-40', !soVbRedoStack.length); }
}
function soVbApplySnapshot(snap) {
  const beforeIds = new Set();
  soVb.layers.forEach(l => l.takes.forEach(t => beforeIds.add(t.id)));
  soVb.layers = snap.layers.map(l => {
    const takeIds = l.takeIds || [];
    const rest = Object.assign({}, l); delete rest.takeIds;
    rest.takes = takeIds.map(id => soVbTakeRegistry.get(id)).filter(Boolean);
    rest._render = null;
    return rest;
  });
  soVb.chain = Object.assign({}, snap.chain);
  soVb.lyrics = snap.lyrics; soVb.lyricTimes = snap.lyricTimes || [];
  soVb.lyricTapNext = snap.lyricTapNext || 0;
  soVb.recLayerId = snap.recLayerId; soVb.print = !!snap.print;
  soVbWaveSel = snap.waveSel || { kind: 'keeper' };
  /* reconcile IndexedDB with the restored take set */
  const afterIds = new Set();
  soVb.layers.forEach(l => l.takes.forEach(t => {
    afterIds.add(t.id);
    if (!beforeIds.has(t.id) && t.buffer) soVbStoreTake(t, l.id);
  }));
  beforeIds.forEach(id => { if (!afterIds.has(id)) soVbDeleteStoredTake(id); });
  soVbInvalidate(); soVbPersist();
  soVbSyncChainUi();
  const ta = $('#soVbLyrics'); if (ta) ta.value = soVb.lyrics || '';
  const pr = $('#soVbPrint'); if (pr) soVbPaintToggle(pr, soVb.print);
  soVbRenderLayers(); soVbRenderLyrics(); soVbWaveRefresh();
  soVbHistoryUi();
}
function soVbUndo() {
  const e = soVbUndoStack.pop();
  if (!e) return;
  soVbRedoStack.push({ label: e.label, snap: soVbSnapshot() });
  soVbApplySnapshot(e.snap);
  soVbState('Undid ' + e.label.toLowerCase());
}
function soVbRedo() {
  const e = soVbRedoStack.pop();
  if (!e) return;
  soVbUndoStack.push({ label: e.label, snap: soVbSnapshot() });
  soVbApplySnapshot(e.snap);
  soVbState('Redid ' + e.label.toLowerCase());
}
function soVbSyncChainUi() {
  const c = soVb.chain;
  const set = (sel, v) => { const el = $(sel); if (el) el.value = v; };
  set('#soVbPreset', c.preset); set('#soVbFun', c.fun);
  set('#soVbTune', Math.round(c.tune * 100)); set('#soVbDeess', Math.round(c.deess * 100));
  set('#soVbComp', Math.round(c.comp * 100)); set('#soVbEqLow', c.eqLow);
  set('#soVbEqMid', c.eqMid); set('#soVbEqHigh', c.eqHigh);
  set('#soVbDoubler', Math.round(c.doubler * 100)); set('#soVbReverb', Math.round(c.reverb * 100));
  set('#soVbDelay', Math.round(c.delay * 100)); set('#soVbFunAmt', Math.round(c.funAmt * 100));
}

/* ---------- IndexedDB take storage ---------- */
let soVbDb = null;
function soVbOpenDb() {
  if (soVbDb) return Promise.resolve(soVbDb);
  return new Promise((res, rej) => {
    const rq = indexedDB.open('so-vocal-booth', 1);
    rq.onupgradeneeded = () => { rq.result.createObjectStore('takes', { keyPath: 'id' }); };
    rq.onsuccess = () => { soVbDb = rq.result; res(soVbDb); };
    rq.onerror = () => rej(rq.error);
  });
}
async function soVbStoreTake(take, layerId) {
  try {
    const db = await soVbOpenDb();
    const ch = [];
    for (let c = 0; c < take.buffer.numberOfChannels; c++) ch.push(take.buffer.getChannelData(c).slice(0));
    await new Promise((res, rej) => {
      const tx = db.transaction('takes', 'readwrite');
      tx.objectStore('takes').put({ id: take.id, layerId, name: take.name, bpm: take.bpm, bars: take.bars,
        sr: take.buffer.sampleRate, channels: ch, created: take.created });
      tx.oncomplete = res; tx.onerror = () => rej(tx.error);
    });
  } catch (e) {}
}
async function soVbDeleteStoredTake(id) {
  try {
    const db = await soVbOpenDb();
    await new Promise(res => {
      const tx = db.transaction('takes', 'readwrite');
      tx.objectStore('takes').delete(id);
      tx.oncomplete = res; tx.onerror = res;
    });
  } catch (e) {}
}
async function soVbLoadTakes() {
  try {
    const db = await soVbOpenDb();
    const rows = await new Promise((res, rej) => {
      const rq = db.transaction('takes').objectStore('takes').getAll();
      rq.onsuccess = () => res(rq.result || []); rq.onerror = () => rej(rq.error);
    });
    rows.sort((a, b) => a.created - b.created);
    for (const row of rows) {
      const layer = soVbLayer(row.layerId) || soVbLead();
      if (!layer || layer.takes.some(t => t.id === row.id)) continue;
      const take = { id: row.id, name: row.name, bpm: row.bpm, bars: row.bars, created: row.created,
        raw: { sr: row.sr, channels: row.channels }, buffer: null };
      layer.takes.push(take);
      soVbRegisterTake(take);
    }
    soVbMaterialize();
    soVbRenderLayers();
  } catch (e) {}
}
function soVbMaterialize() {
  if (!audioCtx) return;
  soVb.layers.forEach(l => l.takes.forEach(t => {
    if (!t.buffer && t.raw) {
      const len = t.raw.channels[0].length;
      t.buffer = audioCtx.createBuffer(t.raw.channels.length, len, t.raw.sr);
      t.raw.channels.forEach((d, c) => t.buffer.copyToChannel(d, c));
      t.raw = null;
    }
  }));
}

/* ---------- DSP helpers ---------- */
/* Granular pitch shift (overlap-add). Warbly on big shifts — honest
   quality limit, fine for harmonies/doubles/fun voices. */
function soVbPitchShiftData(data, sr, ratioFn) {
  const N = data.length, out = new Float32Array(N), norm = new Float32Array(N);
  const G = 1024, hop = 256;
  const win = new Float32Array(G);
  for (let i = 0; i < G; i++) win[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (G - 1));
  let read = 0;
  for (let write = 0; write < N; write += hop) {
    const ratio = typeof ratioFn === 'function' ? ratioFn(write / sr) : ratioFn;
    const r0 = Math.floor(read);
    for (let i = 0; i < G; i++) {
      const wi = write + i;
      if (wi >= N) break;
      const ri = r0 + i;
      const s = (ri >= 0 && ri < N) ? data[ri] : 0;
      out[wi] += s * win[i];
      norm[wi] += win[i];
    }
    read += hop * ratio;
    if (read > N + G) read = N + G;
  }
  for (let i = 0; i < N; i++) if (norm[i] > 0.001) out[i] /= Math.max(norm[i], 0.6);
  return out;
}
function soVbShiftBuffer(buf, ratioFn, ctx) {
  const out = ctx.createBuffer(buf.numberOfChannels, buf.length, buf.sampleRate);
  for (let c = 0; c < buf.numberOfChannels; c++) {
    out.copyToChannel(soVbPitchShiftData(buf.getChannelData(c), buf.sampleRate, ratioFn), c);
  }
  return out;
}
/* Diatonic harmony: per-window pitch detect, target = scale steps away. */
function soVbHarmonyBuffer(buf, steps, ctx) {
  const sr = buf.sampleRate, data = buf.getChannelData(0);
  const winSec = 0.09, ratios = [];
  const scale = soScaleIntervals();
  const degreeOf = midi => {
    // position in scale (can exceed one octave), nearest scale tone
    const near = soNearestScaleMidi(Math.round(midi));
    let best = 0, bd = 1e9;
    for (let oct = -3; oct <= 3; oct++) for (let i = 0; i < scale.length; i++) {
      const cand = 60 + soKeyRoot + scale[i] + oct * 12;
      if (Math.abs(cand - near) < bd) { bd = Math.abs(cand - near); best = oct * scale.length + i; }
    }
    return best;
  };
  const midiOfDegree = deg => {
    const oct = Math.floor(deg / scale.length), i = ((deg % scale.length) + scale.length) % scale.length;
    return 60 + soKeyRoot + scale[i] + oct * 12;
  };
  let lastRatio = Math.pow(2, (steps >= 0 ? 4 : -3) / 12);
  const nWin = Math.ceil(buf.duration / winSec);
  for (let w = 0; w < nWin; w++) {
    const start = Math.floor(w * winSec * sr), len = Math.min(2048, data.length - start);
    if (len < 512) { ratios.push(lastRatio); continue; }
    const f = soDetectPitchFast(data.subarray(start, start + len), sr);
    if (f) {
      const midi = 69 + 12 * Math.log2(f / 440);
      const target = midiOfDegree(degreeOf(midi) + steps);
      lastRatio = Math.pow(2, (target - midi) / 12);
    }
    ratios.push(lastRatio);
  }
  return soVbShiftBuffer(buf, t => ratios[Math.min(ratios.length - 1, Math.floor(t / winSec))] || 1, ctx);
}
function soVbDelayDetuneBuffer(buf, delayMs, cents, ctx) {
  const shifted = cents ? soVbShiftBuffer(buf, Math.pow(2, cents / 1200), ctx) : buf;
  const out = ctx.createBuffer(shifted.numberOfChannels, shifted.length, shifted.sampleRate);
  const off = Math.round(delayMs / 1000 * shifted.sampleRate);
  for (let c = 0; c < shifted.numberOfChannels; c++) {
    const src = shifted.getChannelData(c), dst = out.getChannelData(c);
    for (let i = 0; i < dst.length; i++) {
      const ri = i - off;
      dst[i] = (ri >= 0 && ri < src.length) ? src[ri] : 0;
    }
  }
  return out;
}
function soVbChoirBuffer(buf, voices, ctx) {
  const sr = buf.sampleRate, nCh = 2;
  const out = ctx.createBuffer(nCh, buf.length, sr);
  const L = out.getChannelData(0), R = out.getChannelData(1);
  const n = Math.max(2, Math.min(12, voices || 6));
  for (let v = 0; v < n; v++) {
    const cents = (v - (n - 1) / 2) * 7;                 // ±~18 cents spread
    const delayMs = ((v * 37) % 29) - 14;                // ±14 ms timing spread
    const pan = n === 1 ? 0 : (v / (n - 1)) * 2 - 1;    // wide
    const copy = soVbDelayDetuneBuffer(buf, delayMs, cents, ctx);
    const d = copy.getChannelData(0);
    const gl = Math.cos((pan + 1) * Math.PI / 4) / Math.sqrt(n);
    const gr = Math.sin((pan + 1) * Math.PI / 4) / Math.sqrt(n);
    for (let i = 0; i < buf.length; i++) { L[i] += d[i] * gl * 1.6; R[i] += d[i] * gr * 1.6; }
  }
  return out;
}
function soVbWavBlob(buf) {
  const nCh = Math.min(2, buf.numberOfChannels), sr = buf.sampleRate, len = buf.length;
  const bytes = 44 + len * nCh * 2;
  const ab = new ArrayBuffer(bytes), v = new DataView(ab);
  const wstr = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  wstr(0, 'RIFF'); v.setUint32(4, bytes - 8, true); wstr(8, 'WAVEfmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, nCh, true);
  v.setUint32(24, sr, true); v.setUint32(28, sr * nCh * 2, true);
  v.setUint16(32, nCh * 2, true); v.setUint16(34, 16, true);
  wstr(36, 'data'); v.setUint32(40, len * nCh * 2, true);
  const chans = [];
  for (let c = 0; c < nCh; c++) chans.push(buf.getChannelData(c));
  let o = 44;
  for (let i = 0; i < len; i++) for (let c = 0; c < nCh; c++) {
    const s = soClamp(chans[c][i], -1, 1);
    v.setInt16(o, s < 0 ? s * 0x8000 : s * 0x7fff, true); o += 2;
  }
  return new Blob([ab], { type: 'audio/wav' });
}
function soVbPeaks(buf, n) {
  const d = buf.getChannelData(0), peaks = new Float32Array(n);
  const per = Math.max(1, Math.floor(d.length / n));
  for (let i = 0; i < n; i++) {
    let m = 0;
    for (let j = 0; j < per; j += Math.max(1, per >> 4)) m = Math.max(m, Math.abs(d[i * per + j] || 0));
    peaks[i] = m;
  }
  return peaks;
}

/* ---------- vocal chain (live + offline) ---------- */
function soVbChainCfg(presetId) {
  const base = SO_VB_PRESETS[presetId] || SO_VB_PRESETS.pop;
  if (presetId === soVb.chain.preset) return Object.assign({}, soVb.chain);
  return Object.assign({ preset: presetId, fun: 'none', funAmt: 0.6 }, base);
}
/* Build chain in any context. tuneCurve: [{t,cents}] for offline print;
   live steering sets .centsParam from the pitch loop. Returns
   {input, output, centsParam, dispose}. */
function soVbBuildChain(ctx, cfg, tuneCurve) {
  const input = ctx.createGain(), output = ctx.createGain();
  const disposers = [];
  let head = input;
  const link = node => { head.connect(node); head = node; return node; };
  /* fun voice insert (before tune so chipmunk etc. still tune) */
  if (cfg.fun && cfg.fun !== 'none') {
    const amt = cfg.funAmt ?? 0.6;
    if (cfg.fun === 'megaphone') {
      const bp = ctx.createBiquadFilter(); bp.type = 'bandpass';
      bp.frequency.value = 1400; bp.Q.value = 0.7;
      const shaper = ctx.createWaveShaper(); shaper.curve = soDriveCurve(2 + amt * 6);
      const g = ctx.createGain(); g.gain.value = 1.4;
      link(bp); link(shaper); link(g);
    } else if (cfg.fun === 'formant') {
      const peaks = [730, 1090, 2440].map((f, i) => {
        const p = ctx.createBiquadFilter(); p.type = 'peaking';
        p.frequency.value = f * (0.6 + amt * 1.1); p.Q.value = 4; p.gain.value = 8 - i * 2;
        return p;
      });
      peaks.forEach(p => link(p));
      try {
        const sh = new AudioWorkletNode(ctx, 'bf-vb-shift');
        sh.parameters.get('cents').value = (amt - 0.5) * 600;
        link(sh);
      } catch (e) {}
    } else if (cfg.fun === 'chipmunk' || cfg.fun === 'monster') {
      try {
        const sh = new AudioWorkletNode(ctx, 'bf-vb-shift');
        sh.parameters.get('cents').value = (cfg.fun === 'chipmunk' ? 1 : -1) * (400 + amt * 1000);
        link(sh);
      } catch (e) {}
    } else if (cfg.fun === 'vocoder') {
      /* 8-band vocoder: voice band energies (rectify + lowpass followers)
         gate a saw carrier chord's matching bands. Graph-only, so it
         works live and in offline print renders. */
      const voiceIn = head;
      const carrier = ctx.createGain(); carrier.gain.value = 0.5;
      const rootMidi = 48 + soKeyRoot;
      [0, 7, 12].forEach(iv => {
        const o = ctx.createOscillator(); o.type = 'sawtooth';
        o.frequency.value = 440 * Math.pow(2, (rootMidi + iv - 69) / 12);
        o.connect(carrier); o.start();
        disposers.push(() => { try { o.stop(); } catch (e) {} });
      });
      const sum = ctx.createGain(); sum.gain.value = 1.6;
      const bands = [200, 400, 700, 1100, 1600, 2300, 3300, 4800];
      bands.forEach(f => {
        const vbp = ctx.createBiquadFilter(); vbp.type = 'bandpass'; vbp.frequency.value = f; vbp.Q.value = 2.2;
        const rect = ctx.createWaveShaper();
        const curve = new Float32Array(256);
        for (let i = 0; i < 256; i++) curve[i] = Math.abs(i / 128 - 1) * 3;
        rect.curve = curve;
        const lp = ctx.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = 28;
        const cbp = ctx.createBiquadFilter(); cbp.type = 'bandpass'; cbp.frequency.value = f; cbp.Q.value = 2.2;
        const g = ctx.createGain(); g.gain.value = 0;
        voiceIn.connect(vbp); vbp.connect(rect); rect.connect(lp); lp.connect(g.gain);
        carrier.connect(cbp); cbp.connect(g); g.connect(sum);
      });
      head = sum;
    }
  }
  /* auto tune */
  let centsParam = null;
  if (cfg.tune > 0.01) {
    try {
      const node = new AudioWorkletNode(ctx, 'bf-autotune');
      node.parameters.get('amount').value = cfg.tune;
      centsParam = node.parameters.get('cents');
      if (tuneCurve && tuneCurve.length) {
        centsParam.setValueAtTime(tuneCurve[0].cents, 0);
        tuneCurve.forEach(p => centsParam.linearRampToValueAtTime(p.cents, Math.max(0.001, p.t)));
      }
      link(node);
    } catch (e) { centsParam = null; }
  }
  /* de-esser (static presence cut scaled by amount) */
  if (cfg.deess > 0.01) {
    const p = ctx.createBiquadFilter(); p.type = 'peaking';
    p.frequency.value = 6500; p.Q.value = 1.1; p.gain.value = -cfg.deess * 11;
    link(p);
  }
  /* compressor */
  if (cfg.comp > 0.01) {
    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -10 - cfg.comp * 22;
    comp.ratio.value = 2 + cfg.comp * 8;
    comp.attack.value = 0.004; comp.release.value = 0.18; comp.knee.value = 18;
    const makeup = ctx.createGain(); makeup.gain.value = 1 + cfg.comp * 0.5;
    link(comp); link(makeup);
  }
  /* EQ */
  const eqLow = ctx.createBiquadFilter(); eqLow.type = 'lowshelf'; eqLow.frequency.value = 160; eqLow.gain.value = cfg.eqLow || 0;
  const eqMid = ctx.createBiquadFilter(); eqMid.type = 'peaking'; eqMid.frequency.value = 1100; eqMid.Q.value = 0.8; eqMid.gain.value = cfg.eqMid || 0;
  const eqHigh = ctx.createBiquadFilter(); eqHigh.type = 'highshelf'; eqHigh.frequency.value = 5200; eqHigh.gain.value = cfg.eqHigh || 0;
  link(eqLow); link(eqMid); link(eqHigh);
  head.connect(output);
  /* doubler: short detuned-ish delay mixed wide */
  if (cfg.doubler > 0.01) {
    const dly = ctx.createDelay(0.08); dly.delayTime.value = 0.017;
    const lfo = ctx.createOscillator(); lfo.frequency.value = 0.7;
    const lfoG = ctx.createGain(); lfoG.gain.value = 0.0012;
    lfo.connect(lfoG); lfoG.connect(dly.delayTime); lfo.start();
    disposers.push(() => { try { lfo.stop(); } catch (e) {} });
    const dg = ctx.createGain(); dg.gain.value = cfg.doubler * 0.55;
    const pan = ctx.createStereoPanner ? ctx.createStereoPanner() : null;
    head.connect(dly); dly.connect(dg);
    if (pan) { pan.pan.value = 0.55; dg.connect(pan); pan.connect(output); } else dg.connect(output);
  }
  /* sends */
  if (cfg.reverb > 0.01) {
    const conv = ctx.createConvolver(); conv.buffer = soImpulse(ctx, 1.9, 2.4);
    const g = ctx.createGain(); g.gain.value = cfg.reverb * 0.7;
    head.connect(conv); conv.connect(g); g.connect(output);
  }
  if (cfg.delay > 0.01) {
    const dly = ctx.createDelay(2); dly.delayTime.value = 60 / bpm * 0.75;
    const fb = ctx.createGain(); fb.gain.value = 0.32;
    const g = ctx.createGain(); g.gain.value = cfg.delay * 0.5;
    head.connect(dly); dly.connect(fb); fb.connect(dly); dly.connect(g); g.connect(output);
  }
  return { input, output, centsParam, dispose: () => disposers.forEach(fn => fn()) };
}
function soVbTuneCurve(buf) {
  const sr = buf.sampleRate, data = buf.getChannelData(0), curve = [];
  const step = 0.05;
  for (let t = 0; t < buf.duration; t += step) {
    const start = Math.floor(t * sr), len = Math.min(2048, data.length - start);
    let cents = curve.length ? curve[curve.length - 1].cents : 0;
    if (len >= 512) {
      const f = soDetectPitchFast(data.subarray(start, start + len), sr);
      if (f) cents = soTuneCorrectionCents(f);
    }
    curve.push({ t, cents });
  }
  return curve;
}

/* ---------- comp + layer rendering ---------- */
function soVbCompBuffer(layer, ctx) {
  const bars = patternLengthBars, barDur = soVbBarDur(), sr = ctx.sampleRate;
  const len = Math.round(bars * barDur * sr);
  const out = ctx.createBuffer(1, len, sr);
  const dst = out.getChannelData(0);
  const fade = Math.round(0.006 * sr);
  for (let bar = 0; bar < bars; bar++) {
    const takeId = layer.comp[bar];
    const take = layer.takes.find(t => t.id === takeId && t.buffer);
    if (!take) continue;
    const src = take.buffer.getChannelData(0);
    const start = Math.round(bar * barDur * sr), barLen = Math.round(barDur * sr);
    for (let i = 0; i < barLen && start + i < len; i++) {
      const ri = start + i;
      let s = ri < src.length ? src[ri] : 0;
      if (i < fade && bar > 0) s *= i / fade;
      if (i > barLen - fade && bar < bars - 1) s *= (barLen - i) / fade;
      dst[start + i] += s;
    }
  }
  return out;
}
function soVbLayerBuffer(layer, ctx) {
  ctx = ctx || audioCtx;
  if (!ctx) return null;
  soVbMaterialize();
  if (layer.kind === 'lead' || layer.kind === 'rec') {
    if (!layer.takes.some(t => t.buffer)) return null;
    return soVbCompBuffer(layer, ctx);
  }
  if (layer._render && layer._renderSr === ctx.sampleRate) return layer._render;
  const leadBuf = soVbLayerBuffer(soVbLead(), ctx);
  if (!leadBuf) return null;
  let buf = null;
  if (layer.kind === 'gen') buf = soVbHarmonyBuffer(leadBuf, layer.steps || 2, ctx);
  else if (layer.kind === 'double') buf = soVbDelayDetuneBuffer(leadBuf, layer.delayMs || 18, layer.detune || 6, ctx);
  else if (layer.kind === 'choir') buf = soVbChoirBuffer(leadBuf, layer.voices || 6, ctx);
  layer._render = buf; layer._renderSr = ctx.sampleRate;
  return buf;
}
function soVbAudibleLayers() {
  const anySolo = soVb.layers.some(l => l.solo);
  return soVb.layers.filter(l => !l.mute && (!anySolo || l.solo));
}
/* Render the full vocal mix. print=true bakes each layer's chain preset;
   print=false is dry layers at vol/pan (live chain applies on playback). */
async function soVbRenderMix(print) {
  await initAudio();
  const sr = audioCtx.sampleRate, dur = soVbLoopDur();
  const tail = print ? 1.2 : 0;
  const ctx = new OfflineAudioContext(2, Math.ceil((dur + tail) * sr), sr);
  try { await ctx.audioWorklet.addModule(URL.createObjectURL(new Blob([workletSources['bf-autotune']], { type: 'application/javascript' }))); } catch (e) {}
  try { await ctx.audioWorklet.addModule(URL.createObjectURL(new Blob([workletSources['bf-vb-shift']], { type: 'application/javascript' }))); } catch (e) {}
  let any = false;
  for (const layer of soVbAudibleLayers()) {
    const buf = soVbLayerBuffer(layer, audioCtx);
    if (!buf) continue;
    any = true;
    const src = ctx.createBufferSource(); src.buffer = buf;
    const g = ctx.createGain(); g.gain.value = layer.vol;
    const pan = ctx.createStereoPanner(); pan.pan.value = layer.pan;
    if (print) {
      const cfg = layer.kind === 'lead' ? Object.assign({}, soVb.chain) : soVbChainCfg(layer.preset);
      const curve = cfg.tune > 0.01 ? soVbTuneCurve(buf) : null;
      const chain = soVbBuildChain(ctx, cfg, curve);
      src.connect(chain.input); chain.output.connect(g);
    } else {
      src.connect(g);
    }
    g.connect(pan); pan.connect(ctx.destination);
    src.start(0);
  }
  if (!any) return null;
  return ctx.startRendering();
}
async function soVbRenderLayerPrint(layer) {
  await initAudio();
  const buf = soVbLayerBuffer(layer, audioCtx);
  if (!buf) return null;
  const sr = audioCtx.sampleRate;
  const ctx = new OfflineAudioContext(2, Math.ceil((buf.duration + 1.2) * sr), sr);
  try { await ctx.audioWorklet.addModule(URL.createObjectURL(new Blob([workletSources['bf-autotune']], { type: 'application/javascript' }))); } catch (e) {}
  try { await ctx.audioWorklet.addModule(URL.createObjectURL(new Blob([workletSources['bf-vb-shift']], { type: 'application/javascript' }))); } catch (e) {}
  const src = ctx.createBufferSource(); src.buffer = buf;
  const cfg = layer.kind === 'lead' ? Object.assign({}, soVb.chain) : soVbChainCfg(layer.preset);
  const chain = soVbBuildChain(ctx, cfg, cfg.tune > 0.01 ? soVbTuneCurve(buf) : null);
  const g = ctx.createGain(); g.gain.value = layer.vol;
  const pan = ctx.createStereoPanner(); pan.pan.value = layer.pan;
  src.connect(chain.input); chain.output.connect(g); g.connect(pan); pan.connect(ctx.destination);
  src.start(0);
  return ctx.startRendering();
}

/* ---------- mic + monitor ---------- */
async function soVbMicStart() {
  if (soVbMic) return true;
  await initAudio();
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } });
  } catch (e) {
    soVbState('Mic unavailable.');
    return false;
  }
  const src = audioCtx.createMediaStreamSource(stream);
  const analyser = audioCtx.createAnalyser(); analyser.fftSize = 2048;
  src.connect(analyser);
  const chain = soVbBuildChain(audioCtx, Object.assign({}, soVb.chain));
  const monitorGain = audioCtx.createGain(); monitorGain.gain.value = soVb.monitor ? 0.9 : 0;
  src.connect(chain.input);
  chain.output.connect(monitorGain); monitorGain.connect(masterGain);
  const buf = new Float32Array(2048);
  const timer = setInterval(() => {
    analyser.getFloatTimeDomainData(buf);
    const f = soDetectPitch(buf, audioCtx.sampleRate);
    soVbPitchUi(f);
    if (chain.centsParam) {
      const cents = f ? soTuneCorrectionCents(f) : 0;
      chain.centsParam.setTargetAtTime(cents, audioCtx.currentTime, 0.03);
    }
    if (soVbMic) { soVbMic.lastFreq = f || 0; }
  }, 60);
  soVbMic = { stream, src, analyser, chain, monitorGain, timer, lastFreq: 0 };
  soVb.latencyMs = Math.round(((audioCtx.outputLatency || 0) + (audioCtx.baseLatency || 0)) * 1000);
  soVbLatencyUi();
  return true;
}
function soVbMicStop() {
  if (!soVbMic) return;
  clearInterval(soVbMic.timer);
  soVbMic.stream.getTracks().forEach(t => t.stop());
  try { soVbMic.src.disconnect(); soVbMic.chain.output.disconnect(); } catch (e) {}
  soVbMic.chain.dispose();
  soVbMic = null;
  soVbPitchUi(null);
}
function soVbRebuildMonitorChain() {
  if (!soVbMic) return;
  const old = soVbMic.chain;
  try { soVbMic.src.disconnect(old.input); old.output.disconnect(); } catch (e) {}
  old.dispose();
  const chain = soVbBuildChain(audioCtx, Object.assign({}, soVb.chain));
  soVbMic.src.connect(chain.input);
  chain.output.connect(soVbMic.monitorGain);
  soVbMic.chain = chain;
}
function soVbState(msg) { const el = $('#soVbState'); if (el) el.textContent = msg || ''; }
function soVbLatencyUi() {
  const el = $('#soVbLatency');
  if (el) el.textContent = 'Latency ~' + soVb.latencyMs + ' ms';
}
function soVbPitchUi(freq) {
  const noteEl = $('#soVbPitchNote'), barEl = $('#soVbPitchBar');
  if (!noteEl) return;
  if (!freq) { noteEl.textContent = '–'; if (barEl) barEl.style.left = '50%'; return; }
  const midi = 69 + 12 * Math.log2(freq / 440);
  const near = Math.round(midi), cents = Math.round((midi - near) * 100);
  const inKey = soScalePcs().includes(((near % 12) + 12) % 12);
  noteEl.textContent = soPlayNoteName(near) + ' ' + (cents >= 0 ? '+' : '') + cents + '¢' + (inKey ? '' : ' · out');
  noteEl.className = 'text-sm mono ' + (inKey ? 'text-emerald-300' : 'text-amber-300');
  if (barEl) barEl.style.left = soClamp(50 + cents / 2, 2, 98) + '%';
}

/* ---------- recording: count-in, loop passes, punch, latency ---------- */
function soVbNextLoopStart() {
  const totalSteps = patternLengthBars * 16;
  const stepDur = 60 / bpm / 4;
  if (!isPlaying) return audioCtx.currentTime + 0.08;
  const remaining = (totalSteps - currentStep) % totalSteps;
  let t = nextNoteTime + remaining * stepDur;
  if (t < audioCtx.currentTime + 0.03) t += totalSteps * stepDur;
  return t;
}
function soVbClicks(startTime, beats) {
  const beatDur = 60 / bpm;
  for (let i = 0; i < beats; i++) {
    const o = audioCtx.createOscillator(), g = audioCtx.createGain();
    o.frequency.value = i === 0 ? 1560 : 1040;
    const t = startTime + i * beatDur;
    g.gain.setValueAtTime(0.22, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + 0.07);
    o.connect(g); g.connect(masterGain);
    o.start(t); o.stop(t + 0.09);
  }
}
function soVbGuideSchedule(startTime) {
  if (!soVb.guide) return;
  const stepDur = 60 / bpm / 4;
  pianoPattern.filter(p => p.track === currentPianoTrack).forEach(p => {
    const o = audioCtx.createOscillator(), g = audioCtx.createGain();
    o.type = 'sine';
    o.frequency.value = 440 * Math.pow(2, (60 + p.note + 12 - 69) / 12);
    const t = startTime + p.step * stepDur;
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.12, t + 0.02);
    g.gain.exponentialRampToValueAtTime(0.001, t + Math.max(0.12, (p.len || 1) * stepDur));
    o.connect(g); g.connect(masterGain);
    o.start(t); o.stop(t + Math.max(0.15, (p.len || 1) * stepDur) + 0.05);
  });
}
/* Slice one loop pass out of the raw capture. shiftSamples moves the
   window later in the raw stream, pulling sung onsets earlier onto the
   grid by the measured latency (+ manual nudge). */
function soVbSlicePass(raw, pass, loopSamples, shiftSamples) {
  const out = new Float32Array(loopSamples);
  const start = pass * loopSamples + shiftSamples;
  for (let i = 0; i < loopSamples; i++) {
    const ri = start + i;
    out[i] = (ri >= 0 && ri < raw.length) ? raw[ri] : 0;
  }
  return out;
}
async function soVbRecordToggle() {
  if (soVbRec) { soVbRecordStop(); return; }
  if (!await soVbMicStart()) return;
  if (!isPlaying) { const pb = $('#playBtn'); if (pb) pb.click(); }
  let captureNode;
  try {
    captureNode = new AudioWorkletNode(audioCtx, 'bf-vb-capture');
  } catch (e) { soVbState('Recording unavailable in this browser.'); return; }
  const chunks = [];
  let total = 0;
  captureNode.port.onmessage = e => { chunks.push(e.data); total += e.data.length; };
  soVbMic.src.connect(captureNode);
  const loopDur = soVbLoopDur(), barDur = soVbBarDur();
  let recStart = soVbNextLoopStart();
  if (soVb.countIn) {
    soVbClicks(recStart, 4);
    recStart += barDur;
    /* count-in bar may cross a loop boundary; capture still starts on
       the next loop start after the count-in bar */
    const totalSteps = patternLengthBars * 16, stepDur = 60 / bpm / 4;
    while (recStart < soVbNextLoopStart() - 0.001) recStart += totalSteps * stepDur;
    recStart = Math.max(recStart, soVbNextLoopStart());
  }
  soVbGuideSchedule(recStart);
  const layer = soVbLayer(soVb.recLayerId) || soVbLead();
  soVbRec = { captureNode, chunks, total: () => total, recStart, loopDur, pass: 0, layerId: layer.id,
    bpm, bars: patternLengthBars, startedAt: audioCtx.currentTime };
  soVb.recording = true;
  soVbState(soVb.countIn ? 'Count-in…' : 'Recording…');
  soVbRecordUi();
  soVbRec.timer = setInterval(() => soVbRecTick(), 60);
}
function soVbRecTick() {
  if (!soVbRec) return;
  const now = audioCtx.currentTime;
  const { recStart, loopDur } = soVbRec;
  if (now < recStart) { soVbState('Count-in…'); return; }
  const passFloat = (now - recStart) / loopDur;
  const pass = Math.floor(passFloat);
  soVbState('Recording ' + (soVbLayer(soVbRec.layerId) || {}).name + ' · take ' + (pass + 1) +
    ' · bar ' + (Math.floor((passFloat % 1) * soVbRec.bars) + 1) + '/' + soVbRec.bars);
  while (soVbRec.pass < pass) {
    soVbFinishPass(soVbRec.pass);
    soVbRec.pass++;
    if (!soVb.loopRec) { soVbRecordStop(); return; }
    soVbGuideSchedule(recStart + soVbRec.pass * loopDur);
  }
}
function soVbRawCapture() {
  const total = soVbRec.total();
  const raw = new Float32Array(total);
  let o = 0;
  soVbRec.chunks.forEach(c => { raw.set(c.subarray(0, Math.min(c.length, total - o)), o); o += c.length; });
  return raw;
}
function soVbFinishPass(pass) {
  const sr = audioCtx.sampleRate;
  const loopSamples = Math.round(soVbRec.loopDur * sr);
  /* samples captured before recStart (count-in / arming) are skipped */
  const preSamples = Math.round(Math.max(0, soVbRec.recStart - soVbRec.startedAt) * sr);
  const shift = Math.round((soVb.latencyMs + soVb.nudgeMs) / 1000 * sr);
  const raw = soVbRawCapture();
  const data = soVbSlicePass(raw.subarray(Math.min(preSamples, raw.length)), pass, loopSamples, shift);
  if (soVb.punchOn) {
    const barSamples = Math.round(soVbBarDur() * sr);
    const inS = soClamp(soVb.punchIn, 0, soVbRec.bars) * barSamples;
    const outS = soClamp(Math.max(soVb.punchOut, soVb.punchIn + 1), 1, soVbRec.bars) * barSamples;
    for (let i = 0; i < data.length; i++) if (i < inS || i >= outS) data[i] = 0;
  }
  const buffer = audioCtx.createBuffer(1, loopSamples, sr);
  buffer.copyToChannel(data, 0);
  const layer = soVbLayer(soVbRec.layerId) || soVbLead();
  const n = layer.takes.length + 1;
  const take = { id: 'vb' + soUid(), name: 'Take ' + n, buffer, bpm: soVbRec.bpm,
    bars: soVbRec.bars, created: Date.now() };
  soVbPushHistory('Record take');
  layer.takes.push(take);
  soVbRegisterTake(take);
  soVbWaveSel = { kind: 'take', layerId: layer.id, takeId: take.id };
  soVbWaveView = { start: 0, dur: 1 }; soVbWaveSeek = 0;
  /* first take auto-comps every bar; later takes leave comp alone */
  if (layer.takes.length === 1) {
    for (let bar = 0; bar < patternLengthBars; bar++) layer.comp[bar] = take.id;
  }
  soVbStoreTake(take, layer.id);
  soVbInvalidate(); soVbPersist(); soVbRenderLayers();
  toast(layer.name + ' take ' + n + ' saved');
}
function soVbRecordStop() {
  if (!soVbRec) return;
  clearInterval(soVbRec.timer);
  try { soVbMic.src.disconnect(soVbRec.captureNode); } catch (e) {}
  soVbRec = null;
  soVb.recording = false;
  soVbState('');
  soVbRecordUi();
}
function soVbRecordUi() {
  const btn = $('#soVbRecBtn');
  if (!btn) return;
  btn.innerHTML = soVb.recording
    ? '<span class="w-2.5 h-2.5 rounded-sm bg-white"></span> Stop'
    : '<span class="w-2.5 h-2.5 rounded-full bg-red-500"></span> Record';
  btn.classList.toggle('bg-red-600', soVb.recording);
  btn.classList.toggle('text-white', soVb.recording);
}

/* ---------- keeper playback synced to transport ---------- */
async function soVbKeeperToggle() {
  if (soVbKeeper) { soVbKeeperStop(); return; }
  await initAudio();
  const buf = await soVbRenderMix(soVb.print);
  if (!buf) { toast('No vocal takes yet'); return; }
  if (!isPlaying) { const pb = $('#playBtn'); if (pb) pb.click(); }
  const src = audioCtx.createBufferSource();
  src.buffer = buf; src.loop = true;
  src.loopEnd = soVbLoopDur();
  let dest = masterGain;
  let chain = null;
  if (!soVb.print) {
    chain = soVbBuildChain(audioCtx, Object.assign({}, soVb.chain));
    chain.output.connect(masterGain);
    dest = chain.input;
  }
  src.connect(dest);
  const startTime = soVbNextLoopStart();
  src.start(startTime);
  soVbKeeper = { src, chain, startTime, buffer: buf };
  soVb.keeperOn = true;
  soVbKeeperUi();
  soVbKeeper.watch = setInterval(() => {
    if (!isPlaying) soVbKeeperStop();
  }, 200);
}
function soVbKeeperStop() {
  if (!soVbKeeper) return;
  clearInterval(soVbKeeper.watch);
  try { soVbKeeper.src.stop(); soVbKeeper.src.disconnect(); } catch (e) {}
  if (soVbKeeper.chain) { try { soVbKeeper.chain.output.disconnect(); } catch (e) {} soVbKeeper.chain.dispose(); }
  soVbKeeper = null;
  soVb.keeperOn = false;
  soVbKeeperUi();
}
function soVbKeeperUi() {
  const btn = $('#soVbKeeperBtn');
  if (btn) {
    btn.textContent = soVb.keeperOn ? 'Stop vocal' : 'Play vocal';
    btn.setAttribute('aria-pressed', String(soVb.keeperOn));
  }
}
function soVbLoopPos() {
  if (!audioCtx) return 0;
  if (soVbKeeper) {
    const p = (audioCtx.currentTime - soVbKeeper.startTime) / soVbLoopDur();
    return ((p % 1) + 1) % 1;
  }
  if (isPlaying) {
    const totalSteps = patternLengthBars * 16, stepDur = 60 / bpm / 4;
    const pos = (currentStep - Math.max(0, nextNoteTime - audioCtx.currentTime) / stepDur) / totalSteps;
    return ((pos % 1) + 1) % 1;
  }
  return 0;
}

/* ---------- export ---------- */
function soVbDownload(blob, name) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}
function soVbToSamples(buf, name) {
  const s = { id: 'so' + (++soSeq), name, dur: buf.duration, kind: null, target: null,
    offset: 0, length: buf.duration, gain: 1, rootNote: 0, buffer: buf };
  soSamples.push(s);
  renderSampleList();
  return s;
}
async function soVbExportMix(toSamples) {
  const buf = await soVbRenderMix(true);
  if (!buf) { toast('No vocal takes yet'); return null; }
  const name = 'Vocal mix';
  if (toSamples) { soVbToSamples(buf, name); toast('Vocal mix in Samples'); }
  else soVbDownload(soVbWavBlob(buf), 'vocal-mix.wav');
  return buf;
}
async function soVbExportLayers() {
  let n = 0;
  for (const layer of soVbAudibleLayers()) {
    const buf = await soVbRenderLayerPrint(layer);
    if (!buf) continue;
    soVbToSamples(buf, 'Vocal ' + layer.name);
    n++;
  }
  toast(n ? n + ' layer' + (n > 1 ? 's' : '') + ' in Samples' : 'No vocal takes yet');
  return n;
}

/* ---------- delete ---------- */
function soVbDeleteTake(layer, take) {
  soVbPushHistory('Delete take');
  layer.takes = layer.takes.filter(t => t.id !== take.id);
  Object.keys(layer.comp).forEach(bar => { if (layer.comp[bar] === take.id) delete layer.comp[bar]; });
  soVbDeleteStoredTake(take.id);   /* PCM stays in registry for undo */
  if (soVbWaveSel.kind === 'take' && soVbWaveSel.takeId === take.id) soVbWaveSel = { kind: 'keeper' };
  soVbInvalidate(); soVbPersist(); soVbRenderLayers();
  toast(take.name + ' deleted');
}
function soVbClearLayerTakes(layer) {
  if (!layer.takes.length) return;
  soVbPushHistory('Clear takes');
  layer.takes.forEach(t => soVbDeleteStoredTake(t.id));
  layer.takes = []; layer.comp = {};
  if (soVbWaveSel.kind === 'take' && soVbWaveSel.layerId === layer.id) soVbWaveSel = { kind: 'keeper' };
  soVbInvalidate(); soVbPersist(); soVbRenderLayers();
  toast(layer.name + ' takes cleared');
}
function soVbClearAll() {
  if (!confirm('Delete all vocal takes and layers?')) return false;
  soVbPushHistory('Clear booth');
  soVb.layers.forEach(l => l.takes.forEach(t => soVbDeleteStoredTake(t.id)));
  soVb.layers = [{ id: 'lead', name: 'Lead', kind: 'lead', steps: 0, detune: 0, delayMs: 0, voices: 6,
    mute: false, solo: false, vol: 0.9, pan: 0, preset: 'pop', takes: [], comp: {}, collapsed: false }];
  soVb.recLayerId = 'lead';
  soVbWaveSel = { kind: 'keeper' }; soVbWaveView = { start: 0, dur: 1 }; soVbWaveSeek = 0;
  soVbWaveStop();
  soVbInvalidate(); soVbPersist(); soVbRenderLayers();
  toast('Vocal booth cleared');
  return true;
}

/* ---------- big waveform view ---------- */
const SO_VB_WAVE_COLORS = ['#34d399', '#38bdf8', '#fbbf24', '#f472b6', '#a78bfa', '#fb923c', '#4ade80', '#22d3ee'];
function soVbWaveTakeColor(takeId) {
  let h = 0;
  for (let i = 0; i < takeId.length; i++) h = (h * 31 + takeId.charCodeAt(i)) >>> 0;
  return SO_VB_WAVE_COLORS[h % SO_VB_WAVE_COLORS.length];
}
function soVbWaveSource() {
  soVbMaterialize();
  if (soVbWaveSel.kind === 'take') {
    const layer = soVbLayer(soVbWaveSel.layerId);
    const take = layer && layer.takes.find(t => t.id === soVbWaveSel.takeId);
    if (take && take.buffer) return { buf: take.buffer, title: layer.name + ' · ' + take.name, layer, take };
    soVbWaveSel = { kind: 'keeper' };
  }
  const lead = soVbLead();
  if (lead && audioCtx && lead.takes.some(t => t.buffer)) {
    const key = 'keeper|' + JSON.stringify(lead.comp) + '|' + lead.takes.map(t => t.id).join(',') +
      '|' + bpm + '|' + patternLengthBars;
    if (!soVbWaveCache || soVbWaveCache.key !== key) {
      soVbWaveCache = { key, buf: soVbCompBuffer(lead, audioCtx), peaks: null };
    }
    return { buf: soVbWaveCache.buf, title: 'Keeper', layer: lead, take: null };
  }
  return { buf: null, title: 'Keeper', layer: lead, take: null };
}
function soVbWavePeaks(buf) {
  const N = 2400, peaks = new Float32Array(N * 2);
  const chans = [];
  for (let c = 0; c < buf.numberOfChannels; c++) chans.push(buf.getChannelData(c));
  const per = buf.length / N;
  for (let i = 0; i < N; i++) {
    let mn = 0, mx = 0;
    const s0 = Math.floor(i * per), s1 = Math.min(buf.length, Math.floor((i + 1) * per));
    const step = Math.max(1, Math.floor((s1 - s0) / 64));
    for (const d of chans) for (let j = s0; j < s1; j += step) {
      if (d[j] < mn) mn = d[j];
      if (d[j] > mx) mx = d[j];
    }
    peaks[i * 2] = mn; peaks[i * 2 + 1] = mx;
  }
  return peaks;
}
function soVbWaveRefresh() {
  const canvas = $('#soVbWave');
  if (!canvas) return;
  const title = $('#soVbWaveTitle');
  const src = soVbWaveSource();
  if (title) title.textContent = src.title;
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const cw = canvas.clientWidth, ch = canvas.clientHeight;
  if (cw > 0 && (canvas.width !== Math.round(cw * dpr) || canvas.height !== Math.round(ch * dpr))) {
    canvas.width = Math.round(cw * dpr); canvas.height = Math.round(ch * dpr);
  }
  const g = canvas.getContext('2d');
  const w = canvas.width, h = canvas.height;
  g.clearRect(0, 0, w, h);
  g.fillStyle = '#09090b'; g.fillRect(0, 0, w, h);
  const bars = patternLengthBars;
  const v0 = soVbWaveView.start, v1 = v0 + soVbWaveView.dur;
  /* bar / beat grid */
  for (let beat = 0; beat <= bars * 4; beat++) {
    const f = beat / (bars * 4);
    if (f < v0 || f > v1) continue;
    const x = (f - v0) / soVbWaveView.dur * w;
    g.fillStyle = beat % 4 === 0 ? '#3f3f46' : '#1f1f23';
    g.fillRect(x, 0, beat % 4 === 0 ? Math.max(1, dpr) : 1, h);
  }
  g.fillStyle = '#27272a'; g.fillRect(0, h / 2, w, 1);
  if (!src.buf) {
    g.fillStyle = '#b0b0bc';
    g.font = Math.round(12 * dpr) + 'px sans-serif';
    g.textAlign = 'center';
    g.fillText('Record a take to see its waveform', w / 2, h / 2 - 6 * dpr);
    soVbWavePlayhead();
    return;
  }
  let peaks;
  if (soVbWaveCache && soVbWaveCache.buf === src.buf && soVbWaveCache.peaks) peaks = soVbWaveCache.peaks;
  else {
    peaks = soVbWavePeaks(src.buf);
    soVbWaveCache = { key: soVbWaveCache && soVbWaveCache.buf === src.buf ? soVbWaveCache.key : 'take|' + (src.take ? src.take.id : ''),
      buf: src.buf, peaks };
  }
  const N = peaks.length / 2;
  const lead = src.layer;
  for (let x = 0; x < w; x++) {
    const f = v0 + (x / w) * soVbWaveView.dur;
    const bi = Math.min(N - 1, Math.floor(f * N));
    const mn = peaks[bi * 2], mx = peaks[bi * 2 + 1];
    const bar = Math.min(bars - 1, Math.floor(f * bars));
    if (src.take) {
      g.fillStyle = lead && lead.comp[bar] === src.take.id ? '#34d399' : '#7dd3fc';
    } else {
      const tid = lead && lead.comp[bar];
      g.fillStyle = tid ? soVbWaveTakeColor(tid) : '#3f3f46';
    }
    const y0 = (1 - Math.max(mx, 0.004)) * h / 2;
    const y1 = (1 - Math.min(mn, -0.004)) * h / 2;
    g.fillRect(x, y0, 1, Math.max(1, y1 - y0));
  }
  /* bar numbers + keeper comp take names */
  g.font = Math.round(10 * dpr) + 'px sans-serif';
  g.textAlign = 'left';
  for (let bar = 0; bar < bars; bar++) {
    const f = bar / bars;
    if (f < v0 || f > v1) continue;
    const x = (f - v0) / soVbWaveView.dur * w + 3 * dpr;
    g.fillStyle = '#71717a';
    g.fillText(String(bar + 1), x, 12 * dpr);
    if (!src.take && lead && lead.comp[bar]) {
      const t = lead.takes.find(tk => tk.id === lead.comp[bar]);
      if (t && w / bars / soVbWaveView.dur > 46 * dpr) {
        g.fillStyle = soVbWaveTakeColor(t.id);
        g.fillText(t.name, x, h - 5 * dpr);
      }
    }
  }
  soVbWavePlayhead();
}
function soVbWavePosSec() {
  const src = soVbWaveSource();
  const dur = src.buf ? src.buf.duration : soVbLoopDur();
  if (soVbWavePlay && audioCtx) {
    const p = soVbWavePlay.startOffset + (audioCtx.currentTime - soVbWavePlay.startCtx);
    return ((p % dur) + dur) % dur;
  }
  if (soVb.keeperOn && soVbWaveSel.kind === 'keeper') return soVbLoopPos() * dur;
  return Math.min(soVbWaveSeek, dur);
}
function soVbWavePlayhead() {
  const line = $('#soVbWaveHead'), time = $('#soVbWaveTime'), canvas = $('#soVbWave');
  if (!line || !canvas) return;
  const src = soVbWaveSource();
  const dur = src.buf ? src.buf.duration : soVbLoopDur();
  const pos = soVbWavePosSec();
  const f = dur ? pos / dur : 0;
  const rel = (f - soVbWaveView.start) / soVbWaveView.dur;
  if (rel < 0 || rel > 1) line.style.display = 'none';
  else { line.style.display = ''; line.style.left = (rel * 100) + '%'; }
  if (time) time.textContent = pos.toFixed(1) + ' / ' + dur.toFixed(1) + 's';
  const btn = $('#soVbWavePlay');
  if (btn) btn.textContent = soVbWavePlay ? 'Stop' : 'Play';
}
async function soVbWavePlayFrom(sec) {
  await initAudio();
  const src = soVbWaveSource();
  if (!src.buf) { toast('No vocal takes yet'); return; }
  soVbWaveStop();
  const node = audioCtx.createBufferSource();
  node.buffer = src.buf; node.loop = true;
  node.connect(masterGain);
  const offset = ((sec % src.buf.duration) + src.buf.duration) % src.buf.duration;
  node.start(0, offset);
  soVbWavePlay = { src: node, startCtx: audioCtx.currentTime, startOffset: offset, dur: src.buf.duration };
  soVbWaveSeek = offset;
  soVbWavePlayhead();
}
function soVbWaveStop() {
  if (!soVbWavePlay) return;
  soVbWaveSeek = soVbWavePosSec();
  try { soVbWavePlay.src.stop(); soVbWavePlay.src.disconnect(); } catch (e) {}
  soVbWavePlay = null;
  soVbWavePlayhead();
}
function soVbWaveZoom(factor) {
  const src = soVbWaveSource();
  const dur = src.buf ? src.buf.duration : soVbLoopDur();
  const center = dur ? soVbWavePosSec() / dur : 0.5;
  const nd = soClamp(soVbWaveView.dur * factor, 0.04, 1);
  soVbWaveView.dur = nd;
  soVbWaveView.start = soClamp(center - nd / 2, 0, 1 - nd);
  soVbWaveRefresh();
}
function soVbWaveSelectTake(layerId, takeId) {
  soVbWaveSel = { kind: 'take', layerId, takeId };
  soVbWaveView = { start: 0, dur: 1 }; soVbWaveSeek = 0;
  soVbWaveStop();
  soVbWaveRefresh();
  const card = $('#soVbWaveCard');
  if (card) card.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}
function soVbWaveSelectKeeper() {
  soVbWaveSel = { kind: 'keeper' };
  soVbWaveView = { start: 0, dur: 1 }; soVbWaveSeek = 0;
  soVbWaveStop();
  soVbWaveRefresh();
}

/* ---------- UI ---------- */
const SO_VB_BTN = 'h-8 px-3 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-xs font-medium';
const SO_VB_SEL = 'h-8 px-2 rounded-lg bg-zinc-900 border border-zinc-800 text-xs max-w-full';
function soVbToggleHtml(id, label, on) {
  return '<button id="' + id + '" aria-pressed="' + on + '" class="h-8 px-2.5 rounded-lg border text-xs font-medium ' +
    (on ? 'bg-emerald-600 border-emerald-500 text-white' : 'bg-zinc-900 hover:bg-zinc-800 border-zinc-800 text-zinc-300') + '">' + label + '</button>';
}
function soVbPaintToggle(btn, on) {
  if (!btn) return;
  btn.setAttribute('aria-pressed', String(on));
  btn.className = 'h-8 px-2.5 rounded-lg border text-xs font-medium ' +
    (on ? 'bg-emerald-600 border-emerald-500 text-white' : 'bg-zinc-900 hover:bg-zinc-800 border-zinc-800 text-zinc-300');
}
function soVbSlider(id, label, min, max, val) {
  return '<label class="flex items-center gap-1.5 text-[11px] text-zinc-400 min-w-[130px] flex-1">' +
    '<span class="w-14 shrink-0">' + label + '</span>' +
    '<input id="' + id + '" type="range" min="' + min + '" max="' + max + '" value="' + val + '" class="knob flex-1 min-w-0"></label>';
}
function soBuildVocalBooth() {
  if ($('#tab-vocal')) return;
  const jamBtn = document.querySelector('[data-tab="jam"]');
  const btn = document.createElement('button');
  btn.dataset.tab = 'vocal';
  btn.className = 'tab-btn px-3 h-7 rounded-lg text-[13px] font-medium text-zinc-400 hover:text-zinc-200';
  btn.textContent = 'Vocal';
  if (jamBtn) jamBtn.parentNode.insertBefore(btn, jamBtn);
  const section = document.createElement('section');
  section.id = 'tab-vocal';
  section.className = 'tab-panel absolute inset-0 overflow-auto hidden';
  const c = soVb.chain;
  section.innerHTML =
    '<div class="p-3 sm:p-4 max-w-[1100px] mx-auto space-y-3">' +
    /* record card */
    '<div class="p-3 sm:p-4 rounded-2xl bg-zinc-950/70 border border-zinc-900">' +
      '<div class="flex items-center gap-2 flex-wrap">' +
        '<h3 class="font-semibold">Vocal Booth</h3>' +
        '<button id="soVbUndo" class="' + SO_VB_BTN + ' opacity-40 flex items-center gap-1.5" disabled>' +
          '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M9 14 4 9l5-5"/><path d="M4 9h10a6 6 0 0 1 0 12h-3"/></svg>Undo</button>' +
        '<button id="soVbRedo" class="' + SO_VB_BTN + ' opacity-40 flex items-center gap-1.5" disabled>' +
          '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="m15 14 5-5-5-5"/><path d="M20 9H10a6 6 0 0 0 0 12h3"/></svg>Redo</button>' +
        '<span id="soVbPitchNote" class="text-sm mono text-zinc-500">–</span>' +
        '<div class="relative h-1.5 w-24 rounded bg-zinc-800 overflow-hidden"><div id="soVbPitchBar" class="absolute top-0 w-1.5 h-full bg-emerald-400 rounded" style="left:50%"></div></div>' +
        '<div class="flex-1"></div>' +
        '<span id="soVbLatency" class="text-[11px] text-zinc-500"></span>' +
        '<button id="soVbClearAll" class="h-8 px-3 rounded-lg bg-zinc-900 hover:bg-red-950 border border-zinc-800 text-xs font-medium text-red-400">Clear all</button>' +
      '</div>' +
      '<div class="flex items-center gap-2 flex-wrap mt-2.5">' +
        '<button id="soVbRecBtn" class="h-9 px-4 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-sm font-medium flex items-center gap-2"></button>' +
        '<select id="soVbRecLayer" class="' + SO_VB_SEL + '" title="Record into layer"></select>' +
        soVbToggleHtml('soVbCountIn', 'Count-in', soVb.countIn) +
        soVbToggleHtml('soVbLoopRec', 'Loop takes', soVb.loopRec) +
        soVbToggleHtml('soVbMonitor', 'Monitor', soVb.monitor) +
        soVbToggleHtml('soVbGuide', 'Guide', soVb.guide) +
        '<span id="soVbState" class="text-xs text-zinc-400"></span>' +
      '</div>' +
      '<div class="flex items-center gap-2 flex-wrap mt-2">' +
        soVbToggleHtml('soVbPunch', 'Punch', soVb.punchOn) +
        '<label class="flex items-center gap-1 text-[11px] text-zinc-400">In bar <input id="soVbPunchIn" type="number" min="1" max="8" value="' + (soVb.punchIn + 1) + '" class="w-12 h-7 px-1 rounded bg-zinc-900 border border-zinc-800 text-xs"></label>' +
        '<label class="flex items-center gap-1 text-[11px] text-zinc-400">Out bar <input id="soVbPunchOut" type="number" min="1" max="8" value="' + soVb.punchOut + '" class="w-12 h-7 px-1 rounded bg-zinc-900 border border-zinc-800 text-xs"></label>' +
        '<label class="flex items-center gap-1.5 text-[11px] text-zinc-400 flex-1 min-w-[150px]"><span class="shrink-0">Nudge ms</span>' +
          '<input id="soVbNudge" type="range" min="-120" max="120" value="' + soVb.nudgeMs + '" class="knob flex-1 min-w-0">' +
          '<span id="soVbNudgeVal" class="w-10 text-zinc-300">' + soVb.nudgeMs + '</span></label>' +
      '</div>' +
    '</div>' +
    /* waveform card */
    '<div id="soVbWaveCard" class="p-3 sm:p-4 rounded-2xl bg-zinc-950/70 border border-zinc-900">' +
      '<div class="flex items-center gap-2 flex-wrap">' +
        '<h3 class="font-semibold">Waveform</h3>' +
        '<span id="soVbWaveTitle" class="text-xs text-emerald-300 font-medium">Keeper</span>' +
        '<div class="flex-1"></div>' +
        '<span id="soVbWaveTime" class="text-[11px] text-zinc-500 mono"></span>' +
        '<button id="soVbWaveKeeper" class="' + SO_VB_BTN + '">Keeper</button>' +
        '<button id="soVbWavePlay" class="h-8 px-3 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-medium">Play</button>' +
        '<button id="soVbWaveZoomOut" class="' + SO_VB_BTN + '" aria-label="Zoom out">−</button>' +
        '<button id="soVbWaveZoomIn" class="' + SO_VB_BTN + '" aria-label="Zoom in">+</button>' +
        '<button id="soVbWaveZoomFit" class="' + SO_VB_BTN + '">Fit</button>' +
      '</div>' +
      '<div class="relative mt-2.5 rounded-xl overflow-hidden border border-zinc-800">' +
        '<canvas id="soVbWave" class="block w-full h-[120px] sm:h-[150px] cursor-pointer" style="touch-action:manipulation"></canvas>' +
        '<div id="soVbWaveHead" class="absolute top-0 bottom-0 w-[2px] bg-white pointer-events-none" style="left:0%"></div>' +
      '</div>' +
    '</div>' +
    /* layers card */
    '<div class="p-3 sm:p-4 rounded-2xl bg-zinc-950/70 border border-zinc-900">' +
      '<div class="flex items-center gap-2 flex-wrap">' +
        '<h3 class="font-semibold">Layers</h3><div class="flex-1"></div>' +
        '<select id="soVbAddKind" class="' + SO_VB_SEL + '">' +
          '<option value="gen">Harmony</option><option value="rec">Recorded</option>' +
          '<option value="double">Double</option><option value="choir">Choir</option></select>' +
        '<button id="soVbAddLayer" class="' + SO_VB_BTN + '">Add layer</button>' +
      '</div>' +
      '<div id="soVbLayers" class="mt-2.5 space-y-2"></div>' +
      '<div class="flex items-center gap-2 flex-wrap mt-3">' +
        '<button id="soVbKeeperBtn" aria-pressed="false" class="h-8 px-3 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-medium">Play vocal</button>' +
        soVbToggleHtml('soVbPrint', 'Print chain', soVb.print) +
        '<button id="soVbExportBtn" class="' + SO_VB_BTN + '">Export mix</button>' +
        '<button id="soVbExportSamplesBtn" class="' + SO_VB_BTN + '">Mix to Samples</button>' +
        '<button id="soVbExportLayersBtn" class="' + SO_VB_BTN + '">Layers to Samples</button>' +
      '</div>' +
    '</div>' +
    /* chain card */
    '<div class="p-3 sm:p-4 rounded-2xl bg-zinc-950/70 border border-zinc-900">' +
      '<div class="flex items-center gap-2 flex-wrap">' +
        '<h3 class="font-semibold">Chain</h3>' +
        '<select id="soVbPreset" class="' + SO_VB_SEL + '">' +
          Object.entries(SO_VB_PRESETS).map(([id, p]) =>
            '<option value="' + id + '"' + (c.preset === id ? ' selected' : '') + '>' + p.name + '</option>').join('') +
        '</select>' +
        '<select id="soVbFun" class="' + SO_VB_SEL + '">' +
          [['none', 'Voice: Normal'], ['vocoder', 'Vocoder'], ['formant', 'Formant'], ['chipmunk', 'Chipmunk'], ['monster', 'Monster'], ['megaphone', 'Megaphone']]
            .map(([id, name]) => '<option value="' + id + '"' + (c.fun === id ? ' selected' : '') + '>' + name + '</option>').join('') +
        '</select>' +
      '</div>' +
      '<div class="flex flex-wrap gap-x-4 gap-y-2 mt-2.5">' +
        soVbSlider('soVbTune', 'Auto tune', 0, 100, Math.round(c.tune * 100)) +
        soVbSlider('soVbDeess', 'De-ess', 0, 100, Math.round(c.deess * 100)) +
        soVbSlider('soVbComp', 'Comp', 0, 100, Math.round(c.comp * 100)) +
        soVbSlider('soVbEqLow', 'EQ low', -12, 12, c.eqLow) +
        soVbSlider('soVbEqMid', 'EQ mid', -12, 12, c.eqMid) +
        soVbSlider('soVbEqHigh', 'EQ high', -12, 12, c.eqHigh) +
        soVbSlider('soVbDoubler', 'Doubler', 0, 100, Math.round(c.doubler * 100)) +
        soVbSlider('soVbReverb', 'Reverb', 0, 100, Math.round(c.reverb * 100)) +
        soVbSlider('soVbDelay', 'Delay', 0, 100, Math.round(c.delay * 100)) +
        soVbSlider('soVbFunAmt', 'Voice amt', 0, 100, Math.round(c.funAmt * 100)) +
      '</div>' +
    '</div>' +
    /* lyrics card */
    '<div class="p-3 sm:p-4 rounded-2xl bg-zinc-950/70 border border-zinc-900">' +
      '<div class="flex items-center gap-2 flex-wrap">' +
        '<h3 class="font-semibold">Lyrics</h3><div class="flex-1"></div>' +
        '<button id="soVbLyricTap" class="' + SO_VB_BTN + '">Tap line</button>' +
        '<button id="soVbLyricClear" class="' + SO_VB_BTN + '">Clear timing</button>' +
      '</div>' +
      '<textarea id="soVbLyrics" rows="4" class="w-full mt-2.5 p-2.5 rounded-xl bg-zinc-900 border border-zinc-800 text-sm outline-none" placeholder="One line per bar"></textarea>' +
      '<div id="soVbLyricLines" class="mt-2 space-y-1"></div>' +
    '</div>' +
    '</div>';
  (document.querySelector('main') || document.body).appendChild(section);
  soVbRecordUi(); soVbKeeperUi(); soVbLatencyUi();
  $('#soVbLyrics').value = soVb.lyrics || '';
  /* wiring */
  $('#soVbRecBtn').onclick = soVbRecordToggle;
  $('#soVbKeeperBtn').onclick = soVbKeeperToggle;
  const tog = (id, key, after) => {
    $(id).onclick = () => { soVb[key] = !soVb[key]; soVbPaintToggle($(id), soVb[key]); soVbPersist(); if (after) after(); };
  };
  tog('#soVbCountIn', 'countIn'); tog('#soVbLoopRec', 'loopRec'); tog('#soVbGuide', 'guide');
  tog('#soVbPunch', 'punchOn'); tog('#soVbPrint', 'print');
  $('#soVbMonitor').onclick = async () => {
    soVb.monitor = !soVb.monitor;
    soVbPaintToggle($('#soVbMonitor'), soVb.monitor);
    soVbPersist();
    if (soVb.monitor && !soVbMic) await soVbMicStart();
    if (soVbMic) soVbMic.monitorGain.gain.setTargetAtTime(soVb.monitor ? 0.9 : 0, audioCtx.currentTime, 0.03);
  };
  $('#soVbPunchIn').onchange = e => { soVb.punchIn = soClamp(+e.target.value - 1, 0, 7); soVbPersist(); };
  $('#soVbPunchOut').onchange = e => { soVb.punchOut = soClamp(+e.target.value, 1, 8); soVbPersist(); };
  $('#soVbNudge').oninput = e => {
    soVb.nudgeMs = +e.target.value;
    $('#soVbNudgeVal').textContent = soVb.nudgeMs;
    soVbPersist();
  };
  $('#soVbRecLayer').onchange = e => { soVb.recLayerId = e.target.value; soVbPersist(); };
  $('#soVbAddLayer').onclick = () => soVbAddLayer($('#soVbAddKind').value);
  $('#soVbExportBtn').onclick = () => soVbExportMix(false);
  $('#soVbExportSamplesBtn').onclick = () => soVbExportMix(true);
  $('#soVbExportLayersBtn').onclick = () => soVbExportLayers();
  $('#soVbPreset').onchange = e => soVbApplyPreset(e.target.value);
  $('#soVbFun').onchange = e => { soVbPushHistory('Voice'); soVb.chain.fun = e.target.value; soVbChainChanged(); };
  const chainSlider = (id, key, scale) => {
    $(id).oninput = e => { soVb.chain[key] = +e.target.value / scale; soVbChainChanged(); };
  };
  chainSlider('#soVbTune', 'tune', 100); chainSlider('#soVbDeess', 'deess', 100);
  chainSlider('#soVbComp', 'comp', 100); chainSlider('#soVbEqLow', 'eqLow', 1);
  chainSlider('#soVbEqMid', 'eqMid', 1); chainSlider('#soVbEqHigh', 'eqHigh', 1);
  chainSlider('#soVbDoubler', 'doubler', 100); chainSlider('#soVbReverb', 'reverb', 100);
  chainSlider('#soVbDelay', 'delay', 100); chainSlider('#soVbFunAmt', 'funAmt', 100);
  $('#soVbUndo').onclick = soVbUndo;
  $('#soVbRedo').onclick = soVbRedo;
  $('#soVbClearAll').onclick = soVbClearAll;
  $('#soVbWaveKeeper').onclick = soVbWaveSelectKeeper;
  $('#soVbWavePlay').onclick = () => { if (soVbWavePlay) soVbWaveStop(); else soVbWavePlayFrom(soVbWaveSeek); };
  $('#soVbWaveZoomIn').onclick = () => soVbWaveZoom(0.5);
  $('#soVbWaveZoomOut').onclick = () => soVbWaveZoom(2);
  $('#soVbWaveZoomFit').onclick = () => { soVbWaveView = { start: 0, dur: 1 }; soVbWaveRefresh(); };
  $('#soVbWave').onclick = e => {
    const r = e.currentTarget.getBoundingClientRect();
    const f = soVbWaveView.start + soClamp((e.clientX - r.left) / r.width, 0, 1) * soVbWaveView.dur;
    const src = soVbWaveSource();
    const dur = src.buf ? src.buf.duration : soVbLoopDur();
    soVbWavePlayFrom(f * dur);
  };
  /* history capture for continuous controls: snapshot before the
     gesture, commit it to the undo stack when the control changes */
  const capturePending = e => {
    if (e.target.matches && e.target.matches('input, select, textarea')) soVbPendingSnap = soVbSnapshot();
  };
  section.addEventListener('pointerdown', capturePending, true);
  section.addEventListener('focusin', capturePending, true);
  section.addEventListener('change', e => {
    if (soVbPendingSnap && e.target.matches && e.target.matches('input, select, textarea')) {
      const top = soVbUndoStack[soVbUndoStack.length - 1];
      if (JSON.stringify(soVbPendingSnap) !== JSON.stringify(soVbSnapshot()) &&
          (!top || JSON.stringify(top.snap) !== JSON.stringify(soVbPendingSnap))) {
        soVbUndoStack.push({ label: 'Edit', snap: soVbPendingSnap });
        if (soVbUndoStack.length > 50) soVbUndoStack.shift();
        soVbRedoStack = [];
        soVbHistoryUi();
      }
    }
    soVbPendingSnap = null;
  });
  document.addEventListener('keydown', e => {
    if (soActiveTab !== 'vocal') return;
    if (!(e.ctrlKey || e.metaKey)) return;
    const t = e.target;
    if (t && t.matches && t.matches('textarea, input, select')) return;
    const k = e.key.toLowerCase();
    if (k === 'z' && !e.shiftKey) { e.preventDefault(); soVbUndo(); }
    else if ((k === 'z' && e.shiftKey) || k === 'y') { e.preventDefault(); soVbRedo(); }
  });
  window.addEventListener('resize', () => { if (soActiveTab === 'vocal') soVbWaveRefresh(); });
  $('#soVbLyrics').oninput = e => { soVb.lyrics = e.target.value; soVbPersist(); soVbRenderLyrics(); };
  $('#soVbLyricTap').onclick = () => {
    const lines = soVbLyricLines();
    if (!lines.length) return;
    soVbPushHistory('Lyric timing');
    if (soVb.lyricTapNext >= lines.length) soVb.lyricTapNext = 0;
    soVb.lyricTimes[soVb.lyricTapNext] = soVbLoopPos();
    soVb.lyricTapNext++;
    soVbPersist(); soVbRenderLyrics();
  };
  $('#soVbLyricClear').onclick = () => { soVbPushHistory('Lyric timing'); soVb.lyricTimes = []; soVb.lyricTapNext = 0; soVbPersist(); soVbRenderLyrics(); };
  btn.onclick = () => {
    $$('.tab-btn').forEach(x => x.classList.remove('active', 'bg-zinc-800', 'text-white'));
    btn.classList.add('active', 'bg-zinc-800', 'text-white');
    $$('.tab-panel').forEach(p => p.classList.add('hidden'));
    section.classList.remove('hidden');
    soActiveTab = 'vocal';
    soVbMaterialize(); soVbRenderLayers(); soVbRenderLyrics();
    soVbWaveRefresh();
    soRefreshToolbar();
  };
  soVbRenderLayers(); soVbRenderLyrics();
  soVbLoadTakes();
  soVbHistoryUi();
  setInterval(() => {
    if (soActiveTab !== 'vocal') return;
    soVbLyricHighlight();
    soVbWavePlayhead();
  }, 50);
}
function soVbChainChanged() {
  soVbPersist();
  soVbRebuildMonitorChain();
  if (soVbKeeper && !soVb.print) { /* next Play vocal picks it up */ }
}
function soVbApplyPreset(id) {
  soVbPushHistory('Chain preset');
  const fun = soVb.chain.fun, funAmt = soVb.chain.funAmt;
  soVb.chain = Object.assign({ preset: id, fun, funAmt }, SO_VB_PRESETS[id]);
  const c = soVb.chain;
  const set = (sel, v) => { const el = $(sel); if (el) el.value = v; };
  set('#soVbTune', Math.round(c.tune * 100)); set('#soVbDeess', Math.round(c.deess * 100));
  set('#soVbComp', Math.round(c.comp * 100)); set('#soVbEqLow', c.eqLow);
  set('#soVbEqMid', c.eqMid); set('#soVbEqHigh', c.eqHigh);
  set('#soVbDoubler', Math.round(c.doubler * 100)); set('#soVbReverb', Math.round(c.reverb * 100));
  set('#soVbDelay', Math.round(c.delay * 100));
  soVbChainChanged();
}
function soVbAddLayer(kind) {
  const counts = { gen: 'Harmony', rec: 'Harmony rec', double: 'Double', choir: 'Choir' };
  const n = soVb.layers.filter(l => l.kind === kind).length + 1;
  const layer = {
    id: 'vb' + soUid(), name: (counts[kind] || 'Layer') + (n > 1 ? ' ' + n : ''), kind,
    steps: kind === 'gen' ? (n % 2 ? 2 : -2) : 0,
    detune: kind === 'double' ? (n % 2 ? 7 : -7) : 0,
    delayMs: kind === 'double' ? 18 : 0,
    voices: 6, mute: false, solo: false,
    vol: kind === 'double' ? 0.45 : 0.6,
    pan: kind === 'double' ? (n % 2 ? -0.6 : 0.6) : 0,
    preset: 'pop', takes: [], comp: {}, collapsed: false,
  };
  soVbPushHistory('Add layer');
  soVb.layers.push(layer);
  if (kind === 'rec') soVb.recLayerId = layer.id;
  soVbInvalidate(); soVbPersist(); soVbRenderLayers();
  return layer;
}
function soVbRemoveLayer(id) {
  const layer = soVbLayer(id);
  if (!layer || layer.kind === 'lead') return;
  soVbPushHistory('Delete layer');
  layer.takes.forEach(t => soVbDeleteStoredTake(t.id));
  soVb.layers = soVb.layers.filter(l => l.id !== id);
  if (soVb.recLayerId === id) soVb.recLayerId = 'lead';
  soVbInvalidate(); soVbPersist(); soVbRenderLayers();
}

function soVbDrawWave(canvas, buf, compBars, bars) {
  const ctx2d = canvas.getContext('2d');
  const w = canvas.width, h = canvas.height;
  ctx2d.clearRect(0, 0, w, h);
  ctx2d.fillStyle = '#18181b'; ctx2d.fillRect(0, 0, w, h);
  if (!buf) return;
  const peaks = soVbPeaks(buf, w);
  for (let x = 0; x < w; x++) {
    const bar = Math.floor(x / w * bars);
    ctx2d.fillStyle = compBars && compBars.includes(bar) ? '#34d399' : '#52525b';
    const ph = Math.max(1, peaks[x] * (h - 4));
    ctx2d.fillRect(x, (h - ph) / 2, 1, ph);
  }
  ctx2d.fillStyle = '#3f3f46';
  for (let bar = 1; bar < bars; bar++) ctx2d.fillRect(Math.floor(bar / bars * w), 0, 1, h);
}
function soVbRenderLayers() {
  const wrap = $('#soVbLayers');
  if (!wrap) return;
  const recSel = $('#soVbRecLayer');
  if (recSel) {
    recSel.innerHTML = soVb.layers.filter(l => l.kind === 'lead' || l.kind === 'rec')
      .map(l => '<option value="' + l.id + '"' + (soVb.recLayerId === l.id ? ' selected' : '') + '>' + soEsc(l.name) + '</option>').join('');
  }
  wrap.innerHTML = '';
  soVb.layers.forEach(layer => {
    const card = document.createElement('div');
    card.className = 'rounded-xl border border-zinc-800 bg-zinc-900/50 p-2.5';
    card.dataset.layer = layer.id;
    const isRec = layer.kind === 'lead' || layer.kind === 'rec';
    let extra = '';
    if (layer.kind === 'gen') {
      extra = '<select data-vb-steps class="' + SO_VB_SEL + '">' +
        [[4, '+5th'], [2, '+3rd'], [-2, '−3rd'], [-4, '−5th'], [7, '+oct'], [-7, '−oct']]
          .map(([v, name]) => '<option value="' + v + '"' + (layer.steps === v ? ' selected' : '') + '>' + name + '</option>').join('') + '</select>';
    } else if (layer.kind === 'double') {
      extra = '<label class="flex items-center gap-1 text-[11px] text-zinc-400">Detune <input data-vb-detune type="range" min="-25" max="25" value="' + layer.detune + '" class="knob w-20"></label>' +
        '<label class="flex items-center gap-1 text-[11px] text-zinc-400">Delay <input data-vb-delay type="range" min="0" max="60" value="' + layer.delayMs + '" class="knob w-20"></label>';
    } else if (layer.kind === 'choir') {
      extra = '<label class="flex items-center gap-1 text-[11px] text-zinc-400">Voices <input data-vb-voices type="range" min="2" max="12" value="' + layer.voices + '" class="knob w-20">' +
        '<span data-vb-voices-val class="w-5 text-zinc-300">' + layer.voices + '</span></label>';
    }
    card.innerHTML =
      '<div class="flex items-center gap-2 flex-wrap">' +
        '<button data-vb-collapse class="h-7 w-7 rounded-lg bg-zinc-900 border border-zinc-800 text-xs" aria-label="Collapse">' + (layer.collapsed ? '+' : '−') + '</button>' +
        '<span class="font-medium text-sm">' + soEsc(layer.name) + '</span>' +
        '<span class="text-[10px] px-1.5 py-0.5 rounded bg-zinc-800 text-zinc-400 uppercase tracking-wide">' + SO_VB_LAYER_KINDS[layer.kind] + '</span>' +
        extra +
        '<div class="flex-1"></div>' +
        '<button data-vb-mute aria-pressed="' + layer.mute + '" class="h-7 w-8 rounded-lg border text-xs font-bold ' +
          (layer.mute ? 'bg-amber-600 border-amber-500 text-white' : 'bg-zinc-900 border-zinc-800 text-zinc-400') + '">M</button>' +
        '<button data-vb-solo aria-pressed="' + layer.solo + '" class="h-7 w-8 rounded-lg border text-xs font-bold ' +
          (layer.solo ? 'bg-emerald-600 border-emerald-500 text-white' : 'bg-zinc-900 border-zinc-800 text-zinc-400') + '">S</button>' +
        (isRec && layer.takes.length ? '<button data-vb-clear-takes class="h-7 px-2 rounded-lg bg-zinc-900 hover:bg-red-950 border border-zinc-800 text-xs text-red-400">Clear takes</button>' : '') +
        (layer.kind !== 'lead' ? '<button data-vb-remove class="h-7 px-2 rounded-lg bg-zinc-900 hover:bg-red-950 border border-zinc-800 text-xs text-red-400">Delete layer</button>' : '') +
      '</div>' +
      '<div data-vb-body class="' + (layer.collapsed ? 'hidden' : '') + '">' +
        '<div class="flex items-center gap-3 flex-wrap mt-2">' +
          '<label class="flex items-center gap-1.5 text-[11px] text-zinc-400 flex-1 min-w-[120px]"><span class="w-8">Vol</span>' +
            '<input data-vb-vol type="range" min="0" max="120" value="' + Math.round(layer.vol * 100) + '" class="knob flex-1 min-w-0"></label>' +
          '<label class="flex items-center gap-1.5 text-[11px] text-zinc-400 flex-1 min-w-[120px]"><span class="w-8">Pan</span>' +
            '<input data-vb-pan type="range" min="-100" max="100" value="' + Math.round(layer.pan * 100) + '" class="knob flex-1 min-w-0"></label>' +
          '<select data-vb-preset class="' + SO_VB_SEL + '">' +
            Object.entries(SO_VB_PRESETS).map(([id, p]) =>
              '<option value="' + id + '"' + (layer.preset === id ? ' selected' : '') + '>' + p.name + '</option>').join('') +
          '</select>' +
        '</div>' +
        (isRec ? '<div data-vb-takes class="mt-2 space-y-1.5"></div>' : '') +
      '</div>';
    wrap.appendChild(card);
    const q = sel => card.querySelector(sel);
    q('[data-vb-collapse]').onclick = () => { layer.collapsed = !layer.collapsed; soVbPersist(); soVbRenderLayers(); };
    q('[data-vb-mute]').onclick = () => { soVbPushHistory('Mute'); layer.mute = !layer.mute; soVbPersist(); soVbRenderLayers(); };
    q('[data-vb-solo]').onclick = () => { soVbPushHistory('Solo'); layer.solo = !layer.solo; soVbPersist(); soVbRenderLayers(); };
    const rm = q('[data-vb-remove]');
    if (rm) rm.onclick = () => soVbRemoveLayer(layer.id);
    const ct = q('[data-vb-clear-takes]');
    if (ct) ct.onclick = () => soVbClearLayerTakes(layer);
    q('[data-vb-vol]').oninput = e => { layer.vol = +e.target.value / 100; soVbPersist(); };
    q('[data-vb-pan]').oninput = e => { layer.pan = +e.target.value / 100; soVbPersist(); };
    q('[data-vb-preset]').onchange = e => { soVbPushHistory('Layer preset'); layer.preset = e.target.value; soVbPersist(); };
    const steps = q('[data-vb-steps]');
    if (steps) steps.onchange = e => { soVbPushHistory('Harmony'); layer.steps = +e.target.value; layer._render = null; soVbInvalidate(); soVbPersist(); };
    const det = q('[data-vb-detune]');
    if (det) det.oninput = e => { layer.detune = +e.target.value; layer._render = null; soVbInvalidate(); soVbPersist(); };
    const dly = q('[data-vb-delay]');
    if (dly) dly.oninput = e => { layer.delayMs = +e.target.value; layer._render = null; soVbInvalidate(); soVbPersist(); };
    const voi = q('[data-vb-voices]');
    if (voi) voi.oninput = e => {
      layer.voices = +e.target.value;
      q('[data-vb-voices-val]').textContent = layer.voices;
      layer._render = null; soVbInvalidate(); soVbPersist();
    };
    if (isRec) soVbRenderTakes(layer, q('[data-vb-takes]'));
  });
  soVbWaveRefresh();
}
function soVbRenderTakes(layer, wrap) {
  if (!wrap) return;
  wrap.innerHTML = '';
  if (!layer.takes.length) {
    wrap.innerHTML = '<div class="text-[11px] text-zinc-600">No takes yet. Record into this layer.</div>';
    return;
  }
  const bars = patternLengthBars;
  layer.takes.forEach(take => {
    const row = document.createElement('div');
    row.className = 'flex items-center gap-2';
    const compBars = [];
    for (let bar = 0; bar < bars; bar++) if (layer.comp[bar] === take.id) compBars.push(bar);
    row.innerHTML =
      '<span class="text-xs font-medium w-14 shrink-0 truncate">' + soEsc(take.name) + '</span>' +
      '<canvas width="480" height="48" class="flex-1 min-w-[90px] h-12 rounded cursor-pointer" title="Tap a bar to comp it"></canvas>' +
      '<button data-vb-take-view class="h-8 px-2.5 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-xs shrink-0">Wave</button>' +
      '<button data-vb-take-play class="h-8 px-2.5 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-xs shrink-0">Play</button>' +
      '<button data-vb-take-del class="h-8 px-2.5 rounded-lg bg-zinc-900 hover:bg-red-950 border border-zinc-800 text-xs text-red-400 shrink-0">Delete</button>';
    wrap.appendChild(row);
    const canvas = row.querySelector('canvas');
    soVbDrawWave(canvas, take.buffer, compBars, bars);
    canvas.onclick = e => {
      const r = canvas.getBoundingClientRect();
      const bar = soClamp(Math.floor((e.clientX - r.left) / r.width * bars), 0, bars - 1);
      soVbPushHistory('Comp');
      if (layer.comp[bar] === take.id) delete layer.comp[bar];
      else layer.comp[bar] = take.id;
      soVbInvalidate(); soVbPersist(); soVbRenderLayers();
    };
    row.querySelector('[data-vb-take-view]').onclick = () => soVbWaveSelectTake(layer.id, take.id);
    row.querySelector('[data-vb-take-play]').onclick = async () => {
      await initAudio(); soVbMaterialize();
      if (!take.buffer) return;
      const src = audioCtx.createBufferSource(); src.buffer = take.buffer;
      src.connect(masterGain); src.start();
    };
    row.querySelector('[data-vb-take-del]').onclick = () => soVbDeleteTake(layer, take);
  });
}
/* ---------- lyrics ---------- */
function soVbLyricLines() {
  return (soVb.lyrics || '').split('\n').map(s => s.trim()).filter(Boolean);
}
function soVbLyricActiveAt(pos) {
  const lines = soVbLyricLines();
  if (!lines.length) return -1;
  const times = soVb.lyricTimes || [];
  if (times.some(t => typeof t === 'number')) {
    let active = -1;
    lines.forEach((_, i) => { if (typeof times[i] === 'number' && pos >= times[i]) active = i; });
    return active;
  }
  return Math.min(lines.length - 1, Math.floor(pos * lines.length));
}
function soVbRenderLyrics() {
  const wrap = $('#soVbLyricLines');
  if (!wrap) return;
  const lines = soVbLyricLines();
  wrap.innerHTML = lines.map((line, i) =>
    '<div data-vb-line="' + i + '" class="px-2.5 py-1.5 rounded-lg text-sm text-zinc-400">' + soEsc(line) + '</div>').join('');
  soVbLyricHighlight();
}
function soVbLyricHighlight(pos) {
  const wrap = $('#soVbLyricLines');
  if (!wrap) return -1;
  const active = soVbLyricActiveAt(typeof pos === 'number' ? pos : soVbLoopPos());
  wrap.querySelectorAll('[data-vb-line]').forEach(el => {
    const on = +el.dataset.vbLine === active;
    el.className = 'px-2.5 py-1.5 rounded-lg text-sm ' + (on ? 'bg-emerald-900/50 text-emerald-200 font-medium' : 'text-zinc-400');
  });
  return active;
}
/* ---------- test / debug API ---------- */
SO.vocal = {
  state: () => ({
    layers: soVb.layers.map(l => ({ id: l.id, name: l.name, kind: l.kind, steps: l.steps,
      mute: l.mute, solo: l.solo, vol: l.vol, pan: l.pan, preset: l.preset,
      takes: l.takes.length, comp: Object.assign({}, l.comp) })),
    recording: soVb.recording, keeperOn: soVb.keeperOn, latencyMs: soVb.latencyMs,
    chain: Object.assign({}, soVb.chain), print: soVb.print,
  }),
  addLayer: kind => soVbAddLayer(kind).id,
  removeLayer: soVbRemoveLayer,
  layer: id => soVbLayer(id),
  addTake: (layerId, buffer, name) => {
    const layer = soVbLayer(layerId) || soVbLead();
    const take = { id: 'vb' + soUid(), name: name || ('Take ' + (layer.takes.length + 1)),
      buffer, bpm, bars: patternLengthBars, created: Date.now() };
    soVbPushHistory('Record take');
    layer.takes.push(take);
    soVbRegisterTake(take);
    if (layer.takes.length === 1) for (let bar = 0; bar < patternLengthBars; bar++) layer.comp[bar] = take.id;
    soVbStoreTake(take, layer.id);
    soVbInvalidate(); soVbPersist(); soVbRenderLayers();
    return take.id;
  },
  compAssign: (layerId, bar, takeId) => {
    const layer = soVbLayer(layerId);
    soVbPushHistory('Comp');
    if (takeId) layer.comp[bar] = takeId; else delete layer.comp[bar];
    soVbInvalidate(); soVbPersist(); soVbRenderLayers();
  },
  undo: soVbUndo,
  redo: soVbRedo,
  history: () => ({ undo: soVbUndoStack.map(e => e.label), redo: soVbRedoStack.map(e => e.label) }),
  deleteTake: (layerId, takeId) => {
    const layer = soVbLayer(layerId);
    const take = layer && layer.takes.find(t => t.id === takeId);
    if (take) soVbDeleteTake(layer, take);
  },
  clearLayerTakes: id => { const l = soVbLayer(id); if (l) soVbClearLayerTakes(l); },
  clearAll: soVbClearAll,
  waveSelectTake: soVbWaveSelectTake,
  waveSelectKeeper: soVbWaveSelectKeeper,
  waveState: () => ({ sel: Object.assign({}, soVbWaveSel), view: Object.assign({}, soVbWaveView),
    seek: soVbWaveSeek, pos: soVbWavePosSec(), playing: !!soVbWavePlay,
    title: (document.querySelector('#soVbWaveTitle') || {}).textContent || '' }),
  wavePlayFrom: soVbWavePlayFrom,
  waveStop: soVbWaveStop,
  waveZoom: soVbWaveZoom,
  layerBuffer: id => soVbLayerBuffer(soVbLayer(id), audioCtx),
  renderMix: print => soVbRenderMix(print),
  renderLayerPrint: id => soVbRenderLayerPrint(soVbLayer(id)),
  exportMix: toSamples => soVbExportMix(toSamples),
  exportLayers: () => soVbExportLayers(),
  recordToggle: soVbRecordToggle,
  keeperToggle: soVbKeeperToggle,
  micStart: soVbMicStart,
  micStop: soVbMicStop,
  slicePass: soVbSlicePass,
  harmonyBuffer: (buf, steps) => soVbHarmonyBuffer(buf, steps, audioCtx),
  buildChain: (ctx, cfg, curve) => soVbBuildChain(ctx, cfg, curve),
  applyPreset: soVbApplyPreset,
  setChain: patch => { Object.assign(soVb.chain, patch); soVbChainChanged(); },
  setLyrics: (text, times) => { soVb.lyrics = text; soVb.lyricTimes = times || []; const ta = $('#soVbLyrics'); if (ta) ta.value = text; soVbPersist(); soVbRenderLyrics(); },
  lyricActiveAt: soVbLyricActiveAt,
  lyricHighlight: soVbLyricHighlight,
  loopPos: soVbLoopPos,
  loopDur: soVbLoopDur,
  wavBlob: soVbWavBlob,
};


/* ================= 15. Project manager =================
   Named projects in BeatForgeDB ('proj:<id>' records + 'proj-index').
   A project captures everything Save captured before (host pattern/
   piano/buffers/plugin chains + extension samples/voices/bend/play/
   boards) plus key/scale/sections/offbeat/mixer, stay-in-key, ambient,
   fretboard, DJ settings, auto tune, and the Vocal Booth (layers,
   comp, chain, lyrics, take PCM — scoped per project). The old single
   'autosave' + 'autosave-so' slots migrate into a named project on
   first run and keep being written on Save for compatibility.
   Export = one .soundingout.json file, audio as base64 Float32. */
let soProjIndex = null;      // {currentId, projects:[{id,name,created,modified,size}]}
let soProjDirty = false;
let soProjLoadedId = null;  // project actually on screen this session
let soProjSavedHash = '';
function soProjDbGet(key) {
  return dbPromise.then(db => new Promise(res => {
    const rq = db.transaction('projects').objectStore('projects').get(key);
    rq.onsuccess = () => res(rq.result || null); rq.onerror = () => res(null);
  }));
}
function soProjDbPut(key, val) {
  return dbPromise.then(db => new Promise(res => {
    const tx = db.transaction('projects', 'readwrite');
    tx.objectStore('projects').put(val, key);
    tx.oncomplete = res; tx.onerror = res;
  }));
}
function soProjDbDel(key) {
  return dbPromise.then(db => new Promise(res => {
    const tx = db.transaction('projects', 'readwrite');
    tx.objectStore('projects').delete(key);
    tx.oncomplete = res; tx.onerror = res;
  }));
}
function soProjCurrent() {
  if (!soProjIndex || !soProjIndex.currentId) return null;
  return soProjIndex.projects.find(p => p.id === soProjIndex.currentId) || null;
}
function soProjBufSer(buf) {
  if (!buf) return null;
  const channels = [];
  for (let c = 0; c < buf.numberOfChannels; c++) channels.push(buf.getChannelData(c).slice(0));
  return { sr: buf.sampleRate, channels };
}
function soProjBufDeser(sb) {
  if (!sb || !sb.channels || !sb.channels.length) return null;
  const chans = sb.channels.map(ch => ch instanceof Float32Array ? ch : new Float32Array(ch));
  const buf = audioCtx.createBuffer(chans.length, chans[0].length, sb.sr);
  chans.forEach((d, c) => buf.copyToChannel(d, c));
  return buf;
}
async function soProjCaptureBooth() {
  const layers = soVb.layers.map(l => Object.assign({}, l, { takes: undefined, _render: undefined }));
  const takes = [];
  for (const layer of soVb.layers) {
    for (const t of layer.takes) {
      let channels = null, sr = 48000;
      if (t.buffer) { const s = soProjBufSer(t.buffer); channels = s.channels; sr = s.sr; }
      else if (t.raw) { channels = t.raw.channels.map(c => c.slice(0)); sr = t.raw.sr; }
      if (channels) takes.push({ id: t.id, layerId: layer.id, name: t.name, bpm: t.bpm,
        bars: t.bars, created: t.created, sr, channels });
    }
  }
  return {
    settings: { countIn: soVb.countIn, loopRec: soVb.loopRec, monitor: false, guide: soVb.guide,
      print: soVb.print, punchOn: soVb.punchOn, punchIn: soVb.punchIn, punchOut: soVb.punchOut,
      nudgeMs: soVb.nudgeMs, recLayerId: soVb.recLayerId },
    chain: Object.assign({}, soVb.chain),
    lyrics: soVb.lyrics, lyricTimes: soVb.lyricTimes.slice(),
    layers, takes,
  };
}
async function soProjCapture() {
  const serializedBuffers = {};
  for (const id in customBuffers) serializedBuffers[id] = soProjBufSer(customBuffers[id]);
  const instSer = {};
  for (const id in soInstBuffers) instSer[id] = soProjBufSer(soInstBuffers[id]);
  const sampleBuffers = {};
  soSamples.forEach(s => { if (s.buffer) sampleBuffers[s.id] = soProjBufSer(s.buffer); });
  const mixer = {};
  for (const id in tracks) {
    const t = tracks[id];
    if (t.gain) mixer[id] = { gain: t.gain.gain.value, pan: t.panner.pan.value,
      eqLow: t.eqLow.gain.value, eqMid: t.eqMid.gain.value, eqHigh: t.eqHigh.gain.value,
      mute: !!t.mute, solo: !!t.solo, sendRev: t.sendRev || 0, sendDel: t.sendDel || 0 };
  }
  return {
    host: {
      bpm, swing, pattern: JSON.parse(JSON.stringify(pattern)), sounds: sounds.slice(),
      pianoPattern: JSON.parse(JSON.stringify(pianoPattern)),
      customBuffers: serializedBuffers,
      chains: Object.fromEntries(Object.entries(tracks).map(([id, t]) => [id,
        (t.plugins || []).map((p, i) => p ? { key: p.key,
          params: Object.fromEntries((t.pluginNodes[i] && t.pluginNodes[i]._bf ? t.pluginNodes[i]._bf.params : [])
            .map(pp => [pp.id, t.pluginNodes[i].parameters.get(pp.id).value])) } : null)])),
    },
    ext: {
      meta: soSamples.map(s => ({ id: s.id, name: s.name, dur: s.dur, kind: s.kind, target: s.target,
        offset: s.offset, length: s.length, gain: s.gain, rootNote: s.rootNote, fadeIn: s.fadeIn || 0, fadeOut: s.fadeOut || 0, reverse: !!s.reverse, pitchSemi: s.pitchSemi || 0, loop: !!s.loop })),
      instBuffers: instSer, sampleBuffers,
      voices: Object.assign({}, soTrackVoices),
      bend: soBendSerialize(), play: soPlaySerialize(), boards: soBoardsSerialize(),
    },
    extra: {
      timeSig, patternLengthBars,
      offbeat: { enabled: offbeat.enabled, sig: offbeat.sig, steps: offbeat.steps,
        track: offbeat.track, pattern: offbeat.pattern.slice() },
      sections: { enabled: sections.enabled, active: sections.active, bars: sections.bars.slice() },
      key: soKeyRoot, scale: $('#scale') ? $('#scale').value : 'Chromatic',
      littleHands: soLittleHands, stayInKey: soStayInKey,
      ambient: Object.assign({}, soAmbient, { on: false }),
      fret: Object.assign({}, soFret), dj: JSON.parse(JSON.stringify(soDjSettings)), band: JSON.parse(JSON.stringify(soBand)),
      tune: Object.assign({}, soTune), mixer,
      timeline: soTlSerialize(),
      tracks: soTtSerialize(),
      library: { presets: JSON.parse(JSON.stringify(soLib.presets)) },
      trackModes: JSON.parse(JSON.stringify(soTrackModes)),
      rig: { board: JSON.parse(JSON.stringify(soGt.board)), presets: JSON.parse(JSON.stringify(soGt.presets)) },
      projectClips: JSON.parse(JSON.stringify(projectClips)),
      arrangement: JSON.parse(JSON.stringify(arrangement)),
    },
    booth: await soProjCaptureBooth(),
  };
}
function soProjSize(data) {
  let n = 0;
  const walk = v => {
    if (!v || typeof v !== 'object') return;
    if (v instanceof Float32Array) { n += v.byteLength; return; }
    if (Array.isArray(v)) { v.forEach(walk); return; }
    Object.values(v).forEach(walk);
  };
  walk(data);
  try { n += JSON.stringify(data, (k, v) => v instanceof Float32Array ? 0 : v).length; } catch (e) {}
  return n;
}
function soProjFmtSize(n) {
  if (!n) return '';
  return n > 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB';
}
async function soProjApplyBooth(booth) {
  if (!booth) booth = { layers: [], takes: [], chain: null, lyrics: '', lyricTimes: [], settings: {} };
  soVbWaveStop(); soVbKeeperStop();
  soVbUndoStack = []; soVbRedoStack = [];
  soVbTakeRegistry.clear();
  const layers = (booth.layers && booth.layers.length) ? booth.layers.map(l =>
    Object.assign({}, l, { takes: [], _render: null })) :
    [{ id: 'lead', name: 'Lead', kind: 'lead', steps: 0, detune: 0, delayMs: 0, voices: 6,
      mute: false, solo: false, vol: 0.9, pan: 0, preset: 'pop', takes: [], comp: {}, collapsed: false }];
  soVb.layers = layers;
  /* rewrite booth IndexedDB with this project's takes */
  try {
    const db = await soVbOpenDb();
    await new Promise(res => {
      const tx = db.transaction('takes', 'readwrite');
      tx.objectStore('takes').clear();
      tx.oncomplete = res; tx.onerror = res;
    });
  } catch (e) {}
  for (const row of (booth.takes || [])) {
    const layer = soVbLayer(row.layerId) || soVbLead();
    if (!layer) continue;
    const chans = row.channels.map(ch => ch instanceof Float32Array ? ch : new Float32Array(ch));
    const take = { id: row.id, name: row.name, bpm: row.bpm, bars: row.bars, created: row.created,
      raw: { sr: row.sr, channels: chans }, buffer: null };
    layer.takes.push(take);
    soVbRegisterTake(take);
    soVbStoreTake({ id: row.id, name: row.name, bpm: row.bpm, bars: row.bars, created: row.created,
      buffer: { numberOfChannels: chans.length, sampleRate: row.sr,
        getChannelData: c => chans[c] } }, layer.id);
  }
  soVb.layers.forEach(l => l.takes.sort((a, b) => a.created - b.created));
  if (booth.chain) soVb.chain = Object.assign({}, booth.chain);
  soVb.lyrics = booth.lyrics || '';
  soVb.lyricTimes = booth.lyricTimes || [];
  soVb.lyricTapNext = 0;
  const s = booth.settings || {};
  ['countIn', 'loopRec', 'guide', 'print', 'punchOn', 'punchIn', 'punchOut', 'nudgeMs'].forEach(k => {
    if (s[k] !== undefined) soVb[k] = s[k];
  });
  soVb.monitor = false;
  soVb.recLayerId = soVbLayer(s.recLayerId) ? s.recLayerId : 'lead';
  soVbWaveSel = { kind: 'keeper' }; soVbWaveView = { start: 0, dur: 1 }; soVbWaveSeek = 0;
  soVbInvalidate(); soVbPersist();
  soVbMaterialize();
  soVbSyncChainUi();
  const ta = $('#soVbLyrics'); if (ta) ta.value = soVb.lyrics;
  [['#soVbCountIn', soVb.countIn], ['#soVbLoopRec', soVb.loopRec], ['#soVbGuide', soVb.guide],
   ['#soVbPunch', soVb.punchOn], ['#soVbPrint', soVb.print], ['#soVbMonitor', false]]
    .forEach(([sel, on]) => { const el = $(sel); if (el) soVbPaintToggle(el, on); });
  soVbRenderLayers(); soVbRenderLyrics(); soVbHistoryUi();
}
async function soProjApply(data) {
  await initAudio();
  const host = data.host || {}, ext = data.ext || {}, extra = data.extra || {};
  if (typeof host.bpm === 'number') { bpm = host.bpm; const b = $('#bpm'); if (b) b.value = bpm; }
  if (typeof host.swing === 'number') { swing = host.swing; const s = $('#swing'); if (s) s.value = swing; }
  if (Array.isArray(host.pattern)) pattern = host.pattern;
  if (Array.isArray(host.sounds)) sounds = host.sounds;
  if (Array.isArray(host.pianoPattern)) pianoPattern = host.pianoPattern;
  customBuffers = {};
  for (const id in (host.customBuffers || {})) {
    const buf = soProjBufDeser(host.customBuffers[id]);
    if (buf) customBuffers[id] = buf;
  }
  if (typeof extra.timeSig === 'number') { timeSig = extra.timeSig; const t = $('#timeSig'); if (t) t.value = String(timeSig); }
  if (typeof extra.patternLengthBars === 'number') {
    patternLengthBars = extra.patternLengthBars;
    const sl = $('#seqLength'), pl = $('#pianoLength');
    if (sl) sl.value = String(patternLengthBars);
    if (pl) pl.value = String(patternLengthBars);
  }
  if (extra.offbeat) {
    offbeat.enabled = !!extra.offbeat.enabled;
    if (extra.offbeat.sig && OFFBEAT_SIGS[extra.offbeat.sig]) {
      offbeat.sig = extra.offbeat.sig; offbeat.steps = OFFBEAT_SIGS[extra.offbeat.sig];
    }
    if (typeof extra.offbeat.track === 'number') offbeat.track = extra.offbeat.track;
    if (Array.isArray(extra.offbeat.pattern)) offbeat.pattern = extra.offbeat.pattern.slice(0, 32);
    if (typeof renderOffbeat === 'function') renderOffbeat();
  }
  if (extra.sections) {
    sections.enabled = !!extra.sections.enabled;
    sections.active = extra.sections.active || 0;
    if (Array.isArray(extra.sections.bars)) sections.bars = extra.sections.bars.slice();
    if (typeof renderSections === 'function') renderSections();
  }
  if (typeof extra.key === 'number') { soKeyRoot = extra.key; const k = $('#soKey'); if (k) k.value = String(soKeyRoot); }
  if (extra.scale && SO_SCALES[extra.scale]) { const sc = $('#scale'); if (sc) sc.value = extra.scale; }
  if (typeof extra.littleHands === 'boolean' && extra.littleHands !== soLittleHands) soSetLittleHands(extra.littleHands);
  if (extra.stayInKey) soSetStayInKey(extra.stayInKey);
  if (extra.ambient) { Object.assign(soAmbient, extra.ambient); soAmbient.on = false; soAmbientPersist(); }
  if (extra.fret) { Object.assign(soFret, extra.fret); soFretPersist(); if (typeof soFretRender === 'function') soFretRender(); }
  if (extra.band) { for (const k in soBand) if (extra.band[k]) Object.assign(soBand[k], extra.band[k]); soBandPersist(); if (typeof soBandRender === 'function') soBandRender(); }
  if (extra.dj) { soDjSettings = extra.dj; try { localStorage.setItem('so-dj', JSON.stringify(soDjSettings)); } catch (e) {} }
  if (extra.tune) { Object.assign(soTune, extra.tune); try { localStorage.setItem('so-autotune', JSON.stringify(soTune)); } catch (e) {} }
  soTlLoad(extra.timeline || null);
  soTtLoad(extra.tracks || null);
  if (extra.library && Array.isArray(extra.library.presets)) {
    extra.library.presets.forEach(pr => {
      if (pr && pr.id && !soLib.presets.some(x => x.id === pr.id)) soLib.presets.push(pr);
    });
    soLibPersist(); soVoicePickerRefresh();
  }
  if (extra.trackModes) SO.trackModes.load(extra.trackModes);
  if (extra.rig) {
    if (Array.isArray(extra.rig.board) && extra.rig.board.length) soGt.board = extra.rig.board;
    if (Array.isArray(extra.rig.presets)) soGt.presets = extra.rig.presets;
    soGtPersist(); if (soGtInput) soGtRebuild();
  }
  projectClips = extra.projectClips || {};
  arrangement = extra.arrangement || [];
  /* samples + voices + bend/play/boards */
  soInstBuffers = {};
  for (const id in (ext.instBuffers || {})) {
    const buf = soProjBufDeser(ext.instBuffers[id]);
    if (buf) soInstBuffers[id] = buf;
  }
  const sampleBufs = {};
  for (const id in (ext.sampleBuffers || {})) sampleBufs[id] = soProjBufDeser(ext.sampleBuffers[id]);
  soSamples = [];
  (ext.meta || []).forEach(m => {
    const s = Object.assign({}, m, { buffer: sampleBufs[m.id] || null });
    if (!s.buffer && m.kind === 'drum' && m.target && customBuffers[m.target]) s.buffer = customBuffers[m.target];
    if (!s.buffer && m.kind === 'inst' && m.target && soInstBuffers[m.target]) s.buffer = soInstBuffers[m.target];
    if (s.buffer) soSamples.push(s);
  });
  if (ext.voices) for (const id of SO_SYNTH_IDS) {
    soTrackVoices[id] = SO_VOICE_BY_ID[ext.voices[id]] ? ext.voices[id] : SO_TRACK_DEFAULT_VOICE[id];
  }
  soPersistVoices();
  const vsel = $('#soVoice'); if (vsel) vsel.value = soTrackVoices[currentPianoTrack];
  soBendLoad(ext.bend || {});
  soPlayLoad(ext.play || { magic: { on: false }, arp: {}, auto: { density: 0.5, tracks: {} } });
  soBoardsLoad(ext.boards || {});
  /* mixer */
  if (extra.mixer) for (const id in extra.mixer) {
    const t = tracks[id], m = extra.mixer[id];
    if (!t || !t.gain) continue;
    t.gain.gain.value = m.gain; t.panner.pan.value = m.pan;
    t.eqLow.gain.value = m.eqLow; t.eqMid.gain.value = m.eqMid; t.eqHigh.gain.value = m.eqHigh;
    t.mute = !!m.mute; t.solo = !!m.solo; t.sendRev = m.sendRev || 0; t.sendDel = m.sendDel || 0;
  }
  /* plugin chains: clear slots the project doesn't use, load the rest */
  for (const [id, chain] of Object.entries(host.chains || {})) {
    const t = tracks[id];
    if (!t) continue;
    for (let i = 0; i < chain.length; i++) {
      const c = chain[i];
      if (c && c.key) {
        if (!t.plugins[i] || t.plugins[i].key !== c.key) await loadBuiltIn(id, i, c.key);
        if (c.params && t.pluginNodes[i]) {
          for (const pid in c.params) {
            const param = t.pluginNodes[i].parameters.get(pid);
            if (param) param.value = c.params[pid];
          }
        }
      } else if (t.pluginNodes[i]) {
        try { t.pluginNodes[i].disconnect(); } catch (e) {}
        t.pluginNodes[i] = null; t.plugins[i] = null;
        if (typeof rebuildTrackChain === 'function') rebuildTrackChain(id);
      }
    }
  }
  await soProjApplyBooth(data.booth);
  renderSequencer(); drawPianoNotes(); renderMixer(); renderPiano(); renderChordBar(); renderSampleList();
  if (typeof updateMixerSlots === 'function') updateMixerSlots();
  if (typeof updatePluginRack === 'function') updatePluginRack();
}
function soProjHash() {
  try {
    return JSON.stringify({
      bpm, swing, pattern, sounds, pianoPattern, timeSig, patternLengthBars,
      offbeat, sections, key: soKeyRoot, scale: $('#scale') ? $('#scale').value : '',
      voices: soTrackVoices, bend: soBendSerialize(), play: soPlaySerialize(), boards: soBoardsSerialize(), timeline: soTlSerialize(), tracks: soTtSerializeMeta(),
      samples: soSamples.map(s => [s.id, s.kind, s.target]),
      custom: Object.keys(customBuffers), inst: Object.keys(soInstBuffers),
      booth: { layers: soVb.layers.map(l => [l.id, l.kind, l.comp, l.takes.map(t => t.id), l.mute, l.solo, l.vol, l.pan, l.preset]),
        chain: soVb.chain, lyrics: soVb.lyrics },
    });
  } catch (e) { return ''; }
}
function soProjDirtyUi() {
  const cur = soProjCurrent();
  const nameEl = $('#soProjName');
  if (nameEl) nameEl.textContent = (cur ? cur.name : 'Untitled') + (soProjDirty ? ' •' : '');
  const saveBtn = $('#savePreset');
  if (saveBtn) saveBtn.textContent = soProjDirty ? 'Save •' : 'Save';
}
function soProjMarkSaved() {
  soProjSavedHash = soProjHash();
  soProjDirty = false;
  soProjDirtyUi();
}
async function soProjSaveIndex() { await soProjDbPut('proj-index', soProjIndex); }
async function soProjWriteRecord(meta, data) {
  meta.modified = Date.now();
  meta.size = soProjSize(data);
  await soProjDbPut('proj:' + meta.id, { id: meta.id, name: meta.name, created: meta.created,
    modified: meta.modified, data });
  await soProjSaveIndex();
}
async function soProjSaveCurrent() {
  let cur = soProjCurrent();
  if (cur && soProjLoadedId !== cur.id &&
      !confirm(cur.name + " isn't open. Overwrite it with what's on screen?")) return null;
  const data = await soProjCapture();
  if (!cur) {
    cur = { id: 'p' + soUid(), name: 'Untitled', created: Date.now(), modified: Date.now(), size: 0 };
    soProjIndex.projects.push(cur);
    soProjIndex.currentId = cur.id;
  }
  await soProjWriteRecord(cur, data);
  soProjLoadedId = cur.id;
  /* keep legacy slots in sync */
  try { await saveProjectDB(); await soSaveExtension(); } catch (e) {}
  soProjMarkSaved();
  soProjRenderList();
  toast('Saved ' + cur.name);
  return cur;
}
async function soProjSaveAs() {
  const cur = soProjCurrent();
  const name = prompt('Project name', cur ? cur.name + ' copy' : 'Untitled');
  if (!name || !name.trim()) return null;
  const meta = { id: 'p' + soUid(), name: name.trim(), created: Date.now(), modified: Date.now(), size: 0 };
  soProjIndex.projects.push(meta);
  soProjIndex.currentId = meta.id;
  const data = await soProjCapture();
  await soProjWriteRecord(meta, data);
  soProjLoadedId = meta.id;
  try { await saveProjectDB(); await soSaveExtension(); } catch (e) {}
  soProjMarkSaved();
  soProjRenderList();
  toast('Saved ' + meta.name);
  return meta;
}
function soProjConfirmDiscard(action) {
  if (!soProjDirty) return true;
  return confirm('Unsaved changes. ' + action + ' anyway?');
}
async function soProjOpen(id) {
  const meta = soProjIndex.projects.find(p => p.id === id);
  if (!meta) return false;
  if (soProjLoadedId === id && !soProjDirty) { soProjClosePanel(); return true; }
  if (!soProjConfirmDiscard('Open ' + meta.name)) return false;
  const rec = await soProjDbGet('proj:' + id);
  if (!rec || !rec.data) { toast('Project data missing'); return false; }
  const inJam = typeof SOJ !== 'undefined' && SOJ.session && SOJ.mode === 'live';
  await soProjApply(rec.data);
  soProjIndex.currentId = id;
  soProjLoadedId = id;
  await soProjSaveIndex();
  soProjMarkSaved();
  soProjRenderList();
  soProjClosePanel();
  toast('Opened ' + meta.name);
  if (inJam) {
    /* loaded music syncs to the room; samples/takes stay local */
    if (typeof soJamPublishMusic === 'function') soJamPublishMusic();
    toast('Jam: music synced to room. Samples and vocal takes stay on this device.');
  }
  return true;
}
async function soProjNew() {
  if (!soProjConfirmDiscard('Start a new project')) return false;
  const blank = {
    host: { bpm: 140, swing: 8, pattern: Array(15).fill(0).map(() => Array(128).fill(0)),
      sounds: Array(15).fill(0), pianoPattern: [], customBuffers: {}, chains: {} },
    ext: { meta: [], instBuffers: {}, sampleBuffers: {},
      voices: Object.assign({}, SO_TRACK_DEFAULT_VOICE), bend: {},
      play: { magic: { on: false, type: 'auto' }, arp: {}, auto: { density: 0.5, tracks: {} } },
      boards: {} },
    extra: { timeSig: 4, patternLengthBars: 1,
      offbeat: { enabled: false, sig: '3/4', steps: 12, track: 12, pattern: Array(32).fill(0) },
      sections: { enabled: false, active: 0, bars: [2, 2, 2] },
      key: 0, scale: 'Chromatic', littleHands: true, stayInKey: 'snap',
      ambient: { on: false, preset: 0, density: 0.42, bright: 0.55, space: 0.6, prog: [0, 4, 5, 3],
        layers: { pad: 1, melody: 1, bass: 1, air: 1 } },
      fret: { instrument: 'guitar', tuning: 'Standard', capo: 0, voice: 'steel',
        shape: [3, 2, 0, 0, 0, 3], record: false },
      dj: { cross: 0, curve: 'smooth', master: 0.9, decks: {} },
      tune: { amount: 0.8, speed: 0.7 }, mixer: {}, projectClips: {}, arrangement: [] },
    booth: null,
  };
  await soProjApply(blank);
  soProjIndex.currentId = null;
  soProjLoadedId = null;
  await soProjSaveIndex();
  soProjSavedHash = '';
  soProjDirty = false;
  soProjDirtyUi();
  soProjRenderList();
  soProjClosePanel();
  toast('New project');
  return true;
}
async function soProjDuplicate(id) {
  const meta = soProjIndex.projects.find(p => p.id === id);
  const rec = await soProjDbGet('proj:' + id);
  if (!meta || !rec) return;
  const copy = { id: 'p' + soUid(), name: meta.name + ' copy', created: Date.now(),
    modified: Date.now(), size: meta.size };
  soProjIndex.projects.push(copy);
  await soProjDbPut('proj:' + copy.id, { id: copy.id, name: copy.name, created: copy.created,
    modified: copy.modified, data: rec.data });
  await soProjSaveIndex();
  soProjRenderList();
  toast('Duplicated ' + meta.name);
}
async function soProjRename(id) {
  const meta = soProjIndex.projects.find(p => p.id === id);
  if (!meta) return;
  const name = prompt('Project name', meta.name);
  if (!name || !name.trim()) return;
  meta.name = name.trim();
  meta.modified = Date.now();
  const rec = await soProjDbGet('proj:' + id);
  if (rec) { rec.name = meta.name; rec.modified = meta.modified; await soProjDbPut('proj:' + id, rec); }
  await soProjSaveIndex();
  soProjDirtyUi();
  soProjRenderList();
}
async function soProjDelete(id) {
  const meta = soProjIndex.projects.find(p => p.id === id);
  if (!meta) return;
  if (!confirm('Delete project "' + meta.name + '"?')) return;
  soProjIndex.projects = soProjIndex.projects.filter(p => p.id !== id);
  if (soProjIndex.currentId === id) soProjIndex.currentId = null;
  await soProjDbDel('proj:' + id);
  await soProjSaveIndex();
  soProjDirtyUi();
  soProjRenderList();
  toast('Deleted ' + meta.name);
}
/* export / import: JSON with base64 Float32 audio */
function soProjEncode(v) {
  if (v instanceof Float32Array) {
    const bytes = new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
    let bin = '';
    for (let i = 0; i < bytes.length; i += 32768) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 32768));
    }
    return { __f32: btoa(bin) };
  }
  if (Array.isArray(v)) return v.map(soProjEncode);
  if (v && typeof v === 'object') {
    const out = {};
    for (const k in v) out[k] = soProjEncode(v[k]);
    return out;
  }
  return v;
}
function soProjDecode(v) {
  if (Array.isArray(v)) return v.map(soProjDecode);
  if (v && typeof v === 'object') {
    if (typeof v.__f32 === 'string') {
      const bin = atob(v.__f32);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      return new Float32Array(bytes.buffer);
    }
    const out = {};
    for (const k in v) out[k] = soProjDecode(v[k]);
    return out;
  }
  return v;
}
async function soProjExport(id) {
  const meta = id ? soProjIndex.projects.find(p => p.id === id) : soProjCurrent();
  let data, name;
  if (meta && (!soProjDirty || meta.id !== soProjIndex.currentId)) {
    const rec = await soProjDbGet('proj:' + meta.id);
    if (!rec) { toast('Project data missing'); return null; }
    data = rec.data; name = meta.name;
  } else {
    data = await soProjCapture();
    name = meta ? meta.name : 'Untitled';
  }
  const file = { format: 'sounding-out-project', version: 1, name,
    exported: new Date().toISOString(), data: soProjEncode(data) };
  const blob = new Blob([JSON.stringify(file)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name.replace(/[^\w\- ]+/g, '').trim().replace(/\s+/g, '-') + '.soundingout.json';
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  toast('Exported ' + name + ' (' + soProjFmtSize(blob.size) + ')');
  return blob.size;
}
async function soProjImportFile(file) {
  let parsed;
  try { parsed = JSON.parse(await file.text()); } catch (e) { toast('Not a project file'); return false; }
  if (!parsed || parsed.format !== 'sounding-out-project' || !parsed.data) {
    toast('Not a project file'); return false;
  }
  if (!soProjConfirmDiscard('Import and open')) return false;
  const data = soProjDecode(parsed.data);
  let name = (parsed.name || 'Imported').trim() || 'Imported';
  if (soProjIndex.projects.some(p => p.name === name)) name += ' imported';
  const meta = { id: 'p' + soUid(), name, created: Date.now(), modified: Date.now(), size: 0 };
  soProjIndex.projects.push(meta);
  await soProjWriteRecord(meta, data);
  soProjIndex.currentId = meta.id;
  await soProjSaveIndex();
  await soProjApply(data);
  soProjLoadedId = meta.id;
  soProjMarkSaved();
  soProjRenderList();
  soProjClosePanel();
  toast('Imported ' + name);
  return true;
}
/* ---------- panel UI ---------- */
function soProjClosePanel() {
  const p = $('#soProjPanel');
  if (p) p.classList.add('hidden');
}
function soProjRenderList() {
  const wrap = $('#soProjList');
  if (!wrap || !soProjIndex) return;
  const sorted = soProjIndex.projects.slice().sort((a, b) => b.modified - a.modified);
  if (!sorted.length) {
    wrap.innerHTML = '<div class="text-xs text-zinc-500 py-3">No saved projects yet. Save this one.</div>';
    return;
  }
  wrap.innerHTML = '';
  sorted.forEach(meta => {
    const row = document.createElement('div');
    const isCur = meta.id === soProjIndex.currentId;
    row.className = 'flex items-center gap-2 flex-wrap rounded-xl border px-3 py-2 ' +
      (isCur ? 'border-emerald-700 bg-emerald-950/30' : 'border-zinc-800 bg-zinc-900/50');
    const date = new Date(meta.modified).toLocaleDateString(undefined,
      { month: 'short', day: 'numeric' }) + ' ' +
      new Date(meta.modified).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
    row.innerHTML =
      '<div class="min-w-[120px] flex-1">' +
        '<div class="text-sm font-medium truncate">' + soEsc(meta.name) +
          (isCur ? ' <span class="text-[10px] text-emerald-400 uppercase">Current</span>' : '') + '</div>' +
        '<div class="text-[11px] text-zinc-500">' + date + (meta.size ? ' · ' + soProjFmtSize(meta.size) : '') + '</div>' +
      '</div>' +
      '<button data-p-open class="h-8 px-3 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-xs font-medium">Open</button>' +
      '<button data-p-dup class="h-8 px-2.5 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-xs">Duplicate</button>' +
      '<button data-p-rename class="h-8 px-2.5 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-xs">Rename</button>' +
      '<button data-p-export class="h-8 px-2.5 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-xs">Export</button>' +
      '<button data-p-del class="h-8 px-2.5 rounded-lg bg-zinc-900 hover:bg-red-950 border border-zinc-800 text-xs text-red-400">Delete</button>';
    wrap.appendChild(row);
    row.querySelector('[data-p-open]').onclick = () => soProjOpen(meta.id);
    row.querySelector('[data-p-dup]').onclick = () => soProjDuplicate(meta.id);
    row.querySelector('[data-p-rename]').onclick = () => soProjRename(meta.id);
    row.querySelector('[data-p-export]').onclick = () => soProjExport(meta.id);
    row.querySelector('[data-p-del]').onclick = () => soProjDelete(meta.id);
  });
}
async function soProjInit() {
  soProjIndex = await soProjDbGet('proj-index');
  if (!soProjIndex || !Array.isArray(soProjIndex.projects)) {
    soProjIndex = { currentId: null, projects: [] };
    /* migrate the old single autosave slot into a named project */
    const host = await soProjDbGet('autosave');
    const ext = await soProjDbGet('autosave-so');
    if (host || ext) {
      const data = {
        host: host || { bpm: 140, swing: 8, pattern: [], sounds: [], pianoPattern: [], customBuffers: {}, chains: {} },
        ext: ext || { meta: [], instBuffers: {}, voices: {}, bend: {}, play: null, boards: {} },
        extra: { key: soKeyRoot, scale: $('#scale') ? $('#scale').value : 'Chromatic',
          littleHands: soLittleHands, stayInKey: soStayInKey },
        booth: await soProjCaptureBooth(),
      };
      const meta = { id: 'p' + soUid(), name: 'My Project', created: Date.now(),
        modified: Date.now(), size: 0 };
      soProjIndex.projects.push(meta);
      soProjIndex.currentId = meta.id;
      await soProjWriteRecord(meta, data);
      toast('Saved work moved into My Project');
    } else {
      await soProjSaveIndex();
    }
  }
  /* boot state is the current project's legacy slot; mark it loaded
     so autosave and Save target it without a confirm */
  if (soProjIndex.currentId) {
    soProjLoadedId = soProjIndex.currentId;
    /* restore the current (autosaved) project on boot */
    try {
      const rec = await soProjDbGet('proj:' + soProjIndex.currentId);
      if (rec && rec.data) await soProjApply(rec.data);
    } catch (e) { console.warn('boot restore failed', e); }
  }
  soProjMarkSaved();
  soProjRenderList();
}
function soBuildProjects() {
  const saveBtn = $('#savePreset'), loadBtn = $('#loadPreset');
  if (!saveBtn || $('#soProjPanel')) return;
  saveBtn.textContent = 'Save';
  saveBtn.onclick = () => soProjSaveCurrent();
  if (loadBtn) {
    loadBtn.textContent = 'Projects';
    loadBtn.onclick = () => {
      const p = $('#soProjPanel');
      p.classList.toggle('hidden');
      soProjRenderList();
    };
  }
  const nameEl = document.createElement('span');
  nameEl.id = 'soProjName';
  nameEl.className = 'text-xs text-zinc-400 font-medium truncate max-w-[140px]';
  nameEl.textContent = 'Untitled';
  saveBtn.parentNode.insertBefore(nameEl, saveBtn);
  const panel = document.createElement('div');
  panel.id = 'soProjPanel';
  panel.className = 'hidden fixed inset-0 z-50 flex items-start sm:items-center justify-center p-3';
  panel.style.background = 'rgba(0,0,0,0.65)';
  panel.innerHTML =
    '<div class="w-full max-w-[640px] max-h-[92vh] overflow-auto rounded-2xl bg-zinc-950 border border-zinc-800 p-3 sm:p-4">' +
      '<div class="flex items-center gap-2 flex-wrap">' +
        '<h3 class="font-semibold">Projects</h3><div class="flex-1"></div>' +
        '<button id="soProjClose" class="h-8 w-8 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-sm" aria-label="Close">×</button>' +
      '</div>' +
      '<div class="flex items-center gap-2 flex-wrap mt-2.5">' +
        '<button id="soProjNew" class="h-8 px-3 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-xs font-medium">New</button>' +
        '<button id="soProjSave" class="h-8 px-3 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-medium">Save</button>' +
        '<button id="soProjSaveAs" class="h-8 px-3 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-xs font-medium">Save As</button>' +
        '<button id="soProjImport" class="h-8 px-3 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-xs font-medium">Import file</button>' +
        '<button id="soProjExportCur" class="h-8 px-3 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-xs font-medium">Export file</button>' +
        '<input id="soProjFile" type="file" accept=".json,application/json" class="hidden">' +
      '</div>' +
      '<div id="soProjList" class="mt-3 space-y-2"></div>' +
    '</div>';
  document.body.appendChild(panel);
  panel.addEventListener('click', e => { if (e.target === panel) soProjClosePanel(); });
  $('#soProjClose').onclick = soProjClosePanel;
  $('#soProjNew').onclick = () => soProjNew();
  $('#soProjSave').onclick = () => soProjSaveCurrent();
  $('#soProjSaveAs').onclick = () => soProjSaveAs();
  $('#soProjExportCur').onclick = () => soProjExport(null);
  const fileInput = $('#soProjFile');
  $('#soProjImport').onclick = () => fileInput.click();
  fileInput.onchange = e => {
    if (e.target.files[0]) soProjImportFile(e.target.files[0]);
    e.target.value = '';
  };
  panel.addEventListener('dragover', e => e.preventDefault());
  panel.addEventListener('drop', e => {
    e.preventDefault();
    const f = e.dataTransfer.files && e.dataTransfer.files[0];
    if (f) soProjImportFile(f);
  });
  document.addEventListener('keydown', e => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
      e.preventDefault();
      soProjSaveCurrent();
    }
  });
  setInterval(() => {
    if (!soProjIndex) return;
    const dirty = soProjHash() !== soProjSavedHash;
    if (dirty !== soProjDirty) { soProjDirty = dirty; soProjDirtyUi(); }
  }, 1200);
  soProjInit();
}
SO.projects = {
  list: () => soProjIndex ? soProjIndex.projects.map(p => Object.assign({}, p)) : [],
  current: () => { const c = soProjCurrent(); return c ? Object.assign({}, c) : null; },
  dirty: () => soProjDirty,
  save: soProjSaveCurrent,
  saveAs: soProjSaveAs,
  open: soProjOpen,
  newProject: soProjNew,
  duplicate: soProjDuplicate,
  rename: soProjRename,
  remove: soProjDelete,
  exportFile: soProjExport,
  importFile: soProjImportFile,
  capture: soProjCapture,
  apply: soProjApply,
};

/* ================= 14. Multi-touch drum kit =================
   Performance pads + kit layout, modifiable pieces, loop recorder.
   Pads play built-in drum sounds (through their mixer channels) or
   Samples-panel samples. Velocity from hit position (center = hard)
   and contact size where the device reports it. Closed hat chokes a
   ringing open-hat sample. Loop recorder captures live hits over
   N bars, quantizes to the 16th grid (swing-aware), overdubs in
   layers with undo, plays back through the scheduler so it syncs
   and stops with the transport, and can write into the pattern. */
const SO_KIT_COLORS = ['#f43f5e', '#06b6d4', '#eab308', '#f97316', '#8b5cf6', '#10b981', '#ef4444', '#3b82f6', '#ec4899', '#84cc16', '#f59e0b', '#a1a1aa'];
const SO_KIT_DEFAULT = [
  ['Kick', 'kick'], ['Snare', 'snare'], ['C Hat', 'chat'], ['O Hat', 'ohat'],
  ['Clap', 'clap'], ['Tom', 'tom'], ['Crash', 'crash'], ['Ride', 'ride'],
  ['Perc', 'perc'], ['C-Bell', 'cowbell'], ['Shaker', 'shaker'], ['Rim', 'rim'],
];
let soKit = { view: 'pads', pads: null, presets: {}, bars: 1, quantize: '16', countIn: false };
try { Object.assign(soKit, JSON.parse(localStorage.getItem('so-kit') || '{}')); } catch (e) {}
if (!Array.isArray(soKit.pads) || !soKit.pads.length) {
  soKit.pads = SO_KIT_DEFAULT.map(([name, sound], i) => ({
    id: 'pad' + i, name, sound: 'drum:' + sound, color: SO_KIT_COLORS[i % SO_KIT_COLORS.length], size: 'M',
  }));
}
let soKitEdit = false, soKitEditId = null;
const soKitHitLog = [];
const soKitActiveSrc = {}; // padId -> {src, gain} for choke
let soKitLoop = { layers: [], recording: false, recStart: 0, recLayer: null, countInUntil: 0 };
function soKitPersist() { try { localStorage.setItem('so-kit', JSON.stringify(soKit)); } catch (e) {} }
function soKitTrackIdx(drumId) { return trackDefs.findIndex(t => t.id === drumId); }
function soKitPadSoundLabel(pad) {
  if (pad.sound.startsWith('sample:')) {
    const s = (typeof soSamples !== 'undefined' ? soSamples : []).find(x => x.id === pad.sound.slice(7));
    return s ? s.name : 'Sample (missing)';
  }
  const d = trackDefs.find(t => t.id === pad.sound.slice(5));
  return d ? d.name : pad.sound;
}
async function soKitHit(pad, vel, when) {
  await initAudio();
  // initAudio sets audioCtx before tracks exist (worklet await) — a
  // simultaneous multi-touch first hit must wait for the mixer channels
  for (let i = 0; i < 150 && !(typeof tracks !== 'undefined' && tracks.kick); i++) {
    await new Promise(r => setTimeout(r, 20));
  }
  const time = when || audioCtx.currentTime;
  if (!when) vel = soDynVel(vel == null ? 0.9 : vel); // live hits only; loop playback keeps recorded velocity
  vel = soClamp(vel == null ? 0.9 : vel, 0.05, 1);
  // choke: closed hat stops a ringing open-hat sample (and vice versa)
  const chokePairs = { chat: 'ohat', ohat: 'chat' };
  const drumId = pad.sound.startsWith('drum:') ? pad.sound.slice(5) : null;
  if (drumId && chokePairs[drumId]) {
    for (const other of soKit.pads) {
      if (other.sound === 'drum:' + chokePairs[drumId] && soKitActiveSrc[other.id]) {
        try { soKitActiveSrc[other.id].gain.gain.setTargetAtTime(0.001, time, 0.01); soKitActiveSrc[other.id].src.stop(time + 0.05); } catch (e) {}
        delete soKitActiveSrc[other.id];
      }
    }
  }
  if (pad.sound.startsWith('sample:')) {
    const s = (typeof soSamples !== 'undefined' ? soSamples : []).find(x => x.id === pad.sound.slice(7));
    if (s && s.buffer) {
      const src = audioCtx.createBufferSource(); src.buffer = s.buffer;
      const g = audioCtx.createGain(); g.gain.value = vel;
      src.connect(g); g.connect(masterGain); src.start(time);
      soKitActiveSrc[pad.id] = { src, gain: g };
    } else { toast('Sample missing — re-import it'); return false; }
  } else if (drumId) {
    const ti = soKitTrackIdx(drumId);
    if (ti < 0) return false;
    playSound(ti, time, sounds[ti] || 0, vel);
  }
  soKitHitLog.push({ pad: pad.id, name: pad.name, sound: pad.sound, vel: Math.round(vel * 100) / 100 });
  if (soKitHitLog.length > 300) soKitHitLog.splice(0, soKitHitLog.length - 300);
  soKitFlash(pad.id);
  if (soKitLoop.recording && !when) soKitLoopCapture(pad, vel);
  return true;
}
function soKitFlash(padId) {
  document.querySelectorAll('[data-kit-pad="' + padId + '"]').forEach(el => {
    el.classList.add('so-kit-lit');
    clearTimeout(el._litT);
    el._litT = setTimeout(() => el.classList.remove('so-kit-lit'), 130);
  });
}
/* ---- loop recorder ---- */
function soKitStepDur() { return 60 / bpm / 4; }
function soKitLoopSteps() { return soKit.bars * 16; }
async function soKitLoopRecord() {
  await initAudio();
  if (soKitLoop.recording) { soKitLoopStopRecord(); return; }
  if (!isPlaying) { const pb = $('#playBtn'); if (pb) pb.click(); }
  const barDur = soKitStepDur() * 16;
  const now = audioCtx.currentTime;
  // align loop start to the next bar boundary of the running transport
  const stepsIn = (typeof currentStep === 'number' ? currentStep : 0) % 16;
  let start = now + (16 - stepsIn) * soKitStepDur();
  if (soKit.countIn) {
    for (let i = 0; i < 4; i++) {
      const t = start - barDur + i * soKitStepDur() * 4;
      if (t > now) { const ti = soKitTrackIdx('clave'); if (ti >= 0) playSound(ti, t, 0, i === 0 ? 0.9 : 0.55); }
    }
    toast('Count-in…');
  }
  soKitLoop.recording = true;
  soKitLoop.recStart = start;
  soKitLoop.recLayer = [];
  soKitLoopUi();
  const totalMs = (start - now + soKit.bars * barDur) * 1000;
  soKitLoop._stopT = setTimeout(() => soKitLoopStopRecord(), totalMs);
}
function soKitLoopCapture(pad, vel) {
  if (!audioCtx) return;
  const loopDur = soKitLoopSteps() * soKitStepDur();
  let off = audioCtx.currentTime - soKitLoop.recStart;
  if (off < -0.05) return; // count-in hits don't record
  off = ((off % loopDur) + loopDur) % loopDur;
  let stepF = off / soKitStepDur();
  let step;
  if (soKit.quantize === '16') {
    step = Math.round(stepF) % soKitLoopSteps();
  } else {
    step = Math.floor(stepF) % soKitLoopSteps();
  }
  soKitLoop.recLayer.push({ pad: pad.id, sound: pad.sound, step, stepF: Math.round(stepF * 100) / 100, vel });
  soKitLoopUi();
}
function soKitLoopStopRecord() {
  if (!soKitLoop.recording) return;
  clearTimeout(soKitLoop._stopT);
  soKitLoop.recording = false;
  if (soKitLoop.recLayer && soKitLoop.recLayer.length) {
    soKitLoop.layers.push(soKitLoop.recLayer);
    toast('Loop layer ' + soKitLoop.layers.length + ' — ' + soKitLoop.recLayer.length + ' hits');
  }
  soKitLoop.recLayer = null;
  soKitLoopUi();
}
function soKitLoopWritePattern() {
  let written = 0, skipped = 0;
  for (const layer of soKitLoop.layers) for (const hit of layer) {
    if (!hit.sound.startsWith('drum:')) { skipped++; continue; }
    const ti = soKitTrackIdx(hit.sound.slice(5));
    if (ti < 0 || !pattern[ti]) { skipped++; continue; }
    pattern[ti][hit.step % 128] = Math.max(pattern[ti][hit.step % 128] || 0, hit.vel);
    written++;
  }
  if (typeof renderSequencer === 'function') renderSequencer();
  toast('Wrote ' + written + ' hits to pattern' + (skipped ? ' (' + skipped + ' sample hits skipped)' : ''));
  return { written, skipped };
}
/* scheduler hook: loop playback + pad lights from sequencer hits */
const _soKitScheduleStep = scheduleStep;
scheduleStep = function (step, time, mode) {
  _soKitScheduleStep(step, time, mode);
  if (mode !== 'pattern') return;
  const delayMs = Math.max(0, (time - audioCtx.currentTime) * 1000);
  // light pads for sequencer drum hits
  for (let ti = 0; ti < 14; ti++) {
    if (pattern[ti] && pattern[ti][step % 128] > 0.01) {
      const drumId = trackDefs[ti].id;
      const pad = soKit.pads.find(p => p.sound === 'drum:' + drumId);
      if (pad) setTimeout(() => soKitFlash(pad.id), delayMs);
    }
  }
  // loop layers
  if (soKitLoop.layers.length) {
    const ls = step % soKitLoopSteps();
    for (const layer of soKitLoop.layers) for (const hit of layer) {
      if (hit.step !== ls) continue;
      const pad = soKit.pads.find(p => p.id === hit.pad) || { id: hit.pad, name: hit.pad, sound: hit.sound };
      // swing: odd 16ths lean late like the sequencer
      const t = time + (ls % 2 === 1 ? (swing / 100) * soKitStepDur() * 0.6 : 0);
      soKitHit(pad, hit.vel, t);
      setTimeout(() => soKitFlash(pad.id), Math.max(0, (t - audioCtx.currentTime) * 1000));
    }
  }
};
function soKitLoopUi() {
  const rec = $('#soKitRec'), info = $('#soKitLoopInfo');
  if (rec) {
    rec.textContent = soKitLoop.recording ? 'Stop' : 'Record loop';
    rec.classList.toggle('bg-red-600', soKitLoop.recording);
    rec.classList.toggle('text-white', soKitLoop.recording);
  }
  if (info) {
    const hits = soKitLoop.layers.reduce((a, l) => a + l.length, 0) +
      (soKitLoop.recLayer ? soKitLoop.recLayer.length : 0);
    info.textContent = soKitLoop.layers.length + ' layer' + (soKitLoop.layers.length === 1 ? '' : 's') +
      ' · ' + hits + ' hits';
  }
}
function soBuildKit() {
  if ($('#tab-kit')) return;
  const style = document.createElement('style');
  style.textContent =
    '.so-kit-pad{position:relative;border-radius:18px;border:2px solid rgba(255,255,255,.08);' +
    'display:flex;flex-direction:column;align-items:center;justify-content:center;gap:2px;' +
    'touch-action:none;user-select:none;-webkit-user-select:none;-webkit-touch-callout:none;' +
    'transition:filter .06s,transform .06s;cursor:pointer;min-height:0}' +
    '.so-kit-pad.so-kit-lit{filter:brightness(1.9);transform:scale(.97)}' +
    '.so-kit-cym{border-radius:50%}';
  document.head.appendChild(style);
  const fretBtn = document.querySelector('[data-tab="fret"]');
  const btn = document.createElement('button');
  btn.className = 'tab-btn px-3 py-1.5 rounded-lg text-xs font-medium text-zinc-400 hover:text-zinc-200 transition';
  btn.dataset.tab = 'kit';
  btn.textContent = 'Kit';
  if (fretBtn) fretBtn.after(btn);
  const section = document.createElement('section');
  section.id = 'tab-kit';
  section.className = 'tab-panel absolute inset-0 overflow-hidden hidden';
  section.innerHTML =
    '<div class="h-full flex flex-col max-w-[760px] mx-auto p-2 gap-1.5" style="height:100%;display:flex;flex-direction:column;max-width:760px;margin:0 auto;padding:8px;gap:6px;box-sizing:border-box">' +
      '<div class="flex items-center gap-1.5 overflow-x-auto" style="display:flex;align-items:center;gap:6px;overflow-x:auto;scrollbar-width:none">' +
        '<div class="flex rounded-lg border border-zinc-800 overflow-hidden shrink-0">' +
          '<button data-kit-view="pads" class="h-8 px-3 text-xs bg-zinc-900">Pads</button>' +
          '<button data-kit-view="kit" class="h-8 px-3 text-xs bg-zinc-900">Kit</button></div>' +
        '<button id="soKitEdit" aria-pressed="false" class="h-8 px-3 shrink-0 rounded-lg bg-zinc-900 border border-zinc-800 text-xs">Edit</button>' +
        '<button id="soKitAdd" class="h-8 px-3 shrink-0 rounded-lg bg-zinc-900 border border-zinc-800 text-xs hidden">Add pad</button>' +
        '<select id="soKitPreset" class="h-8 px-2 shrink-0 rounded-lg bg-zinc-900 border border-zinc-800 text-xs"><option value="">Presets</option></select>' +
        '<button id="soKitPresetSave" class="h-8 px-3 shrink-0 rounded-lg bg-zinc-900 border border-zinc-800 text-xs">Save kit</button>' +
        '<span class="w-px h-6 bg-zinc-800 shrink-0"></span>' +
        '<button id="soKitRec" class="h-8 px-3 shrink-0 rounded-lg bg-zinc-900 border border-zinc-800 text-xs">Record loop</button>' +
        '<select id="soKitBars" class="h-8 px-2 shrink-0 rounded-lg bg-zinc-900 border border-zinc-800 text-xs">' +
          [1, 2, 4].map(n => '<option value="' + n + '">' + n + ' bar' + (n > 1 ? 's' : '') + '</option>').join('') + '</select>' +
        '<select id="soKitQuant" class="h-8 px-2 shrink-0 rounded-lg bg-zinc-900 border border-zinc-800 text-xs">' +
          '<option value="16">Quantize 1/16</option><option value="off">Quantize off</option></select>' +
        '<label class="flex items-center gap-1 text-xs text-zinc-400 shrink-0"><input type="checkbox" id="soKitCount"> Count-in</label>' +
        '<button id="soKitUndo" class="h-8 px-3 shrink-0 rounded-lg bg-zinc-900 border border-zinc-800 text-xs">Undo layer</button>' +
        '<button id="soKitClear" class="h-8 px-3 shrink-0 rounded-lg bg-zinc-900 border border-zinc-800 text-xs">Clear</button>' +
        '<button id="soKitWrite" class="h-8 px-3 shrink-0 rounded-lg bg-zinc-900 border border-zinc-800 text-xs">To pattern</button>' +
        '<span id="soKitLoopInfo" class="text-[11px] mono text-zinc-500 shrink-0"></span>' +
      '</div>' +
      '<div id="soKitEditor" class="hidden flex-wrap items-center gap-1.5 rounded-xl border border-zinc-800 bg-zinc-950 p-2"></div>' +
      '<div id="soKitSurface" class="flex-1 min-h-0 relative" style="flex:1;min-height:0;position:relative"></div>' +
    '</div>';
  (document.querySelector('main') || document.body).appendChild(section);
  btn.onclick = () => {
    document.querySelectorAll('.tab-btn').forEach(x => x.classList.remove('active', 'bg-zinc-800', 'text-white'));
    btn.classList.add('active', 'bg-zinc-800', 'text-white');
    document.querySelectorAll('.tab-panel').forEach(p => p.classList.add('hidden'));
    section.classList.remove('hidden');
    soActiveTab = 'kit';
    soKitRender();
  };
  document.querySelectorAll('[data-kit-view]').forEach(b => b.onclick = () => {
    soKit.view = b.dataset.kitView; soKitPersist(); soKitRender();
  });
  $('#soKitEdit').onclick = e => {
    soKitEdit = !soKitEdit;
    e.target.setAttribute('aria-pressed', String(soKitEdit));
    e.target.classList.toggle('bg-emerald-600', soKitEdit);
    e.target.classList.toggle('text-white', soKitEdit);
    $('#soKitAdd').classList.toggle('hidden', !soKitEdit);
    if (!soKitEdit) { soKitEditId = null; $('#soKitEditor').classList.add('hidden'); }
    soKitRender();
  };
  $('#soKitAdd').onclick = () => {
    const id = 'pad' + Date.now().toString(36);
    soKit.pads.push({ id, name: 'Pad', sound: 'drum:perc', color: SO_KIT_COLORS[soKit.pads.length % SO_KIT_COLORS.length], size: 'M' });
    soKitPersist(); soKitEditId = id; soKitRender();
  };
  $('#soKitBars').value = String(soKit.bars);
  $('#soKitBars').onchange = e => { soKit.bars = +e.target.value; soKitPersist(); };
  $('#soKitQuant').value = soKit.quantize;
  $('#soKitQuant').onchange = e => { soKit.quantize = e.target.value; soKitPersist(); };
  $('#soKitCount').checked = !!soKit.countIn;
  $('#soKitCount').onchange = e => { soKit.countIn = e.target.checked; soKitPersist(); };
  $('#soKitRec').onclick = () => soKitLoopRecord();
  $('#soKitUndo').onclick = () => { soKitLoop.layers.pop(); soKitLoopUi(); };
  $('#soKitClear').onclick = () => { soKitLoop.layers = []; soKitLoopUi(); };
  $('#soKitWrite').onclick = () => soKitLoopWritePattern();
  $('#soKitPresetSave').onclick = () => {
    const name = prompt('Kit name');
    if (!name) return;
    soKit.presets[name] = JSON.parse(JSON.stringify(soKit.pads));
    soKitPersist(); soKitPresetRow(); toast('Kit saved: ' + name);
  };
  $('#soKitPreset').onchange = e => {
    const name = e.target.value;
    if (name && soKit.presets[name]) {
      soKit.pads = JSON.parse(JSON.stringify(soKit.presets[name]));
      soKitPersist(); soKitRender();
    }
    e.target.value = '';
  };
  soKitPresetRow();
  soKitRender();
  soKitLoopUi();
}
function soKitPresetRow() {
  const sel = $('#soKitPreset');
  if (!sel) return;
  sel.innerHTML = '<option value="">Presets</option>' +
    Object.keys(soKit.presets).map(n => '<option>' + n + '</option>').join('');
}
const SO_KIT_POS = { // kit layout slots by drum id: [left%, top%, w%, h%, round]
  crash: [2, 2, 30, 26, 1], ride: [68, 2, 30, 26, 1], ohat: [2, 30, 24, 22, 1], chat: [26, 30, 20, 20, 1],
  tom: [48, 28, 24, 24, 0], snare: [8, 56, 30, 30, 0], kick: [40, 54, 34, 40, 0], clap: [76, 52, 22, 20, 0],
  perc: [76, 74, 22, 20, 0], cowbell: [2, 88, 22, 11, 0], shaker: [26, 88, 22, 11, 0], rim: [76, 32, 22, 18, 0],
  sub: [50, 88, 24, 11, 0], clave: [26, 52, 18, 16, 0],
};
function soKitRender() {
  const surf = $('#soKitSurface');
  if (!surf) return;
  document.querySelectorAll('[data-kit-view]').forEach(b => {
    const on = b.dataset.kitView === soKit.view;
    b.className = 'h-8 px-3 text-xs ' + (on ? 'bg-emerald-600 text-white' : 'bg-zinc-900 text-zinc-400');
  });
  surf.innerHTML = '';
  const grid = soKit.view !== 'kit';
  if (grid) {
    surf.style.display = 'grid';
    const cols = soKit.pads.length <= 8 ? 3 : soKit.pads.length <= 12 ? 3 : 4;
    surf.style.gridTemplateColumns = 'repeat(' + cols + ',1fr)';
    surf.style.gap = '8px';
  } else {
    surf.style.display = 'block';
  }
  let extraRow = 0;
  for (const pad of soKit.pads) {
    const el = document.createElement('div');
    el.dataset.kitPad = pad.id;
    el.className = 'so-kit-pad';
    el.style.background = 'linear-gradient(160deg,' + pad.color + '33,' + pad.color + '14)';
    el.style.borderColor = pad.color + '66';
    el.innerHTML = '<span class="text-sm font-bold mono" style="color:' + pad.color + '">' + pad.name + '</span>' +
      '<span class="text-[10px] mono text-zinc-500">' + soKitPadSoundLabel(pad) + '</span>' +
      (soKitEdit ? '<span class="text-[10px] text-zinc-400">tap to edit</span>' : '');
    if (!grid) {
      const drumId = pad.sound.startsWith('drum:') ? pad.sound.slice(5) : null;
      const pos = drumId && SO_KIT_POS[drumId];
      el.style.position = 'absolute';
      if (pos) {
        el.style.left = pos[0] + '%'; el.style.top = pos[1] + '%';
        el.style.width = pos[2] + '%'; el.style.height = pos[3] + '%';
        if (pos[4]) el.classList.add('so-kit-cym');
      } else {
        el.style.left = (2 + (extraRow % 4) * 24) + '%';
        el.style.top = (88 + Math.floor(extraRow / 4) * 11) + '%';
        el.style.width = '22%'; el.style.height = '11%';
        extraRow++;
      }
    } else if (pad.size === 'L') {
      el.style.gridColumn = 'span 2';
    }
    el.addEventListener('pointerdown', e => {
      e.preventDefault();
      try { el.setPointerCapture(e.pointerId); } catch (err) {}
      if (soKitEdit) { soKitEditId = pad.id; soKitEditorRender(); soKitRender(); return; }
      const r = el.getBoundingClientRect();
      const dx = (e.clientX - (r.left + r.width / 2)) / (r.width / 2);
      const dy = (e.clientY - (r.top + r.height / 2)) / (r.height / 2);
      const dist = Math.min(1, Math.sqrt(dx * dx + dy * dy));
      let vel = 1 - dist * 0.45; // center hits harder
      if (e.width && e.width > 1) vel = soClamp(vel * (0.7 + Math.min(30, e.width) / 50), 0.1, 1);
      soKitHit(pad, vel);
    });
    surf.appendChild(el);
  }
  soKitEditorRender();
}
function soKitEditorRender() {
  const ed = $('#soKitEditor');
  if (!ed) return;
  const pad = soKit.pads.find(p => p.id === soKitEditId);
  if (!soKitEdit || !pad) { ed.classList.add('hidden'); ed.classList.remove('flex'); return; }
  ed.classList.remove('hidden'); ed.classList.add('flex');
  ed.style.display = 'flex';
  const drumOpts = SO_DRUM_IDS().map(id => {
    const d = trackDefs.find(t => t.id === id);
    return '<option value="drum:' + id + '"' + (pad.sound === 'drum:' + id ? ' selected' : '') + '>' + (d ? d.name : id) + '</option>';
  }).join('');
  const sampleOpts = (typeof soSamples !== 'undefined' ? soSamples : []).filter(s => s.buffer).map(s =>
    '<option value="sample:' + s.id + '"' + (pad.sound === 'sample:' + s.id ? ' selected' : '') + '>' + s.name + '</option>').join('');
  ed.innerHTML =
    '<input id="soKitEdName" value="' + pad.name.replace(/"/g, '&quot;') + '" class="h-8 px-2 w-24 rounded-lg bg-zinc-900 border border-zinc-800 text-xs">' +
    '<select id="soKitEdSound" class="h-8 px-2 rounded-lg bg-zinc-900 border border-zinc-800 text-xs">' + drumOpts + sampleOpts + '</select>' +
    '<select id="soKitEdSize" class="h-8 px-2 rounded-lg bg-zinc-900 border border-zinc-800 text-xs">' +
      ['S', 'M', 'L'].map(s => '<option' + (pad.size === s ? ' selected' : '') + '>' + s + '</option>').join('') + '</select>' +
    SO_KIT_COLORS.map(c => '<button data-kit-color="' + c + '" class="w-6 h-6 rounded-full border ' +
      (pad.color === c ? 'border-white' : 'border-zinc-700') + '" style="background:' + c + '"></button>').join('') +
    '<button id="soKitEdTest" class="h-8 px-3 rounded-lg bg-zinc-900 border border-zinc-800 text-xs">Test</button>' +
    '<button id="soKitEdDelete" class="h-8 px-3 rounded-lg bg-red-950 border border-red-900 text-red-300 text-xs">Delete pad</button>';
  $('#soKitEdName').onchange = e => { pad.name = e.target.value || pad.name; soKitPersist(); soKitRender(); };
  $('#soKitEdSound').onchange = e => { pad.sound = e.target.value; soKitPersist(); soKitRender(); soKitHit(pad, 0.9); };
  $('#soKitEdSize').onchange = e => { pad.size = e.target.value; soKitPersist(); soKitRender(); };
  ed.querySelectorAll('[data-kit-color]').forEach(b => b.onclick = () => { pad.color = b.dataset.kitColor; soKitPersist(); soKitRender(); });
  $('#soKitEdTest').onclick = () => soKitHit(pad, 0.9);
  $('#soKitEdDelete').onclick = () => {
    soKit.pads = soKit.pads.filter(p => p.id !== pad.id);
    soKitEditId = null; soKitPersist(); soKitRender();
  };
}
SO.kit = {
  pads: () => JSON.parse(JSON.stringify(soKit.pads)),
  hit: (id, vel) => { const p = soKit.pads.find(x => x.id === id); return p ? soKitHit(p, vel) : Promise.resolve(false); },
  hitLog: () => soKitHitLog.slice(),
  loop: () => JSON.parse(JSON.stringify({ layers: soKitLoop.layers, recording: soKitLoop.recording })),
  record: soKitLoopRecord,
  stopRecord: soKitLoopStopRecord,
  undoLayer: () => { soKitLoop.layers.pop(); soKitLoopUi(); },
  clearLoop: () => { soKitLoop.layers = []; soKitLoopUi(); },
  writePattern: soKitLoopWritePattern,
  setBars: n => { soKit.bars = n; soKitPersist(); },
  setQuantize: q => { soKit.quantize = q; soKitPersist(); },
  addPad: () => $('#soKitAdd') && $('#soKitAdd').click(),
  state: () => JSON.parse(JSON.stringify(soKit)),
};

/* ================= 15. Studio band followers =================
   Rule-based accompanists — no AI, no API keys. They follow the key
   and scale (header selectors), the tempo, a I–V–vi–IV chord walk
   (or the fretboard shape's root when Follow changes is on), the
   song sections' intensity, and the player's own energy (kit hits +
   fretboard strums). All off by default; a few toggles each. */
let soBand = {
  drummer: { on: false, style: 'rock', follow: true, fills: true, complexity: 0.5 },
  bass: { on: false, style: 'pulse', follow: true, complexity: 0.5 },
  rhythm: { on: false, style: 'strum', complexity: 0.5 },
  perc: { on: false, complexity: 0.5 },
};
try {
  const saved = JSON.parse(localStorage.getItem('so-band') || '{}');
  for (const k in soBand) if (saved[k]) Object.assign(soBand[k], saved[k]);
} catch (e) {}
const soBandLog = [];
let soBandEnergy = 0, soBandLastKit = 0, soBandLastStrum = 0, soBandBar = 0, soBandAbsStep = 0;
function soBandPersist() { try { localStorage.setItem('so-band', JSON.stringify(soBand)); } catch (e) {} }
function soBandChord(step) {
  // follow the fretboard shape's bass note when asked and a shape is held
  if (soBand.bass.follow && typeof soFretPitches === 'function') {
    const ps = soFretPitches().filter(p => p !== null);
    const fretted = soFret.shape.some(f => f > 0);
    if (ps.length && fretted) return { rootPc: ((Math.min(...ps) % 12) + 12) % 12, fromFret: true };
  }
  const iv = soScaleIntervals();
  const deg = [0, 4, 5, 3][Math.floor(step / 16) % 4]; // I V vi IV
  const ivAt = d => iv[((d % iv.length) + iv.length) % iv.length] + 12 * Math.floor(d / iv.length);
  return { rootPc: ((soKeyRoot + ivAt(deg)) % 12 + 12) % 12, deg, ivAt };
}
function soBandChordTones(step, baseMidi) {
  const iv = soScaleIntervals();
  const ivAt = d => iv[((d % iv.length) + iv.length) % iv.length] + 12 * Math.floor(d / iv.length);
  const chord = soBandChord(step);
  if (chord.fromFret) {
    // triad quality from the scale: root + scale third/fifth above the root pc
    const rel = ((chord.rootPc - soKeyRoot) % 12 + 12) % 12;
    let deg = iv.findIndex(v => v === rel);
    if (deg < 0) deg = 0;
    return [0, 2, 4].map(d => baseMidi + chord.rootPc + (ivAt(deg + d) - ivAt(deg)));
  }
  return [0, 2, 4].map(d => baseMidi + soKeyRoot + ivAt(chord.deg + d));
}
function soBandIntensity() {
  let base = 0.8;
  if (typeof sections !== 'undefined' && sections.enabled) {
    base = [0.4, 0.7, 1][sections.active] || 0.8;
  }
  if (soBand.drummer.follow) base *= 0.55 + Math.min(0.75, soBandEnergy);
  return soClamp(base, 0.1, 1.15);
}
const SO_BAND_GROOVES = {
  // step -> [kick, snare, hat] velocities; ghost layer added by complexity
  rock:    { kick: [0, 8, 10], snare: [4, 12], hat: '8', open: [14] },
  funk:    { kick: [0, 3, 6, 10], snare: [4, 12, 15], hat: '16', open: [] },
  jazz:    { kick: [0, 10], snare: [4, 12], hat: 'swing', open: [], ride: true },
  hiphop:  { kick: [0, 7, 10], snare: [4, 12], hat: '8', open: [14] },
  country: { kick: [0, 4, 8, 12], snare: [4, 12], hat: 'train', open: [] },
  electro: { kick: [0, 4, 8, 12], snare: [4, 12], hat: 'off', open: [14] },
};
function soBandDrum(drumId, time, vel, step) {
  const ti = soKitTrackIdx(drumId);
  if (ti < 0) return;
  playSound(ti, time, sounds[ti] || 0, soClamp(vel, 0.03, 1));
  const pad = soKit.pads.find(p => p.sound === 'drum:' + drumId);
  if (pad && audioCtx) setTimeout(() => soKitFlash(pad.id), Math.max(0, (time - audioCtx.currentTime) * 1000));
  soBandLog.push({ who: 'drummer', drum: drumId, step, vel: Math.round(vel * 100) / 100 });
  if (soBandLog.length > 400) soBandLog.splice(0, soBandLog.length - 400);
}
function soBandNote(who, track, midi, time, vel, len, step) {
  playSynthNote(track, midi - 60, time, vel, len);
  soBandLog.push({ who, track, midi, step, vel: Math.round(vel * 100) / 100 });
  if (soBandLog.length > 400) soBandLog.splice(0, soBandLog.length - 400);
}
const _soBandScheduleStep = scheduleStep;
scheduleStep = function (step, time, mode) {
  _soBandScheduleStep(step, time, mode);
  if (mode !== 'pattern' || !audioCtx) return;
  const s16 = ((step % 16) + 16) % 16;
  const absStep = soBandAbsStep++;
  const bar = Math.floor(absStep / 16);
  // player energy from kit hits + strums since last step
  const kitNow = soKitHitLog.length, strumNow = soStrumLog.length;
  const playerHits = Math.max(0, kitNow - soBandLastKit) + Math.max(0, strumNow - soBandLastStrum);
  soBandLastKit = kitNow; soBandLastStrum = strumNow;
  soBandEnergy = soBandEnergy * 0.94 + playerHits * 0.22;
  const busy = playerHits >= 2; // duck: simplify under busy playing
  const inten = soBandIntensity();
  const D = soBand.drummer;
  if (D.on) {
    const g = SO_BAND_GROOVES[D.style] || SO_BAND_GROOVES.rock;
    const cx = busy ? D.complexity * 0.4 : D.complexity;
    const isFillBar = D.fills && bar % 4 === 3 && s16 >= 12;
    if (isFillBar) {
      soBandDrum(s16 % 2 ? 'tom' : 'snare', time, (0.45 + (s16 - 11) * 0.13) * inten, step);
      if (s16 === 15) soBandLog.push({ who: 'drummer', drum: 'fill', step });
    } else {
      if (g.kick.includes(s16)) soBandDrum('kick', time, 0.95 * inten, step);
      if (g.snare.includes(s16)) soBandDrum('snare', time, 0.9 * inten, step);
      const hatId = g.ride ? 'ride' : 'chat';
      const hatOn = g.hat === '16' ? true : g.hat === '8' ? s16 % 2 === 0 :
        g.hat === 'off' ? s16 % 4 === 2 : g.hat === 'train' ? true :
        g.hat === 'swing' ? (s16 % 4 === 0 || s16 % 4 === 3) : false;
      if (hatOn) soBandDrum(hatId, time, (s16 % 4 === 0 ? 0.55 : 0.36) * inten, step);
      if (g.open && g.open.includes(s16)) soBandDrum('ohat', time, 0.5 * inten, step);
      // ghost snares + extra kick by complexity (deterministic per bar)
      if (cx > 0.35 && (s16 === 7 || s16 === 15) && ((bar * 7 + s16) % 3 !== 0)) {
        soBandDrum('snare', time, 0.22 * inten * cx, step);
      }
      if (cx > 0.65 && s16 === 14 && g.kick.indexOf(14) < 0) soBandDrum('kick', time, 0.6 * inten, step);
      if (s16 === 0 && bar % 4 === 0 && bar !== soBandBar) soBandDrum('crash', time, 0.5 * inten, step);
    }
  }
  if (s16 === 0) soBandBar = bar;
  const B = soBand.bass;
  if (B.on) {
    const tones = soBandChordTones(absStep, 36); // root around C2
    const root = tones[0], third = tones[1], fifth = tones[2];
    const cx = busy ? B.complexity * 0.5 : B.complexity;
    const play = (midi, vel, len) => soBandNote('bass', 'synth_bass', midi, time, vel * inten, len, step);
    if (B.style === 'pulse') {
      if (s16 % 4 === 0) play(root, 0.9, 3);
      if (cx > 0.5 && s16 === 14) play(fifth, 0.6, 2);
    } else if (B.style === 'walking') {
      if (s16 % 4 === 0) play([root, third, fifth, root + 12][(s16 / 4) % 4], 0.85, 4);
    } else if (B.style === 'funk') {
      if ([0, 3, 6, 10, 12].includes(s16)) play(s16 === 10 ? root + 12 : root, 0.9, 2);
      if (cx > 0.6 && s16 === 14) play(fifth, 0.65, 2);
    } else { // octave bounce
      if (s16 % 2 === 0) play(s16 % 4 === 0 ? root : root + 12, 0.8, 2);
    }
  }
  const R = soBand.rhythm;
  if (R.on) {
    const tones = soBandChordTones(absStep, 60);
    const cx = busy ? R.complexity * 0.5 : R.complexity;
    const stab = (vel, len, spread) => tones.forEach((m, i) =>
      soBandNote('rhythm', 'synth_pluck', m, time + (spread ? i * 0.012 : 0), vel * inten, len, step));
    if (R.style === 'strum') {
      if (s16 === 0 || s16 === 8) stab(0.5, 6, true);
      if (cx > 0.45 && (s16 === 6 || s16 === 14)) stab(0.38, 3, true);
    } else if (R.style === 'stabs') {
      if ([0, 3, 6, 10, 12].includes(s16)) stab(0.45, 2, false);
    } else { // arpeggio comp
      if (s16 % 2 === 0) {
        const m = tones[(s16 / 2) % tones.length] + (s16 >= 8 ? 12 : 0);
        soBandNote('rhythm', 'synth_pluck', m, time, 0.45 * inten, 2, step);
      }
    }
  }
  if (soBand.perc.on) {
    const cx = soBand.perc.complexity;
    if (cx > 0.6 ? true : s16 % 2 === 0) {
      soBandDrum('shaker', time, (s16 % 4 === 0 ? 0.4 : 0.26) * inten, step);
    }
    if (s16 === 4 || s16 === 12) soBandDrum('clave', time, 0.3 * inten, step);
  }
};
function soBandCard(id, title, styles, extra) {
  const cfg = soBand[id];
  return '<div class="rounded-2xl border border-zinc-900 bg-zinc-950/70 p-3 space-y-2">' +
    '<div class="flex items-center gap-2">' +
      '<button data-band-on="' + id + '" aria-pressed="' + cfg.on + '" class="h-8 px-3 rounded-lg text-xs font-bold ' +
        (cfg.on ? 'bg-emerald-600 text-white' : 'bg-zinc-900 border border-zinc-800 text-zinc-400') + '">' + title + '</button>' +
      (styles ? '<select data-band-style="' + id + '" class="h-8 px-2 rounded-lg bg-zinc-900 border border-zinc-800 text-xs">' +
        styles.map(([v, l]) => '<option value="' + v + '"' + (cfg.style === v ? ' selected' : '') + '>' + l + '</option>').join('') + '</select>' : '') +
    '</div>' +
    '<label class="flex items-center gap-2 text-xs text-zinc-400">Complexity ' +
      '<input data-band-cx="' + id + '" type="range" min="0" max="100" value="' + Math.round(cfg.complexity * 100) + '" class="flex-1 accent-emerald-500"></label>' +
    (extra || '') +
  '</div>';
}
function soBuildBand() {
  if ($('#tab-band')) return;
  // Key + scale pinned in the header, always visible
  const keySel = $('#soKey'), scaleSel = $('#scale');
  const navEl = document.querySelector('header nav');
  const headerRow = navEl ? navEl.closest('div') : document.querySelector('header > div');
  if (keySel && scaleSel && headerRow) {
    const wrap = document.createElement('div');
    wrap.id = 'soHeaderKey';
    wrap.className = 'flex items-center gap-1 shrink-0';
    wrap.style.cssText = 'display:flex;align-items:center;gap:4px;flex-shrink:0';
    const lbl = document.createElement('span');
    lbl.textContent = 'Key';
    lbl.className = 'text-[11px] text-zinc-500 uppercase tracking-wide';
    keySel.className = 'h-7 px-1.5 rounded-lg bg-zinc-900 border border-zinc-800 text-xs';
    scaleSel.className = 'h-7 px-1.5 rounded-lg bg-zinc-900 border border-zinc-800 text-xs'; scaleSel.style.maxWidth = '92px'; keySel.style.width = '54px';
    wrap.appendChild(lbl); wrap.appendChild(keySel); wrap.appendChild(scaleSel);
    headerRow.insertBefore(wrap, headerRow.firstChild);
    if (navEl) { navEl.style.overflowX = 'auto'; navEl.style.minWidth = '110px'; navEl.style.flex = '1'; navEl.style.scrollbarWidth = 'none'; }
  }
  const kitBtn = document.querySelector('[data-tab="kit"]');
  const btn = document.createElement('button');
  btn.className = 'tab-btn px-3 py-1.5 rounded-lg text-xs font-medium text-zinc-400 hover:text-zinc-200 transition';
  btn.dataset.tab = 'band';
  btn.textContent = 'Band';
  if (kitBtn) kitBtn.after(btn);
  const section = document.createElement('section');
  section.id = 'tab-band';
  section.className = 'tab-panel absolute inset-0 overflow-auto hidden';
  section.innerHTML =
    '<div class="p-3 max-w-3xl mx-auto space-y-3">' +
      '<div class="flex items-center gap-2"><h2 class="text-sm font-semibold text-zinc-300 uppercase tracking-wider">Studio Band</h2>' +
      '<span id="soBandChord" class="text-xs mono text-zinc-500"></span></div>' +
      '<div class="grid sm:grid-cols-2 gap-3" id="soBandCards"></div>' +
    '</div>';
  (document.querySelector('main') || document.body).appendChild(section);
  btn.onclick = () => {
    document.querySelectorAll('.tab-btn').forEach(x => x.classList.remove('active', 'bg-zinc-800', 'text-white'));
    btn.classList.add('active', 'bg-zinc-800', 'text-white');
    document.querySelectorAll('.tab-panel').forEach(p => p.classList.add('hidden'));
    section.classList.remove('hidden');
    soActiveTab = 'band';
    soBandRender();
  };
  soBandRender();
}
function soBandRender() {
  const cards = $('#soBandCards');
  if (!cards) return;
  const tog = (id, key, label) =>
    '<label class="flex items-center gap-2 text-xs text-zinc-400"><input type="checkbox" data-band-tog="' + id + ':' + key + '"' +
    (soBand[id][key] ? ' checked' : '') + '> ' + label + '</label>';
  cards.innerHTML =
    soBandCard('drummer', 'Studio Drummer',
      [['rock', 'Rock'], ['funk', 'Funk'], ['jazz', 'Jazz'], ['hiphop', 'Hip-hop'], ['country', 'Country train'], ['electro', 'Electronic']],
      tog('drummer', 'follow', 'Follow my energy') + tog('drummer', 'fills', 'Fills')) +
    soBandCard('bass', 'Bass Player',
      [['pulse', 'Root pulse'], ['walking', 'Walking'], ['funk', 'Funk'], ['octave', 'Octave bounce']],
      tog('bass', 'follow', 'Follow fretboard changes')) +
    soBandCard('rhythm', 'Rhythm',
      [['strum', 'Strum'], ['stabs', 'Stabs'], ['arp', 'Arpeggio']]) +
    soBandCard('perc', 'Percussion', null);
  cards.querySelectorAll('[data-band-on]').forEach(b => b.onclick = () => {
    const id = b.dataset.bandOn;
    soBand[id].on = !soBand[id].on;
    soBandPersist(); soBandRender();
    if (soBand[id].on && !isPlaying) toast('Band ready — press Play');
  });
  cards.querySelectorAll('[data-band-style]').forEach(s => s.onchange = () => {
    soBand[s.dataset.bandStyle].style = s.value; soBandPersist();
  });
  cards.querySelectorAll('[data-band-cx]').forEach(s => s.oninput = () => {
    soBand[s.dataset.bandCx].complexity = s.value / 100; soBandPersist();
  });
  cards.querySelectorAll('[data-band-tog]').forEach(c => c.onchange = () => {
    const [id, key] = c.dataset.bandTog.split(':');
    soBand[id][key] = c.checked; soBandPersist();
  });
  const chordEl = $('#soBandChord');
  if (chordEl) {
    const tones = soBandChordTones(0, 60);
    chordEl.textContent = soChordName(tones) + ' · ' + SO_NOTES12[soKeyRoot] + ' ' +
      ($('#scale') ? $('#scale').value : '');
  }
}
SO.band = {
  state: () => JSON.parse(JSON.stringify(soBand)),
  set: (id, patch) => { Object.assign(soBand[id], patch); soBandPersist(); soBandRender(); },
  log: () => soBandLog.slice(),
  clearLog: () => { soBandLog.length = 0; },
  chordTones: step => soBandChordTones(step || 0, 60),
  energy: () => soBandEnergy,
  intensity: soBandIntensity,
};

/* ================= 16. Pan lane, song scrub, segments, follow, loop =================
   Kyle, Dec 26 2026: a pan curve for sequencer steps + piano notes behind
   a toggle (off by default, so it never gets used by accident), scrub
   across the song, segment times, per-instrument waveforms, playhead
   follow (smooth or page), and a selectable loop region for editing.

   Pan: one curve per track (drums + synths), drawn in a lane like Bend.
   Playback rides a dedicated StereoPanner inserted after each track's
   mixer pan, automated per scheduled step. Toggle off = lane hidden,
   automation cancelled, node centered — playback exactly as before.
   Waveforms: real envelope peaks computed from the arrangement clips'
   pattern/note velocities (or the live pattern when the song is empty),
   one lane per instrument row. Not decorative. */
let soTl = {
  panOn: false,
  pan: {},                 // trackId -> [{s: step, v: -1..1}] sorted
  loopOn: false,
  loopStart: 0,
  loopEnd: 16,             // steps, end exclusive
  follow: 'smooth',        // 'smooth' | 'page' | 'off'
};
try {
  const f = localStorage.getItem('so-follow');
  if (f === 'smooth' || f === 'page' || f === 'off') soTl.follow = f;
} catch (e) {}
let soPanNodes = {};       // trackId -> StereoPannerNode (curve pan, after mixer pan)
let soPanSeqTrack = 'kick';
let soTlScrubbing = false;
let soTlLastPreviewStep = -1;

function soTlSerialize() {
  const pan = {};
  for (const id in soTl.pan) if (soTl.pan[id] && soTl.pan[id].length)
    pan[id] = soTl.pan[id].map(p => ({ s: p.s, v: p.v }));
  return { panOn: !!soTl.panOn, pan, loopOn: !!soTl.loopOn,
    loopStart: soTl.loopStart, loopEnd: soTl.loopEnd, follow: soTl.follow };
}
function soTlLoad(data) {
  soTl.pan = {}; soTl.panOn = false; soTl.loopOn = false;
  soTl.loopStart = 0; soTl.loopEnd = 16;
  if (data && typeof data === 'object') {
    soTl.panOn = !!data.panOn;
    if (data.pan && typeof data.pan === 'object') {
      for (const id in data.pan) {
        if (!Array.isArray(data.pan[id])) continue;
        const pts = data.pan[id]
          .filter(p => p && isFinite(p.s) && isFinite(p.v))
          .map(p => ({ s: soClamp(+p.s, 0, 511), v: soClamp(+p.v, -1, 1) }))
          .sort((a, b) => a.s - b.s);
        if (pts.length) soTl.pan[id] = pts;
      }
    }
    soTl.loopOn = !!data.loopOn;
    if (isFinite(data.loopStart)) soTl.loopStart = Math.max(0, Math.round(data.loopStart));
    if (isFinite(data.loopEnd)) soTl.loopEnd = Math.max(soTl.loopStart + 1, Math.round(data.loopEnd));
    if (data.follow === 'smooth' || data.follow === 'page' || data.follow === 'off')
      soTl.follow = data.follow;
  }
  soTlPanApplyToggle();
  soTlRefreshUi();
}
function soPanValueAt(trackId, step) {
  const pts = soTl.pan[trackId];
  if (!pts || !pts.length) return 0;
  if (step <= pts[0].s) {
    const d = pts[0].s - step;
    return d >= 1 ? 0 : pts[0].v * (1 - d);
  }
  const last = pts[pts.length - 1];
  if (step >= last.s) {
    const d = step - last.s;
    return d >= 1 ? 0 : last.v * (1 - d);
  }
  for (let i = 1; i < pts.length; i++) {
    if (step <= pts[i].s) {
      const a = pts[i - 1], b = pts[i];
      const t = b.s === a.s ? 1 : (step - a.s) / (b.s - a.s);
      return a.v + (b.v - a.v) * t;
    }
  }
  return 0;
}
function soPanWrite(trackId, step, v) {
  const pts = (soTl.pan[trackId] || []).filter(p => Math.abs(p.s - step) > 0.24);
  pts.push({ s: Math.round(step * 4) / 4, v: Math.round(soClamp(v, -1, 1) * 100) / 100 });
  pts.sort((a, b) => a.s - b.s);
  soTl.pan[trackId] = pts;
}
function soPanReadout(v) {
  if (v === null || v === undefined) return '';
  if (Math.abs(v) < 0.02) return 'C';
  return (v < 0 ? 'L' : 'R') + Math.round(Math.abs(v) * 100);
}
/* Curve-pan node per track, inserted mixer-pan -> curve-pan -> gain.
   Re-inserted on every chain rebuild so pedalboards/plugins keep working. */
function soPanEnsureNode(id) {
  if (!audioCtx || !tracks[id] || !tracks[id].panner) return null;
  let node = soPanNodes[id];
  if (!node) {
    node = audioCtx.createStereoPanner();
    node.pan.value = 0;
    soPanNodes[id] = node;
  }
  const t = tracks[id];
  try { t.panner.disconnect(); } catch (e) {}
  try { node.disconnect(); } catch (e) {}
  t.panner.connect(node);
  node.connect(t.gain);
  return node;
}
const _soRebuildChainPan = rebuildTrackChain;
rebuildTrackChain = function (id) {
  _soRebuildChainPan(id);
  soPanEnsureNode(id);
};
const _soInitAudioPan = initAudio;
initAudio = async function () {
  await _soInitAudioPan();
  for (const id in tracks) soPanEnsureNode(id);
  if (!soTl.panOn) soTlPanCenterAll();
};
function soTlPanCenterAll() {
  if (!audioCtx) return;
  for (const id in soPanNodes) {
    const p = soPanNodes[id].pan;
    try { p.cancelScheduledValues(audioCtx.currentTime); } catch (e) {}
    p.setValueAtTime(0, audioCtx.currentTime);
  }
}
function soTlPanApplyToggle() {
  if (!soTl.panOn) soTlPanCenterAll();
  soPanLaneRefresh();
}
/* Scheduler hook (outermost): loop-region jump + pan automation.
   The host scheduler increments currentStep/globalStep right after
   scheduleStep returns, so rewinding the counter here on the region's
   last step makes the next scheduled step the region start. */
const _soScheduleStepTl = scheduleStep;
scheduleStep = function (step, time, mode) {
  if (soTl.panOn && audioCtx) {
    const curveStep = ((step % 128) + 128) % 128;
    const secPerStep = 60 / bpm / 4;
    for (const id in soTl.pan) {
      const node = soPanNodes[id] || soPanEnsureNode(id);
      if (!node) continue;
      const v0 = soPanValueAt(id, curveStep);
      const v1 = soPanValueAt(id, curveStep + 1);
      node.pan.setValueAtTime(v0, time);
      node.pan.linearRampToValueAtTime(v1, time + secPerStep);
    }
  }
  _soScheduleStepTl(step, time, mode);
  if (soTl.loopOn && soTl.loopEnd > soTl.loopStart && step === soTl.loopEnd - 1) {
    if (mode === 'song') globalStep = soTl.loopStart - 1;
    else if (soTl.loopEnd <= patternLengthBars * 16) currentStep = soTl.loopStart - 1;
  }
};
/* ---------- song position / scrub ---------- */
function soTlStepDur() { return 60 / bpm / 4; }
function soTlSongSteps() {
  let end = 0;
  arrangement.forEach(a => { end = Math.max(end, a.startStep + (a.length || 0)); });
  if (!end) end = patternLengthBars * 16;
  return Math.max(16, end);
}
function soTlFmtTime(sec) {
  sec = Math.max(0, sec || 0);
  const m = Math.floor(sec / 60), s = sec - m * 60;
  return m + ':' + (s < 10 ? '0' : '') + s.toFixed(1);
}
function soTlPosStep() { return playMode === 'song' ? globalStep : currentStep; }
function soTlSeek(step, preview) {
  step = Math.max(0, Math.round(step));
  if (playMode === 'song') globalStep = step;
  else currentStep = step % Math.max(16, patternLengthBars * 16);
  const page = Math.min(Math.max(0, Math.floor(step / 16)),
    Math.max(0, patternLengthBars - 1));
  if (page !== patternPage) { patternPage = page; renderSequencer(); renderPiano(); }
  soTlPanCenterAll();
  if (isPlaying && audioCtx) nextNoteTime = audioCtx.currentTime + 0.05;
  updatePlayhead();
  soTlRefreshUi();
  if (preview && audioCtx && step !== soTlLastPreviewStep) {
    soTlLastPreviewStep = step;
    try { scheduleStep(step, audioCtx.currentTime + 0.01, playMode); } catch (e) {}
  }
}
function soTlSegments() {
  return arrangement.slice().sort((a, b) => a.startStep - b.startStep).map(a => {
    const c = projectClips[a.clipId];
    const len = a.length || (c ? c.length : 0) || 0;
    return { id: a.id, clipId: a.clipId, trackId: a.trackId,
      name: c ? c.name : 'Clip', type: c ? c.type : '',
      start: a.startStep, end: a.startStep + len, len,
      startSec: a.startStep * soTlStepDur(),
      endSec: (a.startStep + len) * soTlStepDur(),
      durSec: len * soTlStepDur() };
  });
}
/* Real envelope peaks per instrument row, from clip pattern/note
   velocities. Falls back to the live pattern when the song is empty. */
function soTlWaveData(rowId) {
  const total = soTlSongSteps();
  const peaks = new Float32Array(total);
  const put = (step, amp, len) => {
    for (let d = 0; d < Math.max(1, len || 1); d++) {
      const s = step + d;
      if (s < 0 || s >= total) continue;
      const v = amp * (d === 0 ? 1 : Math.pow(0.55, d));
      if (v > peaks[s]) peaks[s] = v;
    }
  };
  if (arrangement.length) {
    arrangement.forEach(a => {
      const c = projectClips[a.clipId];
      if (!c) return;
      if (rowId === 'Drums' && c.type === 'seq') {
        for (let i = 0; i < 15; i++) {
          const row = c.data[i] || [];
          for (let s = 0; s < row.length; s++)
            if (row[s] > 0.01) put(a.startStep + s, row[s], 1);
        }
      } else if (c.type === 'piano') {
        c.data.filter(p => p.track === rowId)
          .forEach(p => put(a.startStep + p.step, p.vel || 0.8, p.len || 1));
      }
    });
  } else if (rowId === 'Drums') {
    for (let i = 0; i < 15; i++)
      for (let s = 0; s < total; s++)
        if (pattern[i] && pattern[i][s] > 0.01) put(s, pattern[i][s], 1);
  } else {
    pianoPattern.filter(p => p.track === rowId)
      .forEach(p => put(p.step, p.vel || 0.8, p.len || 1));
  }
  return peaks;
}
/* ---------- pan lanes (piano + sequencer) ---------- */
let soPanPianoLane = null, soPanSeqLane = null;
function soPanLaneMake(kind) {
  const lane = document.createElement('div');
  lane.id = kind === 'piano' ? 'soPanPianoLane' : 'soPanSeqLane';
  lane.className = 'hidden border-t border-zinc-900 bg-zinc-950/70';
  const drumOpts = trackDefs.map(t =>
    '<option value="' + t.id + '"' + (t.id === soPanSeqTrack ? ' selected' : '') + '>' + t.name + '</option>').join('');
  lane.innerHTML =
    '<div class="flex items-stretch">' +
      '<div class="so-pan-head shrink-0 border-r border-zinc-900 flex flex-col items-end justify-center pr-1.5 py-1 gap-0.5" style="width:' + (kind === 'piano' ? 64 : 84) + 'px;flex:0 0 ' + (kind === 'piano' ? 64 : 84) + 'px">' +
        '<span class="text-[10px] uppercase tracking-wider text-cyan-400 font-semibold">Pan</span>' +
        (kind === 'seq'
          ? '<select class="so-pan-track h-6 max-w-[76px] rounded bg-zinc-900 border border-zinc-800 text-[10px]">' + drumOpts + '</select>'
          : '') +
        '<span class="so-pan-readout text-[10px] mono text-zinc-400"></span>' +
      '</div>' +
      '<div class="so-pan-view flex-1 min-w-0 overflow-hidden relative">' +
        '<div class="so-pan-inner relative"><canvas class="so-pan-canvas" height="64" style="touch-action:none;cursor:crosshair;display:block"></canvas></div>' +
      '</div>' +
    '</div>';
  const canvas = lane.querySelector('.so-pan-canvas');
  const readout = lane.querySelector('.so-pan-readout');
  const trackOf = () => kind === 'piano' ? currentPianoTrack : soPanSeqTrack;
  const geom = () => {
    if (kind === 'piano') return { w: Math.round(1280 * soPianoZoom), steps: 32, stepPx: 40 * soPianoZoom };
    const view = lane.querySelector('.so-pan-view');
    const w = Math.max(160, view ? view.clientWidth : 320);
    return { w, steps: 16, stepPx: w / 16 };
  };
  const posOf = e => {
    const rect = canvas.getBoundingClientRect();
    const g = geom();
    const x = e.clientX - rect.left, y = e.clientY - rect.top;
    return { step: x / g.stepPx + patternPage * 16,
      v: soClamp((32 - y) / 26, -1, 1) };
  };
  let drawing = null;
  canvas.addEventListener('pointerdown', e => {
    if (!soTl.panOn || (e.button !== undefined && e.button !== 0)) return;
    e.preventDefault();
    try { canvas.setPointerCapture(e.pointerId); } catch (err) {}
    const p = posOf(e);
    drawing = { lastStep: p.step, lastV: p.v };
    soPanWrite(trackOf(), p.step, p.v);
    readout.textContent = soPanReadout(p.v);
    draw();
  });
  canvas.addEventListener('pointermove', e => {
    const p = posOf(e);
    readout.textContent = soPanReadout(p.v);
    if (!drawing || !soTl.panOn) return;
    const from = drawing.lastStep, to = p.step;
    const n = Math.max(1, Math.round(Math.abs(to - from) / 0.25));
    for (let i = 1; i <= n; i++) {
      const t = i / n;
      soPanWrite(trackOf(), from + (to - from) * t, drawing.lastV + (p.v - drawing.lastV) * t);
    }
    drawing = { lastStep: p.step, lastV: p.v };
    draw();
  });
  const end = () => { drawing = null; };
  canvas.addEventListener('pointerup', end);
  canvas.addEventListener('pointercancel', end);
  canvas.addEventListener('pointerleave', () => { if (!drawing) readout.textContent = ''; });
  canvas.addEventListener('dblclick', e => {
    e.preventDefault();
    delete soTl.pan[trackOf()];
    soTlPanCenterAll();
    draw();
    toast('Pan cleared');
  });
  const sel = lane.querySelector('.so-pan-track');
  if (sel) sel.onchange = () => { soPanSeqTrack = sel.value; draw(); };
  function draw() {
    const g = geom(), h = 64;
    if (canvas.width !== g.w) canvas.width = g.w;
    canvas.style.width = g.w + 'px';
    const inner = lane.querySelector('.so-pan-inner');
    if (inner) inner.style.width = g.w + 'px';
    const ctx = canvas.getContext('2d');
    ctx.clearRect(0, 0, g.w, h);
    const offset = patternPage * 16;
    const yFor = v => 32 - v * 26;
    ctx.strokeStyle = 'rgba(255,255,255,.07)';
    ctx.lineWidth = 1;
    for (let s = 0; s <= g.steps; s += 4) {
      ctx.beginPath(); ctx.moveTo(s * g.stepPx + .5, 0); ctx.lineTo(s * g.stepPx + .5, h); ctx.stroke();
    }
    ctx.strokeStyle = 'rgba(255,255,255,.22)';
    ctx.beginPath(); ctx.moveTo(0, yFor(0) + .5); ctx.lineTo(g.w, yFor(0) + .5); ctx.stroke();
    ctx.fillStyle = 'rgba(161,161,170,.9)';
    ctx.font = '9px monospace';
    ctx.fillText('R', 3, 10);
    ctx.fillText('L', 3, h - 3);
    const track = trackOf();
    if (!soTl.pan[track] || !soTl.pan[track].length) return;
    ctx.beginPath();
    let started = false;
    for (let s = offset; s <= offset + g.steps; s += 0.25) {
      const x = (s - offset) * g.stepPx, y = yFor(soPanValueAt(track, s));
      if (!started) { ctx.moveTo(x, yFor(0)); ctx.lineTo(x, y); started = true; }
      else ctx.lineTo(x, y);
    }
    ctx.lineTo(g.steps * g.stepPx, yFor(0));
    ctx.closePath();
    ctx.fillStyle = 'rgba(34,211,238,.18)';
    ctx.fill();
    ctx.beginPath();
    for (let s = offset; s <= offset + g.steps; s += 0.25) {
      const x = (s - offset) * g.stepPx, y = yFor(soPanValueAt(track, s));
      if (s === offset) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    }
    ctx.strokeStyle = '#22d3ee';
    ctx.lineWidth = 2;
    ctx.stroke();
    ctx.fillStyle = '#67e8f9';
    soTl.pan[track].forEach(p => {
      if (p.s < offset || p.s > offset + g.steps) return;
      ctx.beginPath();
      ctx.arc((p.s - offset) * g.stepPx, yFor(p.v), 2.5, 0, Math.PI * 2);
      ctx.fill();
    });
  }
  lane._soDraw = draw;
  lane._soSync = () => {
    if (kind !== 'piano') return;
    const wrap = $('#pianoGridWrap'), inner = lane.querySelector('.so-pan-inner');
    if (wrap && inner) inner.style.transform = 'translateX(' + (-wrap.scrollLeft) + 'px)';
  };
  return lane;
}
function soPanLaneRefresh() {
  [soPanPianoLane, soPanSeqLane].forEach(lane => {
    if (!lane) return;
    lane.classList.toggle('hidden', !soTl.panOn);
    if (soTl.panOn) { lane._soDraw(); lane._soSync(); }
  });
  const btn = $('#soPanToggle');
  if (btn) {
    btn.classList.toggle('so-on', soTl.panOn);
    btn.setAttribute('aria-pressed', String(soTl.panOn));
  }
  $$('#soSelActions [data-so-pan]').forEach(b => {
    b.style.display = soTl.panOn ? '' : 'none';
  });
}
function soBuildPan() {
  /* Toggle in the editing toolbar — a switch, not a tool. */
  const bar = $('#soToolbar');
  if (bar && !$('#soPanToggle')) {
    const group = bar.querySelector('[role="toolbar"]');
    if (group) {
      const b = document.createElement('button');
      b.id = 'soPanToggle';
      b.title = 'Pan curve';
      b.setAttribute('aria-pressed', 'false');
      b.className = 'so-tool-btn relative h-8 px-2 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-xs flex items-center gap-1.5 transition';
      b.innerHTML = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v18"/><path d="m8 7-4 5 4 5M16 7l4 5-4 5"/></svg><span>Pan</span>';
      b.onclick = () => {
        soTl.panOn = !soTl.panOn;
        soTlPanApplyToggle();
        toast(soTl.panOn ? 'Pan curve on' : 'Pan curve off');
      };
      group.appendChild(b);
    }
    /* Quick pan for the current selection: L / C / R. */
    const sel = $('#soSelActions');
    if (sel) {
      [['-1', 'Pan L'], ['0', 'Pan C'], ['1', 'Pan R']].forEach(([v, label]) => {
        const b = document.createElement('button');
        b.dataset.soPan = v;
        b.textContent = label;
        b.className = 'h-8 px-2 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-xs';
        b.style.display = 'none';
        b.onclick = () => {
          if (!soTl.panOn) return;
          const val = +v, surface = soSelSurface();
          if (surface === 'piano') {
            soPianoSel.forEach(p => soPanWrite(currentPianoTrack, p.step, val));
          } else if (surface === 'drums') {
            soDrumSel.forEach(k => {
              const [t, s] = k.split(':').map(Number);
              soPanWrite(trackDefs[t].id, s, val);
            });
          } else return;
          soPanLaneRefresh();
          toast(label);
        };
        sel.appendChild(b);
      });
    }
  }
  /* Piano lane under the bend lane; sequencer lane under the grid. */
  const wrap = $('#pianoGridWrap');
  if (wrap && !$('#soPanPianoLane')) {
    soPanPianoLane = soPanLaneMake('piano');
    const bendLane = $('#soBendLane');
    const anchor = bendLane || wrap.parentElement;
    anchor.parentNode.insertBefore(soPanPianoLane, anchor.nextSibling);
    wrap.addEventListener('scroll', () => soPanPianoLane && soPanPianoLane._soSync());
  }
  if (seqEl && !$('#soPanSeqLane')) {
    soPanSeqLane = soPanLaneMake('seq');
    seqEl.parentNode.insertBefore(soPanSeqLane, seqEl.nextSibling);
  }
  const trackSel = $('#pianoTrackSelect');
  if (trackSel) trackSel.addEventListener('change', soPanLaneRefresh);
  soPanLaneRefresh();
}
/* ---------- Project tab: scrub / segments / waveforms / loop / follow ---------- */
const SO_TL_ROWS = ['Drums', 'synth', 'synth_bass', 'synth_pad', 'synth_pluck', 'synth_lead'];
const SO_TL_ROW_COLORS = { Drums: '#fb7185', synth: '#34d399', synth_bass: '#4ade80',
  synth_pad: '#818cf8', synth_pluck: '#22d3ee', synth_lead: '#facc15' };
function soTlToggleBtn(id, label, on) {
  return '<button id="' + id + '" aria-pressed="' + on + '" class="h-7 px-2.5 rounded-lg border text-xs font-medium transition ' +
    (on ? 'bg-emerald-900/60 border-emerald-700/60 text-emerald-300'
        : 'bg-zinc-900 border-zinc-800 text-zinc-400') + '">' + label + '</button>';
}
function soTlPaintToggle(btn, on) {
  if (!btn) return;
  btn.setAttribute('aria-pressed', String(!!on));
  btn.className = 'h-7 px-2.5 rounded-lg border text-xs font-medium transition ' +
    (on ? 'bg-emerald-900/60 border-emerald-700/60 text-emerald-300'
        : 'bg-zinc-900 border-zinc-800 text-zinc-400');
}
function soBuildTimeline() {
  soBuildPan();
  const tab = $('#tab-project');
  if (!tab || $('#soTlBar')) { soTlRefreshUi(); return; }
  const bar = document.createElement('div');
  bar.id = 'soTlBar';
  bar.className = 'flex flex-wrap items-center gap-1.5 px-3 py-2 border-b border-zinc-900 bg-zinc-950/80';
  bar.innerHTML =
    '<span id="soTlTime" class="text-[11px] mono text-amber-400 min-w-[92px]">0:00.0 / 0:00.0</span>' +
    '<input id="soTlScrub" type="range" min="0" max="64" step="1" value="0" aria-label="Scrub song" class="flex-1 min-w-[110px] accent-amber-500" style="touch-action:none">' +
    '<span class="text-[10px] text-zinc-500 uppercase">Follow</span>' +
    '<div class="flex rounded-lg overflow-hidden border border-zinc-800" role="group" aria-label="Playhead follow">' +
      ['smooth', 'page', 'off'].map(m =>
        '<button data-so-follow="' + m + '" class="h-7 px-2 text-[11px] ' +
        (soTl.follow === m ? 'bg-zinc-700 text-white' : 'bg-zinc-900 text-zinc-400') + '">' +
        (m === 'smooth' ? 'Smooth' : m === 'page' ? 'Page' : 'Off') + '</button>').join('') +
    '</div>' +
    soTlToggleBtn('soTlLoopBtn', 'Loop', soTl.loopOn) +
    '<span id="soTlLoopInfo" class="text-[11px] mono text-zinc-400"></span>' +
    '<button id="soTlLoopClear" class="h-7 px-2 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-xs">Clear loop</button>';
  const head = tab.querySelector('.h-10');
  if (head && head.parentNode) head.parentNode.insertBefore(bar, head.nextSibling);
  else tab.prepend(bar);

  const scrub = $('#soTlScrub');
  scrub.addEventListener('pointerdown', () => { soTlScrubbing = true; soTlLastPreviewStep = -1; });
  scrub.addEventListener('input', () => soTlSeek(+scrub.value, true));
  const scrubEnd = () => { soTlScrubbing = false; };
  scrub.addEventListener('pointerup', scrubEnd);
  scrub.addEventListener('pointercancel', scrubEnd);
  bar.querySelectorAll('[data-so-follow]').forEach(b => b.onclick = () => {
    soTl.follow = b.dataset.soFollow;
    try { localStorage.setItem('so-follow', soTl.follow); } catch (e) {}
    soTlRefreshUi();
  });
  $('#soTlLoopBtn').onclick = () => {
    soTl.loopOn = !soTl.loopOn;
    if (soTl.loopOn && soTl.loopEnd <= soTl.loopStart) {
      soTl.loopStart = Math.floor(soTlPosStep() / 16) * 16;
      soTl.loopEnd = soTl.loopStart + 16;
    }
    soTlRefreshUi();
    if (typeof renderProjectTimeline === 'function') renderProjectTimeline();
  };
  $('#soTlLoopClear').onclick = () => {
    soTl.loopOn = false;
    soTlRefreshUi();
    if (typeof renderProjectTimeline === 'function') renderProjectTimeline();
  };

  /* Ruler: drag scrubs. Loop strip above clips: drag selects region. */
  const ruler = $('#projectRuler');
  if (ruler) {
    ruler.style.touchAction = 'none';
    ruler.style.cursor = 'ew-resize';
    let scrubDrag = false;
    const stepAt = e => {
      const rect = ruler.getBoundingClientRect();
      return Math.max(0, Math.floor((e.clientX - rect.left) / 5));
    };
    ruler.addEventListener('pointerdown', e => {
      scrubDrag = true; soTlScrubbing = true; soTlLastPreviewStep = -1;
      try { ruler.setPointerCapture(e.pointerId); } catch (err) {}
      soTlSeek(stepAt(e), true);
    });
    ruler.addEventListener('pointermove', e => { if (scrubDrag) soTlSeek(stepAt(e), true); });
    const end = () => { scrubDrag = false; soTlScrubbing = false; };
    ruler.addEventListener('pointerup', end);
    ruler.addEventListener('pointercancel', end);
  }
  const timeline = $('#projectTimeline');
  if (timeline && !$('#soTlLoopStrip')) {
    const strip = document.createElement('div');
    strip.id = 'soTlLoopStrip';
    strip.className = 'absolute left-0 z-10 h-5 bg-zinc-900/70 border-b border-zinc-900';
    strip.style.top = '16px';
    strip.style.touchAction = 'none';
    strip.style.cursor = 'crosshair';
    strip.innerHTML = '<div id="soTlLoopShade" class="absolute top-0 bottom-0 bg-amber-500/25 border-x border-amber-400" style="display:none"></div>' +
      '<span class="absolute left-1 top-0.5 text-[9px] uppercase tracking-wider text-zinc-500 pointer-events-none">Loop</span>';
    timeline.insertBefore(strip, timeline.firstChild);
    let dragStart = null;
    const stepAt = e => {
      const rect = strip.getBoundingClientRect();
      return Math.max(0, (e.clientX - rect.left) / 5);
    };
    const snap = (s, fine) => fine ? Math.round(s) : Math.round(s / 16) * 16;
    strip.addEventListener('pointerdown', e => {
      e.preventDefault();
      try { strip.setPointerCapture(e.pointerId); } catch (err) {}
      dragStart = snap(stepAt(e), e.shiftKey);
      soTl.loopStart = dragStart;
      soTl.loopEnd = dragStart + 16;
      soTl.loopOn = true;
      soTlRefreshUi();
    });
    strip.addEventListener('pointermove', e => {
      if (dragStart === null) return;
      const s = snap(stepAt(e), e.shiftKey);
      soTl.loopStart = Math.min(dragStart, s);
      soTl.loopEnd = Math.max(dragStart, s);
      if (soTl.loopEnd <= soTl.loopStart) soTl.loopEnd = soTl.loopStart + (e.shiftKey ? 1 : 16);
      soTl.loopOn = true;
      soTlRefreshUi();
    });
    const end = () => {
      if (dragStart !== null && typeof renderProjectTimeline === 'function') renderProjectTimeline();
      dragStart = null;
    };
    strip.addEventListener('pointerup', end);
    strip.addEventListener('pointercancel', end);
  }
  /* Segment list under the timeline. */
  if (!$('#soTlSegments')) {
    const seg = document.createElement('div');
    seg.id = 'soTlSegments';
    seg.className = 'border-t border-zinc-900 bg-zinc-950/80 px-3 py-2 flex flex-wrap gap-1.5 items-center max-h-[92px] overflow-auto';
    if (bar.parentNode) bar.parentNode.insertBefore(seg, bar.nextSibling); else tab.appendChild(seg);
  }
  soTlRefreshUi();
  setInterval(soTlTick, 50);
}
function soTlRefreshUi() {
  const total = soTlSongSteps();
  const pos = soTlPosStep();
  const timeEl = $('#soTlTime');
  if (timeEl) timeEl.textContent =
    soTlFmtTime(pos * soTlStepDur()) + ' / ' + soTlFmtTime(total * soTlStepDur());
  const scrub = $('#soTlScrub');
  if (scrub) {
    scrub.max = String(Math.max(0, total - 1));
    if (!soTlScrubbing) scrub.value = String(Math.min(pos, total - 1));
  }
  $$('#soTlBar [data-so-follow]').forEach(b => {
    const on = b.dataset.soFollow === soTl.follow;
    b.className = 'h-7 px-2 text-[11px] ' + (on ? 'bg-zinc-700 text-white' : 'bg-zinc-900 text-zinc-400');
  });
  soTlPaintToggle($('#soTlLoopBtn'), soTl.loopOn);
  const info = $('#soTlLoopInfo');
  if (info) info.textContent = soTl.loopOn
    ? 'Bar ' + (Math.floor(soTl.loopStart / 16) + 1) + '–' + Math.ceil(soTl.loopEnd / 16) +
      ' · ' + soTlFmtTime(soTl.loopStart * soTlStepDur()) + '–' +
      soTlFmtTime(soTl.loopEnd * soTlStepDur())
    : '';
  const shade = $('#soTlLoopShade');
  if (shade) {
    shade.style.display = soTl.loopOn ? 'block' : 'none';
    shade.style.left = (soTl.loopStart * 5) + 'px';
    shade.style.width = Math.max(5, (soTl.loopEnd - soTl.loopStart) * 5) + 'px';
  }
  const strip = $('#soTlLoopStrip');
  if (strip) strip.style.width = Math.max(total * 5, 320) + 'px';
}
function soTlRenderSegments() {
  const seg = $('#soTlSegments');
  if (!seg) return;
  const list = soTlSegments();
  if (!list.length) {
    seg.innerHTML = '<span class="text-[11px] text-zinc-500">No segments — save a clip to the song.</span>';
    return;
  }
  seg.innerHTML = '<span class="text-[10px] uppercase tracking-wider text-zinc-500">Segments</span>' +
    list.map((s, i) =>
      '<button data-so-seg="' + i + '" class="h-7 px-2 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-[11px] mono">' +
      soEsc(s.name) + ' · ' + soTlFmtTime(s.startSec) + '–' + soTlFmtTime(s.endSec) +
      ' (' + soTlFmtTime(s.durSec) + ')</button>').join('');
  seg.querySelectorAll('[data-so-seg]').forEach(b => b.onclick = () => {
    const s = list[+b.dataset.soSeg];
    if (s) soTlSeek(s.start, true);
  });
}
/* Waveform canvases + segment times + loop shade, drawn after the host
   renders clips. Ruler trimmed to the song length (+ tail). */
const _soRenderProjectTimeline = renderProjectTimeline;
renderProjectTimeline = function () {
  _soRenderProjectTimeline();
  const timeline = $('#projectTimeline'), clipLayer = $('#projectClipsLayer');
  if (!timeline || !clipLayer) return;
  const total = soTlSongSteps();
  const width = Math.max(total * 5, 320);
  const ruler = $('#projectRuler');
  if (ruler) {
    const ts = parseInt(($('#timeSig') || {}).value) || 4;
    const bars = Math.ceil((total + 16) / (ts * 4));
    ruler.innerHTML = '';
    for (let b = 0; b < bars; b++) {
      const t = document.createElement('div');
      t.className = 'shrink-0 pl-1 border-l border-zinc-800 tracking-tighter';
      t.style.width = (ts * 4 * 5) + 'px';
      t.textContent = b + 1;
      ruler.appendChild(t);
    }
    ruler.style.width = width + 'px';
  }
  clipLayer.style.width = width + 'px';
  clipLayer.style.marginTop = '36px';
  const headers = $('#projectTrackHeaders');
  if (headers) headers.style.paddingTop = '36px';
  /* loop shade across the lanes */
  if (soTl.loopOn) {
    const shade = document.createElement('div');
    shade.className = 'absolute top-0 bottom-0 bg-amber-500/10 border-x border-amber-400/60 pointer-events-none';
    shade.style.left = (soTl.loopStart * 5) + 'px';
    shade.style.width = Math.max(5, (soTl.loopEnd - soTl.loopStart) * 5) + 'px';
    clipLayer.appendChild(shade);
  }
  /* per-instrument waveform behind the clips */
  SO_TL_ROWS.forEach((rowId, rowIdx) => {
    const peaks = soTlWaveData(rowId);
    const canvas = document.createElement('canvas');
    canvas.className = 'so-tl-wave absolute pointer-events-none';
    canvas.dataset.row = rowId;
    canvas.width = width;
    canvas.height = 40;
    canvas.style.left = '0';
    canvas.style.top = (rowIdx * 48 + 4) + 'px';
    canvas.style.width = width + 'px';
    canvas.style.height = '40px';
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = SO_TL_ROW_COLORS[rowId] || '#a1a1aa';
    ctx.globalAlpha = 0.55;
    for (let s = 0; s < total; s++) {
      const amp = peaks[s] || 0;
      if (amp <= 0.01) continue;
      const h = Math.max(2, amp * 36);
      ctx.fillRect(s * 5 + 0.5, 20 - h / 2, 4, h);
    }
    clipLayer.insertBefore(canvas, clipLayer.firstChild);
  });
  /* segment times on the clips themselves */
  const segs = soTlSegments();
  clipLayer.querySelectorAll(':scope > div').forEach((div, i) => {
    const s = segs[i];
    if (!s || div.querySelector('.so-tl-clip-time')) return;
    const span = document.createElement('span');
    span.className = 'so-tl-clip-time mono opacity-80 ml-1';
    span.textContent = soTlFmtTime(s.startSec) + '–' + soTlFmtTime(s.endSec);
    div.title = s.name + ' ' + soTlFmtTime(s.startSec) + '–' + soTlFmtTime(s.endSec) +
      ' (' + soTlFmtTime(s.durSec) + ')';
    const name = div.querySelector('span');
    if (name) name.after(span); else div.appendChild(span);
  });
  soTlRenderSegments();
  soTlRefreshUi();
};
/* Playhead position + follow scrolling. */
let soTlLastPage = -1;
function soTlTick() {
  if (patternPage !== soTlLastPage) { soTlLastPage = patternPage; soPanLaneRefresh(); }
  const pos = soTlPosStep();
  const ph = $('#projectPlayhead');
  if (ph) {
    ph.style.display = 'block';
    ph.style.left = (pos * 5) + 'px';
  }
  if (!soTlScrubbing) soTlRefreshUi();
  if (!isPlaying || soTl.follow === 'off' || soTlScrubbing) return;
  const timeline = $('#projectTimeline');
  if (timeline && !$('#tab-project').classList.contains('hidden')) {
    const x = pos * 5, viewW = timeline.clientWidth;
    if (soTl.follow === 'smooth') {
      const target = Math.max(0, x - viewW * 0.3);
      if (Math.abs(timeline.scrollLeft - target) > 2) timeline.scrollLeft = target;
    } else if (soTl.follow === 'page') {
      if (x < timeline.scrollLeft || x > timeline.scrollLeft + viewW - 24)
        timeline.scrollLeft = Math.max(0, x - 24);
    }
  }
  const wrap = $('#pianoGridWrap');
  if (wrap && !$('#tab-piano').classList.contains('hidden')) {
    const rel = pos - patternPage * 16;
    if (rel >= 0 && rel < 32) {
      const x = rel * 40 * soPianoZoom, viewW = wrap.clientWidth;
      if (soTl.follow === 'smooth') {
        const target = Math.max(0, x - viewW * 0.3);
        if (Math.abs(wrap.scrollLeft - target) > 2) wrap.scrollLeft = target;
      } else if (soTl.follow === 'page') {
        if (x < wrap.scrollLeft || x > wrap.scrollLeft + viewW - 40)
          wrap.scrollLeft = Math.max(0, x - 40);
      }
    }
  }
}
SO.timeline = {
  state: () => JSON.parse(JSON.stringify(soTlSerialize())),
  setPanOn: on => { soTl.panOn = !!on; soTlPanApplyToggle(); },
  panValueAt: soPanValueAt,
  writePan: (id, step, v) => { soPanWrite(id, step, v); soPanLaneRefresh(); },
  panNodeValue: id => soPanNodes[id] ? soPanNodes[id].pan.value : null,
  seek: step => soTlSeek(step, false),
  pos: soTlPosStep,
  songSteps: soTlSongSteps,
  segments: soTlSegments,
  waveData: rowId => Array.from(soTlWaveData(rowId)),
  setLoop: (on, start, end) => {
    soTl.loopOn = !!on;
    if (isFinite(start)) soTl.loopStart = Math.max(0, Math.round(start));
    if (isFinite(end)) soTl.loopEnd = Math.max(soTl.loopStart + 1, Math.round(end));
    soTlRefreshUi();
    renderProjectTimeline();
  },
  setFollow: mode => { soTl.follow = mode; soTlRefreshUi(); },
  fmtTime: soTlFmtTime,
};

/* ================= 17. Track types: acoustic / vocal / spoken / line in / bluetooth / MIDI =================
   Source-specific tracks. Audio tracks record real input (mic / line /
   Bluetooth-as-mic) through a tailored chain; takes stay local (Jam
   syncs notes/settings only, like samples). MIDI tracks use Web MIDI:
   device list, channel, CC learn, velocity curve, record to roll.
   Bluetooth audio only exists here if the OS/browser exposes it as an
   input device — no fake devices, ever. */
workletSources['bf-tt-gate'] = `
class TtGate extends AudioWorkletProcessor {
  static get parameterDescriptors() { return [{ name: 'threshold', defaultValue: -42, minValue: -80, maxValue: 0 }]; }
  constructor() { super(); this.env = 0; }
  process(inputs, outputs, params) {
    const inp = inputs[0], out = outputs[0];
    if (!inp.length) return true;
    const thr = Math.pow(10, params.threshold[0] / 20);
    for (let i = 0; i < inp[0].length; i++) {
      let peak = 0;
      for (let c = 0; c < inp.length; c++) peak = Math.max(peak, Math.abs(inp[c][i]));
      const target = peak > thr ? 1 : 0;
      this.env += (target - this.env) * (target > this.env ? 0.35 : 0.004);
      for (let c = 0; c < out.length; c++) out[c][i] = (inp[c] ? inp[c][i] : inp[0][i]) * this.env;
    }
    return true;
  }
}
registerProcessor('bf-tt-gate', TtGate);
`;
const SO_TT_TYPES = {
  acoustic:  { name: 'Acoustic',    src: 'mic',  hint: 'Mic · room chain · tuner' },
  vocal:     { name: 'Vocal',       src: 'mic',  hint: 'Mic · Vocal Booth chain' },
  spoken:    { name: 'Spoken Word', src: 'mic',  hint: 'Mic · gate · chapters' },
  linein:    { name: 'Line In',     src: 'line', hint: 'Interface · amp · DI' },
  bluetooth: { name: 'Bluetooth',   src: 'bt',   hint: 'BT audio or BT MIDI' },
  midi:      { name: 'MIDI',        src: 'midi', hint: 'Web MIDI · learn · record' },
};
const SO_TT_CHAINS = {
  acoustic: { preset: 'room', tune: 0, deess: 0.15, comp: 0.35, eqLow: -1, eqMid: 0, eqHigh: 1, doubler: 0, reverb: 0.25, delay: 0, fun: 'none', funAmt: 0.6 },
  spoken:   { preset: 'spoken', tune: 0, deess: 0.65, comp: 0.55, eqLow: -3, eqMid: 2, eqHigh: 1, doubler: 0, reverb: 0.04, delay: 0, fun: 'none', funAmt: 0.6 },
};
let soTt = { tracks: [], sel: null };
let soTtSeq = 0;
let soTtInput = null;   // {trackId, stream, src, gain, analyser, chain, monitorGain, timer, level, freq}
let soTtRec = null;     // {trackId, nodes:[], chunks, diChunks, startedAt, recStart}
let soTtPlay = null;    // {trackId, src, startedAt, dur}
let soTtDevices = [];   // [{deviceId,label}] session only; labels persist, ids do not
let soTtMidi = { access: null, inputs: [], learn: null, lastCc: null };
const soTtDeviceIds = {}; // trackId -> deviceId (session only)

function soTtTrack(id) { return soTt.tracks.find(t => t.id === id); }
function soTtSel() { return soTtTrack(soTt.sel) || soTt.tracks[0] || null; }
function soTtDefaults(type) {
  const n = soTt.tracks.filter(t => t.type === type).length + 1;
  return {
    id: 'tt' + (++soTtSeq) + '-' + Date.now().toString(36), type,
    name: SO_TT_TYPES[type].name + (n > 1 ? ' ' + n : ''),
    arm: false, monitor: false, gain: 1, vol: 0.9, pan: 0, mute: false,
    countIn: type === 'acoustic' || type === 'vocal',
    latencyMs: type === 'bluetooth' ? 180 : 0,
    deviceLabel: '', channel: 0, lineChannel: 0, diDual: false,
    ampModel: 'clean', gateDb: -42, loopSong: false,
    btKind: 'audio', velCurve: 'dynamics', midiMap: {}, markers: [],
    keeperId: null, takes: [],
  };
}
function soTtAdd(type) {
  const t = soTtDefaults(type);
  soTt.tracks.push(t);
  soTt.sel = t.id;
  soTtRender();
  const inJam = typeof SOJ !== 'undefined' && SOJ.session && SOJ.mode === 'live';
  if (inJam && type !== 'midi') toast('Audio tracks stay on this device in Jam');
  return t;
}
function soTtChainCfg(t) {
  if (t.type === 'vocal') return Object.assign({}, soVb.chain);
  if (SO_TT_CHAINS[t.type]) return Object.assign({}, SO_TT_CHAINS[t.type]);
  return Object.assign({}, SO_TT_CHAINS.acoustic);
}
/* Build the type chain in any context: input -> [gate] -> vocal-style
   chain or amp -> output. Line-in/bluetooth-audio get the amp pedal. */
function soTtBuildChain(ctx, t) {
  const input = ctx.createGain(), output = ctx.createGain();
  let head = input;
  const disposers = [];
  if (t.type === 'spoken') {
    try {
      const gate = new AudioWorkletNode(ctx, 'bf-tt-gate');
      gate.parameters.get('threshold').value = t.gateDb;
      head.connect(gate); head = gate;
    } catch (e) {}
  }
  if (t.type === 'linein' || (t.type === 'bluetooth' && t.btKind === 'audio')) {
    const amp = soBuildPedal(ctx, Object.assign(soPedalDefaults('amp'), { model: t.ampModel }));
    amp.apply(Object.assign(soPedalDefaults('amp'), { model: t.ampModel }));
    head.connect(amp.input); head = amp.output;
  } else if (t.type !== 'midi') {
    const chain = soVbBuildChain(ctx, soTtChainCfg(t));
    head.connect(chain.input); head = chain.output;
    disposers.push(() => chain.dispose());
  }
  head.connect(output);
  return { input, output, dispose: () => disposers.forEach(fn => fn()) };
}

/* ---------- devices / permission ---------- */
async function soTtRefreshDevices() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) { soTtDevices = []; return soTtDevices; }
  try {
    const all = await navigator.mediaDevices.enumerateDevices();
    soTtDevices = all.filter(d => d.kind === 'audioinput')
      .map((d, i) => ({ deviceId: d.deviceId, label: d.label || ('Input ' + (i + 1)) }));
  } catch (e) { soTtDevices = []; }
  return soTtDevices;
}
function soTtState(msg) { const el = $('#soTtState'); if (el) el.textContent = msg || ''; }
async function soTtInputStart(t) {
  if (soTtInput && soTtInput.trackId === t.id) return true;
  soTtInputStop();
  await initAudio();
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    soTtState('No audio input in this browser.');
    return false;
  }
  const audio = { echoCancellation: false, noiseSuppression: false, autoGainControl: false };
  if (soTtDeviceIds[t.id]) audio.deviceId = { exact: soTtDeviceIds[t.id] };
  if (t.type === 'linein') audio.channelCount = { ideal: 2 };
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio });
  } catch (e) {
    soTtState(e && e.name === 'NotAllowedError'
      ? 'Input blocked. Allow microphone access, then tap Enable input.'
      : 'No input device found. Plug one in, then tap Enable input.');
    soTtRender();
    return false;
  }
  const src = audioCtx.createMediaStreamSource(stream);
  let head = src;
  if (t.type === 'linein' && t.lineChannel > 0) {
    const split = audioCtx.createChannelSplitter(2);
    const pick = audioCtx.createGain();
    src.connect(split);
    try { split.connect(pick, t.lineChannel - 1); } catch (e) { split.connect(pick, 0); }
    head = pick;
  }
  const gain = audioCtx.createGain(); gain.gain.value = t.gain;
  const analyser = audioCtx.createAnalyser(); analyser.fftSize = 2048;
  head.connect(gain); gain.connect(analyser);
  const chain = soTtBuildChain(audioCtx, t);
  const monitorGain = audioCtx.createGain();
  monitorGain.gain.value = t.monitor ? t.vol : 0;
  const pan = audioCtx.createStereoPanner ? audioCtx.createStereoPanner() : null;
  gain.connect(chain.input);
  if (pan) { pan.pan.value = t.pan; chain.output.connect(pan); pan.connect(monitorGain); }
  else chain.output.connect(monitorGain);
  monitorGain.connect(masterGain);
  const buf = new Float32Array(2048);
  const timer = setInterval(() => {
    analyser.getFloatTimeDomainData(buf);
    let peak = 0, sum = 0;
    for (let i = 0; i < buf.length; i++) { peak = Math.max(peak, Math.abs(buf[i])); sum += buf[i] * buf[i]; }
    const rms = Math.sqrt(sum / buf.length);
    if (soTtInput) { soTtInput.level = peak; soTtInput.rms = rms; }
    const meter = $('#soTtMeterFill');
    if (meter) {
      meter.style.width = Math.min(100, peak * 100) + '%';
      meter.style.background = peak > 0.95 ? '#ef4444' : peak > 0.7 ? '#f59e0b' : '#10b981';
    }
    const db = $('#soTtMeterDb');
    if (db) db.textContent = peak > 0.001 ? Math.round(20 * Math.log10(peak)) + ' dB' : '-inf dB';
    if (t.type === 'acoustic' || t.type === 'vocal') {
      const f = soDetectPitch(buf, audioCtx.sampleRate);
      if (soTtInput) soTtInput.freq = f || 0;
      const el = $('#soTtTuner');
      if (el) {
        if (f) {
          const midi = 69 + 12 * Math.log2(f / 440);
          const near = Math.round(midi), cents = Math.round((midi - near) * 100);
          el.textContent = soPlayNoteName(near) + ' ' + (cents >= 0 ? '+' : '') + cents + 'c · ' + Math.round(f) + ' Hz';
        } else el.textContent = '-';
      }
    }
  }, 60);
  soTtInput = { trackId: t.id, stream, src, head, gain, analyser, chain, monitorGain, pan, timer, level: 0, rms: 0, freq: 0 };
  const track0 = stream.getAudioTracks()[0];
  if (track0 && track0.label) t.deviceLabel = track0.label;
  await soTtRefreshDevices();
  soTtState('');
  soTtRender();
  return true;
}
function soTtInputStop() {
  if (!soTtInput) return;
  clearInterval(soTtInput.timer);
  soTtInput.stream.getTracks().forEach(x => x.stop());
  try { soTtInput.src.disconnect(); soTtInput.chain.output.disconnect(); soTtInput.monitorGain.disconnect(); } catch (e) {}
  soTtInput.chain.dispose();
  soTtInput = null;
}

/* ---------- recording ---------- */
async function soTtRecordToggle(t) {
  if (soTtRec) { soTtRecordStop(); return; }
  if (t.type === 'midi' || (t.type === 'bluetooth' && t.btKind === 'midi')) {
    t.arm = !t.arm;
    soTtRender();
    toast(t.arm ? 'MIDI record armed - press Play' : 'MIDI record off');
    return;
  }
  if (!await soTtInputStart(t)) return;
  let capture, diCapture = null;
  try {
    capture = new AudioWorkletNode(audioCtx, 'bf-vb-capture');
    if (t.type === 'linein' && t.diDual) diCapture = new AudioWorkletNode(audioCtx, 'bf-vb-capture');
  } catch (e) { soTtState('Recording unavailable in this browser.'); return; }
  const chunks = [], diChunks = [];
  capture.port.onmessage = e => chunks.push(e.data);
  soTtInput.gain.connect(capture);
  if (diCapture) {
    diCapture.port.onmessage = e => diChunks.push(e.data);
    soTtInput.chain.output.connect(diCapture); // amped print; main capture is the DI
  }
  let recStart = audioCtx.currentTime + 0.05;
  if (t.countIn) {
    if (!isPlaying) { const pb = $('#playBtn'); if (pb) pb.click(); }
    soVbClicks(recStart, 4);
    recStart += 4 * 60 / bpm;
  }
  soTtRec = { trackId: t.id, capture, diCapture, chunks, diChunks, recStart, startedAt: audioCtx.currentTime };
  t.arm = true;
  soTtState(t.countIn ? 'Count-in...' : 'Recording...');
  soTtRender();
}
function soTtChunksToBuffer(chunks, trimStartSec, latencyMs) {
  const total = chunks.reduce((a, c) => a + c.length, 0);
  const raw = new Float32Array(total);
  let o = 0;
  chunks.forEach(c => { raw.set(c.subarray(0, Math.min(c.length, total - o)), o); o += c.length; });
  const sr = audioCtx.sampleRate;
  const skip = Math.max(0, Math.floor((trimStartSec + (latencyMs || 0) / 1000) * sr));
  const data = raw.subarray(Math.min(skip, Math.max(0, raw.length - 1)));
  const buf = audioCtx.createBuffer(1, Math.max(1, data.length), sr);
  buf.getChannelData(0).set(data);
  return buf;
}
function soTtRecordStop() {
  if (!soTtRec) return;
  const t = soTtTrack(soTtRec.trackId);
  const trim = Math.max(0, soTtRec.recStart - soTtRec.startedAt);
  const buf = soTtChunksToBuffer(soTtRec.chunks, trim, t ? t.latencyMs : 0);
  let diBuf = null;
  if (soTtRec.diCapture && soTtRec.diChunks.length) {
    diBuf = soTtChunksToBuffer(soTtRec.diChunks, trim, t ? t.latencyMs : 0);
  }
  try { soTtInput && soTtInput.gain.disconnect(soTtRec.capture); } catch (e) {}
  try { soTtInput && soTtRec.diCapture && soTtInput.chain.output.disconnect(soTtRec.diCapture); } catch (e) {}
  soTtRec = null;
  if (t) {
    const take = { id: 'take' + (++soTtSeq) + '-' + Date.now().toString(36),
      name: 'Take ' + (t.takes.length + 1), created: Date.now(), buffer: buf };
    t.takes.push(take);
    if (!t.keeperId) t.keeperId = take.id;
    soTtStoreTake(take, t.id);
    if (diBuf) {
      const ampTake = { id: 'take' + (++soTtSeq) + '-' + Date.now().toString(36),
        name: take.name + ' (amped)', created: Date.now(), buffer: diBuf };
      t.takes.push(ampTake);
      soTtStoreTake(ampTake, t.id);
    }
    soTtState('');
    toast('Take saved');
  }
  soTtRender();
}
function soTtKeeper(t) { return t.takes.find(x => x.id === t.keeperId) || t.takes[t.takes.length - 1] || null; }
async function soTtPlayTake(t, take) {
  await initAudio();
  soTtStopPlay();
  const buf = take && take.buffer;
  if (!buf) { toast('No take yet'); return; }
  const src = audioCtx.createBufferSource(); src.buffer = buf;
  const chain = soTtBuildChain(audioCtx, t);
  const g = audioCtx.createGain(); g.gain.value = t.mute ? 0 : t.vol;
  const pan = audioCtx.createStereoPanner ? audioCtx.createStereoPanner() : null;
  src.connect(chain.input);
  if (pan) { pan.pan.value = t.pan; chain.output.connect(pan); pan.connect(g); }
  else chain.output.connect(g);
  g.connect(masterGain);
  src.onended = () => { if (soTtPlay && soTtPlay.src === src) { soTtPlay = null; soTtRender(); } };
  src.start();
  soTtPlay = { trackId: t.id, takeId: take.id, src, chain, startedAt: audioCtx.currentTime, dur: buf.duration };
  soTtRender();
}
function soTtStopPlay() {
  if (!soTtPlay) return;
  try { soTtPlay.src.onended = null; soTtPlay.src.stop(); } catch (e) {}
  soTtPlay.chain.dispose();
  soTtPlay = null;
}
/* Loop-with-song: keeper loops while transport plays. */
setInterval(() => {
  if (typeof isPlaying === 'undefined') return;
  soTt.tracks.forEach(t => {
    if (!t.loopSong || t.mute) return;
    const keeper = soTtKeeper(t);
    if (!keeper || !keeper.buffer) return;
    if (isPlaying && !(soTtPlay && soTtPlay.trackId === t.id && soTtPlay.loop)) {
      initAudio().then(() => {
        if (!isPlaying || (soTtPlay && soTtPlay.loop)) return;
        const src = audioCtx.createBufferSource();
        src.buffer = keeper.buffer; src.loop = true;
        const chain = soTtBuildChain(audioCtx, t);
        const g = audioCtx.createGain(); g.gain.value = t.vol;
        src.connect(chain.input); chain.output.connect(g); g.connect(masterGain);
        src.start();
        soTtPlay = { trackId: t.id, takeId: keeper.id, src, chain, startedAt: audioCtx.currentTime, dur: keeper.buffer.duration, loop: true };
      });
    }
    if (!isPlaying && soTtPlay && soTtPlay.trackId === t.id && soTtPlay.loop) soTtStopPlay();
  });
}, 250);

/* ---------- spoken word helpers ---------- */
function soTtLoudness(buf) {
  if (!buf) return null;
  const d = buf.getChannelData(0);
  let sum = 0, peak = 0, n = 0;
  for (let i = 0; i < d.length; i += 4) { sum += d[i] * d[i]; peak = Math.max(peak, Math.abs(d[i])); n++; }
  const rmsDb = 10 * Math.log10(sum / Math.max(1, n) + 1e-12);
  return { rmsDb, peakDb: 20 * Math.log10(peak + 1e-12) };
}
function soTtTrimSilence(t) {
  const keeper = soTtKeeper(t);
  if (!keeper || !keeper.buffer) { toast('No take yet'); return null; }
  const d = keeper.buffer.getChannelData(0), sr = keeper.buffer.sampleRate;
  const thr = Math.pow(10, (t.gateDb + 6) / 20);
  let start = 0, end = d.length;
  while (start < d.length && Math.abs(d[start]) < thr) start++;
  while (end > start && Math.abs(d[end - 1]) < thr) end--;
  const pad = Math.floor(sr * 0.05);
  start = Math.max(0, start - pad); end = Math.min(d.length, end + pad);
  if (end - start < sr * 0.1) { toast('Nothing above the gate'); return null; }
  const buf = audioCtx.createBuffer(1, end - start, sr);
  buf.getChannelData(0).set(d.subarray(start, end));
  const take = { id: 'take' + (++soTtSeq) + '-' + Date.now().toString(36),
    name: keeper.name + ' trimmed', created: Date.now(), buffer: buf };
  t.takes.push(take); t.keeperId = take.id;
  soTtStoreTake(take, t.id);
  toast('Trimmed ' + ((d.length - (end - start)) / sr).toFixed(1) + 's of silence');
  soTtRender();
  return take;
}
async function soTtExport(t, format) {
  const keeper = soTtKeeper(t);
  if (!keeper || !keeper.buffer) { toast('No take yet'); return null; }
  if (format === 'mp3') {
    const mime = ['audio/mpeg', 'audio/mp4', 'audio/webm;codecs=opus'].find(m =>
      typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(m));
    if (!mime) { toast('MP3 not supported here - exporting WAV'); format = 'wav'; }
    else {
      const dest = audioCtx.createMediaStreamDestination();
      const src = audioCtx.createBufferSource(); src.buffer = keeper.buffer;
      src.connect(dest);
      const rec = new MediaRecorder(dest.stream, { mimeType: mime });
      const parts = [];
      rec.ondataavailable = e => parts.push(e.data);
      const done = new Promise(res => { rec.onstop = res; });
      rec.start(); src.start();
      src.onended = () => rec.stop();
      await done;
      const ext = mime.includes('mpeg') ? 'mp3' : mime.includes('mp4') ? 'm4a' : 'webm';
      soVbDownload(new Blob(parts, { type: mime }), t.name.replace(/\s+/g, '-').toLowerCase() + '.' + ext);
      toast('Exported ' + ext.toUpperCase());
      return ext;
    }
  }
  soVbDownload(soVbWavBlob(keeper.buffer), t.name.replace(/\s+/g, '-').toLowerCase() + '.wav');
  toast('Exported WAV');
  return 'wav';
}

/* ---------- MIDI ---------- */
function soTtVelCurve(t, vel01) {
  const curve = t ? t.velCurve : 'dynamics';
  if (curve === 'linear') return soClamp(vel01, 0.01, 1);
  if (curve === 'soft') return Math.max(0.01, Math.sqrt(vel01));
  if (curve === 'hard') return Math.max(0.01, vel01 * vel01);
  if (curve === 'fixed') return 0.85;
  return soDynVel(vel01); // dynamics setting (Off/25/50/75/100 or specific)
}
async function soTtMidiConnect() {
  if (!navigator.requestMIDIAccess) {
    soTtState('Web MIDI is not available in this browser (iOS Safari has none). Use Chrome/Edge on desktop or Android.');
    soTtRender();
    return false;
  }
  try {
    soTtMidi.access = await navigator.requestMIDIAccess();
  } catch (e) {
    soTtState('MIDI access denied.');
    soTtRender();
    return false;
  }
  const refresh = () => {
    soTtMidi.inputs = [...soTtMidi.access.inputs.values()];
    soTtMidi.inputs.forEach(inp => { inp.onmidimessage = onMidi; });
    soTtRender();
  };
  soTtMidi.access.onstatechange = refresh;
  refresh();
  toast(soTtMidi.inputs.length ? 'MIDI: ' + soTtMidi.inputs.length + ' device(s)' : 'MIDI on - no devices yet');
  return true;
}
/* Chain into the global MIDI handler: channel filter, CC learn/apply,
   velocity curve, record-to-roll for armed MIDI/Bluetooth-MIDI tracks. */
const _soTtOnMidi = onMidi;
onMidi = function (e) {
  const [st, d1, d2] = e.data;
  const kind = st & 0xf0, ch = (st & 0x0f) + 1;
  const armed = soTt.tracks.filter(t =>
    (t.type === 'midi' || (t.type === 'bluetooth' && t.btKind === 'midi')) && t.arm &&
    (!t.channel || t.channel === ch));
  if (kind === 0xb0) { // CC
    soTtMidi.lastCc = d1;
    if (typeof soGt !== 'undefined' && soGt.learnStomp >= 0) {
      soGt.midiMap[d1] = soGt.learnStomp;
      toast('CC ' + d1 + ' -> stomp ' + (soGt.learnStomp + 1));
      soGt.learnStomp = -1;
      soGtPersist();
      return;
    }
    if (typeof soGt !== 'undefined' && soGt.midiMap[d1] != null && d2 > 63) {
      soGtStomp(soGt.midiMap[d1]);
      return;
    }
    if (soTtMidi.learn) {
      const t = soTtTrack(soTtMidi.learn.trackId);
      if (t) {
        t.midiMap[d1] = soTtMidi.learn.param;
        toast('CC ' + d1 + ' -> ' + soTtMidi.learn.param);
      }
      soTtMidi.learn = null;
      soTtRender();
      return;
    }
    let handled = false;
    soTt.tracks.forEach(t => {
      const param = t.midiMap[d1];
      if (!param) return;
      handled = true;
      const v = d2 / 127;
      if (param === 'vol') { t.vol = v; if (soTtInput && soTtInput.trackId === t.id) soTtInput.monitorGain.gain.value = t.monitor ? v : 0; }
      if (param === 'pan') { t.pan = v * 2 - 1; if (soTtInput && soTtInput.pan) soTtInput.pan.pan.value = t.pan; }
      if (param === 'gain') { t.gain = v * 2; if (soTtInput && soTtInput.trackId === t.id) soTtInput.gain.gain.value = t.gain; }
      if (param === 'tempo') { bpm = Math.round(60 + v * 120); const b = $('#bpm'); if (b) b.value = bpm; }
    });
    if (handled) soTtRender();
    return;
  }
  if (kind === 0x90 && d2 > 0) {
    const t = armed[0] || soTt.tracks.find(x => x.type === 'midi');
    const vel = soTtVelCurve(t, d2 / 127);
    if (armed.length && isPlaying) {
      const absStep = playMode === 'song' ? globalStep : currentStep;
      const step = soQuantizeStep(absStep);
      let n = soClamp(d1 - 60, 0, NOTES - 1);
      if (soSnap) n = soNearestScaleNote(n);
      const idx = pianoPattern.findIndex(p => p.step === step && p.note === n && p.track === currentPianoTrack);
      if (idx === -1) pianoPattern.push({ step, note: n, vel, track: currentPianoTrack, len: 1 });
      else pianoPattern[idx].vel = vel;
      drawPianoNotes();
    }
    /* live sound at curved velocity, channel-filtered when a MIDI
       track is selected with a channel set */
    const sel = soTtSel();
    if (sel && sel.type === 'midi' && sel.channel && sel.channel !== ch) return;
    initAudio();
    playSynthNote(currentPianoTrack, d1 - 60, audioCtx.currentTime, vel, 1);
    return;
  }
  _soTtOnMidi(e);
};

/* ---------- persistence ---------- */
let soTtDb = null;
function soTtOpenDb() {
  if (soTtDb) return Promise.resolve(soTtDb);
  return new Promise((res, rej) => {
    const rq = indexedDB.open('so-tracks', 1);
    rq.onupgradeneeded = () => rq.result.createObjectStore('takes', { keyPath: 'id' });
    rq.onsuccess = () => { soTtDb = rq.result; res(soTtDb); };
    rq.onerror = () => rej(rq.error);
  });
}
async function soTtStoreTake(take, trackId) {
  try {
    const db = await soTtOpenDb();
    const ch = [];
    for (let c = 0; c < take.buffer.numberOfChannels; c++) ch.push(take.buffer.getChannelData(c).slice(0));
    await new Promise(res => {
      const tx = db.transaction('takes', 'readwrite');
      tx.objectStore('takes').put({ id: take.id, trackId, name: take.name, created: take.created,
        sr: take.buffer.sampleRate, channels: ch });
      tx.oncomplete = res; tx.onerror = res;
    });
  } catch (e) {}
}
async function soTtDeleteStoredTake(id) {
  try {
    const db = await soTtOpenDb();
    await new Promise(res => {
      const tx = db.transaction('takes', 'readwrite');
      tx.objectStore('takes').delete(id);
      tx.oncomplete = res; tx.onerror = res;
    });
  } catch (e) {}
}
function soTtSerialize() {
  const takes = [];
  const tracks = soTt.tracks.map(t => {
    t.takes.forEach(tk => {
      if (tk.buffer) {
        const s = soProjBufSer(tk.buffer);
        takes.push({ id: tk.id, trackId: t.id, name: tk.name, created: tk.created, sr: s.sr, channels: s.channels });
      } else if (tk.raw) {
        takes.push({ id: tk.id, trackId: t.id, name: tk.name, created: tk.created, sr: tk.raw.sr,
          channels: tk.raw.channels.map(c => c.slice(0)) });
      }
    });
    const meta = Object.assign({}, t, { takes: undefined, arm: false, monitor: false });
    return meta;
  });
  return { tracks, takes, sel: soTt.sel };
}
function soTtSerializeMeta() {
  return soTt.tracks.map(t => [t.id, t.type, t.name, t.vol, t.pan, t.gain, t.keeperId,
    t.takes.map(x => x.id), t.markers, t.midiMap, t.velCurve, t.channel, t.latencyMs]);
}
function soTtLoad(data) {
  soTtInputStop(); soTtStopPlay(); soTtRec = null;
  soTt = { tracks: [], sel: null };
  if (!data || !Array.isArray(data.tracks)) { soTtRender(); return; }
  data.tracks.forEach(m => {
    if (!SO_TT_TYPES[m.type]) return;
    const t = Object.assign(soTtDefaults(m.type), m, { takes: [], arm: false, monitor: false });
    soTt.tracks.push(t);
  });
  (data.takes || []).forEach(row => {
    const t = soTtTrack(row.trackId);
    if (!t) return;
    const chans = (row.channels || []).map(c => c instanceof Float32Array ? c : new Float32Array(c));
    const take = { id: row.id, name: row.name, created: row.created, buffer: null,
      raw: { sr: row.sr, channels: chans } };
    t.takes.push(take);
    soTtStoreTake({ id: row.id, name: row.name, created: row.created,
      buffer: { numberOfChannels: chans.length, sampleRate: row.sr, getChannelData: c => chans[c] } }, t.id);
  });
  soTt.sel = soTtTrack(data.sel) ? data.sel : (soTt.tracks[0] || {}).id || null;
  soTtMaterialize();
  soTtRender();
}
async function soTtMaterialize() {
  await initAudio();
  soTt.tracks.forEach(t => t.takes.forEach(tk => {
    if (!tk.buffer && tk.raw && tk.raw.channels.length) {
      const buf = audioCtx.createBuffer(tk.raw.channels.length, tk.raw.channels[0].length, tk.raw.sr);
      tk.raw.channels.forEach((c, i) => buf.getChannelData(i).set(c));
      tk.buffer = buf;
    }
  }));
  soTtRender();
}
async function soTtLoadStored() {
  try {
    const db = await soTtOpenDb();
    const rows = await new Promise((res, rej) => {
      const rq = db.transaction('takes').objectStore('takes').getAll();
      rq.onsuccess = () => res(rq.result || []); rq.onerror = () => rej(rq.error);
    });
    rows.forEach(row => {
      const t = soTtTrack(row.trackId);
      if (!t || t.takes.some(x => x.id === row.id)) return;
      t.takes.push({ id: row.id, name: row.name, created: row.created, buffer: null,
        raw: { sr: row.sr, channels: row.channels } });
    });
    soTt.tracks.forEach(t => t.takes.sort((a, b) => a.created - b.created));
    if (rows.length) soTtMaterialize();
  } catch (e) {}
}

/* ---------- UI ---------- */
const SO_TT_BTN = 'min-height:44px;padding:0 14px;border-radius:12px;background:#18181b;color:#d4d4d8;border:1px solid #27272a;font-size:14px;font-weight:600';
const SO_TT_BTN_ON = 'min-height:44px;padding:0 14px;border-radius:12px;background:#059669;color:#fff;border:1px solid #059669;font-size:14px;font-weight:600';
const SO_TT_BTN_REC = 'min-height:44px;padding:0 14px;border-radius:12px;background:#dc2626;color:#fff;border:1px solid #dc2626;font-size:14px;font-weight:600';
function soTtRow(label, inner) {
  return '<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin:8px 0">' +
    '<span style="min-width:86px;font-size:13px;color:#a1a1aa">' + label + '</span>' + inner + '</div>';
}
function soTtSlider(id, min, max, step, val) {
  return '<input id="' + id + '" type="range" min="' + min + '" max="' + max + '" step="' + step + '" value="' + val +
    '" style="flex:1;min-width:120px;height:44px;accent-color:#059669">';
}
function soTtRender() {
  const list = $('#soTtList'), detail = $('#soTtDetail');
  if (!list || !detail) return;
  const sel = soTtSel();
  list.innerHTML = soTt.tracks.length ? soTt.tracks.map(t => {
    const on = sel && t.id === sel.id;
    const rec = soTtRec && soTtRec.trackId === t.id;
    return '<button data-tt-sel="' + t.id + '" style="display:flex;align-items:center;gap:8px;width:100%;min-height:52px;text-align:left;border-radius:12px;padding:0 12px;margin-bottom:6px;' +
      (on ? 'background:#27272a;color:#fff;border:1px solid #3f3f46' : 'background:#18181b;color:#d4d4d8;border:1px solid #27272a') + '">' +
      '<span style="width:10px;height:10px;border-radius:50%;background:' + (rec ? '#ef4444' : t.arm ? '#f59e0b' : '#3f3f46') + '"></span>' +
      '<span style="flex:1;font-size:15px;font-weight:600">' + soEsc(t.name) + '</span>' +
      '<span style="font-size:12px;color:#a1a1aa">' + SO_TT_TYPES[t.type].name + (t.takes.length ? ' · ' + t.takes.length + ' take' + (t.takes.length > 1 ? 's' : '') : '') + '</span>' +
      '</button>';
  }).join('') : '<div style="color:#71717a;font-size:14px;padding:12px 2px">No tracks yet. Add one below.</div>';
  list.querySelectorAll('[data-tt-sel]').forEach(b => b.onclick = () => { soTt.sel = b.dataset.ttSel; soTtRender(); });
  if (!sel) { detail.innerHTML = ''; return; }
  const t = sel;
  const isAudio = t.type !== 'midi' && !(t.type === 'bluetooth' && t.btKind === 'midi');
  const isMidi = t.type === 'midi' || (t.type === 'bluetooth' && t.btKind === 'midi');
  const inputOn = soTtInput && soTtInput.trackId === t.id;
  const recording = soTtRec && soTtRec.trackId === t.id;
  const keeper = soTtKeeper(t);
  const loud = keeper && keeper.buffer ? soTtLoudness(keeper.buffer) : null;
  let h = '<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">' +
    '<input id="soTtName" type="text" value="' + soEsc(t.name) + '" style="flex:1;min-width:120px;height:44px;padding:0 12px;border-radius:12px;background:#18181b;border:1px solid #27272a;color:#fff;font-size:15px;font-weight:600">' +
    '<select id="soTtType" style="height:44px;border-radius:12px;background:#18181b;border:1px solid #27272a;color:#d4d4d8;padding:0 8px">' +
    Object.entries(SO_TT_TYPES).map(([id, d]) => '<option value="' + id + '"' + (t.type === id ? ' selected' : '') + '>' + d.name + '</option>').join('') +
    '</select>' +
    '<button id="soTtDelete" style="' + SO_TT_BTN + ';color:#f87171">Delete</button></div>';
  if (t.type === 'bluetooth') {
    h += soTtRow('Kind',
      '<button data-tt-btkind="audio" style="' + (t.btKind === 'audio' ? SO_TT_BTN_ON : SO_TT_BTN) + '">BT audio</button>' +
      '<button data-tt-btkind="midi" style="' + (t.btKind === 'midi' ? SO_TT_BTN_ON : SO_TT_BTN) + '">BT MIDI</button>');
    h += '<div style="font-size:12px;color:#a1a1aa;margin:4px 0">Bluetooth audio shows up only if your system exposes it as an input. Pair it in system settings first. Latency is high - compensate below.</div>';
  }
  if (isAudio) {
    const devOpts = soTtDevices.length
      ? soTtDevices.map(d => '<option value="' + soEsc(d.deviceId) + '"' +
          (soTtDeviceIds[t.id] === d.deviceId ? ' selected' : '') + '>' + soEsc(d.label) +
          (/bluetooth|airpods|headset|buds/i.test(d.label) ? ' (Bluetooth)' : '') + '</option>').join('')
      : '<option value="">' + (t.deviceLabel ? soEsc(t.deviceLabel) : 'Default input') + '</option>';
    h += soTtRow('Input',
      '<select id="soTtDevice" style="flex:1;min-width:140px;height:44px;border-radius:12px;background:#18181b;border:1px solid #27272a;color:#d4d4d8;padding:0 8px">' + devOpts + '</select>' +
      '<button id="soTtEnable" style="' + (inputOn ? SO_TT_BTN_ON : SO_TT_BTN) + '">' + (inputOn ? 'Input on' : 'Enable input') + '</button>');
    if (t.type === 'linein') {
      h += soTtRow('Channel',
        [0, 1, 2].map(c => '<button data-tt-linech="' + c + '" style="' + (t.lineChannel === c ? SO_TT_BTN_ON : SO_TT_BTN) + '">' +
          (c === 0 ? 'Stereo mix' : 'Ch ' + c) + '</button>').join(''));
      h += soTtRow('Amp',
        '<select id="soTtAmp" style="height:44px;border-radius:12px;background:#18181b;border:1px solid #27272a;color:#d4d4d8;padding:0 8px">' +
        Object.entries(SO_AMP_MODELS).map(([id, m]) => '<option value="' + id + '"' + (t.ampModel === id ? ' selected' : '') + '>' + m.name + '</option>').join('') +
        '</select>' +
        '<button id="soTtDiDual" aria-pressed="' + t.diDual + '" style="' + (t.diDual ? SO_TT_BTN_ON : SO_TT_BTN) + '">DI + amped</button>' +
        '<button id="soTtPedals" style="' + SO_TT_BTN + '">Pedalboard</button>');
    }
    h += soTtRow('Gain', soTtSlider('soTtGain', 0, 2, 0.01, t.gain) +
      '<span id="soTtGainVal" style="min-width:44px;text-align:right;color:#fff;font-weight:600">' + Math.round(t.gain * 100) + '%</span>');
    h += '<div style="display:flex;align-items:center;gap:8px;margin:8px 0">' +
      '<span style="min-width:86px;font-size:13px;color:#a1a1aa">Level</span>' +
      '<div style="flex:1;height:16px;border-radius:8px;background:#18181b;border:1px solid #27272a;overflow:hidden">' +
      '<div id="soTtMeterFill" style="height:100%;width:0%;background:#10b981;transition:width .05s"></div></div>' +
      '<span id="soTtMeterDb" style="min-width:56px;text-align:right;font-size:13px;color:#d4d4d8">-inf dB</span></div>';
    h += soTtRow('Monitor',
      '<button id="soTtMonitor" aria-pressed="' + t.monitor + '" style="' + (t.monitor ? SO_TT_BTN_ON : SO_TT_BTN) + '">' + (t.monitor ? 'On' : 'Off') + '</button>' +
      (t.monitor && (t.type === 'acoustic' || t.type === 'vocal' || t.type === 'spoken')
        ? '<span style="font-size:12px;color:#f59e0b">Headphones - speakers will feed back</span>' : ''));
    if (t.type === 'acoustic' || t.type === 'vocal') {
      h += soTtRow('Tuner', '<span id="soTtTuner" style="font-size:16px;font-weight:600;color:#6ee7b7">-</span>');
    }
    if (t.type === 'vocal') {
      h += soTtRow('Booth',
        '<button id="soTtBooth" style="' + SO_TT_BTN + '">Vocal Booth</button>' +
        '<span style="font-size:12px;color:#a1a1aa">Chain, harmonies, auto tune, lyrics live there. This track records through that chain.</span>');
    }
    if (t.type === 'spoken') {
      h += soTtRow('Gate', soTtSlider('soTtGate', -70, -20, 1, t.gateDb) +
        '<span id="soTtGateVal" style="min-width:52px;text-align:right;color:#fff;font-weight:600">' + t.gateDb + ' dB</span>');
      h += soTtRow('Loudness',
        '<span style="font-size:14px;color:#d4d4d8">' + (loud
          ? loud.rmsDb.toFixed(1) + ' dB RMS · peak ' + loud.peakDb.toFixed(1) + ' dB · target about -16'
          : 'Record a take to measure') + '</span>');
      h += soTtRow('Chapters',
        '<button id="soTtMarker" style="' + SO_TT_BTN + '">Add marker</button>' +
        '<span style="font-size:13px;color:#a1a1aa">' + (t.markers.length
          ? t.markers.map(m => soEsc(m.label) + ' ' + m.t.toFixed(1) + 's').join(' · ') : 'None yet') + '</span>');
      h += soTtRow('Finish',
        '<button id="soTtTrim" style="' + SO_TT_BTN + '">Trim silence</button>' +
        '<button id="soTtExportWav" style="' + SO_TT_BTN + '">Export WAV</button>' +
        '<button id="soTtExportMp3" style="' + SO_TT_BTN + '">Export MP3</button>');
    }
    h += soTtRow('Latency', soTtSlider('soTtLatency', 0, 500, 5, t.latencyMs) +
      '<span id="soTtLatencyVal" style="min-width:64px;text-align:right;color:#fff;font-weight:600">' + t.latencyMs + ' ms</span>');
    h += soTtRow('Record',
      '<button id="soTtArm" aria-pressed="' + t.arm + '" style="' + (t.arm ? SO_TT_BTN_ON : SO_TT_BTN) + '">Arm</button>' +
      '<button id="soTtCountIn" aria-pressed="' + t.countIn + '" style="' + (t.countIn ? SO_TT_BTN_ON : SO_TT_BTN) + '">Count-in</button>' +
      '<button id="soTtRecord" style="' + (recording ? SO_TT_BTN_REC : SO_TT_BTN) + '">' + (recording ? 'Stop' : 'Record') + '</button>' +
      '<button id="soTtLoopSong" aria-pressed="' + t.loopSong + '" style="' + (t.loopSong ? SO_TT_BTN_ON : SO_TT_BTN) + '">Loop with song</button>');
  }
  if (isMidi) {
    const devList = soTtMidi.inputs.length
      ? soTtMidi.inputs.map(i => soEsc(i.name || 'MIDI device')).join(' · ')
      : (navigator.requestMIDIAccess ? 'No devices yet' : 'Web MIDI not in this browser (iOS Safari has none)');
    h += soTtRow('Devices',
      '<button id="soTtMidiConnect" style="' + (soTtMidi.access ? SO_TT_BTN_ON : SO_TT_BTN) + '">' +
      (soTtMidi.access ? 'MIDI on' : 'Connect MIDI') + '</button>' +
      '<span style="font-size:13px;color:#a1a1aa">' + devList + '</span>');
    h += soTtRow('Channel',
      '<select id="soTtChannel" style="height:44px;border-radius:12px;background:#18181b;border:1px solid #27272a;color:#d4d4d8;padding:0 8px">' +
      '<option value="0"' + (!t.channel ? ' selected' : '') + '>All</option>' +
      Array.from({ length: 16 }, (_, i) => '<option value="' + (i + 1) + '"' + (t.channel === i + 1 ? ' selected' : '') + '>' + (i + 1) + '</option>').join('') +
      '</select>');
    h += soTtRow('Velocity',
      '<select id="soTtVelCurve" style="height:44px;border-radius:12px;background:#18181b;border:1px solid #27272a;color:#d4d4d8;padding:0 8px">' +
      [['dynamics', 'Dynamics setting'], ['linear', 'Linear'], ['soft', 'Soft'], ['hard', 'Hard'], ['fixed', 'Fixed']]
        .map(([v, l]) => '<option value="' + v + '"' + (t.velCurve === v ? ' selected' : '') + '>' + l + '</option>').join('') +
      '</select>');
    const learnBtn = param => '<button data-tt-learn="' + param + '" style="' +
      (soTtMidi.learn && soTtMidi.learn.param === param ? SO_TT_BTN_REC : SO_TT_BTN) + '">Learn ' + param + '</button>';
    h += soTtRow('Map', learnBtn('vol') + learnBtn('pan') + learnBtn('gain') + learnBtn('tempo') +
      '<span style="font-size:12px;color:#a1a1aa">' +
      (Object.entries(t.midiMap).map(([cc, p]) => 'CC' + cc + ' ' + p).join(' · ') || 'Tap Learn, twist a knob') + '</span>');
    if (t.type === 'bluetooth') {
      h += soTtRow('Latency', soTtSlider('soTtLatency', 0, 500, 5, t.latencyMs) +
        '<span id="soTtLatencyVal" style="min-width:64px;text-align:right;color:#fff;font-weight:600">' + t.latencyMs + ' ms</span>');
    }
    h += soTtRow('Record',
      '<button id="soTtRecord" aria-pressed="' + t.arm + '" style="' + (t.arm ? SO_TT_BTN_REC : SO_TT_BTN) + '">' +
      (t.arm ? 'Armed - press Play' : 'Arm record to roll') + '</button>');
  }
  h += soTtRow('Volume', soTtSlider('soTtVol', 0, 1, 0.01, t.vol) +
    '<button id="soTtMute" aria-pressed="' + t.mute + '" style="' + (t.mute ? SO_TT_BTN_ON : SO_TT_BTN) + '">Mute</button>');
  h += soTtRow('Pan', soTtSlider('soTtPan', -1, 1, 0.01, t.pan));
  if (t.takes.length) {
    h += '<div style="font-size:12px;font-weight:700;letter-spacing:.08em;color:#71717a;text-transform:uppercase;margin:14px 0 6px">Takes</div>';
    h += t.takes.map(tk => {
      const isKeeper = keeper && tk.id === keeper.id;
      const playing = soTtPlay && soTtPlay.takeId === tk.id;
      return '<div style="display:flex;align-items:center;gap:8px;padding:6px 0;border-bottom:1px solid #18181b">' +
        '<button data-tt-keeper="' + tk.id + '" aria-pressed="' + isKeeper + '" style="min-height:44px;padding:0 12px;border-radius:12px;font-size:13px;font-weight:600;' +
          (isKeeper ? 'background:#059669;color:#fff;border:1px solid #059669' : 'background:#18181b;color:#a1a1aa;border:1px solid #27272a') + '">' +
          (isKeeper ? 'Keeper' : 'Use') + '</button>' +
        '<span style="flex:1;font-size:14px;color:#e4e4e7">' + soEsc(tk.name) +
          (tk.buffer ? ' · ' + tk.buffer.duration.toFixed(1) + 's' : '') + '</span>' +
        '<canvas data-tt-wave="' + tk.id + '" width="120" height="28" style="border-radius:6px;background:#09090b"></canvas>' +
        '<button data-tt-play="' + tk.id + '" style="' + SO_TT_BTN + '">' + (playing ? 'Stop' : 'Play') + '</button>' +
        '<button data-tt-deltake="' + tk.id + '" aria-label="Delete take" style="' + SO_TT_BTN + ';color:#f87171">Del</button></div>';
    }).join('');
  }
  detail.innerHTML = h;
  /* take waveforms */
  detail.querySelectorAll('[data-tt-wave]').forEach(cv => {
    const tk = t.takes.find(x => x.id === cv.dataset.ttWave);
    if (!tk || !tk.buffer) return;
    const peaks = soVbPeaks(tk.buffer, 60);
    const g = cv.getContext('2d');
    g.fillStyle = '#34d399';
    peaks.forEach((p, i) => {
      const hh = Math.max(1, p * 26);
      g.fillRect(i * 2, 14 - hh / 2, 1.6, hh);
    });
  });
  /* wire */
  const on = (sel2, fn) => { const el = detail.querySelector(sel2); if (el) fn(el); };
  on('#soTtName', el => el.onchange = () => { t.name = el.value.trim() || t.name; soTtRender(); });
  on('#soTtType', el => el.onchange = () => {
    soTtInputStop();
    t.type = el.value;
    if (t.type === 'bluetooth' && !t.latencyMs) t.latencyMs = 180;
    soTtRender();
  });
  on('#soTtDelete', el => el.onclick = () => {
    if (soTtInput && soTtInput.trackId === t.id) soTtInputStop();
    t.takes.forEach(tk => soTtDeleteStoredTake(tk.id));
    soTt.tracks = soTt.tracks.filter(x => x.id !== t.id);
    soTt.sel = (soTt.tracks[0] || {}).id || null;
    soTtRender();
  });
  detail.querySelectorAll('[data-tt-btkind]').forEach(b => b.onclick = () => {
    soTtInputStop(); t.btKind = b.dataset.ttBtkind; soTtRender();
  });
  on('#soTtDevice', el => el.onchange = async () => {
    soTtDeviceIds[t.id] = el.value;
    const d = soTtDevices.find(x => x.deviceId === el.value);
    if (d) t.deviceLabel = d.label;
    if (soTtInput && soTtInput.trackId === t.id) { soTtInputStop(); await soTtInputStart(t); }
  });
  on('#soTtEnable', el => el.onclick = async () => {
    if (inputOn) { soTtInputStop(); soTtRender(); }
    else await soTtInputStart(t);
  });
  detail.querySelectorAll('[data-tt-linech]').forEach(b => b.onclick = async () => {
    t.lineChannel = Number(b.dataset.ttLinech);
    if (soTtInput && soTtInput.trackId === t.id) { soTtInputStop(); await soTtInputStart(t); }
    else soTtRender();
  });
  on('#soTtAmp', el => el.onchange = async () => {
    t.ampModel = el.value;
    if (soTtInput && soTtInput.trackId === t.id) { soTtInputStop(); await soTtInputStart(t); }
  });
  on('#soTtDiDual', el => el.onclick = () => { t.diDual = !t.diDual; soTtRender(); });
  on('#soTtPedals', el => el.onclick = () => {
    const b = document.querySelector('[data-tab="plugins"]'); if (b) b.click();
  });
  on('#soTtGain', el => el.oninput = () => {
    t.gain = Number(el.value);
    const v = $('#soTtGainVal'); if (v) v.textContent = Math.round(t.gain * 100) + '%';
    if (soTtInput && soTtInput.trackId === t.id) soTtInput.gain.gain.value = t.gain;
  });
  on('#soTtMonitor', el => el.onclick = () => {
    t.monitor = !t.monitor;
    if (soTtInput && soTtInput.trackId === t.id) soTtInput.monitorGain.gain.value = t.monitor ? t.vol : 0;
    soTtRender();
  });
  on('#soTtBooth', el => el.onclick = () => {
    const b = document.querySelector('[data-tab="vocal"]'); if (b) b.click();
  });
  on('#soTtGate', el => el.oninput = () => {
    t.gateDb = Number(el.value);
    const v = $('#soTtGateVal'); if (v) v.textContent = t.gateDb + ' dB';
  });
  on('#soTtMarker', el => el.onclick = () => {
    const at = soTtPlay && soTtPlay.trackId === t.id
      ? Math.max(0, audioCtx.currentTime - soTtPlay.startedAt) : (keeper && keeper.buffer ? keeper.buffer.duration : 0);
    t.markers.push({ t: Math.round(at * 10) / 10, label: 'Chapter ' + (t.markers.length + 1) });
    t.markers.sort((a, b) => a.t - b.t);
    soTtRender();
  });
  on('#soTtTrim', el => el.onclick = () => soTtTrimSilence(t));
  on('#soTtExportWav', el => el.onclick = () => soTtExport(t, 'wav'));
  on('#soTtExportMp3', el => el.onclick = () => soTtExport(t, 'mp3'));
  on('#soTtLatency', el => el.oninput = () => {
    t.latencyMs = Number(el.value);
    const v = $('#soTtLatencyVal'); if (v) v.textContent = t.latencyMs + ' ms';
  });
  on('#soTtArm', el => el.onclick = () => { t.arm = !t.arm; soTtRender(); });
  on('#soTtCountIn', el => el.onclick = () => { t.countIn = !t.countIn; soTtRender(); });
  on('#soTtLoopSong', el => el.onclick = () => { t.loopSong = !t.loopSong; soTtRender(); });
  on('#soTtRecord', el => el.onclick = () => soTtRecordToggle(t));
  on('#soTtMidiConnect', el => el.onclick = () => soTtMidiConnect());
  on('#soTtChannel', el => el.onchange = () => { t.channel = Number(el.value); });
  on('#soTtVelCurve', el => el.onchange = () => { t.velCurve = el.value; });
  detail.querySelectorAll('[data-tt-learn]').forEach(b => b.onclick = () => {
    soTtMidi.learn = { trackId: t.id, param: b.dataset.ttLearn };
    toast('Twist a knob or hit a pad');
    soTtRender();
  });
  on('#soTtVol', el => el.oninput = () => {
    t.vol = Number(el.value);
    if (soTtInput && soTtInput.trackId === t.id && t.monitor) soTtInput.monitorGain.gain.value = t.vol;
  });
  on('#soTtMute', el => el.onclick = () => { t.mute = !t.mute; soTtRender(); });
  on('#soTtPan', el => el.oninput = () => {
    t.pan = Number(el.value);
    if (soTtInput && soTtInput.pan) soTtInput.pan.pan.value = t.pan;
  });
  detail.querySelectorAll('[data-tt-keeper]').forEach(b => b.onclick = () => { t.keeperId = b.dataset.ttKeeper; soTtRender(); });
  detail.querySelectorAll('[data-tt-play]').forEach(b => b.onclick = () => {
    const tk = t.takes.find(x => x.id === b.dataset.ttPlay);
    if (soTtPlay && soTtPlay.takeId === tk.id) { soTtStopPlay(); soTtRender(); }
    else soTtPlayTake(t, tk);
  });
  detail.querySelectorAll('[data-tt-deltake]').forEach(b => b.onclick = () => {
    const id = b.dataset.ttDeltake;
    t.takes = t.takes.filter(x => x.id !== id);
    if (t.keeperId === id) t.keeperId = (t.takes[t.takes.length - 1] || {}).id || null;
    soTtDeleteStoredTake(id);
    soTtRender();
  });
}
function soBuildTracks() {
  if ($('#tab-tracks')) return;
  const jamBtn = document.querySelector('[data-tab="jam"]');
  if (!jamBtn) return;
  const btn = document.createElement('button');
  btn.dataset.tab = 'tracks';
  btn.className = 'tab-btn px-3 h-7 rounded-lg text-[13px] font-medium text-zinc-400 hover:text-zinc-200';
  btn.textContent = 'Tracks';
  jamBtn.parentNode.insertBefore(btn, jamBtn);
  btn.onclick = () => {
    $$('.tab-btn').forEach(x => x.classList.remove('active', 'bg-zinc-800', 'text-white'));
    btn.classList.add('active', 'bg-zinc-800', 'text-white');
    $$('.tab-panel').forEach(p => p.classList.add('hidden'));
    $('#tab-tracks').classList.remove('hidden');
    soActiveTab = 'tracks';
    soRefreshToolbar();
    soTtRefreshDevices().then(() => soTtRender());
  };
  const section = document.createElement('section');
  section.id = 'tab-tracks';
  section.className = 'tab-panel absolute inset-0 overflow-auto hidden';
  section.innerHTML =
    '<div class="p-3 sm:p-4 max-w-[1100px] mx-auto">' +
      '<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:10px">' +
        '<h3 class="font-semibold" style="font-size:17px">Tracks</h3><div style="flex:1"></div>' +
        Object.entries(SO_TT_TYPES).map(([id, d]) =>
          '<button data-tt-add="' + id + '" title="' + soEsc(d.hint) + '" style="' + SO_TT_BTN + '">+ ' + d.name + '</button>').join('') +
      '</div>' +
      '<div id="soTtState" style="font-size:13px;color:#f59e0b;min-height:18px;margin-bottom:6px"></div>' +
      '<div id="soTtList"></div>' +
      '<div id="soTtDetail" style="margin-top:12px;padding:14px;border-radius:16px;background:rgba(9,9,11,.7);border:1px solid #18181b"></div>' +
    '</div>';
  document.querySelector('main').appendChild(section);
  section.querySelectorAll('[data-tt-add]').forEach(b => b.onclick = () => soTtAdd(b.dataset.ttAdd));
  soTtRender();
  soTtLoadStored();
}
SO.tracks = {
  add: soTtAdd, state: () => soTt, sel: soTtSel, render: soTtRender,
  inputStart: soTtInputStart, recordToggle: soTtRecordToggle,
  midiConnect: soTtMidiConnect, velCurve: soTtVelCurve,
  serialize: soTtSerialize, load: soTtLoad, loudness: soTtLoudness,
  trimSilence: soTtTrimSilence, exportTake: soTtExport,
  input: () => soTtInput, midi: () => soTtMidi,
};


/* ================= 18. Beatbox + sample editor + producer overview =================
   Beatbox: record, rule-based hit detection/classification (spectral
   features, no AI), slice to one-shots on drum rows, optional quantize
   into the pattern. Sample editor: waveform, trim, fades, gain,
   normalize, reverse, pitch, loop, root note for pitched playback.
   Edits are non-destructive metadata on the sample (undoable in the
   editor) and honored by drum + instrument playback. */
let soBbRec = null;
let soBbHits = [];   // {t, cls, vel, sampleId}
function soSampleDefaults(s) {
  if (s.fadeIn == null) s.fadeIn = 0;
  if (s.fadeOut == null) s.fadeOut = 0;
  if (s.reverse == null) s.reverse = false;
  if (s.pitchSemi == null) s.pitchSemi = 0;
  if (s.loop == null) s.loop = false;
  return s;
}
function soSampleBuffer(s) {
  if (!s.reverse) return s.buffer;
  if (!s._revBuf) {
    const b = s.buffer, rev = audioCtx.createBuffer(b.numberOfChannels, b.length, b.sampleRate);
    for (let c = 0; c < b.numberOfChannels; c++) {
      const d = b.getChannelData(c), r = rev.getChannelData(c);
      for (let i = 0; i < d.length; i++) r[i] = d[d.length - 1 - i];
    }
    s._revBuf = rev;
  }
  return s._revBuf;
}
/* Shared envelope: fade in/out around the trimmed region. */
function soSampleEnv(g, time, len, peak, s) {
  const fi = Math.min(s.fadeIn || 0, len * 0.9);
  const fo = Math.min(s.fadeOut || 0, len * 0.9);
  g.gain.setValueAtTime(fi > 0.001 ? 0.0001 : peak, time);
  if (fi > 0.001) g.gain.linearRampToValueAtTime(peak, time + fi);
  const holdEnd = Math.max(time + fi, time + len - Math.max(fo, 0.01));
  g.gain.setValueAtTime(peak, holdEnd);
  g.gain.exponentialRampToValueAtTime(0.001, time + len);
}
async function soBbRecordToggle() {
  const btn = $('#soBbRecord');
  if (soBbRec) { soBbRecordStop(); return; }
  await initAudio();
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } });
  } catch (e) { toast('Mic unavailable'); return; }
  const src = audioCtx.createMediaStreamSource(stream);
  let capture;
  try { capture = new AudioWorkletNode(audioCtx, 'bf-vb-capture'); }
  catch (e) { stream.getTracks().forEach(t => t.stop()); toast('Recording unavailable'); return; }
  const chunks = [];
  capture.port.onmessage = e => chunks.push(e.data);
  src.connect(capture);
  soBbRec = { stream, src, capture, chunks, startedAt: audioCtx.currentTime };
  if (btn) { btn.textContent = 'Stop'; btn.style.background = '#dc2626'; btn.style.color = '#fff'; }
  const st = $('#soBbState'); if (st) st.textContent = 'Beatbox now - kick, snare, hat...';
}
function soBbRecordStop() {
  if (!soBbRec) return;
  const total = soBbRec.chunks.reduce((a, c) => a + c.length, 0);
  const raw = new Float32Array(total);
  let o = 0;
  soBbRec.chunks.forEach(c => { raw.set(c.subarray(0, Math.min(c.length, total - o)), o); o += c.length; });
  soBbRec.stream.getTracks().forEach(t => t.stop());
  try { soBbRec.src.disconnect(); } catch (e) {}
  soBbRec = null;
  const btn = $('#soBbRecord');
  if (btn) { btn.textContent = 'Record beatbox'; btn.style.background = ''; btn.style.color = ''; }
  const buf = audioCtx.createBuffer(1, Math.max(1, raw.length), audioCtx.sampleRate);
  buf.getChannelData(0).set(raw);
  soBbAnalyze(buf);
}
/* Onset detection: short-time energy with adaptive threshold.
   Classification by spectral features of the first 60 ms:
   low-band (<180 Hz) energy ratio + zero-crossing rate + decay.
   Kick = low-heavy, hat = high ZCR + short, snare = the rest. */
function soBbAnalyze(buf) {
  const d = buf.getChannelData(0), sr = buf.sampleRate;
  const hop = Math.floor(sr * 0.005), win = Math.floor(sr * 0.02);
  const frames = [];
  for (let i = 0; i + win < d.length; i += hop) {
    let e = 0;
    for (let j = 0; j < win; j += 2) e += d[i + j] * d[i + j];
    frames.push(Math.sqrt(e / (win / 2)));
  }
  const hits = [];
  let lastHit = -100;
  for (let i = 2; i < frames.length - 2; i++) {
    const prev = (frames[i - 2] + frames[i - 1]) / 2;
    if (frames[i] > 0.06 && frames[i] > prev * 2.2 + 0.03 && i - lastHit > 14) {
      hits.push({ frame: i, t: i * hop / sr, vel: Math.min(1, frames[i] * 2.5) });
      lastHit = i;
    }
  }
  soBbHits = hits.map((h, idx) => {
    const start = Math.floor(h.t * sr);
    const nextT = idx + 1 < hits.length ? hits[idx + 1].t : buf.duration;
    const sliceDur = Math.min(0.45, Math.max(0.06, nextT - h.t));
    const cls = soBbClassify(d, start, sr);
    const len = Math.floor(sliceDur * sr);
    const slice = audioCtx.createBuffer(1, len, sr);
    const sd = slice.getChannelData(0);
    for (let i = 0; i < len; i++) {
      const v = d[start + i] || 0;
      const fade = i > len - sr * 0.01 ? (len - i) / (sr * 0.01) : 1;
      sd[i] = v * fade;
    }
    const s = soSampleDefaults({
      id: 'so' + (++soSeq), name: 'Beatbox ' + cls + ' ' + (idx + 1),
      dur: sliceDur, kind: null, target: null, offset: 0, length: sliceDur,
      gain: 1, rootNote: 0, buffer: slice,
    });
    soSamples.push(s);
    return { t: h.t, cls, vel: h.vel, sampleId: s.id };
  });
  /* Assign the strongest slice of each class to its drum row. */
  const rowFor = { kick: 'kick', snare: 'snare', hat: 'chat' };
  for (const cls of ['kick', 'snare', 'hat']) {
    const best = soBbHits.filter(h => h.cls === cls).sort((a, b) => b.vel - a.vel)[0];
    if (best) {
      const s = soSamples.find(x => x.id === best.sampleId);
      if (s) soSetSampleTarget(s, rowFor[cls]);
    }
  }
  renderSampleList();
  soBbRender();
  const st = $('#soBbState');
  if (st) st.textContent = soBbHits.length
    ? soBbHits.length + ' hits: ' + ['kick', 'snare', 'hat'].map(c =>
        soBbHits.filter(h => h.cls === c).length + ' ' + c).join(', ') + '. Slices in Samples.'
    : 'No hits heard. Get closer and hit harder.';
  return soBbHits;
}
function soBbClassify(d, start, sr) {
  const len = Math.min(Math.floor(sr * 0.06), d.length - start);
  if (len < 256) return 'snare';
  let zc = 0, lowE = 0, totE = 0, prev = d[start];
  /* one-pole lowpass ~180 Hz for low-band energy */
  const a = 1 - Math.exp(-2 * Math.PI * 180 / sr);
  let lp = 0;
  for (let i = 0; i < len; i++) {
    const v = d[start + i];
    if ((v >= 0) !== (prev >= 0)) zc++;
    prev = v;
    lp += a * (v - lp);
    lowE += lp * lp;
    totE += v * v;
  }
  const zcr = zc / len;
  const lowRatio = totE > 0 ? lowE / totE : 0;
  /* decay: hat dies fast, snare body sustains */
  let earlyE = 0, lateE = 0;
  const eLen = Math.min(Math.floor(sr * 0.04), d.length - start);
  const lStart = start + Math.floor(sr * 0.05), lLen = Math.min(Math.floor(sr * 0.05), d.length - lStart);
  for (let i = 0; i < eLen; i++) earlyE += d[start + i] * d[start + i];
  for (let i = 0; i < Math.max(0, lLen); i++) lateE += d[lStart + i] * d[lStart + i];
  const decay = earlyE > 0 ? Math.sqrt((lateE / Math.max(1, lLen)) / (earlyE / Math.max(1, eLen))) : 0;
  if (lowRatio > 0.45 && zcr < 0.08) return 'kick';
  if (zcr > 0.22 && lowRatio < 0.2 && decay < 0.35) return 'hat';
  return 'snare';
}
function soBbQuantizeToPattern() {
  if (!soBbHits.length) { toast('Record beatbox first'); return 0; }
  const rowIdx = { kick: trackDefs.findIndex(t => t.id === 'kick'),
    snare: trackDefs.findIndex(t => t.id === 'snare'),
    hat: trackDefs.findIndex(t => t.id === 'chat') };
  const stepDur = 60 / bpm / 4;
  const totalSteps = patternLengthBars * 16;
  let placed = 0;
  soBbHits.forEach(h => {
    const step = Math.round(h.t / stepDur) % totalSteps;
    const r = rowIdx[h.cls];
    if (r < 0 || !pattern[r]) return;
    while (pattern[r].length <= step) pattern[r].push(0);
    pattern[r][step] = Math.max(pattern[r][step] || 0, Math.round(h.vel * 100) / 100);
    placed++;
  });
  renderSequencer();
  toast(placed + ' hits in pattern');
  return placed;
}
function soBbRender() {
  const el = $('#soBbHits');
  if (!el) return;
  el.innerHTML = soBbHits.map((h, i) =>
    '<span style="display:inline-flex;align-items:center;gap:4px;padding:4px 8px;border-radius:999px;background:#18181b;border:1px solid #27272a;font-size:12px;color:#d4d4d8">' +
    h.cls + ' ' + h.t.toFixed(2) + 's' +
    '<button data-bb-edit="' + h.sampleId + '" style="color:#6ee7b7;font-weight:600">Edit</button></span>').join(' ');
  el.querySelectorAll('[data-bb-edit]').forEach(b => b.onclick = () => {
    const s = soSamples.find(x => x.id === b.dataset.bbEdit);
    if (s) soSampleEditorOpen(s);
  });
}

/* ---------- sample editor ---------- */
let soSeSample = null, soSeUndo = null;
function soSampleEditorOpen(s) {
  if (!s) return;
  soSampleDefaults(s);
  soSeSample = s;
  soSeUndo = JSON.parse(JSON.stringify({
    offset: s.offset, length: s.length, gain: s.gain, fadeIn: s.fadeIn,
    fadeOut: s.fadeOut, reverse: s.reverse, pitchSemi: s.pitchSemi,
    loop: s.loop, rootNote: s.rootNote, name: s.name,
  }));
  let ov = $('#soSeOverlay');
  if (!ov) {
    ov = document.createElement('div');
    ov.id = 'soSeOverlay';
    ov.style.cssText = 'position:fixed;inset:0;z-index:95;background:rgba(0,0,0,.65);display:flex;align-items:flex-end;justify-content:center';
    document.body.appendChild(ov);
    ov.addEventListener('click', e => { if (e.target === ov) soSampleEditorClose(); });
  }
  ov.style.display = 'flex';
  soSeRender();
}
function soSampleEditorClose() {
  const ov = $('#soSeOverlay');
  if (ov) ov.style.display = 'none';
  soSeSample = null;
  renderSampleList();
}
function soSeRender() {
  const ov = $('#soSeOverlay'), s = soSeSample;
  if (!ov || !s) return;
  const slider = (id, label, min, max, step, val, fmt) =>
    '<div style="display:flex;align-items:center;gap:8px;margin:6px 0">' +
    '<span style="min-width:76px;font-size:13px;color:#a1a1aa">' + label + '</span>' +
    '<input id="' + id + '" type="range" min="' + min + '" max="' + max + '" step="' + step + '" value="' + val +
    '" style="flex:1;height:44px;accent-color:#059669">' +
    '<span id="' + id + 'Val" style="min-width:56px;text-align:right;font-size:13px;color:#fff;font-weight:600">' + fmt + '</span></div>';
  ov.innerHTML =
    '<div role="dialog" aria-label="Sample editor" style="background:#09090b;border:1px solid #27272a;border-bottom:none;border-radius:20px 20px 0 0;width:100%;max-width:560px;max-height:90dvh;overflow-y:auto;padding:16px">' +
      '<div style="display:flex;align-items:center;gap:8px;margin-bottom:8px">' +
        '<input id="soSeName" type="text" value="' + soEsc(s.name) + '" style="flex:1;min-width:100px;height:44px;padding:0 12px;border-radius:12px;background:#18181b;border:1px solid #27272a;color:#fff;font-size:15px;font-weight:600">' +
        '<button id="soSeClose" aria-label="Close editor" style="min-width:48px;min-height:48px;border-radius:12px;background:#18181b;color:#d4d4d8;border:1px solid #27272a;font-size:18px">✕</button>' +
      '</div>' +
      '<canvas id="soSeWave" width="520" height="110" style="width:100%;border-radius:12px;background:#000;border:1px solid #18181b"></canvas>' +
      slider('soSeStart', 'Start', 0, Math.max(0.01, s.dur - 0.02).toFixed(3), 0.005, s.offset, s.offset.toFixed(2) + 's') +
      slider('soSeLen', 'Length', 0.02, Math.max(0.02, s.dur).toFixed(3), 0.005, Math.min(s.length, s.dur - s.offset), Math.min(s.length, s.dur - s.offset).toFixed(2) + 's') +
      slider('soSeFadeIn', 'Fade in', 0, 1, 0.01, s.fadeIn, Math.round(s.fadeIn * 1000) + 'ms') +
      slider('soSeFadeOut', 'Fade out', 0, 1, 0.01, s.fadeOut, Math.round(s.fadeOut * 1000) + 'ms') +
      slider('soSeGain', 'Gain', 0, 2, 0.01, s.gain, Math.round(s.gain * 100) + '%') +
      slider('soSePitch', 'Pitch', -12, 12, 1, s.pitchSemi, (s.pitchSemi > 0 ? '+' : '') + s.pitchSemi + ' st') +
      '<div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:10px">' +
        '<button id="soSePlay" style="' + SO_TT_BTN_ON + '">Play</button>' +
        '<button id="soSeReverse" aria-pressed="' + s.reverse + '" style="' + (s.reverse ? SO_TT_BTN_ON : SO_TT_BTN) + '">Reverse</button>' +
        '<button id="soSeLoop" aria-pressed="' + s.loop + '" style="' + (s.loop ? SO_TT_BTN_ON : SO_TT_BTN) + '">Loop</button>' +
        '<button id="soSeNormalize" style="' + SO_TT_BTN + '">Normalize</button>' +
        '<button id="soSeUndo" style="' + SO_TT_BTN + '">Undo edits</button>' +
      '</div>' +
      '<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:12px">' +
        '<span style="min-width:76px;font-size:13px;color:#a1a1aa">Root note</span>' +
        '<select id="soSeRoot" style="height:44px;border-radius:12px;background:#18181b;border:1px solid #27272a;color:#d4d4d8;padding:0 8px">' +
        Array.from({ length: 24 }, (_, i) => '<option value="' + i + '"' + (s.rootNote === i ? ' selected' : '') + '>' +
          SO_NOTES12[i % 12] + (4 + Math.floor(i / 12)) + '</option>').join('') +
        '</select>' +
        '<select id="soSeAssign" style="height:44px;border-radius:12px;background:#18181b;border:1px solid #27272a;color:#d4d4d8;padding:0 8px">' +
          '<option value="">Not assigned</option>' +
          '<optgroup label="Drums">' + SO_DRUM_IDS().map(id => {
            const def = trackDefs.find(t => t.id === id);
            return '<option value="' + id + '"' + (s.target === id ? ' selected' : '') + '>' + soEsc((def && def.name) || id) + '</option>';
          }).join('') + '</optgroup>' +
          '<optgroup label="Pitched">' + SO_SYNTH_IDS.map(id =>
            '<option value="' + id + '"' + (s.target === id ? ' selected' : '') + '>' + SO_SYNTH_LABELS[id] + '</option>').join('') + '</optgroup>' +
        '</select>' +
      '</div>' +
      '<div style="font-size:12px;color:#71717a;margin-top:8px">Assign to a pitched track to play it across the piano roll, Little Hands and fretboard. Root note is the pitch you recorded.</div>' +
    '</div>';
  soSeDrawWave();
  const on = (id, fn) => { const el = ov.querySelector(id); if (el) fn(el); };
  on('#soSeClose', el => el.onclick = soSampleEditorClose);
  on('#soSeName', el => el.onchange = () => { s.name = el.value.trim() || s.name; });
  const bind = (id, get, set, fmt) => on(id, el => el.oninput = () => {
    set(Number(el.value));
    const v = ov.querySelector(id + 'Val'); if (v) v.textContent = fmt(get());
    soSeDrawWave();
  });
  bind('#soSeStart', () => s.offset, v => { s.offset = v; }, v => v.toFixed(2) + 's');
  bind('#soSeLen', () => s.length, v => { s.length = v; }, v => v.toFixed(2) + 's');
  bind('#soSeFadeIn', () => s.fadeIn, v => { s.fadeIn = v; }, v => Math.round(v * 1000) + 'ms');
  bind('#soSeFadeOut', () => s.fadeOut, v => { s.fadeOut = v; }, v => Math.round(v * 1000) + 'ms');
  bind('#soSeGain', () => s.gain, v => { s.gain = v; }, v => Math.round(v * 100) + '%');
  bind('#soSePitch', () => s.pitchSemi, v => { s.pitchSemi = v; }, v => (v > 0 ? '+' : '') + v + ' st');
  on('#soSePlay', el => el.onclick = () => soSePlay());
  on('#soSeReverse', el => el.onclick = () => { s.reverse = !s.reverse; s._revBuf = null; soSeRender(); });
  on('#soSeLoop', el => el.onclick = () => { s.loop = !s.loop; soSeRender(); });
  on('#soSeNormalize', el => el.onclick = () => {
    const d = s.buffer.getChannelData(0);
    let peak = 0;
    for (let i = 0; i < d.length; i += 2) peak = Math.max(peak, Math.abs(d[i]));
    if (peak > 0.001) { s.gain = Math.min(2, 0.95 / peak); toast('Gain ' + Math.round(s.gain * 100) + '%'); soSeRender(); }
  });
  on('#soSeUndo', el => el.onclick = () => {
    if (soSeUndo) { Object.assign(s, soSeUndo); s._revBuf = null; soSeRender(); }
  });
  on('#soSeRoot', el => el.onchange = () => { s.rootNote = Number(el.value); });
  on('#soSeAssign', el => el.onchange = () => { soSetSampleTarget(s, el.value || null); renderSampleList(); });
}
function soSeDrawWave() {
  const cv = $('#soSeWave'), s = soSeSample;
  if (!cv || !s || !s.buffer) return;
  const g = cv.getContext('2d'), W = cv.width, H = cv.height;
  g.clearRect(0, 0, W, H);
  const peaks = soVbPeaks(soSampleBuffer(s), W);
  const x0 = s.offset / s.dur * W, x1 = Math.min(1, (s.offset + s.length) / s.dur) * W;
  for (let x = 0; x < W; x++) {
    const p = peaks[x] || 0;
    const inRegion = x >= x0 && x <= x1;
    let alpha = inRegion ? 1 : 0.25;
    if (inRegion && s.fadeIn > 0) alpha *= Math.min(1, (x - x0) / Math.max(1, s.fadeIn / s.dur * W));
    if (inRegion && s.fadeOut > 0) alpha *= Math.min(1, (x1 - x) / Math.max(1, s.fadeOut / s.dur * W));
    g.fillStyle = 'rgba(52,211,153,' + alpha.toFixed(2) + ')';
    const hh = Math.max(1, p * (H - 8));
    g.fillRect(x, (H - hh) / 2, 1, hh);
  }
  g.strokeStyle = '#f59e0b';
  g.strokeRect(x0, 1, Math.max(2, x1 - x0), H - 2);
}
async function soSePlay(ctx2, dest) {
  const s = soSeSample;
  if (!s) return null;
  const ctx = ctx2 || (await initAudio(), audioCtx);
  const buf = soSampleBuffer(s);
  const src = ctx.createBufferSource(); src.buffer = buf;
  src.playbackRate.value = Math.pow(2, (s.pitchSemi || 0) / 12);
  src.loop = !!s.loop;
  const off = Math.min(s.offset, buf.duration - 0.01);
  const len = Math.max(0.02, Math.min(s.length, buf.duration - off));
  if (s.loop) { src.loopStart = off; src.loopEnd = off + len; }
  const g = ctx.createGain();
  soSampleEnv(g, ctx.currentTime, s.loop ? len * 2 : len / src.playbackRate.value, s.gain, s);
  src.connect(g); g.connect(dest || masterGain);
  src.start(0, off, s.loop ? len * 2 : len);
  return src;
}

/* ---------- producer overview: waveform per track, tap to edit ---------- */
function soProducerRender() {
  const host = $('#soProducer');
  if (!host) return;
  const rows = [];
  const drumPeaks = soTlWaveData('Drums');
  rows.push({ label: 'Drums', peaks: drumPeaks, tab: 'seq' });
  SO_SYNTH_IDS.forEach(id => rows.push({ label: SO_SYNTH_LABELS[id], peaks: soTlWaveData(id), tab: 'piano', track: id }));
  soTt.tracks.forEach(t => {
    const keeper = soTtKeeper(t);
    rows.push({ label: t.name, peaks: keeper && keeper.buffer ? soVbPeaks(keeper.buffer, 256) : new Float32Array(256),
      tab: 'tracks', trackId: t.id });
  });
  host.innerHTML = '<div style="font-size:12px;font-weight:700;letter-spacing:.08em;color:#71717a;text-transform:uppercase;margin-bottom:6px">Producer</div>' +
    rows.map((r, i) =>
      '<button data-prod="' + i + '" style="display:flex;align-items:center;gap:8px;width:100%;min-height:44px;text-align:left;border-radius:10px;padding:4px 8px;margin-bottom:4px;background:#09090b;border:1px solid #18181b">' +
      '<span style="min-width:76px;font-size:13px;font-weight:600;color:#e4e4e7">' + soEsc(r.label) + '</span>' +
      '<canvas data-prod-wave="' + i + '" width="512" height="32" style="flex:1;min-width:0;height:32px"></canvas></button>').join('');
  rows.forEach((r, i) => {
    const cv = host.querySelector('[data-prod-wave="' + i + '"]');
    if (!cv) return;
    const g = cv.getContext('2d');
    g.fillStyle = '#34d399';
    const peaks = r.peaks, per = cv.width / peaks.length;
    for (let x = 0; x < peaks.length; x++) {
      const hh = Math.max(1, (peaks[x] || 0) * 30);
      g.fillRect(x * per, 16 - hh / 2, Math.max(1, per - 0.5), hh);
    }
  });
  host.querySelectorAll('[data-prod]').forEach(b => b.onclick = () => {
    const r = rows[Number(b.dataset.prod)];
    if (r.track) {
      currentPianoTrack = r.track;
      const sel = $('#pianoTrack'); if (sel) sel.value = r.track;
      if (typeof drawPianoNotes === 'function') drawPianoNotes();
    }
    if (r.trackId) { soTt.sel = r.trackId; soTtRender(); }
    const tabBtn = document.querySelector('[data-tab="' + r.tab + '"]');
    if (tabBtn) tabBtn.click();
  });
}
function soBuildBeatbox() {
  const panel = $('#soSamples');
  if (panel && !$('#soBeatbox')) {
    const bb = document.createElement('div');
    bb.id = 'soBeatbox';
    bb.className = 'mb-4 p-3 rounded-2xl bg-zinc-950/70 border border-zinc-900';
    bb.innerHTML =
      '<div class="flex items-center gap-2 flex-wrap">' +
        '<h3 class="font-semibold text-sm">Beatbox</h3>' +
        '<button id="soBbRecord" style="' + SO_TT_BTN + '">Record beatbox</button>' +
        '<button id="soBbQuantize" style="' + SO_TT_BTN + '">Hits to pattern</button>' +
        '<span id="soBbState" class="text-[11px] text-zinc-500">Record hits, they slice onto kick / snare / hat.</span>' +
      '</div>' +
      '<div id="soBbHits" style="margin-top:8px;display:flex;gap:6px;flex-wrap:wrap"></div>';
    panel.parentNode.insertBefore(bb, panel.nextSibling);
    $('#soBbRecord').onclick = soBbRecordToggle;
    $('#soBbQuantize').onclick = soBbQuantizeToPattern;
  }
  const proj = $('#tab-project');
  if (proj && !$('#soProducer')) {
    const host = document.createElement('div');
    host.id = 'soProducer';
    host.style.cssText = 'margin:12px;padding:12px;border-radius:16px;background:rgba(9,9,11,.7);border:1px solid #18181b';
    const inner = proj.firstElementChild || proj;
    inner.insertBefore(host, inner.firstChild);
    soProducerRender();
    setInterval(() => { if (!$('#tab-project').classList.contains('hidden')) soProducerRender(); }, 4000);
  }
}
SO.beatbox = {
  analyze: soBbAnalyze, classify: soBbClassify, hits: () => soBbHits,
  quantize: soBbQuantizeToPattern, recordToggle: soBbRecordToggle,
};
SO.sampleEditor = { open: soSampleEditorOpen, close: soSampleEditorClose, play: soSePlay, current: () => soSeSample };
SO.producer = { render: soProducerRender };


/* ================= 19. Player presets + voice order =================
   One shared library: custom voice order (favorites pinned), player
   presets (voice + pedalboard + bend/pan curves for a track).
   Persists per device; presets also ride in the project file.
   Built-ins unchanged; order never changes a project's voices. */
let soLib = { order: [], favs: [], presets: [] };
try {
  const saved = JSON.parse(localStorage.getItem('so-voice-lib') || 'null');
  if (saved) soLib = Object.assign(soLib, saved);
} catch (e) {}
function soLibPersist() {
  try { localStorage.setItem('so-voice-lib', JSON.stringify(soLib)); } catch (e) {}
}
function soVoiceOrder() {
  const all = SO_VOICES.map(v => v.id);
  const favs = soLib.favs.filter(id => all.includes(id));
  const ordered = soLib.order.filter(id => all.includes(id) && !favs.includes(id));
  const rest = all.filter(id => !favs.includes(id) && !ordered.includes(id));
  return [...favs, ...ordered, ...rest];
}
function soVoiceMove(id, dir) {
  const order = soVoiceOrder().filter(x => !soLib.favs.includes(x));
  const i = order.indexOf(id), j = i + dir;
  if (i < 0 || j < 0 || j >= order.length) return false;
  [order[i], order[j]] = [order[j], order[i]];
  soLib.order = order;
  soLibPersist();
  soVoicePickerRefresh();
  return true;
}
function soVoiceFav(id) {
  const i = soLib.favs.indexOf(id);
  if (i >= 0) soLib.favs.splice(i, 1);
  else soLib.favs.push(id);
  soLibPersist();
  soVoicePickerRefresh();
  return soLib.favs.includes(id);
}
function soPresetSave(name, trackId) {
  trackId = trackId || currentPianoTrack;
  const preset = {
    id: 'preset' + Date.now().toString(36) + Math.floor(Math.random() * 999),
    name: name || ('My preset ' + (soLib.presets.length + 1)),
    voice: soTrackVoices[trackId],
    board: JSON.parse(JSON.stringify(soBoards[trackId] || [])),
    bend: (soBend[trackId] || []).map(p => ({ s: p.s, v: p.v })),
    pan: (soTl.pan[trackId] || []).map(p => ({ s: p.s, v: p.v })),
  };
  soLib.presets.push(preset);
  soLibPersist();
  soVoicePickerRefresh();
  return preset;
}
function soPresetApply(presetId, trackId) {
  const preset = soLib.presets.find(p => p.id === presetId);
  if (!preset) return false;
  trackId = trackId || currentPianoTrack;
  if (SO_VOICE_BY_ID[preset.voice]) soSetTrackVoice(trackId, preset.voice);
  soBoards[trackId] = JSON.parse(JSON.stringify(preset.board || []))
    .filter(p => p && SO_PEDALS[p.type])
    .map(p => { const d = soPedalDefaults(p.type); d.on = p.on !== false;
      if (p.model && SO_AMP_MODELS[p.model]) d.model = p.model;
      Object.assign(d.params, p.params || {}); return d; });
  if (!soBoards[trackId].length) delete soBoards[trackId];
  if (audioCtx) soBoardRebuild(trackId);
  if (typeof soRenderBoard === 'function') soRenderBoard();
  soBend[trackId] = (preset.bend || []).map(p => ({ s: p.s, v: p.v }));
  soTl.pan[trackId] = (preset.pan || []).map(p => ({ s: p.s, v: p.v }));
  if (typeof soBendLaneRefresh === 'function') soBendLaneRefresh();
  if (typeof soPanLaneRefresh === 'function') soPanLaneRefresh();
  const sel = $('#soVoice');
  if (sel && trackId === currentPianoTrack) sel.value = preset.voice;
  return true;
}
function soPresetRename(id, name) {
  const p = soLib.presets.find(x => x.id === id);
  if (!p || !name) return false;
  p.name = name;
  soLibPersist(); soVoicePickerRefresh();
  return true;
}
function soPresetDuplicate(id) {
  const p = soLib.presets.find(x => x.id === id);
  if (!p) return null;
  const copy = JSON.parse(JSON.stringify(p));
  copy.id = 'preset' + Date.now().toString(36) + Math.floor(Math.random() * 999);
  copy.name = p.name + ' copy';
  soLib.presets.splice(soLib.presets.indexOf(p) + 1, 0, copy);
  soLibPersist(); soVoicePickerRefresh();
  return copy;
}
function soPresetDelete(id) {
  soLib.presets = soLib.presets.filter(p => p.id !== id);
  soLibPersist(); soVoicePickerRefresh();
}
function soPresetMove(id, dir) {
  const i = soLib.presets.findIndex(p => p.id === id), j = i + dir;
  if (i < 0 || j < 0 || j >= soLib.presets.length) return false;
  [soLib.presets[i], soLib.presets[j]] = [soLib.presets[j], soLib.presets[i]];
  soLibPersist(); soVoicePickerRefresh();
  return true;
}
function soVoicePickerRefresh() {
  const sel = $('#soVoice');
  if (!sel) return;
  const cur = sel.value;
  const order = soVoiceOrder();
  const favs = soLib.favs.filter(id => SO_VOICE_BY_ID[id]);
  let html = '';
  if (soLib.presets.length) {
    html += '<optgroup label="My Presets">' + soLib.presets.map(p =>
      '<option value="preset:' + p.id + '">' + soEsc(p.name) + '</option>').join('') + '</optgroup>';
  }
  if (favs.length) {
    html += '<optgroup label="Favorites">' + favs.map(id =>
      '<option value="' + id + '">' + soEsc(SO_VOICE_BY_ID[id].name) + '</option>').join('') + '</optgroup>';
  }
  html += SO_VOICE_CATS.map(cat => {
    const ids = order.filter(id => SO_VOICE_BY_ID[id].cat === cat);
    if (!ids.length) return '';
    return '<optgroup label="' + cat + '">' + ids.map(id =>
      '<option value="' + id + '">' + soEsc(SO_VOICE_BY_ID[id].name) + '</option>').join('') + '</optgroup>';
  }).join('');
  sel.innerHTML = html;
  sel.value = SO_VOICE_BY_ID[cur] ? cur : (soTrackVoices[currentPianoTrack] || SO_TRACK_DEFAULT_VOICE[currentPianoTrack]);
  if (typeof soLibRender === 'function') soLibRender();
}
/* Library panel: reorder voices, favorites, presets. Lives in the
   piano tab under the toolbar area; opened from a Library button. */
function soLibRender() {
  const host = $('#soLibBody');
  if (!host) return;
  const order = soVoiceOrder();
  const rowBtn = 'min-width:44px;min-height:44px;border-radius:10px;background:#18181b;color:#d4d4d8;border:1px solid #27272a;font-size:15px';
  host.innerHTML =
    '<div style="font-size:12px;font-weight:700;letter-spacing:.08em;color:#71717a;text-transform:uppercase;margin:4px 0 6px">My presets</div>' +
    (soLib.presets.length ? soLib.presets.map(p =>
      '<div style="display:flex;align-items:center;gap:6px;padding:4px 0;border-bottom:1px solid #18181b">' +
      '<span style="flex:1;min-width:0;font-size:14px;color:#e4e4e7;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + soEsc(p.name) +
      ' <span style="color:#71717a;font-size:12px">' + soEsc((SO_VOICE_BY_ID[p.voice] || {}).name || p.voice) + '</span></span>' +
      '<button data-lib-apply="' + p.id + '" style="' + rowBtn + ';padding:0 10px">Apply</button>' +
      '<button data-lib-up="' + p.id + '" aria-label="Move preset up" style="' + rowBtn + '">↑</button>' +
      '<button data-lib-down="' + p.id + '" aria-label="Move preset down" style="' + rowBtn + '">↓</button>' +
      '<button data-lib-dup="' + p.id + '" aria-label="Duplicate preset" style="' + rowBtn + '">⧉</button>' +
      '<button data-lib-del="' + p.id + '" aria-label="Delete preset" style="' + rowBtn + ';color:#f87171">✕</button></div>').join('')
      : '<div style="font-size:13px;color:#71717a;padding:4px 0">None yet. Set a voice and board, then save.</div>') +
    '<div style="display:flex;gap:8px;margin:10px 0;flex-wrap:wrap">' +
      '<input id="soLibPresetName" type="text" placeholder="Preset name" style="flex:1;min-width:140px;height:44px;padding:0 12px;border-radius:12px;background:#18181b;border:1px solid #27272a;color:#fff">' +
      '<button id="soLibSavePreset" style="' + SO_TT_BTN_ON + '">Save preset</button>' +
    '</div>' +
    '<div style="display:flex;align-items:center;gap:8px;margin:14px 0 6px">' +
      '<div style="flex:1;font-size:12px;font-weight:700;letter-spacing:.08em;color:#71717a;text-transform:uppercase">Sound order</div>' +
      '<button id="soLibResetOrder" style="' + SO_TT_BTN + '">Reset order</button></div>' +
    order.map(id => {
      const v = SO_VOICE_BY_ID[id];
      const fav = soLib.favs.includes(id);
      return '<div style="display:flex;align-items:center;gap:6px;padding:3px 0;border-bottom:1px solid #121214">' +
        '<button data-lib-fav="' + id + '" aria-pressed="' + fav + '" aria-label="Favorite ' + soEsc(v.name) + '" style="' + rowBtn + ';color:' + (fav ? '#fbbf24' : '#52525b') + '">★</button>' +
        '<span style="flex:1;min-width:0;font-size:14px;color:#e4e4e7;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + soEsc(v.name) +
        ' <span style="color:#71717a;font-size:12px">' + v.cat + '</span></span>' +
        '<button data-lib-vup="' + id + '" aria-label="Move up" style="' + rowBtn + '">↑</button>' +
        '<button data-lib-vdown="' + id + '" aria-label="Move down" style="' + rowBtn + '">↓</button></div>';
    }).join('');
  host.querySelectorAll('[data-lib-apply]').forEach(b => b.onclick = () => {
    soPresetApply(b.dataset.libApply);
    toast('Preset applied');
    if (audioCtx) playSynthNote(currentPianoTrack, 12, audioCtx.currentTime, 0.85, 4);
  });
  host.querySelectorAll('[data-lib-up]').forEach(b => b.onclick = () => soPresetMove(b.dataset.libUp, -1));
  host.querySelectorAll('[data-lib-down]').forEach(b => b.onclick = () => soPresetMove(b.dataset.libDown, 1));
  host.querySelectorAll('[data-lib-dup]').forEach(b => b.onclick = () => soPresetDuplicate(b.dataset.libDup));
  host.querySelectorAll('[data-lib-del]').forEach(b => b.onclick = () => soPresetDelete(b.dataset.libDel));
  host.querySelectorAll('[data-lib-fav]').forEach(b => b.onclick = () => soVoiceFav(b.dataset.libFav));
  host.querySelectorAll('[data-lib-vup]').forEach(b => b.onclick = () => soVoiceMove(b.dataset.libVup, -1));
  host.querySelectorAll('[data-lib-vdown]').forEach(b => b.onclick = () => soVoiceMove(b.dataset.libVdown, 1));
  const save = host.querySelector('#soLibSavePreset');
  if (save) save.onclick = () => {
    const name = host.querySelector('#soLibPresetName').value.trim();
    soPresetSave(name || undefined);
    toast('Preset saved');
  };
  const reset = host.querySelector('#soLibResetOrder');
  if (reset) reset.onclick = () => {
    soLib.order = []; soLib.favs = [];
    soLibPersist(); soVoicePickerRefresh();
    toast('Order reset');
  };
}
function soBuildLibrary() {
  const sel = $('#soVoice');
  if (!sel || $('#soLibBtn')) { soVoicePickerRefresh(); return; }
  const btn = document.createElement('button');
  btn.id = 'soLibBtn';
  btn.className = 'h-7 px-2 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-xs text-zinc-300';
  btn.textContent = 'Library';
  sel.after(btn);
  const ov = document.createElement('div');
  ov.id = 'soLibOverlay';
  ov.style.cssText = 'position:fixed;inset:0;z-index:95;background:rgba(0,0,0,.65);display:none;align-items:flex-end;justify-content:center';
  ov.innerHTML =
    '<div role="dialog" aria-label="Sound library" style="background:#09090b;border:1px solid #27272a;border-bottom:none;border-radius:20px 20px 0 0;width:100%;max-width:560px;max-height:90dvh;display:flex;flex-direction:column">' +
      '<div style="display:flex;align-items:center;gap:8px;padding:14px 16px 8px">' +
        '<div style="font-size:17px;font-weight:700;color:#fff;flex:1">Sound Library</div>' +
        '<button id="soLibClose" aria-label="Close library" style="min-width:48px;min-height:48px;border-radius:12px;background:#18181b;color:#d4d4d8;border:1px solid #27272a;font-size:18px">✕</button>' +
      '</div>' +
      '<div id="soLibBody" style="overflow-y:auto;padding:8px 16px 24px;-webkit-overflow-scrolling:touch"></div>' +
    '</div>';
  document.body.appendChild(ov);
  btn.onclick = () => { ov.style.display = 'flex'; soLibRender(); };
  ov.querySelector('#soLibClose').onclick = () => { ov.style.display = 'none'; };
  ov.addEventListener('click', e => { if (e.target === ov) ov.style.display = 'none'; });
  /* picker: preset values apply the whole preset */
  const origOnChange = sel.onchange;
  sel.onchange = () => {
    if (sel.value.startsWith('preset:')) {
      soPresetApply(sel.value.slice(7));
      if (audioCtx) playSynthNote(currentPianoTrack, 12, audioCtx.currentTime, 0.85, 4);
      return;
    }
    if (origOnChange) origOnChange();
  };
  soVoicePickerRefresh();
}
SO.library = {
  order: soVoiceOrder, move: soVoiceMove, fav: soVoiceFav,
  savePreset: soPresetSave, applyPreset: soPresetApply,
  renamePreset: soPresetRename, duplicatePreset: soPresetDuplicate,
  deletePreset: soPresetDelete, movePreset: soPresetMove,
  state: () => soLib, refresh: soVoicePickerRefresh,
};


/* ================= 20. Guitarist mode =================
   Full-screen live rig for an input track: big stomp pedalboard
   (existing pedal engine), amp knobs, preset banks, tuner,
   metronome, backing transport, record take, loop pedal.
   Rig presets persist per device and ride in the project file. */
let soGt = {
  open: false, trackId: null, board: null, presets: [], cur: -1,
  metro: false, quantizeLoop: true, midiMap: {}, learnStomp: -1,
};
try {
  const saved = JSON.parse(localStorage.getItem('so-guitarist') || 'null');
  if (saved) soGt = Object.assign(soGt, saved, { open: false, learnStomp: -1 });
} catch (e) {}
if (!soGt.board) {
  soGt.board = [
    Object.assign(soPedalDefaults('drive'), { on: false }),
    Object.assign(soPedalDefaults('amp'), { model: 'tweed' }),
    Object.assign(soPedalDefaults('chorus'), { on: false }),
    Object.assign(soPedalDefaults('delay'), { on: false }),
    Object.assign(soPedalDefaults('reverb'), { on: true }),
  ];
}
let soGtInput = null;  // {stream, src, gain, analyser, units, out, timer, freq, level}
let soGtLoop = null;   // {state:'idle'|'rec'|'play'|'overdub', buffer, src, chunks, capture, startedAt}
let soGtMetroTimer = null, soGtMetroBeat = 0;
function soGtPersist() {
  try {
    localStorage.setItem('so-guitarist', JSON.stringify({
      board: soGt.board, presets: soGt.presets, cur: soGt.cur,
      quantizeLoop: soGt.quantizeLoop, midiMap: soGt.midiMap,
    }));
  } catch (e) {}
}
function soGtAmp() { return soGt.board.find(p => p.type === 'amp'); }
async function soGtInputStart() {
  if (soGtInput) return true;
  await initAudio();
  soTtInputStop();
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, latency: { ideal: 0.005 } },
    });
  } catch (e) {
    soGtState('Input blocked. Allow microphone access, then tap Enable input.');
    return false;
  }
  const src = audioCtx.createMediaStreamSource(stream);
  const gain = audioCtx.createGain(); gain.gain.value = 1;
  const analyser = audioCtx.createAnalyser(); analyser.fftSize = 2048;
  src.connect(gain); gain.connect(analyser);
  const out = audioCtx.createGain(); out.gain.value = 0.9;
  out.connect(masterGain);
  soGtInput = { stream, src, gain, analyser, units: [], out, freq: 0, level: 0 };
  soGtRebuild();
  const buf = new Float32Array(2048);
  soGtInput.timer = setInterval(() => {
    analyser.getFloatTimeDomainData(buf);
    let peak = 0;
    for (let i = 0; i < buf.length; i++) peak = Math.max(peak, Math.abs(buf[i]));
    soGtInput.level = peak;
    const f = soDetectPitch(buf, audioCtx.sampleRate);
    soGtInput.freq = f || 0;
    const el = $('#soGtTuner');
    if (el) {
      if (f) {
        const midi = 69 + 12 * Math.log2(f / 440);
        const near = Math.round(midi), cents = Math.round((midi - near) * 100);
        el.textContent = soPlayNoteName(near) + ' ' + (cents >= 0 ? '+' : '') + cents + 'c';
        el.style.color = Math.abs(cents) <= 5 ? '#34d399' : '#fbbf24';
      } else { el.textContent = '-'; el.style.color = '#71717a'; }
    }
    const meter = $('#soGtMeterFill');
    if (meter) meter.style.width = Math.min(100, peak * 100) + '%';
  }, 60);
  soGtState('');
  soGtRender();
  return true;
}
function soGtRebuild() {
  if (!soGtInput) return;
  soGtInput.units.forEach(u => { try { u.input.disconnect(); u.output.disconnect(); } catch (e) {} });
  try { soGtInput.gain.disconnect(); } catch (e) {}
  soGtInput.gain.connect(soGtInput.analyser);
  let last = soGtInput.gain;
  soGtInput.units = soGt.board.map(pedal => {
    const unit = soBuildPedal(audioCtx, pedal);
    last.connect(unit.input);
    last = unit.output;
    return unit;
  });
  last.connect(soGtInput.out);
}
function soGtInputStop() {
  if (!soGtInput) return;
  clearInterval(soGtInput.timer);
  soGtInput.stream.getTracks().forEach(t => t.stop());
  try { soGtInput.src.disconnect(); soGtInput.out.disconnect(); } catch (e) {}
  soGtInput = null;
}
function soGtStomp(i) {
  const pedal = soGt.board[i];
  if (!pedal) return false;
  pedal.on = !pedal.on;
  if (soGtInput && soGtInput.units[i]) soGtInput.units[i].setOn(pedal.on);
  soGtPersist();
  soGtRender();
  return pedal.on;
}
function soGtPresetSave(name) {
  const preset = { name: name || ('Rig ' + (soGt.presets.length + 1)),
    board: JSON.parse(JSON.stringify(soGt.board)) };
  soGt.presets.push(preset);
  soGt.cur = soGt.presets.length - 1;
  soGtPersist(); soGtRender();
  return preset;
}
function soGtPresetRecall(i) {
  if (!soGt.presets.length) return false;
  soGt.cur = ((i % soGt.presets.length) + soGt.presets.length) % soGt.presets.length;
  soGt.board = JSON.parse(JSON.stringify(soGt.presets[soGt.cur].board))
    .filter(p => p && SO_PEDALS[p.type])
    .map(p => { const d = soPedalDefaults(p.type); d.on = p.on !== false;
      if (p.model && SO_AMP_MODELS[p.model]) d.model = p.model;
      Object.assign(d.params, p.params || {}); return d; });
  soGtRebuild();
  soGtPersist(); soGtRender();
  return true;
}
function soGtMetroToggle() {
  soGt.metro = !soGt.metro;
  if (soGt.metro) {
    soGtMetroBeat = 0;
    const tick = () => {
      if (!soGt.metro) return;
      const accent = soGtMetroBeat % (timeSig || 4) === 0;
      if (audioCtx) {
        const o = audioCtx.createOscillator(), g = audioCtx.createGain();
        o.frequency.value = accent ? 1560 : 1040;
        const t = audioCtx.currentTime;
        g.gain.setValueAtTime(accent ? 0.25 : 0.15, t);
        g.gain.exponentialRampToValueAtTime(0.001, t + 0.06);
        o.connect(g); g.connect(masterGain);
        o.start(t); o.stop(t + 0.08);
      }
      const el = $('#soGtMetroFlash');
      if (el) { el.style.background = accent ? '#34d399' : '#3f3f46';
        setTimeout(() => { el.style.background = '#18181b'; }, 90); }
      soGtMetroBeat++;
      soGtMetroTimer = setTimeout(tick, 60000 / bpm);
    };
    initAudio().then(tick);
  } else if (soGtMetroTimer) clearTimeout(soGtMetroTimer);
  soGtRender();
}
/* Loop pedal: tap record, tap again to close (quantized to bars),
   tap for overdub, hold-ish Stop button to stop, Clear to erase. */
async function soGtLoopTap() {
  if (!soGtLoop) soGtLoop = { state: 'idle', buffer: null, src: null, chunks: [], capture: null };
  const L = soGtLoop;
  if (L.state === 'idle' || L.state === 'play') {
    if (!await soGtInputStart()) return;
    let capture;
    try { capture = new AudioWorkletNode(audioCtx, 'bf-vb-capture'); }
    catch (e) { toast('Loop unavailable'); return; }
    L.chunks = [];
    capture.port.onmessage = e => L.chunks.push(e.data);
    soGtInput.out.connect(capture);
    L.capture = capture;
    L.state = L.buffer ? 'overdub' : 'rec';
    L.startedAt = audioCtx.currentTime;
    soGtRender();
    return;
  }
  /* close rec/overdub */
  const total = L.chunks.reduce((a, c) => a + c.length, 0);
  const raw = new Float32Array(total);
  let o = 0;
  L.chunks.forEach(c => { raw.set(c.subarray(0, Math.min(c.length, total - o)), o); o += c.length; });
  try { soGtInput.out.disconnect(L.capture); } catch (e) {}
  L.capture = null;
  const sr = audioCtx.sampleRate;
  if (L.state === 'rec') {
    let len = raw.length;
    if (soGt.quantizeLoop) {
      const barSamples = Math.floor(sr * 4 * 60 / bpm);
      len = Math.max(barSamples, Math.round(raw.length / barSamples) * barSamples);
    }
    const buf = audioCtx.createBuffer(1, len, sr);
    buf.getChannelData(0).set(raw.subarray(0, Math.min(len, raw.length)));
    L.buffer = buf;
  } else if (L.buffer) {
    const d = L.buffer.getChannelData(0);
    for (let i = 0; i < raw.length; i++) d[i % d.length] += raw[i] * 0.9;
  }
  L.state = 'play';
  soGtLoopPlay();
  soGtRender();
}
function soGtLoopPlay() {
  const L = soGtLoop;
  if (!L || !L.buffer) return;
  soGtLoopStopSrc();
  const src = audioCtx.createBufferSource();
  src.buffer = L.buffer; src.loop = true;
  const g = audioCtx.createGain(); g.gain.value = 0.9;
  src.connect(g); g.connect(masterGain);
  src.start();
  L.src = src;
}
function soGtLoopStopSrc() {
  if (soGtLoop && soGtLoop.src) { try { soGtLoop.src.stop(); } catch (e) {} soGtLoop.src = null; }
}
function soGtLoopStop() {
  if (!soGtLoop) return;
  soGtLoopStopSrc();
  if (soGtLoop.capture && soGtInput) { try { soGtInput.out.disconnect(soGtLoop.capture); } catch (e) {} }
  soGtLoop.state = 'idle';
  soGtRender();
}
function soGtLoopClear() {
  soGtLoopStop();
  if (soGtLoop) soGtLoop.buffer = null;
  soGtRender();
}
async function soGtRecordTake() {
  let t = soTtTrack(soGt.trackId) || soTtSel();
  if (!t || t.type === 'midi') t = soTtAdd('linein');
  soGt.trackId = t.id;
  if (soTtRec) { soTtRecordStop(); toast('Take saved to ' + t.name); soGtRender(); return; }
  /* record through the rig: capture the rig output into the track */
  if (!await soGtInputStart()) return;
  let capture;
  try { capture = new AudioWorkletNode(audioCtx, 'bf-vb-capture'); }
  catch (e) { toast('Recording unavailable'); return; }
  const chunks = [];
  capture.port.onmessage = e => chunks.push(e.data);
  soGtInput.out.connect(capture);
  soGt.takeCapture = { capture, chunks, trackId: t.id };
  soTtRec = { trackId: t.id, capture, chunks, diChunks: [], recStart: audioCtx.currentTime, startedAt: audioCtx.currentTime };
  toast('Recording take - tap again to stop');
  soGtRender();
}
function soGtState(msg) { const el = $('#soGtState'); if (el) el.textContent = msg || ''; }
function soGtRender() {
  const host = $('#soGtBody');
  if (!host || !soGt.open) return;
  const amp = soGtAmp();
  const knob = (param, label, min, max) =>
    '<div style="text-align:center;min-width:0">' +
    '<div style="font-size:12px;color:#a1a1aa">' + label + '</div>' +
    '<input data-gt-knob="' + param + '" type="range" min="' + min + '" max="' + max + '" step="0.1" value="' + (amp ? amp.params[param] : 0) +
    '" style="width:100%;height:52px;accent-color:#f59e0b">' +
    '<div style="font-size:13px;color:#fff;font-weight:600">' + (amp ? amp.params[param] : '-') + '</div></div>';
  const latencyMs = audioCtx ? Math.round(((audioCtx.outputLatency || 0) + (audioCtx.baseLatency || 0)) * 1000) : 0;
  host.innerHTML =
    '<div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">' +
      '<div style="text-align:center;min-width:96px">' +
        '<div style="font-size:11px;color:#71717a;text-transform:uppercase;letter-spacing:.08em">Tuner</div>' +
        '<div id="soGtTuner" style="font-size:30px;font-weight:700;color:#71717a">-</div></div>' +
      '<div style="flex:1;min-width:120px">' +
        '<div style="height:14px;border-radius:7px;background:#18181b;border:1px solid #27272a;overflow:hidden">' +
        '<div id="soGtMeterFill" style="height:100%;width:0%;background:#10b981"></div></div>' +
        '<div style="font-size:12px;color:#a1a1aa;margin-top:4px">Latency ~' + latencyMs + ' ms · headphones for mic</div></div>' +
      '<button id="soGtEnable" style="' + (soGtInput ? SO_TT_BTN_ON : SO_TT_BTN) + '">' + (soGtInput ? 'Input on' : 'Enable input') + '</button>' +
    '</div>' +
    '<div id="soGtState" style="font-size:13px;color:#f59e0b;min-height:18px;margin:6px 0"></div>' +
    '<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin:8px 0">' +
      '<button id="soGtPresetPrev" aria-label="Previous rig" style="min-width:56px;min-height:56px;border-radius:14px;background:#18181b;color:#fff;border:1px solid #27272a;font-size:20px">‹</button>' +
      '<div style="flex:1;text-align:center;font-size:17px;font-weight:700;color:#fff">' +
        (soGt.cur >= 0 && soGt.presets[soGt.cur] ? soEsc(soGt.presets[soGt.cur].name) : 'Live rig') + '</div>' +
      '<button id="soGtPresetNext" aria-label="Next rig" style="min-width:56px;min-height:56px;border-radius:14px;background:#18181b;color:#fff;border:1px solid #27272a;font-size:20px">›</button>' +
      '<button id="soGtPresetSave" style="' + SO_TT_BTN + '">Save rig</button>' +
    '</div>' +
    '<div style="display:flex;gap:8px;flex-wrap:wrap;margin:8px 0">' +
      '<select id="soGtAmpModel" style="height:52px;border-radius:12px;background:#18181b;border:1px solid #27272a;color:#fff;padding:0 10px;font-size:15px">' +
      Object.entries(SO_AMP_MODELS).map(([id, m]) =>
        '<option value="' + id + '"' + (amp && amp.model === id ? ' selected' : '') + '>' + m.name + '</option>').join('') +
      '</select></div>' +
    '<div style="display:grid;grid-template-columns:repeat(4,1fr);gap:8px;margin:8px 0">' +
      knob('gain', 'Gain', 0, 10) + knob('bass', 'Bass', -10, 10) +
      knob('mid', 'Mid', -10, 10) + knob('treble', 'Treble', -10, 10) +
    '</div>' +
    '<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(104px,1fr));gap:10px;margin:12px 0">' +
      soGt.board.map((pedal, i) => {
        const def = SO_PEDALS[pedal.type];
        return '<button data-gt-stomp="' + i + '" aria-pressed="' + pedal.on + '" style="min-height:104px;border-radius:16px;padding:10px;' +
          'background:' + (pedal.on ? def.color : '#18181b') + ';color:#fff;border:2px solid ' + (pedal.on ? '#fff3' : '#27272a') + ';opacity:' + (pedal.on ? 1 : 0.65) + '">' +
          '<div style="font-size:16px;font-weight:700">' + def.name + '</div>' +
          '<div style="font-size:12px;margin-top:4px">' + (pedal.on ? 'ON' : 'off') + ' · key ' + (i + 1) + '</div>' +
          '<div data-gt-learn="' + i + '" style="font-size:11px;margin-top:6px;text-decoration:underline">MIDI learn</div>' +
          '</button>';
      }).join('') +
    '</div>' +
    '<div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin:10px 0">' +
      '<button id="soGtAddPedal" style="' + SO_TT_BTN + '">+ Pedal</button>' +
      '<select id="soGtPedalType" style="height:44px;border-radius:12px;background:#18181b;border:1px solid #27272a;color:#d4d4d8;padding:0 8px">' +
      Object.entries(SO_PEDALS).filter(([id]) => id !== 'amp').map(([id, d]) =>
        '<option value="' + id + '">' + d.name + '</option>').join('') + '</select>' +
      '<button id="soGtRemovePedal" style="' + SO_TT_BTN + '">Remove last</button>' +
    '</div>' +
    '<div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin:12px 0">' +
      '<span id="soGtMetroFlash" style="width:18px;height:18px;border-radius:50%;background:#18181b;border:1px solid #27272a;display:inline-block"></span>' +
      '<button id="soGtMetro" aria-pressed="' + soGt.metro + '" style="' + (soGt.metro ? SO_TT_BTN_ON : SO_TT_BTN) + '">Metronome ' + bpm + '</button>' +
      '<button id="soGtBacking" style="' + SO_TT_BTN + '">' + (isPlaying ? 'Stop backing' : 'Play backing') + '</button>' +
      '<button id="soGtTake" style="' + (soTtRec ? SO_TT_BTN_REC : SO_TT_BTN) + '">' + (soTtRec ? 'Stop take' : 'Record take') + '</button>' +
    '</div>' +
    '<div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin:12px 0;padding:12px;border-radius:14px;border:1px solid #27272a">' +
      '<span style="font-size:14px;font-weight:700;color:#fff">Loop</span>' +
      '<button id="soGtLoop" style="min-width:96px;min-height:56px;border-radius:14px;font-size:15px;font-weight:700;' +
        (soGtLoop && (soGtLoop.state === 'rec' || soGtLoop.state === 'overdub')
          ? 'background:#dc2626;color:#fff;border:1px solid #dc2626'
          : soGtLoop && soGtLoop.state === 'play'
            ? 'background:#059669;color:#fff;border:1px solid #059669'
            : 'background:#18181b;color:#fff;border:1px solid #27272a') + '">' +
        (!soGtLoop || soGtLoop.state === 'idle' ? (soGtLoop && soGtLoop.buffer ? 'Overdub' : 'Record')
          : soGtLoop.state === 'play' ? 'Overdub' : 'Close loop') + '</button>' +
      '<button id="soGtLoopStop" style="' + SO_TT_BTN + '">Stop</button>' +
      '<button id="soGtLoopClear" style="' + SO_TT_BTN + '">Clear</button>' +
      '<button id="soGtLoopQuant" aria-pressed="' + soGt.quantizeLoop + '" style="' + (soGt.quantizeLoop ? SO_TT_BTN_ON : SO_TT_BTN) + '">Quantize bars</button>' +
      '<span style="font-size:12px;color:#a1a1aa">' + (soGtLoop && soGtLoop.buffer
        ? 'Loop ' + soGtLoop.buffer.duration.toFixed(1) + 's' : 'No loop yet') + '</span>' +
    '</div>';
  const on = (id, fn) => { const el = host.querySelector(id); if (el) fn(el); };
  on('#soGtEnable', el => el.onclick = async () => {
    if (soGtInput) { soGtInputStop(); soGtRender(); } else await soGtInputStart();
  });
  on('#soGtPresetPrev', el => el.onclick = () => soGtPresetRecall(soGt.cur - 1));
  on('#soGtPresetNext', el => el.onclick = () => soGtPresetRecall(soGt.cur + 1));
  on('#soGtPresetSave', el => el.onclick = () => { soGtPresetSave(); toast('Rig saved'); });
  on('#soGtAmpModel', el => el.onchange = () => {
    if (amp) { amp.model = el.value; amp.on = true; soGtRebuild(); soGtPersist(); soGtRender(); }
  });
  host.querySelectorAll('[data-gt-knob]').forEach(el => el.oninput = () => {
    if (!amp) return;
    amp.params[el.dataset.gtKnob] = Number(el.value);
    const i = soGt.board.indexOf(amp);
    if (soGtInput && soGtInput.units[i]) soGtInput.units[i].apply(amp);
    el.nextElementSibling.textContent = el.value;
    soGtPersist();
  });
  host.querySelectorAll('[data-gt-stomp]').forEach(b => b.onclick = e => {
    if (e.target.dataset.gtLearn != null) {
      soGt.learnStomp = Number(e.target.dataset.gtLearn);
      toast('Twist a knob or hit a pad');
      return;
    }
    soGtStomp(Number(b.dataset.gtStomp));
  });
  on('#soGtAddPedal', el => el.onclick = () => {
    const type = host.querySelector('#soGtPedalType').value;
    soGt.board.push(soPedalDefaults(type));
    soGtRebuild(); soGtPersist(); soGtRender();
  });
  on('#soGtRemovePedal', el => el.onclick = () => {
    if (soGt.board.length > 1) soGt.board.pop();
    soGtRebuild(); soGtPersist(); soGtRender();
  });
  on('#soGtMetro', el => el.onclick = soGtMetroToggle);
  on('#soGtBacking', el => el.onclick = () => {
    const pb = $('#playBtn'); if (pb) pb.click();
    setTimeout(soGtRender, 150);
  });
  on('#soGtTake', el => el.onclick = soGtRecordTake);
  on('#soGtLoop', el => el.onclick = soGtLoopTap);
  on('#soGtLoopStop', el => el.onclick = soGtLoopStop);
  on('#soGtLoopClear', el => el.onclick = soGtLoopClear);
  on('#soGtLoopQuant', el => el.onclick = () => { soGt.quantizeLoop = !soGt.quantizeLoop; soGtPersist(); soGtRender(); });
}
function soGtOpen(trackId) {
  soGt.open = true;
  if (trackId) soGt.trackId = trackId;
  let ov = $('#soGtOverlay');
  if (!ov) {
    ov = document.createElement('div');
    ov.id = 'soGtOverlay';
    ov.style.cssText = 'position:fixed;inset:0;z-index:96;background:#09090b;display:none;flex-direction:column';
    ov.innerHTML =
      '<div style="display:flex;align-items:center;gap:8px;padding:12px 16px;border-bottom:1px solid #18181b">' +
        '<div style="font-size:18px;font-weight:700;color:#fff;flex:1">Guitarist</div>' +
        '<button id="soGtClose" style="' + SO_TT_BTN + '">Done</button></div>' +
      '<div id="soGtBody" style="flex:1;overflow-y:auto;padding:14px 16px 28px;max-width:980px;width:100%;margin:0 auto;-webkit-overflow-scrolling:touch"></div>';
    document.body.appendChild(ov);
    ov.querySelector('#soGtClose').onclick = soGtClose;
    document.addEventListener('keydown', e => {
      if (!soGt.open) return;
      if (/INPUT|SELECT|TEXTAREA/.test(document.activeElement.tagName)) return;
      if (e.key >= '1' && e.key <= '9') soGtStomp(Number(e.key) - 1);
      if (e.key === 'ArrowRight') soGtPresetRecall(soGt.cur + 1);
      if (e.key === 'ArrowLeft') soGtPresetRecall(soGt.cur - 1);
      if (e.key === 'Escape') soGtClose();
    });
  }
  ov.style.display = 'flex';
  soGtRender();
}
function soGtClose() {
  soGt.open = false;
  const ov = $('#soGtOverlay');
  if (ov) ov.style.display = 'none';
  if (soGt.metro) soGtMetroToggle();
}
function soBuildGuitarist() {
  /* Entry point lives in the Tracks detail; add a floating opener too. */
  if ($('#soGtFab')) return;
  const fab = document.createElement('button');
  fab.id = 'soGtFab';
  fab.textContent = 'Guitarist';
  fab.style.cssText = 'position:fixed;right:12px;bottom:calc(72px + env(safe-area-inset-bottom));z-index:80;height:48px;padding:0 16px;border-radius:14px;background:#b45309;color:#fff;border:1px solid #92400e;font-size:14px;font-weight:700;box-shadow:0 4px 16px rgba(0,0,0,.5)';
  fab.onclick = () => soGtOpen();
  document.body.appendChild(fab);
}
SO.guitarist = {
  open: soGtOpen, close: soGtClose, stomp: soGtStomp,
  savePreset: soGtPresetSave, recall: soGtPresetRecall,
  inputStart: soGtInputStart, loopTap: soGtLoopTap,
  loop: () => soGtLoop, state: () => soGt, input: () => soGtInput,
  recordTake: soGtRecordTake, metro: soGtMetroToggle,
};


/* ================= 21. Tuner + Metronome =================
   Standalone tools: tuner (mic, big note, cents, string mode,
   A440 adjust, in-tune lock) and metronome (BPM/time-sig aware,
   accent, subdivisions, count-in, sounds, visual flash).
   Metronome is local only in Jam. */
const SO_TUNER_TUNINGS = {
  guitar: { name: 'Guitar', strings: [40, 45, 50, 55, 59, 64] },
  bass:   { name: 'Bass',   strings: [28, 33, 38, 43] },
  ukulele:{ name: 'Ukulele',strings: [67, 60, 64, 69] },
};
let soTuner = { open: false, instrument: 'guitar', stringIdx: -1, a440: 440, freq: 0, lock: false };
let soTunerInput = null;
let soMetro = { on: false, subdiv: 1, sound: 'click', vol: 0.7, countInBars: 1, flash: true };
try {
  const saved = JSON.parse(localStorage.getItem('so-metro') || 'null');
  if (saved) soMetro = Object.assign(soMetro, saved, { on: false });
  const t = JSON.parse(localStorage.getItem('so-tuner') || 'null');
  if (t) soTuner = Object.assign(soTuner, t, { open: false, freq: 0, lock: false });
} catch (e) {}
function soMetroPersist() {
  try { localStorage.setItem('so-metro', JSON.stringify(soMetro)); } catch (e) {}
  try { localStorage.setItem('so-tuner', JSON.stringify(
    { instrument: soTuner.instrument, a440: soTuner.a440 })); } catch (e) {}
}
function soTunerNote(freq) {
  if (!freq) return null;
  const midi = 69 + 12 * Math.log2(freq / soTuner.a440);
  const near = Math.round(midi);
  return { midi: near, cents: Math.round((midi - near) * 100), name: soPlayNoteName(near) };
}
function soTunerStringTarget(freq) {
  const strings = SO_TUNER_TUNINGS[soTuner.instrument].strings;
  if (soTuner.stringIdx >= 0) return soTuner.stringIdx;
  if (!freq) return -1;
  const midi = 69 + 12 * Math.log2(freq / soTuner.a440);
  let best = 0, bd = 1e9;
  strings.forEach((s, i) => { const d = Math.abs(s - midi); if (d < bd) { bd = d; best = i; } });
  return best;
}
async function soTunerStart() {
  if (soTunerInput) return true;
  await initAudio();
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } });
  } catch (e) {
    const el = $('#soTunerState');
    if (el) el.textContent = 'Mic blocked. Allow access, then tap Start.';
    return false;
  }
  const src = audioCtx.createMediaStreamSource(stream);
  const analyser = audioCtx.createAnalyser(); analyser.fftSize = 4096;
  src.connect(analyser);
  const buf = new Float32Array(4096);
  const timer = setInterval(() => {
    analyser.getFloatTimeDomainData(buf);
    const f = soDetectPitch(buf, audioCtx.sampleRate);
    soTuner.freq = f || 0;
    soTunerRender();
  }, 70);
  soTunerInput = { stream, src, analyser, timer };
  soTunerRender();
  return true;
}
function soTunerStop() {
  if (!soTunerInput) return;
  clearInterval(soTunerInput.timer);
  soTunerInput.stream.getTracks().forEach(t => t.stop());
  try { soTunerInput.src.disconnect(); } catch (e) {}
  soTunerInput = null;
  soTuner.freq = 0;
}
function soTunerRender() {
  const host = $('#soTunerBody');
  if (!host || !soTuner.open) return;
  const note = soTunerNote(soTuner.freq);
  const targetIdx = soTunerStringTarget(soTuner.freq);
  const strings = SO_TUNER_TUNINGS[soTuner.instrument].strings;
  const targetMidi = targetIdx >= 0 ? strings[targetIdx] : null;
  const centsToTarget = (note && targetMidi != null)
    ? Math.round((69 + 12 * Math.log2(soTuner.freq / soTuner.a440) - targetMidi) * 100) : null;
  const inTune = centsToTarget != null && Math.abs(centsToTarget) <= 5;
  soTuner.lock = inTune;
  host.innerHTML =
    '<div style="text-align:center;padding:8px 0">' +
      '<div id="soTunerNote" style="font-size:72px;font-weight:800;line-height:1;color:' +
        (inTune ? '#34d399' : '#fff') + '">' + (note ? note.name : '-') + '</div>' +
      '<div style="font-size:15px;color:#a1a1aa;margin-top:6px">' +
        (note ? Math.round(soTuner.freq) + ' Hz · ' + (centsToTarget >= 0 ? '+' : '') + centsToTarget + ' cents' +
          (inTune ? ' · in tune' : centsToTarget > 5 ? ' · sharp, tune down' : ' · flat, tune up')
          : 'Play a string') + '</div>' +
      '<div style="position:relative;height:22px;border-radius:11px;background:#18181b;border:1px solid #27272a;margin:16px 4px;overflow:hidden">' +
        '<div style="position:absolute;left:50%;top:0;bottom:0;width:2px;background:#34d399"></div>' +
        (centsToTarget != null
          ? '<div id="soTunerNeedle" style="position:absolute;top:2px;bottom:2px;width:10px;border-radius:5px;background:' +
            (inTune ? '#34d399' : '#fbbf24') + ';left:calc(' + soClamp(50 + centsToTarget / 2, 2, 98) + '% - 5px)"></div>'
          : '') +
      '</div>' +
    '</div>' +
    '<div style="display:flex;gap:8px;flex-wrap:wrap;justify-content:center;margin:10px 0">' +
      Object.entries(SO_TUNER_TUNINGS).map(([id, t]) =>
        '<button data-tuner-inst="' + id + '" style="' + (soTuner.instrument === id ? SO_TT_BTN_ON : SO_TT_BTN) + '">' + t.name + '</button>').join('') +
    '</div>' +
    '<div style="display:flex;gap:8px;flex-wrap:wrap;justify-content:center;margin:10px 0">' +
      strings.map((s, i) =>
        '<button data-tuner-string="' + i + '" aria-pressed="' + (targetIdx === i) + '" style="min-width:56px;min-height:56px;border-radius:14px;font-size:16px;font-weight:700;' +
        (targetIdx === i ? 'background:#059669;color:#fff;border:2px solid #34d399' : 'background:#18181b;color:#d4d4d8;border:1px solid #27272a') + '">' +
        soPlayNoteName(s) + '</button>').join('') +
      '<button data-tuner-string="-1" style="' + (soTuner.stringIdx === -1 ? SO_TT_BTN_ON : SO_TT_BTN) + '">Auto</button>' +
    '</div>' +
    '<div style="display:flex;align-items:center;gap:8px;justify-content:center;margin:12px 0">' +
      '<span style="font-size:13px;color:#a1a1aa">A reference</span>' +
      '<button id="soTunerAminus" style="' + SO_TT_BTN + '">-</button>' +
      '<span id="soTunerA" style="font-size:16px;font-weight:700;color:#fff;min-width:64px;text-align:center">' + soTuner.a440 + ' Hz</span>' +
      '<button id="soTunerAplus" style="' + SO_TT_BTN + '">+</button>' +
    '</div>' +
    '<div style="text-align:center;margin:12px 0">' +
      '<button id="soTunerStart" style="' + (soTunerInput ? SO_TT_BTN_ON : SO_TT_BTN) + '">' +
      (soTunerInput ? 'Listening' : 'Start tuner') + '</button>' +
      '<div id="soTunerState" style="font-size:13px;color:#f59e0b;margin-top:8px"></div>' +
    '</div>';
  host.querySelectorAll('[data-tuner-inst]').forEach(b => b.onclick = () => {
    soTuner.instrument = b.dataset.tunerInst; soTuner.stringIdx = -1;
    soMetroPersist(); soTunerRender();
  });
  host.querySelectorAll('[data-tuner-string]').forEach(b => b.onclick = () => {
    soTuner.stringIdx = Number(b.dataset.tunerString);
    soTunerRender();
  });
  const am = host.querySelector('#soTunerAminus'), ap = host.querySelector('#soTunerAplus');
  if (am) am.onclick = () => { soTuner.a440 = Math.max(415, soTuner.a440 - 1); soMetroPersist(); soTunerRender(); };
  if (ap) ap.onclick = () => { soTuner.a440 = Math.min(466, soTuner.a440 + 1); soMetroPersist(); soTunerRender(); };
  const st = host.querySelector('#soTunerStart');
  if (st) st.onclick = async () => {
    if (soTunerInput) { soTunerStop(); soTunerRender(); } else await soTunerStart();
  };
}
function soTunerOpen() {
  soTuner.open = true;
  let ov = $('#soTunerOverlay');
  if (!ov) {
    ov = document.createElement('div');
    ov.id = 'soTunerOverlay';
    ov.style.cssText = 'position:fixed;inset:0;z-index:96;background:rgba(0,0,0,.7);display:none;align-items:flex-end;justify-content:center';
    ov.innerHTML =
      '<div role="dialog" aria-label="Tuner" style="background:#09090b;border:1px solid #27272a;border-bottom:none;border-radius:20px 20px 0 0;width:100%;max-width:520px;max-height:92dvh;overflow-y:auto;padding:16px">' +
        '<div style="display:flex;align-items:center;gap:8px">' +
          '<div style="font-size:18px;font-weight:700;color:#fff;flex:1">Tuner</div>' +
          '<button id="soTunerClose" style="' + SO_TT_BTN + '">Done</button></div>' +
        '<div id="soTunerBody"></div></div>';
    document.body.appendChild(ov);
    ov.querySelector('#soTunerClose').onclick = () => {
      soTuner.open = false; ov.style.display = 'none'; soTunerStop();
    };
    ov.addEventListener('click', e => {
      if (e.target === ov) { soTuner.open = false; ov.style.display = 'none'; soTunerStop(); }
    });
  }
  ov.style.display = 'flex';
  soTunerRender();
  soTunerStart();
}

/* ---------- metronome ---------- */
let soMetroTimer = null, soMetroNext = 0, soMetroBeat = 0, soMetroLog = [];
function soMetroClick(time, accent, sub) {
  const o = audioCtx.createOscillator(), g = audioCtx.createGain();
  if (soMetro.sound === 'wood') { o.type = 'sine'; o.frequency.value = accent ? 880 : 660; }
  else if (soMetro.sound === 'beep') { o.type = 'sine'; o.frequency.value = accent ? 1320 : 990; }
  else { o.type = 'triangle'; o.frequency.value = accent ? 1560 : 1040; }
  const peak = soMetro.vol * (accent ? 0.3 : sub ? 0.08 : 0.18);
  g.gain.setValueAtTime(peak, time);
  g.gain.exponentialRampToValueAtTime(0.001, time + (soMetro.sound === 'wood' ? 0.09 : 0.06));
  o.connect(g); g.connect(masterGain);
  o.start(time); o.stop(time + 0.12);
  soMetroLog.push({ time, accent: !!accent, sub: !!sub, beat: soMetroBeat });
  if (soMetroLog.length > 256) soMetroLog.shift();
  if (soMetro.flash) {
    const delay = Math.max(0, (time - audioCtx.currentTime) * 1000);
    setTimeout(() => {
      const el = $('#soMetroFab');
      if (el) {
        el.style.background = accent ? '#059669' : '#27272a';
        setTimeout(() => { el.style.background = soMetro.on ? '#065f46' : '#18181b'; }, 90);
      }
      const gf = $('#soGtMetroFlash');
      if (gf) { gf.style.background = accent ? '#34d399' : '#3f3f46';
        setTimeout(() => { gf.style.background = '#18181b'; }, 90); }
    }, delay);
  }
}
function soMetroSchedule() {
  if (!soMetro.on || !audioCtx) return;
  const beatDur = 60 / bpm;
  const beatsPerBar = timeSig || 4;
  while (soMetroNext < audioCtx.currentTime + 0.15) {
    const beatInBar = ((soMetroBeat % beatsPerBar) + beatsPerBar) % beatsPerBar;
    soMetroClick(soMetroNext, beatInBar === 0, false);
    const sub = soMetro.subdiv;
    if (sub > 1) {
      for (let i = 1; i < sub; i++) soMetroClick(soMetroNext + beatDur * i / sub, false, true);
    }
    soMetroNext += beatDur;
    soMetroBeat++;
  }
}
async function soMetroToggle(on) {
  soMetro.on = on != null ? !!on : !soMetro.on;
  if (soMetro.on) {
    await initAudio();
    soMetroBeat = 0;
    /* align to transport when playing: next beat boundary */
    if (isPlaying) {
      const stepDur = 60 / bpm / 4;
      const stepsToBeat = (4 - (currentStep % 4)) % 4;
      soMetroNext = audioCtx.currentTime + Math.max(0.03, stepsToBeat * stepDur);
      soMetroBeat = Math.ceil(currentStep / 4);
    } else {
      soMetroNext = audioCtx.currentTime + 0.06;
    }
    soMetroLog = [];
    soMetroSchedule();
    soMetroTimer = setInterval(soMetroSchedule, 40);
  } else if (soMetroTimer) {
    clearInterval(soMetroTimer);
    soMetroTimer = null;
  }
  const fab = $('#soMetroFab');
  if (fab) {
    fab.setAttribute('aria-pressed', String(soMetro.on));
    fab.style.background = soMetro.on ? '#065f46' : '#18181b';
    fab.textContent = soMetro.on ? 'Click on' : 'Click';
  }
  soMetroRender();
  return soMetro.on;
}
async function soMetroCountIn(bars) {
  await initAudio();
  bars = bars || soMetro.countInBars || 1;
  const beatDur = 60 / bpm, beatsPerBar = timeSig || 4;
  const start = audioCtx.currentTime + 0.06;
  for (let b = 0; b < bars * beatsPerBar; b++) {
    soMetroClick(start + b * beatDur, b % beatsPerBar === 0, false);
  }
  return bars * beatsPerBar * beatDur;
}
function soMetroRender() {
  const host = $('#soMetroBody');
  if (!host) return;
  const seg = (attr, val, label, on) =>
    '<button data-metro-' + attr + '="' + val + '" aria-pressed="' + on + '" style="flex:1;min-height:48px;border-radius:12px;font-size:14px;font-weight:600;' +
    (on ? 'background:#059669;color:#fff;border:1px solid #059669' : 'background:#18181b;color:#d4d4d8;border:1px solid #27272a') + '">' + label + '</button>';
  host.innerHTML =
    '<div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">' +
      '<button id="soMetroToggle" aria-pressed="' + soMetro.on + '" style="flex:1;min-height:56px;border-radius:14px;font-size:16px;font-weight:700;' +
        (soMetro.on ? 'background:#059669;color:#fff;border:1px solid #059669' : 'background:#18181b;color:#fff;border:1px solid #27272a') + '">' +
        (soMetro.on ? 'Metronome on' : 'Metronome off') + '</button>' +
      '<span style="font-size:15px;color:#d4d4d8">' + bpm + ' BPM · ' + (timeSig || 4) + '/4</span>' +
    '</div>' +
    '<div style="font-size:12px;color:#71717a;margin:12px 0 6px">Subdivision</div>' +
    '<div style="display:flex;gap:6px">' +
      seg('subdiv', 1, 'Quarter', soMetro.subdiv === 1) +
      seg('subdiv', 2, '8ths', soMetro.subdiv === 2) +
      seg('subdiv', 4, '16ths', soMetro.subdiv === 4) +
      seg('subdiv', 3, 'Triplets', soMetro.subdiv === 3) +
    '</div>' +
    '<div style="font-size:12px;color:#71717a;margin:12px 0 6px">Sound</div>' +
    '<div style="display:flex;gap:6px">' +
      seg('sound', 'click', 'Click', soMetro.sound === 'click') +
      seg('sound', 'wood', 'Woodblock', soMetro.sound === 'wood') +
      seg('sound', 'beep', 'Beep', soMetro.sound === 'beep') +
    '</div>' +
    '<div style="display:flex;align-items:center;gap:8px;margin:14px 0">' +
      '<span style="min-width:76px;font-size:13px;color:#a1a1aa">Volume</span>' +
      '<input id="soMetroVol" type="range" min="0" max="1" step="0.01" value="' + soMetro.vol + '" style="flex:1;height:44px;accent-color:#059669">' +
    '</div>' +
    '<div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">' +
      '<span style="font-size:13px;color:#a1a1aa">Count-in bars</span>' +
      [0, 1, 2].map(n => '<button data-metro-countin="' + n + '" aria-pressed="' + (soMetro.countInBars === n) + '" style="min-width:48px;min-height:48px;border-radius:12px;font-weight:700;' +
        (soMetro.countInBars === n ? 'background:#059669;color:#fff;border:1px solid #059669' : 'background:#18181b;color:#d4d4d8;border:1px solid #27272a') + '">' + n + '</button>').join('') +
      '<button id="soMetroCountInGo" style="' + SO_TT_BTN + '">Play count-in</button>' +
      '<button id="soMetroFlashTgl" aria-pressed="' + soMetro.flash + '" style="' + (soMetro.flash ? SO_TT_BTN_ON : SO_TT_BTN) + '">Flash</button>' +
    '</div>' +
    '<div style="font-size:12px;color:#71717a;margin-top:10px">Accent on beat 1. In Jam the click stays on this device.</div>';
  host.querySelector('#soMetroToggle').onclick = () => soMetroToggle();
  host.querySelectorAll('[data-metro-subdiv]').forEach(b => b.onclick = () => {
    soMetro.subdiv = Number(b.dataset.metroSubdiv); soMetroPersist(); soMetroRender();
  });
  host.querySelectorAll('[data-metro-sound]').forEach(b => b.onclick = () => {
    soMetro.sound = b.dataset.metroSound; soMetroPersist(); soMetroRender();
  });
  host.querySelector('#soMetroVol').oninput = e => { soMetro.vol = Number(e.target.value); soMetroPersist(); };
  host.querySelectorAll('[data-metro-countin]').forEach(b => b.onclick = () => {
    soMetro.countInBars = Number(b.dataset.metroCountin); soMetroPersist(); soMetroRender();
  });
  host.querySelector('#soMetroCountInGo').onclick = () => soMetroCountIn();
  host.querySelector('#soMetroFlashTgl').onclick = () => {
    soMetro.flash = !soMetro.flash; soMetroPersist(); soMetroRender();
  };
}
function soMetroOpen() {
  let ov = $('#soMetroOverlay');
  if (!ov) {
    ov = document.createElement('div');
    ov.id = 'soMetroOverlay';
    ov.style.cssText = 'position:fixed;inset:0;z-index:96;background:rgba(0,0,0,.7);display:none;align-items:flex-end;justify-content:center';
    ov.innerHTML =
      '<div role="dialog" aria-label="Metronome" style="background:#09090b;border:1px solid #27272a;border-bottom:none;border-radius:20px 20px 0 0;width:100%;max-width:520px;max-height:92dvh;overflow-y:auto;padding:16px">' +
        '<div style="display:flex;align-items:center;gap:8px;margin-bottom:10px">' +
          '<div style="font-size:18px;font-weight:700;color:#fff;flex:1">Metronome</div>' +
          '<button id="soMetroClose" style="' + SO_TT_BTN + '">Done</button></div>' +
        '<div id="soMetroBody"></div></div>';
    document.body.appendChild(ov);
    ov.querySelector('#soMetroClose').onclick = () => { ov.style.display = 'none'; };
    ov.addEventListener('click', e => { if (e.target === ov) ov.style.display = 'none'; });
  }
  ov.style.display = 'flex';
  soMetroRender();
}
function soBuildTunerMetro() {
  if ($('#soMetroFab')) return;
  const wrap = document.createElement('div');
  wrap.style.cssText = 'position:fixed;right:12px;bottom:calc(72px + env(safe-area-inset-bottom));z-index:80;display:flex;flex-direction:column;gap:8px;align-items:flex-end';
  const fabStyle = 'height:48px;padding:0 16px;border-radius:14px;background:#18181b;color:#d4d4d8;border:1px solid #27272a;font-size:14px;font-weight:700;box-shadow:0 4px 16px rgba(0,0,0,.5)';
  wrap.innerHTML =
    '<div id="soToolsMenu" style="display:none;flex-direction:column;gap:8px;align-items:flex-end">' +
    '<button id="soGtMenuBtn" style="' + fabStyle + ';background:#b45309;color:#fff;border-color:#92400e">Guitarist</button>' +
    '<button id="soTunerFab" style="' + fabStyle + '">Tuner</button>' +
    '<button id="soMetroFab" aria-pressed="false" style="' + fabStyle + '">Click</button>' +
    '<button id="soMetroSettingsBtn" style="' + fabStyle + '">Metronome settings</button></div>' +
    '<button id="soToolsFab" aria-expanded="false" style="' + fabStyle + '">Tools</button>';
  document.body.appendChild(wrap);
  const gtFab = $('#soGtFab');
  if (gtFab) gtFab.style.display = 'none';
  const menu = wrap.querySelector('#soToolsMenu');
  wrap.querySelector('#soToolsFab').onclick = () => {
    const open = menu.style.display !== 'flex';
    menu.style.display = open ? 'flex' : 'none';
    wrap.querySelector('#soToolsFab').setAttribute('aria-expanded', String(open));
  };
  wrap.querySelector('#soGtMenuBtn').onclick = () => { menu.style.display = 'none'; soGtOpen(); };
  wrap.querySelector('#soMetroSettingsBtn').onclick = () => { menu.style.display = 'none'; soMetroOpen(); };
  wrap.querySelector('#soTunerFab').onclick = () => { menu.style.display = 'none'; soTunerOpen(); };
  let pressTimer = null, longPressed = false;
  const fab = wrap.querySelector('#soMetroFab');
  fab.addEventListener('pointerdown', () => {
    longPressed = false;
    pressTimer = setTimeout(() => { longPressed = true; soMetroOpen(); }, 450);
  });
  ['pointerup', 'pointercancel', 'pointerleave'].forEach(ev =>
    fab.addEventListener(ev, () => clearTimeout(pressTimer)));
  fab.addEventListener('click', () => { if (!longPressed) soMetroToggle(); });
  /* Guitarist metronome delegates to the shared engine */
  soGtMetroToggle = function () {
    soMetroToggle().then(on => { soGt.metro = on; soGtRender(); });
  };
}
SO.tuner = { open: soTunerOpen, start: soTunerStart, note: soTunerNote,
  state: () => soTuner, stringTarget: soTunerStringTarget };
SO.metronome = { toggle: soMetroToggle, open: soMetroOpen, countIn: soMetroCountIn,
  state: () => soMetro, log: () => soMetroLog.slice() };


/* ================= 22. Beat-group shading =================
   Alternating shade per beat in the drum machine + piano roll,
   stronger marker on beat 1 / bar start, current beat highlighted
   during playback. Respects time signature (3/4 = 12-step bars,
   6/8 = two dotted-quarter groups of 6). Toggle in Settings. */
let soShadeOn = true;
try { soShadeOn = localStorage.getItem('so-beat-shade') !== '0'; } catch (e) {}
function soBeatGroupSteps() {
  /* steps per beat group + steps per bar from the time signature */
  const sig = timeSig || 4;
  if (sig === 6) return { group: 6, bar: 12 };       // 6/8: two dotted quarters
  return { group: 4, bar: sig * 4 };                  // x/4: quarter groups
}
function soShadeApply() {
  document.body.classList.toggle('so-shade-off', !soShadeOn);
  const { group, bar } = soBeatGroupSteps();
  document.querySelectorAll('.pad[data-s]').forEach(p => {
    const s = Number(p.dataset.s);
    p.classList.toggle('so-beat-alt', Math.floor(s / group) % 2 === 1);
    p.classList.toggle('so-beat-start', s % group === 0);
    p.classList.toggle('so-bar-start', s % bar === 0);
    p.dataset.beat = Math.floor((s % bar) / group) + 1;
  });
  document.querySelectorAll('.step-dot[data-i]').forEach(d => {
    const s = Number(d.dataset.i);
    d.classList.toggle('so-beat-alt', Math.floor(s / group) % 2 === 1);
    d.classList.toggle('so-bar-start', s % bar === 0);
  });
  /* piano roll cells: 40px per step */
  document.querySelectorAll('#pianoGrid [data-step]').forEach(c => {
    const s = Number(c.dataset.step);
    c.classList.toggle('so-cell-alt', Math.floor(s / group) % 2 === 1);
    c.classList.toggle('so-cell-bar', s % bar === 0);
  });
}
let soShadeBeat = -1;
function soShadePlayhead() {
  if (!soShadeOn) return;
  const { group, bar } = soBeatGroupSteps();
  const step = playMode === 'song' ? globalStep : currentStep;
  const beatIdx = Math.floor(step / group);
  if (beatIdx === soShadeBeat && isPlaying) return;
  soShadeBeat = isPlaying ? beatIdx : -1;
  const beatInBar = Math.floor((step % bar) / group) + 1;
  document.querySelectorAll('.pad[data-s]').forEach(p => {
    const s = Number(p.dataset.s);
    p.classList.toggle('so-beat-now', isPlaying && Math.floor(s / group) === beatIdx);
  });
  const label = $('#soBeatLabel');
  if (label) label.textContent = isPlaying ? 'Beat ' + beatInBar : '';
}
function soBuildBeatShade() {
  if ($('#soShadeStyle')) return;
  const style = document.createElement('style');
  style.id = 'soShadeStyle';
  style.textContent =
    '.pad.so-beat-alt{box-shadow:inset 0 0 0 100px rgba(255,255,255,.055)}' +
    '.pad.so-beat-start{border-left:2px solid rgba(255,255,255,.35)}' +
    '.pad.so-bar-start{border-left:3px solid rgba(52,211,153,.8)}' +
    '.pad.so-beat-now{box-shadow:inset 0 0 0 100px rgba(250,204,21,.16)}' +
    '.pad.so-beat-alt.so-beat-now{box-shadow:inset 0 0 0 100px rgba(250,204,21,.22)}' +
    '.step-dot.so-beat-alt{background:rgba(255,255,255,.18)}' +
    '.step-dot.so-bar-start{outline:1px solid rgba(52,211,153,.7)}' +
    '#pianoGrid .so-cell-alt{background:rgba(255,255,255,.045)}' +
    '#pianoGrid .so-cell-bar{border-left:2px solid rgba(52,211,153,.55)}' +
    'body.so-shade-off .pad.so-beat-alt,body.so-shade-off .pad.so-beat-now{box-shadow:none}' +
    'body.so-shade-off .pad.so-beat-start,body.so-shade-off .pad.so-bar-start{border-left:none}' +
    'body.so-shade-off #pianoGrid .so-cell-alt{background:transparent}' +
    'body.so-shade-off #pianoGrid .so-cell-bar{border-left:none}';
  document.head.appendChild(style);
  /* beat label near the steps indicator */
  const anchor = $('#stepsIndicator');
  if (anchor && !$('#soBeatLabel')) {
    const label = document.createElement('span');
    label.id = 'soBeatLabel';
    label.style.cssText = 'font-size:12px;font-weight:700;color:#facc15;margin-left:8px;min-width:52px;display:inline-block';
    anchor.after(label);
  }
  const _renderSequencer = renderSequencer;
  renderSequencer = function () { _renderSequencer(); soShadeApply(); };
  const _renderPiano = renderPiano;
  renderPiano = function () { _renderPiano(); soShadeApply(); };
  const ts = $('#timeSig');
  if (ts) ts.addEventListener('change', () => setTimeout(soShadeApply, 30));
  setInterval(soShadePlayhead, 50);
  soShadeApply();
}
SO.shade = {
  apply: soShadeApply, groups: soBeatGroupSteps,
  set: on => { soShadeOn = !!on; try { localStorage.setItem('so-beat-shade', on ? '1' : '0'); } catch (e) {} soShadeApply(); },
  on: () => soShadeOn,
};


/* ================= 23. Per-track drum playback modes =================
   GarageBand-style: each drum row can run forward / reverse /
   ping-pong / random, at half / normal / double / 1-3 / 3-2 rate,
   with its own length (phasing), offset, and probability.
   Defaults = classic behavior; old projects unchanged. */
let soTrackModes = {};   // trackId -> {dir, rate, len, offset, prob}
const soTmPhase = {};    // trackId -> fractional position accumulator
function soTmDefault() { return { dir: 'fwd', rate: 1, len: 0, offset: 0, prob: 1 }; }
function soTmFor(id) { return soTrackModes[id] || soTmDefault(); }
function soTmActive(id) {
  const m = soTrackModes[id];
  return !!m && (m.dir !== 'fwd' || m.rate !== 1 || m.len > 0 || m.offset !== 0 || m.prob < 1);
}
function soTmAnyActive() { return trackDefs.some(t => soTmActive(t.id)); }
function soTmMapStep(m, pos, patternLen) {
  const L = m.len > 0 ? Math.min(m.len, patternLen) : patternLen;
  let p = ((pos % L) + L) % L;
  if (m.dir === 'rev') p = L - 1 - p;
  else if (m.dir === 'ping') {
    const period = Math.max(1, 2 * L - 2);
    const q = ((pos % period) + period) % period;
    p = q < L ? q : period - q;
  } else if (m.dir === 'rand') {
    p = Math.floor(Math.random() * L);
  }
  return (p + (m.offset || 0)) % patternLen;
}
/* Advance one row for this scheduler step; returns [{step, at}] hits
   where at is 0..1 fraction of the step for double-rate substeps. */
function soTmAdvance(id, patternLen) {
  const m = soTmFor(id);
  if (soTmPhase[id] == null) soTmPhase[id] = 0;
  const hits = [];
  const start = soTmPhase[id];
  const end = start + m.rate;
  let k = Math.ceil(start - 1e-9);
  if (Math.abs(k - start) < 1e-9) k = Math.round(start);
  for (; k < end - 1e-9 || Math.abs(k - start) < 1e-9; k++) {
    if (k >= end && Math.abs(k - start) > 1e-9) break;
    hits.push({ step: soTmMapStep(m, k, patternLen), at: m.rate ? (k - start) / m.rate : 0 });
    if (m.rate <= 1) break;
  }
  soTmPhase[id] = end;
  return hits;
}
function soTmResetPhases() { for (const id in soTmPhase) delete soTmPhase[id]; }
const _soTmScheduleStep = scheduleStep;
scheduleStep = function (step, time, mode) {
  if (!soTmAnyActive()) { _soTmScheduleStep(step, time, mode); return; }
  const stepDur = 60 / bpm / 4;
  if (mode === 'pattern') {
    const patternLen = patternLengthBars * 16;
    const saved = {};
    trackDefs.forEach((tr, i) => {
      if (soTmActive(tr.id) && pattern[i]) { saved[i] = pattern[i]; pattern[i] = pattern[i].map(() => 0); }
    });
    try { _soTmScheduleStep(step, time, mode); }
    finally { for (const i in saved) pattern[i] = saved[i]; }
    trackDefs.forEach((tr, i) => {
      if (!soTmActive(tr.id) || !pattern[i]) return;
      if (typeof sectionDrumAwake === 'function' && !sectionDrumAwake(i)) return;
      const m = soTmFor(tr.id);
      soTmAdvance(tr.id, patternLen).forEach(h => {
        const vel = pattern[i][h.step] || 0;
        if (vel > 0.01 && Math.random() <= m.prob) {
          playSound(i, time + h.at * stepDur, sounds[i], vel);
          if (h.at === 0) flashPad(i, h.step);
          soTmMarkRow(i, h.step);
        }
      });
    });
    return;
  }
  /* song mode: apply modes inside seq clips */
  const savedClips = [];
  arrangement.forEach(a => {
    const clip = projectClips[a.clipId];
    if (!clip || clip.type !== 'seq') return;
    trackDefs.forEach((tr, i) => {
      if (soTmActive(tr.id) && clip.data[i]) {
        savedClips.push({ clip, i, row: clip.data[i] });
        clip.data[i] = clip.data[i].map(() => 0);
      }
    });
  });
  try { _soTmScheduleStep(step, time, mode); }
  finally { savedClips.forEach(s2 => { s2.clip.data[s2.i] = s2.row; }); }
  arrangement.forEach(a => {
    if (step < a.startStep || step >= a.startStep + a.length) return;
    const clip = projectClips[a.clipId];
    if (!clip || clip.type !== 'seq') return;
    trackDefs.forEach((tr, i) => {
      if (!soTmActive(tr.id) || !clip.data[i]) return;
      const m = soTmFor(tr.id);
      soTmAdvance(tr.id, a.length).forEach(h => {
        const vel = clip.data[i][h.step] || 0;
        if (vel > 0.01 && Math.random() <= m.prob) {
          playSound(i, time + h.at * stepDur, sounds[i], vel);
        }
      });
    });
  });
};
function soTmMarkRow(i, step) {
  const pad = document.querySelector('.pad[data-t="' + i + '"][data-s="' + step + '"]');
  if (pad) {
    pad.classList.add('so-tm-now');
    setTimeout(() => pad.classList.remove('so-tm-now'), 140);
  }
}
function soTmBadge(m) {
  const parts = [];
  if (m.dir !== 'fwd') parts.push({ rev: 'REV', ping: 'PING', rand: 'RND' }[m.dir]);
  if (m.rate !== 1) parts.push(m.rate === 0.5 ? '1/2x' : m.rate === 2 ? '2x' : m.rate < 1 ? '1/3x' : '3/2x');
  if (m.len > 0) parts.push(m.len + 'st');
  if (m.offset) parts.push('+' + m.offset);
  if (m.prob < 1) parts.push(Math.round(m.prob * 100) + '%');
  return parts.join(' ');
}
function soTmDecorate() {
  document.querySelectorAll('.track-row').forEach((row, i) => {
    const tr = trackDefs[i];
    if (!tr) return;
    const label = row.querySelector('.track-label');
    if (!label) return;
    let badge = label.querySelector('.so-tm-badge');
    if (!badge) {
      badge = document.createElement('button');
      badge.className = 'so-tm-badge';
      badge.style.cssText = 'font-size:10px;font-weight:700;color:#facc15;background:rgba(250,204,21,.12);border:1px solid rgba(250,204,21,.4);border-radius:999px;padding:2px 7px;margin-top:3px;min-height:24px';
      badge.title = 'Track playback mode';
      label.appendChild(badge);
    }
    const active = soTmActive(tr.id);
    badge.textContent = active ? soTmBadge(soTmFor(tr.id)) : 'mode';
    badge.style.opacity = active ? '1' : '0.45';
    badge.onclick = e => { e.stopPropagation(); soTmOpenPopover(tr.id, badge); };
  });
}
let soTmPopTrack = null;
function soTmOpenPopover(trackId, anchor) {
  soTmPopTrack = trackId;
  let pop = $('#soTmPop');
  if (!pop) {
    pop = document.createElement('div');
    pop.id = 'soTmPop';
    pop.style.cssText = 'position:fixed;z-index:97;background:#09090b;border:1px solid #27272a;border-radius:16px;padding:14px;width:min(340px,calc(100vw - 24px));box-shadow:0 12px 40px rgba(0,0,0,.7)';
    document.body.appendChild(pop);
    document.addEventListener('pointerdown', e => {
      if (pop.style.display !== 'none' && !pop.contains(e.target) &&
          !e.target.classList.contains('so-tm-badge')) pop.style.display = 'none';
    }, true);
  }
  const r = anchor.getBoundingClientRect();
  pop.style.left = Math.max(12, Math.min(r.left, window.innerWidth - 352)) + 'px';
  pop.style.top = Math.min(r.bottom + 8, window.innerHeight - 380) + 'px';
  pop.style.display = 'block';
  soTmRenderPop();
}
function soTmRenderPop() {
  const pop = $('#soTmPop');
  if (!pop || !soTmPopTrack) return;
  const tr = trackDefs.find(t => t.id === soTmPopTrack);
  const m = Object.assign(soTmDefault(), soTrackModes[soTmPopTrack] || {});
  const seg = (attr, val, label, on) =>
    '<button data-tm-' + attr + '="' + val + '" aria-pressed="' + on + '" style="flex:1;min-height:48px;border-radius:12px;font-size:13px;font-weight:700;' +
    (on ? 'background:#059669;color:#fff;border:1px solid #059669' : 'background:#18181b;color:#d4d4d8;border:1px solid #27272a') + '">' + label + '</button>';
  pop.innerHTML =
    '<div style="font-size:15px;font-weight:700;color:#fff;margin-bottom:10px">' + soEsc(tr.name) + ' playback</div>' +
    '<div style="font-size:12px;color:#71717a;margin-bottom:6px">Direction</div>' +
    '<div style="display:flex;gap:6px">' +
      seg('dir', 'fwd', 'Forward', m.dir === 'fwd') + seg('dir', 'rev', 'Reverse', m.dir === 'rev') +
      seg('dir', 'ping', 'Ping-pong', m.dir === 'ping') + seg('dir', 'rand', 'Random', m.dir === 'rand') +
    '</div>' +
    '<div style="font-size:12px;color:#71717a;margin:12px 0 6px">Speed</div>' +
    '<div style="display:flex;gap:6px">' +
      seg('rate', '0.3333', '1/3x', Math.abs(m.rate - 1 / 3) < 0.01) +
      seg('rate', '0.5', 'Half', m.rate === 0.5) +
      seg('rate', '1', 'Normal', m.rate === 1) +
      seg('rate', '1.5', '3/2x', m.rate === 1.5) +
      seg('rate', '2', 'Double', m.rate === 2) +
    '</div>' +
    '<div style="display:flex;align-items:center;gap:8px;margin:14px 0">' +
      '<span style="flex:1;font-size:13px;color:#a1a1aa">Length steps</span>' +
      '<button data-tm-len="-1" style="min-width:48px;min-height:48px;border-radius:12px;background:#18181b;color:#fff;border:1px solid #27272a;font-size:18px">-</button>' +
      '<span style="min-width:44px;text-align:center;font-weight:700;color:#fff">' + (m.len || 'Full') + '</span>' +
      '<button data-tm-len="1" style="min-width:48px;min-height:48px;border-radius:12px;background:#18181b;color:#fff;border:1px solid #27272a;font-size:18px">+</button>' +
    '</div>' +
    '<div style="display:flex;align-items:center;gap:8px;margin:10px 0">' +
      '<span style="flex:1;font-size:13px;color:#a1a1aa">Offset steps</span>' +
      '<button data-tm-off="-1" style="min-width:48px;min-height:48px;border-radius:12px;background:#18181b;color:#fff;border:1px solid #27272a;font-size:18px">-</button>' +
      '<span style="min-width:44px;text-align:center;font-weight:700;color:#fff">' + m.offset + '</span>' +
      '<button data-tm-off="1" style="min-width:48px;min-height:48px;border-radius:12px;background:#18181b;color:#fff;border:1px solid #27272a;font-size:18px">+</button>' +
    '</div>' +
    '<div style="display:flex;align-items:center;gap:8px;margin:10px 0">' +
      '<span style="min-width:76px;font-size:13px;color:#a1a1aa">Chance</span>' +
      '<input id="soTmProb" type="range" min="0.1" max="1" step="0.05" value="' + m.prob + '" style="flex:1;height:44px;accent-color:#059669">' +
      '<span style="min-width:44px;text-align:right;font-weight:700;color:#fff">' + Math.round(m.prob * 100) + '%</span>' +
    '</div>' +
    '<button id="soTmReset" style="width:100%;min-height:48px;border-radius:12px;background:transparent;color:#f87171;border:1px solid #3f1d1d;font-weight:600;margin-top:6px">Reset track</button>';
  const set = patch => {
    soTrackModes[soTmPopTrack] = Object.assign(soTmDefault(), soTrackModes[soTmPopTrack] || {}, patch);
    soTmPhase[soTmPopTrack] = 0;
    soTmDecorate();
    soTmRenderPop();
  };
  pop.querySelectorAll('[data-tm-dir]').forEach(b => b.onclick = () => set({ dir: b.dataset.tmDir }));
  pop.querySelectorAll('[data-tm-rate]').forEach(b => b.onclick = () => set({ rate: Number(b.dataset.tmRate) }));
  pop.querySelectorAll('[data-tm-len]').forEach(b => b.onclick = () => {
    const cur = m.len || patternLengthBars * 16;
    let next = cur + Number(b.dataset.tmLen);
    if (next >= patternLengthBars * 16) next = 0;
    if (next < 2) next = 2;
    set({ len: next });
  });
  pop.querySelectorAll('[data-tm-off]').forEach(b => b.onclick = () =>
    set({ offset: Math.max(0, Math.min(31, m.offset + Number(b.dataset.tmOff))) }));
  pop.querySelector('#soTmProb').oninput = e => set({ prob: Number(e.target.value) });
  pop.querySelector('#soTmReset').onclick = () => {
    delete soTrackModes[soTmPopTrack];
    soTmDecorate(); soTmRenderPop();
  };
}
function soBuildTrackModes() {
  if ($('#soTmStyle')) return;
  const style = document.createElement('style');
  style.id = 'soTmStyle';
  style.textContent = '.pad.so-tm-now{outline:2px solid #facc15;outline-offset:-2px}';
  document.head.appendChild(style);
  const _render = renderSequencer;
  renderSequencer = function () { _render(); soTmDecorate(); };
  soTmDecorate();
}
SO.trackModes = {
  state: () => soTrackModes, set: (id, patch) => {
    soTrackModes[id] = Object.assign(soTmDefault(), soTrackModes[id] || {}, patch);
    soTmPhase[id] = 0; soTmDecorate();
  },
  advance: soTmAdvance, mapStep: soTmMapStep, reset: soTmResetPhases,
  load: data => { soTrackModes = data || {}; soTmResetPhases(); soTmDecorate(); },
};


/* ================= 24. Drag-select drum region + quick patterns =================
   Gesture: press a pad and drag sideways past a threshold — that
   selects a step region on that row (a plain tap still toggles).
   Release shows quick actions: copy to next, repeat/fill, save as
   quick pattern, clear. Undoable. Quick patterns persist and are
   the user library the Pattern Bank builds on. */
let soDragSel = null;      // {row, start, end}
let soDragUndo = null;
let soQuickPatterns = [];
try { soQuickPatterns = JSON.parse(localStorage.getItem('so-quick-patterns') || '[]'); } catch (e) {}
function soQuickPersist() {
  try { localStorage.setItem('so-quick-patterns', JSON.stringify(soQuickPatterns)); } catch (e) {}
}
function soDragSnapshot() {
  soDragUndo = JSON.parse(JSON.stringify(pattern));
}
function soDragUndoApply() {
  if (!soDragUndo) return false;
  pattern = soDragUndo;
  soDragUndo = null;
  renderSequencer();
  return true;
}
function soDragRegion() {
  if (!soDragSel) return null;
  const a = Math.min(soDragSel.start, soDragSel.end);
  const b = Math.max(soDragSel.start, soDragSel.end);
  return { row: soDragSel.row, start: a, end: b, len: b - a + 1 };
}
function soDragPaint() {
  const r = soDragRegion();
  document.querySelectorAll('.pad.so-drag-sel').forEach(p => p.classList.remove('so-drag-sel'));
  if (!r) return;
  document.querySelectorAll('.pad[data-t="' + r.row + '"]').forEach(p => {
    const s = Number(p.dataset.s);
    if (s >= r.start && s <= r.end) p.classList.add('so-drag-sel');
  });
}
function soDragCopyToNext() {
  const r = soDragRegion();
  if (!r) return 0;
  soDragSnapshot();
  const total = patternLengthBars * 16;
  let placed = 0;
  for (let i = 0; i < r.len; i++) {
    const dest = r.start + r.len + i;
    if (dest >= total) break;
    while (pattern[r.row].length <= dest) pattern[r.row].push(0);
    pattern[r.row][dest] = pattern[r.row][r.start + i] || 0;
    placed++;
  }
  renderSequencer(); soDragPaint();
  toast('Copied to next ' + r.len + ' steps');
  return placed;
}
function soDragRepeatFill() {
  const r = soDragRegion();
  if (!r) return 0;
  soDragSnapshot();
  const total = patternLengthBars * 16;
  const src = [];
  for (let i = 0; i < r.len; i++) src.push(pattern[r.row][r.start + i] || 0);
  let placed = 0;
  for (let s = r.start; s < total; s++) {
    while (pattern[r.row].length <= s) pattern[r.row].push(0);
    pattern[r.row][s] = src[(s - r.start) % r.len];
    placed++;
  }
  renderSequencer(); soDragPaint();
  toast('Repeated across the pattern');
  return placed;
}
function soDragClear() {
  const r = soDragRegion();
  if (!r) return;
  soDragSnapshot();
  for (let s = r.start; s <= r.end; s++) pattern[r.row][s] = 0;
  renderSequencer(); soDragPaint();
}
function soQuickSave(name) {
  const r = soDragRegion();
  const rows = r
    ? [{ track: trackDefs[r.row].id, steps: pattern[r.row].slice(r.start, r.end + 1) }]
    : trackDefs.map((tr, i) => ({ track: tr.id, steps: (pattern[i] || []).slice() }));
  const qp = {
    id: 'qp' + Date.now().toString(36),
    name: name || ('Quick pattern ' + (soQuickPatterns.length + 1)),
    rows, created: Date.now(),
  };
  soQuickPatterns.push(qp);
  soQuickPersist();
  toast('Saved ' + qp.name);
  return qp;
}
function soQuickApply(id, merge) {
  const qp = soQuickPatterns.find(q => q.id === id);
  if (!qp) return false;
  soDragSnapshot();
  qp.rows.forEach(row => {
    const i = trackDefs.findIndex(t => t.id === row.track);
    if (i < 0) return;
    row.steps.forEach((v, s) => {
      while (pattern[i].length <= s) pattern[i].push(0);
      pattern[i][s] = merge ? Math.max(pattern[i][s] || 0, v) : v;
    });
  });
  renderSequencer();
  return true;
}
function soDragActionBar(show) {
  let bar = $('#soDragBar');
  if (!bar) {
    bar = document.createElement('div');
    bar.id = 'soDragBar';
    bar.style.cssText = 'position:fixed;left:50%;transform:translateX(-50%);bottom:calc(76px + env(safe-area-inset-bottom));z-index:94;display:none;gap:6px;flex-wrap:wrap;justify-content:center;max-width:calc(100vw - 16px);background:rgba(9,9,11,.95);border:1px solid #27272a;border-radius:16px;padding:8px;box-shadow:0 12px 40px rgba(0,0,0,.7)';
    document.body.appendChild(bar);
  }
  if (!show) { bar.style.display = 'none'; return; }
  const r = soDragRegion();
  bar.innerHTML =
    '<span style="align-self:center;font-size:13px;font-weight:700;color:#facc15;padding:0 6px">' +
      soEsc(trackDefs[r.row].name) + ' ' + r.len + ' steps</span>' +
    [['copy', 'Copy to next'], ['fill', 'Repeat fill'], ['save', 'Save quick pattern'],
     ['clear', 'Clear'], ['undo', 'Undo'], ['done', 'Done']]
      .map(([id, label]) => '<button data-drag-act="' + id + '" style="' + SO_TT_BTN + '">' + label + '</button>').join('');
  bar.style.display = 'flex';
  bar.querySelectorAll('[data-drag-act]').forEach(b => b.onclick = () => {
    const act = b.dataset.dragAct;
    if (act === 'copy') soDragCopyToNext();
    else if (act === 'fill') soDragRepeatFill();
    else if (act === 'save') soQuickSave();
    else if (act === 'clear') soDragClear();
    else if (act === 'undo') { soDragUndoApply(); soDragPaint(); }
    else if (act === 'done') { soDragSel = null; soDragPaint(); soDragActionBar(false); }
  });
}
function soBuildDragCopy() {
  if ($('#soDragStyle')) return;
  const style = document.createElement('style');
  style.id = 'soDragStyle';
  style.textContent = '.pad.so-drag-sel{outline:2px solid #facc15;outline-offset:-2px;box-shadow:inset 0 0 0 100px rgba(250,204,21,.25)}';
  document.head.appendChild(style);
  const seq = $('#sequencer');
  if (!seq) return;
  let down = null, dragging = false, suppressClick = false;
  seq.addEventListener('pointerdown', e => {
    const pad = e.target.closest('.pad[data-t]');
    if (!pad) return;
    down = { row: Number(pad.dataset.t), step: Number(pad.dataset.s), x: e.clientX, y: e.clientY,
      origVel: pattern[Number(pad.dataset.t)][Number(pad.dataset.s)] || 0 };
    dragging = false;
  }, true);
  seq.addEventListener('pointermove', e => {
    if (!down) return;
    if (!dragging && Math.abs(e.clientX - down.x) > 24) {
      dragging = true;
      /* host toggles on pointerdown and vertical-drag sets velocity;
         a horizontal region drag must not change the step */
      pattern[down.row][down.step] = down.origVel;
      if (typeof dragTrack !== 'undefined') dragTrack = -1;
      renderSequencer();
      soDragSel = { row: down.row, start: down.step, end: down.step };
    }
    if (dragging) {
      const el = document.elementFromPoint(e.clientX, e.clientY);
      const pad = el && el.closest ? el.closest('.pad[data-t]') : null;
      if (pad && Number(pad.dataset.t) === down.row) {
        soDragSel.end = Number(pad.dataset.s);
        soDragPaint();
      }
      e.preventDefault();
    }
  }, true);
  const finish = () => {
    if (dragging) {
      suppressClick = true;
      setTimeout(() => { suppressClick = false; }, 350);
      soDragActionBar(true);
    }
    down = null; dragging = false;
  };
  seq.addEventListener('pointerup', finish, true);
  seq.addEventListener('pointercancel', finish, true);
  seq.addEventListener('click', e => {
    if (suppressClick) { e.stopPropagation(); e.preventDefault(); }
  }, true);
}
SO.dragCopy = {
  select: (row, start, end) => { soDragSel = { row, start, end }; soDragPaint(); soDragActionBar(true); },
  region: soDragRegion, copyToNext: soDragCopyToNext, repeatFill: soDragRepeatFill,
  clear: soDragClear, undo: soDragUndoApply,
  saveQuick: soQuickSave, applyQuick: soQuickApply,
  quickPatterns: () => soQuickPatterns,
};


/* ================= 25. Pattern Bank =================
   Factory rhythms by style (authored data, read-only) + user
   patterns (the quick-pattern library from drag-copy, unified).
   Audition plays a preview without touching the pattern; Apply
   replaces or merges. Mini-grid thumbnails, search/filter. */
/* step strings: X=1, x=.7, .=0, o=.45 ghost */
const SO_FACTORY_PATTERNS = [
  { name: 'Rock Steady', style: 'Rock', bpm: 120, rows: {
    kick: 'X...X...X...X...', snare: '....X.......X...', chat: 'x.x.x.x.x.x.x.x.', crash: 'X...............' } },
  { name: 'Rock Drive', style: 'Rock', bpm: 140, rows: {
    kick: 'X..X..X.X..X..X.', snare: '....X.......X...', chat: 'xxxxxxxxxxxxxxxx', ohat: '..............x.' } },
  { name: 'Funk Pocket', style: 'Funk', bpm: 98, rows: {
    kick: 'X.....X..X......', snare: '....X..o....X.o.', chat: 'x.xxx.x.x.xxx.x.', perc: '..x...x...x...x.' } },
  { name: 'Funk Ghosts', style: 'Funk', bpm: 104, rows: {
    kick: 'X..o..X...o.X...', snare: 'o...X..oo...X..o', chat: 'xxxxxxxxxxxxxxxx', rim: '..x...x...x...x.' } },
  { name: 'Boom Bap', style: 'Hip-Hop', bpm: 90, rows: {
    kick: 'X.....X...X.....', snare: '....X.......X...', chat: 'x.x.x.x.x.x.x.x.', perc: '......x.......x.' } },
  { name: 'Trap Hats', style: 'Hip-Hop', bpm: 140, rows: {
    kick: 'X.....X...X.....', snare: '........X.......', chat: 'x.xxx.xxxxx.xxx.', sub: 'X...............' } },
  { name: 'Four Floor', style: 'House', bpm: 124, rows: {
    kick: 'X...X...X...X...', clap: '....X.......X...', ohat: '..x...x...x...x.', chat: 'x.x.x.x.x.x.x.x.' } },
  { name: 'Techno Pulse', style: 'House', bpm: 132, rows: {
    kick: 'X...X...X...X...', chat: '..x...x...x...x..', ride: 'x.x.x.x.x.x.x.x.', perc: '....x.......x...' } },
  { name: 'Jazz Swing', style: 'Jazz', bpm: 132, swing: 35, rows: {
    kick: 'X.......X.......', snare: '..o...o...o...o.', ride: 'x..x.x..x..x.x..', chat: '....x.......x...' } },
  { name: 'Jazz Brushes', style: 'Jazz', bpm: 96, swing: 30, rows: {
    kick: 'X.....o.X.....o.', snare: '..x...x...x...x.', ride: 'x.x.x.x.x.x.x.x.', perc: '....o.......o...' } },
  { name: 'Train Beat', style: 'Country', bpm: 112, rows: {
    kick: 'X...X...X...X...', snare: 'x.xxx.xxx.xxx.xx', chat: 'x.x.x.x.x.x.x.x.' } },
  { name: 'Country Two-Step', style: 'Country', bpm: 128, rows: {
    kick: 'X.......X.......', snare: '....X.......X...', chat: 'x.x.x.x.x.x.x.x.', perc: '..x...x...x...x.' } },
  { name: 'Son Clave', style: 'Latin', bpm: 100, rows: {
    clave: 'X..X..X...X.X...', kick: 'X......X..X.....', perc: 'x.x.x.x.x.x.x.x.', cowbell: '..x...x...x...x.' } },
  { name: 'Bossa Nova', style: 'Latin', bpm: 132, rows: {
    kick: 'X......X..X.....', rim: 'X..X..X...X.X...', chat: 'x.x.x.x.x.x.x.x.', shaker: 'xxxxxxxxxxxxxxxx' } },
  { name: 'One Drop', style: 'Reggae', bpm: 76, rows: {
    kick: '........X.......', rim: '........X.......', chat: 'x.x.x.x.x.x.x.x.', perc: '..x...x...x...x.' } },
  { name: 'Steppers', style: 'Reggae', bpm: 82, rows: {
    kick: 'X...X...X...X...', snare: '....X.......X...', chat: '..x...x...x...x..' } },
  { name: 'Double Kick', style: 'Metal', bpm: 160, rows: {
    kick: 'xxxxxxxxxxxxxxxx', snare: '....X.......X...', chat: 'x.x.x.x.x.x.x.x.', crash: 'X...............' } },
  { name: 'Metal Gallop', style: 'Metal', bpm: 150, rows: {
    kick: 'X.XX.XX.XX.XX.XX', snare: '....X.......X...', ride: 'x.x.x.x.x.x.x.x.' } },
  { name: 'Lo-Fi Dust', style: 'Lo-Fi', bpm: 78, swing: 22, rows: {
    kick: 'X....x....X.....', snare: '....X.......X..o', chat: 'x..x..x.x..x..x.', perc: '......o.......o.' } },
  { name: 'Lo-Fi Rain', style: 'Lo-Fi', bpm: 72, swing: 18, rows: {
    kick: 'X.......X..x....', snare: '....x.......x...', shaker: 'x.x.x.x.x.x.x.x.', perc: '..o.......o.....' } },
];
function soPatternSteps(str) {
  return [...str].map(c => c === 'X' ? 1 : c === 'x' ? 0.7 : c === 'o' ? 0.45 : 0);
}
function soBankApply(pat, merge) {
  soDragSnapshot();
  const total = patternLengthBars * 16;
  trackDefs.forEach((tr, i) => {
    if (tr.id === 'audio_in') return;
    const rowStr = pat.rows[tr.id];
    const steps = rowStr ? soPatternSteps(rowStr) : null;
    for (let s = 0; s < total; s++) {
      while (pattern[i].length <= s) pattern[i].push(0);
      const v = steps ? steps[s % steps.length] : 0;
      pattern[i][s] = merge ? Math.max(pattern[i][s] || 0, v) : v;
    }
  });
  if (pat.bpm) { bpm = pat.bpm; const b = $('#bpm'); if (b) b.value = bpm; }
  if (pat.swing != null) { swing = pat.swing; const sw = $('#swing'); if (sw) sw.value = swing; }
  renderSequencer();
}
let soBankAudition = null;
async function soBankAuditionPlay(pat) {
  await initAudio();
  soBankAuditionStop();
  const stepDur = 60 / (pat.bpm || bpm) / 4;
  const start = audioCtx.currentTime + 0.05;
  let count = 0;
  trackDefs.forEach((tr, i) => {
    const rowStr = pat.rows[tr.id];
    if (!rowStr) return;
    soPatternSteps(rowStr).forEach((v, s) => {
      if (v > 0.01) { playSound(i, start + s * stepDur, sounds[i], v); count++; }
    });
  });
  soBankAudition = { name: pat.name, count, until: start + 16 * stepDur };
  return count;
}
function soBankAuditionStop() { soBankAudition = null; }
let soBankFilter = 'All', soBankSearch = '', soBankMerge = false;
function soBankRender() {
  const host = $('#soBankBody');
  if (!host) return;
  const styles = ['All', ...new Set(SO_FACTORY_PATTERNS.map(p => p.style)), 'Mine'];
  const thumb = rows => {
    const ids = Object.keys(rows).slice(0, 4);
    return '<canvas data-bank-thumb width="96" height="32" style="border-radius:6px;background:#000;flex:none"></canvas>' +
      '<span data-bank-rows="' + soEsc(JSON.stringify(rows)) + '" style="display:none"></span>';
  };
  const card = (pat, mine, idx) =>
    '<div style="display:flex;align-items:center;gap:10px;padding:8px;border:1px solid #18181b;border-radius:12px;margin-bottom:6px;background:#09090b">' +
      thumb(pat.rows) +
      '<div style="flex:1;min-width:0"><div style="font-size:14px;font-weight:700;color:#fff;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' +
        soEsc(pat.name) + '</div><div style="font-size:12px;color:#71717a">' +
        (mine ? 'Mine' : pat.style + (pat.bpm ? ' · ' + pat.bpm + ' BPM' : '')) + '</div></div>' +
      '<button data-bank-audition="' + (mine ? 'mine:' + pat.id : 'factory:' + idx) + '" style="' + SO_TT_BTN + '">Hear</button>' +
      '<button data-bank-apply="' + (mine ? 'mine:' + pat.id : 'factory:' + idx) + '" style="' + SO_TT_BTN_ON + '">Apply</button>' +
      (mine
        ? '<button data-bank-up="' + pat.id + '" aria-label="Move up" style="min-width:44px;min-height:44px;border-radius:10px;background:#18181b;color:#d4d4d8;border:1px solid #27272a">↑</button>' +
          '<button data-bank-del="' + pat.id + '" aria-label="Delete" style="min-width:44px;min-height:44px;border-radius:10px;background:#18181b;color:#f87171;border:1px solid #27272a">✕</button>'
        : '') +
    '</div>';
  const factory = SO_FACTORY_PATTERNS
    .map((p, i) => ({ p, i }))
    .filter(({ p }) => (soBankFilter === 'All' || p.style === soBankFilter) &&
      p.name.toLowerCase().includes(soBankSearch.toLowerCase()));
  const mine = soQuickPatterns
    .filter(q => q.name.toLowerCase().includes(soBankSearch.toLowerCase()))
    .map(q => ({
      id: q.id, name: q.name,
      rows: Object.fromEntries(q.rows.map(r => [r.track,
        r.steps.map(v => v > 0.85 ? 'X' : v > 0.55 ? 'x' : v > 0.01 ? 'o' : '.').join('')])),
    }));
  host.innerHTML =
    '<div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:10px">' +
      styles.map(st => '<button data-bank-filter="' + st + '" aria-pressed="' + (soBankFilter === st) + '" style="min-height:44px;padding:0 14px;border-radius:999px;font-size:13px;font-weight:700;' +
        (soBankFilter === st ? 'background:#059669;color:#fff;border:1px solid #059669' : 'background:#18181b;color:#d4d4d8;border:1px solid #27272a') + '">' + st + '</button>').join('') +
    '</div>' +
    '<div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:12px">' +
      '<input id="soBankSearch" type="text" placeholder="Search patterns" value="' + soEsc(soBankSearch) + '" style="flex:1;min-width:140px;height:48px;padding:0 12px;border-radius:12px;background:#18181b;border:1px solid #27272a;color:#fff">' +
      '<button id="soBankMerge" aria-pressed="' + soBankMerge + '" style="' + (soBankMerge ? SO_TT_BTN_ON : SO_TT_BTN) + '">' +
        (soBankMerge ? 'Merge on' : 'Replace') + '</button>' +
      '<button id="soBankSaveMine" style="' + SO_TT_BTN + '">Save current</button>' +
    '</div>' +
    (soBankFilter !== 'Mine' ? factory.map(({ p, i }) => card(p, false, i)).join('') : '') +
    (soBankFilter === 'All' || soBankFilter === 'Mine'
      ? (mine.length ? '<div style="font-size:12px;font-weight:700;letter-spacing:.08em;color:#71717a;text-transform:uppercase;margin:12px 0 6px">Mine</div>' +
          mine.map(p => card(p, true, 0)).join('')
        : '<div style="font-size:13px;color:#71717a;padding:8px 0">No saved patterns yet. Save current, or drag-select a region in the sequencer.</div>')
      : '');
  /* thumbnails */
  host.querySelectorAll('[data-bank-thumb]').forEach(cv => {
    const rows = JSON.parse(cv.nextElementSibling.dataset.bankRows);
    const g = cv.getContext('2d');
    Object.values(rows).slice(0, 4).forEach((str, r) => {
      [...str].forEach((c, s) => {
        if (c === '.') return;
        g.fillStyle = ['#ff3b82', '#00e5ff', '#ffe75c', '#a1a1aa'][r] || '#34d399';
        g.globalAlpha = c === 'X' ? 1 : c === 'x' ? 0.7 : 0.45;
        g.fillRect(s * 6 + 1, r * 8 + 1, 4, 6);
      });
    });
    g.globalAlpha = 1;
  });
  host.querySelectorAll('[data-bank-filter]').forEach(b => b.onclick = () => {
    soBankFilter = b.dataset.bankFilter; soBankRender();
  });
  const search = host.querySelector('#soBankSearch');
  search.oninput = () => { soBankSearch = search.value; soBankRender();
    const el = $('#soBankSearch'); el.focus(); el.setSelectionRange(el.value.length, el.value.length); };
  host.querySelector('#soBankMerge').onclick = () => { soBankMerge = !soBankMerge; soBankRender(); };
  host.querySelector('#soBankSaveMine').onclick = () => {
    const qp = soQuickSave();
    qp.rows = trackDefs.filter(t => t.id !== 'audio_in')
      .map(tr => ({ track: tr.id, steps: (pattern[trackDefs.indexOf(tr)] || []).slice(0, 16) }));
    soQuickPersist();
    soBankRender();
  };
  const resolve = key => {
    if (key.startsWith('factory:')) return SO_FACTORY_PATTERNS[Number(key.slice(8))];
    const qp = soQuickPatterns.find(q => q.id === key.slice(5));
    if (!qp) return null;
    return { name: qp.name, rows: Object.fromEntries(qp.rows.map(r => [r.track,
      r.steps.map(v => v > 0.85 ? 'X' : v > 0.55 ? 'x' : v > 0.01 ? 'o' : '.').join('')])) };
  };
  host.querySelectorAll('[data-bank-audition]').forEach(b => b.onclick = () => {
    const pat = resolve(b.dataset.bankAudition);
    if (pat) soBankAuditionPlay(pat);
  });
  host.querySelectorAll('[data-bank-apply]').forEach(b => b.onclick = () => {
    const pat = resolve(b.dataset.bankApply);
    if (pat) { soBankApply(pat, soBankMerge); toast(pat.name + (soBankMerge ? ' merged' : ' applied')); }
  });
  host.querySelectorAll('[data-bank-up]').forEach(b => b.onclick = () => {
    const i = soQuickPatterns.findIndex(q => q.id === b.dataset.bankUp);
    if (i > 0) { [soQuickPatterns[i - 1], soQuickPatterns[i]] = [soQuickPatterns[i], soQuickPatterns[i - 1]]; soQuickPersist(); soBankRender(); }
  });
  host.querySelectorAll('[data-bank-del]').forEach(b => b.onclick = () => {
    soQuickPatterns = soQuickPatterns.filter(q => q.id !== b.dataset.bankDel);
    soQuickPersist(); soBankRender();
  });
}
function soBankOpen() {
  let ov = $('#soBankOverlay');
  if (!ov) {
    ov = document.createElement('div');
    ov.id = 'soBankOverlay';
    ov.style.cssText = 'position:fixed;inset:0;z-index:96;background:rgba(0,0,0,.7);display:none;align-items:flex-end;justify-content:center';
    ov.innerHTML =
      '<div role="dialog" aria-label="Pattern bank" style="background:#09090b;border:1px solid #27272a;border-bottom:none;border-radius:20px 20px 0 0;width:100%;max-width:620px;max-height:92dvh;display:flex;flex-direction:column">' +
        '<div style="display:flex;align-items:center;gap:8px;padding:14px 16px 8px">' +
          '<div style="font-size:18px;font-weight:700;color:#fff;flex:1">Pattern Bank</div>' +
          '<button id="soBankClose" style="' + SO_TT_BTN + '">Done</button></div>' +
        '<div id="soBankBody" style="overflow-y:auto;padding:8px 16px 24px;-webkit-overflow-scrolling:touch"></div></div>';
    document.body.appendChild(ov);
    ov.querySelector('#soBankClose').onclick = () => { ov.style.display = 'none'; };
    ov.addEventListener('click', e => { if (e.target === ov) ov.style.display = 'none'; });
  }
  ov.style.display = 'flex';
  soBankRender();
}
function soBuildPatternBank() {
  const menu = $('#soToolsMenu');
  if (!menu || $('#soBankMenuBtn')) return;
  const btn = document.createElement('button');
  btn.id = 'soBankMenuBtn';
  btn.textContent = 'Pattern Bank';
  btn.style.cssText = 'height:48px;padding:0 16px;border-radius:14px;background:#18181b;color:#d4d4d8;border:1px solid #27272a;font-size:14px;font-weight:700;box-shadow:0 4px 16px rgba(0,0,0,.5)';
  btn.onclick = () => { menu.style.display = 'none'; soBankOpen(); };
  menu.appendChild(btn);
}
SO.patternBank = {
  factory: SO_FACTORY_PATTERNS, open: soBankOpen, apply: soBankApply,
  audition: soBankAuditionPlay, auditionState: () => soBankAudition,
};


/* ================= 26. Accounts, profiles, groups =================
   Google sign-in (links the anonymous Jam account so sessions keep
   their owner), profiles, bands/groups with invites + roles, and
   project sharing. Signed-out/local mode keeps working fully.
   Data: Firestore so_profiles / so_groups / so_shared_projects.
   Rules are PROPOSED in firestore.rules.proposed — not deployed.
   A local backend mirrors the same CRUD when Firebase is offline,
   so the UI is fully usable and testable without an account. */
let soAcct = { user: null, profile: null, groups: [], shared: [] };
const soAcctLocal = {
  read() { try { return JSON.parse(localStorage.getItem('so-acct-local') || '{"profiles":{},"groups":{},"shared":{}}'); }
    catch (e) { return { profiles: {}, groups: {}, shared: {} }; } },
  write(d) { try { localStorage.setItem('so-acct-local', JSON.stringify(d)); } catch (e) {} },
};
function soAcctBackend() {
  return (typeof SOJ !== 'undefined' && SOJ.fb && SOJ.fb.db) ? 'firestore' : 'local';
}
async function soAcctGet(coll, id) {
  if (soAcctBackend() === 'firestore') {
    const d = await SOJ.fb.db.collection(coll).doc(id).get();
    return d.exists ? Object.assign({ id: d.id }, d.data()) : null;
  }
  const d = soAcctLocal.read();
  const row = (d[coll] || {})[id];
  return row ? Object.assign({ id }, row) : null;
}
async function soAcctSet(coll, id, data) {
  if (soAcctBackend() === 'firestore') {
    await SOJ.fb.db.collection(coll).doc(id).set(data, { merge: true });
    return;
  }
  const d = soAcctLocal.read();
  d[coll] = d[coll] || {};
  d[coll][id] = Object.assign({}, d[coll][id] || {}, data);
  soAcctLocal.write(d);
}
async function soAcctList(coll) {
  if (soAcctBackend() === 'firestore') {
    const qs = await SOJ.fb.db.collection(coll).limit(50).get();
    const out = [];
    qs.forEach(d => out.push(Object.assign({ id: d.id }, d.data())));
    return out;
  }
  const d = soAcctLocal.read();
  return Object.entries(d[coll] || {}).map(([id, row]) => Object.assign({ id }, row));
}
function soAcctUid() {
  if (soAcct.user) return soAcct.user.uid;
  return (typeof SOJ !== 'undefined' && SOJ.me.uid) || 'local';
}
async function soAcctSignInGoogle() {
  if (typeof firebase === 'undefined' || !firebase.auth) {
    toast('Firebase not loaded yet - check connection');
    return false;
  }
  const provider = new firebase.auth.GoogleAuthProvider();
  try {
    const cur = firebase.auth().currentUser;
    let result;
    if (cur && cur.isAnonymous) {
      /* link so Jam sessions keep their owner uid */
      try { result = await cur.linkWithPopup(provider); }
      catch (e) {
        if (e.code === 'auth/credential-already-in-use') result = await firebase.auth().signInWithPopup(provider);
        else throw e;
      }
    } else {
      result = await firebase.auth().signInWithPopup(provider);
    }
    soAcct.user = result.user;
    SOJ.me.uid = result.user.uid;
    if (result.user.displayName && !SOJ.me.name) SOJ.me.name = result.user.displayName;
    soJamSaveMe();
    await soAcctLoadProfile();
    soAcctRenderChip();
    toast('Signed in as ' + (result.user.displayName || result.user.email));
    return true;
  } catch (e) {
    if (e.code === 'auth/operation-not-allowed') {
      toast('Google sign-in is not enabled yet in the Firebase console');
    } else if (e.code !== 'auth/popup-closed-by-user') {
      toast('Sign-in failed: ' + (e.code || e.message));
    }
    return false;
  }
}
async function soAcctSignOut() {
  try {
    if (typeof firebase !== 'undefined' && firebase.auth) {
      await firebase.auth().signOut();
      await firebase.auth().signInAnonymously();
      const u = firebase.auth().currentUser;
      if (u) SOJ.me.uid = u.uid;
    }
  } catch (e) {}
  soAcct.user = null;
  soAcct.profile = null;
  soAcctRenderChip();
  soAcctRender();
  toast('Signed out - local projects untouched');
}
async function soAcctLoadProfile() {
  const uid = soAcctUid();
  soAcct.profile = await soAcctGet('so_profiles', uid);
  if (!soAcct.profile) {
    soAcct.profile = {
      name: (soAcct.user && soAcct.user.displayName) || SOJ.me.name || '',
      username: '', roles: '', bio: '', color: '#059669',
      photoURL: (soAcct.user && soAcct.user.photoURL) || '',
      public: false,
    };
  }
  if (soAcct.profile.name) { SOJ.me.name = soAcct.profile.name; soJamSaveMe(); }
  return soAcct.profile;
}
async function soAcctSaveProfile(patch) {
  await soAcctLoadProfile();
  Object.assign(soAcct.profile, patch);
  await soAcctSet('so_profiles', soAcctUid(), soAcct.profile);
  if (soAcct.profile.name) { SOJ.me.name = soAcct.profile.name; soJamSaveMe(); }
  soAcctRenderChip();
  return soAcct.profile;
}
async function soGroupCreate(name) {
  const uid = soAcctUid();
  const id = 'grp' + Date.now().toString(36) + Math.floor(Math.random() * 999);
  const group = {
    name: name || 'My band', owner: uid,
    members: { [uid]: 'owner' }, invites: [],
    createdAt: Date.now(),
  };
  await soAcctSet('so_groups', id, group);
  await soAcctLoadGroups();
  return Object.assign({ id }, group);
}
async function soAcctLoadGroups() {
  const uid = soAcctUid();
  const all = await soAcctList('so_groups');
  soAcct.groups = all.filter(g => g.members && g.members[uid]);
  return soAcct.groups;
}
async function soGroupInvite(groupId, who) {
  const g = await soAcctGet('so_groups', groupId);
  if (!g) return false;
  g.invites = g.invites || [];
  if (who && !g.invites.includes(who)) g.invites.push(who);
  await soAcctSet('so_groups', groupId, { invites: g.invites });
  return location.origin + location.pathname + '?group=' + groupId;
}
async function soGroupJoin(groupId) {
  const g = await soAcctGet('so_groups', groupId);
  if (!g) { toast('Group not found'); return false; }
  const uid = soAcctUid();
  g.members = g.members || {};
  if (!g.members[uid]) g.members[uid] = 'member';
  await soAcctSet('so_groups', groupId, { members: g.members });
  await soAcctLoadGroups();
  toast('Joined ' + g.name);
  return true;
}
async function soProjectShare(perm, groupId) {
  const data = await soProjCapture();
  /* cloud copy: settings/notes only; samples + takes stay local
     (Firestore doc cap 1MB; we cap at ~900KB and say so) */
  const slim = JSON.parse(JSON.stringify(data, (k, v) => v instanceof Float32Array ? undefined : v));
  if (slim.ext) { delete slim.ext.sampleBuffers; delete slim.ext.instBuffers; }
  if (slim.booth) slim.booth.takes = [];
  if (slim.extra && slim.extra.tracks) slim.extra.tracks.takes = [];
  const json = JSON.stringify(slim);
  if (json.length > 900000) {
    toast('Project too large to share (' + Math.round(json.length / 1024) + 'KB, cap 900KB)');
    return null;
  }
  const id = 'shr' + Date.now().toString(36);
  const cur = soProjCurrent();
  await soAcctSet('so_shared_projects', id, {
    owner: soAcctUid(), name: cur ? cur.name : 'Untitled',
    perm: perm || 'view', groupId: groupId || null,
    collaborators: {}, data: json, updatedAt: Date.now(),
    note: 'Samples and vocal takes stay on the owner device',
  });
  toast('Shared (samples/takes stay local)');
  return id;
}
function soAcctInitials(name) {
  return (name || '?').split(/\s+/).map(w => w[0]).slice(0, 2).join('').toUpperCase();
}
function soAcctRenderChip() {
  const chip = $('#soAcctChip');
  if (!chip) return;
  const name = (soAcct.profile && soAcct.profile.name) ||
    (soAcct.user && soAcct.user.displayName) || '';
  chip.innerHTML = soAcct.user
    ? '<span style="display:inline-grid;place-items:center;width:26px;height:26px;border-radius:50%;background:' +
      ((soAcct.profile && soAcct.profile.color) || '#059669') + ';color:#fff;font-size:11px;font-weight:800">' +
      soEsc(soAcctInitials(name)) + '</span><span>' + soEsc(name || 'Account') + '</span>'
    : '<span>Sign in</span>';
}
function soAcctRender() {
  const host = $('#soAcctBody');
  if (!host) return;
  const p = soAcct.profile || { name: '', username: '', roles: '', bio: '', color: '#059669', public: false };
  const input = (id, label, val, ph) =>
    '<div style="margin:10px 0"><div style="font-size:12px;color:#71717a;margin-bottom:4px">' + label + '</div>' +
    '<input id="' + id + '" type="text" value="' + soEsc(val || '') + '" placeholder="' + ph +
    '" style="width:100%;height:48px;padding:0 12px;border-radius:12px;background:#18181b;border:1px solid #27272a;color:#fff"></div>';
  host.innerHTML =
    (soAcct.user
      ? '<div style="font-size:14px;color:#d4d4d8;margin-bottom:6px">Signed in as <b>' +
        soEsc(soAcct.user.email || soAcct.user.displayName || '') + '</b></div>' +
        '<button id="soAcctSignOut" style="' + SO_TT_BTN + '">Sign out</button>'
      : '<button id="soAcctGoogle" style="width:100%;min-height:52px;border-radius:14px;background:#fff;color:#111;border:none;font-size:15px;font-weight:700">Sign in with Google</button>' +
        '<div style="font-size:12px;color:#71717a;margin-top:8px">Signed out, everything still works locally. Signing in adds profiles, bands and sharing.</div>') +
    '<div style="font-size:12px;font-weight:700;letter-spacing:.08em;color:#71717a;text-transform:uppercase;margin:18px 0 4px">Profile</div>' +
    input('soAcctName', 'Display name', p.name, 'Your name') +
    input('soAcctUsername', 'Username', p.username, 'username') +
    input('soAcctRoles', 'Instruments / roles', p.roles, 'Guitar, vocals, producer') +
    input('soAcctBio', 'Bio', p.bio, 'Short bio') +
    '<div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin:12px 0">' +
      '<button id="soAcctPublic" aria-pressed="' + !!p.public + '" style="' + (p.public ? SO_TT_BTN_ON : SO_TT_BTN) + '">' +
        (p.public ? 'Profile public' : 'Profile private') + '</button>' +
      '<button id="soAcctSave" style="' + SO_TT_BTN_ON + '">Save profile</button>' +
    '</div>' +
    '<div style="font-size:12px;font-weight:700;letter-spacing:.08em;color:#71717a;text-transform:uppercase;margin:18px 0 6px">Bands and groups</div>' +
    (soAcct.groups.length ? soAcct.groups.map(g =>
      '<div style="padding:10px;border:1px solid #18181b;border-radius:12px;margin-bottom:6px;background:#09090b">' +
        '<div style="font-size:15px;font-weight:700;color:#fff">' + soEsc(g.name) + '</div>' +
        '<div style="font-size:12px;color:#71717a">' + Object.keys(g.members || {}).length + ' member(s) · you: ' +
          soEsc((g.members || {})[soAcctUid()] || 'member') + '</div>' +
        '<div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:8px">' +
          '<input data-group-invite="' + g.id + '" type="text" placeholder="Invite username or email" style="flex:1;min-width:150px;height:44px;padding:0 10px;border-radius:10px;background:#18181b;border:1px solid #27272a;color:#fff">' +
          '<button data-group-invite-btn="' + g.id + '" style="' + SO_TT_BTN + '">Invite</button>' +
          '<button data-group-share="' + g.id + '" style="' + SO_TT_BTN + '">Share project</button>' +
        '</div></div>').join('')
      : '<div style="font-size:13px;color:#71717a;padding:6px 0">No groups yet.</div>') +
    '<div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:10px">' +
      '<input id="soGroupName" type="text" placeholder="Band / group name" style="flex:1;min-width:150px;height:48px;padding:0 12px;border-radius:12px;background:#18181b;border:1px solid #27272a;color:#fff">' +
      '<button id="soGroupCreate" style="' + SO_TT_BTN_ON + '">Create group</button>' +
    '</div>' +
    '<div style="margin-top:16px"><button id="soAcctShareProject" style="' + SO_TT_BTN + '">Share current project (view)</button></div>';
  const on = (id, fn) => { const el = host.querySelector(id); if (el) fn(el); };
  on('#soAcctGoogle', el => el.onclick = async () => { await soAcctSignInGoogle(); soAcctRender(); });
  on('#soAcctSignOut', el => el.onclick = soAcctSignOut);
  on('#soAcctSave', el => el.onclick = async () => {
    await soAcctSaveProfile({
      name: host.querySelector('#soAcctName').value.trim(),
      username: host.querySelector('#soAcctUsername').value.trim(),
      roles: host.querySelector('#soAcctRoles').value.trim(),
      bio: host.querySelector('#soAcctBio').value.trim(),
    });
    toast('Profile saved');
    soAcctRender();
  });
  on('#soAcctPublic', el => el.onclick = async () => {
    await soAcctSaveProfile({ public: !(soAcct.profile && soAcct.profile.public) });
    soAcctRender();
  });
  on('#soGroupCreate', el => el.onclick = async () => {
    await soGroupCreate(host.querySelector('#soGroupName').value.trim() || undefined);
    soAcctRender();
  });
  host.querySelectorAll('[data-group-invite-btn]').forEach(b => b.onclick = async () => {
    const inputEl = host.querySelector('[data-group-invite="' + b.dataset.groupInviteBtn + '"]');
    const link = await soGroupInvite(b.dataset.groupInviteBtn, inputEl.value.trim());
    toast('Invite saved. Link: ' + link);
  });
  host.querySelectorAll('[data-group-share]').forEach(b => b.onclick = () =>
    soProjectShare('edit', b.dataset.groupShare));
  on('#soAcctShareProject', el => el.onclick = () => soProjectShare('view', null));
}
async function soAcctOpen() {
  let ov = $('#soAcctOverlay');
  if (!ov) {
    ov = document.createElement('div');
    ov.id = 'soAcctOverlay';
    ov.style.cssText = 'position:fixed;inset:0;z-index:96;background:rgba(0,0,0,.7);display:none;align-items:flex-end;justify-content:center';
    ov.innerHTML =
      '<div role="dialog" aria-label="Account" style="background:#09090b;border:1px solid #27272a;border-bottom:none;border-radius:20px 20px 0 0;width:100%;max-width:560px;max-height:92dvh;display:flex;flex-direction:column">' +
        '<div style="display:flex;align-items:center;gap:8px;padding:14px 16px 8px">' +
          '<div style="font-size:18px;font-weight:700;color:#fff;flex:1">Account</div>' +
          '<button id="soAcctClose" style="' + SO_TT_BTN + '">Done</button></div>' +
        '<div id="soAcctBody" style="overflow-y:auto;padding:8px 16px 24px;-webkit-overflow-scrolling:touch"></div></div>';
    document.body.appendChild(ov);
    ov.querySelector('#soAcctClose').onclick = () => { ov.style.display = 'none'; };
    ov.addEventListener('click', e => { if (e.target === ov) ov.style.display = 'none'; });
  }
  ov.style.display = 'flex';
  await soAcctLoadProfile();
  await soAcctLoadGroups();
  soAcctRender();
}
function soBuildAccounts() {
  if ($('#soAcctChip')) return;
  const chip = document.createElement('button');
  chip.id = 'soAcctChip';
  chip.style.cssText = 'position:fixed;left:12px;top:calc(64px + env(safe-area-inset-top));z-index:79;display:flex;align-items:center;gap:7px;height:40px;padding:0 14px;border-radius:999px;background:rgba(24,24,27,.92);color:#d4d4d8;border:1px solid #27272a;font-size:13px;font-weight:700;box-shadow:0 4px 16px rgba(0,0,0,.5)';
  chip.onclick = soAcctOpen;
  document.body.appendChild(chip);
  soAcctRenderChip();
  /* group invite link */
  const params = new URLSearchParams(location.search);
  const groupId = params.get('group');
  if (groupId) setTimeout(() => soGroupJoin(groupId), 1500);
  /* watch auth state once Firebase loads */
  const watch = setInterval(() => {
    if (typeof firebase !== 'undefined' && firebase.auth && firebase.apps.length) {
      clearInterval(watch);
      firebase.auth().onAuthStateChanged(u => {
        soAcct.user = (u && !u.isAnonymous) ? u : null;
        soAcctRenderChip();
      });
    }
  }, 800);
  setTimeout(() => clearInterval(watch), 30000);
}
SO.account = {
  signIn: soAcctSignInGoogle, signOut: soAcctSignOut, open: soAcctOpen,
  profile: () => soAcct.profile, saveProfile: soAcctSaveProfile,
  createGroup: soGroupCreate, groups: () => soAcct.groups,
  invite: soGroupInvite, join: soGroupJoin, shareProject: soProjectShare,
  backend: soAcctBackend, state: () => soAcct,
};


/* ================= 27. Autosave =================
   Periodic autosave when dirty (default 60s), plus on
   visibilitychange/beforeunload. Only the project on screen is
   written (loaded-id guard). Before each autosave overwrites, the
   previous record rotates into a backup slot, so the last manual
   save stays recoverable. Subtle Saved HH:MM indicator. */
let soAutosave = { on: true, intervalSec: 60, lastSavedAt: 0, saving: false };
try {
  const saved = JSON.parse(localStorage.getItem('so-autosave') || 'null');
  if (saved) soAutosave = Object.assign(soAutosave, saved, { saving: false });
} catch (e) {}
function soAutosavePersist() {
  try {
    localStorage.setItem('so-autosave', JSON.stringify(
      { on: soAutosave.on, intervalSec: soAutosave.intervalSec }));
  } catch (e) {}
}
function soAutosaveIndicator() {
  const el = $('#soAutosaveAt');
  if (!el) return;
  el.textContent = soAutosave.lastSavedAt
    ? 'Saved ' + new Date(soAutosave.lastSavedAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
    : '';
}
async function soAutosaveNow(reason) {
  if (!soAutosave.on || soAutosave.saving) return false;
  const cur = soProjCurrent();
  /* guard: only autosave the project actually on screen; an
     untitled/new project autosaves into its own record once */
  if (cur && soProjLoadedId !== cur.id) return false;
  if (!soProjDirty && reason !== 'force') return false;
  soAutosave.saving = true;
  try {
    if (cur) {
      /* rotate previous record into backup slot first */
      const prev = await soProjDbGet('proj:' + cur.id);
      if (prev) await soProjDbPut('proj-backup:' + cur.id,
        Object.assign({}, prev, { backedUpAt: Date.now() }));
    }
    const data = await soProjCapture();
    let meta = cur;
    if (!meta) {
      meta = { id: 'p' + soUid(), name: 'Untitled', created: Date.now(), modified: Date.now(), size: 0 };
      soProjIndex.projects.push(meta);
      soProjIndex.currentId = meta.id;
    }
    await soProjWriteRecord(meta, data);
    soProjLoadedId = meta.id;
    try { await saveProjectDB(); await soSaveExtension(); } catch (e) {}
    soProjMarkSaved();
    soProjRenderList();
    soAutosave.lastSavedAt = Date.now();
    soAutosaveIndicator();
    return true;
  } catch (e) {
    console.warn('autosave failed', e);
    return false;
  } finally {
    soAutosave.saving = false;
  }
}
async function soAutosaveRestoreBackup() {
  const cur = soProjCurrent();
  if (!cur) return false;
  const backup = await soProjDbGet('proj-backup:' + cur.id);
  if (!backup || !backup.data) { toast('No backup yet'); return false; }
  await soProjApply(backup.data);
  soProjLoadedId = cur.id;
  soProjMarkSaved();
  toast('Restored backup from ' +
    new Date(backup.backedUpAt || backup.modified).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }));
  return true;
}
let soAutosaveTimer = null;
function soAutosaveArm() {
  if (soAutosaveTimer) clearInterval(soAutosaveTimer);
  if (!soAutosave.on || !soAutosave.intervalSec) return;
  soAutosaveTimer = setInterval(() => soAutosaveNow('interval'),
    soAutosave.intervalSec * 1000);
}
function soBuildAutosave() {
  if ($('#soAutosaveAt')) return;
  const nameEl = $('#soProjName');
  const ind = document.createElement('span');
  ind.id = 'soAutosaveAt';
  ind.style.cssText = 'font-size:11px;color:#71717a;margin-left:6px;white-space:nowrap';
  if (nameEl && nameEl.parentNode) nameEl.after(ind);
  else document.body.appendChild(ind);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') soAutosaveNow('hidden');
  });
  window.addEventListener('beforeunload', () => { soAutosaveNow('unload'); });
  soAutosaveArm();
}
SO.autosave = {
  now: soAutosaveNow, state: () => soAutosave,
  set: patch => { Object.assign(soAutosave, patch); soAutosavePersist(); soAutosaveArm(); },
  restoreBackup: soAutosaveRestoreBackup,
};


/* ================= Settings — dynamics, display, layout =================
   Kyle, Dec 26 2026: mobile-friendly dynamics (Off / 25 / 50 / 75 / 100%
   velocity, desktop too), a Settings specificity switch to the fine
   version, and display options so the player can enable/disable, move,
   and resize DAW features to keep only what they use within reach.

   Dynamics semantics (player-facing, exact):
   - Off: natural touch velocity passes unchanged (the old behavior,
     and the default — existing projects/settings untouched).
   - 25/50/75/100: every played hit sounds at exactly that velocity,
     whatever the touch strength — predictable on a phone screen.
   - Specific mode (Settings): fine slider 1-100% plus a touch curve.
     Fixed = exact slider velocity; Linear/Soft/Hard shape the natural
     touch velocity, capped at the slider value.
   Applies to played input only: drum kit pads, fretboard strum/pick,
   Little Hands keys, theremin (as a volume ceiling factor so sideways
   expression still works). Sequencer/piano playback, studio band,
   auto-play, and loop playback keep their stored velocities. */
let soSettings = {
  dynMode: 'simple',        // 'simple' | 'specific'
  dynStep: 0,               // 0 = Off, else 25/50/75/100
  dynFine: 80,              // 1-100
  dynCurve: 'fixed',        // 'fixed' | 'linear' | 'soft' | 'hard'
  layout: { order: [], hidden: [], sizes: {} },
};
try {
  const saved = JSON.parse(localStorage.getItem('so-settings') || 'null');
  if (saved && typeof saved === 'object') {
    soSettings = Object.assign(soSettings, saved);
    soSettings.layout = Object.assign({ order: [], hidden: [], sizes: {} }, saved.layout || {});
  }
} catch (e) {}
function soSettingsPersist() {
  try { localStorage.setItem('so-settings', JSON.stringify(soSettings)); } catch (e) {}
}
function soDynVel(natural) {
  const n = soClamp(natural == null ? 0.9 : natural, 0.01, 1);
  if (soSettings.dynMode === 'specific') {
    const cap = soClamp(soSettings.dynFine, 1, 100) / 100;
    if (soSettings.dynCurve === 'linear') return Math.max(0.01, n * cap);
    if (soSettings.dynCurve === 'soft') return Math.max(0.01, Math.sqrt(n) * cap);
    if (soSettings.dynCurve === 'hard') return Math.max(0.01, n * n * cap);
    return cap;
  }
  if (!soSettings.dynStep) return n; // Off: natural
  return soSettings.dynStep / 100;
}
/* Ceiling factor for continuous expression (theremin volume). */
function soDynFactor() {
  if (soSettings.dynMode === 'specific') return soClamp(soSettings.dynFine, 1, 100) / 100;
  return soSettings.dynStep ? soSettings.dynStep / 100 : 1;
}
function soDynLabel() {
  if (soSettings.dynMode === 'specific') return 'Vel ' + soSettings.dynFine + '%';
  return soSettings.dynStep ? 'Vel ' + soSettings.dynStep + '%' : 'Vel Off';
}
SO.dynamics = {
  vel: soDynVel,
  factor: soDynFactor,
  state: () => JSON.parse(JSON.stringify(soSettings)),
  set: patch => { Object.assign(soSettings, patch); soSettingsPersist(); soSettingsRender(); },
};

/* ---- Layout: enable/disable, move, resize tabs ---- */
const SO_TAB_LABELS = {
  project: 'Project', seq: 'Sequencer', piano: 'Piano Roll', mixer: 'Mixer',
  plugins: 'Plugins', jam: 'Jam', play: 'Play', fret: 'Fretboard',
  dj: 'DJ', vocal: 'Vocal', kit: 'Kit', band: 'Band', tracks: 'Tracks',
};
function soTabButtons() {
  return [...document.querySelectorAll('header .tab-btn[data-tab]')];
}
function soLayoutApply() {
  const nav = document.querySelector('header nav');
  const btns = soTabButtons();
  if (!nav || !btns.length) return;
  const known = btns.map(b => b.dataset.tab);
  // Order: saved order first (known tabs only), then any new tabs in DOM order.
  const order = (soSettings.layout.order || []).filter(t => known.includes(t));
  known.forEach(t => { if (!order.includes(t)) order.push(t); });
  order.forEach(t => {
    const b = btns.find(x => x.dataset.tab === t);
    if (!b) return;
    /* grouped nav (section 29): keep each tab in its group sub-row,
       global saved order decides order within the group */
    const sub = document.querySelector('[data-so-subnav] [data-so-group-of="' + t + '"]') ||
      document.querySelector('[data-so-subnav-for="' + (typeof soGroupOf === 'function' ? soGroupOf(t) : '') + '"]');
    (sub || nav).appendChild(b);
  });
  const hidden = new Set(soSettings.layout.hidden || []);
  // Never hide everything: if the saved set covers all tabs, show all.
  if (known.every(t => hidden.has(t))) hidden.clear();
  btns.forEach(b => { b.style.display = hidden.has(b.dataset.tab) ? 'none' : ''; });
  // Resize: per-tab content scale S/M/L via CSS zoom on the panel.
  const zoom = { S: '0.85', M: '', L: '1.15' };
  Object.entries(soSettings.layout.sizes || {}).forEach(([tab, size]) => {
    const panel = document.getElementById('tab-' + tab);
    if (panel) panel.style.zoom = zoom[size] || '';
  });
  // If the active tab just got hidden, switch to the first visible tab.
  const active = btns.find(b => b.classList.contains('active'));
  if (active && hidden.has(active.dataset.tab)) {
    const first = order.map(t => btns.find(b => b.dataset.tab === t)).find(b => b && !hidden.has(b.dataset.tab));
    if (first) first.click();
  }
  if (typeof soOrganizeRefresh === 'function') soOrganizeRefresh();
}
SO.layout = {
  apply: soLayoutApply,
  state: () => JSON.parse(JSON.stringify(soSettings.layout)),
};

/* ---- Settings panel ---- */
function soSettingsRender() {
  const chip = $('#soVelChip');
  if (chip) chip.textContent = soDynLabel();
  const body = $('#soSettingsBody');
  if (!body) return;
  const seg = (val, label, on) =>
    '<button data-dyn-step="' + val + '" aria-pressed="' + on + '" style="flex:1;min-height:48px;border-radius:12px;font-size:15px;font-weight:600;' +
    (on ? 'background:#059669;color:#fff;border:1px solid #059669' : 'background:#18181b;color:#d4d4d8;border:1px solid #27272a') + '">' + label + '</button>';
  const modeBtn = (val, label) =>
    '<button data-dyn-mode="' + val + '" aria-pressed="' + (soSettings.dynMode === val) + '" style="flex:1;min-height:44px;border-radius:12px;font-size:14px;font-weight:600;' +
    (soSettings.dynMode === val ? 'background:#27272a;color:#fff;border:1px solid #3f3f46' : 'background:transparent;color:#a1a1aa;border:1px solid #27272a') + '">' + label + '</button>';
  let dyn = '';
  if (soSettings.dynMode === 'simple') {
    dyn = '<div style="display:flex;gap:6px">' +
      seg(0, 'Off', !soSettings.dynStep) +
      [25, 50, 75, 100].map(v => seg(v, v + '%', soSettings.dynStep === v)).join('') +
      '</div>';
  } else {
    dyn = '<div style="display:flex;align-items:center;gap:12px">' +
      '<input id="soDynFine" type="range" min="1" max="100" value="' + soSettings.dynFine + '" style="flex:1;height:44px;accent-color:#059669">' +
      '<span id="soDynFineVal" style="min-width:52px;text-align:right;font-size:16px;font-weight:600;color:#fff">' + soSettings.dynFine + '%</span></div>' +
      '<div style="display:flex;gap:6px;margin-top:6px">' +
      [['fixed', 'Fixed'], ['linear', 'Linear'], ['soft', 'Soft'], ['hard', 'Hard']].map(([v, l]) =>
        '<button data-dyn-curve="' + v + '" aria-pressed="' + (soSettings.dynCurve === v) + '" style="flex:1;min-height:44px;border-radius:12px;font-size:14px;font-weight:600;' +
        (soSettings.dynCurve === v ? 'background:#059669;color:#fff;border:1px solid #059669' : 'background:#18181b;color:#d4d4d8;border:1px solid #27272a') + '">' + l + '</button>').join('') +
      '</div>';
  }
  const btns = soTabButtons();
  const known = btns.map(b => b.dataset.tab);
  const order = (soSettings.layout.order || []).filter(t => known.includes(t));
  known.forEach(t => { if (!order.includes(t)) order.push(t); });
  const hidden = new Set(soSettings.layout.hidden || []);
  const sizes = soSettings.layout.sizes || {};
  const sizeBtn = (tab, size) =>
    '<button data-layout-size="' + tab + ':' + size + '" aria-pressed="' + ((sizes[tab] || 'M') === size) + '" style="min-width:40px;min-height:44px;border-radius:10px;font-size:13px;font-weight:600;' +
    ((sizes[tab] || 'M') === size ? 'background:#27272a;color:#fff;border:1px solid #3f3f46' : 'background:transparent;color:#a1a1aa;border:1px solid #27272a') + '">' + size + '</button>';
  const rows = order.map((tab, i) => {
    const on = !hidden.has(tab);
    return '<div style="display:flex;align-items:center;gap:6px;padding:6px 0;border-bottom:1px solid #18181b">' +
      '<button data-layout-toggle="' + tab + '" aria-pressed="' + on + '" style="flex:1;min-height:48px;text-align:left;border-radius:12px;padding:0 14px;font-size:15px;font-weight:600;' +
        (on ? 'background:#18181b;color:#fff;border:1px solid #27272a' : 'background:transparent;color:#52525b;border:1px solid #18181b') + '">' +
        soEsc(SO_TAB_LABELS[tab] || tab) + (on ? '' : ' · Off') + '</button>' +
      sizeBtn(tab, 'S') + sizeBtn(tab, 'M') + sizeBtn(tab, 'L') +
      '<button data-layout-move="' + tab + ':-1" aria-label="Move up" ' + (i === 0 ? 'disabled ' : '') +
        'style="min-width:44px;min-height:48px;border-radius:12px;background:#18181b;color:#d4d4d8;border:1px solid #27272a;font-size:16px' + (i === 0 ? ';opacity:.3' : '') + '">↑</button>' +
      '<button data-layout-move="' + tab + ':1" aria-label="Move down" ' + (i === order.length - 1 ? 'disabled ' : '') +
        'style="min-width:44px;min-height:48px;border-radius:12px;background:#18181b;color:#d4d4d8;border:1px solid #27272a;font-size:16px' + (i === order.length - 1 ? ';opacity:.3' : '') + '">↓</button>' +
      '</div>';
  }).join('');
  body.innerHTML =
    '<div style="font-size:12px;font-weight:700;letter-spacing:.08em;color:#71717a;text-transform:uppercase;margin-bottom:8px">Dynamics</div>' +
    '<div style="display:flex;gap:6px;margin-bottom:8px">' + modeBtn('simple', 'Simple') + modeBtn('specific', 'Specific') + '</div>' +
    dyn +
    '<div style="font-size:12px;font-weight:700;letter-spacing:.08em;color:#71717a;text-transform:uppercase;margin:20px 0 4px">Display</div>' +
    '<div style="display:flex;gap:6px;margin:6px 0">' +
      [[30,'30s'],[60,'1m'],[120,'2m'],[300,'5m'],[0,'Off']].map(([v,l]) =>
        '<button data-autosave-int="' + v + '" aria-pressed="' + ((soAutosave.on ? soAutosave.intervalSec : 0) === v) + '" style="flex:1;min-height:48px;border-radius:12px;font-size:14px;font-weight:600;' +
        ((soAutosave.on ? soAutosave.intervalSec : 0) === v ? 'background:#059669;color:#fff;border:1px solid #059669' : 'background:#18181b;color:#d4d4d8;border:1px solid #27272a') + '">Autosave ' + l + '</button>').join('') +
    '</div>' +
    '<button id="soShadeToggle" aria-pressed="' + (typeof soShadeOn !== 'undefined' && soShadeOn) + '" style="width:100%;min-height:48px;margin:6px 0;border-radius:12px;font-size:15px;font-weight:600;' +
      ((typeof soShadeOn !== 'undefined' && soShadeOn) ? 'background:#059669;color:#fff;border:1px solid #059669' : 'background:#18181b;color:#d4d4d8;border:1px solid #27272a') +
      '">Beat shading ' + ((typeof soShadeOn !== 'undefined' && soShadeOn) ? 'on' : 'off') + '</button>' +
    rows +
    '<button id="soLayoutReset" style="width:100%;min-height:48px;margin-top:16px;border-radius:12px;background:transparent;color:#f87171;border:1px solid #3f1d1d;font-size:15px;font-weight:600">Reset layout</button>';
  body.querySelectorAll('[data-dyn-step]').forEach(b => b.onclick = () => {
    soSettings.dynStep = Number(b.dataset.dynStep);
    soSettingsPersist(); soSettingsRender();
  });
  body.querySelectorAll('[data-dyn-mode]').forEach(b => b.onclick = () => {
    soSettings.dynMode = b.dataset.dynMode;
    if (soSettings.dynMode === 'specific' && soSettings.dynStep) soSettings.dynFine = soSettings.dynStep;
    soSettingsPersist(); soSettingsRender();
  });
  const fine = $('#soDynFine');
  if (fine) fine.oninput = () => {
    soSettings.dynFine = Number(fine.value);
    const v = $('#soDynFineVal'); if (v) v.textContent = soSettings.dynFine + '%';
    const chip2 = $('#soVelChip'); if (chip2) chip2.textContent = soDynLabel();
    soSettingsPersist();
  };
  body.querySelectorAll('[data-dyn-curve]').forEach(b => b.onclick = () => {
    soSettings.dynCurve = b.dataset.dynCurve;
    soSettingsPersist(); soSettingsRender();
  });
  body.querySelectorAll('[data-layout-toggle]').forEach(b => b.onclick = () => {
    const tab = b.dataset.layoutToggle;
    const set = new Set(soSettings.layout.hidden || []);
    if (set.has(tab)) set.delete(tab);
    else {
      const visible = soTabButtons().filter(x => !set.has(x.dataset.tab)).length;
      if (visible <= 1) { toast('Keep at least one tab'); return; }
      set.add(tab);
    }
    soSettings.layout.hidden = [...set];
    soSettingsPersist(); soLayoutApply(); soSettingsRender();
  });
  body.querySelectorAll('[data-layout-move]').forEach(b => b.onclick = () => {
    const [tab, dir] = b.dataset.layoutMove.split(':');
    const known2 = soTabButtons().map(x => x.dataset.tab);
    const ord = (soSettings.layout.order || []).filter(t => known2.includes(t));
    known2.forEach(t => { if (!ord.includes(t)) ord.push(t); });
    const i = ord.indexOf(tab), j = i + Number(dir);
    if (j < 0 || j >= ord.length) return;
    [ord[i], ord[j]] = [ord[j], ord[i]];
    soSettings.layout.order = ord;
    soSettingsPersist(); soLayoutApply(); soSettingsRender();
  });
  body.querySelectorAll('[data-layout-size]').forEach(b => b.onclick = () => {
    const [tab, size] = b.dataset.layoutSize.split(':');
    soSettings.layout.sizes = soSettings.layout.sizes || {};
    soSettings.layout.sizes[tab] = size;
    soSettingsPersist(); soLayoutApply(); soSettingsRender();
  });
  body.querySelectorAll('[data-autosave-int]').forEach(b => b.onclick = () => {
    const v = Number(b.dataset.autosaveInt);
    SO.autosave.set(v ? { on: true, intervalSec: v } : { on: false });
    soSettingsRender();
  });
  const shadeTgl = $('#soShadeToggle');
  if (shadeTgl) shadeTgl.onclick = () => { SO.shade.set(!SO.shade.on()); soSettingsRender(); };
  const reset = $('#soLayoutReset');
  if (reset) reset.onclick = () => {
    soSettings.layout = { order: [], hidden: [], sizes: {} };
    document.querySelectorAll('.tab-panel').forEach(p => { p.style.zoom = ''; });
    soSettingsPersist(); soLayoutApply(); soSettingsRender();
    toast('Layout reset');
  };
}
function soBuildSettings() {
  if ($('#soSettingsBtn')) { soLayoutApply(); soSettingsRender(); return; }
  const themeBtn = $('#themeToggle');
  const gear = document.createElement('button');
  gear.id = 'soSettingsBtn';
  gear.style.cssText = 'width:48px;height:48px;display:grid;place-items:center;border-radius:14px;background:#18181b;color:#d4d4d8;border:1px solid #27272a;box-shadow:0 4px 16px rgba(0,0,0,.5)';
  gear.title = 'Settings';
  gear.setAttribute('aria-label', 'Settings');
  gear.innerHTML = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z"/></svg>';
  const chip = document.createElement('button');
  chip.id = 'soVelChip';
  chip.style.cssText = 'height:48px;padding:0 14px;border-radius:14px;background:#18181b;color:#d4d4d8;border:1px solid #27272a;font-size:14px;font-weight:600;box-shadow:0 4px 16px rgba(0,0,0,.5)';
  chip.title = 'Dynamics';
  chip.textContent = soDynLabel();
  // Floating bottom-left cluster: the header already overflows on phones,
  // and dynamics/settings need to stay one-thumb reachable while playing.
  const cluster = document.createElement('div');
  cluster.id = 'soSettingsCluster';
  cluster.style.cssText = 'position:fixed;left:12px;bottom:calc(12px + env(safe-area-inset-bottom));z-index:80;display:flex;gap:8px';
  cluster.appendChild(gear);
  cluster.appendChild(chip);
  document.body.appendChild(cluster);
  const overlay = document.createElement('div');
  overlay.id = 'soSettingsOverlay';
  overlay.style.cssText = 'position:fixed;inset:0;z-index:90;background:rgba(0,0,0,.6);display:none;align-items:flex-end;justify-content:center';
  overlay.innerHTML =
    '<div id="soSettingsSheet" role="dialog" aria-label="Settings" style="background:#09090b;border:1px solid #27272a;border-bottom:none;border-radius:20px 20px 0 0;width:100%;max-width:560px;max-height:88dvh;display:flex;flex-direction:column">' +
      '<div style="display:flex;align-items:center;gap:8px;padding:14px 16px 8px">' +
        '<div style="font-size:17px;font-weight:700;color:#fff;flex:1">Settings</div>' +
        '<button id="soSettingsClose" aria-label="Close settings" style="min-width:48px;min-height:48px;border-radius:12px;background:#18181b;color:#d4d4d8;border:1px solid #27272a;font-size:18px">✕</button>' +
      '</div>' +
      '<div id="soSettingsBody" style="overflow-y:auto;padding:8px 16px 24px;-webkit-overflow-scrolling:touch"></div>' +
    '</div>';
  document.body.appendChild(overlay);
  const open = () => {
    overlay.style.display = 'flex';
    const sheet = overlay.querySelector('#soSettingsSheet');
    if (window.innerWidth > 640) { overlay.style.alignItems = 'center'; sheet.style.borderRadius = '20px'; sheet.style.borderBottom = '1px solid #27272a'; }
    else { overlay.style.alignItems = 'flex-end'; sheet.style.borderRadius = '20px 20px 0 0'; sheet.style.borderBottom = 'none'; }
    soSettingsRender();
  };
  const close = () => { overlay.style.display = 'none'; };
  gear.onclick = open;
  chip.onclick = open;
  overlay.addEventListener('click', e => { if (e.target === overlay) close(); });
  overlay.querySelector('#soSettingsClose').onclick = close;
  document.addEventListener('keydown', e => { if (e.key === 'Escape') close(); });
  soLayoutApply();
  soSettingsRender();
}
SO.settings = { open: () => { const o = $('#soSettingsOverlay'); if (o) { o.style.display = 'flex'; soSettingsRender(); } } };


/* ================= 29. Organized nav + song route =================
   Dec 27, 2026: 13 tabs condensed into 6 groups with a sub-tab row;
   secondary tools moved from floating buttons into one Tools drawer;
   header decluttered. No feature removed: original tab buttons and
   tool buttons are moved, not recreated, so every handler, the
   display options (hide/reorder/S-M-L), and saved layouts keep
   working. Below the header, the song route is always visible:
   patterns -> sections (Calm/Build/Chorus) -> song, with times,
   playback highlight, tap-to-jump, and save-pattern-here. */
/* Layouts (Dec 30, 2026): first-run selection, all five kept so
   Kyle can see what works best. Every layout contains each of the
   13 tabs exactly once; group labels/order/landing differ.
   A Current:  Song[project] Create[seq,piano,kit,fret]
     Record[tracks,vocal] Perform[play,band,dj] Mix[mixer,plugins]
     Share[jam], lands Sequencer.
   B Workflow: Start[project] Beat[seq,kit] Tune[piano,fret,play,band]
     Record[tracks,vocal] Mix[mixer,plugins] Share[dj,jam],
     lands Sequencer. (Start holds the project/song timeline; the
     route strip keeps sections visible in every layout.)
   C Workflow + producer presets: same groups as B, preset reorders
     groups, picks the landing tab, dims tucked-away groups.
   D Classic DAW: Browser[project] Arrange[seq,piano]
     Instruments[kit,fret,play,band] Record[tracks,vocal] DJ[dj]
     Mix[mixer,plugins] Share[jam], lands Project.
   E Instrument-first: Kit[kit,seq] Keys[piano,play,band]
     Fretboard[fret] Voice[vocal,tracks] DJ[dj] Song[project]
     Mix[mixer,plugins] Share[jam], lands Kit. */
const SO_WORKFLOW_GROUPS = [
  { id: 'start', label: 'Start', tabs: ['project'] },
  { id: 'beat', label: 'Beat', tabs: ['seq', 'kit'] },
  { id: 'tune', label: 'Tune', tabs: ['piano', 'fret', 'play', 'band'] },
  { id: 'record', label: 'Record', tabs: ['tracks', 'vocal'] },
  { id: 'mix', label: 'Mix', tabs: ['mixer', 'plugins'] },
  { id: 'share', label: 'Share', tabs: ['dj', 'jam'] },
];
const SO_LAYOUTS = [
  { id: 'a', name: 'Current', tag: 'A',
    desc: 'Song, Create, Record, Perform, Mix, Share. The layout you know.',
    land: 'seq',
    groups: [
      { id: 'song', label: 'Song', tabs: ['project'] },
      { id: 'create', label: 'Create', tabs: ['seq', 'piano', 'kit', 'fret'] },
      { id: 'record', label: 'Record', tabs: ['tracks', 'vocal'] },
      { id: 'perform', label: 'Perform', tabs: ['play', 'band', 'dj'] },
      { id: 'mix', label: 'Mix', tabs: ['mixer', 'plugins'] },
      { id: 'share', label: 'Share', tabs: ['jam'] },
    ] },
  { id: 'b', name: 'Workflow', tag: 'B',
    desc: 'Start to Share, left to right as a song gets made.',
    land: 'seq', groups: SO_WORKFLOW_GROUPS },
  { id: 'c', name: 'Workflow + presets', tag: 'C', rec: true,
    desc: 'Workflow order, tuned for the kind of producer you are today.',
    land: 'seq', groups: SO_WORKFLOW_GROUPS },
  { id: 'd', name: 'Classic DAW', tag: 'D',
    desc: 'Browser and Arrange first, Mixer near the end. Desktop DAW feel.',
    land: 'project',
    groups: [
      { id: 'browser', label: 'Browser', tabs: ['project'] },
      { id: 'arrange', label: 'Arrange', tabs: ['seq', 'piano'] },
      { id: 'instruments', label: 'Instruments', tabs: ['kit', 'fret', 'play', 'band'] },
      { id: 'record', label: 'Record', tabs: ['tracks', 'vocal'] },
      { id: 'dj', label: 'DJ', tabs: ['dj'] },
      { id: 'mix', label: 'Mix', tabs: ['mixer', 'plugins'] },
      { id: 'share', label: 'Share', tabs: ['jam'] },
    ] },
  { id: 'e', name: 'Instrument-first', tag: 'E',
    desc: 'Kit, Keys, Fretboard, Voice and DJ up front. Play first, edit later.',
    land: 'kit',
    groups: [
      { id: 'kit', label: 'Kit', tabs: ['kit', 'seq'] },
      { id: 'keys', label: 'Keys', tabs: ['piano', 'play', 'band'] },
      { id: 'fretboard', label: 'Fretboard', tabs: ['fret'] },
      { id: 'voice', label: 'Voice', tabs: ['vocal', 'tracks'] },
      { id: 'dj', label: 'DJ', tabs: ['dj'] },
      { id: 'song', label: 'Song', tabs: ['project'] },
      { id: 'mix', label: 'Mix', tabs: ['mixer', 'plugins'] },
      { id: 'share', label: 'Share', tabs: ['jam'] },
    ] },
];
const SO_PRESETS = [
  { id: 'beatmaker', name: 'Beatmaker', land: 'seq',
    order: ['beat', 'tune', 'mix', 'start', 'record', 'share'], dim: ['record'] },
  { id: 'songwriter', name: 'Songwriter', land: 'fret',
    order: ['tune', 'record', 'start', 'beat', 'mix', 'share'], dim: ['share'] },
  { id: 'vocalist', name: 'Vocalist', land: 'vocal',
    order: ['record', 'tune', 'mix', 'start', 'beat', 'share'], dim: ['beat'] },
  { id: 'live-dj', name: 'Live / DJ', land: 'dj',
    order: ['share', 'beat', 'tune', 'record', 'start', 'mix'], dim: ['start'] },
  { id: 'beginner', name: 'Beginner', land: 'play',
    order: ['tune', 'beat', 'start', 'record', 'mix', 'share'], dim: ['mix', 'share'] },
  { id: 'full-studio', name: 'Full Studio', land: 'seq',
    order: ['start', 'beat', 'tune', 'record', 'mix', 'share'], dim: [] },
];
function soLayoutById(id) { return SO_LAYOUTS.find(l => l.id === id) || SO_LAYOUTS[0]; }
function soPresetById(id) { return SO_PRESETS.find(p => p.id === id) || SO_PRESETS[5]; }
/* Groups in display order for a layout (+preset for C), each with
   a dim flag for tucked-away preset groups. */
function soLayoutGroups(layoutId, presetId) {
  const layout = soLayoutById(layoutId);
  if (layout.id !== 'c') return layout.groups.map(g => ({ ...g, dim: false }));
  const preset = soPresetById(presetId);
  const byId = {};
  layout.groups.forEach(g => { byId[g.id] = g; });
  return preset.order.filter(id => byId[id])
    .map(id => ({ ...byId[id], dim: preset.dim.includes(id) }));
}
function soLayoutLandTab(layoutId, presetId) {
  return layoutId === 'c' ? soPresetById(presetId).land : soLayoutById(layoutId).land;
}
function soLayoutName(layoutId, presetId) {
  const l = soLayoutById(layoutId);
  return layoutId === 'c' ? l.name + ' · ' + soPresetById(presetId).name : l.name;
}
/* Saved choice; none yet = first run (nav defaults to A behind it). */
let soLayoutChoice = null;
try {
  const savedChoice = JSON.parse(localStorage.getItem('so-layout-choice') || 'null');
  if (savedChoice && SO_LAYOUTS.some(l => l.id === savedChoice.layout)) {
    soLayoutChoice = { layout: savedChoice.layout,
      preset: SO_PRESETS.some(p => p.id === savedChoice.preset) ? savedChoice.preset : 'full-studio' };
  }
} catch (e) {}
let soCurLayout = soLayoutChoice ? soLayoutChoice.layout : 'a';
let soCurPreset = soLayoutChoice ? soLayoutChoice.preset : 'full-studio';
function soCurGroups() { return soLayoutGroups(soCurLayout, soCurPreset); }
const SO_GROUPS = SO_LAYOUTS[0].groups; // legacy export shape
function soGroupOf(tab) {
  const g = soCurGroups().find(x => x.tabs.includes(tab));
  return g ? g.id : soCurGroups()[0].id;
}
let soActiveGroup = soGroupOf('seq');
let soRouteExpanded = false;

function soOrganizeRefresh() {
  const hidden = new Set((soSettings.layout && soSettings.layout.hidden) || []);
  soCurGroups().forEach(g => {
    const gb = document.querySelector('[data-so-group="' + g.id + '"]');
    const sub = document.querySelector('[data-so-subnav-for="' + g.id + '"]');
    const anyVisible = g.tabs.some(t => !hidden.has(t) &&
      document.querySelector('header .tab-btn[data-tab="' + t + '"]'));
    if (gb) {
      gb.style.display = anyVisible ? '' : 'none';
      const on = g.id === soActiveGroup;
      gb.setAttribute('aria-pressed', String(on));
      gb.style.background = on ? '#27272a' : 'transparent';
      gb.style.color = on ? '#fff' : '#a1a1aa';
      gb.style.opacity = g.dim && !on ? '.5' : '';
      gb.classList.toggle('so-group-dim', !!g.dim);
    }
    if (sub) sub.style.display = (g.id === soActiveGroup && anyVisible) ? 'flex' : 'none';
  });
}

function soRouteSectionStarts() {
  const starts = [];
  let acc = 0;
  SECTIONS.forEach((sec, i) => {
    starts.push(acc);
    acc += (sections.bars[i] || 1) * 16;
  });
  return { starts, total: acc };
}
function soRouteClipsIn(i) {
  const { starts } = soRouteSectionStarts();
  const end = starts[i] + (sections.bars[i] || 1) * 16;
  return arrangement
    .filter(a => a.startStep >= starts[i] && a.startStep < end)
    .sort((a, b) => a.startStep - b.startStep)
    .map(a => ({ a, c: projectClips[a.clipId] }))
    .filter(x => x.c);
}
function soRouteRender() {
  const host = $('#soRouteSections');
  if (!host) return;
  const { starts, total } = soRouteSectionStarts();
  const pos = soTlPosStep();
  const posInRoute = total ? ((pos % total) + total) % total : 0;
  let derived = 0;
  starts.forEach((s, i) => { if (posInRoute >= s) derived = i; });
  const current = sections.enabled ? sections.active : derived;
  const stepDur = soTlStepDur();
  host.innerHTML = SECTIONS.map((sec, i) => {
    const bars = sections.bars[i] || 1;
    const clips = soRouteClipsIn(i);
    const chips = clips.length
      ? clips.map(({ a, c }) =>
          '<button data-so-route-clip="' + a.id + '" class="so-route-chip" title="' +
          soEsc(c.name) + '">' + soEsc(c.name) + '</button>').join('')
      : '<span class="so-route-chip so-route-live">Live pattern</span>';
    const on = i === current;
    const prog = on && isPlaying
      ? Math.max(0, Math.min(100, ((posInRoute - starts[i]) / (bars * 16)) * 100)) : 0;
    return '<div data-so-route-sec="' + i + '" role="button" tabindex="0" ' +
      'aria-label="' + sec.name + ' section" class="so-route-sec' + (on ? ' so-route-on' : '') + '" ' +
      'style="flex:' + bars + ' 1 0;border-color:' + (on ? sec.color : '#27272a') + '">' +
      '<div class="so-route-fill" style="width:' + prog + '%;background:' + sec.color + '"></div>' +
      '<div class="so-route-head"><span style="color:' + sec.color + ';font-weight:700">' +
        sec.name + '</span>' +
        '<span class="so-route-time mono">' + soTlFmtTime(starts[i] * stepDur) + '–' +
        soTlFmtTime((starts[i] + bars * 16) * stepDur) + '</span></div>' +
      '<div class="so-route-chips">' + chips + '</div></div>';
  }).join('');
  host.querySelectorAll('[data-so-route-sec]').forEach(el => {
    el.onclick = e => {
      if (e.target.closest('[data-so-route-clip]')) return;
      soRouteJump(+el.dataset.soRouteSec);
    };
  });
  host.querySelectorAll('[data-so-route-clip]').forEach(b => {
    b.onclick = () => {
      const a = arrangement.find(x => String(x.id) === b.dataset.soRouteClip);
      if (!a) return;
      soTlSeek(a.startStep, true);
      const pb = document.querySelector('header .tab-btn[data-tab="project"]');
      if (pb) pb.click();
      soRouteRender();
    };
  });
  const meta = $('#soRouteMeta');
  if (meta) {
    meta.textContent = 'Song ' + soTlFmtTime(total * stepDur) +
      (soTl.loopOn ? ' · Loop bar ' + (Math.floor(soTl.loopStart / 16) + 1) +
        '–' + Math.ceil(soTl.loopEnd / 16) : '') +
      (sections.enabled ? '' : ' · Sections off');
  }
  const strip = $('#soRouteStrip');
  if (strip) strip.classList.toggle('so-route-expanded', soRouteExpanded);
}
function soRouteJump(i) {
  const { starts } = soRouteSectionStarts();
  sections.active = i;
  sections.enabled = true;
  sectionStepsLeft = sections.bars[i] * 16;
  if (typeof renderSections === 'function') renderSections();
  if (typeof updateSectionUI === 'function') updateSectionUI();
  soTlSeek(starts[i], true);
  soRouteRender();
}
/* Pattern -> section -> song: save the live drum pattern as a clip
   placed at the selected section's start in the arrangement. */
function soRouteSavePatternHere() {
  const i = sections.active || 0;
  const { starts } = soRouteSectionStarts();
  const id = 'clip_' + Date.now() + '_' + Math.floor(Math.random() * 1e6);
  const name = SECTIONS[i].name + ' pattern';
  projectClips[id] = { type: 'seq', data: JSON.parse(JSON.stringify(pattern)),
    length: patternLengthBars * 16, name };
  arrangement.push({ id: Math.random(), clipId: id, trackId: 'drums',
    startStep: starts[i], length: patternLengthBars * 16 });
  if (typeof renderProjectTimeline === 'function') renderProjectTimeline();
  soRouteRender();
  toast('Pattern saved into ' + SECTIONS[i].name);
}

let soRenderNav = null;
function soBuildOrganize() {
  if ($('#soGroupNav')) return;
  const header = document.querySelector('header');
  const nav = header && header.querySelector('nav');
  if (!header || !nav) return;
  const style = document.createElement('style');
  style.textContent =
    '#soGroupScroll{display:flex;gap:4px;overflow-x:auto;flex:1;min-width:0;scrollbar-width:none}#soGroupScroll::-webkit-scrollbar{display:none}' +
    '.so-group-btn{flex:1 0 auto;min-height:40px;padding:0 10px;white-space:nowrap;border-radius:10px;font-size:13px;font-weight:700;border:1px solid transparent;background:transparent;color:#a1a1aa}' +
    '.so-subnav{display:none;align-items:center;gap:4px;overflow-x:auto;scrollbar-width:none;min-width:0;flex:1;padding:2px}' +
    '.so-subnav::-webkit-scrollbar{display:none}' +
    '.so-subnav .tab-btn{flex-shrink:0;min-height:36px}' +
    '#soRouteStrip{display:flex;align-items:stretch;gap:6px;padding:6px 8px;border-top:1px solid #18181b;background:rgba(9,9,11,.85)}' +
    '.so-route-sec{position:relative;overflow:hidden;border:1px solid #27272a;border-radius:12px;padding:4px 8px;min-width:0;cursor:pointer;background:#101013}' +
    '.so-route-fill{position:absolute;left:0;top:0;bottom:0;opacity:.18;pointer-events:none}' +
    '.so-route-head{position:relative;display:flex;justify-content:space-between;gap:6px;font-size:12px;white-space:nowrap}' +
    '.so-route-time{color:#71717a;font-size:10px}' +
    '.so-route-chips{position:relative;display:flex;gap:4px;overflow:hidden;margin-top:2px}' +
    '.so-route-chip{font-size:10px;line-height:1;padding:4px 6px;border-radius:999px;background:#1c1c21;color:#d4d4d8;border:1px solid #2c2c33;white-space:nowrap;max-width:130px;overflow:hidden;text-overflow:ellipsis}' +
    '.so-route-live{color:#8b8b96}' +
    '#soToolbar{flex-wrap:nowrap!important;overflow-x:auto;scrollbar-width:none;padding-bottom:4px}' +
    '#soToolbar>*{flex-shrink:0}#soToolbar::-webkit-scrollbar{display:none}' +
    'html,body{overflow-x:hidden}' +
    '.so-drawer-btn{width:100%;min-height:52px;border-radius:14px;background:#18181b;color:#e4e4e7;border:1px solid #27272a;font-size:14px;font-weight:600;padding:8px 12px;text-align:left}' +
    '@media (max-width:640px){.so-route-time{display:none}.so-route-sec:not(.so-route-on) .so-route-chips{display:none}' +
    '#soRouteStrip.so-route-expanded .so-route-time{display:inline}' +
    '#soRouteStrip.so-route-expanded .so-route-chips{display:flex}' +
    '#soProjName,#soAutosaveAt,#soRouteMeta{display:none!important}' +
    '#soSubRow{flex-wrap:wrap}.so-subnav{flex:1 1 100%}' +
    '.so-group-btn{font-size:12px;padding:0 8px}#soToolsBtn{padding:0 10px!important}' +
    'html,body{overflow-x:hidden}}';
  document.head.appendChild(style);

  /* --- group row + sub-tab row (rebuilds per layout) ---
     Tab buttons, Tools button, account chip and key/save controls
     are persistent nodes moved between sub-rows, so handlers,
     hide/reorder/resize settings and playback state survive a
     layout switch. */
  const row2 = nav.closest('div');
  const groupRow = document.createElement('div');
  groupRow.id = 'soGroupNav';
  groupRow.style.cssText = 'display:flex;align-items:center;gap:4px;padding:2px 8px 0';
  const subRow = document.createElement('div');
  subRow.id = 'soSubRow';
  subRow.style.cssText = 'display:flex;align-items:center;gap:6px;padding:2px 8px 6px';
  const toolsBtn = document.createElement('button');
  toolsBtn.id = 'soToolsBtn';
  toolsBtn.className = 'so-group-btn';
  toolsBtn.style.cssText = 'flex:0 0 auto;padding:0 14px;background:#18181b;border-color:#27272a;color:#e4e4e7';
  toolsBtn.textContent = 'Tools';
  const acct = $('#soAcctChip');
  if (acct) acct.style.cssText = 'flex:0 0 auto;height:36px;padding:0 12px;border-radius:10px;background:#18181b;color:#d4d4d8;border:1px solid #27272a;font-size:12px;font-weight:700';
  const keyWrap = $('#soHeaderKey');
  if (keyWrap) keyWrap.style.flexShrink = '0';
  const saveBtn = $('#savePreset'), loadBtn = $('#loadPreset');
  const nameEl = $('#soProjName'), autoEl = $('#soAutosaveAt');
  if (saveBtn) saveBtn.style.minHeight = '36px';
  if (loadBtn) loadBtn.style.minHeight = '36px';
  /* tab buttons report their group under the current layout */
  soTabButtons().forEach(b => {
    b.addEventListener('click', () => {
      soActiveGroup = soGroupOf(b.dataset.tab);
      soOrganizeRefresh();
    });
  });
  soRenderNav = function () {
    const groups = soCurGroups();
    if (!groups.some(g => g.id === soActiveGroup)) {
      const active = soTabButtons().find(b => b.classList.contains('active'));
      soActiveGroup = active ? soGroupOf(active.dataset.tab) : groups[0].id;
    }
    /* capture tab buttons before clearing rows that contain them */
    const tabMap = {};
    soTabButtons().forEach(b => { tabMap[b.dataset.tab] = b; });
    groupRow.innerHTML = '';
    const groupScroll = document.createElement('div');
    groupScroll.id = 'soGroupScroll';
    groupRow.appendChild(groupScroll);
    groups.forEach(g => {
      const gb = document.createElement('button');
      gb.className = 'so-group-btn';
      gb.dataset.soGroup = g.id;
      gb.setAttribute('aria-pressed', String(g.id === soActiveGroup));
      gb.textContent = g.label;
      gb.onclick = () => {
        soActiveGroup = g.id;
        soOrganizeRefresh();
        /* land on the group's active tab, else its first visible tab */
        const hidden = new Set((soSettings.layout && soSettings.layout.hidden) || []);
        const cur = g.tabs.map(t => document.querySelector('header .tab-btn[data-tab="' + t + '"]'))
          .find(x => x && x.classList.contains('active') && !hidden.has(x.dataset.tab));
        const first = g.tabs.map(t => document.querySelector('header .tab-btn[data-tab="' + t + '"]'))
          .find(x => x && !hidden.has(x.dataset.tab));
        const target = cur || first;
        if (target && !target.classList.contains('active')) target.click();
        soOrganizeRefresh();
      };
      groupScroll.appendChild(gb);
    });
    groupRow.appendChild(toolsBtn);
    subRow.innerHTML = '';
    groups.forEach(g => {
      const sub = document.createElement('nav');
      sub.className = 'so-subnav';
      sub.dataset.soSubnavFor = g.id;
      sub.setAttribute('aria-label', g.label);
      /* layout order first; soLayoutApply then applies any saved
         user reorder within the group */
      g.tabs.forEach(t => {
        if (tabMap[t]) sub.appendChild(tabMap[t]);
      });
      subRow.appendChild(sub);
    });
    /* account chip rides with Jam, wherever Jam lives */
    if (acct) {
      const jamSub = subRow.querySelector('[data-so-subnav-for="' + soGroupOf('jam') + '"]');
      if (jamSub) jamSub.appendChild(acct);
    }
    /* key/scale + project name/save/projects ride the sub row */
    if (keyWrap) subRow.appendChild(keyWrap);
    if (nameEl) subRow.appendChild(nameEl);
    if (autoEl) subRow.appendChild(autoEl);
    if (saveBtn) subRow.appendChild(saveBtn);
    if (loadBtn) subRow.appendChild(loadBtn);
    soLayoutApply();
    soOrganizeRefresh();
  };
  header.appendChild(groupRow);
  header.appendChild(subRow);
  if (row2) row2.style.display = 'none';
  soRenderNav();

  /* --- song route strip, always visible under the nav --- */
  const strip = document.createElement('div');
  strip.id = 'soRouteStrip';
  strip.innerHTML =
    '<button id="soRouteSong" style="flex:0 0 auto;border-radius:12px;background:#18181b;color:#fff;border:1px solid #27272a;font-size:12px;font-weight:800;padding:4px 10px">Song' +
      '<span id="soRouteMeta" style="display:block;font-size:9px;font-weight:500;color:#8b8b96;white-space:nowrap"></span></button>' +
    '<div id="soRouteSections" style="display:flex;gap:6px;flex:1;min-width:0"></div>' +
    '<button id="soRouteSave" title="Save live pattern into selected section" style="flex:0 0 auto;border-radius:12px;background:#064e3b;color:#d1fae5;border:1px solid #065f46;font-size:11px;font-weight:700;padding:4px 10px">Save here</button>' +
    '<button id="soRouteExpand" aria-label="Expand song route" style="flex:0 0 auto;width:36px;border-radius:12px;background:#18181b;color:#d4d4d8;border:1px solid #27272a;font-size:14px">⇕</button>';
  header.appendChild(strip);
  strip.querySelector('#soRouteSong').onclick = () => {
    const pb = document.querySelector('header .tab-btn[data-tab="project"]');
    if (pb) pb.click();
  };
  strip.querySelector('#soRouteSave').onclick = soRouteSavePatternHere;
  strip.querySelector('#soRouteExpand').onclick = () => {
    soRouteExpanded = !soRouteExpanded;
    soRouteRender();
  };
  soRouteRender();
  setInterval(soRouteRender, 400);

  /* --- Tools drawer: every floating/secondary button, moved --- */
  const drawer = document.createElement('div');
  drawer.id = 'soToolsDrawer';
  drawer.style.cssText = 'position:fixed;inset:0;z-index:95;background:rgba(0,0,0,.65);display:none;align-items:flex-end;justify-content:center';
  drawer.innerHTML =
    '<div role="dialog" aria-label="Tools" style="background:#09090b;border:1px solid #27272a;border-bottom:none;border-radius:20px 20px 0 0;width:100%;max-width:560px;max-height:90dvh;overflow-y:auto;padding:14px 16px 24px">' +
      '<div style="display:flex;align-items:center;gap:8px;margin-bottom:10px">' +
        '<div style="font-size:17px;font-weight:700;color:#fff;flex:1">Tools</div>' +
        '<button id="soToolsClose" aria-label="Close tools" style="min-width:48px;min-height:48px;border-radius:12px;background:#18181b;color:#d4d4d8;border:1px solid #27272a;font-size:18px">✕</button></div>' +
      '<div id="soToolsGrid" style="display:grid;grid-template-columns:1fr 1fr;gap:8px"></div></div>';
  document.body.appendChild(drawer);
  const grid = drawer.querySelector('#soToolsGrid');
  const closeDrawer = () => { drawer.style.display = 'none'; };
  drawer.querySelector('#soToolsClose').onclick = closeDrawer;
  drawer.addEventListener('click', e => { if (e.target === drawer) closeDrawer(); });
  document.addEventListener('keydown', e => { if (e.key === 'Escape') closeDrawer(); });
  $('#soToolsBtn').onclick = () => { drawer.style.display = 'flex'; };
  /* move real buttons in (handlers + ids preserved); label + close on tap
     for actions that open their own sheet */
  const moveIn = (el, label) => {
    if (!el) return;
    el.classList.add('so-drawer-btn');
    el.style.cssText = '';
    el.classList.add('so-drawer-btn');
    if (label) el.textContent = label;
    grid.appendChild(el);
    el.addEventListener('click', () => setTimeout(closeDrawer, 60));
  };
  moveIn($('#soGtMenuBtn'));
  moveIn($('#soTunerFab'));
  moveIn($('#soMetroFab'), 'Click on/off');
  moveIn($('#soMetroSettingsBtn'));
  moveIn($('#soBankMenuBtn'));
  moveIn($('#soSettingsBtn'), 'Settings');
  moveIn($('#soVelChip'));
  moveIn($('#templateBtn'));
  moveIn($('#recMicBtn'));
  moveIn($('#exportAudioBtn'));
  moveIn($('#midiBtn'), 'MIDI');
  const layoutBtn = document.createElement('button');
  layoutBtn.id = 'soLayoutBtn';
  layoutBtn.className = 'so-drawer-btn';
  layoutBtn.textContent = 'Layout: ' + soLayoutName(soCurLayout, soCurPreset);
  layoutBtn.onclick = () => { closeDrawer(); soOpenLayoutPicker(); };
  grid.appendChild(layoutBtn);
  moveIn($('#themeToggle'), 'Theme');
  const install = $('#installBtn');
  if (install) moveIn(install, 'Install app');
  /* library lives in the piano toolbar too; drawer entry opens it */
  const libBtn = document.createElement('button');
  libBtn.className = 'so-drawer-btn';
  libBtn.textContent = 'Sound Library';
  libBtn.onclick = () => { closeDrawer(); const b = $('#soLibBtn'); if (b) b.click(); };
  grid.appendChild(libBtn);
  /* hide the old floating shells */
  const toolsFab = $('#soToolsFab');
  if (toolsFab && toolsFab.parentNode) toolsFab.parentNode.style.display = 'none';
  const cluster = $('#soSettingsCluster');
  if (cluster) cluster.style.display = 'none';
  const gtFab = $('#soGtFab');
  if (gtFab) gtFab.style.display = 'none';

  /* start on the active tab's group */
  const active = document.querySelector('header .tab-btn.active[data-tab]');
  if (active) soActiveGroup = soGroupOf(active.dataset.tab);
  soOrganizeRefresh();
  /* blank-start boot never rendered the drum grid (only project
     restore / preset load did); render it if empty */
  if (!document.querySelector('#sequencer .pad') &&
      typeof renderSequencer === 'function') renderSequencer();
  soLayoutApply();
  soOrganizeRefresh();
}
SO.organize = { groups: () => soCurGroups(), groupOf: soGroupOf,
  activeGroup: () => soActiveGroup, refresh: soOrganizeRefresh,
  renderNav: () => { if (soRenderNav) soRenderNav(); },
  route: { render: soRouteRender, jump: soRouteJump,
    savePatternHere: soRouteSavePatternHere, clipsIn: soRouteClipsIn } };



/* ================= 30. Layout choice + first-run setup =================
   Dec 30, 2026: Kyle wants the layout asked at the very beginning,
   all five layouts kept for now to see what works best. First run
   (no so-layout-choice saved): step 1 layout (+preset for C),
   step 2 theme + description-text slider with live preview.
   Later: Tools > Layout reopens the same cards; theme/text stay
   in Tools > Theme. Choice persists; reload never re-asks. */
function soApplyLayout(layoutId, presetId, opts) {
  opts = opts || {};
  soCurLayout = soLayoutById(layoutId).id;
  soCurPreset = soPresetById(presetId).id;
  if (opts.persist) {
    soLayoutChoice = { layout: soCurLayout, preset: soCurPreset };
    try { localStorage.setItem('so-layout-choice', JSON.stringify(soLayoutChoice)); } catch (e) {}
  }
  if (soRenderNav) soRenderNav();
  const btn = $('#soLayoutBtn');
  if (btn) btn.textContent = 'Layout: ' + soLayoutName(soCurLayout, soCurPreset);
  if (opts.land) {
    const hidden = new Set((soSettings.layout && soSettings.layout.hidden) || []);
    const landTab = soLayoutLandTab(soCurLayout, soCurPreset);
    const landGroup = soCurGroups().find(g => g.tabs.includes(landTab));
    const candidates = [landTab].concat(landGroup ? landGroup.tabs : [])
      .concat(soCurGroups().flatMap(g => g.tabs));
    const targetTab = candidates.find(t => !hidden.has(t) &&
      document.querySelector('header .tab-btn[data-tab="' + t + '"]'));
    if (targetTab) {
      soActiveGroup = soGroupOf(targetTab);
      const tb = document.querySelector('header .tab-btn[data-tab="' + targetTab + '"]');
      if (tb && !tb.classList.contains('active')) tb.click();
      soOrganizeRefresh();
    }
  }
}
function soLayoutCardsHTML(selLayout, selPreset) {
  return '<div role="radiogroup" aria-label="Layout">' + SO_LAYOUTS.map(l => {
    const chips = soLayoutGroups(l.id, selPreset).map(g =>
      '<span class="so-layout-chip' + (g.dim ? ' dim' : '') + '">' + g.label + '</span>'
    ).join('<span class="so-layout-arrow">›</span>');
    return '<button type="button" class="so-layout-card" role="radio" data-so-layout="' + l.id + '"' +
      ' aria-checked="' + (selLayout === l.id) + '">' +
      '<span class="so-layout-name">' + l.tag + ' · ' + l.name +
      (l.rec ? ' <span class="so-layout-rec">Recommended</span>' : '') +
      '<svg class="so-layout-check" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#10b981" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg></span>' +
      '<span class="so-desc so-layout-desc" style="display:block">' + l.desc + '</span>' +
      '<span class="so-layout-chips">' + chips + '</span></button>';
  }).join('') + '</div>';
}
function soPresetRowHTML(selPreset) {
  return '<div class="so-setup-step" style="margin:2px 0 8px">Producer preset</div>' +
    '<div class="so-preset-row" role="group" aria-label="Producer preset">' +
    SO_PRESETS.map(pr =>
      '<button type="button" class="so-preset-btn" data-so-preset="' + pr.id + '"' +
      ' aria-pressed="' + (selPreset === pr.id) + '">' + pr.name + '</button>').join('') +
    '</div>';
}
function soBindLayoutCards(root, state, rerender) {
  root.querySelectorAll('[data-so-layout]').forEach(card => {
    card.onclick = () => { state.layout = card.dataset.soLayout; rerender(); };
  });
  root.querySelectorAll('[data-so-preset]').forEach(b => {
    b.onclick = () => { state.preset = b.dataset.soPreset; rerender(); };
  });
}

/* ---- Tools > Layout picker ---- */
let soLayoutOverlay = null;
function soOpenLayoutPicker() {
  if (!soLayoutOverlay) {
    soLayoutOverlay = document.createElement('div');
    soLayoutOverlay.id = 'soLayoutOverlay';
    document.body.appendChild(soLayoutOverlay);
    soLayoutOverlay.addEventListener('click', e => {
      if (e.target === soLayoutOverlay) soLayoutOverlay.classList.remove('open');
    });
    document.addEventListener('keydown', e => {
      if (e.key === 'Escape') soLayoutOverlay.classList.remove('open');
    });
  }
  const state = { layout: soCurLayout, preset: soCurPreset };
  const render = () => {
    const sheet = soLayoutOverlay.querySelector('.so-setup-sheet');
    const scroll = sheet ? sheet.scrollTop : 0;
    soLayoutOverlay.innerHTML =
      '<div class="so-setup-sheet" role="dialog" aria-label="Layout">' +
        '<div style="display:flex;align-items:center;gap:8px">' +
          '<h2 class="so-setup-title" style="flex:1">Layout</h2>' +
          '<button type="button" class="so-setup-close" data-so-layout-close aria-label="Close layout picker">✕</button>' +
        '</div>' +
        '<p class="so-desc so-setup-sub">Groups reorder right away when you tap Done. ' +
          'Every tool stays, in every layout.</p>' +
        soLayoutCardsHTML(state.layout, state.preset) +
        (state.layout === 'c' ? soPresetRowHTML(state.preset) : '') +
        '<div class="so-setup-actions">' +
          '<button type="button" class="so-setup-ghost" data-so-layout-close>Cancel</button>' +
          '<button type="button" class="so-setup-primary" data-so-layout-done>Done</button>' +
        '</div></div>';
    const newSheet = soLayoutOverlay.querySelector('.so-setup-sheet');
    if (newSheet) newSheet.scrollTop = scroll;
    soBindLayoutCards(soLayoutOverlay, state, render);
    soLayoutOverlay.querySelectorAll('[data-so-layout-close]').forEach(b => {
      b.onclick = () => soLayoutOverlay.classList.remove('open');
    });
    soLayoutOverlay.querySelector('[data-so-layout-done]').onclick = () => {
      soApplyLayout(state.layout, state.preset, { persist: true, land: true });
      soLayoutOverlay.classList.remove('open');
      toast('Layout: ' + soLayoutName(soCurLayout, soCurPreset));
    };
  };
  render();
  soLayoutOverlay.classList.add('open');
}

/* ---- first-run setup ---- */
const SO_SETUP_THEMES = [
  { id: 'system', name: 'System' }, { id: 'dark', name: 'Dark' },
  { id: 'light', name: 'Light' }, { id: 'paper', name: 'Paper' },
  { id: 'trippy', name: 'Trippy' }, { id: 'neon', name: 'Neon' },
];
function soBuildFirstRun() {
  if (soLayoutChoice) return; // already chosen; never re-ask
  const overlay = document.createElement('div');
  overlay.id = 'soFirstRunOverlay';
  overlay.className = 'open';
  document.body.appendChild(overlay);
  const state = { layout: 'a', preset: 'full-studio', step: 1 };
  const finish = () => {
    soApplyLayout(state.layout, state.preset, { persist: true, land: true });
    overlay.remove();
    toast('Layout: ' + soLayoutName(soCurLayout, soCurPreset));
  };
  const render = () => {
    const sheet = overlay.querySelector('.so-setup-sheet');
    const scroll = sheet ? sheet.scrollTop : 0;
    let inner = '';
    if (state.step === 1) {
      inner =
        '<div class="so-setup-step">Step 1 of 2 · Layout</div>' +
        '<h2 class="so-setup-title">How do you want it laid out?</h2>' +
        '<p class="so-desc so-setup-sub">Pick one to start. You can switch any time in Tools, ' +
          'and every tool is in every layout.</p>' +
        soLayoutCardsHTML(state.layout, state.preset) +
        (state.layout === 'c' ? soPresetRowHTML(state.preset) : '') +
        '<div class="so-setup-actions">' +
          '<button type="button" class="so-setup-ghost" data-so-setup-skip>Skip</button>' +
          '<button type="button" class="so-setup-primary" data-so-setup-continue>Continue</button>' +
        '</div>';
    } else {
      const curTheme = window.soTheme ? window.soTheme.get() : 'system';
      inner =
        '<div class="so-setup-step">Step 2 of 2 · Look + text</div>' +
        '<h2 class="so-setup-title">Pick a look</h2>' +
        '<p class="so-desc so-setup-sub">Tap a theme to preview it. ' +
          'The slider sizes description text; the preview shows what changes.</p>' +
        '<div class="so-theme-grid">' +
          SO_SETUP_THEMES.map(m =>
            '<button type="button" class="so-theme-card" data-so-setup-theme="' + m.id + '"' +
            ' aria-pressed="' + (curTheme === m.id) + '">' +
            '<span class="so-theme-swatch" data-mode="' + m.id + '"></span>' +
            '<span class="so-theme-row"><span class="so-theme-name">' + m.name + '</span>' +
            '<svg class="so-theme-check" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#10b981" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg></span>' +
            '</button>').join('') +
        '</div>' +
        (window.soA11y ? window.soA11y.descCtlHTML() : '') +
        '<div class="so-setup-actions">' +
          '<button type="button" class="so-setup-ghost" data-so-setup-back>Back</button>' +
          '<button type="button" class="so-setup-ghost" data-so-setup-skip2>Skip</button>' +
          '<button type="button" class="so-setup-primary" data-so-setup-start>Start</button>' +
        '</div>';
    }
    overlay.innerHTML =
      '<div class="so-setup-sheet" role="dialog" aria-modal="true" aria-label="Sounding Out setup">' +
      inner + '</div>';
    const newSheet = overlay.querySelector('.so-setup-sheet');
    if (newSheet) newSheet.scrollTop = scroll;
    soBindLayoutCards(overlay, state, render);
    if (window.soA11y) window.soA11y.bindDesc(overlay);
    const q = sel => overlay.querySelector(sel);
    if (q('[data-so-setup-continue]')) q('[data-so-setup-continue]').onclick = () => {
      state.step = 2; render();
      const ns = overlay.querySelector('.so-setup-sheet');
      if (ns) ns.scrollTop = 0;
    };
    if (q('[data-so-setup-skip]')) q('[data-so-setup-skip]').onclick = () => {
      state.layout = 'a'; state.preset = 'full-studio'; finish();
    };
    if (q('[data-so-setup-back]')) q('[data-so-setup-back]').onclick = () => {
      state.step = 1; render();
    };
    if (q('[data-so-setup-skip2]')) q('[data-so-setup-skip2]').onclick = finish;
    if (q('[data-so-setup-start]')) q('[data-so-setup-start]').onclick = finish;
    overlay.querySelectorAll('[data-so-setup-theme]').forEach(card => {
      card.onclick = () => {
        if (window.soTheme) window.soTheme.set(card.dataset.soSetupTheme);
        render();
      };
    });
  };
  render();
}
SO.layoutChoice = {
  get: () => ({ layout: soCurLayout, preset: soCurPreset, saved: !!soLayoutChoice }),
  set: (layout, preset) => soApplyLayout(layout, preset, { persist: true, land: true }),
  openPicker: soOpenLayoutPicker,
  layouts: SO_LAYOUTS, presets: SO_PRESETS,
  groupsFor: soLayoutGroups,
};

/* ================= Init ================= */
soBuildSamplePanel();
soBuildPianoControls();
soBuildVoicePicker();
soBuildTools();
soBuildPlayPanel();
soBuildPedalboard();
soBuildPlayTab();
soBuildStayInKey();
soBuildAutoTune();
soBuildAmbient();
soBuildFretboard();
soBuildKit();
soBuildBand();
soBuildDj();
soBuildVocalBooth();
soBuildProjects();
soBuildLittleHands();
soBuildTapTempo();
soBuildScope();
soBuildTimeline();
soBuildTracks();
soBuildBeatbox();
soBuildLibrary();
soBuildGuitarist();
soBuildTunerMetro();
soBuildBeatShade();
soBuildTrackModes();
soBuildDragCopy();
soBuildPatternBank();
soBuildAccounts();
soBuildAutosave();
soBuildSettings();
soBuildOrganize();
soBuildFirstRun();
renderSampleList();
soJamInit();
soLoadSharedHash();
/* Save/Projects buttons wired by soBuildProjects */
const _soRecMic = $('#recMicBtn');
if (_soRecMic && _soRecMic.onclick) {
  const _soOrigRec = _soRecMic.onclick;
  _soRecMic.onclick = (...a) => { soTuneOrig = null; return _soOrigRec(...a); };
}
