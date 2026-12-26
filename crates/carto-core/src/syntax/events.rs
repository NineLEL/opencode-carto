use crate::scan::EventInfo;
use oxc_ast::{
    AstKind,
    ast::{Argument, CallExpression, Expression},
};
use oxc_semantic::Semantic;
use oxc_span::GetSpan;

use super::unwrap_callee;

/// Use the callback token for registrations, and the method token for dispatch.
/// This joins with the collector's already scoped owner and callback identities.
pub(super) fn extract(
    semantic: &Semantic<'_>,
    call: &CallExpression<'_>,
) -> Option<(u32, EventInfo)> {
    let Expression::StaticMemberExpression(member) = unwrap_callee(&call.callee) else {
        return None;
    };
    let listener = match member.property.name.as_str() {
        "on" | "once" | "addListener" | "addEventListener" => true,
        "emit" => false,
        _ => return None,
    };
    let Argument::StringLiteral(literal) = call.arguments.first()? else {
        return None;
    };
    let event = literal.value.as_str()?;
    if event.len() > 256 {
        return None;
    }
    let scope = semantic.scoping();
    let position = if listener {
        let callback = call.arguments.get(1)?.as_expression()?;
        let Expression::Identifier(id) = unwrap_callee(callback) else {
            return None;
        };
        let symbol = scope.get_reference(id.reference_id()).symbol_id()?;
        if scope.symbol_is_mutated(symbol) {
            return None;
        }
        id.span.start
    } else {
        member.property.span.start
    };
    let Expression::Identifier(id) = unwrap_callee(&member.object) else {
        return None;
    };
    let mut reference = id.reference_id();
    for _ in 0..8 {
        let symbol = scope.get_reference(reference).symbol_id()?;
        if scope.symbol_is_mutated(symbol) {
            return None;
        }
        let decl = semantic.nodes().kind(scope.symbol_declaration(symbol));
        if let AstKind::VariableDeclarator(v) = decl
            && matches!(v.id, oxc_ast::ast::BindingPattern::BindingIdentifier(_))
            && let Some(Expression::Identifier(alias)) = &v.init
        {
            reference = alias.reference_id();
            continue;
        }
        let imported = matches!(
            decl,
            AstKind::ImportSpecifier(_) | AstKind::ImportDefaultSpecifier(_)
        );
        let receiver = if scope.symbol_scope_id(symbol) == scope.root_scope_id() {
            scope.symbol_name(symbol).to_string()
        } else {
            format!("{}@{}", scope.symbol_name(symbol), decl.span().start)
        };
        return Some((
            position,
            EventInfo {
                receiver,
                event: event.into(),
                listener,
                imported: imported.then_some(true),
            },
        ));
    }
    None
}
