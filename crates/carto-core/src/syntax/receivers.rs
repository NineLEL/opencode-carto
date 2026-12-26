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
}

impl<'s, 'a> Receivers<'s, 'a> {
    pub(super) fn new(
        semantic: &'s Semantic<'a>,
        defs: &HashMap<u32, usize>,
        graph: &mut GraphFile,
    ) -> Self {
        let mut this = Self {
            events: HashMap::new(),
            semantic,
            fields: HashMap::new(),
            methods: HashMap::new(),
        };
        for (idx, sym) in graph.symbols.iter().enumerate() {
            if let Some(is_static) = sym.static_member {
                let name = sym.name.split('@').next().unwrap_or(&sym.name);
                this.methods
                    .entry((name.to_string(), is_static))
                    .or_insert(idx);
            }
        }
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
                    if let Some(idx) = defs.get(&v.span.start) {
                        graph.symbols[*idx].return_type = this.function_result(v);
                    }
                }
                _ => {}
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
            let TSType::TSTypeReference(t) = ty else {
                return None;
            };
            let TSTypeName::IdentifierReference(id) = &t.type_name else {
                return None;
            };
            let sym = self.symbol(id.reference_id())?;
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
                        Expression::CallExpression(c) => {
                            let Expression::Identifier(id) = unwrap_callee(&c.callee) else {
                                return None;
                            };
                            if id.name == "require" {
                                return Some(Target::Static);
                            }
                            return self.factory(id.reference_id());
                        }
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
