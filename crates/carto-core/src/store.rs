use crate::graph::{AnalyzeOptions, analyze};
use crate::modules::GraphHit;
use crate::questions::{AmbiguityInput, ambiguity};
use crate::scan::{GraphFile, ParseResult, is_typescript_like, parse_non_ts_file};
use crate::syntax::parse_typescript;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::{Arc, Mutex, OnceLock};

struct LruGraphStore {
    entries: HashMap<String, Arc<ParseResult>>,
    order: VecDeque<String>,
}

const GLOBAL_STORE_CAP: usize = 1024;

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
        // Never let a single repo's small maxEntries shrink the process-wide store below 256.
        let cap = limit.clamp(256, GLOBAL_STORE_CAP);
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

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CachedFileRef {
    pub key: String,
    pub file: String,
    pub targets: Vec<Option<String>>,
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
    } else {
        parse_non_ts_file(file, lines, content)
    };
    let should_cache = cache
        && !parsed.incomplete
        && parsed.decls.len() + parsed.graph.calls.len() + parsed.graph.imports.len() <= 2048;
    let arc = Arc::new(parsed);
    if should_cache {
        let mut guard = global_store().lock().unwrap_or_else(|e| e.into_inner());
        guard.insert(key.to_string(), Arc::clone(&arc), limit);
    }
    (arc, false)
}

/// Resolve a list of `CachedFileRef` handles against the Rust store, applying each
/// request's authorized import target overlay without touching the cached `Arc`.
/// Returns `None` if any handle has been evicted from the store.
fn hydrate_refs(refs: &[CachedFileRef]) -> Option<Vec<GraphFile>> {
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
    Some(out)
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
) -> Option<Vec<GraphHit>> {
    let files = hydrate_refs(refs)?;
    Some(analyze(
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

pub fn ambiguity_cached(refs: &[CachedFileRef], input: &AmbiguityInput) -> Option<Option<String>> {
    let files = hydrate_refs(refs)?;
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
        let hits = analyze_cached(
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
