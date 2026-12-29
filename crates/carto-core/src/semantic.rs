use crate::modules::GraphHit;
use crate::scan::{GraphFile, is_rust};
use crate::utf16::LineIndex;
use oxc_allocator::Allocator;
use oxc_ast::AstKind;
use oxc_ast::ast::{
    ArrowFunctionBody, AssignmentOperator, AssignmentTarget, BindingPattern, ClassElement,
    Declaration, ExportDefaultDeclarationKind, Expression, ImportDeclarationSpecifier,
    ModuleExportName, Program, SimpleAssignmentTarget, Statement, TSTypeName,
};
use oxc_parser::Parser;
use oxc_semantic::{NodeId, Semantic, SemanticBuilder, SymbolId};
use oxc_span::{GetSpan, SourceType, Span};
use std::collections::{HashMap, HashSet};

mod rust;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
struct SymKey(usize, SymbolId);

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

struct FileUnit<'a> {
    file: String,
    line_index: LineIndex<'a>,
    semantic: Semantic<'a>,
    exports: ExportTable,
    /// Set of local SymbolIds that are exported from this file.
    exported_syms: HashSet<SymbolId>,
    /// local SymbolId -> (target_file_idx, original_export_name)
    imports: HashMap<SymbolId, (usize, String)>,
    /// local namespace SymbolId -> target_file_idx
    namespaces: HashMap<SymbolId, usize>,
    /// local SymbolId -> canonical name + decl start span
    sym_names: HashMap<SymbolId, (String, u32)>,
}

fn export_name_str<'a>(name: &'a ModuleExportName<'a>) -> &'a str {
    match name {
        ModuleExportName::IdentifierName(id) => id.name.as_str(),
        ModuleExportName::IdentifierReference(id) => id.name.as_str(),
        ModuleExportName::StringLiteral(lit) => lit.value.as_str().unwrap_or(""),
    }
}

fn collect_pattern_exports(
    pattern: &BindingPattern<'_>,
    fi: usize,
    table: &mut ExportTable,
    exported_syms: &mut HashSet<SymbolId>,
) {
    match pattern {
        BindingPattern::BindingIdentifier(id) => {
            if let Some(sym) = id.symbol_id.get() {
                exported_syms.insert(sym);
                table
                    .named
                    .insert(id.name.as_str().to_string(), ExportEntry::Local(SymKey(fi, sym)));
            }
        }
        BindingPattern::ObjectPattern(obj) => {
            for prop in &obj.properties {
                collect_pattern_exports(&prop.value, fi, table, exported_syms);
            }
            if let Some(rest) = &obj.rest {
                collect_pattern_exports(&rest.argument, fi, table, exported_syms);
            }
        }
        BindingPattern::ArrayPattern(arr) => {
            for elem in &arr.elements {
                if let Some(bp) = elem.as_binding_pattern() {
                    collect_pattern_exports(bp, fi, table, exported_syms);
                }
            }
            if let Some(rest) = &arr.rest {
                collect_pattern_exports(&rest.argument, fi, table, exported_syms);
            }
        }
        BindingPattern::AssignmentPattern(ap) => {
            collect_pattern_exports(&ap.left, fi, table, exported_syms);
        }
    }
}

fn collect_decl_exports(
    decl: &Declaration<'_>,
    fi: usize,
    table: &mut ExportTable,
    exported_syms: &mut HashSet<SymbolId>,
) {
    match decl {
        Declaration::FunctionDeclaration(f) => {
            if let Some(id) = &f.id
                && let Some(sym) = id.symbol_id.get()
            {
                exported_syms.insert(sym);
                table
                    .named
                    .insert(id.name.as_str().to_string(), ExportEntry::Local(SymKey(fi, sym)));
            }
        }
        Declaration::ClassDeclaration(c) => {
            if let Some(id) = &c.id
                && let Some(sym) = id.symbol_id.get()
            {
                exported_syms.insert(sym);
                table
                    .named
                    .insert(id.name.as_str().to_string(), ExportEntry::Local(SymKey(fi, sym)));
            }
        }
        Declaration::TSInterfaceDeclaration(i) => {
            if let Some(sym) = i.id.symbol_id.get() {
                exported_syms.insert(sym);
                table
                    .named
                    .insert(i.id.name.as_str().to_string(), ExportEntry::Local(SymKey(fi, sym)));
            }
        }
        Declaration::TSTypeAliasDeclaration(t) => {
            if let Some(sym) = t.id.symbol_id.get() {
                exported_syms.insert(sym);
                table
                    .named
                    .insert(t.id.name.as_str().to_string(), ExportEntry::Local(SymKey(fi, sym)));
            }
        }
        Declaration::TSEnumDeclaration(e) => {
            if let Some(sym) = e.id.symbol_id.get() {
                exported_syms.insert(sym);
                table
                    .named
                    .insert(e.id.name.as_str().to_string(), ExportEntry::Local(SymKey(fi, sym)));
            }
        }
        Declaration::TSNamespaceDeclaration(ns) => {
            if let Some(sym) = ns.id.symbol_id.get() {
                exported_syms.insert(sym);
                table
                    .named
                    .insert(ns.id.name.as_str().to_string(), ExportEntry::Local(SymKey(fi, sym)));
            }
        }
        Declaration::VariableDeclaration(v) => {
            for d in &v.declarations {
                collect_pattern_exports(&d.id, fi, table, exported_syms);
            }
        }
        _ => {}
    }
}

fn unwrap_value_expr<'b, 'a>(mut expr: &'b Expression<'a>) -> &'b Expression<'a> {
    loop {
        match expr {
            Expression::ParenthesizedExpression(p) => expr = &p.expression,
            Expression::TSAsExpression(p) => expr = &p.expression,
            Expression::AwaitExpression(p) => expr = &p.argument,
            Expression::TSNonNullExpression(p) => expr = &p.expression,
            Expression::TSSatisfiesExpression(p) => expr = &p.expression,
            _ => return expr,
        }
    }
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

pub fn semantic_report(
    windows: &[(String, String)],
    files: &[GraphFile],
    mode_str: &str,
    matches: impl FnMut(&str) -> bool,
    depth: u32,
    target_file: Option<&str>,
    expression: Option<&str>,
) -> Vec<GraphHit> {
    let mut edges: Vec<(String, String, String)> = Vec::new();
    for gf in files {
        for imp in &gf.imports {
            if let Some(ref tgt) = imp.target {
                edges.push((gf.file.clone(), imp.specifier.clone(), tgt.clone()));
            }
        }
    }
    semantic_report_edges(
        windows,
        &edges,
        mode_str,
        matches,
        depth,
        target_file,
        expression,
    )
}

pub fn semantic_report_edges(
    windows: &[(String, String)],
    edges: &[(String, String, String)],
    mode_str: &str,
    matches: impl FnMut(&str) -> bool,
    depth: u32,
    target_file: Option<&str>,
    expression: Option<&str>,
) -> Vec<GraphHit> {
    semantic_report_edges_filtered(
        windows,
        edges,
        mode_str,
        matches,
        depth,
        target_file,
        expression,
        false,
        &HashSet::new(),
    )
}

#[allow(clippy::too_many_arguments)]
pub fn semantic_report_edges_filtered(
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

    let has_rust = windows.iter().any(|(f, _)| is_rust(f));
    let has_non_rust = windows.iter().any(|(f, _)| !is_rust(f));
    if has_rust && !has_non_rust {
        return rust::semantic_report_rust(
            windows,
            edges,
            mode_str,
            matches,
            depth,
            target_file,
            expression,
            exported_only,
            kinds,
        );
    }
    if has_rust && has_non_rust {
        let rust_windows: Vec<(String, String)> = windows
            .iter()
            .filter(|(f, _)| is_rust(f))
            .cloned()
            .collect();
        let ts_windows: Vec<(String, String)> = windows
            .iter()
            .filter(|(f, _)| !is_rust(f))
            .cloned()
            .collect();
        let mut matcher = |s: &str| matches(s);
        let mut combined = semantic_report_ts(
            &ts_windows,
            edges,
            mode,
            &mut matcher,
            depth,
            target_file,
            expression,
            exported_only,
            kinds,
        );
        combined.extend(rust::semantic_report_rust(
            &rust_windows,
            edges,
            mode_str,
            matcher,
            depth,
            target_file,
            expression,
            exported_only,
            kinds,
        ));
        return combined;
    }

    semantic_report_ts(
        windows,
        edges,
        mode,
        &mut matches,
        depth,
        target_file,
        expression,
        exported_only,
        kinds,
    )
}

#[allow(clippy::too_many_arguments)]
fn semantic_report_ts(
    windows: &[(String, String)],
    edges: &[(String, String, String)],
    mode: Mode,
    matches: &mut dyn FnMut(&str) -> bool,
    depth: u32,
    target_file: Option<&str>,
    expression: Option<&str>,
    exported_only: bool,
    kinds: &HashSet<String>,
) -> Vec<GraphHit> {

    let file_to_idx: HashMap<&str, usize> = windows
        .iter()
        .enumerate()
        .map(|(i, (f, _))| (f.as_str(), i))
        .collect();

    // Map (from_file, specifier) -> target_file_idx from authorized resolved edges.
    let mut import_targets: HashMap<(&str, &str), usize> = HashMap::new();
    for (from, spec, tgt) in edges {
        if let Some(&tidx) = file_to_idx.get(tgt.as_str()) {
            import_targets.insert((from.as_str(), spec.as_str()), tidx);
        }
    }

    let allocator = Allocator::default();
    let programs: Vec<Program<'_>> = windows
        .iter()
        .map(|(file, text)| {
            let source_type = SourceType::from_path(file).unwrap_or_else(|_| SourceType::tsx());
            Parser::new(&allocator, text.as_str(), source_type).parse().program
        })
        .collect();
    let mut units: Vec<FileUnit<'_>> = Vec::with_capacity(windows.len());

    for (fi, ((file, text), program)) in windows.iter().zip(programs.iter()).enumerate() {
        let semantic = SemanticBuilder::new()
            .with_build_nodes(true)
            .build(program)
            .semantic;
        let scoping = semantic.scoping();
        let line_index = LineIndex::new(text.as_str());

        let mut sym_names: HashMap<SymbolId, (String, u32)> = HashMap::new();
        for sym_id in scoping.symbol_ids() {
            let name = scoping.symbol_name(sym_id).to_string();
            let pos = scoping.symbol_span(sym_id).start;
            sym_names.insert(sym_id, (name, pos));
        }

        let mut exports = ExportTable::default();
        let mut exported_syms: HashSet<SymbolId> = HashSet::new();
        let mut imports: HashMap<SymbolId, (usize, String)> = HashMap::new();
        let mut namespaces: HashMap<SymbolId, usize> = HashMap::new();

        for stmt in &program.body {
            match stmt {
                Statement::ImportDeclaration(imp) => {
                    let spec = imp.source.value.as_str().unwrap_or("");
                    if let Some(&tidx) = import_targets.get(&(file.as_str(), spec))
                        && let Some(specs) = &imp.specifiers
                    {
                        for s in specs {
                            match s {
                                ImportDeclarationSpecifier::ImportDefaultSpecifier(d) => {
                                    if let Some(sym) = d.local.symbol_id.get() {
                                        imports.insert(sym, (tidx, "default".to_string()));
                                    }
                                }
                                ImportDeclarationSpecifier::ImportSpecifier(sp) => {
                                    if let Some(sym) = sp.local.symbol_id.get() {
                                        imports.insert(
                                            sym,
                                            (tidx, export_name_str(&sp.imported).to_string()),
                                        );
                                    }
                                }
                                ImportDeclarationSpecifier::ImportNamespaceSpecifier(ns) => {
                                    if let Some(sym) = ns.local.symbol_id.get() {
                                        namespaces.insert(sym, tidx);
                                    }
                                }
                            }
                        }
                    }
                }
                Statement::ExportDeclaration(ed) => {
                    collect_decl_exports(&ed.declaration, fi, &mut exports, &mut exported_syms);
                }
                Statement::ExportDefaultDeclaration(ed) => match &ed.declaration {
                    ExportDefaultDeclarationKind::FunctionDeclaration(f) => {
                        if let Some(id) = &f.id
                            && let Some(sym) = id.symbol_id.get()
                        {
                            exported_syms.insert(sym);
                            exports
                                .named
                                .insert("default".to_string(), ExportEntry::Local(SymKey(fi, sym)));
                        }
                    }
                    ExportDefaultDeclarationKind::ClassDeclaration(c) => {
                        if let Some(id) = &c.id
                            && let Some(sym) = id.symbol_id.get()
                        {
                            exported_syms.insert(sym);
                            exports
                                .named
                                .insert("default".to_string(), ExportEntry::Local(SymKey(fi, sym)));
                        }
                    }
                    ExportDefaultDeclarationKind::TSInterfaceDeclaration(i) => {
                        if let Some(sym) = i.id.symbol_id.get() {
                            exported_syms.insert(sym);
                            exports
                                .named
                                .insert("default".to_string(), ExportEntry::Local(SymKey(fi, sym)));
                        }
                    }
                    other => {
                        if let Some(Expression::Identifier(id)) = other.as_expression()
                            && let Some(sym) = scoping.get_reference(id.reference_id()).symbol_id()
                        {
                            exported_syms.insert(sym);
                            exports
                                .named
                                .insert("default".to_string(), ExportEntry::Local(SymKey(fi, sym)));
                        }
                    }
                },
                Statement::ExportNamedDeclaration(en) => {
                    for sp in &en.specifiers {
                        if let ModuleExportName::IdentifierReference(id) = &sp.local
                            && let Some(sym) = scoping.get_reference(id.reference_id()).symbol_id()
                        {
                            exported_syms.insert(sym);
                            exports.named.insert(
                                export_name_str(&sp.exported).to_string(),
                                ExportEntry::Local(SymKey(fi, sym)),
                            );
                        }
                    }
                }
                Statement::ExportFromDeclaration(ef) => {
                    let spec = ef.source.value.as_str().unwrap_or("");
                    if let Some(&tidx) = import_targets.get(&(file.as_str(), spec)) {
                        for sp in &ef.specifiers {
                            exports.named.insert(
                                export_name_str(&sp.exported).to_string(),
                                ExportEntry::Reexport {
                                    target_file: tidx,
                                    original: export_name_str(&sp.local).to_string(),
                                },
                            );
                        }
                    }
                }
                Statement::ExportAllDeclaration(ea) => {
                    let spec = ea.source.value.as_str().unwrap_or("");
                    if let Some(&tidx) = import_targets.get(&(file.as_str(), spec)) {
                        if let Some(exported_ns) = &ea.exported {
                            exports.named.insert(
                                export_name_str(exported_ns).to_string(),
                                ExportEntry::Namespace(tidx),
                            );
                        } else {
                            exports.stars.push(tidx);
                        }
                    }
                }
                Statement::TSExportAssignment(te) => {
                    if let Expression::Identifier(id) = &te.expression
                        && let Some(sym) = scoping.get_reference(id.reference_id()).symbol_id()
                    {
                        exported_syms.insert(sym);
                        exports
                            .named
                            .insert("default".to_string(), ExportEntry::Local(SymKey(fi, sym)));
                    }
                }
                _ => {}
            }
        }

        units.push(FileUnit {
            file: file.clone(),
            line_index,
            semantic,
            exports,
            exported_syms,
            imports,
            namespaces,
            sym_names,
        });
    }

    // Resolve an export name in file `fi` to its defining SymKey, preserving ambiguity on `export *` collisions.
    fn resolve_export(
        units: &[FileUnit<'_>],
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
                ExportEntry::Local(sym) => Some(canonical(units, *sym, seen)),
                ExportEntry::Reexport {
                    target_file,
                    original,
                } => resolve_export(units, *target_file, original, seen),
                ExportEntry::Namespace(_) => None,
            };
        }
        if name != "default" {
            let mut found: Option<SymKey> = None;
            for &star_fi in &unit.exports.stars {
                let mut branch_seen = seen.clone();
                if let Some(candidate) = resolve_export(units, star_fi, name, &mut branch_seen) {
                    if let Some(prev) = found
                        && prev != candidate
                    {
                        return None;
                    }
                    found = Some(candidate);
                }
            }
            return found;
        }
        None
    }

    // Resolve a namespace symbol (either `import * as ns` or imported `export * as ns`) to its target file index.
    fn resolve_namespace(units: &[FileUnit<'_>], fi: usize, sym_id: SymbolId) -> Option<usize> {
        if let Some(&ns_fi) = units[fi].namespaces.get(&sym_id) {
            return Some(ns_fi);
        }
        let (mut cur_fi, mut cur_name) = units[fi].imports.get(&sym_id)?.clone();
        let mut seen: HashSet<(usize, String)> = HashSet::new();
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

    fn canonical(
        units: &[FileUnit<'_>],
        mut key: SymKey,
        seen: &mut HashSet<(usize, String)>,
    ) -> SymKey {
        loop {
            if let Some((tidx, orig)) = units[key.0].imports.get(&key.1) {
                if let Some(resolved) = resolve_export(units, *tidx, orig, seen) {
                    key = resolved;
                    continue;
                }
            }
            return key;
        }
    }

    let canon = |fi: usize, sym_id: SymbolId| -> SymKey {
        let mut seen = HashSet::new();
        canonical(&units, SymKey(fi, sym_id), &mut seen)
    };

    let sym_info = |key: SymKey| -> (&str, &str, u32) {
        let u = &units[key.0];
        let (name, pos) = u
            .sym_names
            .get(&key.1)
            .map(|(n, p)| (n.as_str(), *p))
            .unwrap_or(("", 0));
        (u.file.as_str(), name, pos)
    };

    let sym_label = |key: SymKey| -> String {
        let (file, name, _) = sym_info(key);
        format!("{file}:{name}")
    };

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
        let (file, name, _) = sym_info(key);
        if let Some(tf) = target_file
            && file != tf
        {
            return false;
        }
        is_match(name)
    };

    // Pre-collect function parameter lists (`SymKey -> Vec<SymKey>`) for `flow`.
    let mut fn_params: HashMap<SymKey, Vec<SymKey>> = HashMap::new();
    if mode == Mode::Flow {
        for (fi, unit) in units.iter().enumerate() {
            for node in unit.semantic.nodes().iter() {
                match node.kind() {
                    AstKind::Function(f) => {
                        let owner_sym = f
                            .id
                            .as_ref()
                            .and_then(|id| id.symbol_id.get())
                            .map(|s| canon(fi, s));
                        if let Some(owner) = owner_sym {
                            let params: Vec<SymKey> = f
                                .params
                                .items
                                .iter()
                                .filter_map(|p| {
                                    p.pattern
                                        .get_binding_identifier()
                                        .and_then(|id| id.symbol_id.get())
                                        .map(|s| canon(fi, s))
                                })
                                .collect();
                            fn_params.insert(owner, params);
                        }
                    }
                    AstKind::VariableDeclarator(vd) => {
                        if let Some(id) = vd.id.get_binding_identifier()
                            && let Some(sym) = id.symbol_id.get()
                            && let Some(init) = &vd.init
                        {
                            let owner = canon(fi, sym);
                            let params_list = match init {
                                Expression::ArrowFunctionExpression(a) => Some(&a.params.items),
                                Expression::FunctionExpression(f) => Some(&f.params.items),
                                _ => None,
                            };
                            if let Some(items) = params_list {
                                let params: Vec<SymKey> = items
                                    .iter()
                                    .filter_map(|p| {
                                        p.pattern
                                            .get_binding_identifier()
                                            .and_then(|pid| pid.symbol_id.get())
                                            .map(|s| canon(fi, s))
                                    })
                                    .collect();
                                fn_params.insert(owner, params);
                            }
                        }
                    }
                    AstKind::Class(c) => {
                        if let Some(id) = &c.id
                            && let Some(sym) = id.symbol_id.get()
                        {
                            let owner = canon(fi, sym);
                            for elem in &c.body.body {
                                if let ClassElement::MethodDefinition(m) = elem
                                    && matches!(
                                        m.kind,
                                        oxc_ast::ast::MethodDefinitionKind::Constructor
                                    )
                                {
                                    let params: Vec<SymKey> = m
                                        .value
                                        .params
                                        .items
                                        .iter()
                                        .filter_map(|p| {
                                            p.pattern
                                                .get_binding_identifier()
                                                .and_then(|pid| pid.symbol_id.get())
                                                .map(|s| canon(fi, s))
                                        })
                                        .collect();
                                    fn_params.insert(owner, params);
                                }
                            }
                        }
                    }
                    _ => {}
                }
            }
        }
    }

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
            file: unit.file.clone(),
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

    let resolve_ref = |fi: usize, ref_id: oxc_syntax::reference::ReferenceId| -> Option<SymKey> {
        let sym = units[fi].semantic.scoping().get_reference(ref_id).symbol_id()?;
        Some(canon(fi, sym))
    };

    let resolve_expr_sym = |fi: usize, expr: &Expression<'_>| -> Option<SymKey> {
        let e = unwrap_value_expr(expr);
        match e {
            Expression::Identifier(id) => resolve_ref(fi, id.reference_id()),
            Expression::StaticMemberExpression(mem) => {
                if let Expression::Identifier(obj) = unwrap_value_expr(&mem.object)
                    && let Some(obj_sym) =
                        units[fi].semantic.scoping().get_reference(obj.reference_id()).symbol_id()
                    && let Some(ns_fi) = resolve_namespace(&units, fi, obj_sym)
                {
                    let mut seen = HashSet::new();
                    return resolve_export(&units, ns_fi, mem.property.name.as_str(), &mut seen);
                }
                None
            }
            Expression::CallExpression(c) => {
                if let Expression::Identifier(id) = unwrap_value_expr(&c.callee) {
                    resolve_ref(fi, id.reference_id())
                } else {
                    None
                }
            }
            _ => None,
        }
    };

    let resolve_type_name = |fi: usize, tn: &TSTypeName<'_>| -> Option<SymKey> {
        match tn {
            TSTypeName::IdentifierReference(id) => resolve_ref(fi, id.reference_id()),
            TSTypeName::QualifiedName(q) => {
                if let TSTypeName::IdentifierReference(left) = &q.left
                    && let Some(sym) =
                        units[fi].semantic.scoping().get_reference(left.reference_id()).symbol_id()
                    && let Some(ns_fi) = resolve_namespace(&units, fi, sym)
                {
                    let mut seen = HashSet::new();
                    return resolve_export(&units, ns_fi, q.right.name.as_str(), &mut seen);
                }
                None
            }
            _ => None,
        }
    };

    // Helper: find enclosing function owner symbol for a NodeId in file `fi`.
    let enclosing_owner = |fi: usize, mut node_id: NodeId| -> Option<SymKey> {
        let nodes = units[fi].semantic.nodes();
        loop {
            let kind = nodes.kind(node_id);
            match kind {
                AstKind::Function(f) => {
                    if let Some(id) = &f.id
                        && let Some(sym) = id.symbol_id.get()
                    {
                        return Some(canon(fi, sym));
                    }
                    let p = nodes.parent_node(node_id);
                    if let AstKind::VariableDeclarator(vd) = p.kind()
                        && let Some(id) = vd.id.get_binding_identifier()
                        && let Some(sym) = id.symbol_id.get()
                    {
                        return Some(canon(fi, sym));
                    }
                    return None;
                }
                AstKind::ArrowFunctionExpression(_) => {
                    let p = nodes.parent_node(node_id);
                    if let AstKind::VariableDeclarator(vd) = p.kind()
                        && let Some(id) = vd.id.get_binding_identifier()
                        && let Some(sym) = id.symbol_id.get()
                    {
                        return Some(canon(fi, sym));
                    }
                    return None;
                }
                AstKind::Program(_) => return None,
                _ => {
                    let parent = nodes.parent_node(node_id);
                    if parent.id() == node_id {
                        return None;
                    }
                    node_id = parent.id();
                }
            }
        }
    };

    // Classify declaration kind and whether a BindingIdentifier is a parameter/catch or top-level decl.
    let classify_binding = |fi: usize, node_id: NodeId| -> (&'static str, bool, bool) {
        let nodes = units[fi].semantic.nodes();
        let mut cur = nodes.parent_node(node_id);
        let mut is_param = false;
        let decl_kind = loop {
            match cur.kind() {
                AstKind::Function(_) => break "function",
                AstKind::Class(_) => break "class",
                AstKind::TSInterfaceDeclaration(_) => break "interface",
                AstKind::TSTypeAliasDeclaration(_) => break "type",
                AstKind::TSEnumDeclaration(_) => break "enum",
                AstKind::TSNamespaceDeclaration(_) | AstKind::TSExternalModuleDeclaration(_) => {
                    break "namespace";
                }
                AstKind::FormalParameter(_)
                | AstKind::BindingRestElement(_)
                | AstKind::CatchParameter(_) => {
                    is_param = true;
                    break "param";
                }
                AstKind::VariableDeclarator(vd) => {
                    if vd.init.as_ref().is_some_and(|e| {
                        matches!(
                            e,
                            Expression::ArrowFunctionExpression(_)
                                | Expression::FunctionExpression(_)
                        )
                    }) {
                        break "function";
                    }
                    let gp = nodes.parent_node(cur.id());
                    if let AstKind::VariableDeclaration(vdecl) = gp.kind() {
                        break match vdecl.kind {
                            oxc_ast::ast::VariableDeclarationKind::Let => "let",
                            oxc_ast::ast::VariableDeclarationKind::Var => "var",
                            _ => "const",
                        };
                    }
                    break "const";
                }
                AstKind::ObjectPattern(_)
                | AstKind::BindingProperty(_)
                | AstKind::ArrayPattern(_)
                | AstKind::AssignmentPattern(_) => {
                    let p = nodes.parent_node(cur.id());
                    if p.id() == cur.id() {
                        break "const";
                    }
                    cur = p;
                }
                _ => break "const",
            }
        };
        // Check top-level: walk up past VariableDeclarator/VariableDeclaration/ExportDeclaration
        let mut top = cur;
        for _ in 0..4 {
            let p = nodes.parent_node(top.id());
            if matches!(p.kind(), AstKind::Program(_)) {
                return (decl_kind, is_param, true);
            }
            if matches!(
                p.kind(),
                AstKind::VariableDeclaration(_)
                    | AstKind::ExportDeclaration(_)
                    | AstKind::ExportDefaultDeclaration(_)
            ) {
                top = p;
                continue;
            }
            break;
        }
        (decl_kind, is_param, false)
    };

    for (fi, unit) in units.iter().enumerate() {
        let nodes = unit.semantic.nodes();
        for node in nodes.iter() {
            match node.kind() {
                AstKind::BindingIdentifier(id) => {
                    let Some(sym_id) = id.symbol_id.get() else {
                        continue;
                    };
                    let parent_kind = nodes.parent_node(node.id()).kind();
                    let is_import = matches!(
                        parent_kind,
                        AstKind::ImportSpecifier(_)
                            | AstKind::ImportDefaultSpecifier(_)
                            | AstKind::ImportNamespaceSpecifier(_)
                    );
                    let canonical_sym = canon(fi, sym_id);
                    if is_import {
                        if mode == Mode::Usages
                            && canonical_sym != SymKey(fi, sym_id)
                            && selected(canonical_sym)
                        {
                            record(
                                fi,
                                id.span.start,
                                "imports",
                                id.name.as_str(),
                                Some(sym_label(canonical_sym)),
                                None,
                                "R",
                                0,
                            );
                        }
                        continue;
                    }
                    if mode == Mode::Definitions
                        && selected(canonical_sym)
                        && target_file.is_none_or(|tf| tf == unit.file)
                    {
                        let (decl_kind, is_param, is_top_level) = classify_binding(fi, node.id());
                        let is_exported = unit.exported_syms.contains(&sym_id);
                        if is_param && !kinds.contains("param") {
                            continue;
                        }
                        if exported_only && !is_exported {
                            continue;
                        }
                        if !kinds.is_empty() && !kinds.contains(decl_kind) {
                            continue;
                        }
                        let bonus = if is_exported { 10 } else { 0 }
                            + if is_top_level { 5 } else { 0 };
                        record(
                            fi,
                            id.span.start,
                            "definition",
                            id.name.as_str(),
                            None,
                            None,
                            "R",
                            bonus,
                        );
                    }
                    if mode == Mode::Flow {
                        let owner = enclosing_owner(fi, node.id());
                        let is_root = if let Some(ex) = expression {
                            owner.is_some_and(&mut selected) && id.name.as_str() == ex
                        } else {
                            selected(canonical_sym)
                        };
                        if is_root {
                            add_root(canonical_sym);
                            if expression.is_none()
                                && let Some(params) = fn_params.get(&canonical_sym)
                            {
                                for &param in params {
                                    add_root(param);
                                }
                            }
                        }
                    }
                }
                AstKind::IdentifierReference(id) => {
                    if mode != Mode::Usages {
                        continue;
                    }
                    let Some(canonical_sym) = resolve_ref(fi, id.reference_id()) else {
                        continue;
                    };
                    // Never emit a resolved usage pointing at an unresolved or ambiguous import binding.
                    if units[canonical_sym.0].imports.contains_key(&canonical_sym.1) {
                        continue;
                    }
                    if !selected(canonical_sym) {
                        continue;
                    }
                    // Walk past ParenthesizedExpression ancestors to classify usage.
                    let mut ref_node = node;
                    let mut parent = nodes.parent_node(ref_node.id());
                    let immediate_parent_kind = parent.kind();
                    while matches!(parent.kind(), AstKind::ParenthesizedExpression(_)) {
                        ref_node = parent;
                        parent = nodes.parent_node(ref_node.id());
                    }
                    let ref_span: Span = ref_node.kind().span();
                    let kind = match parent.kind() {
                        AstKind::CallExpression(c) if c.callee.span() == ref_span => "calls",
                        AstKind::NewExpression(n) if n.callee.span() == ref_span => "constructs",
                        AstKind::AssignmentExpression(a) if a.left.span() == ref_span => "writes",
                        AstKind::UpdateExpression(_) => "writes",
                        AstKind::ExportSpecifier(_) => "exports",
                        AstKind::TSTypeReference(_)
                        | AstKind::TSClassImplements(_)
                        | AstKind::TSInterfaceHeritage(_) => "type",
                        _ => match immediate_parent_kind {
                            AstKind::ExportSpecifier(_) => "exports",
                            AstKind::TSTypeReference(_) => "type",
                            _ => "reads",
                        },
                    };
                    record(
                        fi,
                        id.span.start,
                        kind,
                        id.name.as_str(),
                        Some(sym_label(canonical_sym)),
                        None,
                        "R",
                        0,
                    );
                }
                AstKind::ExportFromDeclaration(ef) => {
                    if mode != Mode::Usages {
                        continue;
                    }
                    let spec = ef.source.value.as_str().unwrap_or("");
                    if let Some(&tidx) = import_targets.get(&(unit.file.as_str(), spec)) {
                        for sp in &ef.specifiers {
                            let orig = export_name_str(&sp.local);
                            let mut seen = HashSet::new();
                            if let Some(target_sym) = resolve_export(&units, tidx, orig, &mut seen)
                                && selected(target_sym)
                            {
                                record(
                                    fi,
                                    sp.span.start,
                                    "exports",
                                    export_name_str(&sp.exported),
                                    Some(sym_label(target_sym)),
                                    None,
                                    "R",
                                    0,
                                );
                            }
                        }
                    }
                }
                AstKind::JSXMemberExpression(member) => {
                    if mode != Mode::Usages
                        || !matches!(nodes.parent_node(node.id()).kind(), AstKind::JSXOpeningElement(_))
                    {
                        continue;
                    }
                    if let oxc_ast::ast::JSXMemberExpressionObject::IdentifierReference(obj) = &member.object
                        && let Some(sym) = unit.semantic.scoping().get_reference(obj.reference_id()).symbol_id()
                        && let Some(ns) = resolve_namespace(&units, fi, sym)
                        && let Some(target) = resolve_export(&units, ns, member.property.name.as_str(), &mut HashSet::new())
                        && selected(target)
                    {
                        record(
                            fi,
                            member.property.span.start,
                            "reads",
                            member.property.name.as_str(),
                            Some(sym_label(target)),
                            None,
                            "R",
                            0,
                        );
                    }
                }
                AstKind::TSQualifiedName(q) => {
                    if mode != Mode::Usages {
                        continue;
                    }
                    if let TSTypeName::IdentifierReference(left) = &q.left
                        && let Some(sym) =
                            unit.semantic.scoping().get_reference(left.reference_id()).symbol_id()
                        && let Some(ns_fi) = resolve_namespace(&units, fi, sym)
                    {
                        let mut seen = HashSet::new();
                        if let Some(target_sym) =
                            resolve_export(&units, ns_fi, q.right.name.as_str(), &mut seen)
                            && selected(target_sym)
                        {
                            record(
                                fi,
                                q.right.span.start,
                                "type",
                                q.right.name.as_str(),
                                Some(sym_label(target_sym)),
                                None,
                                "R",
                                0,
                            );
                        }
                    }
                }
                AstKind::StaticMemberExpression(mem) => {
                    if mode != Mode::Usages {
                        continue;
                    }
                    if let Expression::Identifier(obj) = unwrap_value_expr(&mem.object)
                        && let Some(obj_sym) =
                            unit.semantic.scoping().get_reference(obj.reference_id()).symbol_id()
                        && let Some(ns_fi) = resolve_namespace(&units, fi, obj_sym)
                    {
                        let mut seen = HashSet::new();
                        if let Some(target_sym) =
                            resolve_export(&units, ns_fi, mem.property.name.as_str(), &mut seen)
                            && selected(target_sym)
                        {
                            let mut ref_node = node;
                            let mut parent = nodes.parent_node(ref_node.id());
                            while matches!(parent.kind(), AstKind::ParenthesizedExpression(_)) {
                                ref_node = parent;
                                parent = nodes.parent_node(ref_node.id());
                            }
                            let ref_span = ref_node.kind().span();
                            let kind = match parent.kind() {
                                AstKind::CallExpression(c) if c.callee.span() == ref_span => {
                                    "calls"
                                }
                                AstKind::NewExpression(n) if n.callee.span() == ref_span => {
                                    "constructs"
                                }
                                AstKind::AssignmentExpression(a) if a.left.span() == ref_span => {
                                    "writes"
                                }
                                _ => "reads",
                            };
                            record(
                                fi,
                                mem.property.span.start,
                                kind,
                                mem.property.name.as_str(),
                                Some(sym_label(target_sym)),
                                None,
                                "R",
                                0,
                            );
                        }
                    }
                }
                AstKind::Class(c) => {
                    if !matches!(mode, Mode::Hierarchy | Mode::Implementations) {
                        continue;
                    }
                    let Some(id) = &c.id else {
                        continue;
                    };
                    let Some(sym) = id.symbol_id.get() else {
                        continue;
                    };
                    let child = canon(fi, sym);
                    if selected(child) {
                        add_root(child);
                    }
                    if let Some(h) = &c.heritage
                        && let Some(parent) = resolve_expr_sym(fi, &h.expression)
                    {
                        if selected(parent) {
                            add_root(parent);
                        }
                        add_link(Some(parent), Some(child), fi, id.span.start, "extended by");
                        if mode == Mode::Hierarchy {
                            add_link(
                                Some(child),
                                Some(parent),
                                fi,
                                h.expression.span().start,
                                "extends",
                            );
                        }
                    }
                    for imp in &c.implements {
                        if let Some(parent) = resolve_type_name(fi, &imp.expression) {
                            if selected(parent) {
                                add_root(parent);
                            }
                            add_link(
                                Some(parent),
                                Some(child),
                                fi,
                                id.span.start,
                                "implemented by",
                            );
                            if mode == Mode::Hierarchy {
                                add_link(
                                    Some(child),
                                    Some(parent),
                                    fi,
                                    imp.span.start,
                                    "implements",
                                );
                            }
                        }
                    }
                }
                AstKind::TSInterfaceDeclaration(iface) => {
                    if !matches!(mode, Mode::Hierarchy | Mode::Implementations) {
                        continue;
                    }
                    let Some(sym) = iface.id.symbol_id.get() else {
                        continue;
                    };
                    let child = canon(fi, sym);
                    if selected(child) {
                        add_root(child);
                    }
                    for ext in &iface.extends {
                        if let Some(parent) = resolve_type_name(fi, &ext.type_name) {
                            if selected(parent) {
                                add_root(parent);
                            }
                            add_link(
                                Some(parent),
                                Some(child),
                                fi,
                                iface.id.span.start,
                                "extended by",
                            );
                            if mode == Mode::Hierarchy {
                                add_link(
                                    Some(child),
                                    Some(parent),
                                    fi,
                                    ext.span.start,
                                    "extends",
                                );
                            }
                        }
                    }
                }
                AstKind::VariableDeclarator(vd) if mode == Mode::Flow => {
                    if let Some(init) = &vd.init
                        && let Some(id) = vd.id.get_binding_identifier()
                        && let Some(sym) = id.symbol_id.get()
                    {
                        let from = resolve_expr_sym(fi, init);
                        let to = Some(canon(fi, sym));
                        add_link(from, to, fi, id.span.start, "assigned to");
                    }
                }
                AstKind::AssignmentExpression(a)
                    if mode == Mode::Flow && a.operator == AssignmentOperator::Assign =>
                {
                    let from = resolve_expr_sym(fi, &a.right);
                    let to = match &a.left {
                        AssignmentTarget::AssignmentTargetIdentifier(id) => {
                            resolve_ref(fi, id.reference_id())
                        }
                        AssignmentTarget::StaticMemberExpression(_) => None,
                        _ => None,
                    };
                    add_link(from, to, fi, a.left.span().start, "assigned to");
                }
                AstKind::ReturnStatement(r) if mode == Mode::Flow => {
                    if let Some(arg) = &r.argument {
                        let owner = enclosing_owner(fi, node.id());
                        let from = resolve_expr_sym(fi, arg);
                        add_link(from, owner, fi, arg.span().start, "returned by");
                    }
                }
                AstKind::ArrowFunctionExpression(a) if mode == Mode::Flow => {
                    if !matches!(a.body, ArrowFunctionBody::FunctionBody(_))
                        && let Some(expr) = a.body.as_expression()
                    {
                        let owner = enclosing_owner(fi, node.id());
                        let from = resolve_expr_sym(fi, expr);
                        add_link(from, owner, fi, expr.span().start, "returned by");
                    }
                }
                AstKind::CallExpression(c) if mode == Mode::Flow => {
                    if let Some(callee_sym) = resolve_expr_sym(fi, &c.callee)
                        && let Some(params) = fn_params.get(&callee_sym)
                    {
                        let (_, callee_name, _) = sym_info(callee_sym);
                        for (i, arg) in c.arguments.iter().enumerate() {
                            if let Some(&param) = params.get(i)
                                && let Some(e) = arg.as_expression()
                            {
                                let from = resolve_expr_sym(fi, e);
                                let kind = format!("passed to {callee_name} (arg {})", i + 1);
                                add_link(from, Some(param), fi, e.span().start, &kind);
                            }
                        }
                    }
                }
                AstKind::NewExpression(n) if mode == Mode::Flow => {
                    if let Some(callee_sym) = resolve_expr_sym(fi, &n.callee)
                        && let Some(params) = fn_params.get(&callee_sym)
                    {
                        let (_, callee_name, _) = sym_info(callee_sym);
                        for (i, arg) in n.arguments.iter().enumerate() {
                            if let Some(&param) = params.get(i)
                                && let Some(e) = arg.as_expression()
                            {
                                let from = resolve_expr_sym(fi, e);
                                let kind = format!("passed to {callee_name} (arg {})", i + 1);
                                add_link(from, Some(param), fi, e.span().start, &kind);
                            }
                        }
                    }
                }
                _ => {}
            }
        }
    }

    // Ignore unused warning on imports we may need if class constructors/methods extend flow later.
    let _ = (ClassElement::StaticBlock, SimpleAssignmentTarget::AssignmentTargetIdentifier);

    if matches!(mode, Mode::Hierarchy | Mode::Implementations | Mode::Flow) {
        let mut frontier = roots;
        let mut reported: HashSet<String> = HashSet::new();
        let mut seen: HashSet<SymKey> = frontier.iter().copied().collect();
        let conf = if mode == Mode::Flow { "H" } else { "R" };

        for hop in 1..=depth {
            if frontier.is_empty() {
                break;
            }
            let mut next: Vec<SymKey> = Vec::new();
            for s in &frontier {
                let (_, s_name, s_pos) = sym_info(*s);
                let s_label = sym_label(*s);
                for edge in links.get(s).into_iter().flatten() {
                    let (_, to_name, to_pos) = sym_info(edge.to);
                    let to_label = sym_label(edge.to);
                    let _ = to_name;
                    let mut pair = [format!("{s_label}@{s_pos}"), format!("{to_label}@{to_pos}")];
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
                        s_name,
                        Some(to_label),
                        Some(hop),
                        conf,
                        0,
                    );
                    if seen.insert(edge.to) {
                        next.push(edge.to);
                    }
                }
            }
            frontier = next;
        }
    }

    hits
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::syntax::parse_typescript;

    fn make_files(pairs: &[(&str, &str)], edges: &[(&str, &str, &str)]) -> (Vec<(String, String)>, Vec<GraphFile>) {
        let windows: Vec<(String, String)> = pairs
            .iter()
            .map(|(f, s)| ((*f).to_string(), (*s).to_string()))
            .collect();
        let mut gfs: Vec<GraphFile> = pairs
            .iter()
            .map(|(f, s)| parse_typescript(f, s).graph)
            .collect();
        for (from, spec, tgt) in edges {
            if let Some(gf) = gfs.iter_mut().find(|g| g.file == *from) {
                for imp in &mut gf.imports {
                    if imp.specifier == *spec {
                        imp.target = Some((*tgt).to_string());
                    }
                }
            }
        }
        (windows, gfs)
    }

    #[test]
    fn semantic_usages_hierarchy_and_flow() {
        let (windows, files) = make_files(
            &[
                (
                    "src/core/index.ts",
                    "export interface Port { send(value:string):void }\nexport function dispatch(value:string){ const copy=value; return copy }\n",
                ),
                (
                    "src/adapters/service.ts",
                    "import {type Port, dispatch as deliver} from '../core'\nexport class Service implements Port { send(payload:string){deliver(payload)} }\nexport function relay(msg:string){ return deliver(msg) }\n",
                ),
                (
                    "app.ts",
                    "import {relay,Service} from './src/adapters/service'\nclass Local extends Service {}\nfunction main(input:string){const message=input; return relay(message)}\n",
                ),
            ],
            &[
                ("src/adapters/service.ts", "../core", "src/core/index.ts"),
                ("app.ts", "./src/adapters/service", "src/adapters/service.ts"),
            ],
        );

        let uses = semantic_report(
            &windows,
            &files,
            "usages",
            |s| s == "dispatch",
            3,
            Some("src/core/index.ts"),
            None,
        );
        assert_eq!(uses.iter().filter(|h| h.kind == "calls").count(), 2);

        let impls = semantic_report(&windows, &files, "implementations", |s| s == "Port", 3, None, None);
        let impl_targets: Vec<_> = impls.iter().filter_map(|h| h.target.as_deref()).collect();
        assert_eq!(impl_targets, vec!["src/adapters/service.ts:Service", "app.ts:Local"]);

        let hier = semantic_report(&windows, &files, "hierarchy", |s| s == "Local", 3, None, None);
        let hier_kinds: Vec<_> = hier.iter().map(|h| h.kind.as_str()).collect();
        assert_eq!(hier_kinds, vec!["extends", "implements"]);

        let flow = semantic_report(&windows, &files, "flow", |s| s == "main", 4, None, Some("input"));
        let flow_targets: Vec<_> = flow
            .iter()
            .filter_map(|h| h.target.as_deref().and_then(|t| t.rsplit(':').next()))
            .collect();
        assert_eq!(flow_targets, vec!["message", "msg", "value", "copy"]);
    }

    #[test]
    fn semantic_handles_star_ambiguity_namespaces_and_definition_filters() {
        let (windows, files) = make_files(
            &[
                ("a.ts", "export function dup() { return 1 }\n"),
                ("b.ts", "export function dup() { return 2 }\n"),
                ("barrel.ts", "export * from './a'\nexport * from './b'\nexport * as ns from './a'\n"),
                (
                    "consumer.ts",
                    "import { dup, ns } from './barrel'\nfunction local(dup: number) { return dup }\nexport function callIt() { dup(); return ns.dup() }\n",
                ),
            ],
            &[
                ("barrel.ts", "./a", "a.ts"),
                ("barrel.ts", "./b", "b.ts"),
                ("consumer.ts", "./barrel", "barrel.ts"),
            ],
        );

        let edges: Vec<(String, String, String)> = files
            .iter()
            .flat_map(|f| {
                f.imports
                    .iter()
                    .filter_map(|imp| imp.target.as_ref().map(|t| (f.file.clone(), imp.specifier.clone(), t.clone())))
            })
            .collect();

        // Ambiguous `export *` must NOT resolve to a.ts:dup, while `ns.dup()` resolves to a.ts:dup!
        let uses = semantic_report_edges_filtered(
            &windows,
            &edges,
            "usages",
            |s| s == "dup",
            2,
            Some("a.ts"),
            None,
            false,
            &HashSet::new(),
        );
        assert!(uses.iter().any(|h| h.file == "consumer.ts" && h.kind == "calls"));
        assert_eq!(uses.iter().filter(|h| h.file == "consumer.ts" && h.kind == "calls").count(), 1);

        // Definitions excludes parameters by default and respects exported_only + kinds
        let defs_default = semantic_report_edges_filtered(
            &windows,
            &edges,
            "definitions",
            |s| s == "dup",
            1,
            None,
            None,
            false,
            &HashSet::new(),
        );
        assert!(!defs_default.iter().any(|h| h.file == "consumer.ts"));
        assert_eq!(defs_default.len(), 2);

        let defs_exported_fn = semantic_report_edges_filtered(
            &windows,
            &edges,
            "definitions",
            |s| s == "local" || s == "callIt",
            1,
            None,
            None,
            true,
            &HashSet::from(["function".to_string()]),
        );
        assert_eq!(defs_exported_fn.len(), 1);
        assert_eq!(defs_exported_fn[0].symbol, "callIt");
    }
}
