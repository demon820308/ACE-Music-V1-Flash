"""Multi-profile LLM assistant (Ollama / OpenAI / Anthropic) for ACE Music Studio."""

import base64
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
import time
import urllib.error
import urllib.request
import uuid

PROVIDERS = ("ollama", "openai", "anthropic")
DEFAULT_URLS = {
    "ollama": "http://127.0.0.1:11434/v1",
    "openai": "https://api.openai.com/v1",
    "anthropic": "https://api.anthropic.com",
}


def _config_path(out_dir: Path) -> Path:
    return out_dir / "llm-config.json"


def mask_key(key: str) -> str:
    k = (key or "").strip()
    if not k:
        return ""
    if len(k) <= 8:
        return "*" * len(k)
    return f"{k[:4]}...{k[-4:]}"


def _atomic_write_json(path: Path, data: dict):
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_bytes(json.dumps(data, ensure_ascii=False, indent=2).encode("utf-8", errors="replace"))
    os.replace(tmp, path)


def load_raw_config(out_dir: Path) -> dict:
    p = _config_path(out_dir)
    if not p.is_file():
        return {"activeProfileId": "", "profiles": []}
    try:
        raw = json.loads(p.read_text(encoding="utf-8"))
        profiles = [
            item for item in (raw.get("profiles") or [])
            if isinstance(item, dict) and isinstance(item.get("id"), str) and item.get("id")
        ]
        active = raw.get("activeProfileId") if isinstance(raw.get("activeProfileId"), str) else ""
        if active and not any(x["id"] == active for x in profiles):
            active = profiles[0]["id"] if profiles else ""
        return {"activeProfileId": active, "profiles": profiles}
    except Exception:
        return {"activeProfileId": "", "profiles": []}


def get_masked_config(out_dir: Path) -> dict:
    cfg = load_raw_config(out_dir)
    masked = []
    for p in cfg["profiles"]:
        key = str(p.get("apiKey") or "")
        masked.append({
            "id": p["id"],
            "name": str(p.get("name") or ""),
            "provider": p.get("provider") if p.get("provider") in PROVIDERS else "openai",
            "baseUrl": str(p.get("baseUrl") or ""),
            "model": str(p.get("model") or ""),
            "apiKeyMasked": mask_key(key),
            "hasApiKey": bool(key.strip()),
        })
    return {"activeProfileId": cfg["activeProfileId"], "profiles": masked}


def _find_profile(cfg: dict, profile_id: str):
    for p in cfg["profiles"]:
        if p["id"] == profile_id:
            return p
    return None


def get_active_profile(out_dir: Path):
    cfg = load_raw_config(out_dir)
    if not cfg["activeProfileId"]:
        return None
    return _find_profile(cfg, cfg["activeProfileId"])


def save_profile(out_dir: Path, payload: dict) -> dict:
    provider = str(payload.get("provider") or "openai").strip().lower()
    if provider not in PROVIDERS:
        raise ValueError(f"不支持的接口格式: {provider}")
    base_url = str(payload.get("baseUrl") or payload.get("base_url") or DEFAULT_URLS[provider]).strip().rstrip("/")
    if not re.match(r"^https?://.+", base_url, re.I):
        raise ValueError("Base URL 必须以 http:// 或 https:// 开头")
    model = str(payload.get("model") or "").strip()
    if not model:
        raise ValueError("请填写或选择 Model 名称")
    name = str(payload.get("name") or "").strip() or model

    cfg = load_raw_config(out_dir)
    pid = str(payload.get("id") or "").strip()
    existing = _find_profile(cfg, pid) if pid else None
    raw_key = str(payload.get("apiKey") or payload.get("api_key") or "").strip()
    if existing:
        existing_key = str(existing.get("apiKey") or "")
        if not raw_key or raw_key == mask_key(existing_key):
            raw_key = existing_key
        existing.update({
            "name": name,
            "provider": provider,
            "baseUrl": base_url,
            "apiKey": raw_key,
            "model": model,
        })
        saved_id = existing["id"]
    else:
        saved_id = uuid.uuid4().hex[:12]
        cfg["profiles"].append({
            "id": saved_id,
            "name": name,
            "provider": provider,
            "baseUrl": base_url,
            "apiKey": raw_key,
            "model": model,
        })

    if payload.get("activate", True) or not cfg["activeProfileId"]:
        cfg["activeProfileId"] = saved_id
    _atomic_write_json(_config_path(out_dir), cfg)
    return get_masked_config(out_dir)


def activate_profile(out_dir: Path, profile_id: str) -> dict:
    cfg = load_raw_config(out_dir)
    pid = (profile_id or "").strip()
    if pid and not _find_profile(cfg, pid):
        raise ValueError("找不到对应的模型配置")
    cfg["activeProfileId"] = pid
    _atomic_write_json(_config_path(out_dir), cfg)
    return get_masked_config(out_dir)


def delete_profile(out_dir: Path, profile_id: str) -> dict:
    cfg = load_raw_config(out_dir)
    pid = (profile_id or "").strip()
    cfg["profiles"] = [p for p in cfg["profiles"] if p["id"] != pid]
    if cfg["activeProfileId"] == pid:
        cfg["activeProfileId"] = cfg["profiles"][0]["id"] if cfg["profiles"] else ""
    _atomic_write_json(_config_path(out_dir), cfg)
    return get_masked_config(out_dir)


def _resolve_runtime_profile(out_dir: Path, payload: dict) -> dict:
    cfg = load_raw_config(out_dir)
    pid = str(payload.get("id") or "").strip()
    existing = _find_profile(cfg, pid) if pid else None
    provider = str(payload.get("provider") or (existing or {}).get("provider") or "openai").strip().lower()
    if provider not in PROVIDERS:
        raise ValueError(f"不支持的接口格式: {provider}")
    base_url = str(payload.get("baseUrl") or payload.get("base_url") or (existing or {}).get("baseUrl") or DEFAULT_URLS[provider]).strip().rstrip("/")
    model = str(payload.get("model") or (existing or {}).get("model") or "").strip()
    raw_key = str(payload.get("apiKey") or payload.get("api_key") or "").strip()
    if existing and (not raw_key or raw_key == mask_key(str(existing.get("apiKey") or ""))):
        raw_key = str(existing.get("apiKey") or "")
    return {"provider": provider, "baseUrl": base_url, "apiKey": raw_key, "model": model}


def _http_json(url: str, method: str = "GET", headers: dict = None, body: dict = None, timeout: int = 45) -> dict:
    data = json.dumps(body, ensure_ascii=False).encode("utf-8", errors="replace") if body is not None else None
    req_headers = {"Accept": "application/json"}
    if data is not None:
        req_headers["Content-Type"] = "application/json"
    if headers:
        req_headers.update(headers)
    req = urllib.request.Request(url, data=data, headers=req_headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            return json.loads(raw) if raw.strip() else {}
    except urllib.error.HTTPError as e:
        detail = e.read().decode("utf-8", errors="replace")[:400]
        try:
            err_json = json.loads(detail)
            msg = err_json.get("error", {}).get("message") if isinstance(err_json.get("error"), dict) else err_json.get("error")
            if msg:
                detail = str(msg)
        except Exception:
            pass
        raise RuntimeError(f"HTTP {e.code}: {detail or e.reason}") from e
    except urllib.error.URLError as e:
        raise RuntimeError(f"无法连接服务 ({e.reason})") from e


def _extract_model_ids(data: dict) -> list:
    items = data.get("data") if isinstance(data.get("data"), list) else (data.get("models") if isinstance(data.get("models"), list) else [])
    ids = set()
    for m in items:
        if isinstance(m, dict):
            mid = m.get("id") or m.get("name")
            if mid:
                ids.add(str(mid))
        elif isinstance(m, str) and m:
            ids.add(m)
    return sorted(ids)


def fetch_models(out_dir: Path, payload: dict) -> list:
    prof = _resolve_runtime_profile(out_dir, payload)
    base = prof["baseUrl"].rstrip("/")
    if not re.match(r"^https?://.+", base, re.I):
        raise ValueError("Base URL 格式不正确")
    provider = prof["provider"]
    key = prof["apiKey"]

    if provider == "ollama":
        root = re.sub(r"/v1$", "", base, flags=re.I)
        try:
            data = _http_json(f"{root}/api/tags", timeout=15)
            models = [m.get("name") for m in (data.get("models") or []) if isinstance(m, dict) and m.get("name")]
            if models:
                return sorted(set(models))
        except Exception:
            pass
        headers = {"Authorization": f"Bearer {key}"} if key else {}
        v1 = base if base.lower().endswith("/v1") else f"{root}/v1"
        data = _http_json(f"{v1}/models", headers=headers, timeout=15)
        return _extract_model_ids(data)

    if provider == "anthropic":
        if not key:
            raise ValueError("请先填写 API Key")
        url = f"{base}/models" if base.lower().endswith("/v1") else f"{base}/v1/models"
        try:
            data = _http_json(url, headers={"x-api-key": key, "anthropic-version": "2023-06-01"}, timeout=20)
        except RuntimeError as e:
            if "HTTP 401" in str(e) or "HTTP 403" in str(e):
                data = _http_json(url, headers={"Authorization": f"Bearer {key}", "anthropic-version": "2023-06-01"}, timeout=20)
            else:
                raise
        return _extract_model_ids(data)

    # OpenAI compatible
    headers = {"Authorization": f"Bearer {key}"} if key else {}
    try:
        data = _http_json(f"{base}/models", headers=headers, timeout=20)
    except RuntimeError as e:
        if "HTTP 404" in str(e) and not base.lower().endswith("/v1"):
            data = _http_json(f"{base}/v1/models", headers=headers, timeout=20)
        else:
            raise
    return _extract_model_ids(data)


def _chat_completion(prof: dict, system_prompt: str, user_content, max_tokens: int = 1600, timeout: int = 60) -> str:
    provider = prof["provider"]
    base = prof["baseUrl"].rstrip("/")
    key = prof["apiKey"]
    model = prof["model"]
    if not model:
        raise ValueError("未指定模型名称")

    if provider == "anthropic":
        if isinstance(user_content, str):
            anth_content = user_content
        elif isinstance(user_content, list):
            anth_content = []
            for part in user_content:
                if not isinstance(part, dict):
                    continue
                if part.get("type") == "text":
                    anth_content.append({"type": "text", "text": str(part.get("text") or "")})
                elif part.get("type") == "image_url":
                    raw_url = str((part.get("image_url") or {}).get("url") or "")
                    m = re.match(r"^data:([^;]+);base64,(.+)$", raw_url, re.DOTALL)
                    if not m:
                        raise ValueError("Anthropic 接口仅支持 base64 图片数据")
                    anth_content.append({
                        "type": "image",
                        "source": {"type": "base64", "media_type": m.group(1), "data": m.group(2)},
                    })
                else:
                    raise ValueError("Anthropic 接口暂不支持直接音频分析，请改用 OpenAI 兼容端点")
        else:
            raise ValueError("不支持的消息格式")
        url = f"{base}/messages" if base.lower().endswith("/v1") else f"{base}/v1/messages"
        headers = {"x-api-key": key, "anthropic-version": "2023-06-01"}
        body = {
            "model": model,
            "max_tokens": max_tokens,
            "system": system_prompt,
            "messages": [{"role": "user", "content": anth_content}],
        }
        data = _http_json(url, method="POST", headers=headers, body=body, timeout=timeout)
        blocks = data.get("content") or []
        text = "".join(b.get("text", "") for b in blocks if isinstance(b, dict) and b.get("type") == "text").strip()
        if not text:
            raise RuntimeError("模型返回为空")
        return text

    # OpenAI / Ollama (OpenAI-compatible /v1/chat/completions)
    if provider == "ollama" and not base.lower().endswith("/v1"):
        base = f"{base}/v1"
    url = f"{base}/chat/completions"
    headers = {"Authorization": f"Bearer {key}"} if key else {}
    body = {
        "model": model,
        "temperature": 0.7,
        "max_tokens": max_tokens,
        "messages": [
            {"role": "system", "content": system_prompt},
            {"role": "user", "content": user_content},
        ],
    }
    data = _http_json(url, method="POST", headers=headers, body=body, timeout=timeout)
    choices = data.get("choices") or []
    if not choices:
        raise RuntimeError("模型未返回 choices")
    msg = choices[0].get("message") or {}
    content = msg.get("content")
    if isinstance(content, list):
        content = "".join(part.get("text", "") for part in content if isinstance(part, dict))
    text = str(content or "").strip()
    if not text:
        raise RuntimeError("模型返回内容为空")
    return text


def test_profile(out_dir: Path, payload: dict) -> dict:
    prof = _resolve_runtime_profile(out_dir, payload)
    t0 = time.perf_counter()
    try:
        reply = _chat_completion(prof, "You are a connectivity check. Reply with OK.", "ping", max_tokens=16, timeout=25)
        ms = int((time.perf_counter() - t0) * 1000)
        return {"ok": True, "message": f"连接成功 ({prof['model']}): {reply[:40]}", "latencyMs": ms}
    except Exception as e:
        ms = int((time.perf_counter() - t0) * 1000)
        return {"ok": False, "error": str(e), "latencyMs": ms}


def extract_json_object(text: str) -> dict:
    s = (text or "").strip()
    # Strip <think>...</think> reasoning blocks if present
    s = re.sub(r"<think>[\s\S]*?</think>", "", s, flags=re.I).strip()
    fence = re.search(r"```(?:json)?\s*([\s\S]*?)```", s, flags=re.I)
    if fence:
        s = fence.group(1).strip()
    start = s.find("{")
    end = s.rfind("}")
    if start < 0 or end <= start:
        raise ValueError("模型未返回有效 JSON")
    return json.loads(s[start : end + 1])


_SONGWRITING_RULES = (
    'Caption rules: English sonic description (120-450 chars, concrete what-a-listener-hears style, no markdown). '
    'Include: (1) specific genre/era (e.g. synthwave, bossa nova, mandopop ballad, 80s synth-pop), '
    '(2) voice (gender, register, delivery; or "instrumental"), '
    '(3) 2-3 main instruments, (4) mood and energy arc, (5) mix/production texture (e.g. warm, crisp, airy, punchy, wide spacious mix). '
    'NEVER name reference artists, NEVER combine conflicting styles unless framed as temporal progression, and NEVER put BPM or key in caption (use bpm/keyscale fields).\n'
    'Lyrics rules: complete structured lyrics with bracketed section tags and at most 1-2 concise cues after "-", '
    'e.g. [Intro - Soft Piano], [Verse 1 - Warm Male Vocal], [Pre-Chorus - Building Energy], [Chorus - Anthemic], '
    '[Bridge - Stripped Back], [Guitar Solo], [Outro - Fade Out]. '
    'Supported vocal/energy cues when needed: [whispered], [falsetto], [raspy vocal], [powerful belting], [harmonies], [explosive]. '
    '(1) Blank line between sections; instrumental-only sections have no sung lines; '
    '(2) write out repeated [Chorus] lyrics in full each time (the model never auto-repeats); '
    '(3) singable lines of ~6-10 syllables with balanced counts (±1-2) across matching lines, no rushed/overlong lines; '
    '(4) stick to ONE core metaphor per song and consistent rhyme—NEVER stack vague AI clichés (e.g. "neon skies, electric hearts, endless dreams") or mix unrelated metaphors; '
    '(5) put backing vocals/ad-libs in parentheses like (oh yeah), use ALL CAPS sparingly for belted intensity, and include no numbering, emoji, or prose stage directions; '
    '(6) caption + lyrics together MUST be under 4096 characters and stay consistent in mood, instruments, and vocal style.'
)


def expand_inspiration(
    out_dir: Path,
    prompt: str,
    instrumental: bool = False,
    language: str = "",
    style_hint: str = "",
    existing_lyrics: str = "",
) -> dict:
    idea = (prompt or "").strip()
    if not idea:
        raise ValueError("请输入灵感描述")
    prof = get_active_profile(out_dir)
    if not prof:
        raise RuntimeError("尚未配置 AI 写词模型，请在右上角「设置 → AI 辅助模型」中添加本地 Ollama 或 API")

    sys_prompt = (
        "You are an expert songwriter and prompt engineer for ACE Music V1 Flash. "
        "Given a short user song idea, return ONLY a valid JSON object with keys:\n"
        '- "caption": following the Caption rules below.\n'
        '- "lyrics": following the Lyrics rules below; if instrumental is requested, return "[Instrumental]".\n'
        '- "language": ISO 2-letter code like "zh", "en", "ja", "ko", or "" if instrumental. '
        "Write lyrics in the language implied by the user's idea (default Chinese if the idea is in Chinese and specifies no other language).\n"
        '- "bpm": integer BPM like 92, or null.\n'
        '- "keyscale": musical key like "C major", "A minor", "B♭ major", "F# minor", or "".\n\n'
        f"{_SONGWRITING_RULES}\n\n"
        "Output raw JSON only."
    )
    user_msg = f"Idea: {idea}\nInstrumental only: {'yes' if instrumental else 'no'}"
    if language:
        user_msg += f"\nTarget language: {language}"
    if style_hint.strip():
        user_msg += f"\nExisting style/caption to match: {style_hint.strip()[:500]}"
    if existing_lyrics.strip():
        user_msg += f"\nExisting lyrics/structure reference (keep or adapt structure if helpful):\n{existing_lyrics.strip()[:1200]}"

    raw = _chat_completion(prof, sys_prompt, user_msg, max_tokens=2048, timeout=90)
    parsed = extract_json_object(raw)
    caption = str(parsed.get("caption") or "").strip()
    lyrics = "[Instrumental]" if instrumental else str(parsed.get("lyrics") or "").strip()
    if not caption:
        caption = idea
    return {
        "caption": caption,
        "lyrics": lyrics,
        "language": "" if instrumental else str(parsed.get("language") or language or "").strip(),
        "bpm": parsed.get("bpm") if isinstance(parsed.get("bpm"), (int, float)) else None,
        "keyscale": str(parsed.get("keyscale") or "").strip(),
        "model": prof["model"],
    }


def read_style_cache(vdir: Path) -> dict:
    p = vdir / "style-cache.json"
    if not p.is_file():
        return {}
    try:
        data = json.loads(p.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def _prepare_audio_snippet_b64(audio_path: Path) -> tuple[str, str]:
    ffmpeg = shutil.which("ffmpeg")
    if ffmpeg:
        with tempfile.NamedTemporaryFile(suffix=".mp3", delete=False) as tf:
            tmp_mp3 = Path(tf.name)
        try:
            proc = subprocess.run(
                [ffmpeg, "-y", "-hide_banner", "-loglevel", "error", "-i", str(audio_path), "-t", "45", "-ac", "1", "-b:a", "64k", str(tmp_mp3)],
                capture_output=True,
                timeout=30,
            )
            if proc.returncode == 0 and tmp_mp3.is_file() and tmp_mp3.stat().st_size > 0:
                return base64.b64encode(tmp_mp3.read_bytes()).decode("ascii"), "mp3"
        finally:
            try:
                tmp_mp3.unlink(missing_ok=True)
            except Exception:
                pass
    raw = audio_path.read_bytes()
    if len(raw) > 8 * 1024 * 1024:
        raise RuntimeError("音频文件过大且系统未安装 ffmpeg，无法压缩切片进行风格反推")
    ext = audio_path.suffix.lstrip(".").lower()
    fmt = ext if ext in ("mp3", "wav") else "mp3"
    return base64.b64encode(raw).decode("ascii"), fmt


def analyze_audio_style(out_dir: Path, session_id: str, audio_path: Path, version_dir: Path | None = None) -> dict:
    prof = get_active_profile(out_dir)
    if not prof:
        raise RuntimeError("尚未配置 AI 辅助模型，请在「设置 → AI 辅助模型」中添加支持音频理解的端点（如 Gemini / GPT-4o-audio / Qwen-Audio）")
    b64, fmt = _prepare_audio_snippet_b64(audio_path)
    sys_prompt = (
        "You are an expert musicologist writing prompts for ACE Music V1 Flash. "
        "Listen to the audio clip and output ONLY a JSON object with keys:\n"
        '- "caption": English sonic description (150-450 chars, concrete what-a-listener-hears style, no markdown) '
        "covering specific genre/style, vocal gender/register/delivery (or 'instrumental'), main instruments, "
        "mood/energy arc, and production/mix texture (e.g. warm, punchy, wide spacious mix). "
        "NEVER name reference artists, NEVER include contradictions, and do NOT put BPM or key in caption (put them in bpm/keyscale fields).\n"
        '- "summary": short 1-line Chinese summary <= 24 chars, e.g. "抒情流行 · 女声 · 钢琴弦乐".\n'
        '- "bpm": estimated integer BPM or null.\n'
        '- "keyscale": estimated key like "G major", "F# minor", or "".\n'
        "Output raw JSON only."
    )
    user_content = [
        {"type": "text", "text": "Analyze the musical style, vocal timbre, instrumentation, mood, and production of this reference song."},
        {"type": "input_audio", "input_audio": {"data": b64, "format": fmt}},
    ]
    raw = _chat_completion(prof, sys_prompt, user_content, max_tokens=800, timeout=90)
    parsed = extract_json_object(raw)
    caption = str(parsed.get("caption") or "").strip()
    if not caption:
        raise RuntimeError("未能从模型返回中解析出风格描述")
    result = {
        "caption": caption,
        "summary": str(parsed.get("summary") or "").strip(),
        "bpm": parsed.get("bpm") if isinstance(parsed.get("bpm"), (int, float)) else None,
        "keyscale": str(parsed.get("keyscale") or "").strip(),
        "model": prof["model"],
        "updated": int(time.time()),
    }
    vdir = version_dir or (out_dir / session_id)
    if not vdir.is_dir():
        vdir = out_dir / "versions" / session_id
    if vdir.is_dir():
        _atomic_write_json(vdir / "style-cache.json", result)
    return result


def analyze_media_for_song(out_dir: Path, images: list, hint: str = "") -> dict:
    """Use configured vision LLM to generate a song concept, style caption, and lyrics from images/video frames."""
    prof = get_active_profile(out_dir)
    if not prof:
        raise ValueError("请先在设置中配置并启用支持识图的 LLM（如 GPT-4o / Claude / Gemini / Qwen-VL）")
    clean_imgs = [str(u).strip() for u in (images or []) if isinstance(u, str) and u.strip().startswith("data:image/")][:4]
    if not clean_imgs:
        raise ValueError("未收到有效的图片或视频帧数据")

    sys_prompt = (
        "You are an imaginative music director and songwriter for ACE Music V1 Flash. "
        "Observe the uploaded photo(s) or video keyframes and compose an original song tailored to the mood, setting, and story. "
        "Return ONLY valid JSON with keys:\n"
        '- "prompt": 1-2 sentence Chinese inspiration description.\n'
        '- "title": short song title.\n'
        '- "caption": following the Caption rules below.\n'
        '- "lyrics": following the Lyrics rules below, in the same language as the hint or Chinese by default.\n'
        '- "language": ISO 639-1 code like "zh" or "en".\n'
        '- "bpm": integer 60-180.\n\n'
        f"{_SONGWRITING_RULES}\n\n"
        "Output raw JSON only."
    )
    user_content = [
        {"type": "text", "text": f"请根据以下画面内容创作一首契合氛围的歌曲。补充主题：{hint or '自由发挥'}"},
        *[{"type": "image_url", "image_url": {"url": u}} for u in clean_imgs],
    ]
    raw = _chat_completion(prof, sys_prompt, user_content, max_tokens=1600, timeout=75)
    obj = extract_json_object(raw)
    return {
        "ok": True,
        "prompt": str(obj.get("prompt") or "").strip(),
        "title": str(obj.get("title") or "").strip(),
        "caption": str(obj.get("caption") or "").strip(),
        "lyrics": str(obj.get("lyrics") or "").strip(),
        "language": str(obj.get("language") or "").strip(),
        "bpm": int(obj["bpm"]) if isinstance(obj.get("bpm"), (int, float)) and 40 <= obj["bpm"] <= 220 else None,
    }


# Self-checks for non-trivial helpers
assert mask_key("") == ""
assert mask_key("123456") == "******"
assert mask_key("sk-1234567890abcd") == "sk-1...abcd"
assert extract_json_object('<think>hmm</think>\n```json\n{"caption":"pop","lyrics":"hi"}\n```')["caption"] == "pop"
