"""CLI bridge for Rust daemon studio endpoints (`python -m acemusic.studio <op>`)."""

from __future__ import annotations

import base64
import io
import json
from pathlib import Path
import sys
import xml.etree.ElementTree as ET
import zipfile


def _extract_mxl(data_b64: str) -> dict:
    raw = base64.b64decode(data_b64)
    with zipfile.ZipFile(io.BytesIO(raw), "r") as zf:
        rootfile = None
        if "META-INF/container.xml" in zf.namelist():
            tree = ET.fromstring(zf.read("META-INF/container.xml"))
            for elem in tree.iter():
                if elem.tag.endswith("rootfile") and elem.attrib.get("full-path"):
                    rootfile = elem.attrib["full-path"]
                    break
        if not rootfile or rootfile not in zf.namelist():
            candidates = [
                n for n in zf.namelist()
                if not n.startswith("META-INF/") and n.lower().endswith((".musicxml", ".xml"))
            ]
            if not candidates:
                raise ValueError("No MusicXML file found in .mxl archive")
            rootfile = candidates[0]
        return {"xml": zf.read(rootfile).decode("utf-8", errors="replace")}


def _handle_llm(payload: dict) -> dict:
    from . import llm_assistant

    action = payload.get("action") or ""
    out_dir = Path(payload["out_dir"])
    req = payload.get("body") or {}
    if action == "config":
        return llm_assistant.get_masked_config(out_dir)
    if action == "config/save":
        return llm_assistant.save_profile(out_dir, req)
    if action == "config/activate":
        return llm_assistant.activate_profile(out_dir, req.get("id", ""))
    if action == "config/delete":
        return llm_assistant.delete_profile(out_dir, req.get("id", ""))
    if action == "models":
        return {"models": llm_assistant.fetch_models(out_dir, req)}
    if action == "test":
        return llm_assistant.test_profile(out_dir, req)
    if action == "inspire":
        lang = req.get("language") or ""
        if lang == "auto":
            lang = ""
        return llm_assistant.expand_inspiration(
            out_dir,
            req.get("prompt") or "",
            instrumental=bool(req.get("instrumental", False)),
            language=lang,
            style_hint=req.get("style_hint") or "",
            existing_lyrics=req.get("existing_lyrics") or "",
        )
    if action == "analyze-audio":
        vdir = Path(req["version_dir"]) if req.get("version_dir") else None
        sid = req.get("id") or (vdir.name if vdir else "")
        return llm_assistant.analyze_audio_style(
            out_dir,
            sid,
            Path(req["audio_path"]),
            version_dir=vdir,
        )
    if action == "analyze-media":
        return llm_assistant.analyze_media_for_song(
            out_dir,
            req.get("images") or [],
            hint=req.get("prompt") or req.get("hint") or "",
        )
    raise ValueError(f"Unknown LLM action: {action}")


def _write_json(stream, obj: dict) -> None:
    data = json.dumps(obj, ensure_ascii=False).encode("utf-8", errors="replace") + b"\n"
    stream.buffer.write(data)
    stream.buffer.flush()


def main() -> int:
    if len(sys.argv) < 2:
        _write_json(sys.stderr, {"error": "Missing operation"})
        return 1
    op = sys.argv[1]
    raw_in = sys.stdin.buffer.read().decode("utf-8", errors="replace")
    payload = json.loads(raw_in or "{}")
    try:
        if op == "align_lyrics":
            from .align_lyrics import align_lyrics_for_session

            vdir = Path(payload["version_dir"])
            lrc = align_lyrics_for_session(vdir, raw_lyrics=payload.get("raw_lyrics") or None)
            (vdir / "lyrics.lrc").write_bytes(lrc.encode("utf-8", errors="replace"))
            result = {"lrc": lrc}
        elif op == "separate_stems":
            from .separate_stems import separate_stems_for_session

            stems = separate_stems_for_session(Path(payload["version_dir"]), Path(payload["wav_path"]))
            result = {"stems": stems}
        elif op == "audio_patch":
            from .audio_patch import patch_audio_to_file

            companion = Path(payload["companion_wav"]) if payload.get("companion_wav") else None
            result = patch_audio_to_file(
                Path(payload["dst_wav"]),
                Path(payload["src_wav"]),
                Path(payload["out_wav"]),
                dst_start=float(payload.get("dst_start", 0.0)),
                dst_end=float(payload.get("dst_end", 0.0)),
                src_start=float(payload.get("src_start", 0.0)),
                src_end=float(payload["src_end"]) if payload.get("src_end") is not None else None,
                offset_ms=float(payload.get("offset_ms", 0.0)),
                crossfade_ms=float(payload.get("crossfade_ms", 30.0)),
                gain_db=float(payload.get("gain_db", 0.0)),
                match_loudness=bool(payload.get("match_loudness", False)),
                companion_wav=companion,
            )
        elif op == "extract_mxl":
            result = _extract_mxl(payload["data_b64"])
        elif op == "llm":
            result = _handle_llm(payload)
        else:
            raise ValueError(f"Unknown studio op: {op}")
        _write_json(sys.stdout, result)
        return 0
    except Exception as exc:
        _write_json(sys.stderr, {"error": str(exc)})
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
