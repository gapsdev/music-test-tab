// Setlists: lineups of songs for a service or gig. Each song gets a category in the lineup
// (Praise, Worship, …) and the key it's played in, and the player can step through the set.

const setApi = {
  async list() { const r = await fetch("/api/setlists"); if (!r.ok) throw new Error(r.status); return r.json(); },
  async create(body) {
    const r = await fetch("/api/setlists", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    if (!r.ok) throw new Error(r.status);
    return r.json();
  },
  async del(id) { const r = await fetch(`/api/setlists/${id}`, { method: "DELETE" }); if (!r.ok && r.status !== 404) throw new Error(r.status); },
};

let setlists = [];
let curSetId = null;          // the setlist open in the editor
let focusSetName = false;     // select the name of a setlist that was just made

const ICON_LIST = `<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path d="M9 6h11M9 12h11M9 18h11M4.5 6h.01M4.5 12h.01M4.5 18h.01" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/></svg>`;
const ICON_GRIP = `<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><g fill="currentColor"><circle cx="9" cy="6" r="1.7"/><circle cx="15" cy="6" r="1.7"/><circle cx="9" cy="12" r="1.7"/><circle cx="15" cy="12" r="1.7"/><circle cx="9" cy="18" r="1.7"/><circle cx="15" cy="18" r="1.7"/></g></svg>`;

// ======================================================= categories, keys, helpers
const SECTIONS = ["Opening", "Praise", "Worship", "Offering", "Special", "Closing"];
const SECTION_COLORS = { Opening: "#ffc53d", Praise: "#ff7a45", Worship: "#40a9ff", Offering: "#73d13d", Special: "#b37feb", Closing: "#36cfc9" };

function sectionColor(name) {
  if (!name) return "#5b606b";
  if (SECTION_COLORS[name]) return SECTION_COLORS[name];
  let h = 0;
  for (const ch of name) h = (h * 31 + ch.charCodeAt(0)) % 360;
  return `hsl(${h} 65% 62%)`;
}

// the standard categories plus any the user made up
function allSections() {
  const custom = new Set();
  setlists.forEach((x) => x.items.forEach((it) => { if (it.section && !SECTIONS.includes(it.section)) custom.add(it.section); }));
  return [...SECTIONS, ...[...custom].sort((a, b) => a.localeCompare(b))];
}

// the category a song had the last time it went into a setlist
function lastSection(songId) {
  for (const x of [...setlists].sort((a, b) => (b.updated || 0) - (a.updated || 0))) {
    const it = x.items.find((y) => y.song === songId && y.section);
    if (it) return it.section;
  }
  return "";
}

const normSemis = (n) => ((((n || 0) + 6) % 12) + 12) % 12 - 6;      // the same key, written −6…+5

function keyLabel(song, semis) {
  const k = song?.key && Chords.key(song.key, semis || 0);
  if (k) return k.name.replace(" major", "").replace(" minor", "m");
  const n = normSemis(semis);
  return n ? `${n > 0 ? "+" : "−"}${Math.abs(n)}` : "Original key";
}

const songById = (id) => librarySongs.find((s) => s.id === id);
const songName = (id) => { const s = songById(id); return s ? cleanTitle(s.title) : "Missing song"; };
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

function setMinutes(items) {
  const secs = items.reduce((a, it) => a + (songById(it.song)?.duration || 0), 0);
  return secs ? `${Math.max(1, Math.round(secs / 60))} min` : "";
}
const setSummary = (sl) => [plural(sl.items.length, "song"), setMinutes(sl.items)].filter(Boolean).join(" · ");

function fmtDate(d, long = false) {
  if (!d) return "";
  const dt = new Date(`${d}T00:00`);
  return isNaN(dt) ? "" : dt.toLocaleDateString(undefined, long
    ? { weekday: "long", month: "long", day: "numeric", year: "numeric" }
    : { weekday: "short", month: "short", day: "numeric" });
}
const todayISO = () => { const d = new Date(); return new Date(d - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10); };
const bySetOrder = (a, b) => (b.date || "").localeCompare(a.date || "") || (b.updated || 0) - (a.updated || 0);
const curSet = () => setlists.find((x) => x.id === curSetId);

function toast(text, action) {                       // action: {label, run} or {label, href}
  const el = $("#toast");
  el.innerHTML = `<span>${esc(text)}</span>${!action ? "" : action.href
    ? `<a href="${esc(action.href)}">${esc(action.label)}</a>` : `<button type="button">${esc(action.label)}</button>`}`;
  el.classList.remove("hidden");
  const btn = el.querySelector("button, a");
  if (btn) btn.addEventListener("click", () => { el.classList.add("hidden"); action.run?.(); });
  const hide = (ms) => { clearTimeout(toast.timer); toast.timer = setTimeout(() => el.classList.add("hidden"), ms); };
  el.onmouseenter = () => clearTimeout(toast.timer);          // stays while the pointer is on it
  el.onmouseleave = () => hide(2500);
  hide(action ? 10000 : 5000);
}

// A small drop-down menu: opens from its button, closes on outside click or Escape, arrow keys move.
function makeMenu(wrapSel, btnSel, menuSel, onOpen) {
  const btn = $(btnSel), menu = $(menuSel);
  const set = (open) => {
    const show = open ?? menu.classList.contains("hidden");
    if (show) onOpen?.();
    menu.classList.toggle("hidden", !show);
    btn.setAttribute("aria-expanded", show);
    if (show) {
      menu.style.right = "0px";
      const r = menu.getBoundingClientRect();
      if (r.left < 12) menu.style.right = `${r.left - 12}px`;
      menu.querySelector("button")?.focus();
    }
  };
  btn.addEventListener("click", (e) => { e.stopPropagation(); set(); });
  document.addEventListener("click", (e) => { if (!e.target.closest(wrapSel)) set(false); });
  document.addEventListener("keydown", (e) => {
    if (menu.classList.contains("hidden")) return;
    if (e.key === "Escape") { set(false); btn.focus(); return; }
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    const items = [...menu.querySelectorAll("button")];
    const i = items.indexOf(document.activeElement);
    e.preventDefault();
    items[(i + (e.key === "ArrowDown" ? 1 : items.length - 1)) % items.length]?.focus();
  });
  return set;
}

// ======================================================= loading and saving
async function refreshSetlists() {
  try { setlists = await setApi.list(); } catch { /* keep the last copy */ }
  renderSetNav();
  if (!$("#setlist").classList.contains("hidden")) renderSetlist();
  if (state.setCtx) renderSetBar();
  return setlists;
}

const saveTimers = new Map();
let saveChain = Promise.resolve();

function setSaved(text, err = false) {
  const el = $("#setSaved");
  el.textContent = text;
  el.classList.toggle("err", err);
  clearTimeout(setSaved.timer);
  if (text === "Saved") setSaved.timer = setTimeout(() => { el.textContent = ""; }, 1600);
}

function saveSet(sl, delay = 250) {
  setSaved("Saving…");
  clearTimeout(saveTimers.get(sl.id));
  saveTimers.set(sl.id, setTimeout(() => flushSet(sl), delay));
}

// Saves go out one after another, so an older save can never land after a newer one.
function flushSet(sl, keepalive = false) {
  clearTimeout(saveTimers.get(sl.id));
  saveTimers.delete(sl.id);
  const body = JSON.stringify({
    name: sl.name.trim() || "Untitled setlist", date: sl.date || "",
    items: sl.items.map((it) => ({ song: it.song, semis: it.semis || 0, section: it.section || "" })),
  });
  const send = () => fetch(`/api/setlists/${sl.id}`, { method: "PUT", headers: { "Content-Type": "application/json" }, body, keepalive });
  if (keepalive) { send(); return saveChain; }
  saveChain = saveChain.then(async () => {
    const r = await send();
    if (!r.ok) throw new Error(r.status);
    sl.updated = (await r.json()).updated;
    if (!saveTimers.size) setSaved("Saved");
  }).catch(() => setSaved("Couldn't save. Is the server running?", true));
  return saveChain;
}

async function flushSetlists() {
  [...saveTimers.keys()].forEach((id) => { const sl = setlists.find((x) => x.id === id); if (sl) flushSet(sl); });
  await saveChain;
}
window.addEventListener("pagehide", () => {
  [...saveTimers.keys()].forEach((id) => { const sl = setlists.find((x) => x.id === id); if (sl) flushSet(sl, true); });
});

async function newSetlist(items = []) {
  const sl = await setApi.create({ name: "New setlist", date: todayISO(), items });
  setlists.push(sl);
  renderSetNav();
  return sl;
}

// ======================================================= sidebar
function renderSetNav() {
  const editing = !$("#setlist").classList.contains("hidden");
  const cur = editing ? curSetId : state.setCtx?.sid;
  $("#setNav").innerHTML = [...setlists].sort(bySetOrder).map((x) => `<li class="${x.id === cur ? "on" : ""}">
      <a href="#/setlist/${x.id}"><div class="lib-art set-ico">${ICON_LIST}</div>
      <div class="lib-text"><div class="lib-name">${esc(x.name)}</div><div class="lib-sub">${esc([fmtDate(x.date), plural(x.items.length, "song")].filter(Boolean).join(" · "))}</div></div></a></li>`).join("")
    || `<li class="empty">Make a lineup for a service or gig.</li>`;
}

$("#newSetBtn").addEventListener("click", async () => {
  try {
    const sl = await newSetlist();
    focusSetName = true;
    location.hash = `#/setlist/${sl.id}`;
  } catch { toast("Couldn't make the setlist. Is the server running?"); }
});

// ======================================================= setlist page
async function showSetlist(sid) {
  if (!librarySongs.length) await refreshLibrary(); else refreshLibrary();
  if (!setlists.some((x) => x.id === sid)) await refreshSetlists();
  if (!setlists.some((x) => x.id === sid)) { location.hash = "#/"; return; }
  curSetId = sid;
  show("setlist");
  renderSetlist();
  renderSetNav();
  window.scrollTo(0, 0);
  if (focusSetName) { focusSetName = false; $("#setName").focus(); $("#setName").select(); }
}

function renderSetlist() {
  const sl = curSet();
  if (!sl) return;
  if (document.activeElement !== $("#setName")) $("#setName").value = sl.name;
  $("#setDate").value = sl.date || "";
  $("#setSummary").textContent = setSummary(sl);
  $("#setPlay").disabled = !sl.items.length;
  $("#setPrintBtn").disabled = !sl.items.length;
  const grouped = sl.items.some((it) => it.section);
  let html = "";
  sl.items.forEach((it, i) => {
    if (grouped && (i === 0 || it.section !== sl.items[i - 1].section)) {     // a heading for each run of a category
      let j = i;
      while (j < sl.items.length && sl.items[j].section === it.section) j++;
      const run = sl.items.slice(i, j);
      html += `<li class="set-group" style="--c:${sectionColor(it.section)}"><span class="sg-dot"></span>${esc(it.section || "No category")}<span class="sg-n">${esc([plural(run.length, "song"), setMinutes(run)].filter(Boolean).join(" · "))}</span></li>`;
    }
    html += setRowHTML(sl, it, i);
  });
  $("#setItems").innerHTML = html || `<li class="set-empty">No songs yet. Add songs from your library, then give each one a category and the key you'll play it in.</li>`;
}

function setRowHTML(sl, it, i) {
  const s = songById(it.song), name = songName(it.song);
  const art = s?.thumbnail ? `<img src="${esc(s.thumbnail)}" alt="">` : `<span>♪</span>`;
  const sub = !s ? "No longer in your library" : [s.artist, s.bpm && `${Math.round(s.bpm)} BPM`, s.duration && fmt(s.duration),
    s.status === "error" ? "Analysis failed" : s.status !== "ready" && "Still analyzing"].filter(Boolean).join(" · ");
  return `<li class="set-row" data-i="${i}" style="--c:${sectionColor(it.section)}">
    <button type="button" class="set-drag" title="Drag to reorder" aria-label="Move ${esc(name)}: drag, or press the up and down arrow keys">${ICON_GRIP}</button>
    <span class="set-no">${i + 1}</span>
    <a class="set-song" href="#/setlist/${sl.id}/${i}" title="Play from here"><div class="lib-art">${art}</div>
      <div class="lib-text"><div class="lib-name">${esc(name)}</div><div class="lib-sub">${esc(sub)}</div></div></a>
    <label class="set-field f-sec"><span>Category</span><select class="set-sec" data-i="${i}">${sectionOptions(it.section)}</select></label>
    <label class="set-field f-key"><span>Key</span><select class="set-key" data-i="${i}">${keyOptions(s, it.semis)}</select></label>
    <button type="button" class="set-del" data-i="${i}" title="Remove from setlist" aria-label="Remove ${esc(name)} from the setlist">×</button>
  </li>`;
}

function sectionOptions(cur) {
  const list = allSections();
  if (cur && !list.includes(cur)) list.push(cur);
  return `<option value="">No category</option>${list.map((n) => `<option${n === cur ? " selected" : ""}>${esc(n)}</option>`).join("")}<option value="__new">New category…</option>`;
}

function keyOptions(s, semis) {
  const cur = normSemis(semis);
  let out = "";
  for (let n = -6; n <= 5; n++) {
    const tag = n === 0 ? "original" : `${n > 0 ? "+" : "−"}${Math.abs(n)}`;
    out += `<option value="${n}"${n === cur ? " selected" : ""}>${s?.key ? `${keyLabel(s, n)} · ${tag}` : n === 0 ? "Original" : tag}</option>`;
  }
  return out;
}

$("#setName").addEventListener("input", (e) => {
  const sl = curSet();
  if (!sl) return;
  sl.name = e.target.value;
  saveSet(sl, 500);
  renderSetNav();
});
$("#setName").addEventListener("blur", (e) => {
  const sl = curSet();
  if (sl && !sl.name.trim()) { sl.name = "Untitled setlist"; e.target.value = sl.name; saveSet(sl, 0); renderSetNav(); }
});
$("#setName").addEventListener("keydown", (e) => { if (e.key === "Enter") e.target.blur(); });
$("#setDate").addEventListener("change", (e) => {
  const sl = curSet();
  if (!sl) return;
  sl.date = e.target.value;
  saveSet(sl, 0);
  renderSetNav();
});
$("#setPlay").addEventListener("click", () => { const sl = curSet(); if (sl?.items.length) location.hash = `#/setlist/${sl.id}/0`; });
$("#setDelete").addEventListener("click", async () => {
  const sl = curSet();
  if (!sl || !confirm(`Delete the setlist “${sl.name}”? The songs stay in your library.`)) return;
  clearTimeout(saveTimers.get(sl.id));
  saveTimers.delete(sl.id);
  try { await setApi.del(sl.id); } catch { toast("Couldn't delete the setlist. Is the server running?"); return; }
  setlists = setlists.filter((x) => x.id !== sl.id);
  location.hash = "#/";
});

$("#setItems").addEventListener("change", (e) => {
  const sl = curSet(), t = e.target, i = +t.dataset.i, it = sl?.items[i];
  if (!it) return;
  if (t.classList.contains("set-key")) { it.semis = +t.value; saveSet(sl); return; }
  if (!t.classList.contains("set-sec")) return;
  let v = t.value;
  if (v === "__new") {
    v = (prompt("Name the new category (for example Communion, Encore or Fast songs):") || "").trim().slice(0, 40);
    v = allSections().find((n) => n.toLowerCase() === v.toLowerCase()) || v.charAt(0).toUpperCase() + v.slice(1);
    if (!v) { t.value = it.section; return; }
  }
  it.section = v;
  saveSet(sl);
  renderSetlist();
  $(`#setItems .set-sec[data-i="${i}"]`)?.focus();
});

$("#setItems").addEventListener("click", (e) => {
  const b = e.target.closest(".set-del");
  const sl = curSet();
  if (!b || !sl) return;
  const i = +b.dataset.i, [it] = sl.items.splice(i, 1);
  saveSet(sl);
  renderSetlist();
  renderSetNav();
  toast(`Removed “${songName(it.song)}”`, {
    label: "Undo",
    run: () => { sl.items.splice(Math.min(i, sl.items.length), 0, it); saveSet(sl); renderSetlist(); renderSetNav(); },
  });
});

// reorder: drag the handle (mouse or touch), or focus it and press the up / down arrow keys
$("#setItems").addEventListener("pointerdown", (e) => {
  const handle = e.target.closest(".set-drag");
  if (!handle || e.button > 0) return;
  const list = $("#setItems"), row = handle.closest(".set-row"), id = e.pointerId;
  e.preventDefault();
  row.classList.add("dragging");
  const before = [...list.querySelectorAll(".set-row")].map((r) => r.dataset.i).join();
  // Listen on the whole page: moving the row in the list would drop a pointer capture on the handle.
  const move = (ev) => {
    if (ev.pointerId !== id) return;
    const others = [...list.querySelectorAll(".set-row:not(.dragging)")];
    const next = others.find((r) => { const b = r.getBoundingClientRect(); return ev.clientY < b.top + b.height / 2; });
    if (next) { if (row.nextElementSibling !== next) list.insertBefore(row, next); }
    else if (others.length && others[others.length - 1].nextElementSibling !== row) others[others.length - 1].after(row);
    if (ev.clientY < 70) window.scrollBy(0, -14);
    else if (ev.clientY > innerHeight - 70) window.scrollBy(0, 14);
  };
  const up = (ev) => {
    if (ev.pointerId !== id) return;
    document.removeEventListener("pointermove", move);
    document.removeEventListener("pointerup", up);
    document.removeEventListener("pointercancel", up);
    row.classList.remove("dragging");
    const order = [...list.querySelectorAll(".set-row")].map((r) => +r.dataset.i);
    const sl = curSet();
    if (sl && order.join() !== before) { sl.items = order.map((i) => sl.items[i]); saveSet(sl); }
    renderSetlist();
  };
  document.addEventListener("pointermove", move);
  document.addEventListener("pointerup", up);
  document.addEventListener("pointercancel", up);
});
$("#setItems").addEventListener("keydown", (e) => {
  const handle = e.target.closest(".set-drag");
  if (!handle || (e.key !== "ArrowUp" && e.key !== "ArrowDown")) return;
  e.preventDefault();
  const sl = curSet(), i = +handle.closest(".set-row").dataset.i, j = i + (e.key === "ArrowUp" ? -1 : 1);
  if (!sl || j < 0 || j >= sl.items.length) return;
  [sl.items[i], sl.items[j]] = [sl.items[j], sl.items[i]];
  saveSet(sl);
  renderSetlist();
  $(`#setItems .set-row[data-i="${j}"] .set-drag`)?.focus();
});

// ======================================================= add-songs picker
function renderPicker() {
  const sl = curSet();
  if (!sl) return;
  const q = $("#pickSearch").value.trim().toLowerCase();
  const songs = librarySongs.filter((s) => !q || `${s.title} ${s.artist || ""}`.toLowerCase().includes(q));
  $("#pickList").innerHTML = songs.map((s) => {
    const added = sl.items.some((it) => it.song === s.id), last = lastSection(s.id);
    const art = s.thumbnail ? `<img src="${esc(s.thumbnail)}" alt="">` : `<span>♪</span>`;
    const sub = [s.artist, s.key, s.bpm && `${Math.round(s.bpm)} BPM`,
      s.status === "error" ? "Failed" : s.status !== "ready" && "Analyzing…"].filter(Boolean).join(" · ");
    return `<li><div class="lib-art">${art}</div>
      <div class="lib-text"><div class="lib-name">${esc(cleanTitle(s.title))}</div><div class="lib-sub">${esc(sub)}</div></div>
      ${last ? `<span class="sec-chip" style="--c:${sectionColor(last)}" title="Its category last time">${esc(last)}</span>` : ""}
      <button type="button" class="pick-add${added ? " added" : ""}" data-song="${s.id}" aria-pressed="${added}">${added ? `<span class="pa-on">✓ Added</span><span class="pa-off">Remove</span>` : "Add"}</button></li>`;
  }).join("") || `<li class="pick-empty">${librarySongs.length ? "No songs match your search." : "Your library is empty. Add some songs first, then build the setlist."}</li>`;
  $("#pickCount").textContent = `${plural(sl.items.length, "song")} in this setlist`;
}

function openPicker() {
  if (!curSet()) return;
  const keep = $("#pickSection").value;
  $("#pickSection").innerHTML = `<option value="">Same as last time</option>${allSections().map((n) => `<option>${esc(n)}</option>`).join("")}`;
  $("#pickSection").value = allSections().includes(keep) ? keep : "";
  $("#pickSearch").value = "";
  renderPicker();
  $("#picker").showModal();
  $("#pickSearch").focus();
}
$("#setAddBtn").addEventListener("click", openPicker);
$("#setAddMore").addEventListener("click", openPicker);
$("#pickSearch").addEventListener("input", renderPicker);
$("#pickDone").addEventListener("click", () => $("#picker").close());
$("#pickClose").addEventListener("click", () => $("#picker").close());
$("#picker").addEventListener("click", (e) => { if (e.target === $("#picker")) $("#picker").close(); });   // the backdrop
$("#picker").addEventListener("close", () => { renderSetlist(); renderSetNav(); });
$("#pickList").addEventListener("click", (e) => {
  const b = e.target.closest(".pick-add"), sl = curSet();
  if (!b || !sl) return;
  const id = b.dataset.song, at = sl.items.map((it) => it.song).lastIndexOf(id);
  if (at >= 0) sl.items.splice(at, 1);                // "✓ Added" takes it back out
  else sl.items.push({ song: id, semis: 0, section: $("#pickSection").value || lastSection(id) });
  saveSet(sl);
  renderPicker();
  renderSetlist();
  renderSetNav();
});

// ======================================================= printing
const LINEUP_CSS = `
  .lu { list-style: none; margin: 0; padding: 0; }
  .lu-sec { display: flex; align-items: center; gap: 8px; margin: 18px 0 4px; font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: .1em; color: #444; break-after: avoid; }
  .lu-sec::before { content: ""; width: 10px; height: 10px; border-radius: 3px; background: var(--c); }
  .lu-row { display: grid; grid-template-columns: 28px minmax(0, 1fr) 64px 70px 44px; gap: 10px; align-items: baseline; padding: 9px 0; border-bottom: 1px solid #e2e2e2; break-inside: avoid; }
  .lu-no { font-weight: 700; color: #999; font-size: 14px; }
  .lu-t { font-weight: 700; font-size: 16px; }
  .lu-t small { display: block; margin-top: 1px; font-weight: 400; font-size: 12px; color: #666; }
  .lu-k { font-weight: 800; font-size: 19px; }
  .lu-x { font-size: 12px; color: #555; text-align: right; }
`;

function lineupBody(sl, withCharts = false) {
  const grouped = sl.items.some((it) => it.section);
  let rows = "";
  sl.items.forEach((it, i) => {
    const s = songById(it.song);
    if (grouped && (i === 0 || it.section !== sl.items[i - 1].section)) {
      rows += `<li class="lu-sec" style="--c:${sectionColor(it.section)}">${esc(it.section || "No category")}</li>`;
    }
    rows += `<li class="lu-row"><span class="lu-no">${i + 1}</span><span class="lu-t">${esc(songName(it.song))}${s?.artist ? `<small>${esc(s.artist)}</small>` : ""}</span>
      <span class="lu-k">${esc(keyLabel(s, it.semis))}</span><span class="lu-x">${s?.bpm ? `${Math.round(s.bpm)} BPM` : ""}</span><span class="lu-x">${s?.duration ? fmt(s.duration) : ""}</span></li>`;
  });
  const meta = [fmtDate(sl.date, true), setSummary(sl)].filter(Boolean);
  // the charts that follow leave out their own footnote, so it's printed once, here
  const foot = withCharts ? "<footer>In the chord charts, · means keep playing the same chord. Chords were detected automatically by Chord Finder, so check them by ear.</footer>" : "";
  return `<section class="lineup"><header><h1>${esc(sl.name)}</h1><div class="meta">${meta.map((m) => `<span>${esc(m)}</span>`).join("")}</div></header><ol class="lu">${rows}</ol>${foot}</section>`;
}

// Run fn as if `song` were open in `semis`, so the chart code can draw a song that isn't playing.
function withSong(song, semis, fn) {
  const keep = { song: state.song, semis: state.semis, flat: state.flat, bars };
  try {
    state.song = song;
    state.semis = semis;
    state.flat = Chords.key(song.key, semis)?.flat ?? false;
    bars = makeBars(song);
    return fn();
  } finally {
    state.song = keep.song; state.semis = keep.semis; state.flat = keep.flat; bars = keep.bars;
  }
}

async function setlistDoc(sl, withCharts) {
  let charts = "";
  if (withCharts) {
    const full = await Promise.all(sl.items.map((it) => api.get(it.song).catch(() => null)));
    charts = sl.items.map((it, k) => {
      const song = full[k];
      if (song?.status !== "ready" || !song.beats?.length || !song.chords?.length) return "";
      return `<section class="song-page">${withSong(song, it.semis || 0, () => chartBody(false))}</section>`;
    }).join("");
  }
  const title = sl.name.replace(/[\\/:*?"<>|]+/g, " ").trim() || "Setlist";
  return { title, html: printableDoc(title, lineupBody(sl, withCharts) + charts, LINEUP_CSS) };
}

const setPrintMenu = makeMenu("#setPrintWrap", "#setPrintBtn", "#setPrintMenu");
$("#setPrintMenu").addEventListener("click", async (e) => {
  const b = e.target.closest("[data-print]"), sl = curSet();
  if (!b || !sl) return;
  setPrintMenu(false);
  const { title, html } = await setlistDoc(sl, b.dataset.print === "charts");
  printDoc(html, title);
});

// ======================================================= playing a setlist
async function openSetSong(sid, i) {
  if (!setlists.some((x) => x.id === sid)) await refreshSetlists();
  const sl = setlists.find((x) => x.id === sid), it = sl?.items[i];
  if (!it) { location.hash = sl ? `#/setlist/${sid}` : "#/"; return; }
  if (!librarySongs.length) await refreshLibrary();
  await openSong(it.song, { sid, i, semis: it.semis || 0 });
}

function renderSetBar() {
  const bar = $("#setBar"), ctx = state.setCtx;
  const sl = ctx && setlists.find((x) => x.id === ctx.sid), it = sl?.items[ctx.i];
  if (!it || it.song !== state.song?.id) { bar.classList.add("hidden"); bar.innerHTML = ""; return; }
  const i = ctx.i, prev = sl.items[i - 1], next = sl.items[i + 1];
  bar.style.setProperty("--c", sectionColor(it.section));
  bar.innerHTML = `
    <a class="sb-set" href="#/setlist/${sl.id}" title="Back to the setlist">${ICON_LIST}<span>${esc(sl.name)}</span></a>
    <span class="sb-pos">Song ${i + 1} of ${sl.items.length}</span>
    ${it.section ? `<span class="sec-chip" style="--c:${sectionColor(it.section)}">${esc(it.section)}</span>` : ""}
    <span class="sb-key">Key <b>${esc(keyLabel(state.song, state.semis))}</b></span>
    <span class="sb-nav">
      ${prev ? `<a class="sb-btn" href="#/setlist/${sl.id}/${i - 1}" title="${esc(`Previous: ${songName(prev.song)}`)}">‹ Prev</a>` : `<span class="sb-btn off">‹ Prev</span>`}
      ${next ? `<a class="sb-btn next" href="#/setlist/${sl.id}/${i + 1}"><span>Next: <b>${esc(songName(next.song))}</b> · ${esc(keyLabel(songById(next.song), next.semis))}</span> ›</a>`
             : `<span class="sb-btn off">End of setlist</span>`}
    </span>`;
  bar.classList.remove("hidden");
}

// transposing a song while playing it from a setlist sets its key in that setlist
function onSemisChange() {
  const ctx = state.setCtx, sl = ctx && setlists.find((x) => x.id === ctx.sid), it = sl?.items[ctx.i];
  if (!it || it.song !== state.song?.id) return;
  it.semis = state.semis;
  ctx.semis = state.semis;
  saveSet(sl, 400);
  renderSetBar();
}

// "Add to setlist" in the player
function renderAddSetMenu() {
  const id = state.song?.id;
  const rows = [...setlists].sort(bySetOrder).map((x) => {
    const has = x.items.some((it) => it.song === id);
    return `<button type="button" role="menuitem" data-sid="${x.id}"${has ? ' data-has="1"' : ""}><b>${esc(x.name)}</b><small>${has
      ? "✓ Already in it · open the setlist" : esc([fmtDate(x.date), plural(x.items.length, "song")].filter(Boolean).join(" · "))}</small></button>`;
  }).join("");
  $("#addSetMenu").innerHTML = `<p class="menu-head">Add in ${esc(keyLabel(state.song, state.semis))} to</p>${rows}
    <button type="button" role="menuitem" data-sid="__new"><b>+ New setlist</b><small>Start a new lineup with this song</small></button>`;
}
const addSetMenu = makeMenu("#addSetWrap", "#addSetBtn", "#addSetMenu", renderAddSetMenu);
$("#addSetMenu").addEventListener("click", async (e) => {
  const b = e.target.closest("[data-sid]");
  if (!b || !state.song) return;
  addSetMenu(false);
  const id = state.song.id, key = keyLabel(state.song, state.semis);
  const item = { song: id, semis: state.semis, section: lastSection(id) };
  if (b.dataset.sid === "__new") {
    try {
      const sl = await newSetlist([item]);
      toast(`Added to a new setlist in ${key}`, { label: "Name it", run: () => { focusSetName = true; location.hash = `#/setlist/${sl.id}`; } });
    } catch { toast("Couldn't make the setlist. Is the server running?"); }
    return;
  }
  const sl = setlists.find((x) => x.id === b.dataset.sid);
  if (!sl) return;
  if (b.dataset.has) { location.hash = `#/setlist/${sl.id}`; return; }
  sl.items.push(item);
  saveSet(sl, 0);
  renderSetNav();
  toast(`Added to “${sl.name}” in ${key}`, { label: "Open", href: `#/setlist/${sl.id}` });
});

// ======================================================= start
refreshSetlists().finally(route);
