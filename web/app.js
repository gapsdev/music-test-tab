// Chord Finder front end.
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const fmt = (t) => { t = Math.max(0, t || 0); return `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, "0")}`; };

const STEM_INFO = {
  vocals: { label: "Vocals", color: "#ff7a45" },
  guitar: { label: "Guitar", color: "#ffc53d" },
  piano: { label: "Piano / Keys", color: "#73d13d" },
  bass: { label: "Bass", color: "#40a9ff" },
  drums: { label: "Drums", color: "#b37feb" },
  other: { label: "Other", color: "#8c8c8c" },
  mix: { label: "Full mix", color: "#ff7a45" },
};
const STEM_ORDER = ["vocals", "guitar", "piano", "bass", "drums", "other"];

const state = {
  song: null,          // current song metadata
  semis: 0,
  ext: true,
  flat: false,
  stemsLoaded: false,
  beatIdx: -1,
  chordIdx: -1,
  pollTimer: null,
  stemMode: localStorage.getItem("stemMode") || "6",
  userScrolledAt: 0,
  view: localStorage.getItem("chartView") || "chords",
  noteIdx: -1,
  tabBar: -1,
  setCtx: null,        // {sid, i, semis} while playing a song from a setlist
  ctxKey: "",
};

// ======================================================= audio engine
// One <audio> per track, kept in lock-step with the first one (the master clock).
const engine = {
  tracks: [],
  video: null,
  rate: 1,
  masterVol: 1,
  get master() { return this.tracks[0]?.el; },
  get time() { return this.master ? this.master.currentTime : 0; },
  get playing() { return !!this.master && !this.master.paused; },

  async load(list, startAt = 0, resume = false) {
    this.gen++; this.intent = false; clearTimeout(this._alignTimer);
    metro.cancelCount(); metro.silence(); metro.seeked(); metro.moved = true;
    this.tracks.forEach((t) => { t.el.pause(); t.el.removeAttribute("src"); t.el.load(); });
    this.tracks = list.map(({ name, src }) => {
      const el = new Audio();
      el.preload = "auto";
      el.preservesPitch = true;
      el.src = src;
      el.playbackRate = this.rate;
      return { name, el, vol: 1, mute: false, solo: false };
    });
    this.master.addEventListener("ended", () => { this.pause(); ui.syncPlayButton(); });
    await Promise.all(this.tracks.map((t) => new Promise((res) => {
      if (t.el.readyState >= 1) return res();
      t.el.addEventListener("loadedmetadata", res, { once: true });
      t.el.addEventListener("error", res, { once: true });
    })));
    this.applyGains();
    await this.seek(startAt);
    if (resume) await this.play();
  },

  seekEl(el, t) {
    return new Promise((res) => {
      if (Math.abs(el.currentTime - t) < 0.01) return res();
      if (el === this.master) metro.moved = true;   // clock track really seeked: next start takes the full delay
      el.addEventListener("seeked", res, { once: true });
      el.currentTime = t;
      setTimeout(res, 1500);
    });
  },

  async seek(t) {
    const dur = this.master?.duration || state.song?.duration || 0;
    t = Math.max(0, Math.min(t, dur ? dur - 0.05 : t));
    const els = this.tracks.map((x) => x.el);
    if (this.video) els.push(this.video);
    await Promise.all(els.map((el) => this.seekEl(el, t)));
  },

  waitReady(els) {
    return Promise.all(els.map((el) => (el.readyState >= 3 ? null : new Promise((res) => {
      el.addEventListener("canplay", res, { once: true });
      setTimeout(res, 3000);
    }))));
  },

  // Start every track in the same tick once all are buffered, then verify they line up.
  // Each play/pause/jump bumps `gen`, so an older call still waiting on I/O gives up.
  gen: 0,
  intent: false,          // what the user asked for (playing or not)
  async play(attempt = 0) {
    if (!this.master) return;
    this.intent = true;
    const gen = ++this.gen;
    clearTimeout(this._alignTimer);
    await this.seek(this.time);
    if (gen !== this.gen) return;
    const els = this.tracks.map((t) => t.el);
    await this.waitReady(els);
    if (gen !== this.gen) return;
    const p = this.time;
    els.forEach((el) => { el.playbackRate = this.rate; el.play().catch(() => {}); });
    if (this.video) this.video.play().catch(() => {});
    metro.started(p);
    if (els.length > 1 && attempt < 2) {
      this._alignTimer = setTimeout(async () => {
        if (gen !== this.gen || !this.playing) return;
        const t = this.master.currentTime;
        if (els.slice(1).some((el) => Math.abs(el.currentTime - t) > 0.012)) {
          this.halt();
          await this.play(attempt + 1);
        }
      }, 450);
    }
  },

  halt() {
    clearTimeout(this._alignTimer);
    this.tracks.forEach((t) => t.el.pause());
    if (this.video) this.video.pause();
    metro.halted();
  },

  pause() {
    this.intent = false;
    this.gen++;
    const back = metro.cancelCount();       // paused during a count-in: return to its start point
    this.halt();
    if (back != null) { metro.seeked(); this.seek(back); }
  },

  async jump(t) {
    const want = this.intent;
    this.gen++;
    metro.cancelCount();
    this.halt();
    metro.seeked();
    const gen = this.gen;
    await this.seek(t);
    if (want && gen === this.gen) await this.play();
  },

  setRate(r) {
    this.rate = r;
    this.tracks.forEach((t) => { t.el.playbackRate = r; });
    if (this.video) this.video.playbackRate = r;
    metro.restart();
  },

  // Never exactly 0: Chrome moves a fully silent element onto a fake audio output whose clock runs
  // ~40 ms apart from the real one, which would throw the metronome and track alignment off
  // whenever the first track (vocals) is muted. 1e-5 is -100 dB: inaudible.
  applyGains() {
    const anySolo = this.tracks.some((t) => t.solo);
    this.tracks.forEach((t) => {
      const on = anySolo ? t.solo : !t.mute;
      t.el.volume = on && !this.preroll ? Math.max(1e-5, t.vol * this.masterVol) : 1e-5;
    });
  },

  // nudge followers back into sync if they drift
  sync() {
    if (!this.playing) return;
    const t = this.master.currentTime;
    for (let i = 1; i < this.tracks.length; i++) {
      const el = this.tracks[i].el;
      if (el.seeking) continue;
      if (Math.abs(el.currentTime - t) > 0.1) el.currentTime = t;  // only after a buffering stall
      if (el.paused) el.play().catch(() => {});
    }
    const v = this.video;
    if (v && !v.seeking && Math.abs(v.currentTime - t) > 0.15) v.currentTime = t;
  },
};

// ======================================================= API
const api = {
  async list() { return (await fetch("/api/songs")).json(); },
  async get(id) { const r = await fetch(`/api/songs/${id}`); if (!r.ok) throw new Error("not found"); return r.json(); },
  async add(form) {
    const r = await fetch("/api/songs", { method: "POST", body: form });
    const j = await r.json();
    if (!r.ok) throw new Error(j.detail || "Something went wrong");
    return j;
  },
  async del(id) { await fetch(`/api/songs/${id}`, { method: "DELETE" }); },
};

// ======================================================= library sidebar
let librarySongs = [];
async function refreshLibrary() {
  const songs = await api.list().catch(() => []);
  librarySongs = songs;
  const cur = state.song?.id;
  $("#library").innerHTML = songs.map((s) => {
    const busy = s.status === "queued" || s.status === "processing";
    const sub = s.status === "error" ? `<span class="err">Failed</span>`
      : busy ? `Analyzing ${Math.round((s.progress || 0) * 100)}%`
      : [s.key, s.bpm ? `${Math.round(s.bpm)} BPM` : ""].filter(Boolean).join(" · ");
    const art = s.thumbnail ? `<img src="${esc(s.thumbnail)}" alt="">` : `<span>♪</span>`;
    return `<li class="${s.id === cur ? "on" : ""}" data-id="${s.id}">
      <a href="#/song/${s.id}"><div class="lib-art">${art}</div>
      <div class="lib-text"><div class="lib-name">${esc(s.title)}</div><div class="lib-sub">${sub}</div></div></a>
      <button class="lib-del" data-del="${s.id}" title="Delete">×</button></li>`;
  }).join("") || `<li class="empty">Songs you add show up here.</li>`;
  return songs;
}

$("#library").addEventListener("click", async (e) => {
  const id = e.target.dataset?.del;
  if (!id) return;
  e.preventDefault();
  const inSets = setlists.filter((x) => x.items.some((it) => it.song === id)).length;
  if (!confirm(`Delete this song and its tracks?${inSets ? ` It will also be taken out of ${inSets === 1 ? "1 setlist" : `${inSets} setlists`}.` : ""}`)) return;
  await flushSetlists();                            // so a pending setlist save can't put it back
  await api.del(id);
  if (state.song?.id === id) location.hash = "#/";
  refreshLibrary();
  if (inSets) refreshSetlists();
});

// ======================================================= add-song form
let pickedFile = null;
const seg = $("#stemSeg");
seg.querySelectorAll("button").forEach((b) => b.classList.toggle("on", b.dataset.v === state.stemMode));
seg.addEventListener("click", (e) => {
  const b = e.target.closest("button");
  if (!b) return;
  state.stemMode = b.dataset.v;
  localStorage.setItem("stemMode", state.stemMode);
  seg.querySelectorAll("button").forEach((x) => x.classList.toggle("on", x === b));
});

function setFile(f) {
  pickedFile = f;
  $("#dropText").innerHTML = f ? `<b>${esc(f.name)}</b> · ${(f.size / 1e6).toFixed(1)} MB — click “Get chords”` : `<b>Choose a file</b> or drag it here — MP4, MOV, MP3, WAV, M4A…`;
  $("#drop").classList.toggle("has", !!f);
  if (f) $("#urlInput").value = "";
}
$("#fileInput").addEventListener("change", (e) => setFile(e.target.files[0]));
const drop = $("#drop");
["dragenter", "dragover"].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add("over"); }));
["dragleave", "drop"].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.remove("over"); }));
drop.addEventListener("drop", (e) => { if (e.dataTransfer.files[0]) setFile(e.dataTransfer.files[0]); });
$("#urlInput").addEventListener("input", () => { if ($("#urlInput").value) setFile(null); });

$("#addForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const url = $("#urlInput").value.trim();
  $("#formError").textContent = "";
  if (!url && !pickedFile) { $("#formError").textContent = "Paste a YouTube link or choose a file first."; return; }
  const fd = new FormData();
  fd.append("url", url);
  fd.append("stems", state.stemMode);
  if (!url && pickedFile) fd.append("file", pickedFile);
  const btn = $("#goBtn");
  btn.disabled = true; btn.textContent = pickedFile && !url ? "Uploading…" : "Starting…";
  try {
    const { id } = await api.add(fd);
    $("#urlInput").value = ""; setFile(null);
    location.hash = `#/song/${id}`;
  } catch (err) {
    $("#formError").textContent = err.message;
  } finally {
    btn.disabled = false; btn.textContent = "Get chords";
  }
});

// ======================================================= routing
function show(view) {
  ["home", "processing", "player", "setlist"].forEach((v) => $("#" + v).classList.toggle("hidden", v !== view));
  $("#transport").classList.toggle("hidden", view !== "player");
  document.body.classList.toggle("has-transport", view === "player");
}

async function route() {
  clearTimeout(state.pollTimer);
  const set = location.hash.match(/^#\/setlist\/(\w+)(?:\/(\d+))?/);   // #/setlist/<id>[/<song number>]
  const m = location.hash.match(/^#\/song\/(\w+)/);
  if (set && set[2] != null) return openSetSong(set[1], +set[2]);
  if (m) return openSong(m[1]);
  engine.pause();
  state.song = null;
  state.setCtx = null;
  state.ctxKey = "";
  if (set) return showSetlist(set[1]);
  show("home");
  refreshLibrary();
  renderSetNav();
}
window.addEventListener("hashchange", route);

async function openSong(id, ctx = null) {
  let song;
  try { song = await api.get(id); } catch { location.hash = "#/"; return; }
  const switching = state.song?.id !== id;
  const ctxKey = ctx ? `${ctx.sid}/${ctx.i}` : "";
  const ctxChanged = ctxKey !== state.ctxKey;
  state.song = song;
  state.setCtx = ctx;
  state.ctxKey = ctxKey;
  if (switching) {
    engine.pause();
    state.stemsLoaded = false;
  }
  if (switching || ctxChanged) state.semis = ctx ? ctx.semis : 0;   // a setlist plays each song in its own key
  refreshLibrary();
  renderSetNav();
  renderSetBar();
  if (song.status === "ready") {
    if (switching || $("#player").classList.contains("hidden")) await renderPlayer();
    else if (ctxChanged) renderChords();
    show("player");
  } else {
    renderProcessing();
    show("processing");
  }
  poll();
}

async function poll() {
  clearTimeout(state.pollTimer);
  const s = state.song;
  if (!s) return;
  const stemsBusy = ["waiting", "queued", "processing"].includes(s.stems_status)
    || ["queued", "processing"].includes(s.bass_status);
  if (s.status === "ready" && !stemsBusy && (state.stemsLoaded || s.stems_status !== "ready")) return;
  if (s.status === "error") return;
  state.pollTimer = setTimeout(async () => {
    const id = s.id;
    let fresh;
    try { fresh = await api.get(id); } catch { return; }
    if (state.song?.id !== id) return;
    const wasReady = state.song.status === "ready";
    state.song = fresh;
    if (fresh.status === "ready" && !wasReady) { await renderPlayer(); show("player"); refreshLibrary(); }
    else if (fresh.status !== "ready") { renderProcessing(); if (fresh.status === "error") refreshLibrary(); }
    else {
      renderMixer();
      if (fresh.stems_status === "ready" && !state.stemsLoaded) { await loadStems(); renderChords(); }
      if (fresh.bass_status === "ready" && !tabBarEls.length) { buildBassTab(); setView(state.view); }
      else if (fresh.bass_status !== "ready") buildBassTab();
    }
    poll();
  }, 1200);
}

// ======================================================= processing view
function renderProcessing() {
  const s = state.song;
  $("#procTitle").textContent = s.title;
  $("#procArt").innerHTML = s.thumbnail ? `<img src="${esc(s.thumbnail)}" alt="">` : `<div class="art-fallback">♪</div>`;
  const pct = Math.round((s.progress || 0) * 100);
  $("#procBar").style.width = pct + "%";
  $("#procPct").textContent = pct + "%";
  $("#procStage").textContent = s.status === "error" ? "" : (s.progress_stage || "Starting");
  $("#procError").textContent = s.status === "error" ? s.error || "Something went wrong" : "";
  $("#processing").classList.toggle("failed", s.status === "error");
}

// ======================================================= player
let bars = [];       // [{beats:[{t,n,chord}]}]
let beatEls = [];

function chordAt(t) {
  const ch = state.song.chords;
  let lo = 0, hi = ch.length - 1, ans = -1;
  while (lo <= hi) { const mid = (lo + hi) >> 1; if (ch[mid].start <= t) { ans = mid; lo = mid + 1; } else hi = mid - 1; }
  return ans;
}
const label = (c) => (c ? (state.ext ? c.ext || c.label : c.label) : "N");
const display = (c) => Chords.name(label(c), state.semis, state.flat);

// The chord a beat gets in the chart: the one covering most of that beat. Changes are detected
// about 0.1 s after the beat they belong to, so the window is shifted by that much.
const CHORD_LAG = 0.1;
function beatChord(bi, j) {
  const bar = bars[bi], b = bar.beats[j], ch = state.song.chords;
  const next = bar.beats[j + 1]?.t ?? bars[bi + 1]?.beats[0].t ?? bar.end ?? b.t + 0.5;
  const t0 = b.t + CHORD_LAG, t1 = next + CHORD_LAG, acc = new Map();
  for (let i = Math.max(0, chordAt(t0)); i < ch.length && ch[i].start < t1; i++) {
    const ov = Math.min(t1, ch[i].end) - Math.max(t0, ch[i].start);
    if (ov <= 0) continue;
    const k = label(ch[i]), e = acc.get(k);         // "C" and "Cmaj7" count together in Simple mode
    if (e) e.ov += ov; else acc.set(k, { ov, c: ch[i] });
  }
  let best = null;
  acc.forEach((e) => { if (!best || e.ov > best.ov) best = e; });
  return best ? best.c : null;
}

async function renderPlayer() {
  const s = state.song;
  $("#songTitle").textContent = s.title;
  $("#songArtist").textContent = s.artist || (s.source === "upload" ? "Uploaded file" : "");
  $("#chipBpm").textContent = s.bpm ? `${Math.round(s.bpm)} BPM` : "";
  $("#chipSig").textContent = `${s.beats_per_bar || 4}/4`.replace("3/4", "3/4");
  $("#tDur").textContent = fmt(s.duration);
  state.beatIdx = -1; state.chordIdx = -1;

  // media
  const media = $("#media");
  if (s.has_video) {
    media.innerHTML = `<video id="vid" muted playsinline preload="auto" src="/media/${s.id}/video.mp4"></video>`;
    engine.video = $("#vid");
    engine.video.playbackRate = engine.rate;
    engine.video.addEventListener("click", togglePlay);
  } else {
    engine.video = null;
    media.innerHTML = s.thumbnail ? `<img src="${esc(s.thumbnail)}" alt="">` : `<div class="art-fallback big">♪</div>`;
  }
  buildBars();
  renderChords();
  setView(state.view);
  renderMixer();
  ui.syncMetro();

  // load audio: stems if ready, else the full mix
  if (s.stems_status === "ready" && s.stems?.length) await loadStems();
  else { state.stemsLoaded = false; await engine.load([{ name: "mix", src: `/media/${s.id}/mix.m4a` }]); renderMixer(); }
  ui.syncPlayButton();
}

async function loadStems() {
  const s = state.song;
  const t = nowTime(), resume = engine.intent;
  const names = STEM_ORDER.filter((n) => s.stems.includes(n));
  const old = Object.fromEntries(engine.tracks.map((x) => [x.name, x]));
  await engine.load(names.map((n) => ({ name: n, src: `/media/${s.id}/stems/${n}.m4a` })), t, false);
  engine.tracks.forEach((x) => { if (old[x.name]) Object.assign(x, { vol: old[x.name].vol, mute: old[x.name].mute, solo: old[x.name].solo }); });
  engine.applyGains();
  state.stemsLoaded = true;
  renderMixer();
  if (resume) await engine.play();
}

// Group a song's beats into bars (a new bar at every downbeat), with start and end times.
function makeBars(s) {
  const out = [];
  let cur = null;
  (s.beats || []).forEach((b, i) => {
    if (!cur || b.n === 1) { cur = { beats: [] }; out.push(cur); }
    cur.beats.push({ ...b, i });
  });
  const beatLen = s.bpm ? 60 / s.bpm : 0.5;
  out.forEach((bar, bi) => {
    bar.start = bar.beats[0].t;
    bar.end = out[bi + 1] ? out[bi + 1].beats[0].t : bar.start + bar.beats.length * beatLen;
  });
  return out;
}

function buildBars() {
  const s = state.song;
  bars = makeBars(s);
  const grid = $("#grid");
  grid.innerHTML = bars.map((bar, bi) => `<div class="bar-cell${bar.beats[0].n !== 1 ? " pickup" : ""}" data-bar="${bi}">
      <span class="bar-no">${bi + 1}</span>
      ${bar.beats.map((b) => `<div class="beat" data-i="${b.i}"><span class="bc"></span></div>`).join("")}
    </div>`).join("");
  beatEls = [...grid.querySelectorAll(".beat")];
  buildBassTab();
}

// ======================================================= bass tab
let bassNoteEls = [];
let tabBarEls = [];
// ---- tunings and hand positions (fret layout is computed here, so switching is instant)
const TUNINGS = {
  std:   { label: "Standard · E A D G",          strings: [28, 33, 38, 43], names: ["E", "A", "D", "G"], a: 1 },
  eb:    { label: "Half step down · E♭ A♭ D♭ G♭", strings: [27, 32, 37, 42], names: ["E♭", "A♭", "D♭", "G♭"], a: 1 },
  dropd: { label: "Drop D · D A D G",            strings: [26, 33, 38, 43], names: ["D", "A", "D", "G"], a: 1 },
  five:  { label: "5-string · B E A D G",        strings: [23, 28, 33, 38, 43], names: ["B", "E", "A", "D", "G"], a: 2 },
};
const MAX_FRET = 22;
const bassPrefs = {
  tuning: localStorage.getItem("bassTuning") || "std",
  pos: localStorage.getItem("bassPos") || "rootA",   // rootA | rootLow | open
};

// Pick a string + fret for every note: stay near the chosen hand position and avoid big shifts.
function layoutBass(notes, tuningKey, pos, keyRoot) {
  const T = TUNINGS[tuningKey] || TUNINGS.std;
  const S = T.strings, top = S[S.length - 1] + MAX_FRET;
  let anchor = 0;
  if (pos !== "open" && keyRoot != null) anchor = (((keyRoot - S[pos === "rootA" ? T.a : 0]) % 12) + 12) % 12;
  const lo = anchor ? anchor - 1 : 0, hi = anchor ? anchor + 3 : 4;
  const own = (f) => {
    if (f === 0) return anchor > 2 ? 0.9 : 0;
    const d = f < lo ? lo - f : f > hi ? f - hi : 0;
    return d ? 0.6 + 0.35 * d : 0;
  };
  const move = (a, b, gap) => {
    if (gap > 1.5) return 0;
    const shift = a.f && b.f ? Math.max(0, Math.abs(b.f - a.f) - 3) : 0;
    return 0.5 * shift + 0.1 * Math.abs(b.s - a.s);
  };
  const cands = notes.map((n) => {
    let m = n.midi;
    while (m < S[0]) m += 12;
    while (m > top) m -= 12;
    const c = [];
    S.forEach((o, s) => { if (m - o >= 0 && m - o <= MAX_FRET) c.push({ s, f: m - o, m }); });
    return c;
  });
  if (!cands.length) return [];
  let cost = cands[0].map((c) => own(c.f));
  const back = [];
  for (let k = 1; k < cands.length; k++) {
    const gap = notes[k].t - (notes[k - 1].t + notes[k - 1].d);
    const nc = [], ptr = [];
    cands[k].forEach((c) => {
      let best = 0, bv = Infinity;
      cands[k - 1].forEach((p, j) => { const v = cost[j] + move(p, c, gap); if (v < bv) { bv = v; best = j; } });
      nc.push(bv + own(c.f)); ptr.push(best);
    });
    cost = nc; back.push(ptr);
  }
  let j = cost.indexOf(Math.min(...cost));
  const out = new Array(cands.length);
  for (let k = cands.length - 1; k >= 0; k--) { out[k] = cands[k][j]; if (k) j = back[k - 1][j]; }
  return out;
}

function positionLabel(tuningKey, pos, keyRoot, flat) {
  const T = TUNINGS[tuningKey] || TUNINGS.std;
  if (pos === "open" || keyRoot == null) return "";
  const si = pos === "rootA" ? T.a : 0;
  const f = (((keyRoot - T.strings[si]) % 12) + 12) % 12;
  const root = Chords.name(["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"][keyRoot], 0, flat);
  return `${root} on the ${T.names[si]} string, fret ${f}`;
}

function buildBassTab() {
  const s = state.song;
  const box = $("#bassTab");
  bassNoteEls = []; tabBarEls = []; state.noteIdx = -1; state.tabBar = -1;
  const st = s.bass_status;
  if (st !== "ready" || !s.bass_tab) {
    const msg = !s.stems?.includes("bass") && !["waiting", "queued", "processing"].includes(s.stems_status)
      ? "Bass tab needs track separation. Add the song again with 6 or 4 tracks."
      : st === "error" ? `Couldn’t transcribe the bass: ${esc(s.bass_error || "")}`
      : ["queued", "processing"].includes(st) && s.stems_status === "ready"
        ? `Transcribing the bass line… ${Math.round((s.bass_progress || 0) * 100)}%`
        : "Transcribing the bass line… it appears here once the tracks are separated.";
    box.innerHTML = `<div class="tab-empty">${msg}</div>`;
    return;
  }
  const notes = s.bass_tab;
  const T = TUNINGS[bassPrefs.tuning] || TUNINGS.std;
  const nStr = T.strings.length;
  const key0 = Chords.key(s.key, 0);
  const lay = layoutBass(notes, bassPrefs.tuning, bassPrefs.pos, key0 ? key0.root : null);
  $("#bassHint").textContent = positionLabel(bassPrefs.tuning, bassPrefs.pos, key0 ? key0.root : null, key0?.flat);
  let k = 0;
  const html = bars.map((bar, bi) => {
    const len = bar.end - bar.start || 1;
    const pct = (t) => Math.min(100, Math.max(0, ((t - bar.start) / len) * 100));
    while (k < notes.length && notes[k].t < bar.start - 0.05) k++;
    let nts = "";
    while (k < notes.length && notes[k].t < bar.end - 0.05) {
      const n = notes[k], p = lay[k];
      if (p) {
        const row = nStr - 1 - p.s;
        const x = pct(n.t), w = Math.max(0.8, pct(n.t + n.d) - x);
        nts += `<i class="sus" style="left:${x}%;width:${w}%;top:${row * 20 + 10}px"></i>`
             + `<b class="nt" data-n="${k}" style="left:${x}%;top:${row * 20 + 10}px">${p.f}</b>`;
      }
      k++;
    }
    const lines = T.strings.map((_, r) => `<div class="str" style="top:${r * 20 + 10}px"></div>`).join("");
    const labels = bi % 2 === 0
      ? `<div class="str-names">${T.names.map((nm, i) => `<span style="top:${(nStr - 1 - i) * 20 + 10}px">${nm}</span>`).join("")}</div>` : "";
    return `<div class="tbar" data-bar="${bi}"><span class="bar-no">${bi + 1}</span>
      <div class="tchords" data-bar="${bi}"></div>
      <div class="staff" style="height:${nStr * 20}px">${labels}${lines}${nts}<div class="ph"></div></div></div>`;
  }).join("");
  box.innerHTML = html;
  tabBarEls = [...box.querySelectorAll(".tbar")];
  box.querySelectorAll(".nt").forEach((el) => { bassNoteEls[+el.dataset.n] = el; });
  renderTabChords();
}

function renderTabChords() {
  if (!tabBarEls.length) return;
  bars.forEach((bar, bi) => {
    const el = tabBarEls[bi]?.querySelector(".tchords");
    if (!el) return;
    const len = bar.end - bar.start || 1;
    let prev = bi > 0 ? null : undefined, out = "";
    bar.beats.forEach((b, j) => {
      const c = beatChord(bi, j);
      const name = c ? display(c) : "";
      if (j === 0 || name !== prev) out += `<span style="left:${((b.t - bar.start) / len) * 100}%">${esc(name === "N.C." ? "" : name)}</span>`;
      prev = name;
    });
    el.innerHTML = out;
  });
}

function setView(v) {
  state.view = v;
  localStorage.setItem("chartView", v);
  $("#viewSeg").querySelectorAll("button").forEach((x) => x.classList.toggle("on", x.dataset.v === v));
  $("#grid").classList.toggle("hidden", v !== "chords");
  $("#bassTab").classList.toggle("hidden", v !== "bass");
  $("#tabTools").classList.toggle("hidden", v !== "bass");
  $("#viewHint").textContent = v === "bass"
    ? (state.semis ? "Tab is in the original key" : "Click a note to jump there")
    : "Click any beat to jump there";
  state.tabBar = -1; state.noteIdx = -1;
  frame(true);
}
$("#viewSeg").addEventListener("click", (e) => { const b = e.target.closest("button"); if (b) setView(b.dataset.v); });
$("#tuningSel").value = bassPrefs.tuning;
$("#posSel").value = bassPrefs.pos;
$("#tuningSel").addEventListener("change", (e) => { bassPrefs.tuning = e.target.value; localStorage.setItem("bassTuning", e.target.value); buildBassTab(); frame(true); });
$("#posSel").addEventListener("change", (e) => { bassPrefs.pos = e.target.value; localStorage.setItem("bassPos", e.target.value); buildBassTab(); frame(true); });
$("#bassTab").addEventListener("click", (e) => {
  const n = e.target.closest(".nt");
  if (n) return jump(state.song.bass_tab[+n.dataset.n].t);
  const bar = e.target.closest(".tbar");
  if (!bar) return;
  const b = bars[+bar.dataset.bar];
  const staff = bar.querySelector(".staff").getBoundingClientRect();
  const frac = Math.min(1, Math.max(0, (e.clientX - staff.left) / staff.width));
  jump(b.start + frac * (b.end - b.start));
});
["wheel", "touchmove"].forEach((ev) => $("#bassTab").addEventListener(ev, () => { state.userScrolledAt = Date.now(); }, { passive: true }));

function renderChords() {
  const s = state.song;
  const k = Chords.key(s.key, state.semis);
  state.flat = k ? k.flat : false;
  $("#chipKey").textContent = k ? `Key: ${k.name}` : "";
  $("#tVal").textContent = state.semis > 0 ? `+${state.semis}` : state.semis;

  // beat grid labels: show the chord when it changes (and at the start of each line)
  let prev = null;
  const perRow = 4;
  bars.forEach((bar, bi) => bar.beats.forEach((b, j) => {
    const c = beatChord(bi, j);
    const name = c ? display(c) : "";
    const el = beatEls[b.i];
    const changed = name !== prev;
    const lineStart = bi % perRow === 0 && j === 0;
    el.querySelector(".bc").textContent = changed || lineStart ? (name === "N.C." ? "–" : name) : "";
    el.classList.toggle("change", changed);
    el.classList.toggle("repeat", !changed && lineStart);
    el.classList.toggle("long", name.length > 3);
    prev = name;
  }));

  // horizontal timeline
  const pps = 70;
  $("#lane").style.width = (s.duration || 0) * pps + "px";
  $("#lane").innerHTML = s.chords.map((c, i) => {
    const w = (c.end - c.start) * pps;
    return `<div class="blk" data-i="${i}" style="left:${c.start * pps}px;width:${Math.max(2, w - 3)}px;--c:${Chords.color(label(c))}">${w > 26 ? esc(display(c)) : ""}</div>`;
  }).join("");

  // chord marks on the seek bar
  const dur = s.duration || 1;
  $("#seekChords").innerHTML = s.chords.map((c) => `<i style="left:${(c.start / dur) * 100}%;width:${((c.end - c.start) / dur) * 100}%;background:${Chords.color(label(c))}"></i>`).join("");
  renderTabChords();
  if (state.view === "bass") setView("bass");
  state.chordIdx = -1; state.beatIdx = -1;
  frame(true);
}

// ======================================================= mixer
function renderMixer() {
  const s = state.song;
  const box = $("#mixer");
  if (!s) return;
  const st = s.stems_status;
  let status = "";
  if (["waiting", "queued", "processing"].includes(st)) {
    const pct = Math.round((s.stems_progress || 0) * 100);
    status = `<div class="stem-status"><div class="ss-row"><span>${st === "processing" ? "Separating instruments…" : "Waiting to separate instruments…"}</span><span>${st === "processing" ? pct + "%" : ""}</span></div>
      <div class="bar"><div style="width:${pct}%"></div></div><p class="hint">You can play along now. Tracks appear here when ready.</p></div>`;
  } else if (st === "error") {
    status = `<p class="error">Couldn’t separate tracks: ${esc(s.stems_error || "")}</p>`;
  } else if (st === "none") {
    status = `<p class="hint">This song was added without track separation.</p>`;
  }
  const presets = state.stemsLoaded ? `<div class="presets">
      <button data-p="all">All</button>
      <button data-p="novocals">No vocals</button>
      <button data-p="vocals">Vocals only</button>
      ${engine.tracks.some((t) => t.name === "guitar") ? `<button data-p="noguitar">No guitar</button>` : ""}
      <button data-p="nodrums">No drums</button>
      ${engine.tracks.some((t) => t.name === "bass") ? `<button data-p="nobass">No bass</button><button data-p="bass">Bass only</button>` : ""}
    </div>` : "";
  const anySolo = engine.tracks.some((t) => t.solo);
  const chans = engine.tracks.map((t, i) => {
    const info = STEM_INFO[t.name] || { label: t.name, color: "#999" };
    const silent = anySolo ? !t.solo : t.mute;
    return `<div class="chan${silent ? " silent" : ""}" style="--c:${info.color}">
      <span class="dot"></span><span class="chan-name">${info.label}</span>
      <button class="ms m${t.mute ? " on" : ""}" data-m="${i}" title="Mute">M</button>
      <button class="ms s${t.solo ? " on" : ""}" data-s="${i}" title="Solo">S</button>
      <input type="range" min="0" max="1" step="0.01" value="${t.vol}" data-v="${i}" aria-label="${info.label} volume">
    </div>`;
  }).join("");
  box.innerHTML = `<div class="card-head"><h3>Tracks</h3><span class="hint">M = mute · S = solo</span></div>${status}${presets}<div class="chans">${chans}</div>`;
}

$("#mixer").addEventListener("click", (e) => {
  const t = e.target;
  if (t.dataset.m) { const tr = engine.tracks[+t.dataset.m]; tr.mute = !tr.mute; }
  else if (t.dataset.s) { const tr = engine.tracks[+t.dataset.s]; tr.solo = !tr.solo; }
  else if (t.dataset.p) {
    const p = t.dataset.p;
    engine.tracks.forEach((tr) => {
      tr.solo = false;
      tr.mute = (p === "novocals" && tr.name === "vocals") || (p === "vocals" && tr.name !== "vocals")
        || (p === "noguitar" && tr.name === "guitar") || (p === "nodrums" && tr.name === "drums")
        || (p === "nobass" && tr.name === "bass") || (p === "bass" && tr.name !== "bass");
    });
  } else return;
  engine.applyGains();
  renderMixer();
});
$("#mixer").addEventListener("input", (e) => {
  if (e.target.dataset.v === undefined) return;
  engine.tracks[+e.target.dataset.v].vol = +e.target.value;
  engine.applyGains();
});

// ======================================================= frame loop
function frame(force = false) {
  const s = state.song;
  if (!s || s.status !== "ready" || $("#player").classList.contains("hidden")) return;
  const t = nowTime();

  // chord
  const ci = chordAt(t);
  if (ci !== state.chordIdx || force) {
    state.chordIdx = ci;
    const c = s.chords[ci];
    $("#nowChord").textContent = c ? display(c) : "–";
    $("#diagram").innerHTML = Chords.diagram(label(c), state.semis);
    const next = s.chords.slice(ci + 1).filter((x) => x.label !== "N").slice(0, 3);
    $("#nextChords").innerHTML = next.map((x, k) => `<span class="nx" style="opacity:${1 - k * 0.25}">${esc(display(x))}</span>`).join("") || "<span class='nx'>–</span>";
    document.querySelectorAll("#lane .blk.on").forEach((el) => el.classList.remove("on"));
    document.querySelector(`#lane .blk[data-i="${ci}"]`)?.classList.add("on");
  }

  // beat
  const beats = s.beats || [];
  let bi = -1, lo = 0, hi = beats.length - 1;
  while (lo <= hi) { const mid = (lo + hi) >> 1; if (beats[mid].t <= t + 0.03) { bi = mid; lo = mid + 1; } else hi = mid - 1; }
  if (bi !== state.beatIdx || force) {
    beatEls[state.beatIdx]?.classList.remove("on");
    beatEls[state.beatIdx]?.parentElement.classList.remove("on");
    state.beatIdx = bi;
    const el = beatEls[bi];
    if (el) {
      el.classList.add("on");
      el.parentElement.classList.add("on");
      const grid = $("#grid");
      if (Date.now() - state.userScrolledAt > 4000) {
        const target = el.parentElement.offsetTop - grid.clientHeight / 3;
        if (Math.abs(grid.scrollTop - target) > 40) grid.scrollTo({ top: target, behavior: "smooth" });
      }
    }
  }

  // bass tab: highlight sounding note, move playhead through the current bar
  if (state.view === "bass" && tabBarEls.length) {
    let bar = -1, lo2 = 0, hi2 = bars.length - 1;
    while (lo2 <= hi2) { const mid = (lo2 + hi2) >> 1; if (bars[mid].start <= t + 0.03) { bar = mid; lo2 = mid + 1; } else hi2 = mid - 1; }
    if (bar !== state.tabBar || force) {
      tabBarEls[state.tabBar]?.classList.remove("on");
      state.tabBar = bar;
      const el = tabBarEls[bar];
      if (el) {
        el.classList.add("on");
        const box = $("#bassTab");
        if (Date.now() - state.userScrolledAt > 4000) {
          const target = el.offsetTop - box.clientHeight / 3;
          if (Math.abs(box.scrollTop - target) > 40) box.scrollTo({ top: target, behavior: "smooth" });
        }
      }
    }
    const b = bars[bar];
    if (b) tabBarEls[bar].querySelector(".ph").style.left = Math.min(100, ((t - b.start) / (b.end - b.start)) * 100) + "%";
    const notes = s.bass_tab || [];
    let ni = -1, lo3 = 0, hi3 = notes.length - 1;
    while (lo3 <= hi3) { const mid = (lo3 + hi3) >> 1; if (notes[mid].t <= t + 0.02) { ni = mid; lo3 = mid + 1; } else hi3 = mid - 1; }
    if (ni >= 0 && t > notes[ni].t + Math.max(notes[ni].d, 0.12)) ni = -1;
    if (ni !== state.noteIdx) {
      bassNoteEls[state.noteIdx]?.classList.remove("on");
      bassNoteEls[ni]?.classList.add("on");
      state.noteIdx = ni;
    }
  }

  // timeline + seek bar
  const wrap = $("#laneWrap");
  $("#lane").style.transform = `translateX(${wrap.clientWidth * 0.3 - t * 70}px)`;
  if (!seeking) {
    const pct = (t / (s.duration || 1)) * 100;
    $("#seekFill").style.width = pct + "%";
    $("#seekKnob").style.left = pct + "%";
    $("#tCur").textContent = fmt(t);
  }
}

function loop() {
  metro.tick();
  engine.sync();
  frame();
  requestAnimationFrame(loop);
}
requestAnimationFrame(loop);

// ======================================================= export
// Every format matches what's on screen: the current transpose and Simple / With 7ths choice.

// YouTube titles often carry hashtags, emoji and "(Official Video)": leave those off the sheet
function cleanTitle(t) {
  const raw = String(t || "").trim();
  const c = raw
    .replace(/[(\[][^)\]]*\b(official|lyrics?|video|audio|visuali[sz]er|hd|4k|mv)\b[^)\]]*[)\]]/gi, " ")
    .replace(/#[\p{L}\p{N}_]+/gu, " ")
    .replace(/[\p{Extended_Pictographic}\u200d\ufe0f\u20e3]/gu, " ")
    .replace(/[•·●▪■◆◇★☆♪♫]+/g, " ")
    .replace(/\s*\|+\s*/g, " - ")
    .replace(/\s+/g, " ")
    .replace(/^[\s\-–—:,.]+|[\s\-–—:,]+$/g, "");
  return c || raw || "Song";
}

function exportData() {
  const s = state.song, k = Chords.key(s.key, state.semis);
  const per = Math.max(s.beats_per_bar || 4, ...bars.map((b) => b.beats.length));
  let prev = null;
  const rows = bars.map((bar, bi) => {
    const cells = bar.beats.map((b, j) => {
      const c = beatChord(bi, j);
      const name = c ? display(c) : "N.C.";
      const change = name !== prev;
      const show = change || (bi % 4 === 0 && j === 0);          // a change, or restated at a line start
      prev = name;
      return { name, show, change, label: c ? label(c) : "N", t: b.t, n: b.n };
    });
    // a pickup bar (starting mid-bar) is shifted so its beats line up with the full bars
    const lead = bar.beats[0].n > 1 ? Math.min(per - cells.length, bar.beats[0].n - 1) : 0;
    return { no: bi + 1, lead: Math.max(0, lead), cells };
  });
  const lines = [];
  for (let i = 0; i < rows.length; i += 4) lines.push(rows.slice(i, i + 4));
  const meta = [
    k && `Key: ${k.name}`,
    s.bpm && `${Math.round(s.bpm)} BPM`,
    `${s.beats_per_bar || 4}/4`,
    state.semis && `Transposed ${state.semis > 0 ? "+" : ""}${state.semis} from the recording`,
  ].filter(Boolean);
  return { s, k, per, rows, lines, meta, title: cleanTitle(s.title) };
}

function exportText() {
  const { s, lines, meta, title } = exportData();
  const strs = lines.map((ln) => ln.map((r) => r.cells.map((c) => (c.show ? c.name : ".")).join(" ")));
  const colW = [0, 1, 2, 3].map((k) => Math.max(0, ...strs.map((ln) => (ln[k] || "").length)));
  return [
    title, s.artist, meta.join(" · "), "",
    ...strs.map((ln, i) => String(lines[i][0].no).padStart(3) + " " + ln.map((x, k) => `| ${x.padEnd(colW[k])} `).join("") + "|"),
    "", '"." = keep playing the same chord. Chords were detected automatically, so check them by ear.',
  ].filter((x) => x != null).join("\n") + "\n";
}

function exportChordPro() {
  const { s, k, lines, title } = exportData();
  const head = [
    `{title: ${title}}`,
    s.artist && `{artist: ${s.artist}}`,
    k && `{key: ${k.name.replace(" major", "").replace(" minor", "m")}}`,
    s.bpm && `{tempo: ${Math.round(s.bpm)}}`,
    `{time: ${s.beats_per_bar || 4}/4}`,
    state.semis && `{comment: Transposed ${state.semis > 0 ? "+" : ""}${state.semis} from the recording}`,
    "{comment: Chords detected automatically by Chord Finder}",
  ].filter(Boolean);
  const bar = (r) => "| " + r.cells.map((c) => (c.show ? `[${c.name}]` : ".")).join(" ") + " ";
  return [...head, "", ...lines.map((ln) => ln.map(bar).join("") + "|")].join("\n") + "\n";
}

function exportCSV() {
  const { s, rows } = exportData(), segs = [];
  rows.forEach((r) => r.cells.forEach((c) => {
    if (!c.change && segs.length) return;
    if (segs.length) segs[segs.length - 1].end = c.t;
    segs.push({ bar: r.no, beat: c.n, start: c.t, end: null, name: c.name });
  }));
  if (segs.length) segs[segs.length - 1].end = Math.max(bars[bars.length - 1].end, s.duration || 0);
  const clock = (t) => `${Math.floor(t / 60)}:${(t % 60).toFixed(1).padStart(4, "0")}`;
  const cell = (v) => (/[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
  const out = [["bar", "beat", "start_seconds", "end_seconds", "start", "chord"]];
  segs.forEach((g) => out.push([g.bar, g.beat, g.start.toFixed(3), g.end.toFixed(3), clock(g.start), g.name]));
  return out.map((r) => r.map(cell).join(",")).join("\r\n") + "\r\n";
}

// Styles shared by every printed page: a song's chord chart and a setlist's lineup.
const PRINT_CSS = `
  @page { margin: 14mm; }
  :root { --accent: #222; }
  * { box-sizing: border-box; }
  body { margin: 0; color: #111; font: 13px/1.35 -apple-system, "Helvetica Neue", Arial, sans-serif; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  header { border-bottom: 2.5px solid #ff6a2b; padding-bottom: 9px; margin-bottom: 14px; }
  h1 { font-size: 22px; line-height: 1.2; margin: 0 0 3px; }
  .artist { color: #444; margin-bottom: 6px; }
  .meta { display: flex; flex-wrap: wrap; gap: 6px; }
  .meta span { border: 1px solid #ccc; border-radius: 99px; padding: 1px 9px; font-size: 11.5px; color: #333; }
  .diagrams { display: flex; flex-wrap: wrap; gap: 4px 12px; margin: 0 0 16px; }
  .dg { margin: 0; width: 62px; text-align: center; break-inside: avoid; }
  .dg figcaption { font-weight: 700; font-size: 12.5px; }
  .dg svg { width: 62px; height: auto; display: block; color: #111; }
  .row { display: grid; grid-template-columns: 24px repeat(4, minmax(0, 1fr)); align-items: stretch; margin-bottom: 7px; break-inside: avoid; }
  .no { font-size: 9px; color: #999; padding-top: 3px; }
  .bar { display: grid; align-items: center; height: 34px; padding: 0 6px; border-left: 1.5px solid #222; }
  .row .bar:last-of-type { border-right: 1.5px solid #222; }
  .c { font-weight: 700; font-size: 15px; white-space: nowrap; }
  .c.long { font-size: 12.5px; }
  .dot { color: #b5b5b5; font-size: 15px; }
  footer { margin-top: 18px; color: #888; font-size: 10px; }
  .song-page { break-before: page; }
`;

function printableDoc(title, body, css = "") {
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${esc(title)}</title><style>${PRINT_CSS}${css}</style></head><body>${body}</body></html>`;
}

// One song's chart, for whatever song state holds (the open song, or one a setlist is printing).
function chartBody(withFooter = true) {
  const { s, per, lines, meta, title } = exportData();
  const used = new Map();
  lines.flat().forEach((r) => r.cells.forEach((c) => { if (c.name !== "N.C." && !used.has(c.name)) used.set(c.name, c.label); }));
  const diagrams = [...used].map(([name, lab]) => `<figure class="dg"><figcaption>${esc(name)}</figcaption>${Chords.diagram(lab, state.semis)}</figure>`).join("");
  const bar = (r) => `<div class="bar" style="grid-template-columns:repeat(${per},minmax(0,1fr))">${"<span></span>".repeat(r.lead)}${
    r.cells.map((c) => (c.show ? `<span class="c${c.name.length > 4 ? " long" : ""}">${esc(c.name)}</span>` : `<span class="dot">·</span>`)).join("")}</div>`;
  const rows = lines.map((ln) => `<div class="row"><span class="no">${ln[0].no}</span>${ln.map(bar).join("")}${"<i></i>".repeat(4 - ln.length)}</div>`).join("");
  return `
  <header><h1>${esc(title)}</h1>${s.artist ? `<div class="artist">${esc(s.artist)}</div>` : ""}<div class="meta">${meta.map((m) => `<span>${esc(m)}</span>`).join("")}</div></header>
  ${diagrams ? `<section class="diagrams">${diagrams}</section>` : ""}
  <main>${rows}</main>
  ${withFooter ? "<footer>· = keep playing the same chord. Chords were detected automatically by Chord Finder, so check them by ear.</footer>" : ""}
`;
}

function chartHTML() {
  return printableDoc(exportName("pdf").replace(/\.pdf$/, ""), chartBody());
}

function exportName(ext) {
  const s = state.song, k = Chords.key(s.key, state.semis);
  const base = cleanTitle(s.title).replace(/[\\/:*?"<>|#%]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 80) || "Song";
  const where = state.semis ? ` (${k ? k.name : (state.semis > 0 ? "+" : "") + state.semis})` : "";
  return `${base} - chords${where}.${ext}`;
}

function saveFile(name, text, type) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = Object.assign(document.createElement("a"), { href: url, download: name });
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 20000);
}

// Pages are printed from a hidden frame; the print dialog offers "Save as PDF".
function printDoc(html, title) {
  $("#printFrame")?.remove();
  const f = Object.assign(document.createElement("iframe"), { id: "printFrame", title: "Print preview" });
  f.setAttribute("aria-hidden", "true");
  f.style.cssText = "position:fixed;left:-10000px;top:0;width:820px;height:1100px;border:0";
  f.onload = () => {
    const was = document.title;
    document.title = title;                                         // the PDF's default file name
    const restore = () => { document.title = was; };
    f.contentWindow.addEventListener("afterprint", restore, { once: true });
    f.contentWindow.focus();
    f.contentWindow.print();
    setTimeout(restore, 1500);
  };
  f.srcdoc = html;
  document.body.appendChild(f);
}

function printChart() {
  printDoc(chartHTML(), exportName("pdf").replace(/\.pdf$/, ""));
}

function exportChords(fmt) {
  if (!state.song?.chords?.length || !bars.length) return;
  if (fmt === "pdf") printChart();
  else if (fmt === "txt") saveFile(exportName("txt"), exportText(), "text/plain;charset=utf-8");
  else if (fmt === "chordpro") saveFile(exportName("cho"), exportChordPro(), "text/plain;charset=utf-8");
  else if (fmt === "csv") saveFile(exportName("csv"), "\ufeff" + exportCSV(), "text/csv;charset=utf-8");
}

function toggleExportMenu(open) {
  const menu = $("#exportMenu"), btn = $("#exportBtn");
  const show = open ?? menu.classList.contains("hidden");
  if (show && state.song) {
    const k = Chords.key(state.song.key, state.semis);
    $("#exportNote").textContent = `${k ? `In ${k.name}` : "As shown"}${state.semis ? ` (transposed ${state.semis > 0 ? "+" : ""}${state.semis})` : ""}, ${state.ext ? "with 7ths" : "simple chords"}, as on screen.`;
  }
  menu.classList.toggle("hidden", !show);
  if (show) {                                    // keep it on screen when the button wraps to the left edge
    menu.style.right = "0px";
    const r = menu.getBoundingClientRect();
    if (r.left < 12) menu.style.right = `${r.left - 12}px`;
  }
  btn.setAttribute("aria-expanded", show);
  if (show) menu.querySelector("button")?.focus();
}
$("#exportBtn").addEventListener("click", (e) => { e.stopPropagation(); toggleExportMenu(); });
$("#exportMenu").addEventListener("click", (e) => {
  const b = e.target.closest("[data-fmt]");
  if (!b) return;
  toggleExportMenu(false);
  exportChords(b.dataset.fmt);
});
document.addEventListener("click", (e) => { if (!e.target.closest(".export-wrap")) toggleExportMenu(false); });
document.addEventListener("keydown", (e) => {
  if ($("#exportMenu").classList.contains("hidden")) return;
  if (e.key === "Escape") { toggleExportMenu(false); $("#exportBtn").focus(); return; }
  if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
  const items = [...$("#exportMenu").querySelectorAll("button")];
  const i = items.indexOf(document.activeElement);
  e.preventDefault();
  items[(i + (e.key === "ArrowDown" ? 1 : items.length - 1)) % items.length].focus();
});

// ======================================================= metronome
// Clicks are synthesised with Web Audio and scheduled ~250 ms ahead against the song's clock
// (the master track's currentTime, i.e. the position being heard), so every click lands on a
// detected beat at any speed, even where the band speeds up or drags. With count-in on, the
// bar before the start point runs muted while the clicks count it in; the music comes in on time.
// where the song "is" for display and seeking: held at the start point during a count-in
function nowTime() { return metro.counting && metro.p0 != null ? metro.p0 : engine.time; }

const metro = {
  on: localStorage.getItem("metroOn") === "1",
  vol: +(localStorage.getItem("metroVol") ?? 0.7),
  half: localStorage.getItem("metroHalf") === "1",
  countIn: localStorage.getItem("metroCount") === "1",
  // play() -> sound, learned per kind of start: after a seek (or first play) ~80 ms here,
  // resuming in place after a pause ~0 ms
  lat: Math.min(0.3, Math.max(0, +(localStorage.getItem("metroLat") ?? 0.085))),
  latResume: Math.min(0.3, Math.max(0, +(localStorage.getItem("metroLatResume") ?? 0.005))),
  moved: true,
  ctx: null, out: null, next: null, anchor: null,
  voices: [], timers: [], countVoices: [], countTimers: [],
  virtual: [], vnext: 0, unmuteAt: null, minT: -Infinity, counting: false, p0: null,
  sent: [], doneT: -Infinity,       // clicks scheduled [songT, heardT]; latest beat already sounded

  get perBar() { return state.song?.beats_per_bar || 4; },
  keep(n) { return !this.half || (this.perBar % 2 === 0 ? n % 2 === 1 : n === 1); },   // half time: 1 & 3
  label(n) { return this.half ? (this.perBar % 2 === 0 ? (n + 1) / 2 : 1) : n; },

  ensure() {
    if (!this.ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      this.ctx = new AC({ latencyHint: "interactive" });
      this.out = this.ctx.createGain();
      this.out.gain.value = this.vol;
      this.out.connect(this.ctx.destination);
    }
    if (this.ctx.state !== "running") this.ctx.resume().catch(() => {});
  },

  // A just-created AudioContext takes a moment before its clock runs; schedule nothing until then.
  get live() {
    const c = this.ctx;
    if (!c || c.state !== "running" || c.currentTime < 0.05) return false;
    const ts = c.getOutputTimestamp ? c.getOutputTimestamp() : null;
    return !ts || ts.contextTime > 0;
  },
  async ready() {
    if (this.ctx?.state !== "running") await this.ctx?.resume().catch(() => {});
    for (let i = 0; i < 90 && !this.live; i++) await new Promise((r) => setTimeout(r, 16));
  },

  // AudioContext time of the sound reaching the speakers right now
  heardNow() {
    const c = this.ctx, ts = c.getOutputTimestamp ? c.getOutputTimestamp() : null;
    if (ts && ts.contextTime > 0 && ts.performanceTime > 0) return ts.contextTime + (performance.now() - ts.performanceTime) / 1000;
    return c.currentTime - (c.outputLatency || 0) - (c.baseLatency || 0);
  },

  // Song position being heard now. Right after play(), Chrome's currentTime creeps forward before
  // any sound comes out (~80 ms here), so it reads ahead of what you hear. While it settles we
  // assume the sound starts after the learned start-up delay, or later if the clock already shows
  // more (it never shows too much), and schedule only a little ahead so estimates stay fresh.
  clock() {
    const heard = this.heardNow(), a = this.anchor;
    if (a && !a.settled && a.rate === engine.rate && heard - a.h < 1.2) {
      const shown = heard - a.h - (engine.time - a.p) / a.rate;    // delay the media clock implies so far
      // settled once that stops growing (~150 ms after play() here): from then on currentTime is exact
      a.hist.push([heard, shown]);
      while (a.hist.length > 2 && heard - a.hist[1][0] >= 0.08) a.hist.shift();
      const old = a.hist[0];
      if (heard - a.h >= 0.15 && heard - old[0] >= 0.08 && Math.abs(shown - old[1]) < 0.002) a.settled = true;
      else {
        const L = Math.max(a.resume ? this.latResume : this.lat, shown);
        return { heard, sn: a.p + (heard - a.h - L) * a.rate, floor: a.p - 0.005, horizon: 0.1 };
      }
    }
    return { heard, sn: engine.time, floor: -Infinity, horizon: 0.25 };
  },
  started(p) {                      // the tracks were just told to play from p
    this.anchor = this.live ? { h: this.heardNow(), p, rate: engine.rate, resume: !this.moved, learned: false, settled: false, hist: [] } : null;
    this.restart();
  },
  halted() { this.silence(); this.anchor = null; this.moved = false; },
  learn(heard) {                    // once settled, measure the real start-up delay
    const a = this.anchor;
    if (!a || a.learned || a.rate !== engine.rate || heard - a.h < 1.6) return;
    a.learned = true;
    const L = heard - a.h - (engine.time - a.p) / a.rate;
    if (!(L >= -0.02 && L <= 0.3)) return;
    const k = a.resume ? "latResume" : "lat";
    this[k] = Math.max(0, 0.6 * this[k] + 0.4 * L);
    localStorage.setItem(a.resume ? "metroLatResume" : "metroLat", this[k].toFixed(4));
  },

  click(when, accent, label, count = false) {
    const c = this.ctx, o = c.createOscillator(), g = c.createGain();
    o.frequency.value = accent ? 1568 : 1046;
    g.gain.setValueAtTime(0, when);
    g.gain.linearRampToValueAtTime(accent ? 0.75 : 0.42, when + 0.0015);
    g.gain.exponentialRampToValueAtTime(0.001, when + 0.05);
    o.connect(g).connect(this.out);
    o.start(when); o.stop(when + 0.06);
    const voices = count ? this.countVoices : this.voices;
    voices.push(o);
    o.onended = () => { const i = voices.indexOf(o); if (i >= 0) voices.splice(i, 1); };
    const delay = Math.max(0, (when - this.heardNow()) * 1000);
    (count ? this.countTimers : this.timers).push(setTimeout(() => ui.pulse(accent, label), delay));
  },

  // Call fn when the sound at heard-time T reaches the speakers, timed by the audio thread
  // (page timers can fire 100 ms+ late when Chrome throttles them).
  at(T, fn) {
    const c = this.ctx, src = c.createConstantSource(), g = c.createGain();
    g.gain.value = 0;
    src.connect(g).connect(c.destination);
    src.onended = () => { src.disconnect(); g.disconnect(); fn(); };
    src.start();
    src.stop(Math.max(c.currentTime, T + (c.currentTime - this.heardNow())));
  },

  stopAll(voices, timers) {
    voices.forEach((v) => { try { v.stop(); } catch {} });
    voices.length = 0;
    timers.forEach(clearTimeout); timers.length = 0;
  },
  silence() {
    // whatever already sounded must not be clicked again when playback restarts in place
    const heard = this.live ? this.heardNow() : Infinity;
    for (const [t, w] of this.sent) if (w <= heard + 0.003) this.doneT = Math.max(this.doneT, t);
    this.sent = [];
    this.stopAll(this.voices, this.timers); this.next = null;
  },
  seeked() { this.doneT = -Infinity; },   // the position moved: any beat may come round again
  restart() { this.silence(); this.vnext = 0; },

  // Abandon a count-in (pause, jump, new song). Returns where playback should have started.
  cancelCount() {
    const was = this.counting ? this.p0 : null;
    this.stopAll(this.countVoices, this.countTimers);
    this.counting = false; this.virtual = []; this.vnext = 0;
    this.unmuteAt = null; this.minT = -Infinity; this.p0 = null;
    if (engine.preroll) { engine.preroll = false; engine.applyGains(); }
    ui.countLabel(null);
    return was;
  },
  // music back in just ahead of the start beat, so its attack is never clipped
  checkUnmute(sn) {
    if (this.unmuteAt == null || !engine.playing || !this.ctx) return;
    if ((sn ?? this.clock().sn) >= this.unmuteAt - 0.1) this.finishCount();
  },
  finishCount() {
    this.counting = false; this.unmuteAt = null; this.minT = -Infinity; this.p0 = null;
    if (engine.preroll) { engine.preroll = false; engine.applyGains(); }
    setTimeout(() => { if (!this.counting) ui.countLabel(null); }, 350);
  },

  tick() {
    if (!engine.playing || !state.song || !this.live) return;
    const { heard, sn, floor, horizon } = this.clock(), rate = engine.rate;
    this.checkUnmute(sn);
    this.learn(heard);
    while (this.sent.length && this.sent[0][1] < heard - 1) this.doneT = Math.max(this.doneT, this.sent.shift()[0]);
    const ahead = (t) => (t - sn) / rate <= horizon;
    const sched = (t, accent, label) => {
      const dt = (t - sn) / rate;
      if (dt < -0.02 || t <= this.doneT + 0.001) return;
      const when = Math.max(this.ctx.currentTime, heard + dt);
      this.click(when, accent, label);
      this.sent.push([t, when]);
    };
    while (this.vnext < this.virtual.length && ahead(this.virtual[this.vnext].t)) {
      const v = this.virtual[this.vnext++];
      sched(v.t, v.n === 1, `${this.label(v.n)}`);
    }
    if (!this.on) return;
    const beats = state.song.beats || [];
    if (this.next == null) {
      const from = Math.max(sn - 0.005, floor, this.minT);
      let lo = 0, hi = beats.length;
      while (lo < hi) { const mid = (lo + hi) >> 1; if (beats[mid].t < from) lo = mid + 1; else hi = mid; }
      this.next = lo;
    }
    while (this.next < beats.length && ahead(beats[this.next].t)) {
      const b = beats[this.next++];
      if (b.t >= this.minT && b.t >= floor && this.keep(b.n)) sched(b.t, b.n === 1, null);
    }
  },

  // One bar of clicks (two in half time) continuing the song's own beat grid, then the music.
  async countInThenPlay() {
    await this.ready();
    if (!this.counting) return;
    this.seeked();
    const s = state.song, beats = s.beats, N = this.perBar;
    let p0 = engine.time;
    const bi = beats.findIndex((x) => x.t >= p0 - 0.06);
    if (bi < 0) { this.counting = false; return engine.play(); }
    const b = beats[bi];
    if (b.t - p0 < 0.06) p0 = b.t;                                   // on a beat: come in right on it
    const near = beats.slice(Math.max(0, bi - 4), bi + 5).map((x) => x.t);
    const gaps = near.slice(1).map((t, i) => t - near[i]).sort((x, y) => x - y);
    const ib = gaps.length ? gaps[gaps.length >> 1] : 60 / (s.bpm || 100);
    this.virtual = [];
    for (let j = (this.half ? 2 : 1) * N; j >= 1; j--) {
      const n = ((((b.n - 1 - j) % N) + N) % N) + 1;
      if (this.keep(n)) this.virtual.push({ t: b.t - j * ib, n });
    }
    this.vnext = 0; this.counting = true; this.p0 = p0; this.minT = p0 - 0.005;
    const q = this.virtual[0].t - 0.45;
    if (q >= 0) {
      // run the song muted through the count-in bar and bring it in at p0
      engine.preroll = true; engine.applyGains();
      this.unmuteAt = p0;
      await engine.seek(q);
      if (!this.counting) return;
      await engine.play();
    } else {
      // too close to the top of the song to pre-roll: count on the audio clock, then start
      const rate = engine.rate, first = this.virtual[0].t, gen = engine.gen;
      await engine.seek(p0);
      await engine.waitReady(engine.tracks.map((t) => t.el));        // buffered, so play() starts at once
      if (!this.counting || gen !== engine.gen) return;
      const t0 = this.heardNow() + 0.15;
      this.virtual.forEach((v) => this.click(t0 + (v.t - first) / rate, v.n === 1, `${this.label(v.n)}`, true));
      // the beat we start on gets its click on the same grid, so the count runs evenly into it
      const onBeat = this.on && Math.abs(b.t - p0) < 1e-6 && this.keep(b.n);
      if (onBeat) this.click(t0 + (p0 - first) / rate, b.n === 1, null, true);
      this.virtual = [];
      const lat = this.moved ? this.lat : this.latResume;
      await new Promise((r) => this.at(t0 + (p0 - first) / rate - lat, r));        // start so it sounds on the grid
      if (!this.counting || gen !== engine.gen) return;
      await engine.play();
      this.finishCount();
      if (onBeat) this.minT = p0 + 0.005;                               // already clicked
    }
  },
};
setInterval(() => metro.tick(), 25);

// ======================================================= controls
const ui = {
  syncPlayButton() {
    const on = engine.intent || metro.counting;
    $("#icoPlay").classList.toggle("hidden", on);
    $("#icoPause").classList.toggle("hidden", !on);
  },
  pulse(accent, label) {
    const b = $("#metroBtn");
    b.classList.remove("tick", "down"); void b.offsetWidth;
    b.classList.add("tick"); if (accent) b.classList.add("down");
    if (label) ui.countLabel(label);
  },
  countLabel(n) {
    const el = document.querySelector(".now-main .now-label");
    if (!el) return;
    el.textContent = n ? `Count-in · ${n}` : "Now";
    el.classList.toggle("counting", !!n);
  },
  syncMetro() {
    $("#metroBtn").classList.toggle("on", metro.on);
    $("#metroBtn").setAttribute("aria-pressed", metro.on);
    $("#metroVol").value = metro.vol;
    $("#metroHalf").checked = metro.half;
    $("#metroCount").checked = metro.countIn;
    const bpm = state.song?.bpm;
    $("#metroBpm").textContent = bpm ? `${Math.round((bpm * engine.rate) / (metro.half ? 2 : 1))} BPM` : "";
  },
};

async function togglePlay() {
  if (engine.intent || metro.counting) { engine.pause(); ui.syncPlayButton(); return; }
  if (metro.on || metro.countIn) { metro.ensure(); await metro.ready(); }   // first time: let its clock start
  if (metro.countIn && state.song?.beats?.length) {
    metro.counting = true; ui.syncPlayButton();
    await metro.countInThenPlay();
  } else {
    const p = engine.play(); ui.syncPlayButton(); await p;
  }
  ui.syncPlayButton();
}

function toggleMetro(force) {
  metro.on = force ?? !metro.on;
  localStorage.setItem("metroOn", metro.on ? "1" : "0");
  if (metro.on) metro.ensure();
  metro.restart();
  ui.syncMetro();
}
$("#metroBtn").addEventListener("click", () => toggleMetro());
$("#metroMore").addEventListener("click", (e) => { e.stopPropagation(); $("#metroPop").classList.toggle("hidden"); });
document.addEventListener("click", (e) => { if (!e.target.closest("#metro")) $("#metroPop").classList.add("hidden"); });
$("#metroVol").addEventListener("input", (e) => {
  metro.vol = +e.target.value; localStorage.setItem("metroVol", metro.vol);
  if (metro.out) metro.out.gain.value = metro.vol;
});
$("#metroHalf").addEventListener("change", (e) => { metro.half = e.target.checked; localStorage.setItem("metroHalf", metro.half ? "1" : "0"); metro.restart(); ui.syncMetro(); });
$("#metroCount").addEventListener("change", (e) => {
  metro.countIn = e.target.checked; localStorage.setItem("metroCount", metro.countIn ? "1" : "0");
  if (metro.countIn) metro.ensure();
});
ui.syncMetro();
async function jump(t) { await engine.jump(t); state.userScrolledAt = 0; frame(true); }

$("#playBtn").addEventListener("click", togglePlay);
$("#back").addEventListener("click", () => jump(nowTime() - 5));
$("#fwd").addEventListener("click", () => jump(nowTime() + 5));
$("#speed").addEventListener("change", (e) => { engine.setRate(+e.target.value); ui.syncMetro(); });
$("#masterVol").addEventListener("input", (e) => { engine.masterVol = +e.target.value; engine.applyGains(); });

$("#tUp").addEventListener("click", () => { state.semis = Math.min(11, state.semis + 1); renderChords(); onSemisChange(); });
$("#tDown").addEventListener("click", () => { state.semis = Math.max(-11, state.semis - 1); renderChords(); onSemisChange(); });
$("#extSeg").addEventListener("click", (e) => {
  const b = e.target.closest("button"); if (!b) return;
  state.ext = b.dataset.v === "ext";
  $("#extSeg").querySelectorAll("button").forEach((x) => x.classList.toggle("on", x === b));
  renderChords();
});

$("#grid").addEventListener("click", (e) => {
  const b = e.target.closest(".beat");
  if (b) jump(state.song.beats[+b.dataset.i].t);
});
["wheel", "touchmove"].forEach((ev) => $("#grid").addEventListener(ev, () => { state.userScrolledAt = Date.now(); }, { passive: true }));
$("#lane").addEventListener("click", (e) => {
  const b = e.target.closest(".blk");
  if (b) jump(state.song.chords[+b.dataset.i].start);
});

// seek bar dragging
let seeking = false;
const seekEl = $("#seek");
function seekFromEvent(e) {
  const r = seekEl.getBoundingClientRect();
  const frac = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width));
  const t = frac * (state.song?.duration || 0);
  $("#seekFill").style.width = frac * 100 + "%";
  $("#seekKnob").style.left = frac * 100 + "%";
  $("#tCur").textContent = fmt(t);
  return t;
}
seekEl.addEventListener("pointerdown", (e) => { seeking = true; seekEl.setPointerCapture(e.pointerId); seekFromEvent(e); });
seekEl.addEventListener("pointermove", (e) => { if (seeking) seekFromEvent(e); });
seekEl.addEventListener("pointerup", async (e) => { const t = seekFromEvent(e); seeking = false; await jump(t); });

document.addEventListener("keydown", (e) => {
  if ($("#player").classList.contains("hidden")) return;
  if (["INPUT", "SELECT", "TEXTAREA"].includes(e.target.tagName) && e.target.type !== "range") return;
  if (e.target.closest?.(".export-menu")) return;                 // Space picks a format there, not play
  if (e.code === "Space") { e.preventDefault(); togglePlay(); }
  else if (e.code === "ArrowLeft") { e.preventDefault(); jump(nowTime() - 5); }
  else if (e.code === "ArrowRight") { e.preventDefault(); jump(nowTime() + 5); }
  else if (e.code === "KeyM" && !e.metaKey && !e.ctrlKey) { e.preventDefault(); toggleMetro(); }
});

// keep the library fresh while anything is processing
setInterval(async () => {
  const items = [...document.querySelectorAll("#library .lib-sub")].map((x) => x.textContent);
  if (items.some((t) => t.startsWith("Analyzing"))) refreshLibrary();
}, 3000);
