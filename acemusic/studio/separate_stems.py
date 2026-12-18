"""Audio stem separation module for ACE-Music using torchaudio HDEMUCS."""

from __future__ import annotations

import threading
from pathlib import Path
from typing import Any

import numpy as np
import soundfile as sf
import torch
import torchaudio

CHUNK_SECONDS = 10
OVERLAP_SECONDS = 1
MIN_CUDA_FREE_BYTES = int(1.5 * 1024**3)

_MODEL_CACHE: dict[str, Any] = {}
_STEM_LOCK = threading.Lock()

STEM_LABELS = {
    "vocals": "人声",
    "instrumental": "伴奏",
    "drums": "鼓",
    "bass": "贝斯",
    "other": "其他",
}


def _get_hdemucs():
    if "bundle" not in _MODEL_CACHE:
        bundle = torchaudio.pipelines.HDEMUCS_HIGH_MUSDB_PLUS
        model = bundle.get_model().eval()
        _MODEL_CACHE["bundle"] = (bundle, model)
    return _MODEL_CACHE["bundle"]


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


def _separate_chunks(
    model: torch.nn.Module,
    mix: torch.Tensor,
    sample_rate: int,
    device: torch.device,
) -> torch.Tensor:
    """Run overlap-add chunked separation on (1, 2, T) tensor -> (4, 2, T) on CPU."""
    total_len = mix.shape[-1]
    chunk_len = CHUNK_SECONDS * sample_rate
    overlap = OVERLAP_SECONDS * sample_rate
    stride = chunk_len - overlap
    assert stride > 0

    num_sources = len(model.sources)
    out = torch.zeros((num_sources, 2, total_len), dtype=torch.float32)
    weight = torch.zeros(total_len, dtype=torch.float32)

    fade = torch.ones(chunk_len, dtype=torch.float32)
    if overlap > 0:
        ramp = torch.linspace(0.0, 1.0, overlap)
        fade[:overlap] = ramp
        fade[-overlap:] = 1.0 - ramp

    model.to(device)
    try:
        with torch.inference_mode():
            for start in range(0, total_len, stride):
                end = min(total_len, start + chunk_len)
                seg = mix[..., start:end]
                seg_len = seg.shape[-1]
                if seg_len < chunk_len:
                    seg = torch.nn.functional.pad(seg, (0, chunk_len - seg_len))
                ref = seg.mean(0, keepdim=True)
                std = ref.std().clamp_min(1e-5)
                mean = ref.mean()
                norm_seg = (seg - mean) / std
                est = model(norm_seg.to(device))[0].cpu()
                est = est * std + mean

                w = fade[:seg_len].clone()
                if start == 0 and overlap > 0:
                    w[: min(overlap, seg_len)] = 1.0
                if end == total_len and overlap > 0:
                    tail = min(overlap, seg_len)
                    w[-tail:] = 1.0

                out[..., start:end] += est[:, :, :seg_len] * w
                weight[start:end] += w
                if end == total_len:
                    break
        return out / weight.clamp_min(1e-6)
    finally:
        if device.type == "cuda":
            model.to("cpu")
            torch.cuda.empty_cache()


def separate_stems_for_session(vdir: Path, wav_path: Path) -> list[dict[str, str]]:
    """Separate wav_path into stems under vdir/stems and return stem metadata."""
    stems_dir = vdir / "stems"
    stems_dir.mkdir(parents=True, exist_ok=True)

    with _STEM_LOCK:
        bundle, model = _get_hdemucs()
        target_sr = bundle.sample_rate

        data, sr = sf.read(str(wav_path), dtype="float32", always_2d=True)
        if data.shape[1] == 1:
            data = np.repeat(data, 2, axis=1)
        elif data.shape[1] > 2:
            data = data[:, :2]

        wav = torch.from_numpy(data.T).unsqueeze(0)  # (1, 2, T)
        if sr != target_sr:
            wav = torchaudio.functional.resample(wav, sr, target_sr)

        device = _pick_device()
        sources = _separate_chunks(model, wav, target_sr, device)
        src_map = {name: sources[idx] for idx, name in enumerate(model.sources)}
        src_map["instrumental"] = src_map["drums"] + src_map["bass"] + src_map["other"]

        for name in ("vocals", "instrumental", "drums", "bass", "other"):
            tensor = src_map[name].clamp(-1.0, 1.0).numpy().T
            out_file = stems_dir / f"{name}.wav"
            tmp = stems_dir / f"{name}.wav.part"
            sf.write(str(tmp), tensor, target_sr, subtype="PCM_16", format="WAV")
            tmp.replace(out_file)

    return [{"id": k, "label": STEM_LABELS[k]} for k in ("vocals", "instrumental", "drums", "bass", "other")]
