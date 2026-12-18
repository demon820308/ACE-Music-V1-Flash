//! Studio extensions: genre covers, lyrics alignment, stem separation, audio patching, LoRA management, and LLM proxy.

use super::{App, api::Reply, new_id, valid_id, write_atomic};
use anyhow::{Context, Result, bail};
use axum::http::HeaderMap;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    fs,
    io::{Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    process::Stdio,
    sync::Arc,
    time::{SystemTime, UNIX_EPOCH},
};

const COVER_GENRE_RULES: &[(&str, &[&str])] = &[
    (
        "guofeng_trap",
        &[
            "国风嘻哈",
            "国风说唱",
            "古风嘻哈",
            "古风说唱",
            "中式说唱",
            "侠客",
            "暗黑国风",
            "guofeng trap",
            "chinese trap",
            "oriental trap",
            "guofeng hiphop",
            "guofeng hip-hop",
            "guofeng-hiphop",
            "guofeng rap",
        ],
    ),
    (
        "guofeng_epic",
        &[
            "古风史诗",
            "国风史诗",
            "战鼓",
            "金戈",
            "沙场",
            "苍凉",
            "史诗国风",
            "guofeng epic",
            "chinese epic",
            "oriental epic",
            "wuxia",
        ],
    ),
    (
        "guofeng",
        &[
            "国风",
            "古风",
            "戏腔",
            "中国风",
            "民乐",
            "二胡",
            "古筝",
            "琵琶",
            "竹笛",
            "guofeng",
            "oriental",
            "chinese traditional",
            "erhu",
            "guzheng",
        ],
    ),
    (
        "synthwave",
        &[
            "复古合成器",
            "合成器波",
            "80s",
            "霓虹复古",
            "synthwave",
            "retrowave",
            "vaporwave",
            "outrun",
        ],
    ),
    (
        "cyberpunk",
        &[
            "赛博朋克",
            "赛博",
            "工业电子",
            "cyberpunk",
            "darksynth",
            "industrial",
        ],
    ),
    (
        "electronic",
        &[
            "电子",
            "电音",
            "舞曲",
            "合成器",
            "electronic",
            "edm",
            "techno",
            "house",
            "trance",
            "dubstep",
            "electro",
            "dnb",
        ],
    ),
    (
        "hiphop",
        &[
            "说唱", "嘻哈", "饶舌", "hip-hop", "hiphop", "hip hop", "rap", "trap", "drill",
            "boom bap",
        ],
    ),
    (
        "rnb",
        &[
            "灵魂乐",
            "节奏布鲁斯",
            "当代r&b",
            "r&b",
            "rnb",
            "neo-soul",
            "neosoul",
            "soul",
        ],
    ),
    (
        "lofi",
        &[
            "学习",
            "深夜",
            "咖啡厅",
            "lo-fi",
            "lofi",
            "chillhop",
            "beats",
        ],
    ),
    (
        "jazz",
        &["爵士", "蓝调", "布鲁斯", "慵懒", "jazz", "blues", "bossa"],
    ),
    (
        "ballad",
        &[
            "华语抒情",
            "抒情",
            "伤感",
            "怀旧",
            "苦情",
            "慢歌",
            "华语流行",
            "ballad",
            "mandopop",
            "c-pop",
            "cpop",
        ],
    ),
    (
        "jpop",
        &[
            "日系",
            "日语",
            "日系清新",
            "轻快流行",
            "二次元",
            "j-pop",
            "jpop",
            "anisong",
            "anime",
            "city pop",
            "citypop",
        ],
    ),
    (
        "kpop",
        &["韩流", "韩语", "女团", "男团", "k-pop", "kpop", "idol", "dance pop"],
    ),
    (
        "folk",
        &["乡村", "公路", "篝火", "民谣", "folk", "country", "americana"],
    ),
    (
        "acoustic",
        &[
            "原声",
            "木吉他",
            "校园",
            "弹唱",
            "acoustic",
            "indie",
            "singer-songwriter",
            "unplugged",
        ],
    ),
    (
        "metal",
        &[
            "重金属",
            "金属",
            "朋克",
            "硬摇",
            "metal",
            "heavy metal",
            "hardcore",
            "punk",
        ],
    ),
    ("rock", &["摇滚", "rock", "grunge", "alt-rock"]),
    (
        "piano",
        &["钢琴曲", "钢琴独奏", "独奏", "piano", "solo piano", "neoclassical"],
    ),
    (
        "cinematic",
        &[
            "古典",
            "交响",
            "史诗",
            "配乐",
            "管弦",
            "大提琴",
            "classical",
            "orchestral",
            "cinematic",
            "symphony",
            "soundtrack",
            "epic",
            "baroque",
        ],
    ),
    (
        "ambient",
        &[
            "氛围",
            "梦幻",
            "纯音乐",
            "轻音乐",
            "治愈",
            "冥想",
            "睡眠",
            "白噪音",
            "ambient",
            "dream pop",
            "chill",
            "chillout",
            "new age",
            "ethereal",
            "instrumental",
        ],
    ),
    (
        "pop",
        &["流行", "都市", "复古", "迪斯科", "放克", "pop", "disco", "funk"],
    ),
];

const COVER_FALLBACK_ORDER: &[&str] = &[
    "vinyl",
    "vinyl_2",
    "vinyl_3",
    "pop",
    "pop_2",
    "pop_3",
    "ballad",
    "ballad_2",
    "ballad_3",
    "ballad_4",
    "jpop",
    "jpop_2",
    "jpop_3",
    "jpop_4",
    "jpop_5",
    "kpop",
    "electronic",
    "synthwave",
    "cyberpunk",
    "acoustic",
    "folk",
    "rock",
    "metal",
    "jazz",
    "lofi",
    "rnb",
    "guofeng",
    "guofeng_2",
    "guofeng_3",
    "guofeng_4",
    "guofeng_5",
    "guofeng_epic",
    "guofeng_trap",
    "cinematic",
    "piano",
    "ambient",
    "ambient_2",
    "ambient_3",
    "hiphop",
    "studio",
    "studio_2",
    "studio_3",
    "cassette",
    "cassette_2",
    "cassette_3",
];

const COVER_UPLOAD_FALLBACK_ORDER: &[&str] = &[
    "studio",
    "studio_2",
    "studio_3",
    "cassette",
    "cassette_2",
    "cassette_3",
    "vinyl",
    "vinyl_2",
    "vinyl_3",
];

fn cover_bytes(name: &str) -> Option<&'static [u8]> {
    Some(match name {
        "acoustic" => include_bytes!("../../../../web/covers/acoustic.webp"),
        "ambient" => include_bytes!("../../../../web/covers/ambient.webp"),
        "ambient_2" => include_bytes!("../../../../web/covers/ambient_2.webp"),
        "ambient_3" => include_bytes!("../../../../web/covers/ambient_3.webp"),
        "ballad" => include_bytes!("../../../../web/covers/ballad.webp"),
        "ballad_2" => include_bytes!("../../../../web/covers/ballad_2.webp"),
        "ballad_3" => include_bytes!("../../../../web/covers/ballad_3.webp"),
        "ballad_4" => include_bytes!("../../../../web/covers/ballad_4.webp"),
        "cassette" => include_bytes!("../../../../web/covers/cassette.webp"),
        "cassette_2" => include_bytes!("../../../../web/covers/cassette_2.webp"),
        "cassette_3" => include_bytes!("../../../../web/covers/cassette_3.webp"),
        "cinematic" => include_bytes!("../../../../web/covers/cinematic.webp"),
        "cyberpunk" => include_bytes!("../../../../web/covers/cyberpunk.webp"),
        "electronic" => include_bytes!("../../../../web/covers/electronic.webp"),
        "folk" => include_bytes!("../../../../web/covers/folk.webp"),
        "guofeng" => include_bytes!("../../../../web/covers/guofeng.webp"),
        "guofeng_2" => include_bytes!("../../../../web/covers/guofeng_2.webp"),
        "guofeng_3" => include_bytes!("../../../../web/covers/guofeng_3.webp"),
        "guofeng_4" => include_bytes!("../../../../web/covers/guofeng_4.webp"),
        "guofeng_5" => include_bytes!("../../../../web/covers/guofeng_5.webp"),
        "guofeng_epic" => include_bytes!("../../../../web/covers/guofeng_epic.webp"),
        "guofeng_trap" => include_bytes!("../../../../web/covers/guofeng_trap.webp"),
        "hiphop" => include_bytes!("../../../../web/covers/hiphop.webp"),
        "jazz" => include_bytes!("../../../../web/covers/jazz.webp"),
        "jpop" => include_bytes!("../../../../web/covers/jpop.webp"),
        "jpop_2" => include_bytes!("../../../../web/covers/jpop_2.webp"),
        "jpop_3" => include_bytes!("../../../../web/covers/jpop_3.webp"),
        "jpop_4" => include_bytes!("../../../../web/covers/jpop_4.webp"),
        "jpop_5" => include_bytes!("../../../../web/covers/jpop_5.webp"),
        "kpop" => include_bytes!("../../../../web/covers/kpop.webp"),
        "lofi" => include_bytes!("../../../../web/covers/lofi.webp"),
        "metal" => include_bytes!("../../../../web/covers/metal.webp"),
        "piano" => include_bytes!("../../../../web/covers/piano.webp"),
        "pop" => include_bytes!("../../../../web/covers/pop.webp"),
        "pop_2" => include_bytes!("../../../../web/covers/pop_2.webp"),
        "pop_3" => include_bytes!("../../../../web/covers/pop_3.webp"),
        "rnb" => include_bytes!("../../../../web/covers/rnb.webp"),
        "rock" => include_bytes!("../../../../web/covers/rock.webp"),
        "studio" => include_bytes!("../../../../web/covers/studio.webp"),
        "studio_2" => include_bytes!("../../../../web/covers/studio_2.webp"),
        "studio_3" => include_bytes!("../../../../web/covers/studio_3.webp"),
        "synthwave" => include_bytes!("../../../../web/covers/synthwave.webp"),
        "vinyl" => include_bytes!("../../../../web/covers/vinyl.webp"),
        "vinyl_2" => include_bytes!("../../../../web/covers/vinyl_2.webp"),
        "vinyl_3" => include_bytes!("../../../../web/covers/vinyl_3.webp"),
        _ => return None,
    })
}

fn cover_variants(group: &str) -> &'static [&'static str] {
    match group {
        "ballad" => &["ballad", "ballad_2", "ballad_3", "ballad_4"],
        "guofeng" => &[
            "guofeng",
            "guofeng_2",
            "guofeng_3",
            "guofeng_4",
            "guofeng_5",
        ],
        "jpop" => &["jpop", "jpop_2", "jpop_3", "jpop_4", "jpop_5"],
        "studio" => &["studio", "studio_2", "studio_3"],
        "cassette" => &["cassette", "cassette_2", "cassette_3"],
        "vinyl" => &["vinyl", "vinyl_2", "vinyl_3"],
        "ambient" => &["ambient", "ambient_2", "ambient_3"],
        "pop" => &["pop", "pop_2", "pop_3"],
        "guofeng_trap" => &["guofeng_trap"],
        "guofeng_epic" => &["guofeng_epic"],
        "synthwave" => &["synthwave"],
        "cyberpunk" => &["cyberpunk"],
        "electronic" => &["electronic"],
        "hiphop" => &["hiphop"],
        "rnb" => &["rnb"],
        "lofi" => &["lofi"],
        "jazz" => &["jazz"],
        "kpop" => &["kpop"],
        "folk" => &["folk"],
        "acoustic" => &["acoustic"],
        "metal" => &["metal"],
        "rock" => &["rock"],
        "piano" => &["piano"],
        "cinematic" => &["cinematic"],
        _ => &["vinyl"],
    }
}

fn contains_ascii_word(haystack: &str, keyword: &str) -> bool {
    let mut start = 0;
    while let Some(pos) = haystack[start..].find(keyword) {
        let abs = start + pos;
        let before_ok = abs == 0
            || !haystack[..abs]
                .chars()
                .next_back()
                .is_some_and(|c| c.is_ascii_alphabetic());
        let after = abs + keyword.len();
        let after_ok = after == haystack.len()
            || !haystack[after..]
                .chars()
                .next()
                .is_some_and(|c| c.is_ascii_alphabetic());
        if before_ok && after_ok {
            return true;
        }
        start = abs + keyword.len();
    }
    false
}

fn pick_default_cover(id: &str, job: &super::store::Job) -> &'static [u8] {
    let is_upload_or_cover =
        job.options["upload"].is_string() || job.options["score"].is_string();
    let haystack = [
        job.options["caption"].as_str().unwrap_or(""),
        job.options["plan_caption"].as_str().unwrap_or(""),
        job.song["title"].as_str().unwrap_or(""),
        job.options["upload"].as_str().unwrap_or(""),
    ]
    .join(" ")
    .to_lowercase();
    let digest = Sha256::digest(id.as_bytes());
    let seed = u32::from_be_bytes([digest[0], digest[1], digest[2], digest[3]]) as usize;

    if !haystack.trim().is_empty() {
        for (group, keywords) in COVER_GENRE_RULES {
            let matched = keywords.iter().any(|kw| {
                if kw.is_ascii() {
                    contains_ascii_word(&haystack, kw)
                } else {
                    haystack.contains(kw)
                }
            });
            if matched {
                let variants = cover_variants(group);
                let name = variants[seed % variants.len()];
                if let Some(bytes) = cover_bytes(name) {
                    return bytes;
                }
            }
        }
    }

    let pool = if is_upload_or_cover {
        COVER_UPLOAD_FALLBACK_ORDER
    } else {
        COVER_FALLBACK_ORDER
    };
    let name = pool[seed % pool.len()];
    cover_bytes(name).expect("fallback cover exists")
}

fn run_studio_python(op: &str, payload: &Value) -> Result<Value> {
    let mut command = crate::service::python_command();
    command
        .args(["-m", "acemusic.studio", op])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = command
        .spawn()
        .context("Cannot start Python for Studio helper; set ACEMUSIC_PYTHON")?;
    if let Some(mut stdin) = child.stdin.take() {
        let encoded = serde_json::to_vec(payload)?;
        stdin.write_all(&encoded)?;
    }
    let output = child.wait_with_output()?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        if let Ok(err_json) = serde_json::from_slice::<Value>(&output.stderr)
            && let Some(msg) = err_json["error"].as_str()
        {
            bail!("{msg}");
        }
        let trimmed = stderr.trim();
        bail!(
            "{}",
            if trimmed.is_empty() {
                format!("Studio helper '{op}' failed with status {}", output.status)
            } else {
                trimmed.to_string()
            }
        );
    }
    serde_json::from_slice(&output.stdout).context("Invalid JSON from Studio helper")
}

fn is_cache_fresh(dir: &Path, cache: &Path) -> bool {
    let Ok(cache_mtime) = fs::metadata(cache).and_then(|m| m.modified()) else {
        return false;
    };
    if let Ok(src_mtime) = fs::metadata(dir.join("audio.f32")).and_then(|m| m.modified())
        && cache_mtime < src_mtime
    {
        return false;
    }
    true
}

fn ensure_full_wav(app: &Arc<App>, id: &str) -> Result<PathBuf> {
    let job = app.get_session(id)?;
    let dir = app.root.join(id);
    let cache = dir.join("studio-cache.wav");
    if is_cache_fresh(&dir, &cache) {
        return Ok(cache);
    }
    if job.samples == 0 {
        bail!("This version has no audio yet");
    }
    let tmp = format!("studio-cache.{}.wav", new_id());
    app.engine().call(
        "export",
        json!({"id": id, "samples": job.samples, "format": "wav", "file": tmp}),
    )?;
    let tmp_path = dir.join(&tmp);
    if !cache.is_file() {
        fs::rename(&tmp_path, &cache).or_else(|_| {
            fs::copy(&tmp_path, &cache)?;
            let _ = fs::remove_file(&tmp_path);
            Ok::<_, anyhow::Error>(())
        })?;
    } else {
        let _ = fs::remove_file(&tmp_path);
    }
    Ok(cache)
}

fn resolve_track_wav(app: &Arc<App>, id: &str, track: &str, auto_stems: bool) -> Result<PathBuf> {
    if track == "full" {
        return ensure_full_wav(app, id);
    }
    if !matches!(
        track,
        "vocals" | "instrumental" | "drums" | "bass" | "other"
    ) {
        bail!("Unsupported track: {track}");
    }
    let dir = app.root.join(id);
    let stem_path = dir.join("stems").join(format!("{track}.wav"));
    if stem_path.is_file() {
        return Ok(stem_path);
    }
    if !auto_stems {
        bail!("Stems have not been extracted yet");
    }
    let full_wav = ensure_full_wav(app, id)?;
    run_studio_python(
        "separate_stems",
        &json!({"version_dir": dir, "wav_path": full_wav}),
    )?;
    if !stem_path.is_file() {
        bail!("Failed to extract stem '{track}'");
    }
    Ok(stem_path)
}

fn cached_stems(dir: &Path) -> Vec<Value> {
    const STEMS: &[(&str, &str)] = &[
        ("vocals", "Vocals"),
        ("instrumental", "Instrumental"),
        ("drums", "Drums"),
        ("bass", "Bass"),
        ("other", "Other"),
    ];
    let stems_dir = dir.join("stems");
    STEMS
        .iter()
        .filter(|(id, _)| stems_dir.join(format!("{id}.wav")).is_file())
        .map(|(id, label)| json!({"id": id, "label": label}))
        .collect()
}

fn parse_range_header(headers: &HeaderMap, total_len: u64) -> Option<(u64, u64)> {
    let raw = headers.get("range")?.to_str().ok()?;
    let spec = raw.strip_prefix("bytes=")?;
    let (start_s, end_s) = spec.split_once('-')?;
    if total_len == 0 {
        return None;
    }
    if start_s.is_empty() {
        let suffix: u64 = end_s.parse().ok()?;
        if suffix == 0 {
            return None;
        }
        let start = total_len.saturating_sub(suffix);
        return Some((start, total_len - 1));
    }
    let start: u64 = start_s.parse().ok()?;
    let end = if end_s.is_empty() {
        total_len - 1
    } else {
        end_s.parse::<u64>().ok()?.min(total_len - 1)
    };
    if start <= end && start < total_len {
        Some((start, end))
    } else {
        None
    }
}

fn file_with_range(path: PathBuf, media: &str, headers: &HeaderMap) -> Result<Reply> {
    let meta = fs::metadata(&path)?;
    let total = meta.len();
    if let Some((start, end)) = parse_range_header(headers, total) {
        let count = (end - start + 1) as usize;
        let mut f = fs::File::open(&path)?;
        f.seek(SeekFrom::Start(start))?;
        let mut buf = vec![0u8; count];
        f.read_exact(&mut buf)?;
        let mut reply = Reply::json(Value::Null)?;
        reply.status = 206;
        reply.media = media.into();
        reply.body = buf;
        reply.extra_headers = vec![
            ("Accept-Ranges".into(), "bytes".into()),
            (
                "Content-Range".into(),
                format!("bytes {start}-{end}/{total}"),
            ),
        ];
        return Ok(reply);
    }
    let mut reply = Reply::file(path, media, false);
    reply.extra_headers = vec![("Accept-Ranges".into(), "bytes".into())];
    Ok(reply)
}

fn loras_dirs(app: &Arc<App>) -> (PathBuf, Vec<PathBuf>) {
    let primary = PathBuf::from("loras");
    let mut dirs = vec![primary.clone()];
    if let Some(models_root) = app.launch_options["models"].as_str() {
        let alt = Path::new(models_root).join("loras");
        if alt.is_dir() && alt != primary {
            dirs.push(alt);
        }
    }
    (primary, dirs)
}

fn peek_safetensors_meta(path: &Path) -> Value {
    let mut info = serde_json::Map::new();
    let Ok(mut file) = fs::File::open(path) else {
        return Value::Object(info);
    };
    let mut len_buf = [0u8; 8];
    if file.read_exact(&mut len_buf).is_err() {
        return Value::Object(info);
    }
    let hdr_len = u64::from_le_bytes(len_buf);
    if hdr_len == 0 || hdr_len > 4 * 1024 * 1024 {
        return Value::Object(info);
    }
    let mut hdr_buf = vec![0u8; hdr_len as usize];
    if file.read_exact(&mut hdr_buf).is_err() {
        return Value::Object(info);
    }
    let Ok(header) = serde_json::from_slice::<Value>(&hdr_buf) else {
        return Value::Object(info);
    };
    if let Some(meta) = header.get("__metadata__").and_then(Value::as_object) {
        if let Some(rank) = meta.get("rank") {
            info.insert("rank".into(), rank.clone());
        }
        if let Some(alpha) = meta.get("alpha").or_else(|| meta.get("lora_alpha")) {
            info.insert("alpha".into(), alpha.clone());
        }
        if let Some(base) = meta.get("base_model").and_then(Value::as_str) {
            info.insert("base_model".into(), json!(base));
        }
        if let Some(target) = meta.get("target").and_then(Value::as_str) {
            info.insert("target".into(), json!(target));
        }
    }
    if let Some(obj) = header.as_object() {
        let tensor_keys: Vec<&String> = obj.keys().filter(|k| *k != "__metadata__").collect();
        info.insert("tensors".into(), json!(tensor_keys.len()));
        if !info.contains_key("rank") {
            for k in tensor_keys {
                if (k.ends_with("/A") || k.contains(".lora_A"))
                    && let Some(shape) = obj.get(k).and_then(|v| v.get("shape")).and_then(Value::as_array)
                    && shape.len() == 2
                {
                    info.insert("rank".into(), shape[0].clone());
                    break;
                }
            }
        }
    }
    Value::Object(info)
}

fn describe_lora_entry(path: &Path) -> Option<Value> {
    const ADAPTER_FILES: [&str; 2] = ["adapter_model.safetensors", "pytorch_lora_weights.safetensors"];
    let mtime_secs = |meta: &fs::Metadata| -> f64 {
        meta.modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_secs_f64())
            .unwrap_or(0.0)
    };
    if path.is_file() && path.extension().and_then(|s| s.to_str()) == Some("safetensors") {
        let meta = fs::metadata(path).ok()?;
        let mut obj = match peek_safetensors_meta(path) {
            Value::Object(m) => m,
            _ => serde_json::Map::new(),
        };
        obj.insert(
            "name".into(),
            json!(path.file_stem().and_then(|s| s.to_str()).unwrap_or("")),
        );
        obj.insert(
            "filename".into(),
            json!(path.file_name().and_then(|s| s.to_str()).unwrap_or("")),
        );
        obj.insert("path".into(), json!(path.to_string_lossy()));
        obj.insert("kind".into(), json!("file"));
        obj.insert("size_bytes".into(), json!(meta.len()));
        obj.insert("mtime".into(), json!(mtime_secs(&meta)));
        return Some(Value::Object(obj));
    }
    if path.is_dir() {
        let entries = fs::read_dir(path).ok()?;
        let candidates: Vec<PathBuf> = entries
            .filter_map(Result::ok)
            .map(|e| e.path())
            .filter(|p| p.is_file() && p.extension().and_then(|s| s.to_str()) == Some("safetensors"))
            .collect();
        let standard: Vec<PathBuf> = candidates
            .iter()
            .filter(|p| {
                p.file_name()
                    .and_then(|n| n.to_str())
                    .is_some_and(|n| ADAPTER_FILES.contains(&n))
            })
            .cloned()
            .collect();
        let picked = if standard.is_empty() {
            candidates
        } else {
            standard
        };
        if picked.len() != 1 {
            return None;
        }
        let target = &picked[0];
        let meta = fs::metadata(target).ok()?;
        let mut obj = match peek_safetensors_meta(target) {
            Value::Object(m) => m,
            _ => serde_json::Map::new(),
        };
        let cfg_path = path.join("adapter_config.json");
        if target.file_name().and_then(|n| n.to_str()) == Some(ADAPTER_FILES[0])
            && cfg_path.is_file()
            && let Ok(raw) = fs::read_to_string(&cfg_path)
            && let Ok(cfg) = serde_json::from_str::<Value>(&raw)
        {
            if !obj.contains_key("rank") && !cfg["r"].is_null() {
                obj.insert("rank".into(), cfg["r"].clone());
            }
            if !obj.contains_key("alpha") && !cfg["lora_alpha"].is_null() {
                obj.insert("alpha".into(), cfg["lora_alpha"].clone());
            }
            if !obj.contains_key("base_model")
                && let Some(base) = cfg["base_model_name_or_path"].as_str()
            {
                obj.insert("base_model".into(), json!(base));
            }
        }
        obj.insert(
            "name".into(),
            json!(path.file_name().and_then(|s| s.to_str()).unwrap_or("")),
        );
        obj.insert(
            "filename".into(),
            json!(target.file_name().and_then(|s| s.to_str()).unwrap_or("")),
        );
        obj.insert("path".into(), json!(path.to_string_lossy()));
        obj.insert("kind".into(), json!("dir"));
        obj.insert("size_bytes".into(), json!(meta.len()));
        obj.insert("mtime".into(), json!(mtime_secs(&meta)));
        return Some(Value::Object(obj));
    }
    None
}

pub(super) fn dispatch(
    app: &Arc<App>,
    method: &str,
    path: &str,
    query: &HashMap<String, String>,
    headers: &HeaderMap,
    body: &[u8],
    data: &Value,
) -> Result<Option<Reply>> {
    if !path.starts_with("/api/studio") {
        return Ok(None);
    }

    if method == "GET" && let Some(id) = path.strip_prefix("/api/studio/cover/") {
        if !valid_id(id) {
            bail!("Not found");
        }
        let job = app.store.lock().unwrap().get(id)?;
        if let Some(upload) = job.song["cover_upload"].as_str() {
            let cover_path = app.root.join(id).join(upload);
            if cover_path.is_file() {
                let media = match cover_path.extension().and_then(|s| s.to_str()) {
                    Some("jpg") => "image/jpeg",
                    Some("webp") => "image/webp",
                    _ => "image/png",
                };
                return Ok(Some(Reply::file(cover_path, media, false)));
            }
        }
        let bytes = pick_default_cover(id, &job);
        return Ok(Some(Reply {
            status: 200,
            media: "image/webp".into(),
            body: bytes.to_vec(),
            file: None,
            remove: false,
            download: None,
            extra_headers: vec![],
        }));
    }

    if method == "GET" && let Some(id) = path.strip_prefix("/api/studio/session/") {
        if !valid_id(id) {
            bail!("Not found");
        }
        let _ = app.get_session(id)?;
        let dir = app.root.join(id);
        let lrc = fs::read_to_string(dir.join("lyrics.lrc")).ok();
        let style_cache = fs::read_to_string(dir.join("style-cache.json"))
            .ok()
            .and_then(|raw| serde_json::from_str::<Value>(&raw).ok());
        return Ok(Some(Reply::json(json!({
            "lrc": lrc,
            "style_cache": style_cache,
            "stems": cached_stems(&dir),
        }))?));
    }

    if method == "GET" && let Some(rest) = path.strip_prefix("/api/studio/stems/") {
        if let Some((id, stem)) = rest.split_once('/') {
            if !valid_id(id)
                || !matches!(
                    stem,
                    "vocals" | "instrumental" | "drums" | "bass" | "other"
                )
            {
                bail!("Not found");
            }
            let _ = app.get_session(id)?;
            let wav = app.root.join(id).join("stems").join(format!("{stem}.wav"));
            if !wav.is_file() {
                bail!("Not found");
            }
            return Ok(Some(file_with_range(wav, "audio/wav", headers)?));
        }
        if !valid_id(rest) {
            bail!("Not found");
        }
        let _ = app.get_session(rest)?;
        return Ok(Some(Reply::json(json!({
            "id": rest,
            "stems": cached_stems(&app.root.join(rest)),
        }))?));
    }

    if method == "GET" && let Some(rest) = path.strip_prefix("/api/studio/audio/patch/") {
        let Some((dst_id, patch_id)) = rest.split_once('/') else {
            bail!("Not found");
        };
        if !valid_id(dst_id) || !valid_id(patch_id) {
            bail!("Not found");
        }
        let wav = app
            .root
            .join(dst_id)
            .join("studio-patches")
            .join(format!("{patch_id}.wav"));
        if !wav.is_file() {
            bail!("Not found");
        }
        return Ok(Some(file_with_range(wav, "audio/wav", headers)?));
    }

    if method == "GET"
        && let Some(rest) = path.strip_prefix("/api/studio/audio/")
        && let Some((id, fmt)) = rest.split_once('/')
        && valid_id(id)
        && fmt == "playback"
    {
        let job = app.get_session(id)?;
        if job.samples == 0 {
            bail!("This version has no audio yet");
        }
        let dir = app.root.join(id);
        let cache = dir.join("studio-cache.mp3");
        if is_cache_fresh(&dir, &cache) {
            return Ok(Some(file_with_range(cache, "audio/mpeg", headers)?));
        }
        let raw = dir.join("audio.f32");
        if let Ok(meta) = fs::metadata(&raw) {
            let expected = job.samples.saturating_mul(8);
            if meta.len() >= expected && expected > 0 {
                if meta.len() == expected {
                    return Ok(Some(Reply::file(raw, "application/octet-stream", false)));
                }
                let mut f = fs::File::open(&raw)?;
                let mut buf = vec![0u8; expected as usize];
                f.read_exact(&mut buf)?;
                let mut reply = Reply::json(Value::Null)?;
                reply.status = 200;
                reply.media = "application/octet-stream".into();
                reply.body = buf;
                return Ok(Some(reply));
            }
        }
    }

    if method == "GET"
        && let Some(rest) = path.strip_prefix("/api/studio/audio/")
        && let Some((id, fmt)) = rest.split_once('/')
        && valid_id(id)
        && matches!(fmt, "ogg" | "m4a" | "wav" | "mp3" | "flac" | "playback")
    {
        let fmt = if fmt == "playback" { "mp3" } else { fmt };
        let dir = app.root.join(id);
        let cache = dir.join(format!("studio-cache.{fmt}"));
        if !is_cache_fresh(&dir, &cache) {
            if matches!(fmt, "ogg" | "m4a") {
                let wav = ensure_full_wav(app, id)?;
                let tmp = dir.join(format!("studio-cache.{}.{fmt}", new_id()));
                let mut cmd = std::process::Command::new("ffmpeg");
                cmd.args(["-y", "-i"])
                    .arg(&wav)
                    .args(if fmt == "ogg" {
                        ["-c:a", "libvorbis", "-q:a", "6"]
                    } else {
                        ["-c:a", "aac", "-b:a", "192k"]
                    })
                    .arg(&tmp);
                let status = cmd
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .status()
                    .context("ffmpeg is required for ogg/m4a transcoding")?;
                if !status.success() || !tmp.is_file() {
                    let _ = fs::remove_file(&tmp);
                    bail!("ffmpeg transcoding to {fmt} failed");
                }
                fs::rename(&tmp, &cache)?;
            } else {
                let job = app.get_session(id)?;
                if job.samples == 0 {
                    bail!("This version has no audio yet");
                }
                let tmp_name = format!("studio-cache.{}.{fmt}", new_id());
                app.engine().call(
                    "export",
                    json!({"id": id, "samples": job.samples, "format": fmt, "file": tmp_name}),
                )?;
                let tmp = dir.join(&tmp_name);
                if !cache.is_file() {
                    fs::rename(&tmp, &cache)?;
                } else {
                    let _ = fs::remove_file(&tmp);
                }
            }
        }
        let media = match fmt {
            "mp3" => "audio/mpeg",
            "wav" => "audio/wav",
            "flac" => "audio/flac",
            "ogg" => "audio/ogg",
            "m4a" => "audio/mp4",
            _ => "application/octet-stream",
        };
        return Ok(Some(file_with_range(cache, media, headers)?));
    }

    let reply = match (method, path) {
        ("POST", "/api/studio/save-lyrics") => {
            let id = data["id"].as_str().unwrap_or("").trim();
            if !valid_id(id) {
                bail!("Invalid session id");
            }
            let _ = app.get_session(id)?;
            let lrc_path = app.root.join(id).join("lyrics.lrc");
            let lrc = data["lrc"].as_str().unwrap_or("");
            if lrc.trim().is_empty() {
                let _ = fs::remove_file(&lrc_path);
            } else {
                write_atomic(&lrc_path, |f| Ok(f.write_all(lrc.as_bytes())?))?;
            }
            Reply::json(json!({"ok": true}))?
        }
        ("POST", "/api/studio/align-lyrics") => {
            let id = data["id"].as_str().unwrap_or("").trim();
            if !valid_id(id) {
                bail!("Invalid session id");
            }
            let dir = app.root.join(id);
            if !dir.join("audio.f32").is_file() {
                let _ = ensure_full_wav(app, id)?;
            }
            let res = run_studio_python(
                "align_lyrics",
                &json!({
                    "version_dir": dir,
                    "raw_lyrics": data["lyrics"].as_str(),
                }),
            )?;
            Reply::json(res)?
        }
        ("POST", "/api/studio/clone-metadata") => {
            let src_id = data["src_id"].as_str().unwrap_or("").trim();
            let dst_id = data["dst_id"].as_str().unwrap_or("").trim();
            if !valid_id(src_id) || !valid_id(dst_id) {
                bail!("Invalid session id");
            }
            let src_dir = app.root.join(src_id);
            let dst_dir = app.root.join(dst_id);
            let src_job = app.get_session(src_id)?;
            let mut store = app.store.lock().unwrap();
            let mut dst_job = store.get(dst_id)?;
            for file in ["lyrics.lrc", "style-cache.json"] {
                let s = src_dir.join(file);
                let d = dst_dir.join(file);
                if s.is_file() && !d.is_file() {
                    let _ = fs::copy(&s, &d);
                }
            }
            if let Some(cover) = src_job.song["cover_upload"].as_str() {
                let s = src_dir.join(cover);
                let d = dst_dir.join(cover);
                if s.is_file() && dst_job.song["cover_upload"].is_null() {
                    let _ = fs::copy(&s, &d);
                    dst_job.song["cover_upload"] = json!(cover);
                }
            }
            dst_job.options["repaired_from"] = json!(src_id);
            if let Some(src_opts) = src_job.options.as_object() {
                for (k, v) in src_opts {
                    if k != "duration"
                        && (dst_job.options[k].is_null()
                            || dst_job.options[k] == json!("")
                            || dst_job.options[k] == json!([]))
                    {
                        dst_job.options[k] = v.clone();
                    }
                }
            }
            for k in ["workspace", "playlists", "reference_id"] {
                if !src_job.song[k].is_null() && dst_job.song[k].is_null() {
                    dst_job.song[k] = src_job.song[k].clone();
                }
            }
            store.save(&dst_job, vec![])?;
            Reply::json(json!({"ok": true}))?
        }
        ("POST", "/api/studio/stems") => {
            let id = data["id"].as_str().unwrap_or("").trim();
            if !valid_id(id) {
                bail!("Invalid session id");
            }
            let wav = ensure_full_wav(app, id)?;
            let res = run_studio_python(
                "separate_stems",
                &json!({"version_dir": app.root.join(id), "wav_path": wav}),
            )?;
            Reply::json(json!({"id": id, "stems": res["stems"]}))?
        }
        ("POST", "/api/studio/audio/patch") => {
            let dst_id = data["dst_id"].as_str().unwrap_or("").trim();
            let src_id = data["src_id"].as_str().unwrap_or(dst_id).trim();
            let mode = data["mode"].as_str().unwrap_or("vocals").trim();
            if !valid_id(dst_id) || !valid_id(src_id) {
                bail!("Invalid session id");
            }
            if !matches!(mode, "full" | "vocals" | "instrumental") {
                bail!("Unsupported patch mode: {mode}");
            }
            let auto_stems = data["auto_stems"].as_bool().unwrap_or(true);
            let (dst_wav, src_wav, companion_wav) = if mode == "full" {
                let d = resolve_track_wav(app, dst_id, "full", false)?;
                let s = if src_id == dst_id {
                    d.clone()
                } else {
                    resolve_track_wav(app, src_id, "full", false)?
                };
                (d, s, None)
            } else {
                let companion = if mode == "vocals" {
                    "instrumental"
                } else {
                    "vocals"
                };
                let d = resolve_track_wav(app, dst_id, mode, auto_stems)?;
                let c = resolve_track_wav(app, dst_id, companion, auto_stems)?;
                let s = if src_id == dst_id {
                    d.clone()
                } else {
                    resolve_track_wav(app, src_id, mode, auto_stems)?
                };
                (d, s, Some(c))
            };
            let patch_id = format!(
                "p{}",
                SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .map(|d| d.as_millis())
                    .unwrap_or(0)
            );
            let patch_dir = app.root.join(dst_id).join("studio-patches");
            fs::create_dir_all(&patch_dir)?;
            let out_wav = patch_dir.join(format!("{patch_id}.wav"));
            let mut info = run_studio_python(
                "audio_patch",
                &json!({
                    "dst_wav": dst_wav,
                    "src_wav": src_wav,
                    "out_wav": out_wav,
                    "dst_start": data["dst_start"].as_f64().unwrap_or(0.0),
                    "dst_end": data["dst_end"].as_f64().unwrap_or(0.0),
                    "src_start": data["src_start"].as_f64().or_else(|| data["dst_start"].as_f64()).unwrap_or(0.0),
                    "src_end": data.get("src_end").and_then(Value::as_f64),
                    "offset_ms": data["offset_ms"].as_f64().unwrap_or(0.0),
                    "crossfade_ms": data["crossfade_ms"].as_f64().unwrap_or(30.0),
                    "gain_db": data["gain_db"].as_f64().unwrap_or(0.0),
                    "match_loudness": data["match_loudness"].as_bool().unwrap_or(false),
                    "companion_wav": companion_wav,
                }),
            )?;
            if let Ok(entries) = fs::read_dir(&patch_dir) {
                let mut files: Vec<(SystemTime, PathBuf)> = entries
                    .filter_map(Result::ok)
                    .map(|e| e.path())
                    .filter(|p| p.extension().and_then(|s| s.to_str()) == Some("wav"))
                    .filter_map(|p| {
                        fs::metadata(&p)
                            .and_then(|m| m.modified())
                            .ok()
                            .map(|t| (t, p))
                    })
                    .collect();
                files.sort_by_key(|a| std::cmp::Reverse(a.0));
                for (_, stale) in files.into_iter().skip(12) {
                    let _ = fs::remove_file(stale);
                }
            }
            if let Some(obj) = info.as_object_mut() {
                obj.insert("patch_id".into(), json!(patch_id));
                obj.insert("dst_id".into(), json!(dst_id));
                obj.insert("src_id".into(), json!(src_id));
                obj.insert("mode".into(), json!(mode));
                obj.insert(
                    "url".into(),
                    json!(format!("/api/studio/audio/patch/{dst_id}/{patch_id}")),
                );
            }
            Reply::json(info)?
        }
        ("POST", "/api/studio/extract-mxl") => {
            let b64 = data["data_b64"].as_str().context("Missing data_b64")?;
            Reply::json(run_studio_python("extract_mxl", &json!({"data_b64": b64}))?)?
        }
        ("GET", "/api/studio/loras") => {
            let (primary, dirs) = loras_dirs(app);
            let mut items = Vec::new();
            for base in dirs {
                if let Ok(entries) = fs::read_dir(&base) {
                    for entry in entries.filter_map(Result::ok) {
                        let p = entry.path();
                        if p.file_name()
                            .and_then(|n| n.to_str())
                            .is_some_and(|n| n.starts_with('.'))
                        {
                            continue;
                        }
                        if let Some(item) = describe_lora_entry(&p) {
                            items.push(item);
                        }
                    }
                }
            }
            items.sort_by(|a, b| {
                b["mtime"]
                    .as_f64()
                    .unwrap_or(0.0)
                    .partial_cmp(&a["mtime"].as_f64().unwrap_or(0.0))
                    .unwrap_or(std::cmp::Ordering::Equal)
            });
            Reply::json(json!({"dir": primary.to_string_lossy(), "items": items}))?
        }
        ("POST", "/api/studio/loras/import") => {
            let raw_name = headers
                .get("x-filename")
                .and_then(|v| v.to_str().ok())
                .unwrap_or("");
            let decoded = percent_encoding::percent_decode_str(raw_name)
                .decode_utf8_lossy()
                .to_string();
            let base_name = Path::new(&decoded)
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("");
            let safe_name: String = base_name
                .chars()
                .map(|c| {
                    if matches!(c, '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|') {
                        '_'
                    } else {
                        c
                    }
                })
                .collect();
            if safe_name.is_empty() || !safe_name.to_lowercase().ends_with(".safetensors") {
                bail!("Only .safetensors LoRA files are supported");
            }
            if body.len() <= 16 {
                bail!("Invalid safetensors file size");
            }
            let hdr_len = u64::from_le_bytes(body[..8].try_into().unwrap()) as usize;
            if hdr_len == 0 || hdr_len > 10 * 1024 * 1024 || 8 + hdr_len > body.len() {
                bail!("Invalid safetensors header");
            }
            let _: Value = serde_json::from_slice(&body[8..8 + hdr_len])
                .context("Invalid safetensors JSON header")?;
            let (primary, _) = loras_dirs(app);
            fs::create_dir_all(&primary)?;
            let dest = primary.join(&safe_name);
            write_atomic(&dest, |f| Ok(f.write_all(body)?))?;
            let item = describe_lora_entry(&dest);
            Reply::json(json!({"ok": true, "path": dest.to_string_lossy(), "item": item}))?
        }
        ("GET", "/api/studio/llm/config") => Reply::json(run_studio_python(
            "llm",
            &json!({"action": "config", "out_dir": app.root, "body": {}}),
        )?)?,
        ("POST", path_str) if path_str.starts_with("/api/studio/llm/") => {
            let action = path_str.trim_start_matches("/api/studio/llm/");
            let mut body_val = data.clone();
            if action == "analyze-audio" {
                let sid = body_val["id"].as_str().unwrap_or("").trim().to_string();
                if !valid_id(&sid) {
                    bail!("Invalid session id");
                }
                let wav = ensure_full_wav(app, &sid)?;
                body_val["audio_path"] = json!(wav);
                body_val["version_dir"] = json!(app.root.join(&sid));
            }
            Reply::json(run_studio_python(
                "llm",
                &json!({"action": action, "out_dir": app.root, "body": body_val}),
            )?)?
        }
        _ => return Ok(None),
    };

    Ok(Some(reply))
}
