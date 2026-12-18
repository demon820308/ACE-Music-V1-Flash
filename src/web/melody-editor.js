// Full-featured Piano Roll Melody & Chord Editor with lossless ABC parser/serializer,
// Web Audio synth (vocal + instrument + chord backing + metronome), QWERTY & Web MIDI live recording.
import { showDialog, triggerDownload } from "/core.js";
import { t } from "/i18n.js";

const TICKS_PER_BEAT = 8; // L:1/32 => quarter note = 8 ticks
const MIN_MIDI = 36;      // C2
const MAX_MIDI = 96;      // C7
const BLACK_KEYS = new Set([1, 3, 6, 8, 10]);
const NOTE_NAMES = ["C", "C#", "D", "Eb", "E", "F", "F#", "G", "Ab", "A", "Bb", "B"];
const LETTERS = ["C", "D", "E", "F", "G", "A", "B"];
const LETTER_SEMI = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };

// Key signature accidentals (letter -> -1 | 0 | 1)
const KEY_SIGS = (() => {
  const sharpOrder = ["F", "C", "G", "D", "A", "E", "B"];
  const flatOrder = ["B", "E", "A", "D", "G", "C", "F"];
  const make = (n) => {
    const m = { C: 0, D: 0, E: 0, F: 0, G: 0, A: 0, B: 0 };
    if (n > 0) for (let i = 0; i < n; i++) m[sharpOrder[i]] = 1;
    if (n < 0) for (let i = 0; i < -n; i++) m[flatOrder[i]] = -1;
    return m;
  };
  const majors = {
    C: 0, G: 1, D: 2, A: 3, E: 4, B: 5, "F#": 6, "C#": 7,
    F: -1, Bb: -2, Eb: -3, Ab: -4, Db: -5, Gb: -6, Cb: -7,
  };
  const minors = {
    A: 0, E: 1, B: 2, "F#": 3, "C#": 4, "G#": 5, "D#": 6, "A#": 7,
    D: -1, G: -2, C: -3, F: -4, Bb: -5, Eb: -6, Ab: -7,
  };
  const out = {};
  for (const [k, n] of Object.entries(majors)) out[k.toLowerCase()] = make(n);
  for (const [k, n] of Object.entries(minors)) out[(k + "m").toLowerCase()] = make(n);
  return out;
})();

function getKeyAccidentals(keyStr) {
  const raw = String(keyStr || "C").trim();
  const m = raw.match(/^([A-Ga-g])([#b]?)\s*(m|min|minor|maj|major)?/i);
  if (!m) return KEY_SIGS.c;
  const tonic = m[1].toUpperCase() + (m[2] || "");
  const isMin = m[3] && /^m(in|$)/i.test(m[3]);
  return KEY_SIGS[(tonic + (isMin ? "m" : "")).toLowerCase()] || KEY_SIGS.c;
}

export function parseMeter(meterStr) {
  const m = String(meterStr || "4/4").trim().match(/^(\d+)\s*\/\s*(\d+)$/);
  if (!m) return { num: 4, den: 4, barTicks: 32, beatsPerBar: 4, beatTicks: 8 };
  const num = Math.max(1, Math.min(12, Number(m[1])));
  const den = [2, 4, 8, 16].includes(Number(m[2])) ? Number(m[2]) : 4;
  const barTicks = Math.max(8, Math.round((num * 32) / den));
  const beatTicks = den === 8 && num % 3 === 0 ? 12 : Math.round(32 / den);
  const beatsPerBar = Math.max(1, Math.round(barTicks / beatTicks));
  return { num, den, barTicks, beatsPerBar, beatTicks };
}

function parseUnitLen(lStr) {
  const m = String(lStr || "1/32").trim().match(/^(\d+)\s*\/\s*(\d+)$/);
  if (!m) return 1; // in 1/32 ticks
  return (Number(m[1]) / Number(m[2])) * 32;
}

function parseDurFactor(str) {
  if (!str) return 1;
  if (str === "/") return 0.5;
  if (/^\/+$/.test(str)) return 1 / Math.pow(2, str.length);
  const m = str.match(/^(\d*)(?:\/(\d*))?$/);
  if (!m) return 1;
  const num = m[1] ? Number(m[1]) : 1;
  if (str.includes("/")) {
    const den = m[2] ? Number(m[2]) : 2;
    return den ? num / den : num;
  }
  return num;
}

function formatDurTicks(ticks) {
  const n = Math.max(1, Math.round(ticks));
  return n === 1 ? "" : String(n);
}

function midiToAbcPitch(midi, keyAcc, barAcc) {
  const pc = ((midi % 12) + 12) % 12;
  const oct = Math.floor(midi / 12) - 1; // MIDI 60 -> C4

  // Prefer a natural diatonic spelling in the current key if possible
  let chosenLetter = null;
  let chosenAcc = 0;
  for (const l of LETTERS) {
    const kAcc = keyAcc[l] || 0;
    if (((LETTER_SEMI[l] + kAcc) % 12 + 12) % 12 === pc) {
      chosenLetter = l;
      chosenAcc = kAcc;
      break;
    }
  }
  if (!chosenLetter) {
    const prefersFlat = Object.values(keyAcc).some((v) => v < 0);
    const mapSharp = ["C", "C", "D", "D", "E", "F", "F", "G", "G", "A", "A", "B"];
    const mapFlat = ["C", "D", "D", "E", "E", "F", "G", "G", "A", "A", "B", "B"];
    chosenLetter = prefersFlat ? mapFlat[pc] : mapSharp[pc];
    const diff = ((pc - LETTER_SEMI[chosenLetter] + 18) % 12) - 6;
    chosenAcc = diff;
  }

  // Adjust octave if Cb/B# wrapped across octave boundary
  let letterOct = oct;
  const rawMidi = (letterOct + 1) * 12 + LETTER_SEMI[chosenLetter] + chosenAcc;
  if (rawMidi - midi >= 6) letterOct -= 1;
  else if (midi - rawMidi >= 6) letterOct += 1;

  const accKey = `${chosenLetter}${letterOct}`;
  const curAcc = barAcc.has(accKey) ? barAcc.get(accKey) : (keyAcc[chosenLetter] || 0);
  let prefix = "";
  if (chosenAcc !== curAcc) {
    if (chosenAcc === 0) prefix = "=";
    else if (chosenAcc === 1) prefix = "^";
    else if (chosenAcc === 2) prefix = "^^";
    else if (chosenAcc === -1) prefix = "_";
    else if (chosenAcc === -2) prefix = "__";
    barAcc.set(accKey, chosenAcc);
  }

  let body = chosenLetter;
  if (letterOct >= 5) {
    body = chosenLetter.toLowerCase() + "'".repeat(letterOct - 5);
  } else if (letterOct < 4) {
    body = chosenLetter + ",".repeat(4 - letterOct);
  }
  return prefix + body;
}

function titleCaseSection(name) {
  return String(name || "")
    .trim()
    .replace(/^[-_\s]+|[-_\s]+$/g, "")
    .replace(/\b[a-z]/g, (c) => c.toUpperCase());
}

/**
 * Parse ABC text (including acemusic.exe V: Vocal / V: Ins dual-track ABC) into editable model.
 */
export function parseAbcToModel(abcText) {
  const model = {
    title: "",
    meter: "4/4",
    bpm: 100,
    key: "C",
    notes: [],     // { id, track: 'vocal'|'ins', midi, start, duration }
    chords: [],    // { id, tick, name }
    sections: [],  // { id, bar, name }
    totalBars: 16,
  };
  if (!abcText || !abcText.trim()) return model;

  let nextId = 1;
  let unitTicks = 1; // L:1/32 => 1
  let meterInfo = parseMeter("4/4");
  let keyAcc = getKeyAccidentals("C");

  const lines = String(abcText).replace(/\r\n/g, "\n").split("\n");
  let currentTrack = "vocal";
  const trackTick = { vocal: 0, ins: 0 };
  const openTies = { vocal: new Map(), ins: new Map() }; // midi -> note
  let lastPendingSection = null;
  const seenSections = new Set();

  const normalizeVoice = (vStr) => {
    const s = vStr.trim().toLowerCase();
    if (/^(ins|inst|instrument|piano|acc|melody2|2)\b/.test(s)) return "ins";
    return "vocal";
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    // Section comment: % intro, % verse, % chorus...
    if (line.startsWith("%")) {
      const comment = line.replace(/^%+\s*/, "").trim();
      if (comment && !/^%/.test(comment) && comment.length <= 40) {
        lastPendingSection = titleCaseSection(comment);
      }
      continue;
    }

    // Header fields
    const hdr = line.match(/^([A-Za-z]):\s*(.*)$/);
    if (hdr) {
      const k = hdr[1];
      const v = hdr[2].trim();
      if (k === "T") model.title = v;
      else if (k === "M") {
        model.meter = v === "C" ? "4/4" : v === "C|" ? "2/2" : v;
        meterInfo = parseMeter(model.meter);
      } else if (k === "L") {
        unitTicks = parseUnitLen(v);
      } else if (k === "Q") {
        const qm = v.match(/(?:(\d+)\s*\/\s*(\d+)\s*=\s*)?(\d+(?:\.\d+)?)/);
        if (qm) {
          const val = Number(qm[3]);
          if (Number.isFinite(val) && val > 20 && val < 320) model.bpm = Math.round(val);
        }
      } else if (k === "K") {
        model.key = v.split(/\s+/)[0] || "C";
        keyAcc = getKeyAccidentals(model.key);
      } else if (k === "V") {
        currentTrack = normalizeVoice(v);
      }
      continue;
    }

    // Music line
    if (lastPendingSection) {
      const barIdx = Math.round(Math.max(trackTick.vocal, trackTick.ins) / meterInfo.barTicks);
      const secKey = `${barIdx}:${lastPendingSection.toLowerCase()}`;
      if (!seenSections.has(secKey)) {
        seenSections.add(secKey);
        model.sections.push({ id: nextId++, bar: barIdx, name: lastPendingSection });
      }
      lastPendingSection = null;
    }

    // Strip inline comments
    const clean = line.replace(/%.*$/, "");
    let i = 0;
    let barAcc = new Map();
    const curTies = openTies[currentTrack];

    while (i < clean.length) {
      const ch = clean[i];
      if (/\s/.test(ch)) { i++; continue; }

      // Barline
      if (ch === "|" || ch === ":" || (ch === "[" && (clean[i + 1] === "|" || clean[i + 1] === ":"))) {
        while (i < clean.length && /[|:\]12]/.test(clean[i])) i++;
        barAcc = new Map();
        // Snap lightly if within 1 tick of bar boundary
        const rem = trackTick[currentTrack] % meterInfo.barTicks;
        if (rem !== 0 && (rem <= 1 || meterInfo.barTicks - rem <= 1)) {
          trackTick[currentTrack] = Math.round(trackTick[currentTrack] / meterInfo.barTicks) * meterInfo.barTicks;
        }
        continue;
      }

      // Chord symbol "..."
      if (ch === '"') {
        const end = clean.indexOf('"', i + 1);
        if (end > i) {
          const chordName = clean.slice(i + 1, end).trim();
          if (chordName && !/^[_^<>@]/.test(chordName)) {
            const t = Math.round(trackTick[currentTrack]);
            const existing = model.chords.find((c) => Math.abs(c.tick - t) <= 1);
            if (!existing) {
              model.chords.push({ id: nextId++, tick: t, name: chordName });
            }
          }
          i = end + 1;
          continue;
        }
        i++;
        continue;
      }

      // Inline field [K:...] [M:...] [Q:...]
      if (ch === "[" && /[A-Za-z]:/.test(clean.slice(i + 1, i + 3))) {
        const end = clean.indexOf("]", i + 1);
        if (end > i) {
          const inner = clean.slice(i + 1, end);
          const fk = inner[0];
          const fv = inner.slice(2).trim();
          if (fk === "K") { model.key = fv.split(/\s+/)[0] || model.key; keyAcc = getKeyAccidentals(model.key); }
          if (fk === "M") { model.meter = fv; meterInfo = parseMeter(fv); }
          i = end + 1;
          continue;
        }
      }

      // Decoration !...! or +...+
      if (ch === "!" || ch === "+") {
        const end = clean.indexOf(ch, i + 1);
        i = end > i ? end + 1 : i + 1;
        continue;
      }

      // Multi-measure rest Z or Z4
      if (ch === "Z" || ch === "X") {
        i++;
        let numStr = "";
        while (i < clean.length && /\d/.test(clean[i])) numStr += clean[i++];
        const bars = numStr ? Number(numStr) : 1;
        trackTick[currentTrack] += bars * meterInfo.barTicks;
        curTies.clear();
        continue;
      }

      // Rest z or x
      if (ch === "z" || ch === "x") {
        i++;
        let durStr = "";
        while (i < clean.length && /[\d/]/.test(clean[i])) durStr += clean[i++];
        const dur = Math.max(1, Math.round(parseDurFactor(durStr) * unitTicks));
        trackTick[currentTrack] += dur;
        curTies.clear();
        continue;
      }

      // Chord group [ceg]4
      if (ch === "[") {
        i++;
        const groupMidis = [];
        let maxDur = 0;
        while (i < clean.length && clean[i] !== "]") {
          const parsed = readSingleNote(clean, i, keyAcc, barAcc, unitTicks);
          if (parsed) {
            groupMidis.push(parsed);
            if (parsed.dur > maxDur) maxDur = parsed.dur;
            i = parsed.nextIdx;
          } else {
            i++;
          }
        }
        if (clean[i] === "]") i++;
        let grpDurStr = "";
        while (i < clean.length && /[\d/]/.test(clean[i])) grpDurStr += clean[i++];
        const grpFactor = grpDurStr ? parseDurFactor(grpDurStr) : 1;
        const hasTie = clean[i] === "-";
        if (hasTie) i++;
        const stepDur = Math.max(1, Math.round((maxDur || unitTicks) * grpFactor));
        const start = Math.round(trackTick[currentTrack]);
        for (const p of groupMidis) {
          const noteDur = Math.max(1, Math.round(p.dur * grpFactor));
          const tied = curTies.get(p.midi);
          if (tied && Math.abs(tied.start + tied.duration - start) <= 1) {
            tied.duration += noteDur;
            if (!hasTie && !p.tie) curTies.delete(p.midi);
          } else {
            const n = { id: nextId++, track: currentTrack, midi: p.midi, start, duration: noteDur };
            model.notes.push(n);
            if (hasTie || p.tie) curTies.set(p.midi, n);
          }
        }
        trackTick[currentTrack] += stepDur;
        continue;
      }

      // Single note
      const parsed = readSingleNote(clean, i, keyAcc, barAcc, unitTicks);
      if (parsed) {
        const start = Math.round(trackTick[currentTrack]);
        const tied = curTies.get(parsed.midi);
        if (tied && Math.abs(tied.start + tied.duration - start) <= 1) {
          tied.duration += parsed.dur;
          if (!parsed.tie) curTies.delete(parsed.midi);
        } else {
          const n = { id: nextId++, track: currentTrack, midi: parsed.midi, start, duration: parsed.dur };
          model.notes.push(n);
          if (parsed.tie) curTies.set(parsed.midi, n);
        }
        trackTick[currentTrack] += parsed.dur;
        i = parsed.nextIdx;
        continue;
      }

      i++;
    }
  }

  const maxTick = Math.max(
    trackTick.vocal,
    trackTick.ins,
    ...model.notes.map((n) => n.start + n.duration),
    ...model.chords.map((c) => c.tick + meterInfo.barTicks),
    meterInfo.barTicks * 8
  );
  model.totalBars = Math.max(8, Math.ceil(maxTick / meterInfo.barTicks));
  model.chords.sort((a, b) => a.tick - b.tick);
  model.sections.sort((a, b) => a.bar - b.bar);
  return model;
}

function readSingleNote(str, idx, keyAcc, barAcc, unitTicks) {
  let i = idx;
  let acc = null;
  if (str[i] === "^") {
    i++;
    if (str[i] === "^") { acc = 2; i++; } else acc = 1;
  } else if (str[i] === "_") {
    i++;
    if (str[i] === "_") { acc = -2; i++; } else acc = -1;
  } else if (str[i] === "=") {
    acc = 0; i++;
  }
  const ch = str[i];
  if (!ch || !/[A-Ga-g]/.test(ch)) return null;
  i++;
  const isLower = ch >= "a" && ch <= "g";
  const letter = ch.toUpperCase();
  let oct = isLower ? 5 : 4;
  while (i < str.length && (str[i] === "'" || str[i] === ",")) {
    if (str[i] === "'") oct++;
    else oct--;
    i++;
  }
  const accKey = `${letter}${oct}`;
  let finalAcc;
  if (acc !== null) {
    barAcc.set(accKey, acc);
    finalAcc = acc;
  } else if (barAcc.has(accKey)) {
    finalAcc = barAcc.get(accKey);
  } else {
    finalAcc = keyAcc[letter] || 0;
  }
  const midi = Math.max(24, Math.min(108, (oct + 1) * 12 + LETTER_SEMI[letter] + finalAcc));

  let durStr = "";
  while (i < str.length && /[\d/]/.test(str[i])) durStr += str[i++];
  const dur = Math.max(1, Math.round(parseDurFactor(durStr) * unitTicks));
  let tie = false;
  if (str[i] === "-") { tie = true; i++; }
  return { midi, dur, tie, nextIdx: i };
}

/**
 * Serialize edited model back to clean dual-track ABC compatible with acemusic.exe.
 */
export function serializeModelToAbc(model) {
  const meterInfo = parseMeter(model.meter || "4/4");
  const barTicks = meterInfo.barTicks;
  const key = model.key || "C";
  const keyAcc = getKeyAccidentals(key);
  const bpm = Math.max(40, Math.min(240, Math.round(model.bpm || 100)));

  const maxNoteEnd = model.notes.reduce((m, n) => Math.max(m, n.start + n.duration), 0);
  const maxChordEnd = model.chords.reduce((m, c) => Math.max(m, c.tick + barTicks), 0);
  const maxSecEnd = model.sections.reduce((m, s) => Math.max(m, (s.bar + 1) * barTicks), 0);
  const totalBars = Math.max(
    1,
    Math.ceil(Math.max(maxNoteEnd, maxChordEnd, maxSecEnd, barTicks) / barTicks)
  );

  // Split notes across bar boundaries with tie flags
  const splitTrackBars = (trackName) => {
    const bars = Array.from({ length: totalBars }, () => []);
    const notes = model.notes
      .filter((n) => n.track === trackName && n.duration > 0)
      .sort((a, b) => a.start - b.start || a.midi - b.midi);

    for (const n of notes) {
      let cur = Math.max(0, Math.round(n.start));
      let rem = Math.max(1, Math.round(n.duration));
      while (rem > 0) {
        const barIdx = Math.floor(cur / barTicks);
        if (barIdx >= totalBars) break;
        const barEnd = (barIdx + 1) * barTicks;
        const segDur = Math.min(rem, barEnd - cur);
        const isTied = rem > segDur;
        bars[barIdx].push({
          midi: n.midi,
          offset: cur - barIdx * barTicks,
          dur: segDur,
          tie: isTied,
        });
        cur += segDur;
        rem -= segDur;
      }
    }
    return bars;
  };

  const vocalBars = splitTrackBars("vocal");
  const insBars = splitTrackBars("ins");
  const hasIns = model.notes.some((n) => n.track === "ins");

  const chordsByBar = Array.from({ length: totalBars }, () => []);
  for (const c of model.chords) {
    if (!c.name || !c.name.trim()) continue;
    const t = Math.max(0, Math.round(c.tick));
    const b = Math.floor(t / barTicks);
    if (b < totalBars) chordsByBar[b].push({ offset: t - b * barTicks, name: c.name.trim() });
  }
  chordsByBar.forEach((list) => list.sort((a, b) => a.offset - b.offset));

  const renderBar = (segs, chords) => {
    const barAcc = new Map();
    if (!segs.length && !chords.length) return null; // empty bar -> eligible for Z

    // Collect all event boundary offsets (note starts & chord offsets)
    const chordMap = new Map();
    for (const c of chords) {
      if (!chordMap.has(c.offset)) chordMap.set(c.offset, c.name);
    }

    // Split segments that cross an in-bar chord change so ties preserve exact duration
    const chordOffsets = Array.from(chordMap.keys()).sort((a, b) => a - b);
    const expandedSegs = [];
    for (const s of segs) {
      let curOff = s.offset;
      let curDur = s.dur;
      for (const co of chordOffsets) {
        if (co > curOff && co < curOff + curDur) {
          const part = co - curOff;
          expandedSegs.push({ midi: s.midi, offset: curOff, dur: part, tie: true });
          curOff = co;
          curDur -= part;
        }
      }
      expandedSegs.push({ midi: s.midi, offset: curOff, dur: curDur, tie: s.tie });
    }

    // Group simultaneous notes at same start offset
    const byStart = new Map();
    for (const s of expandedSegs) {
      if (!byStart.has(s.offset)) byStart.set(s.offset, []);
      byStart.get(s.offset).push(s);
    }

    const events = Array.from(new Set([...byStart.keys(), ...chordMap.keys()])).sort((a, b) => a - b);
    let out = "";
    let cursor = 0;

    for (let idx = 0; idx < events.length; idx++) {
      const pos = events[idx];
      if (pos > cursor) {
        out += `z${formatDurTicks(pos - cursor)}`;
        cursor = pos;
      }
      if (chordMap.has(pos)) {
        out += `"${chordMap.get(pos)}"`;
      }
      const group = byStart.get(pos);
      if (group && group.length) {
        const nextPos = idx + 1 < events.length ? events[idx + 1] : barTicks;
        // Step duration cannot exceed distance to next event so timeline stays aligned
        const rawDur = Math.max(...group.map((g) => g.dur));
        const dur = Math.max(1, Math.min(rawDur, Math.max(1, nextPos - cursor)));
        if (group.length === 1) {
          const g = group[0];
          out += midiToAbcPitch(g.midi, keyAcc, barAcc) + formatDurTicks(dur) + (g.tie ? "-" : "");
        } else {
          const pitches = group.map((g) => midiToAbcPitch(g.midi, keyAcc, barAcc) + (g.tie ? "-" : "")).join("");
          out += `[${pitches}]${formatDurTicks(dur)}`;
        }
        cursor += dur;
      }
    }
    if (cursor < barTicks) {
      out += `z${formatDurTicks(barTicks - cursor)}`;
    }
    return out;
  };

  const renderTrackChunk = (barsArr, chordsArr, startBar, endBar) => {
    const tokens = [];
    let b = startBar;
    while (b < endBar) {
      const rendered = renderBar(barsArr[b], chordsArr ? chordsArr[b] : []);
      if (rendered === null) {
        let run = 1;
        while (b + run < endBar && renderBar(barsArr[b + run], chordsArr ? chordsArr[b + run] : []) === null) {
          run++;
        }
        tokens.push(run === 1 ? "Z" : `Z${run}`);
        b += run;
      } else {
        tokens.push(rendered);
        b++;
      }
    }
    return tokens.join("|") + "|";
  };

  // Group output by sections and 4-bar chunks
  const sectionMap = new Map();
  for (const s of model.sections) {
    if (s.name && s.bar >= 0 && s.bar < totalBars) {
      sectionMap.set(s.bar, s.name.toLowerCase());
    }
  }

  const lines = [
    "X:1",
    `T:${model.title || ""}`,
    `M:${model.meter || "4/4"}`,
    "L:1/32",
    `Q:1/4=${bpm}`,
    'V: Vocal clef=treble name="Vocal Melody" snm="Vocal"',
  ];
  if (hasIns) lines.push('V: Ins clef=treble name="Ins Melody" snm="Inst."');
  lines.push(`K:${key}`);

  let b = 0;
  while (b < totalBars) {
    if (sectionMap.has(b)) {
      lines.push(`% ${sectionMap.get(b)}`);
    }
    let chunkEnd = Math.min(totalBars, b + 4);
    for (let k = b + 1; k < chunkEnd; k++) {
      if (sectionMap.has(k)) { chunkEnd = k; break; }
    }
    lines.push("V: Vocal");
    lines.push(renderTrackChunk(vocalBars, chordsByBar, b, chunkEnd));
    if (hasIns) {
      lines.push("V: Ins");
      lines.push(renderTrackChunk(insBars, null, b, chunkEnd));
    }
    b = chunkEnd;
  }
  return lines.join("\n");
}

// --- Chord Voicing Parser for Web Audio Backing ---
function chordToMidis(chordName) {
  const m = String(chordName || "").trim().match(/^([A-G])([#b]?)(.*?)(?:\/([A-G][#b]?))?$/i);
  if (!m) return [];
  const rootMap = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
  let root = rootMap[m[1].toUpperCase()];
  if (root === undefined) return [];
  if (m[2] === "#") root = (root + 1) % 12;
  if (m[2] === "b") root = (root + 11) % 12;

  const qual = (m[3] || "").toLowerCase();
  let intervals = [0, 4, 7];
  if (qual.startsWith("dim7")) intervals = [0, 3, 6, 9];
  else if (qual.startsWith("dim")) intervals = [0, 3, 6];
  else if (qual.startsWith("aug") || qual.startsWith("+")) intervals = [0, 4, 8];
  else if (qual.startsWith("sus2")) intervals = [0, 2, 7];
  else if (qual.startsWith("sus4") || qual.startsWith("sus")) intervals = [0, 5, 7];
  else if (/^m(?!aj)/.test(qual)) intervals = [0, 3, 7];

  if (qual.includes("maj7")) intervals.push(11);
  else if (qual.includes("7") && !qual.includes("dim7")) intervals.push(10);
  else if (qual.includes("6")) intervals.push(9);
  if (qual.includes("add9") || qual.includes("9")) intervals.push(14);

  const base = 48 + root; // C3..B3
  const notes = intervals.map((iv) => base + iv);
  if (m[4]) {
    let bass = rootMap[m[4][0].toUpperCase()];
    if (bass !== undefined) {
      if (m[4][1] === "#") bass = (bass + 1) % 12;
      if (m[4][1] === "b") bass = (bass + 11) % 12;
      notes.unshift(36 + bass);
    }
  }
  return notes;
}

// --- QWERTY Keyboard Mapping (2 octaves) ---
const QWERTY_MAP = {
  z: 0, s: 1, x: 2, d: 3, c: 4, v: 5, g: 6, b: 7, h: 8, n: 9, j: 10, m: 11,
  q: 12, "2": 13, w: 14, "3": 15, e: 16, r: 17, "5": 18, t: 19, "6": 20, y: 21, "7": 22, u: 23, i: 24,
};

/**
 * MelodyEditor: Interactive online-parity Piano Roll + Chord Track + Synth + Live Recorder.
 */
export class MelodyEditor {
  constructor(rootEl, opts = {}) {
    this.root = rootEl;
    this.opts = opts;
    this.model = parseAbcToModel("");
    this.activeTrack = "vocal"; // 'vocal' | 'ins'
    this.showVocal = true;
    this.showIns = true;
    this.chordBacking = true;
    this.metronome = false;
    this.qwertyEnabled = false;
    this.qwertyBaseOctave = 4; // C4 = 60
    this.quantize = 4; // 4 ticks = 1/8 note

    this.selectedIds = new Set();
    this.history = [];
    this.future = [];

    // Viewport state
    this.pxPerTick = 7.5;
    this.rowH = 16;
    this.scrollX = 0;
    this.scrollY = (MAX_MIDI - 78) * 16; // center around C5

    // Playback & Recording state
    this.playTick = 0;
    this.isPlaying = false;
    this.isRecording = false;
    this.audioCtx = null;
    this.rafId = null;
    this.lastFrameTime = 0;
    this.scheduledUpToTick = -1;
    this.activeVoices = new Map();
    this.recordingLiveNotes = new Map(); // midi -> note obj
    this.midiAccess = null;
    this.midiInputCount = 0;

    // Interaction state
    this.dragState = null;
    this.marquee = null;
    this.hoverInfo = null;
    this.inlineEditor = null;

    this._buildDom();
    this._bindEvents();
    this._initWebMidi();
  }

  _buildDom() {
    this.root.innerHTML = `
      <div class="me-shell">
        <div class="me-top-bar" data-me="top-bar">
          <div class="me-top-left">
            <button type="button" class="me-icon-btn" data-me="btn-menu" title="${t("me.menu_title")}">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M4 7h16M4 12h16M4 17h16"/></svg>
            </button>
            <button type="button" class="me-icon-btn" data-me="btn-help" title="${t("me.help_title")}">
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M9.5 9.5a2.5 2.5 0 0 1 4.5 1.5c0 1.5-2 2-2 3.5"/><circle cx="12" cy="17.5" r=".6" fill="currentColor"/></svg>
            </button>
            <span class="me-title" data-me="title">${t("me.untitled")}</span>
            <span class="me-key-badge" data-me="key-badge" title="${t("me.key_title")}">C</span>
          </div>
          <div class="me-top-right">
            <button type="button" class="me-icon-btn" data-me="btn-undo" title="${t("me.undo")}">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 14 4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 5.5 5.5 5.5 5.5 0 0 1-5.5 5.5H11"/></svg>
            </button>
            <button type="button" class="me-icon-btn" data-me="btn-redo" title="${t("me.redo")}">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m15 14 5-5-5-5"/><path d="M20 9H9.5A5.5 5.5 0 0 0 4 14.5 5.5 5.5 0 0 0 9.5 20H13"/></svg>
            </button>
            <button type="button" class="me-icon-btn" data-me="btn-fullscreen" title="${t("me.fullscreen")}">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7"/></svg>
            </button>
            <button type="button" class="me-icon-btn" data-me="btn-close" title="${t("me.close")}">
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>
            </button>
          </div>
        </div>

        <div class="me-workspace" dir="ltr">
          <div class="me-header-row">
            <div class="me-track-controls">
              <button type="button" class="me-track-btn active vocal" data-me="track-vocal" title="${t("me.track_vocal")}">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 10v1a7 7 0 0 0 14 0v-1M12 18v3M8 21h8"/></svg>
              </button>
              <button type="button" class="me-track-btn ins" data-me="track-ins" title="${t("me.track_ins")}">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M8 4v9M12 4v9M16 4v9"/></svg>
              </button>
            </div>
            <div class="me-ruler-wrap" data-me="ruler-wrap">
              <canvas class="me-ruler-canvas" data-me="ruler-canvas"></canvas>
            </div>
          </div>

          <div class="me-body-row">
            <div class="me-piano-wrap" data-me="piano-wrap">
              <canvas class="me-piano-canvas" data-me="piano-canvas"></canvas>
            </div>
            <div class="me-grid-wrap" data-me="grid-wrap">
              <canvas class="me-grid-canvas" data-me="grid-canvas"></canvas>
              <button type="button" class="me-fab-note" data-me="fab-note" title="${t("me.note_tools")}">
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg>
              </button>
              <div class="me-popover me-fab-menu" data-me="fab-menu" hidden>
                <div class="me-pop-title">${t("me.quantize")}</div>
                <div class="me-pop-row" data-me="quantize-btns">
                  <button type="button" class="me-pop-chip" data-q="8">1/4</button>
                  <button type="button" class="me-pop-chip active" data-q="4">1/8</button>
                  <button type="button" class="me-pop-chip" data-q="2">1/16</button>
                  <button type="button" class="me-pop-chip" data-q="1">1/32</button>
                </div>
                <div class="me-pop-title">${t("me.transpose")}</div>
                <div class="me-pop-row">
                  <button type="button" class="me-pop-chip" data-shift="-12">${t("me.oct_down")}</button>
                  <button type="button" class="me-pop-chip" data-shift="-1">-1</button>
                  <button type="button" class="me-pop-chip" data-shift="1">+1</button>
                  <button type="button" class="me-pop-chip" data-shift="12">${t("me.oct_up")}</button>
                </div>
                <div class="me-pop-sep"></div>
                <button type="button" class="me-pop-item" data-me="act-add-bars">${t("me.add_bars")}</button>
                <button type="button" class="me-pop-item danger" data-me="act-clear-track">${t("me.clear_track")}</button>
              </div>
            </div>
          </div>

          <div class="me-qwerty-bar" data-me="qwerty-bar" hidden>
            <span>${t("me.qwerty_on", { oct: '<strong data-me="qwerty-oct">C4–C6</strong>' })}</span>
            <code>Z–M</code> ${t("me.qwerty_low", { keys: "<code>S D G H J</code>" })} ·
            <code>Q–I</code> ${t("me.qwerty_high", { keys: "<code>2 3 5 6 7</code>" })} ·
            <code>[</code> / <code>]</code> ${t("me.qwerty_oct")}
            <span class="me-midi-tag" data-me="midi-tag"></span>
          </div>

          <div class="me-popover me-top-menu" data-me="top-menu" hidden>
            <button type="button" class="me-pop-item" data-me="act-import-abc">${t("me.import_abc")}</button>
            <button type="button" class="me-pop-item" data-me="act-export-abc">${t("me.export_abc")}</button>
            <div class="me-pop-sep"></div>
            <label class="me-pop-check"><input type="checkbox" data-me="chk-backing" checked> ${t("me.backing")}</label>
            <label class="me-pop-check"><input type="checkbox" data-me="chk-show-other" checked> ${t("me.show_other")}</label>
            <div class="me-pop-sep"></div>
            <div class="me-pop-meta" data-me="midi-status">${t("me.midi_checking")}</div>
          </div>

          <div class="me-popover me-help-pop" data-me="help-pop" hidden>
            <div class="me-pop-title">${t("me.help_title")}</div>
            <ul class="me-help-list">
              <li>${t("me.help_1")}</li>
              <li>${t("me.help_2")}</li>
              <li>${t("me.help_3")}</li>
              <li>${t("me.help_4")}</li>
              <li>${t("me.help_5")}</li>
              <li>${t("me.help_6")}</li>
              <li>${t("me.help_7")}</li>
            </ul>
          </div>
        </div>

        <div class="me-bottom-bar">
          <div class="me-bot-left">
            <div class="me-pill-group">
              <button type="button" class="me-pill-btn" data-me="btn-qwerty" title="${t("me.qwerty_btn_title")}">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="2" y="5" width="20" height="14" rx="2"/><path d="M6 9h.01M10 9h.01M14 9h.01M18 9h.01M8 13h8"/></svg>
                <span>${t("me.qwerty_btn")}</span>
              </button>
              <button type="button" class="me-pill-btn icon-only" data-me="btn-more" title="${t("me.more_title")}">···</button>
            </div>
            <span class="me-zoom-hint" data-me="status-hint"></span>
          </div>

          <div class="me-bot-center">
            <button type="button" class="me-trans-btn" data-me="btn-rewind" title="${t("me.rewind")}">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><path d="M6 5h2v14H6zm3.5 7 9.5 6.5v-13z"/></svg>
            </button>
            <button type="button" class="me-trans-btn rec" data-me="btn-rec" title="${t("me.rec_title")}">
              <span class="me-rec-dot"></span>
            </button>
            <button type="button" class="me-trans-btn play" data-me="btn-play" title="${t("me.play_title")}">
              <svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5.14v13.72a1 1 0 0 0 1.52.85l11-6.86a1 1 0 0 0 0-1.7l-11-6.86a1 1 0 0 0-1.52.85Z"/></svg>
            </button>
            <button type="button" class="me-trans-btn metro" data-me="btn-metro" title="${t("me.metro_title")}">
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 20 10.5 4h3L18 20Z"/><path d="M12 16 17 7"/><path d="M5 20h14"/></svg>
            </button>
          </div>

          <div class="me-bot-right">
            <div class="me-tempo-box">
              <input type="number" class="me-bpm-input" data-me="bpm-input" min="40" max="240" value="100" title="${t("me.bpm_title")}">
              <span class="me-bpm-unit">BPM</span>
              <span class="me-tempo-sep"></span>
              <select class="me-meter-select" data-me="meter-select" title="${t("me.meter_title")}">
                <option value="4/4">4/4</option>
                <option value="3/4">3/4</option>
                <option value="6/8">6/8</option>
                <option value="2/4">2/4</option>
              </select>
            </div>
            <button type="button" class="me-done-btn" data-me="btn-done">${t("me.done")}</button>
          </div>
        </div>
        <input type="file" accept=".abc,.txt" data-me="file-import" hidden>
      </div>
    `;

    this.el = (name) => this.root.querySelector(`[data-me="${name}"]`);
    this.rulerCanvas = this.el("ruler-canvas");
    this.pianoCanvas = this.el("piano-canvas");
    this.gridCanvas = this.el("grid-canvas");

    if (this.opts.embedded) {
      this.el("top-bar").hidden = true;
      this.el("btn-done").textContent = t("me.apply");
    }
  }

  _bindEvents() {
    // Resize observer
    this._ro = new ResizeObserver(() => this.resize());
    this._ro.observe(this.root);

    // Track switch
    this.el("track-vocal").onclick = () => this._setActiveTrack("vocal");
    this.el("track-ins").onclick = () => this._setActiveTrack("ins");

    // Top bar actions
    this.el("btn-close").onclick = () => { this.stop(); this.opts.onClose?.(); };
    this.el("btn-fullscreen").onclick = () => { this.opts.onToggleFullscreen?.(); setTimeout(() => this.resize(), 40); };
    this.el("btn-undo").onclick = () => this.undo();
    this.el("btn-redo").onclick = () => this.redo();
    this.el("btn-help").onclick = (e) => { e.stopPropagation(); this._togglePopover("help-pop"); };
    this.el("btn-menu").onclick = (e) => { e.stopPropagation(); this._togglePopover("top-menu"); };
    this.el("btn-more").onclick = (e) => { e.stopPropagation(); this._togglePopover("top-menu"); };
    this.el("fab-note").onclick = (e) => { e.stopPropagation(); this._togglePopover("fab-menu"); };

    // Key signature edit
    this.el("key-badge").onclick = async () => {
      const next = await showDialog({ title: t("me.dlg_key_title"), message: t("me.dlg_key_msg"), inputDefault: this.model.key || "C" });
      if (next && next.trim()) {
        this._pushHistory();
        this.model.key = next.trim();
        this.el("key-badge").textContent = this.model.key;
        this._notifyChange();
      }
    };

    // Quantize buttons
    this.el("quantize-btns").querySelectorAll("[data-q]").forEach((btn) => {
      btn.onclick = () => {
        this.quantize = Number(btn.dataset.q) || 4;
        this.el("quantize-btns").querySelectorAll("[data-q]").forEach((b) => b.classList.toggle("active", b === btn));
        this.draw();
      };
    });

    // Transpose buttons
    this.el("fab-menu").querySelectorAll("[data-shift]").forEach((btn) => {
      btn.onclick = () => {
        const delta = Number(btn.dataset.shift) || 0;
        if (!delta) return;
        this._pushHistory();
        const targets = this.selectedIds.size
          ? this.model.notes.filter((n) => this.selectedIds.has(n.id))
          : this.model.notes.filter((n) => n.track === this.activeTrack);
        targets.forEach((n) => { n.midi = Math.max(MIN_MIDI, Math.min(MAX_MIDI, n.midi + delta)); });
        this._notifyChange();
        this.draw();
      };
    });

    this.el("act-add-bars").onclick = () => {
      this.model.totalBars += 4;
      this._closePopovers();
      this.draw();
    };
    this.el("act-clear-track").onclick = () => {
      this._pushHistory();
      this.model.notes = this.model.notes.filter((n) => n.track !== this.activeTrack);
      this.selectedIds.clear();
      this._closePopovers();
      this._notifyChange();
      this.draw();
    };

    // Menu actions
    this.el("act-import-abc").onclick = () => { this._closePopovers(); this.el("file-import").click(); };
    this.el("file-import").onchange = async (e) => {
      const f = e.target.files?.[0];
      e.target.value = "";
      if (!f) return;
      const txt = await f.text();
      this.loadAbc(txt, f.name.replace(/\.abc$/i, ""));
      this._notifyChange();
    };
    this.el("act-export-abc").onclick = () => {
      this._closePopovers();
      const abc = this.getAbc();
      const blob = new Blob([abc], { type: "text/plain;charset=utf-8" });
      triggerDownload(blob, `${(this.model.title || "melody").replace(/[\\/:*?"<>|]/g, "_")}.abc`);
    };
    this.el("chk-backing").onchange = (e) => { this.chordBacking = e.target.checked; };
    this.el("chk-show-other").onchange = (e) => {
      this.showVocal = true;
      this.showIns = true;
      this._showOther = e.target.checked;
      this.draw();
    };
    this._showOther = true;

    // Transport controls
    this.el("btn-rewind").onclick = () => { this.playTick = 0; this.scrollX = 0; this.draw(); };
    this.el("btn-play").onclick = () => this.togglePlay();
    this.el("btn-rec").onclick = () => this.toggleRecord();
    this.el("btn-metro").onclick = () => {
      this.metronome = !this.metronome;
      this.el("btn-metro").classList.toggle("active", this.metronome);
    };
    this.el("btn-qwerty").onclick = () => {
      this.qwertyEnabled = !this.qwertyEnabled;
      this.el("btn-qwerty").classList.toggle("active", this.qwertyEnabled);
      this.el("qwerty-bar").hidden = !this.qwertyEnabled;
      setTimeout(() => this.resize(), 20);
    };

    // Tempo & Meter
    this.el("bpm-input").onchange = (e) => {
      const v = Math.max(40, Math.min(240, Math.round(Number(e.target.value) || 100)));
      e.target.value = String(v);
      this._pushHistory();
      this.model.bpm = v;
      this._notifyChange();
    };
    this.el("meter-select").onchange = (e) => {
      this._pushHistory();
      this.model.meter = e.target.value;
      this._notifyChange();
      this.draw();
    };

    // Done button
    this.el("btn-done").onclick = () => {
      this.stop();
      const abc = this.getAbc();
      this.opts.onDone?.(abc, this.model);
    };

    // Close popovers on outside click
    this._onDocClick = () => this._closePopovers();
    document.addEventListener("click", this._onDocClick);

    // Canvas events
    this._bindGridEvents();
    this._bindRulerEvents();
    this._bindPianoEvents();

    // Global keyboard shortcuts (active when editor is visible)
    this._onKeyDown = (e) => this._handleKeyDown(e);
    this._onKeyUp = (e) => this._handleKeyUp(e);
    window.addEventListener("keydown", this._onKeyDown);
    window.addEventListener("keyup", this._onKeyUp);
  }

  destroy() {
    this.stop();
    this._ro?.disconnect();
    document.removeEventListener("click", this._onDocClick);
    window.removeEventListener("keydown", this._onKeyDown);
    window.removeEventListener("keyup", this._onKeyUp);
  }

  _isVisible() {
    return this.root.offsetParent !== null && !this.root.closest("[hidden]");
  }

  _togglePopover(name) {
    const target = this.el(name);
    const wasHidden = target.hidden;
    this._closePopovers();
    target.hidden = !wasHidden;
  }

  _closePopovers() {
    ["top-menu", "fab-menu", "help-pop"].forEach((n) => {
      const el = this.el(n);
      if (el) el.hidden = true;
    });
  }

  _setActiveTrack(track) {
    this.activeTrack = track;
    this.el("track-vocal").classList.toggle("active", track === "vocal");
    this.el("track-ins").classList.toggle("active", track === "ins");
    this.selectedIds.clear();
    this.draw();
  }

  loadAbc(abcText, title = "") {
    this.stop();
    this.model = parseAbcToModel(abcText || "");
    if (title) this.model.title = title;
    this.selectedIds.clear();
    this.history = [];
    this.future = [];
    this.playTick = 0;
    this.scrollX = 0;

    this.el("title").textContent = this.model.title || t("me.edit_title");
    this.el("key-badge").textContent = this.model.key || "C";
    this.el("bpm-input").value = String(this.model.bpm || 100);
    const meterSel = this.el("meter-select");
    if (![...meterSel.options].some((o) => o.value === this.model.meter)) {
      const opt = document.createElement("option");
      opt.value = this.model.meter;
      opt.textContent = this.model.meter;
      meterSel.appendChild(opt);
    }
    meterSel.value = this.model.meter || "4/4";

    // Center vertical scroll on average note pitch
    if (this.model.notes.length) {
      const avg = this.model.notes.reduce((s, n) => s + n.midi, 0) / this.model.notes.length;
      const h = this.gridCanvas.clientHeight || 360;
      this.scrollY = Math.max(0, (MAX_MIDI - avg) * this.rowH - h * 0.45);
    } else {
      this.scrollY = (MAX_MIDI - 74) * this.rowH;
    }

    // Default active track: vocal if it has notes, else ins if only ins has notes
    const hasVocal = this.model.notes.some((n) => n.track === "vocal");
    const hasIns = this.model.notes.some((n) => n.track === "ins");
    this._setActiveTrack(!hasVocal && hasIns ? "ins" : "vocal");
    this._syncHistoryBtns();
    this.resize();
  }

  getAbc() {
    return serializeModelToAbc(this.model);
  }

  _pushHistory() {
    this.history.push(JSON.stringify(this.model));
    if (this.history.length > 60) this.history.shift();
    this.future = [];
    this._syncHistoryBtns();
  }

  _syncHistoryBtns() {
    this.el("btn-undo").disabled = this.history.length === 0;
    this.el("btn-redo").disabled = this.future.length === 0;
  }

  undo() {
    if (!this.history.length) return;
    this.future.push(JSON.stringify(this.model));
    this.model = JSON.parse(this.history.pop());
    this.selectedIds.clear();
    this._syncMetaUI();
    this._syncHistoryBtns();
    this._notifyChange();
    this.draw();
  }

  redo() {
    if (!this.future.length) return;
    this.history.push(JSON.stringify(this.model));
    this.model = JSON.parse(this.future.pop());
    this.selectedIds.clear();
    this._syncMetaUI();
    this._syncHistoryBtns();
    this._notifyChange();
    this.draw();
  }

  _syncMetaUI() {
    this.el("key-badge").textContent = this.model.key || "C";
    this.el("bpm-input").value = String(this.model.bpm || 100);
    this.el("meter-select").value = this.model.meter || "4/4";
  }

  _notifyChange() {
    this.opts.onChange?.(this.getAbc(), this.model);
  }

  _nextId() {
    let m = 1;
    for (const n of this.model.notes) if (n.id >= m) m = n.id + 1;
    for (const c of this.model.chords) if (c.id >= m) m = c.id + 1;
    for (const s of this.model.sections) if (s.id >= m) m = s.id + 1;
    return m;
  }

  // --- Coordinate helpers ---
  _tickToX(tick) { return tick * this.pxPerTick - this.scrollX; }
  _xToTick(x) { return (x + this.scrollX) / this.pxPerTick; }
  _midiToY(midi) { return (MAX_MIDI - midi) * this.rowH - this.scrollY; }
  _yToMidi(y) { return Math.max(MIN_MIDI, Math.min(MAX_MIDI, MAX_MIDI - Math.floor((y + this.scrollY) / this.rowH))); }
  _snap(tick) { return Math.max(0, Math.round(tick / this.quantize) * this.quantize); }

  _clampScroll() {
    const meterInfo = parseMeter(this.model.meter);
    const totalW = this.model.totalBars * meterInfo.barTicks * this.pxPerTick;
    const totalH = (MAX_MIDI - MIN_MIDI + 1) * this.rowH;
    const gw = this.gridCanvas.clientWidth || 600;
    const gh = this.gridCanvas.clientHeight || 300;
    this.scrollX = Math.max(0, Math.min(Math.max(0, totalW - gw + 80), this.scrollX));
    this.scrollY = Math.max(0, Math.min(Math.max(0, totalH - gh), this.scrollY));
  }

  resize() {
    const dpr = window.devicePixelRatio || 1;
    const sync = (canvas, wrap) => {
      if (!canvas || !wrap) return;
      const w = Math.max(10, wrap.clientWidth);
      const h = Math.max(10, wrap.clientHeight);
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
      canvas.style.width = `${w}px`;
      canvas.style.height = `${h}px`;
    };
    sync(this.rulerCanvas, this.el("ruler-wrap"));
    sync(this.pianoCanvas, this.el("piano-wrap"));
    sync(this.gridCanvas, this.el("grid-wrap"));
    this._clampScroll();
    this.draw();
  }

  // --- Drawing ---
  draw() {
    if (!this.gridCanvas || !this.gridCanvas.width) return;
    this._drawRuler();
    this._drawPiano();
    this._drawGrid();
  }

  _drawRuler() {
    const canvas = this.rulerCanvas;
    const dpr = window.devicePixelRatio || 1;
    const w = canvas.width / dpr;
    const h = canvas.height / dpr;
    const ctx = canvas.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    const meterInfo = parseMeter(this.model.meter);
    const barTicks = meterInfo.barTicks;

    // 3 bands: Section (0..22), Chords (22..52), Bar numbers (52..72)
    ctx.fillStyle = "#0b0b0d";
    ctx.fillRect(0, 0, w, h);

    // Band separators
    ctx.strokeStyle = "rgba(255,255,255,0.06)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, 22.5); ctx.lineTo(w, 22.5);
    ctx.moveTo(0, 52.5); ctx.lineTo(w, 52.5);
    ctx.stroke();

    // Sections
    const sortedSecs = [...this.model.sections].sort((a, b) => a.bar - b.bar);
    for (let i = 0; i < sortedSecs.length; i++) {
      const s = sortedSecs[i];
      const x1 = this._tickToX(s.bar * barTicks);
      const nextBar = i + 1 < sortedSecs.length ? sortedSecs[i + 1].bar : this.model.totalBars;
      const x2 = this._tickToX(nextBar * barTicks);
      if (x2 < 0 || x1 > w) continue;
      const rx = Math.max(0, x1);
      const rw = Math.max(24, x2 - rx - 2);
      ctx.fillStyle = "rgba(255,255,255,0.05)";
      this._roundRect(ctx, rx + 1, 3, rw, 16, 4);
      ctx.fill();
      ctx.fillStyle = "#a1a1aa";
      ctx.font = "500 11px system-ui, sans-serif";
      ctx.fillText(s.name, rx + 8, 15);
    }

    // Chords
    const sortedChords = [...this.model.chords].sort((a, b) => a.tick - b.tick);
    for (let i = 0; i < sortedChords.length; i++) {
      const c = sortedChords[i];
      const x1 = this._tickToX(c.tick);
      const nextTick = i + 1 < sortedChords.length
        ? sortedChords[i + 1].tick
        : Math.min(this.model.totalBars * barTicks, c.tick + barTicks);
      const x2 = this._tickToX(nextTick);
      if (x2 < 0 || x1 > w) continue;
      const pad = 2;
      const cw = Math.max(32, x2 - x1 - pad * 2);
      ctx.fillStyle = "#18181c";
      ctx.strokeStyle = "rgba(255,255,255,0.1)";
      ctx.lineWidth = 1;
      this._roundRect(ctx, x1 + pad, 26, cw, 23, 6);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = "#e4e4e7";
      ctx.font = "500 12px system-ui, sans-serif";
      ctx.fillText(c.name, x1 + pad + 9, 42);
    }

    // Bar numbers
    const firstBar = Math.max(0, Math.floor(this._xToTick(0) / barTicks));
    const lastBar = Math.min(this.model.totalBars, Math.ceil(this._xToTick(w) / barTicks) + 1);
    ctx.font = "500 11px ui-monospace, monospace";
    for (let b = firstBar; b <= lastBar; b++) {
      const x = this._tickToX(b * barTicks);
      ctx.strokeStyle = "rgba(255,255,255,0.12)";
      ctx.beginPath();
      ctx.moveTo(x + 0.5, 53); ctx.lineTo(x + 0.5, h);
      ctx.stroke();
      ctx.fillStyle = "#8e8e98";
      ctx.fillText(String(b + 1), x + 5, 66);
    }

    // Playhead triangle
    const px = this._tickToX(this.playTick);
    if (px >= -8 && px <= w + 8) {
      ctx.fillStyle = this.isRecording ? "#ef4444" : "#ffffff";
      ctx.beginPath();
      ctx.moveTo(px - 5, 55);
      ctx.lineTo(px + 5, 55);
      ctx.lineTo(px, 65);
      ctx.closePath();
      ctx.fill();
      ctx.strokeStyle = this.isRecording ? "#ef4444" : "#ffffff";
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(px, 64); ctx.lineTo(px, h);
      ctx.stroke();
    }
  }

  _drawPiano() {
    const canvas = this.pianoCanvas;
    const dpr = window.devicePixelRatio || 1;
    const w = canvas.width / dpr;
    const h = canvas.height / dpr;
    const ctx = canvas.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    for (let midi = MIN_MIDI; midi <= MAX_MIDI; midi++) {
      const y = this._midiToY(midi);
      if (y + this.rowH < 0 || y > h) continue;
      const pc = midi % 12;
      const isBlack = BLACK_KEYS.has(pc);
      const isPressed = this.activeVoices.has(midi);

      ctx.fillStyle = isPressed ? "#fbbf24" : (isBlack ? "#1b1b1f" : "#ececef");
      ctx.fillRect(0, y, w, this.rowH);
      ctx.strokeStyle = isBlack ? "#111114" : "#c4c4cc";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(0, y + this.rowH - 0.5);
      ctx.lineTo(w, y + this.rowH - 0.5);
      ctx.stroke();

      if (isBlack) {
        ctx.fillStyle = "#111114";
        ctx.fillRect(0, y + 1, w * 0.64, this.rowH - 2);
      }
      if (pc === 0) {
        const oct = Math.floor(midi / 12) - 1;
        ctx.fillStyle = isPressed ? "#111" : "#6b7280";
        ctx.font = "600 10px ui-monospace, monospace";
        ctx.fillText(`C${oct}`, w - 22, y + this.rowH - 4);
      }
    }
  }

  _drawGrid() {
    const canvas = this.gridCanvas;
    const dpr = window.devicePixelRatio || 1;
    const w = canvas.width / dpr;
    const h = canvas.height / dpr;
    const ctx = canvas.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    const meterInfo = parseMeter(this.model.meter);
    const barTicks = meterInfo.barTicks;
    const beatTicks = meterInfo.beatTicks;

    // Horizontal rows (zebra for black/white keys)
    for (let midi = MIN_MIDI; midi <= MAX_MIDI; midi++) {
      const y = this._midiToY(midi);
      if (y + this.rowH < 0 || y > h) continue;
      const isBlack = BLACK_KEYS.has(midi % 12);
      ctx.fillStyle = isBlack ? "#09090b" : "#111114";
      ctx.fillRect(0, y, w, this.rowH);
      ctx.strokeStyle = midi % 12 === 0 ? "rgba(255,255,255,0.10)" : "rgba(255,255,255,0.035)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(0, y + this.rowH - 0.5);
      ctx.lineTo(w, y + this.rowH - 0.5);
      ctx.stroke();
    }

    // Vertical grid lines (sub-beats, beats, bars)
    const startTick = Math.max(0, Math.floor(this._xToTick(0)));
    const endTick = Math.min(this.model.totalBars * barTicks, Math.ceil(this._xToTick(w)));
    const step = this.pxPerTick < 5 ? beatTicks : this.quantize;
    const firstStep = Math.floor(startTick / step) * step;

    for (let t = firstStep; t <= endTick; t += step) {
      const x = Math.round(this._tickToX(t)) + 0.5;
      if (t % barTicks === 0) ctx.strokeStyle = "rgba(255,255,255,0.16)";
      else if (t % beatTicks === 0) ctx.strokeStyle = "rgba(255,255,255,0.075)";
      else ctx.strokeStyle = "rgba(255,255,255,0.028)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(x, 0); ctx.lineTo(x, h);
      ctx.stroke();
    }

    // Draw notes: inactive track first (dimmed), then active track on top
    const drawPass = (trackName, isActive) => {
      if (!isActive && !this._showOther) return;
      for (const n of this.model.notes) {
        if (n.track !== trackName) continue;
        const x = this._tickToX(n.start);
        const nw = Math.max(6, n.duration * this.pxPerTick - 1.5);
        const y = this._midiToY(n.midi) + 1.5;
        const nh = this.rowH - 3;
        if (x + nw < 0 || x > w || y + nh < 0 || y > h) continue;

        const isSel = this.selectedIds.has(n.id);
        const isVocal = trackName === "vocal";
        if (isVocal) {
          ctx.fillStyle = isActive
            ? (isSel ? "#fde68a" : "#f5a55d")
            : "rgba(245, 165, 93, 0.28)";
        } else {
          ctx.fillStyle = isActive
            ? (isSel ? "#86efac" : "#2e6b3f")
            : "rgba(46, 107, 63, 0.38)";
        }
        this._roundRect(ctx, x, y, nw, nh, 4);
        ctx.fill();

        if (isSel) {
          ctx.strokeStyle = "#ffffff";
          ctx.lineWidth = 1.5;
          ctx.stroke();
        } else if (isActive) {
          ctx.strokeStyle = isVocal ? "rgba(255,230,190,0.45)" : "rgba(134,239,172,0.35)";
          ctx.lineWidth = 1;
          ctx.stroke();
        }
      }
    };

    const other = this.activeTrack === "vocal" ? "ins" : "vocal";
    drawPass(other, false);
    drawPass(this.activeTrack, true);

    // Marquee selection box
    if (this.marquee) {
      const mx = Math.min(this.marquee.x0, this.marquee.x1);
      const my = Math.min(this.marquee.y0, this.marquee.y1);
      const mw = Math.abs(this.marquee.x1 - this.marquee.x0);
      const mh = Math.abs(this.marquee.y1 - this.marquee.y0);
      ctx.fillStyle = "rgba(59, 130, 246, 0.16)";
      ctx.strokeStyle = "rgba(96, 165, 250, 0.85)";
      ctx.lineWidth = 1;
      ctx.fillRect(mx, my, mw, mh);
      ctx.strokeRect(mx, my, mw, mh);
    }

    // Playhead line
    const px = this._tickToX(this.playTick);
    if (px >= 0 && px <= w) {
      ctx.strokeStyle = this.isRecording ? "#ef4444" : "rgba(255,255,255,0.9)";
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(px, 0); ctx.lineTo(px, h);
      ctx.stroke();
    }
  }

  _roundRect(ctx, x, y, w, h, r) {
    const rr = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + rr, y);
    ctx.arcTo(x + w, y, x + w, y + h, rr);
    ctx.arcTo(x + w, y + h, x, y + h, rr);
    ctx.arcTo(x, y + h, x, y, rr);
    ctx.arcTo(x, y, x + w, y, rr);
    ctx.closePath();
  }

  // --- Hit testing ---
  _hitNote(x, y) {
    const candidates = this.model.notes.filter((n) => n.track === this.activeTrack);
    for (let i = candidates.length - 1; i >= 0; i--) {
      const n = candidates[i];
      const nx = this._tickToX(n.start);
      const nw = Math.max(8, n.duration * this.pxPerTick);
      const ny = this._midiToY(n.midi);
      if (x >= nx - 2 && x <= nx + nw + 2 && y >= ny && y <= ny + this.rowH) {
        const isResize = x >= nx + nw - 7;
        return { note: n, isResize };
      }
    }
    return null;
  }

  // --- Grid Interaction ---
  _bindGridEvents() {
    const c = this.gridCanvas;

    c.addEventListener("wheel", (e) => {
      e.preventDefault();
      if (e.ctrlKey || e.metaKey) {
        const rect = c.getBoundingClientRect();
        const mx = e.clientX - rect.left;
        const anchorTick = this._xToTick(mx);
        const factor = e.deltaY < 0 ? 1.15 : 0.87;
        this.pxPerTick = Math.max(3, Math.min(24, this.pxPerTick * factor));
        this.scrollX = anchorTick * this.pxPerTick - mx;
      } else if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
        this.scrollX += (e.deltaX || e.deltaY) * 0.8;
      } else {
        this.scrollY += e.deltaY * 0.7;
      }
      this._clampScroll();
      this.draw();
    }, { passive: false });

    c.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      const rect = c.getBoundingClientRect();
      const hit = this._hitNote(e.clientX - rect.left, e.clientY - rect.top);
      if (hit) {
        this._pushHistory();
        this.model.notes = this.model.notes.filter((n) => n.id !== hit.note.id);
        this.selectedIds.delete(hit.note.id);
        this._notifyChange();
        this.draw();
      }
    });

    c.addEventListener("dblclick", (e) => {
      const rect = c.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;
      if (this._hitNote(x, y)) return;
      const tick = this._snap(this._xToTick(x));
      const midi = this._yToMidi(y);
      this._pushHistory();
      const note = {
        id: this._nextId(),
        track: this.activeTrack,
        midi,
        start: tick,
        duration: Math.max(1, this.quantize),
      };
      this.model.notes.push(note);
      this.selectedIds = new Set([note.id]);
      this._previewMidi(midi, 0.22, this.activeTrack);
      this._notifyChange();
      this.draw();
    });

    c.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      this._closePopovers();
      const rect = c.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;
      const hit = this._hitNote(x, y);

      if (hit) {
        const { note, isResize } = hit;
        if (e.shiftKey) {
          if (this.selectedIds.has(note.id)) this.selectedIds.delete(note.id);
          else this.selectedIds.add(note.id);
        } else if (!this.selectedIds.has(note.id)) {
          this.selectedIds = new Set([note.id]);
        }
        this._previewMidi(note.midi, 0.18, this.activeTrack);
        const origSnap = new Map();
        for (const n of this.model.notes) {
          if (this.selectedIds.has(n.id)) origSnap.set(n.id, { start: n.start, midi: n.midi, duration: n.duration });
        }
        this.dragState = {
          mode: isResize ? "resize" : "move",
          startX: x,
          startY: y,
          startTick: this._xToTick(x),
          startMidi: this._yToMidi(y),
          origSnap,
          lastMidi: note.midi,
          moved: false,
        };
        c.setPointerCapture(e.pointerId);
        this.draw();
      } else {
        if (!e.shiftKey) this.selectedIds.clear();
        this.marquee = { x0: x, y0: y, x1: x, y1: y };
        c.setPointerCapture(e.pointerId);
        this.draw();
      }
    });

    c.addEventListener("pointermove", (e) => {
      const rect = c.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;

      if (this.dragState) {
        const dTick = Math.round((this._xToTick(x) - this.dragState.startTick) / this.quantize) * this.quantize;
        const dMidi = this._yToMidi(y) - this.dragState.startMidi;
        if (!this.dragState.moved && (dTick !== 0 || (this.dragState.mode === "move" && dMidi !== 0))) {
          this._pushHistory();
          this.dragState.moved = true;
        }
        if (this.dragState.moved) {
          for (const n of this.model.notes) {
            const orig = this.dragState.origSnap.get(n.id);
            if (!orig) continue;
            if (this.dragState.mode === "resize") {
              n.duration = Math.max(this.quantize, orig.duration + dTick);
            } else {
              n.start = Math.max(0, orig.start + dTick);
              n.midi = Math.max(MIN_MIDI, Math.min(MAX_MIDI, orig.midi + dMidi));
            }
          }
          if (this.dragState.mode === "move") {
            const curM = this._yToMidi(y);
            if (curM !== this.dragState.lastMidi) {
              this.dragState.lastMidi = curM;
              this._previewMidi(curM, 0.12, this.activeTrack);
            }
          }
          this.draw();
        }
        return;
      }

      if (this.marquee) {
        this.marquee.x1 = x;
        this.marquee.y1 = y;
        const xMin = Math.min(this.marquee.x0, this.marquee.x1);
        const xMax = Math.max(this.marquee.x0, this.marquee.x1);
        const yMin = Math.min(this.marquee.y0, this.marquee.y1);
        const yMax = Math.max(this.marquee.y0, this.marquee.y1);
        this.selectedIds.clear();
        for (const n of this.model.notes) {
          if (n.track !== this.activeTrack) continue;
          const nx = this._tickToX(n.start);
          const nw = Math.max(6, n.duration * this.pxPerTick);
          const ny = this._midiToY(n.midi);
          if (nx + nw >= xMin && nx <= xMax && ny + this.rowH >= yMin && ny <= yMax) {
            this.selectedIds.add(n.id);
          }
        }
        this.draw();
        return;
      }

      const hit = this._hitNote(x, y);
      c.style.cursor = hit ? (hit.isResize ? "ew-resize" : "grab") : "crosshair";
    });

    c.addEventListener("pointerup", () => {
      if (this.dragState?.moved) this._notifyChange();
      this.dragState = null;
      this.marquee = null;
      this.draw();
    });
  }

  // --- Ruler (Section + Chord + Playhead) Interaction ---
  _bindRulerEvents() {
    const c = this.rulerCanvas;

    c.addEventListener("pointerdown", async (e) => {
      if (e.button !== 0) return;
      const rect = c.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;
      const tick = Math.max(0, this._xToTick(x));
      const meterInfo = parseMeter(this.model.meter);

      // Bar ruler band (52..72) -> seek playhead
      if (y >= 52) {
        this.playTick = Math.max(0, Math.round(tick));
        this.draw();
        return;
      }

      // Chord band (22..52)
      if (y >= 22) {
        const sorted = [...this.model.chords].sort((a, b) => a.tick - b.tick);
        const hit = sorted.find((ch, idx) => {
          const x1 = this._tickToX(ch.tick);
          const nextT = idx + 1 < sorted.length ? sorted[idx + 1].tick : ch.tick + meterInfo.barTicks;
          const x2 = this._tickToX(nextT);
          return x >= x1 && x <= x2;
        });
        if (hit) {
          const next = await showDialog({ title: t("me.dlg_chord_edit_title"), message: t("me.dlg_chord_edit_msg"), inputDefault: hit.name });
          if (next === null) return;
          this._pushHistory();
          if (!next.trim()) this.model.chords = this.model.chords.filter((ch) => ch.id !== hit.id);
          else hit.name = next.trim();
          this._notifyChange();
          this.draw();
        }
        return;
      }

      // Section band (0..22)
      const bar = Math.floor(tick / meterInfo.barTicks);
      const hitSec = this.model.sections.find((s) => s.bar === bar);
      if (hitSec) {
        const next = await showDialog({ title: t("me.dlg_sec_rename_title"), message: t("me.dlg_sec_rename_msg"), inputDefault: hitSec.name });
        if (next === null) return;
        this._pushHistory();
        if (!next.trim()) this.model.sections = this.model.sections.filter((s) => s.id !== hitSec.id);
        else hitSec.name = titleCaseSection(next);
        this._notifyChange();
        this.draw();
      }
    });

    c.addEventListener("dblclick", async (e) => {
      const rect = c.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;
      const tick = Math.max(0, this._xToTick(x));
      const meterInfo = parseMeter(this.model.meter);

      if (y >= 22 && y < 52) {
        const snapTick = Math.round(tick / meterInfo.beatTicks) * meterInfo.beatTicks;
        const name = await showDialog({ title: t("me.dlg_chord_add_title"), message: t("me.dlg_chord_add_msg"), inputDefault: "C" });
        if (name && name.trim()) {
          this._pushHistory();
          this.model.chords.push({ id: this._nextId(), tick: snapTick, name: name.trim() });
          this.model.chords.sort((a, b) => a.tick - b.tick);
          this._notifyChange();
          this.draw();
        }
      } else if (y < 22) {
        const bar = Math.max(0, Math.floor(tick / meterInfo.barTicks));
        const name = await showDialog({ title: t("me.dlg_sec_add_title"), message: t("me.dlg_sec_add_msg", { bar: bar + 1 }), inputDefault: "Chorus" });
        if (name && name.trim()) {
          this._pushHistory();
          this.model.sections = this.model.sections.filter((s) => s.bar !== bar);
          this.model.sections.push({ id: this._nextId(), bar, name: titleCaseSection(name) });
          this.model.sections.sort((a, b) => a.bar - b.bar);
          this._notifyChange();
          this.draw();
        }
      }
    });

    c.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      const rect = c.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;
      const tick = Math.max(0, this._xToTick(x));
      const meterInfo = parseMeter(this.model.meter);

      if (y >= 22 && y < 52) {
        const sorted = [...this.model.chords].sort((a, b) => a.tick - b.tick);
        const hit = sorted.find((ch, idx) => {
          const x1 = this._tickToX(ch.tick);
          const nextT = idx + 1 < sorted.length ? sorted[idx + 1].tick : ch.tick + meterInfo.barTicks;
          return x >= x1 && x <= this._tickToX(nextT);
        });
        if (hit) {
          this._pushHistory();
          this.model.chords = this.model.chords.filter((ch) => ch.id !== hit.id);
          this._notifyChange();
          this.draw();
        }
      } else if (y < 22) {
        const bar = Math.floor(tick / meterInfo.barTicks);
        if (this.model.sections.some((s) => s.bar === bar)) {
          this._pushHistory();
          this.model.sections = this.model.sections.filter((s) => s.bar !== bar);
          this._notifyChange();
          this.draw();
        }
      }
    });
  }

  // --- Piano Keyboard Click/Drag Audition ---
  _bindPianoEvents() {
    const c = this.pianoCanvas;
    let heldMidi = null;

    const trigger = (e) => {
      const rect = c.getBoundingClientRect();
      const midi = this._yToMidi(e.clientY - rect.top);
      if (midi !== heldMidi) {
        if (heldMidi !== null) this._noteOff(heldMidi);
        heldMidi = midi;
        this._noteOn(midi, this.activeTrack);
        this.draw();
      }
    };

    c.addEventListener("pointerdown", (e) => {
      c.setPointerCapture(e.pointerId);
      trigger(e);
    });
    c.addEventListener("pointermove", (e) => {
      if (heldMidi !== null) trigger(e);
    });
    c.addEventListener("pointerup", () => {
      if (heldMidi !== null) { this._noteOff(heldMidi); heldMidi = null; this.draw(); }
    });
  }

  // --- Keyboard & MIDI Live Playing / Recording ---
  _handleKeyDown(e) {
    if (!this._isVisible()) return;
    if (e.target && ["INPUT", "TEXTAREA", "SELECT"].includes(e.target.tagName)) return;

    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z") {
      e.preventDefault();
      if (e.shiftKey) this.redo(); else this.undo();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "y") {
      e.preventDefault();
      this.redo();
      return;
    }
    if (e.key === "Delete" || e.key === "Backspace") {
      if (this.selectedIds.size) {
        e.preventDefault();
        this._pushHistory();
        this.model.notes = this.model.notes.filter((n) => !this.selectedIds.has(n.id));
        this.selectedIds.clear();
        this._notifyChange();
        this.draw();
      }
      return;
    }
    if (e.code === "Space") {
      e.preventDefault();
      this.togglePlay();
      return;
    }
    if (!this.qwertyEnabled || e.repeat) return;

    const k = e.key.toLowerCase();
    if (k === "[") {
      this.qwertyBaseOctave = Math.max(2, this.qwertyBaseOctave - 1);
      this.el("qwerty-oct").textContent = `C${this.qwertyBaseOctave}–C${this.qwertyBaseOctave + 2}`;
      return;
    }
    if (k === "]") {
      this.qwertyBaseOctave = Math.min(6, this.qwertyBaseOctave + 1);
      this.el("qwerty-oct").textContent = `C${this.qwertyBaseOctave}–C${this.qwertyBaseOctave + 2}`;
      return;
    }
    if (k in QWERTY_MAP) {
      e.preventDefault();
      const midi = (this.qwertyBaseOctave + 1) * 12 + QWERTY_MAP[k];
      this._liveKeyDown(midi);
    }
  }

  _handleKeyUp(e) {
    if (!this.qwertyEnabled) return;
    const k = e.key.toLowerCase();
    if (k in QWERTY_MAP) {
      const midi = (this.qwertyBaseOctave + 1) * 12 + QWERTY_MAP[k];
      this._liveKeyUp(midi);
    }
  }

  _liveKeyDown(midi) {
    if (midi < MIN_MIDI || midi > MAX_MIDI) return;
    this._noteOn(midi, this.activeTrack);
    if (this.isRecording) {
      if (!this.recordingLiveNotes.has(midi)) {
        const start = this._snap(this.playTick);
        const note = {
          id: this._nextId(),
          track: this.activeTrack,
          midi,
          start,
          duration: Math.max(1, this.quantize),
        };
        this.model.notes.push(note);
        this.recordingLiveNotes.set(midi, note);
      }
    }
    this.draw();
  }

  _liveKeyUp(midi) {
    this._noteOff(midi);
    if (this.recordingLiveNotes.has(midi)) {
      const note = this.recordingLiveNotes.get(midi);
      note.duration = Math.max(this.quantize, this._snap(this.playTick - note.start));
      this.recordingLiveNotes.delete(midi);
      this._notifyChange();
    }
    this.draw();
  }

  async _initWebMidi() {
    const statusEl = this.el("midi-status");
    const tagEl = this.el("midi-tag");
    if (!navigator.requestMIDIAccess) {
      if (statusEl) statusEl.textContent = t("me.midi_unsupported");
      return;
    }
    try {
      this.midiAccess = await navigator.requestMIDIAccess();
      const bindInputs = () => {
        const inputs = Array.from(this.midiAccess.inputs.values());
        this.midiInputCount = inputs.length;
        for (const inp of inputs) {
          inp.onmidimessage = (msg) => {
            if (!this._isVisible()) return;
            const [status, data1, data2] = msg.data;
            const cmd = status & 0xf0;
            if (cmd === 0x90 && data2 > 0) this._liveKeyDown(data1);
            else if (cmd === 0x80 || (cmd === 0x90 && data2 === 0)) this._liveKeyUp(data1);
          };
        }
        if (statusEl) statusEl.textContent = inputs.length ? t("me.midi_connected", { n: inputs.length }) : t("me.midi_none");
        if (tagEl) tagEl.textContent = inputs.length ? ` · MIDI: ${inputs[0].name}` : "";
      };
      bindInputs();
      this.midiAccess.onstatechange = bindInputs;
    } catch {
      if (statusEl) statusEl.textContent = t("me.midi_denied");
    }
  }

  // --- Web Audio Synth & Playback ---
  _ensureAudio() {
    if (!this.audioCtx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      this.audioCtx = new AC();
    }
    if (this.audioCtx.state === "suspended") this.audioCtx.resume();
    return this.audioCtx;
  }

  _midiFreq(midi) { return 440 * Math.pow(2, (midi - 69) / 12); }

  _previewMidi(midi, durSec = 0.2, track = "vocal") {
    try {
      const ctx = this._ensureAudio();
      this._scheduleTone(ctx.currentTime, midi, durSec, track, 0.2);
    } catch {}
  }

  _noteOn(midi, track = "vocal") {
    if (this.activeVoices.has(midi)) return;
    try {
      const ctx = this._ensureAudio();
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = track === "vocal" ? "triangle" : "sine";
      osc.frequency.value = this._midiFreq(midi);
      gain.gain.setValueAtTime(0.001, ctx.currentTime);
      gain.gain.linearRampToValueAtTime(0.22, ctx.currentTime + 0.015);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start();
      this.activeVoices.set(midi, { osc, gain });
    } catch {}
  }

  _noteOff(midi) {
    const v = this.activeVoices.get(midi);
    if (!v) return;
    this.activeVoices.delete(midi);
    try {
      const now = this.audioCtx.currentTime;
      v.gain.gain.cancelScheduledValues(now);
      v.gain.gain.setValueAtTime(Math.max(0.001, v.gain.gain.value), now);
      v.gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.08);
      v.osc.stop(now + 0.09);
    } catch {}
  }

  _scheduleTone(startTime, midi, durSec, track, peak = 0.18) {
    const ctx = this.audioCtx;
    if (!ctx) return;
    const osc = ctx.createOscillator();
    const filter = ctx.createBiquadFilter();
    const gain = ctx.createGain();

    if (track === "vocal") {
      osc.type = "triangle";
      filter.type = "lowpass";
      filter.frequency.value = 2600;
    } else if (track === "chord") {
      osc.type = "sine";
      filter.type = "lowpass";
      filter.frequency.value = 1400;
    } else {
      osc.type = "sawtooth";
      filter.type = "lowpass";
      filter.frequency.value = 1800;
    }

    osc.frequency.setValueAtTime(this._midiFreq(midi), startTime);
    const d = Math.max(0.05, durSec);
    gain.gain.setValueAtTime(0.0001, startTime);
    gain.gain.linearRampToValueAtTime(peak, startTime + 0.015);
    gain.gain.exponentialRampToValueAtTime(Math.max(0.001, peak * 0.45), startTime + d * 0.7);
    gain.gain.exponentialRampToValueAtTime(0.0001, startTime + d + 0.04);

    osc.connect(filter);
    filter.connect(gain);
    gain.connect(ctx.destination);
    osc.start(startTime);
    osc.stop(startTime + d + 0.06);
  }

  _scheduleClick(startTime, accent) {
    const ctx = this.audioCtx;
    if (!ctx) return;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = "sine";
    osc.frequency.setValueAtTime(accent ? 1320 : 880, startTime);
    gain.gain.setValueAtTime(0.001, startTime);
    gain.gain.linearRampToValueAtTime(accent ? 0.18 : 0.10, startTime + 0.003);
    gain.gain.exponentialRampToValueAtTime(0.0001, startTime + 0.045);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(startTime);
    osc.stop(startTime + 0.05);
  }

  togglePlay() {
    if (this.isPlaying) this.stop();
    else this.play(false);
  }

  toggleRecord() {
    if (this.isRecording) {
      this.stop();
    } else {
      if (!this.qwertyEnabled && this.midiInputCount === 0) {
        this.qwertyEnabled = true;
        this.el("btn-qwerty").classList.add("active");
        this.el("qwerty-bar").hidden = false;
        setTimeout(() => this.resize(), 20);
      }
      if (!this.metronome) {
        this.metronome = true;
        this.el("btn-metro").classList.add("active");
      }
      this._pushHistory();
      this.play(true);
    }
  }

  play(recording = false) {
    this._ensureAudio();
    const meterInfo = parseMeter(this.model.meter);
    const maxTick = this.model.totalBars * meterInfo.barTicks;
    if (this.playTick >= maxTick - 1) this.playTick = 0;

    this.isPlaying = true;
    this.isRecording = recording;
    this.lastFrameTime = performance.now();
    this.scheduledUpToTick = this.playTick - 0.01;
    this._syncTransportUI();

    const step = (now) => {
      if (!this.isPlaying) return;
      const dtSec = Math.min(0.1, (now - this.lastFrameTime) / 1000);
      this.lastFrameTime = now;
      const ticksPerSec = (this.model.bpm / 60) * TICKS_PER_BEAT;
      const prevTick = this.playTick;
      this.playTick += dtSec * ticksPerSec;

      // Update live held recorded notes
      if (this.isRecording && this.recordingLiveNotes.size) {
        for (const n of this.recordingLiveNotes.values()) {
          n.duration = Math.max(this.quantize, Math.round(this.playTick - n.start));
        }
      }

      // Lookahead scheduling (0.12s)
      const lookaheadTicks = 0.12 * ticksPerSec;
      const winStart = this.scheduledUpToTick;
      const winEnd = this.playTick + lookaheadTicks;
      const ctxNow = this.audioCtx.currentTime;

      // Schedule notes
      for (const n of this.model.notes) {
        if (n.start > winStart && n.start <= winEnd) {
          if (n.track !== this.activeTrack && !this._showOther) continue;
          const when = ctxNow + Math.max(0, (n.start - this.playTick) / ticksPerSec);
          const durSec = n.duration / ticksPerSec;
          this._scheduleTone(when, n.midi, durSec, n.track, n.track === this.activeTrack ? 0.2 : 0.1);
        }
      }

      // Schedule chord backing
      if (this.chordBacking) {
        for (let i = 0; i < this.model.chords.length; i++) {
          const ch = this.model.chords[i];
          if (ch.tick > winStart && ch.tick <= winEnd) {
            const nextT = i + 1 < this.model.chords.length ? this.model.chords[i + 1].tick : ch.tick + meterInfo.barTicks;
            const durSec = Math.min(4, Math.max(0.25, (nextT - ch.tick) / ticksPerSec));
            const when = ctxNow + Math.max(0, (ch.tick - this.playTick) / ticksPerSec);
            for (const m of chordToMidis(ch.name)) {
              this._scheduleTone(when, m, durSec, "chord", 0.055);
            }
          }
        }
      }

      // Schedule metronome clicks
      if (this.metronome) {
        const beat = meterInfo.beatTicks;
        const firstBeat = Math.ceil((winStart + 0.0001) / beat) * beat;
        for (let bt = firstBeat; bt <= winEnd; bt += beat) {
          const when = ctxNow + Math.max(0, (bt - this.playTick) / ticksPerSec);
          this._scheduleClick(when, bt % meterInfo.barTicks === 0);
        }
      }

      this.scheduledUpToTick = winEnd;

      // Auto-scroll playhead
      const gw = this.gridCanvas.clientWidth || 600;
      const px = this._tickToX(this.playTick);
      if (px > gw - 80) {
        this.scrollX += px - gw * 0.3;
        this._clampScroll();
      }

      if (this.playTick >= maxTick) {
        if (this.isRecording) {
          this.model.totalBars += 4;
        } else {
          this.stop();
          this.playTick = 0;
          this.draw();
          return;
        }
      }

      if (Math.floor(this.playTick) !== Math.floor(prevTick) || this.recordingLiveNotes.size) {
        this.draw();
      } else {
        this.draw();
      }
      this.rafId = requestAnimationFrame(step);
    };
    this.rafId = requestAnimationFrame(step);
  }

  stop() {
    if (this.isRecording && this.recordingLiveNotes.size) {
      for (const midi of Array.from(this.recordingLiveNotes.keys())) {
        this._liveKeyUp(midi);
      }
    }
    this.isPlaying = false;
    this.isRecording = false;
    if (this.rafId) cancelAnimationFrame(this.rafId);
    this.rafId = null;
    for (const midi of Array.from(this.activeVoices.keys())) this._noteOff(midi);
    this._syncTransportUI();
  }

  _syncTransportUI() {
    const playBtn = this.el("btn-play");
    const recBtn = this.el("btn-rec");
    if (playBtn) {
      playBtn.innerHTML = this.isPlaying
        ? '<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="5" width="4" height="14" rx="1"/><rect x="14" y="5" width="4" height="14" rx="1"/></svg>'
        : '<svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5.14v13.72a1 1 0 0 0 1.52.85l11-6.86a1 1 0 0 0 0-1.7l-11-6.86a1 1 0 0 0-1.52.85Z"/></svg>';
      playBtn.classList.toggle("active", this.isPlaying);
    }
    if (recBtn) recBtn.classList.toggle("recording", this.isRecording);
  }
}
