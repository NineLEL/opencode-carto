use regex::Regex;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompiledGlob {
    pub pattern: String,
    pub dir_only: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IgnoreRule {
    pub pattern: String,
    pub dir_only: bool,
    pub negate: bool,
    pub prefix: String,
}

fn regex_cache() -> &'static Mutex<HashMap<String, Regex>> {
    static CACHE: OnceLock<Mutex<HashMap<String, Regex>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn test_cached_regex(pattern: &str, text: &str) -> bool {
    let mut guard = regex_cache().lock().unwrap_or_else(|e| e.into_inner());
    if let Some(re) = guard.get(pattern) {
        return re.is_match(text);
    }
    match Regex::new(pattern) {
        Ok(re) => {
            let matched = re.is_match(text);
            if guard.len() > 4096 {
                guard.clear();
            }
            guard.insert(pattern.to_string(), re);
            matched
        }
        Err(_) => false,
    }
}

/// Matches JS `.replace(/\r$/, "").replace(/(?<!\\)[ \t]+$/, "").trimStart()`.
fn clean_pattern_line(raw: &str) -> &str {
    let s = raw.strip_suffix('\r').unwrap_or(raw);
    let bytes = s.as_bytes();
    let mut end = bytes.len();
    while end > 0 && (bytes[end - 1] == b' ' || bytes[end - 1] == b'\t') {
        end -= 1;
    }
    if end < bytes.len() && end > 0 && bytes[end - 1] == b'\\' {
        // The first space/tab after `\` was escaped; keep it.
        end += 1;
    }
    s[..end].trim_start()
}

pub fn compile_glob(pattern: &str) -> Option<CompiledGlob> {
    let mut line = clean_pattern_line(pattern);
    if line.is_empty() || line.starts_with('#') {
        return None;
    }
    if line.starts_with("\\#") || line.starts_with("\\!") {
        line = &line[1..];
    }
    let dir_only = line.ends_with('/');
    if dir_only {
        line = &line[..line.len() - 1];
    }
    let anchored = line.starts_with('/') || line.contains('/');
    if line.starts_with('/') {
        line = &line[1..];
    }
    if line.is_empty() {
        return None;
    }

    let mut escaped = String::with_capacity(line.len() * 2);
    for ch in line.chars() {
        if matches!(
            ch,
            '.' | '+' | '^' | '$' | '{' | '}' | '(' | ')' | '|' | '[' | ']' | '\\'
        ) {
            escaped.push('\\');
        }
        escaped.push(ch);
    }
    let escaped = escaped
        .replace("**/", "\0D")
        .replace("**", "\0S")
        .replace('*', "[^/]*")
        .replace('?', "[^/]")
        .replace("\0D", "(?:.*/)?")
        .replace("\0S", ".*");

    let regex_src = if anchored {
        format!("^{escaped}(?:$|/)")
    } else {
        format!("(?:^|/){escaped}(?:$|/)")
    };

    Regex::new(&regex_src).ok()?;
    Some(CompiledGlob {
        pattern: regex_src,
        dir_only,
    })
}

pub fn parse_ignore_line(raw: &str, prefix: &str) -> Option<IgnoreRule> {
    let trimmed = clean_pattern_line(raw);
    if trimmed.is_empty() || trimmed.starts_with('#') {
        return None;
    }
    let (negate, body) = match trimmed.strip_prefix('!') {
        Some(rest) => (true, rest),
        None => (false, trimmed),
    };
    let compiled = compile_glob(body)?;
    Some(IgnoreRule {
        pattern: compiled.pattern,
        dir_only: compiled.dir_only,
        negate,
        prefix: prefix.to_string(),
    })
}

pub fn is_ignored_by_rules(rules: &[IgnoreRule], rel_path: &str, directory: bool) -> bool {
    let mut skip = false;
    for rule in rules {
        if rule.dir_only && !directory {
            continue;
        }
        let target = if !rule.prefix.is_empty() {
            let Some(rest) = rel_path.strip_prefix(&rule.prefix) else {
                continue;
            };
            let Some(after_slash) = rest.strip_prefix('/') else {
                continue;
            };
            after_slash
        } else {
            rel_path
        };
        if test_cached_regex(&rule.pattern, target) {
            skip = !rule.negate;
        }
    }
    skip
}

pub fn matches_globs(globs: &[CompiledGlob], rel_path: &str, directory: bool) -> bool {
    globs
        .iter()
        .any(|g| (!g.dir_only || directory) && test_cached_regex(&g.pattern, rel_path))
}

pub fn normalize_posix(path: &str) -> String {
    path.replace('\\', "/")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn gitignore_negation_and_dir_only() {
        let rules = vec![
            parse_ignore_line("*.log", "").unwrap(),
            parse_ignore_line("!keep.log", "").unwrap(),
            parse_ignore_line("build/", "").unwrap(),
        ];
        assert!(is_ignored_by_rules(&rules, "a/debug.log", false));
        assert!(!is_ignored_by_rules(&rules, "keep.log", false));
        assert!(is_ignored_by_rules(&rules, "build", true));
        assert!(!is_ignored_by_rules(&rules, "build", false));
    }

    #[test]
    fn escaped_trailing_space() {
        assert_eq!(clean_pattern_line("foo\\   "), "foo\\ ");
        assert_eq!(clean_pattern_line("foo   \r"), "foo");
    }
}
