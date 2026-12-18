"""Local audio waveform peaks, slicing, clone-patching, and stem-level splice utilities."""

from __future__ import annotations

import io
import math
import os
import shutil
import subprocess
import tempfile
import wave
from pathlib import Path

import numpy as np

VALID_TRACKS = ("full", "vocals", "instrumental", "drums", "bass", "other")


def _decode_via_ffmpeg(path: Path) -> tuple[np.ndarray, int]:
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        raise RuntimeError(f"无法读取非标准 WAV 文件且未找到 ffmpeg: {path.name}")
    with tempfile.NamedTemporaryFile(suffix=".wav", delete=False) as tf:
        tmp = Path(tf.name)
    try:
        res = subprocess.run(
            [ffmpeg, "-y", "-loglevel", "error", "-i", str(path), "-ac", "2", "-c:a", "pcm_s16le", str(tmp)],
            capture_output=True,
            text=True,
            timeout=120,
        )
        if res.returncode != 0:
            raise RuntimeError(res.stderr.strip() or f"ffmpeg decode failed ({res.returncode})")
        return _read_pcm_wav_direct(tmp)
    finally:
        tmp.unlink(missing_ok=True)


def _read_pcm_wav_direct(path: Path) -> tuple[np.ndarray, int]:
    with wave.open(str(path), "rb") as wf:
        ch = wf.getnchannels()
        sw = wf.getsampwidth()
        sr = wf.getframerate()
        nframes = wf.getnframes()
        raw = wf.readframes(nframes)
    if sw == 2:
        data = np.frombuffer(raw, dtype="<i2").astype(np.float32) / 32768.0
    elif sw == 4:
        data = np.frombuffer(raw, dtype="<i4").astype(np.float32) / 2147483648.0
    elif sw == 1:
        data = (np.frombuffer(raw, dtype=np.uint8).astype(np.float32) - 128.0) / 128.0
    else:
        raise ValueError(f"unsupported sample width: {sw}")
    if ch == 1:
        stereo = np.stack([data, data], axis=1)
    else:
        stereo = data.reshape(-1, ch)[:, :2]
    return np.ascontiguousarray(stereo, dtype=np.float32), int(sr)


def read_wav_f32(path: Path) -> tuple[np.ndarray, int]:
    """Read WAV into contiguous float32 stereo array in [-1, 1], with ffmpeg fallback."""
    try:
        return _read_pcm_wav_direct(path)
    except (wave.Error, ValueError):
        return _decode_via_ffmpeg(path)


def _resample_linear(audio: np.ndarray, src_sr: int, dst_sr: int) -> np.ndarray:
    if src_sr == dst_sr or len(audio) == 0:
        return audio
    new_len = max(1, int(round(len(audio) * dst_sr / src_sr)))
    old_x = np.linspace(0.0, 1.0, len(audio), endpoint=False)
    new_x = np.linspace(0.0, 1.0, new_len, endpoint=False)
    out = np.empty((new_len, audio.shape[1]), dtype=np.float32)
    for c in range(audio.shape[1]):
        out[:, c] = np.interp(new_x, old_x, audio[:, c])
    return out


def encode_wav_i16_bytes(audio: np.ndarray, sr: int) -> bytes:
    clipped = np.clip(audio, -1.0, 1.0)
    pcm = (clipped * 32767.0).astype("<i2")
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(2)
        wf.setsampwidth(2)
        wf.setframerate(int(sr))
        wf.writeframes(pcm.tobytes())
    return buf.getvalue()


def write_wav_i16_atomic(out_path: Path, audio: np.ndarray, sr: int) -> None:
    out_path.parent.mkdir(parents=True, exist_ok=True)
    tmp = out_path.with_name(out_path.name + ".part")
    try:
        tmp.write_bytes(encode_wav_i16_bytes(audio, sr))
        os.replace(tmp, out_path)
    except Exception:
        tmp.unlink(missing_ok=True)
        raise


def _auto_align_offset(
    dst: np.ndarray,
    src: np.ndarray,
    sr: int,
    d0: int,
    s0: int,
    take_len: int,
    max_lag_ms: float = 50.0,
) -> int:
    """Find best sample lag in [-max_lag_ms, +max_lag_ms] via normalized waveform / envelope correlation."""
    max_lag = min(int(round(max_lag_ms * sr / 1000.0)), take_len // 2)
    if max_lag < 4 or take_len < 64:
        return 0
    a = dst[d0 : d0 + take_len].mean(axis=1)
    n_src = len(src)
    b = np.zeros(take_len + 2 * max_lag, dtype=np.float32)
    src_a = max(0, s0 - max_lag)
    src_b = min(n_src, s0 + take_len + max_lag)
    if src_b <= src_a:
        return 0
    b[src_a - (s0 - max_lag) : src_b - (s0 - max_lag)] = src[src_a:src_b].mean(axis=1)

    def _best_lag(x: np.ndarray, y: np.ndarray, lag_lim: int) -> tuple[int, float]:
        lx = len(x)
        nfft = 1 << (len(y) + lx - 1).bit_length()
        corr = np.fft.irfft(np.fft.rfft(y, nfft) * np.conj(np.fft.rfft(x, nfft)), nfft)[: 2 * lag_lim + 1]
        cs = np.concatenate(([0.0], np.cumsum(y.astype(np.float64) ** 2)))
        e_y = np.maximum(cs[lx : lx + 2 * lag_lim + 1] - cs[: 2 * lag_lim + 1], 1e-12)
        e_x = float(np.dot(x.astype(np.float64), x.astype(np.float64)))
        if e_x < 1e-10:
            return 0, 0.0
        ncc = corr / np.sqrt(e_x * e_y)
        idx = int(np.argmax(ncc))
        return idx - lag_lim, float(ncc[idx])

    lag, score = _best_lag(a, b, max_lag)
    if score >= 0.15:
        return lag

    # Fallback to 5ms RMS envelope when raw waveforms are phase-incoherent (e.g. vocals-only stems).
    hop = max(1, int(round(0.005 * sr)))
    na = len(a) // hop
    nb = len(b) // hop
    env_lag = min(max_lag // hop, na // 2)
    if env_lag < 2 or nb < na + 2 * env_lag:
        return 0
    ea = np.sqrt(np.mean(a[: na * hop].reshape(na, hop) ** 2, axis=1))
    eb = np.sqrt(np.mean(b[: nb * hop].reshape(nb, hop) ** 2, axis=1))
    elag, escore = _best_lag(ea - ea.mean(), eb - eb.mean(), env_lag)
    return elag * hop if escore >= 0.35 else 0


def _snap_single_quiet(arr: np.ndarray, sr: int, pos: int, max_snap: int) -> int:
    """Return sample shift within [-max_snap, +max_snap] with lowest RMS energy in arr."""
    if max_snap < 4:
        return 0
    win = max(1, int(round(0.02 * sr)))
    half = win // 2
    n = len(arr)
    lo = max(-max_snap, half - pos)
    hi = min(max_snap, n - 1 - half - pos)
    if hi <= lo:
        return 0
    count = hi - lo + 1
    seg = arr[pos + lo - half : pos + lo + count + half].astype(np.float64)
    cs = np.concatenate(([0.0], np.cumsum(np.mean(seg ** 2, axis=1))))
    energy = (cs[win : win + count] - cs[:count]) / win
    offsets = np.arange(lo, hi + 1, dtype=np.float64)
    # Gentle bias toward 0 so flat silence stays near the user's chosen cut point.
    weighted = energy * (1.0 + 0.15 * np.abs(offsets) / max(1, max_snap))
    return int(offsets[int(np.argmin(weighted))])


def _elastic_align_wsola(dst_seg: np.ndarray, src_seg: np.ndarray, sr: int) -> np.ndarray:
    """VocAlign-style DTW + WSOLA time-warping of src_seg to match dst_seg syllable timing & length."""
    n_dst, n_src = len(dst_seg), len(src_seg)
    if n_dst < int(0.2 * sr) or n_src < int(0.2 * sr) or max(n_dst / n_src, n_src / n_dst) > 1.8:
        out = np.zeros((n_dst, 2), dtype=np.float32)
        take = min(n_dst, n_src)
        out[:take] = src_seg[:take]
        return out

    try:
        import librosa
    except Exception:
        out = np.zeros((n_dst, 2), dtype=np.float32)
        take = min(n_dst, n_src)
        out[:take] = src_seg[:take]
        return out

    def _features(arr: np.ndarray, hop: int) -> np.ndarray:
        mono = arr.mean(axis=1).astype(np.float32)
        mfcc = librosa.feature.mfcc(y=mono, sr=sr, n_mfcc=13, n_fft=1024, hop_length=hop)[1:]
        rms = librosa.feature.rms(y=mono, frame_length=1024, hop_length=hop)
        feat = np.vstack([mfcc, np.log1p(rms * 50.0)])
        std = np.maximum(feat.std(axis=1, keepdims=True), 1e-5)
        return (feat - feat.mean(axis=1, keepdims=True)) / std

    hop = max(1, int(round(0.01 * sr)))
    f_dst = _features(dst_seg, hop)
    f_src = _features(src_seg, hop)
    _, wp = librosa.sequence.dtw(
        X=f_dst,
        Y=f_src,
        metric="euclidean",
        step_sizes_sigma=np.array([[1, 1], [1, 2], [2, 1]]),
    )
    wp = wp[::-1]
    t_dst_frames = f_dst.shape[1]
    # Interpolate across any skipped dst frames (from [2, 1] DTW steps) before smoothing.
    sums = np.zeros(t_dst_frames, dtype=np.float64)
    counts = np.zeros(t_dst_frames, dtype=np.float64)
    for di, si in wp:
        sums[di] += si
        counts[di] += 1.0
    valid = counts > 0
    src_of_dst = np.interp(np.arange(t_dst_frames), np.flatnonzero(valid), sums[valid] / counts[valid])
    if t_dst_frames >= 7:
        k = np.ones(7, dtype=np.float64) / 7.0
        src_of_dst = np.convolve(np.pad(src_of_dst, 3, mode="edge"), k, mode="valid")
    src_of_dst = np.maximum.accumulate(src_of_dst)
    src_of_dst[0] = 0.0
    src_of_dst[-1] = max(0, f_src.shape[1] - 1)

    dst_x = np.linspace(0, n_dst - 1, t_dst_frames)
    src_y = src_of_dst * ((n_src - 1) / max(1, f_src.shape[1] - 1))
    src_map = np.interp(np.arange(n_dst), dst_x, src_y)

    # WSOLA overlap-add with 50% periodic Hann window (sums to exact 1.0)
    win_len = max(64, int(round(0.04 * sr)) & ~1)
    h_out = win_len // 2
    search = max(8, int(round(0.012 * sr)))
    win = (0.5 * (1.0 - np.cos(2.0 * np.pi * np.arange(win_len) / win_len))).astype(np.float32)

    out = np.zeros((n_dst + win_len, 2), dtype=np.float32)
    src_pad = np.pad(src_seg, ((0, win_len + search), (0, 0)), mode="edge")
    src_mono = src_pad.mean(axis=1)
    prev_s = 0

    for k_idx, out_a in enumerate(range(0, n_dst, h_out)):
        ideal_s = int(round(src_map[min(out_a, n_dst - 1)]))
        ideal_s = max(0, min(n_src - 1, ideal_s))
        if k_idx == 0:
            best_s = ideal_s
        else:
            nat = min(n_src - 1, prev_s + h_out)
            ref = src_mono[nat : nat + h_out]
            ref_norm = float(np.dot(ref, ref))
            if ref_norm < 1e-8:
                best_s = ideal_s
            else:
                lo = max(0, ideal_s - search)
                hi = min(n_src, ideal_s + search)
                cands = src_mono[lo : hi + h_out]
                corr = np.correlate(cands, ref, mode="valid")
                best_s = lo + int(np.argmax(corr))
        out[out_a : out_a + win_len] += src_pad[best_s : best_s + win_len] * win[:, None]
        prev_s = best_s

    edge = min(h_out, n_dst // 2)
    if edge > 0:
        out[:edge] = src_seg[:edge] * (1.0 - win[:edge, None]) + out[:edge]
    return out[:n_dst].astype(np.float32)


def _match_spectral_eq(rep: np.ndarray, dst_seg: np.ndarray, sr: int) -> np.ndarray:
    """Apply a smooth, zero-phase spectral EQ curve (±6 dB) to match rep's timbre to dst_seg."""
    n_fft = 2048
    hop = 512
    n = min(len(rep), len(dst_seg))
    if n < n_fft:
        return rep

    win = np.hanning(n_fft).astype(np.float32)

    def _avg_mag(arr: np.ndarray) -> np.ndarray:
        mono = arr[:n].mean(axis=1)
        starts = range(0, n - n_fft + 1, hop)
        acc = np.zeros(n_fft // 2 + 1, dtype=np.float64)
        cnt = 0
        for st in starts:
            spec = np.abs(np.fft.rfft(mono[st : st + n_fft] * win))
            acc += spec ** 2
            cnt += 1
        return np.sqrt(acc / max(1, cnt))

    spec_dst = _avg_mag(dst_seg)
    spec_rep = _avg_mag(rep)
    peak = max(float(spec_dst.max()), float(spec_rep.max()))
    if peak < 1e-5:
        return rep

    eps = max(1e-5, 0.02 * peak)
    diff_db = 20.0 * np.log10((spec_dst + eps) / (spec_rep + eps))
    freqs = np.fft.rfftfreq(n_fft, 1.0 / sr)
    core = (freqs >= 100.0) & (freqs <= 8000.0)
    if np.any(core):
        diff_db -= float(np.mean(diff_db[core]))

    # Two-pass boxcar smooth for a broad musical EQ curve, clamped to ±6 dB with band-edge taper.
    k = 19
    kernel = np.ones(k, dtype=np.float64) / k
    for _ in range(2):
        diff_db = np.convolve(np.pad(diff_db, k // 2, mode="edge"), kernel, mode="valid")
    diff_db = np.clip(diff_db, -6.0, 6.0)
    taper = np.ones_like(freqs)
    low = freqs < 120.0
    taper[low] = np.clip((freqs[low] - 50.0) / 70.0, 0.0, 1.0)
    high = freqs > 12000.0
    taper[high] = np.clip((16000.0 - freqs[high]) / 4000.0, 0.0, 1.0)
    gain_curve = (10.0 ** ((diff_db * taper) / 20.0)).astype(np.float32)

    pad = min(1024, len(rep) - 1)
    padded = np.pad(rep, ((pad, pad), (0, 0)), mode="reflect") if pad > 0 else rep
    nfft_sig = 1 << (len(padded) + n_fft).bit_length()
    sig_freqs = np.fft.rfftfreq(nfft_sig, 1.0 / sr)
    h_interp = np.interp(sig_freqs, freqs, gain_curve).astype(np.float32)[:, None]
    out = np.fft.irfft(np.fft.rfft(padded, nfft_sig, axis=0) * h_interp, nfft_sig, axis=0)
    return out[pad : pad + len(rep)].astype(np.float32)


def _match_dynamic_envelope(rep: np.ndarray, dst_seg: np.ndarray, sr: int) -> np.ndarray:
    """Vocal-Rider-style syllable-level dynamics matching (±8 dB) after time alignment."""
    n = min(len(rep), len(dst_seg))
    win = max(1, int(round(0.08 * sr)))
    if n < win * 2:
        return rep

    def _rms_env(arr: np.ndarray) -> np.ndarray:
        e = np.mean(arr[:n].astype(np.float64) ** 2, axis=1)
        pad = win // 2
        ep = np.pad(e, (pad, win - 1 - pad), mode="edge")
        cs = np.concatenate(([0.0], np.cumsum(ep)))
        return np.sqrt(np.maximum(0.0, (cs[win : win + n] - cs[:n]) / win))

    env_dst = _rms_env(dst_seg)
    env_rep = _rms_env(rep)
    peak = max(float(env_dst.max()), float(env_rep.max()))
    if peak < 1e-4:
        return rep

    floor = max(1e-4, 0.05 * peak)
    raw_gain = np.clip(env_dst / np.maximum(env_rep, floor), 0.4, 2.5)
    # Only shape active vocal regions; smoothly relax to 1.0 in breaths/silence.
    active = np.clip((np.minimum(env_dst, env_rep) - floor) / floor, 0.0, 1.0)
    gain = 1.0 + active * (raw_gain - 1.0)

    smooth_n = max(1, int(round(0.10 * sr)))
    k = np.ones(smooth_n, dtype=np.float64) / smooth_n
    pad = smooth_n // 2
    gain = np.convolve(np.pad(gain, (pad, smooth_n - 1 - pad), mode="edge"), k, mode="valid")
    return (rep * gain.astype(np.float32)[:, None]).astype(np.float32)


def _splice_track(
    dst: np.ndarray,
    src: np.ndarray,
    sr: int,
    dst_start: float,
    dst_end: float,
    src_start: float,
    src_end: float | None,
    *,
    offset_ms: float = 0.0,
    crossfade_ms: float = 30.0,
    gain_db: float = 0.0,
    match_loudness: bool = False,
) -> tuple[np.ndarray, float, float]:
    n_dst = len(dst)
    n_src = len(src)
    if n_dst == 0 or n_src == 0:
        raise ValueError("源或目标音频为空")
    dur_dst = n_dst / sr
    ds = max(0.0, min(float(dst_start), dur_dst))
    de = max(0.0, min(float(dst_end), dur_dst))
    if de - ds < 0.05:
        raise ValueError("目标修复区间过短（至少 0.05 秒）")

    # Apply fine timing offset to source start; keep exact target length so song tempo/length stays locked.
    target_len = max(1, int(round((de - ds) * sr)))
    ss_sec = float(src_start) + float(offset_ms) / 1000.0
    if src_end is not None and float(src_end) > float(src_start):
        src_span = max(1, int(round((float(src_end) - float(src_start)) * sr)))
    else:
        src_span = target_len

    s0 = int(round(ss_sec * sr))
    d0 = int(round(ds * sr))
    d1 = min(n_dst, d0 + target_len)
    target_len = d1 - d0
    s1 = min(n_src, max(s0 + 1, s0 + src_span))

    # 1) Auto-align within ±50ms when user left manual offset at 0.
    auto_offset_ms = 0.0
    if abs(float(offset_ms)) < 0.5:
        lag = _auto_align_offset(dst, src, sr, d0, s0, min(target_len, s1 - s0))
        if lag != 0:
            s0 = max(0, s0 + lag)
            s1 = min(n_src, max(s0 + 1, s1 + lag))
            auto_offset_ms = round(lag * 1000.0 / sr, 2)

    # 2) Independently snap dst and src seams to quietest breath/word gaps within ±80ms.
    max_snap = min(int(round(0.08 * sr)), target_len // 4, max(0, (s1 - s0) // 4))
    if max_snap >= 4:
        new_d0 = max(0, d0 + _snap_single_quiet(dst, sr, d0, max_snap))
        new_d1 = min(n_dst, d1 + _snap_single_quiet(dst, sr, d1, max_snap))
        if new_d1 - new_d0 >= max(1, int(round(0.05 * sr))):
            d0, d1 = new_d0, new_d1
            target_len = d1 - d0
        new_s0 = max(0, s0 + _snap_single_quiet(src, sr, s0, max_snap))
        new_s1 = min(n_src, s1 + _snap_single_quiet(src, sr, s1, max_snap))
        if new_s1 - new_s0 >= max(1, int(round(0.05 * sr))):
            s0, s1 = new_s0, new_s1

    # 3) VocAlign-style DTW + WSOLA elastic alignment so syllable rate & word boundaries match dst.
    src_seg = src[max(0, s0) : min(n_src, s1)]
    rep = _elastic_align_wsola(dst[d0:d1], src_seg, sr)

    # 4) Spectral EQ matching so replacement timbre blends into destination.
    rep = _match_spectral_eq(rep, dst[d0:d1], sr)

    auto_gain_db = 0.0
    if match_loudness:
        rms_dst = float(np.sqrt(np.mean(dst[d0:d1] ** 2)))
        rms_rep = float(np.sqrt(np.mean(rep ** 2)))
        if rms_dst > 1e-4 and rms_rep > 1e-4:
            auto_gain = max(0.25, min(4.0, rms_dst / rms_rep))
            auto_gain_db = round(20.0 * math.log10(auto_gain), 2)
            rep *= auto_gain
        rep = _match_dynamic_envelope(rep, dst[d0:d1], sr)

    if abs(float(gain_db)) > 1e-4:
        gain = float(10.0 ** (max(-24.0, min(24.0, float(gain_db))) / 20.0))
        rep *= gain

    # Equal-power crossfade inside [d0, d1] boundaries so total duration & downstream timing stay 100% intact.
    out = dst.copy()
    cf = min(target_len // 2, max(0, int(round(max(0.0, min(500.0, float(crossfade_ms))) * sr / 1000.0))))
    if cf > 1:
        t = np.linspace(0.0, math.pi * 0.5, cf, dtype=np.float32)[:, None]
        fade_in = np.sin(t)
        fade_out = np.cos(t)
        # Left seam: blend dst -> rep
        out[d0 : d0 + cf] = dst[d0 : d0 + cf] * fade_out + rep[:cf] * fade_in
        # Middle body
        if target_len > 2 * cf:
            out[d0 + cf : d1 - cf] = rep[cf : target_len - cf]
        # Right seam: blend rep -> dst
        out[d1 - cf : d1] = rep[target_len - cf :] * fade_out + dst[d1 - cf : d1] * fade_in
    else:
        out[d0:d1] = rep
    return out, auto_gain_db, auto_offset_ms


def patch_audio_to_file(
    dst_wav: Path,
    src_wav: Path,
    out_wav: Path,
    *,
    dst_start: float,
    dst_end: float,
    src_start: float,
    src_end: float | None = None,
    offset_ms: float = 0.0,
    crossfade_ms: float = 30.0,
    gain_db: float = 0.0,
    match_loudness: bool = False,
    companion_wav: Path | None = None,
) -> dict:
    """Splice src segment into dst (optionally remixing with untouched companion stem) and write atomically."""
    dst, sr = read_wav_f32(dst_wav)
    src, src_sr = read_wav_f32(src_wav)
    if src_sr != sr:
        src = _resample_linear(src, src_sr, sr)

    patched, auto_gain_db, auto_offset_ms = _splice_track(
        dst,
        src,
        sr,
        dst_start,
        dst_end,
        src_start,
        src_end,
        offset_ms=offset_ms,
        crossfade_ms=crossfade_ms,
        gain_db=gain_db,
        match_loudness=match_loudness,
    )

    if companion_wav is not None:
        comp, comp_sr = read_wav_f32(companion_wav)
        if comp_sr != sr:
            comp = _resample_linear(comp, comp_sr, sr)
        n = min(len(patched), len(comp))
        mixed = patched[:n] + comp[:n]
        peak = float(np.abs(mixed).max()) if n else 0.0
        if peak > 0.98:
            mixed = mixed * (0.98 / peak)
        final_audio = mixed
    else:
        final_audio = patched

    write_wav_i16_atomic(out_wav, final_audio, sr)
    return {
        "duration": round(len(final_audio) / sr, 3) if sr > 0 else 0.0,
        "sample_rate": sr,
        "auto_gain_db": auto_gain_db,
        "auto_offset_ms": auto_offset_ms,
    }
