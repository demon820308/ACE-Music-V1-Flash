// Native Studio bindings: synced scrolling lyrics, 5-stem mixer, inline AI writing, and tools.
import { api, toast, showError, triggerDownload } from "/core.js";
import { t } from "/i18n.js";
import { parseMidiToAbc, parseMusicXmlToAbc, midiPitchToAbc } from "/score-import.js";

const $ = (id) => document.getElementById(id);

const SVG_PLAY = `<svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><path fill="currentColor" d="M5 3.2v9.6L12.8 8z"/></svg>`;
const SVG_PAUSE = `<svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><path fill="currentColor" d="M4.2 3.2h2.6v9.6H4.2zm5 0h2.6v9.6H9.2z"/></svg>`;

let currentVersion = null;
let audioPos = 0;
let audioDuration = 0;

function activeId() {
  return currentVersion?.id || $("download")?.dataset.session || null;
}

function isPlanOnly(v) {
  return v?.options && v.options.audio === false;
}

function isNonMusic(v) {
  return ["tts", "sfx"].includes(v?.options?.audio_kind);
}

function fmtClock(sec) {
  const s = Math.max(0, Math.floor(sec || 0));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

function makeWaveBars(seedStr, count = 96) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < seedStr.length; i++) {
    h ^= seedStr.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  const bars = [];
  for (let i = 0; i < count; i++) {
    h ^= h << 13; h >>>= 0;
    h ^= h >>> 17; h >>>= 0;
    h ^= h << 5; h >>>= 0;
    const v = 0.16 + ((h % 1000) / 1000) * 0.78;
    const env = Math.sin((i / count) * Math.PI) * 0.25 + 0.75;
    bars.push(Math.min(0.98, v * env));
  }
  return bars;
}

function drawBarsCanvas(canvas, bars, ratio = 0, accent = false) {
  if (!canvas || !bars?.length) return;
  const ctx = canvas.getContext("2d");
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth || canvas.width || 400;
  const h = canvas.clientHeight || canvas.height || 36;
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);

  const style = getComputedStyle(document.documentElement);
  const playedColor = style.getPropertyValue("--signal").trim() || "#38bdf8";
  const idleColor = accent ? "rgba(148,163,184,0.38)" : "rgba(148,163,184,0.26)";
  const step = w / bars.length;
  const barW = Math.max(1.5, step - 1.5);
  const splitX = Math.max(0, Math.min(1, ratio)) * w;

  for (let i = 0; i < bars.length; i++) {
    const x = i * step;
    const bh = Math.max(3, bars[i] * (h - 8));
    ctx.fillStyle = x <= splitX ? playedColor : idleColor;
    ctx.fillRect(x, (h - bh) / 2, barW, bh);
  }
}

// ============================================================================
// 1. Deterministic Genre-Matched Covers
// ============================================================================
function installCoverUpgradeObserver() {
  const upgradeImg = (img) => {
    if (!img || img.tagName !== "IMG") return;
    const src = img.getAttribute("src") || "";
    const m = src.match(/^\/api\/sessions\/([A-Za-z0-9_-]+)\/cover(\?.*)?$/);
    if (m) img.setAttribute("src", `/api/studio/cover/${m[1]}${m[2] || ""}`);
  };
  document.querySelectorAll("img").forEach(upgradeImg);
  new MutationObserver((muts) => {
    for (const mut of muts) {
      if (mut.type === "attributes" && mut.attributeName === "src") upgradeImg(mut.target);
      else if (mut.type === "childList") {
        mut.addedNodes.forEach((n) => {
          if (n.nodeType === 1) {
            upgradeImg(n);
            n.querySelectorAll?.("img").forEach(upgradeImg);
          }
        });
      }
    }
  }).observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["src"] });
}

// ============================================================================
// 2. Native Score Import (MIDI / MusicXML / MXL)
// ============================================================================
window.studioImportScoreFile = async (file) => {
  const lower = file.name.toLowerCase();
  if (lower.endsWith(".mid") || lower.endsWith(".midi")) {
    return parseMidiToAbc(await file.arrayBuffer(), file.name);
  }
  if (lower.endsWith(".mxl")) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    let bin = "";
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    const res = await api("/api/studio/extract-mxl", { method: "POST", json: { data_b64: btoa(bin) } });
    return parseMusicXmlToAbc(res.xml, file.name);
  }
  return parseMusicXmlToAbc(await file.text(), file.name);
};

// ============================================================================
// 3. Scrolling Synced Lyrics (Smart Estimation + MMS_FA + Double-Click Calibration)
// ============================================================================
const lyricState = {
  sid: null,
  raw: "",
  hasLrc: false,
  items: [],
  syncMode: true,
  editOpen: false,
  expanded: false,
  lastDur: 0,
  activeIdx: -1,
};

function loadLyricCal(id) {
  try {
    const raw = localStorage.getItem(`acemusic_lrc_cal_${id}`);
    const parsed = raw ? JSON.parse(raw) : null;
    return {
      offset: Number(parsed?.offset) || 0,
      anchors: Array.isArray(parsed?.anchors)
        ? parsed.anchors.filter((a) => Number.isInteger(a?.idx) && Number.isFinite(a?.time))
        : [],
    };
  } catch {
    return { offset: 0, anchors: [] };
  }
}

function saveLyricCal(id, cal) {
  if (!id) return;
  try {
    if (!cal || (cal.offset === 0 && !cal.anchors?.length)) {
      localStorage.removeItem(`acemusic_lrc_cal_${id}`);
    } else {
      localStorage.setItem(`acemusic_lrc_cal_${id}`, JSON.stringify(cal));
    }
  } catch {}
}

function parseLyricsTimeline(rawLyrics, durationSec, cal = null) {
  const lines = String(rawLyrics || "").split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  if (!lines.length) return [];

  const offset = Number(cal?.offset) || 0;
  const dur = durationSec > 0 ? durationSec : 180;
  const intro = Math.min(4, dur * 0.04);
  const outro = Math.min(4, dur * 0.04);
  const lrcRe = /^\[(\d{1,2}):(\d{2})(?:\.(\d{1,3}))?\]\s*(.*)$/;
  const items = [];
  let hasAnyLrc = false;

  for (const line of lines) {
    const m = line.match(lrcRe);
    if (m) {
      const ms = m[3] ? Number(m[3].padEnd(3, "0")) / 1000 : 0;
      const text = (m[4] || "").trim();
      if (!text) continue;
      hasAnyLrc = true;
      const isTag = /^\[[^\]]+\]$/.test(text);
      items.push({
        time: Math.max(0, Number(m[1]) * 60 + Number(m[2]) + ms + offset),
        text,
        isTag,
        w: isTag ? 0.5 : Math.max(3, text.length + 3),
      });
    } else {
      const isTag = /^\[[^\]]+\]$/.test(line);
      items.push({ time: null, text: line, isTag, w: isTag ? 0.5 : Math.max(3, line.length + 3) });
    }
  }
  if (!items.length) return [];

  if (hasAnyLrc) {
    if (items.some((it) => it.time === null)) {
      const knots = [];
      if (items[0].time === null) knots.push({ idx: 0, time: 0 });
      items.forEach((it, idx) => {
        if (it.time !== null) knots.push({ idx, time: it.time });
      });
      if (items[items.length - 1].time === null) {
        const lastT = knots[knots.length - 1]?.time ?? 0;
        knots.push({ idx: items.length, time: Math.max(lastT + 1, dur - outro) });
      }
      for (let k = 0; k < knots.length - 1; k++) {
        const start = knots[k], end = knots[k + 1];
        if (end.idx - start.idx <= 1 && items[start.idx].time !== null) continue;
        let segW = 0;
        for (let i = start.idx; i < end.idx; i++) segW += items[i].w;
        segW = segW || 1;
        let acc = 0;
        const span = Math.max(0, end.time - start.time);
        for (let i = start.idx; i < end.idx; i++) {
          if (items[i].time === null) items[i].time = Math.max(0, start.time + (acc / segW) * span);
          acc += items[i].w;
        }
      }
    }
    return items
      .map((it) => ({ time: it.time, text: it.text, isTag: it.isTag, hasLrc: true }))
      .sort((a, b) => a.time - b.time);
  }

  const anchors = [...(cal?.anchors || [])]
    .filter((a) => a.idx >= 0 && a.idx < items.length)
    .sort((a, b) => a.idx - b.idx);

  const knots = [];
  if (!anchors.length || anchors[0].idx > 0) knots.push({ idx: 0, time: intro });
  for (const a of anchors) {
    if (knots.length && knots[knots.length - 1].idx === a.idx) knots[knots.length - 1] = a;
    else knots.push(a);
  }
  knots.push({ idx: items.length, time: Math.max(intro + 1, dur - outro) });

  const times = new Array(items.length).fill(0);
  for (let k = 0; k < knots.length - 1; k++) {
    const start = knots[k], end = knots[k + 1];
    let segW = 0;
    for (let i = start.idx; i < end.idx; i++) segW += items[i].w;
    segW = segW || 1;
    let acc = 0;
    const span = Math.max(0.5, end.time - start.time);
    for (let i = start.idx; i < end.idx; i++) {
      times[i] = Math.max(0, start.time + (acc / segW) * span + offset);
      acc += items[i].w;
    }
  }
  return items.map((it, i) => ({ time: times[i], text: it.text, isTag: it.isTag, hasLrc: false }));
}

function updateLyricControls() {
  const sid = lyricState.sid;
  const hasLines = lyricState.items.length > 0;
  const cal = sid ? loadLyricCal(sid) : { offset: 0, anchors: [] };
  const hasCal = Boolean(cal.offset !== 0 || cal.anchors.length);
  const off = cal.offset ? ` ${cal.offset > 0 ? "+" : ""}${cal.offset.toFixed(1)}s` : "";

  const badge = $("lrc-badge");
  if (badge) {
    badge.hidden = !hasLines || !lyricState.syncMode;
    badge.classList.toggle("aligned", lyricState.hasLrc);
    if (lyricState.hasLrc) badge.textContent = `${t("studio.lrc_aligned")}${off}`;
    else if (cal.anchors.length) badge.textContent = `${t("studio.lrc_cal")} (${cal.anchors.length})${off}`;
    else badge.textContent = off ? `${t("studio.lrc_est")}${off}` : t("studio.lrc_est");
  }

  const alignBtn = $("lyrics-align");
  if (alignBtn) {
    alignBtn.textContent = lyricState.hasLrc ? t("studio.align_done_btn") : t("studio.align_btn");
    alignBtn.classList.toggle("aligned", lyricState.hasLrc);
  }

  const showSyncTools = hasLines && lyricState.syncMode;
  $("lyrics-minus").hidden = !showSyncTools;
  $("lyrics-plus").hidden = !showSyncTools;
  $("lyrics-reset").hidden = !showSyncTools || !hasCal;
  $("lyrics-edit-toggle").hidden = !hasLines;
  $("lyrics-import-btn").hidden = !sid;
  $("lyrics-expand").hidden = !showSyncTools;
  $("lyrics-expand").textContent = lyricState.expanded ? t("studio.lrc_collapse") : t("studio.lrc_expand");

  const toggle = $("lyrics-lrc-toggle");
  toggle.hidden = !hasLines;
  toggle.textContent = lyricState.syncMode ? t("studio.lrc_raw") : t("studio.lrc_view");

  $("song-lyrics").hidden = hasLines && lyricState.syncMode;
  $("lrc-sync-view").hidden = !(hasLines && lyricState.syncMode);
  $("lrc-sync-view").classList.toggle("expanded", lyricState.expanded);
  $("lrc-editor-box").hidden = !lyricState.editOpen;
}

function highlightLyrics(pos) {
  const view = $("lrc-sync-view");
  if (!view || view.hidden || !lyricState.items.length) return;
  let idx = -1;
  for (let i = 0; i < lyricState.items.length; i++) {
    if (lyricState.items[i].time <= pos + 0.15) idx = i;
    else break;
  }
  if (idx === lyricState.activeIdx) return;
  lyricState.activeIdx = idx;
  const children = view.children;
  for (let i = 0; i < children.length; i++) {
    children[i].classList.toggle("active", i === idx);
    children[i].classList.toggle("past", idx >= 0 && i < idx);
  }
  if (idx >= 0 && children[idx]) {
    children[idx].scrollIntoView({ block: "center", behavior: "smooth" });
  }
}

function renderLyricsTimeline(rawText, dur = audioDuration) {
  lyricState.raw = (rawText || "").trim();
  lyricState.lastDur = dur || 0;
  lyricState.activeIdx = -1;

  const cal = lyricState.sid ? loadLyricCal(lyricState.sid) : { offset: 0, anchors: [] };
  lyricState.items = parseLyricsTimeline(lyricState.raw, dur, cal);
  lyricState.hasLrc = lyricState.items.some((it) => it.hasLrc);
  $("lrc-editor").value = lyricState.raw;

  const view = $("lrc-sync-view");
  view.replaceChildren();
  lyricState.items.forEach((item, idx) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `lrc-line${item.isTag ? " tag" : ""}`;
    btn.textContent = item.text;
    btn.title = fmtClock(item.time);
    let clickTimer = null;
    btn.addEventListener("click", () => {
      clearTimeout(clickTimer);
      clickTimer = setTimeout(() => window.studioSeekAudio?.(item.time), 180);
    });
    btn.addEventListener("dblclick", (e) => {
      e.preventDefault();
      clearTimeout(clickTimer);
      if (!lyricState.sid) return;
      const curCal = loadLyricCal(lyricState.sid);
      if (lyricState.hasLrc) {
        const delta = audioPos - (item.time - curCal.offset);
        curCal.offset = Math.round(delta * 10) / 10;
      } else {
        curCal.anchors = curCal.anchors.filter((a) => a.idx !== idx);
        curCal.anchors.push({ idx, time: Math.max(0, audioPos) });
      }
      saveLyricCal(lyricState.sid, curCal);
      renderLyricsTimeline(lyricState.raw, audioDuration);
    });
    view.appendChild(btn);
  });

  updateLyricControls();
  highlightLyrics(audioPos);
}

$("lyrics-lrc-toggle")?.addEventListener("click", () => {
  lyricState.syncMode = !lyricState.syncMode;
  updateLyricControls();
  if (lyricState.syncMode) highlightLyrics(audioPos);
});

$("lyrics-expand")?.addEventListener("click", () => {
  lyricState.expanded = !lyricState.expanded;
  updateLyricControls();
});

$("lyrics-edit-toggle")?.addEventListener("click", () => {
  lyricState.editOpen = !lyricState.editOpen;
  updateLyricControls();
});

for (const [id, delta] of [["lyrics-minus", -0.5], ["lyrics-plus", 0.5]]) {
  $(id)?.addEventListener("click", () => {
    if (!lyricState.sid) return;
    const cal = loadLyricCal(lyricState.sid);
    cal.offset = Math.round((cal.offset + delta) * 10) / 10;
    saveLyricCal(lyricState.sid, cal);
    renderLyricsTimeline(lyricState.raw, audioDuration);
  });
}

$("lyrics-reset")?.addEventListener("click", () => {
  if (!lyricState.sid) return;
  saveLyricCal(lyricState.sid, null);
  renderLyricsTimeline(lyricState.raw, audioDuration);
});

$("lyrics-import-btn")?.addEventListener("click", () => {
  $("lyrics-import-file").value = "";
  $("lyrics-import-file").click();
});

$("lyrics-import-file")?.addEventListener("change", async (e) => {
  const file = e.target.files?.[0];
  const sid = activeId();
  if (!file || !sid) return;
  try {
    const text = await file.text();
    await api("/api/studio/save-lyrics", { method: "POST", json: { id: sid, lrc: text } });
    lyricState.syncMode = true;
    renderLyricsTimeline(text, audioDuration);
    toast(t("studio.lrc_saved"));
  } catch (err) {
    showError(err);
  }
});

$("lyrics-align")?.addEventListener("click", async () => {
  const sid = activeId();
  if (!sid) return;
  const btn = $("lyrics-align");
  btn.disabled = true;
  try {
    toast(t("studio.align_running"));
    const rawLyrics =
      lyricState.raw ||
      currentVersion?.options?.lyrics?.trim() ||
      document.querySelector('#form textarea[name="lyrics"]')?.value?.trim() ||
      undefined;
    const res = await api("/api/studio/align-lyrics", { method: "POST", json: { id: sid, lyrics: rawLyrics } });
    saveLyricCal(sid, null);
    lyricState.syncMode = true;
    renderLyricsTimeline(res.lrc || rawLyrics || "", audioDuration);
    toast(t("studio.align_done"));
  } catch (err) {
    showError(err);
  } finally {
    btn.disabled = !activeId();
  }
});

$("lrc-save")?.addEventListener("click", async () => {
  const sid = activeId();
  if (!sid) return;
  try {
    const lrc = $("lrc-editor").value;
    await api("/api/studio/save-lyrics", { method: "POST", json: { id: sid, lrc } });
    lyricState.editOpen = false;
    lyricState.syncMode = true;
    renderLyricsTimeline(lrc, audioDuration);
    toast(t("studio.lrc_saved"));
  } catch (err) {
    showError(err);
  }
});

window.addEventListener("studio:audio", (e) => {
  audioPos = Number(e.detail?.position || 0);
  const frontier = Number(e.detail?.frontier || 0);
  if (frontier > 0) {
    const durChanged = Math.abs(frontier - audioDuration) > 2;
    audioDuration = frontier;
    if (durChanged && lyricState.raw && !lyricState.hasLrc) {
      renderLyricsTimeline(lyricState.raw, audioDuration);
    }
  }
  highlightLyrics(audioPos);
});

// ============================================================================
// 4. 5-Stem Separation Mixer (Synced Timeline + Waveform + M/S + Volume)
// ============================================================================
const stemsState = {
  sid: null,
  mode: "vocals_inst",
  stems: [],
  bars: {},
  players: new Map(),
  muted: new Set(),
  soloed: new Set(),
  volumes: {},
  playing: false,
  time: 0,
  duration: 0,
  raf: 0,
};

function visibleStemIds() {
  return stemsState.mode === "vocals_inst"
    ? ["vocals", "instrumental"]
    : ["vocals", "drums", "bass", "other"];
}

function stopStemMixer() {
  stemsState.playing = false;
  cancelAnimationFrame(stemsState.raf);
  for (const a of stemsState.players.values()) {
    a.pause();
  }
  updateStemsHeader();
}

function resetStemMixer(sid) {
  stopStemMixer();
  for (const a of stemsState.players.values()) {
    a.src = "";
  }
  stemsState.players.clear();
  stemsState.muted.clear();
  stemsState.soloed.clear();
  stemsState.volumes = {};
  stemsState.sid = sid;
  stemsState.stems = [];
  stemsState.bars = {};
  stemsState.time = 0;
  stemsState.duration = 0;
}

function applyStemMixGains() {
  const hasSolo = stemsState.soloed.size > 0;
  for (const [id, audio] of stemsState.players.entries()) {
    const audible = hasSolo ? stemsState.soloed.has(id) : !stemsState.muted.has(id);
    audio.muted = !audible;
    audio.volume = stemsState.volumes[id] ?? 1;
    const row = document.querySelector(`.stem-row[data-stem="${id}"]`);
    if (row) {
      row.classList.toggle("muted", !audible);
      row.classList.toggle("active", stemsState.playing && audible);
      const mBtn = row.querySelector(".stem-m-btn");
      const sBtn = row.querySelector(".stem-s-btn");
      const pBtn = row.querySelector(".stem-play-btn");
      if (mBtn) mBtn.classList.toggle("on-mute", stemsState.muted.has(id));
      if (sBtn) sBtn.classList.toggle("on-solo", stemsState.soloed.has(id));
      if (pBtn) pBtn.innerHTML = stemsState.playing && audible ? SVG_PAUSE : SVG_PLAY;
    }
  }
}

function updateStemsHeader() {
  const timeEl = $("stems-time");
  if (timeEl) timeEl.textContent = `${fmtClock(stemsState.time)} / ${fmtClock(stemsState.duration)}`;
  const playBtn = $("stems-play-toggle");
  if (playBtn) {
    playBtn.hidden = stemsState.stems.length === 0;
    playBtn.textContent = stemsState.playing ? t("player.paused") : t("now.play");
  }
}

function tickStemWaveforms() {
  const leader = [...stemsState.players.values()][0];
  if (leader) {
    if (Number.isFinite(leader.duration) && leader.duration > 0) stemsState.duration = leader.duration;
    stemsState.time = leader.currentTime || 0;
    if (leader.ended) {
      stopStemMixer();
      applyStemMixGains();
      return;
    }
  }
  const ratio = stemsState.duration > 0 ? stemsState.time / stemsState.duration : 0;
  for (const id of visibleStemIds()) {
    const canvas = document.querySelector(`.stem-row[data-stem="${id}"] canvas`);
    if (canvas) drawBarsCanvas(canvas, stemsState.bars[id], ratio, true);
  }
  updateStemsHeader();
  if (stemsState.playing) {
    stemsState.raf = requestAnimationFrame(tickStemWaveforms);
  }
}

function ensureVisibleStemPlayers() {
  const allowed = new Set(visibleStemIds());
  for (const [id, audio] of [...stemsState.players.entries()]) {
    if (!allowed.has(id)) {
      audio.pause();
      audio.src = "";
      stemsState.players.delete(id);
    }
  }
  for (const st of stemsState.stems) {
    const id = typeof st === "string" ? st : st.id;
    if (!allowed.has(id) || stemsState.players.has(id)) continue;
    const url = `/api/studio/stems/${encodeURIComponent(stemsState.sid)}/${encodeURIComponent(id)}`;
    const audio = new Audio(url);
    audio.preload = "auto";
    audio.addEventListener("loadedmetadata", () => {
      if (Number.isFinite(audio.duration) && audio.duration > stemsState.duration) {
        stemsState.duration = audio.duration;
        updateStemsHeader();
      }
    });
    stemsState.players.set(id, audio);
  }
}

async function startStemMixer(seekSec = null) {
  if (!stemsState.stems.length) return;
  window.studioPauseAudio?.();
  ensureVisibleStemPlayers();
  const target = seekSec !== null ? Math.max(0, seekSec) : stemsState.time;
  applyStemMixGains();
  for (const audio of stemsState.players.values()) {
    try {
      if (Math.abs((audio.currentTime || 0) - target) > 0.08) audio.currentTime = target;
    } catch {}
  }
  stemsState.playing = true;
  await Promise.all([...stemsState.players.values()].map((a) => a.play().catch(() => {})));
  applyStemMixGains();
  updateStemsHeader();
  cancelAnimationFrame(stemsState.raf);
  stemsState.raf = requestAnimationFrame(tickStemWaveforms);
}

function seekStemMixer(sec) {
  stemsState.time = Math.max(0, Math.min(stemsState.duration || sec, sec));
  for (const audio of stemsState.players.values()) {
    try { audio.currentTime = stemsState.time; } catch {}
  }
  tickStemWaveforms();
}

function renderStemsUI() {
  const hasStems = stemsState.stems.length > 0;
  $("stems-empty-preview").hidden = hasStems;
  $("stems-list").hidden = !hasStems;
  $("stems-extract-btn").hidden = hasStems;

  if (!hasStems) {
    const previewBars = makeWaveBars(stemsState.sid || "preview", 110);
    requestAnimationFrame(() => drawBarsCanvas($("stems-preview-wave"), previewBars, 0, false));
    updateStemsHeader();
    return;
  }

  ensureVisibleStemPlayers();
  const list = $("stems-list");
  list.replaceChildren();
  const allowed = new Set(visibleStemIds());
  const filtered = stemsState.stems.filter((st) => allowed.has(typeof st === "string" ? st : st.id));
  const titleBase = (currentVersion?.title || stemsState.sid || "song").replace(/[\\/:*?"<>|]+/g, "_");

  for (const st of filtered) {
    const id = typeof st === "string" ? st : st.id;
    const label = t(`studio.stem.${id}`) || id;
    const url = `/api/studio/stems/${encodeURIComponent(stemsState.sid)}/${encodeURIComponent(id)}`;
    stemsState.bars[id] = stemsState.bars[id] || makeWaveBars(`${stemsState.sid}-${id}`, 84);

    const row = document.createElement("div");
    row.className = "stem-row";
    row.dataset.stem = id;

    const playBtn = document.createElement("button");
    playBtn.type = "button";
    playBtn.className = "quiet stem-play-btn";
    playBtn.innerHTML = SVG_PLAY;
    playBtn.addEventListener("click", () => {
      const onlyThis = stemsState.soloed.size === 1 && stemsState.soloed.has(id);
      if (stemsState.playing && onlyThis) {
        stopStemMixer();
        applyStemMixGains();
      } else {
        stemsState.soloed.clear();
        stemsState.soloed.add(id);
        startStemMixer();
      }
    });

    const nameEl = document.createElement("span");
    nameEl.className = "stem-name";
    nameEl.textContent = label;

    const waveWrap = document.createElement("div");
    waveWrap.className = "stem-wave-wrap";
    const canvas = document.createElement("canvas");
    canvas.width = 480;
    canvas.height = 36;
    waveWrap.appendChild(canvas);
    waveWrap.addEventListener("click", (e) => {
      const r = waveWrap.getBoundingClientRect();
      const frac = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width));
      const dur = stemsState.duration || audioDuration || 60;
      const target = frac * dur;
      if (!stemsState.playing) {
        stemsState.soloed.clear();
        stemsState.soloed.add(id);
        startStemMixer(target);
      } else {
        seekStemMixer(target);
      }
    });

    const msWrap = document.createElement("div");
    msWrap.className = "stem-ms";
    const mBtn = document.createElement("button");
    mBtn.type = "button";
    mBtn.className = "quiet stem-m-btn";
    mBtn.textContent = "M";
    mBtn.title = "Mute";
    mBtn.addEventListener("click", () => {
      if (stemsState.muted.has(id)) stemsState.muted.delete(id);
      else stemsState.muted.add(id);
      applyStemMixGains();
    });
    const sBtn = document.createElement("button");
    sBtn.type = "button";
    sBtn.className = "quiet stem-s-btn";
    sBtn.textContent = "S";
    sBtn.title = "Solo";
    sBtn.addEventListener("click", () => {
      if (stemsState.soloed.has(id)) stemsState.soloed.delete(id);
      else stemsState.soloed.add(id);
      applyStemMixGains();
    });
    msWrap.append(mBtn, sBtn);

    const vol = document.createElement("input");
    vol.type = "range";
    vol.className = "stem-vol";
    vol.min = "0";
    vol.max = "100";
    vol.value = String(Math.round((stemsState.volumes[id] ?? 1) * 100));
    vol.addEventListener("input", () => {
      stemsState.volumes[id] = Number(vol.value) / 100;
      applyStemMixGains();
    });

    const dl = document.createElement("a");
    dl.className = "link";
    dl.href = url;
    dl.download = `${titleBase}-${label}.wav`;
    dl.textContent = "WAV";
    dl.addEventListener("click", (e) => {
      e.preventDefault();
      triggerDownload(url, dl.download);
    });

    row.append(playBtn, nameEl, waveWrap, msWrap, vol, dl);
    list.appendChild(row);
  }

  applyStemMixGains();
  requestAnimationFrame(tickStemWaveforms);
}

async function runStemExtraction() {
  const sid = activeId();
  if (!sid) return;
  $("stems-panel").hidden = false;
  $("stems-panel").open = true;
  if (stemsState.stems.length) {
    $("stems-panel").scrollIntoView({ behavior: "smooth", block: "nearest" });
    return;
  }
  const btnA = $("stems-separate");
  const btnB = $("stems-extract-btn");
  btnA.disabled = true;
  btnB.disabled = true;
  $("stems-status").textContent = t("studio.stems_running");
  try {
    toast(t("studio.stems_running"));
    const res = await api("/api/studio/stems", { method: "POST", json: { id: sid } });
    if (activeId() !== sid) return;
    stemsState.stems = res.stems || [];
    renderStemsUI();
    toast(t("studio.stems_done"));
  } catch (err) {
    $("stems-status").textContent = t("studio.stems_empty");
    showError(err);
  } finally {
    btnA.disabled = !activeId();
    btnB.disabled = false;
  }
}

$("stems-separate")?.addEventListener("click", runStemExtraction);
$("stems-extract-btn")?.addEventListener("click", runStemExtraction);

$("stems-play-toggle")?.addEventListener("click", () => {
  if (stemsState.playing) {
    stopStemMixer();
    applyStemMixGains();
  } else {
    stemsState.soloed.clear();
    startStemMixer();
  }
});

document.querySelectorAll(".stems-mode-tab").forEach((tab) => {
  tab.addEventListener("click", () => {
    const wasPlaying = stemsState.playing;
    stopStemMixer();
    stemsState.mode = tab.dataset.stemMode;
    stemsState.soloed.clear();
    document.querySelectorAll(".stems-mode-tab").forEach((other) => {
      other.setAttribute("aria-selected", String(other === tab));
    });
    renderStemsUI();
    if (wasPlaying && stemsState.stems.length) startStemMixer();
  });
});

// ============================================================================
// 5. Audio Patch inside native #retake-panel
// ============================================================================
$("patch-run")?.addEventListener("click", async () => {
  const sid = activeId();
  if (!sid) return;
  const btn = $("patch-run");
  btn.disabled = true;
  try {
    const res = await api("/api/studio/audio/patch", {
      method: "POST",
      json: {
        dst_id: sid,
        src_id: $("patch-src").value.trim() || sid,
        mode: $("patch-mode").value,
        dst_start: Number($("cut")?.value || 0),
        dst_end: Number($("patch-end")?.value || 10),
      },
    });
    const preview = $("patch-preview");
    preview.src = res.url;
    preview.hidden = false;
    preview.play().catch(() => {});
    toast(t("studio.patch_done"));
  } catch (err) {
    showError(err);
  } finally {
    btn.disabled = !activeId();
  }
});

// ============================================================================
// 6. Session Lifecycle Sync
// ============================================================================
window.addEventListener("studio:session", async (e) => {
  currentVersion = e.detail || null;
  const sid = activeId();
  const disabled = !sid || isPlanOnly(currentVersion) || isNonMusic(currentVersion);
  audioPos = 0;
  audioDuration = Number(currentVersion?.options?.duration || 0);

  $("stems-separate").disabled = disabled;
  $("lyrics-align").disabled = disabled;
  $("patch-run").disabled = disabled;
  const patchPreview = $("patch-preview");
  if (patchPreview) {
    patchPreview.pause();
    patchPreview.removeAttribute("src");
    patchPreview.hidden = true;
  }
  if ($("patch-src") && sid) $("patch-src").value = sid;

  resetStemMixer(sid);
  $("stems-panel").hidden = disabled;
  $("stems-panel").open = false;
  renderStemsUI();

  lyricState.sid = sid;
  lyricState.editOpen = false;
  lyricState.syncMode = !Boolean(currentVersion?.options?.upload);
  const baseLyrics = (currentVersion?.options?.lyrics || "").trim();
  renderLyricsTimeline(disabled ? "" : baseLyrics, audioDuration);

  if (!sid || disabled) return;
  try {
    const s = await api(`/api/studio/session/${encodeURIComponent(sid)}`);
    if (activeId() !== sid) return;
    if (s.lrc) {
      renderLyricsTimeline(s.lrc, audioDuration);
    }
    if (Array.isArray(s.stems) && s.stems.length) {
      stemsState.stems = s.stems;
      renderStemsUI();
      $("stems-panel").open = true;
    }
  } catch {
    // No Studio artifacts yet.
  }
});

// ============================================================================
// 7. Inline AI Songwriting + Settings LLM Multi-Profile Config (1:1 ACE-Music)
// ============================================================================
const LLM_DEFAULTS = {
  ollama: { baseUrl: "http://127.0.0.1:11434/v1", model: "qwen2.5:7b", keyLabelKey: "studio.llm_api_key_ollama" },
  openai: { baseUrl: "https://api.openai.com/v1", model: "gpt-4o-mini", keyLabel: "API Key" },
  anthropic: { baseUrl: "https://api.anthropic.com", model: "claude-sonnet-4-20250514", keyLabel: "API Key" },
};

let llmConfigState = { activeProfileId: "", profiles: [] };
const llmUi = { editingId: null, editingMaskedKey: "", fetchSeq: 0 };
const lyricsAi = { undo: [], redo: [], abort: null };

function getComposerField(name) {
  return document.querySelector(`#form [name="${name}"]`);
}

function resolveLlmSubmitKey(raw) {
  const s = (raw || "").trim();
  return llmUi.editingId && llmUi.editingMaskedKey && s === llmUi.editingMaskedKey ? "" : s;
}

function showLlmTestResult(res) {
  const el = $("llm-test-result");
  if (!el) return;
  if (!res) { el.hidden = true; return; }
  el.hidden = false;
  el.className = `llm-test-banner ${res.ok ? "ok" : "err"}`;
  el.textContent = res.ok
    ? `${res.message || t("studio.llm_conn_ok")}${res.latencyMs != null ? ` (${res.latencyMs}ms)` : ""}`
    : t("studio.llm_conn_fail", { error: res.error || t("studio.llm_unknown_err") });
}

function syncLlmSummaryUI() {
  const active = (llmConfigState.profiles || []).find((p) => p.id === llmConfigState.activeProfileId) || null;
  if ($("llm-settings-summary")) {
    $("llm-settings-summary").textContent = active ? `${active.model || active.name} (${active.provider})` : t("studio.llm_unconfigured");
  }
  const fab = $("btn-lyrics-ai");
  if (fab) {
    fab.title = active ? `${t("studio.ai_fab_title")} (${active.model || active.name})` : t("studio.ai_fab_unconfigured");
  }
}

function resetLlmModelSelect() {
  const sel = $("llm-model-select");
  const inp = $("llm-model");
  if (sel) { sel.replaceChildren(); sel.hidden = true; }
  if (inp) inp.hidden = false;
}

function closeLlmForm() {
  llmUi.editingId = null;
  llmUi.editingMaskedKey = "";
  if ($("llm-form")) $("llm-form").hidden = true;
  if ($("llm-models-error")) $("llm-models-error").hidden = true;
}

let llmAutoFetchTimer = null;
function scheduleAutoFetchModels(delayMs = 450) {
  clearTimeout(llmAutoFetchTimer);
  llmAutoFetchTimer = setTimeout(() => {
    if ($("llm-form")?.hidden) return;
    const baseUrl = $("llm-base-url")?.value.trim() || "";
    const provider = $("llm-provider")?.value || "openai";
    const key = resolveLlmSubmitKey($("llm-api-key")?.value || "");
    if (!/^https?:\/\/.+/i.test(baseUrl)) return;
    if (provider !== "ollama" && !key && !llmUi.editingId) return;
    fetchLlmModels({ silent: true });
  }, delayMs);
}

async function fetchLlmModels(opts = {}) {
  const baseUrl = $("llm-base-url")?.value.trim() || "";
  if (!/^https?:\/\/.+/i.test(baseUrl)) {
    if (!opts.silent && $("llm-models-error")) {
      $("llm-models-error").textContent = t("studio.llm_invalid_url");
      $("llm-models-error").hidden = false;
    }
    return;
  }
  const seq = ++llmUi.fetchSeq;
  const btn = $("btn-llm-fetch-models");
  if (btn) { btn.disabled = true; btn.textContent = t("studio.llm_fetching"); }
  if ($("llm-models-error")) $("llm-models-error").hidden = true;
  try {
    const data = await api("/api/studio/llm/models", {
      method: "POST",
      json: {
        ...(llmUi.editingId ? { id: llmUi.editingId } : {}),
        provider: $("llm-provider").value,
        baseUrl,
        apiKey: resolveLlmSubmitKey($("llm-api-key").value),
      },
    });
    if (seq !== llmUi.fetchSeq) return;
    const models = Array.isArray(data.models) ? data.models : [];
    const sel = $("llm-model-select");
    const inp = $("llm-model");
    if (models.length && sel && inp) {
      sel.replaceChildren();
      for (const m of models) {
        const opt = document.createElement("option");
        opt.value = m;
        opt.textContent = m;
        sel.appendChild(opt);
      }
      const customOpt = document.createElement("option");
      customOpt.value = "__custom__";
      customOpt.textContent = t("studio.llm_custom_model");
      sel.appendChild(customOpt);
      const cur = inp.value.trim();
      const picked = cur && models.includes(cur) ? cur : models[0];
      sel.value = picked;
      inp.value = picked;
      sel.hidden = false;
      inp.hidden = true;
    } else {
      resetLlmModelSelect();
      if (!opts.silent && $("llm-models-error")) {
        $("llm-models-error").textContent = t("studio.llm_no_models");
        $("llm-models-error").hidden = false;
      }
    }
  } catch (err) {
    if (seq !== llmUi.fetchSeq) return;
    resetLlmModelSelect();
    if (!opts.silent && $("llm-models-error")) {
      $("llm-models-error").textContent = err.message || String(err);
      $("llm-models-error").hidden = false;
    }
  } finally {
    if (seq === llmUi.fetchSeq && btn) {
      btn.disabled = false;
      btn.textContent = t("studio.llm_refresh");
    }
  }
}

function openLlmForm(profile = null) {
  showLlmTestResult(null);
  if ($("llm-models-error")) $("llm-models-error").hidden = true;
  resetLlmModelSelect();
  if (profile) {
    llmUi.editingId = profile.id;
    llmUi.editingMaskedKey = profile.apiKeyMasked || "";
    $("llm-form-title").textContent = t("studio.llm_edit_title");
    $("llm-name").value = profile.name || "";
    $("llm-provider").value = profile.provider || "openai";
    $("llm-base-url").value = profile.baseUrl || "";
    $("llm-api-key").type = profile.apiKeyMasked ? "text" : "password";
    $("llm-api-key").value = profile.apiKeyMasked || "";
    $("llm-api-key-label").textContent = t("studio.llm_api_key_keep");
    $("llm-model").value = profile.model || "";
  } else {
    llmUi.editingId = null;
    llmUi.editingMaskedKey = "";
    $("llm-form-title").textContent = t("studio.llm_add_title");
    $("llm-name").value = "";
    $("llm-provider").value = "ollama";
    $("llm-base-url").value = LLM_DEFAULTS.ollama.baseUrl;
    $("llm-api-key").type = "password";
    $("llm-api-key").value = "";
    $("llm-api-key-label").textContent = t(LLM_DEFAULTS.ollama.keyLabelKey);
    $("llm-model").value = LLM_DEFAULTS.ollama.model;
  }
  $("llm-form").hidden = false;
  scheduleAutoFetchModels(60);
}

async function runLlmTest(payload) {
  showLlmTestResult({ ok: true, message: t("studio.llm_testing") });
  try {
    const res = await api("/api/studio/llm/test", { method: "POST", json: payload });
    showLlmTestResult(res);
  } catch (err) {
    showLlmTestResult({ ok: false, error: err.message || String(err) });
  }
}

function renderLlmProfiles() {
  const list = $("llm-profile-list");
  if (!list) return;
  list.replaceChildren();
  if (!llmConfigState.profiles?.length) {
    const empty = document.createElement("div");
    empty.className = "hint";
    empty.style.cssText = "font-size:11.5px;padding:6px 2px;";
    empty.textContent = t("studio.llm_empty");
    list.appendChild(empty);
    return;
  }
  for (const p of llmConfigState.profiles) {
    const active = p.id === llmConfigState.activeProfileId;
    const card = document.createElement("div");
    card.className = `llm-profile-card${active ? " active" : ""}`;
    const main = document.createElement("div");
    main.className = "llm-profile-main";
    const row = document.createElement("div");
    row.className = "llm-profile-title-row";
    const title = document.createElement("span");
    title.className = "llm-profile-title";
    title.textContent = p.model || p.name;
    const provTag = document.createElement("span");
    provTag.className = "llm-tag";
    provTag.textContent = p.provider;
    row.append(title, provTag);
    if (active) {
      const cur = document.createElement("span");
      cur.className = "llm-tag current";
      cur.textContent = t("studio.llm_current");
      row.appendChild(cur);
    }
    const sub = document.createElement("div");
    sub.className = "llm-profile-sub";
    sub.textContent = `${p.name && p.name !== p.model ? `${p.name} · ` : ""}${p.baseUrl}${p.hasApiKey ? ` · ${p.apiKeyMasked}` : ""}`;
    main.append(row, sub);

    const acts = document.createElement("div");
    acts.className = "llm-profile-actions";
    const btnTest = document.createElement("button");
    btnTest.type = "button";
    btnTest.className = "llm-mini-btn";
    btnTest.textContent = t("studio.llm_btn_test");
    btnTest.onclick = () => runLlmTest({ id: p.id, provider: p.provider });
    acts.appendChild(btnTest);

    if (!active) {
      const btnUse = document.createElement("button");
      btnUse.type = "button";
      btnUse.className = "llm-mini-btn use";
      btnUse.textContent = t("studio.llm_btn_use");
      btnUse.onclick = async () => {
        try {
          llmConfigState = await api("/api/studio/llm/config/activate", { method: "POST", json: { id: p.id } });
          syncLlmSummaryUI();
          renderLlmProfiles();
        } catch (err) { showLlmTestResult({ ok: false, error: err.message }); }
      };
      acts.appendChild(btnUse);
    }

    const btnEdit = document.createElement("button");
    btnEdit.type = "button";
    btnEdit.className = "llm-mini-btn";
    btnEdit.textContent = t("studio.llm_btn_edit");
    btnEdit.onclick = () => openLlmForm(p);

    const btnDel = document.createElement("button");
    btnDel.type = "button";
    btnDel.className = "llm-mini-btn danger";
    btnDel.textContent = t("studio.ai_delete");
    btnDel.onclick = async () => {
      try {
        llmConfigState = await api("/api/studio/llm/config/delete", { method: "POST", json: { id: p.id } });
        if (llmUi.editingId === p.id) closeLlmForm();
        syncLlmSummaryUI();
        renderLlmProfiles();
      } catch (err) { showLlmTestResult({ ok: false, error: err.message }); }
    };
    acts.append(btnEdit, btnDel);
    card.append(main, acts);
    list.appendChild(card);
  }
}

async function loadAiProfiles() {
  try {
    llmConfigState = await api("/api/studio/llm/config");
    syncLlmSummaryUI();
    renderLlmProfiles();
  } catch { /* ignore if unavailable */ }
}

function openLlmSettings(openFormIfEmpty = false) {
  $("ai-dialog")?.close();
  $("settings-open")?.click();
  if ($("llm-settings-details")) $("llm-settings-details").open = true;
  loadAiProfiles().then(() => {
    if (openFormIfEmpty && !llmConfigState.profiles?.length) openLlmForm(null);
  });
  requestAnimationFrame(() => $("llm-settings")?.scrollIntoView({ behavior: "smooth", block: "start" }));
}

function syncLyricsHistoryBtns() {
  if ($("btn-lyrics-undo")) $("btn-lyrics-undo").hidden = lyricsAi.undo.length === 0;
  if ($("btn-lyrics-redo")) $("btn-lyrics-redo").hidden = lyricsAi.redo.length === 0;
}

function setLyricsAiLoading(loading) {
  if ($("lyrics-ai-skeleton")) $("lyrics-ai-skeleton").hidden = !loading;
  if ($("btn-lyrics-ai-send")) $("btn-lyrics-ai-send").classList.toggle("loading", loading);
}

function applyComposerDraft(res, { overwriteCaption = false } = {}) {
  const lyr = getComposerField("lyrics");
  const cap = getComposerField("caption");
  const bpm = getComposerField("bpm");
  const key = getComposerField("keyscale");
  const lang = getComposerField("language");
  if (lyr && res.lyrics) {
    if (lyr.value !== res.lyrics) {
      lyricsAi.undo.push(lyr.value);
      if (lyricsAi.undo.length > 20) lyricsAi.undo.shift();
      lyricsAi.redo = [];
      syncLyricsHistoryBtns();
    }
    lyr.value = res.lyrics;
    lyr.dispatchEvent(new Event("input", { bubbles: true }));
  }
  if (cap && res.caption && (overwriteCaption || !cap.value.trim())) {
    cap.value = res.caption;
    cap.dispatchEvent(new Event("input", { bubbles: true }));
  }
  if (bpm && !bpm.value && res.bpm) {
    bpm.value = String(res.bpm);
    bpm.dispatchEvent(new Event("input", { bubbles: true }));
  }
  if (key && !key.value && res.keyscale) {
    key.value = res.keyscale;
    key.dispatchEvent(new Event("change", { bubbles: true }));
  }
  if (lang && !lang.value && res.language) {
    lang.value = res.language;
    lang.dispatchEvent(new Event("change", { bubbles: true }));
  }
}

async function toggleLyricsAiBar(forceOpen) {
  const bar = $("lyrics-ai-bar");
  const fab = $("btn-lyrics-ai");
  if (!bar || !fab) return;
  const open = typeof forceOpen === "boolean" ? forceOpen : bar.hidden;
  if (open && !llmConfigState.activeProfileId) {
    await loadAiProfiles();
    if (!llmConfigState.activeProfileId) {
      openLlmSettings(true);
      showLlmTestResult({ ok: false, error: t("studio.llm_need_profile") });
      return;
    }
  }
  bar.hidden = !open;
  fab.classList.toggle("active", open);
  if (open) $("lyrics-ai-prompt")?.focus();
}

async function runInlineLyricsAi(customPrompt) {
  if (lyricsAi.abort) {
    lyricsAi.abort.abort();
    return;
  }
  const promptEl = $("lyrics-ai-prompt");
  const idea = (customPrompt ?? promptEl?.value ?? "").trim();
  if (!idea) {
    promptEl?.focus();
    return;
  }
  if (promptEl && customPrompt !== undefined) promptEl.value = customPrompt;
  if (!llmConfigState.activeProfileId) {
    await toggleLyricsAiBar(true);
    return;
  }
  const ac = new AbortController();
  lyricsAi.abort = ac;
  setLyricsAiLoading(true);
  try {
    const res = await api("/api/studio/llm/inspire", {
      method: "POST",
      signal: ac.signal,
      json: {
        prompt: idea,
        instrumental: false,
        style_hint: getComposerField("caption")?.value.trim() || "",
        existing_lyrics: getComposerField("lyrics")?.value.trim() || "",
      },
    });
    applyComposerDraft(res);
    toggleLyricsAiBar(false);
  } catch (err) {
    if (err?.name !== "AbortError") showError(err);
  } finally {
    if (lyricsAi.abort === ac) lyricsAi.abort = null;
    setLyricsAiLoading(false);
  }
}

$("btn-lyrics-ai")?.addEventListener("click", () => toggleLyricsAiBar());
$("btn-lyrics-ai-send")?.addEventListener("click", () => runInlineLyricsAi());
$("lyrics-ai-prompt")?.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    runInlineLyricsAi();
  }
});
document.querySelectorAll(".lyrics-ai-chip").forEach((btn) => {
  btn.addEventListener("click", () => runInlineLyricsAi(btn.dataset.prompt || btn.textContent.trim()));
});
$("btn-lyrics-undo")?.addEventListener("click", () => {
  const lyr = getComposerField("lyrics");
  if (!lyricsAi.undo.length || !lyr) return;
  lyricsAi.redo.push(lyr.value);
  lyr.value = lyricsAi.undo.pop();
  lyr.dispatchEvent(new Event("input", { bubbles: true }));
  syncLyricsHistoryBtns();
});
$("btn-lyrics-redo")?.addEventListener("click", () => {
  const lyr = getComposerField("lyrics");
  if (!lyricsAi.redo.length || !lyr) return;
  lyricsAi.undo.push(lyr.value);
  lyr.value = lyricsAi.redo.pop();
  lyr.dispatchEvent(new Event("input", { bubbles: true }));
  syncLyricsHistoryBtns();
});

let mediaThemeIdx = 0;

function openMediaSongModal() {
  const themes = t("studio.media_theme_list").split("|");
  mediaThemeIdx = (mediaThemeIdx + 1) % themes.length;
  const themeEl = $("media-theme-word");
  if (themeEl) {
    const preset = themes[mediaThemeIdx] || t("studio.media_theme_default");
    themeEl.placeholder = preset;
    if (!themeEl.dataset.custom) themeEl.value = preset;
  }
  if ($("media-upload-status")) $("media-upload-status").textContent = t("studio.media_drop");
  $("media-upload-dropzone")?.classList.remove("loading");
  $("ai-dialog")?.showModal();
}

function imageFileToDataUrl(file, maxSide = 1024) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      URL.revokeObjectURL(url);
      const scale = Math.min(1, maxSide / Math.max(img.width || 1, img.height || 1));
      const c = document.createElement("canvas");
      c.width = Math.max(1, Math.round(img.width * scale));
      c.height = Math.max(1, Math.round(img.height * scale));
      c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
      resolve(c.toDataURL("image/jpeg", 0.85));
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error(t("studio.media_img_err", { name: file.name }))); };
    img.src = url;
  });
}

function videoFileToKeyframes(file, maxFrames = 3) {
  return new Promise((resolve, reject) => {
    const v = document.createElement("video");
    v.muted = true;
    v.playsInline = true;
    const url = URL.createObjectURL(file);
    v.onloadedmetadata = async () => {
      const dur = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : 1;
      const ratios = maxFrames === 1 ? [0.2] : [0.15, 0.5, 0.85].slice(0, maxFrames);
      const frames = [];
      for (const r of ratios) {
        await new Promise((resSeek) => {
          v.onseeked = () => resSeek();
          v.currentTime = Math.min(dur - 0.05, Math.max(0, dur * r));
        });
        const scale = Math.min(1, 960 / Math.max(v.videoWidth || 640, v.videoHeight || 360));
        const c = document.createElement("canvas");
        c.width = Math.max(1, Math.round((v.videoWidth || 640) * scale));
        c.height = Math.max(1, Math.round((v.videoHeight || 360) * scale));
        c.getContext("2d").drawImage(v, 0, 0, c.width, c.height);
        frames.push(c.toDataURL("image/jpeg", 0.82));
      }
      URL.revokeObjectURL(url);
      resolve(frames);
    };
    v.onerror = () => { URL.revokeObjectURL(url); reject(new Error(t("studio.media_vid_err", { name: file.name }))); };
    v.src = url;
  });
}

async function handleMediaUploadFiles(fileList) {
  const files = Array.from(fileList || []).slice(0, 4);
  if (!files.length) return;
  const dz = $("media-upload-dropzone");
  const statusEl = $("media-upload-status");
  try {
    dz?.classList.add("loading");
    if (statusEl) statusEl.textContent = t("studio.media_analyzing");
    const images = [];
    for (const f of files) {
      if (f.type.startsWith("video/")) {
        const frames = await videoFileToKeyframes(f, files.length === 1 ? 3 : 1);
        images.push(...frames);
      } else if (f.type.startsWith("image/")) {
        images.push(await imageFileToDataUrl(f));
      }
    }
    if (!images.length) throw new Error(t("studio.media_need_file"));
    const res = await api("/api/studio/llm/analyze-media", {
      method: "POST",
      json: {
        images: images.slice(0, 4),
        hint: ($("media-theme-word")?.value || "").trim() || $("media-theme-word")?.placeholder || "",
      },
    });
    $("ai-dialog")?.close();
    applyComposerDraft(res, { overwriteCaption: true });
    getComposerField("caption")?.focus();
  } catch (err) {
    if (statusEl) statusEl.textContent = t("studio.media_drop");
    showError(err);
  } finally {
    dz?.classList.remove("loading");
  }
}

$("ai-media-cfg-link")?.addEventListener("click", () => openLlmSettings(true));
$("lyrics-ai-media-open")?.addEventListener("click", openMediaSongModal);
$("media-theme-word")?.addEventListener("input", (e) => {
  e.target.dataset.custom = e.target.value.trim() ? "1" : "";
});
$("media-theme-word")?.addEventListener("keydown", (e) => {
  if (e.key === "Enter") { e.preventDefault(); e.target.blur(); }
});
{
  const dz = $("media-upload-dropzone");
  if (dz) {
    dz.addEventListener("click", () => $("media-upload-input")?.click());
    dz.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); $("media-upload-input")?.click(); } });
    dz.addEventListener("dragover", (e) => { e.preventDefault(); dz.classList.add("dragover"); });
    dz.addEventListener("dragleave", () => dz.classList.remove("dragover"));
    dz.addEventListener("drop", (e) => {
      e.preventDefault();
      dz.classList.remove("dragover");
      handleMediaUploadFiles(e.dataTransfer?.files);
    });
  }
  $("media-upload-input")?.addEventListener("change", (e) => {
    const files = e.target.files;
    handleMediaUploadFiles(files);
    e.target.value = "";
  });
}

$("settings-open")?.addEventListener("click", () => loadAiProfiles());
$("btn-llm-add")?.addEventListener("click", () => openLlmForm(null));
$("btn-llm-cancel")?.addEventListener("click", closeLlmForm);
$("llm-model-select")?.addEventListener("change", () => {
  const val = $("llm-model-select").value;
  if (val === "__custom__") {
    $("llm-model-select").hidden = true;
    $("llm-model").hidden = false;
    $("llm-model").focus();
  } else {
    $("llm-model").value = val;
  }
});
$("llm-provider")?.addEventListener("change", () => {
  const p = $("llm-provider").value;
  const def = LLM_DEFAULTS[p] || LLM_DEFAULTS.openai;
  resetLlmModelSelect();
  if (!llmUi.editingId) {
    $("llm-base-url").value = def.baseUrl;
    $("llm-model").value = def.model;
    $("llm-api-key-label").textContent = def.keyLabel;
  }
  scheduleAutoFetchModels(120);
});
$("llm-base-url")?.addEventListener("input", () => scheduleAutoFetchModels(500));
$("llm-base-url")?.addEventListener("change", () => scheduleAutoFetchModels(50));
$("llm-api-key")?.addEventListener("input", () => {
  if (llmUi.editingMaskedKey && $("llm-api-key").value !== llmUi.editingMaskedKey) {
    $("llm-api-key").type = "password";
  }
  scheduleAutoFetchModels(500);
});
$("llm-api-key")?.addEventListener("change", () => scheduleAutoFetchModels(50));
$("btn-llm-fetch-models")?.addEventListener("click", () => fetchLlmModels({ silent: false }));
$("btn-llm-test")?.addEventListener("click", () => runLlmTest({
  ...(llmUi.editingId ? { id: llmUi.editingId } : {}),
  provider: $("llm-provider").value,
  baseUrl: $("llm-base-url").value.trim(),
  apiKey: resolveLlmSubmitKey($("llm-api-key").value),
  model: $("llm-model").value.trim(),
}));
$("btn-llm-save")?.addEventListener("click", async () => {
  const btn = $("btn-llm-save");
  btn.disabled = true;
  try {
    llmConfigState = await api("/api/studio/llm/config/save", {
      method: "POST",
      json: {
        ...(llmUi.editingId ? { id: llmUi.editingId } : {}),
        name: $("llm-name").value.trim(),
        provider: $("llm-provider").value,
        baseUrl: $("llm-base-url").value.trim(),
        apiKey: resolveLlmSubmitKey($("llm-api-key").value),
        model: $("llm-model").value.trim(),
        activate: true,
      },
    });
    closeLlmForm();
    syncLlmSummaryUI();
    renderLlmProfiles();
    showLlmTestResult({ ok: true, message: t("studio.llm_saved_active") });
  } catch (err) {
    showLlmTestResult({ ok: false, error: err.message || String(err) });
  } finally {
    btn.disabled = false;
  }
});

// Preload LLM config on page boot so clicking the sparkle FAB knows immediately if a model is ready
loadAiProfiles();

// ============================================================================
// 8. Static Dialogs: Audio Input (Mic/MIDI), Mashup
// ============================================================================
document.querySelectorAll(".studio-dlg-close").forEach((btn) => {
  btn.addEventListener("click", () => btn.closest("dialog")?.close());
});

function initLedMeter(el, rows = 8) {
  if (!el || el.childElementCount) return;
  for (let i = 0; i < rows * 2; i++) {
    const cell = document.createElement("span");
    cell.className = "led-cell";
    el.appendChild(cell);
  }
}

function updateLedMeter(el, level01) {
  if (!el) return;
  initLedMeter(el);
  const cells = el.children;
  const rows = Math.floor(cells.length / 2);
  const lit = Math.round(Math.max(0, Math.min(1, level01)) * rows);
  for (let r = 0; r < rows; r++) {
    const fromBottom = rows - 1 - r;
    const on = fromBottom < lit;
    const peak = on && fromBottom >= rows - 2;
    for (let c = 0; c < 2; c++) {
      const cell = cells[r * 2 + c];
      cell.classList.toggle("on", on && !peak);
      cell.classList.toggle("peak", peak);
    }
  }
}

// --- Studio Microphone Recorder (1:1 ACE-Music) ---
const recState = {
  recorder: null, stream: null, chunks: [], blob: null, timer: null, startedAt: 0,
  audioCtx: null, analyser: null, monitorGain: null, monitorOn: false, rafId: null,
};

function stopRecorderStream() {
  if (recState.timer) { clearInterval(recState.timer); recState.timer = null; }
  if (recState.rafId) { cancelAnimationFrame(recState.rafId); recState.rafId = null; }
  if (recState.stream) { recState.stream.getTracks().forEach((tr) => tr.stop()); recState.stream = null; }
  if (recState.audioCtx) { recState.audioCtx.close().catch(() => {}); recState.audioCtx = null; }
  recState.analyser = null;
  recState.monitorGain = null;
  recState.recorder = null;
  $("btn-rec-toggle")?.classList.remove("recording");
  updateLedMeter($("rec-meter-l"), 0);
  updateLedMeter($("rec-meter-r"), 0);
}

async function populateMicDevices() {
  const sel = $("rec-device-select");
  if (!sel || !navigator.mediaDevices?.enumerateDevices) return;
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    const mics = devices.filter((d) => d.kind === "audioinput");
    const prev = sel.value;
    sel.innerHTML = `<option value="">${t("studio.mic_default_dev")}</option>`;
    mics.forEach((d, i) => {
      const opt = document.createElement("option");
      opt.value = d.deviceId;
      opt.textContent = d.label || t("studio.mic_dev_n", { n: i + 1 });
      sel.appendChild(opt);
    });
    if (prev && mics.some((m) => m.deviceId === prev)) sel.value = prev;
  } catch { /* ignore */ }
}

function resetRecordModalUI() {
  stopRecorderStream();
  recState.blob = null;
  recState.chunks = [];
  if ($("record-timer")) { $("record-timer").hidden = true; $("record-timer").textContent = "00:00"; }
  if ($("record-status")) { $("record-status").hidden = false; $("record-status").textContent = t("studio.mic_press_r", { key: "R" }); }
  if ($("record-preview")) { $("record-preview").hidden = true; $("record-preview").src = ""; }
  if ($("btn-rec-use")) $("btn-rec-use").hidden = true;
  initLedMeter($("rec-meter-l"));
  initLedMeter($("rec-meter-r"));
}

async function toggleMicRecording() {
  if (recState.recorder && recState.recorder.state === "recording") {
    recState.recorder.stop();
    return;
  }
  if (!navigator.mediaDevices?.getUserMedia) {
    if ($("record-status")) $("record-status").textContent = t("studio.mic_unsupported");
    return;
  }
  try {
    const devId = $("rec-device-select")?.value;
    const constraints = {
      audio: devId ? { deviceId: { exact: devId }, echoCancellation: false } : { echoCancellation: false },
    };
    const stream = await navigator.mediaDevices.getUserMedia(constraints);
    populateMicDevices();
    recState.stream = stream;
    recState.chunks = [];
    recState.blob = null;

    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (AudioCtx) {
      const ctx = new AudioCtx();
      const src = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      const gain = ctx.createGain();
      gain.gain.value = recState.monitorOn ? 0.85 : 0;
      src.connect(analyser);
      src.connect(gain);
      gain.connect(ctx.destination);
      recState.audioCtx = ctx;
      recState.analyser = analyser;
      recState.monitorGain = gain;
      const buf = new Uint8Array(analyser.frequencyBinCount);
      const tickMeter = () => {
        if (!recState.analyser) return;
        recState.analyser.getByteTimeDomainData(buf);
        let sum = 0;
        for (let i = 0; i < buf.length; i++) {
          const v = (buf[i] - 128) / 128;
          sum += v * v;
        }
        const rms = Math.min(1, Math.sqrt(sum / buf.length) * 3.4);
        updateLedMeter($("rec-meter-l"), rms);
        updateLedMeter($("rec-meter-r"), rms * 0.94);
        recState.rafId = requestAnimationFrame(tickMeter);
      };
      recState.rafId = requestAnimationFrame(tickMeter);
    }

    const mime = MediaRecorder.isTypeSupported("audio/webm;codecs=opus") ? "audio/webm;codecs=opus" : "";
    const mr = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
    recState.recorder = mr;
    mr.ondataavailable = (ev) => { if (ev.data?.size) recState.chunks.push(ev.data); };
    mr.onstop = () => {
      stopRecorderStream();
      recState.blob = new Blob(recState.chunks, { type: mr.mimeType || "audio/webm" });
      $("record-preview").src = URL.createObjectURL(recState.blob);
      $("record-preview").hidden = false;
      $("btn-rec-use").hidden = false;
      $("record-status").hidden = false;
      $("record-status").textContent = t("studio.mic_done");
    };
    mr.start();
    recState.startedAt = Date.now();
    $("record-preview").hidden = true;
    $("btn-rec-use").hidden = true;
    $("record-status").hidden = true;
    $("record-timer").hidden = false;
    $("btn-rec-toggle")?.classList.add("recording");
    recState.timer = setInterval(() => {
      const sec = Math.floor((Date.now() - recState.startedAt) / 1000);
      $("record-timer").textContent = `${String(Math.floor(sec / 60)).padStart(2, "0")}:${String(sec % 60).padStart(2, "0")}`;
    }, 200);
  } catch (err) {
    $("record-status").hidden = false;
    $("record-status").textContent = t("studio.mic_open_err", { error: err.message || err });
  }
}

$("record-open")?.addEventListener("click", () => {
  resetRecordModalUI();
  $("record-dialog")?.showModal();
  populateMicDevices();
});
$("record-dialog")?.addEventListener("close", stopRecorderStream);
$("btn-rec-toggle")?.addEventListener("click", toggleMicRecording);
$("btn-rec-reset")?.addEventListener("click", resetRecordModalUI);
$("btn-rec-monitor")?.addEventListener("click", () => {
  recState.monitorOn = !recState.monitorOn;
  $("btn-rec-monitor").classList.toggle("active", recState.monitorOn);
  if (recState.monitorGain) recState.monitorGain.gain.value = recState.monitorOn ? 0.85 : 0;
});
$("btn-rec-use")?.addEventListener("click", async () => {
  if (!recState.blob) return;
  const btn = $("btn-rec-use");
  btn.disabled = true;
  try {
    const ext = (recState.blob.type || "").includes("ogg") ? "ogg" : "webm";
    const res = await fetch("/api/library/upload", {
      method: "POST",
      headers: { "X-Filename": `mic-${Date.now()}.${ext}` },
      body: recState.blob,
    });
    if (!res.ok) throw new Error(await res.text());
    $("record-dialog")?.close();
    toast(t("library.uploaded"));
  } catch (err) {
    showError(err);
  } finally {
    btn.disabled = false;
  }
});

// --- Virtual Keyboard & MIDI Recorder (1:1 ACE-Music) ---
const KB_KEY_SEMI = { a: 0, w: 1, s: 2, e: 3, d: 4, f: 5, t: 6, g: 7, y: 8, h: 9, u: 10, j: 11, k: 12, o: 13, l: 14, p: 15, ";": 16 };
const kbRecState = {
  octave: 4, isRecording: false, startedAt: 0, timer: null,
  notes: [], activeOsc: new Map(), activeRec: new Map(), audioCtx: null, midiReady: false,
};

function ensureKbAudio() {
  if (!kbRecState.audioCtx) {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (AudioCtx) kbRecState.audioCtx = new AudioCtx();
  }
  if (kbRecState.audioCtx?.state === "suspended") kbRecState.audioCtx.resume().catch(() => {});
  return kbRecState.audioCtx;
}

function kbNotesToAbc(notes) {
  if (!notes.length) return "";
  const sorted = [...notes].sort((a, b) => a.startMs - b.startMs);
  const eighthMs = 250;
  let cursor = 0;
  const tokens = [];
  for (const n of sorted) {
    const startStep = Math.round(n.startMs / eighthMs);
    if (startStep > cursor) {
      const rest = Math.min(16, startStep - cursor);
      tokens.push(rest === 1 ? "z" : `z${rest}`);
      cursor += rest;
    }
    const durSteps = Math.max(1, Math.min(16, Math.round(n.durMs / eighthMs)));
    tokens.push(`${midiPitchToAbc(n.midi)}${durSteps === 1 ? "" : durSteps}`);
    cursor += durSteps;
  }
  const bars = [];
  for (let i = 0; i < tokens.length; i += 8) bars.push(tokens.slice(i, i + 8).join(" "));
  return `X:1\nT:${t("studio.kbd_default_title")}\nM:4/4\nL:1/8\nQ:1/4=120\nK:C\n${bars.join(" | ")} |]`;
}

function kbNoteOn(midi, keyChar = null) {
  if (midi < 24 || midi > 108 || kbRecState.activeOsc.has(midi)) return;
  const ctx = ensureKbAudio();
  if (ctx) {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = "triangle";
    osc.frequency.value = 440 * Math.pow(2, (midi - 69) / 12);
    gain.gain.setValueAtTime(0.001, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.18, ctx.currentTime + 0.015);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    kbRecState.activeOsc.set(midi, { osc, gain });
  }
  if (keyChar) document.querySelector(`.kb-piano-wrap [data-kb-key="${keyChar}"]`)?.classList.add("active");
  updateLedMeter($("kb-meter-l"), 0.72);
  updateLedMeter($("kb-meter-r"), 0.68);
  if (kbRecState.isRecording) {
    kbRecState.activeRec.set(midi, { midi, startMs: Date.now() - kbRecState.startedAt });
  }
}

function kbNoteOff(midi, keyChar = null) {
  const voice = kbRecState.activeOsc.get(midi);
  if (voice && kbRecState.audioCtx) {
    const now = kbRecState.audioCtx.currentTime;
    voice.gain.gain.cancelScheduledValues(now);
    voice.gain.gain.setValueAtTime(Math.max(0.001, voice.gain.gain.value), now);
    voice.gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.08);
    voice.osc.stop(now + 0.09);
    kbRecState.activeOsc.delete(midi);
  }
  if (keyChar) document.querySelector(`.kb-piano-wrap [data-kb-key="${keyChar}"]`)?.classList.remove("active");
  if (!kbRecState.activeOsc.size) {
    updateLedMeter($("kb-meter-l"), 0);
    updateLedMeter($("kb-meter-r"), 0);
  }
  if (kbRecState.isRecording && kbRecState.activeRec.has(midi)) {
    const rec = kbRecState.activeRec.get(midi);
    kbRecState.activeRec.delete(midi);
    kbRecState.notes.push({ midi: rec.midi, startMs: rec.startMs, durMs: Math.max(120, (Date.now() - kbRecState.startedAt) - rec.startMs) });
    if ($("kb-rec-notes-info")) $("kb-rec-notes-info").textContent = t("studio.kbd_notes_count", { n: kbRecState.notes.length });
  }
}

function stopKbRecorder() {
  if (kbRecState.timer) { clearInterval(kbRecState.timer); kbRecState.timer = null; }
  for (const midi of [...kbRecState.activeOsc.keys()]) kbNoteOff(midi);
  kbRecState.isRecording = false;
  $("btn-kb-rec")?.classList.remove("recording");
  updateLedMeter($("kb-meter-l"), 0);
  updateLedMeter($("kb-meter-r"), 0);
}

function resetKbModalUI() {
  stopKbRecorder();
  kbRecState.notes = [];
  kbRecState.activeRec.clear();
  if ($("kb-rec-timer")) { $("kb-rec-timer").hidden = true; $("kb-rec-timer").textContent = "00:00"; }
  if ($("kb-rec-status")) { $("kb-rec-status").hidden = false; $("kb-rec-status").textContent = t("studio.mic_press_r", { key: "R" }); }
  if ($("kb-rec-notes-info")) $("kb-rec-notes-info").textContent = t("studio.kbd_hint");
  if ($("btn-kb-play")) $("btn-kb-play").hidden = true;
  if ($("btn-kb-use")) $("btn-kb-use").hidden = true;
  initLedMeter($("kb-meter-l"));
  initLedMeter($("kb-meter-r"));
}

async function initKbWebMidi() {
  if (kbRecState.midiReady || !navigator.requestMIDIAccess) return;
  try {
    const access = await navigator.requestMIDIAccess();
    kbRecState.midiReady = true;
    const bind = () => {
      const inputs = Array.from(access.inputs.values());
      if ($("kb-midi-status")) $("kb-midi-status").textContent = inputs.length ? `MIDI: ${inputs[0].name}` : t("studio.kbd_no_midi");
      inputs.forEach((inp) => {
        inp.onmidimessage = (msg) => {
          if (!$("keyboard-dialog")?.open) return;
          const [st, d1, d2] = msg.data;
          const cmd = st & 0xf0;
          if (cmd === 0x90 && d2 > 0) kbNoteOn(d1);
          else if (cmd === 0x80 || (cmd === 0x90 && d2 === 0)) kbNoteOff(d1);
        };
      });
    };
    bind();
    access.onstatechange = bind;
  } catch { /* ignore */ }
}

function toggleKbRecording() {
  if (kbRecState.isRecording) {
    for (const midi of [...kbRecState.activeRec.keys()]) kbNoteOff(midi);
    stopKbRecorder();
    $("kb-rec-status").hidden = false;
    $("kb-rec-status").textContent = kbRecState.notes.length ? t("studio.kbd_rec_done") : t("studio.kbd_rec_empty");
    $("btn-kb-play").hidden = !kbRecState.notes.length;
    $("btn-kb-use").hidden = !kbRecState.notes.length;
    return;
  }
  kbRecState.notes = [];
  kbRecState.activeRec.clear();
  kbRecState.isRecording = true;
  kbRecState.startedAt = Date.now();
  $("kb-rec-status").hidden = true;
  $("kb-rec-timer").hidden = false;
  $("btn-kb-play").hidden = true;
  $("btn-kb-use").hidden = true;
  $("kb-rec-notes-info").textContent = t("studio.kbd_recording");
  $("btn-kb-rec")?.classList.add("recording");
  kbRecState.timer = setInterval(() => {
    const sec = Math.floor((Date.now() - kbRecState.startedAt) / 1000);
    $("kb-rec-timer").textContent = `${String(Math.floor(sec / 60)).padStart(2, "0")}:${String(sec % 60).padStart(2, "0")}`;
  }, 200);
}

$("keyboard-open")?.addEventListener("click", () => {
  resetKbModalUI();
  if ($("kb-oct-val")) $("kb-oct-val").textContent = String(kbRecState.octave);
  $("keyboard-dialog")?.showModal();
  initKbWebMidi();
});
$("keyboard-dialog")?.addEventListener("close", stopKbRecorder);
$("kb-oct-down")?.addEventListener("click", () => {
  kbRecState.octave = Math.max(2, kbRecState.octave - 1);
  $("kb-oct-val").textContent = String(kbRecState.octave);
});
$("kb-oct-up")?.addEventListener("click", () => {
  kbRecState.octave = Math.min(6, kbRecState.octave + 1);
  $("kb-oct-val").textContent = String(kbRecState.octave);
});
$("btn-kb-rec")?.addEventListener("click", toggleKbRecording);
$("btn-kb-reset")?.addEventListener("click", resetKbModalUI);
$("btn-kb-play")?.addEventListener("click", () => {
  if (!kbRecState.notes.length) return;
  const ctx = ensureKbAudio();
  if (!ctx) return;
  const t0 = ctx.currentTime + 0.04;
  for (const n of kbRecState.notes) {
    const osc = ctx.createOscillator();
    const g = ctx.createGain();
    osc.type = "triangle";
    osc.frequency.value = 440 * Math.pow(2, (n.midi - 69) / 12);
    const s = t0 + n.startMs / 1000;
    const d = Math.max(0.08, n.durMs / 1000);
    g.gain.setValueAtTime(0.001, s);
    g.gain.exponentialRampToValueAtTime(0.16, s + 0.015);
    g.gain.exponentialRampToValueAtTime(0.0001, s + d);
    osc.connect(g);
    g.connect(ctx.destination);
    osc.start(s);
    osc.stop(s + d + 0.02);
  }
});
$("btn-kb-use")?.addEventListener("click", () => {
  const abc = kbNotesToAbc(kbRecState.notes);
  if (!abc) return;
  $("abc-source").value = abc;
  $("apply-abc")?.click();
  $("keyboard-dialog")?.close();
});

document.querySelectorAll("#kb-piano-wrap [data-kb-key]").forEach((btn) => {
  const key = btn.dataset.kbKey;
  const semi = Number(btn.dataset.semi);
  btn.addEventListener("pointerdown", (e) => {
    e.preventDefault();
    kbNoteOn((kbRecState.octave + 1) * 12 + semi, key);
  });
  const off = () => kbNoteOff((kbRecState.octave + 1) * 12 + semi, key);
  btn.addEventListener("pointerup", off);
  btn.addEventListener("pointerleave", off);
});
document.querySelectorAll("#kb-piano-wrap [data-kb-shift]").forEach((btn) => {
  btn.addEventListener("click", () => {
    kbRecState.octave = Math.max(2, Math.min(6, kbRecState.octave + Number(btn.dataset.kbShift)));
    $("kb-oct-val").textContent = String(kbRecState.octave);
  });
});

document.addEventListener("keydown", (e) => {
  if (e.target && ["INPUT", "TEXTAREA", "SELECT"].includes(e.target.tagName)) return;
  const k = e.key.toLowerCase();
  if ($("record-dialog")?.open && k === "r" && !e.repeat) {
    e.preventDefault();
    toggleMicRecording();
    return;
  }
  if ($("keyboard-dialog")?.open) {
    if (k === "r" && !e.repeat) { e.preventDefault(); toggleKbRecording(); return; }
    if (k === "z" && !e.repeat) { kbRecState.octave = Math.max(2, kbRecState.octave - 1); $("kb-oct-val").textContent = String(kbRecState.octave); return; }
    if (k === "x" && !e.repeat) { kbRecState.octave = Math.min(6, kbRecState.octave + 1); $("kb-oct-val").textContent = String(kbRecState.octave); return; }
    if (k in KB_KEY_SEMI && !e.repeat) {
      e.preventDefault();
      kbNoteOn((kbRecState.octave + 1) * 12 + KB_KEY_SEMI[k], k);
    }
  }
});
document.addEventListener("keyup", (e) => {
  if (!$("keyboard-dialog")?.open) return;
  const k = e.key.toLowerCase();
  if (k in KB_KEY_SEMI) kbNoteOff((kbRecState.octave + 1) * 12 + KB_KEY_SEMI[k], k);
});

$("mashup-open")?.addEventListener("click", () => {
  if (!$("mashup-abc-a").value && $("abc-source").value) {
    $("mashup-abc-a").value = $("abc-source").value;
  }
  $("mashup-dialog")?.showModal();
});

$("mashup-merge")?.addEventListener("click", () => {
  const splitBars = (raw) => {
    const hdr = [];
    const bars = [];
    for (const ln of String(raw || "").split(/\r?\n/)) {
      if (/^[A-Za-z]:/.test(ln.trim())) hdr.push(ln.trim());
      else if (ln.trim()) bars.push(...ln.split("|").map((s) => s.trim()).filter(Boolean));
    }
    return { hdr, bars };
  };
  const a = splitBars($("mashup-abc-a").value);
  const b = splitBars($("mashup-abc-b").value);
  if (!a.bars.length || !b.bars.length) return showError(new Error(t("score.unparsed")));
  const merged = [];
  const maxLen = Math.max(a.bars.length, b.bars.length);
  for (let i = 0; i < maxLen; i += 4) {
    if (i < a.bars.length) merged.push(a.bars.slice(i, i + 4).join(" | "));
    if (i < b.bars.length) merged.push(b.bars.slice(i, i + 4).join(" | "));
  }
  const header = a.hdr.length ? a.hdr.join("\n") : "X:1\nM:4/4\nL:1/8\nK:C";
  $("abc-source").value = `${header}\n${merged.join(" |\n")} |]`;
  $("apply-abc")?.click();
  $("mashup-dialog")?.close();
});

window.addEventListener("acemusic:language", () => {
  updateLyricControls();
  updateStemsHeader();
  if (stemsState.sid) renderStemsUI();
  renderLlmProfiles();
});

installCoverUpgradeObserver();
