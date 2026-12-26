use super::{MemberObj, TSType, TSTypeName, unwrap_callee};
use crate::scan::GraphFile;
use oxc_ast::{AstKind, ast::*};
use oxc_semantic::{Semantic, SymbolId};
use oxc_syntax::reference::ReferenceId;
use std::collections::HashMap;

pub(super) enum Target {
    Instance(String, bool),
    Factory(String),
    Static,
}

pub(super) struct Receivers<'s, 'a> {
    pub(super) events: HashMap<u32, crate::scan::EventInfo>,
    semantic: &'s Semantic<'a>,
    fields: HashMap<(String, bool, String), String>,
    methods: HashMap<(String, bool), usize>,
    static_returns: HashMap<(String, String), String>,
}

impl<'s, 'a> Receivers<'s, 'a> {
    pub(super) fn new(
        semantic: &'s Semantic<'a>,
        defs: &HashMap<u32, usize>,
        aliases: &HashMap<String, Vec<String>>,
        top_level_decls: &[usize],
        decls: &[crate::scan::DeclEntry],
        graph: &mut GraphFile,
    ) -> Self {
        let mut this = Self {
            events: HashMap::new(),
            semantic,
            fields: HashMap::new(),
            methods: HashMap::new(),
            static_returns: HashMap::new(),
        };
        for (idx, sym) in graph.symbols.iter().enumerate() {
            if let Some(is_static) = sym.static_member {
                let name = sym.name.split('@').next().unwrap_or(&sym.name);
                this.methods
                    .entry((name.to_string(), is_static))
                    .or_insert(idx);
            }
        }
        let exported_top: std::collections::HashSet<&str> = top_level_decls
            .iter()
            .filter_map(|&idx| {
                let d = &decls[idx].decl;
                d.exported.then_some(d.name.as_str())
            })
            .collect();
        let mut top_instances: Vec<(String, String)> = Vec::new();
        for node in semantic.nodes().iter() {
            match node.kind() {
                AstKind::CallExpression(call) if this.events.len() < 1024 => {
                    if let Some((position, event)) = super::events::extract(semantic, call) {
                        this.events.insert(position, event);
                    }
                }
                AstKind::ObjectExpression(obj) if graph.providers.len() < 256 => {
                    let mut token = None;
                    let mut implementation = None;
                    for item in &obj.properties {
                        let ObjectPropertyKind::ObjectProperty(prop) = item else {
                            continue;
                        };
                        let PropertyKey::StaticIdentifier(key) = &prop.key else {
                            continue;
                        };
                        let Expression::Identifier(value) = &prop.value else {
                            continue;
                        };
                        let name = || {
                            this.symbol(value.reference_id())
                                .and_then(|s| this.module_name(s))
                        };
                        match key.name.as_str() {
                            "provide" => token = name(),
                            "useClass" => implementation = name(),
                            _ => {}
                        }
                    }
                    if let (Some(a), Some(b)) = (token, implementation) {
                        graph.providers.push((a, b));
                    }
                }
                AstKind::Class(c) => {
                    let Some(id) = &c.id else { continue };
                    for element in &c.body.body {
                        match element {
                            ClassElement::MethodDefinition(m)
                                if m.kind == MethodDefinitionKind::Constructor =>
                            {
                                for p in &m.value.params.items {
                                    if (p.accessibility.is_some() || p.readonly || p.r#override)
                                        && let BindingPattern::BindingIdentifier(field) = &p.pattern
                                        && let Some(name) =
                                            this.annotation(p.type_annotation.as_deref())
                                    {
                                        this.fields.insert(
                                            (id.name.to_string(), false, field.name.to_string()),
                                            name,
                                        );
                                    }
                                }
                            }
                            ClassElement::MethodDefinition(m) => {
                                if let Some(idx) = defs.get(&m.span.start) {
                                    let ret = this.annotation(m.value.return_type.as_deref());
                                    if m.r#static
                                        && let Some(ref ret_cls) = ret
                                        && let PropertyKey::StaticIdentifier(method_id) = &m.key
                                    {
                                        this.static_returns.insert(
                                            (id.name.to_string(), method_id.name.to_string()),
                                            ret_cls.clone(),
                                        );
                                    }
                                    graph.symbols[*idx].return_type = ret;
                                }
                            }
                            ClassElement::PropertyDefinition(p) => {
                                if let PropertyKey::StaticIdentifier(field) = &p.key
                                    && let Some(name) =
                                        this.annotation(p.type_annotation.as_deref())
                                {
                                    this.fields.insert(
                                        (id.name.to_string(), p.r#static, field.name.to_string()),
                                        name,
                                    );
                                }
                            }
                            _ => {}
                        }
                    }
                }
                AstKind::Function(f) => {
                    if let Some(idx) = defs.get(&f.span.start) {
                        graph.symbols[*idx].return_type = this.annotation(f.return_type.as_deref());
                    }
                }
                AstKind::ExportDefaultDeclaration(ed) if graph.instances.len() < 256 => {
                    if let Some(expr) = ed.declaration.as_expression()
                        && let Some(cls) = this.instance_expr(expr)
                    {
                        graph.instances.push(("default".to_string(), cls));
                    }
                }
                AstKind::VariableDeclarator(v) => {
                    if graph.providers.len() < 256
                        && let Some(Expression::NewExpression(n)) = &v.init
                        && let Expression::Identifier(id) = &n.callee
                        && let Some(token) = this.annotation(v.type_annotation.as_deref())
                        && let Some(Target::Instance(implementation, _)) =
                            this.constructed(id.reference_id())
                    {
                        graph.providers.push((token, implementation));
                    }
                    if let BindingPattern::BindingIdentifier(var_id) = &v.id
                        && let Some(sym) = var_id.symbol_id.get()
                        && this.module_name(sym).is_some()
                        && !semantic.scoping().symbol_is_mutated(sym)
                        && let Some(cls) = v
                            .init
                            .as_ref()
                            .and_then(|init| this.instance_expr(init))
                            .or_else(|| this.annotation(v.type_annotation.as_deref()))
                    {
                        top_instances.push((var_id.name.to_string(), cls));
                    }
                    if let Some(idx) = defs.get(&v.span.start) {
                        graph.symbols[*idx].return_type = this.function_result(v);
                    }
                }
                _ => {}
            }
        }
        for (var_name, cls) in top_instances {
            if graph.instances.len() >= 256 {
                break;
            }
            if exported_top.contains(var_name.as_str()) {
                graph.instances.push((var_name.clone(), cls.clone()));
            }
            if let Some(als) = aliases.get(&var_name) {
                for alias in als {
                    if graph.instances.len() >= 256 {
                        break;
                    }
                    if !graph.instances.iter().any(|(k, _)| k == alias) {
                        graph.instances.push((alias.clone(), cls.clone()));
                    }
                }
            }
        }
        this
    }

    pub(super) fn method(&self, name: &str, is_static: bool) -> Option<usize> {
        self.methods.get(&(name.to_string(), is_static)).copied()
    }

    fn symbol(&self, reference: ReferenceId) -> Option<SymbolId> {
        let scope = self.semantic.scoping();
        let sym = scope.get_reference(reference).symbol_id()?;
        (!scope.symbol_is_mutated(sym)).then_some(sym)
    }

    fn declaration(&self, sym: SymbolId) -> AstKind<'a> {
        self.semantic
            .nodes()
            .kind(self.semantic.scoping().symbol_declaration(sym))
    }

    fn module_name(&self, sym: SymbolId) -> Option<String> {
        let scope = self.semantic.scoping();
        (scope.symbol_scope_id(sym) == scope.root_scope_id())
            .then(|| scope.symbol_name(sym).to_string())
    }

    fn annotation(&self, ann: Option<&TSTypeAnnotation<'_>>) -> Option<String> {
        let mut ty = &ann?.type_annotation;
        for _ in 0..8 {
            match ty {
                TSType::TSParenthesizedType(p) => {
                    ty = &p.type_annotation;
                    continue;
                }
                TSType::TSUnionType(u) => {
                    let mut single = None;
                    for branch in &u.types {
                        if matches!(branch, TSType::TSUndefinedKeyword(_) | TSType::TSNullKeyword(_)) {
                            continue;
                        }
                        if single.is_some() {
                            return None;
                        }
                        single = Some(branch);
                    }
                    ty = single?;
                    continue;
                }
                _ => {}
            }
            let TSType::TSTypeReference(t) = ty else {
                return None;
            };
            let TSTypeName::IdentifierReference(id) = &t.type_name else {
                return None;
            };
            let Some(sym) = self.symbol(id.reference_id()) else {
                return Some(id.name.to_string());
            };
            match self.declaration(sym) {
                AstKind::TSTypeAliasDeclaration(alias) => ty = &alias.type_annotation,
                AstKind::Class(_)
                | AstKind::TSInterfaceDeclaration(_)
                | AstKind::ImportSpecifier(_)
                | AstKind::ImportDefaultSpecifier(_) => return self.module_name(sym),
                _ => return None,
            }
        }
        None
    }

    fn function_result(&self, v: &VariableDeclarator<'_>) -> Option<String> {
        match unwrap_callee(v.init.as_ref()?) {
            Expression::FunctionExpression(f) => self.annotation(f.return_type.as_deref()),
            Expression::ArrowFunctionExpression(f) => self.annotation(f.return_type.as_deref()),
            _ => None,
        }
    }

    fn instance_expr(&self, expr: &Expression<'_>) -> Option<String> {
        match unwrap_callee(expr) {
            Expression::NewExpression(n) => {
                let Expression::Identifier(id) = unwrap_callee(&n.callee) else {
                    return None;
                };
                let Target::Instance(cls, _) = self.constructed(id.reference_id())? else {
                    return None;
                };
                Some(cls)
            }
            Expression::CallExpression(c) => match unwrap_callee(&c.callee) {
                Expression::StaticMemberExpression(mem) => {
                    let Expression::Identifier(id) = unwrap_callee(&mem.object) else {
                        return None;
                    };
                    match self.static_factory(id.reference_id(), mem.property.name.as_str())? {
                        Target::Instance(cls, _) => Some(cls),
                        Target::Factory(spec) if mem.property.name.as_str() == "getInstance" => {
                            spec.split('.').next().map(|s| s.to_string())
                        }
                        _ => None,
                    }
                }
                _ => None,
            },
            _ => None,
        }
    }

    fn static_factory(&self, class_ref: ReferenceId, method: &str) -> Option<Target> {
        let sym = self.symbol(class_ref)?;
        match self.declaration(sym) {
            AstKind::Class(_) => {
                let cls = self.module_name(sym)?;
                if let Some(ret) = self.static_returns.get(&(cls.clone(), method.to_string())) {
                    return Some(Target::Instance(ret.clone(), true));
                }
                if method == "getInstance"
                    && self.methods.contains_key(&(format!("{cls}.{method}"), true))
                {
                    return Some(Target::Instance(cls, false));
                }
                None
            }
            AstKind::ImportSpecifier(_) | AstKind::ImportDefaultSpecifier(_) => {
                let cls = self.module_name(sym)?;
                Some(Target::Factory(format!("{cls}.{method}")))
            }
            _ => None,
        }
    }

    fn factory(&self, reference: ReferenceId) -> Option<Target> {
        let sym = self.symbol(reference)?;
        let name = match self.declaration(sym) {
            AstKind::Function(f) => self.annotation(f.return_type.as_deref())?,
            AstKind::VariableDeclarator(v) => self.function_result(v)?,
            AstKind::ImportSpecifier(_) | AstKind::ImportDefaultSpecifier(_) => {
                return self.module_name(sym).map(Target::Factory);
            }
            _ => return None,
        };
        Some(Target::Instance(name, true))
    }

    fn constructed(&self, reference: ReferenceId) -> Option<Target> {
        // Ambient constructors have syntax facts even without a declaration in this file.
        let binding = self.semantic.scoping().get_reference(reference);
        if binding.symbol_id().is_none()
            && let AstKind::IdentifierReference(id) = self.semantic.nodes().kind(binding.node_id())
        {
            return Some(Target::Instance(id.name.to_string(), false));
        }
        let sym = self.symbol(reference)?;
        match self.declaration(sym) {
            AstKind::Class(_)
            | AstKind::ImportSpecifier(_)
            | AstKind::ImportDefaultSpecifier(_) => {
                Some(Target::Instance(self.module_name(sym)?, false))
            }
            _ => None,
        }
    }

    pub(super) fn resolve(
        &self,
        obj: MemberObj,
        enclosing: Option<&(String, bool)>,
    ) -> Option<Target> {
        let mut reference = match obj {
            MemberObj::NewIdent(r) => return self.constructed(r),
            MemberObj::Factory(r) => return self.factory(r),
            MemberObj::StaticFactory(r, method) => return self.static_factory(r, &method),
            MemberObj::Field(field) => {
                let (class, is_static) = enclosing?;
                return Some(Target::Instance(
                    self.fields
                        .get(&(class.clone(), *is_static, field))?
                        .clone(),
                    true,
                ));
            }
            MemberObj::Ident(r) => r,
            _ => return None,
        };
        for depth in 0..8 {
            let sym = self.symbol(reference)?;
            match self.declaration(sym) {
                AstKind::VariableDeclarator(v)
                    if matches!(v.id, BindingPattern::BindingIdentifier(_)) =>
                {
                    if let Some(name) = self.annotation(v.type_annotation.as_deref()) {
                        return Some(Target::Instance(name, true));
                    }
                    match unwrap_callee(v.init.as_ref()?) {
                        Expression::Identifier(id) => reference = id.reference_id(),
                        Expression::NewExpression(n) => {
                            let Expression::Identifier(id) = unwrap_callee(&n.callee) else {
                                return None;
                            };
                            return self.constructed(id.reference_id());
                        }
                        Expression::CallExpression(c) => match unwrap_callee(&c.callee) {
                            Expression::Identifier(id) => {
                                if id.name == "require" {
                                    return Some(Target::Static);
                                }
                                return self.factory(id.reference_id());
                            }
                            Expression::StaticMemberExpression(mem) => {
                                let Expression::Identifier(id) = unwrap_callee(&mem.object) else {
                                    return None;
                                };
                                return self.static_factory(
                                    id.reference_id(),
                                    mem.property.name.as_str(),
                                );
                            }
                            _ => return None,
                        },
                        _ => return None,
                    }
                }
                AstKind::FormalParameter(p)
                    if matches!(p.pattern, BindingPattern::BindingIdentifier(_)) =>
                {
                    return Some(Target::Instance(
                        self.annotation(p.type_annotation.as_deref())?,
                        true,
                    ));
                }
                AstKind::Class(_)
                | AstKind::ImportSpecifier(_)
                | AstKind::ImportDefaultSpecifier(_)
                | AstKind::ImportNamespaceSpecifier(_)
                    if depth == 0 =>
                {
                    self.module_name(sym)?;
                    return Some(Target::Static);
                }
                _ => return None,
            }
        }
        None
    }
}
