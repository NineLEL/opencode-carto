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
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CallInfo {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub static_access: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub class_name: Option<String>,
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
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent: Option<String>,
    pub exports: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GraphFile {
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

pub fn concept_score(terms: &[String], name: &str, lines: &[String], line: usize) -> u32 {
    let tokens: HashSet<String> = tokenize(name).into_iter().collect();
    let mut docs: Vec<&str> = Vec::new();
    let start = line.saturating_sub(6);
    for i in (start..line).rev() {
        let Some(raw) = lines.get(i) else {
            continue;
        };
        let comment = slice_utf16(raw.trim(), 256);
        if !(comment.starts_with("//")
            || comment.starts_with("/*")
            || comment.starts_with('*')
            || comment.starts_with('#')
            || comment.starts_with("--"))
        {
            break;
        }
        docs.push(comment);
    }
    let words: HashSet<String> = tokenize(&docs.join(" ")).into_iter().collect();
    let mut score = 0u32;
    for term in terms {
        if words.contains(term) {
            score += 1;
        }
        if CONCEPTS.iter().any(|group| {
            group.contains(&term.as_str()) && group.iter().any(|t| tokens.contains(*t))
        }) {
            score += 2;
        }
    }
    score
}

pub fn strip_comments_and_strings(source: &str, file_path: &str) -> Vec<String> {
    let use_hash = re!(r"(?i)\.(?:py|rb|exs?|sh|toml|yml|yaml|r)$").is_match(file_path);
    let use_slash =
        re!(r"(?i)\.(?:[cm]?[jt]sx?|go|rs|java|kt|php|c|cpp|h|hpp|cs|swift)$").is_match(file_path)
            || !use_hash;
    let is_lua = file_path.ends_with(".lua");

    let mut out: Vec<String> = Vec::new();
    let mut cur = String::new();
    let bytes = source.as_bytes();
    let mut i = 0usize;
    let mut in_block = false;
    let mut quote: Option<u8> = None;
    let mut triple: Option<&'static [u8; 3]> = None;

    while i < bytes.len() {
        let ch = bytes[i];
        let next = bytes.get(i + 1).copied();
        if ch == b'\n' {
            out.push(std::mem::take(&mut cur));
            if matches!(quote, Some(b'\'' | b'"')) {
                quote = None;
            }
            i += 1;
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
        if (use_slash && ch == b'/' && next == Some(b'/'))
            || (is_lua && ch == b'-' && next == Some(b'-'))
        {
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
    let exported_prefix = re!(r"^\s*(?:export\b|pub(?:\([^)]*\))?\s+|public\s+)").is_match(raw);

    let extra = if file_path.ends_with(".lua") {
        re!(r"^(local\s+)?function\s+([\w.:]+)").captures(line)
    } else if file_path.ends_with(".ex") || file_path.ends_with(".exs") {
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
    let Some(rel_name) = line[receiver_end..].find(&decl.name) else {
        return line.len();
    };
    let name_pos = receiver_end + rel_name;
    let after_name = name_pos + decl.name.len();
    let Some(rel_open) = line[after_name..].find('(') else {
        return line.len();
    };
    let open = after_name + rel_open;
    let bytes = line.as_bytes();
    let mut depth = 1usize;
    let body_ch = if decl.kind == "def" { b':' } else { b'{' };
    for i in (open + 1)..bytes.len() {
        if bytes[i] == b'(' {
            depth += 1;
        } else if bytes[i] == b')' {
            depth -= 1;
            if depth == 0 {
                return line[i + 1..]
                    .find(body_ch as char)
                    .map(|rel| i + 1 + rel + 1)
                    .unwrap_or(line.len());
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

pub fn extract_imports(raw_lines: &[String], file_path: &str) -> Vec<ImportInfo> {
    let mut results: Vec<ImportInfo> = Vec::new();
    let is_go = file_path.ends_with(".go");
    let is_py = file_path.ends_with(".py");
    let is_rs = file_path.ends_with(".rs");
    let is_c = re!(r"(?i)\.(?:c|cpp|cc|cxx|h|hpp)$").is_match(file_path);
    let is_rb = file_path.ends_with(".rb");
    let is_jvm_or_swift = re!(r"(?i)\.(?:java|kt|swift)$").is_match(file_path);
    let is_cs = file_path.ends_with(".cs");
    let is_php = file_path.ends_with(".php");

    let mut in_go_block = false;
    let mut pending_from_line: Option<u32> = None;
    let mut pending_text = String::new();
    let mut pending_reexport = false;

    for (i, raw_line) in raw_lines.iter().enumerate() {
        let line = slice_utf16(raw_line.trim(), 512);
        if line.is_empty()
            || line.starts_with("//")
            || line.starts_with("/*")
            || line.starts_with('*')
        {
            continue;
        }
        let line_no = (i + 1) as u32;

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
pub fn parse_non_ts_file(file: &str, lines: &[String], content: &str) -> ParseResult {
    let stripped = strip_comments_and_strings(content, file);
    let mut decls: Vec<DeclEntry> = Vec::new();
    let imports = extract_imports(lines, file);
    let import_lines: HashSet<usize> = imports.iter().map(|imp| (imp.line - 1) as usize).collect();
    let mut symbols: Vec<SymbolInfo> = Vec::new();
    let mut calls: Vec<CallInfo> = Vec::new();
    let mut stack: Vec<(String, usize)> = Vec::new();
    let mut mentions: HashMap<String, usize> = HashMap::new();

    let python = file.ends_with(".py");
    let indent_scope = python || re!(r"\.(?:lua|rb|exs?)$").is_match(file);
    let mut level: usize = 0;
    let mut pending = String::new();
    let mut incomplete = false;

    let callable = re!(r"^(function|method|func|fn|def)$");
    let skip = re!(
        r"^(async|if|for|while|switch|catch|return|super|function|class|with|do|else|new|typeof|delete|throw|await|yield|import|require)$"
    );
    let expr_re = re!(r"\$\{([^}]{1,512})\}");
    let word_re = re!(r"[A-Za-z0-9_$]+");
    let token_re = re!(r"[{}]|\b([a-zA-Z_$][A-Za-z0-9_$]{0,63})\s*\(");
    let fn_init_re = re!(r"=\s*(?:async\s*)?(?:function\b|(?:\([^)]*\)|[A-Za-z0-9_$]+)\s*=>)");
    let fn_before_re = re!(r"\bfunction\s*\*?\s*$");
    let recv_re = re!(r"([A-Za-z0-9_$]+)\??\.$");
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
                symbols.push(SymbolInfo {
                    static_member: None,
                    end: None,
                    name: d.name.clone(),
                    kind: Some(d.kind.clone()),
                    line: (i + 1) as u32,
                    exported: d.exported,
                    default: re!(r"^export\s+default\b").is_match(text),
                    named_export: None,
                    referenced: d.kind == "method",
                    aliases: None,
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
                if skip.is_match(name) {
                    continue;
                }
                let before = &text[..m0.start()];
                if fn_before_re.is_match(before) {
                    continue;
                }
                let receiver = recv_re
                    .captures(before)
                    .map(|c| c[1].to_string())
                    .or_else(|| before.ends_with('.').then(|| "?".to_string()));
                let owner = if !pending.is_empty() {
                    pending.clone()
                } else {
                    stack
                        .last()
                        .map(|(n, _)| n.clone())
                        .unwrap_or_else(|| "<module>".to_string())
                };
                calls.push(CallInfo {
                    static_access: None,
                    class_name: None,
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

    for s in &mut symbols {
        if mentions.get(&s.name).copied().unwrap_or(0) > 1 {
            s.referenced = true;
        }
    }

    ParseResult {
        decls,
        graph: GraphFile {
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
}
