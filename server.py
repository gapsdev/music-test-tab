"""Chord Finder: paste a YouTube link or upload a file, get synced chords and separated stems."""
from __future__ import annotations

import json
import os
import re
import threading
import time
import traceback
import uuid
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from fastapi import FastAPI, File, Form, HTTPException, UploadFile
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

import analysis

ROOT = Path(__file__).parent
DATA = Path(os.environ.get("CHORD_FINDER_DATA") or ROOT / "data")   # override to run a test copy
DATA.mkdir(parents=True, exist_ok=True)

app = FastAPI(title="Chord Finder")


@app.middleware("http")
async def no_stale_app(request, call_next):
    """Always revalidate the app's own HTML/JS/CSS so updates show up without a hard refresh."""
    resp = await call_next(request)
    if request.url.path == "/" or request.url.path.startswith("/static/"):
        resp.headers["Cache-Control"] = "no-cache"
    return resp
chord_queue = ThreadPoolExecutor(max_workers=1)
stem_queue = ThreadPoolExecutor(max_workers=1)
lock = threading.Lock()

BASS_VERSION = 3   # bump to re-transcribe existing songs after the bass method changes
YOUTUBE_RE = re.compile(r"^https?://(www\.|m\.|music\.)?(youtube\.com|youtu\.be)/", re.I)


# ---------------------------------------------------------------- metadata store

def meta_path(song_id: str) -> Path:
    return DATA / song_id / "meta.json"


def load(song_id: str) -> dict:
    p = meta_path(song_id)
    if not p.exists():
        raise HTTPException(404, "Song not found")
    return json.loads(p.read_text())


def save(song_id: str, **changes) -> dict:
    with lock:
        p = meta_path(song_id)
        meta = json.loads(p.read_text()) if p.exists() else {}
        meta.update(changes)
        tmp = p.with_suffix(".tmp")
        tmp.write_text(json.dumps(meta))
        tmp.replace(p)
        return meta


def reporter(song_id: str, field: str, lo: float, hi: float):
    last = [0.0]

    def report(frac: float, stage: str):
        now = time.time()
        if now - last[0] < 0.4 and frac < 1:
            return
        last[0] = now
        save(song_id, **{field: round(lo + (hi - lo) * max(0.0, min(1.0, frac)), 3),
                         f"{field}_stage": stage})
    return report


# ---------------------------------------------------------------- jobs

def chord_job(song_id: str, url: str | None, upload_name: str | None):
    folder = DATA / song_id
    try:
        save(song_id, status="processing", progress_stage="Getting video info" if url else "Reading file")
        if url:
            info = analysis.download_youtube(url, folder, reporter(song_id, "progress", 0.0, 0.3))
            save(song_id, title=info["title"], artist=info["artist"], thumbnail=info["thumbnail"])
            source = folder / info["source_file"]
        else:
            source = folder / upload_name
        media = analysis.prepare_media(folder, source, reporter(song_id, "progress", 0.3, 0.4))
        save(song_id, duration=media["duration"], has_video=media["has_video"])
        result = analysis.detect(folder, reporter(song_id, "progress", 0.4, 1.0))
        save(song_id, status="ready", progress=1.0, progress_stage="Done", **result)
        source.unlink(missing_ok=True)
        meta = load(song_id)
        if meta.get("stems_mode") in analysis.STEM_MODELS:
            save(song_id, stems_status="queued")
            stem_queue.submit(stem_job, song_id)
        else:
            analysis.cleanup(folder)
    except Exception as e:  # noqa: BLE001
        traceback.print_exc()
        save(song_id, status="error", error=str(e).splitlines()[-1][:300] if str(e) else "Failed")


def stem_job(song_id: str):
    folder = DATA / song_id
    try:
        meta = load(song_id)
        save(song_id, stems_status="processing", stems_progress=0.0)
        names = analysis.separate(folder, meta["stems_mode"], reporter(song_id, "stems_progress", 0.0, 1.0))
        chords = load(song_id).get("chords") or []
        try:
            analysis.refine_with_stems(folder, chords)
        except Exception:  # noqa: BLE001
            traceback.print_exc()
        save(song_id, stems_status="ready", stems=names, stems_progress=1.0, chords=chords,
             bass_status="queued" if "bass" in names else "none")
    except Exception as e:  # noqa: BLE001
        traceback.print_exc()
        save(song_id, stems_status="error", stems_error=str(e)[:300])
        return
    finally:
        analysis.cleanup(folder)
    if "bass" in names:
        bass_job(song_id)


def bass_job(song_id: str):
    try:
        save(song_id, bass_status="processing", bass_progress=0.0)
        notes = analysis.transcribe_bass(DATA / song_id, reporter(song_id, "bass_progress", 0.0, 1.0))
        save(song_id, bass_status="ready", bass_tab=notes, bass_version=BASS_VERSION, bass_progress=1.0)
    except Exception as e:  # noqa: BLE001
        traceback.print_exc()
        save(song_id, bass_status="error", bass_error=str(e)[:300])


def resume_unfinished():
    """Re-queue jobs interrupted by a server restart."""
    for p in DATA.glob("*/meta.json"):
        meta = json.loads(p.read_text())
        sid = meta["id"]
        if meta.get("status") in ("queued", "processing"):
            upload = meta.get("upload_name")
            if meta.get("url") or (upload and (DATA / sid / upload).exists()):
                save(sid, status="queued", progress=0.0, progress_stage="Waiting in line")
                chord_queue.submit(chord_job, sid, meta.get("url"), upload)
            else:
                save(sid, status="error", error="Interrupted — please add the song again")
        elif meta.get("status") == "ready" and meta.get("stems_status") in ("queued", "processing"):
            if (DATA / sid / "stereo.wav").exists():
                save(sid, stems_status="queued")
                stem_queue.submit(stem_job, sid)
            else:
                save(sid, stems_status="error", stems_error="Interrupted")
        elif (meta.get("stems_status") == "ready" and "bass" in (meta.get("stems") or [])
              and (meta.get("bass_status") != "ready" or meta.get("bass_version") != BASS_VERSION)):
            save(sid, bass_status="queued")      # songs separated before bass tab existed, or interrupted
            stem_queue.submit(bass_job, sid)


resume_unfinished()


# ---------------------------------------------------------------- API

@app.post("/api/songs")
async def add_song(url: str = Form(""), stems: str = Form("6"), file: UploadFile | None = File(None)):
    url = url.strip()
    if not url and not file:
        raise HTTPException(400, "Paste a YouTube link or choose a file")
    if url and not YOUTUBE_RE.match(url):
        raise HTTPException(400, "That doesn't look like a YouTube link")
    song_id = uuid.uuid4().hex[:12]
    folder = DATA / song_id
    folder.mkdir()
    upload_name = None
    title = "Loading…"
    if file and not url:
        ext = Path(file.filename or "upload").suffix.lower() or ".bin"
        upload_name = "upload" + ext
        with open(folder / upload_name, "wb") as f:
            while chunk := await file.read(1 << 20):
                f.write(chunk)
        title = Path(file.filename or "Uploaded file").stem
    save(song_id, id=song_id, title=title, artist="", source="youtube" if url else "upload",
         url=url or None, upload_name=upload_name, created=time.time(), status="queued", progress=0.0,
         progress_stage="Waiting in line", stems_mode=stems if stems in analysis.STEM_MODELS else "none",
         stems_status="none" if stems not in analysis.STEM_MODELS else "waiting")
    chord_queue.submit(chord_job, song_id, url or None, upload_name)
    return {"id": song_id}


@app.get("/api/songs")
def list_songs():
    songs = []
    for p in DATA.glob("*/meta.json"):
        m = json.loads(p.read_text())
        songs.append({k: m.get(k) for k in ("id", "title", "artist", "status", "progress", "thumbnail",
                                            "created", "key", "bpm", "duration", "stems_status")})
    songs.sort(key=lambda s: s.get("created") or 0, reverse=True)
    return songs


@app.get("/api/songs/{song_id}")
def get_song(song_id: str):
    return load(song_id)


@app.delete("/api/songs/{song_id}")
def delete_song(song_id: str):
    load(song_id)
    analysis.remove(DATA / song_id)
    with set_lock:                                   # take it out of any setlists too
        sets = read_setlists()
        if any(it["song"] == song_id for x in sets for it in x["items"]):
            for x in sets:
                x["items"] = [it for it in x["items"] if it["song"] != song_id]
            write_setlists(sets)
    return {"ok": True}


# ---------------------------------------------------------------- setlists
# All setlists live in data/setlists.json:
# [{id, name, date, items: [{song, semis, section}], created, updated}]

SETLISTS = DATA / "setlists.json"
set_lock = threading.Lock()


class SetItem(BaseModel):
    song: str = Field(pattern=r"^\w{1,32}$")
    semis: int = Field(0, ge=-11, le=11)          # the key it's played in for this lineup
    section: str = Field("", max_length=40)       # its category in the lineup, e.g. Praise, Worship


class SetlistIn(BaseModel):
    name: str = Field("New setlist", max_length=120)
    date: str = Field("", pattern=r"^(\d{4}-\d{2}-\d{2})?$")
    items: list[SetItem] = Field(default_factory=list, max_length=300)


def read_setlists() -> list[dict]:
    try:
        return json.loads(SETLISTS.read_text())
    except FileNotFoundError:
        return []


def write_setlists(sets: list[dict]):
    tmp = SETLISTS.with_suffix(".tmp")
    tmp.write_text(json.dumps(sets))
    tmp.replace(SETLISTS)


def setlist_fields(body: SetlistIn) -> dict:
    return {"name": body.name.strip() or "Untitled setlist", "date": body.date,
            "items": [{"song": it.song, "semis": it.semis, "section": it.section.strip()} for it in body.items]}


@app.get("/api/setlists")
def list_setlists():
    return read_setlists()


@app.post("/api/setlists")
def create_setlist(body: SetlistIn):
    now = time.time()
    new = {"id": uuid.uuid4().hex[:12], **setlist_fields(body), "created": now, "updated": now}
    with set_lock:
        write_setlists(read_setlists() + [new])
    return new


@app.put("/api/setlists/{set_id}")
def update_setlist(set_id: str, body: SetlistIn):
    with set_lock:
        sets = read_setlists()
        found = next((x for x in sets if x["id"] == set_id), None)
        if found is None:
            raise HTTPException(404, "Setlist not found")
        found.update(setlist_fields(body), updated=time.time())
        write_setlists(sets)
    return found


@app.delete("/api/setlists/{set_id}")
def delete_setlist(set_id: str):
    with set_lock:
        sets = read_setlists()
        keep = [x for x in sets if x["id"] != set_id]
        if len(keep) == len(sets):
            raise HTTPException(404, "Setlist not found")
        write_setlists(keep)
    return {"ok": True}


app.mount("/media", StaticFiles(directory=DATA), name="media")
app.mount("/static", StaticFiles(directory=ROOT / "web"), name="static")


@app.get("/")
def index():
    return FileResponse(ROOT / "web" / "index.html")
