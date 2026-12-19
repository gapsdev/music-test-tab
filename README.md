# Chord Finder

A local, Moises-style practice app: paste a YouTube link or drop a video/audio file and get

- **Chords synced to playback**: big "now / next" display, guitar chord diagram, a scrolling chord lane, and a bar-by-bar chord chart (click any beat to jump there)
- **Key, BPM, time signature**, plus **transpose** (±11 semitones) and a **Simple / With 7ths** toggle
- **Track separation**: vocals, guitar, piano, bass, drums, other (or 4 tracks), each with **mute / solo / volume**, plus quick presets (No vocals, Vocals only, No guitar, No drums, No bass, Bass only)
- **Bass tab**: the bass line transcribed from the separated bass track into tablature that follows playback, with a choice of tuning (standard, half step down, drop D, 5-string) and hand position (key root on the A string, on the lowest string, or open strings)
- **Metronome** that clicks on the song's own detected beats, so it stays with the band when the tempo drifts: accented beat 1, click volume, half time (beats 1 & 3), and an optional one-bar count-in before playback
- **Export chords** (button above the player) as a printable PDF chord chart with chord diagrams, plain text, ChordPro for chord-sheet apps (OnSong, SongbookPro), or a timed CSV list. Exports follow the current transpose and Simple / With 7ths setting
- **Setlists** for a service or gig: songs in lineup order (drag to reorder), each with a category (Opening, Praise, Worship, Offering, Special, Closing, or your own) and the key you'll play it in. Play through the set with Prev / Next (transposing a song there changes its key in the setlist), or print the lineup on its own or followed by every song's chord chart in its setlist key
- **Speed control** (0.5×–1.25×) without changing pitch
- A **library** of everything you've analyzed

## Run

```bash
./start.sh
```

Then open http://localhost:8770. The first run sets everything up. The separation model (~80 MB) downloads the first time you separate a song.

Keyboard: `Space` play/pause, `←` / `→` jump 5 s, `M` metronome on/off.

## How it works

| Step | Tool |
|---|---|
| YouTube download | yt-dlp (≤480p H.264 video + AAC audio) |
| Chords | madmom CNN + CRF chord recognizer (major/minor), run in parallel chunks; 7ths added from deep-chroma, re-checked on the instrumental stems once they exist |
| Beats / downbeats / BPM | madmom RNN + DBN downbeat tracker |
| Key | madmom CNN key recognizer |
| Stems | Demucs `htdemucs_6s` / `htdemucs` (Apple GPU via MPS) |
| Bass tab | madmom RNN note onsets + pYIN pitch on the bass stem; frets chosen in the browser for the tuning and hand position you pick |
| Metronome | Web Audio clicks scheduled against the playing track's clock, corrected for the browser's audio start-up delay |
| Export | Built in the browser from the same beat grid as the on-screen chart; each beat gets the chord that covers most of it. The PDF opens the print dialog (choose "Save as PDF") |

A 4-minute song takes about 1 minute for chords and 2–3 more for stems. You can start playing along as soon as the chords are ready. Everything is stored under `data/` (setlists in `data/setlists.json`).

Use it for your own practice with music you have the right to use.
