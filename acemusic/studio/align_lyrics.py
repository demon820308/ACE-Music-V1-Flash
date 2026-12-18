"""Lyrics forced-alignment module for ACE-Music (Plan A: torchaudio MMS_FA + pypinyin)."""

from __future__ import annotations

import json
import re
import threading
from pathlib import Path
from typing import Any

import numpy as np
import torch
import torchaudio
from pypinyin import Style, lazy_pinyin

SAMPLE_RATE_DEFAULT = 48000
CHUNK_SECONDS = 30
MIN_CUDA_FREE_BYTES = int(1.8 * 1024**3)
TAG_LINE_RE = re.compile(r"^\[[^\]]+\]$")
LRC_PREFIX_RE = re.compile(r"^(?:\[\d{1,2}:\d{2}(?:\.\d{1,3})?\]\s*)+")

_BUNDLE_CACHE: dict[str, Any] = {}
_ALIGN_LOCK = threading.Lock()


def _get_mms_fa():
    if "cpu" not in _BUNDLE_CACHE:
        bundle = torchaudio.pipelines.MMS_FA
        model = bundle.get_model(with_star=False).eval()
        tokenizer = bundle.get_tokenizer()
        aligner = bundle.get_aligner()
        _BUNDLE_CACHE["cpu"] = (bundle, model, tokenizer, aligner)
    return _BUNDLE_CACHE["cpu"]


def _pick_device() -> torch.device:
    if not torch.cuda.is_available():
        return torch.device("cpu")
    try:
        free_bytes, _ = torch.cuda.mem_get_info()
        if free_bytes >= MIN_CUDA_FREE_BYTES:
            return torch.device("cuda")
    except Exception:
        pass
    return torch.device("cpu")


def _infer_emission(model: torch.nn.Module, wav: torch.Tensor, sample_rate: int, device: torch.device) -> torch.Tensor:
    chunk_len = CHUNK_SECONDS * sample_rate
    ems: list[torch.Tensor] = []
    model.to(device)
    try:
        with torch.inference_mode():
            for start in range(0, wav.shape[1], chunk_len):
                end = min(wav.shape[1], start + chunk_len)
                em, _ = model(wav[:, start:end].to(device))
                ems.append(torch.log_softmax(em, dim=-1).cpu())
        return torch.cat(ems, dim=1)
    finally:
        if device.type == "cuda":
            model.to("cpu")
            torch.cuda.empty_cache()


def load_session_audio_16k(version_dir: Path, target_sr: int = 16000) -> torch.Tensor:
    """Load audio.f32 (48kHz stereo float32) or export-*.mp3, return [1, T] mono 16kHz tensor."""
    f32_path = version_dir / "audio.f32"
    if f32_path.is_file():
        raw = np.fromfile(f32_path, dtype=np.float32)
        if raw.size % 2 == 0 and raw.size > 0:
            stereo = raw.reshape(-1, 2)
            mono = stereo.mean(axis=1)
        else:
            mono = raw
        sr = SAMPLE_RATE_DEFAULT
    else:
        import soundfile as sf

        candidates = [
            p for p in [
                version_dir / "studio-cache.wav",
                *sorted(version_dir.glob("export-*.wav")),
                *sorted(version_dir.glob("export-*.flac")),
                *sorted(version_dir.glob("export-*.mp3")),
                version_dir / "studio-cache.mp3",
            ]
            if p.is_file()
        ]
        if not candidates:
            raise FileNotFoundError(f"No audio.f32 or audio export found in {version_dir}")
        data, sr = sf.read(str(candidates[0]), dtype="float32")
        mono = data.mean(axis=1) if data.ndim == 2 else data

    wav = torch.from_numpy(np.ascontiguousarray(mono)).unsqueeze(0)
    if sr != target_sr:
        wav = torchaudio.functional.resample(wav, sr, target_sr)
    # High-pass >150Hz to attenuate kick/sub-bass while preserving vocal fundamentals/harmonics.
    wav = torchaudio.functional.highpass_biquad(wav, target_sr, cutoff_freq=150.0)
    peak = wav.abs().max()
    if peak > 0:
        wav = wav / peak
    return wav


def _text_to_mms_tokens(line: str, valid_labels: set[str]) -> list[str]:
    """Convert mixed Chinese/English lyric line into MMS_FA-compatible lowercase word tokens."""
    clean = LRC_PREFIX_RE.sub("", line).strip()
    # Split into CJK characters, ASCII words, or separators.
    parts = re.findall(r"[\u4e00-\u9fff]+|[A-Za-z0-9']+", clean)
    words: list[str] = []
    for part in parts:
        if re.match(r"^[A-Za-z0-9']+$", part):
            w = "".join(ch for ch in part.lower() if ch in valid_labels)
            if w:
                words.append(w)
        else:
            for py in lazy_pinyin(part, style=Style.NORMAL):
                w = "".join(ch for ch in py.lower() if ch in valid_labels)
                if w:
                    words.append(w)
    return words


def _fmt_lrc_time(sec: float) -> str:
    sec = max(0.0, sec)
    m = int(sec // 60)
    s = sec - m * 60
    return f"[{m:02d}:{s:05.2f}]"


def align_lyrics_for_session(version_dir: Path, raw_lyrics: str | None = None) -> str:
    """Run MMS_FA forced alignment on a session directory and return standard LRC text."""
    if raw_lyrics is None:
        sess_path = version_dir / "session.json"
        if not sess_path.is_file():
            raise FileNotFoundError(f"Missing {sess_path}")
        sess = json.loads(sess_path.read_text(encoding="utf-8"))
        raw_lyrics = (sess.get("options") or {}).get("lyrics") or (sess.get("input") or {}).get("lyrics") or ""

    lines = [ln.strip() for ln in str(raw_lyrics).splitlines() if ln.strip()]
    if not lines:
        raise ValueError("Lyrics are empty")

    wav = load_session_audio_16k(version_dir, target_sr=16000)

    with _ALIGN_LOCK:
        bundle, model, tokenizer, aligner = _get_mms_fa()
        valid_labels = set(bundle.get_labels())
        if bundle.sample_rate != 16000:
            wav = load_session_audio_16k(version_dir, target_sr=bundle.sample_rate)
        duration_sec = wav.shape[1] / bundle.sample_rate
        device = _pick_device()
        try:
            emission = _infer_emission(model, wav, bundle.sample_rate, device)
        except RuntimeError as exc:
            if device.type == "cuda" and "out of memory" in str(exc).lower():
                emission = _infer_emission(model, wav, bundle.sample_rate, torch.device("cpu"))
            else:
                raise

    num_frames = emission.shape[1]
    frame_dur = duration_sec / num_frames

    # Build word list & remember which word range belongs to each lyric line.
    transcript_words: list[str] = []
    line_word_ranges: list[tuple[int, int] | None] = []
    clean_lines: list[str] = []

    for ln in lines:
        stripped = LRC_PREFIX_RE.sub("", ln).strip()
        if not stripped:
            continue
        clean_lines.append(stripped)
        if TAG_LINE_RE.match(stripped):
            line_word_ranges.append(None)
            continue
        words = _text_to_mms_tokens(stripped, valid_labels)
        if not words:
            line_word_ranges.append(None)
            continue
        start_idx = len(transcript_words)
        transcript_words.extend(words)
        line_word_ranges.append((start_idx, len(transcript_words)))

    if not transcript_words:
        raise ValueError("No alignable lyric words found")

    tokens = tokenizer(transcript_words)
    # aligner expects emission [T, C] on CPU or GPU; move emission to CPU for aligner stability.
    word_spans = aligner(emission[0].cpu(), tokens)

    # Compute start time for each lyric line.
    line_times: list[float | None] = []
    for rng in line_word_ranges:
        if rng is None:
            line_times.append(None)
            continue
        first_word_spans = word_spans[rng[0]]
        line_times.append(first_word_spans[0].start * frame_dur)

    # Fill tag/empty lines so they sit right before the next sung line (or after previous).
    last_t = 0.0
    for i in range(len(line_times)):
        if line_times[i] is None:
            nxt = next((line_times[j] for j in range(i + 1, len(line_times)) if line_times[j] is not None), None)
            line_times[i] = max(0.0, nxt - 0.1) if nxt is not None else last_t
        last_t = line_times[i] or last_t

    lrc_out = [f"{_fmt_lrc_time(t or 0.0)}{text}" for t, text in zip(line_times, clean_lines)]
    return "\n".join(lrc_out) + "\n"


if __name__ == "__main__":
    import sys

    if len(sys.argv) < 2:
        print("Usage: python align_lyrics.py <version_dir> [--json]", file=sys.stderr)
        sys.exit(1)
    vdir = Path(sys.argv[1])
    if "--json" in sys.argv[2:]:
        payload = json.loads(sys.stdin.read() or "{}")
        lrc = align_lyrics_for_session(vdir, raw_lyrics=payload.get("raw_lyrics") or None)
        print(json.dumps({"lrc": lrc}, ensure_ascii=False))
    else:
        lrc = align_lyrics_for_session(vdir)
        out_path = vdir / "lyrics.lrc"
        out_path.write_text(lrc, encoding="utf-8")
        print(f"Saved {out_path} ({len(lrc.splitlines())} lines)")
        print(lrc)
