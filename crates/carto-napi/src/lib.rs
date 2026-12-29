use carto_core::{
    budget::{self, PresetSpec},
    cache::{self, PersistedFileEntry, StampFileInput},
    config, facts,
    frameworks::{self, FrameworkHit},
    git,
    glob::{self, CompiledGlob, IgnoreRule},
    graph::{self, AnalyzeOptions, TermMatcher},
    map_helpers::{self, FormatHitInput},
    modules::{self, GraphHit},
    questions::{self, AmbiguityInput},
    resolve,
    scan::{self, DeclInfo, GraphFile, ImportInfo, ParseResult},
    semantic,
    store::{self, CachedFileRef},
    syntax,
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

#[napi(object)]
pub struct NapiCachedFileRef {
    pub key: String,
    pub file: String,
    pub targets: Vec<Option<String>>,
}

#[napi]
pub fn relationship_facts(file: String, source: String) -> Value {
    carto_core::relationships::facts(&file, &source)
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
pub fn concept_scores(query: String, docs: Value) -> napi::Result<Vec<u32>> {
    let docs: Vec<scan::ConceptDoc> =
        serde_json::from_value(docs).map_err(|e| napi::Error::from_reason(e.to_string()))?;
    Ok(scan::concept_scores(&query, &docs))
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

#[napi(object)]
pub struct NapiBatchParseItem {
    pub key: String,
    pub file: String,
    pub content: String,
}

#[napi]
pub fn parse_files_slim_batch(
    items: Vec<NapiBatchParseItem>,
    use_cache: bool,
    limit: u32,
) -> napi::Result<Value> {
    let core_items: Vec<store::BatchParseItem> = items
        .into_iter()
        .map(|i| store::BatchParseItem {
            key: i.key,
            file: i.file,
            content: i.content,
        })
        .collect();
    let results = store::parse_files_slim_batch(&core_items, use_cache, limit as usize);
    serde_json::to_value(results).map_err(|e| napi::Error::from_reason(e.to_string()))
}

#[napi(object)]
pub struct NapiDiskParseItem {
    pub path: String,
    pub file: String,
    pub key_prefix: String,
    pub read_limit: u32,
    pub expected_size: f64,
}

#[napi]
pub fn read_and_parse_slim_batch(
    items: Vec<NapiDiskParseItem>,
    use_cache: bool,
    limit: u32,
) -> napi::Result<Value> {
    let core_items: Vec<store::DiskParseItem> = items
        .into_iter()
        .map(|i| store::DiskParseItem {
            path: i.path,
            file: i.file,
            key_prefix: i.key_prefix,
            read_limit: i.read_limit as usize,
            expected_size: i.expected_size.max(0.0) as u64,
        })
        .collect();
    let results = store::read_and_parse_slim_batch(&core_items, use_cache, limit as usize);
    serde_json::to_value(results).map_err(|e| napi::Error::from_reason(e.to_string()))
}

#[napi]
pub fn touch_cached_batch(keys: Vec<String>) -> bool {
    store::touch_cached_batch(&keys)
}

#[napi]
pub fn get_cached_graph(key: String) -> napi::Result<Option<Value>> {
    store::get_cached_graph(&key)
        .map(serde_json::to_value)
        .transpose()
        .map_err(|e| napi::Error::from_reason(e.to_string()))
}

#[napi]
pub fn parse_file_cached(
    key: String,
    file: String,
    lines: Vec<String>,
    content: String,
    use_cache: bool,
    limit: u32,
) -> napi::Result<Value> {
    let (arc, reused) =
        store::parse_file_cached(&key, &file, &lines, &content, use_cache, limit as usize);
    serde_json::to_value(serde_json::json!({
        "decls": arc.decls,
        "graph": arc.graph,
        "incomplete": arc.incomplete,
        "reused": reused,
    }))
    .map_err(|e| napi::Error::from_reason(e.to_string()))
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

#[napi(object)]
pub struct NapiTermMatcher {
    pub terms: Vec<String>,
    pub mode: String,
    pub strict: bool,
}

#[napi(object)]
pub struct NapiGraphHit {
    pub file: String,
    pub line: u32,
    pub col: Option<u32>,
    pub symbol: String,
    pub text: String,
    pub score: i32,
    pub conf: String,
    pub kind: String,
    pub target: Option<String>,
    pub hop: Option<u32>,
}

impl From<GraphHit> for NapiGraphHit {
    fn from(h: GraphHit) -> Self {
        Self {
            file: h.file,
            line: h.line,
            col: h.col,
            symbol: h.symbol,
            text: h.text,
            score: h.score,
            conf: h.conf,
            kind: h.kind,
            target: h.target,
            hop: h.hop,
        }
    }
}

#[napi(object)]
pub struct NapiAnalyzeResult {
    pub snapshot_id: u32,
    pub hits: Vec<NapiGraphHit>,
}

#[napi]
#[allow(clippy::too_many_arguments)]
pub fn analyze_cached(
    refs: Vec<NapiCachedFileRef>,
    intent: String,
    matches_fn: Option<Function<String, bool>>,
    depth: u32,
    changed: Vec<String>,
    wildcard: bool,
    target_file: Option<String>,
    kinds: Vec<String>,
    exported_only: bool,
    to: Option<String>,
    to_file: Option<String>,
    ranges: Option<Value>,
    exact_query: Option<String>,
    term_matcher: Option<NapiTermMatcher>,
) -> napi::Result<Option<NapiAnalyzeResult>> {
    let core_refs: Vec<CachedFileRef> = refs
        .into_iter()
        .map(|r| CachedFileRef {
            key: r.key,
            file: r.file,
            targets: r.targets,
        })
        .collect();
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
    let result = if let Some(exact) = exact_query {
        store::analyze_cached(
            &core_refs,
            &intent,
            |s| s == exact.as_str(),
            depth,
            &changed_set,
            wildcard,
            target_file.as_deref(),
            &kind_set,
            exported_only,
            &options,
        )
    } else if let Some(tm) = term_matcher {
        let matcher = TermMatcher {
            terms: tm.terms,
            mode: tm.mode,
            strict: tm.strict,
        };
        store::analyze_cached(
            &core_refs,
            &intent,
            |s| matcher.matches(s),
            depth,
            &changed_set,
            wildcard,
            target_file.as_deref(),
            &kind_set,
            exported_only,
            &options,
        )
    } else if let Some(mfn) = matches_fn {
        store::analyze_cached(
            &core_refs,
            &intent,
            memoized_matcher(mfn),
            depth,
            &changed_set,
            wildcard,
            target_file.as_deref(),
            &kind_set,
            exported_only,
            &options,
        )
    } else {
        store::analyze_cached(
            &core_refs,
            &intent,
            |_| false,
            depth,
            &changed_set,
            wildcard,
            target_file.as_deref(),
            &kind_set,
            exported_only,
            &options,
        )
    };
    Ok(result.map(|(snapshot_id, hits)| NapiAnalyzeResult {
        snapshot_id,
        hits: hits.into_iter().map(NapiGraphHit::from).collect(),
    }))
}

#[napi]
#[allow(clippy::too_many_arguments)]
pub fn analyze_cached_by_id(
    snapshot_id: u32,
    intent: String,
    matches_fn: Option<Function<String, bool>>,
    depth: u32,
    changed: Vec<String>,
    wildcard: bool,
    target_file: Option<String>,
    kinds: Vec<String>,
    exported_only: bool,
    to: Option<String>,
    to_file: Option<String>,
    ranges: Option<Value>,
    exact_query: Option<String>,
    term_matcher: Option<NapiTermMatcher>,
) -> napi::Result<Option<Vec<NapiGraphHit>>> {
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
    let result = if let Some(exact) = exact_query {
        store::analyze_cached_by_id(
            snapshot_id,
            &intent,
            |s| s == exact.as_str(),
            depth,
            &changed_set,
            wildcard,
            target_file.as_deref(),
            &kind_set,
            exported_only,
            &options,
        )
    } else if let Some(tm) = term_matcher {
        let matcher = TermMatcher {
            terms: tm.terms,
            mode: tm.mode,
            strict: tm.strict,
        };
        store::analyze_cached_by_id(
            snapshot_id,
            &intent,
            |s| matcher.matches(s),
            depth,
            &changed_set,
            wildcard,
            target_file.as_deref(),
            &kind_set,
            exported_only,
            &options,
        )
    } else if let Some(mfn) = matches_fn {
        store::analyze_cached_by_id(
            snapshot_id,
            &intent,
            memoized_matcher(mfn),
            depth,
            &changed_set,
            wildcard,
            target_file.as_deref(),
            &kind_set,
            exported_only,
            &options,
        )
    } else {
        store::analyze_cached_by_id(
            snapshot_id,
            &intent,
            |_| false,
            depth,
            &changed_set,
            wildcard,
            target_file.as_deref(),
            &kind_set,
            exported_only,
            &options,
        )
    };
    Ok(result.map(|hits| hits.into_iter().map(NapiGraphHit::from).collect()))
}

#[napi(object)]
pub struct NapiAmbiguityResult {
    pub hit: bool,
    pub snapshot_id: Option<u32>,
    pub message: Option<String>,
}

#[napi]
pub fn cache_graph_file(key: String, graph: Value, limit: u32) -> napi::Result<()> {
    let gf: GraphFile =
        serde_json::from_value(graph).map_err(|e| napi::Error::from_reason(e.to_string()))?;
    store::insert_graph_cached(&key, gf, limit as usize);
    Ok(())
}

#[napi]
pub fn touch_cached_file(key: String) -> bool {
    store::touch_cached(&key)
}

#[napi]
pub struct NativePathFilter {
    inner: glob::PathFilter,
}

#[napi]
impl NativePathFilter {
    #[napi(constructor)]
    pub fn new(
        include_patterns: Vec<String>,
        exclude_patterns: Vec<String>,
        exts: Vec<String>,
        explicit_scope: Option<String>,
    ) -> Self {
        Self {
            inner: glob::PathFilter::new(&include_patterns, &exclude_patterns, &exts, explicit_scope),
        }
    }

    #[napi]
    pub fn add_ignore_rule(&mut self, rule: Value) -> napi::Result<()> {
        let parsed: IgnoreRule =
            serde_json::from_value(rule).map_err(|e| napi::Error::from_reason(e.to_string()))?;
        self.inner.add_ignore_rule(parsed);
        Ok(())
    }

    #[napi]
    pub fn is_ignored(&self, rel_path: String, directory: bool) -> bool {
        self.inner.is_ignored(&rel_path, directory)
    }

    #[napi]
    pub fn is_eligible(&self, rel_path: String, directory: bool) -> bool {
        self.inner.is_eligible(&rel_path, directory)
    }
}

#[napi]
#[allow(clippy::too_many_arguments)]
pub fn semantic_report_edges(
    windows: Vec<Vec<String>>,
    edges: Vec<Vec<String>>,
    mode: String,
    matches_fn: Function<String, bool>,
    depth: u32,
    target_file: Option<String>,
    expression: Option<String>,
    exported_only: Option<bool>,
    kinds: Option<Vec<String>>,
) -> napi::Result<Value> {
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
    let triples: Vec<(String, String, String)> = edges
        .into_iter()
        .filter_map(|mut t| {
            if t.len() == 3 {
                let tgt = t.pop()?;
                let spec = t.pop()?;
                let from = t.pop()?;
                Some((from, spec, tgt))
            } else {
                None
            }
        })
        .collect();
    let kind_set: HashSet<String> = kinds.unwrap_or_default().into_iter().collect();
    let hits = semantic::semantic_report_edges_filtered(
        &pairs,
        &triples,
        &mode,
        memoized_matcher(matches_fn),
        depth,
        target_file.as_deref(),
        expression.as_deref(),
        exported_only.unwrap_or(false),
        &kind_set,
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
pub fn ambiguity_cached(
    refs: Vec<NapiCachedFileRef>,
    input: Value,
) -> napi::Result<NapiAmbiguityResult> {
    let core_refs: Vec<CachedFileRef> = refs
        .into_iter()
        .map(|r| CachedFileRef {
            key: r.key,
            file: r.file,
            targets: r.targets,
        })
        .collect();
    let req: AmbiguityInput =
        serde_json::from_value(input).map_err(|e| napi::Error::from_reason(e.to_string()))?;
    match store::ambiguity_cached(&core_refs, &req) {
        Some((sid, message)) => Ok(NapiAmbiguityResult {
            hit: true,
            snapshot_id: Some(sid),
            message,
        }),
        None => Ok(NapiAmbiguityResult {
            hit: false,
            snapshot_id: None,
            message: None,
        }),
    }
}

#[napi]
pub fn ambiguity_cached_by_id(
    snapshot_id: u32,
    input: Value,
) -> napi::Result<NapiAmbiguityResult> {
    let req: AmbiguityInput =
        serde_json::from_value(input).map_err(|e| napi::Error::from_reason(e.to_string()))?;
    match store::ambiguity_cached_by_id(snapshot_id, &req) {
        Some(message) => Ok(NapiAmbiguityResult {
            hit: true,
            snapshot_id: Some(snapshot_id),
            message,
        }),
        None => Ok(NapiAmbiguityResult {
            hit: false,
            snapshot_id: None,
            message: None,
        }),
    }
}

#[napi]
pub fn next_step(stop: String, intent: Option<String>) -> Option<String> {
    questions::next_step(&stop, intent.as_deref()).map(|s| s.to_string())
}

// --- Phase 3: cache, config, facts, git, resolve, workspace, map_helpers ---

#[napi]
pub fn hash_content(content: String) -> String {
    cache::hash_content(&content)
}

#[napi]
pub fn compute_stamp_id(
    base: String,
    scope: Option<String>,
    complete: bool,
    files: Value,
) -> napi::Result<String> {
    let files: Vec<StampFileInput> =
        serde_json::from_value(files).map_err(|e| napi::Error::from_reason(e.to_string()))?;
    Ok(cache::compute_stamp_id(
        &base,
        scope.as_deref(),
        complete,
        files,
    ))
}

#[napi]
pub fn parse_persistent_cache(
    raw_json: String,
    max_age_ms: f64,
    max_entries: u32,
    now: f64,
) -> napi::Result<Value> {
    let entries = cache::parse_persistent_cache(&raw_json, max_age_ms, max_entries as usize, now);
    serde_json::to_value(entries).map_err(|e| napi::Error::from_reason(e.to_string()))
}

#[napi]
pub fn serialize_persistent_cache(
    entries: Value,
    max_age_ms: f64,
    max_entries: u32,
    now: f64,
    max_bytes: u32,
) -> napi::Result<Option<String>> {
    let entries: Vec<(String, PersistedFileEntry)> =
        serde_json::from_value(entries).map_err(|e| napi::Error::from_reason(e.to_string()))?;
    Ok(cache::serialize_persistent_cache(
        entries,
        max_age_ms,
        max_entries as usize,
        now,
        max_bytes as usize,
    ))
}

#[napi]
pub fn parse_carto_config(raw_json: String) -> napi::Result<Value> {
    serde_json::to_value(config::parse_carto_config(&raw_json))
        .map_err(|e| napi::Error::from_reason(e.to_string()))
}

#[napi]
pub fn fact_identity(root: String, file: String) -> String {
    facts::fact_identity(&root, &file)
}

#[napi]
pub fn fact_slot(id: String, limit: u32) -> String {
    facts::fact_slot(&id, limit as usize)
}

#[napi]
pub fn validate_fact_payload(
    raw: String,
    expected_id: String,
    file: String,
    content: String,
    now: f64,
    max_age: f64,
) -> napi::Result<Option<Value>> {
    let out = facts::validate_fact_payload(&raw, &expected_id, &file, &content, now, max_age);
    out.map(serde_json::to_value)
        .transpose()
        .map_err(|e| napi::Error::from_reason(e.to_string()))
}

#[napi]
pub fn encode_fact_payload(
    id: String,
    content: String,
    graph: Value,
    now: f64,
) -> Option<String> {
    facts::encode_fact_payload(&id, &content, &graph, now)
}

#[napi]
pub fn parse_stack_trace(query: String) -> napi::Result<Value> {
    serde_json::to_value(git::parse_stack_trace(&query))
        .map_err(|e| napi::Error::from_reason(e.to_string()))
}

#[napi]
pub fn parse_symbol_history(stdout: String) -> Vec<String> {
    git::parse_symbol_history(&stdout)
}

#[napi]
pub fn parse_diff_ranges(stdout: String) -> napi::Result<Value> {
    serde_json::to_value(git::parse_diff_ranges(&stdout))
        .map_err(|e| napi::Error::from_reason(e.to_string()))
}

#[napi]
pub fn parse_git_status_z(stdout: String) -> Vec<String> {
    git::parse_git_status_z(&stdout)
}

#[napi]
pub fn parse_cochange_log(
    stdout: String,
    targets: Vec<String>,
    match_by_term: bool,
) -> napi::Result<Value> {
    serde_json::to_value(git::parse_cochange_log(&stdout, &targets, match_by_term))
        .map_err(|e| napi::Error::from_reason(e.to_string()))
}

#[napi]
pub fn parse_ts_config(raw_text: String) -> napi::Result<Option<Value>> {
    resolve::parse_ts_config(&raw_text)
        .map(serde_json::to_value)
        .transpose()
        .map_err(|e| napi::Error::from_reason(e.to_string()))
}

#[napi]
pub fn parse_luau_rc(raw_text: String) -> napi::Result<Value> {
    serde_json::to_value(resolve::parse_luau_rc(&raw_text))
        .map_err(|e| napi::Error::from_reason(e.to_string()))
}

#[napi]
pub fn parse_rojo_project(raw_text: String) -> napi::Result<Value> {
    serde_json::to_value(resolve::parse_rojo_project(&raw_text))
        .map_err(|e| napi::Error::from_reason(e.to_string()))
}

#[napi]
pub fn parse_cargo_toml(raw_text: String) -> napi::Result<Option<Value>> {
    resolve::parse_cargo_toml(&raw_text)
        .map(serde_json::to_value)
        .transpose()
        .map_err(|e| napi::Error::from_reason(e.to_string()))
}

#[napi]
pub fn stem_name(rel_path: String) -> String {
    resolve::stem_name(&rel_path)
}

#[napi]
pub fn is_companion_file(target_file: String, candidate_file: String) -> bool {
    resolve::is_companion_file(&target_file, &candidate_file)
}

#[napi]
pub fn parse_pnpm_workspace(yaml: String) -> Vec<String> {
    resolve::parse_pnpm_workspace(&yaml)
}

#[napi]
pub fn resolve_package_export_choices(
    manifest: Value,
    spec: String,
    pkg_name: String,
) -> Vec<String> {
    resolve::resolve_package_export_choices(&manifest, &spec, &pkg_name)
}

#[napi]
pub fn is_safe_name(name: String) -> bool {
    map_helpers::is_safe_name(&name)
}

#[napi]
pub fn is_default_ignored_dir(rel_path: String, explicit_scope: Option<String>) -> bool {
    map_helpers::is_default_ignored_dir(&rel_path, explicit_scope.as_deref())
}

#[napi]
pub fn validate_scope(raw: Option<String>) -> Option<Vec<String>> {
    map_helpers::validate_scope(raw.as_deref())
}

#[napi]
pub fn format_hit(hit: Value, format: Option<String>) -> napi::Result<String> {
    let parsed: FormatHitInput =
        serde_json::from_value(hit).map_err(|e| napi::Error::from_reason(e.to_string()))?;
    Ok(map_helpers::format_hit(&parsed, format.as_deref()))
}

#[napi]
pub fn build_peek_lines(
    raw_lines: Vec<String>,
    anchor_line: u32,
    count: u32,
    base_line: u32,
) -> Vec<String> {
    map_helpers::build_peek_lines(&raw_lines, anchor_line, count, base_line)
}

#[napi]
pub fn diversify_indices(files: Vec<String>, single: bool, limit: u32) -> Vec<u32> {
    map_helpers::diversify_indices(&files, single, limit as usize)
}
