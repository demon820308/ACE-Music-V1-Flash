// Zero-dependency MIDI (.mid/.midi) and MusicXML (.xml/.musicxml) -> ABC converter

import { t } from "/i18n.js";

const NOTE_NAMES_SHARP = ["C", "^C", "D", "^D", "E", "F", "^F", "G", "^G", "A", "^A", "B"];
const FIFTHS_MAJOR = ["Cb", "Gb", "Db", "Ab", "Eb", "Bb", "F", "C", "G", "D", "A", "E", "B", "F#", "C#"];
const FIFTHS_MINOR = ["Abm", "Ebm", "Bbm", "Fm", "Cm", "Gm", "Dm", "Am", "Em", "Bm", "F#m", "C#m", "G#m", "D#m", "A#m"];

export function midiPitchToAbc(midi) {
  const oct = Math.floor(midi / 12) - 1;
  const name = NOTE_NAMES_SHARP[((midi % 12) + 12) % 12];
  if (oct === 4) return name;
  if (oct === 5) return name.toLowerCase();
  if (oct > 5) return name.toLowerCase() + "'".repeat(oct - 5);
  return name + ",".repeat(4 - oct);
}

function keyFromFifths(sf, isMinor) {
  const idx = Math.max(0, Math.min(14, sf + 7));
  return isMinor ? FIFTHS_MINOR[idx] : FIFTHS_MAJOR[idx];
}

function formatAbcBody(events, barEighths, lyrics = []) {
  const bars = [];
  let curBar = [];
  let curLen = 0;
  for (const ev of events) {
    let rem = Math.max(1, ev.eighths);
    while (rem > 0) {
      const space = Math.max(1, barEighths - curLen);
      const take = Math.min(rem, space);
      const sym = ev.midi == null ? "z" : midiPitchToAbc(ev.midi);
      const tie = rem > take && ev.midi != null ? "-" : "";
      curBar.push(`${sym}${take === 1 ? "" : take}${tie}`);
      curLen += take;
      rem -= take;
      if (curLen >= barEighths) {
        bars.push(curBar.join(" "));
        curBar = [];
        curLen = 0;
      }
    }
  }
  if (curBar.length) bars.push(curBar.join(" "));
  const lines = [];
  for (let i = 0; i < bars.length; i += 4) {
    lines.push(bars.slice(i, i + 4).join(" | ") + (i + 4 >= bars.length ? " |]" : " |"));
  }
  if (lyrics.length) {
    lines.push(`w: ${lyrics.join(" ")}`);
  }
  return lines.join("\n");
}

function quantizeNotesToEvents(notes, ticksPerQuarter, barEighths) {
  if (!notes.length) return [];
  const stepTicks = Math.max(1, ticksPerQuarter / 2); // L:1/8
  const sorted = [...notes].sort((a, b) => a.start - b.start || b.midi - a.midi);
  // Keep top melody line when multiple notes start at the same quantized slot
  const mono = [];
  for (const n of sorted) {
    const qStart = Math.round(n.start / stepTicks);
    const qDur = Math.max(1, Math.min(32, Math.round(n.dur / stepTicks)));
    const prev = mono[mono.length - 1];
    if (prev && prev.qStart === qStart) {
      if (n.midi > prev.midi) { prev.midi = n.midi; prev.qDur = qDur; }
    } else {
      mono.push({ qStart, qDur, midi: n.midi });
    }
  }
  const events = [];
  let cursor = 0;
  for (const n of mono) {
    if (n.qStart > cursor) {
      events.push({ midi: null, eighths: n.qStart - cursor });
      cursor = n.qStart;
    }
    const nextStart = mono[mono.indexOf(n) + 1]?.qStart;
    const dur = nextStart != null && nextStart > n.qStart ? Math.min(n.qDur, nextStart - n.qStart) : n.qDur;
    events.push({ midi: n.midi, eighths: Math.max(1, dur) });
    cursor += Math.max(1, dur);
  }
  if (!events.length) events.push({ midi: null, eighths: barEighths });
  return events;
}

export function parseMidiToAbc(arrayBuffer, title = t("studio.import_midi_title")) {
  const bytes = arrayBuffer instanceof Uint8Array ? arrayBuffer : new Uint8Array(arrayBuffer);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length < 14 || String.fromCharCode(...bytes.slice(0, 4)) !== "MThd") {
    throw new Error(t("studio.err_midi_header"));
  }
  const hdrLen = view.getUint32(4);
  const numTracks = view.getUint16(10);
  const division = view.getUint16(12);
  if (division & 0x8000) throw new Error(t("studio.err_midi_smpte"));
  const tpqn = division || 480;

  let offset = 8 + hdrLen;
  let bpm = 120;
  let num = 4;
  let den = 4;
  let keySig = "C";
  const trackNotes = [];

  for (let t = 0; t < numTracks && offset + 8 <= bytes.length; t++) {
    const tag = String.fromCharCode(...bytes.slice(offset, offset + 4));
    const len = view.getUint32(offset + 4);
    offset += 8;
    const end = Math.min(bytes.length, offset + len);
    if (tag !== "MTrk") { offset = end; continue; }

    let p = offset;
    let tick = 0;
    let runningStatus = 0;
    const active = new Map();
    const notes = [];

    const readVar = () => {
      let val = 0;
      while (p < end) {
        const b = bytes[p++];
        val = (val << 7) | (b & 0x7f);
        if ((b & 0x80) === 0) break;
      }
      return val;
    };

    while (p < end) {
      tick += readVar();
      if (p >= end) break;
      let status = bytes[p];
      if (status < 0x80) {
        status = runningStatus;
      } else {
        p++;
        if (status < 0xf0) runningStatus = status;
      }
      if (status === 0xff) {
        const metaType = bytes[p++];
        const mLen = readVar();
        if (metaType === 0x51 && mLen === 3 && p + 3 <= end) {
          const us = (bytes[p] << 16) | (bytes[p + 1] << 8) | bytes[p + 2];
          if (us > 0) bpm = Math.round(60000000 / us);
        } else if (metaType === 0x58 && mLen >= 2 && p + 2 <= end) {
          num = bytes[p] || 4;
          den = Math.pow(2, bytes[p + 1] || 2);
        } else if (metaType === 0x59 && mLen >= 2 && p + 2 <= end) {
          const sf = bytes[p] > 127 ? bytes[p] - 256 : bytes[p];
          keySig = keyFromFifths(sf, bytes[p + 1] === 1);
        }
        p += mLen;
      } else if (status === 0xf0 || status === 0xf7) {
        p += readVar();
      } else {
        const cmd = status & 0xf0;
        const ch = status & 0x0f;
        const d1 = bytes[p++] || 0;
        const d2 = (cmd === 0xc0 || cmd === 0xd0) ? 0 : (bytes[p++] || 0);
        if (ch === 9) continue; // skip percussion channel
        if (cmd === 0x90 && d2 > 0) {
          active.set(`${ch}:${d1}`, { start: tick, midi: d1 });
        } else if (cmd === 0x80 || (cmd === 0x90 && d2 === 0)) {
          const key = `${ch}:${d1}`;
          const prev = active.get(key);
          if (prev) {
            notes.push({ start: prev.start, dur: Math.max(1, tick - prev.start), midi: prev.midi });
            active.delete(key);
          }
        }
      }
    }
    if (notes.length) trackNotes.push(notes);
    offset = end;
  }

  if (!trackNotes.length) throw new Error(t("studio.err_midi_empty"));
  // Pick the track with the most notes
  trackNotes.sort((a, b) => b.length - a.length);
  const barEighths = Math.max(2, Math.round((num * 8) / den));
  const events = quantizeNotesToEvents(trackNotes[0], tpqn, barEighths);
  const body = formatAbcBody(events, barEighths);
  return `X:1\nT:${title}\nM:${num}/${den}\nL:1/8\nQ:1/4=${bpm}\nK:${keySig}\n${body}`;
}

const STEP_SEMI = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };

export function parseMusicXmlToAbc(xmlText, title = t("studio.import_mxl_title"), DomParserCtor = globalThis.DOMParser) {
  if (!DomParserCtor) throw new Error(t("studio.err_mxl_parser"));
  const doc = new DomParserCtor().parseFromString(xmlText, "application/xml");
  if (doc.querySelector("parsererror")) throw new Error(t("studio.err_mxl_xml"));

  const part = doc.querySelector("part");
  if (!part) throw new Error(t("studio.err_mxl_part"));

  const workTitle = doc.querySelector("work-title")?.textContent?.trim()
    || doc.querySelector("movement-title")?.textContent?.trim()
    || title;

  let divisions = 1;
  let num = 4;
  let den = 4;
  let keySig = "C";
  let bpm = 120;
  const rawNotes = [];
  const lyrics = [];
  let tick = 0;

  for (const measure of part.querySelectorAll("measure")) {
    const attr = measure.querySelector("attributes");
    if (attr) {
      const divEl = attr.querySelector("divisions");
      if (divEl && Number(divEl.textContent) > 0) divisions = Number(divEl.textContent);
      const beatsEl = attr.querySelector("time > beats");
      const beatTypeEl = attr.querySelector("time > beat-type");
      if (beatsEl && beatTypeEl) {
        num = Number(beatsEl.textContent) || 4;
        den = Number(beatTypeEl.textContent) || 4;
      }
      const fifthsEl = attr.querySelector("key > fifths");
      const modeEl = attr.querySelector("key > mode");
      if (fifthsEl) {
        keySig = keyFromFifths(Number(fifthsEl.textContent) || 0, modeEl?.textContent?.trim() === "minor");
      }
    }
    const soundEl = measure.querySelector("sound[tempo]");
    if (soundEl && Number(soundEl.getAttribute("tempo")) > 0) {
      bpm = Math.round(Number(soundEl.getAttribute("tempo")));
    }

    let lastStart = tick;
    for (const noteEl of measure.children) {
      if (noteEl.tagName === "backup") {
        tick = Math.max(0, tick - (Number(noteEl.querySelector("duration")?.textContent) || 0));
        continue;
      }
      if (noteEl.tagName === "forward") {
        tick += Number(noteEl.querySelector("duration")?.textContent) || 0;
        continue;
      }
      if (noteEl.tagName !== "note") continue;
      if (noteEl.querySelector("grace")) continue;

      const isChord = Boolean(noteEl.querySelector("chord"));
      const dur = Math.max(1, Number(noteEl.querySelector("duration")?.textContent) || divisions);
      const startTick = isChord ? lastStart : tick;
      if (!isChord) {
        lastStart = tick;
        tick += dur;
      }

      if (noteEl.querySelector("rest")) continue;
      const pitchEl = noteEl.querySelector("pitch");
      if (!pitchEl) continue;
      const step = pitchEl.querySelector("step")?.textContent?.trim().toUpperCase();
      if (!(step in STEP_SEMI)) continue;
      const alter = Number(pitchEl.querySelector("alter")?.textContent) || 0;
      const octave = Number(pitchEl.querySelector("octave")?.textContent ?? 4);
      const midi = (octave + 1) * 12 + STEP_SEMI[step] + alter;
      rawNotes.push({ start: startTick, dur, midi });

      const lyr = noteEl.querySelector("lyric > text")?.textContent?.trim();
      if (lyr && !isChord) lyrics.push(lyr);
    }
  }

  if (!rawNotes.length) throw new Error(t("studio.err_mxl_empty"));
  const barEighths = Math.max(2, Math.round((num * 8) / den));
  const events = quantizeNotesToEvents(rawNotes, divisions, barEighths);
  const body = formatAbcBody(events, barEighths, lyrics);
  return `X:1\nT:${workTitle}\nM:${num}/${den}\nL:1/8\nQ:1/4=${bpm}\nK:${keySig}\n${body}`;
}
