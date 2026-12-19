"""Audio analysis: download/convert media, detect chords, beats, key, and split stems."""
from __future__ import annotations

import json
import shutil
import subprocess
from pathlib import Path
from typing import Callable

import numpy as np

Progress = Callable[[float, str], None]

NOTE_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"]
NOTE_INDEX = {n: i for i, n in enumerate(NOTE_NAMES)}
NOTE_INDEX.update({"Db": 1, "Eb": 3, "Gb": 6, "Ab": 8, "Bb": 10})


# ---------------------------------------------------------------- media helpers

def run(cmd: list[str]) -> None:
    proc = subprocess.run(cmd, capture_output=True, text=True)
    if proc.returncode != 0:
        raise RuntimeError(f"{cmd[0]} failed: {proc.stderr[-800:]}")


def probe(path: Path) -> dict:
    out = subprocess.run(
        ["ffprobe", "-v", "error", "-show_streams", "-show_format", "-of", "json", str(path)],
        capture_output=True, text=True,
    )
    if out.returncode != 0:
        raise RuntimeError("Could not read this file. Is it an audio or video file?")
    return json.loads(out.stdout)


def download_youtube(url: str, folder: Path, progress: Progress) -> dict:
    import yt_dlp

    def hook(d):
        if d.get("status") == "downloading":
            total = d.get("total_bytes") or d.get("total_bytes_estimate") or 0
            if total:
                progress(d.get("downloaded_bytes", 0) / total, "Downloading from YouTube")

    opts = {
        # H.264 video (plays everywhere) up to 480p + AAC audio
        "format": "bv*[height<=480][vcodec^=avc1]+ba[ext=m4a]/b[height<=480][ext=mp4]/bv*[height<=480]+ba/b",
        "outtmpl": str(folder / "source.%(ext)s"),
        "merge_output_format": "mp4",
        "noplaylist": True,
        "quiet": True,
        "no_warnings": True,
        "noprogress": True,
        "progress_hooks": [hook],
        "js_runtimes": {"node": {}, "deno": {}},
    }
    with yt_dlp.YoutubeDL(opts) as ydl:
        info = ydl.extract_info(url, download=True)
    files = sorted(folder.glob("source.*"))
    if not files:
        raise RuntimeError("Download failed")
    return {
        "title": info.get("title") or "YouTube video",
        "artist": info.get("artist") or info.get("uploader") or "",
        "thumbnail": info.get("thumbnail"),
        "source_file": files[0].name,
    }


def prepare_media(folder: Path, source: Path, progress: Progress) -> dict:
    """Make mix.m4a (playback), analysis.wav (mono), stereo.wav (for Demucs), video.mp4 (if any)."""
    info = probe(source)
    streams = info.get("streams", [])
    has_audio = any(s.get("codec_type") == "audio" for s in streams)
    video = [s for s in streams if s.get("codec_type") == "video"
             and not s.get("disposition", {}).get("attached_pic")]
    if not has_audio:
        raise RuntimeError("This file has no audio track")
    duration = float(info.get("format", {}).get("duration") or 0)

    progress(0.1, "Preparing audio")
    run(["ffmpeg", "-y", "-v", "error", "-i", str(source), "-vn", "-ac", "2", "-ar", "44100",
         "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart", str(folder / "mix.m4a")])
    run(["ffmpeg", "-y", "-v", "error", "-i", str(source), "-vn", "-ac", "1", "-ar", "44100",
         str(folder / "analysis.wav")])
    run(["ffmpeg", "-y", "-v", "error", "-i", str(source), "-vn", "-ac", "2", "-ar", "44100",
         str(folder / "stereo.wav")])

    has_video = False
    if video:
        progress(0.6, "Preparing video")
        v = video[0]
        if source.suffix.lower() == ".mp4" and v.get("codec_name") == "h264":
            run(["ffmpeg", "-y", "-v", "error", "-i", str(source), "-an", "-c:v", "copy",
                 "-movflags", "+faststart", str(folder / "video.mp4")])
        else:
            run(["ffmpeg", "-y", "-v", "error", "-i", str(source), "-an", "-vf", "scale=-2:'min(480,ih)'",
                 "-c:v", "libx264", "-preset", "veryfast", "-crf", "26", "-pix_fmt", "yuv420p",
                 "-movflags", "+faststart", str(folder / "video.mp4")])
        has_video = True
    return {"duration": duration, "has_video": has_video}


# ---------------------------------------------------------------- chord analysis

def _chord_features_parallel(wav: str) -> np.ndarray:
    """Run madmom's CNN chord model on overlapping chunks in parallel (it is slow single-threaded)."""
    import os
    from concurrent.futures import ProcessPoolExecutor
    from madmom.audio.signal import Signal

    sig = np.asarray(Signal(wav, num_channels=1, sample_rate=44100))
    hop = 4410                     # CNN chord features run at 10 fps
    n_frames = int(np.ceil(len(sig) / hop))
    workers = max(1, min(8, (os.cpu_count() or 2)))
    if n_frames < 600 or workers == 1:
        from madmom.features.chords import CNNChordFeatureProcessor
        return CNNChordFeatureProcessor()(wav)
    pad = 40                       # 4 s of context on each side of a chunk
    bounds = np.linspace(0, n_frames, workers + 1).astype(int)
    jobs = []
    for a, b in zip(bounds[:-1], bounds[1:]):
        lo, hi = max(0, a - pad), min(n_frames, b + pad)
        jobs.append((sig[lo * hop: hi * hop], a - lo, b - a))
    with ProcessPoolExecutor(max_workers=workers) as ex:
        parts = list(ex.map(_cnn_chunk, jobs))
    return np.concatenate(parts)


def _cnn_chunk(job):
    from madmom.audio.signal import Signal
    from madmom.features.chords import CNNChordFeatureProcessor
    samples, skip, keep = job
    feats = CNNChordFeatureProcessor()(Signal(samples, sample_rate=44100))
    out = feats[skip: skip + keep]
    if len(out) < keep:            # pad the tail if the model returned a frame short
        out = np.concatenate([out, np.repeat(out[-1:], keep - len(out), axis=0)])
    return out


def _refine_sevenths(chroma: np.ndarray, chords: list[dict], fps: float = 10.0) -> None:
    """Conservatively add 7 / maj7 / m7 when the 7th is clearly present in the deep chroma."""
    times = np.arange(chroma.shape[0]) / fps
    for c in chords:
        c["ext"] = c["label"]
        if c["root"] is None or c["end"] - c["start"] < 0.8:
            continue
        sel = (times >= c["start"]) & (times < c["end"])
        if sel.sum() < 4:
            continue
        v = chroma[sel].mean(axis=0)
        r = c["root"]
        third = (r + (3 if c["quality"] == "min" else 4)) % 12
        fifth = (r + 7) % 12
        b7, M7 = (r + 10) % 12, (r + 11) % 12
        triad = min(v[r], v[third], v[fifth])
        others = [v[i] for i in range(12) if i not in (r, third, fifth, b7, M7)]
        noise = float(np.mean(others)) + 1e-6
        name = c["label"]
        if c["quality"] == "maj":
            if v[b7] > 0.45 * triad and v[b7] > 2.5 * noise and v[b7] > 1.5 * v[M7]:
                c["ext"] = name + "7"
            elif v[M7] > 0.45 * triad and v[M7] > 2.5 * noise and v[M7] > 1.5 * v[b7]:
                c["ext"] = name + "maj7"
        elif v[b7] > 0.45 * triad and v[b7] > 2.5 * noise:
            c["ext"] = name + "7"  # "Am" -> "Am7"


def detect(folder: Path, progress: Progress) -> dict:
    from madmom.audio.chroma import DeepChromaProcessor
    from madmom.features.chords import CRFChordRecognitionProcessor
    from madmom.features.downbeats import RNNDownBeatProcessor, DBNDownBeatTrackingProcessor
    from madmom.features.key import CNNKeyRecognitionProcessor, key_prediction_to_label

    wav = str(folder / "analysis.wav")

    progress(0.05, "Listening for chords")
    feats = _chord_features_parallel(wav)
    raw = CRFChordRecognitionProcessor()(feats)

    chords: list[dict] = []
    for start, end, lab in raw:
        lab = str(lab)
        if lab == "N":
            root, quality, label = None, "none", "N"
        else:
            note, quality = lab.split(":")
            root = NOTE_INDEX[note]
            label = NOTE_NAMES[root] + ("m" if quality == "min" else "")
        start, end = float(start), float(end)
        if chords and chords[-1]["label"] == label:
            chords[-1]["end"] = end
            continue
        chords.append({"start": round(start, 3), "end": round(end, 3), "label": label,
                       "root": root, "quality": quality})

    # absorb tiny blips (< 0.25 s) into the previous chord
    cleaned: list[dict] = []
    for c in chords:
        if cleaned and c["end"] - c["start"] < 0.25:
            cleaned[-1]["end"] = c["end"]
        elif cleaned and cleaned[-1]["label"] == c["label"]:
            cleaned[-1]["end"] = c["end"]
        else:
            cleaned.append(c)
    chords = cleaned

    progress(0.35, "Detecting 7th chords")
    try:
        _refine_sevenths(DeepChromaProcessor()(wav), chords)
    except Exception:
        for c in chords:
            c.setdefault("ext", c["label"])

    progress(0.5, "Finding the beat")
    act = RNNDownBeatProcessor()(wav)
    beats_raw = DBNDownBeatTrackingProcessor(beats_per_bar=[3, 4], fps=100)(act)
    beats = [{"t": round(float(t), 3), "n": int(n)} for t, n in beats_raw]
    bpm = 0.0
    beats_per_bar = 4
    if len(beats) > 2:
        bpm = round(60.0 / float(np.median(np.diff([b["t"] for b in beats]))), 1)
        beats_per_bar = int(max(b["n"] for b in beats))

    progress(0.85, "Finding the key")
    key = key_prediction_to_label(CNNKeyRecognitionProcessor()(wav))

    return {"chords": chords, "beats": beats, "bpm": bpm, "beats_per_bar": beats_per_bar, "key": str(key)}


# ---------------------------------------------------------------- stems

STEM_MODELS = {"6": "htdemucs_6s", "4": "htdemucs"}


def separate(folder: Path, mode: str, progress: Progress) -> list[str]:
    import soundfile as sf
    import torch
    import demucs.apply as dapply
    from demucs.pretrained import get_model

    model = get_model(STEM_MODELS[mode])
    model.eval()

    audio, sr = sf.read(str(folder / "stereo.wav"), dtype="float32", always_2d=True)
    wav = torch.from_numpy(audio.T.copy())
    ref = wav.mean(0)
    mean, std = ref.mean(), ref.std() + 1e-8
    wav = (wav - mean) / std

    class _Tqdm:  # demucs reports chunk progress through tqdm; route it to our progress bar
        @staticmethod
        def tqdm(iterable, **_):
            items = list(iterable)
            for i, it in enumerate(items):
                progress(i / max(1, len(items)), "Separating instruments")
                yield it

    dapply.tqdm = _Tqdm

    device = "mps" if torch.backends.mps.is_available() else "cpu"
    try:
        with torch.no_grad():
            out = dapply.apply_model(model, wav[None], device=device, shifts=0, split=True,
                                     overlap=0.25, progress=True)[0]
    except Exception:
        device = "cpu"
        with torch.no_grad():
            out = dapply.apply_model(model, wav[None], device=device, shifts=0, split=True,
                                     overlap=0.25, progress=True)[0]
    out = out * std + mean

    # instrumental harmony (no vocals / drums) for a cleaner 7th-chord check
    harm = [src for src, n in zip(out, model.sources) if n not in ("vocals", "drums")]
    if harm:
        acc = torch.stack(harm).sum(0).mean(0).cpu().numpy()
        sf.write(str(folder / "accomp.wav"), acc, sr)

    progress(0.97, "Saving tracks")
    stems_dir = folder / "stems"
    stems_dir.mkdir(exist_ok=True)
    from concurrent.futures import ThreadPoolExecutor

    def encode(item):
        src, name = item
        tmp = stems_dir / f"{name}.wav"
        sf.write(str(tmp), src.cpu().numpy().T, sr)
        run(["ffmpeg", "-y", "-v", "error", "-i", str(tmp), "-c:a", "aac", "-b:a", "160k",
             "-movflags", "+faststart", str(stems_dir / f"{name}.m4a")])
        tmp.unlink()
        return name

    with ThreadPoolExecutor(max_workers=6) as ex:
        return list(ex.map(encode, zip(out, model.sources)))


def refine_with_stems(folder: Path, chords: list[dict]) -> None:
    """Redo the 7th-chord check on the instrumental stems, where the vocal melody can't fool it."""
    from madmom.audio.chroma import DeepChromaProcessor

    acc = folder / "accomp.wav"
    if acc.exists() and chords:
        _refine_sevenths(DeepChromaProcessor()(str(acc)), chords)


def cleanup(folder: Path) -> None:
    for name in ("stereo.wav", "accomp.wav"):
        p = folder / name
        if p.exists():
            p.unlink()


def remove(folder: Path) -> None:
    shutil.rmtree(folder, ignore_errors=True)


# ---------------------------------------------------------------- bass transcription
#
# Note starts come from madmom's trained onset detector, pitch from pYIN with a short
# (93 ms) window so fast notes resolve. Extra rules handle legato lines (pitch changes
# without a new pluck), notes that fade in after a rest, and drum hits leaking into the
# bass stem (a "re-pluck" only counts if the note's own harmonics jump).
# On a synthetic benchmark with exact ground truth (incl. Demucs separation): note F1 0.94
# vs 0.41 for the previous pitch-change-only approach.
# Fret positions are chosen in the browser, per tuning/hand position.

_BASS_SR, _BASS_HOP = 11025, 128
_BASS_FMIN, _BASS_FMAX = 30.0, 420.0          # B0 (5-string) .. ~G#4


def _pyin_chunk(y: np.ndarray):
    import librosa
    f0, _, vprob = librosa.pyin(y, fmin=_BASS_FMIN, fmax=_BASS_FMAX, sr=_BASS_SR, frame_length=1024,
                                hop_length=_BASS_HOP, fill_na=np.nan, center=True)
    return f0, vprob


def _bass_pitch(y: np.ndarray):
    """pYIN pitch track (MIDI, voicing prob) of the bass, split across CPU cores."""
    import os
    from concurrent.futures import ProcessPoolExecutor

    n_frames = 1 + len(y) // _BASS_HOP
    workers = max(1, min(8, os.cpu_count() or 2))
    pad = 64
    bounds = np.linspace(0, n_frames, workers + 1).astype(int)
    jobs, cuts = [], []
    for a, b in zip(bounds[:-1], bounds[1:]):
        lo, hi = max(0, a - pad), min(n_frames, b + pad)
        jobs.append(y[lo * _BASS_HOP: hi * _BASS_HOP])
        cuts.append((a - lo, b - a))
    with ProcessPoolExecutor(max_workers=workers) as ex:
        parts = list(ex.map(_pyin_chunk, jobs))
    f0s, probs = [], []
    for (f0, vp), (skip, keep) in zip(parts, cuts):
        f0, vp = f0[skip: skip + keep], vp[skip: skip + keep]
        if len(f0) < keep:
            f0 = np.concatenate([f0, np.full(keep - len(f0), np.nan)])
            vp = np.concatenate([vp, np.zeros(keep - len(vp))])
        f0s.append(f0); probs.append(vp)
    f0, vp = np.concatenate(f0s), np.concatenate(probs)
    with np.errstate(divide="ignore", invalid="ignore"):
        return 69 + 12 * np.log2(f0 / 440.0), vp


def _bass_onsets(y44: np.ndarray) -> list[float]:
    from madmom.audio.signal import Signal
    from madmom.features.onsets import RNNOnsetProcessor, OnsetPeakPickingProcessor

    act = RNNOnsetProcessor()(Signal(y44.astype(np.float32), sample_rate=44100, num_channels=1))
    peaks = OnsetPeakPickingProcessor(fps=100, threshold=0.18, pre_max=0.03, post_max=0.03, combine=0.04)(act)
    return sorted(float(t) for t in peaks)


_POST_FPS, _POST_MIDI0 = 22050 / 256, 21      # basic-pitch posteriorgram layout


def _post_pick(post, a: float, b: float, mp: int | None) -> int | None:
    """Settle a note's pitch with basic-pitch's note likelihoods (if available)."""
    i0, i1 = int((a + 0.02) * _POST_FPS), int(min(b, a + 0.3) * _POST_FPS)
    if post is None or i1 <= i0:
        return mp
    P = post[i0:i1].mean(axis=0)
    lo, hi = 23 - _POST_MIDI0, 65 - _POST_MIDI0
    P = np.where((np.arange(len(P)) >= lo) & (np.arange(len(P)) < hi), P, 0)
    best = int(np.argmax(P)); pmax = float(P[best])
    at = lambda m: float(P[m - _POST_MIDI0]) if 0 <= m - _POST_MIDI0 < len(P) else 0.0
    if mp is not None:
        if pmax < 0.15 or at(mp) >= 0.6 * pmax:
            return mp                                   # agree, or basic-pitch has no opinion
        for alt in (mp + 12, mp - 12):
            if at(alt) >= 0.6 * pmax:
                return alt                              # octave slip in the pitch track
        return best + _POST_MIDI0 if pmax >= 0.35 else mp
    return best + _POST_MIDI0 if pmax >= 0.3 else None


def bass_notes(y44: np.ndarray, progress: Progress | None = None, post=None,
               octave_cut_guard: bool = True) -> list[dict]:
    """Monophonic bass transcription -> [{t, d, midi}] (true pitch, no octave folding).

    post: optional basic-pitch note posteriorgram (frames x 88) used to settle doubtful pitches.
    """
    import librosa

    say = progress or (lambda f, s: None)
    hop = _BASS_HOP / _BASS_SR
    y11 = librosa.resample(y44, orig_sr=44100, target_sr=_BASS_SR)
    say(0.1, "Tracking bass pitch")
    midi, vprob = _bass_pitch(y11)
    rms = librosa.feature.rms(y=y11, frame_length=1024, hop_length=_BASS_HOP)[0]
    n = min(len(midi), len(rms))
    midi, vprob, rms = midi[:n], vprob[:n], rms[:n]
    floor = max(0.02 * np.percentile(rms, 99), 1e-4)
    voiced = ~np.isnan(midi) & (vprob > 0.2) & (rms > floor)
    say(0.6, "Finding bass note starts")
    ons = _bass_onsets(y44)

    # notes that fade in after a rest (no pluck)
    st = int(0.08 / hop)
    rest = int(0.1 / hop)
    i = 1
    while i < n - st:
        if voiced[i] and not voiced[max(0, i - rest):i].any() and voiced[i:i + st].all():
            t = i * hop
            if not any(abs(t - o) < 0.08 for o in ons):
                ons.append(t)
            i += st
        i += 1
    ons.sort()

    # legato: a new pitch that holds for 80 ms inside a segment starts a new note
    rounded = np.where(voiced, np.round(np.nan_to_num(midi)), -1)
    bounds = ons + [n * hop]
    cuts: list[float] = []
    for a, b in zip(bounds[:-1], bounds[1:]):
        k, k1, cur = int((a + 0.03) / hop), int(b / hop), None
        while k < k1 - st:
            w = rounded[k:k + st]
            if w[0] >= 0 and (w == w[0]).all():
                if cur is None:
                    cur = w[0]
                elif abs(w[0] - cur) >= 1 and not (octave_cut_guard and abs(w[0] - cur) == 12):
                    cuts.append(k * hop); cur = w[0]; k += st; continue
            k += 1
    cut_set = set(cuts)
    starts = sorted(ons + cuts) + [n * hop]

    def harm_db(a0: float, b0: float, f0: float) -> float:
        seg = y11[max(0, int(a0 * _BASS_SR)): max(0, int(b0 * _BASS_SR))]
        if len(seg) < 64:
            return -120.0
        spec = np.abs(np.fft.rfft(seg * np.hanning(len(seg)), n=8192))
        fr = np.fft.rfftfreq(8192, 1 / _BASS_SR)
        e = sum(spec[(fr > k * f0 * 0.97) & (fr < k * f0 * 1.03)].sum() ** 2 for k in range(1, 7))
        return 10 * np.log10(e + 1e-12)

    say(0.8, "Writing bass notes")
    notes: list[dict] = []
    for a, b in zip(starts[:-1], starts[1:]):
        skip = 0.0 if a in cut_set else 0.03
        i0, i1 = int((a + skip) / hop), int(min(b, a + 0.35) / hop)
        if i1 - i0 < 3:
            i1 = min(n, i0 + 3)
        ok = voiced[i0:i1]
        mp = int(np.round(np.median(midi[i0:i1][ok]))) if ok.size and ok.mean() >= 0.3 and ok.sum() >= 2 else None
        m = _post_pick(post, a, b, mp) if post is not None else mp
        if m is None:
            continue
        prev = notes[-1] if notes else None
        if prev and prev["midi"] == m and prev["t"] + prev["d"] >= a - 0.03:
            f0 = 440 * 2 ** ((m - 69) / 12)
            if harm_db(a + 0.005, a + 0.075, f0) - harm_db(a - 0.085, a - 0.015, f0) < 1.0:
                prev["d"] = round(float(prev["d"] + (b - a)), 3)      # same note still ringing
                continue
        j0, j1 = int(a / hop), min(n, int(b / hop))
        peak = rms[j0:j1].max() if j1 > j0 else 0
        below = np.nonzero(rms[j0:j1] < max(floor, peak * 0.12))[0]
        below = below[below > 2]
        end = a + (below[0] * hop if len(below) else (b - a))
        notes.append({"t": round(float(a), 3), "d": round(float(max(0.05, end - a)), 3), "midi": m})
    out: list[dict] = []
    for nt in notes:
        if out and nt["midi"] == out[-1]["midi"] and nt["t"] - out[-1]["t"] < 0.06:
            continue
        out.append(nt)
    return out


def transcribe_bass(folder: Path, progress: Progress | None = None) -> list[dict]:
    """Bass notes from the separated bass stem."""
    import soundfile as sf

    src = folder / "stems" / "bass.m4a"
    if not src.exists():
        return []
    tmp = folder / "bass_tab.wav"
    run(["ffmpeg", "-y", "-v", "error", "-i", str(src), "-ac", "1", "-ar", "44100", str(tmp)])
    try:
        y, _ = sf.read(str(tmp), dtype="float32")
    finally:
        tmp.unlink(missing_ok=True)
    return bass_notes(y, progress)
