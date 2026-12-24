use crate::glob::normalize_posix;
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::sync::OnceLock;

macro_rules! re {
    ($pat:expr) => {{
        static RE: OnceLock<Regex> = OnceLock::new();
        RE.get_or_init(|| Regex::new($pat).expect("valid static regex"))
    }};
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StackFrame {
    pub file: String,
    pub line: u32,
}

pub fn parse_stack_trace(query: &str) -> Vec<StackFrame> {
    let mut frames: Vec<StackFrame> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    let pat = re!(
        r#"(?:^|[\s("'])(?:res://)?((?:[\w.-]+[\\/])*[\w.-]+\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|rb|php|c|cpp|h|cs|swift|luau?|gd)):(\d{1,6})(?::\d{1,6})?"#
    );
    for caps in pat.captures_iter(query) {
        let raw_file = normalize_posix(&caps[1]);
        let file = raw_file.strip_prefix("./").unwrap_or(&raw_file).to_string();
        let line: u32 = caps[2].parse().unwrap_or(0);
        let key = format!("{file}:{line}");
        if line > 0 && seen.insert(key) && frames.len() < 6 {
            frames.push(StackFrame { file, line });
        }
    }
    frames
}

pub fn parse_symbol_history(stdout: &str) -> Vec<String> {
    let pat = re!(r"^[0-9a-f]{4,64} \d{4}-\d{2}-\d{2}$");
    stdout
        .lines()
        .map(|l| l.trim_end_matches('\r'))
        .filter(|l| pat.is_match(l))
        .map(|l| l.to_string())
        .collect()
}

pub fn parse_diff_ranges(stdout: &str) -> Vec<(u32, u32)> {
    let pat = re!(r"(?m)^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@");
    let mut out = Vec::new();
    for caps in pat.captures_iter(stdout) {
        let start: u32 = caps[1].parse().unwrap_or(0);
        let count: u32 = caps
            .get(2)
            .and_then(|m| m.as_str().parse().ok())
            .unwrap_or(1);
        out.push((start, start + count.max(1) - 1));
    }
    out
}

pub fn parse_git_status_z(stdout: &str) -> Vec<String> {
    let records: Vec<&str> = stdout.split('\0').collect();
    let mut changed: HashSet<String> = HashSet::new();
    let mut out: Vec<String> = Vec::new();
    let mut i = 0usize;
    while i < records.len() {
        let raw = records[i];
        if raw.len() >= 4 {
            let status = &raw.as_bytes()[..2];
            if status.contains(&b'R') || status.contains(&b'C') {
                i += 1;
            }
            let clean = normalize_posix(&raw[3..]);
            if !clean.is_empty()
                && !clean.starts_with("..")
                && !clean.contains("/../")
                && changed.insert(clean.clone())
            {
                out.push(clean);
            }
        }
        i += 1;
    }
    out
}

pub fn parse_cochange_log(
    stdout: &str,
    targets: &[String],
    match_by_term: bool,
) -> Vec<(String, u32)> {
    let norm_targets: Vec<String> = targets
        .iter()
        .map(|t| {
            let p = normalize_posix(t);
            let p = p.strip_prefix("./").unwrap_or(&p);
            p.trim_end_matches('/').to_string()
        })
        .filter(|s| !s.is_empty())
        .collect();
    if norm_targets.is_empty() || stdout.is_empty() {
        return Vec::new();
    }
    let lower_targets: Vec<String> = norm_targets.iter().map(|t| t.to_lowercase()).collect();
    let mut counts: HashMap<String, u32> = HashMap::new();

    for block in stdout.split("\0\0") {
        let mut files: HashSet<String> = HashSet::new();
        for raw in block.split('\0') {
            let norm = normalize_posix(raw.trim());
            let clean = norm.strip_prefix("./").unwrap_or(&norm);
            if clean.is_empty()
                || clean.starts_with("..")
                || clean.contains("/../")
                || clean.starts_with('/')
            {
                continue;
            }
            files.insert(clean.to_string());
        }
        if files.len() < 2 || files.len() > 40 {
            continue;
        }
        let mut matched: HashSet<&str> = HashSet::new();
        for file in &files {
            let lower = file.to_lowercase();
            for (i, t) in norm_targets.iter().enumerate() {
                if file == t
                    || file.starts_with(&format!("{t}/"))
                    || (match_by_term && lower.contains(&lower_targets[i]))
                {
                    matched.insert(file.as_str());
                    break;
                }
            }
        }
        if matched.is_empty() {
            continue;
        }
        for file in &files {
            if matched.contains(file.as_str()) {
                continue;
            }
            *counts.entry(file.clone()).or_insert(0) += 1;
        }
    }
    counts.into_iter().collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_stack_trace_and_diff_ranges() {
        let frames = parse_stack_trace("Error at src/auth.ts:42:10 and ./lib/util.py:7");
        assert_eq!(frames.len(), 2);
        assert_eq!(frames[0].file, "src/auth.ts");
        assert_eq!(frames[0].line, 42);
        assert_eq!(frames[1].file, "lib/util.py");
        assert_eq!(frames[1].line, 7);

        let ranges = parse_diff_ranges("@@ -10,2 +12,3 @@\n@@ -20 +25,0 @@\n");
        assert_eq!(ranges, vec![(12, 14), (25, 25)]);
    }

    #[test]
    fn parses_luau_and_godot_stack_traces() {
        let frames = parse_stack_trace(
            "At: res://scripts/player.gd:42:take_damage() and src/Server/Combat.luau:17: attempt to index nil",
        );
        assert_eq!(frames.len(), 2);
        assert_eq!(frames[0].file, "scripts/player.gd");
        assert_eq!(frames[0].line, 42);
        assert_eq!(frames[1].file, "src/Server/Combat.luau");
        assert_eq!(frames[1].line, 17);
    }
}
