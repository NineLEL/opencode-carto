use crate::glob::normalize_posix;
use regex::Regex;
use serde::Deserialize;
use std::collections::{HashMap, HashSet};
use std::sync::OnceLock;

macro_rules! re {
    ($pat:expr) => {{
        static RE: OnceLock<Regex> = OnceLock::new();
        RE.get_or_init(|| Regex::new($pat).expect("valid static regex"))
    }};
}

pub fn is_safe_name(name: &str) -> bool {
    let blocked = re!(r"(?i)^(node_modules|__pycache__)$");
    if blocked.is_match(name) {
        return false;
    }
    if name.chars().count() > 240 {
        return false;
    }
    re!(r"^(?:\.(?:github|opencode|config)|[\p{L}\p{N}\p{So}_$@()\[\]+-][\p{L}\p{N}\p{So}\p{M}_$.@()\[\]+ -]*)$")
        .is_match(name)
}

/// Returns true if a directory should be skipped by default during traversal when not
/// explicitly targeted by `explicit_scope`.
pub fn is_default_ignored_dir(rel_path: &str, explicit_scope: Option<&str>) -> bool {
    let norm = normalize_posix(rel_path);
    let trimmed = norm.trim_end_matches('/');
    if trimmed.is_empty() {
        return false;
    }
    if let Some(scope) = explicit_scope {
        let s = normalize_posix(scope);
        let s = s.trim_end_matches('/');
        if !s.is_empty()
            && (trimmed == s
                || trimmed.starts_with(&format!("{s}/"))
                || s.starts_with(&format!("{trimmed}/")))
        {
            return false;
        }
    }
    let name = trimmed.rsplit('/').next().unwrap_or(trimmed);
    if re!(r"(?i)^(node_modules|__pycache__|dist|coverage)$").is_match(name) {
        return true;
    }
    // Skip build/out/target/vendor/generated at repository root by default, while allowing
    // nested source folders such as `src/build/` or `src/target/`.
    !trimmed.contains('/') && re!(r"(?i)^(build|out|target|vendor|generated)$").is_match(name)
}

pub fn validate_scope(raw: Option<&str>) -> Option<Vec<String>> {
    let raw = raw.unwrap_or("");
    if raw.encode_utf16().count() > 512 {
        return None;
    }
    if !raw.is_empty()
        && (re!(r"^[a-zA-Z]:").is_match(raw) || raw.starts_with('/') || raw.starts_with('\\'))
    {
        return None;
    }
    let normalized = if raw.is_empty() {
        String::new()
    } else {
        normalize_posix(raw).trim_end_matches('/').to_string()
    };
    let parts: Vec<String> = if normalized.is_empty() {
        Vec::new()
    } else {
        normalized.split('/').map(|s| s.to_string()).collect()
    };
    if parts.len() > 32 || !parts.iter().all(|p| is_safe_name(p)) {
        return None;
    }
    Some(parts)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FormatHitInput {
    pub file: String,
    pub text: String,
    pub conf: Option<String>,
    pub line: Option<u32>,
    pub col: Option<u32>,
    pub symbol: Option<String>,
    pub dir: Option<bool>,
    pub target: Option<String>,
    pub hop: Option<u32>,
}

pub fn format_hit(hit: &FormatHitInput, format: Option<&str>) -> String {
    if format != Some("pointer") {
        return hit.text.clone();
    }
    let conf = hit.conf.as_deref().unwrap_or_else(|| {
        if hit.text.starts_with('D') {
            "D"
        } else if hit.text.starts_with('R') {
            "R"
        } else {
            "H"
        }
    });
    if hit.dir == Some(true) {
        return format!("{conf} {}/", hit.file);
    }
    let line = hit.line.unwrap_or(1);
    let col = match hit.col {
        Some(c) if c > 0 => format!(":{c}"),
        _ => String::new(),
    };
    let sym = match hit.symbol.as_deref() {
        Some(s) if !s.is_empty() => format!(" {s}"),
        _ => String::new(),
    };
    let edge = match (hit.hop, hit.target.as_deref()) {
        (Some(h), Some(t)) if h > 0 && !t.is_empty() => format!(" ->{t} #{h}"),
        _ => String::new(),
    };
    format!("{conf} {}:{line}{col}{sym}{edge}", hit.file)
}

fn is_comment_or_blank(line: &str) -> bool {
    let trimmed = line.trim();
    trimmed.is_empty()
        || trimmed.starts_with("//")
        || trimmed.starts_with("/*")
        || trimmed.starts_with('*')
        || trimmed.starts_with("*/")
        || trimmed.starts_with('#')
        || trimmed.starts_with("--")
}

pub fn clean_snippet_line(raw: &str) -> String {
    let filtered: String = raw
        .chars()
        .filter(|&c| {
            let code = c as u32;
            !(code <= 0x08 || (0x0b..=0x1f).contains(&code) || code == 0x7f)
        })
        .collect();
    filtered.trim_end().to_string()
}

pub fn build_peek_lines(
    raw_lines: &[String],
    anchor_line: u32,
    count: u32,
    base_line: u32,
) -> Vec<String> {
    if count == 0 || raw_lines.is_empty() {
        return Vec::new();
    }
    let count = count as usize;
    let idx = (anchor_line.saturating_sub(1) as usize).min(raw_lines.len() - 1);
    let mut chosen: HashSet<usize> = HashSet::new();
    chosen.insert(idx);
    let mut offset = 1usize;
    while chosen.len() < count && offset <= count {
        if let Some(before) = idx.checked_sub(offset)
            && !is_comment_or_blank(&raw_lines[before])
        {
            chosen.insert(before);
            if chosen.len() >= count {
                break;
            }
        }
        let after = idx + offset;
        if after < raw_lines.len() && !is_comment_or_blank(&raw_lines[after]) {
            chosen.insert(after);
        }
        offset += 1;
    }
    let mut sorted: Vec<usize> = chosen.into_iter().collect();
    sorted.sort_unstable();
    sorted
        .into_iter()
        .map(|i| {
            let line = raw_lines.get(i).map(|s| s.as_str()).unwrap_or("");
            format!("  {}| {}", base_line as usize + i + 1, clean_snippet_line(line))
        })
        .collect()
}

pub fn diversify_indices(files: &[String], single: bool, limit: usize) -> Vec<u32> {
    if single {
        return (0..files.len() as u32).collect();
    }
    let mut file_counts: HashMap<&str, usize> = HashMap::new();
    let mut dir_counts: HashMap<&str, usize> = HashMap::new();
    let dir_cap = 4usize.max(limit.div_ceil(2));
    let mut first: Vec<u32> = Vec::with_capacity(files.len());
    let mut later: Vec<u32> = Vec::new();
    for (idx, file) in files.iter().enumerate() {
        let dir = match file.find('/') {
            Some(slash) => &file[..slash],
            None => "",
        };
        let f = file_counts.get(file.as_str()).copied().unwrap_or(0);
        let d = dir_counts.get(dir).copied().unwrap_or(0);
        if f >= 3 || d >= dir_cap {
            later.push(idx as u32);
            continue;
        }
        file_counts.insert(file.as_str(), f + 1);
        dir_counts.insert(dir, d + 1);
        first.push(idx as u32);
    }
    first.extend(later);
    first
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_unicode_scope_and_blocks_traversal() {
        assert_eq!(validate_scope(Some("🌱資料")), Some(vec!["🌱資料".into()]));
        assert_eq!(validate_scope(Some("../etc")), None);
        assert_eq!(validate_scope(Some("C:\\Windows")), None);
    }

    #[test]
    fn builds_peek_lines_skipping_comments() {
        let lines: Vec<String> = vec![
            "// header".into(),
            "const a = 1".into(),
            "// comment".into(),
            "function target() {}".into(),
            "return a".into(),
        ];
        let out = build_peek_lines(&lines, 4, 3, 0);
        assert_eq!(
            out,
            vec!["  2| const a = 1", "  4| function target() {}", "  5| return a"]
        );
    }

    #[test]
    fn allows_dollar_routes_and_nested_build_dirs() {
        assert!(is_safe_name("$postId.tsx"));
        assert!(is_safe_name("users.$id.tsx"));
        assert!(is_safe_name("$lib"));
        assert!(!is_safe_name("node_modules"));
        assert!(!is_safe_name(".hidden"));

        assert!(is_default_ignored_dir("build", None));
        assert!(is_default_ignored_dir("target", None));
        assert!(!is_default_ignored_dir("src/build", None));
        assert!(!is_default_ignored_dir("src/target", None));
        assert!(is_default_ignored_dir("packages/app/dist", None));
        assert!(!is_default_ignored_dir("dist", Some("dist/bundle")));
        assert!(!is_default_ignored_dir("dist/bundle", Some("dist/bundle")));
    }
}
