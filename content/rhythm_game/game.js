// Rhythm game prototype.
// SONGS is provided by the page (layouts/rhythm_game/list.html): [{id, title, url}],
// built from the MIDI files in content/rhythm_game/songs/, default song first.

// ---- Config ----
const LEAD_IN = 2.0;          // seconds before the first note reaches the line
const TRAVEL_TIME = 1.6;      // seconds a note takes to fall from top to hit line
const WINDOW_PERFECT = 0.05;  // seconds
const WINDOW_GOOD = 0.10;
const WINDOW_MISS = 0.15;     // a note this far past the line counts as missed
const MIN_LANE_GAP = 0.12;    // MIDI notes closer than this in the same lane are merged

const KEYS = ['j', 'k', 'l', ';'];
const LABELS = ['J', 'K', 'L', ';'];

// MIDI-PARSER-START
// Minimal Standard MIDI File reader. Returns [{time (seconds), pitch}] for every
// note-on in every track, skipping the drum channel (channel 10).
function parseMidi(buffer) {
  const d = new DataView(buffer);
  let p = 0;
  const str = (n) => { let s = ''; for (let i = 0; i < n; i++) s += String.fromCharCode(d.getUint8(p + i)); return s; };
  if (d.byteLength < 14 || str(4) !== 'MThd') throw new Error('Not a MIDI file');
  const headerLen = d.getUint32(4);
  const trackCount = d.getUint16(10);
  const division = d.getUint16(12);
  if (division & 0x8000) throw new Error('SMPTE-timed MIDI files are not supported');
  p = 8 + headerLen;

  const tempos = [];   // { tick, usPerQuarter }
  const raw = [];      // { tick, pitch }
  const vlq = () => { let v = 0, b; do { b = d.getUint8(p++); v = (v << 7) | (b & 0x7f); } while (b & 0x80); return v; };

  for (let t = 0; t < trackCount && p + 8 <= d.byteLength; t++) {
    const id = str(4);
    const len = d.getUint32(p + 4);
    p += 8;
    const end = Math.min(p + len, d.byteLength);
    if (id !== 'MTrk') { p = end; continue; }
    let tick = 0, status = 0;
    while (p < end) {
      tick += vlq();
      const b = d.getUint8(p);
      if (b === 0xFF) {                       // meta event
        p++;
        const type = d.getUint8(p++);
        const l = vlq();
        if (type === 0x51 && l === 3) {
          tempos.push({ tick, usPerQuarter: (d.getUint8(p) << 16) | (d.getUint8(p + 1) << 8) | d.getUint8(p + 2) });
        }
        p += l;
      } else if (b === 0xF0 || b === 0xF7) {  // sysex
        p++;
        p += vlq();
      } else {                                // channel event (supports running status)
        if (b & 0x80) { status = b; p++; }
        const type = status & 0xF0, channel = status & 0x0F;
        const a = d.getUint8(p++);
        if (type !== 0xC0 && type !== 0xD0) {
          const v = d.getUint8(p++);
          if (type === 0x90 && v > 0 && channel !== 9) raw.push({ tick, pitch: a });
        }
      }
    }
    p = end;
  }

  // Convert ticks to seconds using the tempo map (default 120 BPM)
  tempos.sort((x, y) => x.tick - y.tick);
  if (!tempos.length || tempos[0].tick > 0) tempos.unshift({ tick: 0, usPerQuarter: 500000 });
  const segs = [];
  let secs = 0;
  for (let i = 0; i < tempos.length; i++) {
    if (i > 0) secs += (tempos[i].tick - tempos[i - 1].tick) * tempos[i - 1].usPerQuarter / 1e6 / division;
    segs.push({ tick: tempos[i].tick, sec: secs, usPerQuarter: tempos[i].usPerQuarter });
  }
  const toSec = (tick) => {
    let s = segs[0];
    for (const seg of segs) { if (seg.tick <= tick) s = seg; else break; }
    return s.sec + (tick - s.tick) * s.usPerQuarter / 1e6 / division;
  };
  return raw.map(n => ({ time: toSec(n.tick), pitch: n.pitch }));
}

// Turn [{time, pitch}] into playable notes: pitches are ranked low→high and spread
// across the 4 lanes; notes too close together in one lane are merged.
function buildChart(events) {
  if (!events.length) throw new Error('No notes found in that file');
  events = events.slice().sort((a, b) => a.time - b.time || a.pitch - b.pitch);
  const pitches = [...new Set(events.map(e => e.pitch))].sort((a, b) => a - b);
  const laneOf = (pitch) => {
    const rank = pitches.indexOf(pitch);
    return pitches.length <= 4 ? rank : Math.floor(rank * 4 / pitches.length);
  };
  const first = events[0].time;
  const lastInLane = [-Infinity, -Infinity, -Infinity, -Infinity];
  const notes = [];
  for (const e of events) {
    const lane = laneOf(e.pitch);
    const time = e.time - first + LEAD_IN;
    if (time - lastInLane[lane] < MIN_LANE_GAP) continue;
    lastInLane[lane] = time;
    notes.push({ time, lane, pitch: e.pitch });
  }
  return notes;
}
// MIDI-PARSER-END

// ---- Setup ----
const canvas = document.getElementById('game');
const g = canvas.getContext('2d');
const W = canvas.width, H = canvas.height;
const LANE_W = W / 4;
const HIT_Y = H - 80;
const NOTE_H = 16;
const statusEl = document.getElementById('status');
const fileInput = document.getElementById('midi-file');
const songSelect = document.getElementById('song-select');

let audio = null;
let state = 'loading';         // 'title' | 'loading' | 'playing' | 'done'
let song = null;               // { title, chart: [{time, lane, pitch}] } — the selected, loaded song
const charts = new Map();      // dropdown value -> chart, so each song is only fetched once
let startTime = 0;
let notes = [];
let score = 0, combo = 0, maxCombo = 0;
let counts = { perfect: 0, good: 0, miss: 0 };
let feedback = { text: '', time: -1 };
const keyHeld = [false, false, false, false];
const pointerLanes = new Map();  // pointerId -> lane, for touch / mouse

function laneHeld(i) {
  if (keyHeld[i]) return true;
  for (const l of pointerLanes.values()) if (l === i) return true;
  return false;
}

// ---- Song selection ----
for (const s of SONGS) songSelect.add(new Option(s.title, s.id));

function selectedTitle() {
  const opt = songSelect.options[songSelect.selectedIndex];
  return opt ? opt.text : '';
}

// Load (or reuse) the chart for the song currently chosen in the dropdown.
function loadSelected() {
  const id = songSelect.value;
  const title = selectedTitle();
  song = null;
  if (charts.has(id)) { song = { title, chart: charts.get(id) }; state = 'title'; return; }
  const entry = SONGS.find(s => s.id === id);
  if (!entry) { state = 'title'; return; }
  state = 'loading';
  fetch(entry.url)
    .then(r => { if (!r.ok) throw new Error('HTTP ' + r.status); return r.arrayBuffer(); })
    .then(buf => {
      const chart = buildChart(parseMidi(buf));
      charts.set(id, chart);
      if (songSelect.value === id) { song = { title, chart }; statusEl.textContent = ''; }
    })
    .catch(err => { statusEl.textContent = 'Could not load ' + title + ': ' + err.message; })
    .finally(() => { if (songSelect.value === id) state = 'title'; });
}

songSelect.addEventListener('change', () => { songSelect.blur(); loadSelected(); });

// A file the player picks is added to the dropdown as an extra song.
fileInput.addEventListener('change', () => {
  const file = fileInput.files[0];
  fileInput.blur();  // so SPACE starts the game instead of reopening the picker
  if (!file) return;
  file.arrayBuffer().then(buf => {
    try {
      const id = 'file:' + file.name;
      charts.set(id, buildChart(parseMidi(buf)));
      if (![...songSelect.options].some(o => o.value === id)) {
        songSelect.add(new Option(file.name.replace(/\.midi?$/i, '') + ' (your file)', id));
      }
      songSelect.value = id;
      statusEl.textContent = '';
      state = 'title';
      loadSelected();
    } catch (err) {
      statusEl.textContent = 'Could not load ' + file.name + ': ' + err.message;
    }
  });
});

// ?song=<filename without .mid> picks a song when the page opens
const songParam = new URLSearchParams(location.search).get('song');
if (songParam && SONGS.some(s => s.id === songParam)) songSelect.value = songParam;
if (SONGS.length) loadSelected();
else { state = 'title'; statusEl.textContent = 'No songs found. Load a MIDI file below.'; }

// ---- Audio ----
// iOS: play through the media channel so the ring/silent switch doesn't mute the game (Safari 16.4+).
if (navigator.audioSession) {
  try { navigator.audioSession.type = 'playback'; } catch (e) { /* not supported */ }
}

// Mobile browsers only allow audio to start from certain user actions (for touch:
// finger lift, not finger down), so try to unlock on every kind of interaction.
let audioUnlocked = false;
function unlockAudio() {
  if (!audio) audio = new (window.AudioContext || window.webkitAudioContext)();
  if (audio.state !== 'running') audio.resume().catch(() => {});
  if (!audioUnlocked) {
    // Playing a silent buffer inside a user gesture is what fully unlocks audio on older iOS.
    const src = audio.createBufferSource();
    src.buffer = audio.createBuffer(1, 1, 22050);
    src.connect(audio.destination);
    src.start(0);
    audioUnlocked = true;
  }
}
['pointerdown', 'pointerup', 'touchend', 'click', 'keydown'].forEach(type =>
  document.addEventListener(type, unlockAudio, { capture: true, passive: true }));

function songTime() { return audio ? audio.currentTime - startTime : 0; }

function playTone(pitch) {
  const t = audio.currentTime;
  const osc = audio.createOscillator();
  const gain = audio.createGain();
  osc.type = 'triangle';
  osc.frequency.value = 440 * Math.pow(2, (pitch - 69) / 12);
  gain.gain.setValueAtTime(0, t);
  gain.gain.linearRampToValueAtTime(0.4, t + 0.01);
  gain.gain.exponentialRampToValueAtTime(0.001, t + 0.5);
  osc.connect(gain).connect(audio.destination);
  osc.start(t);
  osc.stop(t + 0.55);
}

// ---- Game flow ----
// SPACE / tap: title -> playing, done -> title (to pick another song or replay)
function advance() {
  if (state === 'title') start();
  else if (state === 'done') state = 'title';
}

function start() {
  if (!song) return;
  unlockAudio();
  // The game clock is the audio clock, which doesn't move until audio is running,
  // so wait for it rather than starting a song that would sit frozen.
  if (audio.state !== 'running') {
    state = 'starting';
    audio.resume()
      .then(begin)
      .catch(() => { state = 'title'; statusEl.textContent = 'Audio is blocked. Tap again to start.'; });
    return;
  }
  begin();
}

function begin() {
  statusEl.textContent = '';
  notes = song.chart.map(n => ({ ...n, hit: false, missed: false }));
  score = 0; combo = 0; maxCombo = 0;
  counts = { perfect: 0, good: 0, miss: 0 };
  feedback = { text: '', time: -1 };
  startTime = audio.currentTime;
  state = 'playing';
}

function judge(text, points) {
  feedback = { text, time: songTime() };
  if (points > 0) {
    combo++;
    maxCombo = Math.max(maxCombo, combo);
    score += points * (1 + Math.floor(combo / 10));  // small combo bonus
  } else {
    combo = 0;
  }
}

function pressLane(lane) {
  if (state !== 'playing') return;
  const t = songTime();
  // Nearest unjudged note in this lane within the good window
  let best = null, bestDiff = Infinity;
  for (const n of notes) {
    if (n.lane !== lane || n.hit || n.missed) continue;
    const diff = Math.abs(n.time - t);
    if (diff < bestDiff) { best = n; bestDiff = diff; }
  }
  if (best && bestDiff <= WINDOW_GOOD) {
    best.hit = true;
    playTone(best.pitch);
    if (bestDiff <= WINDOW_PERFECT) { counts.perfect++; judge('PERFECT', 100); }
    else { counts.good++; judge('GOOD', 50); }
  }
  // Presses that don't land near a note are ignored (no penalty).
}

// ---- Keyboard ----
document.addEventListener('keydown', (e) => {
  if (e.target === fileInput || e.target === songSelect) return;
  if (e.code === 'Space') {
    e.preventDefault();
    if (!e.repeat) advance();
    return;
  }
  const lane = KEYS.indexOf(e.key.toLowerCase());
  if (lane === -1) return;
  e.preventDefault();
  if (e.repeat) return;
  keyHeld[lane] = true;
  pressLane(lane);
});
document.addEventListener('keyup', (e) => {
  const lane = KEYS.indexOf(e.key.toLowerCase());
  if (lane !== -1) keyHeld[lane] = false;
});

// ---- Touch / mouse (pointer events handle both, with multi-touch) ----
// Lanes respond on finger down (for timing); menus respond on finger up, because
// that's the moment mobile browsers allow audio to start.
canvas.addEventListener('pointerdown', (e) => {
  e.preventDefault();
  if (state !== 'playing') return;
  const rect = canvas.getBoundingClientRect();
  const lane = Math.max(0, Math.min(3, Math.floor((e.clientX - rect.left) / rect.width * 4)));
  pointerLanes.set(e.pointerId, lane);
  pressLane(lane);
});
const releasePointer = (e) => pointerLanes.delete(e.pointerId);
canvas.addEventListener('pointerup', (e) => {
  const wasLane = pointerLanes.has(e.pointerId);
  releasePointer(e);
  if (!wasLane && state !== 'playing') advance();
});
canvas.addEventListener('pointercancel', releasePointer);
canvas.addEventListener('pointerleave', releasePointer);
canvas.addEventListener('contextmenu', (e) => e.preventDefault());

// ---- Loop ----
function update() {
  songSelect.hidden = state !== 'title' || songSelect.options.length === 0;
  if (state !== 'playing') return;
  const t = songTime();
  for (const n of notes) {
    if (!n.hit && !n.missed && t - n.time > WINDOW_MISS) {
      n.missed = true;
      counts.miss++;
      judge('MISS', 0);
    }
  }
  if (t > notes[notes.length - 1].time + 1.0) state = 'done';
}

function draw() {
  g.clearRect(0, 0, W, H);
  g.textAlign = 'center';
  g.textBaseline = 'middle';

  // Held lanes
  for (let i = 0; i < 4; i++) {
    if (laneHeld(i)) { g.fillStyle = '#eee'; g.fillRect(i * LANE_W, 0, LANE_W, H); }
  }

  // Lane dividers
  g.strokeStyle = '#ccc';
  g.lineWidth = 1;
  for (let i = 1; i < 4; i++) {
    g.beginPath(); g.moveTo(i * LANE_W, 0); g.lineTo(i * LANE_W, H); g.stroke();
  }

  // Hit line
  g.strokeStyle = '#000';
  g.lineWidth = 2;
  g.beginPath(); g.moveTo(0, HIT_Y); g.lineTo(W, HIT_Y); g.stroke();

  // Key labels under the line
  g.fillStyle = '#000';
  g.font = '20px sans-serif';
  for (let i = 0; i < 4; i++) g.fillText(LABELS[i], i * LANE_W + LANE_W / 2, HIT_Y + 35);

  const t = songTime();
  if (state === 'playing') {
    for (const n of notes) {
      if (n.hit) continue;
      const y = HIT_Y - ((n.time - t) / TRAVEL_TIME) * HIT_Y;
      if (y < -NOTE_H || y > H) continue;
      g.fillStyle = n.missed ? '#bbb' : '#000';
      g.fillRect(n.lane * LANE_W + 8, y - NOTE_H / 2, LANE_W - 16, NOTE_H);
    }

    g.fillStyle = '#000';
    g.font = '16px sans-serif';
    g.textAlign = 'left';
    g.fillText('Score: ' + score, 10, 20);
    g.textAlign = 'right';
    g.fillText('Combo: ' + combo, W - 10, 20);
    g.textAlign = 'center';

    if (feedback.time >= 0 && t - feedback.time < 0.5) {
      g.font = '24px sans-serif';
      g.fillText(feedback.text, W / 2, H / 2);
    }
  } else if (state === 'loading') {
    g.font = '20px sans-serif';
    g.fillText('Loading…', W / 2, H / 2);
  } else if (state === 'title') {
    // The song dropdown (an HTML <select>) sits over the canvas at ~37% height.
    g.font = '16px sans-serif';
    g.fillText('Choose a song', W / 2, 200);
    if (song) {
      g.font = '24px sans-serif';
      g.fillText('Press SPACE or tap to start', W / 2, 310);
      g.font = '14px sans-serif';
      g.fillText('Hit J K L ; or tap the lanes as notes cross the line', W / 2, 345);
    } else {
      g.font = '14px sans-serif';
      g.fillText('This song could not be loaded', W / 2, 310);
    }
  } else if (state === 'done') {
    g.font = '24px sans-serif';
    g.fillText(song ? song.title : 'Song complete', W / 2, 140);
    g.font = '16px sans-serif';
    const lines = [
      'Score: ' + score,
      'Perfect: ' + counts.perfect,
      'Good: ' + counts.good,
      'Miss: ' + counts.miss,
      'Max combo: ' + maxCombo + ' / ' + notes.length,
      '',
      'Press SPACE or tap to continue',
    ];
    lines.forEach((s, i) => g.fillText(s, W / 2, 190 + i * 26));
  }
}

function loop() {
  update();
  draw();
  requestAnimationFrame(loop);
}
loop();
