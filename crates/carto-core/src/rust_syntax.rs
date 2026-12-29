use crate::scan::{
    CallInfo, ClassInfo, DeclEntry, DeclInfo, GraphFile, ImportBinding, ImportInfo, ParseResult,
    SymbolInfo, compact_signature, scan_lines,
};
use crate::utf16::{LineIndex, slice_utf16};
use std::collections::{HashMap, HashSet};
use tree_sitter::{Node, Parser};

const MAX_ITEMS: usize = 16384;
const MAX_VISITS: usize = 250_000;

/// Smart-pointer / wrapper types whose inner type should be unwrapped for receiver inference.
fn is_transparent_wrapper(name: &str) -> bool {
    matches!(
        name,
        "Box"
            | "Arc"
            | "Rc"
            | "Option"
            | "Result"
            | "Vec"
            | "Pin"
            | "Ref"
            | "RefMut"
            | "Mutex"
            | "RwLock"
            | "MutexGuard"
            | "RwLockReadGuard"
            | "RwLockWriteGuard"
            | "Cow"
            | "Cell"
            | "RefCell"
            | "OnceLock"
            | "LazyLock"
            | "Weak"
            | "NonNull"
    )
}

/// Methods that unwrap or borrow a value without changing the underlying receiver type.
fn is_transparent_method(name: &str) -> bool {
    matches!(
        name,
        "unwrap"
            | "expect"
            | "unwrap_or"
            | "unwrap_or_default"
            | "unwrap_or_else"
            | "clone"
            | "as_ref"
            | "as_mut"
            | "as_deref"
            | "as_deref_mut"
            | "borrow"
            | "borrow_mut"
            | "lock"
            | "try_lock"
            | "read"
            | "write"
            | "deref"
            | "deref_mut"
            | "into_inner"
            | "ok"
            | "get"
            | "get_mut"
    )
}

fn is_builtin_noise_macro(name: &str) -> bool {
    matches!(
        name,
        "println"
            | "print"
            | "eprintln"
            | "eprint"
            | "format"
            | "write"
            | "writeln"
            | "vec"
            | "assert"
            | "assert_eq"
            | "assert_ne"
            | "debug_assert"
            | "debug_assert_eq"
            | "debug_assert_ne"
            | "panic"
            | "unreachable"
            | "unimplemented"
            | "todo"
            | "cfg"
            | "matches"
            | "include_str"
            | "include_bytes"
            | "env"
            | "option_env"
            | "concat"
            | "stringify"
            | "file"
            | "line"
            | "column"
            | "module_path"
            | "dbg"
            | "compile_error"
            | "format_args"
            | "bail"
            | "ensure"
            | "anyhow"
            | "info"
            | "warn"
            | "error"
            | "debug"
            | "trace"
    )
}

fn is_pascal_ident(s: &str) -> bool {
    s.chars().next().is_some_and(|c| c.is_ascii_uppercase())
}

#[derive(Clone, Debug)]
enum VarType {
    /// Known concrete or trait type name, with `annotated` flag (triggers trait polymorphism dispatch).
    Type(String, bool),
    /// Factory call result (local or imported function name, or `Class.method`).
    Factory(String),
    /// Mutated / unknown binding that shadows outer bindings.
    Unknown,
}

#[derive(Clone, Debug)]
struct LocalBinding {
    ty: VarType,
    mutated: bool,
}

#[derive(Clone, Debug)]
struct PendingImportLeaf {
    prefix: Vec<String>,
    name: String,
    alias: Option<String>,
    is_glob: bool,
    is_self: bool,
    line: u32,
    reexport: bool,
}

#[derive(Clone, Debug)]
struct FieldInfo {
    name: String,
    ty: String,
}

#[derive(Clone, Debug)]
struct StructRecord {
    name: String,
    exported: bool,
    is_trait: bool,
    fields: Vec<FieldInfo>,
    contracts: Vec<String>,
}

struct RustCollector<'a> {
    source: &'a str,
    line_index: LineIndex<'a>,
    decls: Vec<DeclEntry>,
    graph: GraphFile,
    /// Struct/enum/trait records merged across declarations and `impl` blocks.
    types: Vec<StructRecord>,
    type_index: HashMap<String, usize>,
    /// Local `type Alias = Target;` mappings.
    type_aliases: HashMap<String, String>,
    /// Same-file free functions / consts / statics / macros / types by name -> symbol name.
    top_symbols: HashMap<String, String>,
    /// Static methods returning a known type: `(TypeName, method_name) -> ReturnType`.
    static_returns: HashMap<(String, String), String>,
    /// Free functions returning a known type: `fn_name -> ReturnType`.
    fn_returns: HashMap<String, String>,
    /// Locally imported binding names -> `(specifier, original, is_namespace)`.
    imported_names: HashMap<String, (String, String, bool)>,
    /// Identifiers observed on the left side of `::` (e.g. `foo::bar`), used to disambiguate module imports.
    scoped_receivers: HashSet<String>,
    /// Inline synthetic path imports already added (keyed by `(specifier, local)`).
    synthetic_imports: HashSet<(String, String)>,
    /// Lexical variable scopes (innermost last).
    scopes: Vec<HashMap<String, LocalBinding>>,
    /// Generic type parameter bounds in active scopes: `T -> TraitName`.
    type_param_bounds: Vec<HashMap<String, String>>,
    /// Enclosing `impl` type name stack.
    impl_stack: Vec<String>,
    /// Enclosing function / method owner name stack.
    owner_stack: Vec<String>,
    /// Inline `mod foo { ... }` nesting depth.
    inline_mod_depth: usize,
    /// Inside `#[cfg(test)]` module or test context.
    in_test_context: bool,
    /// Track names referenced in the file (to set `SymbolInfo.referenced`).
    referenced_names: HashSet<String>,
    /// Track symbol names already declared (for duplicate method disambiguation `@line`).
    seen_sym_names: HashSet<String>,
    /// Pending `use` leaves collected before disambiguating module-vs-item imports.
    pending_uses: Vec<PendingImportLeaf>,
    visits: usize,
    incomplete: bool,
}

impl<'a> RustCollector<'a> {
    fn new(file: &'a str, source: &'a str) -> Self {
        Self {
            source,
            line_index: LineIndex::new(source),
            decls: Vec::new(),
            graph: GraphFile {
                providers: Vec::new(),
                instances: Vec::new(),
                classes: None,
                default_class: None,
                file: file.to_string(),
                symbols: Vec::new(),
                calls: Vec::new(),
                imports: Vec::new(),
            },
            types: Vec::new(),
            type_index: HashMap::new(),
            type_aliases: HashMap::new(),
            top_symbols: HashMap::new(),
            static_returns: HashMap::new(),
            fn_returns: HashMap::new(),
            imported_names: HashMap::new(),
            scoped_receivers: HashSet::new(),
            synthetic_imports: HashSet::new(),
            scopes: vec![HashMap::new()],
            type_param_bounds: vec![HashMap::new()],
            impl_stack: Vec::new(),
            owner_stack: Vec::new(),
            inline_mod_depth: 0,
            in_test_context: false,
            referenced_names: HashSet::new(),
            seen_sym_names: HashSet::new(),
            pending_uses: Vec::new(),
            visits: 0,
            incomplete: false,
        }
    }

    fn text(&self, node: Node<'_>) -> &'a str {
        self.source.get(node.byte_range()).unwrap_or("")
    }

    fn line_col(&self, byte_pos: usize) -> (u32, u32) {
        let (line, col) = self.line_index.line_col_utf16(byte_pos);
        (line + 1, col + 1)
    }

    fn at_limit(&self) -> bool {
        self.visits > MAX_VISITS
            || self.decls.len() + self.graph.calls.len() + self.graph.imports.len() >= MAX_ITEMS
    }

    fn node_sig(&self, node: Node<'_>) -> String {
        let start = node.start_byte().min(self.source.len());
        let end = node.end_byte().min(self.source.len());
        let raw = self.source.get(start..end).unwrap_or("");
        // Take up to opening `{` or `;` for clean compact signature.
        let header = raw
            .find('{')
            .map(|i| &raw[..i])
            .unwrap_or(raw);
        compact_signature(slice_utf16(header, 512), None, None)
    }

    fn has_visibility(&self, node: Node<'_>) -> bool {
        let mut cursor = node.walk();
        for child in node.children(&mut cursor) {
            if child.kind() == "visibility_modifier" {
                let t = self.text(child).trim();
                return t != "pub(self)";
            }
        }
        false
    }

    /// Inspect consecutive `attribute_item` siblings immediately preceding `node`.
    fn preceding_attributes(&self, node: Node<'_>) -> Vec<String> {
        let mut attrs = Vec::new();
        let mut cur = node.prev_sibling();
        while let Some(prev) = cur {
            match prev.kind() {
                "attribute_item" => {
                    attrs.push(self.text(prev).to_string());
                    cur = prev.prev_sibling();
                }
                "line_comment" | "block_comment" => {
                    cur = prev.prev_sibling();
                }
                _ => break,
            }
        }
        attrs
    }

    fn is_test_attr(attrs: &[String]) -> bool {
        attrs.iter().any(|a| {
            let compact: String = a.chars().filter(|c| !c.is_whitespace()).collect();
            compact == "#[test]"
                || compact.ends_with("::test]")
                || compact.contains("::test(")
                || compact.starts_with("#[rstest")
                || compact.starts_with("#[test_case(")
        })
    }

    fn is_cfg_test_attr(attrs: &[String]) -> bool {
        attrs.iter().any(|a| {
            let compact: String = a.chars().filter(|c| !c.is_whitespace()).collect();
            compact.starts_with("#[cfg(") && compact.contains("test")
        })
    }

    fn path_attr(attrs: &[String]) -> Option<String> {
        for a in attrs {
            let trimmed = a.trim();
            if let Some(rest) = trimmed.strip_prefix("#[")
                && let Some(inner) = rest.strip_suffix(']')
            {
                let inner = inner.trim();
                if let Some(rhs) = inner.strip_prefix("path")
                    && let Some(val) = rhs.trim().strip_prefix('=')
                {
                    let val = val.trim();
                    if val.len() >= 2 && val.starts_with('"') && val.ends_with('"') {
                        return Some(val[1..val.len() - 1].to_string());
                    }
                }
            }
        }
        None
    }

    fn ensure_type(&mut self, name: &str, exported: bool, is_trait: bool) -> usize {
        if let Some(&idx) = self.type_index.get(name) {
            if exported {
                self.types[idx].exported = true;
            }
            if is_trait {
                self.types[idx].is_trait = true;
            }
            return idx;
        }
        let idx = self.types.len();
        self.types.push(StructRecord {
            name: name.to_string(),
            exported,
            is_trait,
            fields: Vec::new(),
            contracts: Vec::new(),
        });
        self.type_index.insert(name.to_string(), idx);
        idx
    }

    fn resolve_alias(&self, name: &str) -> String {
        let mut cur = name;
        for _ in 0..8 {
            if let Some(next) = self.type_aliases.get(cur) {
                cur = next.as_str();
            } else {
                break;
            }
        }
        cur.to_string()
    }

    fn lookup_type_param(&self, name: &str) -> Option<String> {
        for scope in self.type_param_bounds.iter().rev() {
            if let Some(bound) = scope.get(name) {
                return Some(bound.clone());
            }
        }
        None
    }

    /// Extract the core nominal type name from a Rust type AST node,
    /// unwrapping `&T`, `&mut T`, `Box<T>`, `Arc<T>`, `Option<T>`, `Result<T, E>`, `dyn Trait`, `impl Trait`, `Self`, etc.
    fn extract_type_name(&self, node: Node<'_>) -> Option<(String, bool)> {
        match node.kind() {
            "type_identifier" => {
                let raw = self.text(node);
                if raw == "Self" {
                    return self.impl_stack.last().map(|s| (s.clone(), false));
                }
                if let Some(bound) = self.lookup_type_param(raw) {
                    return Some((bound, true));
                }
                let resolved = self.resolve_alias(raw);
                Some((resolved, true))
            }
            "scoped_type_identifier" => {
                let name = node.child_by_field_name("name")?;
                let raw = self.text(name);
                Some((self.resolve_alias(raw), true))
            }
            "reference_type" | "pointer_type" | "parenthesized_type" => {
                if let Some(ty) = node.child_by_field_name("type") {
                    return self.extract_type_name(ty);
                }
                let mut c = node.walk();
                for child in node.named_children(&mut c) {
                    if child.kind() != "lifetime" && child.kind() != "mutable_specifier" {
                        if let Some(res) = self.extract_type_name(child) {
                            return Some(res);
                        }
                    }
                }
                None
            }
            "dynamic_type" | "abstract_type" => {
                let ty = node.child_by_field_name("trait")?;
                self.extract_type_name(ty).map(|(n, _)| (n, true))
            }
            "generic_type" => {
                let base_node = node.child_by_field_name("type")?;
                let base_name = match base_node.kind() {
                    "type_identifier" => self.text(base_node),
                    "scoped_type_identifier" => base_node
                        .child_by_field_name("name")
                        .map(|n| self.text(n))
                        .unwrap_or(""),
                    _ => "",
                };
                if is_transparent_wrapper(base_name)
                    && let Some(args) = node.child_by_field_name("type_arguments")
                {
                    let mut c = args.walk();
                    for child in args.named_children(&mut c) {
                        if child.kind() != "lifetime" {
                            if let Some(inner) = self.extract_type_name(child) {
                                return Some(inner);
                            }
                        }
                    }
                }
                if !base_name.is_empty() {
                    if base_name == "Self" {
                        return self.impl_stack.last().map(|s| (s.clone(), false));
                    }
                    Some((self.resolve_alias(base_name), true))
                } else {
                    None
                }
            }
            "bounded_type" => {
                let mut c = node.walk();
                for child in node.named_children(&mut c) {
                    if child.kind() != "lifetime" {
                        if let Some(res) = self.extract_type_name(child) {
                            return Some(res);
                        }
                    }
                }
                None
            }
            _ => None,
        }
    }

    fn extract_trait_bounds(&self, bounds_node: Node<'_>) -> Vec<String> {
        let mut out = Vec::new();
        let mut c = bounds_node.walk();
        for child in bounds_node.named_children(&mut c) {
            if matches!(child.kind(), "lifetime" | "use_bounds" | "removed_trait_bound") {
                continue;
            }
            let extracted = self.extract_type_name(child).or_else(|| {
                let mut ic = child.walk();
                child
                    .named_children(&mut ic)
                    .find_map(|sub| self.extract_type_name(sub))
            });
            if let Some((name, _)) = extracted
                && !matches!(
                    name.as_str(),
                    "Send"
                        | "Sync"
                        | "Sized"
                        | "Unpin"
                        | "Copy"
                        | "Clone"
                        | "Debug"
                        | "Display"
                        | "Default"
                        | "PartialEq"
                        | "Eq"
                        | "Hash"
                )
                && !out.contains(&name)
            {
                out.push(name);
            }
        }
        out
    }

    fn collect_generic_bounds(&self, item: Node<'_>) -> HashMap<String, String> {
        let mut bounds = HashMap::new();
        let tp_opt = item.child_by_field_name("type_parameters").or_else(|| {
            let mut c = item.walk();
            item.named_children(&mut c)
                .find(|ch| ch.kind() == "type_parameters")
        });
        if let Some(tp) = tp_opt {
            let mut c = tp.walk();
            for child in tp.named_children(&mut c) {
                let bnode = child.child_by_field_name("bounds").or_else(|| {
                    let mut bc = child.walk();
                    child
                        .named_children(&mut bc)
                        .find(|n| n.kind() == "trait_bounds")
                });
                let left = child.child_by_field_name("left").or_else(|| {
                    let mut lc = child.walk();
                    child
                        .named_children(&mut lc)
                        .find(|n| n.kind() == "type_identifier")
                });
                if let (Some(left), Some(bnode)) = (left, bnode) {
                    let param = self.text(left).to_string();
                    if let Some(first_trait) = self.extract_trait_bounds(bnode).into_iter().next() {
                        bounds.insert(param, first_trait);
                    }
                }
            }
        }
        // Check `where` clause child
        let mut c = item.walk();
        for child in item.named_children(&mut c) {
            if child.kind() == "where_clause" {
                let mut wc = child.walk();
                for pred in child.named_children(&mut wc) {
                    if pred.kind() == "where_predicate" {
                        let left = pred.child_by_field_name("left").or_else(|| {
                            let mut lc = pred.walk();
                            pred.named_children(&mut lc)
                                .find(|n| n.kind() == "type_identifier")
                        });
                        let bnode = pred.child_by_field_name("bounds").or_else(|| {
                            let mut bc = pred.walk();
                            pred.named_children(&mut bc)
                                .find(|n| n.kind() == "trait_bounds")
                        });
                        if let (Some(left), Some(bnode)) = (left, bnode)
                            && left.kind() == "type_identifier"
                        {
                            let param = self.text(left).to_string();
                            if let Some(first_trait) =
                                self.extract_trait_bounds(bnode).into_iter().next()
                            {
                                bounds.entry(param).or_insert(first_trait);
                            }
                        }
                    }
                }
            }
        }
        bounds
    }

    fn has_self_param(&self, fn_node: Node<'_>) -> bool {
        let Some(params) = fn_node.child_by_field_name("parameters") else {
            return false;
        };
        let mut c = params.walk();
        for child in params.named_children(&mut c) {
            if child.kind() == "self_parameter" {
                return true;
            }
            // Explicit typed self like `self: Box<Self>` or `self: Arc<Self>`
            if child.kind() == "parameter"
                && let Some(pat) = child.child_by_field_name("pattern")
                && self.text(pat).trim().trim_start_matches("mut ") == "self"
            {
                return true;
            }
        }
        false
    }

    #[allow(clippy::too_many_arguments)]
    fn declare_symbol(
        &mut self,
        name: String,
        kind: &str,
        node: Node<'_>,
        exported: bool,
        static_member: Option<bool>,
        return_type: Option<String>,
        is_test: bool,
    ) -> String {
        let (line, _) = self.line_col(node.start_byte());
        let (end_line, _) = self.line_col(node.end_byte());
        let sig = self.node_sig(node);
        self.decls.push(DeclEntry {
            line,
            decl: DeclInfo {
                kind: kind.to_string(),
                name: name.clone(),
                exported,
                signature: Some(sig),
            },
        });
        let sym_name = if self.seen_sym_names.insert(name.clone()) {
            name.clone()
        } else {
            let unique = format!("{name}@{line}");
            self.seen_sym_names.insert(unique.clone());
            unique
        };
        self.graph.symbols.push(SymbolInfo {
            return_type,
            static_member,
            end: Some(end_line),
            name: sym_name.clone(),
            line,
            exported,
            default: false,
            named_export: exported.then_some(true),
            referenced: is_test || self.in_test_context,
            kind: Some(kind.to_string()),
            aliases: None,
            test: (is_test || self.in_test_context).then_some(true),
        });
        if !sym_name.contains('.') {
            self.top_symbols.entry(name).or_insert_with(|| sym_name.clone());
        }
        sym_name
    }

    /// Pass 0: Collect all scoped receiver identifiers (`foo::...`) so we can tell if `use a::foo;`
    /// imports a module `foo` vs an item `foo`.
    fn prescan_scoped_receivers(&mut self, root: Node<'_>) {
        let mut cursor = root.walk();
        let mut visited = 0usize;
        'walk: loop {
            visited += 1;
            if visited > MAX_VISITS {
                break;
            }
            let node = cursor.node();
            if matches!(node.kind(), "scoped_identifier" | "scoped_type_identifier")
                && let Some(path) = node.child_by_field_name("path")
            {
                // Find root identifier of path (e.g. `foo` in `foo::bar::baz`)
                let mut cur = path;
                while matches!(cur.kind(), "scoped_identifier" | "scoped_type_identifier") {
                    if let Some(p) = cur.child_by_field_name("path") {
                        cur = p;
                    } else {
                        break;
                    }
                }
                if cur.kind() == "identifier" {
                    self.scoped_receivers.insert(self.text(cur).to_string());
                }
            }
            if cursor.goto_first_child() {
                continue;
            }
            while !cursor.goto_next_sibling() {
                if !cursor.goto_parent() {
                    break 'walk;
                }
            }
        }
    }

    /// Pass 1: Collect top-level declarations, structs, traits, impls, type aliases, imports, and function return types.
    fn collect_items(&mut self, container: Node<'_>) {
        let mut cursor = container.walk();
        for child in container.named_children(&mut cursor) {
            if self.at_limit() {
                self.incomplete = true;
                return;
            }
            self.visits += 1;
            match child.kind() {
                "use_declaration" => {
                    let reexport = self.has_visibility(child);
                    let (line, _) = self.line_col(child.start_byte());
                    if let Some(arg) = child.child_by_field_name("argument") {
                        let mut leaves = Vec::new();
                        self.flatten_use_tree(arg, &mut Vec::new(), line, reexport, &mut leaves);
                        for mut leaf in leaves {
                            // Handle inline `mod tests { use super::*; }` — peel inline mod depth!
                            if leaf.prefix.first().is_some_and(|s| s == "super")
                                && self.inline_mod_depth > 0
                            {
                                let supers = leaf
                                    .prefix
                                    .iter()
                                    .take_while(|s| s.as_str() == "super")
                                    .count();
                                if supers <= self.inline_mod_depth {
                                    // Same-file `use super::...` inside inline mod: do not emit external file import.
                                    continue;
                                }
                                leaf.prefix.drain(0..self.inline_mod_depth);
                            }
                            self.pending_uses.push(leaf);
                        }
                    }
                }
                "mod_item" => {
                    let Some(name_node) = child.child_by_field_name("name") else {
                        continue;
                    };
                    let name = self.text(name_node).to_string();
                    let exported = self.has_visibility(child);
                    let attrs = self.preceding_attributes(child);
                    let is_cfg_test = Self::is_cfg_test_attr(&attrs);
                    if let Some(body) = child.child_by_field_name("body") {
                        self.declare_symbol(name, "mod", child, exported, None, None, is_cfg_test);
                        let prev_test = self.in_test_context;
                        self.in_test_context = prev_test || is_cfg_test;
                        self.inline_mod_depth += 1;
                        self.collect_items(body);
                        self.inline_mod_depth -= 1;
                        self.in_test_context = prev_test;
                    } else {
                        // External module declaration `mod foo;` -> file dependency + namespace binding!
                        let (line, _) = self.line_col(child.start_byte());
                        let specifier = if let Some(custom_path) = Self::path_attr(&attrs) {
                            format!("path::{custom_path}")
                        } else {
                            format!("mod::{name}")
                        };
                        self.declare_symbol(
                            name.clone(),
                            "mod",
                            child,
                            exported,
                            None,
                            None,
                            is_cfg_test,
                        );
                        self.imported_names
                            .insert(name.clone(), (specifier.clone(), "*".to_string(), true));
                        self.graph.imports.push(ImportInfo {
                            type_only: None,
                            bindings: Some(vec![ImportBinding {
                                original: "*".to_string(),
                                local: name.clone(),
                                type_only: None,
                            }]),
                            specifier,
                            line,
                            reexport: None,
                            aliases: Some(vec![name]),
                            target: None,
                        });
                    }
                }
                "type_item" => {
                    let Some(name_node) = child.child_by_field_name("name") else {
                        continue;
                    };
                    let name = self.text(name_node).to_string();
                    let exported = self.has_visibility(child);
                    if let Some(ty_node) = child.child_by_field_name("type")
                        && let Some((target, _)) = self.extract_type_name(ty_node)
                    {
                        self.type_aliases.insert(name.clone(), target);
                    }
                    self.declare_symbol(name, "type", child, exported, None, None, false);
                }
                "struct_item" => {
                    let Some(name_node) = child.child_by_field_name("name") else {
                        continue;
                    };
                    let name = self.text(name_node).to_string();
                    let exported = self.has_visibility(child);
                    let idx = self.ensure_type(&name, exported, false);
                    let bounds = self.collect_generic_bounds(child);
                    self.type_param_bounds.push(bounds);
                    if let Some(body) = child.child_by_field_name("body")
                        && body.kind() == "field_declaration_list"
                    {
                        let mut fc = body.walk();
                        for field in body.named_children(&mut fc) {
                            if field.kind() == "field_declaration"
                                && let Some(fname) = field.child_by_field_name("name")
                                && let Some(fty) = field.child_by_field_name("type")
                                && let Some((ty_name, _)) = self.extract_type_name(fty)
                                && self.types[idx].fields.len() < 64
                            {
                                let field_name = self.text(fname).to_string();
                                self.types[idx].fields.push(FieldInfo {
                                    name: field_name,
                                    ty: ty_name,
                                });
                            }
                        }
                    }
                    self.type_param_bounds.pop();
                    self.declare_symbol(name, "struct", child, exported, None, None, false);
                }
                "enum_item" => {
                    let Some(name_node) = child.child_by_field_name("name") else {
                        continue;
                    };
                    let name = self.text(name_node).to_string();
                    let exported = self.has_visibility(child);
                    self.ensure_type(&name, exported, false);
                    self.declare_symbol(name, "enum", child, exported, None, None, false);
                }
                "trait_item" => {
                    let Some(name_node) = child.child_by_field_name("name") else {
                        continue;
                    };
                    let name = self.text(name_node).to_string();
                    let exported = self.has_visibility(child);
                    let idx = self.ensure_type(&name, exported, true);
                    if let Some(bounds) = child.child_by_field_name("bounds") {
                        for sup in self.extract_trait_bounds(bounds) {
                            if !self.types[idx].contracts.contains(&sup) {
                                self.types[idx].contracts.push(sup);
                            }
                        }
                    }
                    self.declare_symbol(name.clone(), "trait", child, exported, None, None, false);
                    self.impl_stack.push(name.clone());
                    let gbounds = self.collect_generic_bounds(child);
                    self.type_param_bounds.push(gbounds);
                    if let Some(body) = child.child_by_field_name("body") {
                        let mut mc = body.walk();
                        for member in body.named_children(&mut mc) {
                            if matches!(
                                member.kind(),
                                "function_item" | "function_signature_item"
                            ) && let Some(mname) = member.child_by_field_name("name")
                            {
                                let method_short = self.text(mname).to_string();
                                let full_name = format!("{name}.{method_short}");
                                let is_static = !self.has_self_param(member);
                                let ret = member
                                    .child_by_field_name("return_type")
                                    .and_then(|rt| self.extract_type_name(rt))
                                    .map(|(n, _)| n);
                                self.declare_symbol(
                                    full_name,
                                    "method",
                                    member,
                                    exported,
                                    Some(is_static),
                                    ret,
                                    false,
                                );
                            }
                        }
                    }
                    self.type_param_bounds.pop();
                    self.impl_stack.pop();
                }
                "impl_item" => {
                    let Some(ty_node) = child.child_by_field_name("type") else {
                        continue;
                    };
                    let Some((target_type, _)) = self.extract_type_name(ty_node) else {
                        continue;
                    };
                    let trait_name = child
                        .child_by_field_name("trait")
                        .and_then(|t| self.extract_type_name(t))
                        .map(|(n, _)| n);
                    let idx = self.ensure_type(&target_type, false, false);
                    if let Some(ref tr) = trait_name
                        && !self.types[idx].contracts.contains(tr)
                    {
                        self.types[idx].contracts.push(tr.clone());
                    }
                    self.impl_stack.push(target_type.clone());
                    let gbounds = self.collect_generic_bounds(child);
                    self.type_param_bounds.push(gbounds);
                    if let Some(body) = child.child_by_field_name("body") {
                        let mut mc = body.walk();
                        for member in body.named_children(&mut mc) {
                            if member.kind() == "function_item"
                                && let Some(mname) = member.child_by_field_name("name")
                            {
                                let method_short = self.text(mname).to_string();
                                let full_name = format!("{target_type}.{method_short}");
                                let exported = trait_name.is_some() || self.has_visibility(member);
                                let is_static = !self.has_self_param(member);
                                let mbounds = self.collect_generic_bounds(member);
                                self.type_param_bounds.push(mbounds);
                                let ret = member
                                    .child_by_field_name("return_type")
                                    .and_then(|rt| self.extract_type_name(rt))
                                    .map(|(n, _)| n);
                                self.type_param_bounds.pop();
                                if is_static
                                    && let Some(ref r) = ret
                                {
                                    self.static_returns.insert(
                                        (target_type.clone(), method_short.clone()),
                                        r.clone(),
                                    );
                                }
                                self.declare_symbol(
                                    full_name,
                                    "method",
                                    member,
                                    exported,
                                    Some(is_static),
                                    ret,
                                    false,
                                );
                            }
                        }
                    }
                    self.type_param_bounds.pop();
                    self.impl_stack.pop();
                }
                "function_item" => {
                    let Some(name_node) = child.child_by_field_name("name") else {
                        continue;
                    };
                    let name = self.text(name_node).to_string();
                    let exported = self.has_visibility(child);
                    let attrs = self.preceding_attributes(child);
                    let is_test = Self::is_test_attr(&attrs);
                    let gbounds = self.collect_generic_bounds(child);
                    self.type_param_bounds.push(gbounds);
                    let ret = child
                        .child_by_field_name("return_type")
                        .and_then(|rt| self.extract_type_name(rt))
                        .map(|(n, _)| n);
                    self.type_param_bounds.pop();
                    if let Some(ref r) = ret {
                        self.fn_returns.insert(name.clone(), r.clone());
                    }
                    self.declare_symbol(name, "fn", child, exported, None, ret, is_test);
                }
                "const_item" => {
                    let Some(name_node) = child.child_by_field_name("name") else {
                        continue;
                    };
                    let name = self.text(name_node).to_string();
                    let exported = self.has_visibility(child);
                    if exported
                        && self.graph.instances.len() < 256
                        && let Some(ty_node) = child.child_by_field_name("type")
                        && let Some((ty_name, _)) = self.extract_type_name(ty_node)
                    {
                        self.graph.instances.push((name.clone(), ty_name));
                    }
                    self.declare_symbol(name, "const", child, exported, None, None, false);
                }
                "static_item" => {
                    let Some(name_node) = child.child_by_field_name("name") else {
                        continue;
                    };
                    let name = self.text(name_node).to_string();
                    let exported = self.has_visibility(child);
                    if let Some(ty_node) = child.child_by_field_name("type")
                        && let Some((ty_name, _)) = self.extract_type_name(ty_node)
                    {
                        if exported && self.graph.instances.len() < 256 {
                            self.graph.instances.push((name.clone(), ty_name.clone()));
                        }
                        if let Some(root_scope) = self.scopes.first_mut() {
                            root_scope.insert(
                                name.clone(),
                                LocalBinding {
                                    ty: VarType::Type(ty_name, true),
                                    mutated: false,
                                },
                            );
                        }
                    }
                    self.declare_symbol(name, "static", child, exported, None, None, false);
                }
                "macro_definition" => {
                    let Some(name_node) = child.child_by_field_name("name") else {
                        continue;
                    };
                    let name = self.text(name_node).to_string();
                    let attrs = self.preceding_attributes(child);
                    let exported = attrs.iter().any(|a| a.contains("macro_export"));
                    self.declare_symbol(name, "macro", child, exported, None, None, false);
                }
                _ => {}
            }
        }
    }

    fn flatten_use_tree(
        &self,
        node: Node<'_>,
        prefix: &mut Vec<String>,
        line: u32,
        reexport: bool,
        out: &mut Vec<PendingImportLeaf>,
    ) {
        match node.kind() {
            "identifier" | "crate" | "self" | "super" => {
                let seg = self.text(node).to_string();
                if seg == "self" {
                    out.push(PendingImportLeaf {
                        prefix: prefix.clone(),
                        name: String::new(),
                        alias: None,
                        is_glob: false,
                        is_self: true,
                        line,
                        reexport,
                    });
                } else {
                    out.push(PendingImportLeaf {
                        prefix: prefix.clone(),
                        name: seg,
                        alias: None,
                        is_glob: false,
                        is_self: false,
                        line,
                        reexport,
                    });
                }
            }
            "scoped_identifier" => {
                let mut segs = Vec::new();
                self.collect_path_segments(node, &mut segs);
                if let Some(last) = segs.pop() {
                    let mut full_prefix = prefix.clone();
                    full_prefix.extend(segs);
                    if last == "self" {
                        out.push(PendingImportLeaf {
                            prefix: full_prefix,
                            name: String::new(),
                            alias: None,
                            is_glob: false,
                            is_self: true,
                            line,
                            reexport,
                        });
                    } else {
                        out.push(PendingImportLeaf {
                            prefix: full_prefix,
                            name: last,
                            alias: None,
                            is_glob: false,
                            is_self: false,
                            line,
                            reexport,
                        });
                    }
                }
            }
            "use_as_clause" => {
                let Some(path) = node.child_by_field_name("path") else {
                    return;
                };
                let alias = node
                    .child_by_field_name("alias")
                    .map(|a| self.text(a).to_string());
                let mut inner = Vec::new();
                self.flatten_use_tree(path, prefix, line, reexport, &mut inner);
                for mut leaf in inner {
                    leaf.alias = alias.clone();
                    out.push(leaf);
                }
            }
            "use_wildcard" => {
                let mut full_prefix = prefix.clone();
                // Tree-sitter rust puts the prefix path as the first named child of `use_wildcard`
                let mut c = node.walk();
                for child in node.named_children(&mut c) {
                    self.collect_path_segments(child, &mut full_prefix);
                }
                out.push(PendingImportLeaf {
                    prefix: full_prefix,
                    name: "*".to_string(),
                    alias: None,
                    is_glob: true,
                    is_self: false,
                    line,
                    reexport,
                });
            }
            "scoped_use_list" => {
                let saved = prefix.len();
                if let Some(path) = node.child_by_field_name("path") {
                    self.collect_path_segments(path, prefix);
                }
                if let Some(list) = node.child_by_field_name("list") {
                    self.flatten_use_tree(list, prefix, line, reexport, out);
                }
                prefix.truncate(saved);
            }
            "use_list" => {
                let mut c = node.walk();
                for child in node.named_children(&mut c) {
                    self.flatten_use_tree(child, prefix, line, reexport, out);
                }
            }
            _ => {}
        }
    }

    fn collect_path_segments(&self, node: Node<'_>, out: &mut Vec<String>) {
        match node.kind() {
            "scoped_identifier" | "scoped_type_identifier" => {
                if let Some(path) = node.child_by_field_name("path") {
                    self.collect_path_segments(path, out);
                }
                if let Some(name) = node.child_by_field_name("name") {
                    out.push(self.text(name).to_string());
                }
            }
            "identifier" | "type_identifier" | "crate" | "self" | "super" | "metavariable" => {
                out.push(self.text(node).to_string());
            }
            "generic_type" => {
                if let Some(ty) = node.child_by_field_name("type") {
                    self.collect_path_segments(ty, out);
                }
            }
            _ => {}
        }
    }

    /// Finalize pending `use` leaves into grouped `ImportInfo` entries, using `scoped_receivers`
    /// to disambiguate module imports (`use crate::foo::bar; bar::run()`) from item imports (`use crate::foo::save; save()`).
    fn finalize_uses(&mut self) {
        let mut grouped: Vec<(String, u32, bool, Vec<ImportBinding>, Vec<String>)> = Vec::new();
        let mut group_idx: HashMap<(String, u32, bool), usize> = HashMap::new();

        let leaves = std::mem::take(&mut self.pending_uses);
        for leaf in leaves {
            if leaf.alias.as_deref() == Some("_") {
                continue;
            }
            let (specifier, binding, alias_names, is_ns) = if leaf.is_glob {
                if leaf.prefix.is_empty() {
                    continue;
                }
                let spec = leaf.prefix.join("::");
                (
                    spec,
                    ImportBinding {
                        original: "*".to_string(),
                        local: "*".to_string(),
                        type_only: None,
                    },
                    Vec::new(),
                    true,
                )
            } else if leaf.is_self {
                let Some(last) = leaf.prefix.last() else {
                    continue;
                };
                let local = leaf.alias.clone().unwrap_or_else(|| last.clone());
                let spec = leaf.prefix.join("::");
                let mut als = vec![last.clone()];
                if local != *last {
                    als.push(local.clone());
                }
                (
                    spec,
                    ImportBinding {
                        original: "*".to_string(),
                        local,
                        type_only: None,
                    },
                    als,
                    true,
                )
            } else {
                let local = leaf.alias.clone().unwrap_or_else(|| leaf.name.clone());
                // If lowercase ident is used with `::` (e.g. `bar::save()`) or has no prefix, treat as module import!
                let is_mod_import = leaf.prefix.is_empty()
                    || (!is_pascal_ident(&leaf.name) && self.scoped_receivers.contains(&local));
                if is_mod_import {
                    let mut full = leaf.prefix.clone();
                    full.push(leaf.name.clone());
                    let spec = full.join("::");
                    let mut als = vec![leaf.name.clone()];
                    if local != leaf.name {
                        als.push(local.clone());
                    }
                    (
                        spec,
                        ImportBinding {
                            original: "*".to_string(),
                            local,
                            type_only: None,
                        },
                        als,
                        true,
                    )
                } else {
                    let spec = leaf.prefix.join("::");
                    let mut als = vec![leaf.name.clone()];
                    if local != leaf.name {
                        als.push(local.clone());
                    }
                    (
                        spec,
                        ImportBinding {
                            original: leaf.name.clone(),
                            local,
                            type_only: None,
                        },
                        als,
                        false,
                    )
                }
            };

            if specifier.is_empty() {
                continue;
            }
            if !leaf.reexport && binding.local != "*" {
                self.imported_names.insert(
                    binding.local.clone(),
                    (specifier.clone(), binding.original.clone(), is_ns),
                );
            }
            let key = (specifier.clone(), leaf.line, leaf.reexport);
            if let Some(&idx) = group_idx.get(&key) {
                if !grouped[idx].3.iter().any(|b| b.local == binding.local && b.original == binding.original) {
                    grouped[idx].3.push(binding);
                }
                for a in alias_names {
                    if !grouped[idx].4.contains(&a) {
                        grouped[idx].4.push(a);
                    }
                }
            } else {
                let idx = grouped.len();
                group_idx.insert(key, idx);
                grouped.push((specifier, leaf.line, leaf.reexport, vec![binding], alias_names));
            }
        }

        for (specifier, line, reexport, bindings, aliases) in grouped {
            self.graph.imports.push(ImportInfo {
                type_only: None,
                bindings: if bindings.is_empty() {
                    None
                } else {
                    Some(bindings)
                },
                specifier,
                line,
                reexport: reexport.then_some(true),
                aliases: if aliases.is_empty() {
                    None
                } else {
                    Some(aliases)
                },
                target: None,
            });
        }
    }

    fn ensure_synthetic_import(
        &mut self,
        specifier: &str,
        original: &str,
        local: &str,
        line: u32,
    ) {
        let key = (specifier.to_string(), local.to_string());
        if !self.synthetic_imports.insert(key) {
            return;
        }
        self.graph.imports.push(ImportInfo {
            type_only: None,
            bindings: Some(vec![ImportBinding {
                original: original.to_string(),
                local: local.to_string(),
                type_only: None,
            }]),
            specifier: specifier.to_string(),
            line,
            reexport: None,
            aliases: None,
            target: None,
        });
    }

    fn current_owner(&self) -> String {
        self.owner_stack
            .last()
            .cloned()
            .unwrap_or_else(|| "<module>".to_string())
    }

    fn lookup_var(&self, name: &str) -> Option<&LocalBinding> {
        for scope in self.scopes.iter().rev() {
            if let Some(b) = scope.get(name) {
                return Some(b);
            }
        }
        None
    }

    fn mark_var_mutated(&mut self, name: &str) {
        for scope in self.scopes.iter_mut().rev() {
            if let Some(b) = scope.get_mut(name) {
                b.mutated = true;
                return;
            }
        }
    }

    fn bind_var(&mut self, name: String, binding: LocalBinding) {
        if let Some(scope) = self.scopes.last_mut() {
            scope.insert(name, binding);
        }
    }

    fn extract_pattern_ident(&self, pat: Node<'_>) -> Option<(String, bool)> {
        match pat.kind() {
            "identifier" => Some((self.text(pat).to_string(), false)),
            "mut_pattern" => {
                let mut c = pat.walk();
                for child in pat.named_children(&mut c) {
                    if let Some((n, _)) = self.extract_pattern_ident(child) {
                        return Some((n, true));
                    }
                }
                None
            }
            "ref_pattern" => {
                let mut c = pat.walk();
                for child in pat.named_children(&mut c) {
                    if let Some((n, m)) = self.extract_pattern_ident(child) {
                        return Some((n, m));
                    }
                }
                None
            }
            _ => None,
        }
    }

    fn unwrap_expr<'b>(&self, mut node: Node<'b>) -> Node<'b> {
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
                "type_cast_expression" => {
                    if let Some(inner) = node.child_by_field_name("value") {
                        node = inner;
                        continue;
                    }
                    break;
                }
                "call_expression" => {
                    if let Some(func) = node.child_by_field_name("function")
                        && func.kind() == "field_expression"
                        && let Some(field) = func.child_by_field_name("field")
                        && is_transparent_method(self.text(field))
                        && let Some(recv) = func.child_by_field_name("value")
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

    /// Infer the receiver type of an expression (for `let x = expr;` or `expr.method()`).
    fn infer_expr_type(&self, expr: Node<'_>) -> Option<VarType> {
        let node = self.unwrap_expr(expr);
        match node.kind() {
            "self" => self
                .impl_stack
                .last()
                .map(|t| VarType::Type(t.clone(), false)),
            "identifier" => {
                let name = self.text(node);
                let b = self.lookup_var(name)?;
                if b.mutated {
                    return None;
                }
                match &b.ty {
                    VarType::Unknown => None,
                    other => Some(other.clone()),
                }
            }
            "struct_expression" => {
                let name_node = node.child_by_field_name("name")?;
                let (ty, _) = self.extract_type_name(name_node)?;
                Some(VarType::Type(ty, false))
            }
            "call_expression" => {
                let mut fun = node.child_by_field_name("function")?;
                if fun.kind() == "generic_function" {
                    fun = fun.child_by_field_name("function")?;
                }
                match fun.kind() {
                    "identifier" => {
                        let fname = self.text(fun);
                        if self.lookup_var(fname).is_some() {
                            return None;
                        }
                        if let Some(ret) = self.fn_returns.get(fname) {
                            return Some(VarType::Type(ret.clone(), true));
                        }
                        if self.imported_names.contains_key(fname) {
                            return Some(VarType::Factory(fname.to_string()));
                        }
                        None
                    }
                    "scoped_identifier" => {
                        let mut segs = Vec::new();
                        self.collect_path_segments(fun, &mut segs);
                        if segs.len() == 2 {
                            let (head, method) = (&segs[0], &segs[1]);
                            let resolved_head = if head == "Self" {
                                self.impl_stack.last()?.as_str()
                            } else {
                                head.as_str()
                            };
                            if let Some(ret) = self
                                .static_returns
                                .get(&(resolved_head.to_string(), method.clone()))
                            {
                                return Some(VarType::Type(ret.clone(), true));
                            }
                            if matches!(method.as_str(), "new" | "default" | "open" | "build" | "from" | "with_capacity")
                                && is_pascal_ident(resolved_head)
                            {
                                if self.type_index.contains_key(resolved_head) {
                                    return Some(VarType::Type(resolved_head.to_string(), false));
                                }
                                if self.imported_names.contains_key(resolved_head) {
                                    return Some(VarType::Factory(format!(
                                        "{resolved_head}.{method}"
                                    )));
                                }
                            }
                            if self.imported_names.contains_key(resolved_head)
                                && is_pascal_ident(resolved_head)
                            {
                                return Some(VarType::Factory(format!("{resolved_head}.{method}")));
                            }
                        }
                        None
                    }
                    _ => None,
                }
            }
            _ => None,
        }
    }

    /// Extract property access chain like `self.db.repo` -> `(root_class, ["db", "repo"], annotated)`.
    fn extract_property_chain(&self, expr: Node<'_>) -> Option<(String, Vec<String>, bool)> {
        let mut chain = Vec::new();
        let mut cur = self.unwrap_expr(expr);
        while cur.kind() == "field_expression" && chain.len() < 8 {
            let field = cur.child_by_field_name("field")?;
            chain.push(self.text(field).to_string());
            cur = self.unwrap_expr(cur.child_by_field_name("value")?);
        }
        if chain.is_empty() {
            return None;
        }
        chain.reverse();
        match cur.kind() {
            "self" => {
                let cls = self.impl_stack.last()?.clone();
                Some((cls, chain, false))
            }
            "identifier" => {
                let name = self.text(cur);
                let b = self.lookup_var(name)?;
                if b.mutated {
                    return None;
                }
                if let VarType::Type(ref cls, ann) = b.ty {
                    Some((cls.clone(), chain, ann))
                } else {
                    None
                }
            }
            _ => None,
        }
    }

    fn bind_fn_params(&mut self, fn_node: Node<'_>) {
        let Some(params) = fn_node.child_by_field_name("parameters") else {
            return;
        };
        let mut c = params.walk();
        for child in params.named_children(&mut c) {
            if child.kind() == "parameter"
                && let Some(pat) = child.child_by_field_name("pattern")
                && let Some((name, _)) = self.extract_pattern_ident(pat)
            {
                let ty = child
                    .child_by_field_name("type")
                    .and_then(|t| self.extract_type_name(t))
                    .map(|(n, ann)| VarType::Type(n, ann))
                    .unwrap_or(VarType::Unknown);
                self.bind_var(
                    name,
                    LocalBinding {
                        ty,
                        mutated: false,
                    },
                );
            }
        }
    }

    /// Pass 2: Walk bodies of all items to collect calls, references, constructions, and mutations.
    fn walk_bodies(&mut self, container: Node<'_>) {
        let mut cursor = container.walk();
        for child in container.named_children(&mut cursor) {
            if self.at_limit() {
                self.incomplete = true;
                return;
            }
            self.visits += 1;
            match child.kind() {
                "mod_item" => {
                    if let Some(body) = child.child_by_field_name("body") {
                        self.inline_mod_depth += 1;
                        self.walk_bodies(body);
                        self.inline_mod_depth -= 1;
                    }
                }
                "trait_item" => {
                    let Some(name_node) = child.child_by_field_name("name") else {
                        continue;
                    };
                    let trait_name = self.text(name_node).to_string();
                    self.impl_stack.push(trait_name.clone());
                    let gbounds = self.collect_generic_bounds(child);
                    self.type_param_bounds.push(gbounds);
                    if let Some(body) = child.child_by_field_name("body") {
                        let mut mc = body.walk();
                        for member in body.named_children(&mut mc) {
                            if member.kind() == "function_item"
                                && let Some(mname) = member.child_by_field_name("name")
                                && let Some(fbody) = member.child_by_field_name("body")
                            {
                                let owner = format!("{trait_name}.{}", self.text(mname));
                                let mbounds = self.collect_generic_bounds(member);
                                self.type_param_bounds.push(mbounds);
                                self.owner_stack.push(owner);
                                self.scopes.push(HashMap::new());
                                self.bind_fn_params(member);
                                self.walk_expr(fbody);
                                self.scopes.pop();
                                self.owner_stack.pop();
                                self.type_param_bounds.pop();
                            }
                        }
                    }
                    self.type_param_bounds.pop();
                    self.impl_stack.pop();
                }
                "impl_item" => {
                    let Some(ty_node) = child.child_by_field_name("type") else {
                        continue;
                    };
                    let Some((target_type, _)) = self.extract_type_name(ty_node) else {
                        continue;
                    };
                    self.impl_stack.push(target_type.clone());
                    let gbounds = self.collect_generic_bounds(child);
                    self.type_param_bounds.push(gbounds);
                    if let Some(body) = child.child_by_field_name("body") {
                        let mut mc = body.walk();
                        for member in body.named_children(&mut mc) {
                            if member.kind() == "function_item"
                                && let Some(mname) = member.child_by_field_name("name")
                                && let Some(fbody) = member.child_by_field_name("body")
                            {
                                let owner = format!("{target_type}.{}", self.text(mname));
                                let mbounds = self.collect_generic_bounds(member);
                                self.type_param_bounds.push(mbounds);
                                self.owner_stack.push(owner);
                                self.scopes.push(HashMap::new());
                                self.bind_fn_params(member);
                                self.walk_expr(fbody);
                                self.scopes.pop();
                                self.owner_stack.pop();
                                self.type_param_bounds.pop();
                            }
                        }
                    }
                    self.type_param_bounds.pop();
                    self.impl_stack.pop();
                }
                "function_item" => {
                    let Some(name_node) = child.child_by_field_name("name") else {
                        continue;
                    };
                    let owner = self.text(name_node).to_string();
                    let gbounds = self.collect_generic_bounds(child);
                    self.type_param_bounds.push(gbounds);
                    self.owner_stack.push(owner);
                    self.scopes.push(HashMap::new());
                    self.bind_fn_params(child);
                    if let Some(body) = child.child_by_field_name("body") {
                        self.walk_expr(body);
                    }
                    self.scopes.pop();
                    self.owner_stack.pop();
                    self.type_param_bounds.pop();
                }
                "const_item" | "static_item" => {
                    if let Some(val) = child.child_by_field_name("value") {
                        self.walk_expr(val);
                    }
                }
                _ => {}
            }
        }
    }

    fn walk_expr(&mut self, node: Node<'_>) {
        if self.at_limit() {
            self.incomplete = true;
            return;
        }
        self.visits += 1;

        match node.kind() {
            "block" => {
                self.scopes.push(HashMap::new());
                let mut c = node.walk();
                for child in node.named_children(&mut c) {
                    self.walk_expr(child);
                }
                self.scopes.pop();
                return;
            }
            "let_declaration" => {
                // Walk initializer BEFORE binding so `let x = f(x);` sees outer `x`.
                let val_node = node.child_by_field_name("value");
                if let Some(v) = val_node {
                    self.walk_expr(v);
                }
                if let Some(pat) = node.child_by_field_name("pattern")
                    && let Some((name, _)) = self.extract_pattern_ident(pat)
                {
                    let annotated_ty = node
                        .child_by_field_name("type")
                        .and_then(|t| self.extract_type_name(t))
                        .map(|(n, _)| VarType::Type(n, true));
                    let inferred = val_node.and_then(|v| self.infer_expr_type(v));
                    // Register provider when `let p: Box<dyn Port> = Box::new(Local {})` or `let p: &dyn Port = &local`
                    if let (Some(VarType::Type(tok, _)), Some(VarType::Type(imp, _))) =
                        (&annotated_ty, &inferred)
                        && tok != imp
                        && self.graph.providers.len() < 256
                    {
                        self.graph.providers.push((tok.clone(), imp.clone()));
                    }
                    let ty = annotated_ty.or(inferred).unwrap_or(VarType::Unknown);
                    self.bind_var(
                        name,
                        LocalBinding {
                            ty,
                            mutated: false,
                        },
                    );
                }
                return;
            }
            "assignment_expression" | "compound_assignment_expr" => {
                if let Some(left) = node.child_by_field_name("left")
                    && left.kind() == "identifier"
                {
                    let name = self.text(left).to_string();
                    self.mark_var_mutated(&name);
                }
                if let Some(right) = node.child_by_field_name("right") {
                    self.walk_expr(right);
                }
                return;
            }
            "closure_expression" => {
                self.scopes.push(HashMap::new());
                if let Some(params) = node.child_by_field_name("parameters") {
                    let mut pc = params.walk();
                    for p in params.named_children(&mut pc) {
                        if let Some((name, _)) = self.extract_pattern_ident(p) {
                            self.bind_var(
                                name,
                                LocalBinding {
                                    ty: VarType::Unknown,
                                    mutated: false,
                                },
                            );
                        } else if p.kind() == "parameter"
                            && let Some(pat) = p.child_by_field_name("pattern")
                            && let Some((name, _)) = self.extract_pattern_ident(pat)
                        {
                            let ty = p
                                .child_by_field_name("type")
                                .and_then(|t| self.extract_type_name(t))
                                .map(|(n, ann)| VarType::Type(n, ann))
                                .unwrap_or(VarType::Unknown);
                            self.bind_var(
                                name,
                                LocalBinding {
                                    ty,
                                    mutated: false,
                                },
                            );
                        }
                    }
                }
                if let Some(body) = node.child_by_field_name("body") {
                    self.walk_expr(body);
                }
                self.scopes.pop();
                return;
            }
            "for_expression" => {
                if let Some(val) = node.child_by_field_name("value") {
                    self.walk_expr(val);
                }
                self.scopes.push(HashMap::new());
                if let Some(pat) = node.child_by_field_name("pattern")
                    && let Some((name, _)) = self.extract_pattern_ident(pat)
                {
                    self.bind_var(
                        name,
                        LocalBinding {
                            ty: VarType::Unknown,
                            mutated: false,
                        },
                    );
                }
                if let Some(body) = node.child_by_field_name("body") {
                    self.walk_expr(body);
                }
                self.scopes.pop();
                return;
            }
            "struct_expression" => {
                if let Some(name_node) = node.child_by_field_name("name") {
                    self.record_struct_construct(name_node);
                }
                if let Some(body) = node.child_by_field_name("body") {
                    let mut c = body.walk();
                    for child in body.named_children(&mut c) {
                        self.walk_expr(child);
                    }
                }
                return;
            }
            "call_expression" => {
                self.record_call(node);
                // Walk receiver / subexpressions and arguments (checking callback value refs).
                if let Some(fun) = node.child_by_field_name("function") {
                    let unwrapped_fun = if fun.kind() == "generic_function" {
                        fun.child_by_field_name("function").unwrap_or(fun)
                    } else {
                        fun
                    };
                    if unwrapped_fun.kind() == "field_expression"
                        && let Some(recv) = unwrapped_fun.child_by_field_name("value")
                    {
                        self.walk_expr(recv);
                    }
                }
                if let Some(args) = node.child_by_field_name("arguments") {
                    let mut c = args.walk();
                    for arg in args.named_children(&mut c) {
                        self.maybe_record_value_ref(arg);
                        self.walk_expr(arg);
                    }
                }
                return;
            }
            "macro_invocation" => {
                if let Some(mac) = node.child_by_field_name("macro") {
                    let mname = match mac.kind() {
                        "identifier" => self.text(mac).to_string(),
                        "scoped_identifier" => mac
                            .child_by_field_name("name")
                            .map(|n| self.text(n).to_string())
                            .unwrap_or_default(),
                        _ => String::new(),
                    };
                    if !mname.is_empty() && !is_builtin_noise_macro(&mname) {
                        let local = self.top_symbols.get(&mname).cloned();
                        let imported = self.imported_names.contains_key(&mname);
                        if local.is_some() || imported {
                            let (line, col) = self.line_col(mac.start_byte());
                            self.referenced_names.insert(mname.clone());
                            self.graph.calls.push(CallInfo {
                                event: None,
                                factory: None,
                                annotated: None,
                                static_access: None,
                                class_name: None,
                                property_path: None,
                                name: mname,
                                line,
                                col,
                                owner: self.current_owner(),
                                receiver: None,
                                local,
                                reference: None,
                                construct: None,
                            });
                        }
                    }
                }
                return;
            }
            "function_item" => {
                // Nested function inside a block: walk its body with a fresh scope.
                let prev_owner = self.current_owner();
                let fname = node
                    .child_by_field_name("name")
                    .map(|n| self.text(n).to_string())
                    .unwrap_or(prev_owner);
                self.owner_stack.push(fname);
                self.scopes.push(HashMap::new());
                self.bind_fn_params(node);
                if let Some(body) = node.child_by_field_name("body") {
                    self.walk_expr(body);
                }
                self.scopes.pop();
                self.owner_stack.pop();
                return;
            }
            _ => {}
        }

        let mut c = node.walk();
        for child in node.named_children(&mut c) {
            self.walk_expr(child);
        }
    }

    fn record_struct_construct(&mut self, name_node: Node<'_>) {
        let mut segs = Vec::new();
        self.collect_path_segments(name_node, &mut segs);
        let Some(last) = segs.pop() else {
            return;
        };
        let (line, col) = self.line_col(name_node.start_byte());
        if segs.is_empty() {
            let resolved = if last == "Self" {
                self.impl_stack.last().cloned().unwrap_or(last)
            } else {
                last
            };
            let local = self.top_symbols.get(&resolved).cloned();
            self.referenced_names.insert(resolved.clone());
            self.graph.calls.push(CallInfo {
                event: None,
                factory: None,
                annotated: None,
                static_access: None,
                class_name: None,
                property_path: None,
                name: resolved,
                line,
                col,
                owner: self.current_owner(),
                receiver: None,
                local,
                reference: None,
                construct: Some(true),
            });
        } else {
            let spec = segs.join("::");
            let recv = if segs.len() == 1 && self.imported_names.contains_key(&segs[0]) {
                segs[0].clone()
            } else {
                self.ensure_synthetic_import(&spec, "*", &spec, line);
                spec
            };
            self.graph.calls.push(CallInfo {
                event: None,
                factory: None,
                annotated: None,
                static_access: None,
                class_name: None,
                property_path: None,
                name: last,
                line,
                col,
                owner: self.current_owner(),
                receiver: Some(recv),
                local: None,
                reference: None,
                construct: Some(true),
            });
        }
    }

    fn maybe_record_value_ref(&mut self, arg: Node<'_>) {
        let inner = self.unwrap_expr(arg);
        match inner.kind() {
            "identifier" => {
                let name = self.text(inner);
                if self.lookup_var(name).is_some() {
                    return;
                }
                let local = self.top_symbols.get(name).cloned();
                let imported = self.imported_names.contains_key(name);
                if local.is_some() || imported {
                    let (line, col) = self.line_col(inner.start_byte());
                    self.referenced_names.insert(name.to_string());
                    self.graph.calls.push(CallInfo {
                        event: None,
                        factory: None,
                        annotated: None,
                        static_access: None,
                        class_name: None,
                        property_path: None,
                        name: name.to_string(),
                        line,
                        col,
                        owner: self.current_owner(),
                        receiver: None,
                        local,
                        reference: Some(true),
                        construct: None,
                    });
                }
            }
            "scoped_identifier" => {
                self.record_scoped_call_or_ref(inner, true);
            }
            _ => {}
        }
    }

    fn record_call(&mut self, call_node: Node<'_>) {
        let Some(mut fun) = call_node.child_by_field_name("function") else {
            return;
        };
        if fun.kind() == "generic_function" {
            fun = fun.child_by_field_name("function").unwrap_or(fun);
        }

        match fun.kind() {
            "identifier" => {
                let name = self.text(fun).to_string();
                let (line, col) = self.line_col(fun.start_byte());
                let shadowed = self.lookup_var(&name).is_some();
                let local = if shadowed {
                    None
                } else {
                    self.top_symbols.get(&name).cloned()
                };
                if !shadowed {
                    self.referenced_names.insert(name.clone());
                }
                self.graph.calls.push(CallInfo {
                    event: None,
                    factory: None,
                    annotated: None,
                    static_access: None,
                    class_name: None,
                    property_path: None,
                    name,
                    line,
                    col,
                    owner: self.current_owner(),
                    receiver: None,
                    local,
                    reference: None,
                    construct: None,
                });
            }
            "scoped_identifier" => {
                self.record_scoped_call_or_ref(fun, false);
            }
            "field_expression" => {
                let Some(field) = fun.child_by_field_name("field") else {
                    return;
                };
                let Some(recv_node) = fun.child_by_field_name("value") else {
                    return;
                };
                let method_name = self.text(field).to_string();
                let (line, col) = self.line_col(field.start_byte());
                let unwrapped_recv = self.unwrap_expr(recv_node);

                // Case 1: `self.method()`
                if unwrapped_recv.kind() == "self" {
                    let cls = self.impl_stack.last().cloned();
                    let local = cls
                        .as_ref()
                        .map(|c| format!("{c}.{method_name}"))
                        .filter(|k| self.seen_sym_names.contains(k));
                    self.graph.calls.push(CallInfo {
                        event: None,
                        factory: None,
                        annotated: None,
                        static_access: Some(false),
                        class_name: cls,
                        property_path: None,
                        name: method_name,
                        line,
                        col,
                        owner: self.current_owner(),
                        receiver: Some("self".to_string()),
                        local,
                        reference: None,
                        construct: None,
                    });
                    return;
                }

                // Case 2: Property chain `self.db.save()` or `self.a.b.save()` or `ctx.db.save()`
                if let Some((root_cls, prop_path, ann)) = self.extract_property_chain(recv_node) {
                    let recv_label = match unwrapped_recv.kind() {
                        "field_expression" => unwrapped_recv
                            .child_by_field_name("field")
                            .map(|f| self.text(f).to_string())
                            .unwrap_or_else(|| "?".to_string()),
                        _ => "?".to_string(),
                    };
                    self.graph.calls.push(CallInfo {
                        event: None,
                        factory: None,
                        annotated: ann.then_some(true),
                        static_access: Some(false),
                        class_name: Some(root_cls),
                        property_path: Some(prop_path),
                        name: method_name,
                        line,
                        col,
                        owner: self.current_owner(),
                        receiver: Some(recv_label),
                        local: None,
                        reference: None,
                        construct: None,
                    });
                    return;
                }

                // Case 3: Known receiver expression (`s.save()`, `make().save()`, `Store::new().save()`, `(Store {}).save()`)
                let recv_label = match unwrapped_recv.kind() {
                    "identifier" => self.text(unwrapped_recv).to_string(),
                    _ => "?".to_string(),
                };
                match self.infer_expr_type(recv_node) {
                    Some(VarType::Type(cls, annotated)) => {
                        let local = (!annotated)
                            .then(|| format!("{cls}.{method_name}"))
                            .filter(|k| self.seen_sym_names.contains(k));
                        self.graph.calls.push(CallInfo {
                            event: None,
                            factory: None,
                            annotated: annotated.then_some(true),
                            static_access: Some(false),
                            class_name: Some(cls),
                            property_path: None,
                            name: method_name,
                            line,
                            col,
                            owner: self.current_owner(),
                            receiver: Some(recv_label),
                            local,
                            reference: None,
                            construct: None,
                        });
                    }
                    Some(VarType::Factory(factory)) => {
                        self.graph.calls.push(CallInfo {
                            event: None,
                            factory: Some(factory),
                            annotated: Some(true),
                            static_access: Some(false),
                            class_name: None,
                            property_path: None,
                            name: method_name,
                            line,
                            col,
                            owner: self.current_owner(),
                            receiver: Some(recv_label),
                            local: None,
                            reference: None,
                            construct: None,
                        });
                    }
                    _ => {
                        self.graph.calls.push(CallInfo {
                            event: None,
                            factory: None,
                            annotated: None,
                            static_access: None,
                            class_name: None,
                            property_path: None,
                            name: method_name,
                            line,
                            col,
                            owner: self.current_owner(),
                            receiver: Some(recv_label),
                            local: None,
                            reference: None,
                            construct: None,
                        });
                    }
                }
            }
            _ => {}
        }
    }

    fn record_scoped_call_or_ref(&mut self, node: Node<'_>, is_ref: bool) {
        let Some(name_node) = node.child_by_field_name("name") else {
            return;
        };
        let fn_name = self.text(name_node).to_string();
        let (line, col) = self.line_col(name_node.start_byte());
        let Some(path_node) = node.child_by_field_name("path") else {
            return;
        };

        // Handle `<Concrete as Trait>::method(...)`
        if path_node.kind() == "bracketed_type" {
            let mut c = path_node.walk();
            let mut concrete = None;
            for ch in path_node.named_children(&mut c) {
                if let Some((ty, _)) = self.extract_type_name(ch) {
                    concrete = Some(ty);
                    break;
                }
            }
            if let Some(cls) = concrete {
                let local = Some(format!("{cls}.{fn_name}"))
                    .filter(|k| self.seen_sym_names.contains(k));
                self.graph.calls.push(CallInfo {
                    event: None,
                    factory: None,
                    annotated: Some(true),
                    static_access: Some(false),
                    class_name: Some(cls.clone()),
                    property_path: None,
                    name: fn_name,
                    line,
                    col,
                    owner: self.current_owner(),
                    receiver: Some(cls),
                    local,
                    reference: is_ref.then_some(true),
                    construct: None,
                });
            }
            return;
        }

        let mut segs = Vec::new();
        self.collect_path_segments(path_node, &mut segs);
        if segs.is_empty() {
            return;
        }

        // Single-segment path: `Self::foo()`, `Store::open()`, `api::save()`, `self::helper()`
        if segs.len() == 1 {
            let head = &segs[0];
            if head == "self" {
                let local = self.top_symbols.get(&fn_name).cloned();
                self.referenced_names.insert(fn_name.clone());
                self.graph.calls.push(CallInfo {
                    event: None,
                    factory: None,
                    annotated: None,
                    static_access: None,
                    class_name: None,
                    property_path: None,
                    name: fn_name,
                    line,
                    col,
                    owner: self.current_owner(),
                    receiver: None,
                    local,
                    reference: is_ref.then_some(true),
                    construct: None,
                });
                return;
            }
            if head == "Self" {
                let cls = self.impl_stack.last().cloned();
                let local = cls
                    .as_ref()
                    .map(|c| format!("{c}.{fn_name}"))
                    .filter(|k| self.seen_sym_names.contains(k));
                self.graph.calls.push(CallInfo {
                    event: None,
                    factory: None,
                    annotated: None,
                    static_access: Some(true),
                    class_name: cls.clone(),
                    property_path: None,
                    name: fn_name,
                    line,
                    col,
                    owner: self.current_owner(),
                    receiver: cls.or_else(|| Some("Self".to_string())),
                    local,
                    reference: is_ref.then_some(true),
                    construct: None,
                });
                return;
            }
            // Check if `head` is a local or imported type (associated function `Store::open()`)
            let is_local_type = self.type_index.contains_key(head);
            let resolved_type = self.resolve_alias(head);
            let is_imported_ns = self
                .imported_names
                .get(head)
                .is_some_and(|(_, _, ns)| *ns);

            if is_imported_ns {
                self.graph.calls.push(CallInfo {
                    event: None,
                    factory: None,
                    annotated: None,
                    static_access: None,
                    class_name: None,
                    property_path: None,
                    name: fn_name,
                    line,
                    col,
                    owner: self.current_owner(),
                    receiver: Some(head.clone()),
                    local: None,
                    reference: is_ref.then_some(true),
                    construct: None,
                });
                return;
            }
            if is_local_type || is_pascal_ident(&resolved_type) {
                let local = Some(format!("{resolved_type}.{fn_name}"))
                    .filter(|k| self.seen_sym_names.contains(k));
                self.graph.calls.push(CallInfo {
                    event: None,
                    factory: None,
                    annotated: None,
                    static_access: Some(true),
                    class_name: Some(resolved_type.clone()),
                    property_path: None,
                    name: fn_name,
                    line,
                    col,
                    owner: self.current_owner(),
                    receiver: Some(resolved_type),
                    local,
                    reference: is_ref.then_some(true),
                    construct: None,
                });
                return;
            }
            // `super::helper()` or `crate::helper()`
            if matches!(head.as_str(), "crate" | "super") {
                if head == "super" && self.inline_mod_depth > 0 {
                    let local = self.top_symbols.get(&fn_name).cloned();
                    self.referenced_names.insert(fn_name.clone());
                    self.graph.calls.push(CallInfo {
                        event: None,
                        factory: None,
                        annotated: None,
                        static_access: None,
                        class_name: None,
                        property_path: None,
                        name: fn_name,
                        line,
                        col,
                        owner: self.current_owner(),
                        receiver: None,
                        local,
                        reference: is_ref.then_some(true),
                        construct: None,
                    });
                    return;
                }
                self.ensure_synthetic_import(head, "*", head, line);
                self.graph.calls.push(CallInfo {
                    event: None,
                    factory: None,
                    annotated: None,
                    static_access: None,
                    class_name: None,
                    property_path: None,
                    name: fn_name,
                    line,
                    col,
                    owner: self.current_owner(),
                    receiver: Some(head.clone()),
                    local: None,
                    reference: is_ref.then_some(true),
                    construct: None,
                });
                return;
            }
        }

        // Multi-segment path: e.g. `crate::store::save()`, `crate::store::Store::open()`, `super::api::load()`, `carto_core::graph::analyze()`
        // Adjust leading `super` for inline mod depth.
        if segs.first().is_some_and(|s| s == "super") && self.inline_mod_depth > 0 {
            let supers = segs.iter().take_while(|s| s.as_str() == "super").count();
            if supers <= self.inline_mod_depth {
                // Inside inline mod referring to same-file sibling/parent item.
                let last_path = segs.last().cloned().unwrap_or_default();
                let local = if is_pascal_ident(&last_path) {
                    Some(format!("{last_path}.{fn_name}"))
                        .filter(|k| self.seen_sym_names.contains(k))
                } else {
                    self.top_symbols.get(&fn_name).cloned()
                };
                self.referenced_names.insert(fn_name.clone());
                self.graph.calls.push(CallInfo {
                    event: None,
                    factory: None,
                    annotated: None,
                    static_access: is_pascal_ident(&last_path).then_some(true),
                    class_name: is_pascal_ident(&last_path).then_some(last_path),
                    property_path: None,
                    name: fn_name,
                    line,
                    col,
                    owner: self.current_owner(),
                    receiver: None,
                    local,
                    reference: is_ref.then_some(true),
                    construct: None,
                });
                return;
            }
            segs.drain(0..self.inline_mod_depth);
        }

        // Skip std/core/alloc library paths so we don't emit noise synthetic imports.
        if matches!(
            segs.first().map(|s| s.as_str()),
            Some("std" | "core" | "alloc" | "proc_macro")
        ) {
            return;
        }

        // Check if last segment of path is a Type (`crate::store::Store::open`) vs a module (`crate::store::save`).
        let last_seg = segs.last().cloned().unwrap_or_default();
        if is_pascal_ident(&last_seg) && segs.len() >= 2 {
            let mod_spec = segs[..segs.len() - 1].join("::");
            let synth_local = segs.join("::");
            self.ensure_synthetic_import(&mod_spec, &last_seg, &synth_local, line);
            self.graph.calls.push(CallInfo {
                event: None,
                factory: None,
                annotated: None,
                static_access: Some(true),
                class_name: Some(synth_local.clone()),
                property_path: None,
                name: fn_name,
                line,
                col,
                owner: self.current_owner(),
                receiver: Some(synth_local),
                local: None,
                reference: is_ref.then_some(true),
                construct: None,
            });
        } else {
            let mod_spec = segs.join("::");
            self.ensure_synthetic_import(&mod_spec, "*", &mod_spec, line);
            self.graph.calls.push(CallInfo {
                event: None,
                factory: None,
                annotated: None,
                static_access: None,
                class_name: None,
                property_path: None,
                name: fn_name,
                line,
                col,
                owner: self.current_owner(),
                receiver: Some(mod_spec),
                local: None,
                reference: is_ref.then_some(true),
                construct: None,
            });
        }
    }

    fn finish(mut self) -> ParseResult {
        for sym in &mut self.graph.symbols {
            if self.referenced_names.contains(&sym.name) {
                sym.referenced = true;
            }
        }
        if !self.types.is_empty() {
            let classes: Vec<ClassInfo> = self
                .types
                .into_iter()
                .map(|t| ClassInfo {
                    contracts: t.contracts,
                    fields: t.fields.into_iter().map(|f| (f.name, f.ty)).collect(),
                    interface: t.is_trait.then_some(true),
                    exports: if t.exported {
                        vec![t.name.clone()]
                    } else {
                        Vec::new()
                    },
                    name: t.name,
                    parent: None,
                })
                .collect();
            self.graph.classes = Some(classes);
        }
        ParseResult {
            graph: self.graph,
            decls: self.decls,
            incomplete: self.incomplete,
        }
    }
}

pub fn parse_rust(file: &str, source: &str) -> ParseResult {
    let mut parser = Parser::new();
    if parser
        .set_language(&tree_sitter_rust::LANGUAGE.into())
        .is_err()
    {
        let lines: Vec<String> = source.split('\n').map(|s| s.to_string()).collect();
        return scan_lines(file, &lines, source);
    }
    let Some(tree) = parser.parse(source, None) else {
        let lines: Vec<String> = source.split('\n').map(|s| s.to_string()).collect();
        return scan_lines(file, &lines, source);
    };
    let root = tree.root_node();
    if root.has_error() {
        // Fallback for truncated head/tail windows or invalid syntax, matching `syntax.rs`.
        let lines: Vec<String> = source.split('\n').map(|s| s.to_string()).collect();
        let mut fallback = scan_lines(file, &lines, source);
        fallback.incomplete = true;
        return fallback;
    }

    let mut collector = RustCollector::new(file, source);
    collector.prescan_scoped_receivers(root);
    collector.collect_items(root);
    collector.finalize_uses();
    collector.walk_bodies(root);
    collector.finish()
}

pub fn extract_rust_imports(source: &str) -> Option<Vec<ImportInfo>> {
    let mut parser = Parser::new();
    parser
        .set_language(&tree_sitter_rust::LANGUAGE.into())
        .ok()?;
    let tree = parser.parse(source, None)?;
    let root = tree.root_node();
    if root.has_error() {
        return None;
    }
    let mut collector = RustCollector::new("_.rs", source);
    collector.prescan_scoped_receivers(root);
    collector.collect_items(root);
    collector.finalize_uses();
    Some(collector.graph.imports)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::graph::{AnalyzeOptions, analyze};
    use std::collections::HashSet;

    #[test]
    fn parses_rust_uses_mods_reexports_and_inline_test_super() {
        let src = r#"
pub mod store;
#[path = "custom_api.rs"]
mod api;
use crate::db::{
    self,
    Pool,
    Query as Q,
};
pub use crate::store::Store;

fn helper() {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn works() {
        helper();
    }
}
"#;
        let res = parse_rust("src/lib.rs", src);
        assert!(!res.incomplete);
        // `mod store;` and `#[path = "custom_api.rs"] mod api;`
        assert!(res
            .graph
            .imports
            .iter()
            .any(|i| i.specifier == "mod::store" && i.reexport.is_none()));
        assert!(res
            .graph
            .imports
            .iter()
            .any(|i| i.specifier == "path::custom_api.rs"));
        // Multiline `use crate::db::{self, Pool, Query as Q}`
        let db_imp = res
            .graph
            .imports
            .iter()
            .find(|i| i.specifier == "crate::db")
            .expect("db import");
        let bindings = db_imp.bindings.as_ref().unwrap();
        assert!(bindings.iter().any(|b| b.original == "*" && b.local == "db"));
        assert!(bindings.iter().any(|b| b.original == "Pool" && b.local == "Pool"));
        assert!(bindings.iter().any(|b| b.original == "Query" && b.local == "Q"));
        // `pub use crate::store::Store` -> reexport
        assert!(res.graph.imports.iter().any(|i| {
            i.specifier == "crate::store"
                && i.reexport == Some(true)
                && i.bindings
                    .as_ref()
                    .is_some_and(|bs| bs.iter().any(|b| b.original == "Store"))
        }));
        // `use super::*;` inside inline `mod tests` must NOT emit an external `super` import!
        assert!(!res.graph.imports.iter().any(|i| i.specifier == "super"));
        // `works` is marked as test!
        let works = res
            .graph
            .symbols
            .iter()
            .find(|s| s.name == "works")
            .unwrap();
        assert_eq!(works.test, Some(true));
        assert!(works.referenced);
    }

    #[test]
    fn resolves_rust_trait_polymorphism_and_receivers() {
        let port_src = r#"
pub trait Port {
    fn save(&self);
}
pub trait Writer: Port {}
"#;
        let impl_src = r#"
use crate::port::{Port, Writer};

fn leaf() {}

pub struct DiskStore {
    pub inner: Inner,
}
pub struct Inner;
impl Inner {
    pub fn flush(&self) {}
}

impl Writer for DiskStore {}
impl Port for DiskStore {
    fn save(&self) {
        self.inner.flush();
        leaf();
    }
}

pub fn run(p: &dyn Port) {
    p.save();
}

pub fn run_generic<T: Port>(p: &T) {
    p.save();
}
"#;
        let port_g = parse_rust("src/port.rs", port_src).graph;
        let mut impl_g = parse_rust("src/store.rs", impl_src).graph;
        for imp in &mut impl_g.imports {
            if imp.specifier == "crate::port" {
                imp.target = Some("src/port.rs".to_string());
            }
        }
        let files = vec![port_g, impl_g];
        let opts = AnalyzeOptions {
            to: None,
            to_file: None,
            ranges: None,
        };
        let hits = analyze(
            &files,
            "call-tree",
            |s| s == "run",
            2,
            &HashSet::new(),
            false,
            None,
            &HashSet::new(),
            false,
            &opts,
        );
        assert!(hits
            .iter()
            .any(|h| h.kind == "declared" && h.target.as_deref() == Some("src/port.rs:Port.save")));
        assert!(hits.iter().any(|h| {
            h.kind == "possible" && h.target.as_deref() == Some("src/store.rs:DiskStore.save")
        }));
        assert!(hits
            .iter()
            .any(|h| h.target.as_deref() == Some("src/store.rs:Inner.flush")));
        assert!(hits
            .iter()
            .any(|h| h.target.as_deref() == Some("src/store.rs:leaf")));

        // Generic bound `<T: Port>` also dispatches to Port.save and DiskStore.save!
        let gen_hits = analyze(
            &files,
            "callees",
            |s| s == "run_generic",
            1,
            &HashSet::new(),
            false,
            None,
            &HashSet::new(),
            false,
            &opts,
        );
        assert!(
            gen_hits
                .iter()
                .any(|h| h.target.as_deref() == Some("src/port.rs:Port.save")),
            "gen_hits={gen_hits:?}, calls={:?}",
            files[1].calls
        );
        assert!(gen_hits
            .iter()
            .any(|h| h.target.as_deref() == Some("src/store.rs:DiskStore.save")));
    }

    #[test]
    fn resolves_rust_factory_chained_calls_and_shadowing() {
        let api_src = r#"
pub struct Store;
impl Store {
    pub fn new() -> Self { Store }
    pub fn save(&self) {}
    pub fn open() {}
}
pub fn make() -> Store {
    Store::new()
}
"#;
        let main_src = r#"
use crate::api::{make, Store};

pub fn run() {
    let s = Store::new();
    s.save();
    Store::open();
    make().save();
    let x = make();
    x.save();
    {
        let s = 42;
        s.save();
    }
    let mut m = Store::new();
    m = unknown();
    m.save();
}
"#;
        let api_g = parse_rust("src/api.rs", api_src).graph;
        let mut main_g = parse_rust("src/main.rs", main_src).graph;
        for imp in &mut main_g.imports {
            if imp.specifier == "crate::api" {
                imp.target = Some("src/api.rs".to_string());
            }
        }
        let files = vec![api_g, main_g];
        let opts = AnalyzeOptions {
            to: None,
            to_file: None,
            ranges: None,
        };
        let hits = analyze(
            &files,
            "callees",
            |s| s == "run",
            1,
            &HashSet::new(),
            false,
            None,
            &HashSet::new(),
            false,
            &opts,
        );
        let save_hits: Vec<_> = hits
            .iter()
            .filter(|h| h.target.as_deref() == Some("src/api.rs:Store.save"))
            .collect();
        // s.save(), make().save(), x.save() — shadowed `s` and mutated `m` are ignored!
        assert_eq!(save_hits.len(), 3);
        assert!(hits
            .iter()
            .any(|h| h.target.as_deref() == Some("src/api.rs:Store.open")));
    }
}
