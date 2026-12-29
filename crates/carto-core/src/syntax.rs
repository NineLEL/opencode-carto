use crate::scan::{
    CallInfo, ClassInfo, DeclEntry, DeclInfo, GraphFile, ImportBinding, ImportInfo, ParseResult,
    SymbolInfo, compact_signature, parse_non_ts_file,
};
use crate::utf16::{LineIndex, slice_utf16};
use oxc_allocator::Allocator;
use oxc_ast::AstKind;
use oxc_ast::ast::{
    Argument, BindingPattern, ChainElement, Class, ClassElement, Declaration, ExportAllDeclaration,
    ExportDeclaration, ExportDefaultDeclaration, ExportDefaultDeclarationKind,
    ExportFromDeclaration, ExportNamedDeclaration, Expression, Function, ImportDeclaration,
    ImportDeclarationSpecifier, ImportExpression, MethodDefinition, ModuleExportName, PropertyKey,
    ReturnStatement, Statement, TSExportAssignment, TSNamespaceDeclarationBody, TSType, TSTypeName,
    VariableDeclaration, VariableDeclarationKind, VariableDeclarator,
};
use oxc_parser::Parser;
use oxc_semantic::{NodeId, SemanticBuilder, SymbolId};
use oxc_span::{GetSpan, SourceType, Span};
use std::collections::{HashMap, HashSet};

mod receivers;
mod contracts;
mod events;

fn is_callable_expr(expr: &Expression<'_>) -> bool {
    matches!(
        expr,
        Expression::ArrowFunctionExpression(_) | Expression::FunctionExpression(_)
    )
}

fn unwrap_callee<'b, 'a>(mut expr: &'b Expression<'a>) -> &'b Expression<'a> {
    loop {
        match expr {
            Expression::ParenthesizedExpression(p) => expr = &p.expression,
            Expression::TSNonNullExpression(p) => expr = &p.expression,
            Expression::TSAsExpression(p) => expr = &p.expression,
            Expression::TSTypeAssertion(p) => expr = &p.expression,
            Expression::TSSatisfiesExpression(p) => expr = &p.expression,
            _ => return expr,
        }
    }
}

fn export_name_str<'a>(name: &'a ModuleExportName<'a>) -> &'a str {
    match name {
        ModuleExportName::IdentifierName(id) => id.name.as_str(),
        ModuleExportName::IdentifierReference(id) => id.name.as_str(),
        ModuleExportName::StringLiteral(lit) => lit.value.as_str().unwrap_or(""),
    }
}

fn property_key_text<'a>(key: &'a PropertyKey<'a>, source: &'a str) -> String {
    match key {
        PropertyKey::StaticIdentifier(id) => id.name.as_str().to_string(),
        PropertyKey::PrivateIdentifier(id) => format!("#{}", id.name),
        _ => {
            let span = key.span();
            source
                .get(span.start as usize..span.end as usize)
                .unwrap_or("")
                .to_string()
        }
    }
}

fn require_bindings(pattern: &BindingPattern<'_>, source: &str) -> Vec<ImportBinding> {
    match pattern {
        BindingPattern::BindingIdentifier(id) => vec![ImportBinding {
            original: "*".to_string(),
            local: id.name.as_str().to_string(),
            type_only: None,
        }],
        BindingPattern::ObjectPattern(obj) => obj
            .properties
            .iter()
            .filter_map(|prop| {
                let orig = property_key_text(&prop.key, source);
                let local = match &prop.value {
                    BindingPattern::BindingIdentifier(id) => id.name.as_str().to_string(),
                    BindingPattern::AssignmentPattern(ap) => match &ap.left {
                        BindingPattern::BindingIdentifier(id) => id.name.as_str().to_string(),
                        _ => return None,
                    },
                    _ => return None,
                };
                Some(ImportBinding {
                    original: orig,
                    local,
                    type_only: None,
                })
            })
            .collect(),
        _ => Vec::new(),
    }
}

fn collect_binding_spans(pattern: &BindingPattern<'_>, out: &mut HashSet<u32>) {
    match pattern {
        BindingPattern::BindingIdentifier(id) => {
            out.insert(id.span.start);
        }
        BindingPattern::ObjectPattern(obj) => {
            for prop in &obj.properties {
                collect_binding_spans(&prop.value, out);
            }
            if let Some(rest) = &obj.rest {
                collect_binding_spans(&rest.argument, out);
            }
        }
        BindingPattern::ArrayPattern(arr) => {
            for elem in &arr.elements {
                if let Some(bp) = elem.as_binding_pattern() {
                    collect_binding_spans(bp, out);
                }
            }
            if let Some(rest) = &arr.rest {
                collect_binding_spans(&rest.argument, out);
            }
        }
        BindingPattern::AssignmentPattern(ap) => {
            collect_binding_spans(&ap.left, out);
        }
    }
}

#[derive(Clone)]
enum PropRoot {
    This,
    Ident(oxc_syntax::reference::ReferenceId),
}

#[derive(Clone)]
enum MemberObj {
    This,
    Super,
    NewIdent(oxc_syntax::reference::ReferenceId),
    Factory(oxc_syntax::reference::ReferenceId),
    StaticFactory(oxc_syntax::reference::ReferenceId, String),
    Field(String),
    PropChain(PropRoot, Vec<String>),
    Ident(oxc_syntax::reference::ReferenceId),
    Other,
}

struct PendingCall {
    name: String,
    token_start: u32,
    ref_id: Option<oxc_syntax::reference::ReferenceId>,
    owner: String,
    receiver: Option<String>,
    reference: bool,
    construct: bool,
    member_obj: Option<MemberObj>,
    enclosing_class: Option<(String, bool)>, // (class_name, is_static_method)
}

struct SyntaxCollector<'a> {
    source: &'a str,
    line_index: &'a LineIndex<'a>,
    decls: Vec<DeclEntry>,
    top_level_decls: Vec<usize>,
    graph: GraphFile,
    /// Maps declaration start byte offset -> symbol index in `graph.symbols`
    /// and also tracks `SymbolId` when resolved via `oxc_semantic`.
    def_spans: HashMap<u32, usize>,
    /// Start byte offsets of VariableDeclarators / BindingIdentifiers initialized by require() or import().
    require_decl_spans: HashSet<u32>,
    names: HashSet<String>,
    aliases: HashMap<String, Vec<String>>,
    pending: Vec<PendingCall>,
    limited: bool,
    /// Stack of enclosing class declarations: `(name, parent)`
    class_stack: Vec<(String, Option<String>)>,
    /// Stack of enclosing non-arrow method static flags: `(class_name, is_static)`
    method_stack: Vec<(String, bool)>,
}

impl<'a> SyntaxCollector<'a> {
    fn at_limit(&self) -> bool {
        self.pending.len() + self.decls.len() + self.graph.imports.len() >= 16384
    }

    fn span_sig(&self, span: Span) -> String {
        let start = (span.start as usize).min(self.source.len());
        let end = (span.end as usize).min(self.source.len());
        let slice = slice_utf16(&self.source[start..end], 512);
        compact_signature(slice, None, None)
    }

    #[allow(clippy::too_many_arguments)]
    fn declare(
        &mut self,
        name: String,
        kind: &str,
        is_fn: bool,
        node_span: Span,
        stmt_span: Span,
        exported: bool,
        is_default: bool,
        is_top_level: bool,
        static_member: Option<bool>,
        owner: &str,
        def_key_span_start: u32,
    ) -> String {
        let (line, _) = self.line_index.line_col_utf16(node_span.start as usize);
        let signature = self.span_sig(stmt_span);
        let decl_idx = self.decls.len();
        self.decls.push(DeclEntry {
            line,
            decl: DeclInfo {
                kind: kind.to_string(),
                name: name.clone(),
                exported,
                signature: Some(signature),
            },
        });
        if is_top_level {
            self.top_level_decls.push(decl_idx);
        }
        if !is_fn {
            return owner.to_string();
        }

        let prefix = if static_member.is_some()
            && let Some((cls_name, _)) = self.class_stack.last()
        {
            cls_name.clone()
        } else if owner == "<module>" {
            String::new()
        } else {
            owner.to_string()
        };
        let mut new_owner = if prefix.is_empty() {
            name
        } else {
            format!("{prefix}.{name}")
        };
        if self.names.contains(&new_owner) {
            new_owner.push('@');
            new_owner.push_str(&stmt_span.start.to_string());
        }
        self.names.insert(new_owner.clone());
        let (end_line, _) = self.line_index.line_col_utf16(node_span.end as usize);
        let sym_idx = self.graph.symbols.len();
        self.graph.symbols.push(SymbolInfo {
            return_type: None,
            static_member,
            name: new_owner.clone(),
            kind: Some(kind.to_string()),
            line: line + 1,
            end: Some(end_line + 1),
            exported,
            default: is_default,
            named_export: Some(exported && !is_default),
            referenced: false,
            aliases: None,
            test: None,
        });
        self.def_spans.insert(def_key_span_start, sym_idx);
        new_owner
    }

    fn record_import_decl(&mut self, node: &ImportDeclaration<'a>) {
        let mut bindings: Vec<ImportBinding> = Vec::new();
        if let Some(specs) = &node.specifiers {
            for spec in specs {
                match spec {
                    ImportDeclarationSpecifier::ImportDefaultSpecifier(d) => {
                        bindings.push(ImportBinding {
                            original: "default".to_string(),
                            local: d.local.name.as_str().to_string(),
                            type_only: None,
                        });
                    }
                    ImportDeclarationSpecifier::ImportSpecifier(s) => {
                        bindings.push(ImportBinding {
                            original: export_name_str(&s.imported).to_string(),
                            local: s.local.name.as_str().to_string(),
                            type_only: Some(s.import_kind.is_type()),
                        });
                    }
                    ImportDeclarationSpecifier::ImportNamespaceSpecifier(ns) => {
                        bindings.push(ImportBinding {
                            original: "*".to_string(),
                            local: ns.local.name.as_str().to_string(),
                            type_only: None,
                        });
                    }
                }
            }
        }
        let type_only = node.import_kind.is_type()
            || (!bindings.is_empty() && bindings.iter().all(|b| b.type_only == Some(true)));
        let aliases: Vec<String> = bindings
            .iter()
            .flat_map(|b| [b.original.clone(), b.local.clone()])
            .collect();
        let (line, _) = self.line_index.line_col_utf16(node.span.start as usize);
        self.graph.imports.push(ImportInfo {
            specifier: node.source.value.as_str().unwrap_or("").to_string(),
            line: line + 1,
            reexport: Some(false),
            bindings: Some(bindings),
            type_only: Some(type_only),
            aliases: Some(aliases),
            target: None,
        });
    }

    fn record_export_decl(
        &mut self,
        node: &ExportDeclaration<'a>,
        owner: &str,
        is_top_level: bool,
    ) {
        self.visit_declaration(&node.declaration, owner, true, false, node.span, is_top_level);
    }

    fn record_export_named(&mut self, node: &ExportNamedDeclaration<'a>) {
        if node.export_kind.is_type() {
            return;
        }
        for spec in &node.specifiers {
            if !spec.export_kind.is_type() {
                self.aliases
                    .entry(export_name_str(&spec.local).to_string())
                    .or_default()
                    .push(export_name_str(&spec.exported).to_string());
            }
        }
    }

    fn record_export_from(&mut self, node: &ExportFromDeclaration<'a>) {
        let mut bindings: Vec<ImportBinding> = Vec::new();
        for spec in &node.specifiers {
            bindings.push(ImportBinding {
                original: export_name_str(&spec.local).to_string(),
                local: export_name_str(&spec.exported).to_string(),
                type_only: Some(spec.export_kind.is_type()),
            });
        }
        let type_only = node.export_kind.is_type()
            || (!bindings.is_empty() && bindings.iter().all(|b| b.type_only == Some(true)));
        let aliases: Vec<String> = bindings
            .iter()
            .flat_map(|b| [b.original.clone(), b.local.clone()])
            .collect();
        let (line, _) = self.line_index.line_col_utf16(node.span.start as usize);
        self.graph.imports.push(ImportInfo {
            specifier: node.source.value.as_str().unwrap_or("").to_string(),
            line: line + 1,
            reexport: Some(true),
            bindings: Some(bindings),
            type_only: Some(type_only),
            aliases: Some(aliases),
            target: None,
        });
    }

    fn record_export_all(&mut self, node: &ExportAllDeclaration<'a>) {
        let local = node
            .exported
            .as_ref()
            .map(|e| export_name_str(e).to_string())
            .unwrap_or_else(|| "*".to_string());
        let bindings = vec![ImportBinding {
            original: "*".to_string(),
            local: local.clone(),
            type_only: None,
        }];
        let aliases = vec!["*".to_string(), local];
        let (line, _) = self.line_index.line_col_utf16(node.span.start as usize);
        self.graph.imports.push(ImportInfo {
            specifier: node.source.value.as_str().unwrap_or("").to_string(),
            line: line + 1,
            reexport: Some(true),
            bindings: Some(bindings),
            type_only: Some(node.export_kind.is_type()),
            aliases: Some(aliases),
            target: None,
        });
    }

    fn record_export_default(
        &mut self,
        node: &ExportDefaultDeclaration<'a>,
        owner: &str,
        is_top_level: bool,
    ) {
        match &node.declaration {
            ExportDefaultDeclarationKind::FunctionDeclaration(f) => {
                self.visit_function_decl(f, owner, true, true, node.span, is_top_level);
            }
            ExportDefaultDeclarationKind::ClassDeclaration(c) => {
                self.visit_class_decl(c, owner, true, true, node.span, is_top_level);
            }
            ExportDefaultDeclarationKind::TSInterfaceDeclaration(i) => {
                if is_top_level { self.interface(i, true, true); }
                self.declare(
                    i.id.name.as_str().to_string(),
                    "interface",
                    false,
                    i.span,
                    node.span,
                    true,
                    true,
                    is_top_level,
                    None,
                    owner,
                    i.span.start,
                );
            }
            other => {
                if let Some(expr) = other.as_expression() {
                    if let Expression::Identifier(id) = expr {
                        self.aliases
                            .entry(id.name.as_str().to_string())
                            .or_default()
                            .push("default".to_string());
                    }
                    self.visit_expr(expr, owner, None);
                }
            }
        }
    }

    fn record_ts_export_assignment(&mut self, node: &TSExportAssignment<'a>, owner: &str) {
        if let Expression::Identifier(id) = &node.expression {
            self.aliases
                .entry(id.name.as_str().to_string())
                .or_default()
                .push("default".to_string());
        }
        self.visit_expr(&node.expression, owner, None);
    }

    fn visit_statement(&mut self, stmt: &Statement<'a>, owner: &str, is_top_level: bool) {
        if self.at_limit() {
            self.limited = true;
            return;
        }
        match stmt {
            Statement::ImportDeclaration(d) => self.record_import_decl(d),
            Statement::ExportDeclaration(d) => self.record_export_decl(d, owner, is_top_level),
            Statement::ExportNamedDeclaration(d) => self.record_export_named(d),
            Statement::ExportFromDeclaration(d) => self.record_export_from(d),
            Statement::ExportAllDeclaration(d) => self.record_export_all(d),
            Statement::ExportDefaultDeclaration(d) => {
                self.record_export_default(d, owner, is_top_level)
            }
            Statement::TSExportAssignment(d) => self.record_ts_export_assignment(d, owner),
            Statement::FunctionDeclaration(f) => {
                self.visit_function_decl(f, owner, false, false, f.span, is_top_level)
            }
            Statement::ClassDeclaration(c) => {
                self.visit_class_decl(c, owner, false, false, c.span, is_top_level)
            }
            Statement::VariableDeclaration(v) => {
                self.visit_var_decl(v, owner, false, false, v.span, is_top_level)
            }
            Statement::TSInterfaceDeclaration(i) => {
                if is_top_level { self.interface(i, false, false); }
                self.declare(
                    i.id.name.as_str().to_string(),
                    "interface",
                    false,
                    i.span,
                    i.span,
                    false,
                    false,
                    is_top_level,
                    None,
                    owner,
                    i.span.start,
                );
            }
            Statement::TSTypeAliasDeclaration(t) => {
                self.declare(
                    t.id.name.as_str().to_string(),
                    "type",
                    false,
                    t.span,
                    t.span,
                    false,
                    false,
                    is_top_level,
                    None,
                    owner,
                    t.span.start,
                );
            }
            Statement::TSEnumDeclaration(e) => {
                self.declare(
                    e.id.name.as_str().to_string(),
                    "enum",
                    false,
                    e.span,
                    e.span,
                    false,
                    false,
                    is_top_level,
                    None,
                    owner,
                    e.span.start,
                );
                for m in &e.body.members {
                    if let Some(init) = &m.initializer {
                        self.visit_expr(init, owner, None);
                    }
                }
            }
            Statement::TSNamespaceDeclaration(m) => {
                self.declare(
                    m.id.name.as_str().to_string(),
                    "namespace",
                    false,
                    m.span,
                    m.span,
                    false,
                    false,
                    is_top_level,
                    None,
                    owner,
                    m.span.start,
                );
                self.visit_ts_namespace_body(&m.body, owner);
            }
            Statement::TSExternalModuleDeclaration(m) => {
                self.declare(
                    m.id.value.as_str().unwrap_or("").to_string(),
                    "namespace",
                    false,
                    m.span,
                    m.span,
                    false,
                    false,
                    is_top_level,
                    None,
                    owner,
                    m.span.start,
                );
                if let Some(body) = &m.body {
                    for s in &body.body {
                        self.visit_statement(s, owner, true);
                    }
                }
            }
            Statement::ExpressionStatement(e) => self.visit_expr(&e.expression, owner, None),
            Statement::BlockStatement(b) => {
                for s in &b.body {
                    self.visit_statement(s, owner, false);
                }
            }
            Statement::ReturnStatement(r) => self.visit_return(r, owner),
            Statement::IfStatement(i) => {
                self.visit_expr(&i.test, owner, None);
                self.visit_statement(&i.consequent, owner, false);
                if let Some(alt) = &i.alternate {
                    self.visit_statement(alt, owner, false);
                }
            }
            Statement::SwitchStatement(sw) => {
                self.visit_expr(&sw.discriminant, owner, None);
                for case in &sw.cases {
                    if let Some(t) = &case.test {
                        self.visit_expr(t, owner, None);
                    }
                    for s in &case.consequent {
                        self.visit_statement(s, owner, false);
                    }
                }
            }
            Statement::ForStatement(f) => {
                if let Some(init) = &f.init {
                    match init {
                        oxc_ast::ast::ForStatementInit::VariableDeclaration(v) => {
                            self.visit_var_decl(v, owner, false, false, v.span, false);
                        }
                        other => {
                            if let Some(expr) = other.as_expression() {
                                self.visit_expr(expr, owner, None);
                            }
                        }
                    }
                }
                if let Some(test) = &f.test {
                    self.visit_expr(test, owner, None);
                }
                if let Some(update) = &f.update {
                    self.visit_expr(update, owner, None);
                }
                self.visit_statement(&f.body, owner, false);
            }
            Statement::ForInStatement(f) => {
                if let oxc_ast::ast::ForStatementLeft::VariableDeclaration(v) = &f.left {
                    self.visit_var_decl(v, owner, false, false, v.span, false);
                }
                self.visit_expr(&f.right, owner, None);
                self.visit_statement(&f.body, owner, false);
            }
            Statement::ForOfStatement(f) => {
                if let oxc_ast::ast::ForStatementLeft::VariableDeclaration(v) = &f.left {
                    self.visit_var_decl(v, owner, false, false, v.span, false);
                }
                self.visit_expr(&f.right, owner, None);
                self.visit_statement(&f.body, owner, false);
            }
            Statement::WhileStatement(w) => {
                self.visit_expr(&w.test, owner, None);
                self.visit_statement(&w.body, owner, false);
            }
            Statement::DoWhileStatement(d) => {
                self.visit_statement(&d.body, owner, false);
                self.visit_expr(&d.test, owner, None);
            }
            Statement::TryStatement(t) => {
                for s in &t.block.body {
                    self.visit_statement(s, owner, false);
                }
                if let Some(h) = &t.handler {
                    for s in &h.body.body {
                        self.visit_statement(s, owner, false);
                    }
                }
                if let Some(f) = &t.finalizer {
                    for s in &f.body {
                        self.visit_statement(s, owner, false);
                    }
                }
            }
            Statement::ThrowStatement(t) => self.visit_expr(&t.argument, owner, None),
            Statement::LabeledStatement(l) => self.visit_statement(&l.body, owner, false),
            Statement::WithStatement(w) => {
                self.visit_expr(&w.object, owner, None);
                self.visit_statement(&w.body, owner, false);
            }
            _ => {}
        }
    }

    fn visit_ts_namespace_body(
        &mut self,
        body: &TSNamespaceDeclarationBody<'a>,
        owner: &str,
    ) {
        match body {
            TSNamespaceDeclarationBody::TSModuleBlock(block) => {
                for s in &block.body {
                    self.visit_statement(s, owner, false);
                }
            }
            TSNamespaceDeclarationBody::TSNamespaceDeclaration(inner) => {
                self.visit_ts_namespace_body(&inner.body, owner);
            }
        }
    }

    fn visit_declaration(
        &mut self,
        decl: &Declaration<'a>,
        owner: &str,
        exported: bool,
        is_default: bool,
        stmt_span: Span,
        is_top_level: bool,
    ) {
        match decl {
            Declaration::FunctionDeclaration(f) => {
                self.visit_function_decl(f, owner, exported, is_default, stmt_span, is_top_level)
            }
            Declaration::ClassDeclaration(c) => {
                self.visit_class_decl(c, owner, exported, is_default, stmt_span, is_top_level)
            }
            Declaration::VariableDeclaration(v) => {
                self.visit_var_decl(v, owner, exported, is_default, stmt_span, is_top_level)
            }
            Declaration::TSInterfaceDeclaration(i) => {
                if is_top_level { self.interface(i, exported, is_default); }
                self.declare(
                    i.id.name.as_str().to_string(),
                    "interface",
                    false,
                    i.span,
                    stmt_span,
                    exported,
                    is_default,
                    is_top_level,
                    None,
                    owner,
                    i.span.start,
                );
            }
            Declaration::TSTypeAliasDeclaration(t) => {
                self.declare(
                    t.id.name.as_str().to_string(),
                    "type",
                    false,
                    t.span,
                    stmt_span,
                    exported,
                    is_default,
                    is_top_level,
                    None,
                    owner,
                    t.span.start,
                );
            }
            Declaration::TSEnumDeclaration(e) => {
                self.declare(
                    e.id.name.as_str().to_string(),
                    "enum",
                    false,
                    e.span,
                    stmt_span,
                    exported,
                    is_default,
                    is_top_level,
                    None,
                    owner,
                    e.span.start,
                );
            }
            Declaration::TSNamespaceDeclaration(m) => {
                self.declare(
                    m.id.name.as_str().to_string(),
                    "namespace",
                    false,
                    m.span,
                    stmt_span,
                    exported,
                    is_default,
                    is_top_level,
                    None,
                    owner,
                    m.span.start,
                );
                self.visit_ts_namespace_body(&m.body, owner);
            }
            Declaration::TSExternalModuleDeclaration(m) => {
                self.declare(
                    m.id.value.as_str().unwrap_or("").to_string(),
                    "namespace",
                    false,
                    m.span,
                    stmt_span,
                    exported,
                    is_default,
                    is_top_level,
                    None,
                    owner,
                    m.span.start,
                );
                if let Some(body) = &m.body {
                    for s in &body.body {
                        self.visit_statement(s, owner, true);
                    }
                }
            }
            _ => {}
        }
    }

    fn visit_function_decl(
        &mut self,
        f: &Function<'a>,
        owner: &str,
        exported: bool,
        is_default: bool,
        stmt_span: Span,
        is_top_level: bool,
    ) {
        let next_owner = if f.body.is_some() {
            let name = f
                .id
                .as_ref()
                .map(|id| id.name.as_str().to_string())
                .unwrap_or_else(|| {
                    if is_default && is_top_level {
                        let stem = self.graph.file.rsplit('/').next().and_then(|s| s.rsplit_once('.')).map(|x| x.0);
                        if let Some(name) = stem.filter(|s| !s.is_empty() && *s != "index" && s.chars().all(|c| c.is_alphanumeric() || c == '_')) {
                            if !self.names.contains(name) { return name.to_owned(); }
                        }
                    }
                    "default".to_string()
                });
            self.declare(
                name,
                "function",
                true,
                f.span,
                stmt_span,
                exported,
                is_default,
                is_top_level,
                None,
                owner,
                f.span.start,
            )
        } else {
            owner.to_string()
        };
        self.visit_function_parts(f, &next_owner);
    }

    fn visit_function_parts(&mut self, f: &Function<'a>, owner: &str) {
        for param in &f.params.items {
            self.visit_binding_pattern_defaults(&param.pattern, owner);
        }
        if let Some(body) = &f.body {
            for s in &body.statements {
                self.visit_statement(s, owner, false);
            }
        }
    }

    fn visit_binding_pattern_defaults(&mut self, pattern: &BindingPattern<'a>, owner: &str) {
        match pattern {
            BindingPattern::AssignmentPattern(ap) => {
                self.visit_expr(&ap.right, owner, None);
                self.visit_binding_pattern_defaults(&ap.left, owner);
            }
            BindingPattern::ObjectPattern(obj) => {
                for p in &obj.properties {
                    self.visit_binding_pattern_defaults(&p.value, owner);
                }
            }
            BindingPattern::ArrayPattern(arr) => {
                for elem in &arr.elements {
                    if let Some(bp) = elem.as_binding_pattern() {
                        self.visit_binding_pattern_defaults(bp, owner);
                    }
                }
            }
            _ => {}
        }
    }

    fn visit_class_decl(
        &mut self,
        c: &Class<'a>,
        owner: &str,
        exported: bool,
        is_default: bool,
        stmt_span: Span,
        is_top_level: bool,
    ) {
        let cls_name = c.id.as_ref().map(|id| id.name.as_str().to_string());
        let parent_name = c.heritage.as_ref().and_then(|h| match &h.expression {
            Expression::Identifier(id) => Some(id.name.as_str().to_string()),
            _ => None,
        });
        if let Some(ref name) = cls_name {
            self.declare(
                name.clone(),
                "class",
                false,
                c.span,
                stmt_span,
                exported,
                is_default,
                is_top_level,
                None,
                owner,
                c.span.start,
            );
            if is_top_level {
                let exports = if exported {
                    vec![if is_default {
                        "default".to_string()
                    } else {
                        name.clone()
                    }]
                } else {
                    Vec::new()
                };
                let mut fields = Vec::new();
                for elem in &c.body.body {
                    if fields.len() >= 64 {
                        break;
                    }
                    match elem {
                        ClassElement::PropertyDefinition(p)
                            if !p.r#static =>
                        {
                            if let PropertyKey::StaticIdentifier(id) = &p.key
                                && let Some(ann) = &p.type_annotation
                                && let Some(field_ty) = contracts::type_ref_name(&ann.type_annotation)
                            {
                                fields.push((id.name.to_string(), field_ty));
                            }
                        }
                        ClassElement::MethodDefinition(m)
                            if matches!(m.kind, oxc_ast::ast::MethodDefinitionKind::Constructor) =>
                        {
                            for param in &m.value.params.items {
                                if (param.accessibility.is_some() || param.readonly || param.r#override)
                                    && let BindingPattern::BindingIdentifier(id) = &param.pattern
                                    && let Some(ann) = &param.type_annotation
                                    && let Some(field_ty) = contracts::type_ref_name(&ann.type_annotation)
                                    && fields.len() < 64
                                {
                                    fields.push((id.name.to_string(), field_ty));
                                }
                            }
                        }
                        _ => {}
                    }
                }
                self.graph.classes.get_or_insert_with(Vec::new).push(ClassInfo {
                    contracts: c.implements.iter().filter_map(|i| contracts::name(&i.expression)).collect(),
                    fields,
                    interface: None,
                    name: name.clone(),
                    parent: parent_name.clone(),
                    exports,
                });
            }
            if is_default {
                self.graph.default_class = Some(name.clone());
            }
        }
        if let Some(h) = &c.heritage {
            self.visit_expr(&h.expression, owner, None);
        }
        let (line, _) = self.line_index.line_col_utf16(c.span.start as usize);
        let effective_name = cls_name.unwrap_or_else(|| format!("class@{}", line + 1));
        self.class_stack.push((effective_name.clone(), parent_name));
        for elem in &c.body.body {
            match elem {
                ClassElement::MethodDefinition(m) => {
                    self.visit_method_def(m, owner, &effective_name, exported)
                }
                ClassElement::PropertyDefinition(p) => {
                    if let Some(val) = &p.value {
                        if is_callable_expr(val) {
                            let is_public = matches!(
                                p.accessibility,
                                Some(oxc_ast::ast::TSAccessibility::Public)
                            ) || (exported
                                && !matches!(
                                    p.accessibility,
                                    Some(
                                        oxc_ast::ast::TSAccessibility::Private
                                            | oxc_ast::ast::TSAccessibility::Protected
                                    )
                                ));
                            let name = property_key_text(&p.key, self.source);
                            let next_owner = self.declare(
                                name,
                                "method",
                                true,
                                p.span,
                                p.span,
                                is_public,
                                false,
                                false,
                                Some(p.r#static),
                                owner,
                                p.span.start,
                            );
                            self.method_stack.push((effective_name.clone(), p.r#static));
                            self.visit_expr(val, &next_owner, None);
                            self.method_stack.pop();
                        } else {
                            self.visit_expr(val, owner, None);
                        }
                    }
                }
                ClassElement::StaticBlock(sb) => {
                    for s in &sb.body {
                        self.visit_statement(s, owner, false);
                    }
                }
                _ => {}
            }
        }
        self.class_stack.pop();
    }

    fn visit_method_def(
        &mut self,
        m: &MethodDefinition<'a>,
        owner: &str,
        cls_name: &str,
        class_exported: bool,
    ) {
        let is_public = matches!(
            m.accessibility,
            Some(oxc_ast::ast::TSAccessibility::Public)
        ) || (class_exported
            && !matches!(
                m.accessibility,
                Some(
                    oxc_ast::ast::TSAccessibility::Private
                        | oxc_ast::ast::TSAccessibility::Protected
                )
            ));
        let abstract_signature = m.value.body.is_none()
            && self.source[m.span.start as usize..m.key.span().start as usize]
                .split_whitespace().any(|word| word == "abstract");
        let next_owner = if (m.value.body.is_some() || abstract_signature)
            && !matches!(m.kind, oxc_ast::ast::MethodDefinitionKind::Constructor)
        {
            let name = property_key_text(&m.key, self.source);
            self.declare(
                name,
                "method",
                true,
                m.span,
                m.span,
                is_public,
                false,
                false,
                Some(m.r#static),
                owner,
                m.span.start,
            )
        } else {
            owner.to_string()
        };
        self.method_stack.push((cls_name.to_string(), m.r#static));
        self.visit_function_parts(&m.value, &next_owner);
        self.method_stack.pop();
    }

    fn visit_var_decl(
        &mut self,
        v: &VariableDeclaration<'a>,
        owner: &str,
        exported: bool,
        is_default: bool,
        stmt_span: Span,
        is_top_level: bool,
    ) {
        let kind_str = match v.kind {
            VariableDeclarationKind::Const | VariableDeclarationKind::Using | VariableDeclarationKind::AwaitUsing => "const",
            VariableDeclarationKind::Let => "let",
            VariableDeclarationKind::Var => "var",
        };
        for decl in &v.declarations {
            if self.at_limit() {
                self.limited = true;
                return;
            }
            let next_owner = if let BindingPattern::BindingIdentifier(id) = &decl.id {
                let is_fn = decl.init.as_ref().is_some_and(is_callable_expr);
                self.declare(
                    id.name.as_str().to_string(),
                    if is_fn { "function" } else { kind_str },
                    is_fn,
                    decl.span,
                    stmt_span,
                    exported,
                    is_default,
                    is_top_level,
                    None,
                    owner,
                    decl.span.start,
                )
            } else {
                owner.to_string()
            };
            if let Some(init) = &decl.init {
                if let Expression::Identifier(id) = init {
                    self.pending.push(PendingCall {
                        name: id.name.as_str().to_string(),
                        token_start: id.span.start,
                        ref_id: Some(id.reference_id()),
                        owner: next_owner.clone(),
                        receiver: None,
                        reference: true,
                        construct: false,
                        member_obj: None,
                        enclosing_class: self.method_stack.last().cloned(),
                    });
                } else {
                    self.visit_expr(init, &next_owner, Some(decl));
                }
            }
        }
    }

    fn visit_return(&mut self, r: &ReturnStatement<'a>, owner: &str) {
        if let Some(arg) = &r.argument {
            if let Expression::Identifier(id) = arg {
                self.pending.push(PendingCall {
                    name: id.name.as_str().to_string(),
                    token_start: id.span.start,
                    ref_id: Some(id.reference_id()),
                    owner: owner.to_string(),
                    receiver: None,
                    reference: true,
                    construct: false,
                    member_obj: None,
                    enclosing_class: self.method_stack.last().cloned(),
                });
            } else {
                self.visit_expr(arg, owner, None);
            }
        }
    }

    fn record_member_obj(&self, obj: &Expression<'a>) -> (String, MemberObj) {
        let unwrapped = unwrap_callee(obj);
        match unwrapped {
            Expression::Identifier(id) => (
                id.name.as_str().to_string(),
                MemberObj::Ident(id.reference_id()),
            ),
            Expression::ThisExpression(_) => ("?".to_string(), MemberObj::This),
            Expression::Super(_) => ("?".to_string(), MemberObj::Super),
            Expression::NewExpression(n) => {
                if let Expression::Identifier(id) = unwrap_callee(&n.callee) {
                    ("?".to_string(), MemberObj::NewIdent(id.reference_id()))
                } else {
                    ("?".to_string(), MemberObj::Other)
                }
            }
            Expression::CallExpression(call) => match unwrap_callee(&call.callee) {
                Expression::Identifier(id) => ("?".into(), MemberObj::Factory(id.reference_id())),
                Expression::StaticMemberExpression(mem) => match unwrap_callee(&mem.object) {
                    Expression::Identifier(id) => (
                        "?".into(),
                        MemberObj::StaticFactory(id.reference_id(), mem.property.name.to_string()),
                    ),
                    _ => ("?".into(), MemberObj::Other),
                },
                _ => ("?".into(), MemberObj::Other),
            },
            Expression::StaticMemberExpression(_) | Expression::ChainExpression(_) => {
                let mut cur = unwrapped;
                let mut props: Vec<String> = Vec::new();
                while props.len() < 4 {
                    match cur {
                        Expression::StaticMemberExpression(mem) => {
                            props.push(mem.property.name.to_string());
                            cur = unwrap_callee(&mem.object);
                        }
                        Expression::ChainExpression(ch) => match &ch.expression {
                            ChainElement::StaticMemberExpression(mem) => {
                                props.push(mem.property.name.to_string());
                                cur = unwrap_callee(&mem.object);
                            }
                            ChainElement::TSNonNullExpression(n) => {
                                cur = unwrap_callee(&n.expression);
                            }
                            _ => break,
                        },
                        _ => break,
                    }
                }
                props.reverse();
                if props.len() == 1 && matches!(cur, Expression::ThisExpression(_)) {
                    ("?".into(), MemberObj::Field(props.pop().unwrap()))
                } else if !props.is_empty() {
                    match cur {
                        Expression::ThisExpression(_) => (
                            format!("this.{}", props.join(".")),
                            MemberObj::PropChain(PropRoot::This, props),
                        ),
                        Expression::Identifier(id) => (
                            format!("{}.{}", id.name, props.join(".")),
                            MemberObj::PropChain(PropRoot::Ident(id.reference_id()), props),
                        ),
                        _ => ("?".to_string(), MemberObj::Other),
                    }
                } else {
                    ("?".to_string(), MemberObj::Other)
                }
            }
            _ => ("?".to_string(), MemberObj::Other),
        }
    }

    fn record_call_or_new(
        &mut self,
        callee: &Expression<'a>,
        arguments: &[Argument<'a>],
        span: Span,
        is_new: bool,
        owner: &str,
        parent_var_decl: Option<&VariableDeclarator<'a>>,
    ) {
        let e = unwrap_callee(callee);
        // Handle require("...")
        if !is_new
            && let Expression::Identifier(id) = e
            && id.name == "require"
            && let Some(Argument::StringLiteral(lit)) = arguments.first()
        {
            if let Some(vd) = parent_var_decl {
                self.require_decl_spans.insert(vd.span.start);
                collect_binding_spans(&vd.id, &mut self.require_decl_spans);
            }
            let bindings = parent_var_decl
                .map(|vd| require_bindings(&vd.id, self.source))
                .unwrap_or_default();
            let aliases: Vec<String> = bindings.iter().map(|b| b.local.clone()).collect();
            let (line, _) = self.line_index.line_col_utf16(span.start as usize);
            self.graph.imports.push(ImportInfo {
                specifier: lit.value.as_str().unwrap_or("").to_string(),
                bindings: Some(bindings),
                aliases: Some(aliases),
                line: line + 1,
                reexport: None,
                type_only: None,
                target: None,
            });
            return;
        }

        match e {
            Expression::Identifier(id) => {
                self.pending.push(PendingCall {
                    name: id.name.as_str().to_string(),
                    token_start: id.span.start,
                    ref_id: Some(id.reference_id()),
                    owner: owner.to_string(),
                    receiver: None,
                    reference: false,
                    construct: is_new,
                    member_obj: None,
                    enclosing_class: self.method_stack.last().cloned(),
                });
            }
            Expression::StaticMemberExpression(mem) => {
                let (recv, member_obj) = self.record_member_obj(&mem.object);
                self.pending.push(PendingCall {
                    name: mem.property.name.as_str().to_string(),
                    token_start: mem.property.span.start,
                    ref_id: None,
                    owner: owner.to_string(),
                    receiver: Some(recv),
                    reference: false,
                    construct: is_new,
                    member_obj: Some(member_obj),
                    enclosing_class: self.method_stack.last().cloned(),
                });
                self.visit_expr(&mem.object, owner, None);
            }
            Expression::ChainExpression(chain) => {
                if let ChainElement::StaticMemberExpression(mem) = &chain.expression {
                    let (recv, member_obj) = self.record_member_obj(&mem.object);
                    self.pending.push(PendingCall {
                        name: mem.property.name.as_str().to_string(),
                        token_start: mem.property.span.start,
                        ref_id: None,
                        owner: owner.to_string(),
                        receiver: Some(recv),
                        reference: false,
                        construct: is_new,
                        member_obj: Some(member_obj),
                        enclosing_class: self.method_stack.last().cloned(),
                    });
                    self.visit_expr(&mem.object, owner, None);
                } else {
                    self.visit_expr(callee, owner, None);
                }
            }
            _ => {
                self.visit_expr(callee, owner, None);
            }
        }

        for arg in arguments {
            match arg {
                Argument::Identifier(id) => {
                    self.pending.push(PendingCall {
                        name: id.name.as_str().to_string(),
                        token_start: id.span.start,
                        ref_id: Some(id.reference_id()),
                        owner: owner.to_string(),
                        receiver: None,
                        reference: true,
                        construct: false,
                        member_obj: None,
                        enclosing_class: self.method_stack.last().cloned(),
                    });
                }
                Argument::SpreadElement(sp) => self.visit_expr(&sp.argument, owner, None),
                other => {
                    if let Some(expr) = other.as_expression() {
                        self.record_value_ref(expr, owner);
                    }
                }
            }
        }
    }

    fn record_dynamic_import(
        &mut self,
        imp: &ImportExpression<'a>,
        owner: &str,
        parent_var_decl: Option<&VariableDeclarator<'a>>,
    ) {
        if let Expression::StringLiteral(lit) = &imp.source {
            if let Some(vd) = parent_var_decl {
                self.require_decl_spans.insert(vd.span.start);
                collect_binding_spans(&vd.id, &mut self.require_decl_spans);
            }
            let bindings = parent_var_decl
                .map(|vd| require_bindings(&vd.id, self.source))
                .unwrap_or_default();
            let aliases: Vec<String> = bindings.iter().map(|b| b.local.clone()).collect();
            let (line, _) = self.line_index.line_col_utf16(imp.span.start as usize);
            self.graph.imports.push(ImportInfo {
                specifier: lit.value.as_str().unwrap_or("").to_string(),
                bindings: Some(bindings),
                aliases: Some(aliases),
                line: line + 1,
                reexport: None,
                type_only: None,
                target: None,
            });
        } else {
            self.visit_expr(&imp.source, owner, None);
        }
    }

    fn record_value_ref(&mut self, expr: &Expression<'a>, owner: &str) {
        if let Expression::Identifier(id) = unwrap_callee(expr) {
            self.pending.push(PendingCall {
                name: id.name.as_str().to_string(),
                token_start: id.span.start,
                ref_id: Some(id.reference_id()),
                owner: owner.to_string(),
                receiver: None,
                reference: true,
                construct: false,
                member_obj: None,
                enclosing_class: self.method_stack.last().cloned(),
            });
        } else {
            self.visit_expr(expr, owner, None);
        }
    }

    fn visit_assignment_target(
        &mut self,
        target: &oxc_ast::ast::AssignmentTarget<'a>,
        owner: &str,
    ) {
        match target {
            oxc_ast::ast::AssignmentTarget::ComputedMemberExpression(m) => {
                self.visit_expr(&m.object, owner, None);
                self.visit_expr(&m.expression, owner, None);
            }
            oxc_ast::ast::AssignmentTarget::StaticMemberExpression(m) => {
                self.visit_expr(&m.object, owner, None);
            }
            oxc_ast::ast::AssignmentTarget::PrivateFieldExpression(m) => {
                self.visit_expr(&m.object, owner, None);
            }
            _ => {}
        }
    }

    fn visit_jsx_element(&mut self, el: &oxc_ast::ast::JSXElement<'a>, owner: &str) {
        match &el.opening_element.name {
            oxc_ast::ast::JSXElementName::IdentifierReference(id) => {
                self.pending.push(PendingCall {
                    name: id.name.as_str().to_string(),
                    token_start: id.span.start,
                    ref_id: Some(id.reference_id()),
                    owner: owner.to_string(),
                    receiver: None,
                    reference: false,
                    construct: false,
                    member_obj: None,
                    enclosing_class: self.method_stack.last().cloned(),
                });
            }
            oxc_ast::ast::JSXElementName::MemberExpression(mem) => {
                let (recv, member_obj) = match &mem.object {
                    oxc_ast::ast::JSXMemberExpressionObject::IdentifierReference(id) => (
                        id.name.as_str().to_string(),
                        MemberObj::Ident(id.reference_id()),
                    ),
                    oxc_ast::ast::JSXMemberExpressionObject::ThisExpression(_) => {
                        ("?".to_string(), MemberObj::This)
                    }
                    _ => ("?".to_string(), MemberObj::Other),
                };
                self.pending.push(PendingCall {
                    name: mem.property.name.as_str().to_string(),
                    token_start: mem.property.span.start,
                    ref_id: None,
                    owner: owner.to_string(),
                    receiver: Some(recv),
                    reference: false,
                    construct: false,
                    member_obj: Some(member_obj),
                    enclosing_class: self.method_stack.last().cloned(),
                });
            }
            _ => {}
        }
        for attr in &el.opening_element.attributes {
            match attr {
                oxc_ast::ast::JSXAttributeItem::Attribute(a) => {
                    if let Some(oxc_ast::ast::JSXAttributeValue::ExpressionContainer(c)) = &a.value
                        && let Some(e) = c.expression.as_expression()
                    {
                        // JSX props may pass an exported handler through a namespace.
                        // Keep the read distinct from an explicit invocation in a closure.
                        if let Expression::StaticMemberExpression(member) = unwrap_callee(e)
                            && let Expression::Identifier(id) = unwrap_callee(&member.object)
                            && self.graph.imports.iter().any(|import| {
                                import.bindings.as_ref().is_some_and(|bindings| {
                                    bindings.iter().any(|binding| {
                                        binding.original == "*" && binding.local == id.name.as_str()
                                    })
                                })
                            })
                        {
                            self.pending.push(PendingCall {
                                name: member.property.name.as_str().to_string(),
                                token_start: member.property.span.start,
                                ref_id: None,
                                owner: owner.to_string(),
                                receiver: Some(id.name.as_str().to_string()),
                                reference: true,
                                construct: false,
                                member_obj: Some(MemberObj::Ident(id.reference_id())),
                                enclosing_class: self.method_stack.last().cloned(),
                            });
                        } else {
                            self.record_value_ref(e, owner);
                        }
                    }
                }
                oxc_ast::ast::JSXAttributeItem::SpreadAttribute(sp) => {
                    self.visit_expr(&sp.argument, owner, None);
                }
            }
        }
        for child in &el.children {
            self.visit_jsx_child(child, owner);
        }
    }

    fn visit_expr(
        &mut self,
        expr: &Expression<'a>,
        owner: &str,
        parent_var_decl: Option<&VariableDeclarator<'a>>,
    ) {
        if self.at_limit() {
            self.limited = true;
            return;
        }
        match expr {
            Expression::CallExpression(c) => {
                self.record_call_or_new(&c.callee, &c.arguments, c.span, false, owner, parent_var_decl)
            }
            Expression::NewExpression(n) => {
                self.record_call_or_new(&n.callee, &n.arguments, n.span, true, owner, parent_var_decl)
            }
            Expression::ImportExpression(imp) => {
                self.record_dynamic_import(imp, owner, parent_var_decl)
            }
            Expression::ChainExpression(chain) => match &chain.expression {
                ChainElement::CallExpression(c) => {
                    self.record_call_or_new(&c.callee, &c.arguments, c.span, false, owner, None)
                }
                ChainElement::StaticMemberExpression(m) => self.visit_expr(&m.object, owner, None),
                ChainElement::ComputedMemberExpression(m) => {
                    self.visit_expr(&m.object, owner, None);
                    self.visit_expr(&m.expression, owner, None);
                }
                ChainElement::PrivateFieldExpression(m) => self.visit_expr(&m.object, owner, None),
                ChainElement::TSNonNullExpression(n) => self.visit_expr(&n.expression, owner, None),
            },
            Expression::ArrowFunctionExpression(a) => {
                for param in &a.params.items {
                    self.visit_binding_pattern_defaults(&param.pattern, owner);
                }
                match &a.body {
                    oxc_ast::ast::ArrowFunctionBody::FunctionBody(body) => {
                        for s in &body.statements {
                            self.visit_statement(s, owner, false);
                        }
                    }
                    other => {
                        if let Some(e) = other.as_expression() {
                            self.record_value_ref(e, owner);
                        }
                    }
                }
            }
            Expression::FunctionExpression(f) => {
                self.visit_function_parts(f, owner);
            }
            Expression::ClassExpression(c) => {
                self.visit_class_decl(c, owner, false, false, c.span, false);
            }
            Expression::ParenthesizedExpression(p) => self.visit_expr(&p.expression, owner, None),
            Expression::AwaitExpression(a) => self.visit_expr(&a.argument, owner, parent_var_decl),
            Expression::YieldExpression(y) => {
                if let Some(arg) = &y.argument {
                    self.record_value_ref(arg, owner);
                }
            }
            Expression::UnaryExpression(u) => self.visit_expr(&u.argument, owner, None),
            Expression::UpdateExpression(_) => {}
            Expression::BinaryExpression(b) => {
                self.visit_expr(&b.left, owner, None);
                self.visit_expr(&b.right, owner, None);
            }
            Expression::LogicalExpression(l) => {
                self.visit_expr(&l.left, owner, None);
                self.visit_expr(&l.right, owner, None);
            }
            Expression::AssignmentExpression(a) => {
                self.visit_assignment_target(&a.left, owner);
                self.record_value_ref(&a.right, owner);
            }
            Expression::ConditionalExpression(c) => {
                self.visit_expr(&c.test, owner, None);
                self.record_value_ref(&c.consequent, owner);
                self.record_value_ref(&c.alternate, owner);
            }
            Expression::SequenceExpression(s) => {
                for e in &s.expressions {
                    self.visit_expr(e, owner, None);
                }
            }
            Expression::ArrayExpression(arr) => {
                for elem in &arr.elements {
                    match elem {
                        oxc_ast::ast::ArrayExpressionElement::SpreadElement(sp) => {
                            self.visit_expr(&sp.argument, owner, None)
                        }
                        other => {
                            if let Some(e) = other.as_expression() {
                                self.record_value_ref(e, owner);
                            }
                        }
                    }
                }
            }
            Expression::ObjectExpression(obj) => {
                for prop in &obj.properties {
                    match prop {
                        oxc_ast::ast::ObjectPropertyKind::ObjectProperty(p) => {
                            if let Some(e) = p.key.as_expression() {
                                self.visit_expr(e, owner, None);
                            }
                            if matches!(p.key, PropertyKey::StaticIdentifier(_))
                                && is_callable_expr(&p.value)
                            {
                                let name = property_key_text(&p.key, self.source);
                                let next_owner = self.declare(
                                    name,
                                    "method",
                                    true,
                                    p.span,
                                    p.span,
                                    false,
                                    false,
                                    false,
                                    None,
                                    owner,
                                    p.span.start,
                                );
                                self.visit_expr(&p.value, &next_owner, None);
                            } else {
                                self.record_value_ref(&p.value, owner);
                            }
                        }
                        oxc_ast::ast::ObjectPropertyKind::MethodProperty(m) => {
                            if let Some(e) = m.key.as_expression() {
                                self.visit_expr(e, owner, None);
                            }
                            let next_owner = if m.value.body.is_some() {
                                let name = property_key_text(&m.key, self.source);
                                self.declare(
                                    name,
                                    "method",
                                    true,
                                    m.span,
                                    m.span,
                                    false,
                                    false,
                                    false,
                                    None,
                                    owner,
                                    m.span.start,
                                )
                            } else {
                                owner.to_string()
                            };
                            self.visit_function_parts(&m.value, &next_owner);
                        }
                        oxc_ast::ast::ObjectPropertyKind::SpreadProperty(sp) => {
                            self.visit_expr(&sp.argument, owner, None);
                        }
                    }
                }
            }
            Expression::StaticMemberExpression(m) => self.visit_expr(&m.object, owner, None),
            Expression::ComputedMemberExpression(m) => {
                self.visit_expr(&m.object, owner, None);
                self.visit_expr(&m.expression, owner, None);
            }
            Expression::PrivateFieldExpression(m) => self.visit_expr(&m.object, owner, None),
            Expression::TemplateLiteral(t) => {
                for e in &t.expressions {
                    self.visit_expr(e, owner, None);
                }
            }
            Expression::TaggedTemplateExpression(t) => {
                self.visit_expr(&t.tag, owner, None);
                for e in &t.quasi.expressions {
                    self.visit_expr(e, owner, None);
                }
            }
            Expression::TSAsExpression(e) => self.visit_expr(&e.expression, owner, None),
            Expression::TSSatisfiesExpression(e) => self.visit_expr(&e.expression, owner, None),
            Expression::TSTypeAssertion(e) => self.visit_expr(&e.expression, owner, None),
            Expression::TSNonNullExpression(e) => self.visit_expr(&e.expression, owner, None),
            Expression::TSInstantiationExpression(e) => {
                self.visit_expr(&e.expression, owner, None)
            }
            Expression::JSXElement(el) => self.visit_jsx_element(el, owner),
            Expression::JSXFragment(fr) => {
                for child in &fr.children {
                    self.visit_jsx_child(child, owner);
                }
            }
            _ => {}
        }
    }

    fn visit_jsx_child(&mut self, child: &oxc_ast::ast::JSXChild<'a>, owner: &str) {
        match child {
            oxc_ast::ast::JSXChild::ExpressionContainer(c) => {
                if let Some(e) = c.expression.as_expression() {
                    self.record_value_ref(e, owner);
                }
            }
            oxc_ast::ast::JSXChild::Element(el) => self.visit_jsx_element(el, owner),
            oxc_ast::ast::JSXChild::Fragment(fr) => {
                for ch in &fr.children {
                    self.visit_jsx_child(ch, owner);
                }
            }
            _ => {}
        }
    }
}

pub fn parse_typescript(file: &str, text: &str) -> ParseResult {
    let allocator = Allocator::default();
    let source_type = SourceType::from_path(file).unwrap_or_else(|_| SourceType::tsx());
    let ret = Parser::new(&allocator, text, source_type).parse();
    let incomplete_parse = !ret.diagnostics.is_empty();
    if incomplete_parse && ret.program.body.is_empty() {
        let lines: Vec<String> = text.split('\n').map(|s| s.to_string()).collect();
        let mut fallback = parse_non_ts_file(file, &lines, text);
        fallback.incomplete = true;
        return fallback;
    }
    let semantic_ret = SemanticBuilder::new().with_build_nodes(true).build(&ret.program);
    let semantic = semantic_ret.semantic;
    let scoping = semantic.scoping();
    let nodes = semantic.nodes();
    let line_index = LineIndex::new(text);

    let mut collector = SyntaxCollector {
        source: text,
        line_index: &line_index,
        decls: Vec::new(),
        top_level_decls: Vec::new(),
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
        def_spans: HashMap::new(),
        require_decl_spans: HashSet::new(),
        names: HashSet::new(),
        aliases: HashMap::new(),
        pending: Vec::new(),
        limited: false,
        class_stack: Vec::new(),
        method_stack: Vec::new(),
    };

    for stmt in &ret.program.body {
        collector.visit_statement(stmt, "<module>", true);
    }

    if let Some(classes) = &mut collector.graph.classes {
        for cls in classes {
            if let Some(als) = collector.aliases.get(&cls.name) {
                cls.exports.extend(als.iter().cloned());
            }
        }
    }
    for sym in &mut collector.graph.symbols {
        if let Some(als) = collector.aliases.get(&sym.name) {
            sym.aliases = Some(als.clone());
            sym.exported = true;
            if als.iter().any(|a| a == "default") {
                sym.default = true;
            }
        }
    }
    for &idx in &collector.top_level_decls {
        let name = &collector.decls[idx].decl.name;
        if collector.aliases.contains_key(name) {
            collector.decls[idx].decl.exported = true;
        }
    }

    // Build a lookup from oxc SymbolId -> our SymbolInfo index if the symbol declaration matches def_spans.
    let resolve_decl_sym_idx = |sym_id: SymbolId| -> (NodeId, Option<usize>) {
        let decl_node_id = scoping.symbol_declaration(sym_id);
        let span_start = nodes.kind(decl_node_id).span().start;
        (decl_node_id, collector.def_spans.get(&span_start).copied())
    };

    let mut receivers = receivers::Receivers::new(
        &semantic,
        &collector.def_spans,
        &collector.aliases,
        &collector.top_level_decls,
        &collector.decls,
        &mut collector.graph,
    );
    for item in collector.pending {
        let event = receivers.events.remove(&item.token_start);
        // A parameter can hide the imported JSX namespace in this scope.
        if let Some(MemberObj::Ident(rid)) = &item.member_obj
            && item.reference
            && !scoping.get_reference(*rid).symbol_id().is_some_and(|sym| {
                matches!(nodes.kind(scoping.symbol_declaration(sym)), AstKind::ImportNamespaceSpecifier(_))
            })
        {
            continue;
        }
        let sym_id = item
            .ref_id
            .and_then(|rid| scoping.get_reference(rid).symbol_id());
        let resolved = sym_id.map(resolve_decl_sym_idx);
        let mut local_idx = resolved.and_then(|(_, idx)| idx);
        if let Some(idx) = local_idx {
            collector.graph.symbols[idx].referenced = true;
        }

        // Shadowing check: parameter or non-callable local shadows any same-named import/global.
        if item.receiver.is_none()
            && local_idx.is_none()
            && let Some((decl_node_id, _)) = resolved
        {
            let kind = nodes.kind(decl_node_id);
            let is_import_binding = matches!(
                kind,
                AstKind::ImportSpecifier(_)
                    | AstKind::ImportDefaultSpecifier(_)
                    | AstKind::ImportNamespaceSpecifier(_)
            );
            if !is_import_binding {
                let from_require_span = collector.require_decl_spans.contains(&kind.span().start);
                let (decl_line, _) = line_index.line_col_utf16(kind.span().start as usize);
                let from_require = from_require_span
                    || collector.graph.imports.iter().any(|imp| {
                        imp.line == decl_line + 1
                            && imp
                                .bindings
                                .as_ref()
                                .is_some_and(|bs| bs.iter().any(|b| b.local == item.name))
                    });
                if !from_require {
                    continue;
                }
            }
        }

        let mut class_name: Option<String> = None;
        let mut static_access: Option<bool> = None;
        let mut factory = None;
        let mut annotated = None;
        let mut property_path: Option<Vec<String>> = None;

        if item.receiver.is_some()
            && local_idx.is_none()
            && let Some(member_obj) = item.member_obj
        {
            match member_obj {
                MemberObj::This => {
                    if let Some((cls, is_static)) = &item.enclosing_class {
                        class_name = Some(cls.clone());
                        static_access = Some(*is_static);
                    }
                }
                MemberObj::Super => {
                    if let Some((cls, is_static)) = &item.enclosing_class {
                        class_name = collector.graph.classes.as_ref().and_then(|list| {
                            list.iter()
                                .find(|c| &c.name == cls)
                                .and_then(|c| c.parent.clone())
                        });
                        static_access = Some(*is_static);
                    }
                }
                MemberObj::PropChain(root, chain) => {
                    property_path = Some(chain);
                    match root {
                        PropRoot::This => {
                            if let Some((cls, _)) = &item.enclosing_class {
                                class_name = Some(cls.clone());
                                annotated = Some(true);
                            }
                        }
                        PropRoot::Ident(rid) => {
                            if let Some(receivers::Target::Instance(name, _)) =
                                receivers.resolve(MemberObj::Ident(rid), item.enclosing_class.as_ref())
                            {
                                class_name = Some(name);
                                annotated = Some(true);
                            }
                        }
                    }
                }
                MemberObj::Other => {}
                // Preserve an ambient member call as a discovery hint. A bound but
                // unresolved receiver may be shadowed or reassigned and must still
                // pass the scoped receiver checks below.
                MemberObj::Ident(rid) if scoping.get_reference(rid).symbol_id().is_none() => {}
                other => match receivers.resolve(other, item.enclosing_class.as_ref()) {
                    Some(receivers::Target::Instance(name, typed)) => {
                        class_name = Some(name);
                        annotated = typed.then_some(true);
                    }
                    Some(receivers::Target::Factory(name)) => {
                        factory = Some(name);
                        annotated = Some(true);
                    }
                    Some(receivers::Target::Static) => static_access = Some(true),
                    None if event.is_some() => {}
                    None => continue,
                },
            }
            if let Some(ref cls) = class_name {
                let target_name = format!("{cls}.{}", item.name);
                let want_static = static_access.unwrap_or(false);
                if let Some(idx) = receivers.method(&target_name, want_static) {
                    collector.graph.symbols[idx].referenced = true;
                    local_idx = Some(idx);
                }
            }
        }

        let local_name = local_idx.map(|idx| collector.graph.symbols[idx].name.clone());
        let (line, col) = line_index.line_col_utf16(item.token_start as usize);
        collector.graph.calls.push(CallInfo {
            event,
            annotated,
            factory,
            name: item.name,
            line: line + 1,
            col: col + 1,
            owner: item.owner,
            receiver: item.receiver,
            class_name,
            property_path,
            static_access,
            local: local_name,
            construct: item.construct.then_some(true),
            reference: Some(item.reference),
        });
    }

    if incomplete_parse {
        let lines: Vec<String> = text.split('\n').map(|s| s.to_string()).collect();
        let fallback = parse_non_ts_file(file, &lines, text);
        let seen_decls: HashSet<(u32, String)> = collector
            .decls
            .iter()
            .map(|d| (d.line, d.decl.name.clone()))
            .collect();
        for entry in fallback.decls {
            if !seen_decls.contains(&(entry.line, entry.decl.name.clone())) {
                collector.decls.push(entry);
            }
        }
    }

    ParseResult {
        graph: collector.graph,
        decls: collector.decls,
        incomplete: collector.limited || incomplete_parse,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_shadowing_aliases_and_constructs() {
        let code = r#"
import { save as persist } from "./api"
export function run(localFn: () => void) {
  localFn()
  persist()
  const inst = new Factory()
  inst.go()
}
"#;
        let res = parse_typescript("src/main.ts", code);
        assert!(!res.incomplete);
        assert_eq!(res.graph.imports.len(), 1);
        assert_eq!(res.graph.symbols.len(), 1);
        assert_eq!(res.graph.symbols[0].name, "run");
        // localFn is shadowed by FormalParameter so excluded
        assert!(!res.graph.calls.iter().any(|c| c.name == "localFn"));
        assert!(res.graph.calls.iter().any(|c| c.name == "persist"));
        let factory = res.graph.calls.iter().find(|c| c.name == "Factory").unwrap();
        assert_eq!(factory.construct, Some(true));
        let go = res.graph.calls.iter().find(|c| c.name == "go").unwrap();
        assert_eq!(go.class_name.as_deref(), Some("Factory"));
    }

    #[test]
    fn parses_this_and_super_dispatch() {
        let code = r#"
import Parent from "./base"
export class Child extends Parent {
  go() {
    this.run()
    super.run()
  }
  static boot() {
    super.start()
  }
}
"#;
        let res = parse_typescript("main.ts", code);
        assert!(!res.incomplete);
        let calls: Vec<_> = res
            .graph
            .calls
            .iter()
            .map(|c| (c.name.as_str(), c.class_name.as_deref(), c.static_access))
            .collect();
        assert_eq!(
            calls,
            vec![
                ("run", Some("Child"), Some(false)),
                ("run", Some("Parent"), Some(false)),
                ("start", Some("Parent"), Some(true)),
            ]
        );
    }

    #[test]
    fn resolves_same_file_class_method_and_recovers_truncated_file() {
        let code = "class A { target() {} go(){ this.target() } }";
        let res = parse_typescript("a.ts", code);
        let call = res.graph.calls.iter().find(|c| c.name == "target").unwrap();
        assert_eq!(call.local.as_deref(), Some("A.target"));

        let truncated = "export async function map(root: string) {\n  const x = 1\n";
        let res2 = parse_typescript("src/map.ts", truncated);
        assert!(res2.incomplete);
        assert!(res2.decls.iter().any(|d| d.decl.name == "map" && d.decl.kind == "function"));

        let obj_method = "export const p = { async execute() { run() } }";
        let res3 = parse_typescript("src/index.ts", obj_method);
        let run_call = res3.graph.calls.iter().find(|c| c.name == "run").unwrap();
        assert_eq!(run_call.owner, "execute");
    }

    #[test]
    fn captures_jsx_value_refs_arrow_fields_and_multiline_require() {
        let tsx = r#"
import { Button, onSave, helper, fallback } from './ui'
export class Widget {
  handle = () => {
    helper()
  }
}
export function App(flag: boolean) {
  const map = { cb: onSave }
  const arr = [fallback]
  const pick = flag ? onSave : fallback
  return <Button onClick={onSave} {...map} />
}
"#;
        let res = parse_typescript("App.tsx", tsx);
        assert!(res.graph.symbols.iter().any(|s| s.name == "Widget.handle" && s.exported));
        assert!(res.graph.calls.iter().any(|c| c.name == "helper" && c.owner == "Widget.handle"));
        assert!(res.graph.calls.iter().any(|c| c.name == "Button" && c.owner == "App"));
        assert!(res
            .graph
            .calls
            .iter()
            .any(|c| c.name == "onSave" && c.reference == Some(true)));
        assert!(res
            .graph
            .calls
            .iter()
            .any(|c| c.name == "fallback" && c.reference == Some(true)));

        let cjs = "const {\n  save,\n} = require('./api')\nfunction run() {\n  save()\n}\n";
        let res_cjs = parse_typescript("main.js", cjs);
        assert!(res_cjs.graph.calls.iter().any(|c| c.name == "save" && c.owner == "run"));
    }
}
