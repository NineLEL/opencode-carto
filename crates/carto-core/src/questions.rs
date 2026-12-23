use crate::scan::GraphFile;
use regex::Regex;
use serde::Deserialize;
use serde_json::{Map, Value};
use std::sync::OnceLock;

macro_rules! re {
    ($pat:expr) => {{
        static RE: OnceLock<Regex> = OnceLock::new();
        RE.get_or_init(|| Regex::new($pat).expect("valid static regex"))
    }};
}

pub fn guidance(mode: Option<&str>) -> String {
    let task = "Find implementations, trace callers, explore unfamiliar code and assess change impact. Ask 'Who calls save?', 'Where is save defined?', 'How does run reach save?' or 'Who imports src/api.ts?' with query alone. Set scope to a known source folder if it includes all relevant files. Use targetFile to select a definition. For behavior, concurrency or cache questions, start with a narrow Carto trace, callers, usages or definitions query using exact symbols; do not start with a broad concept search or immediately read large source files. Keep bytes near 1024, follow NEXT with the same query and cursor only when needed, and report the relevant coordinates. Verify H results in source. The carto subagent can trace across files and return coordinates, relationships, confidence and gaps.";
    match mode {
        Some("passive") => task.to_string(),
        Some("preferred") => {
            format!("Start repository navigation here when user and project instructions allow. {task}")
        }
        _ => format!(
            "Use for symbol lookups, imports and call paths when user and project instructions allow. One query can replace several text searches and file reads with file:line evidence. {task}"
        ),
    }
}

fn strip_backticks_and_parens(text: &str) -> &str {
    let s = if text.len() >= 2 && text.starts_with('`') && text.ends_with('`') && !text[1..text.len() - 1].contains('`') {
        &text[1..text.len() - 1]
    } else {
        text
    };
    s.strip_suffix("()").unwrap_or(s)
}

fn symbol_name(text: &str) -> Option<String> {
    let name = strip_backticks_and_parens(text);
    if re!(r"^[\p{L}_$][\p{L}\p{M}\p{N}_$]*(?:\.[\p{L}_$][\p{L}\p{M}\p{N}_$]*)*$").is_match(name) {
        Some(name.to_string())
    } else {
        None
    }
}

fn module_name(text: &str) -> Option<String> {
    let s = if text.len() >= 2 && text.starts_with('`') && text.ends_with('`') && !text[1..text.len() - 1].contains('`') {
        &text[1..text.len() - 1]
    } else {
        text
    };
    let path = s.replace('\\', "/");
    let part_re = re!(r"^[\p{L}\p{N}\p{So}_@-][\p{L}\p{N}\p{M}\p{So}_@.-]*$");
    if !path.split('/').all(|part| part_re.is_match(part)) {
        return None;
    }
    if re!(r"(?i)\.[a-z0-9]+$").is_match(&path) {
        Some(path)
    } else {
        None
    }
}

fn normalize(query: &str) -> String {
    let trimmed = query.trim();
    let no_q = trimmed.strip_suffix('?').unwrap_or(trimmed).trim_end();
    re!(r"\s+").replace_all(no_q, " ").to_string()
}

fn in_scope(file: &str, scope: Option<&str>) -> bool {
    let Some(scope) = scope else {
        return true;
    };
    if scope.is_empty() {
        return true;
    }
    let norm = scope.replace('\\', "/");
    let folder = norm.trim_end_matches('/');
    !folder.is_empty() && (file == folder || file.starts_with(&format!("{folder}/")))
}

fn get_str<'a>(obj: &'a Map<String, Value>, key: &str) -> Option<&'a str> {
    obj.get(key).and_then(|v| v.as_str())
}

fn is_literal(obj: &Map<String, Value>) -> bool {
    obj.get("intent").is_some_and(|v| !v.is_null())
        || obj.get("strict").and_then(|v| v.as_bool()).unwrap_or(false)
        || get_str(obj, "match") == Some("exact")
}

pub fn needs_symbol(input: &Map<String, Value>) -> bool {
    if is_literal(input) {
        return false;
    }
    let query = get_str(input, "query").unwrap_or("");
    re!(r"(?i)^(?:(?:who|what) calls|what (?:changes|breaks) if I (?:change|rename)) (?:it|this|that|(?:this|that) (?:function|method|symbol))$")
        .is_match(&normalize(query))
}

pub fn interpret(input: &Map<String, Value>) -> Option<Map<String, Value>> {
    if is_literal(input) || needs_symbol(input) {
        return None;
    }
    let query = get_str(input, "query").unwrap_or("");
    let question = normalize(query);

    let reports: &[(&Regex, &str)] = &[
        (re!(r"(?i)^(?:what is affected by my changes|what do my changes affect)$"), "changed-impact"),
        (re!(r"(?i)^(?:which files changed|show (?:my |git )?changes)$"), "changes"),
        (re!(r"(?i)^(?:show|find|list) (?:the )?(?:project |repository )?(?:entry points|architecture)$"), "architecture"),
        (re!(r"(?i)^(?:show|list) (?:the )?(?:project |repository )?layout$"), "understand"),
        (re!(r"(?i)^(?:show|find|list) (?:all )?(?:api )?routes$"), "routes"),
        (re!(r"(?i)^(?:show|find|list) (?:all )?config(?:uration)? files$"), "config"),
        (re!(r"(?i)^(?:show|find|list) (?:all )?(?:public )?exports$"), "exports"),
        (re!(r"(?i)^(?:show|find|list) (?:all )?(?:import|dependency|module) cycles$"), "cycles"),
        (re!(r"(?i)^(?:show|find|list) (?:all )?unused functions$"), "unused"),
        (re!(r"(?i)^(?:show|find|list) (?:all )?unused exports$"), "unused-exports"),
        (re!(r"(?i)^(?:show|list) (?:the )?(?:module graph|module imports)$"), "modules"),
        (re!(r"(?i)^(?:show|draw) (?:the |a )?(?:module|dependency) diagram$"), "diagram"),
        (re!(r"(?i)^(?:show|list) (?:the )?module boundaries$"), "boundaries"),
        (re!(r"(?i)^show (?:the )?module health$"), "health"),
    ];

    for (pattern, intent) in reports {
        if pattern.is_match(&question) {
            let mut out = input.clone();
            out.insert("query".into(), Value::String("*".into()));
            out.insert("intent".into(), Value::String((*intent).into()));
            if *intent == "understand" && !out.get("zoom").is_some_and(|v| !v.is_null()) {
                out.insert("zoom".into(), Value::from(0));
            }
            return Some(out);
        }
    }

    if let Some(caps) = re!(r"(?i)^show (?:the )?history of (\S+) in (\S+)$").captures(&question) {
        let Some(sym) = symbol_name(&caps[1]) else {
            return None;
        };
        let Some(scope) = module_name(&caps[2]) else {
            return None;
        };
        if !in_scope(&scope, get_str(input, "scope")) {
            return None;
        }
        if let Some(tf) = get_str(input, "targetFile")
            && tf != scope
        {
            return None;
        }
        let mut out = input.clone();
        out.insert("intent".into(), Value::String("history".into()));
        out.insert("query".into(), Value::String(sym));
        out.insert("scope".into(), Value::String(scope));
        return Some(out);
    }

    let file_patterns: &[(&Regex, &str)] = &[
        (re!(r"(?i)^what does (\S+) import$"), "dependencies"),
        (re!(r"(?i)^(?:who|what) imports (\S+)$"), "dependents"),
        (re!(r"(?i)^what does (\S+) export$"), "exports"),
        (re!(r"(?i)^(?:show|list) (?:the )?exports (?:of|from) (\S+)$"), "exports"),
        (re!(r"(?i)^(?:show|find) files related to (\S+)$"), "related"),
    ];

    for (pattern, intent) in file_patterns {
        if let Some(caps) = pattern.captures(&question)
            && let Some(capture) = caps.get(1)
        {
            let Some(file) = module_name(capture.as_str()) else {
                return None;
            };
            if let Some(tf) = get_str(input, "targetFile")
                && tf != file
            {
                return None;
            }
            if *intent == "dependencies" || *intent == "exports" {
                if !in_scope(&file, get_str(input, "scope")) {
                    return None;
                }
                let mut out = input.clone();
                out.insert("query".into(), Value::String("*".into()));
                out.insert("intent".into(), Value::String((*intent).into()));
                out.insert("scope".into(), Value::String(file));
                return Some(out);
            }
            let mut out = input.clone();
            out.insert("query".into(), Value::String("*".into()));
            out.insert("intent".into(), Value::String((*intent).into()));
            out.insert("targetFile".into(), Value::String(file));
            return Some(out);
        }
    }

    if let Some(caps) = re!(r"(?i)^how does (\S+) flow through (\S+)$").captures(&question) {
        let Some(expression) = symbol_name(&caps[1]) else {
            return None;
        };
        let Some(sym) = symbol_name(&caps[2]) else {
            return None;
        };
        if expression.contains('.') || caps[1].contains('(') {
            return None;
        }
        if let Some(ex) = get_str(input, "expression")
            && ex != expression
        {
            return None;
        }
        let mut out = input.clone();
        out.insert("query".into(), Value::String(sym));
        out.insert("expression".into(), Value::String(expression));
        out.insert("intent".into(), Value::String("flow".into()));
        if !out.get("match").is_some_and(|v| !v.is_null()) {
            out.insert("match".into(), Value::String("exact".into()));
        }
        return Some(out);
    }

    if let Some(caps) =
        re!(r"(?i)^(?:show )?(?:the )?import path from (\S+) to (\S+)$").captures(&question)
    {
        let Some(source) = module_name(&caps[1]) else {
            return None;
        };
        let Some(destination) = module_name(&caps[2]) else {
            return None;
        };
        if get_str(input, "targetFile").is_some_and(|tf| tf != source)
            || get_str(input, "toFile").is_some_and(|tf| tf != destination)
            || get_str(input, "to").is_some_and(|t| t != destination)
        {
            return None;
        }
        let mut out = input.clone();
        out.insert("query".into(), Value::String(source.clone()));
        out.insert("targetFile".into(), Value::String(source));
        out.insert("toFile".into(), Value::String(destination));
        out.insert("intent".into(), Value::String("module-path".into()));
        return Some(out);
    }

    if let Some(caps) =
        re!(r"(?i)^how does (?:the|a|an) [\p{L}\p{N}_ -]+ reach (\S+)$").captures(&question)
        && get_str(input, "to").is_none()
        && get_str(input, "toFile").is_none()
        && get_str(input, "targetFile").is_none()
        && let Some(sym) = symbol_name(&caps[1])
    {
        let mut out = input.clone();
        out.insert("query".into(), Value::String(sym));
        out.insert("intent".into(), Value::String("trace".into()));
        if !out.get("match").is_some_and(|v| !v.is_null()) {
            out.insert("match".into(), Value::String("exact".into()));
        }
        return Some(out);
    }

    let path_caps = re!(r"(?i)^how does (\S+) reach (\S+)$")
        .captures(&question)
        .or_else(|| re!(r"(?i)^(?:show )?(?:the )?path from (\S+) to (\S+)$").captures(&question));
    if let Some(caps) = path_caps {
        let Some(sym) = symbol_name(&caps[1]) else {
            return None;
        };
        let Some(to) = symbol_name(&caps[2]) else {
            return None;
        };
        if get_str(input, "to").is_some_and(|t| t != to) {
            return None;
        }
        let mut out = input.clone();
        out.insert("query".into(), Value::String(sym));
        out.insert("to".into(), Value::String(to));
        out.insert("intent".into(), Value::String("path".into()));
        if !out.get("match").is_some_and(|v| !v.is_null()) {
            out.insert("match".into(), Value::String("exact".into()));
        }
        return Some(out);
    }

    let patterns: &[(&Regex, &str)] = &[
        (re!(r"(?i)^(?:find|show) references to (.+)$"), "references"),
        (re!(r"(?i)^show (?:the )?hierarchy of (.+)$"), "hierarchy"),
        (re!(r"(?i)^show (?:the )?call tree for (.+)$"), "call-tree"),
        (re!(r"(?i)^trace callers of (.+)$"), "trace"),
        (re!(r"(?i)^(?:which|what) tests (?:call|cover) (.+)$"), "tests"),
        (re!(r"(?i)^(?:what implements|find implementations of) (.+)$"), "implementations"),
        (re!(r"(?i)^where (?:can|should) I extend (.+)$"), "extend"),
        (re!(r"(?i)^where (?:can|should) I debug (.+)$"), "debug"),
        (re!(r"(?i)^(?:show|find) tests for (.+)$"), "test"),
        (re!(r"(?i)^where is (.+) (?:thrown|raised)$"), "error"),
        (re!(r"(?i)^(?:who|what) calls (.+)$"), "callers"),
        (re!(r"(?i)^what does (.+) call$"), "callees"),
        (re!(r"(?i)^(?:where is (.+) (?:defined|declared)|find (?:the )?definition of (.+))$"), "definitions"),
        (re!(r"(?i)^(?:where is (.+) used|find usages of (.+))$"), "usages"),
        (re!(r"(?i)^what (?:changes|breaks) if I (?:rename|change) (.+)$"), "impact"),
        (re!(r"(?i)^how does (.+) work$"), "concept"),
    ];

    for (pattern, intent) in patterns {
        let Some(caps) = pattern.captures(&question) else {
            continue;
        };
        let capture = caps
            .get(1)
            .or_else(|| caps.get(2))
            .map(|m| m.as_str())
            .unwrap_or("");
        if capture.is_empty() {
            continue;
        }
        if *intent == "concept" {
            let q = strip_backticks_and_parens(capture);
            if re!(r"^[\p{L}\p{N}_$ .-]+$").is_match(q) {
                let mut out = input.clone();
                out.insert("query".into(), Value::String(q.to_string()));
                out.insert("intent".into(), Value::String("concept".into()));
                return Some(out);
            }
            return None;
        }
        if let Some(sym) = symbol_name(capture) {
            let mut out = input.clone();
            out.insert("query".into(), Value::String(sym));
            out.insert("intent".into(), Value::String((*intent).into()));
            if !matches!(*intent, "error" | "test" | "extend" | "debug")
                && !out.get("match").is_some_and(|v| !v.is_null())
            {
                out.insert("match".into(), Value::String("exact".into()));
            }
            return Some(out);
        }
    }

    None
}

pub fn prepare_query(
    input: &Map<String, Value>,
    meta: Option<&Map<String, Value>>,
) -> Option<Map<String, Value>> {
    let mut cur = input.clone();
    let mut modified = false;
    if get_str(&cur, "scope") == Some(".") {
        cur.insert("scope".into(), Value::String(String::new()));
        modified = true;
    }
    if let Some(tf) = get_str(&cur, "targetFile")
        && tf.contains('\\')
    {
        cur.insert("targetFile".into(), Value::String(tf.replace('\\', "/")));
        modified = true;
    }
    if let Some(tf) = get_str(&cur, "toFile")
        && tf.contains('\\')
    {
        cur.insert("toFile".into(), Value::String(tf.replace('\\', "/")));
        modified = true;
    }
    let Some(meta) = meta else {
        return match interpret(&cur) {
            Some(rewritten) => Some(rewritten),
            None => modified.then_some(cur),
        };
    };
    if get_str(meta, "originalQuestion").is_none() {
        return modified.then_some(cur);
    }
    let scope_val = if cur.get("scope").is_some_and(|v| !v.is_null()) {
        interpret(&cur)
            .and_then(|m| m.get("scope").cloned())
            .or_else(|| cur.get("scope").cloned())
    } else {
        None
    };
    let meta_query = get_str(meta, "query").unwrap_or("").to_string();
    cur.insert("query".into(), Value::String(meta_query));
    match scope_val {
        Some(v) => {
            cur.insert("scope".into(), v);
        }
        None => {
            cur.remove("scope");
        }
    }
    Some(cur)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AmbiguityInput {
    pub query: String,
    pub intent: Option<String>,
    pub r#match: Option<String>,
    pub target_file: Option<String>,
    pub to: Option<String>,
    pub to_file: Option<String>,
    pub exported: Option<bool>,
    pub kind: Option<Vec<String>>,
}

pub fn ambiguity(files: &[GraphFile], input: &AmbiguityInput) -> Option<String> {
    let intent = input.intent.as_deref()?;
    if input.r#match.as_deref() != Some("exact")
        || !matches!(
            intent,
            "callers"
                | "callees"
                | "call-tree"
                | "path"
                | "trace"
                | "tests"
                | "references"
                | "impact"
        )
    {
        return None;
    }
    let multiple = |name: &str, file: Option<&str>, destination: bool| -> bool {
        if file.is_some_and(|f| !f.is_empty()) {
            return false;
        }
        let mut first: Option<&str> = None;
        let suffix = format!(".{name}");
        for f in files {
            let has_match = f.symbols.iter().any(|s| {
                (s.name == name || s.name.ends_with(&suffix))
                    && (destination || !input.exported.unwrap_or(false) || s.exported)
                    && (destination
                        || input.kind.as_ref().is_none_or(|ks| ks.is_empty())
                        || input.kind.as_ref().is_some_and(|ks| {
                            let sk = s.kind.as_deref().unwrap_or("function");
                            ks.iter().any(|k| k.to_lowercase() == sk)
                        }))
            });
            if !has_match {
                continue;
            }
            if let Some(prev) = first
                && prev != f.file
            {
                return true;
            }
            first = Some(&f.file);
        }
        false
    };

    let start = multiple(&input.query, input.target_file.as_deref(), false);
    let end = intent == "path"
        && input
            .to
            .as_deref()
            .is_some_and(|to| !to.is_empty() && multiple(to, input.to_file.as_deref(), true));
    if start || end {
        let which = if start && end {
            "targetFile and toFile"
        } else if start {
            "targetFile"
        } else {
            "toFile"
        };
        Some(format!("Multiple definitions; set {which}"))
    } else {
        None
    }
}

pub fn next_step(stop: &str, intent: Option<&str>) -> Option<&'static str> {
    match stop {
        "stale_cursor" | "invalid_cursor" => Some("Restart without cursor"),
        "invalid_stamp" => Some("Restart without since"),
        "missing_destination" => Some(if intent == Some("module-path") {
            "Specify toFile"
        } else {
            "Specify to"
        }),
        "file_required" => Some("Set scope to a file"),
        "partial" => Some("Narrow scope or check coverage with stats"),
        "no_matches" => Some(match intent {
            Some("path" | "module-path") => "Check endpoints, scope and depth",
            Some("callers" | "tests") => "Widen scope or try references",
            Some("changes" | "changed-impact") => "Check Git status and scope",
            _ => "Check spelling, scope and filters",
        }),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn interprets_common_questions() {
        let mut q = Map::new();
        q.insert("query".into(), Value::String("Who calls `save()`?".into()));
        let res = interpret(&q).unwrap();
        assert_eq!(res.get("intent").and_then(|v| v.as_str()), Some("callers"));
        assert_eq!(res.get("query").and_then(|v| v.as_str()), Some("save"));
        assert_eq!(res.get("match").and_then(|v| v.as_str()), Some("exact"));

        let mut literal = Map::new();
        literal.insert("query".into(), Value::String("map".into()));
        assert!(interpret(&literal).is_none());
    }
}
