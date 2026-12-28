use super::*;
use tree_sitter::{Node, Parser};
pub(super) fn parse(file: &str, source: &str, lines: &[String]) -> Option<ParseResult> {
    let language = match file.rsplit('.').next()? {
        "py" => tree_sitter_python::LANGUAGE,
        "go" => tree_sitter_go::LANGUAGE,
        "rs" => tree_sitter_rust::LANGUAGE,
        _ => return None,
    };
    let mut parser = Parser::new();
    parser.set_language(&language.into()).ok()?;
    let tree = parser.parse(source, None)?;
    let root = tree.root_node();
    if root.has_error() {
        return None;
    }
    let mut result = scan_lines(file, lines, source);
    let mut calls = Vec::new();
    let mut cursor = root.walk();
    let mut owners: Vec<(usize, String)> = Vec::new();
    let mut visited = 0;
    let text = |n: Node<'_>| source.get(n.byte_range()).unwrap_or("");
    'walk: loop {
        let node = cursor.node();
        visited += 1;
        if visited > 250000 || calls.len() + result.decls.len() >= 16384 {
            result.incomplete = true;
            break;
        }
        while owners
            .last()
            .is_some_and(|(end, _)| *end <= node.start_byte())
        {
            owners.pop();
        }
        match node.kind() {
            "function_definition"
            | "function_item"
            | "function_declaration"
            | "method_declaration" => {
                if let Some(id) = node.child_by_field_name("name") {
                    owners.push((node.end_byte(), text(id).into()));
                }
            }
            "call" | "call_expression" => {
                if let Some(mut fun) = node.child_by_field_name("function") {
                    if fun.kind() == "generic_function" {
                        fun = fun.child_by_field_name("function").unwrap_or(fun);
                    }
                    let ident = fun
                        .child_by_field_name("attribute")
                        .or_else(|| fun.child_by_field_name("field"))
                        .or_else(|| fun.child_by_field_name("name"))
                        .unwrap_or(fun);
                    if matches!(
                        ident.kind(),
                        "identifier" | "field_identifier" | "type_identifier"
                    ) {
                        let pos = ident.start_position();
                        let col = byte_to_utf16(lines.get(pos.row)?, pos.column) + 1;
                        let receiver = if ident != fun {
                            Some(
                                fun.child_by_field_name("object")
                                    .or_else(|| fun.child_by_field_name("operand"))
                                    .or_else(|| fun.child_by_field_name("value"))
                                    .or_else(|| fun.child_by_field_name("path"))
                                    .map(text)
                                    .filter(|s| {
                                        s.len() < 128
                                            && s.chars().all(|c| c.is_alphanumeric() || c == '_')
                                    })
                                    .unwrap_or("?")
                                    .to_string(),
                            )
                        } else {
                            None
                        };
                        calls.push(CallInfo {
                            event: None,
                            factory: None,
                            annotated: None,
                            static_access: None,
                            class_name: None,
                            property_path: None,
                            name: text(ident).into(),
                            line: pos.row as u32 + 1,
                            col: col as u32,
                            owner: owners
                                .last()
                                .map(|(_, s)| s.clone())
                                .unwrap_or_else(|| "<module>".into()),
                            receiver,
                            local: None,
                            reference: None,
                            construct: None,
                        });
                    }
                }
            }
            _ => {}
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
    result.graph.calls = calls;
    Some(result)
}
#[test]
fn native_multiline_calls() {
    for (file, source) in [
        (
            "a.py",
            "def run():
    save(
        1
    )",
        ),
        (
            "a.go",
            "package a
func run(){ save(1) }
",
        ),
        ("a.rs", "fn run(){ save::<i32>(1); }"),
    ] {
        let parsed = parse(
            file,
            source,
            &source.lines().map(String::from).collect::<Vec<_>>(),
        )
        .unwrap();
        assert_eq!(parsed.graph.calls.len(), 1);
        assert_eq!(parsed.graph.calls[0].name, "save");
        assert_eq!(parsed.graph.calls[0].owner, "run");
    }
}
