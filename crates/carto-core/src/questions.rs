use crate::scan::GraphFile;
use regex::Regex;
use serde::Deserialize;
use serde_json::{Map, Value};
use std::collections::HashSet;
use std::sync::OnceLock;

macro_rules! re {
    ($pat:expr) => {{
        static RE: OnceLock<Regex> = OnceLock::new();
        RE.get_or_init(|| Regex::new($pat).expect("valid static regex"))
    }};
}

pub fn guidance(mode: Option<&str>) -> String {
    let task = "Find implementations, definitions, callers, usages, imports, call paths, and change impact in one resolved call (replaces repeated grep + read loops). Pass a plain question in query — e.g. 'Who calls save?', 'Where is save defined?', 'Where is save used?', 'How does run reach save?', 'Who imports src/api.ts?', or 'What breaks if I rename save?'. Bare text calls include 1 context line by default (set peek: 1..5 for more). Omit scope for the whole repo, or set targetFile to disambiguate a definition while keeping callers in scope. For behavior, concurrency or cache questions, start with a narrow Carto trace, callers, usages or definitions query using exact symbols and bytes near 1024; avoid broad concept searches or large reads. Follow NEXT with the same query and cursor only when needed. Verify H results in source. Delegate multi-file exploration and tracing to the carto subagent.";
    match mode {
        Some("passive") => task.to_string(),
        Some("preferred") => {
            format!("Start repository navigation here before grep, glob, or read when user and project instructions allow. {task}")
        }
        _ => format!(
            "Use before grep or read for symbol lookups, callers, imports, and call paths when user and project instructions allow. One query replaces several text searches and file reads with file:line evidence. {task}"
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
    re!(r"(?i)^(?:(?:who|what) (?:calls|invokes)|(?:(?:find|show|list) )?(?:all )?(?:callers|usages|uses|definition) of|what (?:changes|breaks|is affected) if I (?:change|rename|modify)|where is) (?:it|this|that|(?:this|that) (?:function|method|symbol))(?: (?:defined|declared|called|used|referenced))?$")
        .is_match(&normalize(query))
}

pub fn interpret(input: &Map<String, Value>) -> Option<Map<String, Value>> {
    if is_literal(input) || needs_symbol(input) {
        return None;
    }
    let query = get_str(input, "query").unwrap_or("");
    let question = normalize(query);

    let reports: &[(&Regex, &str)] = &[
        (re!(r"(?i)^(?:what is affected by my changes|what do my changes affect|(?:show )?(?:the )?(?:changed impact|impact of my changes))$"), "changed-impact"),
        (re!(r"(?i)^(?:(?:which|what) files changed|what changed|(?:show|list) (?:my |git )?(?:changes|changed files)|git changes|changed files)$"), "changes"),
        (re!(r"(?i)^(?:(?:show|find|list) (?:the )?(?:project |repo |repository )?(?:entry points|architecture)|(?:project |repo |repository )?entry points|(?:project |repo |repository )architecture)$"), "architecture"),
        (re!(r"(?i)^(?:(?:show|list) (?:the )?(?:project |repo |repository )?(?:layout|structure)|(?:project |repo |repository )(?:layout|structure))$"), "understand"),
        (re!(r"(?i)^(?:(?:show|find|list) (?:all )?(?:api |http )?routes|(?:api |http )routes)$"), "routes"),
        (re!(r"(?i)^(?:(?:show|find|list) )?(?:all )?config(?:uration)? files$"), "config"),
        (re!(r"(?i)^(?:(?:show|find|list) (?:all )?(?:public )?exports|public exports)$"), "exports"),
        (re!(r"(?i)^(?:(?:show|find|list) )?(?:all )?(?:(?:import|dependency|module) cycles|circular (?:imports|dependencies))$"), "cycles"),
        (re!(r"(?i)^(?:(?:show|find|list) )?(?:all )?(?:unused functions|dead code)$"), "unused"),
        (re!(r"(?i)^(?:(?:show|find|list) )?(?:all )?unused exports$"), "unused-exports"),
        (re!(r"(?i)^(?:(?:show|list) )?(?:the )?(?:module graph|module imports)$"), "modules"),
        (re!(r"(?i)^(?:(?:show|draw) )?(?:the |a )?(?:module|dependency) diagram$"), "diagram"),
        (re!(r"(?i)^(?:(?:show|list) )?(?:the )?module boundaries$"), "boundaries"),
        (re!(r"(?i)^(?:show )?(?:the )?module health$"), "health"),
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

    if let Some(caps) =
        re!(r"(?i)^(?:show )?(?:the )?(?:git )?history of (\S+) in (\S+)$").captures(&question)
    {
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
        (re!(r"(?i)^(?:(?:show|list|find) )?(?:the )?(?:imports|dependencies|deps) (?:of|in|for) (\S+)$"), "dependencies"),
        (re!(r"(?i)^(?:who|what) (?:imports|depends on) (\S+)$"), "dependents"),
        (re!(r"(?i)^(?:(?:show|list|find) )?(?:all )?(?:importers|dependents|consumers) of (\S+)$"), "dependents"),
        (re!(r"(?i)^files importing (\S+)$"), "dependents"),
        (re!(r"(?i)^what does (\S+) export$"), "exports"),
        (re!(r"(?i)^(?:(?:show|list|find) )?(?:the )?(?:public )?exports (?:of|from|in) (\S+)$"), "exports"),
        (re!(r"(?i)^(?:(?:show|find|list) )?(?:files related to|related files (?:for|to)|companions of) (\S+)$"), "related"),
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
        (re!(r"(?i)^(?:(?:show|assemble|gather) (?:the )?context for (.+)|investigate (.+)|how does (.+) work end.to.end)$"), "context"),
        (re!(r"(?i)^(?:(?:find|show|list) )?(?:all )?(?:references|refs) (?:to|for) (.+)$"), "references"),
        (re!(r"(?i)^(?:(?:show|find) )?(?:the )?(?:(?:class|type) )?(?:hierarchy|inheritance) of (.+)$"), "hierarchy"),
        (re!(r"(?i)^(?:(?:show|find) )?(?:the )?(?:call tree (?:for|of)|downstream calls (?:of|from)) (.+)$"), "call-tree"),
        (re!(r"(?i)^(?:trace callers of|upstream callers of|call chain (?:to|for|of)|trace) (.+)$"), "trace"),
        (re!(r"(?i)^(?:(?:which|what) tests (?:call|cover) (.+)|tests (?:calling|covering) (.+))$"), "tests"),
        (re!(r"(?i)^(?:(?:what|who) implements|(?:(?:find|show|list) )?(?:all )?(?:implementations|subclasses) of) (.+)$"), "implementations"),
        (re!(r"(?i)^where (?:can|should) I extend (.+)$"), "extend"),
        (re!(r"(?i)^where (?:can|should) I debug (.+)$"), "debug"),
        (re!(r"(?i)^(?:(?:show|find|list) )?tests for (.+)$"), "test"),
        (re!(r"(?i)^(?:where is (.+) (?:thrown|raised)|(?:who|what) throws (.+)|throw sites (?:of|for) (.+))$"), "error"),
        (re!(r"(?i)^(?:(?:who|what) (?:calls|invokes) (.+)|(?:(?:find|show|list) )?(?:all )?(?:callers of|calls to) (.+)|where is (.+) called)$"), "callers"),
        (re!(r"(?i)^(?:what (?:functions )?does (.+) call|(?:(?:find|show|list) )?(?:all )?callees of (.+))$"), "callees"),
        (re!(r"(?i)^(?:where is (.+) (?:defined|declared)|(?:(?:find|show|go to|jump to) )?(?:the )?definition of (.+)|(?:find symbol|locate) (.+))$"), "definitions"),
        (re!(r"(?i)^(?:where is (.+) (?:used|referenced)|(?:(?:find|show|list) )?(?:all )?(?:usages|uses) of (.+))$"), "usages"),
        (re!(r"(?i)^(?:what (?:changes|breaks|is affected) if I (?:rename|change|modify) (.+)|(?:impact of(?: (?:changing|renaming|modifying))?|blast radius of) (.+))$"), "impact"),
        (re!(r"(?i)^how does (.+) work$"), "concept"),
    ];

    for (pattern, intent) in patterns {
        let Some(caps) = pattern.captures(&question) else {
            continue;
        };
        let capture = caps
            .iter()
            .skip(1)
            .flatten()
            .next()
            .map(|m| m.as_str())
            .unwrap_or("");
        if capture.is_empty() {
            continue;
        }
        if matches!(*intent, "concept" | "context") {
            let q = strip_backticks_and_parens(capture);
            if re!(r"^[\p{L}\p{N}_$ .-]+$").is_match(q) {
                let mut out = input.clone();
                out.insert("query".into(), Value::String(q.to_string()));
                out.insert("intent".into(), Value::String((*intent).into()));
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
    let multiple = |name: &str, file: Option<&str>, destination: bool| -> Vec<String> {
        if file.is_some_and(|f| !f.is_empty()) {
            return Vec::new();
        }
        let mut found: Vec<String> = Vec::new();
        let mut seen_files: HashSet<&str> = HashSet::new();
        let suffix = format!(".{name}");
        for f in files {
            let matched = f.symbols.iter().find(|s| {
                (s.name == name || s.name.ends_with(&suffix))
                    && (destination || !input.exported.unwrap_or(false) || s.exported)
                    && (destination
                        || input.kind.as_ref().is_none_or(|ks| ks.is_empty())
                        || input.kind.as_ref().is_some_and(|ks| {
                            let sk = s.kind.as_deref().unwrap_or("function");
                            ks.iter().any(|k| k.to_lowercase() == sk)
                        }))
            });
            let Some(sym) = matched else {
                continue;
            };
            if seen_files.insert(f.file.as_str()) {
                found.push(format!("{}:{}", f.file, sym.line));
            }
        }
        if found.len() > 1 { found } else { Vec::new() }
    };

    let start = multiple(&input.query, input.target_file.as_deref(), false);
    let end = if intent == "path" {
        input
            .to
            .as_deref()
            .filter(|to| !to.is_empty())
            .map(|to| multiple(to, input.to_file.as_deref(), true))
            .unwrap_or_default()
    } else {
        Vec::new()
    };
    if !start.is_empty() || !end.is_empty() {
        let which = if !start.is_empty() && !end.is_empty() {
            "targetFile and toFile"
        } else if !start.is_empty() {
            "targetFile"
        } else {
            "toFile"
        };
        let list: Vec<&str> = if !start.is_empty() {
            start.iter().take(3).map(String::as_str).collect()
        } else {
            end.iter().take(3).map(String::as_str).collect()
        };
        Some(format!("Multiple definitions ({}); set {which}", list.join(", ")))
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
            Some("path" | "module-path") => "Check endpoints, omit scope, or increase depth",
            Some("callers" | "tests") => "Try intent:'usages' or intent:'references', or omit scope",
            Some("implementations") => {
                "No implementations found for this symbol; pass the interface or base class name (or use intent:'hierarchy' to see what a class implements)"
            }
            Some("hierarchy") => {
                "No extends/implements hierarchy found in JS/TS scope; verify the symbol is a class or interface"
            }
            Some("flow") => {
                "No JS/TS value flow found; pass a local variable/parameter in expression or check that the symbol is in scope"
            }
            Some("modules" | "boundaries" | "diagram") => {
                "No matching local import edges; use query:'*' or check scope"
            }
            Some("routes") => "No static route registrations matched; use query:'*' or narrow scope to your server directory",
            Some("architecture") => "No architecture entry points matched; use query:'*' or check scope",
            Some("health") => "No module health entries matched; use query:'*' or check scope",
            Some("unused" | "unused-exports") => "No unused candidates found in scope",
            Some("dependents" | "dependencies") => {
                "No resolved local imports matched; pass a file path in scope/query or omit scope"
            }
            Some("exports") => "No exports matched; set scope to a file or use query:'*'",
            Some("related") => "No related files matched; set scope to a file or pass targetFile",
            Some("config") => "No config files matched; use query:'*' or omit scope",
            Some("impact") => {
                "No static consumers or callers matched; check symbol name or try intent:'dependents' on the file"
            }
            Some("references" | "usages") => {
                "No JS/TS references matched; check symbol name, omit scope, or try intent:'understand'"
            }
            Some("definitions") => "Omit scope or try match:'prefix' or intent:'understand'",
            Some("changes" | "changed-impact") => "Check Git status and omit scope",
            _ => "Omit scope, check spelling, or try match:'prefix'",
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
