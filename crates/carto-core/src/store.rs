use crate::graph::{AnalyzeOptions, CompiledGraph, EdgeProfile, analyze};
use crate::modules::GraphHit;
use crate::questions::{AmbiguityInput, ambiguity};
use crate::rust_syntax::parse_rust;
use crate::scan::{GraphFile, ImportInfo, ParseResult, is_rust, is_typescript_like, parse_non_ts_file};
use crate::syntax::parse_typescript;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet, VecDeque};
use std::fs::File;
use std::io::Read;
use std::sync::{Arc, Mutex, OnceLock};

struct SnapshotEntry {
    id: u32,
    refs: Vec<CachedFileRef>,
    files: Arc<Vec<GraphFile>>,
}

struct SnapshotCache {
    next_id: u32,
    snapshots: VecDeque<SnapshotEntry>,
    compiled: VecDeque<(u32, EdgeProfile, Arc<CompiledGraph>)>,
}

impl SnapshotCache {
    fn new() -> Self {
        Self {
            next_id: 1,
            snapshots: VecDeque::new(),
            compiled: VecDeque::new(),
        }
    }

    fn get_snapshot(&mut self, refs: &[CachedFileRef]) -> Option<(u32, Arc<Vec<GraphFile>>)> {
        let pos = self
            .snapshots
            .iter()
            .position(|e| e.refs.as_slice() == refs)?;
        let item = self.snapshots.remove(pos)?;
        let id = item.id;
        let arc = Arc::clone(&item.files);
        self.snapshots.push_back(item);
        Some((id, arc))
    }

    fn get_snapshot_by_id(&mut self, id: u32) -> Option<Arc<Vec<GraphFile>>> {
        let pos = self.snapshots.iter().position(|e| e.id == id)?;
        let item = self.snapshots.remove(pos)?;
        let arc = Arc::clone(&item.files);
        self.snapshots.push_back(item);
        Some(arc)
    }

    fn put_snapshot(&mut self, refs: Vec<CachedFileRef>, files: Arc<Vec<GraphFile>>) -> u32 {
        if let Some(pos) = self.snapshots.iter().position(|e| e.refs == refs) {
            let old = self.snapshots.remove(pos).unwrap();
            let id = old.id;
            self.snapshots.push_back(SnapshotEntry { id, refs, files });
            return id;
        }
        let id = self.next_id;
        self.next_id = self.next_id.wrapping_add(1).max(1);
        self.snapshots.push_back(SnapshotEntry { id, refs, files });
        while self.snapshots.len() > 8 {
            if let Some(evicted) = self.snapshots.pop_front() {
                self.compiled.retain(|(sid, _, _)| *sid != evicted.id);
            }
        }
        id
    }

    fn get_compiled(&mut self, id: u32, profile: EdgeProfile) -> Option<Arc<CompiledGraph>> {
        let pos = self
            .compiled
            .iter()
            .position(|(sid, p, _)| *sid == id && *p == profile)?;
        let item = self.compiled.remove(pos)?;
        let arc = Arc::clone(&item.2);
        self.compiled.push_back(item);
        Some(arc)
    }

    fn put_compiled(&mut self, id: u32, profile: EdgeProfile, compiled: Arc<CompiledGraph>) {
        if let Some(pos) = self
            .compiled
            .iter()
            .position(|(sid, p, _)| *sid == id && *p == profile)
        {
            self.compiled.remove(pos);
        }
        self.compiled.push_back((id, profile, compiled));
        while self.compiled.len() > 12 {
            self.compiled.pop_front();
        }
    }
}

fn snapshot_cache() -> &'static Mutex<SnapshotCache> {
    static CACHE: OnceLock<Mutex<SnapshotCache>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(SnapshotCache::new()))
}

struct LruGraphStore {
    entries: HashMap<String, Arc<ParseResult>>,
    order: VecDeque<String>,
}

const GLOBAL_STORE_CAP: usize = 4096;
const MAX_CACHED_FACTS: usize = 8192;

impl LruGraphStore {
    fn new() -> Self {
        Self {
            entries: HashMap::new(),
            order: VecDeque::new(),
        }
    }

    fn touch(&mut self, key: &str) {
        if let Some(pos) = self.order.iter().position(|k| k == key) {
            self.order.remove(pos);
        }
        self.order.push_back(key.to_string());
    }

    fn get(&mut self, key: &str) -> Option<Arc<ParseResult>> {
        let hit = self.entries.get(key).cloned()?;
        self.touch(key);
        Some(hit)
    }

    fn insert(&mut self, key: String, val: Arc<ParseResult>, limit: usize) {
        // Never let a single repo's default maxEntries (256) shrink the process-wide store
        // below what a single large graph traversal needs to stay resident.
        let cap = if limit >= 256 {
            GLOBAL_STORE_CAP
        } else {
            limit.clamp(256, GLOBAL_STORE_CAP)
        };
        if self.entries.contains_key(&key) {
            self.touch(&key);
        } else {
            self.order.push_back(key.clone());
        }
        self.entries.insert(key, val);
        while self.entries.len() > cap {
            if let Some(oldest) = self.order.pop_front() {
                self.entries.remove(&oldest);
            } else {
                break;
            }
        }
    }
}

fn global_store() -> &'static Mutex<LruGraphStore> {
    static STORE: OnceLock<Mutex<LruGraphStore>> = OnceLock::new();
    STORE.get_or_init(|| Mutex::new(LruGraphStore::new()))
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CachedFileRef {
    pub key: String,
    pub file: String,
    pub targets: Vec<Option<String>>,
}

#[derive(Debug, Clone)]
pub struct BatchParseItem {
    pub key: String,
    pub file: String,
    pub content: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SlimParseResult {
    pub imports: Vec<ImportInfo>,
    pub incomplete: bool,
    pub reused: bool,
    pub cached: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub graph: Option<GraphFile>,
}

pub fn get_cached_graph(key: &str) -> Option<GraphFile> {
    let mut guard = global_store().lock().unwrap_or_else(|e| e.into_inner());
    guard.get(key).map(|arc| arc.graph.clone())
}

pub fn parse_files_slim_batch(
    items: &[BatchParseItem],
    cache: bool,
    limit: usize,
) -> Vec<SlimParseResult> {
    let mut results: Vec<Option<SlimParseResult>> = vec![None; items.len()];
    let mut misses: Vec<usize> = Vec::new();
    if cache {
        let mut guard = global_store().lock().unwrap_or_else(|e| e.into_inner());
        for (i, item) in items.iter().enumerate() {
            if let Some(hit) = guard.get(&item.key) {
                results[i] = Some(SlimParseResult {
                    imports: hit.graph.imports.clone(),
                    incomplete: hit.incomplete,
                    reused: true,
                    cached: true,
                    graph: None,
                });
            } else {
                misses.push(i);
            }
        }
    } else {
        misses.extend(0..items.len());
    }

    if misses.is_empty() {
        return results.into_iter().map(Option::unwrap).collect();
    }

    let parse_one = |idx: usize| -> (usize, ParseResult) {
        let item = &items[idx];
        let parsed = if is_typescript_like(&item.file) {
            parse_typescript(&item.file, &item.content)
        } else if is_rust(&item.file) {
            parse_rust(&item.file, &item.content)
        } else {
            let lines: Vec<String> = item.content.split('\n').map(|s| s.to_string()).collect();
            parse_non_ts_file(&item.file, &lines, &item.content)
        };
        (idx, parsed)
    };

    let parsed_list: Vec<(usize, ParseResult)> = if misses.len() >= 4 {
        let workers = std::thread::available_parallelism()
            .map(|n| n.get())
            .unwrap_or(4)
            .clamp(2, 4)
            .min(misses.len());
        // Sort misses by descending size and assign round-robin so large files don't bottleneck one thread.
        misses.sort_by(|&a, &b| items[b].content.len().cmp(&items[a].content.len()));
        let mut buckets: Vec<Vec<usize>> = vec![Vec::new(); workers];
        for (k, &idx) in misses.iter().enumerate() {
            buckets[k % workers].push(idx);
        }
        std::thread::scope(|scope| {
            let handles: Vec<_> = buckets
                .into_iter()
                .filter(|b| !b.is_empty())
                .map(|bucket| {
                    scope.spawn(move || {
                        bucket.into_iter().map(parse_one).collect::<Vec<_>>()
                    })
                })
                .collect();
            let mut merged = Vec::with_capacity(misses.len());
            for h in handles {
                if let Ok(chunk) = h.join() {
                    merged.extend(chunk);
                }
            }
            merged
        })
    } else {
        misses.into_iter().map(parse_one).collect()
    };

    let mut guard = if cache {
        Some(global_store().lock().unwrap_or_else(|e| e.into_inner()))
    } else {
        None
    };
    for (idx, parsed) in parsed_list {
        let should_cache = cache
            && !parsed.incomplete
            && parsed.decls.len() + parsed.graph.calls.len() + parsed.graph.imports.len()
                <= MAX_CACHED_FACTS;
        let imports = parsed.graph.imports.clone();
        let incomplete = parsed.incomplete;
        if should_cache {
            let arc = Arc::new(parsed);
            if let Some(ref mut g) = guard {
                g.insert(items[idx].key.clone(), arc, limit);
            }
            results[idx] = Some(SlimParseResult {
                imports,
                incomplete,
                reused: false,
                cached: true,
                graph: None,
            });
        } else {
            results[idx] = Some(SlimParseResult {
                imports,
                incomplete,
                reused: false,
                cached: false,
                graph: Some(parsed.graph),
            });
        }
    }
    results.into_iter().map(Option::unwrap).collect()
}

#[derive(Debug, Clone)]
pub struct DiskParseItem {
    pub path: String,
    pub file: String,
    pub key_prefix: String,
    pub read_limit: usize,
    pub expected_size: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiskSlimParseResult {
    pub ok: bool,
    pub stale: bool,
    pub binary: bool,
    pub truncated: bool,
    pub key: String,
    pub hash: String,
    pub size: u64,
    pub imports: Vec<ImportInfo>,
    pub incomplete: bool,
    pub reused: bool,
    pub cached: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub graph: Option<GraphFile>,
}

struct DiskWorkOutput {
    idx: usize,
    ok: bool,
    stale: bool,
    binary: bool,
    truncated: bool,
    size: u64,
    hash: String,
    key: String,
    parsed: Option<ParseResult>,
}

fn read_and_parse_one(idx: usize, item: &DiskParseItem) -> DiskWorkOutput {
    let mut f = match File::open(&item.path) {
        Ok(f) => f,
        Err(_) => {
            return DiskWorkOutput {
                idx,
                ok: false,
                stale: false,
                binary: false,
                truncated: false,
                size: 0,
                hash: String::new(),
                key: String::new(),
                parsed: None,
            };
        }
    };
    let meta = match f.metadata() {
        Ok(m) if m.is_file() => m,
        _ => {
            return DiskWorkOutput {
                idx,
                ok: false,
                stale: false,
                binary: false,
                truncated: false,
                size: 0,
                hash: String::new(),
                key: String::new(),
                parsed: None,
            };
        }
    };
    let file_size = meta.len();
    if file_size != item.expected_size {
        return DiskWorkOutput {
            idx,
            ok: false,
            stale: true,
            binary: false,
            truncated: false,
            size: file_size,
            hash: String::new(),
            key: String::new(),
            parsed: None,
        };
    }
    let to_read = (file_size as usize).min(item.read_limit);
    let mut buf = vec![0u8; to_read];
    let mut bytes_read = 0usize;
    while bytes_read < to_read {
        match f.read(&mut buf[bytes_read..]) {
            Ok(0) => break,
            Ok(n) => bytes_read += n,
            Err(_) => {
                return DiskWorkOutput {
                    idx,
                    ok: false,
                    stale: false,
                    binary: false,
                    truncated: false,
                    size: file_size,
                    hash: String::new(),
                    key: String::new(),
                    parsed: None,
                };
            }
        }
    }
    let truncated = (file_size as usize) > bytes_read;
    let slice = &buf[..bytes_read];
    if slice.contains(&0) {
        return DiskWorkOutput {
            idx,
            ok: true,
            stale: false,
            binary: true,
            truncated,
            size: file_size,
            hash: String::new(),
            key: String::new(),
            parsed: None,
        };
    }
    let content = String::from_utf8_lossy(slice);
    let hash = crate::cache::hash_content(&content);
    let key = format!("{}{}", item.key_prefix, hash);
    let parsed = if is_typescript_like(&item.file) {
        parse_typescript(&item.file, &content)
    } else if is_rust(&item.file) {
        parse_rust(&item.file, &content)
    } else {
        let lines: Vec<String> = content.split('\n').map(|s| s.to_string()).collect();
        parse_non_ts_file(&item.file, &lines, &content)
    };
    DiskWorkOutput {
        idx,
        ok: true,
        stale: false,
        binary: false,
        truncated,
        size: file_size,
        hash,
        key,
        parsed: Some(parsed),
    }
}

pub fn read_and_parse_slim_batch(
    items: &[DiskParseItem],
    cache: bool,
    limit: usize,
) -> Vec<DiskSlimParseResult> {
    if items.is_empty() {
        return Vec::new();
    }
    let mut indices: Vec<usize> = (0..items.len()).collect();
    let outputs: Vec<DiskWorkOutput> = if items.len() >= 4 {
        let workers = std::thread::available_parallelism()
            .map(|n| n.get())
            .unwrap_or(4)
            .clamp(2, 4)
            .min(items.len());
        indices.sort_by(|&a, &b| items[b].expected_size.cmp(&items[a].expected_size));
        let mut buckets: Vec<Vec<usize>> = vec![Vec::new(); workers];
        for (k, &idx) in indices.iter().enumerate() {
            buckets[k % workers].push(idx);
        }
        std::thread::scope(|scope| {
            let handles: Vec<_> = buckets
                .into_iter()
                .filter(|b| !b.is_empty())
                .map(|bucket| {
                    scope.spawn(move || {
                        bucket
                            .into_iter()
                            .map(|idx| read_and_parse_one(idx, &items[idx]))
                            .collect::<Vec<_>>()
                    })
                })
                .collect();
            let mut out = Vec::with_capacity(items.len());
            for h in handles {
                out.extend(h.join().expect("disk parse worker panicked"));
            }
            out
        })
    } else {
        indices
            .into_iter()
            .map(|idx| read_and_parse_one(idx, &items[idx]))
            .collect()
    };

    let mut results: Vec<Option<DiskSlimParseResult>> = vec![None; items.len()];
    let mut guard = if cache {
        Some(global_store().lock().unwrap_or_else(|e| e.into_inner()))
    } else {
        None
    };
    for out in outputs {
        let idx = out.idx;
        let Some(parsed) = out.parsed else {
            results[idx] = Some(DiskSlimParseResult {
                ok: out.ok,
                stale: out.stale,
                binary: out.binary,
                truncated: out.truncated,
                key: out.key,
                hash: out.hash,
                size: out.size,
                imports: Vec::new(),
                incomplete: false,
                reused: false,
                cached: false,
                graph: None,
            });
            continue;
        };
        let should_cache = cache
            && !parsed.incomplete
            && parsed.decls.len() + parsed.graph.calls.len() + parsed.graph.imports.len()
                <= MAX_CACHED_FACTS;
        let imports = parsed.graph.imports.clone();
        let incomplete = parsed.incomplete;
        if should_cache {
            let arc = Arc::new(parsed);
            if let Some(ref mut g) = guard {
                g.insert(out.key.clone(), arc, limit);
            }
            results[idx] = Some(DiskSlimParseResult {
                ok: true,
                stale: false,
                binary: false,
                truncated: out.truncated,
                key: out.key,
                hash: out.hash,
                size: out.size,
                imports,
                incomplete,
                reused: false,
                cached: true,
                graph: None,
            });
        } else {
            results[idx] = Some(DiskSlimParseResult {
                ok: true,
                stale: false,
                binary: false,
                truncated: out.truncated,
                key: out.key,
                hash: out.hash,
                size: out.size,
                imports,
                incomplete,
                reused: false,
                cached: false,
                graph: Some(parsed.graph),
            });
        }
    }
    results.into_iter().map(Option::unwrap).collect()
}

pub fn touch_cached_batch(keys: &[String]) -> bool {
    let mut guard = global_store().lock().unwrap_or_else(|e| e.into_inner());
    for key in keys {
        if !guard.entries.contains_key(key.as_str()) {
            return false;
        }
    }
    for key in keys {
        guard.touch(key);
    }
    true
}

/// Insert an already-parsed `GraphFile` (e.g. hydrated from host `factStore`) into the
/// Rust-resident LRU store so `analyze_cached` and `ambiguity_cached` can run natively.
pub fn insert_graph_cached(key: &str, graph: GraphFile, limit: usize) {
    if graph.calls.len() + graph.imports.len() + graph.symbols.len() > 4096 {
        return;
    }
    let arc = Arc::new(ParseResult {
        graph,
        decls: Vec::new(),
        incomplete: false,
    });
    let mut guard = global_store().lock().unwrap_or_else(|e| e.into_inner());
    guard.insert(key.to_string(), arc, limit);
}

/// Returns true if `key` is currently resident in the Rust store and refreshes its LRU position.
pub fn touch_cached(key: &str) -> bool {
    let mut guard = global_store().lock().unwrap_or_else(|e| e.into_inner());
    guard.get(key).is_some()
}

/// Parse a source file (TS/JS via oxc, other languages via Rust scanner) and retain it
/// in the Rust-resident LRU store so subsequent `analyze_cached` / `ambiguity_cached`
/// calls avoid serializing `GraphFile[]` back across N-API.
pub fn parse_file_cached(
    key: &str,
    file: &str,
    lines: &[String],
    content: &str,
    cache: bool,
    limit: usize,
) -> (Arc<ParseResult>, bool) {
    if cache {
        let mut guard = global_store().lock().unwrap_or_else(|e| e.into_inner());
        if let Some(hit) = guard.get(key) {
            return (hit, true);
        }
    }

    let parsed = if is_typescript_like(file) {
        parse_typescript(file, content)
    } else if is_rust(file) {
        parse_rust(file, content)
    } else {
        parse_non_ts_file(file, lines, content)
    };
    let should_cache = cache
        && !parsed.incomplete
        && parsed.decls.len() + parsed.graph.calls.len() + parsed.graph.imports.len()
            <= MAX_CACHED_FACTS;
    let arc = Arc::new(parsed);
    if should_cache {
        let mut guard = global_store().lock().unwrap_or_else(|e| e.into_inner());
        guard.insert(key.to_string(), Arc::clone(&arc), limit);
    }
    (arc, false)
}

/// Resolve a list of `CachedFileRef` handles against the Rust store, reusing a cached
/// hydrated snapshot when the exact `(key, file, targets)` vector already matches.
fn hydrate_refs(refs: &[CachedFileRef]) -> Option<(u32, Arc<Vec<GraphFile>>)> {
    {
        let mut sc = snapshot_cache().lock().unwrap_or_else(|e| e.into_inner());
        if let Some(hit) = sc.get_snapshot(refs) {
            return Some(hit);
        }
    }
    let mut guard = global_store().lock().unwrap_or_else(|e| e.into_inner());
    let mut out = Vec::with_capacity(refs.len());
    for r in refs {
        let entry = guard.get(&r.key)?;
        let mut gf = entry.graph.clone();
        gf.file = r.file.clone();
        for (imp, tgt) in gf.imports.iter_mut().zip(r.targets.iter()) {
            imp.target = tgt.clone();
        }
        out.push(gf);
    }
    drop(guard);
    let arc = Arc::new(out);
    let mut sc = snapshot_cache().lock().unwrap_or_else(|e| e.into_inner());
    let id = sc.put_snapshot(refs.to_vec(), Arc::clone(&arc));
    Some((id, arc))
}

#[allow(clippy::too_many_arguments)]
fn run_analyze_on_snapshot(
    snapshot_id: u32,
    files: &Arc<Vec<GraphFile>>,
    intent: &str,
    matches: impl FnMut(&str) -> bool,
    depth: u32,
    changed: &HashSet<String>,
    wildcard: bool,
    target_file: Option<&str>,
    kinds: &HashSet<String>,
    exported_only: bool,
    options: &AnalyzeOptions<'_>,
) -> Vec<GraphHit> {
    if let Some(profile) = EdgeProfile::for_intent(intent) {
        let compiled = {
            let mut sc = snapshot_cache().lock().unwrap_or_else(|e| e.into_inner());
            sc.get_compiled(snapshot_id, profile)
        };
        let compiled = match compiled {
            Some(hit) => hit,
            None => {
                let built = Arc::new(CompiledGraph::build(files, profile));
                let mut sc = snapshot_cache().lock().unwrap_or_else(|e| e.into_inner());
                sc.put_compiled(snapshot_id, profile, Arc::clone(&built));
                built
            }
        };
        return compiled.query(
            files,
            intent,
            matches,
            depth,
            changed,
            wildcard,
            target_file,
            kinds,
            exported_only,
            options,
        );
    }
    analyze(
        files,
        intent,
        matches,
        depth,
        changed,
        wildcard,
        target_file,
        kinds,
        exported_only,
        options,
    )
}

#[allow(clippy::too_many_arguments)]
pub fn analyze_cached(
    refs: &[CachedFileRef],
    intent: &str,
    matches: impl FnMut(&str) -> bool,
    depth: u32,
    changed: &HashSet<String>,
    wildcard: bool,
    target_file: Option<&str>,
    kinds: &HashSet<String>,
    exported_only: bool,
    options: &AnalyzeOptions<'_>,
) -> Option<(u32, Vec<GraphHit>)> {
    let (snapshot_id, files) = hydrate_refs(refs)?;
    let hits = run_analyze_on_snapshot(
        snapshot_id,
        &files,
        intent,
        matches,
        depth,
        changed,
        wildcard,
        target_file,
        kinds,
        exported_only,
        options,
    );
    Some((snapshot_id, hits))
}

#[allow(clippy::too_many_arguments)]
pub fn analyze_cached_by_id(
    snapshot_id: u32,
    intent: &str,
    matches: impl FnMut(&str) -> bool,
    depth: u32,
    changed: &HashSet<String>,
    wildcard: bool,
    target_file: Option<&str>,
    kinds: &HashSet<String>,
    exported_only: bool,
    options: &AnalyzeOptions<'_>,
) -> Option<Vec<GraphHit>> {
    let files = {
        let mut sc = snapshot_cache().lock().unwrap_or_else(|e| e.into_inner());
        sc.get_snapshot_by_id(snapshot_id)?
    };
    Some(run_analyze_on_snapshot(
        snapshot_id,
        &files,
        intent,
        matches,
        depth,
        changed,
        wildcard,
        target_file,
        kinds,
        exported_only,
        options,
    ))
}

pub fn ambiguity_cached(refs: &[CachedFileRef], input: &AmbiguityInput) -> Option<(u32, Option<String>)> {
    let (id, files) = hydrate_refs(refs)?;
    Some((id, ambiguity(&files, input)))
}

pub fn ambiguity_cached_by_id(snapshot_id: u32, input: &AmbiguityInput) -> Option<Option<String>> {
    let files = {
        let mut sc = snapshot_cache().lock().unwrap_or_else(|e| e.into_inner());
        sc.get_snapshot_by_id(snapshot_id)?
    };
    Some(ambiguity(&files, input))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn caches_and_analyzes_without_reparse() {
        let (a, reused_a) = parse_file_cached(
            "store-test-a",
            "a.ts",
            &[],
            "export function save() {}",
            true,
            16,
        );
        assert!(!reused_a);
        assert_eq!(a.graph.symbols.len(), 1);
        let (_, reused_a2) = parse_file_cached("store-test-a", "a.ts", &[], "", true, 16);
        assert!(reused_a2);

        let _ = parse_file_cached(
            "store-test-b",
            "b.ts",
            &[],
            "import { save } from './a'\nexport function run() { save() }",
            true,
            16,
        );
        let refs = vec![
            CachedFileRef {
                key: "store-test-a".into(),
                file: "a.ts".into(),
                targets: vec![],
            },
            CachedFileRef {
                key: "store-test-b".into(),
                file: "b.ts".into(),
                targets: vec![Some("a.ts".into())],
            },
        ];
        let (_, hits) = analyze_cached(
            &refs,
            "callers",
            |s| s == "save",
            1,
            &HashSet::new(),
            false,
            None,
            &HashSet::new(),
            false,
            &AnalyzeOptions {
                to: None,
                to_file: None,
                ranges: None,
            },
        )
        .unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].file, "b.ts");
    }
}
