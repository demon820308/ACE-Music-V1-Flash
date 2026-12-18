//! Desktop operations ported from ACE Music Studio: network probing, cache cleanup, and sanitized diagnostics.

use serde::Serialize;
use serde_json::{Value, json};
use std::{
    fs,
    path::{Path, PathBuf},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

#[derive(Serialize)]
pub struct NetworkTarget {
    pub name: &'static str,
    pub url: &'static str,
    pub ok: bool,
    pub status: Option<u16>,
    pub latency_ms: u64,
    pub error: Option<String>,
}

#[derive(Serialize)]
pub struct NetworkProbeReport {
    pub targets: Vec<NetworkTarget>,
    pub recommended_source: &'static str,
    pub recommended_hf_endpoint: Option<&'static str>,
}

#[derive(Serialize)]
pub struct CacheCleanReport {
    pub freed_bytes: u64,
    pub removed_paths: Vec<String>,
}

fn probe_one(name: &'static str, url: &'static str) -> NetworkTarget {
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .timeout_global(Some(Duration::from_secs(6)))
        .http_status_as_error(false)
        .build()
        .into();
    let start = Instant::now();
    match agent.head(url).call() {
        Ok(resp) => {
            let status = resp.status().as_u16();
            NetworkTarget {
                name,
                url,
                ok: status < 500,
                status: Some(status),
                latency_ms: start.elapsed().as_millis() as u64,
                error: None,
            }
        }
        Err(err) => NetworkTarget {
            name,
            url,
            ok: false,
            status: None,
            latency_ms: start.elapsed().as_millis() as u64,
            error: Some(err.to_string()),
        },
    }
}

pub fn probe_network() -> NetworkProbeReport {
    let targets = vec![
        probe_one("GitHub Releases", "https://github.com"),
        probe_one("HuggingFace", "https://huggingface.co"),
        probe_one("HF Mirror", "https://hf-mirror.com"),
        probe_one("ModelScope", "https://modelscope.cn"),
    ];
    let hf_ok = targets.iter().find(|t| t.name == "HuggingFace").is_some_and(|t| t.ok);
    let mirror_ok = targets.iter().find(|t| t.name == "HF Mirror").is_some_and(|t| t.ok);
    let ms_ok = targets.iter().find(|t| t.name == "ModelScope").is_some_and(|t| t.ok);

    let (recommended_source, recommended_hf_endpoint) = if hf_ok {
        ("huggingface", None)
    } else if ms_ok {
        ("modelscope", if mirror_ok { Some("https://hf-mirror.com") } else { None })
    } else if mirror_ok {
        ("huggingface", Some("https://hf-mirror.com"))
    } else {
        ("huggingface", None)
    };

    NetworkProbeReport {
        targets,
        recommended_source,
        recommended_hf_endpoint,
    }
}

fn dir_size(path: &Path) -> u64 {
    let Ok(entries) = fs::read_dir(path) else {
        return fs::metadata(path).map(|m| m.len()).unwrap_or(0);
    };
    let mut total = 0u64;
    for entry in entries.filter_map(Result::ok) {
        let p = entry.path();
        if p.is_dir() {
            total = total.saturating_add(dir_size(&p));
        } else if let Ok(m) = fs::metadata(&p) {
            total = total.saturating_add(m.len());
        }
    }
    total
}

fn cache_candidates() -> Vec<PathBuf> {
    let mut out = Vec::new();
    if let Ok(local) = std::env::var("LOCALAPPDATA") {
        out.push(PathBuf::from(&local).join("uv").join("cache"));
        out.push(PathBuf::from(&local).join("acemusic").join("tmp"));
    }
    if let Ok(home) = std::env::var("HOME").or_else(|_| std::env::var("USERPROFILE")) {
        let h = PathBuf::from(home);
        out.push(h.join(".cache").join("uv"));
        out.push(h.join(".acemusic").join("tmp"));
    }
    out
}

pub fn clean_cache() -> CacheCleanReport {
    let mut freed_bytes = 0u64;
    let mut removed_paths = Vec::new();
    for path in cache_candidates() {
        if path.exists() {
            let sz = dir_size(&path);
            if fs::remove_dir_all(&path).is_ok() {
                freed_bytes = freed_bytes.saturating_add(sz);
                removed_paths.push(path.to_string_lossy().into_owned());
            }
        }
    }
    CacheCleanReport {
        freed_bytes,
        removed_paths,
    }
}

pub fn sanitize_proxy_url(raw: &str) -> String {
    match url::Url::parse(raw.trim()) {
        Ok(mut parsed) => {
            if !parsed.username().is_empty() || parsed.password().is_some() {
                let _ = parsed.set_username("***");
                let _ = parsed.set_password(Some("***"));
            }
            parsed.to_string()
        }
        Err(_) => raw.to_string(),
    }
}

pub fn export_diagnostics(dest: &Path) -> anyhow::Result<Value> {
    let mut env_summary = serde_json::Map::new();
    for key in [
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "ACEMUSIC_MODEL_SOURCE",
        "HF_ENDPOINT",
        "UV_INDEX_URL",
    ] {
        if let Ok(val) = std::env::var(key) {
            let safe = if key.contains("PROXY") {
                sanitize_proxy_url(&val)
            } else {
                val
            };
            env_summary.insert(key.into(), json!(safe));
        }
    }
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let report = json!({
        "generated_at": ts,
        "version": env!("CARGO_PKG_VERSION"),
        "os": std::env::consts::OS,
        "arch": std::env::consts::ARCH,
        "env": env_summary,
    });
    fs::write(dest, serde_json::to_vec_pretty(&report)?)?;
    Ok(json!({"path": dest.to_string_lossy(), "ok": true}))
}

#[cfg(test)]
mod tests {
    use super::sanitize_proxy_url;

    #[test]
    fn redacts_proxy_credentials() {
        assert_eq!(
            sanitize_proxy_url("http://alice:s3cr3t@127.0.0.1:7890"),
            "http://***:***@127.0.0.1:7890/"
        );
        assert_eq!(
            sanitize_proxy_url("http://127.0.0.1:7890"),
            "http://127.0.0.1:7890/"
        );
    }
}
