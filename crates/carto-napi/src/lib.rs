use carto_core::{
    budget::{self, PresetSpec},
    frameworks::{self, FrameworkHit},
    glob::{self, CompiledGlob, IgnoreRule},
    graph::{self, AnalyzeOptions},
    modules::{self, GraphHit},
    questions::{self, AmbiguityInput},
    scan::{self, DeclInfo, GraphFile, ImportInfo, ParseResult},
    semantic, syntax,
};
use napi::bindgen_prelude::Function;
use napi_derive::napi;
use serde_json::{Map, Value};
use std::collections::{HashMap, HashSet};

fn memoized_matcher<'a>(
    matches_fn: Function<'a, String, bool>,
) -> impl FnMut(&str) -> bool + 'a {
    let mut cache: HashMap<String, bool> = HashMap::new();
    move |s: &str| {
        if let Some(&v) = cache.get(s) {
            return v;
        }
        let v = matches_fn.call(s.to_string()).unwrap_or(false);
        cache.insert(s.to_string(), v);
        v
    }
}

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
) -> napi::Result<Option<Value>> {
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
pub fn declaration_call_start(line: String, decl: Value) -> napi::Result<u32> {
    let decl: DeclInfo =
        serde_json::from_value(decl).map_err(|e| napi::Error::from_reason(e.to_string()))?;
    Ok(scan::declaration_call_start(&line, &decl))
}

#[napi]
pub fn extract_imports(raw_lines: Vec<String>, file_path: String) -> napi::Result<Value> {
    let imports: Vec<ImportInfo> = scan::extract_imports(&raw_lines, &file_path);
    serde_json::to_value(imports).map_err(|e| napi::Error::from_reason(e.to_string()))
}

#[napi]
pub fn parse_typescript(file: String, text: String) -> napi::Result<Value> {
    let result: ParseResult = syntax::parse_typescript(&file, &text);
    serde_json::to_value(result).map_err(|e| napi::Error::from_reason(e.to_string()))
}

#[napi]
pub fn parse_non_ts_file(
    file: String,
    lines: Vec<String>,
    content: String,
) -> napi::Result<Value> {
    let result: ParseResult = scan::parse_non_ts_file(&file, &lines, &content);
    serde_json::to_value(result).map_err(|e| napi::Error::from_reason(e.to_string()))
}

#[napi]
pub fn detect_framework_hits(
    file_path: String,
    raw_lines: Vec<String>,
    mode: String,
) -> napi::Result<Value> {
    let hits: Vec<FrameworkHit> = frameworks::detect_framework_hits(&file_path, &raw_lines, &mode);
    serde_json::to_value(hits).map_err(|e| napi::Error::from_reason(e.to_string()))
}

#[napi]
pub fn compile_glob(pattern: String) -> napi::Result<Option<Value>> {
    let out: Option<CompiledGlob> = glob::compile_glob(&pattern);
    out.map(serde_json::to_value)
        .transpose()
        .map_err(|e| napi::Error::from_reason(e.to_string()))
}

#[napi]
pub fn parse_ignore_line(raw: String, prefix: String) -> napi::Result<Option<Value>> {
    let out: Option<IgnoreRule> = glob::parse_ignore_line(&raw, &prefix);
    out.map(serde_json::to_value)
        .transpose()
        .map_err(|e| napi::Error::from_reason(e.to_string()))
}

#[napi]
pub fn is_ignored_by_rules(rules: Value, rel_path: String, directory: bool) -> napi::Result<bool> {
    let rules: Vec<IgnoreRule> =
        serde_json::from_value(rules).map_err(|e| napi::Error::from_reason(e.to_string()))?;
    Ok(glob::is_ignored_by_rules(&rules, &rel_path, directory))
}

#[napi]
pub fn matches_globs(globs: Value, rel_path: String, directory: bool) -> napi::Result<bool> {
    let globs: Vec<CompiledGlob> =
        serde_json::from_value(globs).map_err(|e| napi::Error::from_reason(e.to_string()))?;
    Ok(glob::matches_globs(&globs, &rel_path, directory))
}

#[napi]
pub fn normalize_posix(path: String) -> String {
    glob::normalize_posix(&path)
}

// --- Phase 2: budget, modules, graph, questions, semantic ---

#[napi]
pub fn resolve_preset(preset: Option<String>) -> napi::Result<Value> {
    let spec: PresetSpec = budget::resolve_preset(preset.as_deref());
    serde_json::to_value(spec).map_err(|e| napi::Error::from_reason(e.to_string()))
}

#[napi]
pub fn slice_utf8(text: String, max_bytes: i64) -> String {
    budget::slice_utf8(&text, max_bytes)
}

#[napi]
pub fn compact_rows(rows: Vec<String>) -> Vec<String> {
    budget::compact_rows(&rows)
}

#[napi]
pub fn module_report(
    files: Value,
    intent: String,
    matches_fn: Function<String, bool>,
    all: bool,
    depth: u32,
    target_file: Option<String>,
    to: Option<String>,
) -> napi::Result<Value> {
    let files: Vec<GraphFile> =
        serde_json::from_value(files).map_err(|e| napi::Error::from_reason(e.to_string()))?;
    let hits: Vec<GraphHit> = modules::module_report(
        &files,
        &intent,
        memoized_matcher(matches_fn),
        all,
        depth,
        target_file.as_deref(),
        to.as_deref(),
    );
    serde_json::to_value(hits).map_err(|e| napi::Error::from_reason(e.to_string()))
}

#[napi]
#[allow(clippy::too_many_arguments)]
pub fn analyze_graph(
    files: Value,
    intent: String,
    matches_fn: Function<String, bool>,
    depth: u32,
    changed: Vec<String>,
    wildcard: bool,
    target_file: Option<String>,
    kinds: Vec<String>,
    exported_only: bool,
    to: Option<String>,
    to_file: Option<String>,
    ranges: Option<Value>,
) -> napi::Result<Value> {
    let files: Vec<GraphFile> =
        serde_json::from_value(files).map_err(|e| napi::Error::from_reason(e.to_string()))?;
    let changed_set: HashSet<String> = changed.into_iter().collect();
    let kind_set: HashSet<String> = kinds.into_iter().collect();
    let range_map: Option<HashMap<String, Vec<(u32, u32)>>> = ranges
        .map(serde_json::from_value)
        .transpose()
        .map_err(|e| napi::Error::from_reason(e.to_string()))?;
    let options = AnalyzeOptions {
        to: to.as_deref(),
        to_file: to_file.as_deref(),
        ranges: range_map.as_ref(),
    };
    let hits = graph::analyze(
        &files,
        &intent,
        memoized_matcher(matches_fn),
        depth,
        &changed_set,
        wildcard,
        target_file.as_deref(),
        &kind_set,
        exported_only,
        &options,
    );
    serde_json::to_value(hits).map_err(|e| napi::Error::from_reason(e.to_string()))
}

#[napi]
#[allow(clippy::too_many_arguments)]
pub fn semantic_report(
    windows: Vec<Vec<String>>,
    files: Value,
    mode: String,
    matches_fn: Function<String, bool>,
    depth: u32,
    target_file: Option<String>,
    expression: Option<String>,
) -> napi::Result<Value> {
    let files: Vec<GraphFile> =
        serde_json::from_value(files).map_err(|e| napi::Error::from_reason(e.to_string()))?;
    let pairs: Vec<(String, String)> = windows
        .into_iter()
        .filter_map(|mut pair| {
            if pair.len() == 2 {
                let text = pair.pop()?;
                let file = pair.pop()?;
                Some((file, text))
            } else {
                None
            }
        })
        .collect();
    let hits = semantic::semantic_report(
        &pairs,
        &files,
        &mode,
        memoized_matcher(matches_fn),
        depth,
        target_file.as_deref(),
        expression.as_deref(),
    );
    serde_json::to_value(hits).map_err(|e| napi::Error::from_reason(e.to_string()))
}

#[napi]
pub fn guidance(mode: Option<String>) -> String {
    questions::guidance(mode.as_deref())
}

#[napi]
pub fn needs_symbol(input: Value) -> napi::Result<bool> {
    let map: Map<String, Value> =
        serde_json::from_value(input).map_err(|e| napi::Error::from_reason(e.to_string()))?;
    Ok(questions::needs_symbol(&map))
}

#[napi]
pub fn interpret(input: Value) -> napi::Result<Option<Value>> {
    let map: Map<String, Value> =
        serde_json::from_value(input).map_err(|e| napi::Error::from_reason(e.to_string()))?;
    Ok(questions::interpret(&map).map(Value::Object))
}

#[napi]
pub fn prepare_query(input: Value, meta: Option<Value>) -> napi::Result<Option<Value>> {
    let map: Map<String, Value> =
        serde_json::from_value(input).map_err(|e| napi::Error::from_reason(e.to_string()))?;
    let meta_map: Option<Map<String, Value>> = meta
        .map(serde_json::from_value)
        .transpose()
        .map_err(|e| napi::Error::from_reason(e.to_string()))?;
    Ok(questions::prepare_query(&map, meta_map.as_ref()).map(Value::Object))
}

#[napi]
pub fn ambiguity(files: Value, input: Value) -> napi::Result<Option<String>> {
    let files: Vec<GraphFile> =
        serde_json::from_value(files).map_err(|e| napi::Error::from_reason(e.to_string()))?;
    let req: AmbiguityInput =
        serde_json::from_value(input).map_err(|e| napi::Error::from_reason(e.to_string()))?;
    Ok(questions::ambiguity(&files, &req))
}

#[napi]
pub fn next_step(stop: String, intent: Option<String>) -> Option<String> {
    questions::next_step(&stop, intent.as_deref()).map(|s| s.to_string())
}
