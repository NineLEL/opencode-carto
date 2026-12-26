use super::{ClassInfo, SyntaxCollector, TSTypeName};
use oxc_ast::ast::{PropertyKey, TSInterfaceDeclaration, TSSignature, TSType};

pub(super) fn name(ty: &TSTypeName<'_>) -> Option<String> {
    match ty {
        TSTypeName::IdentifierReference(id) => Some(id.name.to_string()),
        _ => None,
    }
}

pub(super) fn type_ref_name(ty: &TSType<'_>) -> Option<String> {
    match ty {
        TSType::TSTypeReference(t) => name(&t.type_name),
        TSType::TSParenthesizedType(p) => type_ref_name(&p.type_annotation),
        TSType::TSUnionType(u) => {
            let mut found = None;
            for branch in &u.types {
                if matches!(branch, TSType::TSUndefinedKeyword(_) | TSType::TSNullKeyword(_)) {
                    continue;
                }
                let candidate = type_ref_name(branch)?;
                if found.is_some() {
                    return None;
                }
                found = Some(candidate);
            }
            found
        }
        _ => None,
    }
}

impl SyntaxCollector<'_> {
    pub(super) fn interface(
        &mut self,
        i: &TSInterfaceDeclaration<'_>,
        exported: bool,
        default: bool,
    ) {
        let class = i.id.name.to_string();
        let exports = if default {
            vec!["default".into()]
        } else if exported {
            vec![class.clone()]
        } else {
            vec![]
        };
        let mut fields = Vec::new();
        for member in &i.body.body {
            if let TSSignature::TSPropertySignature(p) = member
                && let PropertyKey::StaticIdentifier(id) = &p.key
                && let Some(ann) = &p.type_annotation
                && !matches!(ann.type_annotation, TSType::TSFunctionType(_))
                && let Some(field_ty) = type_ref_name(&ann.type_annotation)
                && fields.len() < 64
            {
                fields.push((id.name.to_string(), field_ty));
            }
        }
        self.graph
            .classes
            .get_or_insert_with(Vec::new)
            .push(ClassInfo {
                name: class.clone(),
                exports,
                fields,
                parent: None,
                interface: Some(true),
                contracts: i
                    .extends
                    .iter()
                    .filter_map(|e| name(&e.type_name))
                    .collect(),
            });
        self.class_stack.push((class, None));
        for member in &i.body.body {
            if self.at_limit() {
                self.limited = true;
                break;
            }
            let (key, span) = match member {
                TSSignature::TSMethodSignature(m) => (&m.key, m.span),
                TSSignature::TSPropertySignature(p)
                    if p.type_annotation.as_ref().is_some_and(|a| {
                        matches!(a.type_annotation, TSType::TSFunctionType(_))
                    }) =>
                {
                    (&p.key, p.span)
                }
                _ => continue,
            };
            if let PropertyKey::StaticIdentifier(id) = key {
                self.declare(
                    id.name.to_string(),
                    "method",
                    true,
                    span,
                    span,
                    exported,
                    false,
                    false,
                    Some(false),
                    "<module>",
                    span.start,
                );
            }
        }
        self.class_stack.pop();
    }
}
