use carto_core::{
    frameworks::{self, FrameworkHit},
    glob::{self, CompiledGlob, IgnoreRule},
    scan::{self, DeclInfo, ImportInfo, ParseResult},
    syntax,
};
use napi_derive::napi;

#[napi]
pub fn is_typescript_like(file_path: String) -> bool {
    scan::is_typescript_like(&file_path)
}

#[napi]
pub fn tokenize(text: String) -> Vec<String> {
    scan::tokenize(&text)
}

#[napi]
pub fn score_term(term: String, text: String, mode: String) -> f64 {
    scan::score_term(&term, &text, &mode)
}

#[napi]
pub fn concept_score(terms: Vec<String>, name: String, lines: Vec<String>, line: u32) -> u32 {
    scan::concept_score(&terms, &name, &lines, line as usize)
}

#[napi]
pub fn strip_comments_and_strings(source: String, file_path: String) -> Vec<String> {
    scan::strip_comments_and_strings(&source, &file_path)
}

#[napi]
pub fn compact_signature(
    raw: String,
    next_line: Option<String>,
    next_lines: Option<Vec<String>>,
) -> String {
    scan::compact_signature(&raw, next_line.as_deref(), next_lines.as_deref())
}

#[napi]
pub fn match_decl(
    raw: String,
    line: String,
    next_line: Option<String>,
    file_path: Option<String>,
    next_lines: Option<Vec<String>>,
) -> napi::Result<Option<serde_json::Value>> {
    let out: Option<DeclInfo> = scan::match_decl(
        &raw,
        &line,
        next_line.as_deref(),
        file_path.as_deref().unwrap_or(""),
        next_lines.as_deref(),
    );
    out.map(serde_json::to_value)
        .transpose()
        .map_err(|e| napi::Error::from_reason(e.to_string()))
}

#[napi]
pub fn declaration_call_start(line: String, decl: serde_json::Value) -> napi::Result<u32> {
    let decl: DeclInfo =
        serde_json::from_value(decl).map_err(|e| napi::Error::from_reason(e.to_string()))?;
    Ok(scan::declaration_call_start(&line, &decl))
}

#[napi]
pub fn extract_imports(
    raw_lines: Vec<String>,
    file_path: String,
) -> napi::Result<serde_json::Value> {
    let imports: Vec<ImportInfo> = scan::extract_imports(&raw_lines, &file_path);
    serde_json::to_value(imports).map_err(|e| napi::Error::from_reason(e.to_string()))
}

#[napi]
pub fn parse_typescript(file: String, text: String) -> napi::Result<serde_json::Value> {
    let result: ParseResult = syntax::parse_typescript(&file, &text);
    serde_json::to_value(result).map_err(|e| napi::Error::from_reason(e.to_string()))
}

#[napi]
pub fn parse_non_ts_file(
    file: String,
    lines: Vec<String>,
    content: String,
) -> napi::Result<serde_json::Value> {
    let result: ParseResult = scan::parse_non_ts_file(&file, &lines, &content);
    serde_json::to_value(result).map_err(|e| napi::Error::from_reason(e.to_string()))
}

#[napi]
pub fn detect_framework_hits(
    file_path: String,
    raw_lines: Vec<String>,
    mode: String,
) -> napi::Result<serde_json::Value> {
    let hits: Vec<FrameworkHit> = frameworks::detect_framework_hits(&file_path, &raw_lines, &mode);
    serde_json::to_value(hits).map_err(|e| napi::Error::from_reason(e.to_string()))
}

#[napi]
pub fn compile_glob(pattern: String) -> napi::Result<Option<serde_json::Value>> {
    let out: Option<CompiledGlob> = glob::compile_glob(&pattern);
    out.map(serde_json::to_value)
        .transpose()
        .map_err(|e| napi::Error::from_reason(e.to_string()))
}

#[napi]
pub fn parse_ignore_line(raw: String, prefix: String) -> napi::Result<Option<serde_json::Value>> {
    let out: Option<IgnoreRule> = glob::parse_ignore_line(&raw, &prefix);
    out.map(serde_json::to_value)
        .transpose()
        .map_err(|e| napi::Error::from_reason(e.to_string()))
}

#[napi]
pub fn is_ignored_by_rules(
    rules: serde_json::Value,
    rel_path: String,
    directory: bool,
) -> napi::Result<bool> {
    let rules: Vec<IgnoreRule> =
        serde_json::from_value(rules).map_err(|e| napi::Error::from_reason(e.to_string()))?;
    Ok(glob::is_ignored_by_rules(&rules, &rel_path, directory))
}

#[napi]
pub fn matches_globs(
    globs: serde_json::Value,
    rel_path: String,
    directory: bool,
) -> napi::Result<bool> {
    let globs: Vec<CompiledGlob> =
        serde_json::from_value(globs).map_err(|e| napi::Error::from_reason(e.to_string()))?;
    Ok(glob::matches_globs(&globs, &rel_path, directory))
}

#[napi]
pub fn normalize_posix(path: String) -> String {
    glob::normalize_posix(&path)
}
