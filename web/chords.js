// Chord naming, transposition and guitar diagrams.
const Chords = (() => {
  const SHARP = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
  const FLAT = ["C", "Db", "D", "Eb", "E", "F", "Gb", "G", "Ab", "A", "Bb", "B"];
  const IDX = { C: 0, "C#": 1, Db: 1, D: 2, "D#": 3, Eb: 3, E: 4, F: 5, "F#": 6, Gb: 6,
                G: 7, "G#": 8, Ab: 8, A: 9, "A#": 10, Bb: 10, B: 11 };
  const mod = (n) => ((n % 12) + 12) % 12;

  function parse(label) {
    if (!label || label === "N") return null;
    const m = label.match(/^([A-G][#b]?)(.*)$/);
    return m ? { root: IDX[m[1]], suffix: m[2] } : null;
  }

  function key(keyLabel, semis) {
    if (!keyLabel) return null;
    const [n, mode] = keyLabel.split(" ");
    const root = mod(IDX[n] + semis);
    const flat = mode === "minor" ? [2, 7, 0, 5, 10, 3].includes(root) : [5, 10, 3, 8, 1, 6].includes(root);
    return { root, mode, flat, name: (flat ? FLAT : SHARP)[root] + (mode === "minor" ? " minor" : " major") };
  }

  function name(label, semis, flat) {
    const c = parse(label);
    if (!c) return "N.C.";
    return (flat ? FLAT : SHARP)[mod(c.root + semis)] + c.suffix;
  }

  // ---- color per root, used in the timeline
  function color(label) {
    const c = parse(label);
    if (!c) return "hsl(220 8% 30%)";
    const h = (c.root * 30 + 18) % 360;
    return c.suffix.startsWith("m") && !c.suffix.startsWith("maj") ? `hsl(${h} 45% 40%)` : `hsl(${h} 62% 50%)`;
  }

  // ---- guitar shapes: strings low E → high e, -1 = muted
  const OPEN = {
    C: [-1, 3, 2, 0, 1, 0], Cmaj7: [-1, 3, 2, 0, 0, 0], C7: [-1, 3, 2, 3, 1, 0],
    D: [-1, -1, 0, 2, 3, 2], Dm: [-1, -1, 0, 2, 3, 1], D7: [-1, -1, 0, 2, 1, 2], Dmaj7: [-1, -1, 0, 2, 2, 2], Dm7: [-1, -1, 0, 2, 1, 1],
    E: [0, 2, 2, 1, 0, 0], Em: [0, 2, 2, 0, 0, 0], E7: [0, 2, 0, 1, 0, 0], Emaj7: [0, 2, 1, 1, 0, 0], Em7: [0, 2, 0, 0, 0, 0],
    G: [3, 2, 0, 0, 0, 3], G7: [3, 2, 0, 0, 0, 1], Gmaj7: [3, 2, 0, 0, 0, 2],
    A: [-1, 0, 2, 2, 2, 0], Am: [-1, 0, 2, 2, 1, 0], A7: [-1, 0, 2, 0, 2, 0], Amaj7: [-1, 0, 2, 1, 2, 0], Am7: [-1, 0, 2, 0, 1, 0],
    Fmaj7: [-1, -1, 3, 2, 1, 0], B7: [-1, 2, 1, 2, 0, 2],
  };
  const E_SHAPE = { "": [0, 2, 2, 1, 0, 0], m: [0, 2, 2, 0, 0, 0], 7: [0, 2, 0, 1, 0, 0], maj7: [0, 2, 1, 1, 0, 0], m7: [0, 2, 0, 0, 0, 0] };
  const A_SHAPE = { "": [-1, 0, 2, 2, 2, 0], m: [-1, 0, 2, 2, 1, 0], 7: [-1, 0, 2, 0, 2, 0], maj7: [-1, 0, 2, 1, 2, 0], m7: [-1, 0, 2, 0, 1, 0] };

  function shape(label, semis) {
    const c = parse(label);
    if (!c) return null;
    const root = mod(c.root + semis);
    const sharpName = SHARP[root] + c.suffix;
    if (OPEN[sharpName]) return { frets: OPEN[sharpName], barre: null };
    const suffix = E_SHAPE[c.suffix] ? c.suffix : (c.suffix.startsWith("m") && !c.suffix.startsWith("maj") ? "m" : "");
    const f = mod(root - 4) || 12, a = mod(root - 9) || 12;
    if (f <= a) return { frets: E_SHAPE[suffix].map((x) => x + f), barre: { fret: f, from: 0 } };
    return { frets: A_SHAPE[suffix].map((x) => (x < 0 ? -1 : x + a)), barre: { fret: a, from: 1 } };
  }

  function diagram(label, semis) {
    const s = shape(label, semis);
    if (!s) return `<div class="diag-empty">No chord</div>`;
    const fretted = s.frets.filter((x) => x > 0);
    const max = Math.max(...fretted, 0);
    const base = max <= 4 ? 1 : Math.min(...fretted);
    const W = 150, H = 180, L = 26, T = 34, sw = 20, fh = 28, nf = 5;
    let g = "";
    // frets
    for (let i = 0; i <= nf; i++) {
      const y = T + i * fh;
      g += `<line x1="${L}" y1="${y}" x2="${L + 5 * sw}" y2="${y}" stroke="currentColor" stroke-opacity=".35" stroke-width="${i === 0 && base === 1 ? 5 : 1.2}"/>`;
    }
    // strings
    for (let i = 0; i < 6; i++) {
      const x = L + i * sw;
      g += `<line x1="${x}" y1="${T}" x2="${x}" y2="${T + nf * fh}" stroke="currentColor" stroke-opacity=".55" stroke-width="1.2"/>`;
    }
    if (base > 1) g += `<text x="${L - 9}" y="${T + fh * 0.62}" text-anchor="end" font-size="12" fill="currentColor" opacity=".7">${base}fr</text>`;
    if (s.barre) {
      const y = T + (s.barre.fret - base + 0.5) * fh;
      const x1 = L + s.barre.from * sw, x2 = L + 5 * sw;
      g += `<rect x="${x1 - 8}" y="${y - 8}" width="${x2 - x1 + 16}" height="16" rx="8" fill="var(--accent)"/>`;
    }
    s.frets.forEach((fr, i) => {
      const x = L + i * sw;
      if (fr < 0) g += `<text x="${x}" y="${T - 10}" text-anchor="middle" font-size="13" fill="currentColor" opacity=".6">×</text>`;
      else if (fr === 0) g += `<circle cx="${x}" cy="${T - 14}" r="4.5" fill="none" stroke="currentColor" stroke-opacity=".7" stroke-width="1.5"/>`;
      else if (!(s.barre && fr === s.barre.fret && i >= s.barre.from)) {
        g += `<circle cx="${x}" cy="${T + (fr - base + 0.5) * fh}" r="8" fill="var(--accent)"/>`;
      }
    });
    return `<svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}">${g}</svg>`;
  }

  return { parse, key, name, color, diagram };
})();
