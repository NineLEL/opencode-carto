//! Extract only static evidence. Symbol offsets identify lexical bindings within a file.
use crate::utf16::LineIndex;
use oxc_allocator::Allocator;
use oxc_ast::{AstKind, ast::*};
use oxc_parser::Parser;
use oxc_semantic::{Semantic, SemanticBuilder};
use oxc_span::SourceType;
use serde_json::{Value, json};

fn literal<'a>(expr: &'a Expression<'_>) -> Option<&'a str> {
    let value = match expr {
        Expression::StringLiteral(s) => s.value.as_str()?,
        Expression::TemplateLiteral(t) if t.expressions.is_empty() => {
            t.quasis.first()?.value.cooked.as_ref()?.as_str()?
        }
        _ => return None,
    };
    (value.len() <= 512 && !value.chars().any(char::is_control)).then_some(value)
}

fn arg<'a>(c: &'a CallExpression<'_>, index: usize) -> Option<&'a Expression<'a>> {
    c.arguments.get(index)?.as_expression()
}

// Missing fields use defaults; dynamic keys, values and spreads invalidate inference.
fn option<'a>(expr: Option<&'a Expression<'_>>, key: &str, default: &'a str) -> Option<&'a str> {
    let Some(expr) = expr else {
        return Some(default);
    };
    let Expression::ObjectExpression(obj) = expr else {
        return None;
    };
    let mut value = Some(default);
    for prop in &obj.properties {
        let ObjectPropertyKind::ObjectProperty(p) = prop else {
            return None;
        };
        let name = match &p.key {
            PropertyKey::StaticIdentifier(id) => id.name.as_str(),
            PropertyKey::StringLiteral(s) => s.value.as_str()?,
            _ => return None,
        };
        if name == key {
            value = literal(&p.value);
        }
    }
    value
}

struct Unit<'a> {
    semantic: Semantic<'a>,
    lines: LineIndex<'a>,
}

impl Unit<'_> {
    fn binding(&self, id: &IdentifierReference<'_>) -> String {
        let scope = self.semantic.scoping();
        scope
            .get_reference(id.reference_id())
            .symbol_id()
            .map(|sym| scope.symbol_span(sym).start.to_string())
            .unwrap_or_else(|| format!("global:{}", id.name))
    }

    fn reference(&self, expr: &Expression<'_>) -> Option<String> {
        match expr {
            Expression::Identifier(id) => Some(self.binding(id)),
            _ => None,
        }
    }

    fn call(&self, c: &CallExpression<'_>) -> Option<Value> {
        let (line, col) = self.lines.line_col_utf16(c.span.start as usize);
        let (recv, method) = match &c.callee {
            Expression::Identifier(id) => (self.binding(id), ""),
            Expression::StaticMemberExpression(m) => {
                if let Expression::StaticMemberExpression(delegate) = &m.object {
                    let recv = self.reference(&delegate.object)?;
                    return Some(json!({
                        "recv":recv,"line":line+1,"col":col+1,
                        "delegate":delegate.property.name.as_str(),"method":m.property.name.as_str()
                    }));
                }
                (self.reference(&m.object)?, m.property.name.as_str())
            }
            _ => return None,
        };
        let first = arg(c, 0)?;
        let second = arg(c, 1);
        let mut fact = json!({"recv":recv,"line":line+1,"col":col+1,"method":method});
        if method == "listen" {
            if let Expression::NumericLiteral(port) = first {
                fact["port"] = json!(port.value);
                if let Some(host) = second.and_then(literal) {
                    fact["host"] = json!(host);
                }
            } else {
                return None;
            }
        } else if method == "register" {
            fact["child"] = json!(self.reference(first)?);
            fact["url"] = json!(option(second, "prefix", ""));
        } else if matches!(method, "use" | "route") && second.is_some() {
            fact["child"] = json!(self.reference(second?)?);
            fact["url"] = json!(literal(first));
        } else if method == "route"
            || method == "request"
            || (method.is_empty() && matches!(first, Expression::ObjectExpression(_)))
        {
            fact["url"] = json!(option(Some(first), "url", "")?);
            fact["verb"] = json!(option(
                Some(first),
                "method",
                if method == "route" { "" } else { "GET" }
            )?);
            fact["base"] = json!(option(Some(first), "baseURL", "")?);
        } else {
            if !matches!(
                method,
                "" | "get" | "put" | "post" | "delete" | "patch" | "head" | "options" | "all"
            ) {
                return None;
            }
            fact["url"] = json!(literal(first)?);
            fact["handler"] = json!(c.arguments.len() > 1);
            let config = if matches!(method, "post" | "put" | "patch") {
                2
            } else {
                1
            };
            if c.arguments.len() > config && arg(c, config).is_none() {
                return None;
            }
            if method.is_empty() {
                fact["verb"] = json!(option(second, "method", "GET")?);
            }
            fact["base"] = json!(option(arg(c, config), "baseURL", ""));
        }
        Some(fact)
    }

    fn initializer(&self, expr: &Expression<'_>) -> Option<Value> {
        match expr {
            Expression::Identifier(id) => Some(json!({"alias":self.binding(id)})),
            Expression::NewExpression(n) => Some(json!({"new":self.reference(&n.callee)?})),
            Expression::CallExpression(c) => match &c.callee {
                Expression::Identifier(id) => Some(json!({"factory":self.binding(id)})),
                Expression::StaticMemberExpression(m) => {
                    let name = m.property.name.as_str();
                    let base = match name {
                        "create" => option(arg(c, 0), "baseURL", "")?,
                        "Router" => "",
                        "basePath" => literal(arg(c, 0)?)?,
                        _ => return None,
                    };
                    let factory = match &m.object {
                        Expression::NewExpression(n) if name == "basePath" => {
                            self.reference(&n.callee)?
                        }
                        other => self.reference(other)?,
                    };
                    Some(json!({"factory":factory,"method":name,"base":base}))
                }
                _ => None,
            },
            _ => None,
        }
    }
}

fn export_name<'a>(n: &'a ModuleExportName<'_>) -> &'a str {
    match n {
        ModuleExportName::IdentifierName(i) => i.name.as_str(),
        ModuleExportName::IdentifierReference(i) => i.name.as_str(),
        ModuleExportName::StringLiteral(s) => s.value.as_str().unwrap_or(""),
    }
}

pub fn facts(file: &str, source: &str) -> Value {
    let allocator = Allocator::default();
    let ty = SourceType::from_path(file).unwrap_or_else(|_| SourceType::tsx());
    let parsed = Parser::new(&allocator, source, ty).parse();
    if !parsed.diagnostics.is_empty() {
        return Value::Null;
    }
    let unit = Unit {
        semantic: SemanticBuilder::new()
            .with_build_nodes(true)
            .build(&parsed.program)
            .semantic,
        lines: LineIndex::new(source),
    };
    let mut bindings = serde_json::Map::new();
    let mut exports = serde_json::Map::new();
    let mut calls = Vec::new();
    for stmt in &parsed.program.body {
        match stmt {
            Statement::ImportDeclaration(i) if !i.import_kind.is_type() => {
                for spec in i.specifiers.iter().flatten() {
                    let (id, name) = match spec {
                        ImportDeclarationSpecifier::ImportDefaultSpecifier(s) => {
                            (&s.local, "default")
                        }
                        ImportDeclarationSpecifier::ImportSpecifier(s)
                            if !s.import_kind.is_type() =>
                        {
                            (&s.local, export_name(&s.imported))
                        }
                        _ => continue,
                    };
                    bindings.insert(
                        id.span.start.to_string(),
                        json!({"source":i.source.value.as_str(),"name":name}),
                    );
                }
            }
            Statement::ExportDeclaration(e) => {
                let mut record = |id: &BindingIdentifier<'_>| {
                    exports.insert(id.name.to_string(), json!(id.span.start.to_string()));
                };
                match &e.declaration {
                    Declaration::FunctionDeclaration(f) if f.body.is_some() => {
                        if let Some(id) = &f.id {
                            record(id);
                        }
                    }
                    Declaration::VariableDeclaration(v) => {
                        for d in &v.declarations {
                            if let BindingPattern::BindingIdentifier(id) = &d.id {
                                record(id);
                            }
                        }
                    }
                    _ => {}
                }
            }
            Statement::ExportDefaultDeclaration(e) => {
                if let Some(Expression::Identifier(id)) = e.declaration.as_expression() {
                    exports.insert("default".into(), json!(unit.binding(id)));
                }
            }
            Statement::ExportNamedDeclaration(e) if !e.export_kind.is_type() => {
                for s in &e.specifiers {
                    if let ModuleExportName::IdentifierReference(id) = &s.local
                        && !s.export_kind.is_type()
                    {
                        exports
                            .insert(export_name(&s.exported).to_owned(), json!(unit.binding(id)));
                    }
                }
            }
            _ => {}
        }
    }
    for node in unit.semantic.nodes().iter() {
        match node.kind() {
            AstKind::VariableDeclaration(v) if v.kind == VariableDeclarationKind::Const => {
                for d in &v.declarations {
                    if let BindingPattern::BindingIdentifier(id) = &d.id
                        && let Some(init) = d.init.as_ref().and_then(|x| unit.initializer(x))
                    {
                        bindings.insert(id.span.start.to_string(), init);
                    }
                }
            }
            AstKind::CallExpression(c) => {
                if let Some(call) = unit.call(c) {
                    calls.push(call);
                }
            }
            _ => {}
        }
    }
    let lines: serde_json::Map<_, _> = exports
        .iter()
        .filter_map(|(name, offset)| {
            let pos = offset.as_str()?.parse().ok()?;
            Some((name.clone(), json!(unit.lines.line_col_utf16(pos).0 + 1)))
        })
        .collect();
    json!({"bindings":bindings,"exports":exports,"lines":lines,"calls":calls})
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn model_calls_preserve_shadowed_bindings() {
        let f = facts(
            "a.ts",
            "const db=new Client(); db.user.findMany(); function test(db:any){db.user.findMany()} // db.user.delete()",
        );
        let calls = f["calls"].as_array().unwrap();
        assert_eq!(calls.len(), 2);
        assert_eq!(calls[0]["delegate"], "user");
        assert_ne!(calls[0]["recv"], calls[1]["recv"]);
    }

    #[test]
    fn lexical_receiver_and_static_options() {
        let f = facts(
            "a.ts",
            "fetch('/one'); function f(fetch:any){fetch('/two',{method:'post'})} fetch(`/three/${id}`); fetch('/four',{...opts});",
        );
        let calls = f["calls"].as_array().unwrap();
        assert_eq!(calls.len(), 2);
        assert_eq!(calls[0]["recv"], "global:fetch");
        assert_ne!(calls[1]["recv"], "global:fetch");
        assert_eq!(calls[1]["verb"], "post");
    }
}
