use crate::modules::GraphHit;
use crate::rust_syntax::extract_rust_imports;
use crate::utf16::LineIndex;
use std::collections::{HashMap, HashSet};
use tree_sitter::{Node, Parser, Tree};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
struct SymKey(usize, usize); // (file_idx, local_sym_id)

#[derive(Clone)]
struct LocalSym {
    name: String,
    kind: &'static str,
    byte_pos: u32,
    exported: bool,
    top_level: bool,
    is_param: bool,
}

#[derive(Clone)]
enum ExportEntry {
    Local(SymKey),
    Reexport { target_file: usize, original: String },
    Namespace(usize),
}

#[derive(Default)]
struct ExportTable {
    named: HashMap<String, ExportEntry>,
    stars: Vec<usize>,
}

struct RustUnit<'a> {
    file: &'a str,
    source: &'a str,
    line_index: LineIndex<'a>,
    tree: Tree,
    syms: Vec<LocalSym>,
    /// Top-level local symbol lookup by name.
    top_by_name: HashMap<String, usize>,
    /// Exports from this file (`pub` items + `pub use` re-exports + `pub mod` namespaces).
    exports: ExportTable,
    /// Imported symbol bindings: `local_name -> (target_file_idx, original_name)`
    imports: HashMap<String, (usize, String)>,
    /// Imported module namespaces: `local_name -> target_file_idx`
    namespaces: HashMap<String, usize>,
    /// Wildcard imports (`use foo::*;`): list of target file indices.
    glob_imports: Vec<usize>,
    /// Direct path import targets: `specifier -> target_file_idx`
    path_targets: HashMap<String, usize>,
    /// Function parameter local symbol IDs keyed by function's local symbol ID.
    fn_params: HashMap<usize, Vec<usize>>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Mode {
    Definitions,
    Usages,
    Hierarchy,
    Implementations,
    Flow,
}

struct Link {
    to: SymKey,
    at_file: usize,
    at_pos: u32,
    kind: String,
}

fn text<'a>(source: &'a str, node: Node<'_>) -> &'a str {
    source.get(node.byte_range()).unwrap_or("")
}

fn has_pub(source: &str, node: Node<'_>) -> bool {
    let mut c = node.walk();
    for ch in node.children(&mut c) {
        if ch.kind() == "visibility_modifier" {
            return text(source, ch).trim() != "pub(self)";
        }
    }
    false
}

fn extract_pat_ident<'a>(source: &'a str, pat: Node<'_>) -> Option<(String, u32)> {
    match pat.kind() {
        "identifier" => Some((text(source, pat).to_string(), pat.start_byte() as u32)),
        "mut_pattern" | "ref_pattern" => {
            let mut c = pat.walk();
            for ch in pat.named_children(&mut c) {
                if let Some(res) = extract_pat_ident(source, ch) {
                    return Some(res);
                }
            }
            None
        }
        _ => None,
    }
}

fn collect_path_segs(source: &str, node: Node<'_>, out: &mut Vec<String>) {
    match node.kind() {
        "scoped_identifier" | "scoped_type_identifier" => {
            if let Some(p) = node.child_by_field_name("path") {
                collect_path_segs(source, p, out);
            }
            if let Some(n) = node.child_by_field_name("name") {
                out.push(text(source, n).to_string());
            }
        }
        "identifier" | "type_identifier" | "crate" | "self" | "super" => {
            out.push(text(source, node).to_string());
        }
        "generic_type" => {
            if let Some(t) = node.child_by_field_name("type") {
                collect_path_segs(source, t, out);
            }
        }
        _ => {}
    }
}

fn unwrap_value<'b>(source: &str, mut node: Node<'b>) -> Node<'b> {
    for _ in 0..16 {
        match node.kind() {
            "parenthesized_expression"
            | "try_expression"
            | "await_expression"
            | "reference_expression"
            | "dereference_expression" => {
                if let Some(inner) = node.child_by_field_name("value").or_else(|| {
                    let mut c = node.walk();
                    node.named_children(&mut c)
                        .find(|ch| ch.kind() != "mutable_specifier")
                }) {
                    node = inner;
                    continue;
                }
                break;
            }
            "call_expression" => {
                if let Some(fun) = node.child_by_field_name("function")
                    && fun.kind() == "field_expression"
                    && let Some(field) = fun.child_by_field_name("field")
                    && matches!(
                        text(source, field),
                        "clone" | "unwrap" | "expect" | "as_ref" | "as_mut" | "borrow" | "borrow_mut"
                    )
                    && let Some(recv) = fun.child_by_field_name("value")
                {
                    node = recv;
                    continue;
                }
                break;
            }
            _ => break,
        }
    }
    node
}

fn kind_matches(kinds: &HashSet<String>, sym_kind: &str) -> bool {
    if kinds.is_empty() {
        return true;
    }
    if kinds.contains(sym_kind) {
        return true;
    }
    // Allow both `fn` and `function`, `struct` and `class`, `trait` and `interface` interchangeably.
    match sym_kind {
        "fn" => kinds.contains("function"),
        "function" => kinds.contains("fn"),
        "struct" => kinds.contains("class"),
        "trait" => kinds.contains("interface"),
        _ => false,
    }
}

fn collect_decls_in_container(
    source: &str,
    container: Node<'_>,
    fi: usize,
    top_level: bool,
    syms: &mut Vec<LocalSym>,
    top_by_name: &mut HashMap<String, usize>,
    exports: &mut ExportTable,
    fn_params: &mut HashMap<usize, Vec<usize>>,
) {
    let mut c = container.walk();
    for child in container.named_children(&mut c) {
        if syms.len() >= 16384 {
            return;
        }
        match child.kind() {
            "function_item" => {
                let Some(name_node) = child.child_by_field_name("name") else {
                    continue;
                };
                let name = text(source, name_node).to_string();
                let exported = has_pub(source, child);
                let sid = syms.len();
                syms.push(LocalSym {
                    name: name.clone(),
                    kind: "fn",
                    byte_pos: name_node.start_byte() as u32,
                    exported,
                    top_level,
                    is_param: false,
                });
                if top_level {
                    top_by_name.entry(name.clone()).or_insert(sid);
                    if exported {
                        exports
                            .named
                            .insert(name, ExportEntry::Local(SymKey(fi, sid)));
                    }
                }
                if let Some(params) = child.child_by_field_name("parameters") {
                    let mut p_ids = Vec::new();
                    let mut pc = params.walk();
                    for p in params.named_children(&mut pc) {
                        if p.kind() == "parameter"
                            && let Some(pat) = p.child_by_field_name("pattern")
                            && let Some((pname, ppos)) = extract_pat_ident(source, pat)
                        {
                            let pid = syms.len();
                            syms.push(LocalSym {
                                name: pname,
                                kind: "param",
                                byte_pos: ppos,
                                exported: false,
                                top_level: false,
                                is_param: true,
                            });
                            p_ids.push(pid);
                        }
                    }
                    fn_params.insert(sid, p_ids);
                }
            }
            "struct_item" | "enum_item" | "trait_item" | "type_item" | "const_item"
            | "static_item" | "macro_definition" => {
                let Some(name_node) = child.child_by_field_name("name") else {
                    continue;
                };
                let name = text(source, name_node).to_string();
                let kind = match child.kind() {
                    "struct_item" => "struct",
                    "enum_item" => "enum",
                    "trait_item" => "trait",
                    "type_item" => "type",
                    "const_item" => "const",
                    "static_item" => "static",
                    _ => "macro",
                };
                let exported = has_pub(source, child);
                let sid = syms.len();
                syms.push(LocalSym {
                    name: name.clone(),
                    kind,
                    byte_pos: name_node.start_byte() as u32,
                    exported,
                    top_level,
                    is_param: false,
                });
                if top_level {
                    top_by_name.entry(name.clone()).or_insert(sid);
                    if exported {
                        exports
                            .named
                            .insert(name.clone(), ExportEntry::Local(SymKey(fi, sid)));
                    }
                }
                if child.kind() == "trait_item"
                    && let Some(body) = child.child_by_field_name("body")
                {
                    let mut mc = body.walk();
                    for member in body.named_children(&mut mc) {
                        if matches!(member.kind(), "function_item" | "function_signature_item")
                            && let Some(mn) = member.child_by_field_name("name")
                        {
                            let mname = format!("{name}.{}", text(source, mn));
                            let msid = syms.len();
                            syms.push(LocalSym {
                                name: mname.clone(),
                                kind: "method",
                                byte_pos: mn.start_byte() as u32,
                                exported,
                                top_level: false,
                                is_param: false,
                            });
                            top_by_name.entry(mname).or_insert(msid);
                        }
                    }
                }
            }
            "impl_item" => {
                let Some(ty_node) = child.child_by_field_name("type") else {
                    continue;
                };
                let mut segs = Vec::new();
                collect_path_segs(source, ty_node, &mut segs);
                let Some(type_name) = segs.pop() else {
                    continue;
                };
                let is_trait_impl = child.child_by_field_name("trait").is_some();
                if let Some(body) = child.child_by_field_name("body") {
                    let mut mc = body.walk();
                    for member in body.named_children(&mut mc) {
                        if member.kind() == "function_item"
                            && let Some(mn) = member.child_by_field_name("name")
                        {
                            let mname = format!("{type_name}.{}", text(source, mn));
                            let exported = is_trait_impl || has_pub(source, member);
                            let msid = syms.len();
                            syms.push(LocalSym {
                                name: mname.clone(),
                                kind: "method",
                                byte_pos: mn.start_byte() as u32,
                                exported,
                                top_level: false,
                                is_param: false,
                            });
                            top_by_name.entry(mname).or_insert(msid);
                            if let Some(params) = member.child_by_field_name("parameters") {
                                let mut p_ids = Vec::new();
                                let mut pc = params.walk();
                                for p in params.named_children(&mut pc) {
                                    if p.kind() == "parameter"
                                        && let Some(pat) = p.child_by_field_name("pattern")
                                        && let Some((pname, ppos)) = extract_pat_ident(source, pat)
                                    {
                                        let pid = syms.len();
                                        syms.push(LocalSym {
                                            name: pname,
                                            kind: "param",
                                            byte_pos: ppos,
                                            exported: false,
                                            top_level: false,
                                            is_param: true,
                                        });
                                        p_ids.push(pid);
                                    }
                                }
                                fn_params.insert(msid, p_ids);
                            }
                        }
                    }
                }
            }
            "mod_item" => {
                let Some(name_node) = child.child_by_field_name("name") else {
                    continue;
                };
                let name = text(source, name_node).to_string();
                let exported = has_pub(source, child);
                let sid = syms.len();
                syms.push(LocalSym {
                    name: name.clone(),
                    kind: "mod",
                    byte_pos: name_node.start_byte() as u32,
                    exported,
                    top_level,
                    is_param: false,
                });
                if top_level {
                    top_by_name.entry(name).or_insert(sid);
                }
                if let Some(body) = child.child_by_field_name("body") {
                    collect_decls_in_container(
                        source,
                        body,
                        fi,
                        false,
                        syms,
                        top_by_name,
                        exports,
                        fn_params,
                    );
                }
            }
            _ => {}
        }
    }
}

fn resolve_export(
    units: &[RustUnit<'_>],
    fi: usize,
    name: &str,
    seen: &mut HashSet<(usize, String)>,
) -> Option<SymKey> {
    if !seen.insert((fi, name.to_string())) {
        return None;
    }
    let unit = &units[fi];
    if let Some(entry) = unit.exports.named.get(name) {
        return match entry {
            ExportEntry::Local(sym) => Some(*sym),
            ExportEntry::Reexport {
                target_file,
                original,
            } => resolve_export(units, *target_file, original, seen),
            ExportEntry::Namespace(_) => None,
        };
    }
    // Check direct top-level symbol in file (Rust `pub(crate)` / sibling visibility or private within crate tests)
    if let Some(&sid) = unit.top_by_name.get(name)
        && unit.syms[sid].exported
    {
        return Some(SymKey(fi, sid));
    }
    let mut found: Option<SymKey> = None;
    for &star_fi in &unit.exports.stars {
        let mut branch_seen = seen.clone();
        if let Some(cand) = resolve_export(units, star_fi, name, &mut branch_seen) {
            if let Some(prev) = found
                && prev != cand
            {
                return None;
            }
            found = Some(cand);
        }
    }
    found
}

fn resolve_ident(units: &[RustUnit<'_>], fi: usize, name: &str) -> Option<SymKey> {
    let unit = &units[fi];
    if let Some(&sid) = unit.top_by_name.get(name) {
        return Some(SymKey(fi, sid));
    }
    if let Some((tidx, orig)) = unit.imports.get(name) {
        let mut seen = HashSet::new();
        return resolve_export(units, *tidx, orig, &mut seen);
    }
    // Wildcard imports (`use foo::*;`) — return only when unambiguous!
    let mut found: Option<SymKey> = None;
    for &glob_fi in &unit.glob_imports {
        let mut seen = HashSet::new();
        if let Some(cand) = resolve_export(units, glob_fi, name, &mut seen) {
            if let Some(prev) = found
                && prev != cand
            {
                return None;
            }
            found = Some(cand);
        }
    }
    found
}

fn resolve_export_namespace(units: &[RustUnit<'_>], fi: usize, name: &str) -> Option<usize> {
    let mut cur_fi = fi;
    let mut cur_name = name.to_string();
    let mut seen = HashSet::new();
    while seen.insert((cur_fi, cur_name.clone())) {
        let unit = &units[cur_fi];
        match unit.exports.named.get(&cur_name) {
            Some(ExportEntry::Namespace(target_fi)) => return Some(*target_fi),
            Some(ExportEntry::Reexport {
                target_file,
                original,
            }) => {
                cur_fi = *target_file;
                cur_name = original.clone();
            }
            _ => return None,
        }
    }
    None
}

fn resolve_scoped(units: &[RustUnit<'_>], fi: usize, segs: &[String]) -> Option<SymKey> {
    if segs.is_empty() {
        return None;
    }
    if segs.len() == 1 {
        return resolve_ident(units, fi, &segs[0]);
    }
    let unit = &units[fi];
    let last = segs.last()?;
    let head = &segs[0];
    // `ns::Item` where `ns` is a local module/namespace import
    if segs.len() == 2 {
        if head == "self" {
            return resolve_ident(units, fi, last);
        }
        if let Some(&ns_fi) = unit.namespaces.get(head) {
            let mut seen = HashSet::new();
            return resolve_export(units, ns_fi, last, &mut seen);
        }
        if let Some((imp_fi, orig)) = unit.imports.get(head)
            && let Some(ns_fi) = resolve_export_namespace(units, *imp_fi, orig)
        {
            let mut seen = HashSet::new();
            return resolve_export(units, ns_fi, last, &mut seen);
        }
        // `Type::method` associated function
        if let Some(type_sym) = resolve_ident(units, fi, head) {
            let type_name = &units[type_sym.0].syms[type_sym.1].name;
            let method_key = format!("{type_name}.{last}");
            if let Some(&msid) = units[type_sym.0].top_by_name.get(&method_key) {
                return Some(SymKey(type_sym.0, msid));
            }
            // Also search sibling files for inherent/trait impl methods
            for (ofi, ounit) in units.iter().enumerate() {
                if let Some(&msid) = ounit.top_by_name.get(&method_key) {
                    return Some(SymKey(ofi, msid));
                }
            }
        }
    }
    // Full path like `crate::mod::Item` or `super::mod::Item` using resolved edges
    let prefix = segs[..segs.len() - 1].join("::");
    if let Some(&tidx) = unit.path_targets.get(&prefix) {
        let mut seen = HashSet::new();
        return resolve_export(units, tidx, last, &mut seen);
    }
    // `crate::mod::Type::method`
    if segs.len() >= 3 {
        let mod_prefix = segs[..segs.len() - 2].join("::");
        let ty_name = &segs[segs.len() - 2];
        if let Some(&tidx) = unit.path_targets.get(&mod_prefix) {
            let method_key = format!("{ty_name}.{last}");
            if let Some(&msid) = units[tidx].top_by_name.get(&method_key) {
                return Some(SymKey(tidx, msid));
            }
        }
    }
    None
}

#[allow(clippy::too_many_arguments)]
pub(super) fn semantic_report_rust(
    windows: &[(String, String)],
    edges: &[(String, String, String)],
    mode_str: &str,
    mut matches: impl FnMut(&str) -> bool,
    depth: u32,
    target_file: Option<&str>,
    expression: Option<&str>,
    exported_only: bool,
    kinds: &HashSet<String>,
) -> Vec<GraphHit> {
    let mode = match mode_str {
        "definitions" => Mode::Definitions,
        "usages" => Mode::Usages,
        "hierarchy" => Mode::Hierarchy,
        "implementations" => Mode::Implementations,
        "flow" => Mode::Flow,
        _ => return Vec::new(),
    };

    let file_to_idx: HashMap<&str, usize> = windows
        .iter()
        .enumerate()
        .map(|(i, (f, _))| (f.as_str(), i))
        .collect();

    let mut import_targets: HashMap<(&str, &str), usize> = HashMap::new();
    for (from, spec, tgt) in edges {
        if let Some(&tidx) = file_to_idx.get(tgt.as_str()) {
            import_targets.insert((from.as_str(), spec.as_str()), tidx);
        }
    }

    let mut parser = Parser::new();
    if parser
        .set_language(&tree_sitter_rust::LANGUAGE.into())
        .is_err()
    {
        return Vec::new();
    }

    let mut units: Vec<RustUnit<'_>> = Vec::with_capacity(windows.len());
    for (fi, (file, source)) in windows.iter().enumerate() {
        let Some(tree) = parser.parse(source.as_str(), None) else {
            continue;
        };
        let line_index = LineIndex::new(source.as_str());
        let mut syms = Vec::new();
        let mut top_by_name = HashMap::new();
        let mut exports = ExportTable::default();
        let mut fn_params = HashMap::new();
        collect_decls_in_container(
            source.as_str(),
            tree.root_node(),
            fi,
            true,
            &mut syms,
            &mut top_by_name,
            &mut exports,
            &mut fn_params,
        );

        let mut imports = HashMap::new();
        let mut namespaces = HashMap::new();
        let mut glob_imports = Vec::new();
        let mut path_targets = HashMap::new();

        for (from, spec, tgt) in edges {
            if from == file
                && let Some(&tidx) = file_to_idx.get(tgt.as_str())
            {
                path_targets.insert(spec.clone(), tidx);
            }
        }

        if let Some(parsed_imports) = extract_rust_imports(source.as_str()) {
            for imp in parsed_imports {
                let Some(&tidx) = import_targets.get(&(file.as_str(), imp.specifier.as_str()))
                else {
                    continue;
                };
                path_targets.entry(imp.specifier.clone()).or_insert(tidx);
                if let Some(bs) = imp.bindings {
                    for b in bs {
                        if imp.reexport == Some(true) {
                            if b.local == "*" && b.original == "*" {
                                exports.stars.push(tidx);
                            } else if b.original == "*" {
                                exports
                                    .named
                                    .insert(b.local.clone(), ExportEntry::Namespace(tidx));
                                namespaces.insert(b.local, tidx);
                            } else {
                                exports.named.insert(
                                    b.local.clone(),
                                    ExportEntry::Reexport {
                                        target_file: tidx,
                                        original: b.original.clone(),
                                    },
                                );
                                imports.insert(b.local, (tidx, b.original));
                            }
                        } else if b.local == "*" && b.original == "*" {
                            glob_imports.push(tidx);
                        } else if b.original == "*" {
                            namespaces.insert(b.local, tidx);
                        } else {
                            imports.insert(b.local, (tidx, b.original));
                        }
                    }
                }
            }
        }

        units.push(RustUnit {
            file: file.as_str(),
            source: source.as_str(),
            line_index,
            tree,
            syms,
            top_by_name,
            exports,
            imports,
            namespaces,
            glob_imports,
            path_targets,
            fn_params,
        });
    }

    let mut match_cache: HashMap<String, bool> = HashMap::new();
    let mut is_match = |name: &str| -> bool {
        if let Some(&v) = match_cache.get(name) {
            return v;
        }
        let v = matches(name);
        match_cache.insert(name.to_string(), v);
        v
    };

    let mut selected = |key: SymKey| -> bool {
        let u = &units[key.0];
        let s = &u.syms[key.1];
        if let Some(tf) = target_file
            && u.file != tf
        {
            return false;
        }
        let tail = s.name.rsplit('.').next().unwrap_or(&s.name);
        is_match(&s.name) || is_match(tail)
    };

    let sym_label = |key: SymKey| -> String {
        let u = &units[key.0];
        format!("{}:{}", u.file, u.syms[key.1].name)
    };

    let mut hits: Vec<GraphHit> = Vec::new();
    let mut record = |fi: usize,
                      byte_pos: u32,
                      kind: &str,
                      symbol: &str,
                      target: Option<String>,
                      hop: Option<u32>,
                      conf: &str,
                      score_bonus: i32| {
        let unit = &units[fi];
        let (line, col) = unit.line_index.line_col_utf16(byte_pos as usize);
        let hop_str = hop.map(|h| format!("hop={h} ")).unwrap_or_default();
        let target_str = target
            .as_deref()
            .map(|t| format!(" {t}"))
            .unwrap_or_default();
        hits.push(GraphHit {
            file: unit.file.to_string(),
            line: line + 1,
            col: Some(col + 1),
            kind: kind.to_string(),
            symbol: symbol.to_string(),
            target,
            hop,
            conf: conf.to_string(),
            score: 100 - hop.unwrap_or(0) as i32 + score_bonus,
            text: format!(
                "{conf} {}:{} {hop_str}{symbol} {kind}{target_str}",
                unit.file,
                line + 1
            ),
        });
    };

    // Mode::Definitions
    if mode == Mode::Definitions {
        for (fi, unit) in units.iter().enumerate() {
            if let Some(tf) = target_file
                && unit.file != tf
            {
                continue;
            }
            for (sid, sym) in unit.syms.iter().enumerate() {
                let key = SymKey(fi, sid);
                if sym.is_param && !kinds.contains("param") {
                    continue;
                }
                if exported_only && !sym.exported {
                    continue;
                }
                if !kind_matches(kinds, sym.kind) {
                    continue;
                }
                if !selected(key) {
                    continue;
                }
                let bonus = if sym.exported { 10 } else { 0 }
                    + if sym.top_level { 5 } else { 0 };
                record(
                    fi,
                    sym.byte_pos,
                    "definition",
                    &sym.name,
                    None,
                    None,
                    "R",
                    bonus,
                );
            }
        }
        return hits;
    }

    // Mode::Usages
    if mode == Mode::Usages {
        for (fi, unit) in units.iter().enumerate() {
            let root = unit.tree.root_node();
            let mut seen_sites: HashSet<(u32, String)> = HashSet::new();
            walk_usages(
                &units,
                fi,
                root,
                &mut vec![HashSet::new()],
                &mut selected,
                &mut |pos, kind, name, target_sym| {
                    let tgt = sym_label(target_sym);
                    if seen_sites.insert((pos, tgt.clone())) {
                        record(fi, pos, kind, name, Some(tgt), None, "R", 0);
                    }
                },
            );
        }
        return hits;
    }

    // Modes: Hierarchy, Implementations, Flow
    let mut links: HashMap<SymKey, Vec<Link>> = HashMap::new();
    let mut roots: Vec<SymKey> = Vec::new();
    let mut root_set: HashSet<SymKey> = HashSet::new();
    let mut add_root = |s: SymKey| {
        if root_set.insert(s) {
            roots.push(s);
        }
    };
    let mut add_link = |from: Option<SymKey>,
                        to: Option<SymKey>,
                        at_file: usize,
                        at_pos: u32,
                        kind: &str| {
        if let (Some(f), Some(t)) = (from, to)
            && f != t
        {
            links.entry(f).or_default().push(Link {
                to: t,
                at_file,
                at_pos,
                kind: kind.to_string(),
            });
        }
    };

    if matches!(mode, Mode::Hierarchy | Mode::Implementations) {
        for (fi, unit) in units.iter().enumerate() {
            let mut cursor = unit.tree.root_node().walk();
            walk_hierarchy(
                &units,
                fi,
                &mut cursor,
                mode,
                &mut selected,
                &mut add_root,
                &mut add_link,
            );
        }
    } else if mode == Mode::Flow {
        // Pre-register local variables (`let`) as flow SymKeys in a side table so we can trace intra+inter-file flow!
        // We encode local `let` bindings as `(fi, base + idx)` by extending `units[fi].syms`?
        // Even cleaner: collect flow symbols per file into `flow_syms` before running BFS!
        let mut flow_syms: Vec<Vec<(String, u32)>> = units
            .iter()
            .map(|u| u.syms.iter().map(|s| (s.name.clone(), s.byte_pos)).collect())
            .collect();

        for fi in 0..units.len() {
            // Seed roots from declared symbols & function params
            for sid in 0..units[fi].syms.len() {
                let key = SymKey(fi, sid);
                if expression.is_none() && selected(key) {
                    add_root(key);
                    if let Some(params) = units[fi].fn_params.get(&sid) {
                        for &pid in params {
                            add_root(SymKey(fi, pid));
                        }
                    }
                }
            }
            let root = units[fi].tree.root_node();
            collect_flow_in_container(
                &units,
                fi,
                root,
                None,
                expression,
                &mut flow_syms,
                &mut selected,
                &mut add_root,
                &mut add_link,
            );
        }

        // BFS for Flow using `flow_syms`
        let mut frontier = roots;
        let mut reported: HashSet<String> = HashSet::new();
        let mut seen: HashSet<SymKey> = frontier.iter().copied().collect();
        for hop in 1..=depth {
            if frontier.is_empty() {
                break;
            }
            let mut next = Vec::new();
            for s in &frontier {
                let (s_name, s_pos) = &flow_syms[s.0][s.1];
                let s_label = format!("{}:{s_name}", units[s.0].file);
                for edge in links.get(s).into_iter().flatten() {
                    let (to_name, to_pos) = &flow_syms[edge.to.0][edge.to.1];
                    let to_label = format!("{}:{to_name}", units[edge.to.0].file);
                    let edge_key = format!("{s_label}@{s_pos}\0{to_label}@{to_pos}");
                    if !reported.insert(edge_key) {
                        continue;
                    }
                    record(
                        edge.at_file,
                        edge.at_pos,
                        &edge.kind,
                        s_name,
                        Some(to_label),
                        Some(hop),
                        "H",
                        0,
                    );
                    if seen.insert(edge.to) {
                        next.push(edge.to);
                    }
                }
            }
            frontier = next;
        }
        return hits;
    }

    // BFS for Hierarchy / Implementations
    let mut frontier = roots;
    let mut reported: HashSet<String> = HashSet::new();
    let mut seen: HashSet<SymKey> = frontier.iter().copied().collect();
    for hop in 1..=depth {
        if frontier.is_empty() {
            break;
        }
        let mut next: Vec<SymKey> = Vec::new();
        for s in &frontier {
            let s_sym = &units[s.0].syms[s.1];
            let s_label = sym_label(*s);
            for edge in links.get(s).into_iter().flatten() {
                let to_sym = &units[edge.to.0].syms[edge.to.1];
                let to_label = sym_label(edge.to);
                let mut pair = [
                    format!("{s_label}@{}", s_sym.byte_pos),
                    format!("{to_label}@{}", to_sym.byte_pos),
                ];
                if mode == Mode::Hierarchy {
                    pair.sort();
                }
                let edge_key = format!("{}\0{}", pair[0], pair[1]);
                if !reported.insert(edge_key) {
                    continue;
                }
                record(
                    edge.at_file,
                    edge.at_pos,
                    &edge.kind,
                    &s_sym.name,
                    Some(to_label),
                    Some(hop),
                    "R",
                    0,
                );
                if seen.insert(edge.to) {
                    next.push(edge.to);
                }
            }
        }
        frontier = next;
    }
    hits
}

fn walk_usages(
    units: &[RustUnit<'_>],
    fi: usize,
    node: Node<'_>,
    local_scopes: &mut Vec<HashSet<String>>,
    selected: &mut impl FnMut(SymKey) -> bool,
    emit: &mut impl FnMut(u32, &str, &str, SymKey),
) {
    let source = units[fi].source;
    match node.kind() {
        "use_declaration" => {
            let is_pub = has_pub(source, node);
            let kind = if is_pub { "exports" } else { "imports" };
            if let Some(arg) = node.child_by_field_name("argument") {
                walk_use_usages(units, fi, arg, &mut Vec::new(), kind, selected, emit);
            }
            return;
        }
        "block" => {
            local_scopes.push(HashSet::new());
            let mut c = node.walk();
            for ch in node.named_children(&mut c) {
                walk_usages(units, fi, ch, local_scopes, selected, emit);
            }
            local_scopes.pop();
            return;
        }
        "function_item" => {
            // Walk parameter types & return type first, then push param scope for body!
            let mut param_names = HashSet::new();
            if let Some(params) = node.child_by_field_name("parameters") {
                let mut pc = params.walk();
                for p in params.named_children(&mut pc) {
                    if p.kind() == "parameter" {
                        if let Some(ty) = p.child_by_field_name("type") {
                            walk_usages(units, fi, ty, local_scopes, selected, emit);
                        }
                        if let Some(pat) = p.child_by_field_name("pattern")
                            && let Some((pn, _)) = extract_pat_ident(source, pat)
                        {
                            param_names.insert(pn);
                        }
                    }
                }
            }
            if let Some(rt) = node.child_by_field_name("return_type") {
                walk_usages(units, fi, rt, local_scopes, selected, emit);
            }
            if let Some(body) = node.child_by_field_name("body") {
                local_scopes.push(param_names);
                walk_usages(units, fi, body, local_scopes, selected, emit);
                local_scopes.pop();
            }
            return;
        }
        "let_declaration" => {
            if let Some(ty) = node.child_by_field_name("type") {
                walk_usages(units, fi, ty, local_scopes, selected, emit);
            }
            if let Some(val) = node.child_by_field_name("value") {
                walk_usages(units, fi, val, local_scopes, selected, emit);
            }
            if let Some(pat) = node.child_by_field_name("pattern")
                && let Some((name, _)) = extract_pat_ident(source, pat)
                && let Some(scope) = local_scopes.last_mut()
            {
                scope.insert(name);
            }
            return;
        }
        "struct_item" | "enum_item" | "trait_item" | "type_item" | "const_item" | "static_item"
        | "mod_item" => {
            // Skip declaration name identifier itself, walk children (field types, bounds, values, bodies)
            let name_id = node.child_by_field_name("name").map(|n| n.id());
            let mut c = node.walk();
            for ch in node.named_children(&mut c) {
                if Some(ch.id()) == name_id {
                    continue;
                }
                walk_usages(units, fi, ch, local_scopes, selected, emit);
            }
            return;
        }
        "struct_expression" => {
            if let Some(name_node) = node.child_by_field_name("name") {
                let mut segs = Vec::new();
                collect_path_segs(source, name_node, &mut segs);
                if let Some(sym) = resolve_scoped(units, fi, &segs)
                    && selected(sym)
                {
                    let lname = segs.last().map(|s| s.as_str()).unwrap_or("");
                    emit(name_node.start_byte() as u32, "constructs", lname, sym);
                }
            }
            if let Some(body) = node.child_by_field_name("body") {
                let mut c = body.walk();
                for ch in body.named_children(&mut c) {
                    walk_usages(units, fi, ch, local_scopes, selected, emit);
                }
            }
            return;
        }
        "call_expression" => {
            if let Some(mut fun) = node.child_by_field_name("function") {
                if fun.kind() == "generic_function" {
                    if let Some(ta) = fun.child_by_field_name("type_arguments") {
                        walk_usages(units, fi, ta, local_scopes, selected, emit);
                    }
                    fun = fun.child_by_field_name("function").unwrap_or(fun);
                }
                match fun.kind() {
                    "identifier" => {
                        let name = text(source, fun);
                        let shadowed = local_scopes.iter().any(|s| s.contains(name));
                        if !shadowed
                            && let Some(sym) = resolve_ident(units, fi, name)
                            && selected(sym)
                        {
                            emit(fun.start_byte() as u32, "calls", name, sym);
                        }
                    }
                    "scoped_identifier" => {
                        let mut segs = Vec::new();
                        collect_path_segs(source, fun, &mut segs);
                        if let Some(sym) = resolve_scoped(units, fi, &segs)
                            && selected(sym)
                        {
                            let pos = fun
                                .child_by_field_name("name")
                                .map(|n| n.start_byte() as u32)
                                .unwrap_or(fun.start_byte() as u32);
                            let lname = segs.last().map(|s| s.as_str()).unwrap_or("");
                            let call_kind = if lname == "new" { "constructs" } else { "calls" };
                            emit(pos, call_kind, lname, sym);
                        }
                        // Also emit `type` / `constructs` on the struct in `Store::new()` if `Store` is selected!
                        if segs.len() >= 2
                            && let Some(ty_sym) = resolve_scoped(units, fi, &segs[..segs.len() - 1])
                            && selected(ty_sym)
                        {
                            let ty_name = &segs[segs.len() - 2];
                            let kind = if segs.last().map(|s| s.as_str()) == Some("new") {
                                "constructs"
                            } else {
                                "reads"
                            };
                            emit(fun.start_byte() as u32, kind, ty_name, ty_sym);
                        }
                    }
                    _ => walk_usages(units, fi, fun, local_scopes, selected, emit),
                }
            }
            if let Some(args) = node.child_by_field_name("arguments") {
                walk_usages(units, fi, args, local_scopes, selected, emit);
            }
            return;
        }
        "assignment_expression" | "compound_assignment_expr" => {
            if let Some(left) = node.child_by_field_name("left") {
                if left.kind() == "identifier" {
                    let name = text(source, left);
                    let shadowed = local_scopes.iter().any(|s| s.contains(name));
                    if !shadowed
                        && let Some(sym) = resolve_ident(units, fi, name)
                        && selected(sym)
                    {
                        emit(left.start_byte() as u32, "writes", name, sym);
                    }
                } else {
                    walk_usages(units, fi, left, local_scopes, selected, emit);
                }
            }
            if let Some(right) = node.child_by_field_name("right") {
                walk_usages(units, fi, right, local_scopes, selected, emit);
            }
            return;
        }
        "scoped_type_identifier" | "type_identifier" => {
            let mut segs = Vec::new();
            collect_path_segs(source, node, &mut segs);
            if let Some(sym) = resolve_scoped(units, fi, &segs)
                && selected(sym)
            {
                let pos = node
                    .child_by_field_name("name")
                    .map(|n| n.start_byte() as u32)
                    .unwrap_or(node.start_byte() as u32);
                let lname = segs.last().map(|s| s.as_str()).unwrap_or("");
                emit(pos, "type", lname, sym);
            }
            return;
        }
        "scoped_identifier" => {
            let mut segs = Vec::new();
            collect_path_segs(source, node, &mut segs);
            if let Some(sym) = resolve_scoped(units, fi, &segs)
                && selected(sym)
            {
                let pos = node
                    .child_by_field_name("name")
                    .map(|n| n.start_byte() as u32)
                    .unwrap_or(node.start_byte() as u32);
                let lname = segs.last().map(|s| s.as_str()).unwrap_or("");
                emit(pos, "reads", lname, sym);
            }
            return;
        }
        "identifier" => {
            // Ignore field names in `field_expression`, `field_initializer`, `field_declaration`, `shorthand_field_initializer` unless value
            if let Some(parent) = node.parent() {
                if parent.kind() == "field_expression"
                    && parent.child_by_field_name("field").map(|n| n.id()) == Some(node.id())
                {
                    return;
                }
                if parent.kind() == "field_initializer"
                    && parent.child_by_field_name("field").map(|n| n.id()) == Some(node.id())
                {
                    return;
                }
            }
            let name = text(source, node);
            let shadowed = local_scopes.iter().any(|s| s.contains(name));
            if !shadowed
                && let Some(sym) = resolve_ident(units, fi, name)
                && selected(sym)
            {
                emit(node.start_byte() as u32, "reads", name, sym);
            }
            return;
        }
        _ => {}
    }

    let mut c = node.walk();
    for ch in node.named_children(&mut c) {
        walk_usages(units, fi, ch, local_scopes, selected, emit);
    }
}

fn walk_use_usages(
    units: &[RustUnit<'_>],
    fi: usize,
    node: Node<'_>,
    prefix: &mut Vec<String>,
    kind: &str,
    selected: &mut impl FnMut(SymKey) -> bool,
    emit: &mut impl FnMut(u32, &str, &str, SymKey),
) {
    let source = units[fi].source;
    match node.kind() {
        "identifier" => {
            let name = text(source, node).to_string();
            let mut segs = prefix.clone();
            segs.push(name.clone());
            if let Some(sym) = resolve_scoped(units, fi, &segs)
                && selected(sym)
            {
                emit(node.start_byte() as u32, kind, &name, sym);
            }
        }
        "scoped_identifier" => {
            let mut segs = prefix.clone();
            collect_path_segs(source, node, &mut segs);
            if let Some(sym) = resolve_scoped(units, fi, &segs)
                && selected(sym)
            {
                let pos = node
                    .child_by_field_name("name")
                    .map(|n| n.start_byte() as u32)
                    .unwrap_or(node.start_byte() as u32);
                let lname = segs.last().map(|s| s.as_str()).unwrap_or("");
                emit(pos, kind, lname, sym);
            }
        }
        "use_as_clause" => {
            if let Some(path) = node.child_by_field_name("path") {
                let mut segs = prefix.clone();
                collect_path_segs(source, path, &mut segs);
                if let Some(sym) = resolve_scoped(units, fi, &segs)
                    && selected(sym)
                {
                    let alias_node = node.child_by_field_name("alias").unwrap_or(path);
                    let lname = text(source, alias_node);
                    emit(alias_node.start_byte() as u32, kind, lname, sym);
                }
            }
        }
        "scoped_use_list" => {
            let saved = prefix.len();
            if let Some(p) = node.child_by_field_name("path") {
                collect_path_segs(source, p, prefix);
            }
            if let Some(list) = node.child_by_field_name("list") {
                walk_use_usages(units, fi, list, prefix, kind, selected, emit);
            }
            prefix.truncate(saved);
        }
        "use_list" => {
            let mut c = node.walk();
            for ch in node.named_children(&mut c) {
                walk_use_usages(units, fi, ch, prefix, kind, selected, emit);
            }
        }
        _ => {}
    }
}

fn walk_hierarchy(
    units: &[RustUnit<'_>],
    fi: usize,
    cursor: &mut tree_sitter::TreeCursor<'_>,
    mode: Mode,
    selected: &mut impl FnMut(SymKey) -> bool,
    add_root: &mut impl FnMut(SymKey),
    add_link: &mut impl FnMut(Option<SymKey>, Option<SymKey>, usize, u32, &str),
) {
    let source = units[fi].source;
    let node = cursor.node();
    match node.kind() {
        "trait_item" => {
            if let Some(name_node) = node.child_by_field_name("name") {
                let tname = text(source, name_node);
                if let Some(child) = resolve_ident(units, fi, tname) {
                    if selected(child) {
                        add_root(child);
                    }
                    if let Some(bounds) = node.child_by_field_name("bounds") {
                        let mut bc = bounds.walk();
                        for b in bounds.named_children(&mut bc) {
                            let mut segs = Vec::new();
                            collect_path_segs(source, b, &mut segs);
                            if let Some(parent) = resolve_scoped(units, fi, &segs) {
                                if selected(parent) {
                                    add_root(parent);
                                }
                                add_link(
                                    Some(parent),
                                    Some(child),
                                    fi,
                                    name_node.start_byte() as u32,
                                    "extended by",
                                );
                                if mode == Mode::Hierarchy {
                                    add_link(
                                        Some(child),
                                        Some(parent),
                                        fi,
                                        b.start_byte() as u32,
                                        "extends",
                                    );
                                }
                            }
                        }
                    }
                }
            }
        }
        "impl_item" => {
            if let (Some(trait_node), Some(type_node)) = (
                node.child_by_field_name("trait"),
                node.child_by_field_name("type"),
            ) {
                let mut tsegs = Vec::new();
                collect_path_segs(source, trait_node, &mut tsegs);
                let mut csegs = Vec::new();
                collect_path_segs(source, type_node, &mut csegs);
                let parent = resolve_scoped(units, fi, &tsegs);
                let child = resolve_scoped(units, fi, &csegs);
                if let Some(p) = parent
                    && selected(p)
                {
                    add_root(p);
                }
                if let Some(c) = child
                    && selected(c)
                {
                    add_root(c);
                }
                add_link(
                    parent,
                    child,
                    fi,
                    type_node.start_byte() as u32,
                    "implemented by",
                );
                if mode == Mode::Hierarchy {
                    add_link(
                        child,
                        parent,
                        fi,
                        trait_node.start_byte() as u32,
                        "implements",
                    );
                }
                // Also link trait method -> impl method for `implementations`!
                if let (Some(p), Some(c)) = (parent, child)
                    && let Some(body) = node.child_by_field_name("body")
                {
                    let trait_name = &units[p.0].syms[p.1].name;
                    let struct_name = &units[c.0].syms[c.1].name;
                    let mut mc = body.walk();
                    for member in body.named_children(&mut mc) {
                        if member.kind() == "function_item"
                            && let Some(mn) = member.child_by_field_name("name")
                        {
                            let short = text(source, mn);
                            let t_method_key = format!("{trait_name}.{short}");
                            let c_method_key = format!("{struct_name}.{short}");
                            if let (Some(&t_msid), Some(&c_msid)) = (
                                units[p.0].top_by_name.get(&t_method_key),
                                units[fi].top_by_name.get(&c_method_key),
                            ) {
                                let tm = SymKey(p.0, t_msid);
                                let cm = SymKey(fi, c_msid);
                                if selected(tm) {
                                    add_root(tm);
                                }
                                add_link(
                                    Some(tm),
                                    Some(cm),
                                    fi,
                                    mn.start_byte() as u32,
                                    "implemented by",
                                );
                            }
                        }
                    }
                }
            }
        }
        _ => {}
    }

    if cursor.goto_first_child() {
        loop {
            walk_hierarchy(units, fi, cursor, mode, selected, add_root, add_link);
            if !cursor.goto_next_sibling() {
                break;
            }
        }
        cursor.goto_parent();
    }
}

#[allow(clippy::too_many_arguments)]
fn collect_flow_in_container(
    units: &[RustUnit<'_>],
    fi: usize,
    container: Node<'_>,
    impl_type: Option<&str>,
    expression: Option<&str>,
    flow_syms: &mut Vec<Vec<(String, u32)>>,
    selected: &mut impl FnMut(SymKey) -> bool,
    add_root: &mut impl FnMut(SymKey),
    add_link: &mut impl FnMut(Option<SymKey>, Option<SymKey>, usize, u32, &str),
) {
    let source = units[fi].source;
    let mut c = container.walk();
    for child in container.named_children(&mut c) {
        match child.kind() {
            "mod_item" => {
                if let Some(body) = child.child_by_field_name("body") {
                    collect_flow_in_container(
                        units, fi, body, None, expression, flow_syms, selected, add_root, add_link,
                    );
                }
            }
            "impl_item" => {
                let mut segs = Vec::new();
                if let Some(ty) = child.child_by_field_name("type") {
                    collect_path_segs(source, ty, &mut segs);
                }
                let tname = segs.pop();
                if let Some(body) = child.child_by_field_name("body") {
                    collect_flow_in_container(
                        units,
                        fi,
                        body,
                        tname.as_deref(),
                        expression,
                        flow_syms,
                        selected,
                        add_root,
                        add_link,
                    );
                }
            }
            "function_item" => {
                let Some(name_node) = child.child_by_field_name("name") else {
                    continue;
                };
                let short = text(source, name_node);
                let full_name = match impl_type {
                    Some(t) => format!("{t}.{short}"),
                    None => short.to_string(),
                };
                let Some(&owner_sid) = units[fi].top_by_name.get(&full_name) else {
                    continue;
                };
                let owner = SymKey(fi, owner_sid);
                let owner_selected = selected(owner);
                let mut scopes: Vec<HashMap<String, SymKey>> = vec![HashMap::new()];
                if let Some(params) = units[fi].fn_params.get(&owner_sid) {
                    for &pid in params {
                        let pname = units[fi].syms[pid].name.clone();
                        let pkey = SymKey(fi, pid);
                        if let Some(ex) = expression
                            && owner_selected
                            && pname == ex
                        {
                            add_root(pkey);
                        }
                        scopes[0].insert(pname, pkey);
                    }
                }
                if let Some(body) = child.child_by_field_name("body") {
                    walk_flow_expr(
                        units,
                        fi,
                        body,
                        owner,
                        owner_selected,
                        expression,
                        true,
                        &mut scopes,
                        flow_syms,
                        add_root,
                        add_link,
                    );
                }
            }
            _ => {}
        }
    }
}

fn resolve_flow_expr(
    units: &[RustUnit<'_>],
    fi: usize,
    expr: Node<'_>,
    scopes: &[HashMap<String, SymKey>],
) -> Option<SymKey> {
    let source = units[fi].source;
    let e = unwrap_value(source, expr);
    match e.kind() {
        "identifier" => {
            let name = text(source, e);
            for sc in scopes.iter().rev() {
                if let Some(&k) = sc.get(name) {
                    return Some(k);
                }
            }
            resolve_ident(units, fi, name)
        }
        "scoped_identifier" => {
            let mut segs = Vec::new();
            collect_path_segs(source, e, &mut segs);
            resolve_scoped(units, fi, &segs)
        }
        "call_expression" => {
            let mut fun = e.child_by_field_name("function")?;
            if fun.kind() == "generic_function" {
                fun = fun.child_by_field_name("function").unwrap_or(fun);
            }
            resolve_flow_expr(units, fi, fun, scopes)
        }
        _ => None,
    }
}

#[allow(clippy::too_many_arguments)]
fn walk_flow_expr(
    units: &[RustUnit<'_>],
    fi: usize,
    node: Node<'_>,
    owner: SymKey,
    owner_selected: bool,
    expression: Option<&str>,
    is_fn_body: bool,
    scopes: &mut Vec<HashMap<String, SymKey>>,
    flow_syms: &mut Vec<Vec<(String, u32)>>,
    add_root: &mut impl FnMut(SymKey),
    add_link: &mut impl FnMut(Option<SymKey>, Option<SymKey>, usize, u32, &str),
) {
    let source = units[fi].source;
    match node.kind() {
        "block" => {
            scopes.push(HashMap::new());
            let mut c = node.walk();
            let children: Vec<Node<'_>> = node.named_children(&mut c).collect();
            for (idx, &ch) in children.iter().enumerate() {
                walk_flow_expr(
                    units,
                    fi,
                    ch,
                    owner,
                    owner_selected,
                    expression,
                    false,
                    scopes,
                    flow_syms,
                    add_root,
                    add_link,
                );
                // Rust implicit tail return expression at the end of a function body!
                if is_fn_body
                    && idx + 1 == children.len()
                    && !matches!(
                        ch.kind(),
                        "let_declaration"
                            | "expression_statement"
                            | "return_expression"
                            | "line_comment"
                            | "block_comment"
                    )
                {
                    let from = resolve_flow_expr(units, fi, ch, scopes);
                    add_link(from, Some(owner), fi, ch.start_byte() as u32, "returned by");
                }
            }
            scopes.pop();
            return;
        }
        "let_declaration" => {
            let val = node.child_by_field_name("value");
            if let Some(v) = val {
                walk_flow_expr(
                    units,
                    fi,
                    v,
                    owner,
                    owner_selected,
                    expression,
                    false,
                    scopes,
                    flow_syms,
                    add_root,
                    add_link,
                );
            }
            if let Some(pat) = node.child_by_field_name("pattern")
                && let Some((name, pos)) = extract_pat_ident(source, pat)
            {
                let id = flow_syms[fi].len();
                flow_syms[fi].push((name.clone(), pos));
                let var_key = SymKey(fi, id);
                if let Some(ex) = expression
                    && owner_selected
                    && name == ex
                {
                    add_root(var_key);
                }
                if let Some(v) = val {
                    let from = resolve_flow_expr(units, fi, v, scopes);
                    add_link(from, Some(var_key), fi, pos, "assigned to");
                }
                if let Some(sc) = scopes.last_mut() {
                    sc.insert(name, var_key);
                }
            }
            return;
        }
        "assignment_expression" => {
            if let Some(right) = node.child_by_field_name("right") {
                walk_flow_expr(
                    units,
                    fi,
                    right,
                    owner,
                    owner_selected,
                    expression,
                    false,
                    scopes,
                    flow_syms,
                    add_root,
                    add_link,
                );
                if let Some(left) = node.child_by_field_name("left") {
                    let from = resolve_flow_expr(units, fi, right, scopes);
                    let to = resolve_flow_expr(units, fi, left, scopes);
                    add_link(from, to, fi, left.start_byte() as u32, "assigned to");
                }
            }
            return;
        }
        "return_expression" => {
            let mut c = node.walk();
            if let Some(arg) = node.named_children(&mut c).next() {
                walk_flow_expr(
                    units,
                    fi,
                    arg,
                    owner,
                    owner_selected,
                    expression,
                    false,
                    scopes,
                    flow_syms,
                    add_root,
                    add_link,
                );
                let from = resolve_flow_expr(units, fi, arg, scopes);
                add_link(from, Some(owner), fi, arg.start_byte() as u32, "returned by");
            }
            return;
        }
        "call_expression" => {
            if let Some(mut fun) = node.child_by_field_name("function") {
                if fun.kind() == "generic_function" {
                    fun = fun.child_by_field_name("function").unwrap_or(fun);
                }
                if let Some(callee) = resolve_flow_expr(units, fi, fun, scopes)
                    && let Some(params) = units[callee.0].fn_params.get(&callee.1)
                    && let Some(args) = node.child_by_field_name("arguments")
                {
                    let callee_name = units[callee.0].syms[callee.1].name.clone();
                    let mut ac = args.walk();
                    for (i, arg) in args.named_children(&mut ac).enumerate() {
                        if let Some(&pid) = params.get(i) {
                            let from = resolve_flow_expr(units, fi, arg, scopes);
                            let kind = format!("passed to {callee_name} (arg {})", i + 1);
                            add_link(
                                from,
                                Some(SymKey(callee.0, pid)),
                                fi,
                                arg.start_byte() as u32,
                                &kind,
                            );
                        }
                    }
                }
            }
        }
        _ => {}
    }

    let mut c = node.walk();
    for ch in node.named_children(&mut c) {
        walk_flow_expr(
            units,
            fi,
            ch,
            owner,
            owner_selected,
            expression,
            false,
            scopes,
            flow_syms,
            add_root,
            add_link,
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rust_semantic_definitions_usages_hierarchy_implementations_and_flow() {
        let windows = vec![
            (
                "src/port.rs".to_string(),
                r#"
pub trait Base {
    fn id(&self) -> u32;
}
pub trait Port: Base {
    fn save(&self, data: String) -> String;
}
pub fn transform(input: String) -> String {
    let cleaned = input;
    cleaned
}
"#
                .to_string(),
            ),
            (
                "src/store.rs".to_string(),
                r#"
use crate::port::{Base, Port, transform as tx};

pub struct DiskStore {
    pub path: String,
}
impl Base for DiskStore {
    fn id(&self) -> u32 { 1 }
}
impl Port for DiskStore {
    fn save(&self, data: String) -> String {
        let out = tx(data);
        out
    }
}
pub fn build(raw: String) -> String {
    let s = DiskStore { path: raw.clone() };
    let res = tx(raw);
    res
}
"#
                .to_string(),
            ),
        ];
        let edges = vec![(
            "src/store.rs".to_string(),
            "crate::port".to_string(),
            "src/port.rs".to_string(),
        )];

        // 1. Definitions with kind filter & exportedOnly
        let defs = semantic_report_rust(
            &windows,
            &edges,
            "definitions",
            |s| s == "Port",
            2,
            None,
            None,
            true,
            &HashSet::from(["trait".to_string()]),
        );
        assert_eq!(defs.len(), 1);
        assert_eq!(defs[0].file, "src/port.rs");
        assert_eq!(defs[0].symbol, "Port");

        // 2. Usages across files (imports, calls, constructs, type)
        let tx_usages = semantic_report_rust(
            &windows,
            &edges,
            "usages",
            |s| s == "transform",
            2,
            None,
            None,
            false,
            &HashSet::new(),
        );
        assert!(tx_usages
            .iter()
            .any(|h| h.kind == "imports" && h.file == "src/store.rs"));
        assert!(tx_usages
            .iter()
            .any(|h| h.kind == "calls" && h.file == "src/store.rs" && h.symbol == "tx"));

        let ds_usages = semantic_report_rust(
            &windows,
            &edges,
            "usages",
            |s| s == "DiskStore",
            2,
            None,
            None,
            false,
            &HashSet::new(),
        );
        assert!(ds_usages.iter().any(|h| h.kind == "constructs"));
        assert!(ds_usages.iter().any(|h| h.kind == "type"));

        // 3. Hierarchy (supertraits + impl Trait for Struct)
        let hier = semantic_report_rust(
            &windows,
            &edges,
            "hierarchy",
            |s| s == "Port",
            2,
            None,
            None,
            false,
            &HashSet::new(),
        );
        assert!(hier
            .iter()
            .any(|h| h.kind == "extends" && h.target.as_deref() == Some("src/port.rs:Base")));
        assert!(hier.iter().any(|h| {
            h.kind == "implemented by" && h.target.as_deref() == Some("src/store.rs:DiskStore")
        }));

        // 4. Implementations
        let impls = semantic_report_rust(
            &windows,
            &edges,
            "implementations",
            |s| s == "Base",
            2,
            None,
            None,
            false,
            &HashSet::new(),
        );
        assert!(impls
            .iter()
            .any(|h| h.kind == "extended by" && h.target.as_deref() == Some("src/port.rs:Port")));
        assert!(impls.iter().any(|h| {
            h.kind == "implemented by" && h.target.as_deref() == Some("src/store.rs:DiskStore")
        }));

        // 5. Cross-file Flow (build(raw) -> tx(raw) -> input -> cleaned -> transform -> res)
        let flow = semantic_report_rust(
            &windows,
            &edges,
            "flow",
            |s| s == "build",
            4,
            None,
            Some("raw"),
            false,
            &HashSet::new(),
        );
        assert!(flow
            .iter()
            .any(|h| h.kind == "passed to transform (arg 1)" && h.target.as_deref() == Some("src/port.rs:input")));
        assert!(flow
            .iter()
            .any(|h| h.kind == "assigned to" && h.target.as_deref() == Some("src/port.rs:cleaned")));
        assert!(flow
            .iter()
            .any(|h| h.kind == "returned by" && h.target.as_deref() == Some("src/port.rs:transform")));
    }
}
