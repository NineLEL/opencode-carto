use crate::scan::{is_rust, is_typescript_like, strip_comments_and_strings};
use crate::utf16::{LineIndex, slice_utf16};
use oxc_allocator::Allocator;
use oxc_ast::ast::{
    Argument, ArrowFunctionExpression, CallExpression, Decorator, Expression, FormalParameters,
    Function, NewExpression, ObjectPropertyKind, PropertyKey, ThrowStatement, VariableDeclarator,
};
use oxc_ast_visit::{Visit, walk};
use oxc_parser::Parser;
use oxc_span::{GetSpan, SourceType};
use oxc_syntax::scope::ScopeFlags;
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::OnceLock;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FrameworkHit {
    pub line: u32,
    pub label: String,
    pub score_boost: i32,
}

macro_rules! re {
    ($pat:expr) => {{
        static RE: OnceLock<Regex> = OnceLock::new();
        RE.get_or_init(|| Regex::new($pat).expect("valid static regex"))
    }};
}

fn is_http_receiver(s: &str) -> bool {
    matches!(
        s,
        "app" | "router" | "fastify" | "server" | "api" | "hono" | "routes" | "express" | "elysia"
    ) || s.ends_with("App")
        || s.ends_with("Router")
        || s.ends_with("Server")
        || s.ends_with("Routes")
        || s.ends_with("Elysia")
}

fn is_http_method(s: &str) -> bool {
    matches!(
        s,
        "get" | "post" | "put" | "delete" | "patch" | "use" | "options" | "head" | "all"
    )
}

fn is_valid_route_path(s: &str) -> bool {
    if !s.starts_with('/') && !s.contains('/') {
        return false;
    }
    s.chars().count() <= 255 && !s.chars().any(|c| c.is_control())
}

fn extract_string_expr(expr: &Expression<'_>) -> Option<String> {
    match expr {
        Expression::StringLiteral(lit) => lit.value.as_str().map(str::to_string),
        Expression::TemplateLiteral(tpl) if tpl.expressions.is_empty() => tpl
            .quasis
            .first()
            .and_then(|q| {
                q.value
                    .cooked
                    .as_ref()
                    .and_then(|c| c.as_str())
                    .or(Some(q.value.raw.as_str()))
            })
            .map(str::to_string),
        Expression::TemplateLiteral(tpl) => {
            let mut out = String::new();
            for (idx, q) in tpl.quasis.iter().enumerate() {
                if let Some(s) = q
                    .value
                    .cooked
                    .as_ref()
                    .and_then(|c| c.as_str())
                    .or(Some(q.value.raw.as_str()))
                {
                    out.push_str(s);
                }
                if idx < tpl.expressions.len() {
                    out.push_str("${...}");
                }
            }
            (!out.is_empty()).then_some(out)
        }
        _ => None,
    }
}

fn extract_string_arg(arg: &Argument<'_>) -> Option<String> {
    arg.as_expression().and_then(extract_string_expr)
}

fn extract_object_string_prop(arg: &Argument<'_>, keys: &[&str]) -> Option<String> {
    let Expression::ObjectExpression(obj) = arg.as_expression()? else {
        return None;
    };
    for prop in &obj.properties {
        if let ObjectPropertyKind::ObjectProperty(p) = prop {
            let key_name = match &p.key {
                PropertyKey::StaticIdentifier(id) => Some(id.name.as_str()),
                PropertyKey::StringLiteral(s) => s.value.as_str(),
                _ => None,
            };
            if let Some(kn) = key_name
                && keys.contains(&kn)
                && let Some(val) = extract_string_expr(&p.value)
            {
                return Some(val);
            }
        }
    }
    None
}

fn extract_prefix_option(arg: &Argument<'_>) -> Option<String> {
    extract_object_string_prop(arg, &["prefix"]).filter(|val| is_valid_route_path(val))
}

fn join_route_parts(parts: &[&str]) -> String {
    let mut out = String::new();
    for raw in parts {
        let trimmed = raw.trim_matches('/');
        if trimmed.is_empty() {
            continue;
        }
        out.push('/');
        out.push_str(trimmed);
    }
    if out.is_empty() { "/".to_string() } else { out }
}

fn chain_root_info(
    expr: &Expression<'_>,
    router_vars: &HashMap<String, Option<String>>,
) -> Option<Option<String>> {
    match expr {
        Expression::ParenthesizedExpression(p) => chain_root_info(&p.expression, router_vars),
        Expression::TSAsExpression(t) => chain_root_info(&t.expression, router_vars),
        Expression::TSSatisfiesExpression(t) => chain_root_info(&t.expression, router_vars),
        Expression::TSNonNullExpression(t) => chain_root_info(&t.expression, router_vars),
        Expression::Identifier(id) => {
            if let Some(prefix) = router_vars.get(id.name.as_str()) {
                return Some(prefix.clone());
            }
            is_http_receiver(id.name.as_str()).then_some(None)
        }
        Expression::StaticMemberExpression(mem) => {
            is_http_receiver(mem.property.name.as_str()).then_some(None)
        }
        Expression::NewExpression(ne) => {
            let is_ctor = match &ne.callee {
                Expression::Identifier(id) => {
                    matches!(id.name.as_str(), "Elysia" | "Hono" | "Router" | "Fastify")
                }
                _ => false,
            };
            if !is_ctor {
                return None;
            }
            let prefix = ne.arguments.first().and_then(extract_prefix_option);
            Some(prefix)
        }
        Expression::CallExpression(ce) => match &ce.callee {
            Expression::Identifier(id) => matches!(
                id.name.as_str(),
                "express" | "fastify" | "Fastify" | "Router" | "Hono" | "Elysia"
            )
            .then_some(None),
            Expression::StaticMemberExpression(inner) => {
                let prop = inner.property.name.as_str();
                if prop == "Router" {
                    return Some(None);
                }
                let base_prefix = chain_root_info(&inner.object, router_vars)?;
                if matches!(prop, "basePath" | "prefix")
                    && let Some(arg) = ce.arguments.first().and_then(extract_string_arg)
                    && is_valid_route_path(&arg)
                {
                    let combined = match base_prefix {
                        Some(bp) => join_route_parts(&[bp.as_str(), arg.as_str()]),
                        None => arg,
                    };
                    return Some(Some(combined));
                }
                Some(base_prefix)
            }
            _ => None,
        },
        _ => None,
    }
}

fn is_router_type_text(text: &str) -> bool {
    re!(r"\b(?:Elysia|Hono|FastifyInstance|Fastify|Router|Express|Application)\b").is_match(text)
}

fn is_error_ctor(name: &str) -> bool {
    re!(r"^(?:[A-Z]\w*)?Error$").is_match(name)
}

fn is_opencode_hook(name: &str) -> bool {
    matches!(
        name,
        "Plugin.define" | "ctx.tool.transform" | "ctx.agent.transform" | "ctx.session.hook"
    )
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Mode {
    Routes,
    Error,
    Architecture,
}

struct FrameworkVisitor<'a> {
    mode: Mode,
    source: &'a str,
    line_index: &'a LineIndex<'a>,
    prefixes: Vec<String>,
    router_vars: HashMap<String, Option<String>>,
    hits: Vec<FrameworkHit>,
}

impl<'a> FrameworkVisitor<'a> {
    fn register_typed_router_params(&mut self, params: &FormalParameters<'a>) {
        if self.mode != Mode::Routes {
            return;
        }
        for item in &params.items {
            if let Some(id) = item.pattern.get_binding_identifier()
                && let Some(ann) = &item.type_annotation
                && is_router_type_text(self.span_text(ann.span))
            {
                self.router_vars
                    .entry(id.name.to_string())
                    .or_insert(None);
            }
        }
    }
    fn add(&mut self, byte_offset: u32, label: String, score_boost: i32) {
        let (line, _) = self.line_index.line_col_utf16(byte_offset as usize);
        self.hits.push(FrameworkHit {
            line: line + 1,
            label,
            score_boost,
        });
    }

    fn span_text(&self, span: oxc_span::Span) -> &'a str {
        let start = (span.start as usize).min(self.source.len());
        let end = (span.end as usize).min(self.source.len());
        self.source.get(start..end).unwrap_or("")
    }
}

impl<'a> Visit<'a> for FrameworkVisitor<'a> {
    fn visit_call_expression(&mut self, node: &CallExpression<'a>) {
        match self.mode {
            Mode::Routes => {
                if let Expression::StaticMemberExpression(member) = &node.callee {
                    let method = member.property.name.as_str();
                    if let Some(chain_prefix) = chain_root_info(&member.object, &self.router_vars) {
                        if method == "group"
                            && let Some(arg) = node.arguments.first()
                            && let Some(group_path) = extract_string_arg(arg)
                            && is_valid_route_path(&group_path)
                        {
                            // Walk receiver chain outside the new group prefix, then walk arguments inside it.
                            self.visit_expression(&member.object);
                            let mut pushed = 0usize;
                            if let Some(cp) = chain_prefix {
                                self.prefixes.push(cp);
                                pushed += 1;
                            }
                            self.prefixes.push(group_path);
                            pushed += 1;
                            for a in &node.arguments {
                                // Register callback's first parameter (e.g. `(sub) => sub.get(...)`) as a router var.
                                if let Some(expr) = a.as_expression() {
                                    let cb_param = match expr {
                                        Expression::ArrowFunctionExpression(af) => af
                                            .params
                                            .items
                                            .first()
                                            .and_then(|p| p.pattern.get_binding_identifier())
                                            .map(|id| id.name.to_string()),
                                        Expression::FunctionExpression(fe) => fe
                                            .params
                                            .items
                                            .first()
                                            .and_then(|p| p.pattern.get_binding_identifier())
                                            .map(|id| id.name.to_string()),
                                        _ => None,
                                    };
                                    if let Some(name) = cb_param {
                                        self.router_vars.entry(name).or_insert(None);
                                    }
                                }
                                self.visit_argument(a);
                            }
                            for _ in 0..pushed {
                                self.prefixes.pop();
                            }
                            return;
                        }
                        if method == "route"
                            && let Some(arg) = node.arguments.first()
                            && let Some(p) = extract_object_string_prop(arg, &["url", "path"])
                            && is_valid_route_path(&p)
                        {
                            let verb = extract_object_string_prop(arg, &["method"])
                                .unwrap_or_else(|| "ALL".to_string())
                                .to_uppercase();
                            let mut parts: Vec<&str> =
                                self.prefixes.iter().map(|s| s.as_str()).collect();
                            if let Some(cp) = chain_prefix.as_deref() {
                                parts.push(cp);
                            }
                            parts.push(p.as_str());
                            let full_path = join_route_parts(&parts);
                            self.add(
                                member.property.span.start,
                                format!("route {verb} {full_path}"),
                                45,
                            );
                        }
                        if is_http_method(method)
                            && let Some(arg) = node.arguments.first()
                            && let Some(p) = extract_string_arg(arg)
                            && is_valid_route_path(&p)
                        {
                            let mut parts: Vec<&str> =
                                self.prefixes.iter().map(|s| s.as_str()).collect();
                            if let Some(cp) = chain_prefix.as_deref() {
                                parts.push(cp);
                            }
                            parts.push(p.as_str());
                            let full_path = join_route_parts(&parts);
                            self.add(
                                member.property.span.start,
                                format!("route {} {}", method.to_uppercase(), full_path),
                                45,
                            );
                        }
                    }
                }
            }
            Mode::Architecture => {
                if let Expression::StaticMemberExpression(member) = &node.callee {
                    let text = self.span_text(member.span);
                    if is_opencode_hook(text) {
                        self.add(node.span.start, format!("opencode {text}"), 42);
                    }
                }
            }
            Mode::Error => {
                if self.span_text(node.callee.span()) == "Promise.reject" {
                    self.add(node.span.start, "error origin".to_string(), 36);
                }
            }
        }
        walk::walk_call_expression(self, node);
    }

    fn visit_function(&mut self, node: &Function<'a>, flags: ScopeFlags) {
        self.register_typed_router_params(&node.params);
        if self.mode == Mode::Routes
            && node.is_declaration()
            && node.body.is_some()
            && let Some(id) = &node.id
            && re!(r"^use[A-Z]").is_match(id.name.as_str())
        {
            self.add(node.span.start, format!("react hook {}", id.name), 12);
        }
        walk::walk_function(self, node, flags);
    }

    fn visit_arrow_function_expression(&mut self, node: &ArrowFunctionExpression<'a>) {
        self.register_typed_router_params(&node.params);
        walk::walk_arrow_function_expression(self, node);
    }

    fn visit_variable_declarator(&mut self, node: &VariableDeclarator<'a>) {
        if self.mode == Mode::Routes
            && let Some(init) = &node.init
            && let Some(id) = node.id.get_binding_identifier()
        {
            if let Some(prefix) = chain_root_info(init, &self.router_vars) {
                self.router_vars.insert(id.name.to_string(), prefix);
            }
            if matches!(
                init,
                Expression::ArrowFunctionExpression(_) | Expression::FunctionExpression(_)
            ) && re!(r"^use[A-Z]").is_match(id.name.as_str())
            {
                self.add(node.span.start, format!("react hook {}", id.name), 12);
            }
        }
        walk::walk_variable_declarator(self, node);
    }

    fn visit_decorator(&mut self, node: &Decorator<'a>) {
        if self.mode == Mode::Architecture
            && matches!(node.expression, Expression::CallExpression(_))
        {
            let text = self.span_text(node.span);
            if let Some(caps) = re!(r"^@(Controller|Module|Injectable)\(").captures(text) {
                self.add(node.span.start, format!("nestjs @{}", &caps[1]), 36);
            }
        }
        walk::walk_decorator(self, node);
    }

    fn visit_throw_statement(&mut self, node: &ThrowStatement<'a>) {
        if self.mode == Mode::Error {
            self.add(node.span.start, "error origin".to_string(), 36);
        }
        walk::walk_throw_statement(self, node);
    }

    fn visit_new_expression(&mut self, node: &NewExpression<'a>) {
        if self.mode == Mode::Error && is_error_ctor(self.span_text(node.callee.span())) {
            self.add(node.span.start, "error origin".to_string(), 36);
        }
        walk::walk_new_expression(self, node);
    }
}

fn syntax_hits(file: &str, text: &str, mode: Mode, hits: &mut Vec<FrameworkHit>) {
    let allocator = Allocator::default();
    let source_type = SourceType::from_path(file).unwrap_or_else(|_| SourceType::tsx());
    let ret = Parser::new(&allocator, text, source_type).parse();
    let line_index = LineIndex::new(text);
    let mut visitor = FrameworkVisitor {
        mode,
        source: text,
        line_index: &line_index,
        prefixes: Vec::new(),
        router_vars: HashMap::new(),
        hits: Vec::new(),
    };
    visitor.visit_program(&ret.program);
    hits.extend(visitor.hits);
}

pub fn detect_framework_hits(file_path: &str, raw_lines: &[String], mode: &str) -> Vec<FrameworkHit> {
    let mode = match mode {
        "routes" => Mode::Routes,
        "architecture" => Mode::Architecture,
        "error" => Mode::Error,
        _ => return Vec::new(),
    };
    let mut hits = Vec::new();
    if mode == Mode::Routes
        && re!(r"(?i)(?:^|/)app/(?:[^/]+/)*(?:page|layout|route)\.[jt]sx?$").is_match(file_path)
    {
        hits.push(FrameworkHit {
            line: 1,
            label: "next route".to_string(),
            score_boost: 36,
        });
    }
    let text = raw_lines.join("\n");
    if is_typescript_like(file_path) {
        syntax_hits(file_path, &text, mode, &mut hits);
        return hits;
    }
    if is_rust(file_path) {
        rust_syntax_hits(&text, mode, &mut hits);
        return hits;
    }
    if mode == Mode::Architecture || (mode == Mode::Routes && !file_path.ends_with(".py")) {
        return hits;
    }
    let is_lua = re!(r"(?i)\.luau?$").is_match(file_path);
    let is_gd = re!(r"(?i)\.gd$").is_match(file_path);
    let code = strip_comments_and_strings(&text, file_path);
    let py_route = re!(r#"^@(?:app|router|bp)\.(?:get|post|put|delete|patch|route)\(\s*["'](/[^"']{0,80})["']"#);
    let django_url = re!(r#"\b(?:re_)?path\(\s*["']([^"']{0,80})["']"#);
    let error_origin = re!(
        r"\b(throw\s+new\s+\w*Error|throw\s+|raise\s+\w*(?:Error|Exception)|panic!\(|errors\.New\(|fmt\.Errorf\(|Promise\.reject\(|new\s+\w*Error\()"
    );
    let lua_error = re!(r"\berror\s*\(");
    let gd_error = re!(r"\b(?:push_error|printerr)\s*\(");

    for (i, raw) in raw_lines.iter().enumerate() {
        let line = slice_utf16(raw, 4096);
        let masked = code.get(i).map(|s| s.as_str()).unwrap_or("");
        if line.is_empty() {
            continue;
        }
        let line_no = (i + 1) as u32;
        if mode == Mode::Routes {
            if masked.trim_start().starts_with('@')
                && let Some(caps) = py_route.captures(line.trim_start())
            {
                hits.push(FrameworkHit {
                    line: line_no,
                    label: format!("endpoint {}", &caps[1]),
                    score_boost: 40,
                });
                continue;
            }
            if file_path.ends_with(".py")
                && let Some(caps) = django_url.captures(line)
                && let Some(m) = caps.get(0)
            {
                let idx = m.start();
                if masked.as_bytes().get(idx) == line.as_bytes().get(idx) {
                    hits.push(FrameworkHit {
                        line: line_no,
                        label: format!("django route {}", &caps[1]),
                        score_boost: 36,
                    });
                    continue;
                }
            }
        } else if error_origin.is_match(masked)
            || (is_lua && lua_error.is_match(masked))
            || (is_gd && gd_error.is_match(masked))
        {
            hits.push(FrameworkHit {
                line: line_no,
                label: "error origin".to_string(),
                score_boost: 36,
            });
        }
    }
    hits
}

fn rust_unquote_str(raw: &str) -> Option<String> {
    let t = raw.trim();
    if t.len() >= 2 && t.starts_with('"') && t.ends_with('"') {
        return Some(t[1..t.len() - 1].to_string());
    }
    // Raw strings r"/path" or r#"/path"#
    if let Some(rest) = t.strip_prefix('r') {
        let hashes = rest.bytes().take_while(|&b| b == b'#').count();
        let body = &rest[hashes..];
        if body.starts_with('"')
            && body.len() >= 2 + hashes
            && body[body.len() - hashes..].bytes().all(|b| b == b'#')
            && body.as_bytes().get(body.len() - hashes - 1) == Some(&b'"')
        {
            return Some(body[1..body.len() - hashes - 1].to_string());
        }
    }
    None
}

fn rust_is_http_verb(s: &str) -> bool {
    matches!(
        s,
        "get" | "post" | "put" | "delete" | "patch" | "head" | "options" | "any" | "all"
    )
}

fn rust_collect_verbs_in_expr(source: &str, node: tree_sitter::Node<'_>, out: &mut Vec<String>) {
    if node.kind() == "call_expression"
        && let Some(fun) = node.child_by_field_name("function")
    {
        let name = match fun.kind() {
            "identifier" => source.get(fun.byte_range()).unwrap_or(""),
            "scoped_identifier" => fun
                .child_by_field_name("name")
                .and_then(|n| source.get(n.byte_range()))
                .unwrap_or(""),
            "field_expression" => fun
                .child_by_field_name("field")
                .and_then(|n| source.get(n.byte_range()))
                .unwrap_or(""),
            _ => "",
        };
        if rust_is_http_verb(name) {
            let verb = if name == "any" {
                "ALL".to_string()
            } else {
                name.to_uppercase()
            };
            if !out.contains(&verb) {
                out.push(verb);
            }
        }
    }
    let mut c = node.walk();
    for ch in node.named_children(&mut c) {
        rust_collect_verbs_in_expr(source, ch, out);
    }
}

fn rust_extract_first_string_arg(source: &str, args: tree_sitter::Node<'_>) -> Option<String> {
    let mut c = args.walk();
    let first = args.named_children(&mut c).next()?;
    if matches!(first.kind(), "string_literal" | "raw_string_literal") {
        rust_unquote_str(source.get(first.byte_range())?)
    } else {
        None
    }
}

fn rust_router_chain_prefix(
    source: &str,
    node: tree_sitter::Node<'_>,
    router_vars: &HashMap<String, Option<String>>,
) -> Option<Option<String>> {
    match node.kind() {
        "parenthesized_expression" => {
            let mut c = node.walk();
            let inner = node.named_children(&mut c).next()?;
            rust_router_chain_prefix(source, inner, router_vars)
        }
        "identifier" => {
            let name = source.get(node.byte_range())?;
            if let Some(p) = router_vars.get(name) {
                return Some(p.clone());
            }
            if matches!(
                name,
                "app" | "router" | "routes" | "api" | "server" | "scope" | "cfg"
            ) || name.ends_with("_router")
                || name.ends_with("_routes")
            {
                return Some(None);
            }
            None
        }
        "call_expression" => {
            let fun = node.child_by_field_name("function")?;
            match fun.kind() {
                "scoped_identifier" => {
                    let full = source.get(fun.byte_range())?;
                    if matches!(
                        full,
                        "Router::new"
                            | "axum::Router::new"
                            | "App::new"
                            | "Route::new"
                            | "poem::Route::new"
                            | "tide::new"
                    ) {
                        return Some(None);
                    }
                    if full.ends_with("::scope")
                        || full == "scope"
                        || full.ends_with("::resource")
                    {
                        let pfx = node
                            .child_by_field_name("arguments")
                            .and_then(|a| rust_extract_first_string_arg(source, a))
                            .filter(|s| is_valid_route_path(s));
                        return Some(pfx);
                    }
                    None
                }
                "field_expression" => {
                    let recv = fun.child_by_field_name("value")?;
                    let method = source.get(fun.child_by_field_name("field")?.byte_range())?;
                    let base = rust_router_chain_prefix(source, recv, router_vars)?;
                    if matches!(method, "at" | "scope")
                        && let Some(arg) = node
                            .child_by_field_name("arguments")
                            .and_then(|a| rust_extract_first_string_arg(source, a))
                        && is_valid_route_path(&arg)
                    {
                        let combined = match base {
                            Some(bp) => join_route_parts(&[bp.as_str(), arg.as_str()]),
                            None => arg,
                        };
                        return Some(Some(combined));
                    }
                    Some(base)
                }
                _ => None,
            }
        }
        _ => None,
    }
}

fn rust_syntax_hits(source: &str, mode: Mode, hits: &mut Vec<FrameworkHit>) {
    let mut parser = tree_sitter::Parser::new();
    if parser
        .set_language(&tree_sitter_rust::LANGUAGE.into())
        .is_err()
    {
        return;
    }
    let Some(tree) = parser.parse(source, None) else {
        return;
    };
    let line_index = LineIndex::new(source);
    let mut prefixes: Vec<String> = Vec::new();
    let mut router_vars: HashMap<String, Option<String>> = HashMap::new();

    #[allow(clippy::too_many_arguments)]
    fn walk_node(
        source: &str,
        node: tree_sitter::Node<'_>,
        mode: Mode,
        line_index: &LineIndex<'_>,
        prefixes: &mut Vec<String>,
        router_vars: &mut HashMap<String, Option<String>>,
        hits: &mut Vec<FrameworkHit>,
    ) {
        let mut add = |byte_offset: usize, label: String, score_boost: i32| {
            let (line, _) = line_index.line_col_utf16(byte_offset);
            hits.push(FrameworkHit {
                line: line + 1,
                label,
                score_boost,
            });
        };

        match node.kind() {
            "attribute_item" => {
                let raw = source.get(node.byte_range()).unwrap_or("");
                match mode {
                    Mode::Routes => {
                        // Actix-web / Rocket / Poem attributes: `#[get("/users")]`, `#[actix_web::post("/items")]`, `#[route("/x", method = "PUT")]`
                        if let Some(caps) = re!(
                            r#"^#\[\s*(?:[\w:]+::)?(get|post|put|delete|patch|head|options|route)\s*\(\s*r?#?"([^"]{1,200})""#
                        )
                        .captures(raw)
                        {
                            let attr = &caps[1];
                            let path = &caps[2];
                            if is_valid_route_path(path) {
                                let verb = if attr == "route" {
                                    re!(r#"method\s*=\s*"([A-Za-z]+)""#)
                                        .captures(raw)
                                        .map(|m| m[1].to_uppercase())
                                        .unwrap_or_else(|| "ALL".to_string())
                                } else {
                                    attr.to_uppercase()
                                };
                                add(node.start_byte(), format!("route {verb} {path}"), 45);
                            }
                        }
                    }
                    Mode::Architecture => {
                        let compact: String = raw.chars().filter(|c| !c.is_whitespace()).collect();
                        if compact.contains("::main]")
                            || compact.contains("::main(")
                            || compact.contains("::launch]")
                            || compact.contains("::launch(")
                        {
                            let label = compact
                                .trim_start_matches("#[")
                                .trim_end_matches(']')
                                .split('(')
                                .next()
                                .unwrap_or("main");
                            add(node.start_byte(), format!("rust entrypoint #[{label}]"), 42);
                        } else if compact == "#[napi]"
                            || compact.starts_with("#[napi(")
                            || compact.starts_with("#[napi_derive::napi")
                            || compact.starts_with("#[wasm_bindgen")
                            || compact.starts_with("#[pyfunction")
                            || compact.starts_with("#[pyclass")
                            || compact.starts_with("#[pymodule")
                        {
                            let label = compact
                                .trim_start_matches("#[")
                                .trim_end_matches(']')
                                .split('(')
                                .next()
                                .unwrap_or("ffi");
                            add(node.start_byte(), format!("rust ffi #[{label}]"), 40);
                        } else if compact.starts_with("#[tauri::command") {
                            add(node.start_byte(), "tauri command".to_string(), 42);
                        } else if compact.starts_with("#[proc_macro") {
                            let label = compact
                                .trim_start_matches("#[")
                                .trim_end_matches(']')
                                .split('(')
                                .next()
                                .unwrap_or("proc_macro");
                            add(node.start_byte(), format!("rust proc-macro #[{label}]"), 40);
                        } else if compact.starts_with("#[derive(")
                            && (re!(r"\bParser\b").is_match(raw)
                                || re!(r"\bSubcommand\b").is_match(raw))
                        {
                            add(node.start_byte(), "rust cli clap".to_string(), 38);
                        }
                    }
                    Mode::Error => {
                        if raw.trim_start().starts_with("#[error(") {
                            add(node.start_byte(), "error origin".to_string(), 34);
                        }
                    }
                }
                return;
            }
            "let_declaration" if mode == Mode::Routes => {
                if let Some(pat) = node.child_by_field_name("pattern")
                    && let Some(val) = node.child_by_field_name("value")
                {
                    let var_name = source
                        .get(pat.byte_range())
                        .unwrap_or("")
                        .trim()
                        .trim_start_matches("mut ")
                        .trim();
                    if !var_name.is_empty()
                        && var_name.chars().all(|c| c.is_alphanumeric() || c == '_')
                        && let Some(pfx) = rust_router_chain_prefix(source, val, router_vars)
                    {
                        router_vars.insert(var_name.to_string(), pfx);
                    }
                }
            }
            "call_expression" => match mode {
                Mode::Routes => {
                    if let Some(fun) = node.child_by_field_name("function")
                        && fun.kind() == "field_expression"
                        && let Some(recv) = fun.child_by_field_name("value")
                        && let Some(field) = fun.child_by_field_name("field")
                    {
                        let method = source.get(field.byte_range()).unwrap_or("");
                        if let Some(chain_prefix) =
                            rust_router_chain_prefix(source, recv, router_vars)
                            && let Some(args) = node.child_by_field_name("arguments")
                        {
                            if matches!(method, "nest" | "nest_service" | "mount")
                                && let Some(group_path) =
                                    rust_extract_first_string_arg(source, args)
                                && is_valid_route_path(&group_path)
                            {
                                // Walk receiver outside new prefix, then arguments inside it.
                                walk_node(source, recv, mode, line_index, prefixes, router_vars, hits);
                                let mut pushed = 0usize;
                                if let Some(cp) = chain_prefix {
                                    prefixes.push(cp);
                                    pushed += 1;
                                }
                                prefixes.push(group_path.clone());
                                pushed += 1;
                                if method == "mount" || method == "nest_service" {
                                    let parts: Vec<&str> =
                                        prefixes.iter().map(|s| s.as_str()).collect();
                                    let full = join_route_parts(&parts);
                                    let (line, _) = line_index.line_col_utf16(field.start_byte());
                                    hits.push(FrameworkHit {
                                        line: line + 1,
                                        label: format!("route ALL {full}"),
                                        score_boost: 45,
                                    });
                                }
                                let mut ac = args.walk();
                                for a in args.named_children(&mut ac) {
                                    walk_node(source, a, mode, line_index, prefixes, router_vars, hits);
                                }
                                for _ in 0..pushed {
                                    prefixes.pop();
                                }
                                return;
                            }
                            if matches!(method, "route" | "route_service" | "at")
                                && let Some(route_path) =
                                    rust_extract_first_string_arg(source, args)
                                && is_valid_route_path(&route_path)
                            {
                                let mut verbs = Vec::new();
                                let mut ac = args.walk();
                                for a in args.named_children(&mut ac).skip(1) {
                                    rust_collect_verbs_in_expr(source, a, &mut verbs);
                                }
                                if verbs.is_empty() {
                                    verbs.push("ALL".to_string());
                                }
                                let mut parts: Vec<&str> =
                                    prefixes.iter().map(|s| s.as_str()).collect();
                                if let Some(cp) = chain_prefix.as_deref() {
                                    parts.push(cp);
                                }
                                parts.push(route_path.as_str());
                                let full_path = join_route_parts(&parts);
                                for v in verbs {
                                    add(
                                        field.start_byte(),
                                        format!("route {v} {full_path}"),
                                        45,
                                    );
                                }
                            } else if rust_is_http_verb(method) {
                                // e.g. `app.at("/users").get(handler)` or `router.get("/users", handler)`
                                let arg_path = rust_extract_first_string_arg(source, args)
                                    .filter(|p| is_valid_route_path(p));
                                if arg_path.is_some() || chain_prefix.is_some() {
                                    let mut parts: Vec<&str> =
                                        prefixes.iter().map(|s| s.as_str()).collect();
                                    if let Some(cp) = chain_prefix.as_deref() {
                                        parts.push(cp);
                                    }
                                    if let Some(ap) = arg_path.as_deref() {
                                        parts.push(ap);
                                    }
                                    let full_path = join_route_parts(&parts);
                                    let verb = if method == "any" {
                                        "ALL".to_string()
                                    } else {
                                        method.to_uppercase()
                                    };
                                    add(
                                        field.start_byte(),
                                        format!("route {verb} {full_path}"),
                                        45,
                                    );
                                }
                            }
                        }
                    }
                }
                Mode::Error => {
                    if let Some(fun) = node.child_by_field_name("function") {
                        let fname = match fun.kind() {
                            "identifier" => source.get(fun.byte_range()).unwrap_or(""),
                            "scoped_identifier" => fun
                                .child_by_field_name("name")
                                .and_then(|n| source.get(n.byte_range()))
                                .unwrap_or(""),
                            _ => "",
                        };
                        if fname == "Err" {
                            add(node.start_byte(), "error origin".to_string(), 36);
                        }
                    }
                }
                Mode::Architecture => {}
            },
            "macro_invocation" if mode == Mode::Error => {
                if let Some(mac) = node.child_by_field_name("macro") {
                    let mname = match mac.kind() {
                        "identifier" => source.get(mac.byte_range()).unwrap_or(""),
                        "scoped_identifier" => mac
                            .child_by_field_name("name")
                            .and_then(|n| source.get(n.byte_range()))
                            .unwrap_or(""),
                        _ => "",
                    };
                    if matches!(
                        mname,
                        "panic"
                            | "unreachable"
                            | "unimplemented"
                            | "todo"
                            | "bail"
                            | "ensure"
                            | "anyhow"
                    ) {
                        add(node.start_byte(), "error origin".to_string(), 36);
                    }
                }
            }
            _ => {}
        }

        let mut c = node.walk();
        for ch in node.named_children(&mut c) {
            walk_node(source, ch, mode, line_index, prefixes, router_vars, hits);
        }
    }

    walk_node(
        source,
        tree.root_node(),
        mode,
        &line_index,
        &mut prefixes,
        &mut router_vars,
        hits,
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_ts_routes_and_ignores_strings() {
        let lines: Vec<String> = vec![
            r#"const fake = "app.get('/fake', handler)";"#.into(),
            "app.get(\n  '/users',\n  handler,\n)".into(),
            "export function useAuth() { return true }".into(),
        ];
        let hits = detect_framework_hits("src/server.ts", &lines, "routes");
        assert!(hits.iter().any(|h| h.label == "route GET /users"));
        assert!(hits.iter().any(|h| h.label == "react hook useAuth"));
        assert!(!hits.iter().any(|h| h.label.contains("/fake")));
    }

    #[test]
    fn detects_elysia_and_hono_fluent_route_chains() {
        let lines: Vec<String> = vec![
            "export const authRoutes = new Elysia({ prefix: '/api/auth' })".into(),
            "  .get('/login', handleLogin)".into(),
            "  .post('/logout', handleLogout)".into(),
            "  .group('/admin', (app) => app.patch('/users/:id', updateUser));".into(),
            "const v1 = new Hono().basePath('/v1').delete('/items/:id', delItem);".into(),
        ];
        let hits = detect_framework_hits("src/dashboard/routes/api/auth.ts", &lines, "routes");
        assert!(hits.iter().any(|h| h.label == "route GET /api/auth/login" && h.line == 2));
        assert!(hits.iter().any(|h| h.label == "route POST /api/auth/logout" && h.line == 3));
        assert!(hits.iter().any(|h| h.label == "route PATCH /api/auth/admin/users/:id" && h.line == 4));
        assert!(hits.iter().any(|h| h.label == "route DELETE /v1/items/:id" && h.line == 5));
        assert!(hits.iter().all(|h| h.score_boost >= 45));
    }

    #[test]
    fn detects_local_elysia_vars_typed_params_and_route_objects() {
        let lines: Vec<String> = vec![
            "const auth = new Elysia({ prefix: '/api/auth' });".into(),
            "auth.get('/me', getMe);".into(),
            "export function registerDashboard(dashboard: Elysia) {".into(),
            "  dashboard.post('/api/settings', saveSettings);".into(),
            "  dashboard.route({ method: 'PUT', url: '/api/theme' });".into(),
            "}".into(),
        ];
        let hits = detect_framework_hits("src/dashboard/routes/api/auth.ts", &lines, "routes");
        assert!(hits.iter().any(|h| h.label == "route GET /api/auth/me" && h.line == 2));
        assert!(hits.iter().any(|h| h.label == "route POST /api/settings" && h.line == 4));
        assert!(hits.iter().any(|h| h.label == "route PUT /api/theme" && h.line == 5));
    }

    #[test]
    fn detects_ts_errors_and_architecture() {
        let lines: Vec<String> = vec![
            "export const p = Plugin.define({ id: 'x' })".into(),
            "function fail() { throw new RangeError('bad'); }".into(),
            "const r = () => Promise.reject(new Error('nope'));".into(),
        ];
        let arch = detect_framework_hits("src/index.ts", &lines, "architecture");
        assert_eq!(arch.len(), 1);
        assert_eq!(arch[0].label, "opencode Plugin.define");

        let errs = detect_framework_hits("src/index.ts", &lines, "error");
        assert_eq!(errs.len(), 4); // throw, new RangeError, Promise.reject, new Error
    }

    #[test]
    fn detects_luau_and_gdscript_errors() {
        let luau_lines: Vec<String> = vec![
            "-- error('commented')".into(),
            "local msg = \"error('in string')\"".into(),
            "error('invalid target')".into(),
        ];
        let luau_errs = detect_framework_hits("src/Combat.luau", &luau_lines, "error");
        assert_eq!(luau_errs.len(), 1);
        assert_eq!(luau_errs[0].line, 3);

        let gd_lines: Vec<String> = vec![
            "# push_error('commented')".into(),
            "push_error('missing node')".into(),
            "printerr('fatal')".into(),
        ];
        let gd_errs = detect_framework_hits("scripts/player.gd", &gd_lines, "error");
        assert_eq!(gd_errs.len(), 2);
        assert_eq!(gd_errs[0].line, 2);
        assert_eq!(gd_errs[1].line, 3);
    }

    #[test]
    fn detects_rust_axum_actix_routes_architecture_and_errors() {
        let route_src = r#"
// Router::new().route("/commented", get(fake))
const FAKE: &str = "Router::new().route(\"/in-string\", get(fake))";

#[actix_web::get("/health")]
async fn health() {}

#[route("/items/{id}", method = "PATCH")]
async fn patch_item() {}

fn build_router() -> Router {
    Router::new()
        .route("/users", get(list_users).post(create_user))
        .nest(
            "/api/v1",
            Router::new().route("/orders/:id", delete(del_order)),
        )
}
"#;
        let route_lines: Vec<String> = route_src.lines().map(String::from).collect();
        let routes = detect_framework_hits("src/routes.rs", &route_lines, "routes");
        assert!(routes.iter().any(|h| h.label == "route GET /health"));
        assert!(routes.iter().any(|h| h.label == "route PATCH /items/{id}"));
        assert!(routes.iter().any(|h| h.label == "route GET /users"));
        assert!(routes.iter().any(|h| h.label == "route POST /users"));
        assert!(routes.iter().any(|h| h.label == "route DELETE /api/v1/orders/:id"));
        assert!(!routes.iter().any(|h| h.label.contains("commented") || h.label.contains("in-string")));

        let arch_src = r#"
#[tokio::main]
async fn main() {}

#[napi]
pub fn analyze() {}

#[tauri::command]
fn open_file() {}

#[derive(Parser)]
struct Cli {}
"#;
        let arch_lines: Vec<String> = arch_src.lines().map(String::from).collect();
        let arch = detect_framework_hits("src/main.rs", &arch_lines, "architecture");
        assert!(arch.iter().any(|h| h.label == "rust entrypoint #[tokio::main]"));
        assert!(arch.iter().any(|h| h.label == "rust ffi #[napi]"));
        assert!(arch.iter().any(|h| h.label == "tauri command"));
        assert!(arch.iter().any(|h| h.label == "rust cli clap"));

        let err_src = r#"
#[derive(thiserror::Error, Debug)]
enum MyErr {
    #[error("bad input")]
    Bad,
}
fn check(res: Result<(), MyErr>) -> Result<(), MyErr> {
    match res {
        Ok(()) => {}
        Err(_) => bail!("failed"),
    }
    if false {
        return Err(MyErr::Bad);
    }
    Ok(())
}
"#;
        let err_lines: Vec<String> = err_src.lines().map(String::from).collect();
        let errs = detect_framework_hits("src/err.rs", &err_lines, "error");
        // Line 4: #[error("bad input")], Line 10: bail!, Line 13: Err(MyErr::Bad)
        // Must NOT match `Err(_)` pattern on line 10 as a second Err call!
        assert_eq!(errs.len(), 3, "errs={errs:?}");
    }
}
