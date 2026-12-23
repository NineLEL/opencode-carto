use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::HashMap;

pub const PERSISTENT_CACHE_VERSION: i64 = 2;

pub fn sha256_hex(input: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(input.as_bytes());
    let digest = hasher.finalize();
    let mut out = String::with_capacity(64);
    for b in digest {
        use std::fmt::Write;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

pub fn hash_content(content: &str) -> String {
    sha256_hex(content)[..12].to_string()
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StampFileInput {
    pub rel_path: String,
    pub mtime_ms: f64,
    pub size: f64,
    pub hash: String,
}

fn format_js_number(n: f64) -> String {
    if n.fract() == 0.0 && n.abs() < 9_007_199_254_740_992.0 {
        format!("{}", n as i64)
    } else {
        format!("{n}")
    }
}

pub fn compute_stamp_id(
    base: &str,
    scope: Option<&str>,
    complete: bool,
    mut files: Vec<StampFileInput>,
) -> String {
    files.sort_by(|a, b| a.rel_path.cmp(&b.rel_path));
    let mut hasher = Sha256::new();
    let header = format!(
        "{base}\0{}\0{}\0",
        scope.unwrap_or(""),
        if complete { "true" } else { "false" }
    );
    hasher.update(header.as_bytes());
    for f in &files {
        let row = format!(
            "{}\0{}\0{}\0{}\n",
            f.rel_path,
            format_js_number(f.mtime_ms),
            format_js_number(f.size),
            f.hash
        );
        hasher.update(row.as_bytes());
    }
    let digest = hasher.finalize();
    format!(
        "s_{:02x}{:02x}{:02x}{:02x}",
        digest[0], digest[1], digest[2], digest[3]
    )
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PersistedDecl {
    pub line: i64,
    pub kind: String,
    pub name: String,
    pub exported: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PersistedImport {
    pub specifier: String,
    pub line: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reexport: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub aliases: Option<Vec<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PersistedFileEntry {
    pub mtime_ms: f64,
    pub size: i64,
    pub hash: String,
    pub truncated: bool,
    pub binary: bool,
    pub updated_at: f64,
    pub decls: Vec<PersistedDecl>,
    pub imports: Vec<PersistedImport>,
}

fn is_valid_decl(v: &Value) -> Option<PersistedDecl> {
    let obj = v.as_object()?;
    let line = obj.get("line")?.as_i64()?;
    if line <= 0 {
        return None;
    }
    let kind = obj.get("kind")?.as_str()?;
    if kind.encode_utf16().count() > 24 {
        return None;
    }
    let name = obj.get("name")?.as_str()?;
    if name.encode_utf16().count() > 128 {
        return None;
    }
    let exported = obj.get("exported")?.as_bool()?;
    Some(PersistedDecl {
        line,
        kind: kind.to_string(),
        name: name.to_string(),
        exported,
    })
}

fn is_valid_import(v: &Value) -> Option<PersistedImport> {
    let obj = v.as_object()?;
    let specifier = obj.get("specifier")?.as_str()?;
    if specifier.encode_utf16().count() > 160 {
        return None;
    }
    let line = obj.get("line")?.as_i64()?;
    if line <= 0 {
        return None;
    }
    let reexport = match obj.get("reexport") {
        None | Some(Value::Null) => None,
        Some(Value::Bool(b)) => Some(*b),
        Some(_) => return None,
    };
    let aliases = match obj.get("aliases") {
        None | Some(Value::Null) => None,
        Some(Value::Array(arr)) => {
            let mut out = Vec::with_capacity(arr.len());
            for item in arr {
                let s = item.as_str()?;
                if s.encode_utf16().count() > 128 {
                    return None;
                }
                out.push(s.to_string());
            }
            Some(out)
        }
        Some(_) => return None,
    };
    Some(PersistedImport {
        specifier: specifier.to_string(),
        line,
        reexport,
        aliases,
    })
}

fn is_valid_entry(v: &Value) -> Option<PersistedFileEntry> {
    let obj = v.as_object()?;
    let mtime_ms = obj.get("mtimeMs")?.as_f64()?;
    if !mtime_ms.is_finite() {
        return None;
    }
    let size = obj.get("size")?.as_i64()?;
    if size < 0 {
        return None;
    }
    let hash = obj.get("hash")?.as_str()?;
    if hash.encode_utf16().count() > 32 {
        return None;
    }
    let truncated = obj.get("truncated")?.as_bool()?;
    let binary = obj.get("binary")?.as_bool()?;
    let updated_at = obj.get("updatedAt")?.as_f64()?;
    if !updated_at.is_finite() {
        return None;
    }
    let decls_arr = obj.get("decls")?.as_array()?;
    let mut decls = Vec::with_capacity(decls_arr.len());
    for d in decls_arr {
        decls.push(is_valid_decl(d)?);
    }
    let imports_arr = obj.get("imports")?.as_array()?;
    let mut imports = Vec::with_capacity(imports_arr.len());
    for imp in imports_arr {
        imports.push(is_valid_import(imp)?);
    }
    Some(PersistedFileEntry {
        mtime_ms,
        size,
        hash: hash.to_string(),
        truncated,
        binary,
        updated_at,
        decls,
        imports,
    })
}

pub fn parse_persistent_cache(
    raw_json: &str,
    max_age_ms: f64,
    max_entries: usize,
    now: f64,
) -> Vec<(String, PersistedFileEntry)> {
    let Ok(Value::Object(root)) = serde_json::from_str::<Value>(raw_json) else {
        return Vec::new();
    };
    if root.get("version").and_then(|v| v.as_i64()) != Some(PERSISTENT_CACHE_VERSION) {
        return Vec::new();
    }
    let Some(Value::Object(raw_entries)) = root.get("entries") else {
        return Vec::new();
    };
    let mut valid: Vec<(String, PersistedFileEntry)> = Vec::new();
    for (rel_path, value) in raw_entries {
        if rel_path.is_empty()
            || rel_path.contains("..")
            || rel_path.starts_with('/')
            || rel_path.contains('\\')
        {
            continue;
        }
        if let Some(entry) = is_valid_entry(value)
            && now - entry.updated_at <= max_age_ms
            && entry.updated_at <= now + 60_000.0
        {
            valid.push((rel_path.clone(), entry));
        }
    }
    valid.sort_by(|a, b| {
        b.1.updated_at
            .partial_cmp(&a.1.updated_at)
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    valid.truncate(max_entries);
    valid
}

pub fn serialize_persistent_cache(
    entries: Vec<(String, PersistedFileEntry)>,
    max_age_ms: f64,
    max_entries: usize,
    now: f64,
    max_bytes: usize,
) -> Option<String> {
    let mut valid: Vec<(String, PersistedFileEntry)> = entries
        .into_iter()
        .filter(|(rel_path, e)| {
            !rel_path.is_empty()
                && !rel_path.contains("..")
                && !rel_path.starts_with('/')
                && !rel_path.contains('\\')
                && now - e.updated_at <= max_age_ms
                && e.updated_at <= now + 60_000.0
        })
        .collect();
    valid.sort_by(|a, b| {
        b.1.updated_at
            .partial_cmp(&a.1.updated_at)
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    valid.truncate(max_entries);

    let mut map: HashMap<String, PersistedFileEntry> = HashMap::with_capacity(valid.len());
    for (rel_path, mut entry) in valid {
        entry.imports.truncate(64);
        map.insert(rel_path, entry);
    }

    let payload = serde_json::json!({
        "version": PERSISTENT_CACHE_VERSION,
        "updatedAt": now,
        "entries": map,
    })
    .to_string();
    if payload.len() > max_bytes {
        None
    } else {
        Some(payload)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hashes_and_stamps_deterministically() {
        assert_eq!(hash_content("hello").len(), 12);
        let id = compute_stamp_id(
            "/repo",
            Some("src"),
            true,
            vec![StampFileInput {
                rel_path: "src/a.ts".into(),
                mtime_ms: 1000.0,
                size: 42.0,
                hash: hash_content("export const a = 1"),
            }],
        );
        assert!(id.starts_with("s_"));
        assert_eq!(id.len(), 10);
    }
}
