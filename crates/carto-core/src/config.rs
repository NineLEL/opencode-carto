use serde::Serialize;
use serde_json::Value;

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CacheConfig {
    pub enabled: bool,
    pub max_entries: i64,
    pub persistent: bool,
    pub max_age_ms: i64,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CartoConfig {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub preset: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub preferred_dirs: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exclude: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub entry_points: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub languages: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cache: Option<CacheConfig>,
}

fn sanitize_strings(val: Option<&Value>, max_len: usize) -> Vec<String> {
    let Some(Value::Array(arr)) = val else {
        return Vec::new();
    };
    arr.iter()
        .filter_map(|x| x.as_str())
        .filter(|s| !s.trim().is_empty() && s.encode_utf16().count() <= max_len)
        .take(16)
        .map(|s| s.to_string())
        .collect()
}

pub fn parse_carto_config(raw_json: &str) -> CartoConfig {
    let Ok(Value::Object(parsed)) = serde_json::from_str::<Value>(raw_json) else {
        return CartoConfig::default();
    };
    let preset = parsed
        .get("preset")
        .and_then(|v| v.as_str())
        .filter(|p| matches!(*p, "tiny" | "quick" | "normal" | "deep" | "full" | "auto"))
        .map(|s| s.to_string());

    let cache_raw = parsed.get("cache").and_then(|v| v.as_object());
    let max_entries = cache_raw
        .and_then(|c| c.get("maxEntries"))
        .and_then(|v| v.as_i64())
        .map(|n| n.clamp(1, 512))
        .unwrap_or(256);
    let max_age_ms = cache_raw
        .and_then(|c| c.get("maxAgeMs"))
        .and_then(|v| v.as_i64())
        .map(|n| n.clamp(1000, 604_800_000))
        .unwrap_or(86_400_000);

    CartoConfig {
        preset,
        preferred_dirs: Some(sanitize_strings(parsed.get("preferredDirs"), 64)),
        exclude: Some(sanitize_strings(parsed.get("exclude"), 120)),
        entry_points: Some(sanitize_strings(parsed.get("entryPoints"), 64)),
        languages: Some(sanitize_strings(parsed.get("languages"), 12)),
        cache: Some(CacheConfig {
            enabled: cache_raw
                .and_then(|c| c.get("enabled"))
                .and_then(|v| v.as_bool())
                .unwrap_or(true),
            max_entries,
            persistent: cache_raw
                .and_then(|c| c.get("persistent"))
                .and_then(|v| v.as_bool())
                .unwrap_or(false),
            max_age_ms,
        }),
    }
}
