use crate::utf16::{byte_to_utf16, slice_utf16};
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::sync::OnceLock;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeclInfo {
    pub kind: String,
    pub name: String,
    pub exported: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub signature: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportBinding {
    pub original: String,
    pub local: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub type_only: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportInfo {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub type_only: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bindings: Option<Vec<ImportBinding>>,
    pub specifier: String,
    pub line: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reexport: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub aliases: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub target: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SymbolInfo {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub return_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub static_member: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub end: Option<u32>,
    pub name: String,
    pub line: u32,
    pub exported: bool,
    pub default: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub named_export: Option<bool>,
    pub referenced: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub aliases: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub test: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EventInfo {
    pub receiver: String,
    pub event: String,
    pub listener: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub imported: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CallInfo {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub event: Option<EventInfo>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub factory: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub annotated: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub static_access: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub class_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub property_path: Option<Vec<String>>,
    pub name: String,
    pub line: u32,
    pub col: u32,
    pub owner: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub receiver: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub local: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reference: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub construct: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClassInfo {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub contracts: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub fields: Vec<(String, String)>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub interface: Option<bool>,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent: Option<String>,
    pub exports: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GraphFile {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub providers: Vec<(String, String)>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub instances: Vec<(String, String)>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub classes: Option<Vec<ClassInfo>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default_class: Option<String>,
    pub file: String,
    pub symbols: Vec<SymbolInfo>,
    pub calls: Vec<CallInfo>,
    pub imports: Vec<ImportInfo>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeclEntry {
    pub line: u32,
    pub decl: DeclInfo,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ParseResult {
    pub graph: GraphFile,
    pub decls: Vec<DeclEntry>,
    pub incomplete: bool,
}

macro_rules! re {
    ($pat:expr) => {{
        static RE: OnceLock<Regex> = OnceLock::new();
        RE.get_or_init(|| Regex::new($pat).expect("valid static regex"))
    }};
}

pub fn is_typescript_like(file_path: &str) -> bool {
    re!(r"(?i)\.(?:[cm]?[jt]sx?)$").is_match(file_path)
}

pub fn is_rust(file_path: &str) -> bool {
    file_path.ends_with(".rs") || file_path.ends_with(".RS")
}

fn is_lua_like(file_path: &str) -> bool {
    re!(r"(?i)\.luau?$").is_match(file_path)
}

fn is_gdscript(file_path: &str) -> bool {
    re!(r"(?i)\.gd$").is_match(file_path)
}

fn lua_long_bracket_open(bytes: &[u8], pos: usize) -> Option<(usize, usize)> {
    if bytes.get(pos) != Some(&b'[') {
        return None;
    }
    let mut eq = 0usize;
    while bytes.get(pos + 1 + eq) == Some(&b'=') {
        eq += 1;
    }
    if bytes.get(pos + 1 + eq) == Some(&b'[') {
        Some((eq, eq + 2))
    } else {
        None
    }
}

fn lua_long_bracket_close(bytes: &[u8], pos: usize, eq: usize) -> Option<usize> {
    if bytes.get(pos) != Some(&b']') {
        return None;
    }
    if bytes.len() < pos + eq + 2 {
        return None;
    }
    for k in 0..eq {
        if bytes[pos + 1 + k] != b'=' {
            return None;
        }
    }
    if bytes[pos + 1 + eq] == b']' {
        Some(eq + 2)
    } else {
        None
    }
}

fn is_control(name: &str) -> bool {
    matches!(
        name,
        "if" | "for"
            | "while"
            | "switch"
            | "catch"
            | "return"
            | "super"
            | "function"
            | "class"
            | "with"
            | "do"
            | "else"
            | "new"
            | "typeof"
            | "delete"
            | "throw"
            | "await"
            | "yield"
    )
}

pub fn tokenize(text: &str) -> Vec<String> {
    let step1 = re!(r"([a-z0-9])([A-Z])").replace_all(text, "$1 $2");
    let step2 = re!(r"([A-Z]+)([A-Z][a-z])").replace_all(&step1, "$1 $2");
    let lower = step2.to_lowercase();
    re!(r"[\p{L}\p{N}]+")
        .find_iter(&lower)
        .map(|m| m.as_str().to_string())
        .collect()
}

fn is_subsequence(needle: &str, haystack: &str) -> bool {
    let mut n = needle.chars();
    let Some(mut cur) = n.next() else {
        return true;
    };
    for ch in haystack.chars() {
        if ch == cur {
            match n.next() {
                Some(next) => cur = next,
                None => return true,
            }
        }
    }
    false
}

pub fn score_term(term: &str, text: &str, mode: &str) -> f64 {
    let lower = text.to_lowercase();
    if mode != "fuzzy" && !lower.contains(term) {
        return 0.0;
    }
    if lower == term {
        return match mode {
            "exact" | "fuzzy" => 5.0,
            _ => 4.0,
        };
    }
    let tokens = tokenize(text);
    match mode {
        "exact" => {
            if lower == term {
                5.0
            } else if tokens.iter().any(|t| t == term) {
                3.0
            } else {
                0.0
            }
        }
        "prefix" => {
            if lower.starts_with(term) {
                4.0
            } else if tokens.iter().any(|t| t.starts_with(term)) {
                2.0
            } else {
                0.0
            }
        }
        "fuzzy" => {
            if lower == term {
                5.0
            } else if tokens.iter().any(|t| t == term) {
                3.0
            } else if tokens.iter().any(|t| t.starts_with(term)) {
                2.0
            } else if lower.contains(term) {
                1.0
            } else if term.encode_utf16().count() >= 3 && is_subsequence(term, &lower) {
                0.5
            } else {
                0.0
            }
        }
        _ => {
            // auto
            if lower == term {
                4.0
            } else if tokens.iter().any(|t| t == term) {
                3.0
            } else if tokens.iter().any(|t| t.starts_with(term)) {
                2.0
            } else if lower.contains(term) {
                1.0
            } else {
                0.0
            }
        }
    }
}

const CONCEPTS: &[&[&str]] = &[
    &["auth", "authentication", "authenticate", "login", "signin", "session"],
    &["throttle", "limit", "limiter", "ratelimit", "quota"],
    &["cache", "memoize", "memoization", "reuse"],
    &["database", "storage", "repository", "persist", "db"],
    &["error", "fail", "failure", "exception", "throw"],
    &["config", "settings", "configuration", "options"],
    &["request", "fetch", "http", "client"],
    &["emit", "event", "publish", "notify"],
    &["validate", "validation", "verify", "guard", "check"],
    &["parse", "parser", "scan", "extract"],
    &["resolve", "resolution", "lookup", "find", "search"],
];

#[derive(Deserialize, Default)]
pub struct ConceptDoc {
    name: String,
    calls: String,
    dependencies: String,
    comment: String,
    neighbors: Vec<usize>,
}

// A document contributes at most once per query term to document frequency.
// Local callers receive a fraction of a callee's *direct* code score only.
pub fn concept_scores(query: &str, docs: &[ConceptDoc]) -> Vec<u32> {
    let mut seen = HashSet::new();
    let terms: Vec<_> = tokenize(query)
        .into_iter()
        .filter(|word| {
            !matches!(
                word.as_str(),
                "the"
                    | "an"
                    | "a"
                    | "is"
                    | "are"
                    | "does"
                    | "how"
                    | "where"
                    | "what"
                    | "for"
                    | "of"
                    | "to"
                    | "in"
                    | "and"
                    | "work"
                    | "which"
            )
        })
        .filter(|word| seen.insert(word.clone()))
        .take(24)
        .collect();
    let mut df = vec![0usize; terms.len()];
    let mut weights = Vec::with_capacity(docs.len());
    for doc in docs {
        let name = tokenize(&doc.name);
        let body = tokenize(&doc.calls);
        let deps = tokenize(&doc.dependencies);
        let comment = tokenize(&doc.comment);
        let mut row = Vec::new();
        for (i, term) in terms.iter().enumerate() {
            let synonym = |words: &[String]| {
                CONCEPTS.iter().any(|group| {
                    group.contains(&term.as_str())
                        && words.iter().any(|w| group.contains(&w.as_str()))
                })
            };
            let strength = if name.contains(term) {
                8
            } else if synonym(&name) {
                6
            } else if body.contains(term) {
                5
            } else if deps.contains(term) {
                4
            } else if synonym(&body) || synonym(&deps) {
                3
            } else {
                0
            };
            if strength > 0 {
                df[i] += 1;
                row.push((i, strength));
            } else if comment.contains(term) {
                row.push((i, 0));
            }
        }
        weights.push((row, name.len() + body.len() + deps.len()));
    }
    let mut direct = vec![0u32; docs.len()];
    let mut scores = vec![0u32; docs.len()];
    for (idx, (row, length)) in weights.into_iter().enumerate() {
        for (term, strength) in row {
            if strength == 0 {
                // Documentation is a fallback when the page has no code evidence.
                if df[term] == 0 {
                    scores[idx] += 1;
                }
                continue;
            }
            let rarity = ((docs.len() + 1) / (df[term] + 1)).ilog2().min(4);
            direct[idx] += strength * (3 + rarity);
        }
        direct[idx] = direct[idx] * 24 / (24 + length.min(72) as u32);
        scores[idx] += direct[idx];
    }
    for (i, doc) in docs.iter().enumerate() {
        let nearest = doc
            .neighbors
            .iter()
            .take(8)
            .filter_map(|&j| direct.get(j))
            .copied()
            .max()
            .unwrap_or(0);
        scores[i] += (nearest / 4).min(10);
    }
    scores
}

#[test]
fn concept_weights_reward_rare_terms_short_names_and_bounded_neighbors() {
    let named = |name: &str| ConceptDoc {
        name: name.into(),
        ..Default::default()
    };
    let mut docs = vec![
        named("HTTPQuota"),
        named("http"),
        named("http"),
        named("http"),
        named("quota"),
        named("quota_with_many_other_tokens"),
        named("runner"),
        named("outer"),
        named("http"),
        named("http"),
    ];
    docs[6].neighbors = vec![0];
    docs[7].neighbors = vec![6];
    let scores = concept_scores("the HTTP_quota", &docs);
    assert!(scores[0] > scores[4] && scores[4] > scores[1]);
    assert!(scores[4] > scores[5]);
    assert_eq!(scores[1], scores[2]);
    assert!((1..=10).contains(&scores[6]));
    assert_eq!(scores[7], 0);
}

fn is_rust_char_literal(source: &str, i: usize) -> Option<usize> {
    let bytes = source.as_bytes();
    if bytes.get(i) != Some(&b'\'') {
        return None;
    }
    let next = *bytes.get(i + 1)?;
    if next == b'\n' || next == b'\r' || next == b'\'' {
        return None;
    }
    if next == b'\\' {
        // Escaped char literal: '\n', '\'', '\\', '\x7f', '\u{1F600}'
        let mut j = i + 2;
        if j >= bytes.len() || bytes[j] == b'\n' {
            return None;
        }
        let esc = bytes[j];
        if esc == b'x' {
            j += 3;
        } else if esc == b'u' && bytes.get(j + 1) == Some(&b'{') {
            j += 2;
            while j < bytes.len() && bytes[j] != b'}' && bytes[j] != b'\n' && j - i <= 14 {
                j += 1;
            }
            if bytes.get(j) != Some(&b'}') {
                return None;
            }
            j += 1;
        } else {
            let c = source[j..].chars().next()?;
            j += c.len_utf8();
        }
        if bytes.get(j) == Some(&b'\'') {
            return Some(j + 1 - i);
        }
        return None;
    }
    let c = source[i + 1..].chars().next()?;
    let end = i + 1 + c.len_utf8();
    if bytes.get(end) == Some(&b'\'') {
        Some(end + 1 - i)
    } else {
        None
    }
}

pub fn strip_comments_and_strings(source: &str, file_path: &str) -> Vec<String> {
    let is_lua = is_lua_like(file_path);
    let is_rs = file_path.ends_with(".rs");
    let use_hash = re!(r"(?i)\.(?:py|rb|exs?|sh|toml|yml|yaml|r|gd)$").is_match(file_path);
    let use_slash =
        re!(r"(?i)\.(?:[cm]?[jt]sx?|go|rs|java|kt|php|c|cpp|h|hpp|cs|swift)$").is_match(file_path)
            || (!use_hash && !is_lua);

    let mut out: Vec<String> = Vec::new();
    let mut cur = String::new();
    let bytes = source.as_bytes();
    let mut i = 0usize;
    let mut in_block = false;
    let mut lua_long_eq: Option<usize> = None;
    let mut quote: Option<u8> = None;
    let mut triple: Option<&'static [u8; 3]> = None;

    while i < bytes.len() {
        let ch = bytes[i];
        let next = bytes.get(i + 1).copied();
        if ch == b'\n' {
            out.push(std::mem::take(&mut cur));
            if matches!(quote, Some(b'\'' | b'"')) || (is_lua && quote == Some(b'`')) {
                quote = None;
            }
            i += 1;
            continue;
        }
        if let Some(eq) = lua_long_eq {
            if let Some(len) = lua_long_bracket_close(bytes, i, eq) {
                lua_long_eq = None;
                for _ in 0..len {
                    cur.push(' ');
                }
                i += len;
            } else {
                let c = source[i..].chars().next().unwrap();
                for _ in 0..c.len_utf16() {
                    cur.push(' ');
                }
                i += c.len_utf8();
            }
            continue;
        }
        if in_block {
            if ch == b'*' && next == Some(b'/') {
                in_block = false;
                cur.push_str("  ");
                i += 2;
            } else {
                let c = source[i..].chars().next().unwrap();
                for _ in 0..c.len_utf16() {
                    cur.push(' ');
                }
                i += c.len_utf8();
            }
            continue;
        }
        if triple.is_some()
            || (quote.is_none()
                && use_hash
                && (bytes[i..].starts_with(b"\"\"\"") || bytes[i..].starts_with(b"'''")))
        {
            if triple.is_none() {
                triple = if bytes[i..].starts_with(b"\"\"\"") {
                    Some(b"\"\"\"")
                } else {
                    Some(b"'''")
                };
                i += 3;
                cur.push_str("   ");
            } else if let Some(t) = triple
                && bytes[i..].starts_with(t)
            {
                triple = None;
                i += 3;
                cur.push_str("   ");
            } else {
                let c = source[i..].chars().next().unwrap();
                for _ in 0..c.len_utf16() {
                    cur.push(' ');
                }
                i += c.len_utf8();
            }
            continue;
        }
        if let Some(q) = quote {
            if ch == b'\\' && next.is_some() && next != Some(b'\n') {
                cur.push(' ');
                let c = source[i + 1..].chars().next().unwrap();
                for _ in 0..c.len_utf16() {
                    cur.push(' ');
                }
                i += 1 + c.len_utf8();
                continue;
            }
            if ch == q {
                quote = None;
            }
            let c = source[i..].chars().next().unwrap();
            for _ in 0..c.len_utf16() {
                cur.push(' ');
            }
            i += c.len_utf8();
            continue;
        }
        if is_lua && ch == b'-' && next == Some(b'-') {
            if let Some((eq, len)) = lua_long_bracket_open(bytes, i + 2) {
                lua_long_eq = Some(eq);
                for _ in 0..(2 + len) {
                    cur.push(' ');
                }
                i += 2 + len;
                continue;
            }
            while i < bytes.len() && bytes[i] != b'\n' {
                let c = source[i..].chars().next().unwrap();
                for _ in 0..c.len_utf16() {
                    cur.push(' ');
                }
                i += c.len_utf8();
            }
            continue;
        }
        if is_lua
            && ch == b'['
            && let Some((eq, len)) = lua_long_bracket_open(bytes, i)
        {
            lua_long_eq = Some(eq);
            for _ in 0..len {
                cur.push(' ');
            }
            i += len;
            continue;
        }
        if use_slash && ch == b'/' && next == Some(b'/') {
            while i < bytes.len() && bytes[i] != b'\n' {
                let c = source[i..].chars().next().unwrap();
                for _ in 0..c.len_utf16() {
                    cur.push(' ');
                }
                i += c.len_utf8();
            }
            continue;
        }
        if use_slash && ch == b'/' && next == Some(b'*') {
            in_block = true;
            cur.push_str("  ");
            i += 2;
            continue;
        }
        if use_hash && ch == b'#' {
            while i < bytes.len() && bytes[i] != b'\n' {
                let c = source[i..].chars().next().unwrap();
                for _ in 0..c.len_utf16() {
                    cur.push(' ');
                }
                i += c.len_utf8();
            }
            continue;
        }
        if is_rs && ch == b'\'' {
            if let Some(len) = is_rust_char_literal(source, i) {
                cur.push('\'');
                let inner = &source[i + 1..i + len];
                for c in inner.chars() {
                    for _ in 0..c.len_utf16() {
                        cur.push(' ');
                    }
                }
                i += len;
                continue;
            }
            // Rust lifetime ('a, 'static, '_): preserve verbatim
            cur.push('\'');
            i += 1;
            continue;
        }
        if ch == b'"' || ch == b'\'' || ch == b'`' {
            quote = Some(ch);
            cur.push(ch as char);
            i += 1;
            continue;
        }
        let c = source[i..].chars().next().unwrap();
        cur.push(c);
        i += c.len_utf8();
    }
    out.push(cur);
    out
}

/// Masks block comments, line comments, and triple-quoted docstrings while preserving
/// normal single/double-quoted strings so import extractors keep string paths without
/// matching commented-out imports.
fn strip_comments_keep_strings(raw_lines: &[String], file_path: &str) -> Vec<String> {
    let source = raw_lines.join("\n");
    let is_lua = is_lua_like(file_path);
    let is_rs = file_path.ends_with(".rs");
    let use_hash = re!(r"(?i)\.(?:py|rb|exs?|sh|toml|yml|yaml|r|gd)$").is_match(file_path);
    let use_slash =
        re!(r"(?i)\.(?:[cm]?[jt]sx?|go|rs|java|kt|php|c|cpp|h|hpp|cs|swift)$").is_match(file_path)
            || (!use_hash && !is_lua);

    let mut out: Vec<String> = Vec::with_capacity(raw_lines.len());
    let mut cur = String::new();
    let bytes = source.as_bytes();
    let mut i = 0usize;
    let mut in_block = false;
    let mut lua_long_eq: Option<usize> = None;
    let mut quote: Option<u8> = None;
    let mut triple: Option<&'static [u8; 3]> = None;

    while i < bytes.len() {
        let ch = bytes[i];
        let next = bytes.get(i + 1).copied();
        if ch == b'\n' {
            out.push(std::mem::take(&mut cur));
            if matches!(quote, Some(b'\'' | b'"')) || (is_lua && quote == Some(b'`')) {
                quote = None;
            }
            i += 1;
            continue;
        }
        if let Some(eq) = lua_long_eq {
            if let Some(len) = lua_long_bracket_close(bytes, i, eq) {
                lua_long_eq = None;
                i += len;
            } else {
                let c = source[i..].chars().next().unwrap();
                i += c.len_utf8();
            }
            continue;
        }
        if in_block {
            if ch == b'*' && next == Some(b'/') {
                in_block = false;
                i += 2;
            } else {
                let c = source[i..].chars().next().unwrap();
                i += c.len_utf8();
            }
            continue;
        }
        if triple.is_some()
            || (quote.is_none()
                && use_hash
                && (bytes[i..].starts_with(b"\"\"\"") || bytes[i..].starts_with(b"'''")))
        {
            if triple.is_none() {
                triple = if bytes[i..].starts_with(b"\"\"\"") {
                    Some(b"\"\"\"")
                } else {
                    Some(b"'''")
                };
                i += 3;
            } else if let Some(t) = triple
                && bytes[i..].starts_with(t)
            {
                triple = None;
                i += 3;
            } else {
                let c = source[i..].chars().next().unwrap();
                i += c.len_utf8();
            }
            continue;
        }
        if let Some(q) = quote {
            if ch == b'\\' && next.is_some() && next != Some(b'\n') {
                cur.push('\\');
                let c = source[i + 1..].chars().next().unwrap();
                cur.push(c);
                i += 1 + c.len_utf8();
                continue;
            }
            if ch == q {
                quote = None;
            }
            let c = source[i..].chars().next().unwrap();
            cur.push(c);
            i += c.len_utf8();
            continue;
        }
        if is_lua && ch == b'-' && next == Some(b'-') {
            if let Some((eq, len)) = lua_long_bracket_open(bytes, i + 2) {
                lua_long_eq = Some(eq);
                i += 2 + len;
                continue;
            }
            while i < bytes.len() && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }
        if is_lua
            && ch == b'['
            && let Some((eq, len)) = lua_long_bracket_open(bytes, i)
        {
            lua_long_eq = Some(eq);
            i += len;
            continue;
        }
        if use_slash && ch == b'/' && next == Some(b'/') {
            while i < bytes.len() && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }
        if use_slash && ch == b'/' && next == Some(b'*') {
            in_block = true;
            i += 2;
            continue;
        }
        if use_hash && ch == b'#' {
            while i < bytes.len() && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }
        if is_rs && ch == b'\'' {
            if let Some(len) = is_rust_char_literal(&source, i) {
                cur.push_str(&source[i..i + len]);
                i += len;
                continue;
            }
            cur.push('\'');
            i += 1;
            continue;
        }
        if ch == b'"' || ch == b'\'' || ch == b'`' {
            quote = Some(ch);
            cur.push(ch as char);
            i += 1;
            continue;
        }
        let c = source[i..].chars().next().unwrap();
        cur.push(c);
        i += c.len_utf8();
    }
    out.push(cur);
    out
}

pub fn compact_signature(
    raw: &str,
    next_line: Option<&str>,
    next_lines: Option<&[String]>,
) -> String {
    let mut sig = raw.trim().to_string();
    let open_unclosed = re!(r"\([^)]*$");
    if let Some(lines) = next_lines
        && !lines.is_empty()
        && open_unclosed.is_match(&sig)
    {
        for extra in lines {
            sig.push(' ');
            sig.push_str(extra.trim());
            if sig.contains(')') || sig.contains('{') {
                break;
            }
        }
    } else if let Some(next) = next_line
        && !next.is_empty()
        && open_unclosed.is_match(&sig)
    {
        sig.push(' ');
        sig.push_str(next.trim());
    }
    if let Some(brace) = sig.find('{')
        && brace > 0
    {
        sig.truncate(brace);
    }
    let collapsed = re!(r"\s+").replace_all(&sig, " ");
    slice_utf16(collapsed.trim(), 72).to_string()
}

pub fn match_decl(
    raw: &str,
    line: &str,
    next_line: Option<&str>,
    file_path: &str,
    next_lines: Option<&[String]>,
) -> Option<DeclInfo> {
    let is_go = file_path.ends_with(".go");
    let is_py = file_path.ends_with(".py");
    let is_rs = file_path.ends_with(".rs");
    let is_lua = is_lua_like(file_path);
    let is_gd = is_gdscript(file_path);
    let exported_prefix = re!(r"^\s*(?:export\b|pub(?:\([^)]*\))?\s+|public\s+)").is_match(raw);

    if is_lua {
        if let Some(caps) = re!(r"^(export\s+)?type\s+(?:function\s+)?([A-Za-z_]\w*)").captures(line) {
            return Some(DeclInfo {
                kind: "type".to_string(),
                name: caps[2].to_string(),
                exported: caps.get(1).is_some(),
                signature: Some(compact_signature(line, next_line, next_lines)),
            });
        }
        if let Some(caps) = re!(r"^(local\s+)?function\s+([\w.:]+)").captures(line) {
            let name = caps[2].replace(':', ".");
            let tail = name.rsplit('.').next().unwrap_or(&name);
            if !is_control(&name) && !is_control(tail) {
                return Some(DeclInfo {
                    kind: "function".to_string(),
                    name,
                    exported: caps.get(1).is_none(),
                    signature: Some(compact_signature(line, next_line, next_lines)),
                });
            }
        }
        if let Some(caps) =
            re!(r"^([A-Za-z_]\w*(?:\.[A-Za-z_]\w+)+)\s*=\s*function\b").captures(line)
        {
            return Some(DeclInfo {
                kind: "function".to_string(),
                name: caps[1].to_string(),
                exported: true,
                signature: Some(compact_signature(line, next_line, next_lines)),
            });
        }
        if let Some(caps) = re!(r"^local\s+([A-Za-z_]\w*)\s*=\s*function\b").captures(line) {
            return Some(DeclInfo {
                kind: "function".to_string(),
                name: caps[1].to_string(),
                exported: false,
                signature: Some(compact_signature(line, next_line, next_lines)),
            });
        }
        if raw == raw.trim_start()
            && !re!(r"\b(?:require|GetService)\s*\(").is_match(line)
            && let Some(caps) =
                re!(r"^local\s+([A-Za-z_]\w*)(?:\s*:\s*[^=]+)?\s*=").captures(line)
        {
            let name = caps[1].to_string();
            let is_upper = name.len() >= 2
                && name
                    .chars()
                    .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == '_')
                && name.chars().any(|c| c.is_ascii_uppercase());
            return Some(DeclInfo {
                kind: if is_upper { "const" } else { "var" }.to_string(),
                name,
                exported: false,
                signature: Some(compact_signature(line, next_line, next_lines)),
            });
        }
        return None;
    }

    if is_gd {
        let has_export = re!(r"^(?:@export\w*|export)\b").is_match(line);
        let clean = re!(
            r"^(?:(?:@[A-Za-z_]\w*(?:\([^)]*\))?|export(?:\([^)]*\))?|onready|master|puppet|remote|remotesync|mastersync|puppetsync|sync)\s+)*"
        )
        .replace(line, "");
        let top = raw == raw.trim_start();
        if let Some(caps) = re!(r"^class_name\s+([A-Za-z_]\w*)").captures(&clean) {
            return Some(DeclInfo {
                kind: "class".to_string(),
                name: caps[1].to_string(),
                exported: true,
                signature: Some(compact_signature(line, next_line, next_lines)),
            });
        }
        if let Some(caps) = re!(r"^class\s+([A-Za-z_]\w*)").captures(&clean) {
            let name = caps[1].to_string();
            return Some(DeclInfo {
                kind: "class".to_string(),
                exported: top && !name.starts_with('_'),
                name,
                signature: Some(compact_signature(line, next_line, next_lines)),
            });
        }
        if let Some(caps) = re!(r"^(?:static\s+)?func\s+([A-Za-z_]\w*)\s*\(").captures(&clean) {
            let name = caps[1].to_string();
            return Some(DeclInfo {
                kind: "func".to_string(),
                exported: top && !name.starts_with('_'),
                name,
                signature: Some(compact_signature(line, next_line, next_lines)),
            });
        }
        if let Some(caps) = re!(r"^signal\s+([A-Za-z_]\w*)").captures(&clean) {
            let name = caps[1].to_string();
            return Some(DeclInfo {
                kind: "signal".to_string(),
                exported: top && !name.starts_with('_'),
                name,
                signature: Some(compact_signature(line, next_line, next_lines)),
            });
        }
        if let Some(caps) = re!(r"^enum\s+([A-Za-z_]\w*)").captures(&clean) {
            let name = caps[1].to_string();
            return Some(DeclInfo {
                kind: "enum".to_string(),
                exported: top && !name.starts_with('_'),
                name,
                signature: Some(compact_signature(line, next_line, next_lines)),
            });
        }
        if !re!(r"\b(?:preload|load)\s*\(").is_match(&clean)
            && let Some(caps) = re!(r"^(?:static\s+)?(const|var)\s+([A-Za-z_]\w*)").captures(&clean)
        {
            let kind = caps[1].to_string();
            let name = caps[2].to_string();
            return Some(DeclInfo {
                kind,
                exported: has_export || (top && !name.starts_with('_')),
                name,
                signature: Some(compact_signature(line, next_line, next_lines)),
            });
        }
        return None;
    }

    let extra = if file_path.ends_with(".ex") || file_path.ends_with(".exs") {
        re!(r"^def(p?)\s+([\w!?]+)").captures(line)
    } else if file_path.ends_with(".scala") {
        re!(r"^(private\s+)?def\s+(\w+)").captures(line)
    } else if file_path.ends_with(".dart") {
        re!(r"^(?:[\w<>?]+\s+)?(_?)([a-zA-Z]\w*)\s*\([^;]*\)\s*(?:async\s*)?(?:\{|=>)")
            .captures(line)
    } else {
        None
    };

    if let Some(caps) = extra {
        let g2 = caps.get(2).map(|m| m.as_str()).unwrap_or("");
        if !is_control(g2) {
            let g1 = caps.get(1).map(|m| m.as_str()).unwrap_or("");
            let name = if file_path.ends_with(".dart") {
                format!("{g1}{g2}")
            } else {
                g2.to_string()
            };
            return Some(DeclInfo {
                kind: "function".to_string(),
                name,
                exported: g1.is_empty(),
                signature: Some(compact_signature(line, next_line, next_lines)),
            });
        }
    }

    if re!(r"(?i)\.(?:java|cs|c|cc|cpp|cxx|h|hpp|kts?)$").is_match(file_path) {
        if let Some(caps) = re!(
            r"^(?:(?:public|private|internal|protected|static|async|final|override|abstract|inline|virtual|suspend|extern)\s+)*(?:fun|[\w.:<>?\[\]*&]+)\s+([\p{L}_][\p{L}\p{N}_]*)\s*\([^;]*\)\s*(?:const\s*)?(?::[^={}]+)?(?:\{|=>|=|$)"
        )
        .captures(line)
            && !re!(r"^(?:return|throw|new)\b").is_match(line)
        {
            return Some(DeclInfo {
                kind: "function".to_string(),
                name: caps[1].to_string(),
                exported: exported_prefix,
                signature: Some(compact_signature(line, next_line, next_lines)),
            });
        }
    }

    if is_rs {
        if let Some(caps) = re!(
            r#"^(?:pub(?:\([^)]*\))?\s+)?(?:const\s+)?(?:async\s+)?(?:unsafe\s+)?(?:extern(?:\s+"[^"]*")?\s+)?fn\s+(\w+)\b"#
        )
        .captures(line)
        {
            return Some(DeclInfo {
                kind: "fn".to_string(),
                name: caps[1].to_string(),
                exported: exported_prefix,
                signature: Some(compact_signature(line, next_line, next_lines)),
            });
        }
    }

    // Go receiver method
    if is_go || re!(r"^func\s+\(").is_match(line) {
        if let Some(caps) =
            re!(r"^func\s*\([^)]{1,120}\)\s*([a-zA-Z_][\w]{0,63})\s*\(").captures(line)
        {
            let name = caps[1].to_string();
            let exported = name.as_bytes().first().is_some_and(|b| b.is_ascii_uppercase());
            return Some(DeclInfo {
                kind: "func".to_string(),
                name,
                exported,
                signature: Some(compact_signature(line, next_line, next_lines)),
            });
        }
    }

    // Standard declarations
    if let Some(caps) = re!(
        r"^(?:(?:export|default|public|private|protected|pub(?:\([^)]*\))?|async|static|abstract|override|final|internal|open|readonly)\s+)*(function|class|interface|const|let|var|def|fn|func|struct|type|enum|trait|mod|record|protocol|namespace)\s+([A-Za-z0-9_$]{1,64})\b"
    )
    .captures(line)
    {
        let kind = caps[1].to_string();
        let name = caps[2].to_string();
        let mut exported = exported_prefix;
        if is_go && name.as_bytes().first().is_some_and(|b| b.is_ascii_uppercase()) {
            exported = true;
        }
        if is_py && !name.starts_with('_') && raw == raw.trim_start() {
            exported = true;
        }
        if is_rs {
            let prefix_end = slice_utf16(line, 8);
            if re!(r"\bpub\b").is_match(prefix_end) {
                exported = true;
            }
        }
        return Some(DeclInfo {
            kind,
            name,
            exported,
            signature: Some(compact_signature(line, next_line, next_lines)),
        });
    }

    // Indented bare TS/JS class method
    if raw != raw.trim_start() {
        if let Some(caps) = re!(
            r"^(?:(?:public|private|protected|async|static|override|get|set)\s+)*([a-zA-Z_$][A-Za-z0-9_$]{0,63})\s*\((?:[^)]*\)(?:\s*:\s*[^{=;]+)?\s*\{|[^)]*$)"
        )
        .captures(line)
        {
            let name = &caps[1];
            if !is_control(name) {
                let sig_close = re!(r"\)\s*(?::\s*[^{=;]+)?\s*\{");
                if sig_close.is_match(line) || next_line.is_some_and(|n| sig_close.is_match(n)) {
                    let exported = re!(r"^\s*(?:public|export)\s+").is_match(raw);
                    return Some(DeclInfo {
                        kind: "method".to_string(),
                        name: name.to_string(),
                        exported,
                        signature: Some(compact_signature(line, next_line, next_lines)),
                    });
                }
            }
        }
    }

    None
}

/// Internal byte-index version of `declarationCallStart`.
fn declaration_call_start_bytes(line: &str, decl: &DeclInfo) -> usize {
    if matches!(decl.kind.as_str(), "const" | "let" | "var") {
        let bytes = line.as_bytes();
        for i in 0..bytes.len() {
            if bytes[i] == b'=' && !matches!(bytes.get(i + 1), Some(b'=' | b'>')) {
                return i + 1;
            }
        }
        return line.len();
    }
    if !matches!(decl.kind.as_str(), "function" | "method" | "func" | "fn" | "def") {
        return line.len();
    }
    let receiver_end = if decl.kind == "func" && re!(r"^func\s*\(").is_match(line) {
        line.find(')').map(|i| i + 1).unwrap_or(0)
    } else {
        0
    };
    let colon_name = decl.name.replace('.', ":");
    let Some((rel_name, name_len)) = line[receiver_end..]
        .find(&decl.name)
        .map(|pos| (pos, decl.name.len()))
        .or_else(|| {
            (colon_name != decl.name)
                .then(|| line[receiver_end..].find(&colon_name).map(|pos| (pos, colon_name.len())))
                .flatten()
        })
    else {
        return line.len();
    };
    let name_pos = receiver_end + rel_name;
    let after_name = name_pos + name_len;
    let Some(rel_open) = line[after_name..].find('(') else {
        return line.len();
    };
    let open = after_name + rel_open;
    let bytes = line.as_bytes();
    let mut depth = 1usize;
    for i in (open + 1)..bytes.len() {
        if bytes[i] == b'(' {
            depth += 1;
        } else if bytes[i] == b')' {
            depth -= 1;
            if depth == 0 {
                let tail = &line[i + 1..];
                if decl.kind == "def" {
                    return tail
                        .find(':')
                        .map(|rel| i + 1 + rel + 1)
                        .unwrap_or(line.len());
                }
                if decl.kind == "func" {
                    let brace = tail.find('{');
                    let colon = tail.find(':');
                    let pos = match (brace, colon) {
                        (Some(b), Some(c)) => Some(b.min(c)),
                        (Some(b), None) => Some(b),
                        (None, Some(c)) => Some(c),
                        (None, None) => None,
                    };
                    return pos.map(|rel| i + 1 + rel + 1).unwrap_or(line.len());
                }
                if let Some(brace) = tail.find('{') {
                    return i + 1 + brace + 1;
                }
                // Lua / Luau single-line function body after `)` (skipping optional `: ReturnType`)
                if decl.kind == "function"
                    && re!(r"^(?:local\s+)?function\b|=\s*function\b").is_match(line)
                {
                    let trimmed_tail = tail.trim_start();
                    if trimmed_tail.is_empty() {
                        return line.len();
                    }
                    if trimmed_tail.starts_with(':') {
                        if let Some(m) =
                            re!(r"\b(?:return|local|if|for|while|repeat|do)\b").find(tail)
                        {
                            return i + 1 + m.start();
                        }
                        return line.len();
                    }
                    return i + 1;
                }
                return line.len();
            }
        }
    }
    line.len()
}

/// JS-compatible UTF-16 index version of `declarationCallStart`.
pub fn declaration_call_start(line: &str, decl: &DeclInfo) -> u32 {
    byte_to_utf16(line, declaration_call_start_bytes(line, decl)) as u32
}

fn extract_bindings(statement: &str) -> (Option<Vec<ImportBinding>>, Option<Vec<String>>) {
    let Some(caps) = re!(r#"^(?:import|export)\s*(.*?)\bfrom\s*["']"#).captures(statement) else {
        return (None, None);
    };
    let clause = &caps[1];
    let clean = re!(r"/\*.*?\*/").replace_all(clause, " ");
    let clean = clean.trim();
    let clean = re!(r"^type\s+").replace(clean, "");
    let has_default = statement.starts_with("import") && re!(r"^[A-Za-z0-9_$]").is_match(&clean);

    let mut bindings: Vec<ImportBinding> = Vec::new();
    let stripped = clean.replace(['{', '}'], "");
    for part in stripped.split(',') {
        let Some(b) = re!(
            r"^(?:type\s+)?([a-zA-Z_$][A-Za-z0-9_$]{0,127}|\*)(?:\s+as\s+([a-zA-Z_$][A-Za-z0-9_$]{0,127}))?$"
        )
        .captures(part.trim()) else {
            continue;
        };
        let original = if has_default && bindings.is_empty() {
            "default".to_string()
        } else {
            b[1].to_string()
        };
        let local = b
            .get(2)
            .map(|m| m.as_str().to_string())
            .unwrap_or_else(|| b[1].to_string());
        bindings.push(ImportBinding {
            original,
            local,
            type_only: None,
        });
    }

    let mut seen = HashSet::new();
    let mut aliases = Vec::new();
    for b in &bindings {
        for s in [&b.original, &b.local] {
            if s != "*" && seen.insert(s.clone()) {
                aliases.push(s.clone());
            }
        }
    }
    (Some(bindings), Some(aliases))
}

fn normalize_roblox_path(expr: &str, aliases: &HashMap<String, String>) -> Option<String> {
    let trimmed = expr.trim();
    if trimmed.is_empty() || trimmed.len() > 240 {
        return None;
    }
    // Strip outer parentheses if any
    let inner = trimmed
        .strip_prefix('(')
        .and_then(|s| s.strip_suffix(')'))
        .unwrap_or(trimmed)
        .trim();
    // Convert game:GetService("Service") -> Service
    let step1 = re!(r#"\bgame\s*:\s*GetService\s*\(\s*["']([A-Za-z_]\w*)["']\s*\)"#)
        .replace_all(inner, "$1");
    // Convert :WaitForChild("Name" [, timeout]) and :FindFirstChild("Name" [, rec]) -> .Name
    let step2 = re!(
        r#"\s*:\s*(?:WaitForChild|FindFirstChild)\s*\(\s*["']([A-Za-z0-9_.-]+)["'](?:\s*,[^)]*)?\s*\)"#
    )
    .replace_all(&step1, ".$1");
    // Convert ["Name"] or ['Name'] -> .Name
    let step3 = re!(r#"\s*\[\s*["']([A-Za-z0-9_.-]+)["']\s*\]"#).replace_all(&step2, ".$1");
    // Collapse whitespace around dots
    let step4 = re!(r"\s*\.\s*").replace_all(step3.trim(), ".");
    let clean = step4.strip_prefix("game.").unwrap_or(&step4);
    let mut parts: Vec<String> = clean
        .split('.')
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string())
        .collect();
    if parts.is_empty()
        || !parts
            .iter()
            .all(|p| re!(r"^[A-Za-z_][A-Za-z0-9_-]*$").is_match(p))
    {
        return None;
    }
    if let Some(first) = parts.first().cloned()
        && let Some(expanded) = aliases.get(&first)
    {
        let mut new_parts: Vec<String> = expanded.split('.').map(|s| s.to_string()).collect();
        new_parts.extend(parts.into_iter().skip(1));
        parts = new_parts;
    }
    Some(parts.join("."))
}

pub fn extract_imports(raw_lines: &[String], file_path: &str) -> Vec<ImportInfo> {
    if is_rust(file_path) {
        let joined = raw_lines.join("\n");
        if let Some(ast_imports) = crate::rust_syntax::extract_rust_imports(&joined) {
            return ast_imports;
        }
    }
    let mut results: Vec<ImportInfo> = Vec::new();
    let is_go = file_path.ends_with(".go");
    let is_py = file_path.ends_with(".py");
    let is_rs = file_path.ends_with(".rs");
    let is_lua = is_lua_like(file_path);
    let is_gd = is_gdscript(file_path);
    let is_c = re!(r"(?i)\.(?:c|cpp|cc|cxx|h|hpp)$").is_match(file_path);
    let is_rb = file_path.ends_with(".rb");
    let is_jvm_or_swift = re!(r"(?i)\.(?:java|kt|swift)$").is_match(file_path);
    let is_cs = file_path.ends_with(".cs");
    let is_php = file_path.ends_with(".php");

    let mut in_go_block = false;
    let mut lua_aliases: HashMap<String, String> = HashMap::new();
    let mut pending_from_line: Option<u32> = None;
    let mut pending_text = String::new();
    let mut pending_reexport = false;

    let clean_lines = strip_comments_keep_strings(raw_lines, file_path);
    for (i, raw_line) in clean_lines.iter().enumerate() {
        let line = slice_utf16(raw_line.trim(), 512);
        if line.is_empty() {
            continue;
        }
        let line_no = (i + 1) as u32;

        if is_lua {
            if line.starts_with("--") {
                continue;
            }
            // Strip trailing `-- ...` comment when outside quotes
            let code_line = if let Some(pos) = line.find("--") {
                let before = &line[..pos];
                let sq = before.bytes().filter(|&b| b == b'\'').count();
                let dq = before.bytes().filter(|&b| b == b'"').count();
                if sq % 2 == 0 && dq % 2 == 0 {
                    before.trim_end()
                } else {
                    line
                }
            } else {
                line
            };
            if let Some(caps) = re!(
                r#"^(?:(?:return\s+)|(?:local\s+([A-Za-z_]\w*)(?:\s*:\s*[^=]+)?\s*=\s*))?require\s*\(\s*["']([^"']{1,200})["']\s*\)(?:\.([A-Za-z_]\w*))?"#
            )
            .captures(code_line)
            {
                let spec = caps[2].to_string();
                let local_var = caps.get(1).map(|m| m.as_str().to_string());
                let member = caps.get(3).map(|m| m.as_str().to_string());
                let (bindings, aliases) = match (local_var, member) {
                    (Some(loc), Some(mem)) => {
                        let mut als = vec![mem.clone()];
                        if loc != mem {
                            als.push(loc.clone());
                        }
                        (
                            Some(vec![ImportBinding {
                                original: mem,
                                local: loc,
                                type_only: None,
                            }]),
                            Some(als),
                        )
                    }
                    (Some(loc), None) => (
                        Some(vec![ImportBinding {
                            original: "*".to_string(),
                            local: loc.clone(),
                            type_only: None,
                        }]),
                        Some(vec![loc]),
                    ),
                    _ => (None, None),
                };
                results.push(ImportInfo {
                    type_only: None,
                    bindings,
                    specifier: spec,
                    line: line_no,
                    reexport: None,
                    aliases,
                    target: None,
                });
                continue;
            }
            if let Some(caps) = re!(
                r"^(?:(?:return\s+)|(?:local\s+([A-Za-z_]\w*)(?:\s*:\s*[^=]+)?\s*=\s*))?require\s*\(\s*([^)]+)\s*\)"
            )
            .captures(code_line)
            {
                // Handle balanced nested parens like require(game:GetService("ReplicatedStorage").Shared.Net)
                let req_start = code_line.find("require").unwrap_or(0);
                let after_req = &code_line[req_start + 7..];
                let mut inner_expr = caps[2].to_string();
                let mut after_close = "";
                if let Some(open_rel) = after_req.find('(') {
                    let bytes = after_req.as_bytes();
                    let mut depth = 0usize;
                    let mut close_idx = None;
                    for (idx, &b) in bytes.iter().enumerate().skip(open_rel) {
                        if b == b'(' {
                            depth += 1;
                        } else if b == b')' {
                            depth -= 1;
                            if depth == 0 {
                                close_idx = Some(idx);
                                break;
                            }
                        }
                    }
                    if let Some(close) = close_idx {
                        inner_expr = after_req[open_rel + 1..close].trim().to_string();
                        after_close = &after_req[close + 1..];
                    }
                }
                if let Some(spec) = normalize_roblox_path(&inner_expr, &lua_aliases) {
                    let local_var = caps.get(1).map(|m| m.as_str().to_string());
                    let member = re!(r"^\.([A-Za-z_]\w*)")
                        .captures(after_close)
                        .map(|c| c[1].to_string());
                    let (bindings, aliases) = match (local_var, member) {
                        (Some(loc), Some(mem)) => {
                            let mut als = vec![mem.clone()];
                            if loc != mem {
                                als.push(loc.clone());
                            }
                            (
                                Some(vec![ImportBinding {
                                    original: mem,
                                    local: loc,
                                    type_only: None,
                                }]),
                                Some(als),
                            )
                        }
                        (Some(loc), None) => (
                            Some(vec![ImportBinding {
                                original: "*".to_string(),
                                local: loc.clone(),
                                type_only: None,
                            }]),
                            Some(vec![loc]),
                        ),
                        _ => (None, None),
                    };
                    results.push(ImportInfo {
                        type_only: None,
                        bindings,
                        specifier: spec,
                        line: line_no,
                        reexport: None,
                        aliases,
                        target: None,
                    });
                    continue;
                }
            }
            // Track Roblox service / folder path aliases for subsequent require(...) calls
            if let Some(caps) =
                re!(r"^local\s+([A-Za-z_]\w*)(?:\s*:\s*[^=]+)?\s*=\s*(.+)$").captures(code_line)
            {
                let rhs = caps[2].trim();
                let is_service_or_instance = rhs.starts_with("script")
                    || rhs.starts_with("game")
                    || rhs.contains(":WaitForChild(")
                    || rhs.contains(":FindFirstChild(")
                    || rhs
                        .split('.')
                        .next()
                        .is_some_and(|head| lua_aliases.contains_key(head));
                if is_service_or_instance
                    && let Some(resolved) = normalize_roblox_path(rhs, &lua_aliases)
                {
                    lua_aliases.insert(caps[1].to_string(), resolved);
                }
            }
            continue;
        }

        if is_gd {
            if line.starts_with('#') {
                continue;
            }
            let code_line = if let Some(pos) = line.find('#') {
                let before = &line[..pos];
                let sq = before.bytes().filter(|&b| b == b'\'').count();
                let dq = before.bytes().filter(|&b| b == b'"').count();
                if sq % 2 == 0 && dq % 2 == 0 {
                    before.trim_end()
                } else {
                    line
                }
            } else {
                line
            };
            if let Some(caps) = re!(r#"^extends\s+["']([^"']{1,200})["']"#).captures(code_line) {
                results.push(ImportInfo {
                    type_only: None,
                    bindings: Some(vec![ImportBinding {
                        original: "*".to_string(),
                        local: "super".to_string(),
                        type_only: None,
                    }]),
                    specifier: caps[1].to_string(),
                    line: line_no,
                    reexport: None,
                    aliases: Some(vec!["super".to_string()]),
                    target: None,
                });
                continue;
            }
            if let Some(caps) = re!(
                r#"^(?:(?:@[A-Za-z_]\w*(?:\([^)]*\))?|onready|static)\s+)*(?:const|var)\s+([A-Za-z_]\w*)(?:\s*:\s*[^=]+)?\s*=\s*(?:ResourceLoader\.)?(?:preload|load)\s*\(\s*["']([^"']{1,200})["']\s*\)"#
            )
            .captures(code_line)
            {
                let local = caps[1].to_string();
                results.push(ImportInfo {
                    type_only: None,
                    bindings: Some(vec![ImportBinding {
                        original: "*".to_string(),
                        local: local.clone(),
                        type_only: None,
                    }]),
                    specifier: caps[2].to_string(),
                    line: line_no,
                    reexport: None,
                    aliases: Some(vec![local]),
                    target: None,
                });
                continue;
            }
            if let Some(caps) =
                re!(r#"\b(?:ResourceLoader\.)?(?:preload|load)\s*\(\s*["']([^"']{1,200})["']\s*\)"#)
                    .captures(code_line)
            {
                results.push(ImportInfo {
                    type_only: None,
                    bindings: None,
                    specifier: caps[1].to_string(),
                    line: line_no,
                    reexport: None,
                    aliases: None,
                    target: None,
                });
            }
            continue;
        }

        if is_c {
            if let Some(caps) = re!(r#"^#include\s+[<"]([^>"]{1,120})[>"]"#).captures(line) {
                results.push(ImportInfo {
                    type_only: None,
                    bindings: None,
                    specifier: caps[1].to_string(),
                    line: line_no,
                    reexport: None,
                    aliases: None,
                    target: None,
                });
            }
            continue;
        }

        if is_rb {
            if let Some(caps) =
                re!(r#"^(?:require_relative|require)\s+["']([^"']{1,120})["']"#).captures(line)
            {
                results.push(ImportInfo {
                    type_only: None,
                    bindings: None,
                    specifier: caps[1].to_string(),
                    line: line_no,
                    reexport: None,
                    aliases: None,
                    target: None,
                });
            }
            continue;
        }

        if is_jvm_or_swift {
            if let Some(caps) = re!(r"^import\s+(?:static\s+)?([\w.*]{1,120})").captures(line) {
                results.push(ImportInfo {
                    type_only: None,
                    bindings: None,
                    specifier: caps[1].to_string(),
                    line: line_no,
                    reexport: None,
                    aliases: None,
                    target: None,
                });
            }
            continue;
        }

        if is_cs {
            if let Some(caps) = re!(r"^using\s+(?:static\s+)?([\w.]{1,120});").captures(line) {
                results.push(ImportInfo {
                    type_only: None,
                    bindings: None,
                    specifier: caps[1].to_string(),
                    line: line_no,
                    reexport: None,
                    aliases: None,
                    target: None,
                });
            }
            continue;
        }

        if is_php {
            if let Some(caps) = re!(
                r#"^(?:use\s+([\w\\]{1,120})|(?:require|include)(?:_once)?\s*\(?\s*["']([^"']{1,120})["'])"#
            )
            .captures(line)
            {
                let spec = caps
                    .get(1)
                    .or_else(|| caps.get(2))
                    .map(|m| m.as_str().to_string())
                    .unwrap_or_default();
                results.push(ImportInfo {
                    type_only: None,
                    bindings: None,
                    specifier: spec,
                    line: line_no,
                    reexport: None,
                    aliases: None,
                    target: None,
                });
            }
            continue;
        }

        if is_go {
            if re!(r"^import\s*\($").is_match(line) {
                in_go_block = true;
                continue;
            }
            if in_go_block {
                if line == ")" {
                    in_go_block = false;
                    continue;
                }
                if let Some(caps) = re!(r#"^(?:([\w.]+)\s+)?"([^"]{1,120})""#).captures(line) {
                    results.push(ImportInfo {
                        type_only: None,
                        bindings: None,
                        specifier: caps[2].to_string(),
                        line: line_no,
                        reexport: None,
                        aliases: caps.get(1).map(|m| vec![m.as_str().to_string()]),
                        target: None,
                    });
                }
                continue;
            }
            if let Some(caps) = re!(r#"^import\s+(?:([\w.]+)\s+)?"([^"]{1,120})""#).captures(line) {
                results.push(ImportInfo {
                    type_only: None,
                    bindings: None,
                    specifier: caps[2].to_string(),
                    line: line_no,
                    reexport: None,
                    aliases: caps.get(1).map(|m| vec![m.as_str().to_string()]),
                    target: None,
                });
            }
            continue;
        }

        if is_py {
            if line.starts_with('#') {
                continue;
            }
            let statement = line.split('#').next().unwrap_or("").trim();
            // Python permits parenthesized from-imports across physical lines.
            // Keep the opening coordinate and never bind a truncated group.
            let mut group = String::new();
            let statement = if statement.starts_with("from ") && statement.contains('(') && !statement.contains(')') {
                group.push_str(statement);
                for next in clean_lines.iter().skip(i + 1).take(64) {
                    let fragment = next.split('#').next().unwrap_or("").trim();
                    if group.len() + fragment.len() > 8192 { break; }
                    group.push(' ');
                    group.push_str(fragment);
                    if fragment.contains(')') { break; }
                }
                if !group.ends_with(')') { continue; }
                group.as_str()
            } else { statement };
            if statement.starts_with("import ") || statement.starts_with("import\t") {
                for item in statement[6..].split(',') {
                    if let Some(caps) =
                        re!(r"^([\w.]{1,120})(?:\s+as\s+(\w+))?$").captures(item.trim())
                    {
                        let spec = caps[1].to_string();
                        let alias = caps.get(2).map(|m| m.as_str().to_string());
                        let local = alias.clone().unwrap_or_else(|| spec.clone());
                        let aliases = alias.map(|a| vec![spec.clone(), a]);
                        results.push(ImportInfo {
                            type_only: None,
                            specifier: spec,
                            line: line_no,
                            reexport: None,
                            aliases,
                            bindings: Some(vec![ImportBinding {
                                original: "*".to_string(),
                                local,
                                type_only: None,
                            }]),
                            target: None,
                        });
                    }
                }
                continue;
            }
            if let Some(caps) = re!(r"^from\s+([\w.]{1,120})\s+import\s*(.+)").captures(statement) {
                let spec = caps[1].to_string();
                let mut aliases: Vec<String> = Vec::new();
                let mut bindings: Vec<ImportBinding> = Vec::new();
                let list = caps[2]
                    .strip_prefix('(')
                    .unwrap_or(&caps[2]);
                let list = list.strip_suffix(')').unwrap_or(list);
                for item in list.split(',') {
                    if let Some(m) = re!(r"^(\w+)(?:\s+as\s+(\w+))?$").captures(item.trim()) {
                        let original = m[1].to_string();
                        let alias = m.get(2).map(|a| a.as_str().to_string());
                        aliases.push(original.clone());
                        if let Some(ref a) = alias {
                            aliases.push(a.clone());
                        }
                        bindings.push(ImportBinding {
                            local: alias.unwrap_or_else(|| original.clone()),
                            original,
                            type_only: None,
                        });
                    }
                }
                results.push(ImportInfo {
                    type_only: None,
                    specifier: spec,
                    line: line_no,
                    reexport: None,
                    aliases: if aliases.is_empty() {
                        None
                    } else {
                        Some(aliases)
                    },
                    bindings: Some(bindings),
                    target: None,
                });
            }
            continue;
        }

        if is_rs {
            if let Some(caps) = re!(r"^(?:pub\s+)?use\s+([\w:*{} ,]{1,120});").captures(line) {
                results.push(ImportInfo {
                    type_only: None,
                    bindings: None,
                    specifier: caps[1].trim().to_string(),
                    line: line_no,
                    reexport: Some(line.starts_with("pub ")),
                    aliases: None,
                    target: None,
                });
            }
            continue;
        }

        // JS/TS multiline import / export ... from
        if let Some(start_line) = pending_from_line {
            let stripped_comment = re!(r"\s+//.*$").replace(line, "");
            pending_text.push(' ');
            pending_text.push_str(&stripped_comment);
            if let Some(end) = re!(r#"\bfrom\s+["']([^"']{1,120})["']"#).captures(&pending_text) {
                let (bindings, aliases) = extract_bindings(&pending_text);
                results.push(ImportInfo {
                    type_only: None,
                    bindings,
                    specifier: end[1].to_string(),
                    line: start_line,
                    reexport: Some(pending_reexport),
                    aliases,
                    target: None,
                });
                pending_from_line = None;
                pending_text.clear();
            } else if pending_text.len() > 1024 || re!(r";\s*$").is_match(line) {
                pending_from_line = None;
                pending_text.clear();
            }
            continue;
        }

        if re!(r"^(?:import|export)\s+(?:[A-Za-z0-9_$]+,\s*)?(?:type\s+)?\{[^}]*$").is_match(line) {
            pending_from_line = Some(line_no);
            pending_text = re!(r"\s+//.*$").replace(line, "").to_string();
            pending_reexport = line.starts_with("export");
            continue;
        }

        if let Some(caps) =
            re!(r#"^(import|export)\s*(?:[^"']*?\bfrom\s*)?["']([^"']{1,120})["']"#).captures(line)
        {
            let (bindings, aliases) = extract_bindings(line);
            results.push(ImportInfo {
                type_only: None,
                bindings,
                specifier: caps[2].to_string(),
                line: line_no,
                reexport: Some(&caps[1] == "export"),
                aliases,
                target: None,
            });
            continue;
        }

        if let Some(caps) = re!(r#"\b(?:import|require)\(\s*["']([^"']{1,120})["']\s*\)"#).captures(line) {
            results.push(ImportInfo {
                type_only: None,
                bindings: None,
                specifier: caps[1].to_string(),
                line: line_no,
                reexport: None,
                aliases: None,
                target: None,
            });
        }
    }

    results
}

/// Complete single-call Rust port of the non-TS branch of `src/graph.ts:parseFile`.
mod parsed;

pub fn parse_non_ts_file(file: &str, lines: &[String], content: &str) -> ParseResult {
    if is_rust(file) {
        return crate::rust_syntax::parse_rust(file, content);
    }
    parsed::parse(file, content, lines).unwrap_or_else(|| scan_lines(file, lines, content))
}

pub(crate) fn scan_lines(file: &str, lines: &[String], content: &str) -> ParseResult {
    let stripped = strip_comments_and_strings(content, file);
    let mut decls: Vec<DeclEntry> = Vec::new();
    let imports = extract_imports(lines, file);
    let import_lines: HashSet<usize> = imports.iter().map(|imp| (imp.line - 1) as usize).collect();
    let mut symbols: Vec<SymbolInfo> = Vec::new();
    let mut calls: Vec<CallInfo> = Vec::new();
    let mut stack: Vec<(String, usize)> = Vec::new();
    let mut mentions: HashMap<String, usize> = HashMap::new();

    let python = file.ends_with(".py");
    let is_lua = is_lua_like(file);
    let is_gd = is_gdscript(file);
    let indent_scope = python || is_gd || is_lua || re!(r"(?i)\.(?:rb|exs?)$").is_match(file);
    let mut level: usize = 0;
    let mut pending = String::new();
    let mut incomplete = false;

    let callable = re!(r"^(function|method|func|fn|def)$");
    let skip = re!(
        r"^(async|if|for|while|switch|catch|return|super|function|class|with|do|else|new|typeof|delete|throw|await|yield|import|require)$"
    );
    let lua_skip = re!(r"^(elseif|until|not|and|or)$");
    let gd_skip = re!(r"^(elif|not|and|or|preload|load)$");
    let expr_re = re!(r"\$\{([^}]{1,512})\}");
    let word_re = re!(r"[A-Za-z0-9_$]+");
    let token_re = re!(r"[{}]|\b([a-zA-Z_$][A-Za-z0-9_$]{0,63})\s*\(");
    let fn_init_re = re!(r"=\s*(?:async\s*)?(?:function\b|(?:\([^)]*\)|[A-Za-z0-9_$]+)\s*=>)");
    let fn_before_re = re!(r"\bfunction\s*\*?\s*$");
    let recv_re = re!(r"([A-Za-z0-9_$]+)\??\.$");
    let lua_recv_re = re!(r"([A-Za-z0-9_$]+)[.:]$");
    let end_pending_re = re!(r"=>|;\s*$");

    for (i, raw) in lines.iter().enumerate() {
        if decls.len() + calls.len() >= 16384 {
            incomplete = true;
            break;
        }
        let masked = stripped.get(i).map(|s| s.as_str()).unwrap_or("");
        let masked_trimmed = masked.trim_start();
        if masked_trimmed.encode_utf16().count() > 4096 {
            incomplete = true;
        }
        let text = slice_utf16(masked_trimmed, 4096);
        for cap in expr_re.captures_iter(raw) {
            for w in word_re.find_iter(&cap[1]) {
                *mentions.entry(w.as_str().to_string()).or_insert(0) += 1;
            }
        }
        if text.is_empty() || import_lines.contains(&i) {
            continue;
        }
        let indent = masked.encode_utf16().count() - masked_trimmed.encode_utf16().count();
        if indent_scope {
            while stack.last().is_some_and(|(_, lvl)| indent <= *lvl) {
                stack.pop();
            }
        }
        let next_vec: Vec<String> = lines
            .iter()
            .skip(i + 1)
            .take(3)
            .map(|s| slice_utf16(s.trim(), 200).to_string())
            .collect();
        let next0 = next_vec.first().map(|s| s.as_str());
        let raw_trimmed = slice_utf16(raw.trim(), 4096);
        let decl = match_decl(raw, raw_trimmed, next0, file, Some(&next_vec));
        if let Some(ref d) = decl {
            decls.push(DeclEntry {
                line: i as u32,
                decl: d.clone(),
            });
        }
        for w in word_re.find_iter(text) {
            *mentions.entry(w.as_str().to_string()).or_insert(0) += 1;
        }
        if let Some(ref d) = decl {
            let is_fn = callable.is_match(&d.kind)
                || (matches!(d.kind.as_str(), "const" | "let" | "var") && fn_init_re.is_match(text));
            if is_fn {
                let aliases = if is_lua && let Some(dot) = d.name.rfind('.') {
                    Some(vec![d.name[dot + 1..].to_string()])
                } else {
                    None
                };
                symbols.push(SymbolInfo {
                    return_type: None,
                    static_member: None,
                    end: None,
                    name: d.name.clone(),
                    kind: Some(d.kind.clone()),
                    line: (i + 1) as u32,
                    exported: d.exported,
                    default: re!(r"^export\s+default\b").is_match(text),
                    named_export: None,
                    referenced: d.kind == "method",
                    aliases,
                    test: None,
                });
                if indent_scope {
                    stack.push((d.name.clone(), indent));
                } else {
                    pending = d.name.clone();
                }
            }
        }
        let start_byte = decl
            .as_ref()
            .map(|d| declaration_call_start_bytes(text, d))
            .unwrap_or(0);
        for cap in token_re.captures_iter(text) {
            let m0 = cap.get(0).unwrap();
            let s0 = m0.as_str();
            if s0 == "{" {
                if !pending.is_empty() && !python {
                    stack.push((std::mem::take(&mut pending), level));
                }
                level += 1;
            } else if s0 == "}" {
                level = level.saturating_sub(1);
                if !indent_scope {
                    while stack.last().is_some_and(|(_, lvl)| *lvl >= level) {
                        stack.pop();
                    }
                }
            } else if m0.start() >= start_byte {
                let name = &cap[1];
                if skip.is_match(name)
                    || (is_lua && lua_skip.is_match(name))
                    || (is_gd && gd_skip.is_match(name))
                {
                    continue;
                }
                let before = &text[..m0.start()];
                if fn_before_re.is_match(before) {
                    continue;
                }
                let receiver = if is_lua {
                    lua_recv_re
                        .captures(before)
                        .map(|c| c[1].to_string())
                        .or_else(|| {
                            (before.ends_with('.') || before.ends_with(':'))
                                .then(|| "?".to_string())
                        })
                } else {
                    recv_re
                        .captures(before)
                        .map(|c| c[1].to_string())
                        .or_else(|| before.ends_with('.').then(|| "?".to_string()))
                };
                let owner = if !pending.is_empty() {
                    pending.clone()
                } else {
                    stack
                        .last()
                        .map(|(n, _)| n.clone())
                        .unwrap_or_else(|| "<module>".to_string())
                };
                calls.push(CallInfo {
                    event: None,
                    factory: None,
                    annotated: None,
                    static_access: None,
                    class_name: None,
                    property_path: None,
                    name: name.to_string(),
                    line: (i + 1) as u32,
                    col: (indent + byte_to_utf16(text, m0.start()) + 1) as u32,
                    owner,
                    receiver,
                    local: None,
                    reference: None,
                    construct: None,
                });
            }
        }
        if !pending.is_empty() && end_pending_re.is_match(text) {
            pending.clear();
        }
    }

    if is_lua || is_gd {
        let sym_names: HashSet<String> = symbols.iter().map(|s| s.name.clone()).collect();
        for c in &mut calls {
            if c.local.is_some() {
                continue;
            }
            let Some(recv) = c.receiver.as_deref() else {
                continue;
            };
            if is_gd && recv == "self" && sym_names.contains(&c.name) {
                c.local = Some(c.name.clone());
            } else if is_lua {
                if recv == "self" {
                    if let Some(dot) = c.owner.rfind('.') {
                        let candidate = format!("{}.{}", &c.owner[..dot], c.name);
                        if sym_names.contains(&candidate) {
                            c.local = Some(candidate);
                            continue;
                        }
                    }
                    let mut matching = symbols.iter().filter(|s| {
                        s.name == c.name
                            || s.name
                                .rsplit_once('.')
                                .is_some_and(|(_, tail)| tail == c.name)
                    });
                    if let (Some(first), None) = (matching.next(), matching.next()) {
                        c.local = Some(first.name.clone());
                    }
                } else {
                    let qualified = format!("{recv}.{}", c.name);
                    if sym_names.contains(&qualified) {
                        c.local = Some(qualified);
                    }
                }
            }
        }
    }

    for s in &mut symbols {
        if mentions.get(&s.name).copied().unwrap_or(0) > 1
            || (is_lua
                && s.name
                    .rsplit_once('.')
                    .is_some_and(|(_, tail)| mentions.get(tail).copied().unwrap_or(0) > 1))
        {
            s.referenced = true;
        }
    }

    ParseResult {
        decls,
        graph: GraphFile {
            providers: Vec::new(),
            instances: Vec::new(),
            classes: None,
            default_class: None,
            file: file.to_string(),
            symbols,
            calls,
            imports,
        },
        incomplete,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tokenize_and_score() {
        assert_eq!(tokenize("loadCartoConfig"), vec!["load", "carto", "config"]);
        assert_eq!(tokenize("HTTPServer"), vec!["http", "server"]);
        assert_eq!(score_term("carto", "loadCartoConfig", "auto"), 3.0);
        assert_eq!(score_term("lcg", "loadCartoConfig", "fuzzy"), 0.5);
    }

    #[test]
    fn python_multiline_imports() {
        let lines = ["from .api import (", "    save as write, # comment", "    load,", ")"].map(String::from);
        let imports = extract_imports(&lines, "app.py");
        assert_eq!(imports[0].line, 1);
        let bindings = imports[0].bindings.as_ref().unwrap();
        assert_eq!(bindings.len(), 2);
        assert_eq!(bindings[0].local, "write");
        assert_eq!(bindings[1].original, "load");
        assert!(extract_imports(&lines[..3], "app.py").is_empty());
    }

    #[test]
    fn python_multi_alias_and_group_imports() {
        let lines: Vec<String> = vec![
            "import first as a, second as b # trailing as c".into(),
            "from api import (read, save as write)".into(),
        ];
        let imps = extract_imports(&lines, "main.py");
        assert_eq!(imps.len(), 3);
        assert_eq!(imps[0].specifier, "first");
        assert_eq!(imps[1].specifier, "second");
        assert_eq!(imps[2].specifier, "api");
        assert_eq!(imps[2].bindings.as_ref().unwrap().len(), 2);
    }

    #[test]
    fn rust_and_go_decls() {
        let r = match_decl(
            "pub unsafe extern \"C\" fn start() {}",
            "pub unsafe extern \"C\" fn start() {}",
            None,
            "api.rs",
            None,
        )
        .unwrap();
        assert_eq!(r.name, "start");
        assert_eq!(r.kind, "fn");
        assert!(r.exported);

        let g = match_decl(
            "func(s *Store)Save() {}",
            "func(s *Store)Save() {}",
            None,
            "api.go",
            None,
        )
        .unwrap();
        assert_eq!(g.name, "Save");
        assert!(g.exported);
    }

    #[test]
    fn luau_decls_comments_and_imports() {
        let src = "\
local ReplicatedStorage = game:GetService(\"ReplicatedStorage\")
local Shared = ReplicatedStorage:WaitForChild(\"Shared\")
local Net = require(Shared.Net)
local Combat = require(script.Parent.Combat)
local apply = require(\"./Damage\").ApplyDamage

export type PlayerState = { hp: number }
local MAX_HP = 100

--[[
function fakeInBlockComment()
    Combat.ApplyDamage(1)
end
]]
local function clamp(x: number): number
    return x // 2 -- floor division must not be treated as comment
end

function Player:TakeDamage(amount: number)
    local d = clamp(amount)
    Combat.ApplyDamage(d)
    Net.Send(d)
    self:Die()
end

function Player:Die()
end
";
        let lines: Vec<String> = src.lines().map(String::from).collect();
        let parsed = parse_non_ts_file("src/Player.luau", &lines, src);
        let decl_names: Vec<(&str, &str, bool)> = parsed
            .decls
            .iter()
            .map(|d| (d.decl.kind.as_str(), d.decl.name.as_str(), d.decl.exported))
            .collect();
        assert!(decl_names.contains(&("type", "PlayerState", true)));
        assert!(decl_names.contains(&("const", "MAX_HP", false)));
        assert!(decl_names.contains(&("function", "clamp", false)));
        assert!(decl_names.contains(&("function", "Player.TakeDamage", true)));
        assert!(decl_names.contains(&("function", "Player.Die", true)));
        assert!(!decl_names.iter().any(|(_, n, _)| *n == "fakeInBlockComment"));

        let specs: Vec<&str> = parsed
            .graph
            .imports
            .iter()
            .map(|i| i.specifier.as_str())
            .collect();
        assert_eq!(
            specs,
            vec!["ReplicatedStorage.Shared.Net", "script.Parent.Combat", "./Damage"]
        );
        assert_eq!(
            parsed.graph.imports[2].bindings.as_ref().unwrap()[0].original,
            "ApplyDamage"
        );
        assert_eq!(
            parsed.graph.imports[2].bindings.as_ref().unwrap()[0].local,
            "apply"
        );
        assert!(parsed.graph.calls.iter().any(|c| {
            c.name == "Die"
                && c.owner == "Player.TakeDamage"
                && c.local.as_deref() == Some("Player.Die")
        }));
    }

    #[test]
    fn gdscript_decls_comments_and_imports() {
        let src = "\
class_name Player extends CharacterBody2D
extends \"res://scripts/entity.gd\"
const Combat = preload(\"res://scripts/combat.gd\")
var helper = load(\"./helper.gd\")

signal health_changed(new_hp: int)
enum State { IDLE, RUN }
const MAX_HP: int = 100
@export var speed: float = 300.0

\"\"\"
func fake_in_docstring():
    Combat.apply_damage(1)
\"\"\"

@rpc(\"any_peer\") func sync_pos(p: Vector2) -> void:
    self.take_damage(5)

func take_damage(amount: int) -> void:
    Combat.apply_damage(amount)
    super.take_damage(amount)

func _ready() -> void:
    pass
";
        let lines: Vec<String> = src.lines().map(String::from).collect();
        let parsed = parse_non_ts_file("scripts/player.gd", &lines, src);
        let decl_names: Vec<(&str, &str, bool)> = parsed
            .decls
            .iter()
            .map(|d| (d.decl.kind.as_str(), d.decl.name.as_str(), d.decl.exported))
            .collect();
        assert!(decl_names.contains(&("class", "Player", true)));
        assert!(decl_names.contains(&("signal", "health_changed", true)));
        assert!(decl_names.contains(&("enum", "State", true)));
        assert!(decl_names.contains(&("const", "MAX_HP", true)));
        assert!(decl_names.contains(&("var", "speed", true)));
        assert!(decl_names.contains(&("func", "sync_pos", true)));
        assert!(decl_names.contains(&("func", "take_damage", true)));
        assert!(decl_names.contains(&("func", "_ready", false)));
        assert!(!decl_names.iter().any(|(_, n, _)| *n == "fake_in_docstring"));

        let specs: Vec<&str> = parsed
            .graph
            .imports
            .iter()
            .map(|i| i.specifier.as_str())
            .collect();
        assert_eq!(
            specs,
            vec!["res://scripts/entity.gd", "res://scripts/combat.gd", "./helper.gd"]
        );
        assert!(parsed.graph.calls.iter().any(|c| {
            c.name == "take_damage"
                && c.owner == "sync_pos"
                && c.local.as_deref() == Some("take_damage")
        }));
        assert!(parsed.graph.calls.iter().any(|c| {
            c.name == "take_damage"
                && c.owner == "take_damage"
                && c.receiver.as_deref() == Some("super")
        }));
    }

    #[test]
    fn rust_lifetimes_are_not_corrupted_as_char_literals() {
        let src = "pub fn borrow<'a>(input: &'a str, label: &'static str) -> &'a str {\n    let ch = 'x';\n    let esc = '\\n';\n    helper(input, label)\n}\n";
        let lines: Vec<String> = src.lines().map(String::from).collect();
        let parsed = parse_non_ts_file("src/lib.rs", &lines, src);
        assert!(parsed
            .decls
            .iter()
            .any(|d| d.decl.name == "borrow" && d.decl.exported));
        assert!(parsed
            .graph
            .calls
            .iter()
            .any(|c| c.name == "helper" && c.owner == "borrow"));
    }

    #[test]
    fn multiline_comments_do_not_produce_fake_imports() {
        let py = "\"\"\"\nimport fake_doc_mod\nfrom fake_pkg import ghost\n\"\"\"\nimport real_mod\n";
        let py_lines: Vec<String> = py.lines().map(String::from).collect();
        let py_imports = extract_imports(&py_lines, "app.py");
        let py_specs: Vec<&str> = py_imports.iter().map(|i| i.specifier.as_str()).collect();
        assert_eq!(py_specs, vec!["real_mod"]);

        let rs = "/*\nuse crate::fake_mod::Ghost;\n*/\nuse crate::real_mod::Real;\n";
        let rs_lines: Vec<String> = rs.lines().map(String::from).collect();
        let rs_imports = extract_imports(&rs_lines, "src/main.rs");
        let rs_specs: Vec<&str> = rs_imports.iter().map(|i| i.specifier.as_str()).collect();
        assert_eq!(rs_specs, vec!["crate::real_mod"]);
        assert_eq!(
            rs_imports[0]
                .bindings
                .as_ref()
                .map(|bs| bs.iter().map(|b| (b.original.as_str(), b.local.as_str())).collect::<Vec<_>>()),
            Some(vec![("Real", "Real")])
        );
    }
}
