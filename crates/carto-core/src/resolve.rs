use crate::glob::normalize_posix;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::sync::OnceLock;

macro_rules! re {
    ($pat:expr) => {{
        static RE: OnceLock<Regex> = OnceLock::new();
        RE.get_or_init(|| Regex::new($pat).expect("valid static regex"))
    }};
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TsPathEntry {
    pub pattern: String,
    pub targets: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ParsedTsConfig {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub extends_rel: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub base_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub paths: Option<Vec<TsPathEntry>>,
}

/// Strips JSONC `//` and `/* */` comments outside string literals plus trailing commas.
fn strip_jsonc(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let bytes = raw.as_bytes();
    let mut i = 0usize;
    let mut in_str = false;
    while i < bytes.len() {
        let ch = bytes[i];
        let next = bytes.get(i + 1).copied();
        if in_str {
            let c = raw[i..].chars().next().unwrap();
            out.push(c);
            i += c.len_utf8();
            if ch == b'\\' && i < bytes.len() {
                let c2 = raw[i..].chars().next().unwrap();
                out.push(c2);
                i += c2.len_utf8();
            } else if ch == b'"' {
                in_str = false;
            }
            continue;
        }
        if ch == b'"' {
            in_str = true;
            out.push('"');
            i += 1;
            continue;
        }
        if ch == b'/' && next == Some(b'/') {
            i += 2;
            while i < bytes.len() && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }
        if ch == b'/' && next == Some(b'*') {
            i += 2;
            while i + 1 < bytes.len() && !(bytes[i] == b'*' && bytes[i + 1] == b'/') {
                i += 1;
            }
            i = (i + 2).min(bytes.len());
            continue;
        }
        let c = raw[i..].chars().next().unwrap();
        out.push(c);
        i += c.len_utf8();
    }
    re!(r",\s*([}\]])").replace_all(&out, "$1").to_string()
}

pub fn parse_ts_config(raw_text: &str) -> Option<ParsedTsConfig> {
    let cleaned = strip_jsonc(raw_text);
    let Value::Object(parsed) = serde_json::from_str::<Value>(&cleaned).ok()? else {
        return None;
    };
    let co = parsed.get("compilerOptions").and_then(|v| v.as_object());
    let has_paths = co.and_then(|c| c.get("paths")).is_some_and(|v| v.is_object());
    let has_base_url = co
        .and_then(|c| c.get("baseUrl"))
        .and_then(|v| v.as_str())
        .is_some();

    if !has_paths
        && let Some(ext) = parsed.get("extends").and_then(|v| v.as_str())
        && re!(r"^\.{1,2}[/\\]").is_match(ext)
    {
        return Some(ParsedTsConfig {
            extends_rel: Some(if ext.ends_with(".json") {
                ext.to_string()
            } else {
                format!("{ext}.json")
            }),
            base_url: None,
            paths: None,
        });
    }
    if !has_paths && !has_base_url {
        return None;
    }

    let co = co.unwrap();
    let base_raw = co.get("baseUrl").and_then(|v| v.as_str()).unwrap_or(".");
    let base_norm = normalize_posix(base_raw);
    let base_url = base_norm
        .strip_prefix("./")
        .unwrap_or(&base_norm)
        .trim_end_matches('/')
        .to_string();

    let mut paths: Vec<TsPathEntry> = co
        .get("paths")
        .and_then(|v| v.as_object())
        .map(|obj| {
            obj.iter()
                .take(64)
                .map(|(pattern, val)| TsPathEntry {
                    pattern: pattern.clone(),
                    targets: val
                        .as_array()
                        .map(|arr| {
                            arr.iter()
                                .filter_map(|t| t.as_str().map(|s| s.to_string()))
                                .take(8)
                                .collect()
                        })
                        .unwrap_or_default(),
                })
                .collect()
        })
        .unwrap_or_default();

    paths.sort_by(|a, b| {
        let a_wild = a.pattern.contains('*') as u8;
        let b_wild = b.pattern.contains('*') as u8;
        a_wild.cmp(&b_wild).then_with(|| {
            let a_pre = a.pattern.split('*').next().unwrap_or("").len();
            let b_pre = b.pattern.split('*').next().unwrap_or("").len();
            b_pre.cmp(&a_pre)
        })
    });
    if has_base_url {
        paths.push(TsPathEntry {
            pattern: "*".to_string(),
            targets: vec!["*".to_string()],
        });
    }

    Some(ParsedTsConfig {
        extends_rel: None,
        base_url: Some(base_url),
        paths: Some(paths),
    })
}

pub fn stem_name(rel_path: &str) -> String {
    let base = match rel_path.rfind('/') {
        Some(slash) => &rel_path[slash + 1..],
        None => rel_path,
    };
    let step1 = re!(r"(?i)\.(?:test|spec|stories|types|d|min|generated)\.[^.]+$").replace(base, "");
    let step2 = re!(r"\.[^.]+$").replace(&step1, "");
    step2.to_lowercase()
}

pub fn is_companion_file(target_file: &str, candidate_file: &str) -> bool {
    if target_file == candidate_file {
        return false;
    }
    let stem = stem_name(target_file);
    !stem.is_empty() && stem == stem_name(candidate_file)
}

pub fn parse_pnpm_workspace(yaml: &str) -> Vec<String> {
    let text = format!("{yaml}\n");
    let Some(caps) = re!(r"(?m)^packages:\s*\n((?:[ \t]+[^\n]*\n?)*)").captures(&text) else {
        return Vec::new();
    };
    let block = &caps[1];
    re!(r#"(?m)^\s*-\s*["']?([\w@/*-]+)["']?\s*$"#)
        .captures_iter(block)
        .map(|c| c[1].to_string())
        .collect()
}

pub fn resolve_package_export_choices(manifest: &Value, spec: &str, pkg_name: &str) -> Vec<String> {
    if spec.contains("..") {
        return Vec::new();
    }
    let Some(data) = manifest.as_object() else {
        return Vec::new();
    };
    let suffix = spec.strip_prefix(pkg_name).unwrap_or("");
    let key = format!(".{suffix}");
    let exports = data.get("exports");

    let mut entry: Option<&Value> = None;
    let mut star = String::new();
    if let Some(Value::Object(map)) = exports {
        if let Some(v) = map.get(&key) {
            entry = Some(v);
        } else {
            for (pattern, val) in map {
                if let Some(prefix) = pattern.strip_suffix("/*")
                    && key.starts_with(&format!("{prefix}/"))
                {
                    star = key[prefix.len() + 1..].to_string();
                    entry = Some(val);
                    break;
                }
            }
        }
        if entry.is_none() && key == "." && !map.keys().any(|k| k.starts_with('.')) {
            entry = exports;
        }
    } else if let Some(exp) = exports
        && key == "."
    {
        entry = Some(exp);
    }

    let mut raw_choices: Vec<&Value> = Vec::new();
    if let Some(Value::Object(obj)) = entry {
        for (k, v) in obj {
            if matches!(k.as_str(), "source" | "import" | "default" | "require" | "types") {
                raw_choices.push(v);
            }
        }
    } else if let Some(e) = entry {
        raw_choices.push(e);
    }

    let mut out: Vec<String> = Vec::new();
    for val in raw_choices {
        if let Some(s) = val.as_str()
            && !s.contains("..")
        {
            out.push(format!("./{}", s.replacen('*', &star, 1)));
        }
    }
    if exports.is_none() {
        if key == "." {
            for field in ["source", "module", "main"] {
                if let Some(s) = data.get(field).and_then(|v| v.as_str())
                    && !s.contains("..")
                {
                    out.push(format!("./{s}"));
                }
            }
            out.push("././src/index".to_string());
            out.push("././index".to_string());
        } else {
            out.push(format!("./{key}"));
        }
    }
    out
}

pub fn parse_luau_rc(raw_text: &str) -> Vec<(String, String)> {
    let cleaned = strip_jsonc(raw_text);
    let Ok(Value::Object(parsed)) = serde_json::from_str::<Value>(&cleaned) else {
        return Vec::new();
    };
    let Some(Value::Object(aliases)) = parsed.get("aliases") else {
        return Vec::new();
    };
    aliases
        .iter()
        .take(64)
        .filter_map(|(k, v)| {
            let target = v.as_str()?.trim();
            if k.is_empty() || target.is_empty() {
                return None;
            }
            Some((k.to_string(), normalize_posix(target)))
        })
        .collect()
}

pub fn parse_rojo_project(raw_text: &str) -> Vec<(String, String)> {
    let cleaned = strip_jsonc(raw_text);
    let Ok(Value::Object(parsed)) = serde_json::from_str::<Value>(&cleaned) else {
        return Vec::new();
    };
    let Some(tree) = parsed.get("tree") else {
        return Vec::new();
    };
    let mut out: Vec<(String, String)> = Vec::new();
    let mut stack: Vec<(String, &Value, usize)> = vec![(String::new(), tree, 0)];
    while let Some((prefix, val, depth)) = stack.pop() {
        if depth > 16 || out.len() >= 128 {
            continue;
        }
        let Some(obj) = val.as_object() else {
            continue;
        };
        if let Some(path) = obj.get("$path").and_then(|v| v.as_str()) {
            let clean = normalize_posix(path.trim());
            let clean = clean
                .strip_prefix("./")
                .unwrap_or(&clean)
                .trim_end_matches('/')
                .to_string();
            if !prefix.is_empty() && !clean.is_empty() && !clean.contains("..") {
                out.push((prefix.clone(), clean));
            }
        }
        for (k, v) in obj {
            if k.starts_with('$') || !v.is_object() {
                continue;
            }
            let next_prefix = if prefix.is_empty() {
                k.clone()
            } else {
                format!("{prefix}.{k}")
            };
            stack.push((next_prefix, v, depth + 1));
        }
    }
    // Sort longest service prefix first so nested Rojo mounts win over parent mounts.
    out.sort_by(|a, b| b.0.len().cmp(&a.0.len()).then_with(|| a.0.cmp(&b.0)));
    out
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ParsedCargoToml {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub package_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lib_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lib_path: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub bin_paths: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub workspace_members: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub workspace_exclude: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub path_deps: Vec<(String, String)>,
}

fn strip_toml_comment(line: &str) -> &str {
    let bytes = line.as_bytes();
    let mut in_dq = false;
    let mut in_sq = false;
    let mut i = 0;
    while i < bytes.len() {
        let b = bytes[i];
        if in_dq {
            if b == b'\\' {
                i += 2;
                continue;
            }
            if b == b'"' {
                in_dq = false;
            }
        } else if in_sq {
            if b == b'\'' {
                in_sq = false;
            }
        } else {
            match b {
                b'"' => in_dq = true,
                b'\'' => in_sq = true,
                b'#' => return &line[..i],
                _ => {}
            }
        }
        i += 1;
    }
    line
}

fn parse_toml_string(val: &str) -> Option<String> {
    let t = val.trim();
    if t.len() >= 2 && ((t.starts_with('"') && t.ends_with('"')) || (t.starts_with('\'') && t.ends_with('\''))) {
        Some(t[1..t.len() - 1].to_string())
    } else {
        None
    }
}

fn extract_toml_string_array(raw: &str) -> Vec<String> {
    re!(r#"["']([^"']{1,200})["']"#)
        .captures_iter(raw)
        .map(|c| c[1].to_string())
        .take(128)
        .collect()
}

fn normalize_crate_ident(name: &str) -> String {
    name.trim().replace('-', "_")
}

pub fn parse_cargo_toml(raw_text: &str) -> Option<ParsedCargoToml> {
    let mut out = ParsedCargoToml {
        package_name: None,
        lib_name: None,
        lib_path: None,
        bin_paths: Vec::new(),
        workspace_members: Vec::new(),
        workspace_exclude: Vec::new(),
        path_deps: Vec::new(),
    };
    let mut section = String::new();
    let mut pending_array_key: Option<String> = None;
    let mut pending_array_buf = String::new();
    let mut pending_dep_table: Option<(String, Option<String>, Option<String>)> = None;

    let flush_dep_table = |pending: &mut Option<(String, Option<String>, Option<String>)>,
                           deps: &mut Vec<(String, String)>| {
        if let Some((key_name, _pkg, Some(path))) = pending.take() {
            let ident = normalize_crate_ident(&key_name);
            let norm = normalize_posix(&path);
            if !ident.is_empty() && !norm.is_empty() && deps.len() < 128 {
                deps.push((ident, norm));
            }
        }
    };

    for raw_line in raw_text.lines().take(4096) {
        let cleaned = strip_toml_comment(raw_line).trim();
        if cleaned.is_empty() {
            continue;
        }
        if let Some(ref key) = pending_array_key {
            pending_array_buf.push(' ');
            pending_array_buf.push_str(cleaned);
            if cleaned.contains(']') || pending_array_buf.len() > 8192 {
                let items = extract_toml_string_array(&pending_array_buf);
                if key == "members" {
                    out.workspace_members.extend(items);
                } else if key == "exclude" {
                    out.workspace_exclude.extend(items);
                }
                pending_array_key = None;
                pending_array_buf.clear();
            }
            continue;
        }
        if cleaned.starts_with('[') && cleaned.ends_with(']') {
            flush_dep_table(&mut pending_dep_table, &mut out.path_deps);
            let inner = cleaned
                .trim_start_matches('[')
                .trim_end_matches(']')
                .trim();
            section = inner.to_string();
            // Handle `[dependencies.foo]` / `[dev-dependencies.foo]` / `[build-dependencies.foo]`
            for pfx in [
                "dependencies.",
                "dev-dependencies.",
                "build-dependencies.",
                "workspace.dependencies.",
            ] {
                if let Some(dep_name) = section.strip_prefix(pfx)
                    && !dep_name.is_empty()
                    && !dep_name.contains('.')
                {
                    pending_dep_table = Some((
                        dep_name.trim_matches('"').trim_matches('\'').to_string(),
                        None,
                        None,
                    ));
                    break;
                }
            }
            continue;
        }
        let Some((lhs, rhs)) = cleaned.split_once('=') else {
            continue;
        };
        let key = lhs.trim().trim_matches('"').trim_matches('\'');
        let val = rhs.trim();

        if let Some((_, ref mut pkg, ref mut path)) = pending_dep_table {
            if key == "path" {
                *path = parse_toml_string(val);
            } else if key == "package" {
                *pkg = parse_toml_string(val);
            }
            continue;
        }

        match section.as_str() {
            "package" => {
                if key == "name" {
                    out.package_name = parse_toml_string(val);
                }
            }
            "lib" => {
                if key == "name" {
                    out.lib_name = parse_toml_string(val);
                } else if key == "path"
                    && let Some(p) = parse_toml_string(val)
                {
                    out.lib_path = Some(normalize_posix(&p));
                }
            }
            "bin" => {
                if key == "path"
                    && let Some(p) = parse_toml_string(val)
                    && out.bin_paths.len() < 32
                {
                    out.bin_paths.push(normalize_posix(&p));
                }
            }
            "workspace" => {
                if matches!(key, "members" | "exclude") {
                    if val.contains('[') && val.contains(']') {
                        let items = extract_toml_string_array(val);
                        if key == "members" {
                            out.workspace_members.extend(items);
                        } else {
                            out.workspace_exclude.extend(items);
                        }
                    } else if val.contains('[') {
                        pending_array_key = Some(key.to_string());
                        pending_array_buf = val.to_string();
                    }
                }
            }
            s if matches!(
                s,
                "dependencies"
                    | "dev-dependencies"
                    | "build-dependencies"
                    | "workspace.dependencies"
            ) || s.ends_with(".dependencies")
                || s.ends_with(".dev-dependencies")
                || s.ends_with(".build-dependencies") =>
            {
                if val.starts_with('{')
                    && let Some(caps) = re!(r#"\bpath\s*=\s*["']([^"']{1,200})["']"#).captures(val)
                {
                    let ident = normalize_crate_ident(key);
                    let norm = normalize_posix(&caps[1]);
                    if !ident.is_empty() && !norm.is_empty() && out.path_deps.len() < 128 {
                        out.path_deps.push((ident, norm));
                    }
                }
            }
            _ => {}
        }
    }
    flush_dep_table(&mut pending_dep_table, &mut out.path_deps);
    if out.package_name.is_none()
        && out.lib_name.is_none()
        && out.lib_path.is_none()
        && out.bin_paths.is_empty()
        && out.workspace_members.is_empty()
        && out.path_deps.is_empty()
    {
        return None;
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_cargo_toml_workspace_and_path_deps() {
        let parsed = parse_cargo_toml(
            r#"
            [workspace]
            members = [
              "crates/*",
              "tools/cli", # comment
            ]
            exclude = ["target"]

            [package]
            name = "my-app"
            version = "0.1.0"

            [lib]
            name = "my_custom_lib"
            path = "src/custom_lib.rs"

            [dependencies]
            carto-core = { path = "../carto-core" }
            serde = "1"

            [dev-dependencies.test-util]
            path = "../test-util"
            "#,
        )
        .unwrap();
        assert_eq!(parsed.package_name.as_deref(), Some("my-app"));
        assert_eq!(parsed.lib_name.as_deref(), Some("my_custom_lib"));
        assert_eq!(parsed.lib_path.as_deref(), Some("src/custom_lib.rs"));
        assert_eq!(parsed.workspace_members, vec!["crates/*", "tools/cli"]);
        assert_eq!(parsed.workspace_exclude, vec!["target"]);
        assert!(parsed
            .path_deps
            .contains(&("carto_core".into(), "../carto-core".into())));
        assert!(parsed
            .path_deps
            .contains(&("test_util".into(), "../test-util".into())));
    }

    #[test]
    fn parses_tsconfig_jsonc_and_companions() {
        let cfg = parse_ts_config(
            r#"{
              // comment
              "compilerOptions": {
                "baseUrl": "./src",
                "paths": { "@/*": ["*"], },
              }
            }"#,
        )
        .unwrap();
        assert_eq!(cfg.base_url.as_deref(), Some("src"));
        assert_eq!(cfg.paths.unwrap().len(), 2);
        assert!(is_companion_file("src/auth.ts", "test/auth.test.ts"));
        assert!(!is_companion_file("src/auth.ts", "src/auth.ts"));
    }

    #[test]
    fn parses_luau_rc_and_rojo_project() {
        let aliases = parse_luau_rc(
            r#"{
              // Luau aliases
              "aliases": {
                "shared": "src/shared",
                "pkg": "./Packages",
              }
            }"#,
        );
        assert_eq!(aliases.len(), 2);
        assert!(aliases.contains(&("shared".into(), "src/shared".into())));

        let mounts = parse_rojo_project(
            r#"{
              "name": "MyGame",
              "tree": {
                "$className": "DataModel",
                "ReplicatedStorage": {
                  "$path": "src/rep",
                  "Shared": { "$path": "src/shared" }
                },
                "ServerScriptService": {
                  "Server": { "$path": "src/server" }
                }
              }
            }"#,
        );
        assert_eq!(mounts[0], ("ServerScriptService.Server".into(), "src/server".into()));
        assert_eq!(mounts[1], ("ReplicatedStorage.Shared".into(), "src/shared".into()));
        assert_eq!(mounts[2], ("ReplicatedStorage".into(), "src/rep".into()));
    }
}
